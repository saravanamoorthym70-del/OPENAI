#!/usr/bin/env python3
"""ULTRON Web Inspection, Control & Self-Verification Controller.

Connects to an active Chromium/Chrome instance via Chrome DevTools Protocol (CDP)
on http://127.0.0.1:9222 or an optional Playwright session, with a clean graceful
fallback telling callers to use open_url + ydotool / Wayland portal when neither is
available.

Security guarantees:
- Strict URL allowlist: http:// and https:// only (blocks javascript:, file:, data:, etc.).
- Redacts password/token/secret input values from page inspection output.
- Level-2 confirmation gating (needs_confirmation=True) before submitting or clicking
  elements that look like payments, account deletions, password changes, or external sends.
- Never fakes verification: verify_state returns genuine before/after observations.
"""

from __future__ import annotations

import base64
import hashlib
import importlib.util
import json
import os
import re
import socket
import struct
import threading
import time
from typing import Any, Callable, Dict, List, Optional, Tuple
from urllib.parse import urlparse
from urllib.request import Request, urlopen

DEFAULT_CDP_URL = "http://127.0.0.1:9222"
ALLOWED_URL_SCHEMES = {"http", "https"}
BLOCKED_URL_SCHEMES = {"javascript", "file", "data", "vbscript", "chrome", "chrome-extension", "about"}

SENSITIVE_INPUT_RE = re.compile(
    r"(password|passwd|pwd|passcode|pin|secret|token|api[-_\s]?key|auth|bearer|cvv|cvc|ssn|card[-_\s]?number|otp)",
    re.IGNORECASE,
)

SENSITIVE_ACTION_RE = re.compile(
    r"\b("
    r"pay(\s+now)?|checkout|place\s+order|complete\s+purchase|buy\s+now|confirm\s+payment|submit\s+payment|billing|"
    r"delete\s+(my\s+)?account|deactivate\s+account|close\s+account|permanently\s+delete|remove\s+account|"
    r"change\s+password|reset\s+password|update\s+password|save\s+password|"
    r"send\s+(email|mail|message|reply|dm|transfer|money)|submit\s+order|transfer\s+funds|wire\s+transfer|"
    r"publish\s+now|post\s+publicly|confirm\s+delete"
    r")\b",
    re.IGNORECASE,
)

ALLOWED_KEYS = {
    "Enter", "Tab", "Escape", "Backspace", "Delete", "Space",
    "ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight",
    "Home", "End", "PageUp", "PageDown",
    "Control+a", "Control+c", "Control+v", "Control+l", "Control+r",
    "Control+t", "Control+w", "Control+f", "F5",
}


def validate_web_url(url: str) -> str:
    """Allow strictly http:// and https:// URLs. Reject dangerous schemes cleanly."""
    clean = str(url or "").strip()
    if not clean:
        raise ValueError("URL must not be empty.")
    if any(ch in clean for ch in ("\r", "\n", "\x00")):
        raise ValueError("URL contains invalid control characters.")
    parsed = urlparse(clean)
    scheme = (parsed.scheme or "").lower()
    if not scheme:
        # Reject scheme-less strings containing dangerous prefixes like "javascript:..."
        prefix = clean.split(":", 1)[0].strip().lower() if ":" in clean else ""
        if prefix in BLOCKED_URL_SCHEMES:
            raise ValueError(f"Blocked dangerous URL scheme '{prefix}:'.")
        raise ValueError("URL must start with http:// or https://.")
    if scheme in BLOCKED_URL_SCHEMES or scheme not in ALLOWED_URL_SCHEMES:
        raise ValueError(f"Blocked URL scheme '{scheme}:'. Only http:// and https:// are allowed.")
    if not parsed.netloc:
        raise ValueError("URL must include a valid host.")
    return clean


def redact_element_record(el: Dict[str, Any]) -> Dict[str, Any]:
    """Strip sensitive values from password/token/secret inputs before returning inspection data."""
    out = dict(el)
    el_type = str(out.get("type") or "").lower()
    hint = " ".join(
        str(out.get(k) or "")
        for k in ("name", "id", "aria_label", "placeholder", "selector", "label", "autocomplete")
    )
    is_sensitive = el_type == "password" or bool(SENSITIVE_INPUT_RE.search(hint))
    if is_sensitive:
        if "value" in out and out["value"] not in (None, ""):
            out["value"] = "[REDACTED]"
            out["redacted"] = True
        elif el_type == "password":
            out["value"] = "[REDACTED]"
            out["redacted"] = True
    return out


def is_sensitive_submit_action(
    *,
    action: str,
    target_text: str = "",
    target_selector: str = "",
    target_role: str = "",
    is_form_submit: bool = False,
) -> Tuple[bool, str]:
    """Detect payments, account deletions, password changes, or external sends requiring Level-2 approval."""
    if action not in ("click", "press_key", "submit", "type_text"):
        return False, ""
    if action == "type_text":
        return False, ""
    combined = " ".join(part for part in (target_text, target_selector, target_role) if part).strip()
    m = SENSITIVE_ACTION_RE.search(combined)
    if m:
        phrase = m.group(0).strip()
        return True, f"Sensitive web action detected ('{phrase}'). Confirmation required before proceeding."
    if is_form_submit and re.search(r"(pay|delete|password|send|checkout|transfer|purchase|order)", combined, re.I):
        return True, "Sensitive form submission detected. Confirmation required before proceeding."
    return False, ""


def _build_inspect_js() -> str:
    return r"""(() => {
  const textSummary = ((document.body && document.body.innerText) || '')
    .replace(/\s+/g, ' ').trim().slice(0, 1500);
  const nodes = Array.from(document.querySelectorAll(
    'a[href], button, input, textarea, select, [role="button"], [role="link"], [role="textbox"], [role="checkbox"], [role="menuitem"]'
  )).slice(0, 80);
  const elements = nodes.map((el, idx) => {
    const ref = 'e' + (idx + 1);
    const tag = (el.tagName || '').toLowerCase();
    const role = (el.getAttribute('role') || (tag === 'a' ? 'link' : tag === 'button' ? 'button' : tag === 'input' ? (el.type === 'submit' ? 'button' : 'textbox') : tag)).toLowerCase();
    const type = (el.getAttribute('type') || '').toLowerCase();
    const name = el.getAttribute('name') || '';
    const id = el.getAttribute('id') || '';
    const aria = el.getAttribute('aria-label') || '';
    const placeholder = el.getAttribute('placeholder') || '';
    const text = (el.innerText || el.value || aria || placeholder || '').toString().replace(/\s+/g, ' ').trim().slice(0, 120);
    const sensitive = type === 'password' || /password|token|secret|api[-_]?key|otp|cvv|card/i.test([name, id, aria, placeholder].join(' '));
    let selector = tag;
    if (id) selector = '#' + CSS.escape(id);
    else if (name) selector = tag + '[name="' + name.replace(/"/g, '\\"') + '"]';
    else if (aria) selector = tag + '[aria-label="' + aria.replace(/"/g, '\\"') + '"]';
    return {
      ref,
      tag,
      role,
      type,
      name,
      id,
      aria_label: aria,
      placeholder,
      text: sensitive && tag === 'input' ? '[REDACTED]' : text,
      value: tag === 'input' || tag === 'textarea' ? (sensitive ? '[REDACTED]' : String(el.value || '').slice(0, 120)) : undefined,
      selector,
      redacted: sensitive && (tag === 'input' || tag === 'textarea'),
      disabled: !!el.disabled
    };
  });
  return {
    url: location.href,
    title: document.title || '',
    text_summary: textSummary,
    interactive_elements: elements,
    console_errors: Array.isArray(window.__ultronConsoleErrors) ? window.__ultronConsoleErrors.slice(-15) : [],
    page_errors: Array.isArray(window.__ultronPageErrors) ? window.__ultronPageErrors.slice(-15) : []
  };
})()"""


class _MinimalCDPWebSocket:
    """Tiny stdlib RFC-6455 client for loopback CDP JSON-RPC (no external dependencies)."""

    def __init__(self, ws_url: str, timeout: float = 4.0) -> None:
        parsed = urlparse(ws_url)
        if parsed.scheme != "ws" or parsed.hostname not in ("127.0.0.1", "localhost"):
            raise ValueError("CDP WebSocket URL must be loopback ws://127.0.0.1 or ws://localhost.")
        self.host = parsed.hostname
        self.port = parsed.port or 9222
        self.path = parsed.path + (f"?{parsed.query}" if parsed.query else "")
        self.timeout = timeout
        self._msg_id = 0

    def send_command(self, method: str, params: Optional[Dict[str, Any]] = None) -> Dict[str, Any]:
        sock = socket.create_connection((self.host, self.port), timeout=self.timeout)
        try:
            key = base64.b64encode(os.urandom(16)).decode("ascii")
            handshake = (
                f"GET {self.path} HTTP/1.1\r\n"
                f"Host: {self.host}:{self.port}\r\n"
                f"Upgrade: websocket\r\n"
                f"Connection: Upgrade\r\n"
                f"Sec-WebSocket-Key: {key}\r\n"
                f"Sec-WebSocket-Version: 13\r\n\r\n"
            )
            sock.sendall(handshake.encode("ascii"))
            resp = b""
            while b"\r\n\r\n" not in resp:
                chunk = sock.recv(4096)
                if not chunk:
                    raise RuntimeError("CDP WebSocket handshake closed unexpectedly.")
                resp += chunk
            if b"101 " not in resp.split(b"\r\n", 1)[0]:
                raise RuntimeError("CDP WebSocket upgrade failed.")

            self._msg_id += 1
            req_id = self._msg_id
            payload = json.dumps({"id": req_id, "method": method, "params": params or {}}).encode("utf-8")
            mask_key = os.urandom(4)
            header = bytearray([0x81])
            plen = len(payload)
            if plen < 126:
                header.append(0x80 | plen)
            elif plen < 65536:
                header.append(0x80 | 126)
                header.extend(struct.pack("!H", plen))
            else:
                header.append(0x80 | 127)
                header.extend(struct.pack("!Q", plen))
            masked = bytes(b ^ mask_key[i % 4] for i, b in enumerate(payload))
            sock.sendall(bytes(header) + mask_key + masked)

            # Read frames until matching id arrives
            deadline = time.monotonic() + self.timeout
            while time.monotonic() < deadline:
                b0 = self._recv_exact(sock, 2)
                opcode = b0[0] & 0x0F
                is_masked = bool(b0[1] & 0x80)
                length = b0[1] & 0x7F
                if length == 126:
                    length = struct.unpack("!H", self._recv_exact(sock, 2))[0]
                elif length == 127:
                    length = struct.unpack("!Q", self._recv_exact(sock, 8))[0]
                mkey = self._recv_exact(sock, 4) if is_masked else b""
                data = self._recv_exact(sock, length)
                if is_masked:
                    data = bytes(b ^ mkey[i % 4] for i, b in enumerate(data))
                if opcode == 0x8:
                    break
                if opcode == 0x1:
                    parsed = json.loads(data.decode("utf-8", errors="replace"))
                    if parsed.get("id") == req_id:
                        if "error" in parsed:
                            raise RuntimeError(str(parsed["error"].get("message") or parsed["error"]))
                        return parsed.get("result") or {}
            raise TimeoutError(f"CDP command '{method}' timed out.")
        finally:
            try:
                sock.close()
            except Exception:
                pass

    @staticmethod
    def _recv_exact(sock: socket.socket, n: int) -> bytes:
        buf = bytearray()
        while len(buf) < n:
            chunk = sock.recv(n - len(buf))
            if not chunk:
                raise RuntimeError("CDP WebSocket closed while reading frame.")
            buf.extend(chunk)
        return bytes(buf)


class _LiveCDPClient:
    """Real loopback Chrome DevTools Protocol client (http://127.0.0.1:9222)."""

    def __init__(self, cdp_url: str = DEFAULT_CDP_URL, timeout: float = 2.5) -> None:
        self.cdp_url = cdp_url.rstrip("/")
        self.timeout = timeout

    def _get_active_ws_url(self) -> Tuple[str, str]:
        req = Request(f"{self.cdp_url}/json/list", method="GET")
        with urlopen(req, timeout=self.timeout) as resp:
            targets = json.loads(resp.read().decode("utf-8"))
        pages = [t for t in targets if isinstance(t, dict) and t.get("type") == "page" and t.get("webSocketDebuggerUrl")]
        if not pages:
            raise RuntimeError("No active Chrome/Chromium page target found on CDP.")
        chosen = pages[0]
        return str(chosen["webSocketDebuggerUrl"]), str(chosen.get("url") or "")

    def is_available(self) -> bool:
        try:
            self._get_active_ws_url()
            return True
        except Exception:
            return False

    def _eval(self, expression: str) -> Any:
        ws_url, _ = self._get_active_ws_url()
        ws = _MinimalCDPWebSocket(ws_url, timeout=max(self.timeout, 4.0))
        res = ws.send_command("Runtime.evaluate", {"expression": expression, "returnByValue": True, "awaitPromise": True})
        if res.get("exceptionDetails"):
            exc = res["exceptionDetails"]
            raise RuntimeError(str(exc.get("text") or "JavaScript evaluation error"))
        return (res.get("result") or {}).get("value")

    def inspect_page(self) -> Dict[str, Any]:
        val = self._eval(_build_inspect_js())
        if not isinstance(val, dict):
            raise RuntimeError("CDP inspect returned unexpected payload.")
        return val

    def navigate(self, url: str) -> Dict[str, Any]:
        ws_url, before_url = self._get_active_ws_url()
        ws = _MinimalCDPWebSocket(ws_url, timeout=6.0)
        ws.send_command("Page.enable", {})
        ws.send_command("Page.navigate", {"url": url})
        # Wait briefly for readyState complete
        deadline = time.monotonic() + 5.0
        ready = "loading"
        while time.monotonic() < deadline:
            try:
                ready = str(self._eval("document.readyState") or "")
                if ready == "complete":
                    break
            except Exception:
                pass
            time.sleep(0.15)
        snap = self.inspect_page()
        return {"before_url": before_url, "after_url": snap.get("url", url), "title": snap.get("title", ""), "ready_state": ready}

    def click(self, selector_or_target: Any) -> Dict[str, Any]:
        target_json = json.dumps(selector_or_target)
        js = f"""(() => {{
            const t = {target_json};
            let el = null;
            if (typeof t === 'string') {{
                try {{ el = document.querySelector(t); }} catch (_e) {{}}
                if (!el) {{
                    const q = t.toLowerCase();
                    const cands = Array.from(document.querySelectorAll('a,button,input[type=submit],input[type=button],[role=button],[role=link]'));
                    el = cands.find(c => ((c.innerText || c.value || c.getAttribute('aria-label') || '').toLowerCase().includes(q)));
                }}
            }} else if (t && typeof t === 'object') {{
                const role = (t.role || '').toLowerCase();
                const name = (t.name || '').toLowerCase();
                const cands = Array.from(document.querySelectorAll('a,button,input,textarea,select,[role]'));
                el = cands.find(c => {{
                    const r = (c.getAttribute('role') || c.tagName.toLowerCase()).toLowerCase();
                    const lbl = (c.innerText || c.value || c.getAttribute('aria-label') || '').toLowerCase();
                    return (!role || r === role || (role === 'button' && c.tagName === 'BUTTON') || (role === 'link' && c.tagName === 'A')) && (!name || lbl.includes(name));
                }});
            }}
            if (!el) return {{ ok: false, error: 'Element not found' }};
            el.scrollIntoView({{ block: 'center' }});
            el.click();
            return {{ ok: true, text: (el.innerText || el.value || '').slice(0, 120), tag: el.tagName.toLowerCase() }};
        }})()"""
        return dict(self._eval(js) or {"ok": False, "error": "Click failed"})

    def type_text(self, selector_or_target: Any, text: str) -> Dict[str, Any]:
        target_json = json.dumps(selector_or_target)
        val_json = json.dumps(text)
        js = f"""(() => {{
            const t = {target_json};
            let el = null;
            if (typeof t === 'string') {{
                try {{ el = document.querySelector(t); }} catch (_e) {{}}
                if (!el) {{
                    const q = t.toLowerCase();
                    const cands = Array.from(document.querySelectorAll('input,textarea,[contenteditable=true],[role=textbox]'));
                    el = cands.find(c => ((c.getAttribute('aria-label') || c.getAttribute('placeholder') || c.getAttribute('name') || '').toLowerCase().includes(q)));
                }}
            }}
            if (!el) return {{ ok: false, error: 'Input element not found' }};
            el.focus();
            if ('value' in el) {{
                el.value = {val_json};
                el.dispatchEvent(new Event('input', {{ bubbles: true }}));
                el.dispatchEvent(new Event('change', {{ bubbles: true }}));
            }} else {{
                el.textContent = {val_json};
            }}
            return {{ ok: true, tag: el.tagName.toLowerCase() }};
        }})()"""
        return dict(self._eval(js) or {"ok": False, "error": "Type failed"})

    def press_key(self, key: str) -> Dict[str, Any]:
        ws_url, _ = self._get_active_ws_url()
        ws = _MinimalCDPWebSocket(ws_url, timeout=4.0)
        parts = key.split("+")
        main_key = parts[-1]
        ws.send_command("Input.dispatchKeyEvent", {"type": "keyDown", "key": main_key})
        ws.send_command("Input.dispatchKeyEvent", {"type": "keyUp", "key": main_key})
        return {"ok": True, "key": key}

    def scroll(self, direction: str, amount: int) -> Dict[str, Any]:
        dy = amount if direction == "down" else -amount if direction == "up" else 0
        dx = amount if direction == "right" else -amount if direction == "left" else 0
        self._eval(f"window.scrollBy({dx}, {dy});")
        return {"ok": True, "direction": direction, "amount": amount}


class WebController:
    """Unified deterministic web inspection, control, and verification controller."""

    def __init__(
        self,
        *,
        cdp_url: Optional[str] = None,
        cdp_client: Optional[Any] = None,
        playwright_client: Optional[Any] = None,
    ) -> None:
        self.cdp_url = (cdp_url or os.environ.get("ULTRON_CDP_URL") or DEFAULT_CDP_URL).rstrip("/")
        self._cdp_client = cdp_client
        self._playwright_client = playwright_client
        self._lock = threading.Lock()
        self._last_refs: Dict[str, Dict[str, Any]] = {}
        self._last_url: Optional[str] = None

    def _resolve_backend(self) -> Tuple[str, Any]:
        if self._cdp_client is not None:
            return "cdp", self._cdp_client
        if self._playwright_client is not None:
            return "playwright", self._playwright_client
        live = _LiveCDPClient(self.cdp_url)
        if live.is_available():
            return "cdp", live
        if importlib.util.find_spec("playwright") is not None:
            # Playwright installed; caller may pass an active page/client or attach to CDP endpoint
            return "unavailable", None
        return "unavailable", None

    def _fallback_response(self, reason: str = "") -> Dict[str, Any]:
        return {
            "ok": False,
            "backend": "fallback",
            "fallback": True,
            "fallback_suggestion": "open_url+ydotool",
            "error": (
                reason
                or "No active CDP browser endpoint found at http://127.0.0.1:9222. "
                "Start Chrome/Chromium with --remote-debugging-port=9222, or fall back to open_url + ydotool / Wayland portal."
            ),
        }

    def _resolve_target(self, target: Any) -> Tuple[Any, Dict[str, Any]]:
        if isinstance(target, str):
            clean = target.strip()
            with self._lock:
                if clean in self._last_refs:
                    meta = dict(self._last_refs[clean])
                    return meta.get("selector") or clean, meta
            return clean, {"text": clean, "selector": clean}
        if isinstance(target, dict):
            ref = str(target.get("ref") or "").strip()
            if ref:
                with self._lock:
                    if ref in self._last_refs:
                        meta = dict(self._last_refs[ref])
                        return meta.get("selector") or ref, meta
            if target.get("selector"):
                return str(target["selector"]), dict(target)
            if target.get("role") or target.get("name"):
                return {"role": target.get("role", ""), "name": target.get("name", "")}, dict(target)
            if target.get("text"):
                return str(target["text"]), dict(target)
        raise ValueError("Target must be a ref ID, CSS selector, role+name object, or visible text.")

    def inspect_page(self) -> Dict[str, Any]:
        backend, client = self._resolve_backend()
        if client is None:
            return self._fallback_response()
        try:
            raw = client.inspect_page()
            if not isinstance(raw, dict):
                return {"ok": False, "backend": backend, "error": "Invalid inspection response."}
            raw_url = str(raw.get("url") or "")
            raw_elements = raw.get("interactive_elements") or []
            redacted_elements: List[Dict[str, Any]] = []
            refs: Dict[str, Dict[str, Any]] = {}
            for idx, item in enumerate(raw_elements):
                if not isinstance(item, dict):
                    continue
                rec = redact_element_record(item)
                ref = str(rec.get("ref") or f"e{idx + 1}")
                rec["ref"] = ref
                redacted_elements.append(rec)
                refs[ref] = rec
            with self._lock:
                self._last_refs = refs
                self._last_url = raw_url or self._last_url
            return {
                "ok": True,
                "backend": backend,
                "url": raw_url,
                "title": str(raw.get("title") or ""),
                "text_summary": str(raw.get("text_summary") or "")[:1500],
                "interactive_elements": redacted_elements,
                "console_errors": list(raw.get("console_errors") or []),
                "page_errors": list(raw.get("page_errors") or []),
            }
        except Exception as exc:
            return {"ok": False, "backend": backend, "error": f"Web inspection failed: {exc}"}

    def navigate(self, url: str) -> Dict[str, Any]:
        safe_url = validate_web_url(url)
        backend, client = self._resolve_backend()
        if client is None:
            return self._fallback_response()
        before_url = self._last_url
        try:
            res = client.navigate(safe_url)
            after_url = str((res or {}).get("after_url") or "")
            with self._lock:
                self._last_url = after_url or safe_url
            return {
                "ok": True,
                "backend": backend,
                "before_url": (res or {}).get("before_url", before_url),
                "after_url": after_url or safe_url,
                "title": str((res or {}).get("title") or ""),
                "ready_state": str((res or {}).get("ready_state") or "complete"),
            }
        except Exception as exc:
            return {"ok": False, "backend": backend, "error": f"Navigation failed: {exc}"}

    def click(self, target: Any, *, confirmed: bool = False) -> Dict[str, Any]:
        resolved, meta = self._resolve_target(target)
        sensitive, reason = is_sensitive_submit_action(
            action="click",
            target_text=str(meta.get("text") or meta.get("aria_label") or meta.get("name") or ""),
            target_selector=str(meta.get("selector") or (resolved if isinstance(resolved, str) else "")),
            target_role=str(meta.get("role") or ""),
            is_form_submit=str(meta.get("type") or "").lower() == "submit",
        )
        if sensitive and not confirmed:
            return {
                "ok": False,
                "needs_confirmation": True,
                "status": "awaiting_approval",
                "reason": reason,
                "target": str(meta.get("text") or meta.get("selector") or target)[:120],
            }
        backend, client = self._resolve_backend()
        if client is None:
            return self._fallback_response()
        before_url = self._last_url
        try:
            res = client.click(resolved)
            if isinstance(res, dict) and not res.get("ok", True):
                return {"ok": False, "backend": backend, "before_url": before_url, "error": res.get("error", "Click target not found.")}
            return {"ok": True, "backend": backend, "action": "click", "target": resolved, "before_url": before_url, "result": res}
        except Exception as exc:
            return {"ok": False, "backend": backend, "before_url": before_url, "error": f"Click failed: {exc}"}

    def type_text(self, target: Any, text: str) -> Dict[str, Any]:
        if not isinstance(text, str):
            raise ValueError("text must be a string.")
        resolved, meta = self._resolve_target(target)
        backend, client = self._resolve_backend()
        if client is None:
            return self._fallback_response()
        try:
            res = client.type_text(resolved, text)
            if isinstance(res, dict) and not res.get("ok", True):
                return {"ok": False, "backend": backend, "error": res.get("error", "Input target not found.")}
            is_secret = str(meta.get("type") or "").lower() == "password" or bool(
                SENSITIVE_INPUT_RE.search(str(meta.get("selector") or meta.get("name") or meta.get("aria_label") or ""))
            )
            return {
                "ok": True,
                "backend": backend,
                "action": "type_text",
                "target": resolved,
                "typed_preview": "[REDACTED]" if is_secret else text[:80],
            }
        except Exception as exc:
            return {"ok": False, "backend": backend, "error": f"type_text failed: {exc}"}

    def press_key(self, key: str, *, confirmed: bool = False) -> Dict[str, Any]:
        clean = str(key or "").strip()
        if clean not in ALLOWED_KEYS:
            raise ValueError(f"Unsupported key '{clean}'.")
        backend, client = self._resolve_backend()
        if client is None:
            return self._fallback_response()
        try:
            res = client.press_key(clean)
            return {"ok": True, "backend": backend, "action": "press_key", "key": clean, "result": res}
        except Exception as exc:
            return {"ok": False, "backend": backend, "error": f"press_key failed: {exc}"}

    def scroll(self, direction: str = "down", amount: int = 400) -> Dict[str, Any]:
        clean_dir = str(direction or "down").strip().lower()
        if clean_dir not in ("up", "down", "left", "right"):
            raise ValueError("direction must be up, down, left, or right.")
        amt = max(50, min(5000, int(amount)))
        backend, client = self._resolve_backend()
        if client is None:
            return self._fallback_response()
        try:
            res = client.scroll(clean_dir, amt)
            return {"ok": True, "backend": backend, "action": "scroll", "direction": clean_dir, "amount": amt, "result": res}
        except Exception as exc:
            return {"ok": False, "backend": backend, "error": f"scroll failed: {exc}"}

    def verify_state(self, expected: Dict[str, Any]) -> Dict[str, Any]:
        """Re-inspect the active page and compare against expected conditions (never fakes success)."""
        if not isinstance(expected, dict):
            raise ValueError("expected must be a JSON object.")
        before_url = str(expected.get("before_url") or self._last_url or "")
        snap = self.inspect_page()
        if not snap.get("ok"):
            return {
                "ok": False,
                "verified": False,
                "before_url": before_url,
                "after_url": "",
                "reason": snap.get("error") or "Could not inspect page to verify state.",
            }

        after_url = str(snap.get("url") or "")
        title = str(snap.get("title") or "")
        text_summary = str(snap.get("text_summary") or "")
        elements = snap.get("interactive_elements") or []
        reasons: List[str] = []
        verified = True

        if "url_equals" in expected:
            want = str(expected["url_equals"])
            if after_url != want:
                verified = False
                reasons.append(f"Expected URL '{want}', got '{after_url}'.")
        if "url_contains" in expected:
            want = str(expected["url_contains"]).lower()
            if want not in after_url.lower():
                verified = False
                reasons.append(f"URL '{after_url}' does not contain '{expected['url_contains']}'.")
        if expected.get("url_changed"):
            if before_url and after_url == before_url:
                verified = False
                reasons.append(f"URL did not change (still '{after_url}').")
        if "title_contains" in expected:
            want = str(expected["title_contains"]).lower()
            if want not in title.lower():
                verified = False
                reasons.append(f"Title '{title}' does not contain '{expected['title_contains']}'.")
        if "text_contains" in expected:
            want = str(expected["text_contains"]).lower()
            if want not in text_summary.lower():
                verified = False
                reasons.append(f"Visible page text does not contain '{expected['text_contains']}'.")
        if "element_visible" in expected:
            want = str(expected["element_visible"]).lower()
            found = any(
                want in str(el.get("text") or "").lower()
                or want in str(el.get("aria_label") or "").lower()
                or want in str(el.get("selector") or "").lower()
                or want == str(el.get("ref") or "").lower()
                for el in elements
            )
            if not found:
                verified = False
                reasons.append(f"Element '{expected['element_visible']}' not found among visible interactive elements.")

        if verified and not reasons:
            reasons.append("All expected web state checks matched the live page.")

        return {
            "ok": verified,
            "verified": verified,
            "before_url": before_url,
            "after_url": after_url,
            "title": title,
            "reason": " ".join(reasons),
        }

    def handle_action(self, payload: Dict[str, Any]) -> Dict[str, Any]:
        action = str(payload.get("action") or "").strip().lower()
        confirmed = bool(payload.get("confirmed", False))
        if action == "navigate":
            return self.navigate(str(payload.get("url") or ""))
        if action == "click":
            return self.click(payload.get("target"), confirmed=confirmed)
        if action in ("type", "type_text"):
            return self.type_text(payload.get("target"), str(payload.get("text") or ""))
        if action == "press_key":
            return self.press_key(str(payload.get("key") or ""), confirmed=confirmed)
        if action == "scroll":
            return self.scroll(str(payload.get("direction") or "down"), int(payload.get("amount") or 400))
        if action == "inspect":
            return self.inspect_page()
        raise ValueError(f"Unsupported web action '{action}'. Use navigate, click, type_text, press_key, scroll, or inspect.")
