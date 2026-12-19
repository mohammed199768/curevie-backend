/**
 * Is the visitor's answer a clear "yes, send it"? A closed-world check ported from Sara (voice-worker/confirm_gate.py,
 * default speech pack): every word must be a yes or a courtesy word, with no negation. «آه ابعته» confirms;
 * «آه بس بدي أغير العنوان» does not, because the visitor asked for something else in the same breath.
 * The voice worker runs the same check before it calls send_order; the server checks again (it never trusts the worker
 * alone). Keep the word lists equal to voice-worker/curevie_voice/confirm_gate.py.
 */

const AFFIRMATIVES = [
  'اه', 'ايه', 'ايوه', 'ايوا', 'اكيد', 'تمام', 'ماشي', 'نعم', 'يلا', 'يله', 'اوكي', 'اوك',
  'ثبت', 'ثبتي', 'ثبته', 'ثبتيه', 'ثبتها', 'ثبتيها', 'اكد', 'اكدي', 'اكده', 'اكديه',
  // Curevie: the visitor sends an order.
  'ابعت', 'ابعتي', 'ابعته', 'ابعتيه', 'ابعتو', 'ابعث', 'ابعثه', 'ابعثي', 'اطلب', 'اطلبي', 'اطلبه', 'اطلبيه', 'احجز',
  'احجزي', 'احجزه', 'احجزيه', 'موافق', 'موافقه',
  'ok', 'okay', 'yes', 'yeah', 'yep', 'sure', 'confirm', 'send', 'book',
];
// Long verbs tolerate one letter of speech-to-text slip.
const FUZZY = ['ثبتي', 'ثبتيه', 'ثبته', 'اكدي', 'اكديه', 'ابعتيه', 'اطلبيه', 'احجزيه', 'موافق'];
const NEGATIONS = ['لا', 'مش', 'بعدين', 'استني', 'استنا', 'لحظه', 'مو', 'no', 'not', 'wait'];
const CARRIED = [
  'شكرا', 'يعطيك', 'العافيه', 'الله', 'والله', 'حبيبي', 'حبيبتي', 'يا', 'اخي', 'اختي', 'عيني', 'الطلب', 'هيك', 'كله',
  'كلو', 'طبعا', 'خلص', 'خلاص', 'بس', 'زي', 'متل', 'مثل', 'ما', 'حكيت', 'حكيتي', 'قلت', 'قلتي', 'صح', 'مزبوط', 'حلو',
  'طيب', 'اي', 'يسلمو', 'يسلموا', 'مشكور', 'مشكوره', 'ممتاز', 'الزياره', 'الحجز', 'please', 'thanks', 'thank', 'you',
  'it', 'go', 'ahead', 'the', 'order',
];

const normalizeWord = (text) => String(text || '')
  .replace(/[\u064B-\u0670\u065F\u0640\u06D6-\u06ED]/g, '')
  .replace(/[أإآٱ]/g, 'ا')
  .replace(/ة/g, 'ه')
  .replace(/ى/g, 'ي')
  .replace(/ؤ/g, 'و')
  .replace(/ئ/g, 'ي')
  .toLowerCase();

const tokens = (text) => normalizeWord(text).split(/[^\p{L}\p{N}]+/u).filter(Boolean);

function editDistance(a, b) {
  let previous = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i += 1) {
    const current = [i];
    for (let j = 1; j <= b.length; j += 1) {
      current.push(Math.min(previous[j] + 1, current[j - 1] + 1, previous[j - 1] + (a[i - 1] !== b[j - 1] ? 1 : 0)));
    }
    previous = current;
  }
  return previous[b.length];
}

// The word, and without a leading و/ف («وابعته»).
const bareForms = (word) => (word.length > 2 && 'وف'.includes(word[0]) ? [word, word.slice(1)] : [word]);
const AFF = new Set(AFFIRMATIVES.map(normalizeWord));
const NEG = new Set(NEGATIONS.map(normalizeWord));
const CAR = new Set(CARRIED.map(normalizeWord));
const FUZ = FUZZY.map(normalizeWord);

const isYes = (word) => bareForms(word).some((form) => AFF.has(form)
  || (form.length >= 4 && FUZ.some((target) => editDistance(form, target) <= 1)));

/** { allowed, reason }: reason is clear_yes | no_answer | negation | not_affirmative | mixed_request | low_confidence. */
function judge(text, confidence = null, minConfidence = 0.6) {
  const words = tokens(text);
  if (!words.length) return { allowed: false, reason: 'no_answer' };
  if (words.some((word) => NEG.has(word))) return { allowed: false, reason: 'negation' };
  if (!words.some(isYes)) return { allowed: false, reason: 'not_affirmative' };
  if (words.some((word) => !isYes(word) && !bareForms(word).some((form) => CAR.has(form)))) {
    return { allowed: false, reason: 'mixed_request' };
  }
  if (typeof confidence === 'number' && confidence < minConfidence) return { allowed: false, reason: 'low_confidence' };
  return { allowed: true, reason: 'clear_yes' };
}

module.exports = { judge, normalizeWord, tokens };
