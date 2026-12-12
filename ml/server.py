"""HTTP-сервис распознавания и судейства. Бот обращается к нему по localhost.

Запуск: python server.py
"""

from __future__ import annotations

import json
import logging
import os
import sys
import threading
import httpx
import time
import wave
from contextlib import asynccontextmanager
from dataclasses import asdict
from datetime import datetime
from pathlib import Path

import uvicorn
from fastapi import FastAPI, HTTPException, Request
from fastapi.concurrency import run_in_threadpool
from pydantic import BaseModel, Field

from config import settings
from judge import Judge, JudgeRequest
from stt import SAMPLE_RATE, SpeechRecognizer

logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s: %(message)s")
log = logging.getLogger("ml")

MAX_AUDIO_BYTES = SAMPLE_RATE * 2 * 60  # не больше минуты


class JudgeBody(BaseModel):
    answer: str
    right: list[str] = Field(min_length=1)
    wrong: list[str] = []
    question: str | None = None
    theme: str | None = None
    spoken: bool = True
    allow_incomplete: bool = False


state: dict = {}


@asynccontextmanager
async def lifespan(_app: FastAPI):
    settings.log_dir.mkdir(parents=True, exist_ok=True)
    state["stt"] = await run_in_threadpool(SpeechRecognizer)
    state["judge"] = Judge()
    state["warmup_ok"] = await state["judge"].warmup()
    log.info("Судья: %s. Сервис готов на http://%s:%d", settings.judge_backend, settings.host, settings.port)
    try:
        yield
    finally:
        if os.getenv("ML_WORKER_ID") and settings.judge_backend == "ollama":
            async with httpx.AsyncClient(timeout=30, trust_env=False) as client:
                response = await client.post(
                    settings.ollama_url.rstrip("/") + "/api/generate",
                    json={"model": settings.ollama_model, "keep_alive": 0, "stream": False},
                )
                response.raise_for_status()
                log.info("Ollama приняла запрос на выгрузку %s", settings.ollama_model)


app = FastAPI(title="NeuroVeduschiy ML", lifespan=lifespan)


def _save_wav(pcm16: bytes, tag: str) -> Path:
    audio_dir = settings.log_dir / "audio"
    audio_dir.mkdir(parents=True, exist_ok=True)
    safe_tag = "".join(c for c in tag if c.isalnum() or c in "-_")[:40]
    path = audio_dir / f"{datetime.now():%Y%m%d_%H%M%S_%f}_{safe_tag}.wav"
    with wave.open(str(path), "wb") as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(SAMPLE_RATE)
        w.writeframes(pcm16)
    return path


def _append_log(record: dict) -> None:
    with open(settings.log_dir / "judgments.jsonl", "a", encoding="utf-8") as f:
        f.write(json.dumps(record, ensure_ascii=False) + "\n")


@app.get("/health")
async def health() -> dict:
    stt: SpeechRecognizer = state["stt"]
    return {
        "status": "ok",
        "worker_id": os.getenv("ML_WORKER_ID"),
        "whisper_model": settings.whisper_model,
        "device": stt.device,
        "judge_backend": settings.judge_backend,
        "judge_model": {"ollama": settings.ollama_model, "claude": settings.claude_model}.get(settings.judge_backend),
        "judge_warmup_ok": state["warmup_ok"],
    }


@app.post("/transcribe")
async def transcribe(request: Request, prompt: str | None = None, tag: str = "answer") -> dict:
    pcm16 = await request.body()
    if len(pcm16) % 2 or len(pcm16) > MAX_AUDIO_BYTES:
        raise HTTPException(400, "ожидается PCM s16le 16 кГц моно, не длиннее минуты")
    if not pcm16:
        return {"text": "", "audio_sec": 0, "processing_ms": 0}

    stt: SpeechRecognizer = state["stt"]
    result = await run_in_threadpool(stt.transcribe, pcm16, prompt)
    saved = _save_wav(pcm16, tag) if settings.save_audio else None
    log.info("STT [%s] %.1f с аудио → «%s» (%d мс)", tag, result.audio_sec, result.text, result.processing_ms)
    return {**asdict(result), "saved": str(saved) if saved else None}


@app.post("/judge")
async def judge(body: JudgeBody) -> dict:
    j: Judge = state["judge"]
    verdict = await j.judge(JudgeRequest(**body.model_dump()))
    log.info(
        "Судья [%s] «%s» vs %s → %s (%s, %d мс)",
        verdict.source, body.answer, body.right, verdict.verdict, verdict.reason, verdict.latency_ms,
    )
    _append_log({"time": time.time(), "request": body.model_dump(), "verdict": verdict.to_dict()})
    return verdict.to_dict()


if __name__ == "__main__":
    server = uvicorn.Server(uvicorn.Config(app, host=settings.host, port=settings.port, log_level="warning"))
    if "--managed" in sys.argv:
        def watch_parent():
            os.read(0, 1)
            server.should_exit = True

        threading.Thread(target=watch_parent, daemon=True).start()
    server.run()
