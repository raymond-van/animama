r"""The text Pocket TTS speaks for a reply, prepared exactly as the browser prepares it.

This is a port of the browser's ``pocketSpeechText``
(``src/frontend/web/src/lib/speech/pocket-speech-text.ts``): audio tags are
left out, then numbers, symbols and common abbreviations are spelled out as
English words and emoji are dropped
(``src/frontend/web/src/lib/lipsync/text/spell-out-english.ts``), since Pocket
can neither perform tags nor read symbols. When the owner's audio.cpp server
speaks Pocket, the backend prepares each reply segment with it and sends the
result back as ``part_text``. Lip-sync plans the mouth from that text, so it
must be exactly what the browser would have spoken.

The TypeScript is the source of truth. Both halves run
``tests/fixtures/pocket-speech-text-cases.json``, and this module keeps the
TypeScript's order, names and comments so a change can be followed in both.
JavaScript and Python regular expressions differ in ways that matter here:

- JavaScript's ``\d``, ``\w`` and ``\b`` are ASCII-only, its ``\s`` is its own
  Unicode whitespace set, and its ``$`` matches only at the end of the text.
  ``_js`` compiles a pattern written in JavaScript with those meanings, so the
  patterns below are copied from the TypeScript as written.
- Python's ``re`` has no ``\p{...}`` classes, so letters, numbers and emoji
  are read with ``unicodedata`` and the Extended_Pictographic table below.
- Python's ``re`` needs fixed-width lookbehinds; the one variable-width
  lookbehind is written as two.
- JavaScript indexes strings in UTF-16 code units and Python in code points.
  They differ only beside characters outside the Basic Multilingual Plane, such
  as most emoji and rare CJK characters; ``_word_unit_at`` and ``_preceding``
  read those places as JavaScript does.
"""

from __future__ import annotations

import math
import re
import unicodedata
from bisect import bisect_right
from collections.abc import Callable
from dataclasses import dataclass
from decimal import Decimal

from .audio_tags import strip_audio_tags

# --- JavaScript regular expressions and strings in Python -------------------

# JavaScript's \s, which String.prototype.trim also removes: wider than ASCII
# whitespace, narrower than Python's str.isspace().
_JS_SPACE = (
    "\t\n\v\f\r \u00a0\u1680" + "".join(map(chr, range(0x2000, 0x200B))) + "\u2028\u2029\u202f\u205f\u3000\ufeff"
)


def _js(source: str, flags: int = 0) -> re.Pattern[str]:
    r"""Compile a JavaScript regular expression's source with JavaScript's meaning.

    ``re.ASCII`` gives ``\d``, ``\w`` and ``\b`` their ASCII-only JavaScript
    meaning, and keeps ``re.IGNORECASE`` to ASCII letters, as JavaScript's ``i``
    flag is without ``u``. ``\s`` becomes JavaScript's whitespace set, inside or
    outside a character class. ``$`` outside a class becomes ``\Z``: without the
    ``m`` flag JavaScript's ``$`` matches only at the end, where Python's also
    matches before a final newline. ``\p{...}`` has no translation and fails to
    compile.
    """
    translated: list[str] = []
    in_class = False
    index = 0
    while index < len(source):
        char = source[index]
        if char == "\\":
            escape = source[index : index + 2]
            if escape == r"\s":
                translated.append(_JS_SPACE if in_class else f"[{_JS_SPACE}]")
            else:
                translated.append(escape)
            index += 2
            continue
        if char == "[" and not in_class:
            in_class = True
        elif char == "]" and in_class:
            in_class = False
        translated.append(r"\Z" if char == "$" and not in_class else char)
        index += 1
    return re.compile("".join(translated), re.ASCII | flags)


def _is_letter(char: str) -> bool:
    r"""Whether one character is a letter, as JavaScript's ``\p{L}`` reads it."""

    return unicodedata.category(char).startswith("L")


def _is_letter_or_number(char: str) -> bool:
    r"""Whether one character is a letter or number, as JavaScript's ``[\p{L}\p{N}]`` reads it."""

    return unicodedata.category(char)[0] in "LN"


def _utf16_units(char: str) -> str:
    """One character as JavaScript stores it: itself, or its two UTF-16 surrogates beyond the BMP."""

    code = ord(char)
    if code <= 0xFFFF:
        return char
    code -= 0x10000
    return chr(0xD800 + (code >> 10)) + chr(0xDC00 + (code & 0x3FF))


def _preceding(source: str, index: int, units: int) -> str:
    """JavaScript's ``source.slice(Math.max(0, index - units), index)``: the last ``units`` code units before ``index``.

    A character beyond the BMP is two code units there, so it is returned as its
    two surrogates and counts twice in a pattern such as ``[^.!?]{0,20}``, as it
    does in the TypeScript.
    """

    head = source[max(0, index - units) : index]
    return "".join(map(_utf16_units, head))[-units:]


def _word_unit_at(text: str, index: int) -> bool:
    r"""Whether JavaScript's ``text[index]`` is a letter or digit, as ``isWordChar`` reads it.

    ``text[index]`` is one UTF-16 code unit, so beside a character beyond the
    BMP it is half a surrogate pair, which ``[\p{L}\p{N}]`` never matches. An
    index outside the text gives ``undefined``, which is not a word character
    either.
    """

    if index < 0 or index >= len(text):
        return False
    char = text[index]
    return ord(char) <= 0xFFFF and _is_letter_or_number(char)


def _js_number_string(value: float) -> str:
    """JavaScript's ``String(value)`` for a whole number of at least zero, or an infinite one.

    Whole numbers print as digits up to 21 digits and in exponent notation after
    that, both from the shortest digits that round-trip, which Python's ``repr``
    also gives.
    """

    if math.isinf(value):
        return "Infinity"
    digits_tuple, exponent = Decimal(repr(value)).normalize().as_tuple()[1:]
    if not isinstance(exponent, int):
        raise ValueError(f"{value!r} is not a finite number")
    digits = "".join(map(str, digits_tuple))
    length = len(digits) + exponent
    if length <= 21:
        return digits + "0" * (length - len(digits))
    fraction = f".{digits[1:]}" if len(digits) > 1 else ""
    return f"{digits[0]}{fraction}e+{length - 1}"


# --- Number words (spell-out-english.ts) ------------------------------------

_ONES = tuple(
    (
        "zero one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen"
        " seventeen eighteen nineteen"
    ).split()
)
_TENS = ("", "", "twenty", "thirty", "forty", "fifty", "sixty", "seventy", "eighty", "ninety")
_SCALES = ((10**12, "trillion"), (10**9, "billion"), (10**6, "million"), (10**3, "thousand"))
_MONTHS = tuple("January February March April May June July August September October November December".split())
_ORDINAL_WORDS = {
    "one": "first",
    "two": "second",
    "three": "third",
    "five": "fifth",
    "eight": "eighth",
    "nine": "ninth",
    "twelve": "twelfth",
}
_LAST_WORD = re.compile(r"([a-z]+)\Z")


def _below_hundred(n: int) -> str:
    if n < 20:
        return _ONES[n]
    ones = n % 10
    tens = _TENS[n // 10]
    return f"{tens}-{_ONES[ones]}" if ones else tens


def _below_thousand(n: int) -> str:
    hundreds, rest = divmod(n, 100)
    if not hundreds:
        return _below_hundred(rest)
    head = f"{_ONES[hundreds]} hundred"
    return f"{head} {_below_hundred(rest)}" if rest else head


def _number_to_words(value: float) -> str:
    """A whole number in words, for example 1250 as "one thousand two hundred fifty".

    ``value`` is a JavaScript number: a float, so digit strings longer than
    fifteen digits round as they do in the browser.
    """

    if not math.isfinite(value):
        return _js_number_string(value)
    if value < 0:
        return f"minus {_number_to_words(-value)}"
    # Beyond trillions, read digit by digit rather than name a scale.
    if value >= 1e15:
        return _digits_to_words(_js_number_string(float(math.floor(value))))
    n = math.floor(value)
    if n == 0:
        return "zero"
    parts: list[str] = []
    for size, name in _SCALES:
        if n >= size:
            parts.append(f"{_below_thousand(n // size)} {name}")
            n %= size
    if n:
        parts.append(_below_thousand(n))
    return " ".join(parts)


def _ordinal_to_words(value: float) -> str:
    """An ordinal in words, for example 22 as "twenty-second"."""

    words = _number_to_words(value)
    match = _LAST_WORD.search(words)
    if match is None:
        raise ValueError(f"{words!r} does not end in a word")
    last = match.group(1)
    if last in _ORDINAL_WORDS:
        ordinal = _ORDINAL_WORDS[last]
    elif last.endswith("y"):
        ordinal = f"{last[:-1]}ieth"
    else:
        ordinal = f"{last}th"
    return words[: match.start()] + ordinal


def _year_to_words(year: int) -> str:
    """A year read the usual way: 1999 as "nineteen ninety-nine", 2005 as "two thousand five"."""

    if 2000 <= year < 2010:
        return _number_to_words(year)
    high, low = divmod(year, 100)
    if low == 0:
        return f"{_below_hundred(high)} hundred"
    tail = f"oh {_ONES[low]}" if low < 10 else _below_hundred(low)
    return f"{_below_hundred(high)} {tail}"


def _digits_to_words(digits: str) -> str:
    """Each digit on its own, for phone numbers and codes.

    As in JavaScript, where ``ONES[Number(d)]`` is ``undefined`` and joins as
    nothing, a non-digit such as the "." or "e+" of exponent notation leaves an
    empty word.
    """

    return " ".join(_ONES[int(digit)] if "0" <= digit <= "9" else "" for digit in digits)


def _parse_amount(text: str) -> float:
    return float(text.replace(",", ""))


def _amount_to_words(amount: str) -> str:
    """An amount such as "1,250" or "2.5".

    Digits after a point, and numbers longer than fifteen digits, are read one by one.
    """

    whole, *rest = amount.split(".")
    fraction = rest[0] if rest else None
    digits = whole.replace(",", "")
    words = _digits_to_words(digits) if len(digits) > 15 else _number_to_words(float(digits))
    return f"{words} point {_digits_to_words(fraction)}" if fraction else words


def _plural_words(words: str) -> str:
    """ "nineteen ninety" as "nineteen nineties", "two thousand" as "two thousands"."""

    return f"{words[:-1]}ies" if words.endswith("y") else f"{words}s"


@dataclass(frozen=True, slots=True)
class _Currency:
    one: str
    many: str
    cent: tuple[str, str] | None = None


_CURRENCIES = {
    "$": _Currency("dollar", "dollars", ("cent", "cents")),
    "€": _Currency("euro", "euros", ("cent", "cents")),
    "£": _Currency("pound", "pounds", ("penny", "pence")),
    "¥": _Currency("yen", "yen"),
}

_MAGNITUDES = {
    "k": "thousand",
    "K": "thousand",
    "m": "million",
    "M": "million",
    "b": "billion",
    "B": "billion",
    "bn": "billion",
}


def _currency_to_words(symbol: str, amount: str, magnitude: str | None) -> str:
    currency = _CURRENCIES[symbol]
    if magnitude:
        scale = _MAGNITUDES.get(magnitude, magnitude.lower())
        return f"{_amount_to_words(amount)} {scale} {currency.many}"
    whole, *rest = amount.split(".")
    fraction = rest[0] if rest else None
    units = _parse_amount(whole)
    cents = int(fraction.ljust(2, "0")[:2]) if fraction else 0
    parts: list[str] = []
    if units or not cents:
        parts.append(f"{_number_to_words(units)} {currency.one if units == 1 else currency.many}")
    if cents:
        cent = currency.cent
        parts.append(
            f"{_number_to_words(cents)} {cent[0] if cents == 1 else cent[1]}" if cent else _number_to_words(cents)
        )
    return " ".join(parts)


_UNITS = {
    "m": ("meter", "meters"),
    "kg": ("kilogram", "kilograms"),
    "g": ("gram", "grams"),
    "km": ("kilometer", "kilometers"),
    "cm": ("centimeter", "centimeters"),
    "mm": ("millimeter", "millimeters"),
    "mi": ("mile", "miles"),
    "mph": ("mile per hour", "miles per hour"),
    "kph": ("kilometer per hour", "kilometers per hour"),
    "km/h": ("kilometer per hour", "kilometers per hour"),
    "lb": ("pound", "pounds"),
    "lbs": ("pound", "pounds"),
    "oz": ("ounce", "ounces"),
    "ml": ("milliliter", "milliliters"),
    "min": ("minute", "minutes"),
    "mins": ("minute", "minutes"),
    "hr": ("hour", "hours"),
    "hrs": ("hour", "hours"),
    "sec": ("second", "seconds"),
    "KB": ("kilobyte", "kilobytes"),
    "MB": ("megabyte", "megabytes"),
    "GB": ("gigabyte", "gigabytes"),
    "TB": ("terabyte", "terabytes"),
}

# Magnitudes after a plain number: "3k", "2.5M". A lone "m" is meters there.
_NUMBER_MAGNITUDES = {
    "k": "thousand",
    "K": "thousand",
    "M": "million",
    "B": "billion",
    "bn": "billion",
}

# Slash pairs with a fixed reading.
_SLASH_PHRASES = {
    "1/2": "one half",
    "1/3": "one third",
    "2/3": "two thirds",
    "1/4": "one quarter",
    "3/4": "three quarters",
    "24/7": "twenty-four seven",
    "50/50": "fifty-fifty",
}

# "8/10" reads as a score when its second number is a usual scale.
_SCORE_SCALES = frozenset({5, 10, 100})

# Fractions read as fractions rather than dates: "5/8" is five eighths.
_FRACTION_NAMES = {
    2: ("half", "halves"),
    3: ("third", "thirds"),
    4: ("quarter", "quarters"),
    8: ("eighth", "eighths"),
    16: ("sixteenth", "sixteenths"),
}


def _spoken_meridiem(meridiem: str) -> str:
    """ "pm" and "p.m." read as the letters P M."""

    return " ".join(meridiem.replace(".", "").upper())


def _time_to_words(hour: str, minute: str, meridiem: str | None) -> str:
    m = int(minute)
    words = _number_to_words(int(hour))
    if m == 0:
        words += "" if meridiem else " o'clock"
    elif m < 10:
        words += f" oh {_ONES[m]}"
    else:
        words += f" {_below_hundred(m)}"
    if meridiem:
        words += f" {_spoken_meridiem(meridiem)}"
    return words


def _date_to_words(first: int, second: int, year: str | None) -> str | None:
    # Month first, unless the first number cannot be a month.
    month, day = (second, first) if first > 12 else (first, second)
    if month < 1 or month > 12 or day < 1 or day > 31:
        return None
    date = f"{_MONTHS[month - 1]} {_ordinal_to_words(day)}"
    if not year:
        return date
    return f"{date}, {_year_to_words(int(f'20{year}' if len(year) == 2 else year))}"


# A rule's reading of its match in the source text, or None to let later rules try.
_Spell = Callable[[re.Match[str], str], str | None]


def _keep_stop(spell: _Spell) -> _Spell:
    """Keep a sentence's full stop that an abbreviation's period stood for, as in "and so on, etc. Then".

    The match ends in "." before a new sentence.
    """

    def spell_keeping_stop(match: re.Match[str], source: str) -> str | None:
        words = spell(match, source)
        return None if words is None else f"{words}{_stop_after(match, source)}"

    return spell_keeping_stop


_SENTENCE_FOLLOWS = _js(r"^(\s+[A-Z]|\s*$)")


def _stop_after(match: re.Match[str], source: str) -> str:
    """ "." when the match's final period also ends its sentence."""

    if not match.group(0).endswith("."):
        return ""
    return "." if _SENTENCE_FOLLOWS.search(source[match.end() :]) else ""


_SENTENCE_END_BEFORE = _js(r"[.!?]\s+$")
_SPACE_THEN_CAPITAL = _js(r"^\s+[A-Z]")


def _follows_name(before: str) -> bool:
    r"""Whether ``before`` ends with a capitalised word that does not start its sentence, as in "on Baker ".

    The TypeScript tests ``/[A-Z][\p{L}'’]*\s+$/u`` and not
    ``/(^|[.!?]\s+)[A-Z][\p{L}'’]*\s+$/u``. Python's ``re`` has no ``\p{L}``, so
    this finds the run of letters and apostrophes before the trailing
    whitespace and reads both patterns from it: the first matches when the run
    holds a capital A to Z, the second when the run starts with one at the start
    of the text or after a sentence's end.
    """

    word_end = len(before.rstrip(_JS_SPACE))
    if word_end == len(before):
        return False
    start = word_end
    while start > 0 and (_is_letter(before[start - 1]) or before[start - 1] in "'’"):
        start -= 1
    word = before[start:word_end]
    if not any("A" <= char <= "Z" for char in word):
        return False
    starts_sentence = "A" <= word[0] <= "Z" and (start == 0 or _SENTENCE_END_BEFORE.search(before[:start]) is not None)
    return not starts_sentence


def _read_saint_or_street(match: re.Match[str], source: str) -> str:
    """ "St." is Street after a name ("Baker St.") and Saint before one ("St. Louis")."""

    # A capitalised word before "St." is a street's name unless it starts the
    # sentence ("Happy St. Patrick's Day").
    after_name = _follows_name(source[: match.start()])
    before_name = _SPACE_THEN_CAPITAL.search(source[match.end() :]) is not None
    return "Saint" if before_name and not after_name else f"Street{_stop_after(match, source)}"


_ABBREVIATIONS: tuple[tuple[re.Pattern[str], _Spell], ...] = (
    (_js(r"\bDr\."), lambda _m, _s: "Doctor"),
    (_js(r"\bMr\."), lambda _m, _s: "Mister"),
    (_js(r"\bMrs\."), lambda _m, _s: "Missus"),
    (_js(r"\bMs\."), lambda _m, _s: "Miz"),
    (_js(r"\bJr\."), lambda _m, _s: "Junior"),
    (_js(r"\bSr\."), lambda _m, _s: "Senior"),
    (_js(r"\bvs\."), lambda _m, _s: "versus"),
    (_js(r"\betc\."), _keep_stop(lambda _m, _s: "et cetera")),
    (_js(r"\be\.g\."), lambda _m, _s: "for example"),
    (_js(r"\bi\.e\."), lambda _m, _s: "that is"),
    (_js(r"\bapprox\."), lambda _m, _s: "approximately"),
    (_js(r"\bNo\.(?=\s*\d)"), lambda _m, _s: "number"),
    (_js(r"\bSt\."), _read_saint_or_street),
)

_MERIDIEM = r"\s*([ap]\.?m\.?)(?![a-z])"
_NUMBER = r"\d+(?:\.\d+)?"
# A number with optional thousands separators and decimals: 10,000 or 15.5.
_AMOUNT = r"\d{1,3}(?:,\d{3})+(?:\.\d+)?|\d+(?:\.\d+)?"

# Words that make "30s" a duration wherever they stand beside it.
_SECONDS_BEFORE = _js(r"\b(rest|wait|hold|within|takes|took|lasts)\s+$", re.IGNORECASE)
_SECONDS_AFTER = _js(r"^\s+(between|rest|left|each|later|remaining|per)\b", re.IGNORECASE)
# "on" and "off" make a duration only at the end of a phrase: "20s on, 10s off".
_SECONDS_ON_OFF = _js(r"^\s+(on|off)\s*([^\w\s]|$)", re.IGNORECASE)
# Words that introduce a decade as often as a duration ("for 90s anime", "for
# 30s."): a duration only when the phrase ends after the number or a duration
# word follows it.
_SECONDS_MAYBE_BEFORE = _js(r"\b(for|in|every|after|another)\s+$", re.IGNORECASE)


def _phrase_ends(after: str) -> bool:
    r"""Whether ``after`` starts at the end of a phrase, as ``PHRASE_END`` reads it.

    The end of the text or punctuation, but not a hyphen, dash or slash that
    joins a word ("90s-era", "80s/90s"). The TypeScript pattern is
    ``/^\s*(?:$|(?![-–/][\p{L}\p{N}])[^\p{L}\p{N}\s'_])/u``.
    """

    rest = after.lstrip(_JS_SPACE)
    if not rest:
        return True
    first = rest[0]
    if first in "-–/" and len(rest) > 1 and _is_letter_or_number(rest[1]):
        return False
    return not _is_letter_or_number(first) and first not in "'_"


def _seconds_cue(before: str, after: str) -> bool:
    """Whether "<number>s" between ``before`` and ``after`` reads as seconds."""

    cued_after = _SECONDS_AFTER.search(after) is not None or _SECONDS_ON_OFF.search(after) is not None
    if _SECONDS_BEFORE.search(before) or cued_after:
        return True
    return _SECONDS_MAYBE_BEFORE.search(before) is not None and _phrase_ends(after)


_PHONE_CUE = _js(r"\b(call|phone|number|dial|text|tel|reach)\b[^.!?]{0,20}$", re.IGNORECASE)
_PHONE_EXCHANGE = _js(r"^\d{3}-0")
_NOT_DIGITS = _js(r"[^\d]+")


def _read_phone(match: re.Match[str], source: str) -> str | None:
    """Phone numbers, digit by digit: (555) 012-3456, 555-012-3456, and 555-0123 after "call", "number" and the like.

    Otherwise 500-1000 is a range.
    """

    cued = _PHONE_CUE.search(_preceding(source, match.start(), 40)) is not None
    # A written range never has a four-digit part starting with 0 (555-0123).
    bare_looks_like_phone = _PHONE_EXCHANGE.search(match[0]) is not None or match[0].startswith("555")
    if not match[1] and not cued and not bare_looks_like_phone:
        return None
    return ", ".join(_digits_to_words(part) for part in _NOT_DIGITS.split(match[0]) if part)


def _read_currency_range(match: re.Match[str], _source: str) -> str:
    """Currency ranges: $5-10 and $500–1,000 name the currency once; $5.99-$9.99 reads each price in full."""

    symbol = match[1]
    # "$1-2 million" and "$5-$10k" share one magnitude.
    magnitude = match[4] or match[5]
    if magnitude:
        scale = _MAGNITUDES.get(magnitude, magnitude.lower())
        return f"{_amount_to_words(match[2])} to {_amount_to_words(match[3])} {scale} {_CURRENCIES[symbol].many}"
    if "." in match[2] or "." in match[3]:
        return f"{_currency_to_words(symbol, match[2], None)} to {_currency_to_words(symbol, match[3], None)}"
    return f"{_amount_to_words(match[2])} to {_amount_to_words(match[3])} {_CURRENCIES[symbol].many}"


_DATE_CUE = _js(r"\b(on|by|due|until|till|from|since|before|after)\s+$", re.IGNORECASE)


def _read_slash(match: re.Match[str], source: str) -> str | None:
    """Numeric dates, scores and fractions: 10/13/2026, 13/10/26, 8/10, 4.5/5, 5/8."""

    first, second = float(match[1]), int(match[2])
    pair = f"{match[1]}/{match[2]}"
    if not match[3] and pair in _SLASH_PHRASES:
        return _SLASH_PHRASES[pair]
    if not match[3] and second in _SCORE_SCALES:
        return f"{_amount_to_words(match[1])} out of {_number_to_words(second)}"
    fraction = _FRACTION_NAMES.get(second)
    # "On 3/16" or "due 5/8" is a date.
    date_cue = _DATE_CUE.search(_preceding(source, match.start(), 10)) is not None
    if not match[3] and not date_cue and fraction and first < second and first.is_integer():
        return f"{_number_to_words(first)} {fraction[0] if first == 1 else fraction[1]}"
    return _date_to_words(int(first), second, match[3]) if first.is_integer() else None


_EQUALS_AFTER = _js(r"^\s*=")
_YEAR_DIGITS = _js(r"^(19|20)\d\d$")


def _read_range(match: re.Match[str], source: str) -> str:
    """Ranges: 5-10, 5%-10%, 5-10%, 3-4 pm, 1999-2005. "5 - 3 = 2" is a subtraction."""

    if _EQUALS_AFTER.search(source[match.end() :]):
        return f"{_amount_to_words(match[1])} minus {_amount_to_words(match[3])}"
    years = all(_YEAR_DIGITS.search(n) for n in (match[1], match[3]))

    def read(n: str) -> str:
        return _year_to_words(int(n)) if years else _amount_to_words(n)

    words = f"{read(match[1])} to {read(match[3])}"
    if match[2] or match[4]:
        words += " percent"
    if match[5]:
        words += f" {_spoken_meridiem(match[5])}"
    return words


def _read_unit(match: re.Match[str], _source: str) -> str | None:
    """Numbers with a unit or magnitude: 3kg, 5 km, 10mph, 3k, 2.5M."""

    amount = match[1]
    unit = _UNITS.get(match[2])
    if unit:
        return f"{_amount_to_words(amount)} {unit[0] if amount == '1' else unit[1]}"
    magnitude = _NUMBER_MAGNITUDES.get(match[2])
    return f"{_amount_to_words(amount)} {magnitude}" if magnitude else None


_TENS_DIGITS = _js(r"^[2-9]0$")


def _read_decade_or_seconds(match: re.Match[str], source: str) -> str | None:
    """ "80s" is a decade ("80s music", "in your 30s") and "45s" is left as written.

    Unless a duration word sits beside it: "rest 60s", "wait 10s", "20s left".
    """

    value = int(match[1])
    decade = _TENS_DIGITS.search(match[1]) is not None
    after = source[match.end() :]
    seconds = not match[0].startswith("'") and _seconds_cue(source[: match.start()], after)
    if seconds:
        return f"{_number_to_words(value)} {'second' if value == 1 else 'seconds'}"
    return _plural_words(_TENS[value // 10]) if decade else None


_YEAR_CUE = _js(r"\b(in|since|from|until|by|of|year|circa)\s+$", re.IGNORECASE)


def _read_year(match: re.Match[str], source: str) -> str | None:
    """Years: 1900 to 2099 standing alone, or an older year after "in", "since" and the like.

    "1250 yen" stays a number.
    """

    year = int(match[1])
    cued = _YEAR_CUE.search(_preceding(source, match.start(), 12)) is not None
    return _year_to_words(year) if year >= 1900 or cued else None


# Rules for text starting at a digit or symbol, in priority order; the first that reads its match wins.
_RULES: tuple[tuple[re.Pattern[str], _Spell], ...] = (
    # ISO dates: 2026-10-13.
    (
        _js(r"(?<![\d-])(\d{4})-(\d{2})-(\d{2})(?![\d-])"),
        lambda m, _s: _date_to_words(int(m[2]), int(m[3]), m[1]),
    ),
    # Phone numbers: see _read_phone.
    (_js(r"(?<![\d.,])(\(\d{3}\)\s?|\d{3}[-.\s])?\d{3}-\d{4}(?![\d-])"), _read_phone),
    # Currency ranges: $5-10, $500–1,000, $5.99-$9.99.
    (
        _js(
            r"([$€£¥])(" + _AMOUNT + r")\s?[-–]\s?[$€£¥]?(" + _AMOUNT + r")"
            r"(?:(bn|[kKmMbB])|\s(thousand|million|billion|trillion))?(?![\d.,]*\d)(?![A-Za-z])"
        ),
        _read_currency_range,
    ),
    # Currency, with an optional magnitude: $5.99, €4, $3k, £2.5M, $5 million.
    (
        _js(
            r"([$€£¥])(\d{1,3}(?:,\d{3})+|\d+)(\.\d+)?"
            r"(?:(bn|[kKmMbB])|\s(thousand|million|billion|trillion))?(?![\d,]*\d)(?![A-Za-z])"
        ),
        lambda m, _s: _currency_to_words(m[1], f"{m[2]}{m[3] or ''}", m[4] or m[5]),
    ),
    # Numeric dates, scores and fractions: 10/13/2026, 13/10/26, 8/10, 4.5/5, 5/8.
    (_js(r"(?<![\d/.])(\d{1,3}(?:\.\d+)?)\/(\d{1,3})(?:\/(\d{4}|\d{2}))?(?![\d/])"), _read_slash),
    # Times: 3:30, 3:30 pm, 12:05 a.m.
    (
        _js(r"(?<!\d)(\d{1,2}):(\d{2})(?:" + _MERIDIEM + r")?(?!\d)", re.IGNORECASE),
        _keep_stop(lambda m, _s: None if int(m[1]) > 24 or int(m[2]) > 59 else _time_to_words(m[1], m[2], m[3])),
    ),
    # Ratios: 16:9, 3:2.
    (
        _js(r"(?<![\d:])(\d+):(\d+)(?![\d:])"),
        lambda m, _s: f"{_number_to_words(float(m[1]))} to {_number_to_words(float(m[2]))}",
    ),
    # Hours with am or pm: 3pm, 11 a.m.
    (
        _js(r"(?<![\d:])(\d{1,2})" + _MERIDIEM, re.IGNORECASE),
        _keep_stop(lambda m, _s: None if int(m[1]) > 12 else _time_to_words(m[1], "00", m[2])),
    ),
    # Ordinals: 1st, 22nd, 103rd.
    (_js(r"(?<![\d.])(\d+)(st|nd|rd|th)\b", re.IGNORECASE), lambda m, _s: _ordinal_to_words(float(m[1]))),
    # Ranges: 5-10, 5%-10%, 5-10%, 3-4 pm, 1999-2005. "5 - 3 = 2" is a subtraction.
    (
        _js(
            r"(?<![\d.,-])(" + _AMOUNT + r")(?![\d,.]\d)(%)?\s?[-–]\s?(" + _AMOUNT + r")(?![\d,.]\d|\d)(%)?"
            r"(?:" + _MERIDIEM + r")?",
            re.IGNORECASE,
        ),
        _read_range,
    ),
    # Temperatures and angles: 72°F, -4°C, 90°.
    (
        _js(r"([-−])?(" + _NUMBER + r")\s?°\s?([FC])?(?![A-Za-z])"),
        lambda m, _s: (
            f"{'minus ' if m[1] else ''}{_amount_to_words(m[2])} degrees"
            f"{' Fahrenheit' if m[3] == 'F' else ' Celsius' if m[3] == 'C' else ''}"
        ),
    ),
    # Percentages: 75%, -2.5%.
    (
        _js(r"([-−])?(" + _NUMBER + r")\s?%"),
        lambda m, _s: f"{'minus ' if m[1] else ''}{_amount_to_words(m[2])} percent",
    ),
    # Versions and dotted numbers: 2.5.1.
    (
        _js(r"(?<![\d.])\d+(?:\.\d+){2,}(?!\.?\d)"),
        lambda m, _s: " point ".join(_number_to_words(float(part)) for part in m[0].split(".")),
    ),
    # Numbers with a unit or magnitude: 3kg, 5 km, 10mph, 3k, 2.5M.
    (_js(r"(" + _NUMBER + r")\s?(km\/h|[A-Za-z]{1,4})(?![A-Za-z\d])"), _read_unit),
    # Negative numbers: -4, −4.
    (_js(r"(?<![\w.])[-−](" + _NUMBER + r")(?!\.?\d)"), lambda m, _s: f"minus {_amount_to_words(m[1])}"),
    # Decimals: 2.5, 0.75, and .5 after a space.
    (_js(r"(?<![\d.])\d+\.\d+(?!\.?\d)"), lambda m, _s: _amount_to_words(m[0])),
    (_js(r"(?<![\w.])\.(\d+)(?![\d.])"), lambda m, _s: f"point {_digits_to_words(m[1])}"),
    # Decades: 1990s, '90s.
    (
        _js(r"(?<![\d'])(1[1-9]|20)(\d)0s\b"),
        lambda m, _s: _plural_words(_year_to_words(int(f"{m[1]}{m[2]}0"))),
    ),
    # "80s" and "30s": see _read_decade_or_seconds.
    (_js(r"(?<!\d)'?(\d{1,3})s\b"), _read_decade_or_seconds),
    # Years: see _read_year.
    (_js(r"(?<![\d.,$€£¥])(1[1-9]\d\d|20\d\d)(?![\d%]|[.,]\d)"), _read_year),
    # Whole numbers: 3, 1,250, 1250.
    (_js(r"(?<![\d.])(\d{1,3}(?:,\d{3})+|\d+)(?!\d)"), lambda m, _s: _amount_to_words(m[1])),
    # Number signs and hashtags: #4, #love.
    (_js(r"#\s?(\d+)"), lambda m, _s: f"number {_number_to_words(float(m[1]))}"),
    (_js(r"#(?=[A-Za-z])"), lambda _m, _s: "hashtag"),
    (_js(r"&"), lambda _m, _s: "and"),
    (_js(r"@"), lambda _m, _s: "at"),
    (_js(r"\+"), lambda _m, _s: "plus"),
    (_js(r"="), lambda _m, _s: "equals"),
    # "×" or "*" between numbers, and "~" before one. The TypeScript's (?<=\d\s?)
    # is two lookbehinds here, since Python's must each have a fixed width.
    (_js(r"(?:(?<=\d)|(?<=\d\s))[×*](?=\s?\d)"), lambda _m, _s: "times"),
    (_js(r"~(?=\s?\d)"), lambda _m, _s: "about"),
)

# Characters a rule may start at.
_RULE_START = frozenset("0123456789$€£¥#&@+=~×*-−(.'")

# Symbols dropped when no rule reads them in context, rather than read oddly.
_DROPPED_SYMBOLS = frozenset("&@+=#%°~×*")

# Unicode's Extended_Pictographic code point ranges, as the browser's
# \p{Extended_Pictographic} reads them (Unicode 17).
# fmt: off
_PICTOGRAPHIC = (
    (0x00A9, 0x00A9), (0x00AE, 0x00AE), (0x203C, 0x203C), (0x2049, 0x2049), (0x2122, 0x2122), (0x2139, 0x2139),
    (0x2194, 0x2199), (0x21A9, 0x21AA), (0x231A, 0x231B), (0x2328, 0x2328), (0x23CF, 0x23CF), (0x23E9, 0x23F3),
    (0x23F8, 0x23FA), (0x24C2, 0x24C2), (0x25AA, 0x25AB), (0x25B6, 0x25B6), (0x25C0, 0x25C0), (0x25FB, 0x25FE),
    (0x2600, 0x2604), (0x260E, 0x260E), (0x2611, 0x2611), (0x2614, 0x2615), (0x2618, 0x2618), (0x261D, 0x261D),
    (0x2620, 0x2620), (0x2622, 0x2623), (0x2626, 0x2626), (0x262A, 0x262A), (0x262E, 0x262F), (0x2638, 0x263A),
    (0x2640, 0x2640), (0x2642, 0x2642), (0x2648, 0x2653), (0x265F, 0x2660), (0x2663, 0x2663), (0x2665, 0x2666),
    (0x2668, 0x2668), (0x267B, 0x267B), (0x267E, 0x267F), (0x2692, 0x2697), (0x2699, 0x2699), (0x269B, 0x269C),
    (0x26A0, 0x26A1), (0x26A7, 0x26A7), (0x26AA, 0x26AB), (0x26B0, 0x26B1), (0x26BD, 0x26BE), (0x26C4, 0x26C5),
    (0x26C8, 0x26C8), (0x26CE, 0x26CF), (0x26D1, 0x26D1), (0x26D3, 0x26D4), (0x26E9, 0x26EA), (0x26F0, 0x26F5),
    (0x26F7, 0x26FA), (0x26FD, 0x26FD), (0x2702, 0x2702), (0x2705, 0x2705), (0x2708, 0x270D), (0x270F, 0x270F),
    (0x2712, 0x2712), (0x2714, 0x2714), (0x2716, 0x2716), (0x271D, 0x271D), (0x2721, 0x2721), (0x2728, 0x2728),
    (0x2733, 0x2734), (0x2744, 0x2744), (0x2747, 0x2747), (0x274C, 0x274C), (0x274E, 0x274E), (0x2753, 0x2755),
    (0x2757, 0x2757), (0x2763, 0x2764), (0x2795, 0x2797), (0x27A1, 0x27A1), (0x27B0, 0x27B0), (0x27BF, 0x27BF),
    (0x2934, 0x2935), (0x2B05, 0x2B07), (0x2B1B, 0x2B1C), (0x2B50, 0x2B50), (0x2B55, 0x2B55), (0x3030, 0x3030),
    (0x303D, 0x303D), (0x3297, 0x3297), (0x3299, 0x3299), (0x1F004, 0x1F004), (0x1F02C, 0x1F02F), (0x1F094, 0x1F09F),
    (0x1F0AF, 0x1F0B0), (0x1F0C0, 0x1F0C0), (0x1F0CF, 0x1F0D0), (0x1F0F6, 0x1F0FF), (0x1F170, 0x1F171),
    (0x1F17E, 0x1F17F), (0x1F18E, 0x1F18E), (0x1F191, 0x1F19A), (0x1F1AE, 0x1F1E5), (0x1F201, 0x1F20F),
    (0x1F21A, 0x1F21A), (0x1F22F, 0x1F22F), (0x1F232, 0x1F23A), (0x1F23C, 0x1F23F), (0x1F249, 0x1F25F),
    (0x1F266, 0x1F321), (0x1F324, 0x1F393), (0x1F396, 0x1F397), (0x1F399, 0x1F39B), (0x1F39E, 0x1F3F0),
    (0x1F3F3, 0x1F3F5), (0x1F3F7, 0x1F3FA), (0x1F400, 0x1F4FD), (0x1F4FF, 0x1F53D), (0x1F549, 0x1F54E),
    (0x1F550, 0x1F567), (0x1F56F, 0x1F570), (0x1F573, 0x1F57A), (0x1F587, 0x1F587), (0x1F58A, 0x1F58D),
    (0x1F590, 0x1F590), (0x1F595, 0x1F596), (0x1F5A4, 0x1F5A5), (0x1F5A8, 0x1F5A8), (0x1F5B1, 0x1F5B2),
    (0x1F5BC, 0x1F5BC), (0x1F5C2, 0x1F5C4), (0x1F5D1, 0x1F5D3), (0x1F5DC, 0x1F5DE), (0x1F5E1, 0x1F5E1),
    (0x1F5E3, 0x1F5E3), (0x1F5E8, 0x1F5E8), (0x1F5EF, 0x1F5EF), (0x1F5F3, 0x1F5F3), (0x1F5FA, 0x1F64F),
    (0x1F680, 0x1F6C5), (0x1F6CB, 0x1F6D2), (0x1F6D5, 0x1F6E5), (0x1F6E9, 0x1F6E9), (0x1F6EB, 0x1F6F0),
    (0x1F6F3, 0x1F6FF), (0x1F7DA, 0x1F7FF), (0x1F80C, 0x1F80F), (0x1F848, 0x1F84F), (0x1F85A, 0x1F85F),
    (0x1F888, 0x1F88F), (0x1F8AE, 0x1F8AF), (0x1F8BC, 0x1F8BF), (0x1F8C2, 0x1F8CF), (0x1F8D9, 0x1F8FF),
    (0x1F90C, 0x1F93A), (0x1F93C, 0x1F945), (0x1F947, 0x1F9FF), (0x1FA58, 0x1FA5F), (0x1FA6E, 0x1FAFF),
    (0x1FC00, 0x1FFFD),
)
# fmt: on
_PICTOGRAPHIC_STARTS = tuple(start for start, _ in _PICTOGRAPHIC)
_REGIONAL_INDICATORS = range(0x1F1E6, 0x1F1FF + 1)
_EMOJI_MODIFIERS = range(0x1F3FB, 0x1F3FF + 1)
_EMOJI_JOINERS = frozenset("\ufe0f\u200d\u20e3")


def _is_pictographic(char: str) -> bool:
    code = ord(char)
    index = bisect_right(_PICTOGRAPHIC_STARTS, code) - 1
    return index >= 0 and code <= _PICTOGRAPHIC[index][1]


def _emoji_length(text: str, index: int) -> int:
    r"""The length of the emoji sequence at ``index``, as the TypeScript's ``EMOJI`` matches it, or 0.

    Emoji and pictographs, with their joiners, modifiers and variation
    selectors: ``(?:\p{Extended_Pictographic}|\p{Regional_Indicator})``
    then any of ``\u{FE0F}``, ``\u{200D}``, ``\u{20E3}``,
    ``\p{Extended_Pictographic}`` and ``\p{Emoji_Modifier}``.
    """

    first = text[index]
    if not (_is_pictographic(first) or ord(first) in _REGIONAL_INDICATORS):
        return 0
    end = index + 1
    while end < len(text) and (
        text[end] in _EMOJI_JOINERS or _is_pictographic(text[end]) or ord(text[end]) in _EMOJI_MODIFIERS
    ):
        end += 1
    return end - index


def _read_at(patterns: tuple[tuple[re.Pattern[str], _Spell], ...], text: str, index: int) -> tuple[int, str] | None:
    """Run ``patterns`` at ``index``; the first that reads its match wins, as its length and words."""

    for pattern, spell in patterns:
        match = pattern.match(text, index)
        if match is None:
            continue
        words = spell(match, text)
        if words is not None:
            return len(match.group(0)), words
    return None


@dataclass(frozen=True, slots=True)
class _Segment:
    """A range of the source text and the words spoken for it; unchanged text is copied as it is."""

    start: int
    end: int
    text: str
    spelled: bool


def _spell_out_english_segments(text: str) -> list[_Segment]:
    """The text as segments: unchanged runs copied as they are, and spelled-out numbers, symbols and abbreviations.

    Dropped emoji and symbols are segments with empty text.
    """

    segments: list[_Segment] = []
    plain_start = 0

    def replace(start: int, end: int, words: str) -> None:
        nonlocal plain_start
        if start > plain_start:
            segments.append(_Segment(plain_start, start, text[plain_start:start], spelled=False))
        # Keep spelled words apart from the letters and digits around them.
        previous = segments[-1] if segments else None
        after_spelled = (
            previous is not None
            and previous.spelled
            and previous.end == start
            and previous.text != ""
            and (_is_letter_or_number(previous.text[-1]) or previous.text[-1] == ".")
        )
        before = " " if words and (_word_unit_at(text, start - 1) or after_spelled) else ""
        after = " " if words and _word_unit_at(text, end) else ""
        segments.append(_Segment(start, end, f"{before}{words}{after}", spelled=True))
        plain_start = end

    i = 0
    while i < len(text):
        char = text[i]
        if char.isascii() and char.isalpha():
            read = _read_at(_ABBREVIATIONS, text, i)
        elif char in _RULE_START:
            read = _read_at(_RULES, text, i)
        else:
            read = None
        if read is not None:
            length, words = read
            replace(i, i + length, words)
            i += length
            continue
        emoji = _emoji_length(text, i)
        if emoji:
            replace(i, i + emoji, "")
            i += emoji
            continue
        if char in _DROPPED_SYMBOLS:
            replace(i, i + 1, "")
            i += 1
            continue
        # The TypeScript steps one UTF-16 code unit here, and Python one code
        # point; no rule, emoji or symbol starts at a pair's second half, so
        # both read the same.
        i += 1
    if len(text) > plain_start:
        segments.append(_Segment(plain_start, len(text), text[plain_start:], spelled=False))
    return segments


_SPACE_RUN = re.compile(r"[ \t]{2,}")
_SPACE_BEFORE_PUNCTUATION = re.compile(r" +([,.!?;:])")


def spell_out_english(text: str) -> str:
    """English text with numbers, symbols and abbreviations spelled out, and emoji dropped.

    The words a voice should say: "$5.99" becomes "five dollars ninety-nine
    cents" and "10/13/2026" becomes "October thirteenth, twenty twenty-six".
    Audio tags are kept as written.
    """

    spoken = "".join(segment.text for segment in _spell_out_english_segments(text))
    return _SPACE_BEFORE_PUNCTUATION.sub(r"\1", _SPACE_RUN.sub(" ", spoken)).strip(_JS_SPACE)


def pocket_speech_text(text: str) -> str:
    """The text Pocket TTS speaks for ``text``, exactly as the browser's ``pocketSpeechText`` gives it.

    Audio tags are left out and the rest is spelled out as English
    (:func:`spell_out_english`). Lip-sync plans Pocket speech from the same text.
    """

    return spell_out_english(strip_audio_tags(text))


class PocketSpeechText:
    """Prepares one reply's speech for Pocket on the owner's audio.cpp server, a segment at a time.

    Each segment becomes :func:`pocket_speech_text`, which is both what Pocket
    speaks and the segment's ``part_text`` for lip-sync. Nothing carries from
    one segment to the next, so the instance keeps no state.
    """

    def prepare(self, text: str) -> str:
        """The Pocket speech text for one segment of the reply."""

        return pocket_speech_text(text)


__all__ = ["PocketSpeechText", "pocket_speech_text", "spell_out_english"]
