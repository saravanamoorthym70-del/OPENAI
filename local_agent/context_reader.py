#!/usr/bin/env python3
"""Zero-VLM Screen-Context & Clipboard Intelligence reader for OpenUltron.

Reads Wayland clipboard (wl-paste --no-newline, shell=False, timeout 3s) and active
window accessibility text (via atspi_bridge.inspect_accessibility_tree) on demand.

Security guarantees:
- Strictly in-memory read-only: never writes clipboard contents to disk or logs.
- Applies lightweight secret redaction before returning text (API keys, Bearer tokens,
  PRIVATE KEY blocks, and .env-style secret assignments).
- Hard-bounded output size (max_chars, default 8000).
"""

from __future__ import annotations

import re
import shutil
import subprocess
from typing import Any, Callable, Dict, Optional, Tuple

try:
    from atspi_bridge import inspect_accessibility_tree as _default_atspi_inspect
except ImportError:
    try:
        from local_agent.atspi_bridge import inspect_accessibility_tree as _default_atspi_inspect
    except ImportError:
        _default_atspi_inspect = None  # type: ignore

DEFAULT_MAX_CHARS = 8_000

_PRIVATE_KEY_RE = re.compile(
    r"-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----",
    re.MULTILINE,
)
_BEARER_RE = re.compile(r"(Bearer\s+)[A-Za-z0-9._~+/=-]{10,}", re.IGNORECASE)
_API_KEY_PATTERNS = (
    re.compile(r"\bAIza[0-9A-Za-z_-]{20,}\b"),
    re.compile(r"\bsk-[A-Za-z0-9_-]{16,}\b"),
    re.compile(r"\bgh[pousr]_[A-Za-z0-9]{20,}\b"),
    re.compile(r"\bnvapi-[A-Za-z0-9_-]{20,}\b"),
)
_ENV_SECRET_RE = re.compile(
    r"(?im)^([ \t]*(?:export[ \t]+)?[A-Z0-9_]*(?:API_KEY|SECRET|TOKEN|PASSWORD|PASSWD|PRIVATE_KEY)[A-Z0-9_]*[ \t]*=[ \t]*)([^\r\n#]+)"
)


def redact_sensitive_text(text: str) -> Tuple[str, bool]:
    """Mask obvious API keys, Bearer tokens, PRIVATE KEY blocks, and .env-style secrets."""
    if not text:
        return "", False
    redacted = False
    out = text

    def _sub_flag(pattern: re.Pattern[str], repl: Any, src: str) -> str:
        nonlocal redacted
        new_src, count = pattern.subn(repl, src)
        if count > 0:
            redacted = True
        return new_src

    out = _sub_flag(_PRIVATE_KEY_RE, "[REDACTED_PRIVATE_KEY]", out)
    out = _sub_flag(_BEARER_RE, r"\1[REDACTED_TOKEN]", out)
    for pat in _API_KEY_PATTERNS:
        out = _sub_flag(pat, "[REDACTED_API_KEY]", out)
    out = _sub_flag(_ENV_SECRET_RE, r"\1[REDACTED]", out)
    return out, redacted


def _bound_text(text: str, max_chars: int) -> Tuple[str, bool]:
    limit = max(64, min(32_000, int(max_chars)))
    if len(text) > limit:
        return text[:limit], True
    return text, False


def read_clipboard(
    max_chars: int = DEFAULT_MAX_CHARS,
    *,
    runner: Optional[Callable[[list[str], float], Tuple[int, str, str]]] = None,
    which_fn: Callable[[str], Optional[str]] = shutil.which,
) -> Dict[str, Any]:
    """Read plain text from Wayland clipboard via wl-paste --no-newline (never logged/saved)."""
    wl_bin = which_fn("wl-paste")
    if not wl_bin and runner is None:
        return {
            "available": False,
            "text": "",
            "truncated": False,
            "redacted": False,
            "reason": "wl-paste is not installed.",
        }

    argv = [wl_bin or "wl-paste", "--no-newline", "--type", "text"]
    try:
        if runner is not None:
            rc, out, _err = runner(argv, 3.0)
        else:
            proc = subprocess.run(
                argv,
                shell=False,
                capture_output=True,
                text=True,
                timeout=3.0,
                check=False,
            )
            rc, out = proc.returncode, proc.stdout or ""
    except subprocess.TimeoutExpired:
        return {
            "available": False,
            "text": "",
            "truncated": False,
            "redacted": False,
            "reason": "wl-paste timed out after 3s.",
        }
    except Exception as exc:
        return {
            "available": False,
            "text": "",
            "truncated": False,
            "redacted": False,
            "reason": str(exc),
        }

    if rc != 0 or not out:
        return {
            "available": False,
            "text": "",
            "truncated": False,
            "redacted": False,
            "reason": "Clipboard is empty or non-text.",
        }

    bounded, truncated = _bound_text(out, max_chars)
    safe_text, redacted = redact_sensitive_text(bounded)
    return {
        "available": True,
        "text": safe_text,
        "truncated": truncated,
        "redacted": redacted,
    }


def read_active_window_context(
    max_chars: int = DEFAULT_MAX_CHARS,
    *,
    inspector: Optional[Callable[..., Dict[str, Any]]] = None,
) -> Dict[str, Any]:
    """Query AT-SPI bridge for active window title, app, focused element, and visible text summary."""
    fn = inspector or _default_atspi_inspect
    if fn is None:
        return {
            "available": False,
            "app": "",
            "title": "",
            "focused": None,
            "text": "",
            "truncated": False,
            "reason": "AT-SPI bridge unavailable.",
        }

    try:
        raw = fn(timeout_s=0.8, max_nodes=80, max_depth=5, interactive_only=False)
    except Exception as exc:
        return {
            "available": False,
            "app": "",
            "title": "",
            "focused": None,
            "text": "",
            "truncated": False,
            "reason": str(exc),
        }

    if not isinstance(raw, dict) or not raw.get("available"):
        return {
            "available": False,
            "app": "",
            "title": "",
            "focused": None,
            "text": "",
            "truncated": False,
            "reason": str((raw or {}).get("message") or "AT-SPI unavailable in current session."),
        }

    active = raw.get("active_window") if isinstance(raw.get("active_window"), dict) else {}
    app_name = str(active.get("app") or active.get("application") or "").strip()[:120]
    title = str(active.get("title") or active.get("name") or "").strip()[:240]

    elements = raw.get("elements") if isinstance(raw.get("elements"), list) else []
    focused_info: Optional[Dict[str, str]] = None
    lines: list[str] = []
    for el in elements:
        if not isinstance(el, dict):
            continue
        role = str(el.get("role") or "").strip()
        label = str(el.get("name") or el.get("text") or "").strip()
        if label:
            lines.append(f"[{role}] {label}" if role else label)
        if focused_info is None and el.get("focused"):
            focused_info = {"role": role, "text": label[:240]}

    joined = "\n".join(lines)
    bounded, truncated = _bound_text(joined, max_chars)
    safe_text, redacted = redact_sensitive_text(bounded)
    safe_title, title_redacted = redact_sensitive_text(title)
    return {
        "available": True,
        "app": app_name,
        "title": safe_title,
        "focused": focused_info,
        "text": safe_text,
        "truncated": truncated or bool(raw.get("truncated")),
        "redacted": redacted or title_redacted,
    }


def get_screen_context(
    include_clipboard: bool = True,
    include_window: bool = True,
    max_chars: int = DEFAULT_MAX_CHARS,
    *,
    clipboard_reader: Optional[Callable[[int], Dict[str, Any]]] = None,
    window_reader: Optional[Callable[[int], Dict[str, Any]]] = None,
) -> Dict[str, Any]:
    """Return a compact, bounded, secret-redacted screen + clipboard snapshot."""
    clip_data = (
        (clipboard_reader(max_chars) if clipboard_reader else read_clipboard(max_chars=max_chars))
        if include_clipboard
        else {"available": False, "text": "", "truncated": False, "redacted": False}
    )
    win_data = (
        (window_reader(max_chars) if window_reader else read_active_window_context(max_chars=max_chars))
        if include_window
        else {"available": False, "app": "", "title": "", "focused": None, "text": "", "truncated": False}
    )
    return {
        "ok": True,
        "clipboard": clip_data,
        "active_window": win_data,
    }
