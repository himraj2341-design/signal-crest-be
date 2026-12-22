import { randomUUID } from 'node:crypto';
import { BlockList, isIP } from 'node:net';
import { Router } from 'express';
import { rateLimit } from 'express-rate-limit';
import { validateLead, checkEligibility } from '../validation/leadValidation.js';
import { FreshwayNetworkError } from '../services/freshwayClient.js';
import { sendResponse } from '../utils/response.js';
import { logger } from '../utils/logger.js';

// Fields this server fills in. A Freshway error on one of them is our
// configuration problem, not something the consumer can fix in the form.
// Decline reasons that mean "too expensive here", so a cheaper campaign might still sell the
// lead. Freshway documents belowMinimumPrice ("No buyer bid at or above the floor price") but
// does not return it yet, so today every lead goes to the first campaign only.
const PRICE_DECLINE_REASONS = new Set(['belowMinimumPrice']);

const SERVER_FIELDS = new Set([
  'campaignName',
  'submittedAt',
  'consentAt',
  'consentLanguage',
  'ipAddress',
  'userAgent',
]);

const PRIVATE_IPS = new BlockList();
for (const [net, prefix] of [['10.0.0.0', 8], ['172.16.0.0', 12], ['192.168.0.0', 16], ['127.0.0.0', 8], ['169.254.0.0', 16]]) {
  PRIVATE_IPS.addSubnet(net, prefix, 'ipv4');
}
for (const [net, prefix] of [['::1', 128], ['fc00::', 7], ['fe80::', 10]]) {
  PRIVATE_IPS.addSubnet(net, prefix, 'ipv6');
}

function clientIp(req, fallbackIpAddress) {
  let ip = req.ip ?? '';
  if (ip.startsWith('::ffff:')) ip = ip.slice(7); // IPv4-mapped IPv6
  const family = isIP(ip);
  const isPrivate = family === 0 || PRIVATE_IPS.check(ip, family === 4 ? 'ipv4' : 'ipv6');
  // Local testing only: Freshway needs a public IP, which localhost never has.
  if (isPrivate && fallbackIpAddress) return fallbackIpAddress;
  return ip;
}

const MESSAGES = {
  accepted: 'Your request has been submitted successfully.',
  declined: 'We could not match you with a lender at this time.',
  duplicate: 'We have already received your request.',
  notCompleted: 'Your request could not be completed.',
  invalid: 'Please correct the highlighted fields.',
  notEligible: 'Sorry, you do not meet the minimum requirements for a loan.',
  ipNotAllowed:
    'We can only accept applications from U.S. residents using a home or mobile internet connection. Please turn off any VPN or proxy and try again.',
  unavailable: 'We are unable to process your request right now. Please try again shortly.',
  timeout: 'Your request is taking longer than expected. Please do not resubmit; we will contact you if a lender is found.',
};

/** Turns Freshway's answer into the fixed { status, message, data } response. */
function mapFreshwayResult(result, log) {
  const { httpStatus, body } = result;

  if (httpStatus === 200) {
    // Everything except payout goes to the frontend.
    const { payout, ...data } = body;
    log.leadId = body.leadId;
    log.leadStatus = body.status;
    if (body.declineReason) log.declineReason = body.declineReason;

    switch (body.status) {
      case 'accepted':
        return { httpStatus: 200, status: true, message: MESSAGES.accepted, data };
      case 'declined':
        return { httpStatus: 200, status: false, message: MESSAGES.declined, data };
      case 'duplicate':
        return { httpStatus: 200, status: false, message: MESSAGES.duplicate, data };
      default:
        // Freshway may add statuses within v1: anything unknown is "not accepted".
        return { httpStatus: 200, status: false, message: MESSAGES.notCompleted, data };
    }
  }

  log.errorType = body.type;

  if (httpStatus === 400 && body.type?.endsWith('/errors/validation-failed') && Array.isArray(body.errors)) {
    const errors = body.errors.map(({ field, code, message }) => ({ field, code, message }));
    log.errorFields = errors.map((e) => `${e.field}:${e.code}`);
    if (errors.some((e) => SERVER_FIELDS.has(e.field))) {
      log.level = 'error';
      return { httpStatus: 502, status: false, message: MESSAGES.unavailable, data: {} };
    }
    return { httpStatus: 400, status: false, message: MESSAGES.invalid, data: { errors } };
  }

  // 401/403/malformed/unknown campaign: our configuration. 429/500: Freshway is busy or down.
  log.level = 'error';
  log.errorDetail = body.detail;
  const busy = httpStatus === 429 || httpStatus >= 500;
  return { httpStatus: busy ? 503 : 502, status: false, message: MESSAGES.unavailable, data: {} };
}

export function createLeadsRouter(config, freshwayClient, ipChecker) {
  const router = Router();

  const limiter = rateLimit({
    windowMs: config.rateLimitWindowMs,
    limit: config.rateLimitMax,
    standardHeaders: 'draft-8',
    legacyHeaders: false,
    handler: (req, res) =>
      sendResponse(res, 429, false, 'Too many requests. Please wait a minute and try again.'),
  });

  // The frontend can show this exact text so it always matches what is sent to Freshway.
  router.get('/consent-language', (req, res) =>
    sendResponse(res, 200, true, 'OK', { consentLanguage: config.consentLanguage }),
  );

  router.post('/leads', limiter, async (req, res) => {
    const requestId = randomUUID();
    res.set('X-Request-Id', requestId);
    const started = Date.now();
    const log = { requestId };

    const { lead, errors } = validateLead(req.body, { landingPageUrlFallback: config.landingPageUrl });

    const userAgent = req.get('user-agent')?.trim().slice(0, 500);
    if (!userAgent) {
      errors.push({ field: 'userAgent', code: 'required', message: 'User-Agent header is required.' });
    }

    if (errors.length) {
      logger.info('lead.rejected_locally', { requestId, errorFields: errors.map((e) => `${e.field}:${e.code}`) });
      return sendResponse(res, 400, false, MESSAGES.invalid, { errors });
    }

    // Minimum age, income and employment.
    const eligibilityErrors = checkEligibility(lead);
    if (eligibilityErrors.length) {
      logger.info('lead.not_eligible', { requestId, errorFields: eligibilityErrors.map((e) => e.field) });
      return sendResponse(res, 400, false, MESSAGES.notEligible, { errors: eligibilityErrors });
    }

    // US consumer connections only (no data center, VPN, proxy or Tor).
    const ipAddress = clientIp(req, config.fallbackIpAddress);
    if (config.ipCheckEnabled) {
      const ipResult = await ipChecker.check(ipAddress);
      log.ipCheck = ipResult.verified ? `${ipResult.provider}${ipResult.cached ? ' (cached)' : ''}` : 'unverified';
      if (!ipResult.allowed) {
        logger.info('lead.ip_rejected', { requestId, provider: ipResult.provider, reason: ipResult.reason, detail: ipResult.detail });
        return sendResponse(res, 403, false, MESSAGES.ipNotAllowed, { reason: ipResult.reason });
      }
    }

    // Consent is given when the consumer clicks submit, so both times are "now".
    const now = new Date().toISOString();
    const payload = {
      ...lead,
      landingPageUrl: lead.landingPageUrl ?? config.landingPageUrl,
      submittedAt: now,
      consent: true,
      consentAt: now,
      consentLanguage: config.consentLanguage,
      ipAddress,
      userAgent,
    };

    // Campaign ladder: highest price first. Only a decline about PRICE moves the lead to the
    // next, cheaper campaign. Every other decline (noBuyerMatch, failedFraudChecks...) is final:
    // Freshway says not to retry those, and a cheaper campaign asks the same buyers again,
    // which only creates another rejected lead in the dashboard. Anything else (accepted, a
    // field error, Freshway down, a timeout) also ends it.
    let out;
    let lastDecline; // the most recent "declined" answer, already mapped for the frontend
    const tiers = [];
    let level = 'info';
    for (const [index, campaignName] of config.campaigns.entries()) {
      if (index > 0 && Date.now() - started > config.campaignLadderBudgetMs) {
        tiers.push({ campaign: campaignName, skipped: 'timeBudget' });
        break;
      }
      const tierLog = { campaign: campaignName };
      tiers.push(tierLog);
      const tierRequestId = index === 0 ? requestId : randomUUID();

      let tierOut;
      try {
        const result = await freshwayClient.submitLead({ ...payload, campaignName }, { requestId: tierRequestId });
        tierLog.freshwayRequestId = result.requestId;
        tierLog.httpStatus = result.httpStatus;
        tierLog.attempts = result.attempts;
        tierLog.rateLimitRemaining = result.rateLimitRemaining;
        tierOut = mapFreshwayResult(result, tierLog);
      } catch (err) {
        if (!(err instanceof FreshwayNetworkError)) throw err;
        tierLog.level = 'error';
        tierLog.networkError = err.code;
        tierLog.timedOut = err.timedOut;
        tierLog.attempts = err.attempts;
        // After a timeout the lead may already be sold, so tell the user not to resubmit.
        tierOut = err.timedOut
          ? { httpStatus: 504, status: false, message: MESSAGES.timeout, data: {} }
          : { httpStatus: 503, status: false, message: MESSAGES.unavailable, data: {} };
      }
      if (tierLog.level === 'error') level = 'error';
      delete tierLog.level;

      // This campaign is not active for our key: the lead was not processed. Log it as an
      // error and try the next campaign rather than lose the lead.
      const inactiveCampaign =
        tierOut.httpStatus === 502 && tierLog.errorFields?.length === 1 && tierLog.errorFields[0].startsWith('campaignName:');

      const priceDecline = tierLog.leadStatus === 'declined' && PRICE_DECLINE_REASONS.has(tierLog.declineReason);

      if (priceDecline || inactiveCampaign) {
        if (priceDecline) lastDecline = tierOut;
        out = tierOut;
        continue;
      }
      // A decline earlier on the ladder is a final answer for the consumer: if a lower
      // campaign then fails for another reason (busy, down, unreachable before sending),
      // report the decline instead of inviting a resubmit that would restart at the top.
      // A timeout (504) is kept: that lead may have been sold.
      out = lastDecline && tierOut.httpStatus !== 504 && tierOut.httpStatus !== 200 && tierOut.httpStatus !== 400 ? lastDecline : tierOut;
      break;
    }
    if (lastDecline && out.httpStatus === 502) out = lastDecline; // remaining campaigns were inactive

    const decided = tiers.findLast((t) => t.leadStatus);
    logger[level]('lead.submitted', {
      ...log,
      campaign: decided?.campaign,
      leadStatus: decided?.leadStatus,
      leadId: decided?.leadId,
      tiers,
      responseStatus: out.httpStatus,
      durationMs: Date.now() - started,
    });
    return sendResponse(res, out.httpStatus, out.status, out.message, out.data);
  });

  return router;
}
