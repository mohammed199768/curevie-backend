/** Curevie under any spelling found in answers: Curevie, CureVie, Cure Vie, كيورفي, كيور في. */
const BRAND_PATTERN = /cure\s?vie|كيور\s?في/i;
const isBrand = (name) => BRAND_PATTERN.test(name);
const isOwnUrl = (url) => {
  try {
    return /(^|\.)curevie\.net$/i.test(new URL(url).hostname);
  } catch {
    return false;
  }
};

/** Share of rows for which the test holds, 0-1, or null when there is nothing to divide by (never a made-up zero). */
const rate = (rows, test) => (rows.length ? rows.filter(test).length / rows.length : null);
const brandPosition = (check) => check.named_brands.findIndex(isBrand);

function summarize(checks) {
  const mentioned = checks.filter((check) => brandPosition(check) >= 0);
  return {
    checks: checks.length,
    mention_rate: rate(checks, (check) => brandPosition(check) >= 0),
    first_rate: rate(checks, (check) => brandPosition(check) === 0),
    top_three_rate: rate(checks, (check) => brandPosition(check) >= 0 && brandPosition(check) < 3),
    citation_rate: rate(checks, (check) => check.cited_urls.some(isOwnUrl)),
    // Only answers that speak about Curevie can be right or wrong about it.
    accuracy_rate: rate(mentioned, (check) => !check.wrong_claims),
  };
}

/** How often each business is named, out of all namings. Curevie is included under one name. */
function shareOfVoice(checks, limit = 10) {
  const counts = new Map();
  for (const check of checks) {
    const names = new Map(check.named_brands.map((name) => {
      const label = isBrand(name) ? 'Curevie' : name.trim();
      return [label.toLowerCase(), label];
    }));
    for (const [key, label] of names) counts.set(key, { name: label, count: (counts.get(key)?.count ?? 0) + 1 });
  }
  const total = [...counts.values()].reduce((sum, item) => sum + item.count, 0);
  return [...counts.values()]
    .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name))
    .slice(0, limit)
    .map((item) => ({ ...item, share: item.count / total }));
}

/** Same question, same engine, asked more than once, with Curevie named only some of the times. */
function countChangingAnswers(checks) {
  const groups = new Map();
  for (const check of checks) {
    const key = `${check.question_id}:${check.engine}:${check.mode}`;
    groups.set(key, [...(groups.get(key) ?? []), brandPosition(check) >= 0]);
  }
  const repeated = [...groups.values()].filter((answers) => answers.length > 1);
  return { repeated: repeated.length, changing: repeated.filter((answers) => new Set(answers).size > 1).length };
}

function groupBy(checks, key) {
  const groups = {};
  for (const check of checks) (groups[check[key]] ??= []).push(check);
  return Object.entries(groups).map(([name, rows]) => ({ name, ...summarize(rows) }));
}

function buildReport(checks) {
  return {
    total: summarize(checks),
    by_engine: groupBy(checks, 'engine'),
    by_locale: groupBy(checks, 'locale'),
    by_kind: groupBy(checks, 'kind'),
    by_month: groupBy(checks.map((check) => ({ ...check, month: check.checked_on.slice(0, 7) })), 'month')
      .sort((a, b) => a.name.localeCompare(b.name)),
    share_of_voice: shareOfVoice(checks),
    variability: countChangingAnswers(checks),
  };
}

module.exports = { buildReport, summarize, shareOfVoice, countChangingAnswers, isBrand, isOwnUrl };
