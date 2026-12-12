"""Бэкенды судьи с подменённым HTTP: проверяем форму запроса и разбор ответа без сети."""

import asyncio
import json
import sys
from dataclasses import replace
from pathlib import Path

import httpx
import httpx2

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

import anthropic  # noqa: E402

import judge as judge_module  # noqa: E402
from judge import ClaudeBackend, JudgeRequest, OllamaBackend  # noqa: E402

REQ = JudgeRequest(
    answer="лёд зеппелен",
    right=["Led Zeppelin"],
    wrong=["Deep Purple"],
    question="Группа, записавшая Stairway to Heaven",
    theme="Рок",
    spoken=True,
)


def test_missing_ollama_model(monkeypatch):
    monkeypatch.setattr(judge_module, "settings", replace(
        judge_module.settings, judge_backend="ollama"))
    service = judge_module.Judge()
    service.backend._client = httpx.AsyncClient(
        base_url="http://ollama.test",
        transport=httpx.MockTransport(lambda _: httpx.Response(404, json={"error": "missing model"})),
    )
    assert asyncio.run(service.warmup()) is False


def test_ollama_backend():
    captured = {}

    def handler(request: httpx.Request) -> httpx.Response:
        captured["url"] = str(request.url)
        captured["body"] = json.loads(request.content)
        verdict = {"verdict": "correct", "heard_answer": "Лед Зеппелин", "matched": "Led Zeppelin", "reason": "транслит"}
        return httpx.Response(200, json={"message": {"role": "assistant", "content": json.dumps(verdict, ensure_ascii=False)}})

    backend = OllamaBackend()
    backend._client = httpx.AsyncClient(base_url="http://ollama.test", transport=httpx.MockTransport(handler))
    verdict = asyncio.run(backend.judge(REQ))

    assert captured["url"].endswith("/api/chat")
    body = captured["body"]
    assert body["format"]["required"] == ["verdict", "heard_answer", "matched", "reason"]
    assert body["think"] is False and body["stream"] is False
    user = body["messages"][1]["content"]
    assert "«Led Zeppelin»" in user and "«Deep Purple»" in user and "распознанная речь" in user
    assert verdict.verdict == "correct" and verdict.source == "ollama"


def _claude_backend(handler) -> ClaudeBackend:
    backend = ClaudeBackend.__new__(ClaudeBackend)
    backend._client = anthropic.AsyncAnthropic(
        api_key="test-key",
        http_client=httpx2.AsyncClient(transport=httpx2.MockTransport(handler)),
        max_retries=0,
    )
    return backend


def _message(text: str, stop_reason: str = "end_turn") -> dict:
    return {
        "id": "msg_test",
        "type": "message",
        "role": "assistant",
        "model": "claude-opus-5",
        "content": [{"type": "text", "text": text}],
        "stop_reason": stop_reason,
        "stop_sequence": None,
        "usage": {"input_tokens": 10, "output_tokens": 10},
    }


def test_claude_backend_request_shape():
    captured = {}

    def handler(request: httpx2.Request) -> httpx2.Response:
        captured["headers"] = dict(request.headers)
        captured["body"] = json.loads(request.content)
        verdict = {"verdict": "incorrect", "heard_answer": "Дип Пёрпл", "matched": None, "reason": "неверный ответ"}
        return httpx2.Response(200, json=_message(json.dumps(verdict, ensure_ascii=False)))

    verdict = asyncio.run(_claude_backend(handler).judge(REQ))

    body = captured["body"]
    assert body["model"] == judge_module.settings.claude_model
    assert body["output_config"]["format"]["type"] == "json_schema"
    if body["model"] in ("claude-opus-5", "claude-fable-5-1"):
        assert body["fallbacks"] == "default"
        assert "server-side-fallback-2026-07-01" in captured["headers"].get("anthropic-beta", "")
    assert verdict.verdict == "incorrect" and verdict.source == "claude"


def test_claude_refusal_raises():
    def handler(request: httpx2.Request) -> httpx2.Response:
        return httpx2.Response(200, json=_message("", stop_reason="refusal"))

    try:
        asyncio.run(_claude_backend(handler).judge(REQ))
    except RuntimeError as e:
        assert "refused" in str(e)
    else:
        raise AssertionError("ожидали исключение при отказе")


def test_incomplete_downgraded_when_not_allowed():
    def handler(request: httpx.Request) -> httpx.Response:
        verdict = {"verdict": "incomplete", "heard_answer": "", "matched": None, "reason": "нет ответа"}
        return httpx.Response(200, json={"message": {"content": json.dumps(verdict)}})

    backend = OllamaBackend()
    backend._client = httpx.AsyncClient(base_url="http://ollama.test", transport=httpx.MockTransport(handler))
    assert asyncio.run(backend.judge(REQ)).verdict == "incorrect"
