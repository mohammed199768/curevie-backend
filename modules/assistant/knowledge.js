/**
 * What the voice assistant knows about Curevie: a search over every active service, package and lab test (built from
 * the catalog tables, so it is never out of date) and over written facts about how Curevie works (FACTS below, taken
 * from the site's own text). Used by search_services and ask_curevie (voice-tools.js) and by the brain's overview.
 *
 * Retrieval is hybrid, so a caller's everyday words meet the catalog's formal names:
 * - lexical: arabic.js words with Jordanian everyday words mapped to catalog words («ممرض» → «تمريض»), weighted by
 *   field (name > category > description) and rarity, plus near misses by trigram similarity (speech-to-text slips);
 * - semantic: Gemini embeddings (the GOOGLE key saved for the assistant), documents embedded once and kept in
 *   assistant_knowledge_vectors, the query embedded per search with a short timeout. Without a key, or when Gemini is
 *   slow or down, search is lexical only;
 * - the two rankings are merged by reciprocal rank fusion, and a result must have some real match to be returned.
 *
 * Prices are never part of the written facts: an amount always comes from the catalog row or a booking rule.
 */
const crypto = require('crypto');
const pool = require('../../config/db');
const { logger } = require('../../utils/logger');
const arabic = require('./arabic');

const EMBED_MODELS = ['gemini-embedding-2', 'gemini-embedding-001'];
const EMBED_DIMS = 768;
const QUERY_TIMEOUT_MS = 1500;
const REFRESH_EVERY_MS = 60 * 1000;
const RRF_K = 60;

const KIND_WORDS = {
  NURSING: 'تمريض رعايه تمريضيه nursing',
  MEDICAL: 'طبيب زياره طبيه علاج طبيعي تاهيل medical doctor',
  LAB: 'تحاليل مختبر فحص دم lab test',
  RADIOLOGY: 'اشعه تصوير radiology',
  PACKAGE: 'باقه تحاليل فحوصات package',
};

/**
 * Written facts about Curevie for ask_curevie. Each comes from the patient site's text (messages/ar.json keys in the
 * comment) or from how the backend works; none holds a price. Edit here when the site changes.
 */
const FACTS = [
  { key: 'about', title: 'شو هي كيورفي وشو بتسووا وشو عندكم من خدمات',
    // homeExperience.hero.copy, publicAbout.hero.copy
    text: 'كيورفي خدمة رعاية صحية منزلية في عمّان: نبعث طبيب أو ممرض أو فني مختبر أو أشعة لبيتك، بدون مشوار للمستشفى. الخدمات: زيارات طبيب، تمريض (جروح، حقن، كانيولا، قسطرة، رعاية كبار السن، مرافقة مريض، رعاية بعد العمليات)، علاج طبيعي وتأهيل، تحاليل مخبرية وباقات فحوصات، وأشعة وتخطيط وإيكو ودوبلر وألتراساوند في البيت.' },
  { key: 'how', title: 'كيف بتشتغل الخدمة',
    // howItWorks.*, homeExperience.workflow.*
    text: 'بتختار الخدمة وبتحدد موقعك، وما بتحتاج حساب، وبتاخد أقل من دقيقتين. بنختار طبيب أو ممرض أو فني معتمد ونبعثه لبيتك. بعد الزيارة بيوصلك تقرير طبي كامل على حسابك وبتقدر تنزّله.' },
  { key: 'hours', title: 'ساعات العمل والتواصل',
    // footer.availabilityValue, footer.contactCardCopy, publicContact.channels
    text: 'الفريق متاح يومياً من الساعة ثمانية الصبح لعشرة بالليل للإجابة على الأسئلة وتأكيد الحجوزات. التواصل كمان عن طريق نموذج التواصل بالموقع أو الإيميل أو إنستغرام. بعد ما يوصل الطلب الفريق بيتواصل معك لترتيب الموعد.' },
  { key: 'payment', title: 'طرق الدفع',
    // enums.CASH, enums.CLICK, orders.paymentMethods
    text: 'الدفع نقداً أو عن طريق كليك. أعضاء VIP بيطبّق خصمهم تلقائياً على الطلب.' },
  { key: 'report', title: 'التقرير الطبي بعد الزيارة',
    // homeExperience.hero.features.reportsCopy, orderDetail.report.*
    text: 'كل زيارة بتنتهي بتقرير طبي رقمي كامل. بعد ما الفريق يراجع الطلب ويسكّره، التقرير والإجازة المرضية إذا في، بيصيروا متاحين للتحميل من حسابك.' },
  { key: 'staff', title: 'مين اللي بيجي على البيت',
    // homeExperience.hero.features.qualityCopy
    text: 'كل طبيب وممرض وفني عند كيورفي مرخّص ومعتمد.' },
  { key: 'speed', title: 'قديش بياخد وقت لحد ما يوصلوا',
    // homeExperience.hero.features.speedCopy
    text: 'الفريق بيوصلك بأسرع وقت ممكن، والخدمة متاحة يومياً. الموعد بالضبط بيأكده الفريق لما يتواصل معك.' },
  { key: 'insurance', title: 'التحاليل على التأمين',
    // insurance.*
    text: 'في خدمة تحاليل مخبرية مع التأمين من الموقع بعد تسجيل الدخول: بتبعث صورة بطاقة التأمين، والمختبر بيقلك شو بيغطي التأمين وقديش بتدفع، وإذا وافقت بتدفع عن طريق كليك وبيجي الفني يسحب العينة من البيت. هاي الخدمة بتنعمل من الشاشة مش بالمكالمة.' },
  { key: 'verify', title: 'تأكيد الرقم والهوية',
    // verification.*
    text: 'حفاظاً على السلامة ممكن نطلب رمز من ستة أرقام بيوصل على رقم الموبايل، وصورة الهوية أو جواز السفر مرة وحدة بس، وبتنحفظ على الحساب. الوثيقة ما بيشوفها غير فريق كيورفي.' },
  { key: 'track', title: 'متابعة الطلب',
    // trackPage.*, homeExperience.hero.signal.copy
    text: 'بعد ما يوصل الطلب بيوصلك رابط تتابع فيه كل خطوة لحظة بلحظة لحد ما يصدر التقرير.' },
  { key: 'emergency', title: 'الحالات الطارئة',
    text: 'كيورفي مش خدمة طوارئ. بالحالات الطارئة اتصل على تسعمية وأحد عشر فوراً.' },
  { key: 'lab_visit', title: 'سحب العينة من البيت',
    text: 'للتحاليل والباقات بيجي فني مختبر يسحب العينة من البيت، وفي رسوم زيارة منزلية للمختبر بتقولها get_booking_rules. بعض التحاليل بدها صيام وهاد مكتوب مع التحليل.' },
];

let state = { docs: [], byKey: new Map(), df: new Map(), signature: null, checkedAt: 0, building: null };
const vectors = new Map(); // doc key -> { hash, vector }
const queryCache = new Map();

const hash = (text) => crypto.createHash('sha1').update(text).digest('hex').slice(0, 16);

function makeDoc({ key, type, id, kind, name, nameAr, nameEn, category, description, price, vip, fasting, extra,
  servicesCount, isLab, comingSoon }) {
  const fields = {
    name: arabic.words(`${nameAr || ''} ${nameEn || ''} ${name || ''}`),
    category: arabic.words(`${category || ''} ${KIND_WORDS[kind] || ''}`),
    body: arabic.words(`${description || ''} ${extra || ''}`),
  };
  const text = [nameAr || name, nameEn, category, description, extra].filter(Boolean).join(' — ');
  return { key, type, id, kind, name_ar: nameAr || name, name_en: nameEn || name, category, description, price, vip,
    fasting, services_count: servicesCount, is_lab: isLab, coming_soon: Boolean(comingSoon), fields, terms: new Set([...fields.name, ...fields.category, ...fields.body]), text, textHash: hash(text) };
}

async function signature() {
  const { rows } = await pool.query(`
    SELECT (SELECT COALESCE(MAX(updated_at)::text, '') || COUNT(*) FROM services) ||
           (SELECT COALESCE(MAX(updated_at)::text, '') || COUNT(*) FROM packages) ||
           (SELECT COUNT(*) FROM package_services)::text ||
           (SELECT COALESCE(md5(string_agg(COALESCE(name_ar, '') || COALESCE(name_en, ''), ',' ORDER BY id::text)), '')
              FROM service_categories) AS sig`);
  return rows[0].sig;
}

async function loadDocs() {
  const [services, packages] = await Promise.all([
    pool.query(`
      SELECT s.id, s.name, s.name_ar, s.name_en, s.description_ar, s.description_en, s.price, s.service_kind AS kind,
             s.is_vip_exclusive, s.requires_fasting, s.coming_soon, c.name_ar AS category_ar, c.name_en AS category_en
        FROM services s LEFT JOIN service_categories c ON c.id = s.category_id
       WHERE s.is_active = TRUE AND s.system_key IS NULL`),
    pool.query(`
      SELECT p.id, p.name, p.name_ar, p.name_en, p.description_ar, p.description_en, p.total_cost AS price,
             p.is_vip_exclusive, COUNT(s.id)::int AS services_count,
             -- A lab package (all its services are lab tests): its price includes the home sample visit.
             (COUNT(s.id) > 0 AND BOOL_AND(s.service_kind = 'LAB')) AS is_lab,
             COALESCE(BOOL_OR(s.coming_soon), FALSE) AS coming_soon,
             string_agg(COALESCE(s.name_ar, s.name), '، ' ORDER BY ps.display_order) AS included
        FROM packages p
        LEFT JOIN package_services ps ON ps.package_id = p.id
        LEFT JOIN services s ON s.id = ps.service_id
       WHERE p.is_active = TRUE
       GROUP BY p.id`),
  ]);
  const docs = [
    ...services.rows.map((r) => makeDoc({ key: `S:${r.id}`, type: 'SERVICE', id: r.id, kind: r.kind, name: r.name,
      nameAr: r.name_ar, nameEn: r.name_en, category: [r.category_ar, r.category_en].filter(Boolean).join(' / '),
      description: [r.description_ar, r.description_en].filter(Boolean).join(' '), price: Number(r.price),
      vip: r.is_vip_exclusive, fasting: r.requires_fasting, comingSoon: r.coming_soon })),
    ...packages.rows.map((r) => makeDoc({ key: `P:${r.id}`, type: 'PACKAGE', id: r.id, kind: 'PACKAGE', name: r.name,
      nameAr: r.name_ar, nameEn: r.name_en, category: 'باقة فحوصات',
      description: [r.description_ar, r.description_en].filter(Boolean).join(' '),
      extra: r.included ? `تشمل: ${r.included}` : '', price: Number(r.price), vip: r.is_vip_exclusive,
      servicesCount: r.services_count, isLab: r.is_lab, comingSoon: r.coming_soon })),
    ...FACTS.map((f) => makeDoc({ key: `F:${f.key}`, type: 'FACT', id: f.key, kind: 'FACT', name: f.title,
      nameAr: f.title, description: f.text })),
  ];
  const df = new Map();
  for (const d of docs) for (const t of d.terms) df.set(t, (df.get(t) || 0) + 1);
  return { docs, df, byKey: new Map(docs.map((d) => [d.key, d])) };
}

/** The current documents, rebuilt when the catalog changed (checked at most once a minute). */
async function index() {
  const now = Date.now();
  if (state.docs.length && now - state.checkedAt < REFRESH_EVERY_MS) return state;
  if (state.building) return state.building;
  state.building = (async () => {
    try {
      const sig = await signature();
      const changed = sig !== state.signature || !state.docs.length;
      if (changed) {
        const built = await loadDocs();
        state = { ...state, ...built, signature: sig };
      }
      // New or changed documents get vectors; a run that failed (Gemini limit, network) is tried again after 10 min.
      if (changed || (vectors.size < state.docs.length && Date.now() - lastEmbedTry > 10 * 60 * 1000)) {
        lastEmbedTry = Date.now();
        embedMissing().catch((err) => logger.warn(`assistant knowledge: embedding failed: ${err.message}`));
      }
      state.checkedAt = Date.now();
      return state;
    } finally {
      state.building = null;
    }
  })();
  return state.building;
}

// ----------------------------------------------------------------------------------------------- semantic (Gemini)

async function googleKey() {
  // Lazy: assistant.service requires this module's callers; the key is the one saved for the assistant.
  const assistant = require('./assistant.service');
  const key = await assistant.openKey('GOOGLE').catch(() => null);
  return key?.secret || null;
}

async function embed(texts, taskType, { timeoutMs = 20000 } = {}) {
  const key = await googleKey();
  if (!key) return null;
  let lastError;
  for (const model of EMBED_MODELS) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:batchEmbedContents`, {
        method: 'POST',
        signal: controller.signal,
        headers: { 'content-type': 'application/json', 'x-goog-api-key': key },
        body: JSON.stringify({ requests: texts.map((text) => ({ model: `models/${model}`, content: { parts: [{ text }] },
          taskType, outputDimensionality: EMBED_DIMS })) }),
      });
      if (res.status === 404) { lastError = new Error(`${model} not found`); continue; }
      if (!res.ok) throw new Error(`${model} answered ${res.status}`);
      const body = await res.json();
      return { model, vectors: body.embeddings.map((e) => unit(e.values)) };
    } catch (err) {
      lastError = err;
      if (err.name === 'AbortError') throw new Error(`${model} timed out`);
    } finally {
      clearTimeout(timer);
    }
  }
  throw lastError;
}

function unit(values) {
  const norm = Math.sqrt(values.reduce((s, v) => s + v * v, 0)) || 1;
  return Float32Array.from(values, (v) => v / norm);
}

const dot = (a, b) => { let s = 0; for (let i = 0; i < a.length; i += 1) s += a[i] * b[i]; return s; };

let embedding = null;
let persist = true;
let lastEmbedTry = 0;
/** Embeds documents that have no vector or whose text changed; vectors are kept in the database across restarts. */
async function embedMissing() {
  if (embedding) return embedding;
  embedding = (async () => {
    try {
      if (!vectors.size && persist) {
        try {
          const { rows } = await pool.query('SELECT doc_key, text_hash, vector FROM assistant_knowledge_vectors');
          for (const r of rows) vectors.set(r.doc_key, { hash: r.text_hash, vector: Float32Array.from(r.vector) });
        } catch (err) {
          if (err.code !== '42P01') throw err;
          persist = false; // migration 012 not applied yet: keep vectors in memory only
        }
      }
      const todo = state.docs.filter((d) => vectors.get(d.key)?.hash !== d.textHash);
      for (let i = 0; i < todo.length; i += 100) {
        const batch = todo.slice(i, i + 100);
        const out = await embed(batch.map((d) => d.text), 'RETRIEVAL_DOCUMENT');
        if (!out) return;
        await Promise.all(batch.map((d, j) => {
          vectors.set(d.key, { hash: d.textHash, vector: out.vectors[j] });
          if (!persist) return null;
          return pool.query(
            `INSERT INTO assistant_knowledge_vectors (doc_key, text_hash, model, vector, updated_at)
             VALUES ($1, $2, $3, $4, NOW())
             ON CONFLICT (doc_key) DO UPDATE SET text_hash = EXCLUDED.text_hash, model = EXCLUDED.model,
               vector = EXCLUDED.vector, updated_at = NOW()`,
            [d.key, d.textHash, out.model, Array.from(out.vectors[j])]
          );
        }));
      }
    } finally {
      embedding = null;
    }
  })();
  return embedding;
}

async function queryVector(query) {
  const cacheKey = arabic.normalize(query);
  if (queryCache.has(cacheKey)) return queryCache.get(cacheKey);
  const out = await embed([query], 'RETRIEVAL_QUERY', { timeoutMs: QUERY_TIMEOUT_MS });
  const vector = out?.vectors[0] || null;
  if (vector) {
    if (queryCache.size > 500) queryCache.delete(queryCache.keys().next().value);
    queryCache.set(cacheKey, vector);
  }
  return vector;
}

// ------------------------------------------------------------------------------------------------------- lexical

const FIELD_WEIGHT = { name: 3, category: 1.3, body: 1 };

function lexicalScore(doc, { terms, expanded }, df, total) {
  let score = 0;
  let own = 0;
  const weigh = (term, factor) => {
    const idf = Math.log(1 + total / (df.get(term) || 0.5));
    let best = 0;
    for (const [field, list] of Object.entries(doc.fields)) {
      for (const w of list) {
        let m = 0;
        if (w === term) m = 1;
        else if (term.length >= 3 && w.length >= 3) {
          if (w.startsWith(term) || term.startsWith(w)) m = 0.8;
          else { const sim = arabic.similarity(term, w); if (sim >= 0.55) m = sim * 0.7; }
        }
        best = Math.max(best, m * FIELD_WEIGHT[field]);
      }
    }
    return best * idf * factor;
  };
  for (const t of terms) { const s = weigh(t, 1); if (s > 0) own += 1; score += s; }
  for (const t of expanded) score += weigh(t, 0.6);
  return { score, own };
}

// -------------------------------------------------------------------------------------------------------- search

/**
 * Ranked documents for a query. `types` limits the result (SERVICE, PACKAGE, FACT); `kinds` limits services (LAB …).
 * Each result: the doc plus `match` ('words', 'meaning' or 'both').
 */
async function search(query, { types = ['SERVICE', 'PACKAGE'], kinds = null, limit = 6, semantic: useSemantic = true } = {}) {
  const { docs, df } = await index();
  const pool_ = docs.filter((d) => types.includes(d.type) && (!kinds || d.type !== 'SERVICE' || kinds.includes(d.kind)));
  const q = arabic.queryTerms(query);

  const lexical = pool_
    .map((d) => ({ d, ...lexicalScore(d, q, df, docs.length) }))
    .filter((r) => r.score > 0.5)
    .sort((a, b) => b.score - a.score)
    .slice(0, 40);

  let semantic = [];
  try {
    const vector = useSemantic ? await queryVector(query) : null;
    if (vector) {
      semantic = pool_
        .map((d) => ({ d, sim: vectors.has(d.key) ? dot(vector, vectors.get(d.key).vector) : -1 }))
        .filter((r) => r.sim > 0)
        .sort((a, b) => b.sim - a.sim)
        .slice(0, 40);
    }
  } catch (err) {
    logger.warn(`assistant knowledge: query embedding skipped: ${err.message}`);
  }

  // A meaning-only hit must be clearly close; the floor is relative to the best hit of this query.
  const top = semantic[0]?.sim || 0;
  const fused = new Map();
  lexical.forEach((r, i) => fused.set(r.d.key, { d: r.d, rrf: 1 / (RRF_K + i), words: true, meaning: false, sim: 0 }));
  semantic.forEach((r, i) => {
    const close = r.sim >= Math.max(0.5, top - 0.08);
    const entry = fused.get(r.d.key);
    if (entry) { entry.rrf += 1 / (RRF_K + i); entry.meaning = true; entry.sim = r.sim; }
    else if (close && i < 10) fused.set(r.d.key, { d: r.d, rrf: 1 / (RRF_K + i), words: false, meaning: true, sim: r.sim });
  });
  return [...fused.values()]
    .sort((a, b) => b.rrf - a.rrf)
    .slice(0, limit)
    .map((r) => ({ ...r.d, match: r.words && r.meaning ? 'both' : r.words ? 'words' : 'meaning' }));
}

/** A short plain map of the whole offer for the prompt: every non-lab service by kind, packages, lab categories. */
async function overview() {
  const { docs } = await index();
  const orderable = docs.filter((d) => !d.vip && !d.coming_soon);
  const byKind = (kind) => orderable.filter((d) => d.type === 'SERVICE' && d.kind === kind).map((d) => d.name_ar);
  const comingSoon = docs.filter((d) => d.coming_soon && !d.vip).map((d) => d.name_ar);
  const labCategories = [...new Set(orderable.filter((d) => d.kind === 'LAB' && d.category)
    .map((d) => d.category.split(' / ')[0]))];
  const packages = orderable.filter((d) => d.type === 'PACKAGE').map((d) => d.name_ar);
  return [
    `Nursing: ${byKind('NURSING').join('؛ ')}.`,
    `Doctor visits and therapy: ${byKind('MEDICAL').join('؛ ')}.`,
    `Radiology and heart tests at home: ${byKind('RADIOLOGY').join('؛ ')}.`,
    `Lab test packages: ${packages.join('؛ ')}.`,
    `About ${byKind('LAB').length} single lab tests, in these groups: ${labCategories.join('؛ ')}.`,
    ...(comingSoon.length ? [`Coming soon, cannot be ordered yet: ${comingSoon.join('؛ ')}.`] : []),
  ].join('\n');
}

/** Warms the index and the vectors at startup, without delaying it. */
function warm() {
  index().catch((err) => logger.warn(`assistant knowledge: warm-up failed: ${err.message}`));
}

module.exports = { search, overview, warm, index, embedMissing, FACTS, _test: { lexicalScore, makeDoc, setState: (s) => { state = { ...state, ...s, checkedAt: Date.now() }; } } };
