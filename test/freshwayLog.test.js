import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, readFileSync, readdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { loadConfig } from '../src/config.js';
import { createFreshwayClient } from '../src/services/freshwayClient.js';
import { createFreshwayLog } from '../src/utils/freshwayLog.js';

let queue = [];
const mock = http.createServer((req, res) => {
  req.resume();
  req.on('end', () => {
    const next = queue.shift();
    if (next.hang) return;
    res.writeHead(next.status, { 'Content-Type': 'application/json', 'X-Request-Id': 'fw-1', ...next.headers });
    res.end(JSON.stringify(next.body));
  });
});

let dir;
let config;
before(async () => {
  await new Promise((r) => mock.listen(0, '127.0.0.1', r));
  dir = mkdtempSync(path.join(tmpdir(), 'fwlog-'));
  config = {
    ...loadConfig({
      FRESHWAY_BASE_URL: `http://127.0.0.1:${mock.address().port}`,
      FRESHWAY_API_KEY: 'fw_test_sk_secret',
      FRESHWAY_CAMPAIGN_NAME: 'c',
      CONSENT_LANGUAGE: 'x',
    }),
    freshwayReadTimeoutMs: 300,
    freshwayRetryBaseDelayMs: 5,
  };
});
after(() => {
  mock.closeAllConnections();
  mock.close();
  rmSync(dir, { recursive: true, force: true });
});

const lead = { firstName: 'Jane', ssn: '123456789', bankAccount: '12345678', driversLicense: 'D1234567', routingNumber: '111000025' };

function readLog(logDir) {
  const [file] = readdirSync(logDir).filter((f) => f.endsWith('.jsonl'));
  assert.match(file, /^freshway-\d{4}-\d{2}-\d{2}\.jsonl$/);
  return readFileSync(path.join(logDir, file), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
}

test('request is logged before sending, then the response; sensitive fields masked', async () => {
  const logDir = path.join(dir, 'a');
  const client = createFreshwayClient(config, { log: createFreshwayLog({ dir: logDir }) });
  queue.push({ status: 200, body: { leadId: 'L1', status: 'accepted', payout: '42.50' } });
  await client.submitLead(lead, { requestId: 'r1' });
  await client.close();

  const [req, res] = readLog(logDir);
  assert.equal(req.event, 'request');
  assert.equal(req.requestId, 'r1');
  assert.equal(req.attempt, 1);
  assert.equal(req.body.firstName, 'Jane');
  assert.equal(req.body.ssn, '*****6789');
  assert.equal(req.body.bankAccount, '****5678');
  assert.equal(req.body.driversLicense, '****4567');
  assert.equal(req.body.routingNumber, '111000025');
  assert.ok(new Date(req.time) <= new Date(res.time));

  assert.equal(res.event, 'response');
  assert.equal(res.requestId, 'r1');
  assert.equal(res.httpStatus, 200);
  assert.equal(res.body.payout, '42.50');
  assert.equal(res.headers['x-request-id'], 'fw-1');
  assert.equal(typeof res.durationMs, 'number');

  const raw = readFileSync(path.join(logDir, readdirSync(logDir)[0]), 'utf8');
  assert.doesNotMatch(raw, /123456789|fw_test_sk_secret/);
});

test('retries and timeouts are logged per attempt', async () => {
  const logDir = path.join(dir, 'b');
  const client = createFreshwayClient(config, { log: createFreshwayLog({ dir: logDir }) });
  queue.push({ status: 429, headers: { 'Retry-After': '0' }, body: { type: 'x/errors/rate-limited' } });
  queue.push({ hang: true });
  await assert.rejects(client.submitLead(lead, { requestId: 'r2' }));
  await client.close();

  const entries = readLog(logDir).map((e) => `${e.event}#${e.attempt}`);
  assert.deepEqual(entries, ['request#1', 'response#1', 'request#2', 'no_response#2']);
  const last = readLog(logDir).at(-1);
  assert.equal(last.timedOut, true);
});

test('full PII mode and disabled mode', async () => {
  const fullDir = path.join(dir, 'c');
  const full = createFreshwayLog({ dir: fullDir, fullPii: true });
  await full.request('r3', 1, 'u', lead);
  assert.equal(readLog(fullDir)[0].body.ssn, '123456789');

  const off = createFreshwayLog({ enabled: false, dir: path.join(dir, 'never') });
  await off.request('r4', 1, 'u', lead);
  assert.throws(() => readdirSync(path.join(dir, 'never')));
});

test('files older than the retention period are deleted', async () => {
  const logDir = path.join(dir, 'd');
  const log = createFreshwayLog({ dir: logDir, retentionDays: 30 });
  writeFileSync(path.join(logDir, 'freshway-2020-01-01.jsonl'), '{}\n');
  writeFileSync(path.join(logDir, 'notes.txt'), 'keep');
  await log.request('r5', 1, 'u', lead);
  const files = readdirSync(logDir).sort();
  assert.equal(files.includes('freshway-2020-01-01.jsonl'), false);
  assert.ok(files.includes('notes.txt'));
});
