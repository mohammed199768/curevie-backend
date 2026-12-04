// WhatsApp channel order, fallback and secrets, with stand-ins for the database and both channels:
// npm run test:unit
process.env.JWT_SECRET = process.env.JWT_SECRET || 'unit-access-secret';
process.env.JWT_REFRESH_SECRET = process.env.JWT_REFRESH_SECRET || 'unit-refresh-secret';
delete process.env.SMS_API_URL;
delete process.env.SMS_API_KEY;

const { test, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');

// In-memory database: the primary-channel setting, plus every message row written.
const db = { primary: 'QR', rows: [] };
const fakePool = {
  async query(sql, params = []) {
    if (sql.includes('FROM app_settings')) return { rows: [{ value: { provider: db.primary } }] };
    if (sql.startsWith('INSERT INTO outbound_messages')) {
      const [kind, channel, provider, recipient, status] = params;
      db.rows.push({ kind, channel, provider, recipient, status });
    }
    return { rows: [], rowCount: 0 };
  },
};

// Stand-ins for the two WhatsApp channels.
const channels = {
  QR: { connected: true, fail: false, sent: [] },
  OFFICIAL: { connected: true, fail: false, sent: [] },
};
const fakeQr = {
  isConnected: () => channels.QR.connected,
  async sendText(to, text) {
    if (channels.QR.fail) throw new Error('NOT_ON_WHATSAPP');
    channels.QR.sent.push({ to, text });
    return 'qr-id';
  },
  onReceipt() {},
};
const fakeOfficial = {
  isConnected: () => channels.OFFICIAL.connected,
  async send(kind, to, params) {
    if (channels.OFFICIAL.fail) throw new Error('Meta refused');
    channels.OFFICIAL.sent.push({ kind, to, params });
    return 'meta-id';
  },
};

const stub = (relative, exports) => {
  const file = require.resolve(path.join(__dirname, '..', relative));
  require.cache[file] = { id: file, filename: file, loaded: true, exports };
};
stub('config/db.js', fakePool);
stub('utils/whatsapp/qr.js', fakeQr);
stub('utils/whatsapp/official.js', fakeOfficial);

const messaging = require('../utils/messaging');
const secrets = require('../utils/whatsapp/secrets');

beforeEach(() => {
  db.primary = 'QR';
  db.rows = [];
  for (const channel of Object.values(channels)) Object.assign(channel, { connected: true, fail: false, sent: [] });
});

test('the primary WhatsApp channel sends the code as plain text from the linked number', async () => {
  const result = await messaging.send('PHONE_CODE', '0791234567', { code: '482913' });
  assert.deepEqual(result, { channel: 'WHATSAPP', provider: 'QR', status: 'SENT' });
  assert.equal(channels.QR.sent[0].to, '962791234567');
  assert.match(channels.QR.sent[0].text, /482913/);
  assert.equal(channels.OFFICIAL.sent.length, 0);
  assert.deepEqual(db.rows.map((row) => [row.provider, row.status]), [['QR', 'SENT']]);
});

test('when the primary channel fails, the other WhatsApp channel sends', async () => {
  channels.QR.fail = true;
  const result = await messaging.send('ORDER_TRACKING', '0791234567', { reference: '123456', link: 'https://x/ar/track/t' });
  assert.equal(result.provider, 'OFFICIAL');
  assert.equal(result.status, 'SENT');
  assert.equal(channels.OFFICIAL.sent[0].kind, 'ORDER_TRACKING', 'the official channel uses its approved template');
  assert.deepEqual(db.rows.map((row) => [row.provider, row.status]), [['QR', 'FAILED'], ['OFFICIAL', 'SENT']]);
});

test('the admin can make the official account the primary channel', async () => {
  db.primary = 'OFFICIAL';
  const result = await messaging.send('PHONE_CODE', '0791234567', { code: '111222' });
  assert.equal(result.provider, 'OFFICIAL');
  assert.equal(channels.QR.sent.length, 0);
});

test('a disconnected channel is skipped, and with nothing connected the message is only logged', async () => {
  channels.QR.connected = false;
  assert.equal((await messaging.send('PHONE_CODE', '0791234567', { code: '1' })).provider, 'OFFICIAL');
  channels.OFFICIAL.connected = false;
  assert.equal(messaging.canDeliver(), false, 'phone codes cannot be required while nothing can deliver them');
  const result = await messaging.send('PHONE_CODE', '0791234567', { code: '2' });
  assert.deepEqual(result, { channel: 'LOG', provider: null, status: 'LOGGED' });
});

test('a test from one chosen channel never falls back to the other', async () => {
  channels.QR.fail = true;
  const result = await messaging.send('ORDER_TRACKING', '0791234567', { reference: '000000', link: 'x' }, { only: 'QR' });
  assert.equal(result.status, 'FAILED');
  assert.equal(channels.OFFICIAL.sent.length, 0);
});

test('the official access token is stored sealed and opens only with the same key', () => {
  const sealed = secrets.seal('EAAB-very-secret-token');
  assert.match(sealed, /^enc:v1:/);
  assert.equal(sealed.includes('very-secret'), false);
  assert.equal(secrets.open(sealed), 'EAAB-very-secret-token');
  const tampered = `${sealed.slice(0, -4)}AAAA`;
  assert.equal(secrets.open(tampered), null, 'a changed value is refused');
  assert.equal(secrets.open('plain-text'), null);
});
