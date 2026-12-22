// Basic checks only: presence and JSON types. Detailed format rules (SSN, routing
// number, dates, enums...) are left to Freshway, whose errors are passed back per field.

// Fields the frontend sends. Anything else in the request body is dropped.
// Server-filled fields (campaignName, submittedAt, consentAt, consentLanguage,
// ipAddress, userAgent) are not listed: the server always sets them itself.
const FIELDS = {
  // Attribution
  subId: { type: 'string' },

  // Identity and contact
  firstName: { type: 'string', required: true },
  middleName: { type: 'string' },
  lastName: { type: 'string', required: true },
  email: { type: 'string', required: true },
  phone: { type: 'string', required: true },
  homePhone: { type: 'string' },
  ssn: { type: 'string', required: true },
  dateOfBirth: { type: 'string', required: true },
  gender: { type: 'string', required: true },
  driversLicense: { type: 'string', required: true },
  driversLicenseState: { type: 'string', required: true },
  isMilitary: { type: 'boolean', required: true },
  bestTimeToCall: { type: 'string' },

  // Address
  address1: { type: 'string', required: true },
  address2: { type: 'string' },
  city: { type: 'string', required: true },
  state: { type: 'string', required: true },
  postalCode: { type: 'string', required: true },
  residenceType: { type: 'string', required: true },
  monthsAtResidence: { type: 'integer', required: true },

  // Loan request
  loanAmount: { type: 'number', required: true },
  loanPurpose: { type: 'string', required: true },
  creditRating: { type: 'string', required: true },
  debtAmount: { type: 'number' },
  ownVehicle: { type: 'boolean', required: true },
  hasCosigner: { type: 'boolean' },

  // Employment and income
  employerName: { type: 'string', required: true },
  employmentPosition: { type: 'string', required: true },
  monthsEmployed: { type: 'integer', required: true },
  employmentHireDate: { type: 'string' },
  workPhone: { type: 'string', required: true },
  workPhoneExtension: { type: 'string' },
  employerAddress: { type: 'string' },
  employerCity: { type: 'string' },
  employerState: { type: 'string' },
  employerPostalCode: { type: 'string' },
  incomeSource: { type: 'string', required: true },
  monthlyNetIncome: { type: 'number', required: true },
  payFrequency: { type: 'string', required: true },
  payDate1: { type: 'string', required: true },
  payDate2: { type: 'string', required: true },

  // Banking
  bankName: { type: 'string', required: true },
  bankAccount: { type: 'string', required: true },
  routingNumber: { type: 'string', required: true },
  accountType: { type: 'string', required: true },
  directDeposit: { type: 'boolean', required: true },
  monthsAtBank: { type: 'integer', required: true },

  // Opt-ins
  debtOptIn: { type: 'boolean' },
  creditScoreOptIn: { type: 'boolean' },
  creditRepairOptIn: { type: 'boolean' },
  creditReportOptIn: { type: 'boolean' },

  // Consent and provenance
  consent: { type: 'boolean', required: true },
  trustedFormCertificateUrl: { type: 'string' },
  landingPageUrl: { type: 'string' }, // required unless LANDING_PAGE_URL is set
};

function typeMatches(type, value) {
  switch (type) {
    case 'string':
      return typeof value === 'string';
    case 'boolean':
      return typeof value === 'boolean';
    case 'number':
      return typeof value === 'number' && Number.isFinite(value);
    case 'integer':
      return Number.isInteger(value);
    default:
      return false;
  }
}

const TYPE_LABEL = { string: 'a string', boolean: 'true or false', number: 'a number', integer: 'a whole number' };

/**
 * @returns {{ lead: object, errors: Array<{field: string, code: string, message: string}> }}
 */
export function validateLead(body, { landingPageUrlFallback } = {}) {
  const errors = [];
  const lead = {};

  if (body === null || typeof body !== 'object' || Array.isArray(body)) {
    return { lead, errors: [{ field: '', code: 'invalidFormat', message: 'Request body must be a JSON object.' }] };
  }

  for (const [field, rule] of Object.entries(FIELDS)) {
    let value = body[field];
    if (typeof value === 'string') value = value.trim();

    const missing = value === undefined || value === null || value === '';
    const isRequired = rule.required || (field === 'landingPageUrl' && !landingPageUrlFallback);

    if (missing) {
      if (isRequired) errors.push({ field, code: 'required', message: `${field} is required.` });
      continue;
    }
    if (!typeMatches(rule.type, value)) {
      errors.push({ field, code: 'invalidFormat', message: `${field} must be ${TYPE_LABEL[rule.type]}.` });
      continue;
    }
    lead[field] = value;
  }

  if (lead.consent === false) {
    errors.push({ field: 'consent', code: 'notAllowedValue', message: 'You must agree to the consent terms to continue.' });
  }

  if (lead.dateOfBirth !== undefined && parseDate(lead.dateOfBirth) === null) {
    errors.push({ field: 'dateOfBirth', code: 'invalidFormat', message: 'dateOfBirth must be a valid date in YYYY-MM-DD format.' });
  }

  return { lead, errors };
}

// ---- Eligibility rules ----
export const ELIGIBILITY = {
  minAgeYears: 18,
  minMonthlyNetIncome: 1000,
  minMonthsEmployed: 3,
};

/** Parses a strict YYYY-MM-DD date; returns {y, m, d} or null if invalid. */
function parseDate(value) {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!match) return null;
  const [y, m, d] = match.slice(1).map(Number);
  const date = new Date(Date.UTC(y, m - 1, d));
  if (date.getUTCFullYear() !== y || date.getUTCMonth() !== m - 1 || date.getUTCDate() !== d) return null;
  return { y, m, d };
}

export function ageOn(dob, today) {
  let age = today.getUTCFullYear() - dob.y;
  const month = today.getUTCMonth() + 1;
  if (month < dob.m || (month === dob.m && today.getUTCDate() < dob.d)) age--;
  return age;
}

/**
 * Business rules, run after validateLead() has passed.
 * @returns {Array<{field: string, code: 'notEligible', message: string}>}
 */
export function checkEligibility(lead, today = new Date()) {
  const errors = [];

  const dob = parseDate(lead.dateOfBirth);
  if (dob && ageOn(dob, today) < ELIGIBILITY.minAgeYears) {
    errors.push({ field: 'dateOfBirth', code: 'notEligible', message: `You must be at least ${ELIGIBILITY.minAgeYears} years old.` });
  }
  if (lead.monthlyNetIncome < ELIGIBILITY.minMonthlyNetIncome) {
    errors.push({
      field: 'monthlyNetIncome',
      code: 'notEligible',
      message: `Monthly net income must be at least $${ELIGIBILITY.minMonthlyNetIncome.toLocaleString('en-US')}.`,
    });
  }
  if (lead.monthsEmployed < ELIGIBILITY.minMonthsEmployed) {
    errors.push({
      field: 'monthsEmployed',
      code: 'notEligible',
      message: `You must have been employed for at least ${ELIGIBILITY.minMonthsEmployed} months.`,
    });
  }

  return errors;
}
