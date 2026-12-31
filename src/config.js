import path from 'node:path';
import { fileURLToPath } from 'node:url';

const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const SANDBOX_URL = 'https://sandbox-api.freshwayleads.com';
const PRODUCTION_URL = 'https://api.freshwayleads.com';
const MAXCASH_URL = 'https://affiliate.army/tmg/api/application_add';
export const LEAD_NETWORKS = ['freshway', 'maxcash'];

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

  // Which network every lead is sent to. Only that network's settings are required.
  const leadNetwork = (env.LEAD_NETWORK?.trim() || 'freshway').toLowerCase();
  if (!LEAD_NETWORKS.includes(leadNetwork)) {
    errors.push(`LEAD_NETWORK must be one of: ${LEAD_NETWORKS.join(', ')}`);
  }
  const useFreshway = leadNetwork === 'freshway';
  const useMaxcash = leadNetwork === 'maxcash';

  const freshwayBaseUrl = (env.FRESHWAY_BASE_URL?.trim() || SANDBOX_URL).replace(/\/+$/, '');
  const freshwayApiKey = useFreshway ? required(env, 'FRESHWAY_API_KEY', errors) : env.FRESHWAY_API_KEY?.trim();
  // Campaigns, highest price first. A lead goes to the first; when Freshway declines it,
  // it goes to the next. FRESHWAY_CAMPAIGN_NAME (one campaign) is still read when
  // FRESHWAY_CAMPAIGNS is not set.
  const campaignsRaw = env.FRESHWAY_CAMPAIGNS?.trim() || env.FRESHWAY_CAMPAIGN_NAME?.trim() || '';
  const campaigns = campaignsRaw
    .split(',')
    .map((c) => c.trim())
    .filter(Boolean);
  if (useFreshway && !campaigns.length) errors.push('FRESHWAY_CAMPAIGNS is required (comma-separated, highest price first)');
  for (const c of campaigns) {
    if (c.length > 200) errors.push(`Campaign "${c.slice(0, 20)}..." must be at most 200 characters`);
  }
  if (new Set(campaigns.map((c) => c.toLowerCase())).size !== campaigns.length) {
    errors.push('FRESHWAY_CAMPAIGNS lists the same campaign twice');
  }
  // The consent text must name the partners the lead is really shared with, so MaxCash can have
  // its own; without it, CONSENT_LANGUAGE is used for both networks.
  const maxcashConsent = useMaxcash ? env.MAXCASH_CONSENT_LANGUAGE?.trim() : undefined;
  const consentLanguage = maxcashConsent || required(env, 'CONSENT_LANGUAGE', errors);
  if (consentLanguage) {
    if (consentLanguage.length > 1000) {
      errors.push(`CONSENT_LANGUAGE must be at most 1000 characters (it is ${consentLanguage.length})`);
    }
    if (/\[[A-Z0-9 _-]+\]/.test(consentLanguage)) {
      errors.push('CONSENT_LANGUAGE still contains a [PLACEHOLDER]; replace it with your real value');
    }
  }

  // Catch a sandbox key pointed at production (or the reverse) before Freshway answers 401.
  if (useFreshway && freshwayApiKey) {
    if (freshwayBaseUrl === PRODUCTION_URL && !freshwayApiKey.startsWith('fw_live_sk_')) {
      errors.push('FRESHWAY_BASE_URL is production but FRESHWAY_API_KEY is not a fw_live_sk_ key');
    }
    if (freshwayBaseUrl === SANDBOX_URL && !freshwayApiKey.startsWith('fw_test_sk_')) {
      errors.push('FRESHWAY_BASE_URL is sandbox but FRESHWAY_API_KEY is not a fw_test_sk_ key');
    }
  }

  // MaxCash: the hybrid-leads key (not the title-loan key). Test mode validates without
  // creating a real application.
  const maxcashApiKey = useMaxcash ? required(env, 'MAXCASH_API_KEY', errors) : env.MAXCASH_API_KEY?.trim();
  const maxcashTestModeRaw = env.MAXCASH_TEST_MODE?.trim().toLowerCase() || 'false';
  if (!['true', 'false'].includes(maxcashTestModeRaw)) errors.push('MAXCASH_TEST_MODE must be true or false');
  const maxcashUrl = env.MAXCASH_URL?.trim() || MAXCASH_URL;
  if (!/^https:\/\//.test(maxcashUrl) && !/^http:\/\/127\.0\.0\.1[:/]/.test(maxcashUrl)) {
    errors.push('MAXCASH_URL must be an https URL');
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

    leadNetwork,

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

    maxcashUrl,
    maxcashApiKey,
    maxcashTestMode: maxcashTestModeRaw === 'true',
    maxcashConnectTimeoutMs: 5_000,
    maxcashReadTimeoutMs: 30_000,
    maxcashMaxAttempts: 3,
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
