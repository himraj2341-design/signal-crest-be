import { mkdirSync, readdirSync, unlinkSync, chmodSync } from 'node:fs';
import { appendFile } from 'node:fs/promises';
import path from 'node:path';
import { logger } from './logger.js';

// Hidden down to the last 4 characters unless FRESHWAY_LOG_FULL_PII=true.
const MASKED_FIELDS = ['ssn', 'bankAccount', 'driversLicense'];

function mask(value) {
  const s = String(value ?? '');
  return s.length <= 4 ? '****' : `${'*'.repeat(s.length - 4)}${s.slice(-4)}`;
}


/**
 * Logs every request sent to a lead network and its answer, as JSON lines in
 * <dir>/<name>-YYYY-MM-DD.jsonl (UTC date): freshway-... for Freshway, maxcash-... for MaxCash. Each attempt writes:
 *   {"event":"request", requestId, attempt, url, body}           before it is sent
 *   {"event":"response", requestId, attempt, httpStatus, headers, body, durationMs}
 *   or {"event":"no_response", requestId, attempt, error, timedOut, durationMs}
 * The two lines of one attempt share requestId + attempt.
 */
export function createFreshwayLog({ enabled = true, dir, fullPii = false, retentionDays = 90, name = 'freshway' }) {
  const FILE_RE = new RegExp(`^${name}-(\\d{4}-\\d{2}-\\d{2})\\.jsonl$`);
  if (!enabled) {
    const noop = async () => {};
    return { request: noop, response: noop, noResponse: noop };
  }

  mkdirSync(dir, { recursive: true, mode: 0o700 });
  let lastCleanup = '';

  // Delete files older than retentionDays, at most once a day.
  function cleanup(today) {
    if (!retentionDays || lastCleanup === today) return;
    lastCleanup = today;
    const cutoff = new Date(Date.now() - retentionDays * 86_400_000).toISOString().slice(0, 10);
    for (const fileName of readdirSync(dir)) {
      const m = FILE_RE.exec(fileName);
      if (m && m[1] < cutoff) {
        try {
          unlinkSync(path.join(dir, fileName));
        } catch {
          /* ignore */
        }
      }
    }
  }

  async function write(entry) {
    const now = new Date().toISOString();
    const day = now.slice(0, 10);
    const file = path.join(dir, `${name}-${day}.jsonl`);
    try {
      cleanup(day);
      await appendFile(file, `${JSON.stringify({ time: now, ...entry })}\n`, { mode: 0o600 });
      if (process.platform !== 'win32') chmodSync(file, 0o600);
    } catch (err) {
      // Never let logging break a lead submission.
      logger.error('freshway_log.write_failed', { message: err.message });
    }
  }

  const safeBody = (body) => {
    if (fullPii || !body || typeof body !== 'object') return body;
    const copy = { ...body };
    for (const field of MASKED_FIELDS) if (copy[field] != null) copy[field] = mask(copy[field]);
    return copy;
  };

  return {
    request: (requestId, attempt, url, body) => write({ event: 'request', requestId, attempt, url, body: safeBody(body) }),
    response: (requestId, attempt, httpStatus, headers, body, durationMs) =>
      write({ event: 'response', requestId, attempt, httpStatus, headers, body, durationMs }),
    noResponse: (requestId, attempt, error, timedOut, durationMs) =>
      write({ event: 'no_response', requestId, attempt, error, timedOut, durationMs }),
  };
}
