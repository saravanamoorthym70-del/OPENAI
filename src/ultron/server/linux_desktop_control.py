"""Linux desktop input tools backed by xdotool (X11) or ydotool (Wayland).

Wayland requires ydotoold plus access to /dev/uinput. Ultron never elevates
itself; when that user-session setup is absent, actions fail with setup help.
Potentially destructive or outbound actions are prepared for confirmation.
"""

from __future__ import annotations

import os
import re
import shutil
import subprocess
from typing import Any

TOOLS = [
    {
        "type": "function",
        "function": {
            "name": "desktop_click",
            "description": "Click screen coordinates in the currently visible Linux desktop. Use the latest user-approved screen reading; provide a short target intent.",
            "parameters": {"type": "object", "properties": {"x": {"type": "integer"}, "y": {"type": "integer"}, "intent": {"type": "string"}}, "required": ["x", "y", "intent"]},
        },
    },
    {
        "type": "function",
        "function": {
            "name": "desktop_type",
            "description": "Type text into the currently focused Linux desktop field. Never type passwords, API keys, or other secrets.",
            "parameters": {"type": "object", "properties": {"text": {"type": "string"}}, "required": ["text"]},
        },
    },
    {
        "type": "function",
        "function": {
            "name": "desktop_keys",
            "description": "Press a simple Linux desktop key or shortcut such as enter, esc, tab, ctrl+l, or alt+tab.",
            "parameters": {"type": "object", "properties": {"keys": {"type": "string"}, "intent": {"type": "string"}}, "required": ["keys"]},
        },
    },
    {
        "type": "function",
        "function": {
            "name": "desktop_scroll",
            "description": "Scroll the currently focused Linux desktop window up or down a limited amount.",
            "parameters": {"type": "object", "properties": {"direction": {"type": "string", "enum": ["up", "down"]}, "amount": {"type": "integer"}}, "required": ["direction"]},
        },
    },
]
NAMES = {t["function"]["name"] for t in TOOLS}
_RISKY = re.compile(r"\b(send|submit|publish|delete|remove|buy|pay|purchase|transfer|install|allow|grant|accept|agree|close|log ?out|shut ?down|restart|reboot|turn off|power off)\b", re.I)
_KEY_RE = re.compile(r"^[a-zA-Z0-9_+-]{1,64}$")
_MAX_TEXT = 1000


def _backend() -> str | None:
    wayland = os.environ.get("XDG_SESSION_TYPE", "").lower() == "wayland" or bool(os.environ.get("WAYLAND_DISPLAY"))
    if wayland:
        return shutil.which("ydotool")
    return shutil.which("xdotool") or shutil.which("ydotool")


def _run(args: list[str]) -> str:
    return _run_sequence([args])


def _run_sequence(commands: list[list[str]]) -> str:
    """Run discrete ydotool commands in order (ydotool accepts one subcommand per process)."""
    wayland = os.environ.get("XDG_SESSION_TYPE", "").lower() == "wayland" or bool(os.environ.get("WAYLAND_DISPLAY"))
    if wayland and shutil.which("ydotool"):
        socket_path = os.environ.get("YDOTOOL_SOCKET", os.path.expanduser("~/.ydotool_socket"))
        if not os.path.exists(socket_path):
            return (
                "Wayland desktop control is installed but its private ydotool daemon is not running. "
                "Run scripts/install-ydotoold-system.sh once from the OpenUltron checkout, "
                "then restart Ultron."
            )
    backend = _backend()
    if not backend:
        if os.environ.get("XDG_SESSION_TYPE", "").lower() == "wayland":
            return "Linux desktop input is not set up. Install ydotool and start ydotoold for your user session; Ultron will not request root access."
        return "Linux desktop input is not set up. Install xdotool (X11) or ydotool (Wayland)."
    for args in commands:
        try:
            done = subprocess.run([backend, *args], capture_output=True, text=True, timeout=5, check=False)
        except (OSError, subprocess.TimeoutExpired) as exc:
            return f"Desktop input failed: {type(exc).__name__}. Check the user-session input daemon/permissions."
        if done.returncode:
            detail = (done.stderr or done.stdout).strip()[:180]
            return f"Desktop input failed: {detail or 'input backend rejected the action'}."
    return "ok"


def run(name: str, args: dict[str, Any], said: str) -> Any:
    if not _backend():
        return _run([])
    if name == "desktop_click":
        x, y = int(args.get("x", -1)), int(args.get("y", -1))
        intent = str(args.get("intent", "")).strip()[:100]
        if not (0 <= x <= 20000 and 0 <= y <= 20000):
            return "Click coordinates are outside the allowed range."
        if not intent:
            return "Describe the visible target before clicking."
        if _RISKY.search(intent):
            return {"confirm": f"The target may {intent}. Say yes to continue, or cancel.", "action": name, "args": {"x": x, "y": y, "intent": intent}}
        if "xdotool" in (_backend() or ""):
            return _run(["mousemove", str(x), str(y), "click", "1"])
        return _run_sequence([
            ["mousemove", "--absolute", "-x", str(x), "-y", str(y)],
            ["click", "0xC0"],
        ])
    if name == "desktop_type":
        text = str(args.get("text", ""))[:_MAX_TEXT]
        if not text:
            return "There is no text to type."
        if re.search(r"(?i)(api[_ -]?key|password|secret|token|one.time.code)", text):
            return "I won't type text that looks like a credential or one-time code."
        if "xdotool" in (_backend() or ""):
            return _run(["type", "--clearmodifiers", "--delay", "1", "--", text])
        return _run(["type", text])
    if name == "desktop_keys":
        keys = str(args.get("keys", "")).strip().lower()
        if not _KEY_RE.fullmatch(keys):
            return "That key name is not supported."
        intent = str(args.get("intent", "")).strip()
        if keys in {"alt+f4", "ctrl+q", "ctrl+w", "ctrl+shift+w", "shift+delete", "ctrl+shift+delete", "ctrl+alt+delete"} or _RISKY.search(intent):
            return {"confirm": f"Pressing {keys} may {intent or 'close or change the current app'}. Say yes to continue, or cancel.", "action": name, "args": {"keys": keys, "intent": intent}}
        return _run(["key", keys])
    if name == "desktop_scroll":
        direction = str(args.get("direction", "")).lower()
        if direction not in {"up", "down"}:
            return "Choose up or down."
        amount = max(1, min(int(args.get("amount", 3)), 12))
        if "xdotool" in (_backend() or ""):
            return _run(["click", "--repeat", str(amount), "--delay", "40", "4" if direction == "up" else "5"])
        return _run(["mousemove", "--wheel", "-y", str(amount * (120 if direction == "up" else -120))])
    return "Unknown Linux desktop action."


def execute(action: str, args: dict[str, Any]) -> str:
    # The confirmation state is stored by the brain and tied to the user's
    # immediate next utterance. Re-run validation before executing it.
    if action == "desktop_click":
        x, y = int(args.get("x", -1)), int(args.get("y", -1))
        if not (0 <= x <= 20000 and 0 <= y <= 20000):
            return "Click coordinates are outside the allowed range."
        backend = _backend() or ""
        if "xdotool" in backend:
            return _run(["mousemove", str(x), str(y), "click", "1"])
        return _run_sequence([
            ["mousemove", "--absolute", "-x", str(x), "-y", str(y)],
            ["click", "0xC0"],
        ])
    if action == "desktop_keys":
        keys = str(args.get("keys", "")).strip().lower()
        if not _KEY_RE.fullmatch(keys):
            return "That key name is not supported."
        return _run(["key", keys])
    return "That action cannot be confirmed on Linux."
