// Web push: one query for all devices, expired devices removed (404/410), nothing sent when not set up.
// npm run test:unit
const { test, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');

const queries = [];
const subscriptions = [];
const fakePool = {
  async query(sql, params = []) {
    queries.push({ sql, params });
    if (sql.startsWith('SELECT id, user_id')) {
      return { rows: subscriptions.filter((s) => params[0].includes(s.user_id)) };
    }
    return { rows: [], rowCount: 0 };
  },
};
const sent = [];
const fakeWebPush = {
  setVapidDetails() {},
  async sendNotification(sub, payload, options) {
    sent.push({ endpoint: sub.endpoint, payload: JSON.parse(payload), options });
    if (sub.endpoint.endsWith('/gone')) throw Object.assign(new Error('Gone'), { statusCode: 410 });
    if (sub.endpoint.endsWith('/busy')) throw Object.assign(new Error('Busy'), { statusCode: 503 });
    return { statusCode: 201 };
  },
};
const stub = (file, exports) => {
  require.cache[file] = { id: file, filename: file, loaded: true, exports };
};
stub(require.resolve(path.join(__dirname, '..', 'config', 'db.js')), fakePool);
stub(require.resolve('web-push'), fakeWebPush);
const push = require('../utils/push');

const ADMIN_A = '11111111-1111-4111-8111-111111111111';
const ADMIN_B = '22222222-2222-4222-8222-222222222222';
const sub = (id, userId, endpoint) => ({ id, user_id: userId, user_role: 'ADMIN', endpoint: `https://push.example/${endpoint}`, p256dh: 'k', auth: 'a' });

beforeEach(() => {
  queries.length = 0;
  sent.length = 0;
  subscriptions.length = 0;
  process.env.VAPID_PUBLIC_KEY = 'public';
  process.env.VAPID_PRIVATE_KEY = 'private';
});

test('every device of every recipient gets the notification, loaded with one query', async () => {
  subscriptions.push(sub('s1', ADMIN_A, 'laptop'), sub('s2', ADMIN_A, 'phone'), sub('s3', ADMIN_B, 'tablet'));
  const result = await push.sendToRecipients([
    { userId: ADMIN_A, userRole: 'ADMIN', type: 'CASE_CREATED', title: 'طلب جديد', body: 'x', data: { case_id: 'c1' } },
    { userId: ADMIN_B, userRole: 'ADMIN', type: 'CASE_CREATED', title: 'طلب جديد', body: 'x', data: { case_id: 'c1' } },
  ]);
  assert.deepEqual(result, { sent: 3, removed: 0 });
  assert.equal(queries.filter((q) => q.sql.startsWith('SELECT')).length, 1);
  assert.equal(sent[0].payload.url, '/cases/c1', 'a click opens the order');
  assert.equal(sent[0].options.urgency, 'high');
});

test('a device the push service no longer knows is removed; other errors keep the device', async () => {
  subscriptions.push(sub('s1', ADMIN_A, 'gone'), sub('s2', ADMIN_A, 'busy'), sub('s3', ADMIN_A, 'ok'));
  const result = await push.sendToRecipients([{ userId: ADMIN_A, userRole: 'ADMIN', title: 't', body: 'b', data: { contact_message_id: 'm' } }]);
  assert.deepEqual(result, { sent: 1, removed: 1 });
  const deletion = queries.find((q) => q.sql.startsWith('DELETE'));
  assert.deepEqual(deletion.params[0], ['s1']);
  assert.equal(sent[0].payload.url, '/contact');
});

test('a subscription of another role with the same id is not used', async () => {
  subscriptions.push({ ...sub('s1', ADMIN_A, 'x'), user_role: 'PATIENT' });
  assert.deepEqual(await push.sendToRecipients([{ userId: ADMIN_A, userRole: 'ADMIN', title: 't' }]), { sent: 0, removed: 0 });
});

test('long texts are cut so the message stays under the push size limit', async () => {
  subscriptions.push(sub('s1', ADMIN_A, 'ok'));
  await push.sendToRecipients([{ userId: ADMIN_A, userRole: 'ADMIN', title: 'ع'.repeat(2000), body: 'b'.repeat(5000) }]);
  assert.ok(Buffer.byteLength(JSON.stringify(sent[0].payload)) < 4096);
});

test('without keys nothing is queried or sent', async () => {
  delete process.env.VAPID_PRIVATE_KEY;
  assert.equal(push.configured(), false);
  assert.equal(push.publicKey(), null);
  assert.deepEqual(await push.sendToRecipients([{ userId: ADMIN_A, userRole: 'ADMIN', title: 't' }]), { sent: 0, removed: 0 });
  assert.equal(queries.length, 0);
});
