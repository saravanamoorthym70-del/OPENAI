#!/usr/bin/env python3
"""Optional always-on wake-word helper ("Hey Ultron" / "Ultron") for the local Linux agent.

Detects lightweight local audio/wake dependencies (openwakeword, vosk, pvporcupine,
speech_recognition + sounddevice/pyaudio) without hard-failing when optional Python
audio dependencies are not installed, falling back cleanly to 'unavailable' so the
browser HUD's Web Speech keyword spotting handles wake-word detection.
"""

from __future__ import annotations

import importlib.util
import re
import threading
import time
from typing import Any, Literal

WakeWordState = Literal["off", "listening_wake", "awake", "unavailable"]

WAKE_PHRASES = ("hey ultron", "ultron")
WAKE_FUZZY_RE = re.compile(
    r"\b(?:(?:hey|ok|okay)\s+)?(ultron|ultrons|ultran|altron|alltron|all\s+tron|ul\s+tron|ultra\s+on)\b",
    re.IGNORECASE,
)


def matches_wake_phrase(text: str) -> bool:
    if not isinstance(text, str) or not text.strip():
        return False
    return bool(WAKE_FUZZY_RE.search(text))


def strip_wake_phrase(text: str) -> str:
    if not isinstance(text, str):
        return ""
    cleaned = re.sub(
        r"^.*?" + WAKE_FUZZY_RE.pattern + r"[\s,.!?]*",
        "",
        text.strip(),
        count=1,
        flags=re.IGNORECASE,
    )
    return cleaned.strip()


def detect_available_wake_deps() -> dict[str, bool]:
    modules = (
        "openwakeword",
        "pvporcupine",
        "vosk",
        "speech_recognition",
        "sounddevice",
        "pyaudio",
    )
    return {name: importlib.util.find_spec(name) is not None for name in modules}


class WakeWordEngine:
    """Thread-safe wake-word state machine for the local Linux desktop agent."""

    def __init__(self, backend_override: str | None = None) -> None:
        self._lock = threading.Lock()
        self._backend_override = backend_override
        self._enabled = False
        self._state: WakeWordState = "off"
        self._awake_until = 0.0
        self._last_trigger_at: float | None = None
        self._last_phrase: str | None = None
        self._last_reset_reason: str | None = None

    def detect_backend(self) -> str:
        if self._backend_override is not None:
            return self._backend_override
        deps = detect_available_wake_deps()
        has_mic_lib = deps["sounddevice"] or deps["pyaudio"]
        if not has_mic_lib:
            return "none"
        for candidate in ("openwakeword", "pvporcupine", "vosk", "speech_recognition"):
            if deps.get(candidate):
                return candidate
        return "none"

    def _refresh_state_locked(self, now: float | None = None) -> None:
        ts = time.time() if now is None else now
        if not self._enabled:
            self._state = "off"
            self._awake_until = 0.0
            return
        if self._state == "awake":
            if ts < self._awake_until:
                return
            self._awake_until = 0.0
        backend = self.detect_backend()
        self._state = "listening_wake" if backend != "none" else "unavailable"

    def set_enabled(self, enabled: bool) -> dict[str, Any]:
        with self._lock:
            self._enabled = bool(enabled)
            if not self._enabled:
                self._state = "off"
                self._awake_until = 0.0
            else:
                self._refresh_state_locked()
            return self._snapshot_locked()

    def trigger_detected(self, phrase: str = "Hey Ultron", ttl_seconds: float = 30.0) -> dict[str, Any]:
        with self._lock:
            now = time.time()
            ttl = max(1.0, min(300.0, float(ttl_seconds)))
            self._enabled = True
            self._state = "awake"
            self._last_phrase = phrase.strip() or "Hey Ultron"
            self._last_trigger_at = now
            self._awake_until = now + ttl
            return self._snapshot_locked(now)

    def reset_to_off(self, reason: str = "Escx2 emergency stop") -> dict[str, Any]:
        with self._lock:
            self._enabled = False
            self._state = "off"
            self._awake_until = 0.0
            self._last_reset_reason = reason
            return self._snapshot_locked()

    def get_status(self) -> dict[str, Any]:
        with self._lock:
            now = time.time()
            self._refresh_state_locked(now)
            return self._snapshot_locked(now)

    def _snapshot_locked(self, now: float | None = None) -> dict[str, Any]:
        ts = time.time() if now is None else now
        backend = self.detect_backend()
        available_deps = detect_available_wake_deps()
        reason = (
            "Wake-word engine active."
            if self._state == "listening_wake"
            else (
                "Wake phrase detected; follow-up listening window active."
                if self._state == "awake"
                else (
                    "Local Python audio wake-word dependencies not installed; use browser Web Speech keyword spotting fallback."
                    if self._state == "unavailable"
                    else "Wake-word listener is off."
                )
            )
        )
        return {
            "ok": True,
            "state": self._state,
            "enabled": self._enabled,
            "backend": backend,
            "browser_fallback": backend == "none",
            "phrases": list(WAKE_PHRASES),
            "available_deps": available_deps,
            "last_trigger_at": int(self._last_trigger_at) if self._last_trigger_at else None,
            "last_phrase": self._last_phrase,
            "awake_remaining_sec": max(0, int(round(self._awake_until - ts))) if self._state == "awake" else 0,
            "last_reset_reason": self._last_reset_reason,
            "reason": reason,
        }
