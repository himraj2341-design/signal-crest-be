import { Agent, fetch } from 'undici';

// Errors that happen before the request reaches Freshway, so a retry cannot sell
// the lead twice. Anything else (timeouts, resets mid-request) is never retried.
const PRE_SEND_ERROR_CODES = new Set([
  'ECONNREFUSED',
  'ENOTFOUND',
  'EAI_AGAIN',
  'ENETUNREACH',
  'EHOSTUNREACH',
  'UND_ERR_CONNECT_TIMEOUT',
]);

export class FreshwayNetworkError extends Error {
  constructor(cause, { timedOut, attempts }) {
    super(timedOut ? 'Freshway request timed out' : 'Freshway request failed', { cause });
    this.name = 'FreshwayNetworkError';
    this.timedOut = timedOut;
    this.attempts = attempts;
    this.code = timedOut ? 'TIMEOUT' : (errorCode(cause) ?? cause?.name);
  }
}

function errorCode(err) {
  const code = err?.cause?.code ?? err?.code;
  return typeof code === 'string' ? code : undefined;
}

function isTimeout(err) {
  return err?.name === 'TimeoutError' || err?.cause?.name === 'TimeoutError';
}

// Retry-After is either seconds or an HTTP date.
function parseRetryAfterMs(header) {
  if (!header) return undefined;
  const seconds = Number(header);
  if (Number.isFinite(seconds)) return Math.max(0, seconds * 1000);
  const date = Date.parse(header);
  return Number.isNaN(date) ? undefined : Math.max(0, date - Date.now());
}

async function readBody(res) {
  const text = await res.text();
  if (!text) return {};
  try {
    return JSON.parse(text);
  } catch {
    return { unparsedBody: text.slice(0, 500) };
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const NO_LOG = { request: async () => {}, response: async () => {}, noResponse: async () => {} };

// Response headers worth keeping in the request log.
const LOGGED_HEADERS = ['x-request-id', 'x-ratelimit-limit', 'x-ratelimit-remaining', 'x-ratelimit-reset', 'retry-after', 'content-type'];

export function createFreshwayClient(config, { log = NO_LOG } = {}) {
  const {
    freshwayBaseUrl,
    freshwayApiKey,
    freshwayConnectTimeoutMs,
    freshwayReadTimeoutMs,
    freshwayMaxAttempts,
    freshwayRetryBaseDelayMs,
    freshwayMaxRetryAfterMs,
  } = config;

  const url = `${freshwayBaseUrl}/v1/personal-loans/leads`;
  const dispatcher = new Agent({ connect: { timeout: freshwayConnectTimeoutMs } });

  // Exponential backoff with jitter: ~1s, ~2s, ~4s...
  const backoffMs = (attempt) =>
    freshwayRetryBaseDelayMs * 2 ** (attempt - 1) + Math.floor(Math.random() * freshwayRetryBaseDelayMs * 0.25);

  /**
   * Posts one lead. Resolves with the HTTP status and parsed body of Freshway's
   * final answer, or rejects with FreshwayNetworkError when no answer arrived.
   */
  async function submitLead(lead, { requestId }) {
    for (let attempt = 1; ; attempt++) {
      // Logged before it is sent (sensitive fields masked, see utils/freshwayLog.js).
      await log.request(requestId, attempt, url, lead);
      const started = Date.now();
      let res;
      try {
        res = await fetch(url, {
          method: 'POST',
          dispatcher,
          // Only these headers. Never forward browser headers: an Origin header
          // makes Freshway reject the request and the key must then be rotated.
          headers: {
            Authorization: `Bearer ${freshwayApiKey}`,
            'Content-Type': 'application/json; charset=utf-8',
            Accept: 'application/json',
            'X-Request-Id': requestId,
          },
          body: JSON.stringify(lead),
          signal: AbortSignal.timeout(freshwayReadTimeoutMs),
        });
      } catch (err) {
        await log.noResponse(requestId, attempt, errorCode(err) ?? err?.name, isTimeout(err), Date.now() - started);
        if (PRE_SEND_ERROR_CODES.has(errorCode(err)) && attempt < freshwayMaxAttempts) {
          await sleep(backoffMs(attempt));
          continue;
        }
        throw new FreshwayNetworkError(err, { timedOut: isTimeout(err), attempts: attempt });
      }

      let body;
      try {
        body = await readBody(res);
      } catch (err) {
        // The response started but the body did not finish: the lead may have been processed.
        await log.noResponse(requestId, attempt, `body: ${errorCode(err) ?? err?.name}`, isTimeout(err), Date.now() - started);
        throw new FreshwayNetworkError(err, { timedOut: isTimeout(err), attempts: attempt });
      }

      const headers = Object.fromEntries(LOGGED_HEADERS.filter((h) => res.headers.has(h)).map((h) => [h, res.headers.get(h)]));
      await log.response(requestId, attempt, res.status, headers, body, Date.now() - started);

      if (res.status === 429 && attempt < freshwayMaxAttempts) {
        const waitMs = parseRetryAfterMs(res.headers.get('retry-after')) ?? backoffMs(attempt);
        if (waitMs <= freshwayMaxRetryAfterMs) {
          await sleep(waitMs);
          continue;
        }
      }

      return {
        httpStatus: res.status,
        body,
        requestId: res.headers.get('x-request-id') ?? requestId,
        rateLimitRemaining: res.headers.get('x-ratelimit-remaining'),
        attempts: attempt,
      };
    }
  }

  return { submitLead, close: () => dispatcher.close() };
}
