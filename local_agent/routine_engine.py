#!/usr/bin/env python3
"""Multi-step Macro & Routine Engine for OpenUltron.

Deterministically chains safe local actions from named routines stored in
~/.config/ultron/routines.json (mode 0600, created lazily).

Security guarantees:
- Strict allowlist of step actions: open_app, open_url, set_brightness, media_autoplay,
  worker_start, worker_stop.
- Explicitly forbids arbitrary shell commands, destructive Level-2 actions
  (delete, install_package, download_file), and protected paths (.env, secrets.env,
  ~/.config/ultron/secrets.env, src/ultron/, openultron-ydotoold.service).
- Checks cancel_event between every step so stop_all() aborts remaining steps cleanly.
"""

from __future__ import annotations

import json
import os
import re
import threading
import time
from pathlib import Path
from typing import Any, Callable, Dict, List, Optional
from urllib.parse import quote_plus, urlparse

ALLOWED_ROUTINE_ACTIONS = frozenset(
    {
        "open_app",
        "open_url",
        "set_brightness",
        "media_autoplay",
        "worker_start",
        "worker_stop",
    }
)
FORBIDDEN_DESTRUCTIVE_ACTIONS = frozenset(
    {
        "delete",
        "delete_file",
        "install_package",
        "download_file",
        "run_command",
        "shell",
        "exec",
        "bash",
        "sh",
        "terminal",
        "sudo",
        "rm",
    }
)
ROUTINE_NAME_RE = re.compile(r"^[a-zA-Z0-9][a-zA-Z0-9_-]{1,48}$")
PROTECTED_FRAGMENTS = (
    ".env",
    "secrets.env",
    "openultron-ydotoold.service",
    "src/ultron",
    ".ssh",
    ".gnupg",
)

DEFAULT_ROUTINES: Dict[str, Dict[str, Any]] = {
    "coding_mode": {
        "name": "coding_mode",
        "description": "Open VS Code, open Ultron in Chrome, and set brightness to 70%.",
        "builtin": True,
        "steps": [
            {"action": "open_app", "app": "code"},
            {"action": "open_url", "url": "http://127.0.0.1:3000", "browser": "chrome"},
            {"action": "set_brightness", "level": 70},
        ],
    },
    "study_mode": {
        "name": "study_mode",
        "description": "Set brightness to 65% and autoplay lofi study beats on YouTube.",
        "builtin": True,
        "steps": [
            {"action": "set_brightness", "level": 65},
            {"action": "media_autoplay", "query": "lofi study beats", "browser": "chrome"},
        ],
    },
    "wrap_up": {
        "name": "wrap_up",
        "description": "Stop background workers cleanly and report status without closing user apps.",
        "builtin": True,
        "steps": [
            {"action": "worker_stop"},
        ],
    },
}


def _contains_protected_path(value: Any) -> bool:
    if isinstance(value, str):
        low = value.lower().replace("\\", "/")
        return any(frag in low for frag in PROTECTED_FRAGMENTS)
    if isinstance(value, list):
        return any(_contains_protected_path(v) for v in value)
    if isinstance(value, dict):
        return any(_contains_protected_path(k) or _contains_protected_path(v) for k, v in value.items())
    return False


def validate_routine_definition(name: str, steps: Any, description: str = "") -> Dict[str, Any]:
    clean_name = str(name or "").strip().lower().replace(" ", "_")
    if not ROUTINE_NAME_RE.match(clean_name):
        raise ValueError("Routine name must be 2-49 characters (letters, numbers, underscore, or hyphen).")
    if not isinstance(steps, list) or len(steps) == 0:
        raise ValueError("Routine steps must be a non-empty list.")
    if len(steps) > 15:
        raise ValueError("Routine cannot exceed 15 steps.")

    clean_steps: List[Dict[str, Any]] = []
    for idx, raw_step in enumerate(steps):
        if not isinstance(raw_step, dict):
            raise ValueError(f"Step {idx + 1} must be an object.")
        if any(k in raw_step for k in ("cmd", "command", "shell", "bash", "script")):
            raise ValueError(f"Step {idx + 1}: arbitrary shell strings are forbidden in routines.")
        action = str(raw_step.get("action") or "").strip().lower()
        if action in FORBIDDEN_DESTRUCTIVE_ACTIONS:
            raise PermissionError(
                f"Step {idx + 1}: action '{action}' is forbidden or requires explicit confirmation outside routines."
            )
        if action not in ALLOWED_ROUTINE_ACTIONS:
            raise ValueError(
                f"Step {idx + 1}: unsupported action '{action}'. Allowed: {', '.join(sorted(ALLOWED_ROUTINE_ACTIONS))}."
            )
        if _contains_protected_path(raw_step):
            raise PermissionError(f"Step {idx + 1}: references a protected path or secret.")

        if action == "open_app":
            app = str(raw_step.get("app") or "").strip()
            if not re.match(r"^[a-zA-Z0-9._ -]{1,64}$", app):
                raise ValueError(f"Step {idx + 1}: invalid app name.")
            clean_steps.append({"action": "open_app", "app": app})
        elif action == "open_url":
            url = str(raw_step.get("url") or "").strip()
            parsed = urlparse(url)
            is_loopback = parsed.hostname in ("127.0.0.1", "localhost", "::1")
            if parsed.scheme != "https" and not (parsed.scheme == "http" and is_loopback):
                raise ValueError(f"Step {idx + 1}: open_url only allows https:// or loopback http:// URLs.")
            step_obj: Dict[str, Any] = {"action": "open_url", "url": url}
            if isinstance(raw_step.get("browser"), str) and raw_step["browser"].strip().lower() in (
                "chrome",
                "google-chrome",
                "chromium",
                "firefox",
                "brave",
                "edge",
            ):
                step_obj["browser"] = raw_step["browser"].strip().lower()
            clean_steps.append(step_obj)
        elif action == "set_brightness":
            lvl = raw_step.get("level")
            if not isinstance(lvl, (int, float)) or isinstance(lvl, bool):
                raise ValueError(f"Step {idx + 1}: set_brightness requires numeric level (5-100).")
            clean_steps.append({"action": "set_brightness", "level": max(5, min(100, int(round(lvl))))})
        elif action == "media_autoplay":
            query = str(raw_step.get("query") or "").strip()
            if not query or len(query) > 160:
                raise ValueError(f"Step {idx + 1}: media_autoplay requires a non-empty query.")
            step_obj = {"action": "media_autoplay", "query": query}
            if isinstance(raw_step.get("browser"), str) and raw_step["browser"].strip().lower() in (
                "chrome",
                "google-chrome",
                "chromium",
                "firefox",
                "brave",
                "edge",
            ):
                step_obj["browser"] = raw_step["browser"].strip().lower()
            clean_steps.append(step_obj)
        elif action == "worker_start":
            workers = raw_step.get("workers")
            if workers is not None and not (
                isinstance(workers, list) and all(isinstance(w, str) for w in workers)
            ):
                raise ValueError(f"Step {idx + 1}: worker_start.workers must be a list of strings.")
            clean_steps.append({"action": "worker_start", **({"workers": workers} if workers is not None else {})})
        elif action == "worker_stop":
            clean_steps.append({"action": "worker_stop"})

    return {
        "name": clean_name,
        "description": str(description or "").strip()[:200],
        "builtin": False,
        "steps": clean_steps,
    }


class RoutineEngine:
    """Stores and runs validated multi-step routines using existing safe agent handlers."""

    def __init__(
        self,
        *,
        config_path: Optional[Path] = None,
        home_dir: Optional[Path] = None,
        execute_tool: Optional[Callable[[str, Dict[str, Any]], Dict[str, Any]]] = None,
        workers_start: Optional[Callable[..., Dict[str, Any]]] = None,
        workers_stop: Optional[Callable[..., Dict[str, Any]]] = None,
        cancel_event: Optional[threading.Event] = None,
    ) -> None:
        base_home = (home_dir or Path.home()).resolve()
        self.config_path = (config_path or (base_home / ".config" / "ultron" / "routines.json")).resolve()
        self._execute_tool = execute_tool
        self._workers_start = workers_start
        self._workers_stop = workers_stop
        self._cancel_event = cancel_event or threading.Event()
        self._abort_flag = threading.Event()
        self._lock = threading.Lock()
        self._running_routine: Optional[str] = None

    def abort(self) -> None:
        """Signal any in-flight routine to stop before its next step."""
        self._abort_flag.set()

    def _load_custom_routines(self) -> Dict[str, Dict[str, Any]]:
        if not self.config_path.is_file():
            return {}
        try:
            raw = json.loads(self.config_path.read_text(encoding="utf-8"))
            if isinstance(raw, dict):
                out: Dict[str, Dict[str, Any]] = {}
                for k, v in raw.items():
                    if isinstance(v, dict) and isinstance(v.get("steps"), list):
                        out[str(k)] = v
                return out
        except Exception:
            pass
        return {}

    def _persist_custom_routines(self, data: Dict[str, Dict[str, Any]]) -> None:
        parent = self.config_path.parent
        parent.mkdir(parents=True, exist_ok=True)
        try:
            os.chmod(parent, 0o700)
        except OSError:
            pass
        tmp = self.config_path.with_suffix(".json.tmp")
        tmp.write_text(json.dumps(data, indent=2), encoding="utf-8")
        try:
            os.chmod(tmp, 0o600)
        except OSError:
            pass
        os.replace(tmp, self.config_path)
        try:
            os.chmod(self.config_path, 0o600)
        except OSError:
            pass

    def list_routines(self) -> Dict[str, Any]:
        custom = self._load_custom_routines()
        merged: Dict[str, Dict[str, Any]] = {}
        for name, item in DEFAULT_ROUTINES.items():
            merged[name] = {**item, "steps": list(item["steps"])}
        for name, item in custom.items():
            merged[name] = {**item, "builtin": False}
        with self._lock:
            running = self._running_routine
        return {
            "ok": True,
            "running": running,
            "count": len(merged),
            "routines": list(merged.values()),
        }

    def save_routine(self, name: str, steps: Any, description: str = "") -> Dict[str, Any]:
        validated = validate_routine_definition(name, steps, description=description)
        with self._lock:
            custom = self._load_custom_routines()
            custom[validated["name"]] = validated
            self._persist_custom_routines(custom)
        return {"ok": True, "routine": validated}

    def _dispatch_step(self, step: Dict[str, Any]) -> Dict[str, Any]:
        action = step["action"]
        if action == "worker_stop":
            if self._workers_stop is None:
                raise RuntimeError("Worker manager is not wired.")
            res = self._workers_stop()
            stopped = res.get("stopped", []) if isinstance(res, dict) else []
            return {"action": action, "ok": True, "detail": f"Stopped workers: {stopped}"}
        if action == "worker_start":
            if self._workers_start is None:
                raise RuntimeError("Worker manager is not wired.")
            res = self._workers_start(workers=step.get("workers"))
            started = res.get("started", []) if isinstance(res, dict) else []
            return {"action": action, "ok": bool(res.get("ok", True)), "detail": f"Started workers: {started}"}

        if self._execute_tool is None:
            raise RuntimeError("Tool executor is not wired.")
        if action == "open_app":
            res = self._execute_tool("open_application", {"app": step["app"]})
        elif action == "open_url":
            args: Dict[str, Any] = {"url": step["url"]}
            if step.get("browser"):
                args["browser"] = step["browser"]
            res = self._execute_tool("open_url", args)
        elif action == "set_brightness":
            res = self._execute_tool("set_brightness", {"level": step["level"]})
        elif action == "media_autoplay":
            q = step["query"]
            args = {
                "url": f"https://www.youtube.com/results?search_query={quote_plus(q)}",
                "query": q,
                "service": "youtube",
                "autoplay": True,
            }
            if step.get("browser"):
                args["browser"] = step["browser"]
            res = self._execute_tool("open_url", args)
        else:
            raise ValueError(f"Unsupported routine action: {action}")
        ok = bool(res.get("ok", False)) if isinstance(res, dict) else False
        detail = str((res or {}).get("message") or (res or {}).get("error") or ("ok" if ok else "failed"))
        return {"action": action, "ok": ok, "detail": detail}

    def run_routine(self, name: str) -> Dict[str, Any]:
        clean_name = str(name or "").strip().lower().replace(" ", "_")
        all_items = {r["name"]: r for r in self.list_routines()["routines"]}
        routine = all_items.get(clean_name)
        if not routine:
            raise ValueError(f"Unknown routine '{name}'.")

        self._abort_flag.clear()
        step_results: List[Dict[str, Any]] = []
        aborted = False
        with self._lock:
            self._running_routine = clean_name
        try:
            for step in routine.get("steps", []):
                if self._abort_flag.is_set() or self._cancel_event.is_set():
                    aborted = True
                    step_results.append(
                        {"action": step.get("action", "unknown"), "ok": False, "detail": "Aborted by stop_all."}
                    )
                    break
                try:
                    # Re-validate step right before dispatch for defense in depth
                    validate_routine_definition(clean_name, [step])
                    outcome = self._dispatch_step(step)
                except Exception as exc:
                    outcome = {"action": step.get("action", "unknown"), "ok": False, "detail": str(exc)}
                step_results.append(outcome)
        finally:
            with self._lock:
                self._running_routine = None
            self._abort_flag.clear()

        overall_ok = (not aborted) and bool(step_results) and all(bool(s.get("ok")) for s in step_results)
        return {
            "routine": clean_name,
            "ok": overall_ok,
            "aborted": aborted,
            "steps": step_results,
            "timestamp": int(time.time()),
        }
