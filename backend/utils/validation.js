import { STATES_AND_DISTRICTS, ALL_DISTRICTS, TN_DISTRICTS } from './locationData.js';
import { badRequest } from './httpErrors.js';

// ─── Field Length Limits ─────────────────────────────────────────────
const MAX_LENGTHS = {
  fullName: 100,
  email: 254,       // RFC 5321
  phone: 15,
  address: 500,
  district: 50,
  state: 50,
  salary: 50,
  companyName: 200,
  password: 128,
  note: 2000,
  institution: 200,
  course: 200,
  roleTitle: 100,
  salaryRange: 100,
  region: 50,
};

export { MAX_LENGTHS };

// ─── Core validators ─────────────────────────────────────────────────
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const PHONE_RE = /^[6-9]\d{9}$/;

export function isValidEmail(email) {
  const val = String(email || '').trim().toLowerCase();
  const emailRegex = /^[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}$/;
  if (!emailRegex.test(val) || val.length > MAX_LENGTHS.email) return false;

  const [localPart, domainPart] = val.split('@');
  if (localPart.length > 5 && !/[aeiouy]/.test(localPart)) return false;
  if (/([a-zA-Z0-9])\1{4,}/.test(localPart)) return false;

  const domainTypos = [
    'gamil.com', 'gamil.co', 'gmaill.com', 'gmaile.com', 'gmile.com', 'gmail.con', 'gmail.col',
    'yaho.com', 'yhoo.com', 'yahoo.co', 'hotmal.com', 'hotmale.com', 'outlok.com', 'outloock.com',
    'gamil.in', 'gamil.net', 'gamil.org', 'yaho.in', 'yahoo.con', 'hotmail.con'
  ];
  if (domainTypos.includes(domainPart)) return false;
  return true;
}

export function isValidPhone(phone, { required = false } = {}) {
  const digits = String(phone || '').replace(/\D/g, '');
  if (!digits) return !required;
  return PHONE_RE.test(digits);
}

export function normalizePhone(phone) {
  return String(phone || '').replace(/\D/g, '').slice(-10);
}

export function isValidDistrict(district) {
  if (!district) return true;
  return ALL_DISTRICTS.includes(district);
}

// ─── Enum whitelists (mirror the Prisma enums) ───────────────────────
export const CANDIDATE_STATUSES = [
  'NEW', 'PENDING_WIZARD', 'PENDING_ADMIN_CALL', 'CONTACT_ATTEMPTED', 'UNREACHABLE',
  'INTERESTED', 'NOT_INTERESTED', 'DOCUMENTS_PENDING', 'VERIFIED', 'SHORTLISTED',
  'INTERVIEW_SCHEDULED', 'SELECTED', 'PLACED', 'REJECTED_BY_EMPLOYER',
  'ON_HOLD', 'BLACKLISTED', 'INACTIVE',
];
export const CANDIDATE_SOURCES = ['USER_PORTAL', 'SUB_ADMIN', 'ADMIN', 'SUPER_ADMIN'];
export const EMPLOYER_STATUSES = ['PENDING_VERIFICATION', 'ACTIVE', 'REJECTED', 'SUSPENDED'];

/** Throws a 400 unless value is one of allowed. Returns value. */
export function requireOneOf(value, allowed, label) {
  if (!allowed.includes(value)) throw badRequest(`Invalid ${label}`);
  return value;
}

/**
 * Parses an optional date. Empty -> null. Invalid -> 400.
 * birthDate: must not be in the future and not before 1900.
 */
export function parseOptionalDate(value, label, { birthDate = false } = {}) {
  if (value === undefined || value === null || value === '') return null;
  const d = new Date(value);
  if (typeof value === 'object' || Number.isNaN(d.getTime())) throw badRequest(`Invalid ${label}`);
  if (birthDate && (d > new Date() || d.getUTCFullYear() < 1900)) throw badRequest(`Invalid ${label}`);
  return d;
}

/**
 * Parses an optional integer within [min, max]. Empty -> fallback. Out of range / not a number -> 400.
 */
export function parseIntInRange(value, { min, max, fallback, label }) {
  if (value === undefined || value === null || value === '') return fallback;
  const n = typeof value === 'number' ? value : Number(String(value).trim());
  if (!Number.isInteger(n) || n < min || n > max) {
    throw badRequest(`${label} must be a whole number between ${min} and ${max}`);
  }
  return n;
}

/** Throws a 400 if value is present but not a string (or exceeds maxLength). */
export function optionalString(value, label, maxLength = 500) {
  if (value === undefined || value === null) return value;
  if (typeof value !== 'string') throw badRequest(`${label} must be text`);
  if (value.length > maxLength) throw badRequest(`${label} must be at most ${maxLength} characters`);
  return value;
}

/** Throws a 400 if value is present but not an array of strings, or has too many items. */
export function optionalStringArray(value, label, { maxItems = 50, maxLength = 100 } = {}) {
  if (value === undefined || value === null) return value;
  if (!Array.isArray(value) || value.length > maxItems || value.some((v) => typeof v !== 'string' || v.length > maxLength)) {
    throw badRequest(`${label} must be a list of up to ${maxItems} text values`);
  }
  return value;
}

// ─── String sanitizer — strips HTML to prevent stored XSS ───────────
export function sanitizeString(value, maxLength = 500) {
  if (!value || typeof value !== 'string') return value;
  return value
    .replace(/<[^>]*>/g, '')   // Strip HTML tags
    .replace(/[<>]/g, '')      // Remove stray angle brackets
    .trim()
    .slice(0, maxLength);
}

// ─── Length enforcer ─────────────────────────────────────────────────
function checkLength(value, field, label) {
  const max = MAX_LENGTHS[field] || 500;
  if (value && typeof value === 'string' && value.length > max) {
    return `${label || field} must be at most ${max} characters`;
  }
  return null;
}

// ─── Admin account validation ────────────────────────────────────────
export function validateAdminAccountInput({ name, email, phone, password, region }, { editing = false, requireRegion = false } = {}) {
  const errors = [];
  const notText = Object.entries({ name, email, phone, password, region }).find(([, v]) => v !== undefined && v !== null && typeof v !== 'string');
  if (notText) return [`${notText[0]} must be text`];
  if (!name?.trim()) errors.push('Name is required');
  else {
    const lenErr = checkLength(name, 'fullName', 'Name');
    if (lenErr) errors.push(lenErr);
  }
  if (!email?.trim()) errors.push('Email is required');
  else if (!isValidEmail(email)) errors.push('Invalid email address');
  if (phone?.trim() && !isValidPhone(phone)) errors.push('Phone must be a valid 10-digit Indian mobile number');
  if (!editing && !password?.trim()) errors.push('Password is required');
  else if (password?.trim()) {
    if (password.length < 8) errors.push('Password must be at least 8 characters');
    if (password.length > MAX_LENGTHS.password) errors.push(`Password must be at most ${MAX_LENGTHS.password} characters`);
    if (!/[A-Z]/.test(password)) errors.push('Password must contain at least one uppercase letter');
    if (!/[a-z]/.test(password)) errors.push('Password must contain at least one lowercase letter');
    if (!/\d/.test(password)) errors.push('Password must contain at least one digit');
    if (!/[!@#$%^&*(),.?":{}|<>]/.test(password)) errors.push('Password must contain at least one special character');
  }
  if (requireRegion && region && !isValidDistrict(region)) errors.push('Invalid district selected');
  if (requireRegion && !region?.trim()) errors.push('District is required');
  return errors;
}

// ─── Candidate input validation ──────────────────────────────────────
export function validateCandidateInput(body) {
  const errors = [];

  // Type checks first, so later .trim()/.length calls can't crash on numbers/objects
  const stringFields = [
    'fullName', 'emailId', 'secondaryEmailId', 'presentAddress', 'permanentAddress',
    'presentDistrict', 'permanentDistrict', 'presentState', 'permanentState',
    'sex', 'maritalStatus', 'expectedSalary',
  ];
  const badType = stringFields.filter((f) => body[f] !== undefined && body[f] !== null && typeof body[f] !== 'string');
  if (badType.length) return [`${badType[0]} must be text`];
  for (const f of ['jobRoles', 'preferredDistricts', 'languagesKnown']) {
    if (body[f] !== undefined && body[f] !== null &&
        (!Array.isArray(body[f]) || body[f].length > 50 || body[f].some((v) => typeof v !== 'string' || v.length > 100))) {
      return [`${f} must be a list of up to 50 text values`];
    }
  }
  for (const f of ['education', 'technical', 'experience']) {
    if (body[f] !== undefined && body[f] !== null && (!Array.isArray(body[f]) || body[f].length > 30)) {
      return [`${f} must be a list of up to 30 entries`];
    }
  }

  if (!body.fullName?.trim()) errors.push('Full name is required');
  else {
    const lenErr = checkLength(body.fullName, 'fullName', 'Full name');
    if (lenErr) errors.push(lenErr);
  }
  if (!isValidPhone(body.phoneNumber1, { required: true })) {
    errors.push('Primary phone must be a valid 10-digit Indian mobile number');
  }
  ['phoneNumber2', 'familyPhonePrimary', 'familyPhoneBackup'].forEach((field) => {
    if (body[field] && !isValidPhone(body[field])) {
      errors.push(`${field} must be a valid 10-digit mobile number`);
    }
  });
  ['emailId', 'secondaryEmailId'].forEach((field) => {
    if (body[field]?.trim() && !isValidEmail(body[field])) errors.push(`Invalid ${field}`);
  });
  if (body.presentDistrict && !isValidDistrict(body.presentDistrict)) {
    errors.push('Invalid present district');
  }
  if (body.permanentDistrict && !isValidDistrict(body.permanentDistrict)) {
    errors.push('Invalid permanent district');
  }
  if (Array.isArray(body.preferredDistricts)) {
    const invalid = body.preferredDistricts.filter((d) => d !== 'All Locations' && !ALL_DISTRICTS.includes(d));
    if (invalid.length) errors.push('Invalid preferred district(s)');
  }

  // Address length checks
  ['presentAddress', 'permanentAddress'].forEach((field) => {
    const lenErr = checkLength(body[field], 'address', field);
    if (lenErr) errors.push(lenErr);
  });

  ['sex', 'maritalStatus'].forEach((field) => {
    if (body[field] && body[field].length > 20) errors.push(`${field} must be at most 20 characters`);
  });
  if (body.expectedSalary && body.expectedSalary.length > MAX_LENGTHS.salary) {
    errors.push(`expectedSalary must be at most ${MAX_LENGTHS.salary} characters`);
  }

  try {
    parseOptionalDate(body.dob, 'date of birth', { birthDate: true });
  } catch (err) {
    errors.push(err.message);
  }

  return errors;
}

// ─── Employer input validation ───────────────────────────────────────
export function validateEmployerInput({ companyName, email, phoneNumber, password }) {
  const errors = [];
  const notText = Object.entries({ companyName, email, phoneNumber, password }).find(([, v]) => v !== undefined && v !== null && typeof v !== 'string');
  if (notText) return [`${notText[0]} must be text`];
  if (!companyName?.trim()) errors.push('Company name is required');
  else {
    const lenErr = checkLength(companyName, 'companyName', 'Company name');
    if (lenErr) errors.push(lenErr);
  }
  if (!email?.trim()) errors.push('Email is required');
  else if (!isValidEmail(email)) errors.push('Invalid email address');
  if (!phoneNumber?.trim()) errors.push('Phone number is required');
  else if (!isValidPhone(phoneNumber, { required: true })) {
    errors.push('Phone must be a valid 10-digit Indian mobile number');
  }
  if (!password?.trim()) errors.push('Password is required');
  else if (password.length < 8) errors.push('Password must be at least 8 characters');
  else if (password.length > MAX_LENGTHS.password) errors.push(`Password must be at most ${MAX_LENGTHS.password} characters`);
  return errors;
}

/**
 * Map and sanitize candidate experience entries into Prisma createMany payloads.
 */
// ─── Job requirement input ───────────────────────────────────────────
// Lenient like before (numeric strings and "5 years" -> 5; junk -> default),
// but values must land in a sane range and the title is required.
function lenientInt(value, fallback) {
  if (value === undefined || value === null || value === '') return fallback;
  if (typeof value === 'number') return Number.isInteger(value) ? value : NaN;
  if (typeof value !== 'string') return NaN;
  const n = parseInt(value, 10);
  return Number.isNaN(n) ? fallback : n;
}

function rangedInt(value, { min, max, fallback, label }) {
  const n = lenientInt(value, fallback);
  if (n === undefined) return undefined;
  if (!Number.isInteger(n) || n < min || n > max) {
    throw badRequest(`${label} must be a whole number between ${min} and ${max}`);
  }
  return n;
}

const JOB_LIMITS = {
  expRequired: { min: 0, max: 50, label: 'Experience required' },
  vacanciesCount: { min: 1, max: 10000, label: 'Vacancies' },
  minAge: { min: 14, max: 100, label: 'Minimum age' },
  maxAge: { min: 14, max: 100, label: 'Maximum age' },
};

/**
 * Validates and normalises a job requirement payload.
 * partial=true (updates): missing fields stay undefined so Prisma leaves them unchanged,
 * and roleTitle is not required.
 */
export function buildJobData(job, { partial = false, roleTitleMax = 100 } = {}) {
  if (!job || typeof job !== 'object' || Array.isArray(job)) throw badRequest('Invalid job details');

  for (const f of ['roleTitle', 'salaryRange', 'maritalStatus', 'educationLevel']) {
    optionalString(job[f], f, 200);
  }
  if (job.location !== undefined && job.location !== null && typeof job.location !== 'string') {
    optionalStringArray(job.location, 'location', { maxItems: 50, maxLength: 100 });
  }

  const data = {};
  if (!partial || job.roleTitle !== undefined) {
    const title = sanitizeString(job.roleTitle || '', roleTitleMax);
    if (!title) throw badRequest('Role title is required');
    data.roleTitle = title;
  }
  if (!partial || job.salaryRange !== undefined) data.salaryRange = sanitizeString(job.salaryRange || '', MAX_LENGTHS.salaryRange);
  if (!partial || job.educationLevel !== undefined) data.educationLevel = sanitizeString(job.educationLevel || '', 200);
  if (job.maritalStatus !== undefined) data.maritalStatus = sanitizeString(job.maritalStatus, 50) || 'No Preference';
  if (Array.isArray(job.location)) data.location = job.location.map((l) => sanitizeString(l, 50)).filter(Boolean);
  else if (typeof job.location === 'string' && job.location) data.location = [sanitizeString(job.location, 50)];
  else if (!partial) data.location = [];

  const defaults = { expRequired: 0, vacanciesCount: 1, minAge: 18, maxAge: 99 };
  for (const [key, limits] of Object.entries(JOB_LIMITS)) {
    // In updates, an absent field is left unchanged; a cleared field ('') resets to the default (as before)
    const fallback = partial && job[key] === undefined ? undefined : defaults[key];
    const value = rangedInt(job[key], { ...limits, fallback });
    if (value !== undefined) data[key] = value;
  }
  if (data.minAge !== undefined && data.maxAge !== undefined && data.minAge > data.maxAge) {
    throw badRequest('Minimum age cannot be greater than maximum age');
  }
  return data;
}

export function buildCourseRows(candidateId, items) {
  if (!Array.isArray(items)) return [];
  return items
    .slice(0, 30)
    .filter((item) => item && typeof item === 'object' &&
      ((typeof item.institution === 'string' && item.institution.trim()) ||
       (typeof item.course === 'string' && item.course.trim())))
    .map((item) => ({
      candidateId,
      institution: typeof item.institution === 'string' ? (sanitizeString(item.institution, MAX_LENGTHS.institution) || '') : '',
      course: typeof item.course === 'string' ? (sanitizeString(item.course, MAX_LENGTHS.course) || '') : '',
    }));
}

export function buildExperienceRows(candidateId, items) {
  if (!Array.isArray(items)) return [];
  return items
    .slice(0, 30)
    .filter((item) => item?.institution && String(item.institution).trim())
    .map((item) => ({
      candidateId,
      institution: sanitizeString(String(item.institution), MAX_LENGTHS.institution) || '',
      role: (item.role || item.designation)
        ? (sanitizeString(String(item.role || item.designation), MAX_LENGTHS.roleTitle) || null)
        : null,
      fromYear: sanitizeString(String(item.fromYear || ''), 10) || '',
      toYear: sanitizeString(String(item.toYear || ''), 10) || '',
    }));
}
