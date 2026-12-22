"""Skydive Mode FastAPI routes for on-demand floating voice overlay.

Drop-in module for ``src/ultron/server/`` on Ubuntu Wayland (`openultron-ydotoold.service`).
Include in your FastAPI app with:

    from ultron.server.skydive_routes import router as skydive_router
    app.include_router(skydive_router)
"""

from __future__ import annotations

import asyncio
import base64
import hashlib
import json
import logging
import os
import re
import shutil
import subprocess
import tempfile
import threading
import time
import urllib.error
import urllib.request
import uuid
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Literal, Optional

from fastapi import APIRouter, HTTPException
from pydantic import BaseModel, Field

logger = logging.getLogger("ultron.skydive")

router = APIRouter(prefix="/api/skydive", tags=["skydive"])

# ---------------------------------------------------------------------------
# Security & safety constants (aligned with Ultron Tier-1 confirmation policy)
# ---------------------------------------------------------------------------

_DESTRUCTIVE_PATTERNS = re.compile(
    r"\b("
    r"rm\s+-rf|rm\s+-r|delete|remove\s+file|unlink|wipe|format|mkfs|dd\s+if=|"
    r"shutdown|reboot|poweroff|halt|kill\s+-9|killall|pkill|"
    r"send\s+(?:this\s+)?(?:email|mail|message|dm|reply|slack)|"
    r"click\s+(?:on\s+)?(?:the\s+)?(?:submit|send|delete|remove|pay|purchase|buy|confirm)\b|"
    r"git\s+push\s+--force|git\s+reset\s+--hard|drop\s+table|sudo\s+"
    r")\b",
    re.IGNORECASE,
)

_CONFIRM_RE = re.compile(
    r"^\s*(?:ok(?:ay)?\s+)?(?:ultron[, ]+)?(?:yes|yeah|confirm|approve|proceed|go\s+ahead|"
    r"aamam|aama|ama|seri|sari|ஆம்|ஆமாம்|சரி)[.!\s]*$",
    re.IGNORECASE,
)

_CANCEL_RE = re.compile(
    r"^\s*(?:ok(?:ay)?\s+)?(?:ultron[, ]+)?(?:no|nope|cancel|abort|deny|reject|stop|"
    r"venda|vendam|venam|illai|illa|rattu|வேண்டாம்|இல்லை|ரத்து)[.!\s]*$",
    re.IGNORECASE,
)

_EXIT_SKYDIVE_RE = re.compile(
    r"^\s*(?:ultron[, ]+)?(?:exit|close|hide|quit|stop|deactivate)\s+skydive(?:\s+mode)?[.!\s]*$",
    re.IGNORECASE,
)

_SECRET_RE = re.compile(
    r"(AIza[0-9A-Za-z_-]{25,}|sk-[0-9A-Za-z_-]{20,}|ghp_[0-9A-Za-z]{20,}|"
    r"nvapi-[0-9A-Za-z_-]{20,}|Bearer\s+[A-Za-z0-9._~+/-]{16,})"
)

_MAX_TRANSCRIPT_CHARS = 4000
_MAX_TYPED_CHARS = 1200


def _redact(text: str) -> str:
    return _SECRET_RE.sub("[REDACTED]", text or "")


def _detect_ydotool_socket() -> Optional[str]:
    uid = os.getuid()
    candidates = [
        os.environ.get("ULTRON_YDOTOOL_SOCKET", "").strip(),
        os.environ.get("YDOTOOL_SOCKET", "").strip(),
        f"/run/openultron-ydotoold/{uid}.sock",
        f"/run/user/{uid}/.ydotool_socket",
    ]
    for sock in candidates:
        if sock and Path(sock).is_socket():
            return sock
    return None


def _safe_env() -> dict[str, str]:
    env = os.environ.copy()
    sock = _detect_ydotool_socket()
    if sock:
        env["YDOTOOL_SOCKET"] = sock
    return env


def _run_argv(
    argv: list[str],
    *,
    timeout: float = 5.0,
    input_text: Optional[str] = None,
) -> tuple[int, str, str]:
    """Execute an explicit argv list with shell=False (never shell=True)."""
    proc = subprocess.run(
        argv,
        input=input_text,
        capture_output=True,
        text=True,
        timeout=timeout,
        shell=False,
        env=_safe_env(),
    )
    return proc.returncode, proc.stdout or "", proc.stderr or ""


def _get_active_window_title() -> str:
    """Best-effort Wayland / XWayland / X11 active window title lookup."""
    session_type = (os.environ.get("XDG_SESSION_TYPE") or "").lower()
    if session_type == "wayland" or os.environ.get("WAYLAND_DISPLAY"):
        if shutil.which("gdbus"):
            js = (
                "(() => { const w = global.display.focus_window; "
                "return w ? ((w.get_wm_class() || '') + ' — ' + (w.get_title() || '')) : ''; })()"
            )
            try:
                rc, out, _ = _run_argv(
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
                        js,
                    ],
                    timeout=2.0,
                )
                if rc == 0 and "(true," in out:
                    m = re.search(r"\(true,\s*'([^']*)'\)", out)
                    if m and m.group(1).strip():
                        return m.group(1).strip()[:160]
            except Exception:
                pass
    if shutil.which("xdotool"):
        try:
            rc, out, _ = _run_argv(["xdotool", "getactivewindow", "getwindowname"], timeout=2.0)
            if rc == 0 and out.strip():
                return out.strip()[:160]
        except Exception:
            pass
    return "Active Desktop App"


def _capture_wayland_screen_b64() -> tuple[Optional[str], str]:
    """Capture ephemeral Wayland/GNOME screenshot + optional Tesseract OCR."""
    fd, tmp_name = tempfile.mkstemp(prefix="ultron-skydive-", suffix=".png")
    os.close(fd)
    tmp_path = Path(tmp_name)
    try:
        os.chmod(tmp_path, 0o600)
    except OSError:
        pass
    ocr_text = ""
    try:
        captured = False
        cmds: list[list[str]] = [
            ["grim", str(tmp_path)],
            ["gnome-screenshot", "-f", str(tmp_path)],
            ["spectacle", "-b", "-n", "-o", str(tmp_path)],
        ]
        if shutil.which("gdbus"):
            cmds.append(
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
                ]
            )
        for cmd in cmds:
            if shutil.which(cmd[0]):
                rc, _, _ = _run_argv(cmd, timeout=6.0)
                if rc == 0 and tmp_path.exists() and tmp_path.stat().st_size > 0:
                    captured = True
                    break
        if not captured:
            return None, ""
        raw = tmp_path.read_bytes()
        b64 = base64.b64encode(raw).decode("ascii")
        if shutil.which("tesseract"):
            rc, out, _ = _run_argv(
                ["tesseract", str(tmp_path), "stdout", "-l", "eng"], timeout=8.0
            )
            if rc == 0:
                ocr_text = _redact(out.strip())[:3000]
        return f"data:image/png;base64,{b64}", ocr_text
    except Exception as exc:
        logger.debug("Skydive screen capture skipped: %s", exc)
        return None, ""
    finally:
        tmp_path.unlink(missing_ok=True)


def _fetch_agent_vision_capture(
    agent_url: Optional[str] = None,
    timeout: float = 4.0,
) -> tuple[Optional[str], str, Optional[str]]:
    """Query the local Linux agent /vision/capture endpoint, falling back locally on failure."""
    url = (agent_url or os.environ.get("ULTRON_AGENT_URL") or "").strip()
    token = os.environ.get("ULTRON_AGENT_TOKEN", "").strip()
    if not url or not token:
        cfg_path = Path(
            os.environ.get("ULTRON_AGENT_CONFIG_PATH")
            or (Path.home() / ".config" / "ultron" / "agent-pairing.json")
        )
        try:
            if cfg_path.exists():
                parsed = json.loads(cfg_path.read_text(encoding="utf-8"))
                if not url and isinstance(parsed.get("url"), str):
                    url = parsed["url"].strip()
                if not token and isinstance(parsed.get("token"), str):
                    token = parsed["token"].strip()
        except Exception:
            pass

    target_url = f"{(url or 'http://127.0.0.1:47821').rstrip('/')}/vision/capture?image=1&ocr=1"
    headers = {"Authorization": f"Bearer {token}"} if token else {}
    req = urllib.request.Request(target_url, headers=headers, method="GET")
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            if 200 <= resp.status < 300:
                data = json.loads(resp.read().decode("utf-8"))
                if isinstance(data, dict) and data.get("ok"):
                    img = data.get("imageDataUrl")
                    ocr = _redact(str(data.get("ocr_text") or data.get("ocrText") or "").strip())[:3000]
                    win = data.get("active_window")
                    active_win = _redact(str(win).strip())[:160] if isinstance(win, str) and win.strip() else None
                    return (img if isinstance(img, str) else None), ocr, active_win
    except Exception as exc:
        logger.debug("Local agent /vision/capture fallback to direct capture: %s", exc)

    b64, ocr = _capture_wayland_screen_b64()
    return b64, ocr, None


def _write_clipboard(text: str) -> bool:
    if shutil.which("wl-copy"):
        rc, _, _ = _run_argv(["wl-copy"], timeout=2.5, input_text=text)
        return rc == 0
    if shutil.which("xclip"):
        rc, _, _ = _run_argv(
            ["xclip", "-i", "-selection", "clipboard"], timeout=2.5, input_text=text
        )
        return rc == 0
    return False


def _ydotool_type(text: str) -> tuple[bool, str]:
    clean = text.replace("\x00", "")[:_MAX_TYPED_CHARS]
    if not clean:
        return False, "Empty text."
    if not shutil.which("ydotool"):
        return False, "ydotool binary is not installed."
    sock = _detect_ydotool_socket()
    if not sock:
        return False, "openultron-ydotoold socket is unavailable."
    rc, _, err = _run_argv(["ydotool", "type", "--key-delay", "12", "--", clean], timeout=8.0)
    if rc != 0:
        return False, err.strip() or "ydotool type failed."
    return True, f"Typed {len(clean)} characters into target app."


def _ydotool_hotkey(combo: str) -> tuple[bool, str]:
    """Send safe common hotkeys (ctrl+s, ctrl+v, ctrl+c, enter, ctrl+shift+p)."""
    # Key codes from linux/input-event-codes.h
    key_map = {
        "ctrl": "29",
        "shift": "42",
        "alt": "56",
        "super": "125",
        "enter": "28",
        "esc": "1",
        "tab": "15",
        "space": "57",
        "c": "46",
        "v": "47",
        "s": "31",
        "z": "44",
        "p": "25",
        "a": "30",
        "f": "33",
    }
    parts = [p.strip().lower() for p in combo.split("+") if p.strip()]
    if not parts or any(p not in key_map for p in parts):
        return False, f"Unsupported hotkey: {combo}"
    if not shutil.which("ydotool") or not _detect_ydotool_socket():
        return False, "ydotool / openultron-ydotoold socket unavailable."
    seq = [f"{key_map[p]}:1" for p in parts] + [f"{key_map[p]}:0" for p in reversed(parts)]
    rc, _, err = _run_argv(["ydotool", "key", *seq], timeout=4.0)
    if rc != 0:
        return False, err.strip() or f"ydotool key {combo} failed."
    return True, f"Pressed {combo} in target app."


# ---------------------------------------------------------------------------
# In-memory Skydive state + pending confirmation store
# ---------------------------------------------------------------------------


@dataclass
class PendingConfirmation:
    id: str
    transcript: str
    target_app: str
    action_summary: str
    action_type: Literal["type", "hotkey", "clipboard", "brain"]
    payload: dict[str, Any]
    created_at: float = field(default_factory=time.time)
    expires_at: float = field(default_factory=lambda: time.time() + 120.0)


@dataclass
class SkydiveState:
    active: bool = False
    status: Literal[
        "idle", "listening", "thinking", "acting", "speaking", "awaiting_confirmation"
    ] = "idle"
    active_window: str = ""
    conversation_id: str = field(default_factory=lambda: f"skydive-{uuid.uuid4().hex[:8]}")
    pending: Optional[PendingConfirmation] = None
    updated_at: float = field(default_factory=time.time)
    lock: threading.Lock = field(default_factory=threading.Lock)


_STATE = SkydiveState()


# ---------------------------------------------------------------------------
# Request / Response Models
# ---------------------------------------------------------------------------


class SkydiveCommandRequest(BaseModel):
    transcript: str = Field(..., min_length=1, max_length=_MAX_TRANSCRIPT_CHARS)
    active_window: Optional[str] = Field(default=None, max_length=240)
    include_screen: bool = False
    conversation_id: Optional[str] = Field(default=None, max_length=120)
    confirmed: Optional[bool] = None
    pending_action_id: Optional[str] = Field(default=None, max_length=80)


class SkydiveToggleRequest(BaseModel):
    active: Optional[bool] = None
    active_window: Optional[str] = Field(default=None, max_length=240)


class SkydiveActionItem(BaseModel):
    tool: str
    status: Literal["executed", "pending_confirmation", "failed", "skipped"]
    detail: str


class SkydiveCommandResponse(BaseModel):
    ok: bool = True
    reply_text: str
    actions_taken: list[SkydiveActionItem] = Field(default_factory=list)
    target_app: str
    needs_confirmation: bool = False
    pending_action: Optional[dict[str, Any]] = None
    exit_skydive: bool = False


# ---------------------------------------------------------------------------
# Brain / Tool Execution Helpers
# ---------------------------------------------------------------------------


async def _call_ultron_brain(
    transcript: str,
    target_app: str,
    conversation_id: str,
    ocr_text: str,
    screenshot_b64: Optional[str],
) -> tuple[str, list[dict[str, Any]]]:
    """Invoke ``ultron_brain`` cleanly if available, returning (reply, proposed_actions)."""
    context_header = (
        f"[Skydive Overlay Context]\n"
        f"Target App: {target_app}\n"
        f"Conversation ID: {conversation_id}\n"
    )
    if ocr_text:
        context_header += f"Visible Screen OCR:\n{ocr_text[:1500]}\n"
    prompt = f"{context_header}\nUser Voice Command: {transcript}"

    brain_mod = None
    for mod_name in ("ultron.server.ultron_brain", "src.ultron.server.ultron_brain", "ultron_brain"):
        try:
            brain_mod = __import__(mod_name, fromlist=["*"])
            break
        except ImportError:
            continue

    if brain_mod is not None:
        for fn_name in ("run_skydive_step", "handle_voice_command", "generate_reply", "chat"):
            fn = getattr(brain_mod, fn_name, None)
            if callable(fn):
                try:
                    kwargs: dict[str, Any] = {
                        "prompt": prompt,
                        "transcript": transcript,
                        "active_window": target_app,
                        "conversation_id": conversation_id,
                    }
                    if screenshot_b64:
                        kwargs["image_data_url"] = screenshot_b64
                    if asyncio.iscoroutinefunction(fn):
                        out = await fn(**kwargs)
                    else:
                        out = await asyncio.to_thread(fn, **kwargs)
                    if isinstance(out, dict):
                        return (
                            str(out.get("reply_text") or out.get("reply") or ""),
                            list(out.get("actions") or []),
                        )
                    if isinstance(out, str):
                        return out, []
                except TypeError:
                    # Fallback positional call if legacy brain function accepts one prompt arg
                    out = await asyncio.to_thread(fn, prompt)
                    return str(out), []
                except Exception as exc:
                    logger.warning("ultron_brain.%s failed: %s", fn_name, exc)

    return (
        f"Continuing in {target_app}: received \"{transcript[:160]}\". "
        "Connect ultron_brain.py or a configured LLM key to generate full multi-step edits.",
        [],
    )


def _infer_direct_action(transcript: str) -> Optional[tuple[str, dict[str, Any], str, bool]]:
    """Map direct voice instructions to safe in-app continuation tools."""
    text = transcript.strip()
    type_match = re.match(r"^(?:type|write|insert|enter)\s+(.+)$", text, re.IGNORECASE)
    if type_match:
        payload = type_match.group(1).strip()
        risky = bool(_DESTRUCTIVE_PATTERNS.search(payload))
        return "type", {"text": payload}, f'Type "{payload[:48]}"', risky

    if re.match(r"^(?:save(?:\s+(?:this|the)\s+file)?|press\s+ctrl\s*\+?\s*s)[.!\s]*$", text, re.IGNORECASE):
        return "hotkey", {"combo": "ctrl+s"}, "Save active file (Ctrl+S)", False

    if re.match(r"^(?:paste(?:\s+that)?|press\s+ctrl\s*\+?\s*v)[.!\s]*$", text, re.IGNORECASE):
        return "hotkey", {"combo": "ctrl+v"}, "Paste from clipboard (Ctrl+V)", False

    if re.match(r"^(?:undo(?:\s+that)?|press\s+ctrl\s*\+?\s*z)[.!\s]*$", text, re.IGNORECASE):
        return "hotkey", {"combo": "ctrl+z"}, "Undo last edit (Ctrl+Z)", False

    copy_match = re.match(r"^copy\s+(.+)\s+to\s+clipboard[.!\s]*$", text, re.IGNORECASE)
    if copy_match:
        val = copy_match.group(1).strip()
        return "clipboard", {"text": val}, f'Copy "{val[:40]}" to clipboard', False

    return None


def _execute_direct_action(
    action_type: str, payload: dict[str, Any]
) -> SkydiveActionItem:
    if action_type == "type":
        ok, detail = _ydotool_type(str(payload.get("text", "")))
        return SkydiveActionItem(
            tool="ydotool_type",
            status="executed" if ok else "failed",
            detail=detail,
        )
    if action_type == "hotkey":
        ok, detail = _ydotool_hotkey(str(payload.get("combo", "")))
        return SkydiveActionItem(
            tool="ydotool_hotkey",
            status="executed" if ok else "failed",
            detail=detail,
        )
    if action_type == "clipboard":
        ok = _write_clipboard(str(payload.get("text", "")))
        return SkydiveActionItem(
            tool="clipboard_write",
            status="executed" if ok else "failed",
            detail="Copied text to system clipboard." if ok else "Clipboard utility unavailable.",
        )
    return SkydiveActionItem(tool=action_type, status="skipped", detail="No executable action.")


# ---------------------------------------------------------------------------
# FastAPI Routes
# ---------------------------------------------------------------------------


@router.get("/status")
async def get_skydive_status() -> dict[str, Any]:
    active_win = await asyncio.to_thread(_get_active_window_title)
    ydotool_ready = bool(shutil.which("ydotool") and _detect_ydotool_socket())
    with _STATE.lock:
        if _STATE.pending and time.time() > _STATE.pending.expires_at:
            _STATE.pending = None
        if active_win and active_win != "Active Desktop App":
            _STATE.active_window = active_win
        return {
            "active": _STATE.active,
            "status": _STATE.status,
            "active_window": _STATE.active_window or active_win,
            "ydotool_ready": ydotool_ready,
            "ydotool_socket": _detect_ydotool_socket(),
            "pending_confirmation": (
                {
                    "id": _STATE.pending.id,
                    "summary": _STATE.pending.action_summary,
                    "target_app": _STATE.pending.target_app,
                }
                if _STATE.pending
                else None
            ),
            "conversation_id": _STATE.conversation_id,
            "updated_at": _STATE.updated_at,
        }


@router.post("/toggle")
async def toggle_skydive(req: Optional[SkydiveToggleRequest] = None) -> dict[str, Any]:
    detected_window = await asyncio.to_thread(_get_active_window_title)
    with _STATE.lock:
        next_active = (
            req.active
            if req is not None and req.active is not None
            else (not _STATE.active)
        )
        _STATE.active = next_active
        _STATE.status = "listening" if next_active else "idle"
        if req is not None and req.active_window:
            _STATE.active_window = req.active_window.strip()[:160]
        elif detected_window:
            _STATE.active_window = detected_window
        if not next_active:
            _STATE.pending = None
        _STATE.updated_at = time.time()
        return {
            "ok": True,
            "active": _STATE.active,
            "status": _STATE.status,
            "active_window": _STATE.active_window,
            "conversation_id": _STATE.conversation_id,
        }


@router.post("/command", response_model=SkydiveCommandResponse)
async def run_skydive_command(req: SkydiveCommandRequest) -> SkydiveCommandResponse:
    transcript = _redact(req.transcript.strip())
    if not transcript:
        raise HTTPException(status_code=400, detail="transcript is required.")

    detected_win = await asyncio.to_thread(_get_active_window_title)
    target_app = (req.active_window or "").strip() or detected_win or "Active Desktop App"
    conv_id = (req.conversation_id or "").strip() or _STATE.conversation_id

    if _EXIT_SKYDIVE_RE.match(transcript):
        with _STATE.lock:
            _STATE.active = False
            _STATE.status = "idle"
            _STATE.pending = None
            _STATE.updated_at = time.time()
        return SkydiveCommandResponse(
            reply_text="Exiting Skydive Mode.",
            actions_taken=[],
            target_app=target_app,
            needs_confirmation=False,
            exit_skydive=True,
        )

    # 1. Resolve pending confirmation via explicit flag or voice confirmation/cancellation
    with _STATE.lock:
        pending = _STATE.pending
        if pending and time.time() > pending.expires_at:
            _STATE.pending = None
            pending = None

    if pending is not None:
        is_confirm = req.confirmed is True or bool(_CONFIRM_RE.match(transcript))
        is_cancel = req.confirmed is False or bool(_CANCEL_RE.match(transcript))
        if is_cancel:
            with _STATE.lock:
                _STATE.pending = None
                _STATE.status = "listening"
                _STATE.updated_at = time.time()
            return SkydiveCommandResponse(
                reply_text=f'Cancelled "{pending.action_summary}".',
                actions_taken=[
                    SkydiveActionItem(
                        tool=pending.action_type,
                        status="skipped",
                        detail="Rejected by user confirmation gate.",
                    )
                ],
                target_app=pending.target_app,
                needs_confirmation=False,
            )
        if is_confirm:
            with _STATE.lock:
                _STATE.pending = None
                _STATE.status = "acting"
                _STATE.updated_at = time.time()
            action_item = await asyncio.to_thread(
                _execute_direct_action, pending.action_type, pending.payload
            )
            with _STATE.lock:
                _STATE.status = "speaking"
                _STATE.updated_at = time.time()
            return SkydiveCommandResponse(
                reply_text=f'Confirmed and executed in {pending.target_app}: {action_item.detail}',
                actions_taken=[action_item],
                target_app=pending.target_app,
                needs_confirmation=False,
            )

    # 2. Check direct app-continuation commands & destructive safety gate
    with _STATE.lock:
        _STATE.active = True
        _STATE.active_window = target_app
        _STATE.conversation_id = conv_id
        _STATE.status = "thinking"
        _STATE.updated_at = time.time()

    direct = _infer_direct_action(transcript)
    is_destructive = bool(_DESTRUCTIVE_PATTERNS.search(transcript))

    if direct is not None:
        action_type, payload, summary, payload_risky = direct
        if is_destructive or payload_risky:
            pending_id = f"sky_{hashlib.sha256(f'{time.time()}:{transcript}'.encode()).hexdigest()[:10]}"
            new_pending = PendingConfirmation(
                id=pending_id,
                transcript=transcript,
                target_app=target_app,
                action_summary=summary,
                action_type=action_type,  # type: ignore[arg-type]
                payload=payload,
            )
            with _STATE.lock:
                _STATE.pending = new_pending
                _STATE.status = "awaiting_confirmation"
                _STATE.updated_at = time.time()
            return SkydiveCommandResponse(
                reply_text=f'Confirm before acting in {target_app}: {summary}. Say "confirm" or "cancel".',
                actions_taken=[
                    SkydiveActionItem(
                        tool=action_type,
                        status="pending_confirmation",
                        detail=summary,
                    )
                ],
                target_app=target_app,
                needs_confirmation=True,
                pending_action={
                    "id": pending_id,
                    "summary": summary,
                    "tool": action_type,
                },
            )

        with _STATE.lock:
            _STATE.status = "acting"
            _STATE.updated_at = time.time()
        item = await asyncio.to_thread(_execute_direct_action, action_type, payload)
        with _STATE.lock:
            _STATE.status = "speaking"
            _STATE.updated_at = time.time()
        return SkydiveCommandResponse(
            reply_text=f"Done in {target_app}: {item.detail}",
            actions_taken=[item],
            target_app=target_app,
            needs_confirmation=False,
        )

    if is_destructive:
        pending_id = f"sky_{hashlib.sha256(f'{time.time()}:{transcript}'.encode()).hexdigest()[:10]}"
        summary = f"Run high-risk command in {target_app}: {transcript[:80]}"
        new_pending = PendingConfirmation(
            id=pending_id,
            transcript=transcript,
            target_app=target_app,
            action_summary=summary,
            action_type="clipboard",
            payload={"text": transcript},
        )
        with _STATE.lock:
            _STATE.pending = new_pending
            _STATE.status = "awaiting_confirmation"
            _STATE.updated_at = time.time()
        return SkydiveCommandResponse(
            reply_text=f'Confirmation needed for "{transcript[:80]}" in {target_app}. Say "confirm" or "cancel".',
            actions_taken=[
                SkydiveActionItem(
                    tool="safety_gate",
                    status="pending_confirmation",
                    detail=summary,
                )
            ],
            target_app=target_app,
            needs_confirmation=True,
            pending_action={"id": pending_id, "summary": summary, "tool": "safety_gate"},
        )

    # 3. Optional Wayland screenshot + OCR capture (local agent first, direct fallback), then invoke ultron_brain
    screenshot_b64: Optional[str] = None
    ocr_text = ""
    actions_taken: list[SkydiveActionItem] = []
    if req.include_screen:
        screenshot_b64, ocr_text, agent_win = await asyncio.to_thread(_fetch_agent_vision_capture)
        if agent_win and not (req.active_window and req.active_window.strip()):
            target_app = agent_win
        if screenshot_b64 or ocr_text or agent_win:
            actions_taken.append(
                SkydiveActionItem(
                    tool="vision_capture",
                    status="executed",
                    detail=f"Captured screen context for {target_app}",
                )
            )

    reply_text, brain_actions = await _call_ultron_brain(
        transcript=transcript,
        target_app=target_app,
        conversation_id=conv_id,
        ocr_text=ocr_text,
        screenshot_b64=screenshot_b64,
    )

    for act in brain_actions[:3]:
        act_type = str(act.get("tool") or "")
        act_payload = dict(act.get("args") or {})
        if act_type in ("type", "hotkey", "clipboard"):
            actions_taken.append(await asyncio.to_thread(_execute_direct_action, act_type, act_payload))

    with _STATE.lock:
        _STATE.status = "speaking"
        _STATE.updated_at = time.time()

    return SkydiveCommandResponse(
        reply_text=reply_text,
        actions_taken=actions_taken,
        target_app=target_app,
        needs_confirmation=False,
    )
