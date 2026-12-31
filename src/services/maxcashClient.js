import { Agent, fetch } from 'undici';

// MaxCash "hybrid" leads (personal, payday, installment): one JSON POST per lead.
// The API key goes in the body, not a header. Docs: MaxCash API · Hybrid Leads.

export class MaxcashNetworkError extends Error {
  constructor(cause, { timedOut, attempts }) {
    super(timedOut ? 'MaxCash request timed out' : 'MaxCash request failed', { cause });
    this.name = 'MaxcashNetworkError';
    this.timedOut = timedOut;
    this.attempts = attempts;
    this.code = timedOut ? 'TIMEOUT' : (errorCode(cause) ?? cause?.name);
  }
}

// Errors that happen before the request reaches MaxCash, so a retry cannot submit the lead twice.
const PRE_SEND_ERROR_CODES = new Set(['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'ENETUNREACH', 'EHOSTUNREACH', 'UND_ERR_CONNECT_TIMEOUT']);

function errorCode(err) {
  const code = err?.cause?.code ?? err?.code;
  return typeof code === 'string' ? code : undefined;
}

const isTimeout = (err) => err?.name === 'TimeoutError' || err?.cause?.name === 'TimeoutError';
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// The fixed "no vehicle" block MaxCash requires on every hybrid lead. Never change these values.
export const HYBRID_VEHICLE = Object.freeze({
  vehicle_owned: 0,
  vehicle_mileage: 1000000,
  vehicle_year: 1990,
  vehicle_model_id: 1000001,
});

// Form values (the same ones Freshway takes) -> MaxCash values.
const INCOME_SOURCE = {
  fullTime: 'employment',
  partTime: 'employment',
  selfEmployed: 'employment',
  socialSecurity: 'socialSecurity',
  pension: 'retirement',
  unemployed: 'unemployment',
  benefits: 'other',
  other: 'other',
};
const PAY_PERIOD = { weekly: 'weekly', biweekly: 'biWeekly', twiceMonthly: 'semiMonthly', monthly: 'monthly' };
const OWN_RENT = { own: 'own', rent: 'rent' };

const digits = (v) => String(v ?? '').replace(/\D/g, '');

/** source_url is limited to 100 characters: fall back to the site's home page. */
function sourceUrl(url) {
  if (!url) return undefined;
  if (url.length <= 100) return url;
  try {
    return new URL(url).origin;
  } catch {
    return undefined;
  }
}

/** Drops undefined values so optional fields we don't have are left out, not sent empty. */
const compact = (o) => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined && v !== ''));

/**
 * Builds the MaxCash request body from the lead the route has validated (Freshway field names).
 * SSN, bank account and routing numbers are not part of the MaxCash format and are not sent.
 */
export function toMaxcashBody(lead, { apiKey, testMode, requestId }) {
  const months = (n) => (Number.isInteger(n) && n >= 0 ? { years: Math.floor(n / 12), months: n % 12 } : {});
  const residence = months(lead.monthsAtResidence);
  const employer = months(lead.monthsEmployed);

  const analytics = [{ name: 'RequestID', data: requestId }];
  if (lead.subId) analytics.push({ name: 'SubID', data: String(lead.subId).replace(/[^\w-]/g, '').slice(0, 100) });

  return {
    api_key: apiKey,
    test_mode: testMode ? 1 : 0,
    Application: compact({
      application_type_id: 1,
      requested_loan_amount: Number.isFinite(lead.loanAmount) ? Math.round(lead.loanAmount) : undefined,
      source_url: sourceUrl(lead.landingPageUrl),
    }),
    ApplicationApplicant: compact({
      first_name: lead.firstName,
      last_name: lead.lastName,
      phone: digits(lead.phone),
      email: lead.email,
      // The consent the consumer must tick covers calls AND text messages.
      sms: lead.consent === true ? 1 : 0,
      address_1: lead.address1,
      city: lead.city,
      state: lead.state,
      zip_code: lead.postalCode,
      monthly_income: Number.isFinite(lead.monthlyNetIncome) ? Math.round(lead.monthlyNetIncome) : undefined,
      phone_2: lead.homePhone ? digits(lead.homePhone) : undefined,
      phone_3: lead.workPhone ? digits(lead.workPhone) : undefined,
      dob: lead.dateOfBirth,
      own_rent: lead.residenceType ? (OWN_RENT[lead.residenceType] ?? 'other') : undefined,
      years_at_residence: residence.years,
      months_at_residence: residence.months,
      license_number: lead.driversLicense,
      license_state: lead.driversLicenseState,
      active_military: typeof lead.isMilitary === 'boolean' ? (lead.isMilitary ? 1 : 0) : undefined,
      income_source: lead.incomeSource ? (INCOME_SOURCE[lead.incomeSource] ?? 'other') : undefined,
      employer_name: lead.employerName,
      years_at_employer: employer.years,
      months_at_employer: employer.months,
      // Direct deposit goes into the account type given; otherwise they are paid by cheque.
      pay_method: lead.directDeposit === true ? lead.accountType : lead.directDeposit === false ? 'paper' : undefined,
      pay_period: PAY_PERIOD[lead.payFrequency],
      first_pay_date: lead.payDate1,
      second_pay_date: lead.payDate2,
      bank_name: lead.bankName,
      bank_account_type: lead.accountType,
    }),
    ApplicationVehicle: { ...HYBRID_VEHICLE },
    ApplicationAnalytic: analytics,
  };
}

/** The body as written to the request log: the API key is never logged, the licence is masked. */
function forLog(body, fullPii) {
  const applicant = { ...body.ApplicationApplicant };
  if (!fullPii && applicant.license_number) {
    const s = String(applicant.license_number);
    applicant.license_number = s.length <= 4 ? '****' : `${'*'.repeat(s.length - 4)}${s.slice(-4)}`;
  }
  return { ...body, api_key: '[hidden]', ApplicationApplicant: applicant };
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

const NO_LOG = { request: async () => {}, response: async () => {}, noResponse: async () => {} };

export function createMaxcashClient(config, { log = NO_LOG } = {}) {
  const { maxcashUrl, maxcashApiKey, maxcashTestMode, maxcashConnectTimeoutMs, maxcashReadTimeoutMs, maxcashMaxAttempts, freshwayLogFullPii: logFullPii } = config;
  const dispatcher = new Agent({ connect: { timeout: maxcashConnectTimeoutMs } });

  /**
   * Posts one lead. Resolves with MaxCash's HTTP status and parsed body, or rejects with
   * MaxcashNetworkError when no answer arrived. Only errors before sending are retried.
   */
  async function submitLead(lead, { requestId }) {
    const body = toMaxcashBody(lead, { apiKey: maxcashApiKey, testMode: maxcashTestMode, requestId });
    for (let attempt = 1; ; attempt++) {
      await log.request(requestId, attempt, maxcashUrl, forLog(body, logFullPii));
      const started = Date.now();
      let res;
      try {
        res = await fetch(maxcashUrl, {
          method: 'POST',
          dispatcher,
          headers: { 'Content-Type': 'application/json; charset=utf-8', Accept: 'application/json' },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(maxcashReadTimeoutMs),
        });
      } catch (err) {
        await log.noResponse(requestId, attempt, errorCode(err) ?? err?.name, isTimeout(err), Date.now() - started);
        if (PRE_SEND_ERROR_CODES.has(errorCode(err)) && attempt < maxcashMaxAttempts) {
          await sleep(1000 * attempt);
          continue;
        }
        throw new MaxcashNetworkError(err, { timedOut: isTimeout(err), attempts: attempt });
      }

      let resBody;
      try {
        resBody = await readBody(res);
      } catch (err) {
        await log.noResponse(requestId, attempt, `body: ${errorCode(err) ?? err?.name}`, isTimeout(err), Date.now() - started);
        throw new MaxcashNetworkError(err, { timedOut: isTimeout(err), attempts: attempt });
      }
      const headers = res.headers.has('content-type') ? { 'content-type': res.headers.get('content-type') } : {};
      await log.response(requestId, attempt, res.status, headers, resBody, Date.now() - started);
      return { httpStatus: res.status, body: resBody, attempts: attempt };
    }
  }

  return { submitLead, close: () => dispatcher.close() };
}

// MaxCash field (section.field) -> the form's field name, so the frontend can highlight it.
const FORM_FIELD = {
  first_name: 'firstName',
  last_name: 'lastName',
  phone: 'phone',
  email: 'email',
  address_1: 'address1',
  city: 'city',
  state: 'state',
  zip_code: 'postalCode',
  monthly_income: 'monthlyNetIncome',
  phone_2: 'homePhone',
  phone_3: 'workPhone',
  dob: 'dateOfBirth',
  own_rent: 'residenceType',
  years_at_residence: 'monthsAtResidence',
  months_at_residence: 'monthsAtResidence',
  license_number: 'driversLicense',
  license_state: 'driversLicenseState',
  active_military: 'isMilitary',
  income_source: 'incomeSource',
  employer_name: 'employerName',
  years_at_employer: 'monthsEmployed',
  months_at_employer: 'monthsEmployed',
  pay_period: 'payFrequency',
  first_pay_date: 'payDate1',
  second_pay_date: 'payDate2',
  bank_name: 'bankName',
  bank_account_type: 'accountType',
  pay_method: 'directDeposit',
  requested_loan_amount: 'loanAmount',
};

/**
 * Field errors from a "fail" answer, e.g. {"ApplicationApplicant": {"phone": ["Please enter a valid phone number"]}}.
 * @returns {Array<{section: string, field: string, formField?: string, message: string}>}
 */
export function maxcashFieldErrors(data) {
  const out = [];
  if (!data || typeof data !== 'object' || Array.isArray(data)) return out;
  for (const [section, fields] of Object.entries(data)) {
    if (!fields || typeof fields !== 'object' || Array.isArray(fields)) continue;
    for (const [field, messages] of Object.entries(fields)) {
      const list = Array.isArray(messages) ? messages : [messages];
      const message = list.filter((m) => typeof m === 'string').join(' ') || 'Invalid value.';
      const formField = section === 'ApplicationApplicant' || section === 'Application' ? FORM_FIELD[field] : undefined;
      out.push({ section, field, formField, message });
    }
  }
  return out;
}
