/**
 * Health library and search visibility against a real PostgreSQL database.
 *
 *   TEST_DATABASE_URL=postgres://user@localhost:5432/curevie_test npm run test:integration
 *
 * The target database is wiped (public schema dropped) on every run: never point it at real data.
 */
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');

const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL;
process.env.NODE_ENV = 'test';
process.env.DATABASE_URL = TEST_DATABASE_URL || '';
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-access-secret';
process.env.JWT_REFRESH_SECRET = process.env.JWT_REFRESH_SECRET || 'test-refresh-secret';
delete process.env.REDIS_URL;
process.env.IDCHECK_URL = '';

const skip = !TEST_DATABASE_URL && 'TEST_DATABASE_URL is not set';
let server;
let site;
let pool;
let baseUrl;
const tokens = {};

async function api(method, path, { token, body } = {}) {
  const res = await fetch(`${baseUrl}/api/v1${path}`, {
    method,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}

before(async () => {
  if (skip) return;
  const { Client } = require('pg');
  const client = new Client({ connectionString: TEST_DATABASE_URL });
  await client.connect();
  await client.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
  await client.end();
  await require('../config/runMigrations').runMigrations({ log: () => {} });

  pool = require('../config/db');
  const hash = await require('bcryptjs').hash('Passw0rd!', 4);
  await pool.query("INSERT INTO admins (full_name, email, password) VALUES ('Admin', 'admin@test.io', $1)", [hash]);
  await pool.query("INSERT INTO service_providers (full_name, email, password, type) VALUES ('Doc', 'doc@test.io', $1, 'DOCTOR')", [hash]);

  // A stand-in for the patient site: one good page and one that search engines are told to skip.
  site = http.createServer((req, res) => {
    const origin = `http://127.0.0.1:${site.address().port}`;
    if (req.url === '/robots.txt') return res.end(`User-Agent: *\nAllow: /\nSitemap: ${origin}/sitemap.xml`);
    if (req.url === '/sitemap.xml') return res.end(`<urlset><url><loc>${origin}/ar</loc></url><url><loc>https://elsewhere.example/ar/hidden</loc></url><url><loc>${origin}/ar/gone</loc></url></urlset>`);
    if (req.url === '/ar/gone') { res.statusCode = 404; return res.end('no'); }
    const page = origin + req.url;
    return res.end(`<title>${req.url}</title><meta name="description" content="d"><link rel="canonical" href="${page}"><link hreflang="ar"><link hreflang="en">${req.url === '/ar/hidden' ? '<meta name="robots" content="noindex">' : ''}`);
  }).listen(0, '127.0.0.1');
  await new Promise((resolve) => site.once('listening', resolve));
  process.env.PUBLIC_SITE_URL = `http://127.0.0.1:${site.address().port}`;

  server = require('../app').listen(0);
  await new Promise((resolve) => server.once('listening', resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
  for (const [name, email, role] of [['admin', 'admin@test.io', 'ADMIN'], ['provider', 'doc@test.io', 'PROVIDER']]) {
    const res = await api('POST', '/auth/login', { body: { email, password: 'Passw0rd!', role } });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    tokens[name] = res.body.access_token;
  }
});

after(async () => {
  if (skip) return;
  await new Promise((resolve) => server.close(resolve));
  await new Promise((resolve) => site.close(resolve));
  await pool.end();
  setTimeout(() => process.exit(process.exitCode || 0), 200).unref();
});

const DRAFT = {
  slug: 'wound-care-at-home', title_ar: 'العناية بالجرح في البيت', title_en: 'Wound care at home',
  summary_ar: 'ملخص', summary_en: 'Summary', body_ar: 'نص < 7', body_en: 'Text < 7 <script>x</script>',
  sources: [{ title: 'Source', url: 'https://example.org/a' }], author_name: 'Writer', service_slug: 'home-nursing',
};
const REVIEW = {
  reviewer_name: 'Test Reviewer', reviewer_title: 'Test title', reviewed_on: '2026-01-10', review_due_on: '2027-01-10', reviewer_confirmed: true,
};

test('only an admin can reach the editorial and visibility tools', { skip }, async () => {
  const routes = [
    ['GET', '/health-articles/admin'], ['POST', '/health-articles/admin'], ['GET', '/visibility/questions'],
    ['GET', '/visibility/checks'], ['POST', '/visibility/checks'], ['GET', '/visibility/report'], ['POST', '/visibility/site-check'],
  ];
  for (const [method, path] of routes) {
    assert.equal((await api(method, path, { body: method === 'POST' ? {} : undefined })).status, 401, `${method} ${path} as a visitor`);
    assert.equal((await api(method, path, { token: tokens.provider, body: method === 'POST' ? {} : undefined })).status, 403, `${method} ${path} as a provider`);
  }
});

test('an article is public only after a named reviewer approves it, and edits stay private until the next approval', { skip }, async () => {
  const token = tokens.admin;
  const created = await api('POST', '/health-articles/admin', { token, body: DRAFT });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const { id, updated_at } = created.body.data;
  const review = { ...REVIEW, updated_at };
  const publicPath = `/health-articles/${DRAFT.slug}`;
  assert.equal((await api('POST', '/health-articles/admin', { token, body: DRAFT })).body.code, 'SLUG_TAKEN');

  assert.equal((await api('GET', publicPath)).status, 404);
  assert.deepEqual((await api('GET', '/health-articles')).body.data, []);

  const { reviewer_name: _name, ...unnamed } = review;
  assert.equal((await api('POST', `/health-articles/admin/${id}/publish`, { token, body: unnamed })).status, 400);
  assert.equal((await api('POST', `/health-articles/admin/${id}/publish`, { token, body: { ...review, reviewer_confirmed: false } })).status, 400);

  const published = await api('POST', `/health-articles/admin/${id}/publish`, { token, body: review });
  assert.equal(published.status, 200, JSON.stringify(published.body));
  const visible = (await api('GET', publicPath)).body.data;
  assert.equal(visible.body_en, DRAFT.body_en, 'the text is kept as written');
  assert.equal(visible.reviewer_name, REVIEW.reviewer_name);
  assert.equal('id' in visible || 'admin_id' in visible, false);
  const list = (await api('GET', '/health-articles')).body.data;
  assert.equal(list.length, 1);
  assert.equal('body_ar' in list[0], false);

  await api('PUT', `/health-articles/admin/${id}`, { token, body: { body_en: 'Unreviewed new text' } });
  assert.equal((await api('GET', publicPath)).body.data.body_en, DRAFT.body_en);
  assert.equal((await api('GET', '/health-articles/admin', { token })).body.data[0].has_unpublished_changes, true);
  // Publishing from a page opened before that edit would put unreviewed text on the site.
  assert.equal((await api('POST', `/health-articles/admin/${id}/publish`, { token, body: review })).body.code, 'ARTICLE_CHANGED');
  assert.equal((await api('GET', publicPath)).body.data.body_en, DRAFT.body_en);

  assert.equal((await api('POST', `/health-articles/admin/${id}/withdraw`, { token })).status, 200);
  assert.equal((await api('GET', publicPath)).status, 404);
  const { revisions } = (await api('GET', `/health-articles/admin/${id}`, { token })).body.data;
  assert.deepEqual(revisions.map((row) => row.action), ['WITHDRAWN', 'PUBLISHED']);
  assert.equal(revisions[1].admin_name, 'Admin');
});

test('an unfinished article and unsafe sources are refused', { skip }, async () => {
  const token = tokens.admin;
  const { id, updated_at } = (await api('POST', '/health-articles/admin', { token, body: { slug: 'empty-one', title_ar: 'عنوان فارغ', title_en: 'Empty title' } })).body.data;
  assert.equal((await api('POST', `/health-articles/admin/${id}/publish`, { token, body: { ...REVIEW, updated_at } })).body.code, 'ARTICLE_INCOMPLETE');
  const unsafe = await api('PUT', `/health-articles/admin/${id}`, { token, body: { sources: [{ title: 'xx', url: 'javascript:alert(1)' }] } });
  assert.equal(unsafe.status, 400);
  assert.equal((await api('GET', '/health-articles/admin/not-an-id', { token })).status, 400);
});

test('answers are saved whole or not at all and feed the report', { skip }, async () => {
  const token = tokens.admin;
  const questions = (await api('GET', '/visibility/questions', { token })).body.data;
  assert.ok(questions.length >= 100, `${questions.length} questions`);
  const row = { engine: 'CHATGPT', checked_on: new Date().toISOString().slice(0, 10), named_brands: ['Curevie', 'Other'], cited_urls: ['https://www.curevie.net/ar?x=1&y=2'] };

  const broken = await api('POST', '/visibility/checks', { token, body: { checks: [{ ...row, question_id: questions[0].id }, { ...row, question: 'not in the list' }] } });
  assert.equal(broken.body.code, 'UNKNOWN_QUESTION');
  assert.equal((await api('GET', '/visibility/checks', { token })).body.data.length, 0);

  const saved = await api('POST', '/visibility/checks', { token, body: { checks: [{ ...row, question_id: questions[0].id }, { ...row, question: questions[1].question, named_brands: [], cited_urls: [] }] } });
  assert.equal(saved.status, 201, JSON.stringify(saved.body));
  const { total } = (await api('GET', '/visibility/report?days=30', { token })).body.data;
  assert.equal(total.checks, 2);
  assert.equal(total.mention_rate, 0.5);
  assert.equal(total.citation_rate, 0.5);

  const [first] = (await api('GET', '/visibility/checks', { token })).body.data;
  assert.equal((await api('DELETE', `/visibility/checks/${first.id}`, { token })).status, 204);
  assert.equal((await api('PATCH', `/visibility/questions/${questions[0].id}`, { token, body: { is_active: false } })).body.data.is_active, false);
});

test('the site check reads only the patient site and names each problem', { skip }, async () => {
  const { status, body } = await api('POST', '/visibility/site-check', { token: tokens.admin });
  assert.equal(status, 200, JSON.stringify(body));
  assert.equal(body.data.robots_ok, true);
  assert.deepEqual(body.data.pages.map((page) => [page.path, page.status, page.problems]), [
    ['/ar', 200, []], ['/ar/gone', 404, ['NOT_OPENING']], ['/ar/hidden', 200, ['NOINDEX']],
  ]);
});
