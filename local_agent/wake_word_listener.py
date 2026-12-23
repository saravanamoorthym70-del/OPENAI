#!/usr/bin/env python3
"""Local offline wake-word ("Hey Ultron") listener using PipeWire PCM + optional openWakeWord.

Security & safety guarantees:
- CPU-only, non-blocking daemon thread with clean start()/stop() shutdown.
- Optional openwakeword import: degrades gracefully to standby (available: false) if missing.
- Reads 16 kHz mono s16le PCM via pw-record with shell=False only while active.
- Auto-pauses when Ultron TTS is speaking or session_locked is True (never self-triggers).
- Configurable confidence threshold (default 0.5) and 2-second cooldown deduplication.
- Never injects ydotool or Wayland portal input.
- Wake webhook is restricted strictly to loopback URLs.
"""

from __future__ import annotations

import json
import shutil
import struct
import subprocess
import threading
import time
from typing import Any, Callable, Dict, List, Optional
from urllib.parse import urlparse
from urllib.request import Request, urlopen

SAMPLE_RATE_HZ = 16_000
CHUNK_SAMPLES = 1_280  # 80 ms frame (standard openWakeWord window)
CHUNK_BYTES = CHUNK_SAMPLES * 2  # 16-bit mono PCM
DEFAULT_THRESHOLD = 0.5
DEFAULT_COOLDOWN_S = 2.0
DEFAULT_WAKE_ENDPOINT = "http://127.0.0.1:3000/v1/voice/wake"

try:
    import openwakeword  # type: ignore
    from openwakeword.model import Model as _OpenWakeWordModel  # type: ignore

    _OPENWAKEWORD_AVAILABLE = True
except Exception:
    openwakeword = None  # type: ignore
    _OpenWakeWordModel = None  # type: ignore
    _OPENWAKEWORD_AVAILABLE = False


def _is_loopback_url(url: str) -> bool:
    try:
        parsed = urlparse(url)
        return parsed.scheme in ("http", "https") and parsed.hostname in ("127.0.0.1", "localhost", "::1")
    except Exception:
        return False


def _default_post_wake(endpoint: str, payload: Dict[str, Any]) -> bool:
    if not _is_loopback_url(endpoint):
        return False
    try:
        body = json.dumps(payload).encode("utf-8")
        req = Request(
            endpoint,
            data=body,
            headers={"Content-Type": "application/json"},
            method="POST",
        )
        with urlopen(req, timeout=2.0) as resp:
            return 200 <= resp.status < 300
    except Exception:
        return False


class WakeWordListener:
    """Thread-safe local offline wake-word daemon with TTS/lock-screen pausing and cooldown."""

    def __init__(
        self,
        *,
        threshold: float = DEFAULT_THRESHOLD,
        cooldown_s: float = DEFAULT_COOLDOWN_S,
        wake_endpoint: str = DEFAULT_WAKE_ENDPOINT,
        model_paths: Optional[List[str]] = None,
        is_tts_speaking: Optional[Callable[[], bool]] = None,
        is_session_locked: Optional[Callable[[], bool]] = None,
        on_wake: Optional[Callable[[Dict[str, Any]], Any]] = None,
        model_override: Any = None,
        frame_reader: Optional[Callable[[], Optional[bytes]]] = None,
        clock: Callable[[], float] = time.monotonic,
    ) -> None:
        self.threshold = max(0.05, min(0.99, float(threshold)))
        self.cooldown_s = max(0.2, float(cooldown_s))
        self.wake_endpoint = wake_endpoint if _is_loopback_url(wake_endpoint) else DEFAULT_WAKE_ENDPOINT
        self._model_paths = list(model_paths) if model_paths else None
        self._is_tts_speaking = is_tts_speaking or (lambda: False)
        self._is_session_locked = is_session_locked or (lambda: False)
        self._on_wake = on_wake
        self._model_override = model_override
        self._frame_reader = frame_reader
        self._clock = clock

        self._lock = threading.Lock()
        self._stop_evt = threading.Event()
        self._thread: Optional[threading.Thread] = None
        self._proc: Optional[subprocess.Popen[bytes]] = None
        self._model: Any = model_override
        self._running = False
        self._paused_reason: Optional[str] = None
        self._last_trigger_ts = -1e9
        self._last_event: Optional[Dict[str, Any]] = None
        self._trigger_count = 0
        self._last_error: Optional[str] = None

    def is_available(self) -> bool:
        if self._model_override is not None or self._frame_reader is not None:
            return True
        return _OPENWAKEWORD_AVAILABLE and bool(shutil.which("pw-record"))

    def get_status(self) -> Dict[str, Any]:
        with self._lock:
            alive = bool(self._thread and self._thread.is_alive())
            return {
                "ok": True,
                "available": self.is_available(),
                "openwakeword_installed": _OPENWAKEWORD_AVAILABLE,
                "pw_record_installed": bool(shutil.which("pw-record")),
                "running": alive and self._running,
                "paused_reason": self._paused_reason,
                "threshold": self.threshold,
                "cooldown_s": self.cooldown_s,
                "trigger_count": self._trigger_count,
                "last_event": dict(self._last_event) if self._last_event else None,
                "last_error": self._last_error,
            }

    def _ensure_model(self) -> Any:
        if self._model is not None:
            return self._model
        if not _OPENWAKEWORD_AVAILABLE or _OpenWakeWordModel is None:
            return None
        kwargs: Dict[str, Any] = {}
        if self._model_paths:
            kwargs["wakeword_models"] = self._model_paths
        self._model = _OpenWakeWordModel(**kwargs)
        return self._model

    def _spawn_pw_record(self) -> Optional[subprocess.Popen[bytes]]:
        pw_bin = shutil.which("pw-record")
        if not pw_bin:
            return None
        return subprocess.Popen(
            [
                pw_bin,
                "--format=s16",
                f"--rate={SAMPLE_RATE_HZ}",
                "--channels=1",
                "-",
            ],
            shell=False,
            stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL,
        )

    def _terminate_proc(self) -> None:
        with self._lock:
            proc = self._proc
            self._proc = None
        if proc is None:
            return
        try:
            proc.terminate()
            proc.wait(timeout=1.5)
        except Exception:
            try:
                proc.kill()
            except Exception:
                pass

    def _score_frame(self, model: Any, pcm_bytes: bytes) -> tuple[str, float]:
        samples = struct.unpack(f"<{len(pcm_bytes) // 2}h", pcm_bytes[: (len(pcm_bytes) // 2) * 2])
        preds = model.predict(samples)
        if not isinstance(preds, dict) or not preds:
            return ("hey_ultron", 0.0)
        best_label, best_score = max(
            ((str(k), float(v)) for k, v in preds.items()),
            key=lambda kv: kv[1],
        )
        return (best_label, best_score)

    def _emit_wake(self, label: str, score: float) -> bool:
        now_mono = self._clock()
        with self._lock:
            if (now_mono - self._last_trigger_ts) < self.cooldown_s:
                return False
            self._last_trigger_ts = now_mono
            self._trigger_count += 1
            evt = {
                "event": "wake_word_detected",
                "phrase": label,
                "confidence": round(score, 4),
                "timestamp": int(time.time()),
            }
            self._last_event = evt
        if self._on_wake is not None:
            try:
                self._on_wake(dict(evt))
            except Exception:
                pass
        else:
            _default_post_wake(self.wake_endpoint, evt)
        return True

    def _loop(self) -> None:
        try:
            model = self._ensure_model()
        except Exception as exc:
            with self._lock:
                self._last_error = f"Model init failed: {exc}"
                self._running = False
            return
        if model is None:
            with self._lock:
                self._last_error = "openwakeword is not installed; install with: pip install openwakeword"
                self._running = False
            return

        while not self._stop_evt.is_set():
            # Auto-pause when session is locked or Ultron TTS is speaking
            pause_reason: Optional[str] = None
            try:
                if self._is_session_locked():
                    pause_reason = "session_locked"
                elif self._is_tts_speaking():
                    pause_reason = "tts_speaking"
            except Exception:
                pause_reason = None

            if pause_reason:
                with self._lock:
                    self._paused_reason = pause_reason
                self._terminate_proc()
                self._stop_evt.wait(0.15)
                continue

            with self._lock:
                self._paused_reason = None

            if self._frame_reader is not None:
                try:
                    chunk = self._frame_reader()
                except Exception as exc:
                    with self._lock:
                        self._last_error = str(exc)
                    self._stop_evt.wait(0.05)
                    continue
                if not chunk:
                    self._stop_evt.wait(0.02)
                    continue
            else:
                with self._lock:
                    proc = self._proc
                if proc is None or proc.poll() is not None or proc.stdout is None:
                    proc = self._spawn_pw_record()
                    if proc is None or proc.stdout is None:
                        with self._lock:
                            self._last_error = "pw-record is not installed or PipeWire stream unavailable."
                            self._running = False
                        return
                    with self._lock:
                        self._proc = proc
                chunk = proc.stdout.read(CHUNK_BYTES)
                if not chunk:
                    self._terminate_proc()
                    self._stop_evt.wait(0.1)
                    continue

            try:
                label, score = self._score_frame(model, chunk)
                if score >= self.threshold:
                    self._emit_wake(label, score)
            except Exception as exc:
                with self._lock:
                    self._last_error = f"Inference error: {exc}"
                self._stop_evt.wait(0.1)

        self._terminate_proc()
        with self._lock:
            self._running = False
            self._paused_reason = None

    def start(self, *, threshold: Optional[float] = None) -> Dict[str, Any]:
        if threshold is not None:
            self.threshold = max(0.05, min(0.99, float(threshold)))
        if not self.is_available():
            return {
                "ok": False,
                "available": False,
                "started": False,
                "error": "Wake-word standby: install openwakeword (pip install openwakeword) and ensure pw-record is available.",
                "status": self.get_status(),
            }
        with self._lock:
            if self._thread is not None and self._thread.is_alive():
                return {"ok": True, "started": False, "already_running": True, "status": self.get_status()}
            self._stop_evt.clear()
            self._last_error = None
            self._running = True
            th = threading.Thread(target=self._loop, name="ultron-wake-word", daemon=True)
            self._thread = th
        th.start()
        return {"ok": True, "started": True, "status": self.get_status()}

    def stop(self, *, join_timeout_s: float = 2.0) -> Dict[str, Any]:
        self._stop_evt.set()
        self._terminate_proc()
        with self._lock:
            th = self._thread
            self._thread = None
            self._running = False
            self._paused_reason = None
        if th is not None and th.is_alive() and th is not threading.current_thread():
            th.join(timeout=join_timeout_s)
        return {"ok": True, "stopped": True, "status": self.get_status()}
