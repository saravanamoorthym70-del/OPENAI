#!/usr/bin/env python3
"""Ultron Local Linux Desktop Agent (Phase 2 — GNOME/Wayland & X11).

Standalone zero-dependency Python 3 server that runs on the user's host Linux
machine on loopback only (127.0.0.1:47821) and bridges authorized desktop
vision, accessibility inspection, and computer-use tools to Ultron.

Optimized for Intel Core i7-1185G7 / 32 GB RAM / Intel Iris Xe:
- Intelligent frame resizing (default maxWidth=1024) when Pillow or ffmpeg/convert is present.
- SHA-256 identical-frame deduplication to avoid redundant vision/OCR work.
- Bounded in-memory execution semaphore (no runaway queues).
- Ephemeral temporary screen captures (unlinked immediately in finally:).
- Clean stuck-key / stuck-button release on cancellation (/v1/stop & cancel_current_action).
"""

from __future__ import annotations

import base64
import hashlib
import hmac
import importlib.util
import json
import math
import os
import platform
import re
import secrets
import shutil
import signal
import stat
import subprocess
import tempfile
import threading
import time
from collections import deque
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any
from urllib.parse import parse_qs, quote_plus, urlparse
from urllib.request import Request as UrlRequest, urlopen

try:
    from wake_word import WakeWordEngine
except ImportError:  # pragma: no cover - direct script execution from repo root
    from local_agent.wake_word import WakeWordEngine

try:
    from wayland_portal_bridge import WaylandPortalBridge, detect_portal_capabilities
except ImportError:  # pragma: no cover - direct script execution from repo root
    from local_agent.wayland_portal_bridge import WaylandPortalBridge, detect_portal_capabilities

try:
    from web_controller import WebController, validate_web_url
except ImportError:  # pragma: no cover - direct script execution from repo root
    from local_agent.web_controller import WebController, validate_web_url

try:
    from background_workers import BackgroundWorkerManager
except ImportError:  # pragma: no cover - direct script execution from repo root
    from local_agent.background_workers import BackgroundWorkerManager

try:
    from wake_word_listener import WakeWordListener
except ImportError:  # pragma: no cover - direct script execution from repo root
    from local_agent.wake_word_listener import WakeWordListener

try:
    from routine_engine import RoutineEngine
except ImportError:  # pragma: no cover - direct script execution from repo root
    from local_agent.routine_engine import RoutineEngine

try:
    from context_reader import get_screen_context, read_active_window_context, read_clipboard
except ImportError:  # pragma: no cover - direct script execution from repo root
    from local_agent.context_reader import get_screen_context, read_active_window_context, read_clipboard

try:
    from project_memory import ProjectMemoryStore
except ImportError:  # pragma: no cover - direct script execution from repo root
    from local_agent.project_memory import ProjectMemoryStore

try:
    from system_guard import SystemGuard
except ImportError:  # pragma: no cover - direct script execution from repo root
    from local_agent.system_guard import SystemGuard

DEFAULT_HOST = "127.0.0.1"
DEFAULT_PORT = 47821
MAX_BODY_BYTES = 1_048_576  # 1 MiB
CONFIDENCE_THRESHOLD = 0.65

ALLOWED_TOOLS = {
    # Phase 2 core 18 tools
    "get_desktop_status",
    "capture_screen",
    "inspect_accessibility_tree",
    "find_visible_element",
    "open_application",
    "open_document",
    "move_mouse",
    "click_element",
    "double_click_element",
    "right_click_element",
    "type_text",
    "press_key",
    "scroll_screen",
    "read_clipboard",
    "write_clipboard",
    "control_media",
    "set_brightness",
    "set_brightness_relative",
    "lock_screen",
    "cancel_current_action",
    # Preserved Phase 1 aliases
    "read_ocr",
    "inspect_accessibility",
    "list_windows",
    "focus_window",
    "get_brightness",
    "media_control",
    "mouse_move",
    "mouse_click",
    "mouse_double_click",
    "mouse_right_click",
    "mouse_scroll",
    "keyboard_type",
    "keyboard_shortcut",
    "launch_app",
    "find_recent_documents",
    "read_file",
    "create_file",
    "move_file",
    "rename_file",
    "delete_file",
    # Release 12 Jarvis Mode hardware & system controls
    "get_system_stats",
    "set_volume",
    "mute_audio",
    "get_network_status",
    "toggle_wifi",
    "toggle_bluetooth",
    "close_app",
    "system_power",
    "clipboard_read",
    "clipboard_write",
    "open_url",
    "drag_and_drop",
    # System & File Intelligence + controlled argv terminal execution
    "list_directory",
    "search_files",
    "copy_file",
    "make_directory",
    "list_processes",
    "list_services",
    "get_installed_apps",
    "run_terminal_command",
    "run_command",
    # Permission-gated download & package installation
    "download_file",
    "install_package",
}

PROTECTED_PROCESS_NAMES = {
    "systemd",
    "init",
    "gnome-shell",
    "dbus-daemon",
    "sshd",
    "ydotoold",
    "ultron_linux_agent",
    "python3",
    "python",
    "bash",
    "sh",
    "zsh",
}

CLOSE_APP_ALIASES: dict[str, str] = {
    "browser": "firefox",
    "web browser": "firefox",
    "firefox": "firefox",
    "chrome": "chrome",
    "google chrome": "chrome",
    "google-chrome": "chrome",
    "chromium": "chromium",
    "vs code": "code",
    "vscode": "code",
    "visual studio code": "code",
    "code": "code",
    "terminal": "gnome-terminal",
    "console": "gnome-terminal",
    "gnome-terminal": "gnome-terminal",
    "files": "nautilus",
    "nautilus": "nautilus",
    "calculator": "gnome-calculator",
    "settings": "gnome-control-center",
    "editor": "gedit",
    "gedit": "gedit",
    "spotify": "spotify",
    "vlc": "vlc",
}

SITE_URLS: dict[str, str] = {
    "github": "https://github.com",
    "git hub": "https://github.com",
    "youtube": "https://www.youtube.com",
    "gmail": "https://mail.google.com",
    "google": "https://www.google.com",
    "whatsapp": "https://web.whatsapp.com",
    "whatsapp web": "https://web.whatsapp.com",
    "chatgpt": "https://chatgpt.com",
    "chat gpt": "https://chatgpt.com",
    "spotify web": "https://open.spotify.com",
    "web spotify": "https://open.spotify.com",
    "discord web": "https://discord.com/app",
    "slack web": "https://app.slack.com",
    "reddit": "https://www.reddit.com",
    "stackoverflow": "https://stackoverflow.com",
    "stack overflow": "https://stackoverflow.com",
    "twitter": "https://x.com",
    "x": "https://x.com",
    "linkedin": "https://www.linkedin.com",
    "instagram": "https://www.instagram.com",
    "facebook": "https://www.facebook.com",
    "netflix": "https://www.netflix.com",
    "amazon": "https://www.amazon.in",
    "wikipedia": "https://en.wikipedia.org",
    "notion": "https://www.notion.so",
    "figma": "https://www.figma.com",
    "drive": "https://drive.google.com",
    "google drive": "https://drive.google.com",
    "docs": "https://docs.google.com",
    "google docs": "https://docs.google.com",
    "sheets": "https://sheets.google.com",
    "google sheets": "https://sheets.google.com",
    "calendar": "https://calendar.google.com",
    "google calendar": "https://calendar.google.com",
    "maps": "https://maps.google.com",
    "google maps": "https://maps.google.com",
    "claude": "https://claude.ai",
    "gemini": "https://gemini.google.com",
    "perplexity": "https://www.perplexity.ai",
    "huggingface": "https://huggingface.co",
    "hugging face": "https://huggingface.co",
    "npm": "https://www.npmjs.com",
    "npmjs": "https://www.npmjs.com",
    "pypi": "https://pypi.org",
    "hacker news": "https://news.ycombinator.com",
    "hackernews": "https://news.ycombinator.com",
}

APP_LAUNCH_ALIASES: dict[str, list[str]] = {
    "vs code": ["code", "code-oss", "codium"],
    "vscode": ["code", "code-oss", "codium"],
    "visual studio code": ["code", "code-oss", "codium"],
    "code": ["code", "code-oss", "codium"],
    "terminal": ["gnome-terminal", "org.gnome.Terminal", "ptyxis", "x-terminal-emulator", "konsole", "alacritty"],
    "console": ["gnome-terminal", "org.gnome.Terminal", "ptyxis", "x-terminal-emulator"],
    "gnome-terminal": ["gnome-terminal", "org.gnome.Terminal"],
    "files": ["nautilus", "org.gnome.Nautilus"],
    "file manager": ["nautilus", "org.gnome.Nautilus"],
    "nautilus": ["nautilus", "org.gnome.Nautilus"],
    "calculator": ["gnome-calculator", "org.gnome.Calculator"],
    "calc": ["gnome-calculator", "org.gnome.Calculator"],
    "gnome-calculator": ["gnome-calculator", "org.gnome.Calculator"],
    "settings": ["gnome-control-center", "org.gnome.Settings"],
    "system settings": ["gnome-control-center", "org.gnome.Settings"],
    "gnome-control-center": ["gnome-control-center", "org.gnome.Settings"],
    "chrome": ["google-chrome", "google-chrome-stable", "com.google.Chrome"],
    "google chrome": ["google-chrome", "google-chrome-stable", "com.google.Chrome"],
    "google-chrome": ["google-chrome", "google-chrome-stable", "com.google.Chrome"],
    "firefox": ["firefox", "firefox_firefox", "org.mozilla.firefox"],
    "browser": ["google-chrome", "firefox", "chromium"],
    "web browser": ["google-chrome", "firefox", "chromium"],
    "chromium": ["chromium", "chromium-browser", "org.chromium.Chromium"],
    "spotify": ["spotify", "spotify_spotify", "com.spotify.Client"],
    "discord": ["discord", "discord_discord", "com.discordapp.Discord"],
    "libreoffice": ["libreoffice", "libreoffice-startcenter", "libreoffice-writer"],
    "writer": ["libreoffice", "libreoffice-writer"],
    "antigravity": ["antigravity", "Antigravity"],
    "text editor": ["gnome-text-editor", "org.gnome.TextEditor", "gedit", "org.gnome.gedit"],
    "editor": ["gnome-text-editor", "org.gnome.TextEditor", "gedit", "org.gnome.gedit"],
    "gnome-text-editor": ["gnome-text-editor", "org.gnome.TextEditor"],
    "gedit": ["gedit", "org.gnome.gedit"],
    "system monitor": ["gnome-system-monitor", "org.gnome.SystemMonitor"],
    "telegram": ["telegram-desktop", "org.telegram.desktop"],
}

DESKTOP_SEARCH_DIRS = (
    Path.home() / ".local" / "share" / "applications",
    Path("/usr/local/share/applications"),
    Path("/usr/share/applications"),
    Path("/var/lib/snapd/desktop/applications"),
)

BARE_DOMAIN_RE = re.compile(
    r"^(?:www\.)?[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*\.[a-z]{2,24}(?:/[^\s\"'`<>|;$]*)?$",
    re.IGNORECASE,
)
YOUTUBE_VIDEO_ID_RE = re.compile(r'"videoId"\s*:\s*"([A-Za-z0-9_-]{11})"')

ACTION_SPEED_PROFILES: dict[str, dict[str, Any]] = {
    "deliberate": {
        "capture_fps": 0.5,
        "frame_interval_s": 2.0,
        "move_delay_s": 0.18,
        "click_delay_s": 0.15,
        "key_delay_ms": 40,
        "verify_delay_s": 0.35,
        "verify_retries": 3,
    },
    "slow": {
        "capture_fps": 0.5,
        "frame_interval_s": 2.0,
        "move_delay_s": 0.18,
        "click_delay_s": 0.15,
        "key_delay_ms": 40,
        "verify_delay_s": 0.35,
        "verify_retries": 3,
    },
    "balanced": {
        "capture_fps": 1.5,
        "frame_interval_s": 0.67,
        "move_delay_s": 0.06,
        "click_delay_s": 0.05,
        "key_delay_ms": 12,
        "verify_delay_s": 0.2,
        "verify_retries": 2,
    },
    "high_speed": {
        "capture_fps": 3.0,
        "frame_interval_s": 0.33,
        "move_delay_s": 0.01,
        "click_delay_s": 0.01,
        "key_delay_ms": 4,
        "verify_delay_s": 0.1,
        "verify_retries": 2,
    },
    "fast": {
        "capture_fps": 3.0,
        "frame_interval_s": 0.33,
        "move_delay_s": 0.01,
        "click_delay_s": 0.01,
        "key_delay_ms": 4,
        "verify_delay_s": 0.1,
        "verify_retries": 2,
    },
}
PACING_MODE_ALIASES: dict[str, str] = {
    "deliberate": "deliberate",
    "slow": "deliberate",
    "balanced": "balanced",
    "normal": "balanced",
    "high_speed": "high_speed",
    "high-speed": "high_speed",
    "fast": "high_speed",
}
MAX_READ_FILE_BYTES = 65_536
MAX_BUFFERED_FRAME_BYTES = 4 * 1024 * 1024
MAX_FRAME_BUFFER_TOTAL_BYTES = 16 * 1024 * 1024
ALLOWED_ABORT_SIGNALS = {"double_esc", "physical_mouse", "barge_in", "manual", "api_stop"}

DEFAULT_YDOTOOL_SOCKET = "/run/openultron-ydotoold/1000.sock"
DEFAULT_PAIRING_CONFIG_PATH = Path.home() / ".config" / "ultron" / "agent-pairing.json"

YDOTOOL_EVDEV_CODES: dict[str, int] = {
    "ctrl": 29, "control": 29, "control_l": 29, "shift": 42, "shift_l": 42,
    "alt": 56, "alt_l": 56, "super": 125, "super_l": 125, "meta": 125,
    "escape": 1, "esc": 1, "backspace": 14, "tab": 15, "return": 28, "enter": 28,
    "space": 57, "delete": 111, "insert": 110,
    "up": 103, "down": 108, "left": 105, "right": 106,
    "home": 102, "end": 107, "pageup": 104, "page_up": 104, "prior": 104,
    "pagedown": 109, "page_down": 109, "next": 109,
    "f1": 59, "f2": 60, "f3": 61, "f4": 62, "f5": 63, "f6": 64,
    "f7": 65, "f8": 66, "f9": 67, "f10": 68, "f11": 87, "f12": 88,
    "a": 30, "b": 48, "c": 46, "d": 32, "e": 18, "f": 33, "g": 34, "h": 35,
    "i": 23, "j": 36, "k": 37, "l": 38, "m": 50, "n": 49, "o": 24, "p": 25,
    "q": 16, "r": 19, "s": 31, "t": 20, "u": 22, "v": 47, "w": 17, "x": 45,
    "y": 21, "z": 44,
    "0": 11, "1": 2, "2": 3, "3": 4, "4": 5, "5": 6, "6": 7, "7": 8, "8": 9, "9": 10,
    "minus": 12, "equal": 13, "slash": 53, "period": 52, "comma": 51,
}

SAFE_APP_RE = re.compile(r"^[a-zA-Z0-9._ -]{1,80}$")
SAFE_OCR_LANG_RE = re.compile(r"^[a-z]{3}(\+[a-z]{3})*$")
SAFE_KEY_RE = re.compile(r"^[a-zA-Z0-9_+.-]{1,24}$")
DANGEROUS_CHARS_RE = re.compile(r"[;&|`$<>\\]")

SECRET_PATTERNS = [
    (re.compile(r"AIza[0-9A-Za-z_-]{20,}"), "[REDACTED_GOOGLE_KEY]"),
    (re.compile(r"\bsk-[0-9A-Za-z_-]{16,}\b"), "[REDACTED_API_KEY]"),
    (re.compile(r"\bghp_[0-9A-Za-z]{20,}\b"), "[REDACTED_GITHUB_TOKEN]"),
    (re.compile(r"Bearer\s+[A-Za-z0-9._~+/-]+=*", re.IGNORECASE), "Bearer [REDACTED_TOKEN]"),
    (
        re.compile(
            r"\b(api_?key|access_?token|auth_?token|password|passwd|secret)\s*([:=])\s*['\"]?([^\s'\",;]+)['\"]?",
            re.IGNORECASE,
        ),
        r"\1\2[REDACTED]",
    ),
]


def redact_secrets(text: str) -> str:
    if not text:
        return text
    out = text
    for pattern, repl in SECRET_PATTERNS:
        out = pattern.sub(repl, out)
    return out


def is_allowed_origin(origin: str | None, extra_origins: set[str] | None = None) -> bool:
    if not origin:
        return True
    parsed = urlparse(origin)
    if parsed.scheme not in ("http", "https") or not parsed.hostname:
        return False
    host = parsed.hostname.lower()
    if host in ("localhost", "127.0.0.1", "::1"):
        return True
    if parsed.scheme == "https" and (host.endswith(".run.app") or host.endswith(".aistudio.google.com")):
        return True
    if extra_origins and origin in extra_origins:
        return True
    return False


def resolve_confined_home_path(raw_path: str, home_dir: Path | None = None) -> Path:
    if not isinstance(raw_path, str) or not raw_path.strip() or "\x00" in raw_path:
        raise ValueError("Path must be a non-empty string without null bytes.")
    home = (home_dir or Path.home()).resolve()
    expanded = os.path.expanduser(raw_path.strip())
    candidate = Path(expanded)
    if not candidate.is_absolute():
        candidate = home / candidate
    resolved = candidate.resolve()
    if resolved == home:
        raise ValueError("Operation cannot target the home directory root itself.")
    try:
        resolved.relative_to(home)
    except ValueError as exc:
        raise ValueError("Path is outside the user's home directory and is blocked by safety policy.") from exc
    return resolved


def _is_protected_secret_name(name: str) -> bool:
    low = name.strip().lower()
    return (
        low == ".env"
        or low.startswith(".env.")
        or low in ("secrets.env", "agent-pairing.json", "openultron-ydotoold.service")
    )


def ensure_unprotected_path(resolved: Path, home_dir: Path | None = None) -> Path:
    """Block read/write/command access to ULTRON protected code, services, and secrets (HTTP 403)."""
    home = (home_dir or Path.home()).resolve()
    paths_to_check = [resolved]
    try:
        paths_to_check.append(resolved.relative_to(home))
    except ValueError:
        pass

    for path_obj in paths_to_check:
        parts = path_obj.parts
        for idx in range(len(parts) - 1):
            if parts[idx] == "src" and parts[idx + 1] == "ultron":
                raise PermissionError("LEVEL 3 RESTRICTED: Access to protected path 'src/ultron/' is permanently blocked.")
            if parts[idx] == "scripts" and parts[idx + 1] == "start-ultron-linux.sh":
                raise PermissionError("LEVEL 3 RESTRICTED: Access to protected launcher 'scripts/start-ultron-linux.sh' is blocked.")
        for part in parts:
            if part in (".ssh", ".gnupg") or _is_protected_secret_name(part):
                raise PermissionError(f"LEVEL 3 RESTRICTED: Access to protected path '{part}' is permanently blocked.")

    raw_str = str(resolved).lower()
    if raw_str.startswith("/etc/shadow") or raw_str.startswith("/etc/sudoers"):
        raise PermissionError("LEVEL 3 RESTRICTED: Access to system credential files is permanently blocked.")
    return resolved


def _normalize_query(text: str) -> str:
    return re.sub(r"\s+", " ", re.sub(r"[^a-z0-9\u0b80-\u0bff\s]+", " ", text.lower())).strip()


def _similarity(query: str, label: str) -> float:
    q = _normalize_query(query)
    l = _normalize_query(label)
    if not q or not l:
        return 0.0
    if q == l:
        return 1.0
    if q in l:
        return 0.9
    q_tokens = [t for t in q.split(" ") if t]
    l_tokens = set(t for t in l.split(" ") if t)
    hits = sum(1 for tok in q_tokens if tok in l_tokens or tok in l)
    return hits / max(1, len(q_tokens))


class AgentState:
    """Thread-safe runtime state for the local Linux desktop agent."""

    def __init__(
        self,
        token: str,
        home_dir: Path | None = None,
        extra_origins: set[str] | None = None,
        backlight_dir: Path | None = None,
        ydotool_socket: str | None = None,
        power_supply_dir: Path | None = None,
        thermal_dir: Path | None = None,
    ) -> None:
        self.token = token
        self.home_dir = (home_dir or Path.home()).resolve()
        self.extra_origins = extra_origins or set()
        self.backlight_dir = backlight_dir if backlight_dir is not None else Path("/sys/class/backlight")
        self.power_supply_dir = power_supply_dir if power_supply_dir is not None else Path("/sys/class/power_supply")
        self.thermal_dir = thermal_dir if thermal_dir is not None else Path("/sys/class/thermal")
        self.ydotool_socket = self._resolve_ydotool_socket(ydotool_socket)
        self.action_speed = self._resolve_action_speed()
        self.lock = threading.Lock()
        self.exec_semaphore = threading.BoundedSemaphore(value=4)
        self.cancel_generation = 0
        self.active_procs: set[subprocess.Popen[Any]] = set()
        self.last_frame_sha256: str | None = None
        self.last_frame_ts: float | None = None
        self.skipped_identical_frames = 0
        self.cached_accessibility_nodes: list[dict[str, Any]] = []
        self.cached_ocr_text: str = ""
        self.held_keys_released_count = 0
        self.wake_word = WakeWordEngine()
        # Real-time perception ring buffer & decoupled stream state
        self.frame_buffer: deque[dict[str, Any]] = deque(maxlen=8)
        self._frame_buffer_bytes = 0
        self.frame_seq = 0
        self.frame_stream_active = False
        self._frame_stream_id = 0
        self._frame_stream_thread: threading.Thread | None = None
        self._frame_stream_stop = threading.Event()
        self._cancel_event = threading.Event()
        # Grounding overlay hook & kill-switch state
        self.last_highlight: dict[str, Any] | None = None
        self.last_abort_signal: dict[str, Any] | None = None
        self._last_escape_ts = 0.0
        self._escape_double_tap_window_s = 0.6
        self._last_agent_pointer: tuple[int, int] | None = None
        self._last_agent_pointer_ts = 0.0
        self._queued_hid_actions: deque[str] = deque(maxlen=32)
        self.portal_bridge = WaylandPortalBridge(on_revoke_fallback=self._revoke_hid_fallback)
        self.web_controller = WebController()
        self.workers = BackgroundWorkerManager(home_dir=self.home_dir)
        self.wake_listener = WakeWordListener(
            is_session_locked=lambda: bool(self.portal_bridge.session_locked),
        )
        self.routines = RoutineEngine(
            home_dir=self.home_dir,
            execute_tool=self.execute_tool,
            workers_start=self.workers.start,
            workers_stop=self.workers.stop,
            cancel_event=self._cancel_event,
        )
        self.memory_store = ProjectMemoryStore(home_dir=self.home_dir)
        self.system_guard = SystemGuard()

    def _revoke_hid_fallback(self, _reason: str = "Portal revoke") -> None:
        with self.lock:
            self._queued_hid_actions.clear()
            self._last_agent_pointer = None
        self._release_stuck_inputs()

    def _resolve_action_speed(self) -> str:
        current = getattr(self, "action_speed", None)
        if isinstance(current, str) and current in ACTION_SPEED_PROFILES:
            return current
        raw = os.environ.get("ULTRON_ACTION_SPEED", "balanced").strip().lower()
        return raw if raw in ACTION_SPEED_PROFILES else "balanced"

    def _action_speed_profile(self) -> dict[str, Any]:
        return ACTION_SPEED_PROFILES.get(self._resolve_action_speed(), ACTION_SPEED_PROFILES["balanced"])

    def set_pacing_mode(self, mode: str) -> dict[str, Any]:
        raw = str(mode or "").strip().lower()
        if raw not in PACING_MODE_ALIASES:
            raise ValueError("pacing mode must be one of: deliberate, balanced, high_speed (or aliases slow, fast).")
        canonical = PACING_MODE_ALIASES[raw]
        with self.lock:
            self.action_speed = canonical
        profile = dict(ACTION_SPEED_PROFILES[canonical])
        return {
            "ok": True,
            "mode": canonical,
            "requested": raw,
            "profile": profile,
        }

    def _resolve_ydotool_socket(self, explicit: str | None = None) -> str:
        uid = os.getuid() if hasattr(os, "getuid") else 1000
        candidates = [
            explicit or "",
            os.environ.get("ULTRON_YDOTOOL_SOCKET", ""),
            os.environ.get("YDOTOOL_SOCKET", ""),
            f"/run/openultron-ydotoold/{uid}.sock",
            "/run/openultron-ydotoold/1000.sock",
            f"/run/user/{uid}/.ydotool_socket",
            "/run/user/1000/.ydotool_socket",
        ]
        seen: set[str] = set()
        for raw in candidates:
            val = raw.strip()
            if not val or val in seen or "\x00" in val or DANGEROUS_CHARS_RE.search(val):
                continue
            seen.add(val)
            if os.path.isabs(val) and os.path.exists(val):
                return val
        # Keep explicit/configured socket path for diagnostics even if not present yet
        for raw in candidates[:3]:
            val = raw.strip()
            if val and "\x00" not in val and not DANGEROUS_CHARS_RE.search(val) and os.path.isabs(val):
                return val
        return f"/run/openultron-ydotoold/{uid}.sock"

    def _inspect_ydotool_socket(self, socket_path: str | None = None) -> dict[str, Any]:
        target = socket_path or self.ydotool_socket
        if not target:
            return {"path": "", "exists": False, "is_socket": False, "readable": False, "writable": False, "ready": False}
        try:
            st = os.stat(target)
            is_sock = stat.S_ISSOCK(st.st_mode)
            readable = os.access(target, os.R_OK)
            writable = os.access(target, os.W_OK)
            return {
                "path": target,
                "exists": True,
                "is_socket": is_sock,
                "readable": readable,
                "writable": writable,
                "mode": oct(stat.S_IMODE(st.st_mode)),
                "ready": bool(is_sock and readable and writable),
            }
        except OSError as exc:
            return {
                "path": target,
                "exists": False,
                "is_socket": False,
                "readable": False,
                "writable": False,
                "ready": False,
                "error": str(exc),
            }

    def _ydotool_env(self) -> dict[str, str]:
        env = os.environ.copy()
        if self.ydotool_socket:
            env["YDOTOOL_SOCKET"] = self.ydotool_socket
        return env

    def _gui_env(self) -> dict[str, str]:
        """Preserve Wayland/X11 session variables for detached GUI app and browser launches."""
        env = self._ydotool_env()
        uid = os.getuid() if hasattr(os, "getuid") else 1000
        env.setdefault("XDG_RUNTIME_DIR", f"/run/user/{uid}")
        if not env.get("DISPLAY") and Path("/tmp/.X11-unix/X0").exists():
            env["DISPLAY"] = ":0"
        if not env.get("WAYLAND_DISPLAY"):
            wayland_sock = Path(env["XDG_RUNTIME_DIR"]) / "wayland-0"
            if wayland_sock.exists():
                env["WAYLAND_DISPLAY"] = "wayland-0"
        if not env.get("DBUS_SESSION_BUS_ADDRESS"):
            bus_sock = Path(env["XDG_RUNTIME_DIR"]) / "bus"
            if bus_sock.exists():
                env["DBUS_SESSION_BUS_ADDRESS"] = f"unix:path={bus_sock}"
        return env

    def _find_desktop_entry(self, candidates: list[str]) -> str | None:
        """Look up an existing .desktop entry ID safely across standard XDG application dirs."""
        norm_candidates = [c.strip().lower() for c in candidates if c.strip()]
        stems_to_try = {c[:-8] if c.endswith(".desktop") else c for c in norm_candidates}

        for base in DESKTOP_SEARCH_DIRS:
            if not base.is_dir():
                continue
            try:
                entries = sorted(base.iterdir())
            except OSError:
                continue
            # 1. Exact stem match (fast path)
            for entry in entries:
                if entry.suffix != ".desktop" or not entry.is_file():
                    continue
                stem = entry.stem
                if DANGEROUS_CHARS_RE.search(stem) or "/" in stem or "\\" in stem:
                    continue
                if stem.lower() in stems_to_try:
                    return stem
            # 2. Friendly Name= match inside .desktop file
            for entry in entries:
                if entry.suffix != ".desktop" or not entry.is_file():
                    continue
                stem = entry.stem
                if DANGEROUS_CHARS_RE.search(stem) or "/" in stem or "\\" in stem:
                    continue
                try:
                    for line in entry.read_text(encoding="utf-8", errors="ignore").splitlines()[:40]:
                        if line.startswith("Name="):
                            display_name = line[5:].strip().lower()
                            if display_name in stems_to_try:
                                return stem
                            break
                except OSError:
                    continue
        return None

    def _normalize_open_url(self, raw_target: str) -> str:
        """Resolve site alias, bare domain, or explicit safe HTTPS (or loopback HTTP) URL."""
        cleaned = raw_target.strip()
        if not cleaned or len(cleaned) > 512:
            raise ValueError("open_url.url must be a non-empty URL or site name.")
        alias_key = re.sub(r"\s+", " ", cleaned.lower()).strip()
        if alias_key in SITE_URLS:
            return SITE_URLS[alias_key]
        if re.search(r"[\x00-\x1f\s\"'`<>|;$]", cleaned):
            raise ValueError("open_url.url contains disallowed characters or whitespace.")
        if not re.match(r"^[a-zA-Z][a-zA-Z0-9+.-]*:", cleaned):
            if BARE_DOMAIN_RE.match(cleaned):
                cleaned = f"https://{cleaned}"
            elif re.match(r"^(?:localhost|127\.0\.0\.1)(?::\d+)?(?:/.*)?$", cleaned, re.IGNORECASE):
                cleaned = f"http://{cleaned}"
            else:
                raise ValueError(f"open_url.url '{cleaned}' is not a recognized site or valid domain.")
        parsed_url = urlparse(cleaned)
        is_loopback = parsed_url.hostname in ("127.0.0.1", "localhost", "::1")
        if parsed_url.scheme != "https" and not (parsed_url.scheme == "http" and is_loopback):
            raise ValueError("open_url only allows https:// URLs.")
        if not parsed_url.netloc:
            raise ValueError("open_url.url must include a host.")
        return cleaned

    def _resolve_youtube_autoplay_video(
        self,
        query: str,
        fallback_url: str,
        timeout: float = 5.0,
    ) -> tuple[str, str | None, str | None]:
        """Lookup the first real YouTube watch?v=<11-char-id> and title so play commands autoplay."""
        cleaned_query = re.sub(r"^(?:(?:any|random)\s+)+", "", query.strip(), flags=re.IGNORECASE).strip() or query.strip()
        search_url = f"https://www.youtube.com/results?search_query={quote_plus(cleaned_query)}"
        try:
            req = UrlRequest(
                search_url,
                headers={
                    "User-Agent": (
                        "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 "
                        "(KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36"
                    ),
                    "Accept-Language": "en-US,en;q=0.9",
                },
            )
            with urlopen(req, timeout=timeout) as resp:
                html = resp.read(1_048_576).decode("utf-8", errors="ignore")
            watch_match = re.search(r"watch\?v=([A-Za-z0-9_-]{11})", html)
            json_match = YOUTUBE_VIDEO_ID_RE.search(html)
            match = watch_match or json_match
            if match:
                vid = match.group(1)
                title: str | None = None
                # Look near the matched videoId for its title text
                window_start = max(0, match.start() - 120)
                window = html[window_start : match.end() + 700]
                t_match = re.search(
                    r'"title"\s*:\s*\{\s*"runs"\s*:\s*\[\s*\{\s*"text"\s*:\s*"((?:\\.|[^"\\]){1,180})"',
                    window,
                ) or re.search(
                    r'"title"\s*:\s*\{\s*"simpleText"\s*:\s*"((?:\\.|[^"\\]){1,180})"',
                    window,
                )
                if t_match:
                    raw_title = t_match.group(1)
                    try:
                        title = json.loads(f'"{raw_title}"').strip()
                    except Exception:
                        title = raw_title.strip()
                    if title and len(title) > 120:
                        title = title[:117].rstrip() + "..."
                return f"https://www.youtube.com/watch?v={vid}&autoplay=1", vid, title
        except Exception:
            pass
        return fallback_url, None, None

    def _resolve_youtube_autoplay_url(self, query: str, fallback_url: str, timeout: float = 5.0) -> str:
        """Best-effort lookup of the top YouTube video ID so play commands launch with autoplay=1."""
        resolved_url, _, _ = self._resolve_youtube_autoplay_video(query, fallback_url, timeout=timeout)
        return resolved_url

    def _select_browser_opener(self, browser: str | None) -> tuple[str, str]:
        """Resolve an explicit allowlisted browser binary (e.g. google-chrome) or fall back safely."""
        requested = re.sub(r"\s+", " ", (browser or "").strip().lower())
        candidates_map: dict[str, tuple[str, ...]] = {
            "chrome": ("google-chrome", "google-chrome-stable", "chromium", "chromium-browser"),
            "google chrome": ("google-chrome", "google-chrome-stable", "chromium", "chromium-browser"),
            "google-chrome": ("google-chrome", "google-chrome-stable", "chromium", "chromium-browser"),
            "chromium": ("chromium", "chromium-browser", "google-chrome"),
            "firefox": ("firefox",),
            "mozilla firefox": ("firefox",),
            "brave": ("brave-browser", "brave"),
            "edge": ("microsoft-edge", "microsoft-edge-stable"),
        }
        if requested in candidates_map:
            for cand in candidates_map[requested]:
                binary = shutil.which(cand)
                if binary:
                    return binary, Path(binary).name
        for cand in ("xdg-open", "google-chrome", "google-chrome-stable", "firefox", "chromium"):
            binary = shutil.which(cand)
            if binary:
                return binary, Path(binary).name
        raise RuntimeError("No browser opener (xdg-open, google-chrome, firefox, or chromium) is installed.")

    def _is_media_playing(self, video_id: str | None = None) -> bool:
        """Check Chrome CDP (127.0.0.1:9222) and playerctl MPRIS to see if playback already started."""
        if shutil.which("playerctl"):
            try:
                rc, out, _ = self.run_cmd(["playerctl", "status"], timeout=1.0)
                if rc == 0 and out.strip().lower() == "playing":
                    return True
            except Exception:
                pass
        try:
            req = UrlRequest("http://127.0.0.1:9222/json/list", method="GET")
            with urlopen(req, timeout=0.5) as resp:
                tabs = json.loads(resp.read(65_536).decode("utf-8", errors="ignore"))
            if isinstance(tabs, list):
                for tab in tabs:
                    if not isinstance(tab, dict):
                        continue
                    tab_url = str(tab.get("url") or "")
                    if "youtube.com/watch" in tab_url and (not video_id or video_id in tab_url):
                        # Only trust tab presence as loaded, not necessarily playing; leave nudge decision to caller
                        return False
        except Exception:
            pass
        return False

    def _nudge_youtube_playback_if_needed(self, video_id: str | None = None, delay_s: float = 2.0) -> bool:
        """Wait ~2s after opening a watch URL and send a single Space only if playback has not started."""
        if self._cancel_event.wait(delay_s):
            return False
        if self._is_media_playing(video_id):
            return False
        if self.portal_bridge.session_locked:
            return False
        if self._prefer_ydotool():
            rc, _, _ = self.run_cmd(["ydotool", "key", "57:1", "57:0"], timeout=2.0)
            return rc == 0
        if shutil.which("xdotool"):
            rc, _, _ = self.run_cmd(["xdotool", "key", "space"], timeout=2.0)
            return rc == 0
        return False

    def _prefer_ydotool(self) -> bool:
        session = os.environ.get("XDG_SESSION_TYPE", "").lower()
        has_ydotool = bool(shutil.which("ydotool"))
        has_xdotool = bool(shutil.which("xdotool"))
        if session == "wayland":
            return has_ydotool
        return has_ydotool and not has_xdotool

    def get_screen_resolution(self) -> tuple[int, int, str]:
        """Resolve active monitor pixel dimensions via xrandr/wlr-randr, else 1920x1080 fallback."""
        for cmd in (["xrandr", "--current"], ["wlr-randr"]):
            if shutil.which(cmd[0]):
                try:
                    rc, out, _ = self.run_cmd(cmd, timeout=2.0)
                    if rc == 0 and out:
                        m = re.search(r"\b(\d{3,5})x(\d{3,5})\b[^\n]*\*", out)
                        if not m:
                            m = re.search(r"\bcurrent\s+(\d{3,5})\s*x\s*(\d{3,5})\b", out)
                        if m:
                            w, h = int(m.group(1)), int(m.group(2))
                            if 320 <= w <= 10000 and 240 <= h <= 10000:
                                return w, h, f"{w}x{h} ({cmd[0]})"
                except Exception:
                    pass
        return 1920, 1080, "1920x1080 (default)"

    def _get_screen_center(self) -> tuple[int, int, str]:
        """Resolve screen center using xrandr/wlr-randr when available, else standard 1920x1080 center."""
        w, h, source = self.get_screen_resolution()
        return w // 2, h // 2, source

    def map_normalized_coords(
        self,
        norm_x: Any,
        norm_y: Any,
        width: int | None = None,
        height: int | None = None,
    ) -> tuple[int, int, dict[str, Any]]:
        """Map normalized (0..1000, 0..1000) coordinates to clamped active monitor pixel coordinates."""
        if (
            isinstance(norm_x, bool)
            or isinstance(norm_y, bool)
            or not isinstance(norm_x, (int, float))
            or not isinstance(norm_y, (int, float))
            or not math.isfinite(norm_x)
            or not math.isfinite(norm_y)
            or not (0.0 <= float(norm_x) <= 1000.0 and 0.0 <= float(norm_y) <= 1000.0)
        ):
            raise ValueError("Normalized coordinates x and y must be finite numbers within 0..1000.")
        if width is None or height is None:
            sw, sh, source = self.get_screen_resolution()
        else:
            if not (320 <= int(width) <= 10000 and 240 <= int(height) <= 10000):
                raise ValueError("Screen dimensions must be within 320..10000 x 240..10000.")
            sw, sh, source = int(width), int(height), f"{int(width)}x{int(height)} (explicit)"
        px = max(0, min(sw - 1, int(round((float(norm_x) / 1000.0) * (sw - 1)))))
        py = max(0, min(sh - 1, int(round((float(norm_y) / 1000.0) * (sh - 1)))))
        return px, py, {
            "normalized": {"x": float(norm_x), "y": float(norm_y)},
            "pixel": {"x": px, "y": py},
            "screen": {"width": sw, "height": sh, "source": source},
        }

    def record_grounding_highlight(self, payload: dict[str, Any]) -> dict[str, Any]:
        """Validate a 0..1000 grounding point/box, map to pixels, and record an overlay highlight hook."""
        nx = payload.get("x")
        ny = payload.get("y")
        nw = payload.get("w", 80)
        nh = payload.get("h", 80)
        if (
            isinstance(nw, bool)
            or isinstance(nh, bool)
            or not isinstance(nw, (int, float))
            or not isinstance(nh, (int, float))
            or not math.isfinite(nw)
            or not math.isfinite(nh)
            or not (1.0 <= float(nw) <= 1000.0 and 1.0 <= float(nh) <= 1000.0)
        ):
            raise ValueError("Grounding box dimensions w and h must be finite numbers within 1..1000.")
        raw_sw = payload.get("screen_width")
        raw_sh = payload.get("screen_height")
        explicit_w: int | None = None
        explicit_h: int | None = None
        if raw_sw is not None:
            if isinstance(raw_sw, bool) or not isinstance(raw_sw, (int, float)) or not math.isfinite(raw_sw):
                raise ValueError("screen_width must be a finite number.")
            explicit_w = int(round(raw_sw))
        if raw_sh is not None:
            if isinstance(raw_sh, bool) or not isinstance(raw_sh, (int, float)) or not math.isfinite(raw_sh):
                raise ValueError("screen_height must be a finite number.")
            explicit_h = int(round(raw_sh))
        px, py, mapped = self.map_normalized_coords(
            nx,
            ny,
            width=explicit_w,
            height=explicit_h,
        )
        raw_label = re.sub(r"[\x00-\x1f\x7f]+", " ", str(payload.get("label", "Target"))).strip()[:80]
        raw_kind = str(payload.get("kind", "box")).strip().lower()
        kind = raw_kind if raw_kind in ("circle", "box", "arrow") else "box"
        ox = max(0.0, min(0.999, float(nx) / 1000.0))
        oy = max(0.0, min(0.999, float(ny) / 1000.0))
        ow = max(0.001, min(1.0 - ox, float(nw) / 1000.0))
        oh = max(0.001, min(1.0 - oy, float(nh) / 1000.0))
        sw = mapped["screen"]["width"]
        sh = mapped["screen"]["height"]
        record = {
            "ok": True,
            "normalized": {"x": float(nx), "y": float(ny), "w": float(nw), "h": float(nh)},
            "pixel": {
                "x": px,
                "y": py,
                "w": max(1, int(round(ow * sw))),
                "h": max(1, int(round(oh * sh))),
            },
            "screen": mapped["screen"],
            "annotation": {
                "id": f"ground-{int(time.time() * 1000)}",
                "x": ox,
                "y": oy,
                "w": ow,
                "h": oh,
                "label": redact_secrets(raw_label),
                "kind": kind,
                "color": "#34e1a1",
                "durationMs": 4000,
                "createdAt": int(time.time() * 1000),
            },
            "recorded_at": time.time(),
        }
        with self.lock:
            self.last_highlight = record
        return record

    def _append_frame_record(self, raw: bytes, active_window: str | None = None) -> dict[str, Any]:
        digest = hashlib.sha256(raw).hexdigest()
        now = time.time()
        buffered_bytes = raw if len(raw) <= MAX_BUFFERED_FRAME_BYTES else b""
        sw, sh, _ = self.get_screen_resolution()
        safe_win = redact_secrets(active_window)[:160] if active_window else None
        with self.lock:
            self.frame_seq += 1
            entry = {
                "seq": self.frame_seq,
                "ts": now,
                "sha256": digest,
                "bytes_len": len(raw),
                "image_buffered": bool(buffered_bytes),
                "active_window": safe_win,
                "screen_width": sw,
                "screen_height": sh,
                "normalized_bounds": {"minX": 0, "minY": 0, "maxX": 1000, "maxY": 1000},
                "_bytes": buffered_bytes,
            }
            if len(self.frame_buffer) == self.frame_buffer.maxlen and self.frame_buffer:
                dropped = self.frame_buffer.popleft()
                self._frame_buffer_bytes = max(0, self._frame_buffer_bytes - len(dropped.get("_bytes", b"")))
            while self.frame_buffer and (self._frame_buffer_bytes + len(buffered_bytes)) > MAX_FRAME_BUFFER_TOTAL_BYTES:
                dropped = self.frame_buffer.popleft()
                self._frame_buffer_bytes = max(0, self._frame_buffer_bytes - len(dropped.get("_bytes", b"")))
            self.frame_buffer.append(entry)
            self._frame_buffer_bytes += len(buffered_bytes)
            self.last_frame_sha256 = digest
            self.last_frame_ts = now
            self.portal_bridge.update_frame_metadata(
                active_window=safe_win,
                screen_width=sw,
                screen_height=sh,
            )
            return {k: v for k, v in entry.items() if k != "_bytes"}

    def get_frame_buffer_metadata(self, include_latest_image: bool = False) -> dict[str, Any]:
        with self.lock:
            entries = [{k: v for k, v in e.items() if k != "_bytes"} for e in self.frame_buffer]
            raw_latest = self.frame_buffer[-1]["_bytes"] if (include_latest_image and self.frame_buffer) else b""
            latest_bytes = raw_latest if raw_latest else None
            active = self.frame_stream_active
            buffered_total = self._frame_buffer_bytes
            mode = self._resolve_action_speed()
            profile = dict(ACTION_SPEED_PROFILES.get(mode, ACTION_SPEED_PROFILES["balanced"]))
        out: dict[str, Any] = {
            "ok": True,
            "active": active,
            "pacing_mode": mode,
            "capture_fps": profile.get("capture_fps", 1.5),
            "buffer_size": len(entries),
            "buffer_capacity": self.frame_buffer.maxlen,
            "buffer_bytes": buffered_total,
            "buffer_bytes_cap": MAX_FRAME_BUFFER_TOTAL_BYTES,
            "frames": entries,
        }
        if latest_bytes is not None:
            out["latest_image_data_url"] = f"data:image/png;base64,{base64.b64encode(latest_bytes).decode('ascii')}"
        return out

    def start_frame_stream(self, mode: str = "full", pacing: str | None = None) -> dict[str, Any]:
        if mode not in ("full", "window"):
            raise ValueError("mode must be 'full' or 'window'.")
        if pacing is not None:
            self.set_pacing_mode(pacing)
        with self.lock:
            if self.frame_stream_active and self._frame_stream_thread and self._frame_stream_thread.is_alive():
                return self.get_frame_buffer_metadata()
            self._frame_stream_stop.clear()
            self.frame_stream_active = True
            self._frame_stream_id += 1
            stream_id = self._frame_stream_id
            start_gen = self.cancel_generation

        def _loop() -> None:
            while not self._frame_stream_stop.is_set():
                with self.lock:
                    if (
                        self.cancel_generation != start_gen
                        or not self.frame_stream_active
                        or self._frame_stream_id != stream_id
                    ):
                        break
                    interval = float(self._action_speed_profile().get("frame_interval_s", 0.67))
                tmp_path: Path | None = None
                try:
                    tmp_path = self._capture_temp_png(mode=mode, max_width=1024)
                    raw = tmp_path.read_bytes()
                    win = self._get_active_window_title()
                    with self.lock:
                        still_valid = self.cancel_generation == start_gen and self._frame_stream_id == stream_id
                    if still_valid:
                        self._append_frame_record(raw, active_window=win)
                except Exception:
                    pass
                finally:
                    if tmp_path is not None:
                        tmp_path.unlink(missing_ok=True)
                self._frame_stream_stop.wait(timeout=max(0.15, interval))
            with self.lock:
                if self._frame_stream_id == stream_id:
                    self.frame_stream_active = False

        thread = threading.Thread(target=_loop, name="ultron-frame-stream", daemon=True)
        with self.lock:
            self._frame_stream_thread = thread
        thread.start()
        return self.get_frame_buffer_metadata()

    def stop_frame_stream(self) -> bool:
        self._frame_stream_stop.set()
        with self.lock:
            was_active = self.frame_stream_active
            self.frame_stream_active = False
        return was_active

    def verify_frame_change(
        self,
        prev_sha256: str | None,
        mode: str = "full",
        max_retries: int | None = None,
        delay_s: float | None = None,
    ) -> dict[str, Any]:
        """Closed-loop post-action verification checking whether the screen frame hash changed."""
        profile = self._action_speed_profile()
        retries = int(profile.get("verify_retries", 2) if max_retries is None else max(0, min(5, max_retries)))
        wait_s = float(profile.get("verify_delay_s", 0.2) if delay_s is None else max(0.0, min(2.0, delay_s)))
        with self.lock:
            start_gen = self.cancel_generation

        last_digest = prev_sha256
        for attempt in range(retries + 1):
            with self.lock:
                if self.cancel_generation != start_gen:
                    return {
                        "ok": False,
                        "cancelled": True,
                        "changed": False,
                        "attempts": attempt,
                        "prev_sha256": prev_sha256,
                        "post_sha256": last_digest,
                    }
            if wait_s > 0:
                self._wait_cancellable(wait_s, start_gen)
                with self.lock:
                    if self.cancel_generation != start_gen:
                        return {
                            "ok": False,
                            "cancelled": True,
                            "changed": False,
                            "attempts": attempt,
                            "prev_sha256": prev_sha256,
                            "post_sha256": last_digest,
                        }
            tmp_path: Path | None = None
            try:
                tmp_path = self._capture_temp_png(mode=mode, max_width=1024)
                raw = tmp_path.read_bytes()
            except Exception as exc:
                return {
                    "ok": False,
                    "changed": False,
                    "attempts": attempt + 1,
                    "prev_sha256": prev_sha256,
                    "post_sha256": last_digest,
                    "error": redact_secrets(str(exc)),
                }
            finally:
                if tmp_path is not None:
                    tmp_path.unlink(missing_ok=True)
            rec = self._append_frame_record(raw, active_window=self._get_active_window_title())
            last_digest = rec["sha256"]
            if prev_sha256 is None or last_digest != prev_sha256:
                return {
                    "ok": True,
                    "changed": True,
                    "attempts": attempt + 1,
                    "prev_sha256": prev_sha256,
                    "post_sha256": last_digest,
                }
        return {
            "ok": True,
            "changed": False,
            "attempts": retries + 1,
            "prev_sha256": prev_sha256,
            "post_sha256": last_digest,
        }

    def register_escape_press(self, ts: float | None = None) -> dict[str, Any]:
        """Double-tap Escape within 600ms acts as an immediate hardware kill switch."""
        now = time.monotonic() if ts is None else float(ts)
        with self.lock:
            prev = self._last_escape_ts
            self._last_escape_ts = now
            window = self._escape_double_tap_window_s
        if prev > 0.0 and 0.0 <= (now - prev) <= window:
            with self.lock:
                self._last_escape_ts = 0.0
            stopped = self.stop_all("Double-tap Escape kill switch", source="double_esc")
            stopped["triggered"] = True
            return stopped
        return {"ok": True, "triggered": False, "source": "double_esc", "message": "First Escape recorded."}

    def _wait_cancellable(self, seconds: float, start_gen: int) -> bool:
        """Sleep up to `seconds` in short slices, returning False immediately if cancelled."""
        deadline = time.monotonic() + max(0.0, seconds)
        while True:
            with self.lock:
                if self.cancel_generation != start_gen:
                    return False
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                return True
            self._cancel_event.wait(timeout=min(0.025, remaining))

    def check_physical_mouse_abort(
        self,
        x: float,
        y: float,
        threshold_px: float = 65.0,
        ts: float | None = None,
    ) -> dict[str, Any]:
        """Abort active HID automation if the user physically moves the pointer beyond threshold."""
        if (
            isinstance(x, bool)
            or isinstance(y, bool)
            or not isinstance(x, (int, float))
            or not isinstance(y, (int, float))
            or not math.isfinite(x)
            or not math.isfinite(y)
        ):
            raise ValueError("Pointer coordinates x and y must be finite numbers.")
        if (
            isinstance(threshold_px, bool)
            or not isinstance(threshold_px, (int, float))
            or not math.isfinite(threshold_px)
            or not (10.0 <= float(threshold_px) <= 2000.0)
        ):
            raise ValueError("threshold_px must be a finite number between 10 and 2000.")
        now = time.monotonic() if ts is None else float(ts)
        with self.lock:
            last_pos = self._last_agent_pointer
            last_ts = self._last_agent_pointer_ts
        if last_pos is None or (now - last_ts) > 5.0:
            return {"ok": True, "triggered": False, "delta_px": 0.0}
        delta = math.hypot(float(x) - last_pos[0], float(y) - last_pos[1])
        if delta >= float(threshold_px):
            stopped = self.stop_all(
                f"Physical mouse movement detected ({int(round(delta))}px).",
                source="physical_mouse",
            )
            stopped["triggered"] = True
            stopped["delta_px"] = round(delta, 1)
            return stopped
        return {"ok": True, "triggered": False, "delta_px": round(delta, 1)}

    def verify_token(self, auth_header: str | None) -> bool:
        if not auth_header or not auth_header.startswith("Bearer "):
            return False
        provided = auth_header[7:].strip()
        if not provided:
            return False
        return hmac.compare_digest(provided, self.token)

    def _release_stuck_inputs(self) -> bool:
        """Safely release any potentially held modifier keys or mouse buttons on cancel/failure."""
        released = False
        session = os.environ.get("XDG_SESSION_TYPE", "").lower()
        if shutil.which("ydotool"):
            env = self._ydotool_env()
            # Release common modifier keys (Ctrl, Shift, Alt, Super) in evdev up state (:0)
            try:
                subprocess.run(
                    ["ydotool", "key", "29:0", "42:0", "56:0", "125:0"],
                    shell=False,
                    env=env,
                    timeout=1.5,
                    check=False,
                    stdout=subprocess.DEVNULL,
                    stderr=subprocess.DEVNULL,
                )
                released = True
            except Exception:
                pass
            # Release left/right/middle mouse buttons (ydotool button-up flags: 0x80..0x82)
            for btn in ("0x80", "0x81", "0x82"):
                try:
                    subprocess.run(
                        ["ydotool", "click", btn],
                        shell=False,
                        env=env,
                        timeout=1.0,
                        check=False,
                        stdout=subprocess.DEVNULL,
                        stderr=subprocess.DEVNULL,
                    )
                    released = True
                except Exception:
                    pass
        if shutil.which("xdotool") and session != "wayland":
            for mod in ("Control_L", "Shift_L", "Alt_L", "Super_L"):
                try:
                    subprocess.run(["xdotool", "keyup", mod], shell=False, timeout=1.0, check=False, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
                    released = True
                except Exception:
                    pass
            for btn in ("1", "2", "3"):
                try:
                    subprocess.run(["xdotool", "mouseup", btn], shell=False, timeout=1.0, check=False, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
                    released = True
                except Exception:
                    pass
        if released:
            with self.lock:
                self.held_keys_released_count += 1
        return released

    def stop_all(self, reason: str = "User Stop", source: str = "api_stop") -> dict[str, Any]:
        stream_was_active = self.stop_frame_stream()
        terminated = 0
        with self.lock:
            self.cancel_generation += 1
            gen = self.cancel_generation
            procs = list(self.active_procs)
            self.active_procs.clear()
            cleared_hid = len(self._queued_hid_actions)
            self._queued_hid_actions.clear()
            self._last_agent_pointer = None
            self.frame_buffer.clear()
            self._frame_buffer_bytes = 0
            self.last_highlight = None
            self.last_abort_signal = {
                "source": redact_secrets(source)[:40],
                "reason": redact_secrets(reason)[:160],
                "generation": gen,
                "ts": time.time(),
            }
            self._cancel_event.set()
            self._cancel_event.clear()
        for proc in procs:
            try:
                proc.terminate()
                terminated += 1
            except Exception:
                pass
        released_inputs = self._release_stuck_inputs()
        portal_revocation = self.portal_bridge.revoke_session(reason, invoke_fallback=False)
        wake_status = self.wake_word.reset_to_off(reason)
        wake_listener_stop = self.wake_listener.stop()
        self.routines.abort()
        worker_stop = self.workers.stop()
        sys_guard_stop = self.system_guard.stop()
        return {
            "ok": True,
            "verified": True,
            "generation": gen,
            "source": redact_secrets(source)[:40],
            "terminated_processes": terminated,
            "cleared_hid_actions": cleared_hid,
            "frame_stream_stopped": stream_was_active,
            "inputs_released": released_inputs,
            "portal_revoked": bool(portal_revocation.get("portal_revoked", True)),
            "portal": portal_revocation,
            "wake_word": wake_status,
            "wake_listener_stopped": bool(wake_listener_stop.get("stopped", True)),
            "system_guard_stopped": bool(sys_guard_stop.get("stopped", True)),
            "workers_stopped": worker_stop.get("stopped", []),
            "reason": redact_secrets(reason),
        }

    def run_cmd(
        self,
        cmd: list[str],
        timeout: float = 10.0,
        input_text: str | None = None,
        env: dict[str, str] | None = None,
        cwd: str | None = None,
    ) -> tuple[int, str, str]:
        with self.lock:
            start_gen = self.cancel_generation
        proc = subprocess.Popen(
            cmd,
            shell=False,
            cwd=cwd,
            stdin=subprocess.PIPE if input_text is not None else subprocess.DEVNULL,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            env=env,
        )
        with self.lock:
            self.active_procs.add(proc)
        try:
            stdout, stderr = proc.communicate(input=input_text, timeout=timeout)
            with self.lock:
                if self.cancel_generation != start_gen:
                    raise InterruptedError("Command cancelled by priority Stop.")
            return proc.returncode, stdout or "", stderr or ""
        except subprocess.TimeoutExpired as exc:
            proc.kill()
            proc.communicate()
            raise TimeoutError(f"Desktop command timed out after {timeout:.1f}s.") from exc
        finally:
            with self.lock:
                self.active_procs.discard(proc)

    def probe_capabilities(self) -> dict[str, Any]:
        session_type = os.environ.get("XDG_SESSION_TYPE", "unknown").lower()
        desktop = os.environ.get("XDG_CURRENT_DESKTOP", "unknown")
        bins = {
            name: bool(shutil.which(name))
            for name in (
                "gnome-screenshot",
                "grim",
                "spectacle",
                "tesseract",
                "ydotool",
                "xdotool",
                "wl-copy",
                "wl-paste",
                "xclip",
                "xsel",
                "playerctl",
                "wpctl",
                "pactl",
                "brightnessctl",
                "loginctl",
                "systemctl",
                "nmcli",
                "rfkill",
                "bluetoothctl",
                "pkill",
                "wmctrl",
                "gdbus",
                "xdg-open",
                "gtk-launch",
                "gio",
                "ffmpeg",
                "convert",
            )
        }
        has_pyatspi = importlib.util.find_spec("pyatspi") is not None
        has_pillow = importlib.util.find_spec("PIL") is not None
        ocr_languages: list[str] = []
        if bins["tesseract"]:
            try:
                rc, out, _ = self.run_cmd(["tesseract", "--list-langs"], timeout=3.0)
                if rc == 0:
                    ocr_languages = [line.strip() for line in out.splitlines()[1:] if line.strip()]
            except Exception:
                ocr_languages = []

        backlight_devices = self._list_sysfs_backlights()
        socket_status = self._inspect_ydotool_socket()
        ydotool_socket_ready = bool(socket_status["ready"])
        detected_session = self._detect_session_type()
        window_backend = (
            "gnome-shell-dbus"
            if detected_session == "wayland" and bins["gdbus"]
            else ("wmctrl" if bins["wmctrl"] else "unavailable")
        )
        return {
            "platform": platform.system().lower(),
            "desktop_session": detected_session,
            "desktop_environment": desktop,
            "tools_installed": bins,
            "ydotool_socket": self.ydotool_socket,
            "ydotool_socket_ready": ydotool_socket_ready,
            "ydotool_socket_status": socket_status,
            "backlight_devices": [d["name"] for d in backlight_devices],
            "pyatspi_available": has_pyatspi,
            "pillow_resize_available": has_pillow,
            "ocr_languages": ocr_languages,
            "tamil_ocr_ready": "tam" in ocr_languages,
            "screen_capture_ready": bins["gnome-screenshot"] or bins["grim"] or bins["spectacle"],
            "input_control_ready": bins["ydotool"] or (bins["xdotool"] and detected_session != "wayland"),
            "window_control_backend": window_backend,
            "clipboard_ready": (bins["wl-copy"] and bins["wl-paste"]) or bins["xclip"] or bins["xsel"],
            "brightness_ready": bool(backlight_devices) or bins["brightnessctl"] or bool(shutil.which("gdbus")),
            "media_ready": bins["playerctl"] or bins["wpctl"] or bins["pactl"],
            "lock_ready": bins["loginctl"],
            "action_speed": self._resolve_action_speed(),
            "action_speed_profile": self._action_speed_profile(),
            "pacing_modes": ["deliberate", "balanced", "high_speed"],
            "frame_stream_active": self.frame_stream_active,
            "frame_buffer_size": len(self.frame_buffer),
            "portal": self.portal_bridge.get_status(),
            "portal_capabilities": detect_portal_capabilities(),
            "wake_word": self.wake_word.get_status(),
            "allowlisted_operations": sorted(ALLOWED_TOOLS),
        }

    def _detect_session_type(self) -> str:
        session = os.environ.get("XDG_SESSION_TYPE", "").strip().lower()
        if session in ("wayland", "x11"):
            return session
        if os.environ.get("WAYLAND_DISPLAY", "").strip():
            return "wayland"
        if os.environ.get("DISPLAY", "").strip():
            return "x11"
        return session or "unknown"

    def _gnome_shell_eval(self, js_code: str) -> tuple[bool, str, str]:
        """Call org.gnome.Shell.Eval via gdbus without a shell; handles GNOME Wayland restrictions."""
        if not shutil.which("gdbus"):
            return False, "", "gdbus is not installed."
        rc, out, err = self.run_cmd(
            [
                "gdbus",
                "call",
                "--session",
                "--dest",
                "org.gnome.Shell",
                "--object-path",
                "/org/gnome/Shell",
                "--method",
                "org.gnome.Shell.Eval",
                js_code,
            ],
            timeout=3.5,
        )
        if rc != 0:
            return False, "", err.strip() or f"gdbus failed with exit code {rc}"
        stripped = out.strip()
        m = re.match(r"^\((true|false),\s*(['\"])(.*)\2\)$", stripped, re.DOTALL)
        if not m:
            return False, "", stripped or "Unexpected GNOME Shell D-Bus response."
        ok_flag = m.group(1) == "true"
        quote_char = m.group(2)
        payload = m.group(3)
        payload = payload.replace(f"\\{quote_char}", quote_char).replace("\\\\", "\\")
        if not ok_flag:
            return False, payload, "GNOME Shell Eval disabled by compositor security policy."
        return True, payload, ""

    def _window_match_terms(self, title: str) -> list[str]:
        raw = title.strip().lower()
        terms = [raw]
        synonyms: dict[str, tuple[str, ...]] = {
            "vs code": ("visual studio code", "code"),
            "vscode": ("visual studio code", "vs code", "code"),
            "chrome": ("google chrome", "google-chrome", "chromium"),
            "google chrome": ("chrome", "google-chrome"),
            "firefox": ("mozilla firefox", "firefox"),
            "terminal": ("gnome-terminal", "terminal"),
            "files": ("nautilus", "files"),
        }
        for extra in synonyms.get(raw, ()):
            if extra not in terms:
                terms.append(extra)
        return terms

    def _list_windows(self) -> dict[str, Any]:
        session = self._detect_session_type()
        gnome_error = ""

        if session == "wayland" or shutil.which("gdbus"):
            if session == "wayland" or not shutil.which("wmctrl"):
                js = (
                    "JSON.stringify(global.get_window_actors().map(a => { "
                    "const w = a.meta_window; "
                    "return { id: String(w.get_id()), title: w.get_title() || '', "
                    "wm_class: w.get_wm_class() || '', focused: Boolean(w.has_focus()) }; }))"
                )
                ok, payload, err = self._gnome_shell_eval(js)
                if ok:
                    try:
                        parsed = json.loads(payload)
                        if isinstance(parsed, list):
                            windows = [
                                (
                                    f"{w.get('title') or w.get('wm_class') or 'Untitled'}"
                                    + (" [focused]" if w.get("focused") else "")
                                )
                                for w in parsed
                                if isinstance(w, dict)
                            ]
                            return {
                                "ok": True,
                                "verified": True,
                                "session": session,
                                "backend": "gnome-shell-dbus",
                                "windows": windows,
                                "window_details": parsed,
                                "message": f"Found {len(windows)} window(s) via GNOME Shell.",
                            }
                    except json.JSONDecodeError:
                        gnome_error = "GNOME Shell returned malformed window metadata."
                else:
                    gnome_error = err

        if shutil.which("wmctrl"):
            rc, out, err = self.run_cmd(["wmctrl", "-l"], timeout=4.0)
            if rc == 0:
                windows = [line.strip() for line in out.splitlines() if line.strip()]
                return {
                    "ok": True,
                    "verified": True,
                    "session": session,
                    "backend": "wmctrl",
                    "windows": windows,
                    "message": f"Found {len(windows)} window(s) via wmctrl.",
                }
            wmctrl_err = err.strip() or "wmctrl failed."
            if gnome_error:
                raise RuntimeError(
                    f"GNOME Wayland restricted window introspection ({gnome_error}) and wmctrl fallback failed ({wmctrl_err})."
                )
            raise RuntimeError(wmctrl_err)

        if session == "wayland":
            raise RuntimeError(
                f"Window listing on GNOME Wayland is restricted ({gnome_error or 'org.gnome.Shell.Eval unavailable'}) and wmctrl is not installed for XWayland."
            )
        raise RuntimeError("Listing windows requires gdbus (GNOME) or wmctrl (X11/XWayland).")

    def _focus_window(self, title: str) -> dict[str, Any]:
        if not title or len(title) > 200 or "\x00" in title:
            raise ValueError("focus_window.title is invalid.")

        session = self._detect_session_type()
        terms = self._window_match_terms(title)
        gnome_error = ""

        if session == "wayland" or not shutil.which("wmctrl"):
            if shutil.which("gdbus"):
                terms_json = json.dumps(terms)
                js = (
                    f"(() => {{ const terms = {terms_json}; "
                    "const actors = global.get_window_actors(); "
                    "for (const a of actors) { "
                    "const w = a.meta_window; "
                    "const t = (w.get_title() || '').toLowerCase(); "
                    "const c = (w.get_wm_class() || '').toLowerCase(); "
                    "if (terms.some(q => t.includes(q) || c.includes(q))) { "
                    "w.activate(global.get_current_time()); "
                    "return JSON.stringify({ found: true, title: w.get_title() || '', wm_class: w.get_wm_class() || '' }); "
                    "} } return JSON.stringify({ found: false }); })()"
                )
                ok, payload, err = self._gnome_shell_eval(js)
                if ok:
                    try:
                        res = json.loads(payload)
                        if isinstance(res, dict) and res.get("found"):
                            matched_name = res.get("title") or res.get("wm_class") or title
                            return {
                                "ok": True,
                                "verified": True,
                                "session": session,
                                "backend": "gnome-shell-dbus",
                                "window": res,
                                "message": f"Focused window '{matched_name}' via GNOME Shell.",
                            }
                        raise RuntimeError(f"No open GNOME window matching '{title}' was found.")
                    except json.JSONDecodeError:
                        gnome_error = "GNOME Shell returned malformed activation response."
                else:
                    gnome_error = err

        if shutil.which("wmctrl"):
            for candidate in terms:
                rc, _, err = self.run_cmd(["wmctrl", "-a", candidate], timeout=4.0)
                if rc == 0:
                    return {
                        "ok": True,
                        "verified": True,
                        "session": session,
                        "backend": "wmctrl",
                        "message": f"Focused window matching '{title}' via wmctrl.",
                    }
            wmctrl_err = err.strip() if "err" in locals() and err.strip() else f"Could not focus window '{title}'."
            if gnome_error:
                raise RuntimeError(
                    f"GNOME Wayland restricted window focus ({gnome_error}) and wmctrl could not activate '{title}' ({wmctrl_err})."
                )
            raise RuntimeError(wmctrl_err)

        if session == "wayland":
            raise RuntimeError(
                f"Cannot focus '{title}' on GNOME Wayland: {gnome_error or 'org.gnome.Shell.Eval is disabled'} and wmctrl is unavailable."
            )
        raise RuntimeError("Window focusing requires gdbus (GNOME) or wmctrl (X11/XWayland).")

    def _list_sysfs_backlights(self) -> list[dict[str, Any]]:
        """Discover Linux backlight devices under /sys/class/backlight (or injected test sysfs root)."""
        devices: list[dict[str, Any]] = []
        if not self.backlight_dir.exists() or not self.backlight_dir.is_dir():
            return devices
        try:
            entries = sorted(self.backlight_dir.iterdir(), key=lambda p: p.name)
        except OSError:
            return devices
        for dev in entries:
            if not dev.is_dir():
                continue
            bright_file = dev / "brightness"
            max_file = dev / "max_brightness"
            actual_file = dev / "actual_brightness"
            if bright_file.exists() and max_file.exists():
                devices.append(
                    {
                        "name": dev.name,
                        "dir": dev,
                        "brightness_file": bright_file,
                        "actual_file": actual_file if actual_file.exists() else bright_file,
                        "max_file": max_file,
                        "writable": os.access(bright_file, os.W_OK),
                    }
                )
        # Prefer intel_backlight / amdgpu_bl / acpi_video0 order if multiple exist
        devices.sort(key=lambda d: (0 if "intel" in d["name"] or "amdgpu" in d["name"] else 1, d["name"]))
        return devices

    def _read_gnome_dbus_brightness(self) -> dict[str, Any] | None:
        """Read screen brightness via GNOME SettingsDaemon D-Bus (gdbus or dbus-next)."""
        if shutil.which("gdbus"):
            rc, out, _ = self.run_cmd(
                [
                    "gdbus",
                    "call",
                    "--session",
                    "--dest",
                    "org.gnome.SettingsDaemon.Power",
                    "--object-path",
                    "/org/gnome/SettingsDaemon/Power",
                    "--method",
                    "org.freedesktop.DBus.Properties.Get",
                    "org.gnome.SettingsDaemon.Power.Screen",
                    "Brightness",
                ],
                timeout=3.0,
            )
            if rc == 0:
                m = re.search(r"(?:int32|uint32|int64|double)\s+(-?\d+)", out) or re.search(r"(-?\d+)\s*>", out) or re.search(r"(-?\d+)", out)
                if m and int(m.group(1)) >= 0:
                    return {
                        "ok": True,
                        "backend": "gnome-gdbus",
                        "device": "gnome-screen",
                        "percent": max(0, min(100, int(m.group(1)))),
                        "writable": True,
                    }
        if importlib.util.find_spec("dbus_next") is not None and os.environ.get("DBUS_SESSION_BUS_ADDRESS"):
            try:
                import asyncio
                from dbus_next.aio import MessageBus  # type: ignore

                async def _get_pct() -> int | None:
                    bus = await MessageBus().connect()
                    try:
                        intro = await bus.introspect(
                            "org.gnome.SettingsDaemon.Power",
                            "/org/gnome/SettingsDaemon/Power",
                        )
                        proxy = bus.get_proxy_object(
                            "org.gnome.SettingsDaemon.Power",
                            "/org/gnome/SettingsDaemon/Power",
                            intro,
                        )
                        iface = proxy.get_interface("org.gnome.SettingsDaemon.Power.Screen")
                        val = await iface.get_brightness()
                        return int(val)
                    finally:
                        bus.disconnect()

                val = asyncio.run(_get_pct())
                if val is not None and val >= 0:
                    return {
                        "ok": True,
                        "backend": "gnome-dbus-next",
                        "device": "gnome-screen",
                        "percent": max(0, min(100, int(val))),
                        "writable": True,
                    }
            except Exception:
                return None
        return None

    def _set_gnome_dbus_brightness(self, target_percent: int) -> tuple[bool, str, str]:
        """Set screen brightness via GNOME SettingsDaemon D-Bus (gdbus or dbus-next). Returns (ok, backend, err)."""
        last_err = ""
        if shutil.which("gdbus"):
            rc, _, err = self.run_cmd(
                [
                    "gdbus",
                    "call",
                    "--session",
                    "--dest",
                    "org.gnome.SettingsDaemon.Power",
                    "--object-path",
                    "/org/gnome/SettingsDaemon/Power",
                    "--method",
                    "org.freedesktop.DBus.Properties.Set",
                    "org.gnome.SettingsDaemon.Power.Screen",
                    "Brightness",
                    f"<int32 {int(target_percent)}>",
                ],
                timeout=3.0,
            )
            if rc == 0:
                return True, "gnome-gdbus", ""
            last_err = err.strip() or f"gdbus exited with code {rc}"

        if importlib.util.find_spec("dbus_next") is not None and os.environ.get("DBUS_SESSION_BUS_ADDRESS"):
            try:
                import asyncio
                from dbus_next.aio import MessageBus  # type: ignore

                async def _set_pct() -> None:
                    bus = await MessageBus().connect()
                    try:
                        intro = await bus.introspect(
                            "org.gnome.SettingsDaemon.Power",
                            "/org/gnome/SettingsDaemon/Power",
                        )
                        proxy = bus.get_proxy_object(
                            "org.gnome.SettingsDaemon.Power",
                            "/org/gnome/SettingsDaemon/Power",
                            intro,
                        )
                        iface = proxy.get_interface("org.gnome.SettingsDaemon.Power.Screen")
                        await iface.set_brightness(int(target_percent))
                    finally:
                        bus.disconnect()

                asyncio.run(_set_pct())
                return True, "gnome-dbus-next", ""
            except Exception as exc:
                last_err = f"{last_err}; dbus-next: {exc}".strip("; ")
        return False, "gnome-gdbus", last_err or "GNOME SettingsDaemon D-Bus unavailable"

    def _read_brightnessctl_state(self) -> dict[str, Any] | None:
        if not shutil.which("brightnessctl"):
            return None
        rc, out, err = self.run_cmd(["brightnessctl", "-m"], timeout=3.0)
        if rc == 0 and out.strip():
            parts = out.strip().splitlines()[0].split(",")
            if len(parts) >= 5:
                dev_name = parts[0].strip()
                pct_str = parts[3].strip().rstrip("%")
                if pct_str.isdigit():
                    return {
                        "ok": True,
                        "backend": "brightnessctl",
                        "device": dev_name,
                        "percent": max(0, min(100, int(pct_str))),
                        "raw": int(parts[2]) if parts[2].isdigit() else None,
                        "max_raw": int(parts[4]) if parts[4].isdigit() else None,
                        "writable": True,
                    }
        if "permission denied" in err.lower():
            return {
                "ok": False,
                "status": "permission_required",
                "backend": "brightnessctl",
                "error": "Permission denied accessing backlight device via brightnessctl.",
            }
        return None

    def _read_brightness_state(self, *, prefer_backend: str | None = None) -> dict[str, Any]:
        """Read current brightness percentage from Linux sysfs, brightnessctl, or GNOME SettingsDaemon."""
        is_system_backlight = self.backlight_dir == Path("/sys/class/backlight")

        if prefer_backend == "brightnessctl" and is_system_backlight:
            bctl = self._read_brightnessctl_state()
            if bctl and bctl.get("ok"):
                return bctl
        if prefer_backend in ("gnome-gdbus", "gnome-dbus-next") and is_system_backlight:
            gnome = self._read_gnome_dbus_brightness()
            if gnome and gnome.get("ok"):
                return gnome

        sysfs_devs = self._list_sysfs_backlights()
        if sysfs_devs:
            dev = sysfs_devs[0]
            try:
                max_val = int(dev["max_file"].read_text(encoding="utf-8").strip())
                cur_val = int(dev["actual_file"].read_text(encoding="utf-8").strip())
                if max_val <= 0:
                    raise RuntimeError(f"Invalid max_brightness ({max_val}) on backlight device '{dev['name']}'.")
                pct = int(round((cur_val / float(max_val)) * 100.0))
                return {
                    "ok": True,
                    "backend": "sysfs",
                    "device": dev["name"],
                    "raw": cur_val,
                    "max_raw": max_val,
                    "percent": max(0, min(100, pct)),
                    "writable": dev["writable"],
                    "device_meta": dev,
                }
            except PermissionError as exc:
                if not is_system_backlight:
                    return {
                        "ok": False,
                        "status": "permission_required",
                        "device": dev["name"],
                        "backend": "sysfs",
                        "error": f"Permission denied reading backlight device '{dev['name']}': {exc}",
                    }
            except Exception as exc:
                if not is_system_backlight:
                    return {
                        "ok": False,
                        "status": "failed",
                        "device": dev["name"],
                        "backend": "sysfs",
                        "error": f"Failed reading backlight device '{dev['name']}': {exc}",
                    }

        # Fallback 2: brightnessctl (only when using default system sysfs path)
        if is_system_backlight:
            bctl = self._read_brightnessctl_state()
            if bctl and bctl.get("ok"):
                return bctl

        # Fallback 3: GNOME SettingsDaemon Power D-Bus (Wayland GNOME laptop displays)
        if is_system_backlight:
            gnome = self._read_gnome_dbus_brightness()
            if gnome and gnome.get("ok"):
                return gnome

        if is_system_backlight:
            bctl = self._read_brightnessctl_state()
            if bctl and not bctl.get("ok"):
                return bctl

        return {
            "ok": False,
            "status": "device_missing",
            "backend": "none",
            "error": f"No supported Linux backlight device found in '{self.backlight_dir}', and neither brightnessctl nor GNOME SettingsDaemon Power screen brightness is available.",
        }

    def _apply_and_verify_brightness(
        self,
        *,
        target_percent: int | None = None,
        relative_direction: str | None = None,
        relative_amount: int | None = None,
    ) -> dict[str, Any]:
        """Try non-root brightness backends in order: brightnessctl -> GNOME D-Bus -> sysfs write; then verify."""
        is_system_backlight = self.backlight_dir == Path("/sys/class/backlight")
        before = self._read_brightness_state()
        if not before.get("ok"):
            return {
                "ok": False,
                "verified": False,
                "status": before.get("status", "failed"),
                "device": before.get("device"),
                "backend": before.get("backend", "none"),
                "error": before.get("error", "Could not detect a Linux brightness device."),
                "message": before.get("error", "Could not detect a Linux brightness device."),
            }

        before_pct = int(before["percent"])
        device_name = str(before.get("device") or "backlight")

        if relative_direction is not None and relative_amount is not None:
            delta = relative_amount if relative_direction == "increase" else -relative_amount
            computed_target = max(5, min(100, before_pct + delta))
            bctl_arg = f"+{relative_amount}%" if relative_direction == "increase" else f"{relative_amount}%-"
        elif target_percent is not None:
            computed_target = max(5, min(100, int(round(target_percent))))
            delta = computed_target - before_pct
            bctl_arg = f"{computed_target}%"
        else:
            raise ValueError("Either target_percent or relative_direction + relative_amount is required.")

        applied_backend: str | None = None
        attempt_errors: list[str] = []
        saw_permission_error = False

        # Method 1: brightnessctl (non-root when video/logind ACLs or udev are present, shell=False)
        if is_system_backlight and shutil.which("brightnessctl"):
            rc, _, err = self.run_cmd(["brightnessctl", "set", bctl_arg], timeout=3.0)
            if rc == 0:
                applied_backend = "brightnessctl"
            else:
                msg = err.strip() or f"brightnessctl exited with code {rc}"
                attempt_errors.append(f"brightnessctl: {msg}")
                if "permission denied" in msg.lower() or "eacces" in msg.lower():
                    saw_permission_error = True

        # Method 2: GNOME SettingsDaemon Power D-Bus (works natively on Ubuntu GNOME Wayland without video group)
        if applied_backend is None and is_system_backlight:
            gnome_ok, gnome_backend, gnome_err = self._set_gnome_dbus_brightness(computed_target)
            if gnome_ok:
                applied_backend = gnome_backend
            elif gnome_err and "unavailable" not in gnome_err.lower():
                attempt_errors.append(f"{gnome_backend}: {gnome_err}")
                if "permission denied" in gnome_err.lower() or "access denied" in gnome_err.lower():
                    saw_permission_error = True

        # Method 3: Direct write to /sys/class/backlight/<device>/brightness
        if applied_backend is None:
            sysfs_dev = before.get("device_meta")
            if sysfs_dev is None:
                devs = self._list_sysfs_backlights()
                sysfs_dev = devs[0] if devs else None
            if sysfs_dev is not None:
                try:
                    max_raw = int(sysfs_dev["max_file"].read_text(encoding="utf-8").strip())
                    new_raw = max(1, min(max_raw, int(round((computed_target / 100.0) * max_raw))))
                    sysfs_dev["brightness_file"].write_text(f"{new_raw}\n", encoding="utf-8")
                    device_name = str(sysfs_dev["name"])
                    applied_backend = "sysfs"
                except PermissionError:
                    saw_permission_error = True
                    device_name = str(sysfs_dev["name"])
                    attempt_errors.append(f"sysfs: Permission denied writing '{sysfs_dev['brightness_file']}'")
                except OSError as exc:
                    device_name = str(sysfs_dev["name"])
                    attempt_errors.append(f"sysfs: {exc}")

        if applied_backend is None:
            detail = "; ".join(attempt_errors) if attempt_errors else "No writable brightness backend available."
            status = "permission_required" if saw_permission_error else "failed"
            remediation = (
                " Fix without root shell: install brightnessctl (sudo apt install brightnessctl), "
                "add your user to the 'video' group (sudo usermod -aG video $USER), "
                "or install a backlight udev rule, then log out and back in."
                if saw_permission_error
                else ""
            )
            return {
                "ok": False,
                "verified": False,
                "status": status,
                "device": device_name,
                "backend": "none",
                "before_percent": before_pct,
                "target_percent": computed_target,
                "error": f"Permission denied writing brightness on '{device_name}' ({detail}).{remediation}" if saw_permission_error else f"Failed to adjust brightness on '{device_name}': {detail}",
                "message": f"Permission denied adjusting brightness on '{device_name}'." if saw_permission_error else f"Failed to adjust brightness on '{device_name}'.",
            }

        # Re-read brightness to genuinely verify the hardware/device updated
        after = self._read_brightness_state(prefer_backend=applied_backend)
        if not after.get("ok"):
            return {
                "ok": False,
                "verified": False,
                "status": "verification_failed",
                "device": device_name,
                "backend": applied_backend,
                "before_percent": before_pct,
                "target_percent": computed_target,
                "error": f"Applied brightness update but failed to read back brightness for verification: {after.get('error')}",
                "message": "Brightness update could not be verified.",
            }

        after_pct = int(after["percent"])
        verified = abs(after_pct - computed_target) <= 2
        if not verified:
            return {
                "ok": False,
                "verified": False,
                "status": "verification_failed",
                "device": device_name,
                "backend": applied_backend,
                "before_percent": before_pct,
                "target_percent": computed_target,
                "after_percent": after_pct,
                "brightness": f"{after_pct}%",
                "error": (
                    f"Brightness verification failed on '{device_name}': expected ~{computed_target}% "
                    f"(from {before_pct}%), but device still reports {after_pct}%."
                ),
                "message": f"Brightness verification failed: device reports {after_pct}% instead of {computed_target}%.",
            }

        actual_delta = after_pct - before_pct
        verb = "Increased" if actual_delta > 0 else "Decreased" if actual_delta < 0 else "Kept"
        return {
            "ok": True,
            "verified": True,
            "status": "completed",
            "device": device_name,
            "backend": applied_backend,
            "before_percent": before_pct,
            "target_percent": computed_target,
            "after_percent": after_pct,
            "delta_percent": actual_delta,
            "brightness": f"{after_pct}%",
            "message": f"{verb} display brightness on {device_name} from {before_pct}% to {after_pct}% (verified via {applied_backend}).",
        }

    def _get_active_window_title(self) -> str | None:
        """Best-effort active window title inspection without blocking."""
        session = self._detect_session_type()
        if (session == "wayland" or os.environ.get("WAYLAND_DISPLAY")) and shutil.which("gdbus"):
            js = (
                "(() => { const w = global.display.focus_window; "
                "return w ? ((w.get_wm_class() || '') + ' — ' + (w.get_title() || '')) : ''; })()"
            )
            ok, payload, _ = self._gnome_shell_eval(js)
            if ok and payload.strip():
                return redact_secrets(payload.strip().strip("'\""))[:160]

        if shutil.which("xdotool"):
            rc, out, _ = self.run_cmd(["xdotool", "getactivewindow", "getwindowname"], timeout=2.0)
            if rc == 0 and out.strip():
                return redact_secrets(out.strip())[:160]

        if shutil.which("wmctrl"):
            rc, out, _ = self.run_cmd(["wmctrl", "-l"], timeout=2.0)
            if rc == 0:
                lines = [line.strip() for line in out.splitlines() if line.strip()]
                if lines:
                    return redact_secrets(lines[0])[:160]

        return None

    def _capture_temp_png(self, mode: str = "full", max_width: int = 1024) -> Path:
        fd, tmp_name = tempfile.mkstemp(prefix="ultron_ephemeral_", suffix=".png")
        os.close(fd)
        tmp_path = Path(tmp_name)
        try:
            os.chmod(tmp_path, 0o600)
        except OSError:
            pass

        attempts: list[tuple[str, list[str]]] = []
        if shutil.which("gnome-screenshot"):
            cmd = ["gnome-screenshot", "-f", str(tmp_path)]
            if mode == "window":
                cmd.insert(1, "-w")
            attempts.append(("gnome-screenshot", cmd))
        if shutil.which("grim"):
            attempts.append(("grim", ["grim", str(tmp_path)]))
        if shutil.which("spectacle"):
            cmd = ["spectacle", "-b", "-n", "-o", str(tmp_path)]
            if mode == "window":
                cmd.insert(1, "-a")
            attempts.append(("spectacle", cmd))
        if shutil.which("gdbus"):
            if mode == "window":
                attempts.append((
                    "gnome-dbus-screenshot",
                    [
                        "gdbus",
                        "call",
                        "--session",
                        "--dest",
                        "org.gnome.Shell.Screenshot",
                        "--object-path",
                        "/org/gnome/Shell/Screenshot",
                        "--method",
                        "org.gnome.Shell.Screenshot.ScreenshotWindow",
                        "true",
                        "false",
                        "false",
                        str(tmp_path),
                    ],
                ))
            else:
                attempts.append((
                    "gnome-dbus-screenshot",
                    [
                        "gdbus",
                        "call",
                        "--session",
                        "--dest",
                        "org.gnome.Shell.Screenshot",
                        "--object-path",
                        "/org/gnome/Shell/Screenshot",
                        "--method",
                        "org.gnome.Shell.Screenshot.Screenshot",
                        "false",
                        "false",
                        str(tmp_path),
                    ],
                ))

        if not attempts:
            tmp_path.unlink(missing_ok=True)
            raise RuntimeError(
                "No supported Linux screen-capture backend found (install gnome-screenshot, grim, spectacle, or GNOME D-Bus Screenshot)."
            )

        captured_backend: str | None = None
        last_err = ""
        for backend_name, cmd in attempts:
            rc, _, err = self.run_cmd(cmd, timeout=8.0)
            if rc == 0 and tmp_path.exists() and tmp_path.stat().st_size > 0:
                captured_backend = backend_name
                break
            if err and err.strip():
                last_err = f"{backend_name}: {err.strip()}"

        if not captured_backend or not tmp_path.exists() or tmp_path.stat().st_size == 0:
            tmp_path.unlink(missing_ok=True)
            raise RuntimeError(
                f"Screen capture failed or was denied by OS portal ({last_err or 'no frame captured'})."
            )

        self._last_capture_backend = captured_backend

        # Intelligent downscaling for i7-1185G7 / Iris Xe responsiveness
        if max_width < 1920 and importlib.util.find_spec("PIL") is not None:
            try:
                from PIL import Image  # type: ignore

                with Image.open(tmp_path) as img:
                    if img.width > max_width:
                        ratio = max_width / float(img.width)
                        new_h = max(1, int(round(img.height * ratio)))
                        resized = img.resize((max_width, new_h))
                        resized.save(tmp_path, format="PNG", optimize=True)
            except Exception:
                pass

        try:
            os.chmod(tmp_path, 0o600)
        except OSError:
            pass
        return tmp_path

    def capture_vision(
        self,
        *,
        mode: str = "full",
        max_width: int = 1024,
        include_ocr: bool = True,
        include_image: bool = True,
        lang: str = "eng+tam",
    ) -> dict[str, Any]:
        """Wayland-safe ephemeral screenshot + active window + optional tesseract OCR."""
        if mode not in ("full", "window"):
            raise ValueError("mode must be 'full' or 'window'.")
        max_width = max(320, min(1920, int(max_width)))
        if not SAFE_OCR_LANG_RE.match(lang):
            raise ValueError("Invalid Tesseract language code.")

        acquired = self.exec_semaphore.acquire(blocking=True, timeout=2.0)
        if not acquired:
            raise RuntimeError("Local agent vision queue is busy (bounded concurrency limit reached).")

        try:
            active_window = self._get_active_window_title()
            tesseract_bin = shutil.which("tesseract")
            self._last_capture_backend = "screen-capture"
            try:
                tmp_path = self._capture_temp_png(mode=mode, max_width=max_width)
            except RuntimeError as exc:
                return {
                    "ok": False,
                    "verified": False,
                    "active_window": active_window,
                    "backend": None,
                    "ocr_available": bool(tesseract_bin),
                    "ocr_text": "",
                    "ocrText": "",
                    "error": redact_secrets(str(exc)),
                }

            ocr_text = ""
            ocr_error: str | None = None
            raw = b""
            try:
                raw = tmp_path.read_bytes()
                if include_ocr and tesseract_bin:
                    rc, out, err = self.run_cmd(
                        ["tesseract", str(tmp_path), "stdout", "-l", lang], timeout=10.0
                    )
                    if rc != 0 and lang != "eng":
                        rc, out, err = self.run_cmd(
                            ["tesseract", str(tmp_path), "stdout", "-l", "eng"], timeout=10.0
                        )
                    if rc == 0:
                        ocr_text = redact_secrets(out.strip())[:4000]
                        if ocr_text:
                            self.cached_ocr_text = ocr_text
                    else:
                        ocr_error = redact_secrets((err or "tesseract failed").strip())[:240]
                elif include_ocr and not tesseract_bin:
                    ocr_error = "tesseract binary not installed"
            finally:
                tmp_path.unlink(missing_ok=True)

            digest = hashlib.sha256(raw).hexdigest()
            self.last_frame_ts = time.time()
            self.last_frame_sha256 = digest
            sw, sh, _ = self.get_screen_resolution()
            self.portal_bridge.update_frame_metadata(
                active_window=active_window,
                screen_width=sw,
                screen_height=sh,
            )

            payload: dict[str, Any] = {
                "ok": True,
                "verified": True,
                "active_window": active_window,
                "screen_width": sw,
                "screen_height": sh,
                "normalized_bounds": {"minX": 0, "minY": 0, "maxX": 1000, "maxY": 1000},
                "backend": getattr(self, "_last_capture_backend", "screen-capture"),
                "frame_sha256": digest,
                "ocr_available": bool(tesseract_bin),
                "ocr_text": ocr_text,
                "ocrText": ocr_text,
                "timestamp": int(time.time()),
            }
            if ocr_error:
                payload["ocr_error"] = ocr_error
            if include_image:
                b64 = base64.b64encode(raw).decode("ascii")
                payload["imageDataUrl"] = f"data:image/png;base64,{b64}"
            return payload
        finally:
            self.exec_semaphore.release()

    def _find_visible_element_local(self, query: str, role: str = "", intended_action: str = "click") -> dict[str, Any]:
        candidates: list[dict[str, Any]] = []

        # Tier 1: Accessibility tree (AT-SPI)
        for node in self.cached_accessibility_nodes:
            label = f"{node.get('name', '')} {node.get('role', '')}"
            sim = _similarity(query, label)
            if sim > 0.35:
                role_boost = 0.04 if role and role.lower() in str(node.get("role", "")).lower() else 0.0
                conf = min(0.98, round(0.52 + sim * 0.44 + role_boost, 2))
                candidates.append(
                    {
                        "label": node.get("name", ""),
                        "description": f"{node.get('app', 'App')}: {node.get('role', 'control')} \"{node.get('name', '')}\"",
                        "tier": "accessibility_tree",
                        "confidence": conf,
                        "x": node.get("x"),
                        "y": node.get("y"),
                    }
                )

        # Tier 3: Cached OCR text fallback
        if not candidates and self.cached_ocr_text:
            for line in self.cached_ocr_text.splitlines():
                stripped = line.strip()
                if not stripped:
                    continue
                sim = _similarity(query, stripped)
                if sim >= 0.6:
                    candidates.append(
                        {
                            "label": stripped[:80],
                            "description": f"OCR visible text: \"{stripped[:80]}\"",
                            "tier": "ocr_visual",
                            "confidence": round(0.45 + sim * 0.32, 2),
                        }
                    )

        candidates.sort(key=lambda c: c["confidence"], reverse=True)
        sensitive = bool(re.search(r"\b(delete|remove|send|submit|pay|lock|shutdown|install)\b", query, re.I))

        if not candidates:
            return {
                "ok": True,
                "verified": False,
                "found": False,
                "query": query,
                "tier": "none",
                "confidence": 0.0,
                "intendedAction": intended_action,
                "safe": not sensitive,
                "requiresApproval": True,
                "needsClarification": True,
                "clarificationPrompt": f"Could not confidently locate '{query}'. Capture a fresh screen or clarify the target.",
                "message": f"No confident UI match for '{query}'.",
            }

        best = candidates[0]
        needs_clarification = best["confidence"] < CONFIDENCE_THRESHOLD or (
            len(candidates) > 1 and (best["confidence"] - candidates[1]["confidence"]) < 0.08
        )
        return {
            "ok": True,
            "verified": not needs_clarification,
            "found": True,
            "query": query,
            "description": best["description"],
            "tier": best["tier"],
            "confidence": best["confidence"],
            "x": best.get("x"),
            "y": best.get("y"),
            "intendedAction": intended_action,
            "safe": (not sensitive) and (not needs_clarification),
            "requiresApproval": sensitive or needs_clarification or intended_action != "inspect",
            "needsClarification": needs_clarification,
            "candidates": candidates[:4],
            "message": f"Located {best['description']} via {best['tier']} ({int(best['confidence'] * 100)}%).",
        }

    def execute_tool(self, tool: str, args: dict[str, Any]) -> dict[str, Any]:
        if tool not in ALLOWED_TOOLS:
            raise ValueError(f"Tool '{tool}' is not in the local agent allowlist.")
        if not isinstance(args, dict):
            raise ValueError("args must be a JSON object.")

        if tool == "cancel_current_action":
            return self.stop_all(str(args.get("reason", "cancel_current_action")))

        acquired = self.exec_semaphore.acquire(blocking=True, timeout=2.0)
        if not acquired:
            raise RuntimeError("Local agent execution queue is busy (bounded concurrency limit reached).")

        try:
            return self._execute_tool_inner(tool, args)
        finally:
            self.exec_semaphore.release()

    def _execute_tool_inner(self, tool: str, args: dict[str, Any]) -> dict[str, Any]:
        if tool == "get_desktop_status":
            caps = self.probe_capabilities()
            return {
                "ok": True,
                "verified": True,
                "status": "connected",
                "desktop_session": caps["desktop_session"],
                "desktop_environment": caps["desktop_environment"],
                "generation": self.cancel_generation,
                "skipped_identical_frames": self.skipped_identical_frames,
                "cached_a11y_nodes": len(self.cached_accessibility_nodes),
                "capabilities": caps,
                "message": f"Linux desktop ready ({caps['desktop_environment']} / {caps['desktop_session']}).",
            }

        if tool == "capture_screen":
            mode = str(args.get("mode", "full"))
            if mode not in ("full", "window"):
                raise ValueError("capture_screen.mode must be 'full' or 'window'.")
            max_width = int(args.get("maxWidth", 1024))
            max_width = max(320, min(1920, max_width))
            tmp_path = self._capture_temp_png(mode=mode, max_width=max_width)
            try:
                raw = tmp_path.read_bytes()
            finally:
                tmp_path.unlink(missing_ok=True)
            digest = hashlib.sha256(raw).hexdigest()
            changed = digest != self.last_frame_sha256
            self.last_frame_ts = time.time()
            if not changed:
                self.skipped_identical_frames += 1
                return {
                    "ok": True,
                    "verified": True,
                    "changed": False,
                    "skipped": True,
                    "frame_sha256": digest,
                    "skipped_identical_frames": self.skipped_identical_frames,
                    "message": "Screen unchanged (identical frame deduplicated).",
                }
            self.last_frame_sha256 = digest
            b64 = base64.b64encode(raw).decode("ascii")
            return {
                "ok": True,
                "verified": True,
                "changed": True,
                "skipped": False,
                "frame_sha256": digest,
                "imageDataUrl": f"data:image/png;base64,{b64}",
                "message": f"Captured resized ephemeral {mode} screen frame (immediately unlinked from disk).",
            }

        if tool == "read_ocr":
            lang = str(args.get("lang", "eng+tam"))
            if not SAFE_OCR_LANG_RE.match(lang):
                raise ValueError("Invalid Tesseract language code.")
            if not shutil.which("tesseract"):
                raise RuntimeError("Tesseract OCR is not installed (install tesseract-ocr and tesseract-ocr-tam).")
            tmp_path = self._capture_temp_png(mode="full")
            try:
                rc, out, err = self.run_cmd(["tesseract", str(tmp_path), "stdout", "-l", lang], timeout=12.0)
                if rc != 0 and lang != "eng":
                    rc, out, err = self.run_cmd(["tesseract", str(tmp_path), "stdout", "-l", "eng"], timeout=12.0)
                if rc != 0:
                    raise RuntimeError(f"Tesseract OCR failed: {err.strip()}")
            finally:
                tmp_path.unlink(missing_ok=True)
            clean_ocr = redact_secrets(out.strip())
            self.cached_ocr_text = clean_ocr
            return {
                "ok": True,
                "verified": True,
                "ocrText": clean_ocr,
                "message": "Extracted ephemeral OCR text from current screen.",
            }

        if tool in ("inspect_accessibility_tree", "inspect_accessibility"):
            if importlib.util.find_spec("pyatspi") is None:
                return {
                    "ok": False,
                    "verified": False,
                    "controls": [],
                    "message": "AT-SPI inspection requires python3-pyatspi and GNOME toolkit-accessibility enabled.",
                }
            import pyatspi  # type: ignore

            desktop = pyatspi.Registry.getDesktop(0)
            controls: list[dict[str, Any]] = []
            for app in desktop:
                if app is None:
                    continue
                for child in app:
                    if child is None:
                        continue
                    try:
                        name = child.name or ""
                        role = child.getRoleName()
                        if name:
                            node: dict[str, Any] = {
                                "app": app.name or "Unknown",
                                "name": redact_secrets(name),
                                "role": role,
                            }
                            try:
                                comp = child.queryComponent()
                                ext = comp.getExtents(pyatspi.DESKTOP_COORDS)
                                if ext.width > 0 and ext.height > 0:
                                    node["x"] = int(ext.x + ext.width / 2)
                                    node["y"] = int(ext.y + ext.height / 2)
                                    node["width"] = int(ext.width)
                                    node["height"] = int(ext.height)
                            except Exception:
                                pass
                            controls.append(node)
                    except Exception:
                        continue
                    if len(controls) >= 60:
                        break
                if len(controls) >= 60:
                    break
            self.cached_accessibility_nodes = controls
            return {
                "ok": True,
                "verified": True,
                "controls": controls,
                "message": f"Inspected {len(controls)} accessible desktop nodes via AT-SPI.",
            }

        if tool == "find_visible_element":
            query = str(args.get("query", "")).strip()
            if not query:
                raise ValueError("find_visible_element.query is required.")
            return self._find_visible_element_local(
                query=query,
                role=str(args.get("role", "")),
                intended_action=str(args.get("intendedAction", "click")),
            )

        if tool == "list_windows":
            return self._list_windows()

        if tool == "focus_window":
            title = str(args.get("title", "")).strip()
            return self._focus_window(title)

        if tool in ("read_clipboard", "clipboard_read"):
            if shutil.which("wl-paste"):
                rc, out, err = self.run_cmd(["wl-paste", "--no-newline"], timeout=3.0)
            elif shutil.which("xclip"):
                rc, out, err = self.run_cmd(["xclip", "-o", "-selection", "clipboard"], timeout=3.0)
            elif shutil.which("xsel"):
                rc, out, err = self.run_cmd(["xsel", "--clipboard", "--output"], timeout=3.0)
            else:
                raise RuntimeError("Install wl-clipboard (Wayland) or xclip/xsel (X11) for clipboard access.")
            if rc != 0:
                raise RuntimeError(err.strip() or "Clipboard read failed.")
            return {"ok": True, "verified": True, "text": redact_secrets(out), "message": "Read clipboard content."}

        if tool in ("write_clipboard", "clipboard_write"):
            text = str(args.get("text", ""))
            if len(text) > 16000 or "\x00" in text:
                raise ValueError("Clipboard text is too large or invalid.")
            if shutil.which("wl-copy"):
                rc, _, err = self.run_cmd(["wl-copy"], timeout=3.0, input_text=text)
            elif shutil.which("xclip"):
                rc, _, err = self.run_cmd(["xclip", "-i", "-selection", "clipboard"], timeout=3.0, input_text=text)
            elif shutil.which("xsel"):
                rc, _, err = self.run_cmd(["xsel", "--clipboard", "--input"], timeout=3.0, input_text=text)
            else:
                raise RuntimeError("Install wl-clipboard (Wayland) or xclip/xsel (X11) for clipboard access.")
            if rc != 0:
                raise RuntimeError(err.strip() or "Clipboard write failed.")
            return {"ok": True, "verified": True, "message": "Updated system clipboard."}

        if tool == "get_system_stats":
            return self._get_system_stats()

        if tool == "set_volume":
            level = args.get("level")
            if isinstance(level, bool) or not isinstance(level, (int, float)) or not (0 <= level <= 100):
                raise ValueError("set_volume.level must be between 0 and 100.")
            pct = int(round(level))
            if shutil.which("wpctl"):
                cmd = ["wpctl", "set-volume", "@DEFAULT_AUDIO_SINK@", f"{pct}%"]
                backend = "wpctl"
            elif shutil.which("pactl"):
                cmd = ["pactl", "set-sink-volume", "@DEFAULT_SINK@", f"{pct}%"]
                backend = "pactl"
            else:
                raise RuntimeError("wpctl or pactl is required for audio volume control.")
            rc, _, err = self.run_cmd(cmd, timeout=3.0)
            if rc != 0:
                raise RuntimeError(err.strip() or f"Failed to set audio volume via {backend}.")
            return {
                "ok": True,
                "verified": True,
                "status": "completed",
                "backend": backend,
                "volume_percent": pct,
                "message": f"Set system volume to {pct}% via {backend}.",
            }

        if tool == "mute_audio":
            muted = args.get("muted")
            if muted is not None and not isinstance(muted, bool):
                raise ValueError("mute_audio.muted must be a boolean if provided.")
            if shutil.which("wpctl"):
                val = "toggle" if muted is None else ("1" if muted else "0")
                cmd = ["wpctl", "set-mute", "@DEFAULT_AUDIO_SINK@", val]
                backend = "wpctl"
            elif shutil.which("pactl"):
                val = "toggle" if muted is None else ("1" if muted else "0")
                cmd = ["pactl", "set-sink-mute", "@DEFAULT_SINK@", val]
                backend = "pactl"
            else:
                raise RuntimeError("wpctl or pactl is required for audio mute control.")
            rc, _, err = self.run_cmd(cmd, timeout=3.0)
            if rc != 0:
                raise RuntimeError(err.strip() or f"Failed to change mute state via {backend}.")
            label = "toggled mute" if muted is None else ("muted" if muted else "unmuted")
            return {
                "ok": True,
                "verified": True,
                "status": "completed",
                "backend": backend,
                "muted": muted,
                "message": f"Audio {label} via {backend}.",
            }

        if tool == "get_network_status":
            return self._get_network_status()

        if tool == "toggle_wifi":
            enabled = args.get("enabled")
            if enabled is not None and not isinstance(enabled, bool):
                raise ValueError("toggle_wifi.enabled must be a boolean if provided.")
            return self._toggle_wifi(enabled)

        if tool == "toggle_bluetooth":
            enabled = args.get("enabled")
            if enabled is not None and not isinstance(enabled, bool):
                raise ValueError("toggle_bluetooth.enabled must be a boolean if provided.")
            return self._toggle_bluetooth(enabled)

        if tool == "close_app":
            app_name = str(args.get("app", "")).strip()
            if not SAFE_APP_RE.match(app_name) or DANGEROUS_CHARS_RE.search(app_name):
                raise ValueError("close_app.app contains disallowed characters.")
            return self._close_app(app_name)

        if tool == "system_power":
            action = str(args.get("action", "")).strip().lower()
            if action not in ("lock", "suspend", "reboot", "shutdown"):
                raise ValueError("system_power.action must be one of: lock, suspend, reboot, shutdown.")
            return self._system_power(action)

        if tool == "get_brightness":
            state = self._read_brightness_state()
            if not state.get("ok"):
                return {
                    "ok": False,
                    "verified": False,
                    "status": state.get("status", "failed"),
                    "device": state.get("device"),
                    "backend": state.get("backend", "none"),
                    "error": state.get("error", "Could not read display brightness."),
                    "message": state.get("error", "Could not read display brightness."),
                }
            pct = int(state["percent"])
            return {
                "ok": True,
                "verified": True,
                "status": "completed",
                "device": state.get("device"),
                "backend": state.get("backend"),
                "percent": pct,
                "brightness": f"{pct}%",
                "message": f"Current display brightness on {state.get('device')}: {pct}%.",
            }

        if tool == "set_brightness":
            level = args.get("level")
            if isinstance(level, bool) or not isinstance(level, (int, float)) or not (5 <= level <= 100):
                raise ValueError("set_brightness.level must be between 5 and 100.")
            return self._apply_and_verify_brightness(target_percent=int(round(level)))

        if tool == "set_brightness_relative":
            direction = str(args.get("direction", ""))
            if direction not in ("increase", "decrease"):
                raise ValueError("set_brightness_relative.direction must be 'increase' or 'decrease'.")
            amount = args.get("amount")
            if isinstance(amount, bool) or not isinstance(amount, (int, float)) or not (1 <= amount <= 100):
                raise ValueError("set_brightness_relative.amount must be between 1 and 100.")
            return self._apply_and_verify_brightness(
                relative_direction=direction,
                relative_amount=int(round(amount)),
            )

        if tool in ("control_media", "media_control"):
            action = str(args.get("action", ""))
            if action in ("play", "pause", "play-pause", "next", "previous", "stop"):
                if not shutil.which("playerctl"):
                    raise RuntimeError("playerctl is not installed.")
                rc, _, err = self.run_cmd(["playerctl", action], timeout=3.0)
                if rc != 0:
                    raise RuntimeError(err.strip() or f"playerctl {action} failed.")
                return {"ok": True, "verified": True, "status": "completed", "message": f"Media action '{action}' completed via playerctl."}
            if action in ("volume_up", "volume_down", "mute"):
                raw_amt = args.get("amount", 5)
                if isinstance(raw_amt, bool) or not isinstance(raw_amt, (int, float)) or not (1 <= raw_amt <= 50):
                    raise ValueError("control_media.amount must be between 1 and 50.")
                step = int(round(raw_amt))
                if shutil.which("wpctl"):
                    if action == "volume_up":
                        cmd = ["wpctl", "set-volume", "@DEFAULT_AUDIO_SINK@", f"{step}%+"]
                    elif action == "volume_down":
                        cmd = ["wpctl", "set-volume", "@DEFAULT_AUDIO_SINK@", f"{step}%-"]
                    else:
                        cmd = ["wpctl", "set-mute", "@DEFAULT_AUDIO_SINK@", "toggle"]
                elif shutil.which("pactl"):
                    if action == "volume_up":
                        cmd = ["pactl", "set-sink-volume", "@DEFAULT_SINK@", f"+{step}%"]
                    elif action == "volume_down":
                        cmd = ["pactl", "set-sink-volume", "@DEFAULT_SINK@", f"-{step}%"]
                    else:
                        cmd = ["pactl", "set-sink-mute", "@DEFAULT_SINK@", "toggle"]
                else:
                    raise RuntimeError("wpctl or pactl is required for audio volume control.")
                rc, _, err = self.run_cmd(cmd, timeout=3.0)
                if rc != 0:
                    raise RuntimeError(err.strip() or "Audio volume command failed.")
                return {"ok": True, "verified": True, "status": "completed", "message": f"Audio control '{action}' ({step}%) completed."}
            raise ValueError(f"Unsupported media action '{action}'.")

        if tool == "drag_and_drop":
            is_norm = args.get("normalized") is True
            fx_raw, fy_raw = args.get("from_x"), args.get("from_y")
            tx_raw, ty_raw = args.get("to_x"), args.get("to_y")
            if is_norm:
                sw, sh, screen_source = self.get_screen_resolution()
                fx, fy, _ = self.map_normalized_coords(fx_raw, fy_raw, width=sw, height=sh)
                tx, ty, _ = self.map_normalized_coords(tx_raw, ty_raw, width=sw, height=sh)
                self.record_grounding_highlight({
                    "x": min(float(fx_raw), float(tx_raw)),
                    "y": min(float(fy_raw), float(ty_raw)),
                    "w": max(20.0, abs(float(tx_raw) - float(fx_raw))),
                    "h": max(20.0, abs(float(ty_raw) - float(fy_raw))),
                    "label": str(args.get("label") or "Drag target"),
                    "kind": "arrow",
                    "screen_width": sw,
                    "screen_height": sh,
                })
            else:
                for val in (fx_raw, fy_raw, tx_raw, ty_raw):
                    if isinstance(val, bool) or not isinstance(val, (int, float)) or not math.isfinite(val) or not (0 <= val <= 10000):
                        raise ValueError("drag_and_drop requires finite from_x, from_y, to_x, to_y within 0..10000 (or 0..1000 with normalized=true).")
                fx, fy, tx, ty = int(round(fx_raw)), int(round(fy_raw)), int(round(tx_raw)), int(round(ty_raw))
                screen_source = "pixel"
            speed = self._action_speed_profile()
            with self.lock:
                start_gen = self.cancel_generation
                self._last_agent_pointer = (tx, ty)
                self._last_agent_pointer_ts = time.monotonic()

            def _ensure_not_cancelled() -> None:
                with self.lock:
                    if self.cancel_generation != start_gen:
                        raise InterruptedError("drag_and_drop cancelled by priority Stop.")

            try:
                if self.portal_bridge.is_portal_input_ready():
                    _ensure_not_cancelled()
                    portal_drag = self.portal_bridge.dispatch_pointer_drag(
                        from_x=fx, from_y=fy, to_x=tx, to_y=ty
                    )
                    if portal_drag and portal_drag.get("ok"):
                        return {
                            "ok": True,
                            "verified": True,
                            "status": "completed",
                            "backend": portal_drag["backend"],
                            "from": {"x": fx, "y": fy},
                            "to": {"x": tx, "y": ty},
                            "normalized": is_norm,
                            "screen": screen_source,
                            "message": f"Dragged from ({fx}, {fy}) to ({tx}, {ty}) via {portal_drag['backend']}.",
                        }
                if self._prefer_ydotool() or (shutil.which("ydotool") and not shutil.which("xdotool")):
                    yd_env = self._ydotool_env()
                    cmds = [
                        ["ydotool", "mousemove", "--absolute", "-x", str(fx), "-y", str(fy)],
                        ["ydotool", "click", "0x40"],
                        ["ydotool", "mousemove", "--absolute", "-x", str(tx), "-y", str(ty)],
                        ["ydotool", "click", "0x80"],
                    ]
                    for idx, cmd in enumerate(cmds):
                        _ensure_not_cancelled()
                        rc, _, err = self.run_cmd(cmd, timeout=4.0, env=yd_env)
                        if rc != 0:
                            self._release_stuck_inputs()
                            raise RuntimeError(err.strip() or f"ydotool drag step {idx + 1} failed with status {rc}.")
                        if idx < len(cmds) - 1:
                            if not self._wait_cancellable(float(speed.get("move_delay_s", 0.06)), start_gen):
                                raise InterruptedError("drag_and_drop cancelled by priority Stop.")
                    return {
                        "ok": True,
                        "verified": True,
                        "status": "completed",
                        "backend": "ydotool",
                        "from": {"x": fx, "y": fy},
                        "to": {"x": tx, "y": ty},
                        "normalized": is_norm,
                        "screen": screen_source,
                        "ydotool_socket": self.ydotool_socket,
                        "message": f"Dragged from ({fx}, {fy}) to ({tx}, {ty}) via ydotool.",
                    }
                if shutil.which("xdotool") and os.environ.get("XDG_SESSION_TYPE", "").lower() != "wayland":
                    cmds = [
                        ["xdotool", "mousemove", "--sync", str(fx), str(fy)],
                        ["xdotool", "mousedown", "1"],
                        ["xdotool", "mousemove", "--sync", str(tx), str(ty)],
                        ["xdotool", "mouseup", "1"],
                    ]
                    for cmd in cmds:
                        _ensure_not_cancelled()
                        rc, _, err = self.run_cmd(cmd, timeout=4.0)
                        if rc != 0:
                            self._release_stuck_inputs()
                            raise RuntimeError(err.strip() or "xdotool drag failed.")
                    return {
                        "ok": True,
                        "verified": True,
                        "status": "completed",
                        "backend": "xdotool",
                        "from": {"x": fx, "y": fy},
                        "to": {"x": tx, "y": ty},
                        "normalized": is_norm,
                        "screen": screen_source,
                        "message": f"Dragged from ({fx}, {fy}) to ({tx}, {ty}) via xdotool.",
                    }
            except (InterruptedError, TimeoutError):
                self._release_stuck_inputs()
                raise
            raise RuntimeError(
                f"Install ydotool (Wayland, socket {self.ydotool_socket}) or xdotool (X11) for drag_and_drop."
            )

        if tool in ("move_mouse", "click_element", "double_click_element", "right_click_element", "mouse_move", "mouse_click", "mouse_double_click", "mouse_right_click"):
            is_double = tool in ("double_click_element", "mouse_double_click")
            req_button = str(args.get("button", "")).strip().lower()
            is_right = tool in ("right_click_element", "mouse_right_click") or req_button == "right"
            is_middle = req_button == "middle" and not (is_double or is_right)
            is_move_only = tool in ("move_mouse", "mouse_move")
            is_relative = is_move_only and bool(args.get("relative"))
            at_current = bool(args.get("atCurrentPointer")) and not is_move_only
            x, y = args.get("x"), args.get("y")
            screen_info: str | None = None

            if is_relative:
                dx = args.get("dx", 0)
                dy = args.get("dy", 0)
                if (
                    isinstance(dx, bool)
                    or isinstance(dy, bool)
                    or not isinstance(dx, (int, float))
                    or not isinstance(dy, (int, float))
                    or not (-5000 <= dx <= 5000 and -5000 <= dy <= 5000)
                ):
                    raise ValueError("Relative move_mouse requires finite dx and dy in [-5000, 5000].")
                idx, idy = int(round(dx)), int(round(dy))
                try:
                    if self._prefer_ydotool() or (shutil.which("ydotool") and not shutil.which("xdotool")):
                        rc, _, err = self.run_cmd(
                            ["ydotool", "mousemove", "-x", str(idx), "-y", str(idy)],
                            timeout=4.0,
                            env=self._ydotool_env(),
                        )
                        if rc != 0:
                            self._release_stuck_inputs()
                            raise RuntimeError(err.strip() or f"ydotool relative mousemove exited with status {rc}.")
                        return {
                            "ok": True,
                            "verified": True,
                            "status": "completed",
                            "backend": "ydotool",
                            "relative": True,
                            "dx": idx,
                            "dy": idy,
                            "ydotool_socket": self.ydotool_socket,
                            "message": f"Moved mouse relatively by ({idx}, {idy}) via ydotool.",
                        }
                    if shutil.which("xdotool") and os.environ.get("XDG_SESSION_TYPE", "").lower() != "wayland":
                        rc, _, err = self.run_cmd(
                            ["xdotool", "mousemove_relative", "--sync", "--", str(idx), str(idy)],
                            timeout=4.0,
                        )
                        if rc != 0:
                            self._release_stuck_inputs()
                            raise RuntimeError(err.strip() or f"xdotool mousemove_relative exited with status {rc}.")
                        return {
                            "ok": True,
                            "verified": True,
                            "status": "completed",
                            "backend": "xdotool",
                            "relative": True,
                            "dx": idx,
                            "dy": idy,
                            "message": f"Moved mouse relatively by ({idx}, {idy}) via xdotool.",
                        }
                except (InterruptedError, TimeoutError):
                    self._release_stuck_inputs()
                    raise
                raise RuntimeError(
                    f"Install ydotool (Wayland, socket {self.ydotool_socket}) or xdotool (X11) for relative pointer movement."
                )

            if is_move_only and args.get("position") == "center":
                x, y, screen_info = self._get_screen_center()

            # Resolve semantic target through local AT-SPI tree when coordinates aren't provided
            if not at_current and (x is None or y is None) and isinstance(args.get("target"), str):
                resolved = self._find_visible_element_local(args["target"], intended_action=tool)
                if not resolved.get("found") or resolved.get("needsClarification") or resolved.get("x") is None:
                    raise RuntimeError(
                        resolved.get("clarificationPrompt")
                        or f"Could not resolve screen coordinates for '{args['target']}' with sufficient confidence."
                    )
                x, y = resolved["x"], resolved["y"]

            ix: int | None = None
            iy: int | None = None
            if not at_current:
                if args.get("normalized") is True:
                    ix, iy, mapped = self.map_normalized_coords(x, y)
                    screen_info = mapped["screen"]["source"]
                    self.record_grounding_highlight({
                        "x": x,
                        "y": y,
                        "w": 60,
                        "h": 60,
                        "label": str(args.get("label") or args.get("target") or tool),
                        "kind": "circle",
                    })
                else:
                    if (
                        isinstance(x, bool)
                        or isinstance(y, bool)
                        or not isinstance(x, (int, float))
                        or not isinstance(y, (int, float))
                        or not (0 <= x <= 10000 and 0 <= y <= 10000)
                    ):
                        raise ValueError("Pointer coordinates x and y must be finite within 0..10000 (or use position='center' / relative=true / atCurrentPointer=true / normalized=true).")
                    ix, iy = int(round(x)), int(round(y))
                with self.lock:
                    self._last_agent_pointer = (ix, iy)
                    self._last_agent_pointer_ts = time.monotonic()

            def _exec_pointer_checked(cmd: list[str], timeout: float, env: dict[str, str] | None = None) -> None:
                rc, _, err = self.run_cmd(cmd, timeout=timeout, env=env)
                if rc != 0:
                    self._release_stuck_inputs()
                    raise RuntimeError(err.strip() or f"Command {' '.join(cmd[:2])} exited with status {rc}.")

            try:
                if self.portal_bridge.is_portal_input_ready():
                    portal_backend = self.portal_bridge.active_backend
                    if not at_current and ix is not None and iy is not None:
                        move_res = self.portal_bridge.dispatch_pointer_move(px=ix, py=iy)
                        if move_res:
                            portal_backend = move_res["backend"]
                    if not is_move_only:
                        btn_name = "right" if is_right else ("middle" if is_middle else "left")
                        click_res = self.portal_bridge.dispatch_pointer_click(
                            button=btn_name,
                            repeat=2 if is_double else 1,
                        )
                        if click_res:
                            portal_backend = click_res["backend"]
                    pos_label = "at current pointer position" if at_current else f"at ({ix}, {iy}){f' [{screen_info}]' if screen_info else ''}"
                    return {
                        "ok": True,
                        "verified": True,
                        "status": "completed",
                        "backend": portal_backend,
                        **({"button": "middle"} if is_middle else {}),
                        **({"x": ix, "y": iy} if ix is not None and iy is not None else {}),
                        "message": f"Executed {tool} {pos_label} via {portal_backend}.",
                    }

                if self._prefer_ydotool() or (shutil.which("ydotool") and not shutil.which("xdotool")):
                    yd_env = self._ydotool_env()
                    speed = self._action_speed_profile()
                    if not at_current and ix is not None and iy is not None:
                        _exec_pointer_checked(["ydotool", "mousemove", "--absolute", "-x", str(ix), "-y", str(iy)], timeout=4.0, env=yd_env)
                        if speed["move_delay_s"] > 0:
                            time.sleep(speed["move_delay_s"])
                    if not is_move_only:
                        if is_double:
                            _exec_pointer_checked(["ydotool", "click", "--repeat", "2", "0xC0"], timeout=3.0, env=yd_env)
                        elif is_right:
                            _exec_pointer_checked(["ydotool", "click", "0xC1"], timeout=3.0, env=yd_env)
                        elif is_middle:
                            _exec_pointer_checked(["ydotool", "click", "0xC2"], timeout=3.0, env=yd_env)
                        else:
                            _exec_pointer_checked(["ydotool", "click", "0xC0"], timeout=3.0, env=yd_env)
                        if speed["click_delay_s"] > 0:
                            time.sleep(speed["click_delay_s"])
                    pos_label = "at current pointer position" if at_current else f"at ({ix}, {iy}){f' [{screen_info}]' if screen_info else ''}"
                    return {
                        "ok": True,
                        "verified": True,
                        "status": "completed",
                        "backend": "ydotool",
                        "action_speed": self._resolve_action_speed(),
                        "ydotool_socket": self.ydotool_socket,
                        **({"button": "middle"} if is_middle else {}),
                        **({"x": ix, "y": iy} if ix is not None and iy is not None else {}),
                        "message": f"Executed {tool} {pos_label} via ydotool.",
                    }

                if shutil.which("xdotool") and os.environ.get("XDG_SESSION_TYPE", "").lower() != "wayland":
                    if not at_current and ix is not None and iy is not None:
                        _exec_pointer_checked(["xdotool", "mousemove", "--sync", str(ix), str(iy)], timeout=4.0)
                    if not is_move_only:
                        if is_double:
                            _exec_pointer_checked(["xdotool", "click", "--repeat", "2", "1"], timeout=3.0)
                        elif is_right:
                            _exec_pointer_checked(["xdotool", "click", "3"], timeout=3.0)
                        elif is_middle:
                            _exec_pointer_checked(["xdotool", "click", "2"], timeout=3.0)
                        else:
                            _exec_pointer_checked(["xdotool", "click", "1"], timeout=3.0)
                    pos_label = "at current pointer position" if at_current else f"at ({ix}, {iy}){f' [{screen_info}]' if screen_info else ''}"
                    return {
                        "ok": True,
                        "verified": True,
                        "status": "completed",
                        "backend": "xdotool",
                        **({"button": "middle"} if is_middle else {}),
                        **({"x": ix, "y": iy} if ix is not None and iy is not None else {}),
                        "message": f"Executed {tool} {pos_label} via xdotool.",
                    }
            except (InterruptedError, TimeoutError):
                self._release_stuck_inputs()
                raise
            raise RuntimeError(f"Install ydotool (Wayland, socket {self.ydotool_socket}) or xdotool (X11) for desktop pointer control.")

        if tool in ("scroll_screen", "mouse_scroll"):
            if tool == "scroll_screen":
                direction = str(args.get("direction", "down"))
                if direction not in ("up", "down", "left", "right"):
                    raise ValueError("scroll_screen.direction must be up, down, left, or right.")
                raw_amount = args.get("amount", 3)
                if isinstance(raw_amount, bool) or not isinstance(raw_amount, (int, float)) or not (1 <= raw_amount <= 20):
                    raise ValueError("scroll_screen.amount must be between 1 and 20.")
                steps = int(round(raw_amount))
            else:
                dy = args.get("dy", 0)
                if isinstance(dy, bool) or not isinstance(dy, (int, float)) or not (-2000 <= dy <= 2000):
                    raise ValueError("mouse_scroll.dy must be between -2000 and 2000.")
                direction = "down" if dy >= 0 else "up"
                steps = max(1, min(10, abs(int(round(dy))) // 100 or 1))

            btn_map = {"up": "4", "down": "5", "left": "6", "right": "7"}
            if self.portal_bridge.is_portal_input_ready():
                axis_dy = float(-steps if direction == "up" else (steps if direction == "down" else 0))
                axis_dx = float(steps if direction == "right" else (-steps if direction == "left" else 0))
                portal_scroll = self.portal_bridge.dispatch_pointer_scroll(dx=axis_dx, dy=axis_dy)
                if portal_scroll and portal_scroll.get("ok"):
                    return {
                        "ok": True,
                        "verified": True,
                        "status": "completed",
                        "backend": portal_scroll["backend"],
                        "message": f"Scrolled {direction} {steps} step(s) via {portal_scroll['backend']}.",
                    }
            if self._prefer_ydotool() or (shutil.which("ydotool") and not shutil.which("xdotool")):
                if direction in ("up", "down"):
                    wheel_y = str(-steps if direction == "down" else steps)
                    wheel_x = "0"
                else:
                    wheel_x = str(steps if direction == "right" else -steps)
                    wheel_y = "0"
                rc, _, err = self.run_cmd(
                    ["ydotool", "mousemove", "--wheel", "-x", wheel_x, "-y", wheel_y],
                    timeout=4.0,
                    env=self._ydotool_env(),
                )
                if rc != 0:
                    raise RuntimeError(err.strip() or f"ydotool scroll {direction} failed (exit {rc}).")
                return {
                    "ok": True,
                    "verified": True,
                    "status": "completed",
                    "backend": "ydotool",
                    "message": f"Scrolled {direction} {steps} step(s) via ydotool.",
                }
            if shutil.which("xdotool") and os.environ.get("XDG_SESSION_TYPE", "").lower() != "wayland":
                rc, _, err = self.run_cmd(["xdotool", "click", "--repeat", str(steps), btn_map[direction]], timeout=4.0)
                if rc != 0:
                    raise RuntimeError(err.strip() or f"xdotool scroll {direction} failed (exit {rc}).")
                return {
                    "ok": True,
                    "verified": True,
                    "status": "completed",
                    "backend": "xdotool",
                    "message": f"Scrolled {direction} {steps} step(s) via xdotool.",
                }
            raise RuntimeError("Scrolling requires ydotool (Wayland) or xdotool (X11).")

        if tool in ("type_text", "keyboard_type"):
            text = str(args.get("text", ""))
            if not text or len(text) > 4000 or "\x00" in text:
                raise ValueError(f"{tool}.text must be 1..4000 characters.")
            try:
                if self._prefer_ydotool() or (shutil.which("ydotool") and not shutil.which("xdotool")):
                    key_delay = str(self._action_speed_profile()["key_delay_ms"])
                    rc, _, err = self.run_cmd(
                        ["ydotool", "type", "--key-delay", key_delay, "--", text],
                        timeout=8.0,
                        env=self._ydotool_env(),
                    )
                    backend = "ydotool"
                elif shutil.which("xdotool") and os.environ.get("XDG_SESSION_TYPE", "").lower() != "wayland":
                    rc, _, err = self.run_cmd(["xdotool", "type", "--clearmodifiers", "--", text], timeout=8.0)
                    backend = "xdotool"
                else:
                    raise RuntimeError("Install ydotool (Wayland, socket /run/user/1000/.ydotool_socket) or xdotool (X11) for keyboard input.")
            except (InterruptedError, TimeoutError):
                self._release_stuck_inputs()
                raise
            if rc != 0:
                self._release_stuck_inputs()
                raise RuntimeError(err.strip() or f"{tool} failed (exit {rc}).")
            return {
                "ok": True,
                "verified": True,
                "status": "completed",
                "backend": backend,
                "message": f"Typed {len(text)} character(s) into focused field via {backend}.",
            }

        if tool in ("press_key", "keyboard_shortcut"):
            raw_keys = args.get("keys")
            if raw_keys is None and isinstance(args.get("key"), str):
                raw_keys = [args["key"]]
            if not isinstance(raw_keys, list) or not (1 <= len(raw_keys) <= 5):
                raise ValueError(f"{tool} requires 1..5 valid key tokens.")
            cleaned: list[str] = []
            for k in raw_keys:
                if not isinstance(k, str) or not SAFE_KEY_RE.match(k) or DANGEROUS_CHARS_RE.search(k):
                    raise ValueError(f"Invalid key token: {k}")
                cleaned.append(k)
            combo = "+".join(cleaned)
            try:
                if self.portal_bridge.is_portal_input_ready():
                    codes = [YDOTOOL_EVDEV_CODES.get(k.lower()) for k in cleaned]
                    if all(c is not None for c in codes):
                        portal_keys = self.portal_bridge.dispatch_keycodes([int(c) for c in codes if c is not None])
                        if portal_keys and portal_keys.get("ok"):
                            return {
                                "ok": True,
                                "verified": True,
                                "status": "completed",
                                "backend": portal_keys["backend"],
                                "message": f"Sent key combination {combo} via {portal_keys['backend']}.",
                            }
                if self._prefer_ydotool() or (shutil.which("ydotool") and not shutil.which("xdotool")):
                    codes = [YDOTOOL_EVDEV_CODES.get(k.lower()) for k in cleaned]
                    if all(c is not None for c in codes):
                        seq = [f"{c}:1" for c in codes] + [f"{c}:0" for c in reversed(codes)]
                        rc, _, err = self.run_cmd(["ydotool", "key", *seq], timeout=4.0, env=self._ydotool_env())
                        if rc != 0:
                            self._release_stuck_inputs()
                            raise RuntimeError(err.strip() or f"ydotool key {combo} failed (exit {rc}).")
                        return {
                            "ok": True,
                            "verified": True,
                            "status": "completed",
                            "backend": "ydotool",
                            "message": f"Sent key combination {combo} via ydotool.",
                        }
                    raise ValueError(f"Unsupported key token for Wayland ydotool in '{combo}'.")
                if shutil.which("xdotool") and os.environ.get("XDG_SESSION_TYPE", "").lower() != "wayland":
                    rc, _, err = self.run_cmd(["xdotool", "key", "--clearmodifiers", combo], timeout=4.0)
                    if rc != 0:
                        self._release_stuck_inputs()
                        raise RuntimeError(err.strip() or f"{tool} failed (exit {rc}).")
                    return {
                        "ok": True,
                        "verified": True,
                        "status": "completed",
                        "backend": "xdotool",
                        "message": f"Sent key combination {combo} via xdotool.",
                    }
            except (InterruptedError, TimeoutError):
                self._release_stuck_inputs()
                raise
            raise RuntimeError(f"Key press/shortcut '{combo}' requires ydotool (Wayland) or xdotool (X11).")

        if tool in ("open_application", "launch_app"):
            app_name = str(args.get("app", "")).strip()
            if not SAFE_APP_RE.match(app_name) or DANGEROUS_CHARS_RE.search(app_name):
                raise ValueError(f"{tool}.app contains disallowed characters.")
            key = re.sub(r"\s+", " ", app_name.lower()).strip()
            candidates: list[str] = list(APP_LAUNCH_ALIASES.get(key, []))
            for variant in (app_name, key, key.replace(" ", "-")):
                if variant not in candidates:
                    candidates.append(variant)

            gui_env = self._gui_env()
            # 1. Prefer verified .desktop entry via gtk-launch on GNOME Wayland
            if shutil.which("gtk-launch"):
                desktop_id = self._find_desktop_entry(candidates)
                if desktop_id:
                    subprocess.Popen(
                        ["gtk-launch", desktop_id],
                        shell=False,
                        stdin=subprocess.DEVNULL,
                        stdout=subprocess.DEVNULL,
                        stderr=subprocess.DEVNULL,
                        start_new_session=True,
                        env=gui_env,
                    )
                    return {
                        "ok": True,
                        "verified": True,
                        "app": app_name,
                        "desktop_id": desktop_id,
                        "launcher": "gtk-launch",
                        "message": f"Launched application '{app_name}' ({desktop_id}) via gtk-launch.",
                    }

            # 2. Fall back to verified executable on PATH
            for cand in candidates:
                if "/" in cand or "\\" in cand or DANGEROUS_CHARS_RE.search(cand):
                    continue
                binary = shutil.which(cand)
                if binary:
                    subprocess.Popen(
                        [binary],
                        shell=False,
                        stdin=subprocess.DEVNULL,
                        stdout=subprocess.DEVNULL,
                        stderr=subprocess.DEVNULL,
                        start_new_session=True,
                        env=gui_env,
                    )
                    return {
                        "ok": True,
                        "verified": True,
                        "app": app_name,
                        "binary": binary,
                        "launcher": Path(binary).name,
                        "message": f"Launched application '{app_name}' via {Path(binary).name}.",
                    }

            raise FileNotFoundError(
                f"Application '{app_name}' was not found as an installed executable or .desktop entry."
            )

        if tool == "open_url":
            raw_target = str(args.get("url", "")).strip()
            target_url = self._normalize_open_url(raw_target)
            parsed_url = urlparse(target_url)
            query = str(args.get("query", "")).strip()
            if not query and "youtube.com" in (parsed_url.hostname or "") and parsed_url.query:
                qs = parse_qs(parsed_url.query)
                if qs.get("search_query"):
                    query = str(qs["search_query"][0]).strip()
            autoplay = bool(args.get("autoplay"))
            browser = str(args.get("browser", "")).strip() or None
            video_id: str | None = None
            video_title: str | None = None
            is_youtube = "youtube.com" in (parsed_url.hostname or "")
            if is_youtube and "/watch" in parsed_url.path and parsed_url.query:
                qs = parse_qs(parsed_url.query)
                if qs.get("v"):
                    video_id = str(qs["v"][0]).strip() or None
            if autoplay and is_youtube and not video_id and query:
                target_url, video_id, video_title = self._resolve_youtube_autoplay_video(query, target_url, timeout=5.0)
                parsed_url = urlparse(target_url)
            opener, opener_name = self._select_browser_opener(browser)
            subprocess.Popen(
                [opener, target_url],
                shell=False,
                stdin=subprocess.DEVNULL,
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
                start_new_session=True,
                env=self._gui_env(),
            )
            browser_label = "Chrome" if "chrome" in opener_name.lower() or "chromium" in opener_name.lower() else opener_name
            if autoplay and is_youtube and "/watch" in parsed_url.path:
                if os.environ.get("DISPLAY") or os.environ.get("WAYLAND_DISPLAY"):
                    threading.Thread(
                        target=self._nudge_youtube_playback_if_needed,
                        args=(video_id, 2.0),
                        name="ultron-yt-autoplay-nudge",
                        daemon=True,
                    ).start()
                if video_title:
                    msg = f"Playing '{video_title}' on YouTube in {browser_label} ({target_url})."
                elif video_id:
                    msg = f"Playing YouTube video {video_id} for '{query}' in {browser_label} ({target_url})."
                else:
                    msg = f"Playing YouTube video in {browser_label} ({target_url})."
            elif query and is_youtube:
                msg = (
                    f"Could not resolve a direct YouTube video for '{query}'; opened search results in {browser_label} ({target_url})."
                    if autoplay
                    else f"Opened YouTube search for '{query}' in {browser_label} ({target_url})."
                )
            else:
                msg = f"Opened URL '{target_url}' in {browser_label}."
            result: dict[str, Any] = {
                "ok": True,
                "verified": True,
                "url": target_url,
                "opener": opener_name,
                "browser": browser or opener_name,
                "message": msg,
            }
            if video_id:
                result["video_id"] = video_id
                result["resolved"] = True
            elif autoplay and is_youtube:
                result["resolved"] = False
            if video_title:
                result["title"] = video_title
            return result

        if tool == "find_recent_documents":
            query = str(args.get("query", "")).strip().lower()
            limit = max(1, min(30, int(args.get("limit", 12))))
            search_dirs = [self.home_dir / d for d in ("Documents", "Desktop", "Downloads") if (self.home_dir / d).is_dir()]
            found: list[tuple[float, str]] = []
            for base in search_dirs:
                for root, dirs, files in os.walk(base):
                    dirs[:] = [d for d in dirs if not d.startswith(".") and d not in ("node_modules", ".git", "__pycache__")]
                    for fname in files:
                        if fname.startswith("."):
                            continue
                        if query and query not in fname.lower():
                            continue
                        full = Path(root) / fname
                        try:
                            found.append((full.stat().st_mtime, str(full)))
                        except OSError:
                            continue
                    if len(found) >= 300:
                        break
            found.sort(key=lambda pair: pair[0], reverse=True)
            docs = [{"path": p, "modified_ts": int(ts)} for ts, p in found[:limit]]
            return {"ok": True, "verified": True, "documents": docs, "message": f"Found {len(docs)} recent document(s)."}

        if tool == "open_document":
            target = ensure_unprotected_path(
                resolve_confined_home_path(str(args.get("path", "")), self.home_dir), self.home_dir
            )
            if not target.exists():
                raise FileNotFoundError(f"Document does not exist: {target}")
            if not shutil.which("xdg-open"):
                raise RuntimeError("xdg-open is not installed.")
            subprocess.Popen(["xdg-open", str(target)], shell=False, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
            return {"ok": True, "verified": True, "path": str(target), "message": f"Opened '{target.name}'."}

        if tool == "lock_screen":
            if not shutil.which("loginctl"):
                raise RuntimeError("loginctl is not available to lock this Linux session.")
            rc, _, err = self.run_cmd(["loginctl", "lock-session"], timeout=4.0)
            if rc != 0:
                raise RuntimeError(err.strip() or "Could not lock desktop session.")
            return {"ok": True, "verified": True, "message": "Locked desktop session via loginctl."}

        if tool == "read_file":
            target = ensure_unprotected_path(
                resolve_confined_home_path(str(args.get("path", "")), self.home_dir), self.home_dir
            )
            if not target.exists() or not target.is_file():
                raise FileNotFoundError(f"File does not exist: {target}")
            size_bytes = target.stat().st_size
            if size_bytes > MAX_READ_FILE_BYTES:
                raise ValueError(f"File exceeds {MAX_READ_FILE_BYTES} byte read limit ({size_bytes} bytes).")
            raw = target.read_bytes()
            if b"\x00" in raw:
                raise ValueError("Binary file reading is not supported.")
            content = raw.decode("utf-8", errors="replace")
            return {
                "ok": True,
                "verified": True,
                "path": str(target),
                "size_bytes": size_bytes,
                "content": content,
                "message": f"Read '{target.name}' ({size_bytes} bytes).",
            }

        if tool == "create_file":
            target = ensure_unprotected_path(
                resolve_confined_home_path(str(args.get("path", "")), self.home_dir), self.home_dir
            )
            content = str(args.get("content", ""))
            if len(content.encode("utf-8")) > MAX_READ_FILE_BYTES or "\x00" in content:
                raise ValueError(f"File content must be UTF-8 text up to {MAX_READ_FILE_BYTES} bytes without null bytes.")
            overwrite = bool(args.get("overwrite", False))
            if target.exists() and not overwrite:
                raise FileExistsError(f"File already exists: {target}. Explicit overwrite approval is required.")
            target.parent.mkdir(parents=True, exist_ok=True)
            encoded = content.encode("utf-8")
            with tempfile.NamedTemporaryFile(dir=str(target.parent), delete=False) as tmp:
                tmp.write(encoded)
                tmp_path = Path(tmp.name)
            try:
                os.replace(tmp_path, target)
            except Exception:
                tmp_path.unlink(missing_ok=True)
                raise
            verified = target.is_file() and target.stat().st_size == len(encoded)
            return {
                "ok": verified,
                "verified": verified,
                "path": str(target),
                "size_bytes": len(encoded),
                "overwritten": overwrite,
                "message": f"{'Overwrote' if overwrite else 'Created'} '{target.name}' ({len(encoded)} bytes).",
            }

        if tool == "move_file":
            source = ensure_unprotected_path(
                resolve_confined_home_path(str(args.get("source", "")), self.home_dir), self.home_dir
            )
            destination = ensure_unprotected_path(
                resolve_confined_home_path(str(args.get("destination", "")), self.home_dir), self.home_dir
            )
            if not source.exists():
                raise FileNotFoundError(f"Source does not exist: {source}")
            final_dest = destination / source.name if destination.is_dir() else destination
            final_dest = ensure_unprotected_path(
                resolve_confined_home_path(str(final_dest), self.home_dir), self.home_dir
            )
            overwrite = bool(args.get("overwrite", False))
            if final_dest.exists() and not overwrite:
                raise FileExistsError(f"Destination already exists: {final_dest}. Explicit overwrite approval is required.")
            final_dest.parent.mkdir(parents=True, exist_ok=True)
            shutil.move(str(source), str(final_dest))
            verified = (not source.exists()) and final_dest.exists()
            return {
                "ok": verified,
                "verified": verified,
                "source": str(source),
                "destination": str(final_dest),
                "message": f"Moved '{source.name}' to '{final_dest}'.",
            }

        if tool == "rename_file":
            source = ensure_unprotected_path(
                resolve_confined_home_path(str(args.get("path", "")), self.home_dir), self.home_dir
            )
            if not source.exists():
                raise FileNotFoundError(f"File does not exist: {source}")
            new_name = str(args.get("newName", "")).strip()
            if not new_name or "/" in new_name or "\\" in new_name or "\x00" in new_name or new_name in (".", ".."):
                raise ValueError("rename_file.newName must be a single valid filename without path separators.")
            destination = ensure_unprotected_path(
                resolve_confined_home_path(str(source.parent / new_name), self.home_dir), self.home_dir
            )
            overwrite = bool(args.get("overwrite", False))
            if destination.exists() and not overwrite:
                raise FileExistsError(f"Target name already exists: {destination}. Explicit overwrite approval is required.")
            source.rename(destination)
            verified = (not source.exists()) and destination.exists()
            return {
                "ok": verified,
                "verified": verified,
                "source": str(source),
                "destination": str(destination),
                "message": f"Renamed '{source.name}' to '{destination.name}'.",
            }

        if tool == "delete_file":
            target = ensure_unprotected_path(
                resolve_confined_home_path(str(args.get("path", "")), self.home_dir), self.home_dir
            )
            if not target.exists():
                raise FileNotFoundError(f"File does not exist: {target}")
            if shutil.which("gio"):
                rc, _, err = self.run_cmd(["gio", "trash", str(target)], timeout=5.0)
                if rc != 0:
                    raise RuntimeError(err.strip() or "Could not move file to trash.")
                return {"ok": True, "verified": not target.exists(), "message": f"Moved '{target.name}' to Trash."}
            raise RuntimeError("Safe deletion requires 'gio trash' so files are recoverable from Trash.")

        if tool == "list_directory":
            target = ensure_unprotected_path(
                resolve_confined_home_path(str(args.get("path", "") or str(self.home_dir)), self.home_dir),
                self.home_dir,
            )
            if not target.is_dir():
                raise NotADirectoryError(f"Directory does not exist: {target}")
            limit = max(1, min(200, int(args.get("limit", 100))))
            include_hidden = bool(args.get("includeHidden", args.get("showHidden", False)))
            entries: list[dict[str, Any]] = []
            for child in sorted(target.iterdir(), key=lambda p: (not p.is_dir(), p.name.lower())):
                if _is_protected_secret_name(child.name):
                    continue
                if not include_hidden and child.name.startswith("."):
                    continue
                if child.is_symlink():
                    try:
                        resolved_child = child.resolve()
                        ensure_unprotected_path(resolved_child, self.home_dir)
                    except (PermissionError, ValueError, OSError):
                        continue
                try:
                    st = child.stat()
                    entries.append({
                        "name": child.name,
                        "path": str(child),
                        "type": "dir" if child.is_dir() else "file",
                        "size": st.st_size if child.is_file() else 0,
                        "modified_ts": int(st.st_mtime),
                    })
                except OSError:
                    continue
                if len(entries) >= limit:
                    break
            return {"ok": True, "verified": True, "path": str(target), "entries": entries, "count": len(entries)}

        if tool == "search_files":
            query = str(args.get("query", "")).strip().lower()
            if not query:
                raise ValueError("search_files.query is required.")
            base = ensure_unprotected_path(
                resolve_confined_home_path(str(args.get("path", "") or str(self.home_dir)), self.home_dir),
                self.home_dir,
            )
            if not base.is_dir():
                raise NotADirectoryError(f"Directory does not exist: {base}")
            limit = max(1, min(100, int(args.get("limit", 30))))
            matches: list[dict[str, Any]] = []
            for root, dirs, files in os.walk(base):
                dirs[:] = [d for d in dirs if not d.startswith(".") and d not in ("node_modules", ".git", "__pycache__", ".venv")]
                for fname in files:
                    if fname.startswith(".") or _is_protected_secret_name(fname):
                        continue
                    full = Path(root) / fname
                    if full.is_symlink():
                        continue
                    if query in fname.lower():
                        try:
                            st = full.stat()
                            matches.append({"name": fname, "path": str(full), "size": st.st_size})
                        except OSError:
                            continue
                        if len(matches) >= limit:
                            break
                if len(matches) >= limit:
                    break
            return {"ok": True, "verified": True, "query": query, "matches": matches, "count": len(matches)}

        if tool == "make_directory":
            target = ensure_unprotected_path(
                resolve_confined_home_path(str(args.get("path", "")), self.home_dir), self.home_dir
            )
            target.mkdir(parents=True, exist_ok=True)
            return {"ok": True, "verified": target.is_dir(), "path": str(target), "message": f"Created directory '{target}'."}

        if tool == "copy_file":
            source = ensure_unprotected_path(
                resolve_confined_home_path(str(args.get("source", "")), self.home_dir), self.home_dir
            )
            destination = ensure_unprotected_path(
                resolve_confined_home_path(str(args.get("destination", "")), self.home_dir), self.home_dir
            )
            overwrite = bool(args.get("overwrite", False))
            if not source.is_file():
                raise FileNotFoundError(f"Source file does not exist: {source}")
            if destination.exists() and not overwrite:
                raise FileExistsError(f"Destination already exists: {destination}")
            destination.parent.mkdir(parents=True, exist_ok=True)
            shutil.copy2(str(source), str(destination))
            return {
                "ok": True,
                "verified": destination.is_file(),
                "source": str(source),
                "destination": str(destination),
                "message": f"Copied '{source.name}' to '{destination}'.",
            }

        if tool == "list_processes":
            limit = max(1, min(100, int(args.get("limit", 30))))
            rc, out, err = self.run_cmd(
                ["ps", "-eo", "pid,pcpu,pmem,comm", "--sort=-pcpu"],
                timeout=4.0,
            )
            if rc != 0:
                raise RuntimeError(err.strip() or "Failed to list processes.")
            procs: list[dict[str, Any]] = []
            for line in (out or "").splitlines()[1 : limit + 1]:
                parts = line.split(None, 3)
                if len(parts) == 4:
                    procs.append({"pid": int(parts[0]), "cpu": parts[1], "mem": parts[2], "name": parts[3]})
            return {"ok": True, "verified": True, "processes": procs, "count": len(procs)}

        if tool == "list_services":
            scope = str(args.get("scope", "user")).strip().lower()
            if scope not in ("user", "system"):
                raise ValueError("list_services.scope must be 'user' or 'system'.")
            if not shutil.which("systemctl"):
                return {
                    "ok": True,
                    "verified": False,
                    "available": False,
                    "scope": scope,
                    "services": [],
                    "count": 0,
                    "message": "systemctl is not installed in this environment.",
                }
            cmd = ["systemctl"]
            if scope == "user":
                cmd.append("--user")
            cmd.extend(["list-units", "--type=service", "--no-pager", "--no-legend", "--plain"])
            rc, out, err = self.run_cmd(cmd, timeout=5.0)
            if rc != 0:
                lower_err = (err or "").lower()
                if any(s in lower_err for s in ("not been booted with systemd", "failed to connect", "no such file")):
                    return {
                        "ok": True,
                        "verified": False,
                        "available": False,
                        "scope": scope,
                        "services": [],
                        "count": 0,
                        "message": redact_secrets(err.strip()) or "systemd user bus unavailable.",
                    }
                raise RuntimeError(err.strip() or f"Failed to list {scope} services.")
            limit = max(1, min(100, int(args.get("limit", 40))))
            services: list[dict[str, str]] = []
            for line in (out or "").splitlines()[:limit]:
                parts = line.split(None, 4)
                if len(parts) >= 4:
                    services.append({
                        "unit": parts[0],
                        "load": parts[1],
                        "active": parts[2],
                        "sub": parts[3],
                        "description": parts[4] if len(parts) > 4 else "",
                    })
            return {"ok": True, "verified": True, "available": True, "scope": scope, "services": services, "count": len(services)}

        if tool == "get_installed_apps":
            limit = max(1, min(200, int(args.get("limit", 100))))
            apps: dict[str, dict[str, str]] = {}
            for base in (Path("/usr/share/applications"), self.home_dir / ".local/share/applications"):
                if not base.is_dir():
                    continue
                for entry in sorted(base.glob("*.desktop")):
                    desktop_id = entry.stem
                    if desktop_id in apps:
                        continue
                    name = desktop_id
                    try:
                        for line in entry.read_text(encoding="utf-8", errors="ignore").splitlines():
                            if line.startswith("Name="):
                                name = line.split("=", 1)[1].strip()
                                break
                    except OSError:
                        pass
                    apps[desktop_id] = {"id": desktop_id, "name": name, "path": str(entry)}
                    if len(apps) >= limit:
                        break
                if len(apps) >= limit:
                    break
            items = list(apps.values())
            return {"ok": True, "verified": True, "apps": items, "count": len(items)}

        if tool in ("run_terminal_command", "run_command"):
            argv_raw = args.get("argv")
            if argv_raw is None and isinstance(args.get("command"), str) and args.get("command", "").strip():
                extra_args = args.get("args")
                if extra_args is not None and not isinstance(extra_args, list):
                    raise ValueError(f"{tool}.args must be a list of strings.")
                argv_raw = [args["command"].strip(), *(extra_args or [])]
            if not isinstance(argv_raw, list) or not argv_raw or len(argv_raw) > 64:
                raise ValueError(f"{tool}.argv must be a non-empty list of up to 64 strings.")
            argv = [str(t) for t in argv_raw]
            if any(not t or "\x00" in t for t in argv):
                raise ValueError(f"{tool}.argv contains empty or invalid arguments.")
            bin_name = Path(argv[0]).name.lower()
            rest = [a.lower() for a in argv[1:]]
            joined = " ".join(argv)
            # Defense-in-depth Level 3 hard blocks on the agent side
            if bin_name in ("sh", "bash", "zsh", "dash", "fish") and any(
                a == "-c" or (a.startswith("-") and "c" in a[1:]) for a in rest
            ):
                raise PermissionError("LEVEL 3 RESTRICTED: Shell -c wrapper is permanently blocked.")
            if bin_name in ("env", "printenv"):
                raise PermissionError("LEVEL 3 RESTRICTED: Environment dump commands are permanently blocked.")
            if bin_name.startswith("mkfs") or bin_name in (
                "fdisk", "parted", "wipefs", "dd", "shred", "sudo", "su",
                "pkexec", "doas", "visudo", "passwd", "usermod", "insmod", "rmmod", "modprobe",
            ) or re.search(
                r"\b(mkfs|fdisk|parted|wipefs|dd|shred|sudo|su|pkexec|doas|visudo|passwd|usermod|insmod|rmmod|modprobe|ufw\s+disable|iptables)\b",
                joined,
                re.IGNORECASE,
            ):
                raise PermissionError(f"LEVEL 3 RESTRICTED: Command '{bin_name}' is permanently blocked.")
            if bin_name == "git":
                if ("reset" in rest and "--hard" in rest) or (
                    "push" in rest and any(f in rest for f in ("--force", "-f", "--force-with-lease"))
                ) or "-c" in rest:
                    raise PermissionError("LEVEL 3 RESTRICTED: Destructive or config-override git command is blocked.")
            if bin_name == "find" and any(f in rest for f in ("-exec", "-execdir", "-ok", "-okdir", "-delete")):
                raise PermissionError("LEVEL 3 RESTRICTED: find -exec/-delete is permanently blocked.")
            if bin_name == "chmod" and any(
                re.match(r"^(?:[246]7\d\d|777)$", a) or "+s" in a for a in rest
            ):
                raise PermissionError("LEVEL 3 RESTRICTED: Privileged/world-writable chmod is permanently blocked.")
            if bin_name == "systemctl" and any(v in rest for v in ("disable", "mask", "stop")):
                raise PermissionError("LEVEL 3 RESTRICTED: systemctl disable/mask/stop is permanently blocked.")
            if re.search(r"(/etc/shadow|/etc/sudoers|\.ssh/id_|\.gnupg/|secrets\.env|agent-pairing\.json|openultron-ydotoold\.service|(?<![A-Za-z0-9_])\.env\b)", joined, re.IGNORECASE):
                raise PermissionError("LEVEL 3 RESTRICTED: Access to credential or secret paths is blocked.")
            if bin_name == "rm" and any(re.match(r"^-[a-z]*r[a-z]*f|^-[a-z]*f[a-z]*r|--no-preserve-root", t) for t in argv):
                raise PermissionError("LEVEL 3 RESTRICTED: Recursive forced rm is permanently blocked.")

            cwd_raw = str(args.get("cwd", "") or str(self.home_dir))
            cwd_path = ensure_unprotected_path(resolve_confined_home_path(cwd_raw, self.home_dir), self.home_dir)
            if not cwd_path.is_dir():
                raise NotADirectoryError(f"Working directory does not exist: {cwd_path}")

            # Resolve symlink/path arguments so symlinked secret files (e.g., innocent.txt -> .env) are also caught -> 403
            for tok in argv[1:]:
                if tok.startswith("-") and "=" not in tok:
                    continue
                candidate = Path(tok) if Path(tok).is_absolute() else (cwd_path / tok)
                try:
                    resolved_tok = candidate.resolve()
                    ensure_unprotected_path(resolved_tok, self.home_dir)
                except PermissionError:
                    raise
                except OSError:
                    pass

            timeout_s = max(1.0, min(60.0, float(args.get("timeoutSec", 15.0))))
            resolved_bin = shutil.which(argv[0])
            if not resolved_bin:
                raise FileNotFoundError(f"Command binary not found on PATH: {argv[0]}")
            exec_argv = [resolved_bin, *argv[1:]]
            rc, out, err = self.run_cmd(exec_argv, timeout=timeout_s, cwd=str(cwd_path))
            return {
                "ok": rc == 0,
                "verified": True,
                "returncode": rc,
                "cwd": str(cwd_path),
                "stdout": redact_secrets((out or "")[:16_000]),
                "stderr": redact_secrets((err or "")[:8_000]),
                "message": f"Executed '{bin_name}' (exit {rc}).",
            }

        if tool == "download_file":
            raw_url = str(args.get("url") or "").strip()
            safe_url = validate_web_url(raw_url)
            downloads_dir = (self.home_dir / "Downloads").resolve()
            downloads_dir.mkdir(parents=True, exist_ok=True)
            requested_name = str(args.get("filename") or "").strip()
            if not requested_name:
                parsed_path = urlparse(safe_url).path
                requested_name = Path(parsed_path).name or "download.bin"
            clean_name = Path(requested_name).name
            if not clean_name or clean_name in (".", "..") or any(c in clean_name for c in ("/", "\\", "\x00", "\r", "\n")):
                raise ValueError("Invalid download filename.")
            if _is_protected_secret_name(clean_name):
                raise PermissionError(f"LEVEL 3 RESTRICTED: Refusing to save protected filename '{clean_name}'.")
            dest_path = (downloads_dir / clean_name).resolve()
            downloads_prefix = str(downloads_dir) + os.sep
            if not str(dest_path).startswith(downloads_prefix):
                raise PermissionError("Download path must remain inside ~/Downloads/.")
            if dest_path.is_symlink():
                raise PermissionError("Refusing to overwrite a symbolic link inside ~/Downloads/.")
            ensure_unprotected_path(dest_path, self.home_dir)

            max_bytes = 50 * 1024 * 1024  # 50 MiB safety cap
            hasher = hashlib.sha256()
            total_bytes = 0
            req = UrlRequest(safe_url, headers={"User-Agent": "OpenUltron-Agent/2.0"})
            tmp_path = dest_path.with_suffix(dest_path.suffix + ".ultron_tmp")
            try:
                with urlopen(req, timeout=30.0) as resp, open(tmp_path, "wb") as out_f:
                    while True:
                        chunk = resp.read(65536)
                        if not chunk:
                            break
                        total_bytes += len(chunk)
                        if total_bytes > max_bytes:
                            raise ValueError("Download exceeds 50 MiB safety limit.")
                        hasher.update(chunk)
                        out_f.write(chunk)
                os.replace(tmp_path, dest_path)
            except Exception:
                if tmp_path.exists():
                    tmp_path.unlink(missing_ok=True)
                raise

            digest = hasher.hexdigest()
            return {
                "ok": True,
                "verified": True,
                "path": str(dest_path),
                "filename": clean_name,
                "bytes": total_bytes,
                "sha256": digest,
                "url": safe_url,
                "message": f"Downloaded '{clean_name}' ({total_bytes} bytes, sha256:{digest[:12]}...) to ~/Downloads/.",
            }

        if tool == "install_package":
            manager = str(args.get("manager") or "").strip().lower()
            package = str(args.get("package") or "").strip()
            if manager not in ("pip", "npm", "apt"):
                raise ValueError("install_package.manager must be one of: pip, npm, apt.")
            pkg_re = {
                "pip": re.compile(r"^[A-Za-z0-9][A-Za-z0-9._\-\[\],=<>!~]*$"),
                "npm": re.compile(r"^(?:@[a-z0-9._-]+/)?[a-z0-9][a-z0-9._\-]*(?:@[A-Za-z0-9._\-^+~]+)?$"),
                "apt": re.compile(r"^[a-z0-9][a-z0-9.+\-]*$"),
            }[manager]
            if not package or len(package) > 128 or package.startswith("-") or not pkg_re.match(package):
                raise ValueError(f"Invalid {manager} package name '{package}'.")
            if re.search(r"[;&|`$()<>\\'\"\s\r\n]", package):
                raise ValueError("Package name contains disallowed shell characters.")

            if manager == "pip":
                argv = ["python3", "-m", "pip", "install", "--user", package]
            elif manager == "npm":
                npm_bin = shutil.which("npm")
                if not npm_bin:
                    raise FileNotFoundError("npm is not installed or not on PATH.")
                argv = [npm_bin, "install", package]
            else:
                apt_bin = shutil.which("apt-get") or shutil.which("apt")
                if not apt_bin:
                    raise FileNotFoundError("apt is not available on this system.")
                argv = [apt_bin, "install", "-y", package]

            cwd_arg = str(self.home_dir)
            if isinstance(args.get("cwd"), str) and args["cwd"].strip():
                cwd_resolved = self._resolve_home_path(args["cwd"].strip())
                ensure_unprotected_path(cwd_resolved, self.home_dir)
                if cwd_resolved.is_dir():
                    cwd_arg = str(cwd_resolved)

            rc, out, err = self.run_cmd(argv, timeout=120.0, cwd=cwd_arg)
            if rc != 0:
                return {
                    "ok": False,
                    "verified": False,
                    "manager": manager,
                    "package": package,
                    "returncode": rc,
                    "stdout": redact_secrets((out or "")[:8_000]),
                    "stderr": redact_secrets((err or "")[:8_000]),
                    "error": redact_secrets((err or out or f"{manager} install failed (exit {rc})").strip()[:500]),
                    "message": f"Failed to install {manager} package '{package}' (exit {rc}).",
                }
            return {
                "ok": True,
                "verified": True,
                "manager": manager,
                "package": package,
                "returncode": 0,
                "stdout": redact_secrets((out or "")[:8_000]),
                "stderr": redact_secrets((err or "")[:4_000]),
                "message": f"Installed {manager} package '{package}' cleanly.",
            }

        raise ValueError(f"Unhandled allowlisted tool '{tool}'.")

    def _get_system_stats(self) -> dict[str, Any]:
        cpu_count = os.cpu_count() or 1
        load_1m = 0.0
        load_5m = 0.0
        load_15m = 0.0
        try:
            parts = Path("/proc/loadavg").read_text(encoding="utf-8").split()
            load_1m = round(float(parts[0]), 2)
            load_5m = round(float(parts[1]), 2)
            load_15m = round(float(parts[2]), 2)
        except Exception:
            pass
        cpu_load_percent = round(min(100.0, (load_1m / max(1, cpu_count)) * 100.0), 1)

        ram_total_mb = 0
        ram_used_mb = 0
        ram_percent = 0.0
        try:
            meminfo: dict[str, int] = {}
            for line in Path("/proc/meminfo").read_text(encoding="utf-8").splitlines():
                if ":" in line:
                    k, v = line.split(":", 1)
                    num = v.strip().split()[0]
                    if num.isdigit():
                        meminfo[k.strip()] = int(num)
            total_kb = meminfo.get("MemTotal", 0)
            avail_kb = meminfo.get("MemAvailable", meminfo.get("MemFree", 0))
            used_kb = max(0, total_kb - avail_kb)
            ram_total_mb = total_kb // 1024
            ram_used_mb = used_kb // 1024
            if total_kb > 0:
                ram_percent = round((used_kb / float(total_kb)) * 100.0, 1)
        except Exception:
            pass

        disk_total_gb = 0.0
        disk_used_gb = 0.0
        disk_free_gb = 0.0
        disk_percent = 0.0
        try:
            vfs = os.statvfs(str(self.home_dir))
            total_bytes = vfs.f_frsize * vfs.f_blocks
            free_bytes = vfs.f_frsize * vfs.f_bavail
            used_bytes = max(0, total_bytes - (vfs.f_frsize * vfs.f_bfree))
            gib = 1024.0 ** 3
            disk_total_gb = round(total_bytes / gib, 1)
            disk_used_gb = round(used_bytes / gib, 1)
            disk_free_gb = round(free_bytes / gib, 1)
            if total_bytes > 0:
                disk_percent = round((used_bytes / float(total_bytes)) * 100.0, 1)
        except Exception:
            pass

        battery_percent: int | None = None
        battery_status: str | None = None
        charging: bool | None = None
        try:
            if self.power_supply_dir.is_dir():
                for entry in sorted(self.power_supply_dir.iterdir(), key=lambda p: p.name):
                    if not entry.name.startswith("BAT") or not entry.is_dir():
                        continue
                    cap_file = entry / "capacity"
                    st_file = entry / "status"
                    if cap_file.exists():
                        raw_cap = cap_file.read_text(encoding="utf-8").strip()
                        if raw_cap.isdigit():
                            battery_percent = max(0, min(100, int(raw_cap)))
                    if st_file.exists():
                        battery_status = st_file.read_text(encoding="utf-8").strip()
                        charging = battery_status.lower() in ("charging", "full")
                    break
        except Exception:
            pass

        thermal_celsius: float | None = None
        try:
            if self.thermal_dir.is_dir():
                temps: list[float] = []
                for zone in sorted(self.thermal_dir.iterdir(), key=lambda p: p.name):
                    if not zone.name.startswith("thermal_zone") or not zone.is_dir():
                        continue
                    tf = zone / "temp"
                    if tf.exists():
                        raw_t = tf.read_text(encoding="utf-8").strip()
                        if raw_t.lstrip("-").isdigit():
                            val = int(raw_t)
                            c = val / 1000.0 if abs(val) > 200 else float(val)
                            if -20.0 <= c <= 140.0:
                                temps.append(round(c, 1))
                if temps:
                    thermal_celsius = max(temps)
        except Exception:
            pass

        parts_msg = [
            f"CPU load {load_1m} ({cpu_count} cores, ~{cpu_load_percent}%)",
            f"RAM {ram_used_mb}/{ram_total_mb} MiB ({ram_percent}%)",
            f"Disk {disk_free_gb} GiB free ({disk_percent}% used)",
        ]
        if battery_percent is not None:
            parts_msg.append(f"Battery {battery_percent}% ({battery_status or 'unknown'})")
        if thermal_celsius is not None:
            parts_msg.append(f"Temp {thermal_celsius}°C")

        return {
            "ok": True,
            "verified": True,
            "cpu_count": cpu_count,
            "load_1m": load_1m,
            "load_5m": load_5m,
            "load_15m": load_15m,
            "cpu_load_percent": cpu_load_percent,
            "ram_total_mb": ram_total_mb,
            "ram_used_mb": ram_used_mb,
            "ram_percent": ram_percent,
            "disk_total_gb": disk_total_gb,
            "disk_used_gb": disk_used_gb,
            "disk_free_gb": disk_free_gb,
            "disk_percent": disk_percent,
            "battery_percent": battery_percent,
            "battery_status": battery_status,
            "charging": charging,
            "thermal_celsius": thermal_celsius,
            "message": " · ".join(parts_msg),
        }

    def _get_network_status(self) -> dict[str, Any]:
        has_nmcli = bool(shutil.which("nmcli"))
        has_rfkill = bool(shutil.which("rfkill"))
        if not has_nmcli and not has_rfkill:
            raise RuntimeError("Install NetworkManager (nmcli) or rfkill to inspect network and wireless radios.")

        devices: list[dict[str, str]] = []
        wifi_radio: str | None = None
        if has_nmcli:
            rc, out, _ = self.run_cmd(["nmcli", "-t", "-f", "DEVICE,TYPE,STATE,CONNECTION", "dev"], timeout=4.0)
            if rc == 0:
                for line in out.splitlines():
                    cols = line.split(":", 3)
                    if len(cols) >= 3:
                        devices.append(
                            {
                                "device": cols[0],
                                "type": cols[1],
                                "state": cols[2],
                                "connection": cols[3] if len(cols) > 3 else "",
                            }
                        )
            rc_w, out_w, _ = self.run_cmd(["nmcli", "radio", "wifi"], timeout=3.0)
            if rc_w == 0 and out_w.strip():
                wifi_radio = out_w.strip().lower()

        bluetooth_state: str | None = None
        if has_rfkill:
            rc_rf, out_rf, _ = self.run_cmd(["rfkill", "list", "bluetooth"], timeout=3.0)
            if rc_rf == 0 and out_rf:
                blocked = "soft blocked: yes" in out_rf.lower() or "hard blocked: yes" in out_rf.lower()
                bluetooth_state = "off" if blocked else "on"

        active_conns = [f"{d['device']} ({d['connection'] or d['state']})" for d in devices if d["state"].lower() == "connected"]
        summary_bits = [f"Wi-Fi: {wifi_radio or 'unknown'}"]
        if bluetooth_state is not None:
            summary_bits.append(f"Bluetooth: {bluetooth_state}")
        if active_conns:
            summary_bits.append(f"Active: {', '.join(active_conns)}")

        return {
            "ok": True,
            "verified": True,
            "wifi": wifi_radio or "unknown",
            "bluetooth": bluetooth_state or "unknown",
            "devices": devices,
            "message": " · ".join(summary_bits),
        }

    def _toggle_wifi(self, enabled: bool | None = None) -> dict[str, Any]:
        target_on = enabled
        if shutil.which("nmcli"):
            if target_on is None:
                rc, out, _ = self.run_cmd(["nmcli", "radio", "wifi"], timeout=3.0)
                cur = out.strip().lower() if rc == 0 else "enabled"
                target_on = cur != "enabled"
            arg = "on" if target_on else "off"
            rc, _, err = self.run_cmd(["nmcli", "radio", "wifi", arg], timeout=4.0)
            if rc != 0:
                raise RuntimeError(err.strip() or f"nmcli radio wifi {arg} failed.")
            return {
                "ok": True,
                "verified": True,
                "backend": "nmcli",
                "wifi_enabled": target_on,
                "message": f"Wi-Fi turned {'on' if target_on else 'off'} via nmcli.",
            }
        if shutil.which("rfkill"):
            if target_on is None:
                rc, out, _ = self.run_cmd(["rfkill", "list", "wifi"], timeout=3.0)
                blocked = rc == 0 and ("soft blocked: yes" in out.lower())
                target_on = blocked
            verb = "unblock" if target_on else "block"
            rc, _, err = self.run_cmd(["rfkill", verb, "wifi"], timeout=3.0)
            if rc != 0:
                raise RuntimeError(err.strip() or f"rfkill {verb} wifi failed.")
            return {
                "ok": True,
                "verified": True,
                "backend": "rfkill",
                "wifi_enabled": target_on,
                "message": f"Wi-Fi turned {'on' if target_on else 'off'} via rfkill.",
            }
        raise RuntimeError("Install nmcli or rfkill to toggle Wi-Fi.")

    def _toggle_bluetooth(self, enabled: bool | None = None) -> dict[str, Any]:
        target_on = enabled
        if shutil.which("rfkill"):
            if target_on is None:
                rc, out, _ = self.run_cmd(["rfkill", "list", "bluetooth"], timeout=3.0)
                blocked = rc == 0 and ("soft blocked: yes" in out.lower())
                target_on = blocked
            verb = "unblock" if target_on else "block"
            rc, _, err = self.run_cmd(["rfkill", verb, "bluetooth"], timeout=3.0)
            if rc == 0:
                return {
                    "ok": True,
                    "verified": True,
                    "backend": "rfkill",
                    "bluetooth_enabled": target_on,
                    "message": f"Bluetooth turned {'on' if target_on else 'off'} via rfkill.",
                }
        if shutil.which("bluetoothctl"):
            if target_on is None:
                rc, out, _ = self.run_cmd(["bluetoothctl", "show"], timeout=3.0)
                powered = rc == 0 and ("powered: yes" in out.lower())
                target_on = not powered
            arg = "on" if target_on else "off"
            rc, _, err = self.run_cmd(["bluetoothctl", "power", arg], timeout=4.0)
            if rc != 0:
                raise RuntimeError(err.strip() or f"bluetoothctl power {arg} failed.")
            return {
                "ok": True,
                "verified": True,
                "backend": "bluetoothctl",
                "bluetooth_enabled": target_on,
                "message": f"Bluetooth turned {'on' if target_on else 'off'} via bluetoothctl.",
            }
        raise RuntimeError("Install rfkill or bluetoothctl (bluez) to toggle Bluetooth.")

    def _close_app(self, app_name: str) -> dict[str, Any]:
        norm = app_name.strip().lower()
        target = CLOSE_APP_ALIASES.get(norm, norm)
        if target in PROTECTED_PROCESS_NAMES or norm in PROTECTED_PROCESS_NAMES:
            raise ValueError(f"Refusing to close protected system process '{target}'.")

        session = self._detect_session_type()
        if (session == "wayland" or not shutil.which("wmctrl")) and shutil.which("gdbus"):
            terms = self._window_match_terms(app_name)
            if target not in terms:
                terms.append(target)
            terms_json = json.dumps(terms)
            js = (
                f"(() => {{ const terms = {terms_json}; "
                "for (const a of global.get_window_actors()) { "
                "const w = a.meta_window; "
                "const t = (w.get_title() || '').toLowerCase(); "
                "const c = (w.get_wm_class() || '').toLowerCase(); "
                "if (terms.some(q => t.includes(q) || c.includes(q))) { "
                "w.delete(global.get_current_time()); "
                "return JSON.stringify({ closed: true, title: w.get_title() || '', wm_class: w.get_wm_class() || '' }); "
                "} } return JSON.stringify({ closed: false }); })()"
            )
            ok, payload, _ = self._gnome_shell_eval(js)
            if ok:
                try:
                    parsed = json.loads(payload)
                    if isinstance(parsed, dict) and parsed.get("closed"):
                        return {
                            "ok": True,
                            "verified": True,
                            "backend": "gnome-shell-dbus",
                            "app": target,
                            "message": f"Closed window '{parsed.get('title') or target}' gracefully.",
                        }
                except json.JSONDecodeError:
                    pass

        if shutil.which("wmctrl"):
            rc, _, _ = self.run_cmd(["wmctrl", "-c", app_name], timeout=4.0)
            if rc == 0:
                return {
                    "ok": True,
                    "verified": True,
                    "backend": "wmctrl",
                    "app": target,
                    "message": f"Closed window matching '{app_name}' via wmctrl.",
                }

        if shutil.which("pkill"):
            rc, _, err = self.run_cmd(["pkill", "-TERM", "-x", target], timeout=3.0)
            if rc == 0:
                return {
                    "ok": True,
                    "verified": True,
                    "backend": "pkill",
                    "app": target,
                    "message": f"Sent SIGTERM to '{target}'.",
                }
            raise RuntimeError(err.strip() or f"No running process found matching '{target}'.")

        raise RuntimeError(f"Could not close '{app_name}' (wmctrl/gdbus/pkill unavailable).")

    def _system_power(self, action: str) -> dict[str, Any]:
        if action == "lock":
            if not shutil.which("loginctl"):
                raise RuntimeError("loginctl is not available to lock this Linux session.")
            rc, _, err = self.run_cmd(["loginctl", "lock-session"], timeout=4.0)
            if rc != 0:
                raise RuntimeError(err.strip() or "Could not lock desktop session.")
            return {"ok": True, "verified": True, "action": "lock", "message": "Locked desktop session via loginctl."}

        subcmd_map = {
            "suspend": "suspend",
            "reboot": "reboot",
            "shutdown": "poweroff",
        }
        subcmd = subcmd_map.get(action)
        if not subcmd:
            raise ValueError(f"Unsupported system_power action '{action}'.")
        if not shutil.which("systemctl"):
            raise RuntimeError("systemctl is not available for system power management.")
        rc, _, err = self.run_cmd(["systemctl", subcmd], timeout=5.0)
        if rc != 0:
            raise RuntimeError(err.strip() or f"systemctl {subcmd} failed.")
        return {
            "ok": True,
            "verified": True,
            "action": action,
            "backend": "systemctl",
            "message": f"Initiated system power action '{action}' via systemctl {subcmd}.",
        }


def make_handler(state: AgentState) -> type[BaseHTTPRequestHandler]:
    class UltronAgentHandler(BaseHTTPRequestHandler):
        server_version = "UltronLocalLinuxAgent/2.0"

        def log_message(self, fmt: str, *args: Any) -> None:
            msg = redact_secrets(fmt % args)
            print(f"[ultron-agent] {msg}")

        def _send_cors_and_json(self, status: int, payload: dict[str, Any], origin: str | None) -> None:
            body = json.dumps(payload).encode("utf-8")
            self.send_response(status)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Length", str(len(body)))
            self.send_header("Cache-Control", "no-store")
            if origin and is_allowed_origin(origin, state.extra_origins):
                self.send_header("Access-Control-Allow-Origin", origin)
                self.send_header("Vary", "Origin")
                self.send_header("Access-Control-Allow-Headers", "Authorization, Content-Type")
                self.send_header("Access-Control-Allow-Methods", "GET, POST, DELETE, OPTIONS")
            self.end_headers()
            self.wfile.write(body)

        def _check_access(self) -> tuple[bool, str | None]:
            origin = self.headers.get("Origin")
            if not is_allowed_origin(origin, state.extra_origins):
                self._send_cors_and_json(HTTPStatus.FORBIDDEN, {"ok": False, "error": "Origin not allowed."}, None)
                return False, origin
            if not state.verify_token(self.headers.get("Authorization")):
                self._send_cors_and_json(
                    HTTPStatus.UNAUTHORIZED,
                    {"ok": False, "error": "Invalid or missing Bearer token."},
                    origin,
                )
                return False, origin
            return True, origin

        def _read_json_body(self) -> dict[str, Any]:
            raw_len = self.headers.get("Content-Length")
            length = int(raw_len) if raw_len and raw_len.isdigit() else 0
            if length > MAX_BODY_BYTES:
                raise ValueError("Request body exceeds 1 MiB limit.")
            if length == 0:
                return {}
            raw = self.rfile.read(length)
            parsed = json.loads(raw.decode("utf-8"))
            if not isinstance(parsed, dict):
                raise ValueError("JSON body must be an object.")
            return parsed

        def do_OPTIONS(self) -> None:  # noqa: N802
            origin = self.headers.get("Origin")
            if not is_allowed_origin(origin, state.extra_origins):
                self._send_cors_and_json(HTTPStatus.FORBIDDEN, {"ok": False, "error": "Origin not allowed."}, None)
                return
            self._send_cors_and_json(HTTPStatus.NO_CONTENT, {}, origin)

        def do_GET(self) -> None:  # noqa: N802
            ok, origin = self._check_access()
            if not ok:
                return
            parsed_url = urlparse(self.path)
            path = parsed_url.path
            if path == "/v1/health":
                sock_status = state._inspect_ydotool_socket()
                self._send_cors_and_json(
                    HTTPStatus.OK,
                    {
                        "ok": True,
                        "status": "ready",
                        "platform": platform.system().lower(),
                        "desktop_session": os.environ.get("XDG_SESSION_TYPE", "unknown").lower(),
                        "ydotool_socket": state.ydotool_socket,
                        "ydotool_socket_ready": bool(sock_status["ready"]),
                        "ydotool_socket_status": sock_status,
                        "pacing_mode": state._resolve_action_speed(),
                        "frame_stream_active": state.frame_stream_active,
                        "frame_buffer_size": len(state.frame_buffer),
                        "last_abort_signal": state.last_abort_signal,
                        "portal": state.portal_bridge.get_status(),
                        "wake_word": state.wake_word.get_status(),
                        "generation": state.cancel_generation,
                        "timestamp": int(time.time()),
                    },
                    origin,
                )
                return
            if path == "/v1/capabilities":
                self._send_cors_and_json(HTTPStatus.OK, state.probe_capabilities(), origin)
                return
            if path == "/v1/portal/status":
                self._send_cors_and_json(
                    HTTPStatus.OK,
                    {
                        "ok": True,
                        "bridge": state.portal_bridge.get_status(),
                        "capabilities": detect_portal_capabilities(),
                    },
                    origin,
                )
                return
            if path == "/v1/web/inspect":
                result = state.web_controller.inspect_page()
                code = HTTPStatus.OK if result.get("ok") else HTTPStatus.SERVICE_UNAVAILABLE
                self._send_cors_and_json(code, result, origin)
                return
            if path == "/v1/workers/status":
                self._send_cors_and_json(HTTPStatus.OK, state.workers.get_status(), origin)
                return
            if path == "/v1/health/system":
                self._send_cors_and_json(HTTPStatus.OK, state.system_guard.get_health_snapshot(), origin)
                return
            if path == "/v1/health/alerts":
                alerts = state.system_guard.drain_alerts()
                self._send_cors_and_json(
                    HTTPStatus.OK,
                    {"ok": True, "alerts": alerts, "count": len(alerts)},
                    origin,
                )
                return
            if path == "/v1/workers/events":
                events = state.workers.drain_events()
                self._send_cors_and_json(
                    HTTPStatus.OK,
                    {"ok": True, "events": events, "count": len(events)},
                    origin,
                )
                return
            if path == "/v1/wake/status":
                self._send_cors_and_json(HTTPStatus.OK, state.wake_listener.get_status(), origin)
                return
            if path == "/v1/routines":
                self._send_cors_and_json(HTTPStatus.OK, state.routines.list_routines(), origin)
                return
            if path == "/v1/context/clipboard":
                qs = parse_qs(parsed_url.query)
                try:
                    max_c = int(qs.get("max_chars", ["8000"])[0])
                except ValueError:
                    max_c = 8000
                self._send_cors_and_json(HTTPStatus.OK, {"ok": True, "clipboard": read_clipboard(max_chars=max_c)}, origin)
                return
            if path == "/v1/context/window":
                qs = parse_qs(parsed_url.query)
                try:
                    max_c = int(qs.get("max_chars", ["8000"])[0])
                except ValueError:
                    max_c = 8000
                self._send_cors_and_json(
                    HTTPStatus.OK,
                    {"ok": True, "active_window": read_active_window_context(max_chars=max_c)},
                    origin,
                )
                return
            if path == "/v1/context/snapshot":
                qs = parse_qs(parsed_url.query)
                inc_clip = qs.get("include_clipboard", ["1"])[0] not in ("0", "false", "False")
                inc_win = qs.get("include_window", ["1"])[0] not in ("0", "false", "False")
                try:
                    max_c = int(qs.get("max_chars", ["8000"])[0])
                except ValueError:
                    max_c = 8000
                self._send_cors_and_json(
                    HTTPStatus.OK,
                    get_screen_context(include_clipboard=inc_clip, include_window=inc_win, max_chars=max_c),
                    origin,
                )
                return
            if path == "/v1/memory/recall":
                qs = parse_qs(parsed_url.query)
                q = qs.get("q", [""])[0]
                proj = qs.get("project", [""])[0] or None
                try:
                    lim = int(qs.get("limit", ["5"])[0])
                except ValueError:
                    lim = 5
                results = state.memory_store.recall(q, project=proj, limit=lim)
                self._send_cors_and_json(HTTPStatus.OK, {"ok": True, "count": len(results), "results": results}, origin)
                return
            if path == "/v1/memory/recent":
                qs = parse_qs(parsed_url.query)
                proj = qs.get("project", [""])[0] or None
                try:
                    lim = int(qs.get("limit", ["10"])[0])
                except ValueError:
                    lim = 10
                results = state.memory_store.list_recent(limit=lim, project=proj)
                self._send_cors_and_json(HTTPStatus.OK, {"ok": True, "count": len(results), "results": results}, origin)
                return
            if path == "/v1/pacing":
                mode = state._resolve_action_speed()
                self._send_cors_and_json(
                    HTTPStatus.OK,
                    {
                        "ok": True,
                        "mode": mode,
                        "profile": dict(ACTION_SPEED_PROFILES.get(mode, ACTION_SPEED_PROFILES["balanced"])),
                        "supported_modes": ["deliberate", "balanced", "high_speed"],
                    },
                    origin,
                )
                return
            if path == "/v1/vision/buffer":
                qs = parse_qs(parsed_url.query)
                include_img = qs.get("image", ["0"])[0].lower() in ("1", "true", "yes")
                self._send_cors_and_json(
                    HTTPStatus.OK,
                    state.get_frame_buffer_metadata(include_latest_image=include_img),
                    origin,
                )
                return
            if path == "/v1/wake-word/status":
                self._send_cors_and_json(HTTPStatus.OK, state.wake_word.get_status(), origin)
                return
            if path in ("/vision/capture", "/v1/vision/capture"):
                qs = parse_qs(parsed_url.query)
                mode = (qs.get("mode", ["full"])[0] or "full").strip()
                lang = (qs.get("lang", ["eng+tam"])[0] or "eng+tam").strip()
                max_width_raw = qs.get("maxWidth", ["1024"])[0]
                include_ocr = qs.get("ocr", ["1"])[0].lower() not in ("0", "false", "no")
                include_image = qs.get("image", ["1"])[0].lower() not in ("0", "false", "no")
                try:
                    max_width = int(max_width_raw) if str(max_width_raw).isdigit() else 1024
                    result = state.capture_vision(
                        mode=mode,
                        max_width=max_width,
                        include_ocr=include_ocr,
                        include_image=include_image,
                        lang=lang,
                    )
                    status_code = HTTPStatus.OK if result.get("ok") else HTTPStatus.UNPROCESSABLE_ENTITY
                    self._send_cors_and_json(status_code, result, origin)
                except ValueError as exc:
                    self._send_cors_and_json(HTTPStatus.BAD_REQUEST, {"ok": False, "error": str(exc)}, origin)
                except Exception as exc:
                    self._send_cors_and_json(
                        HTTPStatus.UNPROCESSABLE_ENTITY,
                        {"ok": False, "error": redact_secrets(str(exc))},
                        origin,
                    )
                return
            self._send_cors_and_json(HTTPStatus.NOT_FOUND, {"ok": False, "error": "Unknown endpoint."}, origin)

        def do_DELETE(self) -> None:  # noqa: N802
            ok, origin = self._check_access()
            if not ok:
                return
            path = urlparse(self.path).path
            if path.startswith("/v1/memory/"):
                raw_id = path[len("/v1/memory/") :].strip()
                if not raw_id.isdigit():
                    self._send_cors_and_json(HTTPStatus.BAD_REQUEST, {"ok": False, "error": "Invalid memory entry id."}, origin)
                    return
                deleted = state.memory_store.forget(int(raw_id))
                status = HTTPStatus.OK if deleted else HTTPStatus.NOT_FOUND
                self._send_cors_and_json(status, {"ok": deleted, "id": int(raw_id)}, origin)
                return
            self._send_cors_and_json(HTTPStatus.NOT_FOUND, {"ok": False, "error": "Unknown endpoint."}, origin)

        def do_POST(self) -> None:  # noqa: N802
            ok, origin = self._check_access()
            if not ok:
                return
            path = urlparse(self.path).path
            try:
                body = self._read_json_body()
            except Exception as exc:
                self._send_cors_and_json(HTTPStatus.BAD_REQUEST, {"ok": False, "error": str(exc)}, origin)
                return

            if path == "/v1/stop":
                raw_src = str(body.get("source", "api_stop")).strip().lower() or "api_stop"
                source = raw_src if raw_src in ALLOWED_ABORT_SIGNALS else "api_stop"
                result = state.stop_all(str(body.get("reason", "User Stop")), source=source)
                self._send_cors_and_json(HTTPStatus.OK, result, origin)
                return

            if path == "/v1/abort-signal":
                signal_kind = str(body.get("signal", "")).strip().lower()
                try:
                    if signal_kind == "double_esc":
                        result = state.register_escape_press()
                    elif signal_kind == "physical_mouse":
                        raw_thresh = body.get("threshold_px", 65.0)
                        if isinstance(raw_thresh, bool) or not isinstance(raw_thresh, (int, float)):
                            raise ValueError("threshold_px must be a finite number between 10 and 2000.")
                        result = state.check_physical_mouse_abort(
                            body.get("x"),
                            body.get("y"),
                            threshold_px=float(raw_thresh),
                        )
                    elif signal_kind in ("barge_in", "manual", "api_stop"):
                        result = state.stop_all(
                            str(body.get("reason", f"Abort signal: {signal_kind}")),
                            source=signal_kind,
                        )
                        result["triggered"] = True
                    else:
                        raise ValueError("signal must be one of: double_esc, physical_mouse, barge_in, manual.")
                    self._send_cors_and_json(HTTPStatus.OK, result, origin)
                except ValueError as exc:
                    self._send_cors_and_json(HTTPStatus.BAD_REQUEST, {"ok": False, "error": str(exc)}, origin)
                return

            if path == "/v1/pacing":
                try:
                    result = state.set_pacing_mode(str(body.get("mode", "")))
                    self._send_cors_and_json(HTTPStatus.OK, result, origin)
                except ValueError as exc:
                    self._send_cors_and_json(HTTPStatus.BAD_REQUEST, {"ok": False, "error": str(exc)}, origin)
                return

            if path == "/v1/vision/stream":
                enabled = bool(body.get("enabled", False))
                try:
                    if enabled:
                        mode = str(body.get("mode", "full")).strip() or "full"
                        pacing = str(body["pacing"]).strip() if isinstance(body.get("pacing"), str) else None
                        result = state.start_frame_stream(mode=mode, pacing=pacing)
                    else:
                        stopped = state.stop_frame_stream()
                        result = state.get_frame_buffer_metadata()
                        result["stopped"] = stopped
                    self._send_cors_and_json(HTTPStatus.OK, result, origin)
                except ValueError as exc:
                    self._send_cors_and_json(HTTPStatus.BAD_REQUEST, {"ok": False, "error": str(exc)}, origin)
                return

            if path == "/v1/ground":
                try:
                    result = state.record_grounding_highlight(body)
                    self._send_cors_and_json(HTTPStatus.OK, result, origin)
                except ValueError as exc:
                    self._send_cors_and_json(HTTPStatus.BAD_REQUEST, {"ok": False, "error": str(exc)}, origin)
                return

            if path == "/v1/wake-word/toggle":
                enabled = bool(body.get("enabled", False))
                result = state.wake_word.set_enabled(enabled)
                self._send_cors_and_json(HTTPStatus.OK, result, origin)
                return

            if path == "/v1/wake-word/trigger":
                phrase = str(body.get("phrase", "Hey Ultron")).strip() or "Hey Ultron"
                ttl_raw = body.get("ttl_seconds", 30.0)
                ttl = float(ttl_raw) if isinstance(ttl_raw, (int, float)) else 30.0
                result = state.wake_word.trigger_detected(phrase=phrase, ttl_seconds=ttl)
                self._send_cors_and_json(HTTPStatus.OK, result, origin)
                return

            if path == "/v1/portal/session":
                try:
                    result = state.portal_bridge.start_or_restore_session()
                    self._send_cors_and_json(HTTPStatus.OK, result, origin)
                except Exception as exc:
                    self._send_cors_and_json(
                        HTTPStatus.UNPROCESSABLE_ENTITY,
                        {"ok": False, "error": redact_secrets(str(exc))},
                        origin,
                    )
                return

            if path == "/v1/portal/revoke":
                reason = str(body.get("reason", "API portal revoke")).strip() or "API portal revoke"
                clear_tok = bool(body.get("clear_restore_token", False))
                result = state.portal_bridge.revoke_session(reason, clear_restore_token=clear_tok)
                self._send_cors_and_json(HTTPStatus.OK, result, origin)
                return

            if path == "/v1/web/action":
                try:
                    result = state.web_controller.handle_action(body)
                    if result.get("needs_confirmation"):
                        code = HTTPStatus.ACCEPTED
                    elif result.get("ok"):
                        code = HTTPStatus.OK
                    elif result.get("fallback"):
                        code = HTTPStatus.SERVICE_UNAVAILABLE
                    else:
                        code = HTTPStatus.UNPROCESSABLE_ENTITY
                    self._send_cors_and_json(code, result, origin)
                except ValueError as exc:
                    self._send_cors_and_json(HTTPStatus.BAD_REQUEST, {"ok": False, "error": str(exc)}, origin)
                except PermissionError as exc:
                    self._send_cors_and_json(HTTPStatus.FORBIDDEN, {"ok": False, "error": str(exc)}, origin)
                return

            if path == "/v1/web/verify":
                try:
                    expected = body.get("expected") if isinstance(body.get("expected"), dict) else body
                    result = state.web_controller.verify_state(expected)
                    self._send_cors_and_json(HTTPStatus.OK, result, origin)
                except ValueError as exc:
                    self._send_cors_and_json(HTTPStatus.BAD_REQUEST, {"ok": False, "error": str(exc)}, origin)
                return

            if path == "/v1/workers/start":
                try:
                    workers_arg = body.get("workers")
                    if workers_arg is not None and not isinstance(workers_arg, list):
                        raise ValueError("workers must be a list of worker names.")
                    poll_raw = body.get("poll_interval_s")
                    poll_s = float(poll_raw) if isinstance(poll_raw, (int, float)) else None
                    result = state.workers.start(
                        workers=workers_arg,
                        build_dir=str(body["build_dir"]) if isinstance(body.get("build_dir"), str) else None,
                        build_status_file=str(body["build_status_file"]) if isinstance(body.get("build_status_file"), str) else None,
                        poll_interval_s=poll_s,
                        check_cdp=body.get("check_cdp", True) is not False,
                    )
                    self._send_cors_and_json(HTTPStatus.OK, result, origin)
                except PermissionError as exc:
                    self._send_cors_and_json(HTTPStatus.FORBIDDEN, {"ok": False, "error": str(exc)}, origin)
                except ValueError as exc:
                    self._send_cors_and_json(HTTPStatus.BAD_REQUEST, {"ok": False, "error": str(exc)}, origin)
                return

            if path == "/v1/workers/stop":
                try:
                    workers_arg = body.get("workers")
                    if workers_arg is not None and not isinstance(workers_arg, list):
                        raise ValueError("workers must be a list of worker names.")
                    result = state.workers.stop(workers=workers_arg)
                    self._send_cors_and_json(HTTPStatus.OK, result, origin)
                except ValueError as exc:
                    self._send_cors_and_json(HTTPStatus.BAD_REQUEST, {"ok": False, "error": str(exc)}, origin)
                return

            if path == "/v1/wake/start":
                try:
                    thr_raw = body.get("threshold")
                    thr = float(thr_raw) if isinstance(thr_raw, (int, float)) else None
                    result = state.wake_listener.start(threshold=thr)
                    code = HTTPStatus.OK if result.get("ok") else HTTPStatus.SERVICE_UNAVAILABLE
                    self._send_cors_and_json(code, result, origin)
                except ValueError as exc:
                    self._send_cors_and_json(HTTPStatus.BAD_REQUEST, {"ok": False, "error": str(exc)}, origin)
                return

            if path == "/v1/wake/stop":
                result = state.wake_listener.stop()
                self._send_cors_and_json(HTTPStatus.OK, result, origin)
                return

            if path == "/v1/routines/run":
                try:
                    rname = str(body.get("name") or "").strip()
                    if not rname:
                        raise ValueError("name is required.")
                    result = state.routines.run_routine(rname)
                    self._send_cors_and_json(HTTPStatus.OK, result, origin)
                except PermissionError as exc:
                    self._send_cors_and_json(HTTPStatus.FORBIDDEN, {"ok": False, "error": str(exc)}, origin)
                except ValueError as exc:
                    self._send_cors_and_json(HTTPStatus.BAD_REQUEST, {"ok": False, "error": str(exc)}, origin)
                return

            if path == "/v1/routines/save":
                try:
                    rname = str(body.get("name") or "").strip()
                    steps = body.get("steps")
                    desc = str(body.get("description") or "")
                    result = state.routines.save_routine(rname, steps, description=desc)
                    self._send_cors_and_json(HTTPStatus.OK, result, origin)
                except PermissionError as exc:
                    self._send_cors_and_json(HTTPStatus.FORBIDDEN, {"ok": False, "error": str(exc)}, origin)
                except ValueError as exc:
                    self._send_cors_and_json(HTTPStatus.BAD_REQUEST, {"ok": False, "error": str(exc)}, origin)
                return

            if path == "/v1/memory/remember":
                try:
                    title = str(body.get("title") or "")
                    content = str(body.get("content") or "")
                    project = str(body.get("project") or "default")
                    tags = body.get("tags")
                    entry_id = state.memory_store.remember(title=title, content=content, project=project, tags=tags)
                    self._send_cors_and_json(HTTPStatus.OK, {"ok": True, "id": entry_id}, origin)
                except PermissionError as exc:
                    self._send_cors_and_json(HTTPStatus.FORBIDDEN, {"ok": False, "error": str(exc)}, origin)
                except ValueError as exc:
                    self._send_cors_and_json(HTTPStatus.BAD_REQUEST, {"ok": False, "error": str(exc)}, origin)
                return

            if path in ("/vision/capture", "/v1/vision/capture"):
                mode = str(body.get("mode", "full")).strip() or "full"
                lang = str(body.get("lang", "eng+tam")).strip() or "eng+tam"
                max_width_raw = body.get("maxWidth", 1024)
                include_ocr = body.get("include_ocr", True) is not False
                include_image = body.get("include_image", True) is not False
                try:
                    max_width = int(max_width_raw) if isinstance(max_width_raw, (int, float)) else 1024
                    result = state.capture_vision(
                        mode=mode,
                        max_width=max_width,
                        include_ocr=include_ocr,
                        include_image=include_image,
                        lang=lang,
                    )
                    status_code = HTTPStatus.OK if result.get("ok") else HTTPStatus.UNPROCESSABLE_ENTITY
                    self._send_cors_and_json(status_code, result, origin)
                except ValueError as exc:
                    self._send_cors_and_json(HTTPStatus.BAD_REQUEST, {"ok": False, "error": str(exc)}, origin)
                except Exception as exc:
                    self._send_cors_and_json(
                        HTTPStatus.UNPROCESSABLE_ENTITY,
                        {"ok": False, "error": redact_secrets(str(exc))},
                        origin,
                    )
                return

            if path == "/v1/execute":
                tool = str(body.get("tool", "")).strip()
                args = body.get("args") if isinstance(body.get("args"), dict) else {}
                try:
                    result = state.execute_tool(tool, args)
                    self._send_cors_and_json(HTTPStatus.OK, result, origin)
                except PermissionError as exc:
                    self._send_cors_and_json(
                        HTTPStatus.FORBIDDEN,
                        {"ok": False, "error": redact_secrets(str(exc))},
                        origin,
                    )
                except ValueError as exc:
                    self._send_cors_and_json(HTTPStatus.BAD_REQUEST, {"ok": False, "error": str(exc)}, origin)
                except InterruptedError as exc:
                    self._send_cors_and_json(HTTPStatus.CONFLICT, {"ok": False, "cancelled": True, "error": str(exc)}, origin)
                except Exception as exc:
                    self._send_cors_and_json(
                        HTTPStatus.UNPROCESSABLE_ENTITY,
                        {"ok": False, "verified": False, "error": redact_secrets(str(exc))},
                        origin,
                    )
                return

            self._send_cors_and_json(HTTPStatus.NOT_FOUND, {"ok": False, "error": "Unknown endpoint."}, origin)

    return UltronAgentHandler


def resolve_pairing_config_path() -> Path:
    raw = os.environ.get("ULTRON_AGENT_CONFIG_PATH", "").strip()
    if raw:
        return Path(os.path.expanduser(raw)).resolve()
    return DEFAULT_PAIRING_CONFIG_PATH


def load_or_create_pairing_token(config_path: Path | None = None, explicit_token: str = "") -> str:
    """Reuse persisted mode-0600 pairing token so restarts do not force manual re-pairing."""
    if len(explicit_token.strip()) >= 16:
        return explicit_token.strip()
    target = config_path or resolve_pairing_config_path()
    try:
        if target.exists():
            data = json.loads(target.read_text(encoding="utf-8"))
            existing = str(data.get("token", "")).strip()
            if len(existing) >= 16:
                return existing
    except Exception:
        pass
    return secrets.token_urlsafe(32)


def save_pairing_config(url: str, token: str, ydotool_socket: str, config_path: Path | None = None) -> Path:
    """Persist loopback pairing config with owner-only 0600 permissions."""
    target = config_path or resolve_pairing_config_path()
    target.parent.mkdir(parents=True, exist_ok=True)
    payload = json.dumps(
        {
            "url": url,
            "token": token,
            "ydotool_socket": ydotool_socket,
            "updated_at": int(time.time()),
        },
        indent=2,
    )
    fd = os.open(str(target), os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    try:
        os.write(fd, payload.encode("utf-8"))
    finally:
        os.close(fd)
    try:
        os.chmod(target, 0o600)
    except OSError:
        pass
    return target


def main() -> None:
    host = os.environ.get("ULTRON_AGENT_HOST", DEFAULT_HOST).strip()
    if host not in ("127.0.0.1", "localhost"):
        raise SystemExit("Refusing to start: ULTRON_AGENT_HOST must be 127.0.0.1 or localhost.")
    port = int(os.environ.get("ULTRON_AGENT_PORT", str(DEFAULT_PORT)))

    config_path = resolve_pairing_config_path()
    ephemeral_token = os.environ.get("ULTRON_EPHEMERAL_TOKEN", "").strip() in ("1", "true", "yes")
    explicit_token = os.environ.get("ULTRON_AGENT_TOKEN", "").strip()
    if ephemeral_token:
        token = explicit_token if len(explicit_token) >= 16 else secrets.token_urlsafe(32)
    else:
        token = load_or_create_pairing_token(config_path, explicit_token)

    extra_raw = os.environ.get("ULTRON_ALLOWED_ORIGINS", "")
    extra_origins = {o.strip() for o in extra_raw.split(",") if o.strip()}

    backlight_env = os.environ.get("ULTRON_BACKLIGHT_DIR", "").strip()
    backlight_dir = Path(backlight_env) if backlight_env else None
    ydotool_socket = os.environ.get("ULTRON_YDOTOOL_SOCKET", "").strip() or None

    state = AgentState(
        token=token,
        extra_origins=extra_origins,
        backlight_dir=backlight_dir,
        ydotool_socket=ydotool_socket,
    )
    url = f"http://{host}:{port}"
    if not ephemeral_token:
        try:
            save_pairing_config(url, token, state.ydotool_socket, config_path)
        except OSError:
            pass

    server = ThreadingHTTPServer((host, port), make_handler(state))
    sock_status = state._inspect_ydotool_socket()
    sock_state = (
        "ready (read/write socket)"
        if sock_status["ready"]
        else f"not ready (exists={sock_status['exists']}, writable={sock_status['writable']})"
    )

    print("=" * 68)
    print("ULTRON LOCAL LINUX DESKTOP AGENT (PHASE 2)")
    print(f"Listening on   : {url} (loopback only)")
    masked_token = f"{token[:4]}... (redacted; stored in {config_path})" if not ephemeral_token else f"{token[:4]}... (ephemeral; redacted)"
    print(f"Pairing token  : {masked_token}")
    if not ephemeral_token:
        print(f"Pairing config : {config_path} (mode 0600)")
    print(f"ydotool socket : {state.ydotool_socket} ({sock_state})")
    print("Tools          : move_mouse (abs/rel), clicks, type_text, press_key, scroll, brightness, OCR, AT-SPI")
    print("=" * 68)

    def _handle_shutdown_signal(_signum: int, _frame: Any) -> None:
        state.routines.abort()
        state.wake_listener.stop()
        state.system_guard.stop()
        state.workers.stop()
        threading.Thread(target=server.shutdown, daemon=True).start()

    try:
        signal.signal(signal.SIGTERM, _handle_shutdown_signal)
        signal.signal(signal.SIGINT, _handle_shutdown_signal)
    except ValueError:
        pass

    state.portal_bridge.start_lock_watcher()
    state.system_guard.start()
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\n[ultron-agent] Shutting down cleanly...")
    finally:
        state.routines.abort()
        state.wake_listener.stop()
        state.system_guard.stop()
        state.workers.stop()
        state.portal_bridge.stop_lock_watcher()
        state.stop_all("Agent shutdown")
        state.memory_store.close()
        server.server_close()


if __name__ == "__main__":
    main()
