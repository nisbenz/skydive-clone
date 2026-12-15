#!/usr/bin/env python3
"""
Skyline Ultra-Low-Latency Warm Local Voice Daemon (faster-whisper INT8).
Reads newline-delimited JSON requests on stdin:
  {"id": 1, "pcm16_b64": "...", "sample_rate": 16000, "language": "en"}
Writes newline-delimited JSON responses on stdout:
  {"id": 1, "text": "scroll down", "latency_ms": 95}

Audio stays strictly in memory (never written to disk).
"""

import base64
import json
import os
import sys
import time
import numpy as np
from faster_whisper import WhisperModel


def emit(obj: dict) -> None:
    sys.stdout.write(json.dumps(obj, ensure_ascii=False) + "\n")
    sys.stdout.flush()


def load_fast_model(model_name: str, threads: int) -> WhisperModel:
    # Try instant offline local cache first (~120ms, zero HF Hub network check)
    try:
        return WhisperModel(
            model_name,
            device="cpu",
            compute_type="int8",
            cpu_threads=threads,
            num_workers=1,
            local_files_only=True,
        )
    except Exception:
        return WhisperModel(
            model_name,
            device="cpu",
            compute_type="int8",
            cpu_threads=threads,
            num_workers=1,
        )


def main() -> None:
    model_name = os.environ.get("SKYLINE_WHISPER_MODEL", "tiny.en")
    if len(sys.argv) > 2 and sys.argv[1] == "--model":
        model_name = sys.argv[2]

    # Cap at 6 threads (matches P-cores & avoids E-core/HT GEMM contention)
    threads = int(os.environ.get("SKYLINE_WHISPER_THREADS", str(min(6, os.cpu_count() or 4))))

    t0 = time.perf_counter()
    emit({"event": "loading", "model": model_name})
    model = load_fast_model(model_name, threads)

    # Warm up CTranslate2 kernels with 0.25s of silence so the very first real utterance is instant
    warmup = np.zeros(4000, dtype=np.float32)
    segs, _ = model.transcribe(
        warmup,
        language="en" if model_name.endswith(".en") else None,
        beam_size=1,
        best_of=1,
        temperature=0.0,
        vad_filter=False,
        without_timestamps=True,
        condition_on_previous_text=False,
    )
    for _ in segs:
        pass

    load_ms = round((time.perf_counter() - t0) * 1000)
    emit({"event": "ready", "model": model_name, "load_ms": load_ms, "threads": threads})

    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        req_id = None
        try:
            req = json.loads(line)
            req_id = req.get("id")
            if req.get("cmd") == "ping":
                emit({"id": req_id, "ok": True})
                continue

            pcm_bytes = base64.b64decode(req["pcm16_b64"])
            if len(pcm_bytes) < 3200:  # < 100ms
                emit({"id": req_id, "text": "", "latency_ms": 0})
                continue

            audio = np.frombuffer(pcm_bytes, dtype=np.int16).astype(np.float32) / 32768.0
            lang = req.get("language") or "en"
            if "-" in lang:
                lang = lang.split("-")[0]

            start = time.perf_counter()
            segments, _info = model.transcribe(
                audio,
                language="en" if model_name.endswith(".en") else lang,
                beam_size=1,
                best_of=1,
                temperature=0.0,
                vad_filter=False,
                without_timestamps=True,
                condition_on_previous_text=False,
                no_speech_threshold=0.55,
            )
            text = " ".join(seg.text.strip() for seg in segments).strip()
            # Filter out common Whisper silence hallucinations
            lowered = text.lower().strip(" .,!?")
            if lowered in ("thank you", "thanks for watching", "you", "bye", "okay", ""):
                if len(pcm_bytes) < 20000:
                    text = ""

            latency_ms = round((time.perf_counter() - start) * 1000)
            emit({"id": req_id, "text": text, "latency_ms": latency_ms})
        except Exception as exc:
            emit({"id": req_id, "error": str(exc)})


if __name__ == "__main__":
    main()
