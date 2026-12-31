import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { loadConfig } from '../src/config.js';
import { createApp } from '../src/app.js';
import { createMaxcashClient, toMaxcashBody, HYBRID_VEHICLE } from '../src/services/maxcashClient.js';
import { createFreshwayLog } from '../src/utils/freshwayLog.js';

// ---- Mock MaxCash server: each test queues the responses it wants ----
let queue = [];
let received = [];
const mock = http.createServer((req, res) => {
  let body = '';
  req.on('data', (c) => (body += c));
  req.on('end', () => {
    received.push({ url: req.url, headers: req.headers, body: JSON.parse(body) });
    const next = queue.shift() ?? { status: 500, body: {} };
    if (next.hang) return;
    res.writeHead(next.status, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(next.body));
  });
});

const BASE_ENV = {
  LEAD_NETWORK: 'maxcash',
  MAXCASH_API_KEY: 'mc_hybrid_key',
  CONSENT_LANGUAGE: 'I agree to be contacted.',
  LANDING_PAGE_URL: 'https://www.example.com/apply',
  FALLBACK_IP_ADDRESS: '203.0.113.10',
  RATE_LIMIT_MAX: '1000',
};

let api;
let baseUrl;
let client;
let logDir;
const freshwayCalls = [];
const fakeFreshway = { submitLead: async (...a) => freshwayCalls.push(a), close: async () => {} };
const fakeIpChecker = { check: async () => ({ allowed: true, verified: true, provider: 'fake' }) };

before(async () => {
  await new Promise((r) => mock.listen(0, '127.0.0.1', r));
  logDir = mkdtempSync(path.join(tmpdir(), 'maxcash-log-'));
  const config = {
    ...loadConfig({ ...BASE_ENV, MAXCASH_URL: `http://127.0.0.1:${mock.address().port}/tmg/api/application_add`, MAXCASH_TEST_MODE: 'true' }),
    maxcashReadTimeoutMs: 300,
  };
  const log = createFreshwayLog({ dir: logDir, name: 'maxcash' });
  client = createMaxcashClient(config, { log });
  api = createApp(config, fakeFreshway, fakeIpChecker, client).listen(0, '127.0.0.1');
  await new Promise((r) => api.once('listening', r));
  baseUrl = `http://127.0.0.1:${api.address().port}`;
});

after(async () => {
  api.close();
  mock.closeAllConnections();
  mock.close();
  await client.close();
  rmSync(logDir, { recursive: true, force: true });
});

beforeEach(() => {
  queue = [];
  received = [];
  freshwayCalls.length = 0;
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
  monthsAtResidence: 26,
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

const post = (body) =>
  fetch(`${baseUrl}/api/leads`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'User-Agent': 'Mozilla/5.0 test' },
    body: JSON.stringify(body),
  }).then(async (r) => ({ http: r.status, json: await r.json() }));

const success = (id = '987654') => ({ status: 200, body: { status: 'success', test_mode: true, message: 'Application submitted successfully', data: { application: { id } } } });
const fail = (message, data = {}) => ({ status: 200, body: { status: 'fail', test_mode: true, message, data } });

// ---- Config ----

test('config: freshway stays the default network', () => {
  const c = loadConfig({ FRESHWAY_API_KEY: 'fw_test_sk_x', FRESHWAY_CAMPAIGNS: 'A', CONSENT_LANGUAGE: 'ok' });
  assert.equal(c.leadNetwork, 'freshway');
});

test('config: maxcash needs MAXCASH_API_KEY but not the Freshway settings', () => {
  const c = loadConfig({ LEAD_NETWORK: 'maxcash', MAXCASH_API_KEY: 'k', CONSENT_LANGUAGE: 'ok' });
  assert.equal(c.leadNetwork, 'maxcash');
  assert.equal(c.maxcashUrl, 'https://affiliate.army/tmg/api/application_add');
  assert.equal(c.maxcashTestMode, false);
  assert.throws(() => loadConfig({ LEAD_NETWORK: 'maxcash', CONSENT_LANGUAGE: 'ok' }), /MAXCASH_API_KEY is required/);
  assert.throws(() => loadConfig({ LEAD_NETWORK: 'other', MAXCASH_API_KEY: 'k', CONSENT_LANGUAGE: 'ok' }), /LEAD_NETWORK must be one of/);
  assert.throws(() => loadConfig({ ...BASE_ENV, MAXCASH_TEST_MODE: 'yes' }), /MAXCASH_TEST_MODE/);
});

test('config: MAXCASH_CONSENT_LANGUAGE replaces CONSENT_LANGUAGE only when MaxCash is selected', () => {
  const env = { ...BASE_ENV, MAXCASH_CONSENT_LANGUAGE: 'MaxCash text', FRESHWAY_API_KEY: 'fw_test_sk_x', FRESHWAY_CAMPAIGNS: 'A' };
  assert.equal(loadConfig(env).consentLanguage, 'MaxCash text');
  assert.equal(loadConfig({ ...env, LEAD_NETWORK: 'freshway' }).consentLanguage, 'I agree to be contacted.');
  assert.throws(() => loadConfig({ ...env, MAXCASH_CONSENT_LANGUAGE: 'See [PARTNER LIST URL]' }), /PLACEHOLDER/);
});

// ---- Request body ----

test('body: form values are converted to the MaxCash hybrid format', () => {
  const b = toMaxcashBody(
    { ...validLead(), phone: '(205) 123-4567', landingPageUrl: 'https://signalcrestmedia.com/loan-application', subId: 'aff 7' },
    { apiKey: 'K', testMode: false, requestId: 'req-1' },
  );
  assert.equal(b.api_key, 'K');
  assert.equal(b.test_mode, 0);
  assert.deepEqual(b.Application, { application_type_id: 1, requested_loan_amount: 3501, source_url: 'https://signalcrestmedia.com/loan-application' });
  assert.deepEqual(b.ApplicationVehicle, { vehicle_owned: 0, vehicle_mileage: 1000000, vehicle_year: 1990, vehicle_model_id: 1000001 });
  assert.deepEqual(b.ApplicationVehicle, { ...HYBRID_VEHICLE });
  const a = b.ApplicationApplicant;
  assert.equal(a.phone, '2051234567');
  assert.equal(a.sms, 1);
  assert.equal(a.zip_code, '78701');
  assert.equal(a.monthly_income, 3200);
  assert.equal(a.phone_3, '2051234568');
  assert.equal(a.own_rent, 'rent');
  assert.deepEqual([a.years_at_residence, a.months_at_residence], [2, 2]);
  assert.deepEqual([a.years_at_employer, a.months_at_employer], [3, 0]);
  assert.equal(a.income_source, 'employment');
  assert.equal(a.pay_period, 'biWeekly');
  assert.equal(a.pay_method, 'checking');
  assert.equal(a.bank_account_type, 'checking');
  assert.equal(a.active_military, 0);
  assert.equal(a.license_number, 'D1234567');
  // Not part of the MaxCash format: never sent.
  const all = JSON.stringify(b);
  for (const secret of ['123456789', '12345678"', '111000025']) assert.equal(all.includes(secret), false, secret);
  assert.deepEqual(b.ApplicationAnalytic, [{ name: 'RequestID', data: 'req-1' }, { name: 'SubID', data: 'aff7' }]);
});

test('body: other enum values and a long landing page URL', () => {
  const b = toMaxcashBody(
    { ...validLead(), incomeSource: 'pension', payFrequency: 'twiceMonthly', directDeposit: false, landingPageUrl: `https://x.example.com/${'a'.repeat(120)}` },
    { apiKey: 'K', testMode: true, requestId: 'r' },
  );
  assert.equal(b.test_mode, 1);
  assert.equal(b.ApplicationApplicant.income_source, 'retirement');
  assert.equal(b.ApplicationApplicant.pay_period, 'semiMonthly');
  assert.equal(b.ApplicationApplicant.pay_method, 'paper');
  assert.equal(b.Application.source_url, 'https://x.example.com');
});

// ---- Route ----

test('accepted: posted once to MaxCash (never Freshway) and answered like an accepted Freshway lead', async () => {
  queue.push(success('987654'));
  const r = await post(validLead());
  assert.equal(r.http, 200);
  assert.equal(r.json.status, true);
  assert.deepEqual(r.json.data, { leadId: '987654', status: 'accepted' });
  assert.equal(received.length, 1);
  assert.equal(freshwayCalls.length, 0);
  const sent = received[0];
  assert.equal(sent.url, '/tmg/api/application_add');
  assert.equal(sent.headers.authorization, undefined);
  assert.equal(sent.headers.origin, undefined);
  assert.equal(sent.body.api_key, 'mc_hybrid_key');
  assert.equal(sent.body.test_mode, 1);
  assert.equal(sent.body.Application.source_url, 'https://www.example.com/apply');
});

test('field error on something the consumer typed goes back to the form field', async () => {
  queue.push(fail('Some of the fields on the Application are invalid', { ApplicationApplicant: { phone: ['Please enter a valid phone number'] } }));
  const r = await post(validLead());
  assert.equal(r.http, 400);
  assert.deepEqual(r.json.data.errors, [{ field: 'phone', code: 'invalidFormat', message: 'Please enter a valid phone number' }]);
});

test('field error on our part of the request (vehicle block, key) is a 502', async () => {
  queue.push(fail('Some of the fields on the Application are invalid', { ApplicationVehicle: { vehicle_model_id: ['Please enter a Vehicle Model ID'] } }));
  const r = await post(validLead());
  assert.equal(r.http, 502);
  assert.equal(r.json.status, false);
});

test('"application on file" is a duplicate', async () => {
  queue.push(fail('Thanks for applying, we have your application on file. We will be in touch.'));
  const r = await post(validLead());
  assert.equal(r.http, 200);
  assert.equal(r.json.data.status, 'duplicate');
});

test('"we don\'t service that state" is a decline', async () => {
  queue.push(fail("Sorry, we don't service that state"));
  const r = await post(validLead());
  assert.equal(r.http, 200);
  assert.equal(r.json.status, false);
  assert.equal(r.json.data.status, 'declined');
  assert.equal(r.json.data.declineReason, 'stateNotServiced');
});

test('an unrecognised rejection is a decline', async () => {
  queue.push(fail('Something else'));
  const r = await post(validLead());
  assert.equal(r.http, 200);
  assert.equal(r.json.data.status, 'declined');
});

test('MaxCash down is 503 and is not retried after sending', async () => {
  queue.push({ status: 500, body: { error: 'x' } });
  const r = await post(validLead());
  assert.equal(r.http, 503);
  assert.equal(received.length, 1);
});

test('timeout is 504 (do not resubmit)', async () => {
  queue.push({ hang: true });
  const r = await post(validLead());
  assert.equal(r.http, 504);
});

test('request log: written to maxcash-*.jsonl, API key never logged, licence masked', async () => {
  queue.push(success('1'));
  await post(validLead());
  const files = readdirSync(logDir);
  assert.ok(files.every((f) => /^maxcash-\d{4}-\d{2}-\d{2}\.jsonl$/.test(f)));
  const text = files.map((f) => readFileSync(path.join(logDir, f), 'utf8')).join('');
  assert.equal(text.includes('mc_hybrid_key'), false);
  assert.equal(text.includes('D1234567'), false);
  assert.ok(text.includes('****4567'));
  assert.ok(text.includes('"event":"response"'));
});
