import path from 'node:path';
import { fileURLToPath } from 'node:url';

const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const SANDBOX_URL = 'https://sandbox-api.freshwayleads.com';
const PRODUCTION_URL = 'https://api.freshwayleads.com';

function required(env, name, errors) {
  const value = env[name]?.trim();
  if (!value) errors.push(`${name} is required`);
  return value;
}

function int(env, name, fallback, errors) {
  const raw = env[name]?.trim();
  if (!raw) return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 0) {
    errors.push(`${name} must be a non-negative integer`);
    return fallback;
  }
  return value;
}

// Express "trust proxy" setting: true/false, a hop count, or a list such as "loopback".
function parseTrustProxy(raw) {
  if (raw === undefined || raw.trim() === '') return 'loopback';
  const value = raw.trim();
  if (value === 'true') return true;
  if (value === 'false') return false;
  if (/^\d+$/.test(value)) return Number(value);
  return value;
}

/**
 * Reads and validates configuration from environment variables.
 * Throws with every problem listed, so a misconfigured server never starts.
 */
export function loadConfig(env = process.env) {
  const errors = [];

  const freshwayBaseUrl = (env.FRESHWAY_BASE_URL?.trim() || SANDBOX_URL).replace(/\/+$/, '');
  const freshwayApiKey = required(env, 'FRESHWAY_API_KEY', errors);
  // Campaigns, highest price first. A lead goes to the first; when Freshway declines it,
  // it goes to the next. FRESHWAY_CAMPAIGN_NAME (one campaign) is still read when
  // FRESHWAY_CAMPAIGNS is not set.
  const campaignsRaw = env.FRESHWAY_CAMPAIGNS?.trim() || env.FRESHWAY_CAMPAIGN_NAME?.trim() || '';
  const campaigns = campaignsRaw
    .split(',')
    .map((c) => c.trim())
    .filter(Boolean);
  if (!campaigns.length) errors.push('FRESHWAY_CAMPAIGNS is required (comma-separated, highest price first)');
  for (const c of campaigns) {
    if (c.length > 200) errors.push(`Campaign "${c.slice(0, 20)}..." must be at most 200 characters`);
  }
  if (new Set(campaigns.map((c) => c.toLowerCase())).size !== campaigns.length) {
    errors.push('FRESHWAY_CAMPAIGNS lists the same campaign twice');
  }
  const consentLanguage = required(env, 'CONSENT_LANGUAGE', errors);
  if (consentLanguage) {
    if (consentLanguage.length > 1000) {
      errors.push(`CONSENT_LANGUAGE must be at most 1000 characters (it is ${consentLanguage.length})`);
    }
    if (/\[[A-Z0-9 _-]+\]/.test(consentLanguage)) {
      errors.push('CONSENT_LANGUAGE still contains a [PLACEHOLDER]; replace it with your real value');
    }
  }

  // Catch a sandbox key pointed at production (or the reverse) before Freshway answers 401.
  if (freshwayApiKey) {
    if (freshwayBaseUrl === PRODUCTION_URL && !freshwayApiKey.startsWith('fw_live_sk_')) {
      errors.push('FRESHWAY_BASE_URL is production but FRESHWAY_API_KEY is not a fw_live_sk_ key');
    }
    if (freshwayBaseUrl === SANDBOX_URL && !freshwayApiKey.startsWith('fw_test_sk_')) {
      errors.push('FRESHWAY_BASE_URL is sandbox but FRESHWAY_API_KEY is not a fw_test_sk_ key');
    }
  }

  const landingPageUrl = env.LANDING_PAGE_URL?.trim() || undefined;
  if (landingPageUrl && !/^https:\/\/[^/]+\/.+/.test(landingPageUrl)) {
    errors.push('LANDING_PAGE_URL must be an absolute https URL of the form page (not the domain root)');
  }

  const config = {
    nodeEnv: env.NODE_ENV?.trim() || 'development',
    host: env.HOST?.trim() || '127.0.0.1',
    port: int(env, 'PORT', 3000, errors),
    trustProxy: parseTrustProxy(env.TRUST_PROXY),
    corsOrigins: (env.CORS_ORIGINS ?? '')
      .split(',')
      .map((o) => o.trim())
      .filter(Boolean),
    rateLimitWindowMs: int(env, 'RATE_LIMIT_WINDOW_MS', 60_000, errors),
    rateLimitMax: int(env, 'RATE_LIMIT_MAX', 10, errors),
    fallbackIpAddress: env.FALLBACK_IP_ADDRESS?.trim() || undefined,

    // Request/response log of every Freshway call
    freshwayLogEnabled: env.FRESHWAY_LOG_ENABLED?.trim() !== 'false',
    freshwayLogDir: path.resolve(PROJECT_ROOT, env.FRESHWAY_LOG_DIR?.trim() || 'logs'),
    freshwayLogFullPii: env.FRESHWAY_LOG_FULL_PII?.trim() === 'true',
    freshwayLogRetentionDays: int(env, 'FRESHWAY_LOG_RETENTION_DAYS', 90, errors),

    // IP check (US consumer connections only)
    ipCheckEnabled: env.IP_CHECK_ENABLED?.trim() !== 'false',
    ipapiIsApiKey: env.IPAPI_IS_API_KEY?.trim() || undefined,
    proxycheckApiKey: env.PROXYCHECK_API_KEY?.trim() || undefined,
    iplocateApiKey: env.IPLOCATE_API_KEY?.trim() || undefined,
    iphubApiKey: env.IPHUB_API_KEY?.trim() || undefined,
    ipCheckTimeoutMs: 3_000,

    freshwayBaseUrl,
    freshwayApiKey,
    campaigns,
    consentLanguage,
    landingPageUrl,

    // Timeouts and retries follow the Freshway docs; not exposed as env vars on purpose.
    freshwayConnectTimeoutMs: 5_000,
    freshwayReadTimeoutMs: 30_000,
    freshwayMaxAttempts: 3,
    freshwayRetryBaseDelayMs: 1_000,
    freshwayMaxRetryAfterMs: 10_000,
    // No lower-priced campaign is started after this long, so the answer stays well within
    // nginx's 90 s proxy timeout and the frontend's 95 s wait.
    campaignLadderBudgetMs: 45_000,
  };

  if (config.fallbackIpAddress && config.nodeEnv === 'production') {
    errors.push('FALLBACK_IP_ADDRESS is for local testing only; remove it in production');
  }
  if (!config.corsOrigins.length && config.nodeEnv === 'production') {
    errors.push('CORS_ORIGINS is required in production (your frontend origin, e.g. https://www.yourdomain.com)');
  }
  if (!config.ipCheckEnabled && config.nodeEnv === 'production') {
    errors.push('IP_CHECK_ENABLED=false is for local testing only; remove it in production');
  }

  if (errors.length) {
    throw new Error(`Invalid configuration:\n  - ${errors.join('\n  - ')}`);
  }
  return config;
}
