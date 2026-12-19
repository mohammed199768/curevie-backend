/**
 * Words the voice assistant speaks for money and phone numbers, in Jordanian Arabic.
 * Ported from Sara (voice-worker/jod_words.py and phone_speech.py, default wording): every amount a tool returns
 * carries its own `spoken` words, so the model never reads digits or invents an amount.
 */

const UNITS = ['', 'واحد', 'اتنين', 'تلاتة', 'أربعة', 'خمسة', 'ستة', 'سبعة', 'تمانية', 'تسعة', 'عشرة'];
const CONSTRUCT = ['', '', '', 'تلات', 'أربع', 'خمس', 'ست', 'سبع', 'تمن', 'تسع', 'عشر'];
const TEENS = ['', 'احدعش', 'اطنعش', 'تلطعش', 'أربعطعش', 'خمسطعش', 'ستطعش', 'سبعطعش', 'تمنطعش', 'تسعطعش'];
const TENS = ['', '', 'عشرين', 'تلاتين', 'أربعين', 'خمسين', 'ستين', 'سبعين', 'ثمانين', 'تسعين'];
const HUNDREDS = ['', 'مية', 'ميتين', 'تلتمية', 'أربعمية', 'خمسمية', 'ستمية', 'سبعمية', 'تمنمية', 'تسعمية'];

const DINAR = ['دينار', 'دينارين', 'دنانير'];
const FILS = ['فلس', 'فلسين', 'فلوس'];
const QIRSH = ['قرش', 'قرشين', 'قروش'];
const DIGITS = ['صفر', ...UNITS.slice(1, 10)];

function belowHundred(n, beforeNoun) {
  if (n <= 10) return UNITS[n];
  if (n < 20) return TEENS[n - 10] + (beforeNoun ? 'ر' : '');
  const unit = n % 10;
  const tens = TENS[Math.floor(n / 10)];
  return unit ? `${UNITS[unit]} و${tens}` : tens;
}

function belowThousand(n, beforeNoun) {
  const parts = [];
  if (Math.floor(n / 100)) parts.push(HUNDREDS[Math.floor(n / 100)]);
  if (n % 100) parts.push(belowHundred(n % 100, beforeNoun));
  return parts.join(' و');
}

function shamiNumber(n, beforeNoun = false) {
  if (!Number.isInteger(n) || n < 1 || n > 999999) throw new RangeError('shamiNumber covers 1..999999');
  const thousands = Math.floor(n / 1000);
  const rest = n % 1000;
  const parts = [];
  if (thousands === 1) parts.push('ألف');
  else if (thousands === 2) parts.push('ألفين');
  else if (thousands >= 3 && thousands <= 10) parts.push(`${CONSTRUCT[thousands]} آلاف`);
  else if (thousands > 10) parts.push(`${belowThousand(thousands, true)} ألف`);
  if (rest) parts.push(belowThousand(rest, beforeNoun));
  return parts.join(' و');
}

function counted(n, [one, two, plural]) {
  if (n === 1) return one;
  if (n === 2) return two;
  if (n <= 10) return `${CONSTRUCT[n]} ${plural}`;
  const lastTwo = n % 100;
  const head = n - lastTwo;
  if (head > 0 && lastTwo >= 1 && lastTwo <= 10) {
    const tail = lastTwo === 1 ? one : lastTwo === 2 ? two : `${CONSTRUCT[lastTwo]} ${plural}`;
    return `${shamiNumber(head)} و${tail}`;
  }
  return `${shamiNumber(n, true)} ${one}`;
}

function remainder(fils) {
  const qirsh = Math.floor(fils / 10);
  const rest = fils % 10;
  const parts = [];
  if (qirsh) parts.push(counted(qirsh, QIRSH));
  if (rest) parts.push(counted(rest, FILS));
  return parts.join(' و');
}

/** Words for an amount in fils (1 JOD = 1000 fils), e.g. 2500 → «دينارين ونص». Never rounds, never a digit. */
function spokenJodFils(minor) {
  if (!Number.isInteger(minor) || minor < 0 || minor > 999999999) {
    throw new RangeError('a JOD amount is a non-negative integer number of fils');
  }
  if (minor === 0) return 'صفر دينار';
  const dinars = Math.floor(minor / 1000);
  const fils = minor % 1000;
  if (fils === 0) return counted(dinars, DINAR);
  if (fils === 500) return dinars ? `${counted(dinars, DINAR)} ونص` : 'نص دينار';
  if (fils === 250) return dinars ? `${counted(dinars, DINAR)} وربع` : 'ربع دينار';
  const rest = remainder(fils);
  return dinars ? `${counted(dinars, DINAR)} و${rest}` : rest;
}

/** Words for a JOD amount given as a number of dinars (12.5 → «اطنعشر دينار ونص»). */
function spokenJod(amount) {
  return spokenJodFils(Math.round(Number(amount) * 1000));
}

/** A Jordanian mobile spoken digit by digit in the local 3-3-4 form, never «+962»: «صفر سبعة تسعة، ...». */
function spokenPhone(phone) {
  const digits = String(phone || '').replace(/\D/g, '');
  let local = null;
  if (/^9627[789]\d{7}$/.test(digits)) local = `0${digits.slice(3)}`;
  else if (/^07[789]\d{7}$/.test(digits)) local = digits;
  if (!local) return null;
  const say = (part) => [...part].map((d) => DIGITS[Number(d)]).join(' ');
  return [local.slice(0, 3), local.slice(3, 6), local.slice(6)].map(say).join('، ');
}

/** The local form of a Jordanian mobile shown on screen and in read-backs: 0791234567. */
function localPhone(phone) {
  const digits = String(phone || '').replace(/\D/g, '');
  if (/^9627[789]\d{7}$/.test(digits)) return `0${digits.slice(3)}`;
  if (/^07[789]\d{7}$/.test(digits)) return digits;
  return null;
}

module.exports = { spokenJod, spokenJodFils, spokenPhone, localPhone, shamiNumber };
