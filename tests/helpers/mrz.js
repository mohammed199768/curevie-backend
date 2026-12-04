// Test helpers: valid machine-readable zones (ICAO 9303 check digits) and a stand-in for the reading service.
const http = require('http');

// --- Building valid machine-readable zones (ICAO 9303 check digits, weights 7-3-1) ---
const charValue = (c) => (c === '<' ? 0 : /\d/.test(c) ? Number(c) : c.charCodeAt(0) - 55);
const checkDigit = (s) => String([...s].reduce((sum, c, i) => sum + charValue(c) * [7, 3, 1][i % 3], 0) % 10);
const pad = (s, n) => (s + '<'.repeat(n)).slice(0, n);
const name = (surname, given) => `${surname}<<${given.replace(/ /g, '<')}`;

/** Jordanian-style ID card (TD1, 3 x 30). */
function td1({ number = 'AB1234567', optional1 = '9871234567', birth = '900115', sex = 'M', expiry = '300115',
  optional2 = '', surname = 'KHALIL', given = 'MUHAMMAD AHMAD', breakDigit = false } = {}) {
  const docCheck = breakDigit ? String((Number(checkDigit(number)) + 1) % 10) : checkDigit(number);
  const line1 = `IDJOR${pad(number, 9)}${docCheck}${pad(optional1, 15)}`;
  const birthPart = `${birth}${checkDigit(birth)}`;
  const expiryPart = `${expiry}${checkDigit(expiry)}`;
  const opt2 = pad(optional2, 11);
  const composite = checkDigit(line1.slice(5, 30) + birthPart + expiryPart + opt2);
  return [line1, `${birthPart}${sex}${expiryPart}JOR${opt2}${composite}`, pad(name(surname, given), 30)];
}

/** Passport photo page (TD3, 2 x 44). */
function td3({ number = 'N12345678', birth = '851231', sex = 'F', expiry = '310601', surname = 'HADDAD', given = 'SARA' } = {}) {
  const numberPart = `${pad(number, 9)}${checkDigit(pad(number, 9))}`;
  const birthPart = `${birth}${checkDigit(birth)}`;
  const expiryPart = `${expiry}${checkDigit(expiry)}`;
  const personal = `${pad('', 14)}${checkDigit(pad('', 14))}`;
  const composite = checkDigit(numberPart + birthPart + expiryPart + personal);
  return [pad(`P<JOR${name(surname, given)}`, 44), `${numberPart}JOR${birthPart}${sex}${expiryPart}${personal}${composite}`];
}

/**
 * A stand-in for idcheck/server.py: answers POST /read with whatever `respond(bodyText)` returns
 * ({ found, mrz_text } or { status, error }).
 */
async function startFakeReader(respond) {
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c)).on('end', () => {
      const answer = respond(Buffer.concat(chunks)) || { found: false, mrz_text: null };
      res.statusCode = answer.status || 200;
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify(answer));
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { url: `http://127.0.0.1:${server.address().port}`, close: () => new Promise((resolve) => server.close(resolve)) };
}

module.exports = { checkDigit, td1, td3, startFakeReader };
