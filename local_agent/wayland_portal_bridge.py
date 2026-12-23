#!/usr/bin/env python3
"""ULTRON Unified Wayland Portal & Mutter D-Bus Bridge (Phase 5).

Provides persistent GNOME Wayland screen & full-desktop HID control via:
  1. XDG Desktop Portal (`org.freedesktop.portal.ScreenCast` + `RemoteDesktop`)
     with persist_mode=2 restore tokens stored atomically at mode 0600 inside
     `~/.config/ultron/portal-restore.json` (never printed or logged).
  2. GNOME Mutter session D-Bus fallback (`org.gnome.Mutter.ScreenCast` /
     `org.gnome.Mutter.RemoteDesktop`) when portal desktop service is absent.
  3. Clean, honest fallback to local `ydotool` (`/run/openultron-ydotoold/1000.sock`,
     `shell=False`) and `grim` / `gnome-screenshot` when portal tokens are not
     granted yet or in headless sessions.

Supports instant dual revocation on double-tap Esc, physical mouse override,
and `/v1/voice/stop-all`.
"""

from __future__ import annotations

import argparse
import importlib.util
import json
import logging
import math
import os
import secrets
import shutil
import threading
import time
from pathlib import Path
from typing import Any, Callable, Dict, List, Optional, Tuple

logger = logging.getLogger("ultron.wayland_portal_bridge")

DEFAULT_PORTAL_TOKEN_PATH = Path.home() / ".config" / "ultron" / "portal-restore.json"

PORTAL_BUS_NAME = "org.freedesktop.portal.Desktop"
PORTAL_OBJECT_PATH = "/org/freedesktop/portal/desktop"
PORTAL_SCREENCAST_IFACE = "org.freedesktop.portal.ScreenCast"
PORTAL_REMOTEDESKTOP_IFACE = "org.freedesktop.portal.RemoteDesktop"
PORTAL_SESSION_IFACE = "org.freedesktop.portal.Session"

MUTTER_SCREENCAST_BUS = "org.gnome.Mutter.ScreenCast"
MUTTER_SCREENCAST_PATH = "/org/gnome/Mutter/ScreenCast"
MUTTER_REMOTEDESKTOP_BUS = "org.gnome.Mutter.RemoteDesktop"
MUTTER_REMOTEDESKTOP_PATH = "/org/gnome/Mutter/RemoteDesktop"

SCREENSAVER_BUS = "org.gnome.ScreenSaver"
SCREENSAVER_PATH = "/org/gnome/ScreenSaver"
SCREENSAVER_IFACE = "org.gnome.ScreenSaver"

# Linux input-event-codes for mouse buttons (used by portal NotifyPointerButton)
BTN_LEFT = 0x110    # 272
BTN_RIGHT = 0x111   # 273
BTN_MIDDLE = 0x112  # 274

DEVICE_KEYBOARD = 1
DEVICE_POINTER = 2


def resolve_portal_token_path(explicit: Optional[Path | str] = None) -> Path:
    if explicit is not None:
        return Path(os.path.expanduser(str(explicit))).resolve()
    env_path = os.environ.get("ULTRON_PORTAL_TOKEN_PATH", "").strip()
    if env_path:
        return Path(os.path.expanduser(env_path)).resolve()
    return DEFAULT_PORTAL_TOKEN_PATH


class PortalTokenStore:
    """Mode-0600 restore token persistence inside ~/.config/ultron/. Never logs raw tokens."""

    def __init__(self, path: Optional[Path | str] = None) -> None:
        self.path = resolve_portal_token_path(path)
        self._lock = threading.Lock()

    def load(self) -> Optional[Dict[str, Any]]:
        with self._lock:
            if not self.path.exists():
                return None
            try:
                raw = json.loads(self.path.read_text(encoding="utf-8"))
                if not isinstance(raw, dict):
                    return None
                token = str(raw.get("restore_token") or "").strip()
                if not token:
                    return None
                return raw
            except Exception:
                return None

    def get_restore_token(self) -> Optional[str]:
        rec = self.load()
        if not rec:
            return None
        tok = str(rec.get("restore_token") or "").strip()
        return tok or None

    def save_restore_token(
        self,
        restore_token: str,
        *,
        backend: str = "portal-xdg",
        scope: str = "screencast+remotedesktop",
    ) -> Path:
        clean = str(restore_token or "").strip()
        if not clean or len(clean) > 2048 or any(c in clean for c in ("\n", "\r", "\x00")):
            raise ValueError("Invalid portal restore token.")
        with self._lock:
            self.path.parent.mkdir(parents=True, exist_ok=True)
            try:
                os.chmod(self.path.parent, 0o700)
            except OSError:
                pass
            payload = json.dumps(
                {
                    "restore_token": clean,
                    "backend": str(backend)[:40],
                    "scope": str(scope)[:80],
                    "persist_mode": 2,
                    "updated_at": int(time.time()),
                },
                indent=2,
            )
            fd = os.open(str(self.path), os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
            try:
                os.write(fd, payload.encode("utf-8"))
            finally:
                os.close(fd)
            try:
                os.chmod(self.path, 0o600)
            except OSError:
                pass
            return self.path

    def clear(self) -> bool:
        with self._lock:
            if not self.path.exists():
                return False
            self.path.unlink(missing_ok=True)
            return True

    def get_redacted_status(self) -> Dict[str, Any]:
        rec = self.load()
        mode = None
        if self.path.exists():
            try:
                mode = oct(self.path.stat().st_mode & 0o777)
            except OSError:
                mode = None
        return {
            "has_restore_token": bool(rec and rec.get("restore_token")),
            "token_path": str(self.path),
            "file_mode": mode,
            "backend": rec.get("backend") if rec else None,
            "scope": rec.get("scope") if rec else None,
            "updated_at": rec.get("updated_at") if rec else None,
        }


def detect_portal_capabilities() -> Dict[str, Any]:
    """Probe Wayland D-Bus portal & Mutter fallback dependencies cleanly."""
    has_dbus_next = importlib.util.find_spec("dbus_next") is not None
    has_gi = importlib.util.find_spec("gi") is not None
    has_glib = False
    has_gio = False
    if has_gi:
        try:
            from gi.repository import Gio, GLib  # type: ignore  # noqa: F401

            has_glib = True
            has_gio = True
        except Exception:
            pass

    wayland_display = bool(os.environ.get("WAYLAND_DISPLAY", "").strip())
    dbus_session = bool(os.environ.get("DBUS_SESSION_BUS_ADDRESS", "").strip())
    portal_dbus_reachable = False
    mutter_dbus_reachable = False

    if has_gio and dbus_session and wayland_display:
        try:
            from gi.repository import Gio, GLib  # type: ignore

            bus = Gio.bus_get_sync(Gio.BusType.SESSION, None)
            res = bus.call_sync(
                "org.freedesktop.DBus",
                "/org/freedesktop/DBus",
                "org.freedesktop.DBus",
                "NameHasOwner",
                GLib.Variant("(s)", (PORTAL_BUS_NAME,)),
                GLib.VariantType("(b)"),
                Gio.DBusCallFlags.NONE,
                1000,
                None,
            )
            portal_dbus_reachable = bool(res.unpack()[0])
            res_m = bus.call_sync(
                "org.freedesktop.DBus",
                "/org/freedesktop/DBus",
                "org.freedesktop.DBus",
                "NameHasOwner",
                GLib.Variant("(s)", (MUTTER_REMOTEDESKTOP_BUS,)),
                GLib.VariantType("(b)"),
                Gio.DBusCallFlags.NONE,
                1000,
                None,
            )
            mutter_dbus_reachable = bool(res_m.unpack()[0])
        except Exception:
            pass

    return {
        "ok": True,
        "wayland_display": wayland_display,
        "dbus_session": dbus_session,
        "has_dbus_next": has_dbus_next,
        "has_glib": has_glib,
        "has_gio": has_gio,
        "portal_dbus_reachable": portal_dbus_reachable,
        "mutter_dbus_reachable": mutter_dbus_reachable,
        "fallback_tools": {
            "ydotool": bool(shutil.which("ydotool")),
            "grim": bool(shutil.which("grim")),
            "gnome-screenshot": bool(shutil.which("gnome-screenshot")),
            "gdbus": bool(shutil.which("gdbus")),
        },
        "recommended_grant_command": "python3 local_agent/wayland_portal_bridge.py --grant",
    }


def scale_normalized_to_pixels(
    norm_x: Any,
    norm_y: Any,
    screen_width: int = 1920,
    screen_height: int = 1080,
) -> Tuple[int, int]:
    """Scale 0..1000 normalized coordinates to clamped active monitor pixels."""
    if (
        isinstance(norm_x, bool)
        or isinstance(norm_y, bool)
        or not isinstance(norm_x, (int, float))
        or not isinstance(norm_y, (int, float))
        or not math.isfinite(float(norm_x))
        or not math.isfinite(float(norm_y))
        or not (0.0 <= float(norm_x) <= 1000.0 and 0.0 <= float(norm_y) <= 1000.0)
    ):
        raise ValueError("Normalized coordinates x and y must be finite numbers in 0..1000.")
    sw = max(320, int(screen_width))
    sh = max(240, int(screen_height))
    px = max(0, min(sw - 1, int(round((float(norm_x) / 1000.0) * (sw - 1)))))
    py = max(0, min(sh - 1, int(round((float(norm_y) / 1000.0) * (sh - 1)))))
    return px, py


class _GioPortalAdapter:
    """Real GNOME Wayland XDG Portal / Mutter D-Bus adapter using GLib/Gio."""

    def __init__(self) -> None:
        from gi.repository import Gio, GLib  # type: ignore

        self._Gio = Gio
        self._GLib = GLib
        self._bus = Gio.bus_get_sync(Gio.BusType.SESSION, None)

    def _call_portal_request(
        self,
        iface: str,
        method: str,
        args_variant: Any,
        token: str,
        timeout_ms: int = 30_000,
    ) -> Tuple[int, Dict[str, Any]]:
        Gio, GLib = self._Gio, self._GLib
        sender = self._bus.get_unique_name().lstrip(":").replace(".", "_")
        req_path = f"/org/freedesktop/portal/desktop/request/{sender}/{token}"
        loop = GLib.MainLoop()
        result_holder: Dict[str, Any] = {"code": 2, "results": {}}

        def _on_response(_conn: Any, _sender: str, _obj: str, _if: str, _sig: str, params: Any) -> None:
            code, res_dict = params.unpack()
            result_holder["code"] = int(code)
            result_holder["results"] = res_dict if isinstance(res_dict, dict) else {}
            loop.quit()

        sub_id = self._bus.signal_subscribe(
            PORTAL_BUS_NAME,
            "org.freedesktop.portal.Request",
            "Response",
            req_path,
            None,
            Gio.DBusSignalFlags.NONE,
            _on_response,
        )
        timer_id = GLib.timeout_add(timeout_ms, lambda: (loop.quit(), False)[1])
        try:
            self._bus.call_sync(
                PORTAL_BUS_NAME,
                PORTAL_OBJECT_PATH,
                iface,
                method,
                args_variant,
                GLib.VariantType("(o)"),
                Gio.DBusCallFlags.NONE,
                5000,
                None,
            )
            loop.run()
        finally:
            GLib.source_remove(timer_id)
            self._bus.signal_unsubscribe(sub_id)
        return result_holder["code"], result_holder["results"]

    def start_xdg_portal(self, *, restore_token: Optional[str] = None) -> Dict[str, Any]:
        GLib = self._GLib
        sess_token = f"ultron_sess_{secrets.token_hex(4)}"
        req1 = f"ultron_req_{secrets.token_hex(4)}"
        code, res = self._call_portal_request(
            PORTAL_REMOTEDESKTOP_IFACE,
            "CreateSession",
            GLib.Variant(
                "(a{sv})",
                ({
                    "handle_token": GLib.Variant("s", req1),
                    "session_handle_token": GLib.Variant("s", sess_token),
                },),
            ),
            req1,
        )
        session_handle = str(res.get("session_handle") or "")
        if code != 0 or not session_handle:
            raise RuntimeError(f"RemoteDesktop CreateSession failed (code={code}).")

        req2 = f"ultron_req_{secrets.token_hex(4)}"
        dev_opts: Dict[str, Any] = {
            "handle_token": GLib.Variant("s", req2),
            "types": GLib.Variant("u", DEVICE_KEYBOARD | DEVICE_POINTER),
            "persist_mode": GLib.Variant("u", 2),
        }
        if restore_token:
            dev_opts["restore_token"] = GLib.Variant("s", restore_token)
        code2, _ = self._call_portal_request(
            PORTAL_REMOTEDESKTOP_IFACE,
            "SelectDevices",
            GLib.Variant("(oa{sv})", (session_handle, dev_opts)),
            req2,
        )
        if code2 != 0:
            raise RuntimeError(f"RemoteDesktop SelectDevices failed (code={code2}).")

        req3 = f"ultron_req_{secrets.token_hex(4)}"
        self._call_portal_request(
            PORTAL_SCREENCAST_IFACE,
            "SelectSources",
            GLib.Variant(
                "(oa{sv})",
                (
                    session_handle,
                    {
                        "handle_token": GLib.Variant("s", req3),
                        "types": GLib.Variant("u", 1 | 2),  # MONITOR | WINDOW
                        "cursor_mode": GLib.Variant("u", 2),  # EMBEDDED
                        "persist_mode": GLib.Variant("u", 2),
                    },
                ),
            ),
            req3,
        )

        req4 = f"ultron_req_{secrets.token_hex(4)}"
        code4, res4 = self._call_portal_request(
            PORTAL_REMOTEDESKTOP_IFACE,
            "Start",
            GLib.Variant("(osa{sv})", (session_handle, "", {"handle_token": GLib.Variant("s", req4)})),
            req4,
            timeout_ms=60_000,
        )
        if code4 != 0:
            raise RuntimeError(f"RemoteDesktop Start rejected or cancelled (code={code4}).")

        streams = res4.get("streams") or []
        node_id = int(streams[0][0]) if streams else None
        return {
            "backend": "portal-xdg",
            "session_handle": session_handle,
            "stream_node_id": node_id,
            "restore_token": res4.get("restore_token"),
            "devices": int(res4.get("devices") or (DEVICE_KEYBOARD | DEVICE_POINTER)),
        }

    def start_mutter_session(self) -> Dict[str, Any]:
        Gio, GLib = self._Gio, self._GLib
        res = self._bus.call_sync(
            MUTTER_REMOTEDESKTOP_BUS,
            MUTTER_REMOTEDESKTOP_PATH,
            MUTTER_REMOTEDESKTOP_BUS,
            "CreateSession",
            None,
            GLib.VariantType("(o)"),
            Gio.DBusCallFlags.NONE,
            3000,
            None,
        )
        session_path = str(res.unpack()[0])
        self._bus.call_sync(
            MUTTER_REMOTEDESKTOP_BUS,
            session_path,
            "org.gnome.Mutter.RemoteDesktop.Session",
            "Start",
            None,
            None,
            Gio.DBusCallFlags.NONE,
            3000,
            None,
        )
        return {
            "backend": "mutter-dbus",
            "session_handle": session_path,
            "stream_node_id": None,
            "restore_token": None,
            "devices": DEVICE_KEYBOARD | DEVICE_POINTER,
        }

    def notify_pointer_motion_abs(self, session_handle: str, stream_id: int, x: float, y: float) -> None:
        Gio, GLib = self._Gio, self._GLib
        self._bus.call_sync(
            PORTAL_BUS_NAME,
            PORTAL_OBJECT_PATH,
            PORTAL_REMOTEDESKTOP_IFACE,
            "NotifyPointerMotionAbsolute",
            GLib.Variant("(oa{sv}udd)", (session_handle, {}, int(stream_id), float(x), float(y))),
            None,
            Gio.DBusCallFlags.NONE,
            1500,
            None,
        )

    def notify_pointer_button(self, session_handle: str, button_code: int, state: int) -> None:
        Gio, GLib = self._Gio, self._GLib
        self._bus.call_sync(
            PORTAL_BUS_NAME,
            PORTAL_OBJECT_PATH,
            PORTAL_REMOTEDESKTOP_IFACE,
            "NotifyPointerButton",
            GLib.Variant("(oa{sv}iu)", (session_handle, {}, int(button_code), int(state))),
            None,
            Gio.DBusCallFlags.NONE,
            1500,
            None,
        )

    def notify_pointer_axis(self, session_handle: str, dx: float, dy: float) -> None:
        Gio, GLib = self._Gio, self._GLib
        self._bus.call_sync(
            PORTAL_BUS_NAME,
            PORTAL_OBJECT_PATH,
            PORTAL_REMOTEDESKTOP_IFACE,
            "NotifyPointerAxis",
            GLib.Variant("(oa{sv}dd)", (session_handle, {}, float(dx), float(dy))),
            None,
            Gio.DBusCallFlags.NONE,
            1500,
            None,
        )

    def notify_keyboard_keycode(self, session_handle: str, keycode: int, state: int) -> None:
        Gio, GLib = self._Gio, self._GLib
        self._bus.call_sync(
            PORTAL_BUS_NAME,
            PORTAL_OBJECT_PATH,
            PORTAL_REMOTEDESKTOP_IFACE,
            "NotifyKeyboardKeycode",
            GLib.Variant("(oa{sv}iu)", (session_handle, {}, int(keycode), int(state))),
            None,
            Gio.DBusCallFlags.NONE,
            1500,
            None,
        )

    def close_session(self, session_handle: str) -> None:
        Gio = self._Gio
        self._bus.call_sync(
            PORTAL_BUS_NAME,
            session_handle,
            PORTAL_SESSION_IFACE,
            "Close",
            None,
            None,
            Gio.DBusCallFlags.NONE,
            1000,
            None,
        )


class WaylandPortalBridge:
    """Unified GNOME Wayland ScreenCast + RemoteDesktop bridge with ydotool/grim fallback."""

    def __init__(
        self,
        *,
        token_store: Optional[PortalTokenStore] = None,
        portal_adapter: Optional[Any] = None,
        on_revoke_fallback: Optional[Callable[[str], Any]] = None,
        screensaver_adapter: Optional[Any] = None,
    ) -> None:
        self.token_store = token_store or PortalTokenStore()
        self._adapter = portal_adapter
        self._on_revoke_fallback = on_revoke_fallback
        self._screensaver_adapter = screensaver_adapter
        self._lock = threading.Lock()
        self.active_backend: str = "ydotool-fallback"
        self.session_handle: Optional[str] = None
        self.stream_node_id: Optional[int] = None
        self.remote_desktop_authorized: bool = False
        self.revoked: bool = False
        self.last_revoke_reason: Optional[str] = None
        self.session_locked: bool = False
        self.portal_state: str = "ydotool-fallback"
        self._paused_had_portal: bool = False
        self._last_state_reason: Optional[str] = None
        self._lock_watcher_active: bool = False
        self._lock_watcher_sub_id: Optional[int] = None
        self._lock_watcher_bus: Any = None
        self._frame_seq: int = 0
        self._rolling_frame_meta: Optional[Dict[str, Any]] = None

    def _get_adapter(self) -> Optional[Any]:
        if self._adapter is not None:
            return self._adapter
        caps = detect_portal_capabilities()
        if caps.get("has_gio") and caps.get("wayland_display") and (
            caps.get("portal_dbus_reachable") or caps.get("mutter_dbus_reachable")
        ):
            try:
                self._adapter = _GioPortalAdapter()
                return self._adapter
            except Exception as exc:
                logger.debug("Gio portal adapter init failed: %s", exc)
        return None

    def start_lock_watcher(self) -> Dict[str, Any]:
        """Attach lightweight org.gnome.ScreenSaver lock watcher with safe headless fallback."""
        if self._screensaver_adapter is not None:
            try:
                initial_locked = bool(self._screensaver_adapter.get_active())
                self._screensaver_adapter.subscribe(
                    lambda locked: self.handle_session_lock_change(bool(locked), source="gnome-screensaver")
                )
                with self._lock:
                    self._lock_watcher_active = True
                if initial_locked:
                    self.handle_session_lock_change(True, source="gnome-screensaver")
                return {"ok": True, "watching": True, "session_locked": initial_locked, "backend": "adapter"}
            except Exception as exc:
                logger.debug("ScreenSaver adapter watcher unavailable: %s", exc)
                return {"ok": True, "watching": False, "reason": "adapter_unavailable"}

        if not (os.environ.get("WAYLAND_DISPLAY", "").strip() and os.environ.get("DBUS_SESSION_BUS_ADDRESS", "").strip()):
            return {"ok": True, "watching": False, "reason": "headless_or_no_dbus"}

        try:
            from gi.repository import Gio, GLib  # type: ignore

            bus = Gio.bus_get_sync(Gio.BusType.SESSION, None)
            try:
                res = bus.call_sync(
                    SCREENSAVER_BUS,
                    SCREENSAVER_PATH,
                    SCREENSAVER_IFACE,
                    "GetActive",
                    None,
                    GLib.VariantType("(b)"),
                    Gio.DBusCallFlags.NONE,
                    1000,
                    None,
                )
                initial_locked = bool(res.unpack()[0])
            except Exception:
                initial_locked = False

            def _on_active_changed(_conn: Any, _sender: str, _obj: str, _iface: str, _sig: str, params: Any) -> None:
                try:
                    locked = bool(params.unpack()[0])
                    self.handle_session_lock_change(locked, source="gnome-screensaver")
                except Exception as exc:
                    logger.debug("ScreenSaver ActiveChanged handler error: %s", exc)

            sub_id = bus.signal_subscribe(
                SCREENSAVER_BUS,
                SCREENSAVER_IFACE,
                "ActiveChanged",
                SCREENSAVER_PATH,
                None,
                Gio.DBusSignalFlags.NONE,
                _on_active_changed,
            )
            with self._lock:
                self._lock_watcher_bus = bus
                self._lock_watcher_sub_id = sub_id
                self._lock_watcher_active = True
            if initial_locked:
                self.handle_session_lock_change(True, source="gnome-screensaver")
            return {"ok": True, "watching": True, "session_locked": initial_locked, "backend": "gio-dbus"}
        except Exception as exc:
            logger.debug("ScreenSaver D-Bus lock watcher unavailable: %s", exc)
            return {"ok": True, "watching": False, "reason": "dbus_unavailable"}

    def stop_lock_watcher(self) -> None:
        with self._lock:
            bus = self._lock_watcher_bus
            sub_id = self._lock_watcher_sub_id
            self._lock_watcher_bus = None
            self._lock_watcher_sub_id = None
            self._lock_watcher_active = False
        if bus is not None and sub_id is not None:
            try:
                bus.signal_unsubscribe(sub_id)
            except Exception:
                pass

    def handle_session_lock_change(self, locked: bool, *, source: str = "dbus") -> Dict[str, Any]:
        """Handle GNOME ScreenSaver ActiveChanged(True/False) safely without crashing or hanging."""
        if locked:
            with self._lock:
                had_portal = bool(
                    self.remote_desktop_authorized
                    and not self.revoked
                    and self.session_handle
                ) or self.portal_state == "active"
                self.session_locked = True
                if had_portal:
                    self._paused_had_portal = True
                    self.portal_state = "paused_locked"
                elif self.portal_state not in ("revoked", "reauth_required"):
                    self.portal_state = "paused_locked"
                self._last_state_reason = f"Session locked ({source})"
            return self.get_status()

        # Unlock transition: clear lock flag and auto re-open portal using mode-0600 restore token
        with self._lock:
            self.session_locked = False
            should_restore = self._paused_had_portal or self.token_store.get_restore_token() is not None
            was_revoked = self.revoked

        if was_revoked:
            with self._lock:
                self._paused_had_portal = False
                self.portal_state = "revoked"
                self._last_state_reason = f"Session unlocked ({source}); portal remains revoked"
            return self.get_status()

        if should_restore:
            try:
                restore_res = self.start_or_restore_session()
            except Exception as exc:
                restore_res = {"ok": False, "portal_authorized": False, "message": str(exc)}
            with self._lock:
                self._paused_had_portal = False
                if restore_res.get("portal_authorized"):
                    self.portal_state = "active"
                    self._last_state_reason = f"Session unlocked ({source}); portal restored"
                else:
                    self.remote_desktop_authorized = False
                    self.session_handle = None
                    self.stream_node_id = None
                    self.active_backend = "ydotool-fallback"
                    self.portal_state = "reauth_required"
                    self._last_state_reason = f"Session unlocked ({source}); portal re-authentication required"
            return self.get_status()

        with self._lock:
            self.portal_state = "ydotool-fallback"
            self._last_state_reason = f"Session unlocked ({source})"
        return self.get_status()

    def update_frame_metadata(
        self,
        *,
        active_window: Optional[str],
        screen_width: int,
        screen_height: int,
    ) -> Dict[str, Any]:
        with self._lock:
            self._frame_seq += 1
            meta = {
                "seq": self._frame_seq,
                "activeWindow": active_window,
                "screenWidth": max(320, int(screen_width)),
                "screenHeight": max(240, int(screen_height)),
                "normalizedBounds": {"minX": 0, "minY": 0, "maxX": 1000, "maxY": 1000},
                "backend": self.active_backend,
                "ts": int(time.time() * 1000),
            }
            self._rolling_frame_meta = meta
            return dict(meta)

    def get_frame_metadata(self) -> Optional[Dict[str, Any]]:
        with self._lock:
            return dict(self._rolling_frame_meta) if self._rolling_frame_meta else None

    def get_status(self) -> Dict[str, Any]:
        with self._lock:
            return {
                "ok": True,
                "active_backend": self.active_backend,
                "portal_state": self.portal_state,
                "session_locked": self.session_locked,
                "lock_watcher_active": self._lock_watcher_active,
                "portal_session_active": bool(self.session_handle and not self.revoked and not self.session_locked),
                "remote_desktop_authorized": self.remote_desktop_authorized and not self.revoked and not self.session_locked,
                "stream_node_id": self.stream_node_id,
                "revoked": self.revoked,
                "last_revoke_reason": self.last_revoke_reason,
                "last_state_reason": self._last_state_reason,
                "token_status": self.token_store.get_redacted_status(),
                "frame_metadata": dict(self._rolling_frame_meta) if self._rolling_frame_meta else None,
            }

    def start_or_restore_session(self) -> Dict[str, Any]:
        """Connect XDG Portal (reusing 0600 restore token) -> Mutter fallback -> ydotool fallback."""
        adapter = self._get_adapter()
        if adapter is None:
            has_token = self.token_store.get_restore_token() is not None
            with self._lock:
                self.active_backend = "ydotool-fallback"
                self.remote_desktop_authorized = False
                self.revoked = False
                self.portal_state = "paused_locked" if self.session_locked else ("reauth_required" if has_token and self._paused_had_portal else "ydotool-fallback")
            return {
                "ok": True,
                "backend": "ydotool-fallback",
                "portal_state": self.portal_state,
                "portal_authorized": False,
                "fallback": True,
                "message": "Portal D-Bus unavailable; using ydotool / grim fallback.",
            }

        saved_token = self.token_store.get_restore_token()
        info: Optional[Dict[str, Any]] = None
        last_err = ""
        try:
            info = adapter.start_xdg_portal(restore_token=saved_token)
        except Exception as exc:
            last_err = str(exc)
            logger.info("XDG portal session unavailable; trying Mutter D-Bus fallback.")
            try:
                info = adapter.start_mutter_session()
            except Exception as exc2:
                last_err = f"{last_err}; mutter: {exc2}"

        if not info:
            with self._lock:
                self.active_backend = "ydotool-fallback"
                self.remote_desktop_authorized = False
                self.session_handle = None
                self.stream_node_id = None
                self.revoked = False
                self.portal_state = "reauth_required" if saved_token else "ydotool-fallback"
                self._last_state_reason = "Portal authorization unavailable or expired"
            return {
                "ok": True,
                "backend": "ydotool-fallback",
                "portal_state": self.portal_state,
                "portal_authorized": False,
                "fallback": True,
                "message": f"Portal not authorized yet ({last_err}); using ydotool fallback.",
            }

        new_token = info.get("restore_token")
        if isinstance(new_token, str) and new_token.strip():
            self.token_store.save_restore_token(
                new_token,
                backend=str(info.get("backend") or "portal-xdg"),
            )

        with self._lock:
            self.active_backend = str(info.get("backend") or "portal-xdg")
            self.session_handle = str(info.get("session_handle") or "") or None
            self.stream_node_id = info.get("stream_node_id")
            self.remote_desktop_authorized = True
            self.revoked = False
            self.last_revoke_reason = None
            self.portal_state = "paused_locked" if self.session_locked else "active"
            self._last_state_reason = "Portal session authorized"

        return {
            "ok": True,
            "backend": self.active_backend,
            "portal_state": self.portal_state,
            "portal_authorized": True,
            "stream_node_id": self.stream_node_id,
            "token_persisted": self.token_store.get_redacted_status()["has_restore_token"],
        }

    def is_portal_input_ready(self) -> bool:
        with self._lock:
            return bool(
                self.remote_desktop_authorized
                and not self.revoked
                and not self.session_locked
                and self.portal_state == "active"
                and self.session_handle
                and self._adapter is not None
            )

    def dispatch_pointer_move(
        self,
        *,
        norm_x: Optional[float] = None,
        norm_y: Optional[float] = None,
        px: Optional[int] = None,
        py: Optional[int] = None,
        screen_width: int = 1920,
        screen_height: int = 1080,
    ) -> Optional[Dict[str, Any]]:
        if norm_x is not None and norm_y is not None:
            tx, ty = scale_normalized_to_pixels(norm_x, norm_y, screen_width, screen_height)
        elif px is not None and py is not None:
            tx, ty = int(px), int(py)
        else:
            raise ValueError("Either norm_x/norm_y or px/py must be provided.")

        with self._lock:
            if not (self.remote_desktop_authorized and not self.revoked and not self.session_locked and self.session_handle and self._adapter):
                return None
            adapter = self._adapter
            handle = self.session_handle
            stream_id = int(self.stream_node_id or 0)
            backend = self.active_backend

        try:
            adapter.notify_pointer_motion_abs(handle, stream_id, float(tx), float(ty))
        except Exception:
            return None
        return {"ok": True, "backend": backend, "x": tx, "y": ty}

    def dispatch_pointer_click(self, button: str = "left", repeat: int = 1) -> Optional[Dict[str, Any]]:
        btn_map = {"left": BTN_LEFT, "right": BTN_RIGHT, "middle": BTN_MIDDLE}
        code = btn_map.get(button, BTN_LEFT)
        with self._lock:
            if not (self.remote_desktop_authorized and not self.revoked and not self.session_locked and self.session_handle and self._adapter):
                return None
            adapter = self._adapter
            handle = self.session_handle
            backend = self.active_backend

        try:
            for _ in range(max(1, int(repeat))):
                adapter.notify_pointer_button(handle, code, 1)
                adapter.notify_pointer_button(handle, code, 0)
        except Exception:
            return None
        return {"ok": True, "backend": backend, "button": button, "repeat": max(1, int(repeat))}

    def dispatch_pointer_drag(
        self,
        *,
        from_x: int,
        from_y: int,
        to_x: int,
        to_y: int,
    ) -> Optional[Dict[str, Any]]:
        with self._lock:
            if not (self.remote_desktop_authorized and not self.revoked and not self.session_locked and self.session_handle and self._adapter):
                return None
            adapter = self._adapter
            handle = self.session_handle
            stream_id = int(self.stream_node_id or 0)
            backend = self.active_backend

        try:
            adapter.notify_pointer_motion_abs(handle, stream_id, float(from_x), float(from_y))
            adapter.notify_pointer_button(handle, BTN_LEFT, 1)
            adapter.notify_pointer_motion_abs(handle, stream_id, float(to_x), float(to_y))
            adapter.notify_pointer_button(handle, BTN_LEFT, 0)
        except Exception:
            return None
        return {"ok": True, "backend": backend, "from": {"x": from_x, "y": from_y}, "to": {"x": to_x, "y": to_y}}

    def dispatch_pointer_scroll(self, dx: float = 0.0, dy: float = 0.0) -> Optional[Dict[str, Any]]:
        with self._lock:
            if not (self.remote_desktop_authorized and not self.revoked and not self.session_locked and self.session_handle and self._adapter):
                return None
            adapter = self._adapter
            handle = self.session_handle
            backend = self.active_backend

        try:
            adapter.notify_pointer_axis(handle, float(dx), float(dy))
        except Exception:
            return None
        return {"ok": True, "backend": backend, "dx": dx, "dy": dy}

    def dispatch_keycodes(self, evdev_codes: List[int]) -> Optional[Dict[str, Any]]:
        with self._lock:
            if not (self.remote_desktop_authorized and not self.revoked and not self.session_locked and self.session_handle and self._adapter):
                return None
            adapter = self._adapter
            handle = self.session_handle
            backend = self.active_backend

        try:
            for code in evdev_codes:
                adapter.notify_keyboard_keycode(handle, int(code), 1)
            for code in reversed(evdev_codes):
                adapter.notify_keyboard_keycode(handle, int(code), 0)
        except Exception:
            return None
        return {"ok": True, "backend": backend, "keycodes": list(evdev_codes)}

    def revoke_session(
        self,
        reason: str = "Emergency abort",
        *,
        clear_restore_token: bool = False,
        invoke_fallback: bool = True,
    ) -> Dict[str, Any]:
        """Immediately revoke portal RemoteDesktop authority and trigger ydotool HID fallback cleanup."""
        with self._lock:
            prev_handle = self.session_handle
            adapter = self._adapter
            self.remote_desktop_authorized = False
            self.revoked = True
            self._paused_had_portal = False
            self.last_revoke_reason = str(reason or "Emergency abort")[:160]
            self._last_state_reason = self.last_revoke_reason
            self.portal_state = "revoked"
            self.session_handle = None
            self.stream_node_id = None
            self.active_backend = "ydotool-fallback"

        portal_closed = False
        if prev_handle and adapter is not None:
            try:
                adapter.close_session(prev_handle)
                portal_closed = True
            except Exception as exc:
                logger.debug("Portal session close skipped: %s", exc)

        fallback_revoked = False
        if invoke_fallback and self._on_revoke_fallback is not None:
            try:
                self._on_revoke_fallback(self.last_revoke_reason or reason)
                fallback_revoked = True
            except Exception as exc:
                logger.warning("Fallback revoke callback failed: %s", exc)

        if clear_restore_token:
            self.token_store.clear()

        return {
            "ok": True,
            "portal_revoked": True,
            "portal_state": self.portal_state,
            "portal_session_closed": portal_closed,
            "ydotool_fallback_revoked": fallback_revoked,
            "reason": self.last_revoke_reason,
        }


def main(argv: Optional[List[str]] = None) -> int:
    parser = argparse.ArgumentParser(description="ULTRON Unified Wayland Portal & Mutter D-Bus Bridge")
    parser.add_argument("--probe", action="store_true", help="Print portal/Mutter/ydotool capability JSON.")
    parser.add_argument("--grant", action="store_true", help="Run one-time Wayland portal ScreenCast + RemoteDesktop grant.")
    parser.add_argument("--revoke", action="store_true", help="Revoke active portal session and clear stored restore token.")
    args = parser.parse_args(argv)

    bridge = WaylandPortalBridge()
    if args.probe:
        print(json.dumps({
            "capabilities": detect_portal_capabilities(),
            "bridge": bridge.get_status(),
        }, indent=2))
        return 0
    if args.revoke:
        print(json.dumps(bridge.revoke_session("Manual CLI revoke", clear_restore_token=True), indent=2))
        return 0
    if args.grant:
        res = bridge.start_or_restore_session()
        print(json.dumps(res, indent=2))
        return 0 if res.get("portal_authorized") or res.get("ok") else 1

    print(json.dumps(bridge.get_status(), indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
