import asyncio
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from judge import Judge, JudgeRequest  # noqa: E402
from normalize import answer_variants, is_hallucination, normalize, rule_check  # noqa: E402


def test_normalize():
    assert normalize("  Ёлка, ЁЖ!  ") == "елка еж"


def test_answer_variants_brackets_and_slash():
    assert answer_variants("Пушкин [Александр Сергеевич]") == ["пушкин александр сергеевич", "пушкин"]
    assert answer_variants("Москва / Moscow") == ["москва", "moscow"]
    assert answer_variants("AC/DC") == ["ac dc"]


def test_rule_exact_with_fillers():
    r = rule_check("Эээ, ну, это Пушкин", ["Пушкин [Александр Сергеевич]"], [])
    assert r is not None and r.verdict == "correct"


def test_rule_fuzzy_stt_typo():
    r = rule_check("Лермантов", ["Лермонтов"], [])
    assert r is not None and r.verdict == "correct"


def test_rule_wrong_answer_from_package():
    r = rule_check("Лермонтов", ["Пушкин"], ["Лермонтов"])
    assert r is not None and r.verdict == "incorrect"


def test_rule_leaves_hard_cases_to_llm():
    # Несколько вариантов, отрицание, частичный ответ — только нейросеть.
    assert rule_check("Пушкин или Лермонтов", ["Пушкин"], []) is None
    assert rule_check("не Пушкин", ["Пушкин"], []) is None
    assert rule_check("Александр", ["Пушкин [Александр Сергеевич]"], []) is None


def test_similar_but_different_answers_go_to_llm():
    assert rule_check("кот", ["кит"], []) is None
    assert rule_check("Ирак", ["Иран"], []) is None
    assert rule_check("Австрия", ["Австралия"], []) is None
    assert rule_check("Словакия", ["Словения"], []) is None


def test_hallucination_filter():
    assert is_hallucination("Продолжение следует...")
    assert is_hallucination("Субтитры сделал DimaTorzok")
    assert not is_hallucination("Пушкин")


def test_judge_without_llm():
    j = Judge.__new__(Judge)
    j.backend = None  # как при JUDGE_BACKEND=rules

    async def run(answer, allow_incomplete=False):
        return await j.judge(JudgeRequest(answer=answer, right=["Александр Сергеевич Пушкин"], allow_incomplete=allow_incomplete))

    assert asyncio.run(run("пушкин")).verdict == "correct"  # эвристика по фамилии
    assert asyncio.run(run("гоголь")).verdict == "incorrect"
    assert asyncio.run(run("эээ", allow_incomplete=True)).verdict == "incomplete"
    assert asyncio.run(run("эээ")).verdict == "incorrect"
