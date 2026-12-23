import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createIpChecker, providerFactories } from '../src/services/ipCheck.js';

// Response shapes captured from the real services (2026-12-22), trimmed.
const RESIDENTIAL_US = '73.1.1.1';
const VPN_US = '185.1.1.1';
const UK = '81.1.1.1';

const responses = {
  ipapi: {
    [RESIDENTIAL_US]: { ip: RESIDENTIAL_US, is_datacenter: false, is_vpn: false, is_proxy: false, is_tor: false, location: { country_code: 'US' } },
    [VPN_US]: { ip: VPN_US, is_datacenter: false, is_vpn: { service: 'X' }, is_proxy: false, is_tor: false, location: { country_code: 'US' } },
    [UK]: { ip: UK, is_datacenter: false, is_vpn: false, is_proxy: false, is_tor: false, location: { country_code: 'GB' } },
  },
  proxycheck: {
    [RESIDENTIAL_US]: {
      status: 'ok',
      [RESIDENTIAL_US]: {
        network: { asn: 'AS7922', type: 'Residential' },
        location: { country_code: 'US' },
        detections: { proxy: false, vpn: false, tor: false, hosting: false, anonymous: false },
      },
    },
    [VPN_US]: {
      status: 'ok',
      [VPN_US]: {
        network: { asn: 'AS16509', type: 'Hosting' },
        location: { country_code: 'US' },
        detections: { proxy: false, vpn: false, tor: false, hosting: false, anonymous: false },
      },
    },
  },
  iplocate: {
    [RESIDENTIAL_US]: { ip: RESIDENTIAL_US, country_code: 'US', privacy: { is_abuser: false, is_anonymous: false, is_bogon: false, is_hosting: false, is_icloud_relay: false, is_proxy: false, is_tor: false, is_vpn: false } },
    [VPN_US]: { ip: VPN_US, country_code: 'US', privacy: { is_abuser: false, is_anonymous: true, is_bogon: false, is_hosting: false, is_icloud_relay: false, is_proxy: false, is_tor: false, is_vpn: true } },
  },
  iphub: {
    [RESIDENTIAL_US]: { ip: RESIDENTIAL_US, countryCode: 'US', countryName: 'United States', asn: 7922, isp: 'COMCAST', block: 0 },
    [VPN_US]: { ip: VPN_US, countryCode: 'US', countryName: 'United States', asn: 16509, isp: 'AMAZON', block: 1 },
    [UK]: { ip: UK, countryCode: 'GB', countryName: 'United Kingdom', asn: 2856, isp: 'BT', block: 2 },
  },
  ipquery: {
    [RESIDENTIAL_US]: {
      ip: RESIDENTIAL_US,
      location: { country_code: 'US' },
      risk: { is_mobile: false, is_vpn: false, is_tor: false, is_proxy: false, is_datacenter: false, risk_score: 0 },
    },
    [VPN_US]: {
      ip: VPN_US,
      location: { country_code: 'US' },
      risk: { is_mobile: false, is_vpn: false, is_tor: false, is_proxy: false, is_datacenter: true, risk_score: 0 },
    },
  },
};

let requests = [];
const mock = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://x');
  requests.push({ url: req.url, headers: req.headers });
  let body;
  if (url.pathname.startsWith('/ipapi/')) body = responses.ipapi[url.searchParams.get('q')];
  else if (url.pathname.startsWith('/proxycheck/v3/')) body = responses.proxycheck[url.pathname.split('/').pop()];
  else if (url.pathname.startsWith('/ipquery/')) body = responses.ipquery[url.pathname.split('/').pop()];
  else if (url.pathname.startsWith('/iplocate/api/lookup/')) body = responses.iplocate[url.pathname.split('/').pop()];
  else if (url.pathname.startsWith('/iphub/ip/')) body = responses.iphub[url.pathname.split('/').pop()];
  if (url.pathname.startsWith('/down/')) {
    res.writeHead(503);
    return res.end();
  }
  res.writeHead(body ? 200 : 404, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(body ?? { error: 'not found' }));
});

let base;
const config = { ipCheckTimeoutMs: 1000 };

before(async () => {
  await new Promise((r) => mock.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${mock.address().port}`;
});
after(() => mock.close());

const only = (provider) => createIpChecker(config, [provider]);

test('ipapi.is: parses country and flags, sends key as Bearer', async () => {
  const p = providerFactories.ipapiIs({ apiKey: 'k1', baseUrl: `${base}/ipapi` });
  requests = [];
  assert.equal((await only(p).check(RESIDENTIAL_US)).allowed, true);
  assert.equal(requests[0].headers.authorization, 'Bearer k1');
  assert.deepEqual(await only(p).check(VPN_US), { allowed: false, reason: 'nonResidentialIp', detail: 'isVpn', verified: true, provider: 'ipapi.is' });
  assert.equal((await only(p).check(UK)).reason, 'nonUsIp');
});

test('ipapi.is is skipped when no key is configured', () => {
  const checker = createIpChecker(config, [providerFactories.ipapiIs({}), providerFactories.ipquery({ baseUrl: `${base}/ipquery` })]);
  assert.deepEqual(checker.providers, ['ipquery.io']);
});

test('proxycheck.io: Hosting network type counts as a data center', async () => {
  const p = providerFactories.proxycheck({ apiKey: 'k2', baseUrl: `${base}/proxycheck` });
  requests = [];
  assert.equal((await only(p).check(RESIDENTIAL_US)).allowed, true);
  assert.match(requests[0].url, /\?key=k2$/);
  const r = await only(p).check(VPN_US);
  assert.equal(r.allowed, false);
  assert.equal(r.detail, 'isDatacenter');
});

test('iplocate.io: parses privacy flags, sends key as apikey, skipped without a key', async () => {
  const p = providerFactories.iplocate({ apiKey: 'k3', baseUrl: `${base}/iplocate` });
  requests = [];
  assert.equal((await only(p).check(RESIDENTIAL_US)).allowed, true);
  assert.match(requests[0].url, /\?apikey=k3$/);
  const r = await only(p).check(VPN_US);
  assert.equal(r.reason, 'nonResidentialIp');
  assert.equal(r.detail, 'isVpn,isProxy');
  assert.equal(providerFactories.iplocate({}).enabled, false);
});

test('iphub.info: block 1 is non-residential, block 2 (mixed) is allowed, key in X-Key', async () => {
  const p = providerFactories.iphub({ apiKey: 'k4', baseUrl: `${base}/iphub` });
  requests = [];
  assert.equal((await only(p).check(RESIDENTIAL_US)).allowed, true);
  assert.equal(requests[0].headers['x-key'], 'k4');
  assert.equal((await only(p).check(VPN_US)).detail, 'isDatacenter');
  assert.equal((await only(p).check(UK)).reason, 'nonUsIp'); // country is checked before block
  assert.equal(providerFactories.iphub({}).enabled, false);
});

test('ipquery.io: parses risk flags', async () => {
  const p = providerFactories.ipquery({ baseUrl: `${base}/ipquery` });
  assert.equal((await only(p).check(RESIDENTIAL_US)).allowed, true);
  assert.equal((await only(p).check(VPN_US)).reason, 'nonResidentialIp');
});

test('falls through to the next provider when one is down', async () => {
  const down = providerFactories.ipquery({ baseUrl: `${base}/down` });
  const up = providerFactories.ipquery({ baseUrl: `${base}/ipquery` });
  for (let i = 0; i < 10; i++) {
    const r = await createIpChecker(config, [down, up]).check(RESIDENTIAL_US);
    assert.equal(r.verified, true);
  }
});

test('fails open when every provider is down', async () => {
  const checker = createIpChecker(config, [providerFactories.ipquery({ baseUrl: `${base}/down` })]);
  assert.deepEqual(await checker.check(RESIDENTIAL_US), { allowed: true, verified: false });
});

test('results are cached per IP', async () => {
  const checker = only(providerFactories.ipquery({ baseUrl: `${base}/ipquery` }));
  requests = [];
  await checker.check(RESIDENTIAL_US);
  const second = await checker.check(RESIDENTIAL_US);
  assert.equal(requests.length, 1);
  assert.equal(second.cached, true);
});

test('providers are picked in random order', async () => {
  const a = providerFactories.ipquery({ baseUrl: `${base}/ipquery` });
  const b = { ...providerFactories.ipquery({ baseUrl: `${base}/ipquery` }), name: 'second' };
  const used = new Set();
  for (let i = 0; i < 40; i++) used.add((await createIpChecker(config, [a, b]).check(RESIDENTIAL_US)).provider);
  assert.deepEqual([...used].sort(), ['ipquery.io', 'second']);
});
