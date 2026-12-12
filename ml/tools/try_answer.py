"""Проверка ML-сервиса без Discord и SIGame: wav-файл → распознавание → вердикт.

Пример (сервис должен быть запущен):
    python tools/try_answer.py tests/audio/pushkin_filler.wav --right "Пушкин [Александр Сергеевич]"
    python tools/try_answer.py --text "наверное Лермонтов" --right "Пушкин" --wrong "Лермонтов"
"""

from __future__ import annotations

import argparse
import sys
import wave

import httpx

SAMPLE_RATE = 16000


def read_wav_pcm16_mono_16k(path: str) -> bytes:
    with wave.open(path, "rb") as w:
        if w.getsampwidth() != 2 or w.getnchannels() != 1 or w.getframerate() != SAMPLE_RATE:
            sys.exit(f"{path}: нужен WAV 16 кГц, моно, 16 бит (сейчас {w.getframerate()} Гц, {w.getnchannels()} кан.)")
        return w.readframes(w.getnframes())


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("wav", nargs="?", help="WAV 16 кГц моно 16 бит")
    parser.add_argument("--text", help="Вместо аудио — готовый текст ответа")
    parser.add_argument("--right", action="append", required=True, help="Правильный ответ (можно несколько)")
    parser.add_argument("--wrong", action="append", default=[], help="Неверный ответ из пакета")
    parser.add_argument("--question")
    parser.add_argument("--theme")
    parser.add_argument("--url", default="http://127.0.0.1:8765")
    args = parser.parse_args()

    with httpx.Client(base_url=args.url, timeout=60) as client:
        if args.text is not None:
            answer = args.text
        elif args.wav:
            stt = client.post("/transcribe", content=read_wav_pcm16_mono_16k(args.wav), params={"tag": "try"}).json()
            answer = stt["text"]
            print(f"Распознано за {stt['processing_ms']} мс: «{answer}»")
        else:
            sys.exit("Укажите wav-файл или --text")

        verdict = client.post(
            "/judge",
            json={
                "answer": answer,
                "right": args.right,
                "wrong": args.wrong,
                "question": args.question,
                "theme": args.theme,
                "spoken": args.text is None,
            },
        ).json()
        mark = {"correct": "✅ верно", "incorrect": "❌ неверно", "incomplete": "… не договорил"}[verdict["verdict"]]
        print(f"{mark} — {verdict['reason']} [{verdict['source']}, {verdict['latency_ms']} мс]")


if __name__ == "__main__":
    main()
