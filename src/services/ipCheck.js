import { logger } from '../utils/logger.js';

/**
 * Checks that a consumer IP is in the US and is a consumer connection
 * (not a data center/hosting, VPN, proxy or Tor).
 *
 * Several free providers are used in random order; the first one that answers
 * decides. If none answers, the lead is allowed through unverified (fail open).
 *
 * Every provider's lookup() resolves to
 *   { countryCode, isDatacenter, isVpn, isProxy, isTor }
 * or throws if it could not give a usable answer (then the next one is tried).
 */

class ProviderError extends Error {}

async function getJson(url, { headers = {}, timeoutMs }) {
  const res = await fetch(url, {
    headers: { Accept: 'application/json', ...headers },
    signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await res.text();
  if (!res.ok) throw new ProviderError(`HTTP ${res.status}`);
  try {
    return JSON.parse(text);
  } catch {
    throw new ProviderError('invalid JSON');
  }
}

const requireString = (v, what) => {
  if (typeof v !== 'string' || !v) throw new ProviderError(`missing ${what}`);
  return v.toUpperCase();
};

// https://ipapi.is/developers.html — needs a free key for the flags (1,000/day, commercial use allowed).
function ipapiIs({ apiKey, baseUrl = 'https://api.ipapi.is' }) {
  return {
    name: 'ipapi.is',
    enabled: Boolean(apiKey),
    async lookup(ip, timeoutMs) {
      const json = await getJson(`${baseUrl}/?q=${encodeURIComponent(ip)}`, {
        headers: { Authorization: `Bearer ${apiKey}` },
        timeoutMs,
      });
      if (json.error) throw new ProviderError(json.error_code ?? 'error');
      return {
        countryCode: requireString(json.location?.country_code, 'country'),
        isDatacenter: Boolean(json.is_datacenter),
        isVpn: Boolean(json.is_vpn),
        isProxy: Boolean(json.is_proxy),
        isTor: Boolean(json.is_tor),
      };
    },
  };
}

// https://proxycheck.io/api/ (v3) — 100/day without a key, 1,000/day with a free key.
function proxycheck({ apiKey, baseUrl = 'https://proxycheck.io' }) {
  return {
    name: 'proxycheck.io',
    enabled: true,
    async lookup(ip, timeoutMs) {
      const query = apiKey ? `?key=${encodeURIComponent(apiKey)}` : '';
      const json = await getJson(`${baseUrl}/v3/${encodeURIComponent(ip)}${query}`, { timeoutMs });
      if (json.status !== 'ok' && json.status !== 'warning') {
        throw new ProviderError(`status ${json.status}`);
      }
      // The result is keyed by IP; IPv6 may come back in a different notation.
      const entry = json[ip] ?? Object.values(json).find((v) => v && typeof v === 'object' && v.detections);
      if (!entry?.detections) throw new ProviderError('missing detections');
      const d = entry.detections;
      return {
        countryCode: requireString(entry.location?.country_code, 'country'),
        isDatacenter: Boolean(d.hosting) || entry.network?.type === 'Hosting',
        isVpn: Boolean(d.vpn),
        isProxy: Boolean(d.proxy) || Boolean(d.anonymous),
        isTor: Boolean(d.tor),
      };
    },
  };
}

// https://www.iplocate.io/docs — needs a free key (1,000/day). Key sent as the apikey parameter.
function iplocate({ apiKey, baseUrl = 'https://iplocate.io' }) {
  return {
    name: 'iplocate.io',
    enabled: Boolean(apiKey),
    async lookup(ip, timeoutMs) {
      const json = await getJson(`${baseUrl}/api/lookup/${encodeURIComponent(ip)}?apikey=${encodeURIComponent(apiKey)}`, { timeoutMs });
      const p = json.privacy;
      if (!p || typeof p !== 'object') throw new ProviderError('missing privacy');
      return {
        countryCode: requireString(json.country_code, 'country'),
        isDatacenter: Boolean(p.is_hosting),
        isVpn: Boolean(p.is_vpn),
        isProxy: Boolean(p.is_proxy) || Boolean(p.is_anonymous),
        isTor: Boolean(p.is_tor),
      };
    },
  };
}

// https://iphub.info/api — needs a free key (1,000/day). block: 0 residential/business,
// 1 non-residential (hosting, VPN, proxy), 2 mixed (shared or uncertain: allowed).
function iphub({ apiKey, baseUrl = 'https://v2.api.iphub.info' }) {
  return {
    name: 'iphub.info',
    enabled: Boolean(apiKey),
    async lookup(ip, timeoutMs) {
      const json = await getJson(`${baseUrl}/ip/${encodeURIComponent(ip)}`, { headers: { 'X-Key': apiKey }, timeoutMs });
      if (typeof json.block !== 'number') throw new ProviderError('missing block');
      return {
        countryCode: requireString(json.countryCode, 'country'),
        isDatacenter: json.block === 1,
        isVpn: false,
        isProxy: false,
        isTor: false,
      };
    },
  };
}

// https://ipquery.io — no key. Limits and commercial terms are not published.
function ipquery({ baseUrl = 'https://api.ipquery.io' }) {
  return {
    name: 'ipquery.io',
    enabled: true,
    async lookup(ip, timeoutMs) {
      const json = await getJson(`${baseUrl}/${encodeURIComponent(ip)}?format=json`, { timeoutMs });
      if (!json.risk) throw new ProviderError('missing risk');
      return {
        countryCode: requireString(json.location?.country_code, 'country'),
        isDatacenter: Boolean(json.risk.is_datacenter),
        isVpn: Boolean(json.risk.is_vpn),
        isProxy: Boolean(json.risk.is_proxy),
        isTor: Boolean(json.risk.is_tor),
      };
    },
  };
}

function shuffle(items) {
  const a = [...items];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

function decide(info) {
  if (info.countryCode !== 'US') return { allowed: false, reason: 'nonUsIp', detail: `country ${info.countryCode}` };
  const flags = ['isDatacenter', 'isVpn', 'isProxy', 'isTor'].filter((f) => info[f]);
  if (flags.length) return { allowed: false, reason: 'nonResidentialIp', detail: flags.join(',') };
  return { allowed: true };
}

export function createIpChecker(config, providers) {
  const list = (
    providers ?? [
      ipapiIs({ apiKey: config.ipapiIsApiKey }),
      proxycheck({ apiKey: config.proxycheckApiKey }),
      iplocate({ apiKey: config.iplocateApiKey }),
      iphub({ apiKey: config.iphubApiKey }),
      ipquery({}),
    ]
  ).filter((p) => p.enabled);

  // Small in-memory cache: a user fixing a form error doesn't spend another lookup.
  const cache = new Map();
  const CACHE_TTL_MS = 6 * 60 * 60 * 1000;
  const CACHE_MAX = 5000;

  /**
   * @returns {Promise<{allowed: boolean, verified: boolean, reason?: string, detail?: string, provider?: string}>}
   */
  async function check(ip) {
    const cached = cache.get(ip);
    if (cached && cached.expires > Date.now()) return { ...cached.result, cached: true };

    const failures = [];
    for (const provider of shuffle(list)) {
      try {
        const info = await provider.lookup(ip, config.ipCheckTimeoutMs);
        const result = { ...decide(info), verified: true, provider: provider.name };
        if (cache.size >= CACHE_MAX) cache.delete(cache.keys().next().value);
        cache.set(ip, { result, expires: Date.now() + CACHE_TTL_MS });
        return result;
      } catch (err) {
        failures.push(`${provider.name}: ${err.name === 'TimeoutError' ? 'timeout' : err.message}`);
      }
    }

    // Fail open, as requested: no provider answered, so let the lead through unverified.
    logger.warn('ip_check.unavailable', { failures });
    return { allowed: true, verified: false };
  }

  return { check, providers: list.map((p) => p.name) };
}

export const providerFactories = { ipapiIs, proxycheck, iplocate, iphub, ipquery };
