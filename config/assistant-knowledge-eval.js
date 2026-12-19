/**
 * Measures the voice assistant's knowledge search on the real catalog: for each case in
 * modules/assistant/knowledge-eval.json, is an expected service in the first 3 results?
 * Compares the old name search (ILIKE on names), words only, and the full hybrid search (words + Gemini meaning).
 *
 *   docker compose exec backend node config/assistant-knowledge-eval.js [--verbose]
 */
const pool = require('./db');
const knowledge = require('../modules/assistant/knowledge');
const arabic = require('../modules/assistant/arabic');
const fixture = require('../modules/assistant/knowledge-eval.json');

const verbose = process.argv.includes('--verbose');
const hit = (names, expect) => names.some((n) => expect.some((e) => arabic.normalize(n).includes(arabic.normalize(e))));

async function oldSearch(q) {
  const pattern = `%${String(q).trim().replace(/[أإآ]/g, 'ا').replace(/[%_]/g, '')}%`;
  const sql = (a) => `translate(COALESCE(${a}.name_ar,'') || ' ' || COALESCE(${a}.name_en,'') || ' ' || ${a}.name, 'أإآ', 'ااا')`;
  const [s, p] = await Promise.all([
    pool.query(`SELECT name_ar FROM services s WHERE is_active AND system_key IS NULL AND ${sql('s')} ILIKE $1 ORDER BY name LIMIT 6`, [pattern]),
    pool.query(`SELECT name_ar FROM packages p WHERE is_active AND ${sql('p')} ILIKE $1 LIMIT 4`, [pattern]),
  ]);
  return [...s.rows, ...p.rows].map((r) => r.name_ar);
}

(async () => {
  await knowledge.index();
  await knowledge.embedMissing();
  const modes = {
    old: oldSearch,
    words: async (q) => (await knowledge.search(q, { semantic: false })).map((d) => d.name_ar),
    hybrid: async (q) => (await knowledge.search(q)).map((d) => d.name_ar),
  };
  const score = {};
  for (const [mode, run] of Object.entries(modes)) {
    score[mode] = 0;
    for (const c of fixture.cases) {
      const names = (await run(c.q)).slice(0, 3);
      const ok = hit(names, c.expect);
      if (ok) score[mode] += 1;
      if (verbose && mode !== 'old' && !ok) console.log(`MISS ${mode.padEnd(6)} «${c.q}» -> ${names.join(' | ') || '(nothing)'}`);
    }
  }
  let facts = 0;
  for (const f of fixture.facts) {
    const top = (await knowledge.search(f.q, { types: ['FACT'], limit: 2 })).map((d) => d.id);
    if (top.includes(f.expect)) facts += 1;
    else if (verbose) console.log(`MISS fact «${f.q}» -> ${top.join(' | ')} (want ${f.expect})`);
  }
  const n = fixture.cases.length;
  for (const [mode, s] of Object.entries(score)) console.log(`services ${mode.padEnd(6)} ${s}/${n} in top 3`);
  console.log(`facts    hybrid ${facts}/${fixture.facts.length} in top 2`);
  const t0 = Date.now();
  await knowledge.search('بدي ممرضة تغيرلي على جرح امي');
  console.log(`one new hybrid search: ${Date.now() - t0} ms`);
  await pool.end();
  process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
