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


# A note the worker adds after the caller's words, for the model only (never spoken, shown or saved).
NOTE_OPEN, NOTE_CLOSE = "\u27e6", "\u27e7"
_NOTE = re.compile(rf"\s*{NOTE_OPEN}[^{NOTE_CLOSE}]*{NOTE_CLOSE}")
_ANY_DIGIT = re.compile(r"[0-9\u0660-\u0669\u06f0-\u06f9]")


def without_notes(text: str) -> str:
    return _NOTE.sub("", text)


class DigitCollector:
    """Puts together digits a caller says in groups, in one turn or over a few («077», «966 71 68»).

    Speech-to-text writes a spoken number as groups, and the model then miscounts them and asks again and again.
    The count is done here instead: each turn's digits are joined to the ones before, and the model gets a note
    with the result: a complete Jordanian mobile number, or the digits so far and how many they are.
    """

    def __init__(self) -> None:
        self.so_far = ""

    def note(self, text: str) -> str | None:
        found = "".join(_ANY_DIGIT.findall(text)).translate(_DIGIT_MAP)
        if not found:
            self.so_far = ""
            return None
        for candidate in (found, self.so_far + found):
            # People also say it without the leading zero: «سبعة سبعة تسعة…».
            local = local_mobile(candidate) or (f"0{candidate}" if re.fullmatch(r"7[789]\d{7}", candidate) else None)
            if local:
                self.so_far = ""
                return (f"{NOTE_OPEN}The digits they said, put together: {local}. This is a complete Jordanian mobile "
                        f"number. Use it as it is; do not ask them to repeat it.{NOTE_CLOSE}")
        joined = self.so_far + found
        # Too long to be one number: these digits start a new one.
        self.so_far = found if len(joined) > 14 else joined
        count = len(self.so_far)
        said = f"{NOTE_OPEN}The digits they said so far, put together: {self.so_far} ({count} digits). "
        said += "If you asked for the 6-digit phone code, this is it. " if count == 6 else ""
        length = next((size for shape, size in _MOBILE_SHAPES if shape.fullmatch(self.so_far)), None)
        if length is None:
            return said + (f"They are not the start of a Jordanian mobile number (07…): if they are giving their "
                           f"number, ask them to say it again from zero seven.{NOTE_CLOSE}")
        if count >= length:
            return said + (f"This is not a valid Jordanian mobile number (07, then 7, 8 or 9): ask them to say it once "
                           f"more, slowly.{NOTE_CLOSE}")
        return said + (f"If they are giving their mobile number, it is not complete: ask only for the "
                       f"{length - count} digits that are left, not from the start.{NOTE_CLOSE}")


# How a Jordanian mobile number can begin, and how many digits that form has when complete.
_MOBILE_SHAPES = (
    (re.compile(r"00(9(6(2(7\d*)?)?)?)?"), 14),
    (re.compile(r"9(6(2(7\d*)?)?)?"), 12),
    (re.compile(r"0(7\d*)?"), 10),
    (re.compile(r"7\d*"), 9),
)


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
