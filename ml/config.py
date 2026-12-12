"""Настройки ML-сервиса. Читаются из переменных окружения и файла .env в корне проекта."""

from __future__ import annotations

import os
from dataclasses import dataclass
from pathlib import Path

from dotenv import load_dotenv

ROOT_DIR = Path(__file__).resolve().parent.parent
load_dotenv(ROOT_DIR / ".env")


def _env(name: str, default: str) -> str:
    value = os.environ.get(name, "").strip()
    return value or default


def _env_bool(name: str, default: bool) -> bool:
    value = os.environ.get(name, "").strip().lower()
    if not value:
        return default
    return value in ("1", "true", "yes", "on", "да")


@dataclass(frozen=True)
class Settings:
    host: str = _env("ML_HOST", "127.0.0.1")
    port: int = int(_env("ML_PORT", "8765"))

    # Распознавание речи (faster-whisper)
    whisper_model: str = _env("WHISPER_MODEL", "large-v3-turbo")
    whisper_device: str = _env("WHISPER_DEVICE", "auto")  # auto | cuda | cpu
    whisper_compute_type: str = _env("WHISPER_COMPUTE_TYPE", "auto")  # auto | float16 | int8_float16 | int8
    whisper_language: str = _env("WHISPER_LANGUAGE", "ru")
    whisper_beam_size: int = int(_env("WHISPER_BEAM_SIZE", "5"))

    # Судья: ollama | claude | rules
    judge_backend: str = _env("JUDGE_BACKEND", "ollama").lower()
    ollama_url: str = _env("OLLAMA_URL", "http://127.0.0.1:11434")
    ollama_model: str = _env("OLLAMA_MODEL", "qwen3:8b")
    claude_model: str = _env("CLAUDE_MODEL", "claude-opus-5")
    claude_effort: str = _env("CLAUDE_EFFORT", "low")
    judge_timeout_sec: float = float(_env("JUDGE_TIMEOUT_SEC", "20"))

    # Файл с правилами судейства (можно править без изменения кода)
    judge_rules_path: Path = Path(_env("JUDGE_RULES_PATH", str(Path(__file__).parent / "prompts" / "judge_rules.md")))

    log_dir: Path = Path(_env("LOG_DIR", str(ROOT_DIR / "logs")))
    save_audio: bool = _env_bool("SAVE_AUDIO", False)


settings = Settings()
