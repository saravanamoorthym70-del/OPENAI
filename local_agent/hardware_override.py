#!/usr/bin/env python3
"""ULTRON Hardware Override & Double-Tap Esc Kill Switch (Phase 4).

Monitors physical input devices via evdev (when available and accessible) or safe
non-root fallback hooks for two deterministic safety overrides:
  1. Double-tap Esc within 400 ms -> immediately POST /v1/voice/stop-all and
     clear queued ydotool HID actions / release stuck modifiers.
  2. Physical mouse movement exceeding a small jitter threshold while ULTRON
     is actively executing -> immediately revoke virtual HID control and return
     cursor authority to the user.

Filters out virtual ydotool / uinput devices so synthetic agent cursor motion
never false-triggers a physical user override.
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
import subprocess
import threading
import time
from typing import Any, Callable, Dict, List, Optional, Tuple
from urllib.request import Request, urlopen

logger = logging.getLogger("ultron.hardware_override")

KEY_ESC_CODE = 1


def is_virtual_uinput_device(device_name: str) -> bool:
    low = (device_name or "").strip().lower()
    return any(tok in low for tok in ("ydotool", "uinput", "virtual", "ultron-virtual"))


def detect_evdev_capabilities() -> Dict[str, Any]:
    has_evdev = importlib.util.find_spec("evdev") is not None
    readable_devices: List[str] = []
    permission_denied = False

    if has_evdev:
        try:
            import evdev  # type: ignore

            for path in evdev.list_devices():
                if os.access(path, os.R_OK):
                    readable_devices.append(path)
                else:
                    permission_denied = True
        except PermissionError:
            permission_denied = True
        except Exception:
            pass

    return {
        "ok": True,
        "has_evdev": has_evdev,
        "readable_device_count": len(readable_devices),
        "permission_denied": permission_denied,
        "available": has_evdev and len(readable_devices) > 0,
        "mode": "evdev" if (has_evdev and readable_devices) else "non-root-fallback",
        "remediation": (
            None
            if (has_evdev and readable_devices)
            else "Install python3-evdev and add user to 'input' group (sudo usermod -aG input $USER), or rely on browser/agent Escx2 hooks."
        ),
    }


def release_ydotool_inputs(ydotool_socket: Optional[str] = None) -> bool:
    """Release potentially held modifiers/mouse buttons when ydotool is present."""
    if not shutil.which("ydotool"):
        return False
    env = os.environ.copy()
    if ydotool_socket:
        env["YDOTOOL_SOCKET"] = ydotool_socket
    released = False
    for cmd in (
        ["ydotool", "key", "29:0", "42:0", "56:0", "125:0"],
        ["ydotool", "click", "0x80"],
        ["ydotool", "click", "0x81"],
        ["ydotool", "click", "0x82"],
    ):
        try:
            subprocess.run(
                cmd,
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
    return released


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


class HardwareOverrideMonitor:
    """Thread-safe double-Esc & physical mouse override monitor."""

    def __init__(
        self,
        *,
        backend_url: str = "http://127.0.0.1:3000",
        backend_token: str = "",
        agent_url: Optional[str] = "http://127.0.0.1:47821",
        agent_token: str = "",
        escape_window_ms: float = 400.0,
        mouse_jitter_threshold_px: float = 24.0,
        motion_window_s: float = 0.4,
        ydotool_socket: Optional[str] = None,
        post_fn: Optional[Callable[[str, Dict[str, Any], str], Any]] = None,
        clear_hid_fn: Optional[Callable[[], Any]] = None,
        portal_revoke_fn: Optional[Callable[[str], Any]] = None,
    ) -> None:
        self.backend_url = backend_url.rstrip("/")
        self.backend_token = backend_token
        self.agent_url = agent_url.rstrip("/") if agent_url else None
        self.agent_token = agent_token
        self.escape_window_s = max(0.05, float(escape_window_ms) / 1000.0)
        self.mouse_jitter_threshold_px = max(2.0, float(mouse_jitter_threshold_px))
        self.motion_window_s = max(0.05, float(motion_window_s))
        self.ydotool_socket = ydotool_socket
        self._post_fn = post_fn or _post_json
        self._clear_hid_fn = clear_hid_fn
        self._portal_revoke_fn = portal_revoke_fn

        self._lock = threading.Lock()
        self._last_esc_ts: Optional[float] = None
        self.agent_executing = False
        self.hid_control_active = False
        self.revoked_reason: Optional[str] = None
        self._acc_dx = 0.0
        self._acc_dy = 0.0
        self._last_rel_ts = 0.0
        self._abs_baseline: Optional[Tuple[float, float]] = None
        self.last_event: Optional[Dict[str, Any]] = None

        self._stop_event = threading.Event()
        self._threads: List[threading.Thread] = []

    def set_agent_executing(self, active: bool) -> Dict[str, Any]:
        with self._lock:
            self.agent_executing = bool(active)
            self.hid_control_active = bool(active)
            if active:
                self.revoked_reason = None
            self._acc_dx = 0.0
            self._acc_dy = 0.0
            self._last_rel_ts = 0.0
            self._abs_baseline = None
            return self.get_status_locked()

    def get_status_locked(self) -> Dict[str, Any]:
        return {
            "ok": True,
            "agent_executing": self.agent_executing,
            "hid_control_active": self.hid_control_active,
            "revoked": self.revoked_reason is not None,
            "revoked_reason": self.revoked_reason,
            "escape_window_ms": int(round(self.escape_window_s * 1000.0)),
            "mouse_jitter_threshold_px": self.mouse_jitter_threshold_px,
            "last_event": self.last_event,
        }

    def get_status(self) -> Dict[str, Any]:
        with self._lock:
            return self.get_status_locked()

    def _clear_queued_hid(self) -> bool:
        cleared = False
        if self._clear_hid_fn is not None:
            try:
                self._clear_hid_fn()
                cleared = True
            except Exception as exc:
                logger.warning("clear_hid_fn failed: %s", exc)
        if release_ydotool_inputs(self.ydotool_socket):
            cleared = True
        return cleared

    def _revoke_portal(self, reason: str) -> None:
        if self._portal_revoke_fn is not None:
            try:
                self._portal_revoke_fn(reason)
            except Exception as exc:
                logger.warning("portal_revoke_fn failed: %s", exc)

    def _dispatch_stop_all(self, reason: str, source: str) -> None:
        self._revoke_portal(reason)
        self._post_fn(
            f"{self.backend_url}/v1/voice/stop-all",
            {"reason": reason, "source": source},
            self.backend_token,
        )
        if self.agent_url:
            self._post_fn(
                f"{self.agent_url}/v1/stop",
                {"reason": reason, "source": source},
                self.agent_token,
            )

    def _dispatch_hid_revoke(self, reason: str, delta_px: float) -> None:
        self._revoke_portal(reason)
        self._post_fn(
            f"{self.backend_url}/v1/voice/interrupt",
            {"reason": reason, "origin": "physical_mouse", "deltaPx": round(delta_px, 1)},
            self.backend_token,
        )
        if self.agent_url:
            self._post_fn(
                f"{self.agent_url}/v1/stop",
                {"reason": reason, "source": "physical_mouse"},
                self.agent_token,
            )

    def register_escape_press(
        self,
        *,
        value: int = 1,
        key: Any = KEY_ESC_CODE,
        ts: Optional[float] = None,
    ) -> Dict[str, Any]:
        """Process key event; two Esc key-down (value=1) presses within 400ms trigger kill switch."""
        if key not in (KEY_ESC_CODE, "KEY_ESC", "Escape", "esc", "Esc"):
            return {"ok": True, "triggered": False, "ignored": "not_escape"}
        if int(value) != 1:
            return {"ok": True, "triggered": False, "ignored": "not_keydown"}

        now = time.monotonic() if ts is None else float(ts)
        with self._lock:
            prev = self._last_esc_ts
            if prev is not None and 0.0 <= (now - prev) <= self.escape_window_s:
                delta_ms = round((now - prev) * 1000.0, 2)
                self._last_esc_ts = None
                self.agent_executing = False
                self.hid_control_active = False
                self.revoked_reason = f"Double-tap Esc kill switch ({delta_ms}ms)"
                event = {
                    "ok": True,
                    "triggered": True,
                    "source": "double_esc",
                    "delta_ms": delta_ms,
                    "hid_cleared": True,
                    "hid_control_active": False,
                }
                self.last_event = event
                triggered = True
            else:
                self._last_esc_ts = now
                event = {
                    "ok": True,
                    "triggered": False,
                    "source": "double_esc",
                    "message": "First Esc press armed.",
                }
                triggered = False

        if triggered:
            self._clear_queued_hid()
            self._dispatch_stop_all(self.revoked_reason or "Double-tap Esc kill switch", "double_esc")
        return event

    def register_mouse_motion(
        self,
        *,
        dx: float = 0.0,
        dy: float = 0.0,
        abs_x: Optional[float] = None,
        abs_y: Optional[float] = None,
        ts: Optional[float] = None,
    ) -> Dict[str, Any]:
        """Revoke virtual HID control if physical mouse movement exceeds jitter threshold during execution."""
        now = time.monotonic() if ts is None else float(ts)
        reason: Optional[str] = None
        measured_dist = 0.0

        with self._lock:
            if not (self.agent_executing or self.hid_control_active):
                return {"ok": True, "triggered": False, "ignored": "agent_idle", "delta_px": 0.0}

            if abs_x is not None and abs_y is not None:
                if self._abs_baseline is None:
                    self._abs_baseline = (float(abs_x), float(abs_y))
                    return {"ok": True, "triggered": False, "delta_px": 0.0}
                measured_dist = math.hypot(float(abs_x) - self._abs_baseline[0], float(abs_y) - self._abs_baseline[1])
            else:
                if (now - self._last_rel_ts) > self.motion_window_s:
                    self._acc_dx = 0.0
                    self._acc_dy = 0.0
                self._acc_dx += float(dx)
                self._acc_dy += float(dy)
                self._last_rel_ts = now
                step_dist = math.hypot(float(dx), float(dy))
                acc_dist = math.hypot(self._acc_dx, self._acc_dy)
                measured_dist = max(step_dist, acc_dist)

            if measured_dist <= self.mouse_jitter_threshold_px:
                return {
                    "ok": True,
                    "triggered": False,
                    "delta_px": round(measured_dist, 2),
                    "hid_control_active": self.hid_control_active,
                }

            self.agent_executing = False
            self.hid_control_active = False
            reason = f"Physical mouse override ({measured_dist:.1f}px > {self.mouse_jitter_threshold_px:.1f}px)"
            self.revoked_reason = reason
            self._acc_dx = 0.0
            self._acc_dy = 0.0
            event = {
                "ok": True,
                "triggered": True,
                "source": "physical_mouse",
                "delta_px": round(measured_dist, 2),
                "hid_control_active": False,
                "authority": "user",
            }
            self.last_event = event

        self._clear_queued_hid()
        self._dispatch_hid_revoke(reason, measured_dist)
        return event

    def start_evdev_listeners(self) -> Dict[str, Any]:
        """Start background evdev device readers when accessible, else return fallback status."""
        caps = detect_evdev_capabilities()
        if not caps.get("available"):
            logger.info("evdev hardware override running in fallback mode: %s", caps.get("remediation"))
            return caps

        import evdev  # type: ignore

        self._stop_event.clear()
        attached: List[str] = []
        for path in evdev.list_devices():
            try:
                dev = evdev.InputDevice(path)
                if is_virtual_uinput_device(dev.name):
                    dev.close()
                    continue
                ev_caps = dev.capabilities()
                has_keys = evdev.ecodes.EV_KEY in ev_caps
                has_rel = evdev.ecodes.EV_REL in ev_caps
                if not (has_keys or has_rel):
                    dev.close()
                    continue
            except Exception:
                continue

            attached.append(dev.name)

            def _watch(device: Any) -> None:
                pending_dx = 0.0
                pending_dy = 0.0
                try:
                    for ev in device.read_loop():
                        if self._stop_event.is_set():
                            break
                        if ev.type == evdev.ecodes.EV_KEY and ev.code == KEY_ESC_CODE:
                            self.register_escape_press(value=ev.value, key=KEY_ESC_CODE, ts=time.monotonic())
                        elif ev.type == evdev.ecodes.EV_REL:
                            if ev.code == evdev.ecodes.REL_X:
                                pending_dx += float(ev.value)
                            elif ev.code == evdev.ecodes.REL_Y:
                                pending_dy += float(ev.value)
                        elif ev.type == evdev.ecodes.EV_SYN and (pending_dx != 0.0 or pending_dy != 0.0):
                            self.register_mouse_motion(dx=pending_dx, dy=pending_dy, ts=time.monotonic())
                            pending_dx = 0.0
                            pending_dy = 0.0
                except Exception:
                    pass
                finally:
                    try:
                        device.close()
                    except Exception:
                        pass

            th = threading.Thread(target=_watch, args=(dev,), name=f"ultron-evdev-{len(attached)}", daemon=True)
            th.start()
            self._threads.append(th)

        return {**caps, "attached_devices": attached}

    def stop(self) -> None:
        self._stop_event.set()


def main(argv: Optional[List[str]] = None) -> int:
    parser = argparse.ArgumentParser(description="ULTRON Hardware Override & Double-Tap Esc Kill Switch")
    parser.add_argument("--probe", action="store_true")
    parser.add_argument("--watch", action="store_true", help="Stay running until SIGTERM/SIGINT while monitoring evdev hardware.")
    parser.add_argument("--backend-url", default=os.environ.get("ULTRON_BASE_URL", "http://127.0.0.1:3000"))
    parser.add_argument("--agent-url", default=os.environ.get("ULTRON_AGENT_URL", "http://127.0.0.1:47821"))
    parser.add_argument("--agent-token", default=os.environ.get("ULTRON_AGENT_TOKEN", ""))
    args = parser.parse_args(argv)

    if args.probe:
        print(json.dumps(detect_evdev_capabilities(), indent=2))
        return 0

    def _revoke_agent_portal(reason: str) -> None:
        if args.agent_url:
            _post_json(
                f"{args.agent_url.rstrip('/')}/v1/portal/revoke",
                {"reason": reason},
                args.agent_token,
            )

    mon = HardwareOverrideMonitor(
        backend_url=args.backend_url,
        agent_url=args.agent_url,
        agent_token=args.agent_token,
        portal_revoke_fn=_revoke_agent_portal,
    )
    info = mon.start_evdev_listeners()
    print(json.dumps(info, indent=2), flush=True)
    if args.watch and info.get("available"):
        stop_ev = threading.Event()

        def _handle_sig(_signum: int, _frame: Any) -> None:
            stop_ev.set()

        signal.signal(signal.SIGTERM, _handle_sig)
        signal.signal(signal.SIGINT, _handle_sig)
        try:
            while not stop_ev.is_set():
                stop_ev.wait(timeout=1.0)
        finally:
            mon.stop()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
