"""Нормализация текста и быстрая проверка ответа без нейросети.

Быстрая проверка умеет только уверенно сказать «верно» (ответ совпал с эталоном)
или «неверно» (ответ совпал с одним из неверных ответов из пакета). Всё
остальное решает нейросеть.
"""

from __future__ import annotations

import re
from dataclasses import dataclass

from rapidfuzz.distance import Levenshtein

# Слова-паразиты и обрамление ответа. Удаляются симметрично и из ответа игрока,
# и из эталона, поэтому ответ вида «Что? Где? Когда?» тоже сравнится корректно.
FILLER_WORDS = frozenset(
    """
    э ээ эээ ээээ е ее еее ееее эм хм м мм ммм мммм а аа ааа ну но вот так это эт значит короче типа
    наверное наверно может быть мне кажется думаю я мой ответ скорее всего
    пожалуй вроде бы да ой блин кто такой такая такие что такое
    сейчас щас секунду секундочку подождите погодите
    """.split()
)

_BRACKETS_RE = re.compile(r"[\[(]([^\])]*)[\])]")
_NON_WORD_RE = re.compile(r"[^\w]+", re.UNICODE)


def normalize(text: str) -> str:
    """Нижний регистр, ё→е, без пунктуации, схлопнутые пробелы."""
    text = text.lower().replace("ё", "е")
    text = _NON_WORD_RE.sub(" ", text)
    return " ".join(text.split())


def strip_fillers(normalized: str) -> str:
    words = [w for w in normalized.split() if w not in FILLER_WORDS]
    return " ".join(words)


def answer_variants(answer: str) -> list[str]:
    """Варианты эталонного ответа: части в [скобках] и (скобках) необязательны.

    «Пушкин [Александр Сергеевич]» → «пушкин александр сергеевич», «пушкин».
    «Москва / Moscow» → оба варианта.
    """
    variants: list[str] = []
    for part in re.split(r"\s+/\s+", answer):
        full = normalize(_BRACKETS_RE.sub(r" \1 ", part))
        short = normalize(_BRACKETS_RE.sub(" ", part))
        for v in (full, short):
            if v and v not in variants:
                variants.append(v)
    return variants


@dataclass(frozen=True)
class RuleResult:
    verdict: str  # correct | incorrect
    matched: str
    reason: str


def _similar(a: str, b: str) -> bool:
    """Совпадение с поправкой на опечатки распознавания: 1 правка для 5–8 букв, 2 — для длинных.

    Короткие слова только точно: «Ирак» ≠ «Иран», «Марс» ≠ «Барс».
    """
    if a == b:
        return True
    shortest = min(len(a), len(b))
    if shortest < 5:
        return False
    allowed = 1 if shortest < 9 else 2
    return Levenshtein.distance(a, b, score_cutoff=allowed) <= allowed


def rule_check(transcript: str, right: list[str], wrong: list[str]) -> RuleResult | None:
    said = strip_fillers(normalize(transcript))
    if not said:
        return None

    for answer in wrong:
        for variant in answer_variants(answer):
            if said == (strip_fillers(variant) or variant):
                return RuleResult("incorrect", answer, "совпадает с неверным ответом из пакета")

    for answer in right:
        for variant in answer_variants(answer):
            if _similar(said, strip_fillers(variant) or variant):
                return RuleResult("correct", answer, "совпадает с эталоном")

    return None


# Типичные «галлюцинации» Whisper на тишине и шуме (русские субтитры из обучающих данных).
_HALLUCINATIONS = [
    "продолжение следует",
    "субтитры сделал",
    "субтитры создавал",
    "субтитры подогнал",
    "редактор субтитров",
    "корректор",
    "спасибо за просмотр",
    "благодарю за просмотр",
    "подписывайтесь на канал",
    "ставьте лайки",
    "dimatorzok",
    "игорь негода",
    "а семкин",
]


def is_hallucination(text: str) -> bool:
    norm = normalize(text)
    return any(h in norm for h in _HALLUCINATIONS)
