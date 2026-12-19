/**
 * Arabic text for the assistant's search (knowledge.js): one normal form for catalog text and for what a caller says
 * (or what speech-to-text wrote), light stemming, and the everyday words people use for what the catalog names
 * formally («ممرض» for «تمريض», «غيار جرح» for «العناية بالجروح وتغيير الضماد», «إبرة» for «حقن»).
 *
 * Normalisation and stemming follow Sara's arabic-normalize (smart-restaurant backend): harakat and tatweel out, one
 * alef, ى→ي, ة→ه, ؤ→و, ئ→ي, Arabic-Indic digits to 0-9, clitic article (وال، بال، لل…) and plural endings off.
 */

const ARABIC_INDIC = { '٠': '0', '١': '1', '٢': '2', '٣': '3', '٤': '4', '٥': '5', '٦': '6', '٧': '7', '٨': '8', '٩': '9',
  '۰': '0', '۱': '1', '۲': '2', '۳': '3', '۴': '4', '۵': '5', '۶': '6', '۷': '7', '۸': '8', '۹': '9' };

/** Lower case, no harakat/tatweel, one alef, ى→ي, ة→ه, hamza seats, Western digits, punctuation as spaces. */
function normalize(value) {
  return String(value || '').normalize('NFKC').toLowerCase()
    .replace(/[\u064B-\u065F\u0670\u0640]/g, '')
    .replace(/[أإآٱ]/g, 'ا').replace(/ى/g, 'ي').replace(/ة/g, 'ه').replace(/ؤ/g, 'و').replace(/ئ/g, 'ي')
    .replace(/[٠-٩۰-۹]/g, (d) => ARABIC_INDIC[d])
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
}

const CLITIC_ARTICLE = /^(?:وبال|وال|بال|فال|كال|لل|ال)/;

/** One word in comparable form: clitic article, a leading و/ب/ل, and plural or dual endings removed. */
function stem(word) {
  let value = normalize(word);
  if (!/[\u0600-\u06FF]/.test(value)) return value.replace(/(?<=\w{3})s$/, '');
  const article = CLITIC_ARTICLE.exec(value);
  if (article && value.length - article[0].length >= 2) value = value.slice(article[0].length);
  else if (/^[وبل]/.test(value) && value.length > 4) value = value.slice(1);
  if (/(ات|ين|ون|يه)$/.test(value) && value.length > 4) value = value.slice(0, -2);
  else if (/ه$/.test(value) && value.length > 3) value = value.slice(0, -1);
  return value;
}

/** Stemmed words of a text (two or more letters, or any number). */
function words(text) {
  return (normalize(text).match(/[\p{L}\p{N}]+/gu) || []).map(stem).filter((w) => w.length >= 2 || /\d/.test(w));
}

/** Words that carry no meaning in a request («بدي», «عندكم», «لو سمحت»). */
const STOP = new Set(words(`بدي بدنا ابغى اريد اطلب طلب نطلب عندكم عندك في فيه هل شو ايش اي اللي الي هاد هاي هذا هذه
  من على عن الى مع لعندي عندي لبيتي البيت للبيت بيت منزل منزلي المنزل لو سمحت ممكن بليز يعني كمان بس او و انا احنا
  اله الي خدمه خدمات زياره زيارات كنت كان بكون حدا حد شخص واحد وحده يعطي يعمل يسوي يجي تيجي اجي يقدر بقدر
  امي ابوي لامي لابوي جدي ستي جدتي زوجي زوجتي مرتي ابني بنتي اختي اخوي الها اله الو الهم اليوم بكره بكرا هلق هلا
  need want book i a an the for at home please some service services visit of to my mother father`));

/**
 * Everyday words → the catalog's own words. A query word in a group adds the group's catalog words to the search
 * (each group is one meaning, so a caller's word and the formal name meet). Written in plain Arabic; normalised below.
 */
const GROUPS = [
  ['ممرض ممرضه تمريض تمريضي نيرس nurse nursing', 'تمريض تمريضيه رعايه'],
  ['جرح جروح غيار تغيير ضماد ضمادات تضميد لزقه شاش قطب غرز wound dressing', 'جروح ضماد عنايه'],
  ['حرق حروق حرقه burn', 'حروق'],
  ['ابره ابر حقنه حقن ابرة عضل عضلي injection', 'حقن عضلي'],
  ['سيروم مغذي محلول كانيولا كانولا وريد وريدي كانيوله drip iv cannula', 'كانيولا وريدي حقن'],
  ['قسطره قسطرة بربيش بول بولي catheter', 'قسطره بوليه'],
  ['سكري سكر سكّري قدم diabetic diabetes', 'سكري'],
  ['ختيار ختياره كبير كبار مسن مسنه عجوز ختياريه كبار السن elderly', 'كبار السن'],
  ['مرافق مرافقه جليس جليسه رفيق مرافقة يقعد يرافق companion sitter', 'مرافقه مريض'],
  ['مستشفى مستشفي hospital', 'مستشفى'],
  ['عمليه عمليات بعد العمليه جراحه جراحي surgery', 'عمليات جراحيه'],
  ['طبيب دكتور دكتوره حكيم طبيبه doctor', 'طبيب'],
  ['علاج طبيعي فيزيو فيزيوثيرابي تمارين physio physiotherapy', 'علاج طبيعي تاهيل'],
  ['جلطه جلطات شلل عصبي عصبيه stroke', 'جلطات عصبيه تاهيل'],
  ['مشي توازن وقوع سقوط balance', 'حركه توازن'],
  ['مفاصل مفصل ركبه ظهر عضلات joint', 'مفاصل عضلات'],
  ['اطفال طفل ولد بنت صغير children child', 'اطفال'],
  ['صوره صور اشعه تصوير اكس xray x-ray', 'اشعه سينيه'],
  ['صدر رئه رئتين chest', 'صدر'],
  ['التراساوند سونار سونو ultrasound', 'التراساوند'],
  ['قلب تخطيط ecg ekg', 'قلب تخطيط'],
  ['ايكو echo', 'ايكو قلب'],
  ['دوبلر دوبلير doppler', 'دوبلر'],
  ['تحليل تحاليل فحص فحوصات مختبر سحب دم عينه lab test', 'تحاليل فحص'],
  ['ضغط ضغطي pressure', 'ضغط قلب'],
  ['كولسترول دهون lipid cholesterol', 'دهون'],
  ['غده درقيه درقية thyroid', 'غده درقيه'],
  ['فيتامين فيتامينات vitamin', 'فيتامينات'],
  ['حديد فقر دم انيميا شحوب دوخه anemia iron', 'فقر دم حديد'],
  ['كلى كلاوي كليه kidney', 'كلي'],
  ['كبد liver', 'كبد'],
  ['حمل حامل حبلى pregnancy pregnant', 'حمل'],
  ['تكيس دوره مبايض pcos', 'تكيس مبايض دوره'],
  ['شعر تساقط اظافر بشره جمال hair', 'شعر جمال'],
  ['عظام هشاشه روماتيزم bones', 'عظام هشاشه روماتيزم'],
  ['دايت رجيم رشاقه وزن diet', 'رشاقه دايت'],
  ['التهاب التهابات حراره سخونه infection', 'التهابات'],
  ['رجال رجالي men', 'رجال'],
  ['شامل كامل عام شي عام checkup', 'شامل عام'],
  ['استشاره اونلاين عن بعد مكالمه فيديو online', 'استشاره بعد'],
];

const EXPANSIONS = new Map();
for (const [spoken, catalog] of GROUPS) {
  const targets = words(catalog);
  for (const w of words(spoken)) EXPANSIONS.set(w, [...new Set([...(EXPANSIONS.get(w) || []), ...targets])]);
}

/** A caller's query as { terms, expanded }: their own meaningful words, and the catalog words they stand for. */
function queryTerms(text) {
  const terms = [...new Set(words(text).filter((w) => !STOP.has(w)))].slice(0, 10);
  const expanded = new Set();
  for (const t of terms) for (const e of EXPANSIONS.get(t) || []) if (!terms.includes(e)) expanded.add(e);
  return { terms, expanded: [...expanded] };
}

/** Character trigrams of a word, for near misses («ممرض»/«تمريض», a letter wrong in a transcript). */
function trigrams(word) {
  const padded = ` ${word} `;
  const out = new Set();
  for (let i = 0; i < padded.length - 2; i += 1) out.add(padded.slice(i, i + 3));
  return out;
}

function similarity(a, b) {
  if (a === b) return 1;
  const x = trigrams(a);
  const y = trigrams(b);
  let shared = 0;
  for (const g of x) if (y.has(g)) shared += 1;
  return (2 * shared) / (x.size + y.size);
}

module.exports = { normalize, stem, words, queryTerms, similarity, STOP, EXPANSIONS };
