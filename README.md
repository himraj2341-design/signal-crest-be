# signal-crest-be

A small Express backend. The frontend posts a personal-loan lead to it. The server adds the
server-side values and forwards the lead to one lead network, chosen with `LEAD_NETWORK` in `.env`:

- `freshway` (default): the
  [Freshway Leads server-to-server API](https://docs.freshwayleads.com/personal-loans/server-to-server/);
- `maxcash`: the MaxCash hybrid-leads API (see [MaxCash](#maxcash)).

Nothing is stored. The frontend is the same for both: the answer always has the same
`{ status, message, data }` shape.

```
Browser ──POST /api/leads──▶ this server ──POST /v1/personal-loans/leads──▶ Freshway
                                         └─POST /tmg/api/application_add──▶ MaxCash
        ◀── { status, message, data } ──        ◀── accepted / declined / error ──
```

## Setup

```bash
npm install
cp .env.example .env     # then fill in the values
npm run dev              # restarts on file changes
npm test
```

The server refuses to start if a required value is missing, if `CONSENT_LANGUAGE` still has a
`[PLACEHOLDER]`, or if a sandbox key is pointed at production (or the reverse).

## API

Every response has the same shape:

```json
{ "status": true, "message": "Human-readable text", "data": {} }
```

### `POST /api/leads`

The body is a flat JSON object that uses Freshway's field names. Numbers and booleans must be real JSON
numbers and booleans, not strings. Dates use `YYYY-MM-DD`.

The server sets these fields itself and ignores them if the frontend sends them: `campaignName`,
`submittedAt`, `consentAt`, `consentLanguage`, `ipAddress`, `userAgent`. `landingPageUrl` is taken from
the request, or from `LANDING_PAGE_URL` when the request doesn't include it. Unknown fields are dropped.

| Case | HTTP | `status` | `data` |
|---|---|---|---|
| Accepted | 200 | `true` | `leadId`, `status: "accepted"`, `redirectUrl` (if any), `receivedAt`, `completedAt`. Send the user to `redirectUrl`. |
| Declined | 200 | `false` | `leadId`, `status: "declined"`, `declineReason`, `declineMessage`, ... |
| Duplicate | 200 | `false` | `leadId`, `status: "duplicate"`, `originalLeadId` |
| Invalid fields (checked here or by Freshway) | 400 | `false` | `errors: [{ field, code, message }]`. Highlight `field` in the form. |
| Not eligible (age, income, employment) | 400 | `false` | `errors: [{ field, code: "notEligible", message }]` |
| IP outside the US, or data center/VPN/proxy/Tor | 403 | `false` | `reason: "nonUsIp"` or `"nonResidentialIp"` |
| Too many submissions from this IP | 429 | `false` | `{}` |
| Freshway rejected our configuration (key, every campaign inactive...) | 502 | `false` | `{}` (details are in the server logs) |
| Freshway busy or down | 503 | `false` | `{}` |
| Freshway timed out | 504 | `false` | `{}`. **Don't let the user resubmit**: the lead may already have been sold. |

Checks run in this order. The first one that fails stops the request, and nothing is sent to Freshway:

1. **Fields:** required fields present, right JSON types, `consent: true`, `dateOfBirth` is a valid
   `YYYY-MM-DD` date. Fails with **400** and code `required`/`invalidFormat`.
2. **Eligibility:** age at least 18, `monthlyNetIncome` at least 1000, `monthsEmployed` at least 3.
   Fails with **400**, code `notEligible` and the field name. The thresholds are in
   `src/validation/leadValidation.js` (`ELIGIBILITY`).
3. **IP:** the request IP (as seen through nginx) must be in the US and must not be a data center,
   VPN, proxy or Tor. Fails with **403** and `data.reason` set to `nonUsIp` or `nonResidentialIp`.
   - The providers (proxycheck.io and ipquery.io always; ipapi.is, iplocate.io and iphub.info when their
     keys are set) are tried in random order,
     and the first one that answers decides.
   - Results are cached in memory for 6 hours per IP.
   - If no provider answers, the lead is sent anyway, and `ip_check.unavailable` is logged.
   - Providers sometimes disagree. Google's 8.8.8.8 is "datacenter" to ipquery.io but "Business"
     (allowed) to proxycheck.io, so a borderline IP can pass on one request and fail on the next.
   - iphub.info only says whether an IP is residential: `block: 1` (hosting, VPN, proxy) is refused,
     `block: 2` (mixed or uncertain) is allowed.

### Campaign ladder

`FRESHWAY_CAMPAIGNS` lists the campaign IDs, highest price first (for example
`4305L,4304L,4303L,4302L,4301L` for $40, $20, $10, $5, $1). After the checks above pass, the lead is sent
to the first campaign. Then:

- **Declined with `noBuyerMatch` or `belowMinimumPrice`:** the same lead (same `submittedAt` and
  `consentAt`) is sent to the next, cheaper campaign, until one accepts it. Our Freshway account manager
  confirmed the same lead may go to every tier. If every campaign declines, the frontend gets the last
  decline. Each tier shows as its own row in the Freshway dashboard.
- **Declined with `failedFraudChecks`** (or any other reason): final, nothing else is sent, because a
  cheaper campaign doesn't change a fraud result. The reasons that move a lead down are in
  `LADDER_DECLINE_REASONS` in `src/routes/leads.js`.
- **Accepted:** the ladder stops and the frontend gets the acceptance and its `redirectUrl`.
- **A campaign Freshway doesn't recognise** (`campaignName: notAllowedValue`): logged as an error and
  skipped, so one inactive ID doesn't lose the lead.
- **Anything else** stops the ladder: a field error (400), a timeout (504, "do not resubmit"), or Freshway
  busy or down. If an earlier campaign already declined, the frontend gets that decline instead of
  "try again", so a resubmit never restarts the ladder at the top.
- No new campaign is started once 45 seconds have passed, to stay within nginx's 90-second timeout.

Each campaign call is a separate Freshway request with its own request ID, and each one is in the
Freshway request log. The `lead.submitted` line in the app log lists them under `tiers`, and names the
campaign that decided the lead.

`payout` is never sent to the frontend. Every response has an `X-Request-Id` header. Search the logs
for that ID when you investigate a submission.

### `GET /api/consent-language`

Returns `data.consentLanguage`, the exact consent text sent to Freshway. Showing it from this endpoint
guarantees the text on the page matches what is sent.

### `GET /health`

Returns `{ "status": true, "message": "OK", "data": {} }`.

## Behaviour that follows the Freshway docs

- **Timeouts:** 5 s to connect and 30 s for the answer. The docs say not to lower these.
- **Retries:** Up to 3 attempts, only when retrying is safe:
  - on a 429, after `Retry-After` (up to 10 s);
  - when the connection fails before the request is sent.

  A 500 or a timeout is never retried. The lead may already have been sold, and Freshway doesn't
  catch duplicates yet.
- **Headers:** Only `Authorization`, `Content-Type`, `Accept` and `X-Request-Id` are sent. Never
  `Origin`, because Freshway rejects a secret key sent with `Origin` and the key must then be rotated.
- **Logging:** One JSON line per submission, with `leadId`, `leadStatus`, `declineReason`, request IDs,
  error types and the names of failing fields. Request bodies (SSN, bank details) are never logged.

## MaxCash

Set `LEAD_NETWORK=maxcash` and `MAXCASH_API_KEY` (the **hybrid** key MaxCash gives you, not a
title-loan key), then restart. The Freshway settings can stay in `.env`; they are not used.

- **One submission per lead.** There is no campaign ladder: MaxCash refuses the same phone or email
  again for about 30 days.
- **Request:** `POST https://affiliate.army/tmg/api/application_add` with a JSON body. The key is in the
  body (`api_key`), not a header. The form's values are converted to MaxCash's fields in
  `src/services/maxcashClient.js` (`toMaxcashBody`): for example `biweekly` → `biWeekly`, months at an
  address → years + months, `fullTime` → `employment`. The fixed "no vehicle" block
  (`vehicle_owned 0`, `vehicle_mileage 1000000`, `vehicle_year 1990`, `vehicle_model_id 1000001`) is
  always sent. `sms` is `1` because the consent the consumer must tick covers text messages.
- **Not sent to MaxCash:** SSN, bank account and routing number, IP address, user agent and the consent
  text. MaxCash's format has no fields for them.
- **Tracking:** `ApplicationAnalytic` carries `RequestID` (our `X-Request-Id`) and `SubID` when the
  frontend sends `subId`.
- **Test mode:** with `MAXCASH_TEST_MODE=true` MaxCash checks the lead but creates nothing, and the id is
  always `-1`. Set it to `false` to go live.
- **Consent:** set `MAXCASH_CONSENT_LANGUAGE` so the text on the form names the partners a MaxCash lead
  is shared with. Without it, `CONSENT_LANGUAGE` is used.

What the frontend gets back (same shape as Freshway):

| MaxCash answer | HTTP | `data` |
|---|---|---|
| `status: success` | 200 | `{ leadId: <application id>, status: "accepted" }` (no `redirectUrl`) |
| "we have your application on file" | 200 | `{ status: "duplicate" }` |
| "we don't service that state" | 200 | `{ status: "declined", declineReason: "stateNotServiced" }` |
| field errors on a field the consumer typed | 400 | `{ errors: [{ field, code, message }] }`, using the form's field names |
| field errors on our part (key, vehicle block) | 502 | `{}` (logged as an error) |
| any other `fail` | 200 | `{ status: "declined", declineMessage }` (logged as an error) |
| MaxCash down / 5xx | 503 | `{}` |
| no answer in 30 s | 504 | `{}` (do not resubmit) |

Every call is logged in `logs/maxcash-YYYY-MM-DD.jsonl`, in the same format as the Freshway request log
below. `api_key` is never logged and the licence number is masked.

## Freshway request log

Every call to Freshway is logged in `logs/freshway-YYYY-MM-DD.jsonl` (UTC date), one JSON object per line.
Each attempt, including retries, writes two lines that share `requestId` and `attempt`:

1. `"event":"request"`, written **before** sending: the URL and the full lead body.
2. `"event":"response"`, with the HTTP status, Freshway's full answer (`leadId`, `status`, `payout`,
   `redirectUrl`, errors...), its `X-Request-Id` and rate-limit headers, and `durationMs`. If no answer
   arrived, the line is `"event":"no_response"` with the error and `timedOut`.

The API key is never logged. `ssn`, `bankAccount` and `driversLicense` are masked to their last 4
characters (`*****6789`). Set `FRESHWAY_LOG_FULL_PII=true` to log them in full, but don't do it lightly:
the log would then hold full SSNs and bank accounts. The folder and files can be read only by the server's
user. Files older than `FRESHWAY_LOG_RETENTION_DAYS` (default 90) are deleted. `logs/` is in `.gitignore`.

To find one submission, search for the `X-Request-Id` the frontend received:
`grep '"requestId":"<id>"' logs/freshway-*.jsonl`.

## Consent language

`.env.example` has a draft that covers:
- express written consent to calls and texts, including autodialed, prerecorded and AI-voice calls;
- that consent is not a condition of purchase;
- message frequency, data rates and STOP/HELP;
- sharing the consumer's information with lenders.

Replace `[BRAND NAME]` and `[PARTNER LIST URL]` (a page that lists the partners who may contact the
consumer). **Have a lawyer review it before production.** This is a draft, not legal advice.

On the form:
- show the text word for word, right next to the submit button, legible and not hidden;
- use an unchecked checkbox that the user must tick;
- make the button text match the text (`"Submit"`);
- link the Terms of Use and Privacy Policy.

If you change the button text, change the consent text too.

## Deploying on a VPS with nginx

1. Install Node 20.12+ (22 or 24 recommended). Copy the project, run `npm ci --omit=dev`, then create
   `.env` with the production values:
   - `NODE_ENV=production`
   - `LEAD_NETWORK=freshway` or `maxcash`
   - for Freshway: `FRESHWAY_BASE_URL=https://api.freshwayleads.com` and a `fw_live_sk_` key
   - for MaxCash: `MAXCASH_API_KEY` and `MAXCASH_TEST_MODE=false`
   - `CORS_ORIGINS=https://your-frontend-domain`
   - no `FALLBACK_IP_ADDRESS`

   Run `chmod 600 .env`.
2. Run it with pm2 (or systemd):

   ```bash
   npm i -g pm2
   pm2 start src/server.js --name signal-crest-be
   pm2 save && pm2 startup
   ```

3. nginx (HTTPS with Let's Encrypt/certbot):

   ```nginx
   server {
       server_name api.your-domain.com;

       location / {
           proxy_pass http://127.0.0.1:3000;
           proxy_http_version 1.1;
           proxy_set_header Host $host;
           # Overwrite (don't append) so clients can't fake their IP.
           proxy_set_header X-Forwarded-For $remote_addr;
           proxy_set_header X-Forwarded-Proto $scheme;
           # Longer than the worst-case Freshway call including retries.
           proxy_read_timeout 90s;
       }

       listen 443 ssl; # managed by certbot
   }
   ```

   If Cloudflare or another proxy sits in front of nginx, `$remote_addr` is the proxy's IP. In that case
   use nginx's `real_ip` module so Freshway receives the consumer's real IP.

## Local testing against the sandbox

Freshway requires the consumer's public IP, and requests from `localhost` don't have one. Set
`FALLBACK_IP_ADDRESS` to any public IP in `.env` while testing locally. The server refuses to start with
it in production. Use only made-up SSNs, bank accounts and contact details in the sandbox. Sandbox
answers are random: the same lead can come back accepted, declined or duplicate.

## Project layout

```
src/
  server.js                   start-up, .env loading, graceful shutdown
  app.js                      express app: helmet, CORS, JSON parsing, error handler
  config.js                   reads and validates environment variables
  routes/leads.js             POST /api/leads, GET /api/consent-language, response mapping
  services/freshwayClient.js  HTTP call to Freshway: timeouts, safe retries
  services/maxcashClient.js   MaxCash: form values -> MaxCash fields, HTTP call, field-error mapping
  services/ipCheck.js         US consumer IP check
  validation/leadValidation.js  presence and type checks, field whitelist
  utils/                      response helper, JSON logger
test/leads.test.js            tests against a mock Freshway server
test/maxcash.test.js          tests against a mock MaxCash server
```
