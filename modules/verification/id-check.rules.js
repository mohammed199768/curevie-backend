/**
 * Pure rules for an ID document check (no I/O; unit tested in tests/idcheck.unit.test.js).
 *
 * Input: the MRZ parsed by the `mrz` package (fields + check-digit validity) and what the patient told us.
 * Output: VERIFIED, or FAILED with reasons. The MRZ is the source of truth: Arabic text on the card front is
 * not read (OCR is not reliable enough there); the admin sees the photo itself.
 */
const ID_CHECK_STATUS = Object.freeze({
  VERIFIED: 'VERIFIED',
  FAILED: 'FAILED',
  UNCHECKED: 'UNCHECKED',
  APPROVED: 'APPROVED',
});

/** A check with one of these statuses lets the patient order. */
const ACCEPTED_STATUSES = Object.freeze([ID_CHECK_STATUS.VERIFIED, ID_CHECK_STATUS.APPROVED, ID_CHECK_STATUS.UNCHECKED]);

const ID_CHECK_REASONS = Object.freeze({
  NOT_AN_ID: 'NOT_AN_ID', // no machine-readable zone found, or not an identity document (e.g. a visa)
  INVALID_DOCUMENT: 'INVALID_DOCUMENT', // the zone was read but its check digits / codes do not add up
  EXPIRED: 'EXPIRED',
  BIRTH_DATE_MISMATCH: 'BIRTH_DATE_MISMATCH',
  SEX_MISMATCH: 'SEX_MISMATCH',
  NAME_MISMATCH: 'NAME_MISMATCH',
  UNDERAGE: 'UNDERAGE',
});

const ADULT_AGE = 18;

const isAccepted = (status) => ACCEPTED_STATUSES.includes(status);

function documentType(code) {
  const first = String(code || '').charAt(0);
  if (first === 'P') return 'PASSPORT';
  if (first === 'I' || first === 'A' || first === 'C') return 'ID_CARD';
  return null; // visas and anything else are not identity documents
}

/** YYMMDD -> YYYY-MM-DD (null when not a real date). Birth dates are never in the future; expiry is 20YY. */
function mrzDate(value, kind, today) {
  if (!/^\d{6}$/.test(String(value || ''))) return null;
  const yy = Number(value.slice(0, 2));
  const month = Number(value.slice(2, 4));
  const day = Number(value.slice(4, 6));
  const currentYY = today.getUTCFullYear() % 100;
  const year = kind === 'birth' ? (yy > currentYY ? 1900 + yy : 2000 + yy) : 2000 + yy;
  const date = new Date(Date.UTC(year, month - 1, day));
  if (date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) return null;
  return date.toISOString().slice(0, 10);
}

const isoToday = (today) => today.toISOString().slice(0, 10);

function ageOn(birthIso, today) {
  const [y, m, d] = birthIso.split('-').map(Number);
  let age = today.getUTCFullYear() - y;
  if (today.getUTCMonth() + 1 < m || (today.getUTCMonth() + 1 === m && today.getUTCDate() < d)) age -= 1;
  return age;
}

const clean = (value) => (value ? String(value).trim() : '') || null;

/** The fields worth keeping from a parsed MRZ, in the shape stored in id_checks. */
function documentFrom(parsed, today) {
  const f = parsed.fields || {};
  const optional = `${f.optional1 || ''} ${f.optional2 || ''}`;
  const sex = f.sex === 'male' || f.sex === 'female' ? f.sex : null;
  return {
    document_type: documentType(f.documentCode),
    document_number: clean(f.documentNumber),
    // Shown only when the optional data holds exactly a 10-digit number (Jordanian national numbers).
    national_number: (optional.match(/(?<!\d)\d{10}(?!\d)/) || [null])[0],
    surname: clean(f.lastName),
    given_names: clean(f.firstName),
    nationality: clean(f.nationality),
    issuing_state: clean(f.issuingState),
    birth_date: mrzDate(f.birthDate, 'birth', today),
    expiry_date: mrzDate(f.expirationDate, 'expiry', today),
    sex,
  };
}

// --- Names: the MRZ holds Latin capitals; only Latin names typed by the patient can be compared. ---
const NAME_PARTICLES = new Set(['AL', 'EL', 'BIN', 'BINT', 'IBN']);

function nameTokens(value) {
  return String(value || '')
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toUpperCase()
    .replace(/[^A-Z]+/g, ' ')
    .split(' ')
    .map((token) => (token.length > 4 && /^(AL|EL)/.test(token) ? token.slice(2) : token))
    .filter((token) => token.length >= 2 && !NAME_PARTICLES.has(token));
}

const isLatinName = (value) => /[A-Za-z]/.test(String(value || '')) && !/[؀-ۿ]/.test(String(value || ''));

/** Edit distance, stopping early once it is above `max` (strings here are a few letters long). */
function withinEdits(a, b, max) {
  if (Math.abs(a.length - b.length) > max) return false;
  let previous = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i += 1) {
    const current = [i];
    let rowMin = i;
    for (let j = 1; j <= b.length; j += 1) {
      current[j] = Math.min(previous[j] + 1, current[j - 1] + 1, previous[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
      rowMin = Math.min(rowMin, current[j]);
    }
    if (rowMin > max) return false;
    previous = current;
  }
  return previous[b.length] <= max;
}

// Equal, a truncated form (TD1 cuts long names), or a spelling variant (MOHAMMAD / MUHAMMAD / MOHAMMED).
function tokensMatch(typed, onDocument) {
  if (typed === onDocument) return true;
  const shorter = typed.length < onDocument.length ? typed : onDocument;
  const longer = shorter === typed ? onDocument : typed;
  if (shorter.length >= 4 && longer.startsWith(shorter)) return true;
  const allowed = shorter.length >= 7 ? 2 : shorter.length >= 4 ? 1 : 0;
  return allowed > 0 && withinEdits(typed, onDocument, allowed);
}

/** At least two of the typed names (or all, if fewer) appear on the document. */
function namesMatch(typedName, document) {
  const typed = nameTokens(typedName);
  if (!typed.length) return true;
  const onDocument = nameTokens(`${document.given_names || ''} ${document.surname || ''}`);
  const matched = typed.filter((token) => onDocument.some((other) => tokensMatch(token, other))).length;
  return matched >= Math.min(2, typed.length);
}

/**
 * @param {object|null} parsed    result of parseMrz(); null when there was no MRZ text
 * @param {{ birthDate?: string, sex?: string, name?: string, requireAdult?: boolean }} expected
 * @param {Date} [today]
 * @returns {{ status: string, reasons: string[], document: object|null }}
 */
function evaluate(parsed, expected = {}, today = new Date()) {
  const failed = (reasons, document = null) => ({ status: ID_CHECK_STATUS.FAILED, reasons, document });
  if (!parsed || !parsed.fields) return failed([ID_CHECK_REASONS.NOT_AN_ID]);

  const document = documentFrom(parsed, today);
  if (!document.document_type) return failed([ID_CHECK_REASONS.NOT_AN_ID], document);
  // Wrong check digits mean the text cannot be trusted: no point comparing it with anything.
  if (!parsed.valid || !document.birth_date || !document.expiry_date) {
    return failed([ID_CHECK_REASONS.INVALID_DOCUMENT], document);
  }

  const reasons = [];
  if (document.expiry_date < isoToday(today)) reasons.push(ID_CHECK_REASONS.EXPIRED);
  if (expected.birthDate && expected.birthDate !== document.birth_date) reasons.push(ID_CHECK_REASONS.BIRTH_DATE_MISMATCH);
  const expectedSex = String(expected.sex || '').toLowerCase();
  if ((expectedSex === 'male' || expectedSex === 'female') && document.sex && document.sex !== expectedSex) {
    reasons.push(ID_CHECK_REASONS.SEX_MISMATCH);
  }
  if (expected.name && isLatinName(expected.name) && !namesMatch(expected.name, document)) {
    reasons.push(ID_CHECK_REASONS.NAME_MISMATCH);
  }
  if (expected.requireAdult && ageOn(document.birth_date, today) < ADULT_AGE) reasons.push(ID_CHECK_REASONS.UNDERAGE);

  return reasons.length ? failed(reasons, document) : { status: ID_CHECK_STATUS.VERIFIED, reasons, document };
}

module.exports = {
  ID_CHECK_STATUS,
  ID_CHECK_REASONS,
  ACCEPTED_STATUSES,
  isAccepted,
  evaluate,
  namesMatch,
  mrzDate,
};
