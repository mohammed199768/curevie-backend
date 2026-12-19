"""What the agent says out loud: phone numbers digit by digit, and the emergency watch.

- ``speak_phones`` (a TTS text transform) renders any Jordanian mobile the model writes as Shami digit words in the
  local 3-3-4 form, never «+962» (Sara voice-worker/phone_speech.py). The transcript keeps the digits.
- ``is_emergency`` spots emergency words in what the visitor said, so the worker speaks the fixed «call 911» line
  itself, before and instead of the model (study §6.3 point 9: enforced in code, not only in the prompt).
Money is never formatted here: every amount comes from a backend tool with its own ``spoken`` words.
"""

from __future__ import annotations

import re
from typing import AsyncIterable, AsyncIterator

from .confirm_gate import normalize

DIGIT_WORDS = ("صفر", "واحد", "اتنين", "تلاتة", "أربعة", "خمسة", "ستة", "سبعة", "تمانية", "تسعة")
_DIGIT_MAP = str.maketrans("٠١٢٣٤٥٦٧٨٩۰۱۲۳۴۵۶۷۸۹", "01234567890123456789")
_D = "[0-9٠-٩۰-۹]"
_CANDIDATE = re.compile(rf"(?<![\w.:])\+?{_D}(?:[ \-]?{_D})*(?![\w.:]{_D})")
_OPEN_TAIL = re.compile(rf"(?<![\w.:])\+?(?:{_D}(?:[ \-]?{_D})*)?[ \-]?$")


def local_mobile(written: str) -> str | None:
    """0791234567 for any written form of a Jordanian mobile (+962, 00962, 962, 07...), else None."""
    text = written.strip()
    digits = re.sub(r"[ \-+]", "", text).translate(_DIGIT_MAP)
    if not digits.isdigit():
        return None
    if digits.startswith("00"):
        digits = digits[2:]
    if digits.startswith("962") and len(digits) == 12:
        nsn = digits[3:]
    elif digits.startswith("0") and len(digits) == 10:
        nsn = digits[1:]
    else:
        return None
    return f"0{nsn}" if re.fullmatch(r"7[789]\d{7}", nsn) else None


def spoken_mobile(local: str) -> str:
    groups = (local[:3], local[3:6], local[6:])
    return "، ".join(" ".join(DIGIT_WORDS[int(d)] for d in g) for g in groups)


def format_phones(text: str) -> str:
    def replace(match: re.Match[str]) -> str:
        local = local_mobile(match.group())
        return spoken_mobile(local) if local else match.group()
    return _CANDIDATE.sub(replace, text)


async def speak_phones(text: AsyncIterable[str]) -> AsyncIterator[str]:
    """Stream form: a number split across chunks is held until the next chunk shows where it ends."""
    pending = ""
    async for chunk in text:
        buffer = pending + str(chunk)
        held = _OPEN_TAIL.search(buffer)
        cut = held.start() if held is not None else len(buffer)
        ready, pending = buffer[:cut], buffer[cut:]
        if ready:
            yield format_phones(ready)
    if pending:
        yield format_phones(pending)


def is_emergency(text: str, words: list[str]) -> bool:
    said = f" {normalize(text)} "
    return any(f" {normalize(w)}" in said or normalize(w) in said for w in words if w)
