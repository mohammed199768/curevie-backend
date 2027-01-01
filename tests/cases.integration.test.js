/**
 * End-to-end test of the order lifecycle against a real PostgreSQL database.
 *
 *   TEST_DATABASE_URL=postgres://user@localhost:5432/curevie_test npm run test:integration
 *
 * The target database is wiped (public schema dropped) on every run: never point it at real data.
 */
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');

const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL;

process.env.NODE_ENV = 'test';
process.env.DATABASE_URL = TEST_DATABASE_URL || '';
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-access-secret';
process.env.JWT_REFRESH_SECRET = process.env.JWT_REFRESH_SECRET || 'test-refresh-secret';
// No Redis in tests: the cache degrades to in-memory and socket.io runs on a single node.
delete process.env.REDIS_URL;
// No ID reading service unless a test starts its stand-in (empty, so a local .env cannot fill it in).
process.env.IDCHECK_URL = '';

const skip = !TEST_DATABASE_URL && 'TEST_DATABASE_URL is not set';

let server;
let baseUrl;
let pool;
const ids = {};
const tokens = {};

const MINIMAL_PDF = Buffer.from(
  '%PDF-1.4\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj\n2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj\n'
  + '3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 10 10]>>endobj\ntrailer<</Root 1 0 R>>\n%%EOF\n'
);

async function api(method, path, { token, body, form, headers = {} } = {}) {
  const init = { method, headers: { ...headers } };
  if (token) init.headers.Authorization = `Bearer ${token}`;
  if (form) {
    init.body = form;
  } else if (body !== undefined) {
    init.headers['Content-Type'] = 'application/json';
    init.body = JSON.stringify(body);
  }
  const res = await fetch(`${baseUrl}/api/v1${path}`, init);
  const type = res.headers.get('content-type') || '';
  const data = type.includes('application/json') ? await res.json() : Buffer.from(await res.arrayBuffer());
  return { status: res.status, body: data, headers: res.headers };
}

async function login(email, password, role) {
  const res = await api('POST', '/auth/login', { body: { email, password, role } });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  return { token: res.body.access_token, cookie: res.headers.get('set-cookie') };
}

function fileForm(buffer, name, type, extra = {}) {
  const form = new FormData();
  form.append('file', new Blob([buffer], { type }), name);
  Object.entries(extra).forEach(([key, value]) => form.append(key, value));
  return form;
}

before(async () => {
  if (skip) return;
  const { Client } = require('pg');
  const admin = new Client({ connectionString: TEST_DATABASE_URL });
  await admin.connect();
  await admin.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
  await admin.end();

  const { runMigrations } = require('../config/runMigrations');
  await runMigrations({ log: () => {} });

  pool = require('../config/db');
  // Older tests check their own totals; the lab home-visit fee has dedicated tests that switch it on.
  await pool.query("UPDATE app_settings SET value = '{\"amount\": 0}'::jsonb WHERE key = 'lab.home_visit_fee'");
  // Likewise identity checks: their own test switches them on.
  await pool.query("UPDATE app_settings SET value = '{\"require_id\": false, \"require_phone\": false}'::jsonb WHERE key = 'verification'");
  const bcrypt = require('bcryptjs');
  const hash = await bcrypt.hash('Passw0rd!', 4);

  const area = await pool.query("SELECT id FROM areas WHERE slug = 'abdoun'");
  const otherArea = await pool.query("SELECT id FROM areas WHERE slug = 'khalda'");
  ids.area = area.rows[0].id;
  ids.otherArea = otherArea.rows[0].id;

  await pool.query('INSERT INTO admins (full_name, email, password) VALUES ($1, $2, $3)', ['Admin', 'admin@test.io', hash]);
  const providers = await pool.query(
    `INSERT INTO service_providers (full_name, email, password, type) VALUES
       ('Dr Area', 'doc.area@test.io', $1, 'DOCTOR'),
       ('Dr Far', 'doc.far@test.io', $1, 'DOCTOR'),
       ('Lab Tech', 'lab@test.io', $1, 'LAB_TECH')
     RETURNING id, email`,
    [hash]
  );
  for (const row of providers.rows) ids[row.email] = row.id;
  await pool.query('INSERT INTO provider_areas (provider_id, area_id) VALUES ($1, $2), ($3, $2)', [
    ids['doc.area@test.io'], ids.area, ids['lab@test.io'],
  ]);

  const services = await pool.query(
    `INSERT INTO services (name, price, service_kind, is_vip_exclusive, is_active) VALUES
       ('Home doctor visit', 25, 'MEDICAL', FALSE, TRUE),
       ('VIP visit', 50, 'MEDICAL', TRUE, TRUE),
       ('Old service', 5, 'MEDICAL', FALSE, FALSE)
     RETURNING id, name`
  );
  for (const row of services.rows) ids[row.name] = row.id;
  const lab = await pool.query("INSERT INTO services (name, price, service_kind) VALUES ('CBC', 7.5, 'LAB') RETURNING id");
  ids.labTest = lab.rows[0].id;
  const bundle = await pool.query("INSERT INTO packages (name, total_cost) VALUES ('Check-up', 30) RETURNING id");
  ids.package = bundle.rows[0].id;
  await pool.query('INSERT INTO package_services (package_id, service_id, display_order) VALUES ($1, $2, 1), ($1, $3, 2)', [
    ids.package, ids['Home doctor visit'], ids.labTest,
  ]);

  const app = require('../app');
  server = app.listen(0);
  require('../utils/socket').initSocketServer(server);
  await new Promise((resolve) => server.once('listening', resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
  process.env.PUBLIC_API_URL = baseUrl;

  tokens.admin = (await login('admin@test.io', 'Passw0rd!', 'ADMIN')).token;
  tokens.docArea = (await login('doc.area@test.io', 'Passw0rd!', 'PROVIDER')).token;
  tokens.docFar = (await login('doc.far@test.io', 'Passw0rd!', 'PROVIDER')).token;

  // A password containing "<" must survive validation untouched.
  const register = await api('POST', '/auth/register', {
    body: {
      full_name: 'Patient One',
      email: 'patient@test.io',
      password: 'Abc<12345',
      phone: '0790000000',
      address: 'Abdoun, street 1',
      area_id: ids.area,
    },
  });
  assert.equal(register.status, 201, JSON.stringify(register.body));
  ids.patient = register.body.user.id;
  tokens.patient = (await login('patient@test.io', 'Abc<12345', 'PATIENT')).token;
});

after(async () => {
  if (skip) return;
  await new Promise((resolve) => server.close(resolve));
  await pool.end();
  // The cache module may hold a pending Redis reconnect timer.
  setTimeout(() => process.exit(0), 100).unref();
});

test('ordering prices come from the server, never from the client', { skip }, async () => {
  const res = await api('POST', '/cases', {
    token: tokens.patient,
    body: {
      area_id: ids.area,
      items: [{ type: 'SERVICE', id: ids['Home doctor visit'], original_price: 0.001, bundle_price: 0 }],
    },
  });
  assert.equal(res.status, 201, JSON.stringify(res.body));
  const view = res.body.data;
  assert.equal(Number(view.services[0].bundle_price), 25);
  assert.equal(Number(view.invoice.payment_status === 'PENDING'), 1);
  assert.equal(view.case.address, 'Abdoun, street 1', 'falls back to the profile address');
  ids.case1 = view.case.id;
  ids.case1Service = view.services[0].id;
});

test('order validation: duplicates, inactive, VIP-only and unknown area', { skip }, async () => {
  const dup = await api('POST', '/cases', {
    token: tokens.patient,
    body: { area_id: ids.area, items: [{ type: 'SERVICE', id: ids.labTest }, { type: 'SERVICE', id: ids.labTest }] },
  });
  assert.equal(dup.status, 400);

  const inactive = await api('POST', '/cases', {
    token: tokens.patient,
    body: { area_id: ids.area, items: [{ type: 'SERVICE', id: ids['Old service'] }] },
  });
  assert.equal(inactive.body.code, 'ITEM_INACTIVE');

  const vip = await api('POST', '/cases', {
    token: tokens.patient,
    body: { area_id: ids.area, items: [{ type: 'SERVICE', id: ids['VIP visit'] }] },
  });
  assert.equal(vip.status, 403);

  const area = await api('POST', '/cases', {
    token: tokens.patient,
    body: { area_id: '00000000-0000-4000-8000-000000000000', items: [{ type: 'SERVICE', id: ids.labTest }] },
  });
  assert.equal(area.body.code, 'INVALID_AREA');
});

test('VIP patients get their discount applied on the server', { skip }, async () => {
  await api('PUT', `/patients/${ids.patient}/vip`, { token: tokens.admin, body: { is_vip: true, vip_discount: 20 } });
  const res = await api('POST', '/cases', {
    token: tokens.patient,
    body: { area_id: ids.area, items: [{ type: 'SERVICE', id: ids['VIP visit'] }, { type: 'SERVICE', id: ids.labTest }] },
  });
  assert.equal(res.status, 201, JSON.stringify(res.body));
  const prices = res.body.data.services.map((s) => Number(s.bundle_price)).sort((a, b) => a - b);
  assert.deepEqual(prices, [6, 40]);
  assert.equal(Number(res.body.data.invoice.final_amount), 46);
  assert.equal(Number(res.body.data.invoice.original_amount), 57.5);
  ids.case2 = res.body.data.case.id;
  ids.case2Services = res.body.data.services.map((s) => s.id);
  await api('PUT', `/patients/${ids.patient}/vip`, { token: tokens.admin, body: { is_vip: false } });
});

test('providers cannot read cases or patients they do not serve', { skip }, async () => {
  assert.equal((await api('GET', `/cases/${ids.case1}`, { token: tokens.docFar })).status, 404);
  assert.equal((await api('GET', `/patients/${ids.patient}`, { token: tokens.docFar })).status, 404);
  assert.equal((await api('GET', '/patients', { token: tokens.docFar })).status, 403);
  assert.equal((await api('PUT', `/patients/${ids.patient}/profile`, {
    token: tokens.docFar, body: { phone: '0711111111' },
  })).status, 404);
});

test('candidates are ranked by type and area', { skip }, async () => {
  const res = await api('GET', `/cases/${ids.case1}/services/${ids.case1Service}/candidates`, { token: tokens.admin });
  assert.equal(res.status, 200);
  const names = res.body.data.providers.map((p) => p.full_name);
  assert.deepEqual(names, ['Dr Area', 'Dr Far'], 'lab tech is excluded for a medical visit, area match first');
  assert.equal(res.body.data.providers[0].covers_area, true);
});

test('orders get a unique 6-digit number and candidates follow the care recipient', { skip }, async () => {
  await pool.query("UPDATE service_providers SET gender = 'MALE' WHERE id = $1", [ids['doc.area@test.io']]);
  await pool.query("UPDATE service_providers SET gender = 'FEMALE', serves_children = FALSE WHERE id = $1", [ids['doc.far@test.io']]);
  try {
    const order = (recipient) => api('POST', '/cases', {
      token: tokens.patient,
      body: { area_id: ids.area, items: [{ type: 'SERVICE', id: ids['Home doctor visit'] }], ...recipient },
    });
    const candidates = async (view) => (await api(
      'GET',
      `/cases/${view.case.id}/services/${view.services[0].id}/candidates`,
      { token: tokens.admin }
    )).body.data;

    const woman = await order({ recipient_gender: 'FEMALE', recipient_age_group: 'ADULT' });
    assert.equal(woman.status, 201, JSON.stringify(woman.body));
    assert.match(woman.body.data.case.reference_number, /^[1-9]\d{5}$/);
    assert.equal(woman.body.data.case.recipient_gender, 'FEMALE');
    assert.equal(woman.body.data.case.recipient_age_group, 'ADULT');

    const forWoman = await candidates(woman.body.data);
    assert.deepEqual(forWoman.providers.map((p) => p.full_name), ['Dr Far', 'Dr Area'],
      'the female doctor ranks first although she does not cover the area');
    assert.equal(forWoman.providers[0].gender_match, true);
    assert.equal(forWoman.providers[1].gender_match, false);
    assert.equal(forWoman.recipient_gender, 'FEMALE');

    const boy = await order({ recipient_gender: 'MALE', recipient_age_group: 'CHILD' });
    const forBoy = await candidates(boy.body.data);
    assert.deepEqual(forBoy.providers.map((p) => p.full_name), ['Dr Area', 'Dr Far']);
    assert.equal(forBoy.providers[1].age_match, false, 'Dr Far does not see children');

    const unknown = await order({});
    assert.equal(unknown.status, 201, 'recipient is optional for older clients');
    assert.equal(unknown.body.data.case.recipient_gender, null);

    const bad = await order({ recipient_gender: 'OTHER' });
    assert.equal(bad.status, 400);

    const { rows } = await pool.query('SELECT COUNT(*)::int AS total, COUNT(DISTINCT reference_number)::int AS unique FROM cases');
    assert.equal(rows[0].total, rows[0].unique, 'every order number is unique');

    const ref = woman.body.data.case.reference_number;
    const found = await api('GET', `/cases?search=${encodeURIComponent(`#${ref}`)}`, { token: tokens.admin });
    assert.deepEqual(found.body.data.cases.map((c) => c.id), [woman.body.data.case.id], 'admin finds an order by its number');
    assert.equal(found.body.data.cases[0].reference_number, ref);

    const guest = await api('POST', '/cases/public', {
      body: {
        guest_name: 'Guest Two', guest_phone: '0781112222', address: 'Abdoun, building 9', area_id: ids.area,
        items: [{ type: 'SERVICE', id: ids.labTest }], recipient_gender: 'FEMALE', recipient_age_group: 'CHILD',
      },
    });
    assert.equal(guest.status, 201, JSON.stringify(guest.body));
    const track = await api('GET', `/cases/track/${guest.body.data.tracking_token}`);
    assert.match(track.body.data.reference, /^#[1-9]\d{5}$/);
    assert.equal(track.body.data.recipient_age_group, 'CHILD');

    for (const view of [woman.body.data, boy.body.data, unknown.body.data]) {
      await api('POST', `/cases/${view.case.id}/cancel`, { token: tokens.patient, body: {} });
    }
  } finally {
    await pool.query('UPDATE service_providers SET gender = NULL, serves_children = TRUE WHERE id = ANY($1::uuid[])', [
      [ids['doc.area@test.io'], ids['doc.far@test.io']],
    ]);
  }
});

test('admins record a provider gender and the age groups they serve', { skip }, async () => {
  const update = await api('PUT', `/providers/${ids['lab@test.io']}`, {
    token: tokens.admin,
    body: { gender: 'FEMALE', serves_children: false },
  });
  assert.equal(update.status, 200, JSON.stringify(update.body));
  assert.equal(update.body.gender, 'FEMALE');
  assert.equal(update.body.serves_children, false);
  assert.equal(update.body.serves_adults, true);
  assert.equal((await api('PUT', `/providers/${ids['lab@test.io']}`, { token: tokens.admin, body: { gender: 'X' } })).status, 400);
  await api('PUT', `/providers/${ids['lab@test.io']}`, { token: tokens.admin, body: { gender: null, serves_children: true } });
});

test('packages bundle services and lab items go to lab staff first', { skip }, async () => {
  const labOnly = await api('GET', '/services?service_kind=LAB');
  assert.equal(labOnly.status, 200, JSON.stringify(labOnly.body));
  assert.deepEqual(labOnly.body.data.map((s) => s.name), ['CBC']);

  const catalog = await api('GET', '/packages');
  assert.equal(catalog.status, 200);
  const bundle = catalog.body.data.find((p) => p.id === ids.package);
  assert.deepEqual(bundle.services.map((s) => s.name), ['Home doctor visit', 'CBC']);
  assert.equal(bundle.savings, '2.500');

  const order = await api('POST', '/cases', {
    token: tokens.patient,
    body: { area_id: ids.area, items: [{ type: 'PACKAGE', id: ids.package }, { type: 'SERVICE', id: ids.labTest }] },
  });
  assert.equal(order.status, 201, JSON.stringify(order.body));
  assert.equal(Number(order.body.data.invoice.final_amount), 37.5);

  const labLine = order.body.data.services.find((s) => s.item_name === 'CBC');
  assert.equal(labLine.service_kind, 'LAB');
  const candidates = await api('GET', `/cases/${order.body.data.case.id}/services/${labLine.id}/candidates`, { token: tokens.admin });
  assert.deepEqual(candidates.body.data.allowed_provider_types, ['LAB_TECH', 'NURSE', 'DOCTOR']);
  assert.deepEqual(candidates.body.data.providers.map((p) => p.full_name), ['Lab Tech', 'Dr Area', 'Dr Far'],
    'in-area providers first, then the preferred type for the kind');

  await api('POST', `/cases/${order.body.data.case.id}/cancel`, { token: tokens.patient, body: {} });
});

test('full lifecycle: assign, accept, start, upload, complete, pay, close, rate', { skip }, async () => {
  const assign = await api('POST', `/cases/${ids.case1}/assign-team`, {
    token: tokens.admin,
    body: { assignments: [{ case_service_id: ids.case1Service, provider_id: ids['doc.area@test.io'] }], lead_provider_id: ids['doc.area@test.io'] },
  });
  assert.equal(assign.status, 200, JSON.stringify(assign.body));
  assert.equal(assign.body.data.case.status, 'ACCEPTED');
  assert.equal(assign.body.data.case.lead_provider_id, ids['doc.area@test.io']);

  assert.equal((await api('PUT', `/cases/${ids.case1}/services/${ids.case1Service}/accept`, { token: tokens.docFar })).status, 404);
  assert.equal((await api('PUT', `/cases/${ids.case1}/services/${ids.case1Service}/complete`, { token: tokens.docArea })).status, 409,
    'cannot complete before starting');

  const accepted = await api('PUT', `/cases/${ids.case1}/services/${ids.case1Service}/accept`, { token: tokens.docArea });
  assert.equal(accepted.body.data.services[0].status, 'ACCEPTED');

  const earlyUpload = await api('POST', `/cases/${ids.case1}/services/${ids.case1Service}/files`, {
    token: tokens.docArea, form: fileForm(MINIMAL_PDF, 'r.pdf', 'application/pdf'),
  });
  assert.equal(earlyUpload.status, 409, 'uploads need a started service');

  const started = await api('PUT', `/cases/${ids.case1}/services/${ids.case1Service}/start`, { token: tokens.docArea });
  assert.equal(started.body.data.case.status, 'IN_PROGRESS');

  const cancel = await api('POST', `/cases/${ids.case1}/cancel`, { token: tokens.patient, body: { reason: 'changed my mind' } });
  assert.equal(cancel.body.code, 'CASE_IN_PROGRESS');

  const disguised = await api('POST', `/cases/${ids.case1}/services/${ids.case1Service}/files`, {
    token: tokens.docArea, form: fileForm(Buffer.from('<html><script>alert(1)</script></html>'), 'x.pdf', 'application/pdf'),
  });
  assert.equal(disguised.status, 400, 'HTML disguised as PDF is rejected by magic bytes');

  const upload = await api('POST', `/cases/${ids.case1}/services/${ids.case1Service}/files`, {
    token: tokens.docArea, form: fileForm(MINIMAL_PDF, 'result.pdf', 'application/pdf'),
  });
  assert.equal(upload.status, 201, JSON.stringify(upload.body));
  ids.file = upload.body.data.id;
  assert.equal(upload.body.data.file_url, undefined, 'storage key never leaves the API');

  assert.equal((await api('GET', `/cases/${ids.case1}/files/${ids.file}`, { token: tokens.patient })).status, 404,
    'patient sees files only after the case is closed');

  const completed = await api('PUT', `/cases/${ids.case1}/services/${ids.case1Service}/complete`, { token: tokens.docArea });
  assert.equal(completed.body.data.case.status, 'COMPLETED');

  const overpay = await api('POST', `/cases/${ids.case1}/invoice/payments`, { token: tokens.admin, body: { amount: 30, method: 'CASH' } });
  assert.equal(overpay.body.code, 'OVERPAYMENT');
  const partial = await api('POST', `/cases/${ids.case1}/invoice/payments`, { token: tokens.admin, body: { amount: 10, method: 'CASH' } });
  assert.equal(partial.body.summary.payment_status, 'PARTIAL');
  const full = await api('POST', `/cases/${ids.case1}/invoice/payments`, { token: tokens.admin, body: { amount: 15, method: 'CLICK' } });
  assert.equal(full.body.summary.payment_status, 'PAID');

  const discount = await api('POST', `/cases/${ids.case1}/invoice/adjustments`, {
    token: tokens.admin, body: { amount: 5, type: 'DISCOUNT', reason: 'loyalty' },
  });
  assert.equal(discount.body.code, 'REFUND_REQUIRED', 'cannot discount below what was paid');

  assert.equal((await api('GET', `/cases/${ids.case1}/invoice`, { token: tokens.patient })).status, 403, 'invoice hidden until close');

  const closed = await api('POST', `/cases/${ids.case1}/close`, { token: tokens.admin, body: { notes: 'ok' } });
  assert.equal(closed.status, 200, JSON.stringify(closed.body));
  assert.equal(closed.body.data.case.status, 'CLOSED');

  const invoice = await api('GET', `/cases/${ids.case1}/invoice`, { token: tokens.patient });
  assert.equal(invoice.status, 200);
  assert.equal(Number(invoice.body.invoice.total_paid), 25);

  const download = await api('GET', `/cases/${ids.case1}/files/${ids.file}`, { token: tokens.patient });
  assert.equal(download.status, 200);
  assert.deepEqual(Buffer.compare(download.body, MINIMAL_PDF), 0);

  const rate = await api('POST', `/cases/${ids.case1}/services/${ids.case1Service}/rate`, {
    token: tokens.patient, body: { rating: 4, comment: 'great' },
  });
  assert.equal(rate.status, 201);
  const again = await api('POST', `/cases/${ids.case1}/services/${ids.case1Service}/rate`, {
    token: tokens.patient, body: { rating: 5 },
  });
  assert.equal(again.body.code, 'ALREADY_RATED');

  const ratings = await api('GET', `/providers/${ids['doc.area@test.io']}/ratings`, { token: tokens.docArea });
  assert.equal(ratings.body.summary.total_ratings, 1);
  assert.equal(ratings.body.summary.average_rating, 4);
});

test('a case closes without any provider upload or medical report', { skip }, async () => {
  const order = await api('POST', '/cases', {
    token: tokens.patient,
    body: { area_id: ids.area, items: [{ type: 'SERVICE', id: ids['Home doctor visit'] }] },
  });
  assert.equal(order.status, 201, JSON.stringify(order.body));
  const caseId = order.body.data.case.id;
  const lineId = order.body.data.services[0].id;

  await api('POST', `/cases/${caseId}/assign-team`, {
    token: tokens.admin,
    body: { assignments: [{ case_service_id: lineId, provider_id: ids['doc.area@test.io'] }], lead_provider_id: ids['doc.area@test.io'] },
  });
  for (const step of ['accept', 'start', 'complete']) {
    const res = await api('PUT', `/cases/${caseId}/services/${lineId}/${step}`, { token: tokens.docArea });
    assert.equal(res.status, 200, `${step}: ${JSON.stringify(res.body)}`);
  }

  const files = await pool.query('SELECT COUNT(*)::int AS n FROM case_provider_files WHERE case_service_id = $1', [lineId]);
  assert.equal(files.rows[0].n, 0, 'nothing was uploaded');

  const closed = await api('POST', `/cases/${caseId}/close`, { token: tokens.admin, body: {} });
  assert.equal(closed.status, 200, JSON.stringify(closed.body));
  assert.equal(closed.body.data.case.status, 'CLOSED');

  const invoice = await api('GET', `/cases/${caseId}/invoice`, { token: tokens.patient });
  assert.equal(invoice.status, 200, 'the patient gets the invoice even without a report');
});

test('payment status follows every payment, deletion, adjustment and finalization live', { skip }, async () => {
  const order = await api('POST', '/cases', {
    token: tokens.patient,
    body: { area_id: ids.area, items: [{ type: 'SERVICE', id: ids['Home doctor visit'] }] },
  });
  const caseId = order.body.data.case.id;
  const lineId = order.body.data.services[0].id;
  assert.equal(order.body.data.invoice.payment_status, 'PENDING');
  await api('POST', `/cases/${caseId}/assign-team`, {
    token: tokens.admin,
    body: { assignments: [{ case_service_id: lineId, provider_id: ids['doc.area@test.io'] }], lead_provider_id: ids['doc.area@test.io'] },
  });

  const lead = socketClient(tokens.docArea);
  await lead.next('connect');
  const status = async () => (await api('GET', `/cases/${caseId}/invoice`, { token: tokens.admin })).body.invoice;
  const pay = (amount, method) => api('POST', `/cases/${caseId}/invoice/payments`, { token: tokens.admin, body: { amount, method } });

  const first = await pay(10, 'CASH');
  assert.equal(first.body.summary.payment_status, 'PARTIAL');
  const live = await lead.next('case:updated');
  assert.equal(live.case_id, caseId);
  assert.equal(live.event, 'PAYMENT_RECORDED');

  const second = await pay(15, 'CLICK');
  assert.equal(second.body.summary.payment_status, 'PAID');
  assert.equal((await status()).payment_method, 'CLICK');
  await lead.next('case:updated');

  await api('DELETE', `/cases/${caseId}/invoice/payments/${second.body.payment.id}`, { token: tokens.admin });
  const afterDelete = await status();
  assert.equal(afterDelete.payment_status, 'PARTIAL');
  assert.equal(Number(afterDelete.remaining_amount), 15);
  assert.equal(afterDelete.payment_method, null, 'method is cleared once the invoice is no longer paid');
  assert.equal((await lead.next('case:updated')).event, 'PAYMENT_DELETED');

  await pay(15, 'CARD');
  await lead.next('case:updated');
  await api('POST', `/cases/${caseId}/invoice/adjustments`, {
    token: tokens.admin, body: { amount: 5, type: 'SURCHARGE', reason: 'extra supplies' },
  });
  const surcharged = await status();
  assert.equal(surcharged.payment_status, 'PARTIAL', 'a surcharge reopens a paid invoice');
  assert.equal(Number(surcharged.remaining_amount), 5);
  assert.equal((await lead.next('case:updated')).event, 'INVOICE_ADJUSTED');

  await pay(5, 'CASH');
  await lead.next('case:updated');
  const finalized = await api('PUT', `/cases/${caseId}/invoice/finalize`, { token: tokens.admin });
  assert.equal(finalized.status, 200);
  assert.equal((await lead.next('case:updated')).event, 'INVOICE_FINALIZED');
  const payments = (await api('GET', `/cases/${caseId}/invoice`, { token: tokens.admin })).body.payments;
  const locked = await api('DELETE', `/cases/${caseId}/invoice/payments/${payments[0].id}`, { token: tokens.admin });
  assert.equal(locked.body.code, 'INVOICE_FINALIZED');
  const events = await pool.query('SELECT event_type FROM case_lifecycle_events WHERE case_id = $1 ORDER BY created_at', [caseId]);
  assert.ok(events.rows.some((row) => row.event_type === 'INVOICE_FINALIZED'));

  const patientView = (await api('GET', `/cases/${caseId}`, { token: tokens.patient })).body.data.invoice;
  assert.deepEqual(Object.keys(patientView).sort(), ['final_amount', 'is_patient_visible', 'original_amount', 'payment_status'],
    'before closing, the patient sees only the summary');
  assert.equal(patientView.payment_status, 'PAID');
  lead.close();
  await api('POST', `/cases/${caseId}/services/${lineId}/cancel`, { token: tokens.admin, body: {} }).catch(() => {});
});

test('CliQ details are edited by the admin and shown publicly only when complete', { skip }, async () => {
  assert.equal((await api('GET', '/settings/public')).body.data.cliq, null, 'no alias yet, so nothing to show');
  assert.equal((await api('PUT', '/settings/payments.cliq', {
    token: tokens.patient, body: { enabled: true, alias: 'X', beneficiary_name: 'Y' },
  })).status, 403);
  const invalid = await api('PUT', '/settings/payments.cliq', {
    token: tokens.admin, body: { enabled: true, alias: '', beneficiary_name: 'Curevie' },
  });
  assert.equal(invalid.status, 400);
  const saved = await api('PUT', '/settings/payments.cliq', {
    token: tokens.admin, body: { enabled: true, alias: 'CUREVIE', beneficiary_name: 'Curevie Home Care', bank_name: 'Test Bank' },
  });
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  const cliq = (await api('GET', '/settings/public')).body.data.cliq;
  assert.equal(cliq.alias, 'CUREVIE');
  assert.equal(cliq.beneficiary_name, 'Curevie Home Care');
  await api('PUT', '/settings/payments.cliq', { token: tokens.admin, body: { enabled: false, alias: 'CUREVIE', beneficiary_name: 'Curevie Home Care' } });
  assert.equal((await api('GET', '/settings/public')).body.data.cliq, null, 'switched off');
});

test('provider earnings: share per item or default, locked at completion, adjusted and paid out', { skip }, async () => {
  const visit = ids['Home doctor visit'];
  const setShare = (body) => api('PUT', `/services/${visit}`, { token: tokens.admin, body });
  assert.equal((await setShare({ provider_share_type: 'PERCENT', provider_share_value: 120 })).status, 400);
  assert.equal((await setShare({ provider_share_type: 'FIXED', provider_share_value: 10 })).status, 200);

  const publicList = (await api('GET', '/services')).body.data.find((s) => s.id === visit);
  assert.equal('provider_share_type' in publicList, false, 'the share is never public');
  const adminList = (await api('GET', '/services', { token: tokens.admin })).body.data.find((s) => s.id === visit);
  assert.equal(adminList.provider_share_type, 'FIXED');

  const order = await api('POST', '/cases', {
    token: tokens.patient,
    body: { area_id: ids.area, items: [{ type: 'SERVICE', id: visit }, { type: 'SERVICE', id: ids.labTest }] },
  });
  const caseId = order.body.data.case.id;
  const visitLine = order.body.data.services.find((s) => s.service_id === visit).id;
  const labLine = order.body.data.services.find((s) => s.service_id === ids.labTest).id;
  await api('POST', `/cases/${caseId}/assign-team`, {
    token: tokens.admin,
    body: {
      assignments: [
        { case_service_id: visitLine, provider_id: ids['doc.area@test.io'] },
        { case_service_id: labLine, provider_id: ids['doc.area@test.io'] },
      ],
      lead_provider_id: ids['doc.area@test.io'],
    },
  });

  const before = (await api('GET', `/cases/${caseId}`, { token: tokens.docArea })).body.data.services;
  const visitEstimate = before.find((s) => s.id === visitLine).my_earning;
  assert.deepEqual([visitEstimate.amount, visitEstimate.locked, visitEstimate.share_source], [10, false, 'ITEM']);
  const labEstimate = before.find((s) => s.id === labLine).my_earning;
  assert.deepEqual([labEstimate.amount, labEstimate.share_source], [5.25, 'DEFAULT'], '70% default of 7.5');
  assert.equal((await api('GET', `/cases/${caseId}`, { token: tokens.patient })).body.data.services[0].my_earning, undefined);

  const listed = (await api('GET', '/cases?limit=100', { token: tokens.docArea })).body.data.cases.find((c) => c.id === caseId);
  assert.equal(listed.my_earning_total, 15.25);

  for (const line of [visitLine, labLine]) {
    for (const step of ['accept', 'start', 'complete']) {
      assert.equal((await api('PUT', `/cases/${caseId}/services/${line}/${step}`, { token: tokens.docArea })).status, 200);
    }
  }
  await setShare({ provider_share_type: 'PERCENT', provider_share_value: 50 });
  const adminView = (await api('GET', `/cases/${caseId}`, { token: tokens.admin })).body.data.services;
  assert.deepEqual(
    [adminView.find((s) => s.id === visitLine).provider_earning.amount, adminView.find((s) => s.id === visitLine).provider_earning.locked],
    [10, true],
    'later catalog changes do not touch a locked earning'
  );

  const mine = await api('GET', '/earnings/me?status=PENDING', { token: tokens.docArea });
  assert.equal(mine.status, 200, JSON.stringify(mine.body));
  const row = mine.body.data.find((e) => e.case_service_id === labLine);
  assert.equal(Number(row.amount), 5.25);

  const adjusted = await api('PATCH', `/earnings/${row.id}`, { token: tokens.admin, body: { amount: 6, reason: 'night visit' } });
  assert.equal(Number(adjusted.body.data.amount), 6);
  assert.equal(Number(adjusted.body.data.calculated_amount), 5.25, 'the calculated amount is kept for review');
  assert.equal((await api('PATCH', `/earnings/${row.id}`, { token: tokens.docArea, body: { amount: 99, reason: 'me' } })).status, 403);

  const balances = (await api('GET', '/earnings/balances', { token: tokens.admin })).body.data;
  const docBalance = balances.find((b) => b.provider_id === ids['doc.area@test.io']);
  assert.ok(docBalance.pending_total >= 16);

  const payout = await api('POST', '/earnings/payouts', {
    token: tokens.admin, body: { provider_id: ids['doc.area@test.io'], earning_ids: [row.id], method: 'CLICK', reference: 'TX-1' },
  });
  assert.equal(payout.status, 201, JSON.stringify(payout.body));
  assert.equal(Number(payout.body.data.payout.amount), 6);
  assert.equal((await api('PATCH', `/earnings/${row.id}`, { token: tokens.admin, body: { amount: 1, reason: 'late fix' } })).body.code, 'EARNING_PAID');
  const again = await api('POST', '/earnings/payouts', {
    token: tokens.admin, body: { provider_id: ids['doc.area@test.io'], earning_ids: [row.id], method: 'CASH' },
  });
  assert.equal(again.body.code, 'EARNINGS_NOT_PENDING', 'an earning is never paid twice');

  const after = await api('GET', '/earnings/me', { token: tokens.docArea });
  assert.ok(after.body.payouts.some((p) => p.id === payout.body.data.payout.id));
  assert.equal(after.body.payouts[0].created_by, undefined);

  await setShare({ provider_share_type: null, provider_share_value: null });
});

test('public catalog counts match what a visitor can order', { skip }, async () => {
  const res = await api('GET', '/services/counts');
  assert.equal(res.status, 200, JSON.stringify(res.body));
  const byKind = Object.fromEntries(res.body.data.services.map((row) => [row.service_kind, row.count]));
  assert.deepEqual(byKind, { MEDICAL: 1, LAB: 1 }, 'inactive and VIP-only services are not counted');
  assert.equal(res.body.data.packages, 1);
  assert.equal(res.body.data.package_categories.reduce((sum, row) => sum + row.count, 0), 1,
    'the per-category split adds up to the total');
});

test('catalog images are stored on disk and served publicly', { skip }, async () => {
  const png = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
    'base64'
  );
  const upload = (name) => api('PUT', `/services/${ids['Home doctor visit']}/image`, {
    token: tokens.admin, form: fileForm(png, name, 'image/png'),
  });

  const first = await upload('a.png');
  assert.equal(first.status, 200, JSON.stringify(first.body));
  assert.ok(first.body.image_url.startsWith(`${baseUrl}/api/v1/media/services/`), first.body.image_url);
  assert.match(first.body.image_url, /\/[0-9a-f-]{36}\.png$/);

  const image = await fetch(first.body.image_url);
  assert.equal(image.status, 200);
  assert.equal(image.headers.get('content-type'), 'image/png');
  assert.match(image.headers.get('cache-control'), /immutable/);
  assert.equal(Buffer.compare(Buffer.from(await image.arrayBuffer()), png), 0);

  const second = await upload('b.png');
  assert.notEqual(second.body.image_url, first.body.image_url);
  assert.equal((await fetch(first.body.image_url)).status, 404, 'the replaced image is deleted');
  assert.equal((await fetch(`${baseUrl}/api/v1/media/..%2F..%2F.env`)).status, 404, 'no path traversal');
  assert.equal((await fetch(`${baseUrl}/api/v1/media/..%2Fprivate%2Fx`)).status, 404);
});

test('rejecting an assignment returns it to the admin and revokes access', { skip }, async () => {
  const [visitId] = await pool.query(
    "SELECT id FROM case_services WHERE case_id = $1 AND item_type = 'SERVICE' AND item_name = 'VIP visit'", [ids.case2]
  ).then((r) => r.rows.map((row) => row.id));

  await api('POST', `/cases/${ids.case2}/assign-team`, {
    token: tokens.admin, body: { assignments: [{ case_service_id: visitId, provider_id: ids['doc.area@test.io'] }] },
  });
  const rooms = await api('GET', `/cases/${ids.case2}/chat-rooms`, { token: tokens.patient });
  assert.equal(rooms.body.data.length, 1);
  const roomId = rooms.body.data[0].id;

  const send = await api('POST', `/cases/chat/rooms/${roomId}/messages`, { token: tokens.patient, form: (() => {
    const form = new FormData();
    form.append('content', 'Hello doctor <b>bold</b>');
    return form;
  })() });
  assert.equal(send.status, 201, JSON.stringify(send.body));
  const read = await api('GET', `/cases/chat/rooms/${roomId}/messages`, { token: tokens.docArea });
  assert.equal(read.body.data.length, 1);

  const noReason = await api('PUT', `/cases/${ids.case2}/services/${visitId}/reject`, { token: tokens.docArea, body: {} });
  assert.equal(noReason.status, 400);
  const reject = await api('PUT', `/cases/${ids.case2}/services/${visitId}/reject`, {
    token: tokens.docArea, body: { reason: 'Not available today' },
  });
  assert.equal(reject.status, 200, JSON.stringify(reject.body));
  assert.equal(reject.body.data.status, 'PENDING');

  assert.equal((await api('GET', `/cases/${ids.case2}`, { token: tokens.docArea })).status, 404);
  assert.equal((await api('GET', `/cases/chat/rooms/${roomId}/messages`, { token: tokens.docArea })).status, 404);

  const detail = await api('GET', `/cases/${ids.case2}`, { token: tokens.admin });
  assert.equal(detail.body.data.case.status, 'PENDING');
  assert.ok(detail.body.data.lifecycle.some((e) => e.event_type === 'SERVICE_REJECTED'));
});

test('admin cancels one line item and the invoice follows', { skip }, async () => {
  const labLine = await pool.query("SELECT id FROM case_services WHERE case_id = $1 AND item_type = 'SERVICE' AND item_name = 'CBC'", [ids.case2]);
  const res = await api('POST', `/cases/${ids.case2}/services/${labLine.rows[0].id}/cancel`, {
    token: tokens.admin, body: { reason: 'lab closed' },
  });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(Number(res.body.data.invoice.final_amount), 40);
});

test('patient cancels a pending order', { skip }, async () => {
  const res = await api('POST', `/cases/${ids.case2}/cancel`, { token: tokens.patient, body: { reason: 'travelling' } });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(res.body.data.case.status, 'CANCELLED');
  assert.equal(res.body.data.invoice.payment_status, 'CANCELLED');
  const again = await api('POST', `/cases/${ids.case2}/cancel`, { token: tokens.patient, body: {} });
  assert.equal(again.status, 409);
});

test('guest orders get a tracking token that a patient can claim', { skip }, async () => {
  const res = await api('POST', '/cases/public', {
    body: {
      guest_name: 'Guest Person',
      guest_phone: '0781234567',
      address: 'Khalda, building 3',
      area_id: ids.otherArea,
      items: [{ type: 'SERVICE', id: ids.labTest, bundle_price: 0 }],
    },
  });
  assert.equal(res.status, 201, JSON.stringify(res.body));
  const token = res.body.data.tracking_token;
  assert.ok(token && token.length >= 20);
  assert.equal(Number(res.body.data.case.services[0].bundle_price), 7.5);

  const track = await api('GET', `/cases/track/${token}`);
  assert.equal(track.status, 200);
  assert.equal(track.body.data.status, 'PENDING');
  assert.equal(JSON.stringify(track.body).includes('0781234567'), false, 'tracking view hides contact details');

  assert.equal((await api('GET', '/cases/track/not-a-real-token-1234567890')).status, 404);

  const claim = await api('POST', '/cases/claim', { token: tokens.patient, body: { tracking_token: token } });
  assert.equal(claim.status, 200, JSON.stringify(claim.body));
  assert.equal(claim.body.data.case.patient_id, ids.patient);
  assert.equal((await api('GET', `/cases/track/${token}`)).status, 404, 'token is consumed by the claim');
});

test('provider accounts: self-edit limits, disable revokes sessions', { skip }, async () => {
  const escalate = await api('PUT', `/providers/${ids['doc.far@test.io']}`, { token: tokens.docFar, body: { is_active: true } });
  assert.equal(escalate.status, 403);

  const offline = await api('PUT', '/providers/me/availability', { token: tokens.docFar, body: { is_available: false } });
  assert.equal(offline.body.is_available, false);

  const session = await login('doc.far@test.io', 'Passw0rd!', 'PROVIDER');
  const disable = await api('PUT', `/providers/${ids['doc.far@test.io']}`, { token: tokens.admin, body: { is_active: false } });
  assert.equal(disable.status, 200);

  const refresh = await fetch(`${baseUrl}/api/v1/auth/refresh`, {
    method: 'POST',
    headers: { Cookie: session.cookie.split(';')[0], 'X-Auth-Role': 'PROVIDER' },
  });
  assert.equal(refresh.status, 401);

  assert.equal((await refresh.json()).code, 'ACCOUNT_INACTIVE');

  const relogin = await api('POST', '/auth/login', { body: { email: 'doc.far@test.io', password: 'Passw0rd!', role: 'PROVIDER' } });
  assert.equal(relogin.status, 401);
});

test('refresh tokens rotate and reuse revokes the family', { skip }, async () => {
  const session = await login('patient@test.io', 'Abc<12345', 'PATIENT');
  const cookie = session.cookie.split(';')[0];
  const first = await fetch(`${baseUrl}/api/v1/auth/refresh`, { method: 'POST', headers: { Cookie: cookie, 'X-Auth-Role': 'PATIENT' } });
  assert.equal(first.status, 200);
  const reuse = await fetch(`${baseUrl}/api/v1/auth/refresh`, { method: 'POST', headers: { Cookie: cookie, 'X-Auth-Role': 'PATIENT' } });
  assert.equal((await reuse.json()).code, 'TOKEN_REUSE_DETECTED');

  const { rows } = await pool.query('SELECT token_hash FROM refresh_tokens LIMIT 1');
  assert.match(rows[0].token_hash, /^[0-9a-f]{64}$/, 'only hashes are stored');
});

test('admin listings and the financial report', { skip }, async () => {
  const list = await api('GET', '/cases?limit=100', { token: tokens.admin });
  assert.equal(list.status, 200);
  assert.ok(list.body.data.total >= 3);

  const mine = await api('GET', '/cases', { token: tokens.patient });
  assert.ok(mine.body.data.cases.every((c) => c.patient_name === 'Patient One'));

  const providerList = await api('GET', '/cases', { token: tokens.docArea });
  assert.ok(providerList.body.data.cases.every((c) => Array.isArray(c.my_services)));
  assert.equal(providerList.body.data.cases[0].final_amount, undefined, 'providers do not see billing');

  const invoices = await api('GET', '/cases/invoices', { token: tokens.admin });
  assert.equal(invoices.status, 200);

  const report = await api('GET', '/reports/cases/financial?period=yearly', { token: tokens.admin });
  assert.equal(report.status, 200, JSON.stringify(report.body));
  const collected = await pool.query("SELECT COALESCE(SUM(amount), 0) AS total FROM case_payment_records WHERE approval_status = 'APPROVED'");
  assert.equal(Number(report.body.summary.collected_revenue), Number(collected.rows[0].total));
  assert.ok(Number(collected.rows[0].total) > 0);

  const areas = await api('GET', '/areas');
  assert.equal(areas.body.data.length, 39);
});

/**
 * Minimal socket.io v4 client over a raw WebSocket (engine.io protocol 4), enough for tests.
 * Packets: "0" open, "2"/"3" ping/pong, "40" connect (with auth), "44" connect error, "42" event.
 */
function socketClient(token) {
  const WebSocket = require('ws');
  const ws = new WebSocket(`${baseUrl.replace('http', 'ws')}/socket.io/?EIO=4&transport=websocket`);
  const events = [];
  const waiters = [];
  const flush = () => {
    for (let i = waiters.length - 1; i >= 0; i -= 1) {
      const index = events.findIndex((e) => e.name === waiters[i].name);
      if (index >= 0) waiters.splice(i, 1)[0].resolve(events.splice(index, 1)[0].payload);
    }
  };
  ws.on('message', (raw) => {
    const packet = raw.toString();
    if (packet.startsWith('0')) ws.send(`40${JSON.stringify(token ? { token } : {})}`);
    else if (packet === '2') ws.send('3');
    else if (packet.startsWith('40')) events.push({ name: 'connect' });
    else if (packet.startsWith('44')) events.push({ name: 'connect_error', payload: JSON.parse(packet.slice(2)) });
    else if (packet.startsWith('42')) {
      const [name, payload] = JSON.parse(packet.slice(2));
      events.push({ name, payload });
    }
    flush();
  });
  return {
    emit: (name, payload) => ws.send(`42${JSON.stringify([name, payload])}`),
    next: (name, timeoutMs = 3000) => new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`timeout waiting for ${name}`)), timeoutMs);
      waiters.push({ name, resolve: (payload) => { clearTimeout(timer); resolve(payload); } });
      flush();
    }),
    close: () => ws.close(),
  };
}

test('socket.io: auth, room access, live messages and case updates', { skip }, async () => {
  const anonymous = socketClient(null);
  const refused = await anonymous.next('connect_error');
  assert.match(refused.message, /Authentication required/);
  anonymous.close();

  const order = await api('POST', '/cases', {
    token: tokens.patient,
    body: { area_id: ids.area, items: [{ type: 'SERVICE', id: ids['Home doctor visit'] }] },
  });
  const caseId = order.body.data.case.id;
  const serviceId = order.body.data.services[0].id;
  const assigned = await api('POST', `/cases/${caseId}/assign-team`, {
    token: tokens.admin, body: { assignments: [{ case_service_id: serviceId, provider_id: ids['doc.area@test.io'] }] },
  });
  const roomId = assigned.body.data.services[0].chat_room_id;
  assert.ok(roomId);

  const patient = socketClient(tokens.patient);
  const doctor = socketClient(tokens.docArea);
  await Promise.all([patient.next('connect'), doctor.next('connect')]);

  patient.emit('join_room', { room_id: roomId });
  doctor.emit('join_room', { room_id: roomId });
  await Promise.all([patient.next('joined_room'), doctor.next('joined_room')]);

  doctor.emit('send_message', { room_id: roomId, content: 'I will be there at 5' });
  const message = await patient.next('new_message');
  assert.equal(message.content, 'I will be there at 5');
  assert.equal(message.sender_role, 'PROVIDER');

  const caseUpdate = patient.next('case:updated');
  await api('PUT', `/cases/${caseId}/services/${serviceId}/accept`, { token: tokens.docArea });
  const update = await caseUpdate;
  assert.equal(update.case_id, caseId);
  assert.equal(update.service_status, 'ACCEPTED');

  const outsider = socketClient((await login('lab@test.io', 'Passw0rd!', 'PROVIDER')).token);
  await outsider.next('connect');
  outsider.emit('join_room', { room_id: roomId });
  const denied = await outsider.next('error');
  assert.match(denied.message, /access denied/i);

  [patient, doctor, outsider].forEach((client) => client.close());
});

test('lab orders go straight to the partner lab with one home-visit fee', { skip }, async () => {
  const setting = (key, body) => api('PUT', `/settings/${key}`, { token: tokens.admin, body });
  const bad = await setting('routing.partners', { lab_provider_id: ids.patient, radiology_provider_id: null });
  assert.equal(bad.body.code, 'INVALID_PARTNER', 'a patient id cannot be the lab partner');
  assert.equal((await setting('routing.partners', { lab_provider_id: ids['lab@test.io'], radiology_provider_id: null })).status, 200);
  assert.equal((await setting('lab.home_visit_fee', { amount: 5 })).status, 200);
  try {
    const order = await api('POST', '/cases', {
      token: tokens.patient,
      body: {
        area_id: ids.area,
        items: [{ type: 'SERVICE', id: ids.labTest }, { type: 'SERVICE', id: ids['Home doctor visit'] }],
        recipient_gender: 'MALE',
        recipient_age_group: 'ADULT',
      },
    });
    assert.equal(order.status, 201, JSON.stringify(order.body));
    const view = order.body.data;
    const lab = view.services.find((line) => line.service_id === ids.labTest);
    const visit = view.services.find((line) => line.service_id === ids['Home doctor visit']);
    const fees = view.services.filter((line) => line.service_system_key === 'lab_home_visit');
    assert.equal(fees.length, 1, 'one fee per order');
    assert.equal(Number(fees[0].bundle_price), 5, 'the fee is never discounted');
    assert.deepEqual([lab.status, lab.provider_id], ['ASSIGNED', ids['lab@test.io']], 'lab test goes to the partner');
    assert.deepEqual([fees[0].status, fees[0].provider_id], ['ASSIGNED', ids['lab@test.io']], 'the fee belongs to the lab');
    assert.deepEqual([visit.status, visit.provider_id], ['PENDING', null], 'other lines still wait for the admin');
    assert.equal(view.case.status, 'ACCEPTED');

    const labToken = (await login('lab@test.io', 'Passw0rd!', 'PROVIDER')).token;
    assert.equal((await api('GET', `/cases/${view.case.id}`, { token: labToken })).status, 200, 'the lab sees its order');

    const direct = await api('POST', '/cases', {
      token: tokens.patient,
      body: { area_id: ids.area, items: [{ type: 'SERVICE', id: fees[0].service_id }] },
    });
    assert.equal(direct.body.code, 'ITEM_NOT_FOUND', 'the fee cannot be ordered on its own');

    const catalog = await api('GET', '/services?service_kind=LAB&limit=100');
    assert.equal(catalog.body.data.some((service) => service.system_key), false, 'system items are never listed');
    assert.equal((await api('GET', `/services/${fees[0].service_id}`)).status, 404);

    const cancelled = await api('POST', `/cases/${view.case.id}/services/${lab.id}/cancel`, {
      token: tokens.admin, body: { reason: 'test' },
    });
    assert.equal(cancelled.status, 200, JSON.stringify(cancelled.body));
    const feeAfter = cancelled.body.data.services.find((line) => line.id === fees[0].id);
    assert.equal(feeAfter.status, 'CANCELLED', 'no lab test left, no visit fee');
    assert.equal(Number(cancelled.body.data.invoice.final_amount), Number(visit.bundle_price));
    await api('POST', `/cases/${view.case.id}/cancel`, { token: tokens.admin, body: {} });
  } finally {
    await setting('routing.partners', { lab_provider_id: null, radiology_provider_id: null });
    await setting('lab.home_visit_fee', { amount: 0 });
  }
});

test('a lab-only package is lab work and its price already holds the home-visit fee', { skip }, async () => {
  const setting = (key, body) => api('PUT', `/settings/${key}`, { token: tokens.admin, body });
  const created = await api('POST', '/packages', {
    token: tokens.admin,
    body: { name: 'Lab panel', total_cost: 20, service_ids: [ids.labTest] },
  });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const labPackageId = created.body.id || created.body.data?.id || created.body.package?.id;
  assert.ok(labPackageId, JSON.stringify(created.body));
  await setting('routing.partners', { lab_provider_id: ids['lab@test.io'], radiology_provider_id: null });
  await setting('lab.home_visit_fee', { amount: 5 });
  try {
    const alone = await api('POST', '/cases', {
      token: tokens.patient,
      body: { area_id: ids.area, items: [{ type: 'PACKAGE', id: labPackageId }] },
    });
    assert.equal(alone.status, 201, JSON.stringify(alone.body));
    const line = alone.body.data.services.find((s) => s.package_id === labPackageId);
    assert.equal(line.service_kind, 'LAB', 'a package of lab tests only is lab work');
    assert.deepEqual([line.status, line.provider_id], ['ASSIGNED', ids['lab@test.io']], 'it goes to the partner lab');
    assert.equal(alone.body.data.services.some((s) => s.service_system_key === 'lab_home_visit'), false,
      'no separate visit fee: the package price includes it');
    assert.equal(Number(alone.body.data.invoice.final_amount), 20);

    const withTest = await api('POST', '/cases', {
      token: tokens.patient,
      body: { area_id: ids.area, items: [{ type: 'PACKAGE', id: labPackageId }, { type: 'SERVICE', id: ids.labTest }] },
    });
    assert.equal(withTest.status, 201, JSON.stringify(withTest.body));
    assert.equal(withTest.body.data.services.some((s) => s.service_system_key === 'lab_home_visit'), false,
      'a lab test next to a lab package adds no second visit fee');

    const mixed = (await api('GET', '/packages')).body.data.find((p) => p.id === ids.package);
    assert.ok(mixed, 'the mixed package is still listed');
    for (const view of [alone, withTest]) {
      await api('POST', `/cases/${view.body.data.case.id}/cancel`, { token: tokens.admin, body: {} });
    }
  } finally {
    await setting('routing.partners', { lab_provider_id: null, radiology_provider_id: null });
    await setting('lab.home_visit_fee', { amount: 0 });
    await api('PUT', `/packages/${labPackageId}`, { token: tokens.admin, body: { is_active: false } });
  }
});

test('lab catalog: groups in admin order, popular first page, search, reorder', { skip }, async () => {
  const group = await api('POST', '/services/categories', {
    token: tokens.admin,
    body: { name: 'lab-kidney-test', name_ar: 'الكلى', name_en: 'Kidneys', service_kind: 'LAB' },
  });
  assert.equal(group.status, 201, JSON.stringify(group.body));
  const made = [];
  for (const [name, popular] of [['Creatinine', true], ['Urea', true], ['Cystatin C', false]]) {
    const res = await api('POST', '/services', {
      token: tokens.admin,
      body: { name, name_en: name, name_ar: `${name} ar`, price: 3, service_kind: 'LAB', category_id: group.body.id, is_popular: popular },
    });
    assert.equal(res.status, 201, JSON.stringify(res.body));
    made.push(res.body.id);
  }
  const groups = await api('GET', '/services/categories?service_kind=LAB');
  const listedGroup = groups.body.data.find((row) => row.id === group.body.id);
  assert.equal(listedGroup.active_count, 3);
  assert.equal(listedGroup.name_ar, 'الكلى');

  const popular = await api('GET', `/services?category_id=${group.body.id}&is_popular=true&limit=10`);
  assert.equal(popular.body.data.length, 2);
  const searched = await api('GET', `/services?service_kind=LAB&search=${encodeURIComponent('Cystatin C ar')}`);
  assert.deepEqual(searched.body.data.map((row) => row.id), [made[2]], 'Arabic names are searchable');

  const reordered = await api('PUT', '/services/reorder', { token: tokens.admin, body: { ids: [made[2], made[0], made[1]] } });
  assert.equal(reordered.status, 200, JSON.stringify(reordered.body));
  const ordered = await api('GET', `/services?category_id=${group.body.id}&limit=10`);
  assert.deepEqual(ordered.body.data.map((row) => row.id), [made[2], made[0], made[1]]);
  assert.equal((await api('PUT', '/services/reorder', { token: tokens.patient, body: { ids: made } })).status, 403);

  for (const id of made) await api('DELETE', `/services/${id}`, { token: tokens.admin });
});

test('insurance lab request: lab prices it, patient approves, money is tracked', { skip }, async () => {
  const setting = (key, body) => api('PUT', `/settings/${key}`, { token: tokens.admin, body });
  await setting('routing.partners', { lab_provider_id: ids['lab@test.io'], radiology_provider_id: null });
  await setting('lab.home_visit_fee', { amount: 5 });
  const png = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
    'base64'
  );
  try {
    const created = await api('POST', '/cases/insurance', {
      token: tokens.patient,
      form: fileForm(png, 'card.png', 'image/png', { area_id: ids.area, recipient_gender: 'FEMALE', recipient_age_group: 'ADULT' }),
    });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    const caseId = created.body.data.case.id;
    assert.equal(created.body.data.case.is_insurance, true);
    assert.equal(created.body.data.insurance.status, 'SUBMITTED');
    const testsLine = created.body.data.services.find((line) => line.service_system_key === 'lab_insurance_tests');
    const feeLine = created.body.data.services.find((line) => line.service_system_key === 'lab_home_visit');
    assert.equal(testsLine.provider_id, ids['lab@test.io']);
    assert.equal(Number(feeLine.bundle_price), 5);

    const labToken = (await login('lab@test.io', 'Passw0rd!', 'PROVIDER')).token;
    const card = await api('GET', `/cases/${caseId}/insurance/card`, { token: labToken });
    assert.equal(card.status, 200);
    assert.equal(card.headers.get('content-type'), 'image/png');
    assert.equal((await api('GET', `/cases/${caseId}/insurance/card`, { token: tokens.docFar })).status, 404, 'other providers cannot see it');

    assert.equal((await api('POST', `/cases/${caseId}/insurance/approve`, { token: tokens.patient })).status, 409, 'nothing to approve yet');
    assert.equal((await api('PUT', `/cases/${caseId}/services/${testsLine.id}/accept`, { token: labToken })).status, 200);
    const early = await api('PUT', `/cases/${caseId}/services/${testsLine.id}/start`, { token: labToken });
    assert.equal(early.body.code, 'INSURANCE_NOT_APPROVED');

    const notMine = await api('PUT', `/cases/${caseId}/insurance/quote`, {
      token: tokens.docArea, body: { tests_description: 'CBC', patient_amount: 1, lab_owes_amount: 1 },
    });
    assert.equal(notMine.status, 404);
    const quote = await api('PUT', `/cases/${caseId}/insurance/quote`, {
      token: labToken, body: { tests_description: 'CBC, TSH, Vitamin D', patient_amount: 12, lab_owes_amount: 20 },
    });
    assert.equal(quote.status, 200, JSON.stringify(quote.body));
    assert.equal(Number(quote.body.data.insurance.lab_owes_amount), 20);

    const patientView = (await api('GET', `/cases/${caseId}`, { token: tokens.patient })).body.data;
    assert.equal(patientView.insurance.status, 'QUOTED');
    assert.equal(patientView.insurance.amount_to_pay, 17, 'patient amount + visit fee');
    assert.equal('lab_owes_amount' in patientView.insurance, false, 'patients never see what the lab owes Curevie');
    assert.equal(Number(patientView.invoice.final_amount), 17);

    const approved = await api('POST', `/cases/${caseId}/insurance/approve`, { token: tokens.patient });
    assert.equal(approved.status, 200, JSON.stringify(approved.body));
    assert.equal(approved.body.data.insurance.status, 'APPROVED');

    for (const line of [testsLine, feeLine]) {
      if (line.id !== testsLine.id) {
        assert.equal((await api('PUT', `/cases/${caseId}/services/${line.id}/accept`, { token: labToken })).status, 200);
      }
      for (const step of ['start', 'complete']) {
        const res = await api('PUT', `/cases/${caseId}/services/${line.id}/${step}`, { token: labToken });
        assert.equal(res.status, 200, `${step}: ${JSON.stringify(res.body)}`);
      }
    }
    const { rows } = await pool.query(
      'SELECT COALESCE(SUM(amount), 0)::numeric AS total FROM provider_earnings WHERE case_id = $1 AND provider_id = $2',
      [caseId, ids['lab@test.io']]
    );
    assert.equal(Number(rows[0].total), 17, 'the lab earns the patient amount + the visit fee, paid out by an admin');

    const list = await api('GET', '/cases/insurance/requests', { token: tokens.admin });
    assert.equal(list.status, 200, JSON.stringify(list.body));
    const row = list.body.data.find((item) => item.case_id === caseId);
    assert.equal(Number(row.lab_owes_amount), 20);
    assert.equal(row.lab_provider_name, 'Lab Tech');
    assert.ok(list.body.summary.receivable_pending >= 20);
    const received = await api('PATCH', `/cases/${caseId}/insurance/receivable`, { token: tokens.admin, body: { status: 'RECEIVED' } });
    assert.equal(received.body.data.receivable_status, 'RECEIVED');
    assert.equal((await api('GET', '/cases/insurance/requests', { token: tokens.patient })).status, 403);
  } finally {
    await setting('routing.partners', { lab_provider_id: null, radiology_provider_id: null });
    await setting('lab.home_visit_fee', { amount: 0 });
  }
});

test('lab results reach the patient as soon as the lab uploads them', { skip }, async () => {
  const order = await api('POST', '/cases', {
    token: tokens.patient,
    body: { area_id: ids.area, items: [{ type: 'SERVICE', id: ids.labTest }], recipient_gender: 'MALE', recipient_age_group: 'ADULT' },
  });
  const caseId = order.body.data.case.id;
  const line = order.body.data.services[0];
  await api('POST', `/cases/${caseId}/assign-team`, {
    token: tokens.admin, body: { assignments: [{ case_service_id: line.id, provider_id: ids['lab@test.io'] }] },
  });
  const labToken = (await login('lab@test.io', 'Passw0rd!', 'PROVIDER')).token;
  for (const step of ['accept', 'start']) await api('PUT', `/cases/${caseId}/services/${line.id}/${step}`, { token: labToken });
  const upload = await api('POST', `/cases/${caseId}/services/${line.id}/files`, {
    token: labToken, form: fileForm(MINIMAL_PDF, 'result.pdf', 'application/pdf'),
  });
  assert.equal(upload.status, 201, JSON.stringify(upload.body));

  const patientView = (await api('GET', `/cases/${caseId}`, { token: tokens.patient })).body.data;
  assert.equal(patientView.case.status, 'IN_PROGRESS', 'the order is still open');
  assert.equal(patientView.provider_files.length, 1, 'the lab result is visible before the case is closed');
  const download = await api('GET', `/cases/${caseId}/files/${upload.body.data.id}`, { token: tokens.patient });
  assert.equal(download.status, 200);
});

test('doctor adds medical and nursing work to self and routes lab to partner', { skip }, async (t) => {
  const notify = t.mock.method(require('../modules/cases/case.events'), 'servicesAddedByProvider', () => {});
  const setting = (key, body) => api('PUT', `/settings/${key}`, { token: tokens.admin, body });
  await setting('routing.partners', { lab_provider_id: ids['lab@test.io'], radiology_provider_id: null });
  await setting('lab.home_visit_fee', { amount: 5 });
  const nursing = await api('POST', '/services', {
    token: tokens.admin, body: { name: 'Wound dressing', price: 10, service_kind: 'NURSING' },
  });
  try {
    const order = await api('POST', '/cases', {
      token: tokens.patient,
      body: { area_id: ids.area, items: [{ type: 'SERVICE', id: ids['Home doctor visit'] }], recipient_gender: 'MALE', recipient_age_group: 'ADULT' },
    });
    const caseId = order.body.data.case.id;
    const first = order.body.data.services[0];
    await api('POST', `/cases/${caseId}/assign-team`, {
      token: tokens.admin, body: { assignments: [{ case_service_id: first.id, provider_id: ids['doc.area@test.io'] }] },
    });
    await api('PUT', `/cases/${caseId}/services/${first.id}/accept`, { token: tokens.docArea });
    const before = Number((await api('GET', `/cases/${caseId}`, { token: tokens.admin })).body.data.invoice.final_amount);

    const items = [
      { type: 'SERVICE', id: ids['Home doctor visit'], notes: 'follow-up' },
      { type: 'SERVICE', id: ids.labTest },
      { type: 'SERVICE', id: nursing.body.id },
    ];
    assert.equal((await api('POST', `/cases/${caseId}/services`, { token: tokens.docFar, body: { items } })).status, 404,
      'only providers on the order can add to it');
    assert.equal((await api('POST', `/cases/${caseId}/services`, { token: tokens.patient, body: { items } })).status, 403);

    // A "coming soon" service cannot be added by the provider either, and it refuses the whole request.
    await api('PUT', `/services/${nursing.body.id}`, { token: tokens.admin, body: { coming_soon: true } });
    const soon = await api('POST', `/cases/${caseId}/services`, { token: tokens.docArea, body: { items } });
    assert.equal(soon.status, 400, JSON.stringify(soon.body));
    assert.equal(soon.body.code, 'ITEM_COMING_SOON');
    const untouched = (await api('GET', `/cases/${caseId}`, { token: tokens.admin })).body.data;
    assert.equal(untouched.services.length, 1, 'nothing was added');
    await api('PUT', `/services/${nursing.body.id}`, { token: tokens.admin, body: { coming_soon: false } });

    const added = await api('POST', `/cases/${caseId}/services`, { token: tokens.docArea, body: { items } });
    assert.equal(added.status, 201, JSON.stringify(added.body));
    const adminView = (await api('GET', `/cases/${caseId}`, { token: tokens.admin })).body.data;
    const lines = adminView.services.filter((line) => line.id !== first.id);
    const visit = lines.find((line) => line.service_id === ids['Home doctor visit']);
    const lab = lines.find((line) => line.service_id === ids.labTest);
    const care = lines.find((line) => line.service_id === nursing.body.id);
    const fee = lines.find((line) => line.service_system_key === 'lab_home_visit');
    assert.deepEqual([visit.status, visit.provider_id], ['ACCEPTED', ids['doc.area@test.io']], 'own kind: assigned to the doctor');
    assert.deepEqual([lab.status, lab.provider_id], ['ASSIGNED', ids['lab@test.io']], 'lab test: to the partner lab');
    assert.deepEqual([care.status, care.provider_id], ['ACCEPTED', ids['doc.area@test.io']]);
    assert.equal(notify.mock.calls.at(-1).arguments[0].waitingForAdmin, false);
    assert.deepEqual(added.body.data.added_service_routes, [
      { item_id: visit.service_id, destination: 'SELF' },
      { item_id: lab.service_id, destination: 'PARTNER' },
      { item_id: care.service_id, destination: 'SELF' },
    ]);
    assert.equal(fee.provider_id, ids['lab@test.io']);
    const expected = before + Number(visit.bundle_price) + Number(lab.bundle_price) + Number(care.bundle_price) + 5;
    assert.equal(Number(adminView.invoice.final_amount), Number(expected.toFixed(3)), 'the invoice follows, no approval step');
    assert.ok(adminView.lifecycle.some((event) => event.event_type === 'SERVICE_ADDED_BY_PROVIDER'));

    await api('POST', `/cases/${caseId}/cancel`, { token: tokens.admin, body: {} });
  } finally {
    await api('DELETE', `/services/${nursing.body.id}`, { token: tokens.admin });
    await setting('routing.partners', { lab_provider_id: null, radiology_provider_id: null });
    await setting('lab.home_visit_fee', { amount: 0 });
  }
});

test('nurse additions keep the same invoice, respect partner settings and leave previous referrals alone', { skip }, async (t) => {
  const notify = t.mock.method(require('../modules/cases/case.events'), 'servicesAddedByProvider', () => {});
  const admin = tokens.admin;
  const { rows: [nurse, radio] } = await pool.query(
    `INSERT INTO service_providers (full_name, email, password, type) VALUES
      ('Routing Nurse','routing.nurse@test.io',$1,'NURSE'),
      ('Routing Imaging','routing.radio@test.io',$1,'RADIOLOGY_TECH') RETURNING id,email`,
    [await require('bcryptjs').hash('Passw0rd!', 4)]
  );
  const token = (await login(nurse.email, 'Passw0rd!', 'PROVIDER')).token;
  const makeService = async (name, service_kind) => (await api('POST', '/services', {
    token: admin, body: { name, price: 10, service_kind },
  })).body.id;
  const care = await makeService('Nursing follow-up', 'NURSING');
  const scan = await makeService('Imaging follow-up', 'RADIOLOGY');
  const visit = ids['Home doctor visit'];
  const items = (...values) => values.map((id) => ({ type: 'SERVICE', id }));
  const settings = async (lab_provider_id, radiology_provider_id) => {
    const res = await api('PUT', '/settings/routing.partners', { token: admin, body: { lab_provider_id, radiology_provider_id } });
    assert.equal(res.status, 200, JSON.stringify(res.body));
  };
  const order = await api('POST', '/cases', { token: tokens.patient, body: {
    area_id: ids.area, items: items(care), recipient_gender: 'MALE', recipient_age_group: 'ADULT',
  } });
  const original = order.body.data.services[0];
  const path = `/cases/${order.body.data.case.id}`;
  const read = async () => (await api('GET', path, { token: admin })).body.data;
  const add = async (...values) => {
    const res = await api('POST', path + '/services', { token, body: { items: items(...values) } });
    assert.equal(res.status, 201, JSON.stringify(res.body));
    return res.body.data.added_service_routes.map((route) => route.destination);
  };
  try {
    await settings(null, null);
    await api('POST', path + '/assign-team', { token: admin, body: {
      assignments: [{ case_service_id: original.id, provider_id: nurse.id }],
    } });
    await api('PUT', path + '/services/' + original.id + '/accept', { token });
    const before = await read();
    assert.deepEqual(await add(care, visit, ids.labTest, scan), ['SELF', 'ADMIN', 'ADMIN', 'ADMIN']);
    assert.equal(notify.mock.calls.at(-1).arguments[0].waitingForAdmin, true);
    const first = await read();
    assert.equal(first.invoice.id, before.invoice.id);
    assert.equal(first.services.length, 5);
    const pending = first.services.filter((line) => line.service_id !== care);
    assert.equal(pending.length, 3);
    for (const line of pending) assert.deepEqual([line.status, line.provider_id], ['PENDING', null]);
    for (const line of first.services.filter((line) => line.service_id === care)) {
      assert.deepEqual([line.status, line.provider_id], ['ACCEPTED', nurse.id]);
    }
    const addedTotal = first.services.filter((line) => line.id !== original.id)
      .reduce((total, line) => total + Number(line.bundle_price), 0);
    assert.equal(Number(first.invoice.final_amount), Number((Number(before.invoice.final_amount) + addedTotal).toFixed(3)));

    await settings(ids['lab@test.io'], radio.id);
    assert.deepEqual(await add(ids.labTest, scan), ['PARTNER', 'PARTNER']);
    assert.equal(notify.mock.calls.at(-1).arguments[0].waitingForAdmin, false);
    const second = await read();
    const newLines = second.services.filter((line) => !first.services.some((old) => old.id === line.id));
    assert.equal(newLines.length, 2);
    for (const line of newLines) {
      assert.equal(line.status, 'ASSIGNED');
      assert.equal(line.provider_id, line.service_id === scan ? radio.id : ids['lab@test.io']);
    }
    const assignedScan = newLines.find((line) => line.service_id === scan);
    const rejected = await api('PUT', path + '/services/' + assignedScan.id + '/reject', {
      token: (await login(radio.email, 'Passw0rd!', 'PROVIDER')).token, body: { reason: 'Unavailable' },
    });
    assert.equal(rejected.status, 200);
    await pool.query('UPDATE service_providers SET is_active = false WHERE id = $1', [radio.id]);
    assert.deepEqual(await add(scan), ['ADMIN']);
    await pool.query('UPDATE service_providers SET is_active = true WHERE id = $1', [radio.id]);
    assert.deepEqual(await add(care), ['SELF']);
    const last = await read();
    for (const old of [...pending, assignedScan]) {
      const line = last.services.find((row) => row.id === old.id);
      assert.deepEqual([line.status, line.provider_id], ['PENDING', null]);
    }
  } finally {
    await settings(null, null);
    await api('POST', path + '/cancel', { token: admin, body: {} });
    for (const id of [care, scan]) await api('DELETE', '/services/' + id, { token: admin });
    await pool.query('UPDATE service_providers SET is_active = false WHERE id = ANY($1)', [[nurse.id, radio.id]]);
  }
});

test('provider expenses: receipt, admin review, paid with the next payout, never shown to the patient', { skip }, async () => {
  const png = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
    'base64'
  );
  const order = await api('POST', '/cases', {
    token: tokens.patient,
    body: { area_id: ids.area, items: [{ type: 'SERVICE', id: ids['Home doctor visit'] }], recipient_gender: 'MALE', recipient_age_group: 'ADULT' },
  });
  const caseId = order.body.data.case.id;
  const line = order.body.data.services[0];
  await api('POST', `/cases/${caseId}/assign-team`, {
    token: tokens.admin, body: { assignments: [{ case_service_id: line.id, provider_id: ids['doc.area@test.io'] }] },
  });
  await api('PUT', `/cases/${caseId}/services/${line.id}/accept`, { token: tokens.docArea });
  const invoiceBefore = (await api('GET', `/cases/${caseId}`, { token: tokens.patient })).body.data.invoice.final_amount;

  const submit = (token) => api('POST', `/cases/${caseId}/expenses`, {
    token, form: fileForm(png, 'receipt.png', 'image/png', { amount: '7.5', description: 'Paracetamol given at the visit' }),
  });
  assert.equal((await submit(tokens.docFar)).status, 404, 'only providers on the order');
  const created = await submit(tokens.docArea);
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const expense = created.body.data;
  assert.equal(expense.status, 'PENDING');
  assert.equal(expense.amount, 7.5);
  assert.equal('receipt_file_key' in expense, false, 'storage keys never leave the server');
  assert.equal((await api('POST', `/cases/${caseId}/expenses`, {
    token: tokens.docArea, body: { amount: 1, description: 'no receipt' },
  })).status, 400, 'a receipt is required');

  const patientView = (await api('GET', `/cases/${caseId}`, { token: tokens.patient })).body.data;
  assert.equal('expenses' in patientView, false, 'patients never see expenses');
  assert.equal(patientView.invoice.final_amount, invoiceBefore, 'and are never charged for them');
  const providerView = (await api('GET', `/cases/${caseId}`, { token: tokens.docArea })).body.data;
  assert.equal(providerView.case_actions.can_add_expense, true);
  assert.equal(providerView.expenses.length, 1);

  const awaiting = await api('GET', '/earnings/expenses?status=PENDING', { token: tokens.admin });
  assert.ok(awaiting.body.data.some((row) => row.id === expense.id));
  assert.ok(awaiting.body.summary.awaiting_review_total >= 7.5);
  assert.equal((await api('GET', `/earnings/expenses/${expense.id}/receipt`, { token: tokens.docFar })).status, 404);
  assert.equal((await api('GET', `/earnings/expenses/${expense.id}/receipt`, { token: tokens.docArea })).status, 200);

  assert.equal((await api('PATCH', `/earnings/expenses/${expense.id}`, { token: tokens.admin, body: { action: 'reject' } })).status, 400,
    'a rejection needs a reason');
  const approved = await api('PATCH', `/earnings/expenses/${expense.id}`, { token: tokens.admin, body: { action: 'approve' } });
  assert.equal(approved.body.data.status, 'APPROVED');
  assert.equal((await api('PATCH', `/earnings/expenses/${expense.id}`, { token: tokens.admin, body: { action: 'approve' } })).status, 409);

  const balances = (await api('GET', '/earnings/balances', { token: tokens.admin })).body.data;
  const mine = balances.find((row) => row.provider_id === ids['doc.area@test.io']);
  assert.ok(mine.expenses_pending_total >= 7.5);
  assert.equal(mine.owed_total, Number((mine.pending_total + mine.expenses_pending_total).toFixed(3)));

  const payout = await api('POST', '/earnings/payouts', {
    token: tokens.admin, body: { provider_id: ids['doc.area@test.io'], method: 'CASH' },
  });
  assert.equal(payout.status, 201, JSON.stringify(payout.body));
  assert.equal(Number(payout.body.data.payout.amount), mine.owed_total, 'earnings and approved expenses are paid together');
  assert.equal(payout.body.data.expenses_count >= 1, true);
  const paid = (await api('GET', `/cases/${caseId}/expenses`, { token: tokens.docArea })).body.data[0];
  assert.equal(paid.status, 'PAID');
  await api('POST', `/cases/${caseId}/cancel`, { token: tokens.admin, body: {} });
});

test('identity: ID document once per account, guests verify ID and phone per order, tracking message logged', { skip }, async () => {
  const png = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
    'base64'
  );
  const setRules = (value) => pool.query("UPDATE app_settings SET value = $1::jsonb WHERE key = 'verification'", [JSON.stringify(value)]);
  const blocked = await api('PUT', '/settings/verification', { token: tokens.admin, body: { require_id: true, require_phone: true } });
  assert.equal(blocked.status, 400, 'phone checks cannot be required while no message provider is configured');
  assert.equal((await api('PUT', '/settings/verification', { token: tokens.admin, body: { require_id: true, require_phone: false } })).status, 200);
  try {
    const publicSettings = await api('GET', '/settings/public');
    assert.deepEqual(publicSettings.body.data.verification, { require_id: true, require_phone: false });

    // Registered patient: ID once, then every order goes through.
    const orderBody = { area_id: ids.area, items: [{ type: 'SERVICE', id: ids['Home doctor visit'] }], recipient_gender: 'MALE', recipient_age_group: 'ADULT' };
    const refused = await api('POST', '/cases', { token: tokens.patient, body: orderBody });
    assert.equal(refused.status, 403);
    assert.equal(refused.body.code, 'VERIFICATION_REQUIRED');
    assert.deepEqual(refused.body.details.missing, ['id_document']);
    const uploaded = await api('POST', '/verification/id-document', { token: tokens.patient, form: fileForm(png, 'id.png', 'image/png') });
    assert.equal(uploaded.status, 201, JSON.stringify(uploaded.body));
    assert.equal(uploaded.body.data.id_check.status, 'UNCHECKED', 'no reading service configured: accepted, left for the admin');
    const status = (await api('GET', '/verification/status', { token: tokens.patient })).body.data;
    assert.equal(status.id_document_uploaded, true);
    assert.equal(status.id_document_accepted, true);
    const ordered = await api('POST', '/cases', { token: tokens.patient, body: orderBody });
    assert.equal(ordered.status, 201, JSON.stringify(ordered.body));
    assert.equal('identity' in ordered.body.data, false, 'only admins see identity details');
    assert.equal('patient_has_id_document' in ordered.body.data.case, false);
    const adminOrder = (await api('GET', `/cases/${ordered.body.data.case.id}`, { token: tokens.admin })).body.data;
    assert.equal(adminOrder.identity.id_document_path, `/verification/id-documents/patients/${ids.patient}`);
    assert.equal(adminOrder.identity.id_check.status, 'UNCHECKED');
    assert.equal((await api('GET', adminOrder.identity.id_document_path, { token: tokens.admin })).status, 200);
    assert.equal((await api('GET', adminOrder.identity.id_document_path, { token: tokens.patient })).status, 403);
    const messages = (await api('GET', adminOrder.identity.messages_path, { token: tokens.admin })).body.data;
    assert.deepEqual(messages.map((m) => [m.kind, m.channel, m.status]), [['ORDER_TRACKING', 'LOG', 'LOGGED']],
      'the tracking-link message is recorded (log driver: no provider configured)');

    // Guests: ID + phone code on every order.
    await setRules({ require_id: true, require_phone: true });
    const guestBody = {
      guest_name: 'Verified Guest', guest_phone: '0781112233', address: 'Abdoun, building 4', area_id: ids.area,
      items: [{ type: 'SERVICE', id: ids['Home doctor visit'] }], recipient_gender: 'FEMALE', recipient_age_group: 'ADULT',
    };
    const noProof = await api('POST', '/cases/public', { body: guestBody });
    assert.deepEqual(noProof.body.details?.missing, ['phone'], 'the ID is sent after the order, from the tracking page');

    const idUpload = await api('POST', '/verification/id-document', { form: fileForm(png, 'id.png', 'image/png') });
    assert.equal(idUpload.status, 201);
    const codeRequest = await api('POST', '/verification/phone/request', { body: { phone: '0781112233' } });
    assert.equal(codeRequest.status, 200, JSON.stringify(codeRequest.body));
    assert.match(codeRequest.body.data.dev_code, /^\d{6}$/, 'outside production, with no provider, the code is returned for testing');
    assert.equal((await api('POST', '/verification/phone/request', { body: { phone: '0612345678' } })).body.code, 'INVALID_PHONE',
      'landlines and foreign numbers cannot receive the code');
    const wrong = await api('POST', '/verification/phone/confirm', {
      body: { phone: '0781112233', code: codeRequest.body.data.dev_code === '000000' ? '111111' : '000000' },
    });
    assert.equal(wrong.body.code, 'INVALID_CODE');
    const confirmed = await api('POST', '/verification/phone/confirm', { body: { phone: '+962 78 111 2233', code: codeRequest.body.data.dev_code } });
    assert.equal(confirmed.status, 200, JSON.stringify(confirmed.body));

    const otherPhone = await api('POST', '/cases/public', {
      body: { ...guestBody, guest_phone: '0790000001', id_document_token: idUpload.body.data.id_document_token,
        phone_verification_token: confirmed.body.data.verification_token },
    });
    assert.deepEqual(otherPhone.body.details?.missing, ['phone'], 'the code proves one number only');
    const guestOrder = await api('POST', '/cases/public', {
      body: { ...guestBody, id_document_token: idUpload.body.data.id_document_token,
        phone_verification_token: confirmed.body.data.verification_token },
    });
    assert.equal(guestOrder.status, 201, JSON.stringify(guestOrder.body));
    const guestCase = (await pool.query('SELECT id FROM cases WHERE guest_name = $1 ORDER BY created_at DESC LIMIT 1', ['Verified Guest'])).rows[0];
    const guestAdmin = (await api('GET', `/cases/${guestCase.id}`, { token: tokens.admin })).body.data;
    assert.equal(guestAdmin.identity.phone_verified, true);
    assert.equal((await api('GET', guestAdmin.identity.id_document_path, { token: tokens.admin })).status, 200);
    const reused = await api('POST', '/cases/public', {
      body: { ...guestBody, id_document_token: idUpload.body.data.id_document_token,
        phone_verification_token: confirmed.body.data.verification_token },
    });
    assert.equal(reused.body.code, 'ID_DOCUMENT_EXPIRED', 'an uploaded ID serves one order');

    for (const caseId of [ordered.body.data.case.id, guestCase.id]) {
      await api('POST', `/cases/${caseId}/cancel`, { token: tokens.admin, body: {} });
    }
  } finally {
    await setRules({ require_id: false, require_phone: false });
  }
});

test('guest order first, ID afterwards from the tracking link; the place is an address or a map point', { skip }, async () => {
  const png = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
    'base64'
  );
  const setRules = (value) => pool.query("UPDATE app_settings SET value = $1::jsonb WHERE key = 'verification'", [JSON.stringify(value)]);
  const base = {
    guest_name: 'Later Id', guest_phone: '0781117700', area_id: ids.area,
    items: [{ type: 'SERVICE', id: ids['Home doctor visit'] }], recipient_gender: 'MALE', recipient_age_group: 'ADULT',
  };
  await setRules({ require_id: true, require_phone: false });
  try {
    // The place: neither an address nor a point is refused; a point alone is enough.
    const noPlace = await api('POST', '/cases/public', { body: base });
    assert.equal(noPlace.status, 400, JSON.stringify(noPlace.body));
    const halfPoint = await api('POST', '/cases/public', { body: { ...base, lat: 31.95 } });
    assert.equal(halfPoint.status, 400);
    const ordered = await api('POST', '/cases/public', { body: { ...base, lat: 31.9539, lng: 35.9106 } });
    assert.equal(ordered.status, 201, JSON.stringify(ordered.body));
    const token = ordered.body.data.tracking_token;
    const stored = (await pool.query('SELECT id, address, location_lat, guest_id_document_key FROM cases WHERE guest_name = $1', ['Later Id'])).rows[0];
    assert.equal(stored.address, 'الموقع محدد على الخريطة', 'a point alone is stored with a fixed address text');
    assert.equal(Number(stored.location_lat), 31.9539);
    assert.equal(stored.guest_id_document_key, null, 'the order exists without an ID');

    // The tracking page is told the ID is still needed, with nothing personal in the answer.
    const before = (await api('GET', `/cases/track/${token}`)).body.data;
    assert.deepEqual(before.identity, { id_required: true, id_uploaded: false, id_accepted: false, id_check: null });

    // Upload from the tracking link.
    assert.equal((await api('POST', '/cases/track/AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA/id-document', { form: fileForm(png, 'id.png', 'image/png') })).status, 404);
    assert.equal((await api('POST', `/cases/track/${token}/id-document`, { form: fileForm(Buffer.from('%PDF-1.4 not a photo'), 'id.pdf', 'application/pdf') })).status, 400,
      'the ID must be a photo');
    const sent = await api('POST', `/cases/track/${token}/id-document`, { form: fileForm(png, 'id.png', 'image/png') });
    assert.equal(sent.status, 201, JSON.stringify(sent.body));
    assert.equal(sent.body.data.id_uploaded, true);
    assert.equal(sent.body.data.id_accepted, true, 'no reader in tests: the photo is kept for the team (UNCHECKED)');
    assert.equal(sent.body.data.id_check.document, null, 'names read from the document never go to the tracking page');
    const after = (await api('GET', `/cases/track/${token}`)).body.data;
    assert.equal(after.identity.id_accepted, true);
    const adminOrder = (await api('GET', `/cases/${stored.id}`, { token: tokens.admin })).body.data;
    assert.equal((await api('GET', adminOrder.identity.id_document_path, { token: tokens.admin })).status, 200, 'the admin sees the photo');
    const again = await api('POST', `/cases/track/${token}/id-document`, { form: fileForm(png, 'id.png', 'image/png') });
    assert.equal(again.status, 409);
    assert.equal(again.body.code, 'ID_ALREADY_ACCEPTED');

    // A photo the check refused can be replaced, and the refused one is removed.
    const firstUpload = (await pool.query('SELECT id, file_key FROM id_document_uploads WHERE case_id = $1', [stored.id])).rows;
    assert.equal(firstUpload.length, 1);
    await pool.query("UPDATE id_checks SET status = 'FAILED', reasons = '[\"NOT_AN_ID\"]'::jsonb WHERE upload_id = $1", [firstUpload[0].id]);
    assert.equal((await api('GET', `/cases/track/${token}`)).body.data.identity.id_accepted, false);
    const help = await api('POST', `/cases/track/${token}/id-check/contact`, { body: { note: 'please look' } });
    assert.equal(help.status, 201, JSON.stringify(help.body));
    const retry = await api('POST', `/cases/track/${token}/id-document`, { form: fileForm(png, 'id2.png', 'image/png') });
    assert.equal(retry.status, 201, JSON.stringify(retry.body));
    const uploads = (await pool.query('SELECT id FROM id_document_uploads WHERE case_id = $1 ORDER BY created_at', [stored.id])).rows;
    assert.equal(uploads.length, 2, 'the refused photo stays because the admin was asked to look at it');
    await pool.query("UPDATE id_checks SET status = 'FAILED' WHERE upload_id = $1", [uploads[1].id]);
    const third = await api('POST', `/cases/track/${token}/id-document`, { form: fileForm(png, 'id3.png', 'image/png') });
    assert.equal(third.status, 201, JSON.stringify(third.body));
    const left = (await pool.query('SELECT id FROM id_document_uploads WHERE case_id = $1', [stored.id])).rows.map((row) => row.id);
    assert.equal(left.includes(uploads[1].id), false, 'a refused photo nobody asked about is deleted when it is replaced');

    // A cancelled order takes no ID.
    await api('POST', `/cases/${stored.id}/cancel`, { token: tokens.admin, body: {} });
    await pool.query("UPDATE id_checks SET status = 'FAILED' WHERE id = (SELECT guest_id_check_id FROM cases WHERE id = $1)", [stored.id]);
    const cancelled = await api('POST', `/cases/track/${token}/id-document`, { form: fileForm(png, 'id.png', 'image/png') });
    assert.equal(cancelled.body.code, 'ORDER_CANCELLED');
  } finally {
    await setRules({ require_id: false, require_phone: false });
  }
});

test('automatic ID check: a rejected ID blocks ordering, the patient asks the admin, the admin approves', { skip }, async () => {
  const { td1, startFakeReader } = require('./helpers/mrz');
  const png = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
    'base64'
  );
  // The stand-in reader answers by the file's first byte: the test chooses which ID is "photographed".
  let answer = null;
  const reader = await startFakeReader(() => answer);
  process.env.IDCHECK_URL = reader.url;
  const setRules = (value) => pool.query("UPDATE app_settings SET value = $1::jsonb WHERE key = 'verification'", [JSON.stringify(value)]);
  await setRules({ require_id: true, require_phone: false });
  await pool.query("UPDATE patients SET date_of_birth = '1990-01-15', gender = 'male' WHERE id = $1", [ids.patient]);
  const matching = td1({ surname: 'ONE', given: 'PATIENT', birth: '900115', sex: 'M' }).join('\n');
  const orderBody = { area_id: ids.area, items: [{ type: 'SERVICE', id: ids['Home doctor visit'] }], recipient_gender: 'MALE', recipient_age_group: 'ADULT' };
  try {
    assert.equal((await api('PUT', '/settings/admin.alerts', { token: tokens.admin, body: { whatsapp_phone: '0791112222' } })).status, 200);

    // Not an ID at all.
    answer = { found: false, mrz_text: null };
    const notId = await api('POST', '/verification/id-document', { token: tokens.patient, form: fileForm(png, 'cat.png', 'image/png') });
    assert.equal(notId.status, 201, JSON.stringify(notId.body));
    assert.deepEqual([notId.body.data.id_check.status, notId.body.data.id_check.reasons], ['FAILED', ['NOT_AN_ID']]);
    assert.equal((await api('POST', '/verification/id-document', { token: tokens.patient, form: fileForm(MINIMAL_PDF, 'id.pdf', 'application/pdf') })).body.code,
      'ID_PHOTO_REQUIRED', 'the ID must be a photo');

    // An ID with another birth date: refused, and ordering stops.
    answer = { found: true, mrz_text: td1({ surname: 'ONE', given: 'PATIENT', birth: '910115' }).join('\n') };
    const wrongPerson = await api('POST', '/verification/id-document', { token: tokens.patient, form: fileForm(png, 'id.png', 'image/png') });
    assert.deepEqual(wrongPerson.body.data.id_check.reasons, ['BIRTH_DATE_MISMATCH']);
    const status = (await api('GET', '/verification/status', { token: tokens.patient })).body.data;
    assert.equal(status.id_document_uploaded, true);
    assert.equal(status.id_document_accepted, false);
    assert.equal(status.id_check.status, 'FAILED');
    const refused = await api('POST', '/cases', { token: tokens.patient, body: orderBody });
    assert.equal(refused.status, 403);
    assert.deepEqual(refused.body.details.missing, ['id_document']);

    // "Contact the admin": once; lands in contact messages with the check, notifies admins, WhatsApp alert.
    const contact = await api('POST', '/verification/id-check/contact', { token: tokens.patient, body: { note: 'هذه هويتي' } });
    assert.equal(contact.status, 201, JSON.stringify(contact.body));
    assert.deepEqual(contact.body.data, { sent: true, already_sent: false });
    const again = await api('POST', '/verification/id-check/contact', { token: tokens.patient, body: {} });
    assert.deepEqual(again.body.data, { sent: false, already_sent: true }, 'a second press sends nothing');
    const inbox = (await api('GET', '/contact', { token: tokens.admin })).body.data;
    const help = inbox.find((m) => m.source === 'ID_CHECK');
    assert.ok(help, 'the request is in the admin contact messages');
    assert.equal(help.name, 'Patient One');
    assert.equal(help.email, null);
    assert.match(help.message, /تاريخ الميلاد/);
    assert.equal(help.id_check.status, 'FAILED');
    assert.equal(help.id_check.birth_date, '1991-01-15', 'the admin sees what was read');
    assert.equal(help.id_check.national_number, '9871234567');
    assert.equal((await api('GET', help.id_check.document_path, { token: tokens.admin })).status, 200, 'the admin opens the photo');
    assert.equal((await api('GET', help.id_check.document_path, { token: tokens.patient })).status, 403);
    await new Promise((resolve) => setTimeout(resolve, 100)); // notifications are sent after the response
    const bell = await pool.query("SELECT COUNT(*)::int AS n FROM notifications WHERE type = 'ID_CHECK_HELP'");
    assert.ok(bell.rows[0].n >= 1, 'admins are notified');
    const alert = await pool.query("SELECT recipient, status FROM outbound_messages WHERE kind = 'ADMIN_ALERT' ORDER BY created_at DESC LIMIT 1");
    assert.deepEqual(alert.rows[0], { recipient: '962791112222', status: 'LOGGED' }, 'WhatsApp alert to the admin number (log driver here)');

    // The admin approves: ordering works; approving twice is refused; patients cannot approve.
    assert.equal((await api('POST', `/verification/id-checks/${help.id_check.id}/approve`, { token: tokens.patient })).status, 403);
    const approved = await api('POST', `/verification/id-checks/${help.id_check.id}/approve`, { token: tokens.admin });
    assert.equal(approved.status, 200, JSON.stringify(approved.body));
    assert.equal(approved.body.data.status, 'APPROVED');
    assert.equal((await api('POST', `/verification/id-checks/${help.id_check.id}/approve`, { token: tokens.admin })).body.code, 'ID_CHECK_NOT_FAILED');
    const ordered = await api('POST', '/cases', { token: tokens.patient, body: orderBody });
    assert.equal(ordered.status, 201, JSON.stringify(ordered.body));

    // A matching ID is verified straight away; asking the admin about it is refused.
    answer = { found: true, mrz_text: matching };
    const good = await api('POST', '/verification/id-document', { token: tokens.patient, form: fileForm(png, 'id.png', 'image/png') });
    assert.equal(good.body.data.id_check.status, 'VERIFIED', JSON.stringify(good.body.data.id_check));
    assert.equal(good.body.data.id_check.document.given_names, 'PATIENT');
    assert.equal((await api('POST', '/verification/id-check/contact', { token: tokens.patient, body: {} })).body.code, 'ID_CHECK_NOT_FAILED');
    assert.equal((await api('GET', help.id_check.document_path, { token: tokens.admin })).status, 404, 'the replaced photo is gone');

    // Guests: an under-18 ID is refused at ordering; the guest can ask the admin with name and phone.
    const guestBody = {
      guest_name: 'Young Guest', guest_phone: '0781113344', address: 'Abdoun, building 9', area_id: ids.area,
      items: [{ type: 'SERVICE', id: ids['Home doctor visit'] }], recipient_gender: 'FEMALE', recipient_age_group: 'ADULT',
    };
    answer = { found: true, mrz_text: td1({ birth: '120101' }).join('\n') };
    const minor = await api('POST', '/verification/id-document', { form: fileForm(png, 'id.png', 'image/png', { full_name: 'Young Guest' }) });
    assert.deepEqual(minor.body.data.id_check.reasons, ['NAME_MISMATCH', 'UNDERAGE'], 'the name the guest typed is compared too');
    const token = minor.body.data.id_document_token;
    const blockedGuest = await api('POST', '/cases/public', { body: { ...guestBody, id_document_token: token } });
    assert.equal(blockedGuest.status, 403);
    assert.equal(blockedGuest.body.details.id_check, 'FAILED');
    assert.equal((await api('POST', '/verification/id-check/contact', { body: { id_document_token: token } })).body.code,
      'VALIDATION_ERROR', 'guests give their name and phone');
    const guestHelp = await api('POST', '/verification/id-check/contact', {
      body: { id_document_token: token, name: 'Young Guest', phone: '0781113344' },
    });
    assert.equal(guestHelp.status, 201, JSON.stringify(guestHelp.body));
    const guestCheckId = (await pool.query('SELECT id FROM id_checks WHERE upload_id = $1', [token])).rows[0].id;
    await api('POST', `/verification/id-checks/${guestCheckId}/approve`, { token: tokens.admin });
    const guestOrder = await api('POST', '/cases/public', { body: { ...guestBody, id_document_token: token } });
    assert.equal(guestOrder.status, 201, JSON.stringify(guestOrder.body));
    const guestCase = (await pool.query('SELECT id, guest_id_check_id FROM cases WHERE guest_name = $1', ['Young Guest'])).rows[0];
    assert.equal(guestCase.guest_id_check_id, guestCheckId);
    const guestAdmin = (await api('GET', `/cases/${guestCase.id}`, { token: tokens.admin })).body.data;
    assert.equal(guestAdmin.identity.id_check.status, 'APPROVED');

    for (const caseId of [ordered.body.data.case.id, guestCase.id]) {
      await api('POST', `/cases/${caseId}/cancel`, { token: tokens.admin, body: {} });
    }
  } finally {
    delete process.env.IDCHECK_URL;
    await reader.close();
    await setRules({ require_id: false, require_phone: false });
  }
});

test('push notifications: device subscription needs the server keys, test push needs a device', { skip }, async () => {
  const subscription = { endpoint: 'https://push.example.test/device-1', keys: { p256dh: 'BPublicKeyOfTheDevice', auth: 'authsecret' } };
  delete process.env.VAPID_PUBLIC_KEY;
  assert.deepEqual((await api('GET', '/notifications/push/key', { token: tokens.admin })).body.data, { public_key: null });
  assert.equal((await api('POST', '/notifications/push/subscriptions', { token: tokens.admin, body: subscription })).body.code, 'PUSH_NOT_CONFIGURED');
  const webpush = require('web-push');
  const keys = webpush.generateVAPIDKeys();
  process.env.VAPID_PUBLIC_KEY = keys.publicKey;
  process.env.VAPID_PRIVATE_KEY = keys.privateKey;
  try {
    assert.equal((await api('GET', '/notifications/push/key', { token: tokens.admin })).body.data.public_key, keys.publicKey);
    assert.equal((await api('POST', '/notifications/push/test', { token: tokens.admin })).body.code, 'PUSH_NO_DEVICE');
    assert.equal((await api('POST', '/notifications/push/subscriptions', { token: tokens.admin, body: { ...subscription, endpoint: 'http://insecure' } })).status, 400);
    assert.equal((await api('POST', '/notifications/push/subscriptions', { token: tokens.admin, body: subscription })).status, 201);
    assert.equal((await api('POST', '/notifications/push/subscriptions', { token: tokens.admin, body: subscription })).status, 201, 'saving again is fine');
    const rows = await pool.query('SELECT user_id, user_role FROM push_subscriptions WHERE endpoint = $1', [subscription.endpoint]);
    assert.equal(rows.rowCount, 1);
    assert.equal(rows.rows[0].user_role, 'ADMIN');
    assert.equal((await api('DELETE', '/notifications/push/subscriptions', { token: tokens.admin, body: { endpoint: subscription.endpoint } })).status, 200);
    assert.equal((await pool.query('SELECT 1 FROM push_subscriptions WHERE endpoint = $1', [subscription.endpoint])).rowCount, 0);
  } finally {
    delete process.env.VAPID_PUBLIC_KEY;
    delete process.env.VAPID_PRIVATE_KEY;
  }
});

test('admin WhatsApp page: status, primary channel, test message and message log', { skip }, async () => {
  assert.equal((await api('GET', '/whatsapp/status', { token: tokens.patient })).status, 403, 'admins only');
  const status = await api('GET', '/whatsapp/status', { token: tokens.admin });
  assert.equal(status.status, 200, JSON.stringify(status.body));
  assert.equal(status.body.data.primary, 'QR');
  assert.equal(status.body.data.qr.status, 'DISCONNECTED');
  assert.equal(status.body.data.qr.qr_data_url, null);
  assert.equal(status.body.data.official.status, 'DISCONNECTED');
  assert.equal(status.body.data.official.template_code, 'curevie_code');
  assert.equal(status.body.data.can_deliver, false);

  const primary = await api('PUT', '/whatsapp/primary', { token: tokens.admin, body: { provider: 'OFFICIAL' } });
  assert.equal(primary.body.data.primary, 'OFFICIAL');
  assert.equal((await api('PUT', '/whatsapp/primary', { token: tokens.admin, body: { provider: 'SMS' } })).status, 400);
  await api('PUT', '/whatsapp/primary', { token: tokens.admin, body: { provider: 'QR' } });

  const badOfficial = await api('PUT', '/whatsapp/official', { token: tokens.admin, body: { phone_number_id: 'abc' } });
  assert.equal(badOfficial.status, 400);
  const noToken = await api('PUT', '/whatsapp/official', { token: tokens.admin, body: { phone_number_id: '1234567890' } });
  assert.equal(noToken.body.code, 'TOKEN_REQUIRED', 'the first save needs the access token');

  const fromQr = await api('POST', '/whatsapp/test', { token: tokens.admin, body: { phone: '0791234567', provider: 'QR' } });
  assert.equal(fromQr.body.code, 'TEST_NOT_SENT', 'a channel that is not linked cannot send the test');
  const anyChannel = await api('POST', '/whatsapp/test', { token: tokens.admin, body: { phone: '0791234567' } });
  assert.equal(anyChannel.status, 200);
  assert.equal(anyChannel.body.data.status, 'LOGGED', 'with nothing linked the message is only recorded');

  const log = await api('GET', '/whatsapp/messages?limit=5', { token: tokens.admin });
  assert.equal(log.status, 200);
  assert.ok(log.body.data.length >= 1);
  assert.equal(log.body.data[0].recipient, '962791234567');
  assert.ok(log.body.pagination.total >= 1);
  const logged = await api('GET', '/whatsapp/messages?provider=LOG&kind=ORDER_TRACKING', { token: tokens.admin });
  assert.ok(logged.body.data.every((row) => row.channel === 'LOG' && row.kind === 'ORDER_TRACKING'));
});

test('account from an order: one tap makes a phone account, phone-code sign-in, existing accounts need a code', { skip }, async () => {
  const png = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
    'base64'
  );
  const setRules = (value) => pool.query("UPDATE app_settings SET value = $1::jsonb WHERE key = 'verification'", [JSON.stringify(value)]);
  const codeFor = async (phone) => {
    const res = await api('POST', '/verification/phone/request', { body: { phone } });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    return res.body.data.dev_code;
  };
  const guestOrder = async (extra) => {
    const res = await api('POST', '/cases/public', {
      body: {
        guest_name: 'Om Khaled', address: 'Abdoun, building 9', area_id: ids.area,
        items: [{ type: 'SERVICE', id: ids['Home doctor visit'] }], recipient_gender: 'FEMALE', recipient_age_group: 'ADULT',
        ...extra,
      },
    });
    assert.equal(res.status, 201, JSON.stringify(res.body));
    return res.body.data.tracking_token;
  };

  await setRules({ require_id: true, require_phone: false });
  try {
    // A guest who verified the phone and sent an accepted ID while ordering.
    const idUpload = await api('POST', '/verification/id-document', { form: fileForm(png, 'id.png', 'image/png') });
    assert.equal(idUpload.status, 201, JSON.stringify(idUpload.body));
    const confirmed = await api('POST', '/verification/phone/confirm', {
      body: { phone: '0771234500', code: await codeFor('0771234500') },
    });
    const token = await guestOrder({
      guest_phone: '0771234500', id_document_token: idUpload.body.data.id_document_token,
      phone_verification_token: confirmed.body.data.verification_token,
    });

    const made = await api('POST', '/auth/order-account', { body: { tracking_token: token } });
    assert.equal(made.status, 201, JSON.stringify(made.body));
    assert.equal(made.body.existing_account, false);
    assert.equal(made.body.user.email, null, 'no email is asked for');
    assert.equal(made.body.user.full_name, 'Om Khaled');
    assert.equal(made.body.user.phone, '0771234500');
    assert.equal(made.body.user.area_id, ids.area);
    assert.match(made.headers.get('set-cookie') || '', /refresh_token_patient=/);
    const accountId = made.body.user.id;
    const accountToken = made.body.access_token;

    const status = (await api('GET', '/verification/status', { token: accountToken })).body.data;
    assert.equal(status.phone_verified, true, 'the phone verified while ordering carries over');
    assert.equal(status.id_document_accepted, true, 'the accepted ID carries over: no new upload');
    const owned = await pool.query('SELECT patient_id FROM cases WHERE id = (SELECT case_id FROM id_document_uploads WHERE id = $1)',
      [idUpload.body.data.id_document_token]);
    assert.equal(owned.rows[0].patient_id, accountId, 'the order is on the new account');
    const keys = (await pool.query(
      `SELECT p.id_document_key AS account_key, c.guest_id_document_key AS order_key
       FROM patients p, cases c WHERE p.id = $1 AND c.patient_id = $1`, [accountId])).rows[0];
    assert.ok(keys.account_key && keys.account_key !== keys.order_key, 'the account holds its own copy of the ID file');

    assert.equal((await api('GET', `/cases/track/${token}`)).status, 404, 'the tracking token is used up');
    assert.equal((await api('POST', '/auth/order-account', { body: { tracking_token: token } })).status, 404);

    // Sign-in with a phone code; no password exists to change.
    const wrongCode = await api('POST', '/auth/phone-login', { body: { phone: '0771234500', code: '000000' } });
    assert.ok(['INVALID_CODE', 'CODE_EXPIRED'].includes(wrongCode.body.code), JSON.stringify(wrongCode.body));
    const signIn = await api('POST', '/auth/phone-login', { body: { phone: '+962 77 123 4500', code: await codeFor('0771234500') } });
    assert.equal(signIn.status, 200, JSON.stringify(signIn.body));
    assert.equal(signIn.body.user.id, accountId);
    const noAccount = await api('POST', '/auth/phone-login', { body: { phone: '0771234599', code: await codeFor('0771234599') } });
    assert.equal(noAccount.status, 404);
    assert.equal(noAccount.body.code, 'NO_ACCOUNT');
    const pw = await api('PUT', '/auth/change-password', {
      token: signIn.body.access_token,
      body: { current_password: 'x', new_password: 'Abcdef123', confirm_password: 'Abcdef123' },
    });
    assert.equal(pw.status, 409);
    assert.equal(pw.body.code, 'NO_PASSWORD');

    await setRules({ require_id: false, require_phone: false });

    // An account that only LISTS a number (typed at registration, never proved) is not the account of that
    // number: the person who proves the phone gets an account of their own, and the lister gains nothing.
    const lister = await api('POST', '/auth/register', {
      body: { full_name: 'Phone Lister', email: 'lister@test.io', password: 'Abc<12345', phone: '0795554444' },
    });
    assert.equal(lister.status, 201, JSON.stringify(lister.body));
    const holderToken = await guestOrder({ guest_phone: '0795554444', guest_name: 'Real Holder' });
    const holderCode = (await api('POST', '/auth/order-account/code', { body: { tracking_token: holderToken } })).body.data.dev_code;
    const holder = await api('POST', '/auth/order-account', { body: { tracking_token: holderToken, code: holderCode } });
    assert.equal(holder.status, 201, JSON.stringify(holder.body));
    assert.equal(holder.body.existing_account, false, 'an unverified number never routes into an existing account');
    assert.equal(holder.body.user.email, null);
    assert.notEqual(holder.body.user.id, lister.body.user?.id);
    const listerSession = await login('lister@test.io', 'Abc<12345', 'PATIENT');
    const listerCases = await api('GET', '/cases?limit=20', { token: listerSession.token });
    assert.equal(listerCases.body.data.total, 0, 'the lister sees none of the holder\'s orders');
    const holderSignIn = await api('POST', '/auth/phone-login', { body: { phone: '0795554444', code: await codeFor('0795554444') } });
    assert.equal(holderSignIn.status, 200, JSON.stringify(holderSignIn.body));
    assert.equal(holderSignIn.body.user.id, holder.body.user.id, 'phone sign-in opens the holder\'s account');

    // An order whose phone belongs to an account that PROVED it: a fresh code is required, then it joins that account.
    const emailPatient = await login('patient@test.io', 'Abc<12345', 'PATIENT');
    const proved = await api('POST', '/verification/phone/confirm', {
      token: emailPatient.token, body: { phone: '0790000000', code: await codeFor('0790000000') },
    });
    assert.equal(proved.body.data.account_verified, true, JSON.stringify(proved.body));
    const joinToken = await guestOrder({ guest_phone: '079 000 0000' });
    const needsCode = await api('POST', '/auth/order-account', { body: { tracking_token: joinToken } });
    assert.equal(needsCode.status, 403);
    assert.equal(needsCode.body.code, 'CODE_REQUIRED');
    assert.equal(needsCode.body.details.phone_hint, '079****000');
    const sent = await api('POST', '/auth/order-account/code', { body: { tracking_token: joinToken } });
    assert.equal(sent.status, 200, JSON.stringify(sent.body));
    assert.equal(sent.body.data.phone_hint, '079****000');
    assert.equal(JSON.stringify(sent.body).includes('0790000000'), false, 'the number itself is never sent back');
    const joined = await api('POST', '/auth/order-account', { body: { tracking_token: joinToken, code: sent.body.data.dev_code } });
    assert.equal(joined.status, 200, JSON.stringify(joined.body));
    assert.equal(joined.body.existing_account, true);
    assert.equal(joined.body.user.id, ids.patient);
    assert.equal(joined.body.user.email, 'patient@test.io');

    // A new number that was never verified: a code first, then the account.
    const freshToken = await guestOrder({ guest_phone: '0791239876', guest_name: 'Abu Sami' });
    assert.equal((await api('POST', '/auth/order-account', { body: { tracking_token: freshToken } })).body.code, 'CODE_REQUIRED');
    const freshCode = (await api('POST', '/auth/order-account/code', { body: { tracking_token: freshToken } })).body.data.dev_code;
    const fresh = await api('POST', '/auth/order-account', { body: { tracking_token: freshToken, code: freshCode } });
    assert.equal(fresh.status, 201, JSON.stringify(fresh.body));
    assert.equal(fresh.body.user.full_name, 'Abu Sami');
    const freshStatus = (await api('GET', '/verification/status', { token: fresh.body.access_token })).body.data;
    assert.equal(freshStatus.phone_verified, true);
    assert.equal(freshStatus.id_document_uploaded, false, 'no ID was sent with this order');

    // Email sign-in is untouched and still refuses an account without an email.
    assert.equal((await api('POST', '/auth/login', { body: { email: 'patient@test.io', password: 'Abc<12345', role: 'PATIENT' } })).status, 200);
    await assert.rejects(
      pool.query("INSERT INTO patients (full_name, phone) VALUES ('No Way In', '0790000999')"),
      /patients_sign_in_check/,
      'an account needs an email or a verified phone'
    );
  } finally {
    await setRules({ require_id: false, require_phone: false });
  }
});

test('admin voice assistant page: sealed keys tested before saving, readiness guards the switch, spend', { skip }, async () => {
  // The providers are not called from tests: a stand-in answers instead of the real key test.
  const keyTests = require('../modules/assistant/key-tests');
  const realTest = keyTests.testKey;
  const answers = {};
  keyTests.testKey = async (provider, credentials) => {
    const answer = answers[provider];
    if (typeof answer === 'function') return answer(credentials);
    return answer || { ok: true, models: {} };
  };
  try {
    assert.equal((await api('GET', '/assistant/admin', { token: tokens.patient })).status, 403, 'admins only');
    const first = await api('GET', '/assistant/admin', { token: tokens.admin });
    assert.equal(first.status, 200, JSON.stringify(first.body));
    assert.equal(first.body.data.config.enabled, false, 'off until the owner switches it on');
    assert.equal(first.body.data.config.llm.primary.model, 'claude-haiku-5-5');
    assert.equal(first.body.data.config.limits.daily_usd, 5);
    assert.equal(first.body.data.keys.length, 6);
    assert.ok(first.body.data.keys.every((key) => key.configured === false));
    assert.equal(first.body.data.readiness.ready, false);
    assert.equal(first.body.data.spend.today_usd, 0);
    assert.ok(first.body.data.catalog.llm_models.some((m) => m.id === 'gpt-6-luna'));

    const config = JSON.parse(JSON.stringify(first.body.data.config));
    const notReady = await api('PUT', '/assistant/admin/config', { token: tokens.admin, body: { ...config, enabled: true } });
    assert.equal(notReady.status, 400);
    assert.equal(notReady.body.code, 'ASSISTANT_NOT_READY');
    assert.ok(notReady.body.details.missing.some((m) => m.item === 'KEY_MISSING' && m.provider === 'LIVEKIT'));

    // Invalid choices are refused.
    const sameFallback = { ...config, llm: { primary: config.llm.primary, fallback: config.llm.primary } };
    assert.equal((await api('PUT', '/assistant/admin/config', { token: tokens.admin, body: sameFallback })).status, 400);
    const unknownModel = { ...config, llm: { primary: { provider: 'ANTHROPIC', model: 'gpt-6-luna' }, fallback: null } };
    assert.equal((await api('PUT', '/assistant/admin/config', { token: tokens.admin, body: unknownModel })).status, 400);
    const dailyOverMonthly = { ...config, limits: { ...config.limits, daily_usd: 200 } };
    assert.equal((await api('PUT', '/assistant/admin/config', { token: tokens.admin, body: dailyOverMonthly })).status, 400);

    // A key the provider refuses is not saved.
    answers.ANTHROPIC = { ok: false, code: 'INVALID_KEY', detail: 'invalid x-api-key', models: {} };
    const refused = await api('PUT', '/assistant/admin/keys/ANTHROPIC', { token: tokens.admin, body: { api_token: 'sk-ant-refused-1' } });
    assert.equal(refused.status, 400);
    assert.equal(refused.body.code, 'KEY_TEST_FAILED');
    assert.equal(refused.body.details.reason, 'INVALID_KEY');
    assert.equal((await pool.query('SELECT 1 FROM assistant_provider_keys')).rowCount, 0);

    // An accepted key is stored sealed and never comes back.
    const secret = 'sk-ant-api-very-secret-9876';
    let seen;
    answers.ANTHROPIC = (credentials) => { seen = credentials; return { ok: true, models: { 'claude-haiku-5-5': true, 'claude-sonnet-5-5': false } }; };
    const saved = await api('PUT', '/assistant/admin/keys/ANTHROPIC', { token: tokens.admin, body: { api_token: secret } });
    assert.equal(saved.status, 200, JSON.stringify(saved.body));
    assert.equal(seen.secret, secret, 'the key reaches the provider test unchanged');
    assert.equal(saved.body.data.saved.hint, '9876');
    assert.equal(saved.body.data.saved.status, 'OK');
    assert.ok(!JSON.stringify(saved.body).includes(secret), 'the key is not in the response');
    const row = (await pool.query("SELECT sealed_secret FROM assistant_provider_keys WHERE provider = 'ANTHROPIC'")).rows[0];
    assert.match(row.sealed_secret, /^enc:v2:/);
    assert.ok(!row.sealed_secret.includes(secret));
    const service = require('../modules/assistant/assistant.service');
    assert.deepEqual(await service.openKey('ANTHROPIC'), { secret }, 'the voice engine can open it');
    assert.ok(!JSON.stringify((await api('GET', '/assistant/admin', { token: tokens.admin })).body).includes(secret));
    assert.ok(!JSON.stringify((await api('GET', '/settings', { token: tokens.admin })).body).includes(secret), 'not among the general settings');

    // LiveKit needs its URL and API key id as well.
    const noUrl = await api('PUT', '/assistant/admin/keys/LIVEKIT', { token: tokens.admin, body: { api_token: 'lk-secret-123456' } });
    assert.equal(noUrl.status, 400);
    const badScheme = await api('PUT', '/assistant/admin/keys/LIVEKIT', {
      token: tokens.admin, body: { api_token: 'lk-secret-123456', api_key: 'APIabc', url: 'http://x.livekit.cloud' },
    });
    assert.equal(badScheme.status, 400);
    const livekit = await api('PUT', '/assistant/admin/keys/LIVEKIT', {
      token: tokens.admin, body: { api_token: 'lk-secret-123456', api_key: 'APIabc', url: 'wss://curevie.livekit.cloud' },
    });
    assert.equal(livekit.status, 200, JSON.stringify(livekit.body));
    assert.equal(livekit.body.data.saved.url, 'wss://curevie.livekit.cloud');
    assert.equal(livekit.body.data.saved.api_key, 'APIabc');
    assert.equal((await api('PUT', '/assistant/admin/keys/NOPE', { token: tokens.admin, body: { api_token: 'abcdefgh' } })).status, 400);

    // With every key it needs, a voice and a budget, the assistant can be switched on.
    answers.SONIOX = { ok: true, models: { 'stt-rt-v6': true } };
    answers.OPENAI = { ok: true, models: { 'gpt-6-luna': true } };
    answers.ELEVENLABS = { ok: true, models: { eleven_v4_turbo: true, eleven_flash_v2_5: true } };
    for (const provider of ['SONIOX', 'OPENAI', 'ELEVENLABS']) {
      const res = await api('PUT', `/assistant/admin/keys/${provider}`, { token: tokens.admin, body: { api_token: `${provider}-key-0001` } });
      assert.equal(res.status, 200, JSON.stringify(res.body));
    }
    const onConfig = { ...config, enabled: true, tts: { ...config.tts, voice_id: 'VoiceLina12345', voice_name: 'Lina' } };
    const on = await api('PUT', '/assistant/admin/config', { token: tokens.admin, body: onConfig });
    assert.equal(on.status, 200, JSON.stringify(on.body));
    assert.equal(on.body.data.config.enabled, true);
    assert.equal(on.body.data.readiness.ready, true);

    // A key that stops working is shown as failed.
    answers.OPENAI = { ok: false, code: 'INVALID_KEY', detail: 'revoked', models: {} };
    const retest = await api('POST', '/assistant/admin/keys/OPENAI/test', { token: tokens.admin });
    assert.equal(retest.status, 200);
    assert.equal(retest.body.data.test.ok, false);
    const openaiKey = retest.body.data.keys.find((key) => key.provider === 'OPENAI');
    assert.equal(openaiKey.status, 'FAILED');
    assert.match(openaiKey.last_error, /INVALID_KEY/);
    assert.equal(openaiKey.models['gpt-6-luna'], true, 'the last known models stay when the test could not read them');
    assert.equal(retest.body.data.readiness.ready, false);
    assert.equal((await api('POST', '/assistant/admin/keys/GOOGLE/test', { token: tokens.admin })).status, 404);

    // Removing a key it needs switches the assistant off.
    const removed = await api('DELETE', '/assistant/admin/keys/LIVEKIT', { token: tokens.admin });
    assert.equal(removed.status, 200);
    assert.equal(removed.body.data.switched_off, true);
    assert.equal(removed.body.data.config.enabled, false);
    assert.equal((await api('DELETE', '/assistant/admin/keys/LIVEKIT', { token: tokens.admin })).status, 404);

    // Sessions and spend (written by the voice engine later; here straight into the tables).
    const empty = await api('GET', '/assistant/admin/sessions', { token: tokens.admin });
    assert.equal(empty.status, 200);
    assert.deepEqual(empty.body.data, []);
    const session = await pool.query(
      `INSERT INTO assistant_sessions (patient_id, page, status, providers, cost_usd, duration_seconds, ended_at)
       VALUES ($1, '/ar/services', 'ENDED', '{"llm": "claude-haiku-5-5"}', 0.0125, 140, NOW()) RETURNING id`,
      [ids.patient]
    );
    await pool.query(
      `INSERT INTO assistant_usage (session_id, provider, kind, model, quantity, unit, cost_usd) VALUES
         ($1, 'ANTHROPIC', 'LLM', 'claude-haiku-5-5', 12000, 'INPUT_TOKENS', 0.0012),
         ($1, 'ELEVENLABS', 'TTS', 'eleven_v4_turbo', 280, 'CHARACTERS', 0.0112)`,
      [session.rows[0].id]
    );
    const sessions = await api('GET', '/assistant/admin/sessions?limit=5', { token: tokens.admin });
    assert.equal(sessions.body.data.length, 1);
    assert.equal(sessions.body.data[0].patient_name, 'Patient One');
    assert.equal(sessions.body.data[0].cost_usd, 0.0125);
    assert.equal(sessions.body.pagination.total, 1);
    const spend = (await api('GET', '/assistant/admin', { token: tokens.admin })).body.data.spend;
    assert.equal(spend.today_usd, 0.0124);
    assert.equal(spend.month_usd, 0.0124);
    assert.equal(spend.daily_cap_usd, 5);
  } finally {
    keyTests.testKey = realTest;
  }
});

test('voice engine: consented session, one worker claim, tools build a real order, yes check, usage and end', { skip }, async () => {
  const crypto = require('node:crypto');
  const keyTests = require('../modules/assistant/key-tests');
  const realTest = keyTests.testKey;
  keyTests.testKey = async () => ({ ok: true, models: {} });
  const saved = { ...process.env };
  process.env.LIVEKIT_API_KEY = 'APIvoicetest';
  process.env.LIVEKIT_API_SECRET = 'voice-test-secret-0123456789abcdef0123';
  process.env.ASSISTANT_WORKER_TOKEN = 'worker-token-0123456789abcdef0123456789';
  const origin = { Origin: 'http://localhost:3002' };
  const worker = (path, body) => api('POST', `/assistant/worker/sessions${path}`, {
    body: body || {}, headers: { Authorization: `Bearer ${process.env.ASSISTANT_WORKER_TOKEN}` },
  });
  try {
    // Self-hosted LiveKit: no LiveKit key is needed in the admin. The keys the session uses are tested and saved.
    for (const provider of ['ANTHROPIC', 'OPENAI', 'SONIOX', 'ELEVENLABS']) {
      const res = await api('PUT', `/assistant/admin/keys/${provider}`, { token: tokens.admin, body: { api_token: `${provider}-voice-0001` } });
      assert.equal(res.status, 200, JSON.stringify(res.body));
    }
    const admin = (await api('GET', '/assistant/admin', { token: tokens.admin })).body.data;
    assert.equal(admin.livekit_self_hosted, true);
    const config = { ...admin.config, enabled: true, tts: { ...admin.config.tts, voice_id: 'VoiceLina12345', voice_name: 'Lina' } };
    const on = await api('PUT', '/assistant/admin/config', { token: tokens.admin, body: config });
    assert.equal(on.status, 200, JSON.stringify(on.body));
    assert.equal(on.body.data.readiness.ready, true, JSON.stringify(on.body.data.readiness));

    const status = await api('GET', '/assistant/status');
    assert.equal(status.status, 200);
    assert.equal(status.body.data.available, true);

    // A session needs the consent tap and our own site.
    assert.equal((await api('POST', '/assistant/sessions', { body: { page: '/ar' }, headers: origin })).status, 400);
    assert.equal((await api('POST', '/assistant/sessions', { body: { consent: true }, headers: { Origin: 'https://evil.example' } })).status, 403);
    const started = await api('POST', '/assistant/sessions', { body: { consent: true, page: '/ar/services', language: 'ar' }, headers: origin });
    assert.equal(started.status, 201, JSON.stringify(started.body));
    const ticket = started.body.data;
    assert.equal(ticket.url, 'wss://api.curevie.net');
    const claims = JSON.parse(Buffer.from(ticket.token.split('.')[1], 'base64url').toString());
    assert.equal(claims.iss, 'APIvoicetest');
    assert.equal(claims.video.room, `cv-${ticket.session_id}`);
    assert.deepEqual(claims.video.canPublishSources, ['microphone']);
    assert.equal(claims.roomConfig.agents[0].agentName, 'curevie-voice');
    assert.equal(JSON.parse(claims.roomConfig.agents[0].metadata).session_id, ticket.session_id);
    assert.ok(claims.exp - claims.nbf <= 600);
    const id = ticket.session_id;
    const stored = (await pool.query('SELECT patient_id, consent_at, room, status FROM assistant_sessions WHERE id = $1', [id])).rows[0];
    assert.equal(stored.patient_id, null);
    assert.ok(stored.consent_at);
    assert.equal(stored.status, 'ACTIVE');

    // Only the worker, with its token, and only after its one claim.
    assert.equal((await api('POST', `/assistant/worker/sessions/${id}/claim`, { body: {} })).status, 401);
    assert.equal((await api('POST', `/assistant/worker/sessions/${id}/claim`, { body: {}, headers: { Authorization: 'Bearer wrong-token-wrong-token-wrong-token-00' } })).status, 401);
    assert.equal((await worker(`/${id}/tools/get_order`, { args: {} })).status, 409, 'no tools before the claim');
    const claim = await worker(`/${id}/claim`);
    assert.equal(claim.status, 200, JSON.stringify(claim.body));
    const brain = claim.body.data;
    const { sha256, ...body } = brain;
    assert.equal(crypto.createHash('sha256').update(JSON.stringify(body)).digest('hex'), sha256);
    assert.equal(brain.session_id, id);
    assert.equal(brain.tts.voice_id, 'VoiceLina12345');
    assert.ok(brain.keys.ELEVENLABS && brain.keys.ANTHROPIC, 'the keys the session needs');
    assert.ok(!brain.keys.LIVEKIT);
    assert.match(brain.prompt, /send_order/);
    assert.equal((await worker(`/${id}/claim`)).status, 409, 'claimed once');

    // Building the order by voice.
    const tool = async (name, args = {}) => {
      const res = await worker(`/${id}/tools/${name}`, { args });
      assert.equal(res.status, 200, JSON.stringify(res.body));
      return res.body.data;
    };
    const rulesNow = await tool('get_booking_rules');
    assert.equal(rulesNow.ok, true);
    const found = await tool('search_services', { query: 'CBC' });
    assert.equal(found.ok, true, JSON.stringify(found));
    const cbc = found.data.results.find((r) => r.name === 'CBC');
    assert.ok(cbc && /^S\d+$/.test(cbc.ref), JSON.stringify(found.data));
    assert.ok(cbc.price.spoken, 'prices come with spoken words');
    const area = await tool('find_area', { query: 'Abdoun' });
    assert.equal(area.ok, true, JSON.stringify(area));
    const early = await tool('order_summary');
    assert.equal(early.ok, false);
    assert.equal(early.status, 'INCOMPLETE');
    const updated = await tool('update_order', {
      add_items: [cbc.ref], area_ref: area.data.areas[0].ref, address: 'Abdoun, Street 5, building 12',
      name: 'Voice Guest', phone: '+962791234567',
    });
    assert.equal(updated.ok, true, JSON.stringify(updated));
    assert.deepEqual(updated.data.order.missing, []);
    assert.equal(updated.data.order.phone.local, '0791234567');
    assert.equal((await tool('update_order', { phone: '0612345678' })).ok, false, 'a landline is refused');
    const summary = await tool('order_summary');
    assert.equal(summary.ok, true, JSON.stringify(summary));
    assert.match(summary.data.summary_id, /^[0-9a-f]{12}$/);
    assert.equal(summary.data.total.amount, 7.5);

    // Nothing is sent without a clear yes to the current summary.
    const no = await tool('send_order', { summary_id: summary.data.summary_id, summary_heard: true, yes_text: 'لا استنى' });
    assert.equal(no.ok, false);
    assert.equal(no.status, 'CONFIRMATION_UNCLEAR');
    const mixed = await tool('send_order', { summary_id: summary.data.summary_id, summary_heard: true, yes_text: 'آه بس بدي أغير العنوان' });
    assert.equal(mixed.status, 'CONFIRMATION_UNCLEAR');
    const stale = await tool('send_order', { summary_id: 'abcdefabcdef', summary_heard: true, yes_text: 'آه ابعته' });
    assert.equal(stale.status, 'SUMMARY_OUTDATED');
    const casesBefore = (await pool.query('SELECT COUNT(*)::int AS n FROM cases')).rows[0].n;
    const sent = await tool('send_order', { summary_id: summary.data.summary_id, summary_heard: true, yes_text: 'آه ابعته', yes_confidence: 0.93 });
    assert.equal(sent.ok, true, JSON.stringify(sent));
    assert.match(sent.page.track_url, /\/ar\/track\//);
    assert.ok(sent.data.reference_spoken);
    assert.equal((await pool.query('SELECT COUNT(*)::int AS n FROM cases')).rows[0].n, casesBefore + 1);
    const again = await tool('send_order', { summary_id: summary.data.summary_id, summary_heard: true, yes_text: 'آه' });
    assert.equal(again.status, 'ALREADY_SENT');
    const caseRow = (await pool.query('SELECT s.case_id, r.guest_name FROM assistant_sessions s JOIN cases r ON r.id = s.case_id WHERE s.id = $1', [id])).rows[0];
    assert.equal(caseRow.guest_name, 'Voice Guest');

    // Usage is priced on the server, then the call ends with its transcript.
    const usage = await worker(`/${id}/usage`, { items: [
      { provider: 'ANTHROPIC', kind: 'LLM', model: 'claude-haiku-5-5', quantity: 4000, unit: 'INPUT_TOKENS' },
      { provider: 'ELEVENLABS', kind: 'TTS', model: 'eleven_v4_turbo', quantity: 300, unit: 'CHARACTERS' },
    ] });
    assert.equal(usage.status, 200, JSON.stringify(usage.body));
    assert.equal(usage.body.data.stop, false);
    assert.ok(usage.body.data.recorded_usd > 0);
    const end = await worker(`/${id}/end`, { reason: 'ORDER_SENT', transcript: [
      { role: 'assistant', text: 'أهلين', at: '2026-12-19T10:00:00Z' }, { role: 'user', text: 'بدي تحليل دم', at: '2026-12-19T10:00:05Z' },
    ] });
    assert.equal(end.status, 200, JSON.stringify(end.body));
    const ended = (await pool.query('SELECT status, end_reason, transcript, draft FROM assistant_sessions WHERE id = $1', [id])).rows[0];
    assert.equal(ended.status, 'ENDED');
    assert.equal(ended.end_reason, 'ORDER_SENT');
    assert.equal(ended.transcript.length, 2);
    assert.ok(!('phone_token' in ended.draft) && !('id_document_token' in ended.draft));
    assert.equal((await worker(`/${id}/tools/get_order`, { args: {} })).status, 409, 'no tools after the end');

    // A signed-in patient's session belongs to the account.
    const mine = await api('POST', '/assistant/sessions', { token: tokens.patient, body: { consent: true, page_tools: 2 }, headers: origin });
    assert.equal(mine.status, 201, JSON.stringify(mine.body));
    assert.equal((await pool.query('SELECT patient_id FROM assistant_sessions WHERE id = $1', [mine.body.data.session_id])).rows[0].patient_id, ids.patient);
    // With version 2 of the page tools the signed-in order page is wired too: the patient's form is filled on screen.
    const mineBrain = (await worker(`/${mine.body.data.session_id}/claim`)).body.data;
    assert.equal(mineBrain.mode, 'page');
    assert.match(mineBrain.prompt, /order form on their own order page \("order"\)/);
    // Version 1 wired only the guest popup: a signed-in patient on such a page keeps ordering by voice.
    await pool.query('UPDATE assistant_sessions SET page_tools = 1, claimed_at = NULL WHERE id = $1', [mine.body.data.session_id]);
    const oldPage = (await worker(`/${mine.body.data.session_id}/claim`)).body.data;
    assert.equal(oldPage.mode, 'voice');
    assert.match(oldPage.prompt, /Never request a phone code or an ID photo for them/);
    assert.equal(brain.mode, 'voice', 'a page without the page tools gets the order taken by voice');

    // A guest on a page that understands the page tools: the assistant works the form on their screen. No order
    // tools are named to the model, and a ref becomes something the screen can show without the model seeing ids.
    const screenStart = await api('POST', '/assistant/sessions', { body: { consent: true, page: '/ar', language: 'ar', page_tools: 1 }, headers: origin });
    assert.equal(screenStart.status, 201, JSON.stringify(screenStart.body));
    const screenId = screenStart.body.data.session_id;
    const screenBrain = (await worker(`/${screenId}/claim`)).body.data;
    assert.equal(screenBrain.mode, 'page');
    assert.match(screenBrain.prompt, /choose_service/);
    assert.match(screenBrain.prompt, /Now in Amman: \w+ \d{4}-\d{2}-\d{2} \d{2}:\d{2}/);
    assert.doesNotMatch(screenBrain.prompt, /update_order|send_order|order_summary/);
    const screenTool = async (name, args = {}) => (await worker(`/${screenId}/tools/${name}`, { args })).body.data;
    const hit = (await screenTool('search_services', { query: 'CBC' })).data.results.find((r) => r.name === 'CBC');
    const picked = await screenTool('resolve_ref', { ref: hit.ref });
    assert.equal(picked.ok, true, JSON.stringify(picked));
    assert.equal(picked.page.entry.type, 'service');
    assert.match(picked.page.entry.id, /^[0-9a-f-]{36}$/);
    assert.equal(picked.page.entry.service_kind, 'LAB');
    assert.ok(picked.data.price.spoken && !JSON.stringify(picked.data).includes(picked.page.entry.id), 'no id for the model');
    const place = (await screenTool('find_area', { query: 'Abdoun' })).data.areas[0];
    const where = await screenTool('resolve_ref', { ref: place.ref });
    assert.equal(where.ok, true, JSON.stringify(where));
    assert.match(where.page.area.id, /^[0-9a-f-]{36}$/);
    assert.equal((await screenTool('resolve_ref', { ref: 'S99' })).status, 'UNKNOWN_REF');
  } finally {
    keyTests.testKey = realTest;
    for (const name of ['LIVEKIT_API_KEY', 'LIVEKIT_API_SECRET', 'ASSISTANT_WORKER_TOKEN']) {
      if (saved[name] === undefined) delete process.env[name]; else process.env[name] = saved[name];
    }
  }
});

test('hiring sync: the online-providers feed needs its own key and lists providers with a live socket', { skip }, async () => {
  const saved = process.env.HIRING_SYNC_TOKEN;
  const key = 'hiring-sync-test-key-'.padEnd(40, 'k');
  const feed = (token) => api('GET', '/integrations/hiring/online-providers', { token });
  const until = async (check, what) => {
    for (let i = 0; i < 100; i += 1) {
      const value = await check();
      if (value) return value;
      await new Promise((resolve) => setTimeout(resolve, 30));
    }
    throw new Error(`timeout waiting for ${what}`);
  };
  const doctorId = ids['doc.area@test.io'];
  try {
    delete process.env.HIRING_SYNC_TOKEN;
    assert.equal((await feed(key)).status, 401, 'refused while the server has no key');
    process.env.HIRING_SYNC_TOKEN = 'short';
    assert.equal((await feed('short')).status, 401, 'a key shorter than 32 characters is never accepted');

    process.env.HIRING_SYNC_TOKEN = key;
    assert.equal((await feed()).status, 401);
    assert.equal((await feed(`${key}x`)).status, 401);
    const withAdminToken = await feed(tokens.admin);
    assert.equal(withAdminToken.status, 401, 'an admin token is not the key');
    assert.equal(withAdminToken.body.code, 'NO_TOKEN');
    assert.equal((await api('POST', '/integrations/hiring/online-providers', { token: key })).status, 404, 'read only');

    await pool.query('UPDATE service_providers SET last_seen_at = NULL');
    await pool.query("UPDATE service_providers SET phone = '0790000111' WHERE id = $1", [doctorId]);
    const nobody = await feed(key);
    assert.equal(nobody.status, 200, JSON.stringify(nobody.body));
    assert.deepEqual(nobody.body.data, []);
    assert.equal(nobody.body.grace_seconds, 120);
    assert.equal(nobody.headers.get('cache-control'), 'no-store');

    // The app is open: a live socket.
    const doctor = socketClient((await login('doc.area@test.io', 'Passw0rd!', 'PROVIDER')).token);
    await doctor.next('connect');
    const live = await feed(key);
    assert.equal(live.body.data.length, 1, JSON.stringify(live.body));
    const row = live.body.data[0];
    assert.deepEqual(Object.keys(row).sort(), ['areas', 'connected', 'current_area', 'full_name', 'id', 'is_available', 'last_seen_at',
      'location', 'online', 'phone', 'place_at', 'type']);
    assert.equal(row.online, true);
    assert.equal(row.current_area, null);
    assert.equal(row.location, null);
    assert.equal(row.id, doctorId);
    assert.equal(row.full_name, 'Dr Area');
    assert.equal(row.phone, '0790000111');
    assert.equal(row.type, 'DOCTOR');
    assert.equal(typeof row.is_available, 'boolean');
    assert.equal(row.connected, true);
    assert.equal(row.last_seen_at, live.body.generated_at, 'a connected provider was seen just now');
    assert.deepEqual(row.areas, [{ slug: 'abdoun', name_ar: 'عبدون', name_en: 'Abdoun' }]);
    await until(async () => (await pool.query('SELECT last_seen_at FROM service_providers WHERE id = $1', [doctorId])).rows[0].last_seen_at,
      'the last-seen stamp on connect');
    const stamped = await pool.query('SELECT updated_at, last_seen_at FROM service_providers WHERE id = $1', [doctorId]);

    // The app is closed: still listed for the grace window, no longer connected, with the stored time.
    doctor.close();
    const gone = await until(async () => {
      const answer = await feed(key);
      return answer.body.data.length === 1 && answer.body.data[0].connected === false ? answer.body.data[0] : null;
    }, 'the socket to close');
    await until(async () => (await pool.query('SELECT last_seen_at > $2 AS later FROM service_providers WHERE id = $1',
      [doctorId, stamped.rows[0].last_seen_at])).rows[0].later, 'the last-seen stamp on disconnect');
    assert.ok(!Number.isNaN(Date.parse(gone.last_seen_at)));
    const after = await pool.query('SELECT updated_at FROM service_providers WHERE id = $1', [doctorId]);
    assert.equal(after.rows[0].updated_at.getTime(), stamped.rows[0].updated_at.getTime(), 'last seen does not touch updated_at');

    // Past the grace window: not online any more.
    await pool.query("UPDATE service_providers SET last_seen_at = NOW() - INTERVAL '10 minutes' WHERE id = $1", [doctorId]);
    assert.deepEqual((await feed(key)).body.data, []);

    // A disabled account is never listed, however recently it was seen.
    await pool.query('UPDATE service_providers SET last_seen_at = NOW(), is_active = FALSE WHERE id = $1', [doctorId]);
    assert.deepEqual((await feed(key)).body.data, []);
    await pool.query('UPDATE service_providers SET is_active = TRUE WHERE id = $1', [doctorId]);
    assert.equal((await feed(key)).body.data.length, 1);
  } finally {
    await pool.query('UPDATE service_providers SET is_active = TRUE, phone = NULL, last_seen_at = NULL WHERE id = $1', [doctorId]);
    if (saved === undefined) delete process.env.HIRING_SYNC_TOKEN; else process.env.HIRING_SYNC_TOKEN = saved;
  }
});

test('a provider sets where he is working, edits his own coverage areas, and the hiring feeds show it', { skip }, async () => {
  const saved = process.env.HIRING_SYNC_TOKEN;
  const key = 'hiring-sync-test-key-'.padEnd(40, 'p');
  const made = await api('POST', '/providers', {
    token: tokens.admin,
    body: { full_name: 'Place Nurse', email: 'place.nurse@test.io', password: 'Passw0rd!', phone: '0790000222', type: 'NURSE', area_ids: [ids.area] },
  });
  assert.equal(made.status, 201, JSON.stringify(made.body));
  const nurseId = made.body.id;
  assert.equal(made.body.current_area, null);
  assert.equal(made.body.current_lat, null);
  const nurse = (await login('place.nurse@test.io', 'Passw0rd!', 'PROVIDER')).token;
  const put = (path, body, token = nurse) => api('PUT', `/providers/me/${path}`, { token, body });
  const off = await pool.query("INSERT INTO areas (slug, name_ar, name_en, is_active) VALUES ('closed_area', 'مغلقة', 'Closed', FALSE) RETURNING id");
  process.env.HIRING_SYNC_TOKEN = key;

  try {
    // His own coverage: active areas only, never empty, effective at once.
    assert.equal((await put('areas', { area_ids: [] })).status, 400);
    assert.equal((await put('areas', {})).status, 400);
    assert.equal((await put('areas', { area_ids: [ids.area, '11111111-1111-4111-8111-111111111111'] })).body.code, 'INVALID_AREA');
    assert.equal((await put('areas', { area_ids: [ids.area, off.rows[0].id] })).body.code, 'INVALID_AREA', 'a switched-off area cannot be picked');
    assert.equal((await put('areas', { area_ids: [ids.area, ids.otherArea] }, tokens.admin)).status, 403, 'only the provider himself');
    const widened = await put('areas', { area_ids: [ids.area, ids.otherArea] });
    assert.equal(widened.status, 200, JSON.stringify(widened.body));
    assert.deepEqual(widened.body.areas.map((area) => area.slug).sort(), ['abdoun', 'khalda']);

    // Where he is now: one of his areas, with or without a point on the map.
    const elsewhere = await pool.query("SELECT id FROM areas WHERE slug = 'sweileh'");
    assert.equal((await put('location', { area_id: elsewhere.rows[0].id })).body.code, 'AREA_NOT_COVERED');
    assert.equal((await put('location', {})).status, 400);
    assert.equal((await put('location', { area_id: ids.area, lat: 31.95 })).status, 400, 'half a point is refused');
    assert.equal((await put('location', { area_id: ids.area, lat: 95, lng: 35.9 })).status, 400);
    assert.equal((await put('location', { area_id: ids.area }, tokens.admin)).status, 403);
    const stamp = async () => (await pool.query('SELECT updated_at, is_available FROM service_providers WHERE id = $1', [nurseId])).rows[0];
    const before = await stamp();
    const placed = await put('location', { area_id: ids.area, lat: 31.9488, lng: 35.8927 });
    assert.equal(placed.status, 200, JSON.stringify(placed.body));
    assert.deepEqual(placed.body.current_area, { id: ids.area, slug: 'abdoun', name_ar: 'عبدون', name_en: 'Abdoun' });
    assert.equal(placed.body.current_lat, 31.9488);
    assert.equal(placed.body.current_lng, 35.8927);
    assert.ok(!Number.isNaN(Date.parse(placed.body.current_place_at)));
    assert.equal((await stamp()).updated_at.getTime(), before.updated_at.getTime(), 'a place is not a profile change');
    const noPin = await put('location', { area_id: ids.area, lat: null, lng: null });
    assert.equal(noPin.body.current_area.slug, 'abdoun');
    assert.equal(noPin.body.current_lat, null);
    assert.equal(noPin.body.current_lng, null);

    // Going online can carry the place; going offline keeps the last one; the older call still works.
    assert.equal((await put('availability', { is_available: true, area_id: elsewhere.rows[0].id })).body.code, 'AREA_NOT_COVERED');
    assert.equal((await put('availability', { is_available: true, lat: 31.9, lng: 35.9 })).status, 400, 'a point needs its area');
    const online = await put('availability', { is_available: true, area_id: ids.otherArea, lat: 31.9912, lng: 35.8312 });
    assert.equal(online.status, 200, JSON.stringify(online.body));
    assert.equal(online.body.is_available, true);
    assert.equal(online.body.current_area.slug, 'khalda');
    assert.equal(online.body.current_lat, 31.9912);
    const offline = await put('availability', { is_available: false });
    assert.equal(offline.body.is_available, false);
    assert.equal(offline.body.current_area.slug, 'khalda', 'the last place stays');
    assert.equal(offline.body.current_lng, 35.8312);
    assert.equal((await put('availability', { is_available: true, surprise: 1 })).body.current_area.slug, 'khalda');

    // The hiring feed: not online, so only listed with include=offline, with the last place.
    await pool.query('UPDATE service_providers SET last_seen_at = NULL');
    const feed = (query = '') => api('GET', `/integrations/hiring/online-providers${query}`, { token: key });
    assert.deepEqual((await feed()).body.data, []);
    assert.equal((await feed('?include=everything')).status, 400);
    const everyone = await feed('?include=offline');
    assert.equal(everyone.status, 200, JSON.stringify(everyone.body));
    const listed = everyone.body.data.find((row) => row.id === nurseId);
    assert.ok(listed, 'an offline provider is listed with include=offline');
    assert.equal(listed.online, false);
    assert.equal(listed.connected, false);
    assert.equal(listed.last_seen_at, null);
    assert.deepEqual(listed.current_area, { slug: 'khalda', name_ar: 'خلدا', name_en: 'Khalda' });
    assert.equal(listed.location.lat, 31.9912);
    assert.equal(listed.location.lng, 35.8312);
    assert.equal(listed.location.at, listed.place_at);
    assert.ok(everyone.body.data.every((row) => typeof row.online === 'boolean'));
    const socket = socketClient(nurse);
    await socket.next('connect');
    const live = (await feed()).body.data;
    assert.deepEqual(live.map((row) => [row.id, row.online, row.connected]), [[nurseId, true, true]]);
    assert.equal(live[0].current_area.slug, 'khalda');
    socket.close();

    // Dropping the area he is in forgets the place (by himself, or by an admin).
    const narrowed = await put('areas', { area_ids: [ids.area] });
    assert.equal(narrowed.body.current_area, null);
    assert.equal(narrowed.body.current_lat, null);
    assert.equal((await put('location', { area_id: ids.area, lat: 31.9488, lng: 35.8927 })).status, 200);
    const byAdmin = await api('PUT', `/providers/${nurseId}`, { token: tokens.admin, body: { area_ids: [ids.otherArea] } });
    assert.equal(byAdmin.status, 200, JSON.stringify(byAdmin.body));
    assert.equal(byAdmin.body.current_area, null);

    // The cases feed: its own key, a bounded window, every open case and the patient's contact details.
    const cases = (query = '', token = key) => api('GET', `/integrations/hiring/cases${query}`, { token });
    assert.equal((await cases('', tokens.admin)).status, 401);
    assert.equal((await cases('?days=0')).status, 400);
    assert.equal((await cases('?days=91')).status, 400);
    assert.equal((await api('POST', '/integrations/hiring/cases', { token: key })).status, 404, 'read only');
    const all = await cases();
    assert.equal(all.status, 200, JSON.stringify(all.body).slice(0, 300));
    assert.equal(all.body.days, 14);
    assert.equal(all.headers.get('cache-control'), 'no-store');
    const expected = await pool.query("SELECT COUNT(*)::int AS count FROM cases WHERE status NOT IN ('CLOSED', 'CANCELLED') OR updated_at >= NOW() - INTERVAL '14 days'");
    assert.ok(expected.rows[0].count > 3);
    assert.equal(all.body.data.length, expected.rows[0].count);
    const row = all.body.data.find((item) => item.services.some((line) => line.provider));
    assert.ok(row, 'a case with an assigned line');
    assert.deepEqual(Object.keys(row).sort(), ['address', 'area', 'cancelled_at', 'closed_at', 'created_at', 'id', 'is_guest', 'lead_provider',
      'location', 'patient_name', 'patient_phone', 'reference_number', 'scheduled_for', 'services', 'status', 'updated_at']);
    assert.equal(row.location, null, 'an order placed without a point has none');
    const db = (await pool.query(
      `SELECT c.status, c.reference_number, COALESCE(p.full_name, c.guest_name) AS name, COALESCE(p.phone, c.guest_phone) AS phone, a.slug,
              (SELECT COUNT(*)::int FROM case_services cs WHERE cs.case_id = c.id) AS lines
       FROM cases c LEFT JOIN patients p ON p.id = c.patient_id LEFT JOIN areas a ON a.id = c.area_id WHERE c.id = $1`, [row.id])).rows[0];
    assert.equal(row.status, db.status);
    assert.equal(row.reference_number, db.reference_number);
    assert.equal(row.patient_name, db.name);
    assert.equal(row.patient_phone, db.phone);
    assert.equal(row.area ? row.area.slug : null, db.slug);
    assert.equal(row.services.length, db.lines);
    const line = row.services.find((item) => item.provider);
    assert.deepEqual(Object.keys(line).sort(), ['id', 'name', 'provider', 'status']);
    assert.deepEqual(Object.keys(line.provider).sort(), ['full_name', 'id', 'phone']);
    assert.ok(all.body.data.some((item) => item.address), 'addresses are carried');
    // The point a patient shares when ordering (R-019): optional, both coordinates or neither, carried to the feed.
    const order = (extra) => api('POST', '/cases', {
      token: tokens.patient, body: { area_id: ids.area, items: [{ type: 'SERVICE', id: ids['Home doctor visit'] }], ...extra },
    });
    assert.equal((await order({ lat: 31.9501 })).status, 400, 'half a point is refused');
    assert.equal((await order({ lat: 31.9501, lng: 200 })).status, 400);
    const pinned = await order({ lat: 31.9501, lng: 35.8899 });
    assert.equal(pinned.status, 201, JSON.stringify(pinned.body));
    const pinnedId = pinned.body.data.case.id;
    const stored = (await pool.query('SELECT location_lat, location_lng FROM cases WHERE id = $1', [pinnedId])).rows[0];
    assert.deepEqual(stored, { location_lat: 31.9501, location_lng: 35.8899 });
    const seenByPatient = await api('GET', `/cases/${pinnedId}`, { token: tokens.patient });
    assert.equal(seenByPatient.status, 200);
    assert.match(JSON.stringify(seenByPatient.body), /"location_lat":31\.9501/);
    const plain = await order({ lat: null, lng: null });
    assert.equal(plain.status, 201, JSON.stringify(plain.body));
    const fed = (await cases()).body.data;
    assert.deepEqual(fed.find((item) => item.id === pinnedId).location, { lat: 31.9501, lng: 35.8899 });
    assert.equal(fed.find((item) => item.id === plain.body.data.case.id).location, null);

    // Old closed cases fall out of the window; open ones never do.
    await pool.query("UPDATE cases SET updated_at = NOW() - INTERVAL '30 days' WHERE status IN ('CLOSED', 'CANCELLED')");
    const recent = await cases('?days=7');
    assert.ok(recent.body.data.every((item) => !['CLOSED', 'CANCELLED'].includes(item.status)));
    assert.ok(recent.body.data.length > 0);
    assert.ok((await cases('?days=60')).body.data.length > recent.body.data.length);
  } finally {
    await pool.query("UPDATE cases SET updated_at = NOW() WHERE status IN ('CLOSED', 'CANCELLED')");
    await pool.query('DELETE FROM refresh_tokens WHERE user_id = $1', [nurseId]);
    await pool.query('DELETE FROM service_providers WHERE id = $1', [nurseId]);
    await pool.query("DELETE FROM areas WHERE slug = 'closed_area'");
    if (saved === undefined) delete process.env.HIRING_SYNC_TOKEN; else process.env.HIRING_SYNC_TOKEN = saved;
  }
});

test('provider import tool: a plan writes nothing, apply creates accounts with random passwords, a second run changes nothing', { skip }, async () => {
  const { spawnSync } = require('node:child_process');
  const path = require('node:path');
  const { importProviders, generatePassword } = require('../config/tools/import_providers');
  for (let i = 0; i < 50; i += 1) assert.match(generatePassword(), /^(?=.*[a-z])(?=.*[A-Z])(?=.*\d)[A-HJ-NP-Za-km-z2-9]{12}$/);

  const nurse = { full_name: 'ممرضة تجربة', email: 'Nurse.Import@Test.io', phone: '0787000001', type: 'NURSE', gender: 'FEMALE', area_slugs: ['yajouz', 'abdoun'] };
  const doctor = { full_name: 'Imported Doctor', email: 'doc.import@test.io', type: 'DOCTOR', gender: 'MALE', area_slugs: [] };
  const list = {
    areas: [{ slug: 'yajouz', name_ar: 'ياجوز', name_en: 'Yajouz', sort_order: 40 }, { slug: 'abdoun', name_ar: 'اسم ثاني', name_en: 'Renamed' }],
    providers: [nurse, doctor,
      { full_name: 'Already a provider', email: 'doc.area@test.io', type: 'NURSE', area_slugs: ['abdoun'] },
      { full_name: 'Already an admin', email: 'admin@test.io', type: 'NURSE', area_slugs: [] }],
  };
  const count = async () => (await pool.query(
    'SELECT (SELECT COUNT(*)::int FROM service_providers) AS providers, (SELECT COUNT(*)::int FROM areas) AS areas, (SELECT COUNT(*)::int FROM provider_areas) AS links'
  )).rows[0];
  const before = await count();

  try {
    // Anything wrong with the list stops the run before a single row is written.
    await assert.rejects(importProviders({ providers: [doctor, { ...nurse, area_slugs: ['nowhere'] }] }, { apply: true }), /unknown area\(s\) nowhere/);
    await assert.rejects(importProviders({ providers: [doctor, { ...nurse, type: 'PARAMEDIC' }] }, { apply: true }), /"type" must be one of/);
    await assert.rejects(importProviders({ providers: [doctor, { ...doctor }] }, { apply: true }), /twice/);
    await assert.rejects(importProviders({ providers: [{ ...doctor, password: 'Chosen123' }] }, { apply: true }), /passwords are generated here/);
    await assert.rejects(importProviders({ providers: [doctor], areas: [{ slug: 'Bad Slug', name_ar: 'خطأ', name_en: 'Bad' }] }, { apply: true }), /areas\[0\]/);
    await assert.rejects(importProviders({ people: [] }, { apply: true }), /"providers" array/);
    assert.deepEqual(await count(), before);

    // The plan: what would happen, and nothing written.
    const plan = await importProviders(list);
    assert.equal(plan.applied, false);
    assert.deepEqual(plan.areas, [{ slug: 'yajouz', action: 'add' }, { slug: 'abdoun', action: 'exists' }]);
    assert.deepEqual(plan.providers.map((p) => [p.email, p.action]), [
      ['nurse.import@test.io', 'create'], ['doc.import@test.io', 'create'], ['doc.area@test.io', 'skip'], ['admin@test.io', 'skip'],
    ]);
    assert.ok(plan.providers.every((p) => !('password' in p)));
    assert.deepEqual(await count(), before, 'a plan writes nothing');

    // Apply: two accounts, one new area, the two existing emails untouched.
    const done = await importProviders(list, { apply: true });
    assert.equal(done.applied, true);
    assert.deepEqual(done.providers.map((p) => p.action), ['create', 'create', 'skip', 'skip']);
    assert.deepEqual(await count(), { providers: before.providers + 2, areas: before.areas + 1, links: before.links + 2 });
    const created = done.providers[0];
    assert.match(created.password, /^(?=.*[a-z])(?=.*[A-Z])(?=.*\d).{12}$/);
    assert.notEqual(created.password, done.providers[1].password);
    assert.ok(!('password' in done.providers[2]));

    const stored = (await pool.query('SELECT password, gender, phone, type, is_active FROM service_providers WHERE id = $1', [created.id])).rows[0];
    assert.match(stored.password, /^\$2[aby]\$12\$/, 'only the bcrypt hash is stored');
    assert.deepEqual({ ...stored, password: undefined }, { password: undefined, gender: 'FEMALE', phone: '0787000001', type: 'NURSE', is_active: true });
    const session = await login('nurse.import@test.io', created.password, 'PROVIDER');
    const me = await api('GET', '/providers/me', { token: session.token });
    assert.equal(me.status, 200, JSON.stringify(me.body));
    assert.equal(me.body.full_name, 'ممرضة تجربة');
    assert.deepEqual(me.body.areas.map((area) => area.slug), ['abdoun', 'yajouz']);
    const areas = (await pool.query("SELECT slug, name_ar, name_en, city, sort_order, is_active FROM areas WHERE slug IN ('abdoun', 'yajouz') ORDER BY slug")).rows;
    assert.deepEqual(areas, [
      { slug: 'abdoun', name_ar: 'عبدون', name_en: 'Abdoun', city: 'Amman', sort_order: 1, is_active: true },
      { slug: 'yajouz', name_ar: 'ياجوز', name_en: 'Yajouz', city: 'Amman', sort_order: 40, is_active: true },
    ]);
    const untouched = (await pool.query("SELECT full_name, type FROM service_providers WHERE email = 'doc.area@test.io'")).rows[0];
    assert.deepEqual(untouched, { full_name: 'Dr Area', type: 'DOCTOR' });

    // A second run finds everything in place: no new rows, no new passwords, the first password still works.
    const again = await importProviders(list, { apply: true });
    assert.ok(again.providers.every((p) => p.action === 'skip' && !('password' in p)));
    assert.deepEqual(again.areas.map((area) => area.action), ['exists', 'exists']);
    assert.deepEqual(await count(), { providers: before.providers + 2, areas: before.areas + 1, links: before.links + 2 });
    assert.equal((await api('POST', '/auth/login', { body: { email: 'nurse.import@test.io', password: created.password, role: 'PROVIDER' } })).status, 200);

    // The command itself: the list on standard input, the plan by default, the passwords printed once with --apply.
    const tool = path.join(__dirname, '..', 'config', 'tools', 'import_providers.js');
    const third = { providers: [{ full_name: 'From the command', email: 'cli.import@test.io', type: 'LAB_TECH', area_slugs: ['yajouz'] }] };
    const run = (args, input) => spawnSync(process.execPath, [tool, ...args], { input, encoding: 'utf8', env: process.env, timeout: 60000 });
    const planned = run([], JSON.stringify(third));
    assert.equal(planned.status, 0, planned.stderr);
    assert.match(planned.stdout, /PLAN ONLY: nothing was written/);
    assert.match(planned.stdout, /create {2}cli\.import@test\.io {2}\[LAB_TECH\] From the command {2}areas: yajouz/);
    assert.ok(!/password/i.test(planned.stdout));
    assert.equal((await count()).providers, before.providers + 2);
    const refused = run(['--apply'], '{ not json');
    assert.equal(refused.status, 1);
    assert.match(refused.stderr, /Refused: .*not valid JSON\nNothing was written\./);
    const applied = run(['--apply'], `\uFEFF${JSON.stringify(third)}`);
    assert.equal(applied.status, 0, applied.stderr);
    const line = /CREATED cli\.import@test\.io {2}password: (\S{12}) {2}\[LAB_TECH\] From the command/.exec(applied.stdout);
    assert.ok(line, applied.stdout);
    assert.match(applied.stdout, /created: 1, skipped: 0/);
    assert.equal((await api('POST', '/auth/login', { body: { email: 'cli.import@test.io', password: line[1], role: 'PROVIDER' } })).status, 200);
  } finally {
    await pool.query("DELETE FROM refresh_tokens WHERE user_id IN (SELECT id FROM service_providers WHERE email LIKE '%.import@test.io')");
    await pool.query("DELETE FROM service_providers WHERE email LIKE '%.import@test.io'");
    await pool.query("DELETE FROM areas WHERE slug = 'yajouz'");
  }
});

test('an admin sets a provider password: only the new one works and the open session ends', { skip }, async () => {
  const email = 'reset.nurse@test.io';
  const made = await api('POST', '/providers', {
    token: tokens.admin,
    body: { full_name: 'Reset Nurse', email, password: 'Passw0rd!', type: 'NURSE', area_ids: [ids.area] },
  });
  assert.equal(made.status, 201, JSON.stringify(made.body));
  const path = `/providers/${made.body.id}/password`;
  const session = await login(email, 'Passw0rd!', 'PROVIDER');
  const signIn = (password) => api('POST', '/auth/login', { body: { email, password, role: 'PROVIDER' } });
  const refresh = () => fetch(`${baseUrl}/api/v1/auth/refresh`, {
    method: 'POST',
    headers: { Cookie: session.cookie.split(';')[0], 'X-Auth-Role': 'PROVIDER' },
  });

  // Admin only, a real provider, and a password that follows the rule. None of these changes anything.
  assert.equal((await api('PUT', path, { token: session.token, body: { password: 'NewPassw0rd' } })).status, 403);
  assert.equal((await api('PUT', path, { token: tokens.patient, body: { password: 'NewPassw0rd' } })).status, 403);
  assert.equal((await api('PUT', path, { body: { password: 'NewPassw0rd' } })).status, 401);
  assert.equal((await api('PUT', path, { token: tokens.admin, body: { password: 'short' } })).status, 400);
  assert.equal((await api('PUT', path, { token: tokens.admin, body: { password: 'alllowercase1' } })).status, 400);
  assert.equal((await api('PUT', path, { token: tokens.admin, body: {} })).status, 400);
  const unknown = await api('PUT', '/providers/3f1c2b4a-5d6e-4f70-8a9b-0c1d2e3f4a5b/password', { token: tokens.admin, body: { password: 'NewPassw0rd' } });
  assert.equal(unknown.status, 404);
  assert.equal(unknown.body.code, 'PROVIDER_NOT_FOUND');
  assert.equal((await signIn('Passw0rd!')).status, 200);

  const changed = await api('PUT', path, { token: tokens.admin, body: { password: 'NewPassw0rd' } });
  assert.equal(changed.status, 200, JSON.stringify(changed.body));
  assert.ok(!JSON.stringify(changed.body).includes('NewPassw0rd'), 'the answer never carries the password');

  assert.equal((await signIn('Passw0rd!')).status, 401);
  assert.equal((await signIn('NewPassw0rd')).status, 200);
  assert.equal((await refresh()).status, 401, 'the session opened with the old password is over');
  const { rows } = await pool.query('SELECT password FROM service_providers WHERE id = $1', [made.body.id]);
  assert.match(rows[0].password, /^\$2[aby]\$12\$/);

  // A disabled account takes the new password but stays disabled; a deleted one is not found.
  await api('PUT', `/providers/${made.body.id}`, { token: tokens.admin, body: { is_active: false } });
  assert.equal((await api('PUT', path, { token: tokens.admin, body: { password: 'Third1Password' } })).status, 200);
  assert.equal((await signIn('Third1Password')).status, 401);
  await api('PUT', `/providers/${made.body.id}`, { token: tokens.admin, body: { is_active: true } });
  assert.equal((await signIn('Third1Password')).status, 200);
  assert.equal((await api('DELETE', `/providers/${made.body.id}`, { token: tokens.admin })).status, 200);
  assert.equal((await api('PUT', path, { token: tokens.admin, body: { password: 'Fourth1Password' } })).status, 404);
});

test('a "coming soon" service is listed with its flag but cannot be ordered, alone or inside a package', { skip }, async () => {
  const created = await api('POST', '/services', {
    token: tokens.admin, body: { name: 'Home physiotherapy', price: 25, service_kind: 'MEDICAL', coming_soon: true },
  });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const soonId = created.body.id;
  assert.equal(created.body.coming_soon, true);
  const bundle = await pool.query("INSERT INTO packages (name, total_cost) VALUES ('Rehab plan', 60) RETURNING id");
  await pool.query('INSERT INTO package_services (package_id, service_id, display_order) VALUES ($1, $2, 1)', [
    bundle.rows[0].id, soonId,
  ]);
  try {
    // Visitors still see it, marked.
    const list = await api('GET', '/services?service_kind=MEDICAL&limit=100');
    const listed = list.body.data.find((row) => row.id === soonId);
    assert.ok(listed, 'a coming-soon service stays in the public list');
    assert.equal(listed.coming_soon, true);
    assert.equal(list.body.data.find((row) => row.id === ids['Home doctor visit']).coming_soon, false);
    const one = await api('GET', `/services/${soonId}`);
    assert.equal(one.body.coming_soon, true);

    const counts = await api('GET', '/services/counts');
    const medical = counts.body.data.services.filter((row) => row.service_kind === 'MEDICAL');
    assert.equal(medical.reduce((sum, row) => sum + row.coming_soon, 0), 1, 'counted as shown, and as coming soon');
    assert.ok(medical.reduce((sum, row) => sum + row.count, 0) >= 2);

    const pkg = await api('GET', `/packages/${bundle.rows[0].id}`);
    assert.equal(pkg.body.services[0].coming_soon, true, 'a package says which of its services are coming soon');

    // Nobody can order it: the patient, a guest, or through a package that holds it.
    const before = await pool.query('SELECT COUNT(*)::int AS n FROM cases');
    const order = await api('POST', '/cases', {
      token: tokens.patient, body: { area_id: ids.area, items: [{ type: 'SERVICE', id: soonId }] },
    });
    assert.equal(order.status, 400, JSON.stringify(order.body));
    assert.equal(order.body.code, 'ITEM_COMING_SOON');
    const mixed = await api('POST', '/cases', {
      token: tokens.patient,
      body: { area_id: ids.area, items: [{ type: 'SERVICE', id: ids['Home doctor visit'] }, { type: 'SERVICE', id: soonId }] },
    });
    assert.equal(mixed.body.code, 'ITEM_COMING_SOON', 'one coming-soon item refuses the whole order');
    const viaPackage = await api('POST', '/cases', {
      token: tokens.patient, body: { area_id: ids.area, items: [{ type: 'PACKAGE', id: bundle.rows[0].id }] },
    });
    assert.equal(viaPackage.body.code, 'ITEM_COMING_SOON');
    const guest = await api('POST', '/cases/public', {
      body: {
        area_id: ids.area, items: [{ type: 'SERVICE', id: soonId }], guest_name: 'Guest Soon', guest_phone: '0791234567',
        address: 'Abdoun, street 9', recipient_gender: 'MALE', recipient_age_group: 'ADULT',
      },
    });
    assert.equal(guest.status, 400, JSON.stringify(guest.body));
    assert.equal(guest.body.code, 'ITEM_COMING_SOON');
    const after = await pool.query('SELECT COUNT(*)::int AS n FROM cases');
    assert.equal(after.rows[0].n, before.rows[0].n, 'no order was created');

    // The admin opens it: the same service can now be ordered.
    const opened = await api('PUT', `/services/${soonId}`, { token: tokens.admin, body: { coming_soon: false } });
    assert.equal(opened.status, 200, JSON.stringify(opened.body));
    assert.equal(opened.body.coming_soon, false);
    const ok = await api('POST', '/cases', {
      token: tokens.patient, body: { area_id: ids.area, items: [{ type: 'SERVICE', id: soonId }] },
    });
    assert.equal(ok.status, 201, JSON.stringify(ok.body));
  } finally {
    await pool.query('UPDATE packages SET is_active = FALSE WHERE id = $1', [bundle.rows[0].id]);
    await api('DELETE', `/services/${soonId}`, { token: tokens.admin });
  }
});

test('deleting a patient is a soft delete that keeps their cases', { skip }, async () => {
  const del = await api('DELETE', `/patients/${ids.patient}`, { token: tokens.admin });
  assert.equal(del.status, 200);
  const { rows } = await pool.query('SELECT COUNT(*)::int AS count FROM cases WHERE patient_id = $1', [ids.patient]);
  assert.ok(rows[0].count >= 3);
  const relogin = await api('POST', '/auth/login', { body: { email: 'patient@test.io', password: 'Abc<12345', role: 'PATIENT' } });
  assert.equal(relogin.status, 401);
});
