#!/usr/bin/env python3
"""ULTRON Proactive Background Workers & Event Triggers (Observe-and-Notify Only).

Lightweight daemon-thread workers that watch downloads, workspace readiness, and
opt-in build/test completion status files without ever stealing foreground focus,
blocking voice commands, or injecting ydotool / Wayland portal input.

Security guarantees:
- Bounded in-memory event ring buffer (max 50 events).
- Strictly read-only observe-and-notify: never opens, executes, or modifies watched files.
- Refuses protected paths (.env, secrets.env, ~/.config/ultron/, src/ultron/, .ssh, .gnupg).
- Zero shell execution and zero HID input injection.
"""

from __future__ import annotations

import json
import os
import re
import threading
import time
import uuid
from collections import deque
from pathlib import Path
from typing import Any, Callable, Dict, List, Optional, Set, Tuple
from urllib.request import Request, urlopen

MAX_WORKER_EVENTS = 50
DEFAULT_POLL_INTERVAL_S = 1.0
PARTIAL_DOWNLOAD_SUFFIXES = (".crdownload", ".part", ".tmp", ".ultron_tmp", ".download")
DEFAULT_BUILD_STATUS_FILES = (".ultron-build-status.json", ".build-status.json", "build-status.json")
MAX_STATUS_FILE_BYTES = 16_384

_SECRET_ENV_RE = re.compile(r"^\.env(?:\..+)?$", re.IGNORECASE)
_PROTECTED_NAMES = {
    "secrets.env",
    "openultron-ydotoold.service",
    ".ssh",
    ".gnupg",
}


def is_protected_worker_path(target: Path, home_dir: Optional[Path] = None) -> bool:
    """Return True if path touches protected secrets, credentials, or protected ULTRON code."""
    resolved = target.resolve()
    candidates = [resolved]
    if home_dir is not None:
        try:
            candidates.append(resolved.relative_to(home_dir.resolve()))
        except ValueError:
            pass
    for path_obj in candidates:
        parts = path_obj.parts
        for idx in range(len(parts) - 1):
            if parts[idx] == "src" and parts[idx + 1] == "ultron":
                return True
            if parts[idx] == ".config" and parts[idx + 1] == "ultron":
                return True
            if parts[idx] == "scripts" and parts[idx + 1] == "start-ultron-linux.sh":
                return True
        for part in parts:
            low = part.lower()
            if low in _PROTECTED_NAMES or _SECRET_ENV_RE.match(low):
                return True
    raw = str(resolved).lower()
    if raw.startswith("/etc/shadow") or raw.startswith("/etc/sudoers"):
        return True
    return False


def _probe_cdp_port(cdp_url: str = "http://127.0.0.1:9222", timeout: float = 0.4) -> bool:
    try:
        req = Request(f"{cdp_url.rstrip('/')}/json/version", method="GET")
        with urlopen(req, timeout=timeout) as resp:
            return resp.status == 200
    except Exception:
        return False


def _inspect_running_processes() -> Tuple[bool, bool, bool]:
    """Read-only /proc scan for Chrome/Chromium, CDP flag, and VS Code (zero shell, zero focus steal)."""
    chrome_running = False
    chrome_cdp_flag = False
    vscode_running = False
    proc_dir = Path("/proc")
    if not proc_dir.is_dir():
        return False, False, False
    try:
        for entry in proc_dir.iterdir():
            if not entry.name.isdigit():
                continue
            cmdline_file = entry / "cmdline"
            try:
                raw = cmdline_file.read_bytes()
            except OSError:
                continue
            if not raw:
                continue
            text = raw.replace(b"\x00", b" ").decode("utf-8", errors="ignore").lower()
            if any(tok in text for tok in ("google-chrome", "/chrome", "chromium")):
                chrome_running = True
                if "--remote-debugging-port=9222" in text or "--remote-debugging-port" in text:
                    chrome_cdp_flag = True
            if any(tok in text for tok in ("/usr/share/code", "/code ", "code-oss", "codium")):
                vscode_running = True
            if chrome_running and chrome_cdp_flag and vscode_running:
                break
    except OSError:
        pass
    return chrome_running, chrome_cdp_flag, vscode_running


def _format_build_summary(payload: Dict[str, Any]) -> str:
    status = str(payload.get("status") or "").strip().lower()
    errors = payload.get("errors")
    label = str(payload.get("label") or payload.get("name") or "Build").strip()[:48] or "Build"
    if isinstance(errors, int) and errors >= 0:
        err_word = "error" if errors == 1 else "errors"
        if status in ("failed", "error") and errors == 0:
            return f"{label} failed."
        return f"{label} finished with {errors} {err_word}."
    if isinstance(errors, list):
        count = len(errors)
        err_word = "error" if count == 1 else "errors"
        return f"{label} finished with {count} {err_word}."
    if status in ("ok", "passed", "success", "succeeded", "completed"):
        return f"{label} finished with 0 errors."
    if status in ("failed", "error"):
        msg = str(payload.get("message") or "").strip()[:80]
        return f"{label} failed: {msg}" if msg else f"{label} failed."
    msg = str(payload.get("message") or "").strip()[:100]
    return msg if msg else f"{label} status updated."


class BackgroundWorkerManager:
    """Thread-safe observe-and-notify background worker manager with bounded 50-event ring buffer."""

    def __init__(
        self,
        *,
        home_dir: Optional[Path] = None,
        downloads_dir: Optional[Path] = None,
        poll_interval_s: float = DEFAULT_POLL_INTERVAL_S,
        max_events: int = MAX_WORKER_EVENTS,
        process_inspector: Optional[Callable[[], Tuple[bool, bool, bool]]] = None,
        cdp_prober: Optional[Callable[[], bool]] = None,
    ) -> None:
        self.home_dir = (home_dir or Path.home()).resolve()
        self.downloads_dir = (downloads_dir or (self.home_dir / "Downloads")).resolve()
        self.default_poll_interval_s = max(0.05, float(poll_interval_s))
        self.max_events = max(1, min(50, int(max_events)))
        self._process_inspector = process_inspector or _inspect_running_processes
        self._cdp_prober = cdp_prober or _probe_cdp_port

        self._lock = threading.Lock()
        self._events: deque[Dict[str, Any]] = deque(maxlen=self.max_events)
        self._dropped_events = 0
        self._workers: Dict[str, Dict[str, Any]] = {}
        self._stop_events: Dict[str, threading.Event] = {}
        self._threads: Dict[str, threading.Thread] = {}

    def _emit_event(self, worker: str, kind: str, summary: str, payload: Optional[Dict[str, Any]] = None) -> Dict[str, Any]:
        evt: Dict[str, Any] = {
            "id": f"evt_{uuid.uuid4().hex[:10]}",
            "worker": worker,
            "kind": kind,
            "summary": summary[:200],
            "timestamp": int(time.time()),
        }
        if payload:
            evt.update(payload)
        with self._lock:
            if len(self._events) >= self.max_events:
                self._dropped_events += 1
            self._events.append(evt)
        return evt

    def drain_events(self) -> List[Dict[str, Any]]:
        """Read and drain all pending notification events atomically."""
        with self._lock:
            out = list(self._events)
            self._events.clear()
            return out

    def get_status(self) -> Dict[str, Any]:
        with self._lock:
            worker_details: Dict[str, Any] = {}
            running: List[str] = []
            for name, info in self._workers.items():
                th = self._threads.get(name)
                alive = bool(th and th.is_alive())
                if alive:
                    running.append(name)
                worker_details[name] = {
                    **info,
                    "running": alive,
                }
            return {
                "ok": True,
                "running": sorted(running),
                "workers": worker_details,
                "queue_count": len(self._events),
                "max_events": self.max_events,
                "dropped_events": self._dropped_events,
                "observe_only": True,
            }

    def _is_partial_or_hidden(self, name: str) -> bool:
        low = name.lower()
        if name.startswith("."):
            return True
        return any(low.endswith(suf) for suf in PARTIAL_DOWNLOAD_SUFFIXES)

    def _snapshot_downloads(self) -> Dict[str, Tuple[int, float]]:
        snap: Dict[str, Tuple[int, float]] = {}
        if not self.downloads_dir.is_dir():
            return snap
        if is_protected_worker_path(self.downloads_dir, self.home_dir):
            return snap
        try:
            for entry in self.downloads_dir.iterdir():
                if not entry.is_file() or entry.is_symlink():
                    continue
                if self._is_partial_or_hidden(entry.name):
                    continue
                if is_protected_worker_path(entry, self.home_dir):
                    continue
                try:
                    st = entry.stat()
                except OSError:
                    continue
                snap[entry.name] = (int(st.st_size), float(st.st_mtime))
        except OSError:
            pass
        return snap

    def _run_downloads_loop(self, stop_evt: threading.Event, interval_s: float) -> None:
        seen = self._snapshot_downloads()
        while not stop_evt.is_set():
            if stop_evt.wait(interval_s):
                break
            current = self._snapshot_downloads()
            for fname, (size_bytes, mtime) in sorted(current.items()):
                prev = seen.get(fname)
                if prev is None or prev != (size_bytes, mtime):
                    self._emit_event(
                        "downloads",
                        "download_completed",
                        f"Download completed: {fname} ({size_bytes} bytes).",
                        {
                            "filename": fname,
                            "size_bytes": size_bytes,
                        },
                    )
            seen = current

    def _run_build_loop(
        self,
        stop_evt: threading.Event,
        interval_s: float,
        project_dir: Path,
        status_file: Optional[str],
    ) -> None:
        candidates = (status_file,) if status_file else DEFAULT_BUILD_STATUS_FILES
        last_sig: Dict[str, Tuple[int, float]] = {}

        def _scan() -> Dict[str, Tuple[int, float]]:
            out: Dict[str, Tuple[int, float]] = {}
            for rel in candidates:
                clean = Path(rel).name
                if not clean or clean in (".", ".."):
                    continue
                fp = (project_dir / clean).resolve()
                if is_protected_worker_path(fp, self.home_dir):
                    continue
                if not fp.is_file() or fp.is_symlink():
                    continue
                try:
                    st = fp.stat()
                except OSError:
                    continue
                out[clean] = (int(st.st_size), float(st.st_mtime))
            return out

        last_sig = _scan()
        while not stop_evt.is_set():
            if stop_evt.wait(interval_s):
                break
            cur = _scan()
            for rel, sig in sorted(cur.items()):
                if last_sig.get(rel) == sig:
                    continue
                fp = (project_dir / rel).resolve()
                if is_protected_worker_path(fp, self.home_dir):
                    continue
                try:
                    if sig[0] > MAX_STATUS_FILE_BYTES:
                        continue
                    raw = fp.read_text(encoding="utf-8", errors="replace").strip()
                except OSError:
                    continue
                summary = f"Build status updated ({rel})."
                payload: Dict[str, Any] = {"file": rel, "project_dir": str(project_dir)}
                if raw:
                    try:
                        parsed = json.loads(raw)
                        if isinstance(parsed, dict):
                            summary = _format_build_summary(parsed)
                            if "status" in parsed:
                                payload["status"] = str(parsed["status"])[:32]
                            if isinstance(parsed.get("errors"), int):
                                payload["errors"] = parsed["errors"]
                        else:
                            summary = raw[:120]
                    except json.JSONDecodeError:
                        summary = raw.splitlines()[0][:120]
                self._emit_event("build_watcher", "build_completed", summary, payload)
            last_sig = cur

    def prepare_workspace(self, *, check_cdp: bool = True, wait: bool = False) -> Dict[str, Any]:
        """One-shot background check for Chrome (CDP 9222) and VS Code without stealing focus."""
        def _execute() -> Dict[str, Any]:
            chrome_running, chrome_cdp_flag, vscode_running = self._process_inspector()
            cdp_reachable = bool(self._cdp_prober()) if (check_cdp and chrome_running) else False
            chrome_cdp = bool(chrome_cdp_flag or cdp_reachable)
            parts: List[str] = []
            if chrome_running:
                parts.append("Chrome running (CDP ready)" if chrome_cdp else "Chrome running (CDP off)")
            else:
                parts.append("Chrome not running")
            parts.append("VS Code running" if vscode_running else "VS Code not running")
            summary = f"Workspace status: {'; '.join(parts)}."
            evt = self._emit_event(
                "workspace_prep",
                "workspace_status",
                summary,
                {
                    "chrome_running": chrome_running,
                    "chrome_cdp_enabled": chrome_cdp,
                    "vscode_running": vscode_running,
                },
            )
            with self._lock:
                self._workers["workspace_prep"] = {
                    "type": "one_shot",
                    "last_run_at": evt["timestamp"],
                    "last_summary": summary,
                }
            return evt

        if wait:
            return _execute()

        th = threading.Thread(target=_execute, name="ultron-worker-workspace-prep", daemon=True)
        with self._lock:
            self._threads["workspace_prep"] = th
            self._workers["workspace_prep"] = {"type": "one_shot", "started_at": int(time.time())}
        th.start()
        return {"ok": True, "started": True, "worker": "workspace_prep"}

    def start(
        self,
        workers: Optional[List[str]] = None,
        *,
        build_dir: Optional[str] = None,
        build_status_file: Optional[str] = None,
        poll_interval_s: Optional[float] = None,
        check_cdp: bool = True,
    ) -> Dict[str, Any]:
        """Start requested background workers cleanly in daemon threads."""
        requested = workers if workers is not None else ["downloads"]
        interval = max(0.05, float(poll_interval_s if poll_interval_s is not None else self.default_poll_interval_s))
        started: List[str] = []

        for raw_name in requested:
            name = str(raw_name or "").strip().lower()
            if name == "downloads":
                if is_protected_worker_path(self.downloads_dir, self.home_dir):
                    raise PermissionError("Refusing to watch a protected directory.")
                self._start_loop_worker(
                    "downloads",
                    lambda ev: self._run_downloads_loop(ev, interval),
                    meta={"type": "poll", "path": str(self.downloads_dir), "interval_s": interval},
                )
                started.append("downloads")
            elif name == "workspace_prep":
                self.prepare_workspace(check_cdp=check_cdp, wait=False)
                started.append("workspace_prep")
            elif name == "build_watcher":
                if not build_dir or not str(build_dir).strip():
                    raise ValueError("build_dir is required to start build_watcher.")
                proj = Path(os.path.expanduser(str(build_dir).strip())).resolve()
                if is_protected_worker_path(proj, self.home_dir):
                    raise PermissionError("LEVEL 3 RESTRICTED: Refusing to watch a protected path.")
                if not proj.is_dir():
                    raise ValueError(f"build_dir does not exist or is not a directory: {proj}")
                clean_status = Path(build_status_file).name if build_status_file else None
                self._start_loop_worker(
                    "build_watcher",
                    lambda ev, p=proj, sf=clean_status: self._run_build_loop(ev, interval, p, sf),
                    meta={
                        "type": "poll",
                        "path": str(proj),
                        "status_file": clean_status or "default",
                        "interval_s": interval,
                    },
                )
                started.append("build_watcher")
            else:
                raise ValueError(f"Unsupported worker '{raw_name}'. Use downloads, workspace_prep, or build_watcher.")

        return {
            "ok": True,
            "started": started,
            "status": self.get_status(),
        }

    def _start_loop_worker(
        self,
        name: str,
        target: Callable[[threading.Event], None],
        *,
        meta: Dict[str, Any],
    ) -> None:
        self.stop([name])
        stop_evt = threading.Event()
        th = threading.Thread(target=target, args=(stop_evt,), name=f"ultron-worker-{name}", daemon=True)
        with self._lock:
            self._stop_events[name] = stop_evt
            self._threads[name] = th
            self._workers[name] = {**meta, "started_at": int(time.time())}
        th.start()

    def stop(self, workers: Optional[List[str]] = None, *, join_timeout_s: float = 2.0) -> Dict[str, Any]:
        """Signal and cleanly join requested (or all) background worker threads."""
        with self._lock:
            targets = list(self._threads.keys()) if workers is None else [str(w).strip().lower() for w in workers]
            to_stop: List[Tuple[str, Optional[threading.Event], Optional[threading.Thread]]] = []
            for name in targets:
                ev = self._stop_events.pop(name, None)
                th = self._threads.pop(name, None)
                if ev is not None:
                    ev.set()
                if ev is not None or th is not None:
                    to_stop.append((name, ev, th))

        stopped: List[str] = []
        for name, _ev, th in to_stop:
            if th is not None and th.is_alive() and th is not threading.current_thread():
                th.join(timeout=join_timeout_s)
            stopped.append(name)

        return {
            "ok": True,
            "stopped": stopped,
            "status": self.get_status(),
        }
