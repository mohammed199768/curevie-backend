"""Is the visitor's answer a clear "yes, send it"? (Sara voice-worker/confirm_gate.py, default speech pack.)

A closed-world check: every word must be a yes or a courtesy word, and no negation. «آه ابعته» confirms; «آه بس بدي
أغير العنوان» does not (they asked for something else in the same breath). The worker runs it before send_order is
sent; the backend runs the same check again (modules/assistant/confirm-gate.js). Keep the lists equal to that file.
"""

from __future__ import annotations

import re
from dataclasses import dataclass

AFFIRMATIVES = [
    "اه", "ايه", "ايوه", "ايوا", "اكيد", "تمام", "ماشي", "نعم", "يلا", "يله", "اوكي", "اوك",
    "ثبت", "ثبتي", "ثبته", "ثبتيه", "ثبتها", "ثبتيها", "اكد", "اكدي", "اكده", "اكديه",
    "ابعت", "ابعتي", "ابعته", "ابعتيه", "ابعتو", "ابعث", "ابعثه", "ابعثي", "اطلب", "اطلبي", "اطلبه", "اطلبيه", "احجز",
    "احجزي", "احجزه", "احجزيه", "موافق", "موافقه",
    "ok", "okay", "yes", "yeah", "yep", "sure", "confirm", "send", "book",
]
FUZZY = ["ثبتي", "ثبتيه", "ثبته", "اكدي", "اكديه", "ابعتيه", "اطلبيه", "احجزيه", "موافق"]
NEGATIONS = ["لا", "مش", "بعدين", "استني", "استنا", "لحظه", "مو", "no", "not", "wait"]
CARRIED = [
    "شكرا", "يعطيك", "العافيه", "الله", "والله", "حبيبي", "حبيبتي", "يا", "اخي", "اختي", "عيني", "الطلب", "هيك", "كله",
    "كلو", "طبعا", "خلص", "خلاص", "بس", "زي", "متل", "مثل", "ما", "حكيت", "حكيتي", "قلت", "قلتي", "صح", "مزبوط", "حلو",
    "طيب", "اي", "يسلمو", "يسلموا", "مشكور", "مشكوره", "ممتاز", "الزياره", "الحجز", "please", "thanks", "thank", "you",
    "it", "go", "ahead", "the", "order",
]

_MARKS = re.compile("[\u064B-\u0670\u065F\u0640\u06D6-\u06ED]")
_NON_WORD = re.compile(r"[^\w]+", re.UNICODE)


def normalize(text: str) -> str:
    text = _MARKS.sub("", text or "")
    text = re.sub("[أإآٱ]", "ا", text).replace("ة", "ه").replace("ى", "ي").replace("ؤ", "و").replace("ئ", "ي")
    return text.lower()


def tokens(text: str) -> list[str]:
    return [t for t in _NON_WORD.split(normalize(text)) if t and t != "_"]


def _edit_distance(a: str, b: str) -> int:
    previous = list(range(len(b) + 1))
    for i, ca in enumerate(a, 1):
        current = [i]
        for j, cb in enumerate(b, 1):
            current.append(min(previous[j] + 1, current[j - 1] + 1, previous[j - 1] + (ca != cb)))
        previous = current
    return previous[-1]


def _bare_forms(word: str) -> list[str]:
    return [word, word[1:]] if len(word) > 2 and word[0] in "وف" else [word]


_AFF = frozenset(normalize(w) for w in AFFIRMATIVES)
_NEG = frozenset(normalize(w) for w in NEGATIONS)
_CAR = frozenset(normalize(w) for w in CARRIED)
_FUZ = tuple(normalize(w) for w in FUZZY)


def _yes(word: str) -> bool:
    return any(form in _AFF or (len(form) >= 4 and any(_edit_distance(form, t) <= 1 for t in _FUZ))
               for form in _bare_forms(word))


@dataclass(frozen=True)
class Verdict:
    allowed: bool
    reason: str  # clear_yes | no_answer | negation | not_affirmative | mixed_request | low_confidence


def judge(text: str | None, confidence: float | None = None, min_confidence: float = 0.6) -> Verdict:
    words = tokens(text or "")
    if not words:
        return Verdict(False, "no_answer")
    if any(word in _NEG for word in words):
        return Verdict(False, "negation")
    if not any(_yes(word) for word in words):
        return Verdict(False, "not_affirmative")
    if any(not _yes(word) and not any(form in _CAR for form in _bare_forms(word)) for word in words):
        return Verdict(False, "mixed_request")
    if confidence is not None and confidence < min_confidence:
        return Verdict(False, "low_confidence")
    return Verdict(True, "clear_yes")
