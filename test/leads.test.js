import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { loadConfig } from '../src/config.js';
import { createApp } from '../src/app.js';
import { createFreshwayClient } from '../src/services/freshwayClient.js';

// ---- Mock Freshway server: each test queues the responses it wants ----
let queue = [];
let received = [];
const mock = http.createServer((req, res) => {
  let body = '';
  req.on('data', (c) => (body += c));
  req.on('end', () => {
    received.push({ method: req.method, url: req.url, headers: req.headers, body: JSON.parse(body) });
    const next = queue.shift() ?? { status: 500, body: {} };
    if (next.hang) return; // never answer: simulates a read timeout
    res.writeHead(next.status, { 'Content-Type': 'application/json', ...next.headers });
    res.end(JSON.stringify(next.body));
  });
});

let api;
let baseUrl;
let client;

// Route tests use a fake IP checker; the real providers are tested in ipCheck.test.js.
let ipResult;
const checkedIps = [];
const fakeIpChecker = {
  check: async (ip) => {
    checkedIps.push(ip);
    return ipResult;
  },
};

before(async () => {
  await new Promise((r) => mock.listen(0, '127.0.0.1', r));
  const config = {
    ...loadConfig({
      FRESHWAY_BASE_URL: `http://127.0.0.1:${mock.address().port}`,
      FRESHWAY_API_KEY: 'fw_test_sk_abc',
      FRESHWAY_CAMPAIGNS: 'PL-40, PL-20, PL-10',
      CONSENT_LANGUAGE: 'I agree to be contacted.',
      LANDING_PAGE_URL: 'https://www.example.com/apply',
      FALLBACK_IP_ADDRESS: '203.0.113.10',
      RATE_LIMIT_MAX: '1000',
    }),
    freshwayReadTimeoutMs: 300,
    freshwayRetryBaseDelayMs: 5,
  };
  client = createFreshwayClient(config);
  api = createApp(config, client, fakeIpChecker).listen(0, '127.0.0.1');
  await new Promise((r) => api.once('listening', r));
  baseUrl = `http://127.0.0.1:${api.address().port}`;
});

after(async () => {
  api.close();
  mock.closeAllConnections();
  mock.close();
  await client.close();
});

beforeEach(() => {
  queue = [];
  received = [];
  checkedIps.length = 0;
  ipResult = { allowed: true, verified: true, provider: 'fake' };
});

const validLead = () => ({
  firstName: 'Jane',
  lastName: 'Doe',
  email: 'jane@example.com',
  phone: '2051234567',
  ssn: '123456789',
  dateOfBirth: '1990-04-18',
  gender: 'female',
  driversLicense: 'D1234567',
  driversLicenseState: 'TX',
  isMilitary: false,
  address1: '1 Main St',
  city: 'Austin',
  state: 'TX',
  postalCode: '78701',
  residenceType: 'rent',
  monthsAtResidence: 24,
  loanAmount: 3500.5,
  loanPurpose: 'debtConsolidation',
  creditRating: 'good',
  ownVehicle: true,
  employerName: 'Acme',
  employmentPosition: 'Clerk',
  monthsEmployed: 36,
  workPhone: '2051234568',
  incomeSource: 'fullTime',
  monthlyNetIncome: 3200,
  payFrequency: 'biweekly',
  payDate1: '2026-12-26',
  payDate2: '2027-01-09',
  bankName: 'First Bank',
  bankAccount: '12345678',
  routingNumber: '111000025',
  accountType: 'checking',
  directDeposit: true,
  monthsAtBank: 48,
  consent: true,
});

const post = (body, headers = {}) =>
  fetch(`${baseUrl}/api/leads`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'User-Agent': 'Mozilla/5.0 test', ...headers },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  }).then(async (r) => ({ http: r.status, json: await r.json() }));

test('accepted lead: server fields added, payout hidden, safe headers only', async () => {
  queue.push({
    status: 200,
    body: { leadId: 'L1', status: 'accepted', redirectUrl: 'https://buyer.example.com/x', payout: '42.50', receivedAt: 'a', completedAt: 'b' },
  });
  const r = await post({ ...validLead(), campaignName: 'HACKED', ipAddress: '1.1.1.1', extra: 'dropped' });

  assert.equal(r.http, 200);
  assert.equal(r.json.status, true);
  assert.equal(r.json.data.redirectUrl, 'https://buyer.example.com/x');
  assert.equal(r.json.data.leadId, 'L1');
  assert.equal('payout' in r.json.data, false);

  const sent = received[0];
  assert.equal(sent.url, '/v1/personal-loans/leads');
  assert.equal(sent.headers.authorization, 'Bearer fw_test_sk_abc');
  assert.equal(sent.headers.origin, undefined);
  assert.equal(sent.body.campaignName, 'PL-40');
  assert.equal(received.length, 1); // accepted at the top: no lower campaign tried
  assert.equal(sent.body.ipAddress, '203.0.113.10');
  assert.equal(sent.body.userAgent, 'Mozilla/5.0 test');
  assert.equal(sent.body.consentLanguage, 'I agree to be contacted.');
  assert.equal(sent.body.landingPageUrl, 'https://www.example.com/apply');
  assert.equal(sent.body.extra, undefined);
  assert.ok(sent.body.submittedAt);
});

const declined = (leadId, declineReason = 'belowMinimumPrice') => ({ status: 200, body: { leadId, status: 'declined', declineReason } });
const sentCampaigns = () => received.map((r) => r.body.campaignName);

test('noBuyerMatch moves the lead down the ladder until a campaign accepts it', async () => {
  queue.push(declined('L1n', 'noBuyerMatch'), declined('L1m', 'noBuyerMatch'), { status: 200, body: { leadId: 'L1s', status: 'accepted', price: 10, redirectUrl: 'https://lender.example/go' } });
  const r = await post(validLead());
  assert.equal(r.http, 200);
  assert.equal(r.json.status, true);
  assert.equal(r.json.data.leadId, 'L1s');
  assert.deepEqual(sentCampaigns(), ['PL-40', 'PL-20', 'PL-10']);
});

test('noBuyerMatch in every campaign: all tried, last decline returned', async () => {
  queue.push(declined('N1', 'noBuyerMatch'), declined('N2', 'noBuyerMatch'), declined('N3', 'noBuyerMatch'));
  const r = await post(validLead());
  assert.equal(r.json.status, false);
  assert.equal(r.json.data.leadId, 'N3');
  assert.equal(r.json.data.declineReason, 'noBuyerMatch');
  assert.deepEqual(sentCampaigns(), ['PL-40', 'PL-20', 'PL-10']);
});

test('failedFraudChecks is final: never sent down the ladder', async () => {
  queue.push(declined('L1f', 'failedFraudChecks'));
  const r = await post(validLead());
  assert.equal(r.http, 200);
  assert.deepEqual(sentCampaigns(), ['PL-40']);
});

test('price declined in every campaign: each is tried in order, last decline returned', async () => {
  queue.push(declined('L2a'), declined('L2b'), declined('L2c'));
  const r = await post(validLead());
  assert.equal(r.http, 200);
  assert.equal(r.json.status, false);
  assert.equal(r.json.data.leadId, 'L2c');
  assert.equal(r.json.data.declineReason, 'belowMinimumPrice');
  assert.deepEqual(sentCampaigns(), ['PL-40', 'PL-20', 'PL-10']);
  // Same lead each time, only the campaign changes.
  assert.equal(new Set(received.map((x) => x.body.submittedAt)).size, 1);
  assert.equal(new Set(received.map((x) => x.headers['x-request-id'])).size, 3);
});

test('price declined at the top, accepted lower down: stops at the first acceptance', async () => {
  queue.push(declined('L4a'), { status: 200, body: { leadId: 'L4b', status: 'accepted', redirectUrl: 'https://b.example.com', payout: '20.00' } });
  const r = await post(validLead());
  assert.equal(r.http, 200);
  assert.equal(r.json.status, true);
  assert.equal(r.json.data.leadId, 'L4b');
  assert.equal('payout' in r.json.data, false);
  assert.deepEqual(sentCampaigns(), ['PL-40', 'PL-20']);
});

test('an inactive campaign is skipped, not fatal', async () => {
  queue.push(
    { status: 400, body: { type: 'https://docs.freshwayleads.com/errors/validation-failed', errors: [{ field: 'campaignName', code: 'notAllowedValue', message: 'x' }] } },
    { status: 200, body: { leadId: 'L5', status: 'accepted' } },
  );
  const r = await post(validLead());
  assert.equal(r.http, 200);
  assert.equal(r.json.status, true);
  assert.deepEqual(sentCampaigns(), ['PL-40', 'PL-20']);
});

test('every campaign inactive: generic 502', async () => {
  const inactive = { status: 400, body: { type: 'https://docs.freshwayleads.com/errors/validation-failed', errors: [{ field: 'campaignName', code: 'notAllowedValue', message: 'x' }] } };
  queue.push(inactive, inactive, inactive);
  const r = await post(validLead());
  assert.equal(r.http, 502);
  assert.equal(received.length, 3);
});

test('Freshway down after a price decline: the decline is the answer, no resubmit invited', async () => {
  queue.push(declined('L6'), { status: 500, body: { type: '.../errors/internal-error' } });
  const r = await post(validLead());
  assert.equal(r.http, 200);
  assert.equal(r.json.status, false);
  assert.equal(r.json.data.leadId, 'L6');
  assert.deepEqual(sentCampaigns(), ['PL-40', 'PL-20']);
});

test('timeout after a price decline stops the ladder and says do not resubmit', async () => {
  queue.push(declined('L7'), { hang: true });
  const r = await post(validLead());
  assert.equal(r.http, 504);
  assert.equal(received.length, 2);
});

test('a consumer field error stops the ladder at the first campaign', async () => {
  queue.push({ status: 400, body: { type: 'https://docs.freshwayleads.com/errors/validation-failed', errors: [{ field: 'phone', code: 'invalidFormat', message: 'bad' }] } });
  const r = await post(validLead());
  assert.equal(r.http, 400);
  assert.equal(received.length, 1);
});

test('config: FRESHWAY_CAMPAIGNS order kept, old single name still accepted, duplicates refused', () => {
  const base = { FRESHWAY_API_KEY: 'fw_test_sk_x', CONSENT_LANGUAGE: 'x' };
  assert.deepEqual(loadConfig({ ...base, FRESHWAY_CAMPAIGNS: ' 4305L,4304L , 4301L,' }).campaigns, ['4305L', '4304L', '4301L']);
  assert.deepEqual(loadConfig({ ...base, FRESHWAY_CAMPAIGN_NAME: 'Only' }).campaigns, ['Only']);
  assert.throws(() => loadConfig({ ...base, FRESHWAY_CAMPAIGNS: 'A,a' }), /same campaign twice/);
  assert.throws(() => loadConfig(base), /FRESHWAY_CAMPAIGNS is required/);
});

test('missing and wrongly typed fields are rejected locally', async () => {
  const lead = validLead();
  delete lead.ssn;
  lead.loanAmount = '3500';
  lead.consent = false;
  const r = await post(lead);
  assert.equal(r.http, 400);
  assert.equal(r.json.status, false);
  const fields = r.json.data.errors.map((e) => e.field).sort();
  assert.deepEqual(fields, ['consent', 'loanAmount', 'ssn']);
  assert.equal(received.length, 0);
});

test('invalid JSON gets the fixed response shape', async () => {
  const r = await post('{bad');
  assert.equal(r.http, 400);
  assert.deepEqual(Object.keys(r.json), ['status', 'message', 'data']);
});

test('Freshway field errors are passed to the frontend', async () => {
  queue.push({
    status: 400,
    body: {
      type: 'https://docs.freshwayleads.com/errors/validation-failed',
      errors: [{ field: 'ssn', code: 'invalidFormat', message: 'ssn must be 9 digits or NNN-NN-NNNN.' }],
    },
  });
  const r = await post(validLead());
  assert.equal(r.http, 400);
  assert.deepEqual(r.json.data.errors, [{ field: 'ssn', code: 'invalidFormat', message: 'ssn must be 9 digits or NNN-NN-NNNN.' }]);
});

test('Freshway error on a server-filled field is hidden from the frontend', async () => {
  queue.push({
    status: 400,
    body: { type: 'https://docs.freshwayleads.com/errors/validation-failed', errors: [{ field: 'ipAddress', code: 'invalidFormat', message: 'x' }] },
  });
  const r = await post(validLead());
  assert.equal(r.http, 502);
  assert.deepEqual(r.json.data, {});
});

test('401 from Freshway becomes a generic 502', async () => {
  queue.push({ status: 401, body: { type: 'https://docs.freshwayleads.com/errors/unauthenticated' } });
  const r = await post(validLead());
  assert.equal(r.http, 502);
  assert.equal(received.length, 1);
});

test('429 is retried after Retry-After', async () => {
  queue.push({ status: 429, headers: { 'Retry-After': '0' }, body: { type: '.../errors/rate-limited' } });
  queue.push({ status: 200, body: { leadId: 'L3', status: 'accepted' } });
  const r = await post(validLead());
  assert.equal(r.http, 200);
  assert.equal(r.json.status, true);
  assert.equal(received.length, 2);
});

test('500 is NOT retried (lead may have been sold)', async () => {
  queue.push({ status: 500, body: { type: '.../errors/internal-error' } });
  const r = await post(validLead());
  assert.equal(r.http, 503);
  assert.equal(received.length, 1);
});

test('read timeout is NOT retried and tells the user not to resubmit', async () => {
  queue.push({ hang: true });
  const r = await post(validLead());
  assert.equal(r.http, 504);
  assert.match(r.json.message, /do not resubmit/);
  assert.equal(received.length, 1);
});

test('connection refused is retried, then reported as unavailable', async () => {
  // Grab a free port and close it, so nothing is listening there.
  const tmp = http.createServer();
  await new Promise((r) => tmp.listen(0, '127.0.0.1', r));
  const deadPort = tmp.address().port;
  await new Promise((r) => tmp.close(r));

  const config = {
    ...loadConfig({
      FRESHWAY_BASE_URL: `http://127.0.0.1:${deadPort}`,
      FRESHWAY_API_KEY: 'k',
      FRESHWAY_CAMPAIGN_NAME: 'c',
      CONSENT_LANGUAGE: 'x',
    }),
    freshwayRetryBaseDelayMs: 5,
  };
  const c = createFreshwayClient(config);
  await assert.rejects(c.submitLead({}, { requestId: 'r' }), (err) => err.attempts === 3 && !err.timedOut);
  await c.close();
});

test('under-18, low income and short employment are rejected before Freshway', async () => {
  const today = new Date();
  const seventeen = `${today.getUTCFullYear() - 17}-01-01`;
  const r = await post({ ...validLead(), dateOfBirth: seventeen, monthlyNetIncome: 999.99, monthsEmployed: 2 });
  assert.equal(r.http, 400);
  assert.equal(r.json.status, false);
  assert.deepEqual(
    r.json.data.errors.map((e) => `${e.field}:${e.code}`),
    ['dateOfBirth:notEligible', 'monthlyNetIncome:notEligible', 'monthsEmployed:notEligible'],
  );
  assert.equal(received.length, 0);
  assert.equal(checkedIps.length, 0);
});

test('exact minimums are allowed', async () => {
  queue.push({ status: 200, body: { leadId: 'L4', status: 'accepted' } });
  const r = await post({ ...validLead(), monthlyNetIncome: 1000, monthsEmployed: 3 });
  assert.equal(r.http, 200);
});

test('invalid date of birth is a format error', async () => {
  const r = await post({ ...validLead(), dateOfBirth: '04/18/1990' });
  assert.equal(r.http, 400);
  assert.deepEqual(r.json.data.errors.map((e) => `${e.field}:${e.code}`), ['dateOfBirth:invalidFormat']);
});

test('non-US or non-residential IP is rejected and never sent to Freshway', async () => {
  ipResult = { allowed: false, verified: true, provider: 'fake', reason: 'nonResidentialIp', detail: 'isVpn' };
  const r = await post(validLead());
  assert.equal(r.http, 403);
  assert.equal(r.json.status, false);
  assert.equal(r.json.data.reason, 'nonResidentialIp');
  assert.equal(received.length, 0);
  assert.deepEqual(checkedIps, ['203.0.113.10']);
});

test('lead is still sent when no IP provider answers (fail open)', async () => {
  ipResult = { allowed: true, verified: false };
  queue.push({ status: 200, body: { leadId: 'L5', status: 'accepted' } });
  const r = await post(validLead());
  assert.equal(r.http, 200);
  assert.equal(received.length, 1);
});

test('config refuses leftover placeholders and wrong key for environment', () => {
  assert.throws(
    () =>
      loadConfig({
        FRESHWAY_BASE_URL: 'https://api.freshwayleads.com',
        FRESHWAY_API_KEY: 'fw_test_sk_x',
        FRESHWAY_CAMPAIGN_NAME: 'c',
        CONSENT_LANGUAGE: 'I agree to [BRAND NAME] terms',
      }),
    (err) => /PLACEHOLDER/.test(err.message) && /fw_live_sk_/.test(err.message),
  );
});
