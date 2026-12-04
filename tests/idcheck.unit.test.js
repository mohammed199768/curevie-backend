// ID document check: MRZ parsing (real `mrz` package), the decision rules, and the reader client against a
// stand-in reading service. npm run test:unit
const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');

const { evaluate, namesMatch, mrzDate, isAccepted, ID_CHECK_STATUS } = require('../modules/verification/id-check.rules');
const idcheck = require('../utils/idcheck');

const { td1, td3 } = require('./helpers/mrz');

const TODAY = new Date('2026-12-04T10:00:00Z');
const parse = (lines) => idcheck.parseMrz(lines);
const check = async (lines, expected) => evaluate(await parse(lines), expected, TODAY);

test('a valid Jordanian ID that matches the account is verified, and its details are read', async () => {
  const result = await check(td1(), { birthDate: '1990-01-15', sex: 'male', name: 'محمد خليل' });
  assert.equal(result.status, ID_CHECK_STATUS.VERIFIED, JSON.stringify(result.reasons));
  assert.deepEqual(result.reasons, []);
  assert.equal(result.document.document_type, 'ID_CARD');
  assert.equal(result.document.document_number, 'AB1234567');
  assert.equal(result.document.national_number, '9871234567');
  assert.equal(result.document.surname, 'KHALIL');
  assert.equal(result.document.given_names, 'MUHAMMAD AHMAD');
  assert.equal(result.document.birth_date, '1990-01-15');
  assert.equal(result.document.expiry_date, '2030-01-15');
  assert.equal(result.document.sex, 'male');
  assert.equal(result.document.nationality, 'JOR');
});

test('a passport photo page is accepted too', async () => {
  const result = await check(td3(), { birthDate: '1985-12-31', sex: 'female' });
  assert.equal(result.status, 'VERIFIED', JSON.stringify(result.reasons));
  assert.equal(result.document.document_type, 'PASSPORT');
  assert.equal(result.document.national_number, null, 'no 10-digit number in the optional data');
});

test('a wrong check digit means the document cannot be trusted', async () => {
  const result = await check(td1({ breakDigit: true }), {});
  assert.equal(result.status, 'FAILED');
  assert.deepEqual(result.reasons, ['INVALID_DOCUMENT']);
});

test('no machine-readable zone means it is not an ID', async () => {
  assert.deepEqual((await check([], {})).reasons, ['NOT_AN_ID']);
  assert.deepEqual(evaluate(null, {}, TODAY).reasons, ['NOT_AN_ID']);
  assert.deepEqual((await check(['HELLO WORLD'], {})).reasons, ['NOT_AN_ID']);
});

test('expired, other birth date, other sex and under 18 are each reported', async () => {
  assert.deepEqual((await check(td1({ expiry: '251231' }), {})).reasons, ['EXPIRED']);
  assert.deepEqual((await check(td1(), { birthDate: '1991-01-15' })).reasons, ['BIRTH_DATE_MISMATCH']);
  assert.deepEqual((await check(td1(), { sex: 'female' })).reasons, ['SEX_MISMATCH']);
  assert.deepEqual((await check(td1({ birth: '120101' }), { requireAdult: true })).reasons, ['UNDERAGE']);
  assert.deepEqual((await check(td1({ birth: '081204' }), { requireAdult: true })).reasons, [], 'exactly 18 today');
  const several = await check(td1({ expiry: '200101' }), { birthDate: '1980-01-01', sex: 'female' });
  assert.deepEqual(several.reasons, ['EXPIRED', 'BIRTH_DATE_MISMATCH', 'SEX_MISMATCH']);
});

test('an empty or "other" gender on the account is not compared', async () => {
  assert.equal((await check(td1(), { sex: 'other' })).status, 'VERIFIED');
  assert.equal((await check(td1(), { sex: null, birthDate: null })).status, 'VERIFIED');
});

test('names: Latin names are compared loosely, Arabic names are left to the admin', () => {
  const doc = { surname: 'KHALIL', given_names: 'MUHAMMAD AHMAD' };
  assert.equal(namesMatch('Mohammed Ahmad Khalil', doc), true, 'spelling variants');
  assert.equal(namesMatch('Mohammad Al-Khalil', doc), true, 'Al- prefix');
  assert.equal(namesMatch('John Smith', doc), false);
  assert.equal(namesMatch('Khalil', doc), true, 'one typed name only');
  assert.equal(namesMatch('Abdulrahman Saleh', { surname: 'SALEH', given_names: 'ABDULRAHM' }), true, 'truncated on the card');
});

test('a Latin name that does not match fails the check; an Arabic one is not compared', async () => {
  assert.deepEqual((await check(td1(), { name: 'John Smith' })).reasons, ['NAME_MISMATCH']);
  assert.equal((await check(td1(), { name: 'جون سميث' })).status, 'VERIFIED');
});

test('dates: two-digit years, impossible dates', () => {
  assert.equal(mrzDate('991231', 'birth', TODAY), '1999-12-31');
  assert.equal(mrzDate('010203', 'birth', TODAY), '2001-02-03');
  assert.equal(mrzDate('300115', 'expiry', TODAY), '2030-01-15');
  assert.equal(mrzDate('901315', 'birth', TODAY), null);
  assert.equal(mrzDate('900230', 'birth', TODAY), null);
});

test('which statuses let the patient order', () => {
  assert.equal(isAccepted('VERIFIED'), true);
  assert.equal(isAccepted('APPROVED'), true);
  assert.equal(isAccepted('UNCHECKED'), true);
  assert.equal(isAccepted('FAILED'), false);
});

// --- The client of the reading service ---
let calls = 0;
let concurrent = 0;
let maxConcurrent = 0;
const reader = http.createServer((req, res) => {
  const chunks = [];
  req.on('data', (c) => chunks.push(c)).on('end', () => {
    calls += 1;
    concurrent += 1;
    maxConcurrent = Math.max(maxConcurrent, concurrent);
    const body = Buffer.concat(chunks).toString();
    setTimeout(() => {
      concurrent -= 1;
      res.setHeader('Content-Type', 'application/json');
      if (body === 'down') {
        res.statusCode = 503;
        return res.end('{}');
      }
      if (body === 'boom') {
        res.statusCode = 500;
        return res.end(JSON.stringify({ error: 'READ_FAILED' }));
      }
      return res.end(JSON.stringify(body === 'id'
        ? { found: true, mrz_text: td1().join('\n'), mrz_type: 'TD1' }
        : { found: false, mrz_text: null }));
    }, 30);
  });
});
after(() => reader.close());

test('reader client: reads, reports "not found", unreadable vs unavailable, runs at most two at once', async () => {
  await new Promise((resolve) => reader.listen(0, resolve));
  process.env.IDCHECK_URL = `http://127.0.0.1:${reader.address().port}/`;

  const ok = await idcheck.readMrz(Buffer.from('id'));
  assert.equal(ok.available, true);
  assert.equal(ok.found, true);
  assert.deepEqual(ok.lines, td1());
  assert.equal((await idcheck.readMrz(Buffer.from('cat'))).found, false);
  assert.deepEqual(await idcheck.readMrz(Buffer.from('boom')), { available: true, found: false, lines: [] },
    'a photo the service failed on counts as not read: it cannot skip the check');
  assert.deepEqual(await idcheck.readMrz(Buffer.from('down')), { available: false }, 'service down (503): accepted as unchecked');

  calls = 0;
  const results = await Promise.all(Array.from({ length: 7 }, () => idcheck.readMrz(Buffer.from('id'))));
  assert.equal(calls, 7, 'every queued call runs');
  assert.ok(results.every((r) => r.found));
  assert.equal(maxConcurrent, 2, 'never more than two readings at once');

  process.env.IDCHECK_URL = 'http://127.0.0.1:1';
  assert.deepEqual(await idcheck.readMrz(Buffer.from('id')), { available: false }, 'service down');
  delete process.env.IDCHECK_URL;
  assert.deepEqual(await idcheck.readMrz(Buffer.from('id')), { available: false }, 'not configured');
});
