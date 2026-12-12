"""Судья: решает, засчитывается ли ответ игрока.

Сначала быстрая проверка по тексту (normalize.rule_check), затем нейросеть.
Бэкенды: Ollama (локально) и Claude API. Выбор — JUDGE_BACKEND в .env.
"""

from __future__ import annotations

import json
import logging
import time
from dataclasses import asdict, dataclass, field
from typing import Literal, Protocol

import anthropic
import httpx

from config import settings
from normalize import answer_variants, normalize, rule_check, strip_fillers

log = logging.getLogger("judge")

VerdictType = Literal["correct", "incorrect", "incomplete"]


@dataclass
class JudgeRequest:
    answer: str
    right: list[str]
    wrong: list[str] = field(default_factory=list)
    question: str | None = None
    theme: str | None = None
    spoken: bool = True
    allow_incomplete: bool = False


@dataclass
class Verdict:
    verdict: VerdictType
    heard_answer: str
    matched: str | None
    reason: str
    source: str  # rules | ollama | claude | fallback
    latency_ms: int = 0

    def to_dict(self) -> dict:
        return asdict(self)


VERDICT_SCHEMA = {
    "type": "object",
    "properties": {
        "heard_answer": {"type": "string", "description": "Ответ игрока без слов-паразитов"},
        "reason": {"type": "string", "description": "Короткое объяснение на русском, до 15 слов"},
        "verdict": {"type": "string", "enum": ["correct", "incorrect", "incomplete"]},
        "matched": {"type": ["string", "null"], "description": "Правильный ответ, с которым совпало, или null"},
    },
    "required": ["verdict", "heard_answer", "matched", "reason"],
    "additionalProperties": False,
}


def _system_prompt() -> str:
    rules = settings.judge_rules_path.read_text(encoding="utf-8").strip()
    return (
        f"{rules}\n\n"
        "Ответь строго JSON-объектом с полями verdict (correct | incorrect | incomplete), "
        "heard_answer, matched, reason."
    )


def _user_prompt(req: JudgeRequest) -> str:
    lines: list[str] = []
    if req.theme:
        lines.append(f"Тема: {req.theme}")
    if req.question:
        lines.append(f"Вопрос: {req.question}")
    lines.append("Правильные ответы: " + "; ".join(f"«{a}»" for a in req.right))
    if req.wrong:
        lines.append("Неверные ответы (не засчитывать): " + "; ".join(f"«{a}»" for a in req.wrong))
    kind = "Устный ответ игрока (распознанная речь)" if req.spoken else "Письменный ответ игрока"
    lines.append(f"{kind}: «{req.answer}»")
    lines.append("Дослушивание разрешено: " + ("да" if req.allow_incomplete else "нет"))
    return "\n".join(lines)


def _parse_verdict(raw: dict, req: JudgeRequest, source: str) -> Verdict:
    verdict = raw.get("verdict")
    if verdict not in ("correct", "incorrect", "incomplete"):
        raise ValueError(f"bad verdict: {raw!r}")
    if verdict == "incomplete" and not req.allow_incomplete:
        verdict = "incorrect"
    return Verdict(
        verdict=verdict,
        heard_answer=str(raw.get("heard_answer") or req.answer),
        matched=raw.get("matched") if verdict == "correct" and raw.get("matched") in req.right else None,
        reason=str(raw.get("reason") or ""),
        source=source,
    )


class LlmBackend(Protocol):
    name: str

    async def judge(self, req: JudgeRequest) -> Verdict: ...


class OllamaBackend:
    name = "ollama"

    def __init__(self) -> None:
        self._client = httpx.AsyncClient(base_url=settings.ollama_url, timeout=settings.judge_timeout_sec)

    async def judge(self, req: JudgeRequest) -> Verdict:
        response = await self._client.post(
            "/api/chat",
            json={
                "model": settings.ollama_model,
                "stream": False,
                "think": False,
                "format": VERDICT_SCHEMA,
                "options": {"temperature": 0, "num_predict": 256},
                "keep_alive": "2h",
                "messages": [
                    {"role": "system", "content": _system_prompt()},
                    {"role": "user", "content": _user_prompt(req)},
                ],
            },
        )
        response.raise_for_status()
        content = response.json()["message"]["content"]
        return _parse_verdict(json.loads(content), req, self.name)

    async def warmup(self) -> None:
        # Первая генерация на CUDA может занять дольше игрового таймера.
        sample = JudgeRequest(answer="Тест", right=["Тест"])
        response = await self._client.post(
            "/api/chat", timeout=max(90, settings.judge_timeout_sec),
            json={"model": settings.ollama_model, "stream": False, "keep_alive": "2h",
                  "think": False, "format": VERDICT_SCHEMA, "options": {"num_predict": 1},
                  "messages": [{"role": "system", "content": _system_prompt()},
                               {"role": "user", "content": _user_prompt(sample)}]},
        )
        response.raise_for_status()


# Модели, для которых включаем серверный фолбэк при отказе (fallbacks: "default").
_FALLBACK_MODELS = {"claude-opus-5", "claude-fable-5-1"}


class ClaudeBackend:
    name = "claude"

    def __init__(self) -> None:
        self._client = anthropic.AsyncAnthropic(timeout=settings.judge_timeout_sec, max_retries=1)

    async def judge(self, req: JudgeRequest) -> Verdict:
        model = settings.claude_model
        output_config: dict = {"format": {"type": "json_schema", "schema": VERDICT_SCHEMA}}
        if not model.startswith("claude-haiku"):
            output_config["effort"] = settings.claude_effort

        params: dict = {
            "model": model,
            "max_tokens": 2048,
            "system": _system_prompt(),
            "messages": [{"role": "user", "content": _user_prompt(req)}],
            "output_config": output_config,
        }

        if model in _FALLBACK_MODELS:
            response = await self._client.beta.messages.create(
                **params, betas=["server-side-fallback-2026-07-01"], fallbacks="default"
            )
        else:
            response = await self._client.messages.create(**params)

        if response.stop_reason == "refusal":
            raise RuntimeError(f"Claude refused: {getattr(response, 'stop_details', None)}")

        text = next(b.text for b in response.content if b.type == "text")
        return _parse_verdict(json.loads(text), req, self.name)

    async def warmup(self) -> None:
        return None


def _fallback_verdict(req: JudgeRequest, error: str) -> Verdict:
    """Нейросеть недоступна: грубая эвристика по словам, чтобы игра не зависла."""
    said_words = strip_fillers(normalize(req.answer)).split()
    if "или" in said_words:
        return Verdict("incorrect", req.answer, None, f"несколько вариантов (нейросеть недоступна: {error})", "fallback")
    said = set(said_words)
    for answer in req.right:
        variants = answer_variants(answer)
        if not variants:
            continue
        # Последнее значимое слово ответа без необязательных уточнений (обычно фамилия).
        key_words = [w for w in variants[-1].split() if len(w) > 3]
        if key_words and all(w in said for w in key_words[-1:]):
            return Verdict("correct", req.answer, answer, f"эвристика (нейросеть недоступна: {error})", "fallback")
    return Verdict("incorrect", req.answer, None, f"эвристика (нейросеть недоступна: {error})", "fallback")


class Judge:
    def __init__(self) -> None:
        self.backend: LlmBackend | None
        if settings.judge_backend == "ollama":
            self.backend = OllamaBackend()
        elif settings.judge_backend == "claude":
            self.backend = ClaudeBackend()
        elif settings.judge_backend == "rules":
            self.backend = None
        else:
            raise ValueError(f"Неизвестный JUDGE_BACKEND={settings.judge_backend!r} (ollama | claude | rules)")

    async def warmup(self) -> bool:
        if self.backend is not None:
            try:
                await self.backend.warmup()  # type: ignore[attr-defined]
            except Exception as e:  # noqa: BLE001 — прогрев не должен ронять сервис
                log.warning("Не удалось прогреть судью %s: %s", self.backend.name, e)
                return False
        return True

    async def judge(self, req: JudgeRequest) -> Verdict:
        started = time.perf_counter()
        verdict = await self._judge(req)
        verdict.latency_ms = int((time.perf_counter() - started) * 1000)
        return verdict

    async def _judge(self, req: JudgeRequest) -> Verdict:
        if not strip_fillers(normalize(req.answer)):
            verdict: VerdictType = "incomplete" if req.allow_incomplete else "incorrect"
            return Verdict(verdict, "", None, "ответа не прозвучало", "rules")

        rule = rule_check(req.answer, req.right, req.wrong)
        if rule is not None:
            return Verdict(rule.verdict, req.answer, rule.matched, rule.reason, "rules")

        if self.backend is None:
            return _fallback_verdict(req, "JUDGE_BACKEND=rules")

        try:
            return await self.backend.judge(req)
        except Exception as e:  # noqa: BLE001 — любая ошибка сети/модели → эвристика
            log.exception("Судья %s упал", self.backend.name)
            return _fallback_verdict(req, f"{type(e).__name__}")
