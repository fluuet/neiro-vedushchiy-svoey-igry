"""Локальная проверка ведущего без учётных записей и внешнего судьи."""
import argparse
import os
import httpx
import socket
import subprocess
import tempfile
import threading
import time
from pathlib import Path

import uvicorn
from tools.try_answer import read_wav_pcm16_mono_16k


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--ollama", action="store_true", help="Проверить локальную Qwen вместе с Whisper")
    args = parser.parse_args()
    ml = Path(__file__).resolve().parent
    with tempfile.TemporaryDirectory() as folder, socket.socket() as sock:
        os.environ.update(JUDGE_BACKEND="ollama" if args.ollama else "rules", LOG_DIR=folder, SAVE_AUDIO="false",
                          ANNOUNCE_IN_GAME_CHAT="true", HF_HUB_OFFLINE="1")
        from server import app

        for name in ("pushkin_filler", "lermontov_maybe"):
            pcm = read_wav_pcm16_mono_16k(str(ml / "tests/audio" / f"{name}.wav"))
            Path(folder, name).write_bytes(pcm)
        sock.bind(("127.0.0.1", 0))
        url = f"http://127.0.0.1:{sock.getsockname()[1]}"
        server = uvicorn.Server(uvicorn.Config(app, log_level="warning"))
        thread = threading.Thread(target=server.run, kwargs={"sockets": [sock]}, daemon=True)
        thread.start()
        try:
            deadline = time.monotonic() + 120
            while not server.started:
                if not thread.is_alive() or time.monotonic() > deadline:
                    raise RuntimeError("Не удалось запустить Whisper. Проверьте локальный кэш модели.")
                time.sleep(0.1)
            subprocess.run(["node", "--import", "tsx", "test/check-game.ts", url, folder],
                           cwd=ml.parent / "bot", check=True, timeout=90)
            if args.ollama:
                check_ollama(url, ml)
        finally:
            server.should_exit = True
            thread.join(timeout=5)


def check_ollama(url, ml):
    with httpx.Client(base_url=url, timeout=60, trust_env=False) as client:
        pcm = read_wav_pcm16_mono_16k(str(ml / "tests/audio/zeppelin.wav"))
        heard = client.post("/transcribe", content=pcm).raise_for_status().json()["text"]
        failed = []
        for answer, right, expected in [
            (heard, "Led Zeppelin", "correct"),
            ("Бегемот", "Гиппопотам", "correct"),
            ("Пушкин или Лермонтов", "Пушкин", "incorrect"),
            ("Лермонтов, ой, нет, Пушкин", "Пушкин", "correct"),
            ("Венера", "Марс", "incorrect"),
        ]:
            result = client.post("/judge", json={"answer": answer, "right": [right],
                                                  "spoken": True}).raise_for_status().json()
            print(answer, result["source"], result["verdict"], result["latency_ms"], "мс")
            if result["source"] != "ollama" or result["verdict"] != expected:
                failed.append((answer, result))
        if failed:
            raise RuntimeError(f"Ошибки судейства: {failed}")


if __name__ == "__main__":
    main()
