const { test } = require('node:test');
const assert = require('node:assert/strict');
const { buildReport, isOwnUrl, isBrand } = require('../modules/visibility/metrics');
const { inspectPage } = require('../modules/visibility/site-check');

const check = (fields) => ({
  question_id: 'q1', engine: 'CHATGPT', mode: 'SEARCH', locale: 'ar', kind: 'PRICE', checked_on: '2026-12-01',
  named_brands: [], cited_urls: [], wrong_claims: '', ...fields,
});

test('rates are empty, not zero, when nothing was recorded', () => {
  const report = buildReport([]);
  assert.equal(report.total.checks, 0);
  assert.equal(report.total.mention_rate, null);
  assert.deepEqual(report.share_of_voice, []);
});

test('rates follow the order in which businesses are named', () => {
  const { total, share_of_voice: voice } = buildReport([
    check({ named_brands: ['CureVie', 'Green Care'], cited_urls: ['https://www.curevie.net/ar'] }),
    check({ question_id: 'q2', named_brands: ['A', 'B', 'C', 'كيورفي'], wrong_claims: 'says it is a hospital' }),
    check({ question_id: 'q3', named_brands: ['green care '] }),
    check({ question_id: 'q4' }),
  ]);
  assert.equal(total.mention_rate, 0.5);
  assert.equal(total.first_rate, 0.25);
  assert.equal(total.top_three_rate, 0.25);
  assert.equal(total.citation_rate, 0.25);
  assert.equal(total.accuracy_rate, 0.5, 'only the two answers that mention Curevie count');
  assert.equal(voice.find((item) => item.name === 'Curevie').count, 2);
  assert.equal(voice.find((item) => item.name.toLowerCase() === 'green care').count, 2);
});

test('an answer that changes between runs of the same question is counted', () => {
  const { variability } = buildReport([
    check({ named_brands: ['Curevie'] }), check({}),
    check({ question_id: 'q2' }), check({ question_id: 'q2' }),
    check({ question_id: 'q3', engine: 'BING' }),
  ]);
  assert.deepEqual(variability, { repeated: 2, changing: 1 });
});

test('look-alike addresses and names are not ours', () => {
  assert.equal(isOwnUrl('https://www.curevie.net/ar'), true);
  assert.equal(isOwnUrl('https://curevie.net.example.com/'), false);
  assert.equal(isOwnUrl('https://notcurevie.net/'), false);
  assert.equal(isOwnUrl('not a url'), false);
  assert.equal(isBrand('كيروفيت'), false);
});

test('a page is reported when search engines would skip or misread it', () => {
  const url = 'https://www.curevie.net/ar';
  const good = `<html><head><title>T</title><meta name="description" content="d"><link rel="canonical" href="${url}">
    <link rel="alternate" hrefLang="ar" href="${url}"><link rel="alternate" hrefLang="en" href="${url}"></head></html>`;
  assert.deepEqual(inspectPage(good, new Headers(), url), { title: 'T', problems: [] });
  assert.deepEqual(inspectPage(good, new Headers({ 'x-robots-tag': 'noindex' }), url).problems, ['NOINDEX']);
  const bad = '<title></title><script type="application/ld+json">{oops</script>';
  assert.deepEqual(inspectPage(bad, new Headers(), url).problems, [
    'NO_TITLE', 'NO_DESCRIPTION', 'WRONG_CANONICAL', 'MISSING_LANGUAGE', 'BROKEN_STRUCTURED_DATA',
  ]);
});
