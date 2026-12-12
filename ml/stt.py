"""Распознавание речи через faster-whisper (CTranslate2) на видеокарте."""

from __future__ import annotations

import logging
import os
import sys
import threading
import time
from dataclasses import dataclass
from pathlib import Path

import numpy as np

from config import settings
from normalize import is_hallucination

log = logging.getLogger("stt")

SAMPLE_RATE = 16000


def _add_cuda_dll_dirs() -> None:
    """На Windows CTranslate2 ищет cuBLAS/cuDNN в PATH; берём их из pip-пакетов nvidia-*."""
    if sys.platform != "win32":
        return
    import importlib.util

    for package in ("nvidia.cublas", "nvidia.cudnn", "nvidia.cuda_runtime", "nvidia.cuda_nvrtc"):
        try:
            spec = importlib.util.find_spec(package)
        except ModuleNotFoundError:
            continue
        if spec is None or not spec.submodule_search_locations:
            continue
        bin_dir = Path(list(spec.submodule_search_locations)[0]) / "bin"
        if bin_dir.is_dir():
            os.add_dll_directory(str(bin_dir))
            os.environ["PATH"] = str(bin_dir) + os.pathsep + os.environ.get("PATH", "")


_add_cuda_dll_dirs()

from faster_whisper import WhisperModel  # noqa: E402 — после настройки путей к DLL


@dataclass
class Transcript:
    text: str
    audio_sec: float
    processing_ms: int
    device: str


class SpeechRecognizer:
    def __init__(self) -> None:
        self._lock = threading.Lock()
        self.device, self.model = self._load()

    def _load(self) -> tuple[str, WhisperModel]:
        devices = ["cuda", "cpu"] if settings.whisper_device == "auto" else [settings.whisper_device]
        last_error: Exception | None = None
        for device in devices:
            compute_type = settings.whisper_compute_type
            if compute_type == "auto":
                compute_type = "float16" if device == "cuda" else "int8"
            try:
                started = time.perf_counter()
                model = WhisperModel(settings.whisper_model, device=device, compute_type=compute_type)
                # Прогрев: первый вызов на GPU заметно медленнее последующих.
                list(model.transcribe(np.zeros(SAMPLE_RATE, dtype=np.float32), language=settings.whisper_language)[0])
                log.info(
                    "Whisper %s загружен на %s (%s) за %.1f с",
                    settings.whisper_model, device, compute_type, time.perf_counter() - started,
                )
                return device, model
            except Exception as e:  # noqa: BLE001 — пробуем следующее устройство
                last_error = e
                log.warning("Не удалось запустить Whisper на %s: %s", device, e)
        raise RuntimeError(f"Whisper не запустился: {last_error}")

    def transcribe(self, pcm16: bytes, prompt: str | None = None) -> Transcript:
        """pcm16 — сырое аудио: 16 кГц, моно, signed 16-bit little-endian."""
        audio = np.frombuffer(pcm16, dtype="<i2").astype(np.float32) / 32768.0
        duration = len(audio) / SAMPLE_RATE
        # У коротких ответов первая согласная бывает у самой границы пакета.
        # Добавляем тишину в памяти, без ожидания и без подсказки темы.
        if 0 < duration <= 1.2 and np.any(audio):
            audio = np.pad(audio, SAMPLE_RATE // 5)
            prompt = None
        started = time.perf_counter()
        with self._lock:
            segments, _info = self.model.transcribe(
                audio,
                language=settings.whisper_language,
                beam_size=settings.whisper_beam_size,
                vad_filter=True,
                vad_parameters={"min_silence_duration_ms": 400, "speech_pad_ms": 300},
                condition_on_previous_text=False,
                initial_prompt=prompt,
                without_timestamps=True,
            )
            parts = []
            for seg in segments:
                if seg.no_speech_prob > 0.85 or (seg.no_speech_prob > 0.6 and seg.avg_logprob < -1.0):
                    continue
                if is_hallucination(seg.text):
                    continue
                parts.append(seg.text.strip())
        return Transcript(
            text=" ".join(p for p in parts if p).strip(),
            audio_sec=round(duration, 2),
            processing_ms=int((time.perf_counter() - started) * 1000),
            device=self.device,
        )
