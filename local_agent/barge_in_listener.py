#!/usr/bin/env python3
"""ULTRON Continuous Mic Barge-In & Live STT/TTS Interrupt Hook (Phase 4).

Lightweight Voice Activity Detection (VAD) & audio-interrupt helper for Ubuntu
PipeWire / PulseAudio / ALSA sessions with clean graceful fallback when headless.
When speech RMS exceeds the VAD threshold across consecutive frames during active
TTS playback or mid-task execution, immediately calls:
  POST /v1/voice/interrupt
and triggers any registered local TTS mute/stop callback.
"""

from __future__ import annotations

import argparse
import importlib.util
import json
import logging
import math
import os
import shutil
import signal
import struct
import subprocess
import threading
import time
from typing import Any, Callable, Dict, List, Optional, Tuple
from urllib.request import Request, urlopen

logger = logging.getLogger("ultron.barge_in_listener")


def compute_pcm16_rms(pcm_bytes: bytes) -> float:
    """Return normalized RMS energy (0.0..1.0) for signed 16-bit little-endian PCM."""
    usable = len(pcm_bytes) - (len(pcm_bytes) % 2)
    if usable <= 0:
        return 0.0
    count = usable // 2
    samples = struct.unpack(f"<{count}h", pcm_bytes[:usable])
    mean_sq = sum(s * s for s in samples) / float(count)
    return min(1.0, math.sqrt(mean_sq) / 32768.0)


def detect_audio_capture_backend() -> Dict[str, Any]:
    """Probe PipeWire, PulseAudio, ALSA, and Python audio bindings without failing."""
    pw_record = shutil.which("pw-record")
    parecord = shutil.which("parecord")
    arecord = shutil.which("arecord")
    has_sounddevice = importlib.util.find_spec("sounddevice") is not None
    has_pyaudio = importlib.util.find_spec("pyaudio") is not None
    runtime_dir = os.environ.get("XDG_RUNTIME_DIR", "").strip()
    pipewire_sock = bool(runtime_dir and os.path.exists(os.path.join(runtime_dir, "pipewire-0")))

    backend = "none"
    if pw_record and pipewire_sock:
        backend = "pipewire"
    elif parecord and runtime_dir:
        backend = "pulseaudio"
    elif arecord and os.path.exists("/dev/snd"):
        backend = "alsa"
    elif has_sounddevice:
        backend = "sounddevice"
    elif has_pyaudio:
        backend = "pyaudio"

    return {
        "ok": True,
        "available": backend != "none",
        "backend": backend,
        "pipewire_socket": pipewire_sock,
        "binaries": {
            "pw-record": bool(pw_record),
            "parecord": bool(parecord),
            "arecord": bool(arecord),
        },
        "python_modules": {
            "sounddevice": has_sounddevice,
            "pyaudio": has_pyaudio,
        },
        "fallback_mode": backend == "none",
    }


def _post_json(url: str, payload: Dict[str, Any], token: str = "", timeout_s: float = 1.5) -> Tuple[bool, Optional[int], Optional[str]]:
    headers = {"Content-Type": "application/json"}
    if token.strip():
        headers["Authorization"] = f"Bearer {token.strip()}"
    body = json.dumps(payload).encode("utf-8")
    req = Request(url, data=body, headers=headers, method="POST")
    try:
        with urlopen(req, timeout=timeout_s) as resp:
            return True, getattr(resp, "status", 200), None
    except Exception as exc:
        return False, None, str(exc)


class BargeInListener:
    """Thread-safe speech barge-in VAD listener calling /v1/voice/interrupt."""

    def __init__(
        self,
        *,
        backend_url: str = "http://127.0.0.1:3000",
        backend_token: str = "",
        agent_url: Optional[str] = "http://127.0.0.1:47821",
        agent_token: str = "",
        rms_threshold: float = 0.035,
        consecutive_speech_frames: int = 3,
        cooldown_s: float = 1.2,
        sample_rate: int = 16000,
        post_fn: Optional[Callable[[str, Dict[str, Any], str], Any]] = None,
        on_tts_stop: Optional[Callable[[], Any]] = None,
    ) -> None:
        self.backend_url = backend_url.rstrip("/")
        self.backend_token = backend_token
        self.agent_url = agent_url.rstrip("/") if agent_url else None
        self.agent_token = agent_token
        self.rms_threshold = max(0.002, min(0.9, float(rms_threshold)))
        self.consecutive_speech_frames = max(1, int(consecutive_speech_frames))
        self.cooldown_s = max(0.1, float(cooldown_s))
        self.sample_rate = max(8000, int(sample_rate))
        self._post_fn = post_fn or _post_json
        self._on_tts_stop = on_tts_stop

        self._lock = threading.Lock()
        self.tts_playing = False
        self.task_executing = False
        self._speech_streak = 0
        self._last_interrupt_ts = -1e9
        self.interrupt_count = 0
        self.last_interrupt: Optional[Dict[str, Any]] = None

        self._stop_event = threading.Event()
        self._thread: Optional[threading.Thread] = None
        self._proc: Optional[subprocess.Popen[bytes]] = None

    def set_tts_playing(self, playing: bool) -> None:
        with self._lock:
            self.tts_playing = bool(playing)
            if not (self.tts_playing or self.task_executing):
                self._speech_streak = 0

    def set_task_executing(self, executing: bool) -> None:
        with self._lock:
            self.task_executing = bool(executing)
            if not (self.tts_playing or self.task_executing):
                self._speech_streak = 0

    def get_status(self) -> Dict[str, Any]:
        with self._lock:
            return {
                "ok": True,
                "tts_playing": self.tts_playing,
                "task_executing": self.task_executing,
                "monitoring_active": self.tts_playing or self.task_executing,
                "rms_threshold": self.rms_threshold,
                "consecutive_speech_frames": self.consecutive_speech_frames,
                "speech_streak": self._speech_streak,
                "interrupt_count": self.interrupt_count,
                "last_interrupt": self.last_interrupt,
                "capture_backend": detect_audio_capture_backend(),
            }

    def evaluate_rms(self, rms: float, *, ts: Optional[float] = None) -> Dict[str, Any]:
        """Evaluate an audio frame's RMS level and trigger /v1/voice/interrupt if speech barges in."""
        now = time.monotonic() if ts is None else float(ts)
        level = max(0.0, float(rms))
        should_fire = False
        during_tts = False
        during_task = False

        with self._lock:
            monitoring = self.tts_playing or self.task_executing
            if not monitoring:
                self._speech_streak = 0
                return {
                    "ok": True,
                    "triggered": False,
                    "rms": round(level, 4),
                    "reason": "idle",
                }

            if level >= self.rms_threshold:
                self._speech_streak += 1
            else:
                self._speech_streak = 0

            cooldown_ok = (now - self._last_interrupt_ts) >= self.cooldown_s
            if self._speech_streak >= self.consecutive_speech_frames and cooldown_ok:
                should_fire = True
                during_tts = self.tts_playing
                during_task = self.task_executing
                self._speech_streak = 0
                self._last_interrupt_ts = now
                self.tts_playing = False
                self.interrupt_count += 1
                self.last_interrupt = {
                    "triggered": True,
                    "rms": round(level, 4),
                    "during_tts": during_tts,
                    "during_task": during_task,
                    "ts": time.time(),
                }
            streak = self._speech_streak

        if not should_fire:
            return {
                "ok": True,
                "triggered": False,
                "rms": round(level, 4),
                "speech_streak": streak,
            }

        if self._on_tts_stop is not None:
            try:
                self._on_tts_stop()
            except Exception as exc:
                logger.warning("on_tts_stop callback failed: %s", exc)

        payload = {
            "reason": f"Mic VAD barge-in (rms={level:.3f})",
            "rms": round(level, 4),
            "duringTts": during_tts,
            "duringTask": during_task,
        }
        self._post_fn(f"{self.backend_url}/v1/voice/interrupt", payload, self.backend_token)
        if self.agent_url:
            self._post_fn(
                f"{self.agent_url}/v1/abort-signal",
                {"signal": "barge_in", "reason": payload["reason"]},
                self.agent_token,
            )
        return {
            "ok": True,
            "triggered": True,
            "source": "barge_in",
            **payload,
        }

    def process_pcm16_frame(self, pcm_bytes: bytes, *, ts: Optional[float] = None) -> Dict[str, Any]:
        rms = compute_pcm16_rms(pcm_bytes)
        return self.evaluate_rms(rms, ts=ts)

    def _build_capture_cmd(self, backend: str) -> Optional[List[str]]:
        if backend == "pipewire":
            return ["pw-record", "--rate", str(self.sample_rate), "--channels", "1", "--format", "s16", "-"]
        if backend == "pulseaudio":
            return ["parecord", "--raw", f"--rate={self.sample_rate}", "--channels=1", "--format=s16le"]
        if backend == "alsa":
            return ["arecord", "-t", "raw", "-f", "S16_LE", "-r", str(self.sample_rate), "-c", "1", "-q", "-"]
        return None

    def start(self) -> Dict[str, Any]:
        caps = detect_audio_capture_backend()
        cmd = self._build_capture_cmd(caps["backend"])
        if not caps["available"] or not cmd:
            logger.info("Mic barge-in listener starting in passive fallback mode (%s).", caps["backend"])
            return {**caps, "started": False}

        if self._thread and self._thread.is_alive():
            return {**caps, "started": True}

        self._stop_event.clear()
        chunk_bytes = int(self.sample_rate * 0.02) * 2  # 20ms mono PCM16

        def _capture_loop() -> None:
            try:
                proc = subprocess.Popen(
                    cmd,
                    shell=False,
                    stdout=subprocess.PIPE,
                    stderr=subprocess.DEVNULL,
                )
                self._proc = proc
                while not self._stop_event.is_set() and proc.poll() is None:
                    if not proc.stdout:
                        break
                    chunk = proc.stdout.read(chunk_bytes)
                    if not chunk:
                        break
                    self.process_pcm16_frame(chunk)
            except Exception as exc:
                logger.debug("Mic capture loop exited: %s", exc)
            finally:
                if self._proc and self._proc.poll() is None:
                    self._proc.terminate()
                self._proc = None

        self._thread = threading.Thread(target=_capture_loop, name="ultron-barge-in-vad", daemon=True)
        self._thread.start()
        return {**caps, "started": True}

    def stop(self) -> None:
        self._stop_event.set()
        if self._proc and self._proc.poll() is None:
            try:
                self._proc.terminate()
            except Exception:
                pass


def main(argv: Optional[List[str]] = None) -> int:
    parser = argparse.ArgumentParser(description="ULTRON Continuous Mic Barge-In Listener")
    parser.add_argument("--probe", action="store_true")
    parser.add_argument("--watch", action="store_true", help="Stay running until SIGTERM/SIGINT while streaming mic RMS VAD.")
    parser.add_argument("--backend-url", default=os.environ.get("ULTRON_BASE_URL", "http://127.0.0.1:3000"))
    parser.add_argument("--agent-url", default=os.environ.get("ULTRON_AGENT_URL", "http://127.0.0.1:47821"))
    args = parser.parse_args(argv)

    if args.probe:
        print(json.dumps(detect_audio_capture_backend(), indent=2))
        return 0
    listener = BargeInListener(backend_url=args.backend_url, agent_url=args.agent_url)
    info = listener.start()
    print(json.dumps(info, indent=2), flush=True)
    if args.watch and info.get("started"):
        stop_ev = threading.Event()

        def _handle_sig(_signum: int, _frame: Any) -> None:
            stop_ev.set()

        signal.signal(signal.SIGTERM, _handle_sig)
        signal.signal(signal.SIGINT, _handle_sig)
        try:
            while not stop_ev.is_set():
                stop_ev.wait(timeout=1.0)
        finally:
            listener.stop()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
