#!/usr/bin/env python3
"""Unit & headless integration tests for ULTRON Phase 4 Ubuntu Wayland Hardware Layer."""

from __future__ import annotations

import json
import os
import stat
import struct
import tempfile
import threading
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any, Dict, List, Tuple
from urllib.request import Request, urlopen

from atspi_bridge import (
    detect_atspi_capabilities,
    fuse_visual_with_atspi,
    inspect_accessibility_tree,
    normalize_atspi_records,
    pixel_bbox_to_normalized,
)
from barge_in_listener import (
    BargeInListener,
    compute_pcm16_rms,
    detect_audio_capture_backend,
)
from hardware_override import (
    KEY_ESC_CODE,
    HardwareOverrideMonitor,
    detect_evdev_capabilities,
    is_virtual_uinput_device,
)
from overlay_renderer import (
    OverlayEndpointClient,
    WaylandOverlayRenderer,
    build_render_frame,
    detect_overlay_capabilities,
    normalized_box_to_monitor_pixels,
)
from ultron_linux_agent import AgentState, make_handler
from wayland_portal_bridge import (
    BTN_LEFT,
    BTN_MIDDLE,
    BTN_RIGHT,
    PortalTokenStore,
    WaylandPortalBridge,
    detect_portal_capabilities,
    scale_normalized_to_pixels,
)


class _MockComponent:
    def __init__(self, x: int, y: int, w: int, h: int) -> None:
        self.x, self.y, self.width, self.height = x, y, w, h

    def getExtents(self, _coord_type: Any) -> "_MockComponent":
        return self


class _MockState:
    def __init__(self, focused: bool = False) -> None:
        self._focused = focused

    def contains(self, state_const: Any) -> bool:
        return self._focused and state_const in (1, 2)


class _MockAccessible:
    def __init__(
        self,
        name: str,
        role: str,
        extents: Tuple[int, int, int, int] | None = None,
        children: List["_MockAccessible"] | None = None,
        focused: bool = False,
    ) -> None:
        self.name = name
        self._role = role
        self._extents = extents
        self._children = children or []
        self._focused = focused

    def getRoleName(self) -> str:
        return self._role

    def queryComponent(self) -> _MockComponent:
        if not self._extents:
            raise RuntimeError("no extents")
        return _MockComponent(*self._extents)

    def getState(self) -> _MockState:
        return _MockState(self._focused)

    def __iter__(self):
        return iter(self._children)


class _FakePyAtspi:
    DESKTOP_COORDS = 0
    STATE_FOCUSED = 1
    STATE_ACTIVE = 2


class TestWaylandHardwareLayer(unittest.TestCase):
    def test_overlay_coordinate_mapping_and_confirmation_highlight(self) -> None:
        caps = detect_overlay_capabilities()
        self.assertTrue(caps["ok"])
        self.assertIn(caps["mode"], ("headless-fallback", "gtk4-window", "gtk4-layer-shell"))

        px, py, pw, ph = normalized_box_to_monitor_pixels(
            {"x": 500, "y": 500, "w": 100, "h": 50},
            normalized_bounds={"minX": 0, "minY": 0, "maxX": 1000, "maxY": 1000},
            monitor_width=1920,
            monitor_height=1080,
            monitor_x=1920,
            monitor_y=0,
        )
        self.assertEqual(px, 1920 + 960)
        self.assertEqual(py, 540)
        self.assertEqual(pw, 192)
        self.assertEqual(ph, 54)

        # Clamping at upper corner (1000, 1000) never overflows monitor bounds
        cx, cy, cw, ch = normalized_box_to_monitor_pixels(
            {"x": 1200, "y": 1100, "w": 200, "h": 200},
            monitor_width=2560,
            monitor_height=1440,
        )
        self.assertLessEqual(cx + cw, 2560)
        self.assertLessEqual(cy + ch, 1440)

        # 1. Normal pre-action frame from /v1/realtime/environment
        env_payload = {
            "ok": True,
            "overlay": {
                "activeWindow": "Visual Studio Code",
                "screenResolution": {"width": 1920, "height": 1080},
                "normalizedBounds": {"minX": 0, "minY": 0, "maxX": 1000, "maxY": 1000},
                "targetBoxes": [
                    {
                        "stepId": "s1",
                        "toolId": "mouse_click",
                        "label": "Run Tests Button",
                        "x": 250,
                        "y": 500,
                        "w": 100,
                        "h": 50,
                        "requiresConfirmation": False,
                        "status": "running",
                    }
                ],
                "highlightLabels": ["Visual Studio Code", "Run Tests Button"],
                "pendingConfirmations": [],
            },
        }
        normal_frame = build_render_frame(env_payload)
        self.assertFalse(normal_frame.needs_confirmation)
        self.assertIsNone(normal_frame.confirmation_highlight_border)
        self.assertEqual(len(normal_frame.boxes), 1)
        self.assertFalse(normal_frame.boxes[0].confirmation_highlight)
        self.assertEqual(normal_frame.boxes[0].px, 480)
        self.assertEqual(normal_frame.boxes[0].py, 540)

        # 2. Level-2 paused task from /v1/uae/tasks/:taskId triggers distinct confirmation border
        paused_payload = {
            "ok": True,
            "task": {"taskId": "task-42", "needs_confirmation": True, "status": "awaiting_approval"},
            "overlay": {
                "activeWindow": "GNOME Terminal",
                "screenResolution": {"width": 1920, "height": 1080},
                "normalizedBounds": {"minX": 0, "minY": 0, "maxX": 1000, "maxY": 1000},
                "targetBoxes": [
                    {
                        "stepId": "s2",
                        "toolId": "type_text",
                        "label": "Confirm Command Entry",
                        "x": 100,
                        "y": 200,
                        "w": 300,
                        "h": 100,
                        "requiresConfirmation": True,
                        "status": "awaiting_approval",
                    }
                ],
                "highlightLabels": ["GNOME Terminal", "Confirm Command Entry"],
                "pendingConfirmations": [
                    {
                        "approvalId": "ap-1",
                        "stepId": "s2",
                        "toolId": "type_text",
                        "scope": "desktop.type",
                        "reason": "Level-2 desktop input confirmation",
                        "actionHash": "abc123",
                    }
                ],
            },
        }
        paused_frame = build_render_frame(paused_payload)
        self.assertTrue(paused_frame.needs_confirmation)
        self.assertIsNotNone(paused_frame.confirmation_highlight_border)
        self.assertEqual(paused_frame.boxes[0].badge_text, "CONFIRM REQUIRED")
        self.assertTrue(paused_frame.boxes[0].dashed)
        self.assertGreater(paused_frame.boxes[0].border_width, normal_frame.boxes[0].border_width)

        # 3. Live loopback HTTP polling in headless mode
        class _Handler(BaseHTTPRequestHandler):
            def log_message(self, *_args: Any) -> None:
                return

            def do_GET(self) -> None:  # noqa: N802
                body = json.dumps(paused_payload).encode("utf-8")
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

        srv = ThreadingHTTPServer(("127.0.0.1", 0), _Handler)
        th = threading.Thread(target=srv.serve_forever, daemon=True)
        th.start()
        try:
            port = srv.server_address[1]
            renderer = WaylandOverlayRenderer(
                client=OverlayEndpointClient(backend_url=f"http://127.0.0.1:{port}", task_id="task-42"),
            )
            polled = renderer.poll_once()
            self.assertIsNotNone(polled)
            self.assertTrue(polled.needs_confirmation)  # type: ignore[union-attr]
            headless_status = renderer.run_gui_if_available()
            self.assertTrue(headless_status["ok"])
            self.assertTrue(headless_status["has_frame"])
        finally:
            srv.shutdown()
            srv.server_close()

    def test_atspi_fallback_parsing_normalization_and_secret_redaction(self) -> None:
        caps = detect_atspi_capabilities()
        self.assertTrue(caps["ok"])
        self.assertTrue(caps["read_only"])

        # Graceful headless fallback returns empty read-only payload cleanly
        fallback = inspect_accessibility_tree()
        self.assertTrue(fallback["ok"])
        self.assertTrue(fallback["read_only"])
        self.assertIn(fallback["backend"], ("unavailable", "pyatspi"))

        # Pixel bbox to 0..1000 normalization
        norm = pixel_bbox_to_normalized(960, 540, 192, 108, screen_width=1920, screen_height=1080)
        self.assertEqual(norm["x"], 500.0)
        self.assertEqual(norm["y"], 500.0)
        self.assertEqual(norm["w"], 100.0)
        self.assertEqual(norm["h"], 100.0)
        self.assertEqual(norm["cx"], 550.0)
        self.assertEqual(norm["cy"], 550.0)

        # Normalize records + password redaction + interactive role filtering
        parsed = normalize_atspi_records(
            [
                {"app": "Firefox", "role": "frame", "name": "GitHub Bearer secret123", "x": 0, "y": 0, "w": 1920, "h": 1080, "focused": True},
                {"app": "Firefox", "role": "panel", "name": "Non-interactive container", "x": 10, "y": 10, "w": 100, "h": 100},
                {"app": "Firefox", "role": "push button", "name": "Sign in", "x": 960, "y": 270, "w": 192, "h": 54},
                {"app": "Firefox", "role": "password text", "name": "super-secret-password", "x": 480, "y": 216, "w": 384, "h": 54},
            ],
            screen_width=1920,
            screen_height=1080,
            interactive_only=True,
        )
        self.assertTrue(parsed["read_only"])
        self.assertIsNotNone(parsed["active_window"])
        self.assertNotIn("secret123", parsed["active_window"]["title"])
        self.assertEqual(parsed["count"], 2)
        self.assertEqual(parsed["elements"][0]["label"], "Sign in")
        self.assertEqual(parsed["elements"][0]["bbox_norm"]["x"], 500.0)
        self.assertEqual(parsed["elements"][0]["bbox_norm"]["y"], 250.0)
        self.assertEqual(parsed["elements"][1]["label"], "[REDACTED_PASSWORD_FIELD]")

        # Mocked pyatspi tree walk respects read-only traversal + fusion
        mock_desktop = [
            _MockAccessible(
                "code",
                "application",
                children=[
                    _MockAccessible(
                        "main.py - VS Code",
                        "frame",
                        extents=(0, 0, 1920, 1080),
                        focused=True,
                        children=[
                            _MockAccessible("Run Build", "push button", extents=(192, 108, 192, 54)),
                            _MockAccessible("API Token AIzaSyD1234567890123456789012", "entry", extents=(384, 216, 384, 54)),
                        ],
                    )
                ],
            )
        ]
        tree = inspect_accessibility_tree(
            screen_width=1920,
            screen_height=1080,
            timeout_s=0.5,
            desktop_override=mock_desktop,
            pyatspi_override=_FakePyAtspi,
        )
        self.assertTrue(tree["ok"])
        self.assertTrue(tree["read_only"])
        self.assertEqual(tree["count"], 2)
        self.assertNotIn("AIzaSyD1234567890123456789012", tree["elements"][1]["label"])

        fused = fuse_visual_with_atspi("Run Build", tree, [{"label": "Run Build", "x": 150, "y": 125, "confidence": 0.71}])
        self.assertIsNotNone(fused["best"])
        self.assertEqual(fused["best"]["source"], "atspi")

    def test_double_esc_400ms_debounce_and_mouse_override_jitter_threshold(self) -> None:
        ev_caps = detect_evdev_capabilities()
        self.assertTrue(ev_caps["ok"])
        self.assertTrue(is_virtual_uinput_device("ydotoold virtual device"))
        self.assertFalse(is_virtual_uinput_device("Logitech USB Optical Mouse"))

        posts: List[Tuple[str, Dict[str, Any]]] = []
        cleared_calls: List[bool] = []

        def fake_post(url: str, payload: Dict[str, Any], _token: str) -> Tuple[bool, int, None]:
            posts.append((url, payload))
            return True, 200, None

        mon = HardwareOverrideMonitor(
            backend_url="http://127.0.0.1:3000",
            agent_url="http://127.0.0.1:47821",
            escape_window_ms=400.0,
            mouse_jitter_threshold_px=24.0,
            post_fn=fake_post,
            clear_hid_fn=lambda: cleared_calls.append(True),
        )

        # 1. Key release (0), key hold (2), and non-Esc keys are ignored
        self.assertFalse(mon.register_escape_press(value=0, key=KEY_ESC_CODE, ts=1.0)["triggered"])
        self.assertFalse(mon.register_escape_press(value=2, key=KEY_ESC_CODE, ts=1.1)["triggered"])
        self.assertFalse(mon.register_escape_press(value=1, key=30, ts=1.2)["triggered"])

        # 2. Two Esc taps > 400ms apart (450ms) do NOT trigger kill switch
        self.assertFalse(mon.register_escape_press(value=1, key=KEY_ESC_CODE, ts=10.0)["triggered"])
        self.assertFalse(mon.register_escape_press(value=1, key=KEY_ESC_CODE, ts=10.45)["triggered"])
        self.assertEqual(len(posts), 0)

        # 3. Second tap within 400ms (10.45 -> 10.75 = 300ms) triggers stop-all + clears queued HID actions
        mon.set_agent_executing(True)
        res = mon.register_escape_press(value=1, key=KEY_ESC_CODE, ts=10.75)
        self.assertTrue(res["triggered"])
        self.assertEqual(res["source"], "double_esc")
        self.assertFalse(mon.hid_control_active)
        self.assertEqual(len(cleared_calls), 1)
        self.assertTrue(any(u.endswith("/v1/voice/stop-all") for u, _ in posts))
        self.assertTrue(any(u.endswith("/v1/stop") for u, _ in posts))

        # 4. Physical mouse movement while idle is ignored
        posts.clear()
        idle_move = mon.register_mouse_motion(dx=120, dy=80, ts=20.0)
        self.assertFalse(idle_move["triggered"])
        self.assertEqual(idle_move["ignored"], "agent_idle")

        # 5. Small physical jitter (<= 24px or self-cancelling micro-jitter) does NOT revoke HID control
        mon.set_agent_executing(True)
        j1 = mon.register_mouse_motion(dx=8, dy=6, ts=30.0)  # 10px
        j2 = mon.register_mouse_motion(dx=-8, dy=-6, ts=30.05)  # returns net displacement to 0
        self.assertFalse(j1["triggered"])
        self.assertFalse(j2["triggered"])
        self.assertTrue(mon.hid_control_active)

        # 6. Physical mouse movement exceeding 24px threshold revokes HID control & returns cursor authority
        big = mon.register_mouse_motion(dx=20, dy=20, ts=30.1)  # ~28.28px > 24px
        self.assertTrue(big["triggered"])
        self.assertEqual(big["source"], "physical_mouse")
        self.assertEqual(big["authority"], "user")
        self.assertFalse(mon.hid_control_active)
        self.assertFalse(mon.agent_executing)
        self.assertEqual(len(cleared_calls), 2)
        self.assertTrue(any(u.endswith("/v1/voice/interrupt") for u, _ in posts))

    def test_barge_in_vad_interrupts_during_tts_or_active_task(self) -> None:
        audio_caps = detect_audio_capture_backend()
        self.assertTrue(audio_caps["ok"])

        silence = struct.pack("<320h", *([0] * 320))
        loud_speech = struct.pack("<320h", *([8000, -8000] * 160))
        self.assertEqual(compute_pcm16_rms(silence), 0.0)
        self.assertGreater(compute_pcm16_rms(loud_speech), 0.2)

        tts_stopped: List[bool] = []
        posts: List[Tuple[str, Dict[str, Any]]] = []

        class _InterruptHandler(BaseHTTPRequestHandler):
            def log_message(self, *_args: Any) -> None:
                return

            def do_POST(self) -> None:  # noqa: N802
                n = int(self.headers.get("Content-Length", "0") or 0)
                data = json.loads(self.rfile.read(n).decode("utf-8")) if n else {}
                posts.append((self.path, data))
                body = json.dumps({"ok": True}).encode("utf-8")
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

        srv = ThreadingHTTPServer(("127.0.0.1", 0), _InterruptHandler)
        th = threading.Thread(target=srv.serve_forever, daemon=True)
        th.start()
        try:
            port = srv.server_address[1]
            listener = BargeInListener(
                backend_url=f"http://127.0.0.1:{port}",
                agent_url=None,
                rms_threshold=0.05,
                consecutive_speech_frames=2,
                cooldown_s=1.0,
                on_tts_stop=lambda: tts_stopped.append(True),
            )

            # Idle: loud sound must not call /v1/voice/interrupt
            self.assertFalse(listener.process_pcm16_frame(loud_speech, ts=1.0)["triggered"])
            self.assertFalse(listener.process_pcm16_frame(loud_speech, ts=1.02)["triggered"])
            self.assertEqual(len(posts), 0)

            # During active TTS playback: 2 consecutive loud frames trigger /v1/voice/interrupt
            listener.set_tts_playing(True)
            f1 = listener.process_pcm16_frame(loud_speech, ts=2.0)
            self.assertFalse(f1["triggered"])
            f2 = listener.process_pcm16_frame(loud_speech, ts=2.02)
            self.assertTrue(f2["triggered"])
            self.assertEqual(len(tts_stopped), 1)
            self.assertEqual(len(posts), 1)
            self.assertEqual(posts[0][0], "/v1/voice/interrupt")
            self.assertTrue(posts[0][1]["duringTts"])

            # Graceful start() in headless container returns ok without crashing
            start_info = listener.start()
            self.assertTrue(start_info["ok"])
            listener.stop()
        finally:
            srv.shutdown()
            srv.server_close()

    def test_wayland_portal_token_0600_redaction_and_fallback(self) -> None:
        caps = detect_portal_capabilities()
        self.assertTrue(caps["ok"])

        px, py = scale_normalized_to_pixels(500, 500, 1920, 1080)
        self.assertEqual((px, py), (960, 540))
        cx, cy = scale_normalized_to_pixels(1000, 1000, 2560, 1440)
        self.assertEqual((cx, cy), (2559, 1439))

        with tempfile.TemporaryDirectory() as tmpdir:
            tok_path = Path(tmpdir) / "ultron" / "portal-restore.json"
            store = PortalTokenStore(tok_path)
            saved = store.save_restore_token("portal_secret_tok_987654", backend="portal-xdg")
            self.assertEqual(saved, tok_path.resolve())
            self.assertEqual(stat.S_IMODE(tok_path.stat().st_mode), 0o600)
            self.assertEqual(store.get_restore_token(), "portal_secret_tok_987654")

            redacted_json = json.dumps(store.get_redacted_status())
            self.assertNotIn("portal_secret_tok_987654", redacted_json)
            self.assertTrue(store.get_redacted_status()["has_restore_token"])

            # Without portal D-Bus, bridge falls back cleanly to ydotool
            bridge = WaylandPortalBridge(token_store=store, portal_adapter=None)
            res = bridge.start_or_restore_session()
            self.assertTrue(res["ok"])
            self.assertEqual(res["backend"], "ydotool-fallback")
            self.assertFalse(res["portal_authorized"])
            self.assertTrue(res["fallback"])

            # Clear removes file cleanly
            self.assertTrue(store.clear())
            self.assertIsNone(store.get_restore_token())

    def test_wayland_portal_routing_middle_click_and_dual_abort_revocation(self) -> None:
        class _MockPortalAdapter:
            def __init__(self) -> None:
                self.restore_tokens_seen: List[Any] = []
                self.motions: List[Tuple[str, int, float, float]] = []
                self.buttons: List[Tuple[str, int, int]] = []
                self.axes: List[Tuple[str, float, float]] = []
                self.keys: List[Tuple[str, int, int]] = []
                self.closed_handles: List[str] = []
                self.counter = 0

            def start_xdg_portal(self, *, restore_token: str | None = None) -> Dict[str, Any]:
                self.restore_tokens_seen.append(restore_token)
                self.counter += 1
                return {
                    "backend": "portal-xdg",
                    "session_handle": f"/org/freedesktop/portal/desktop/session/test_{self.counter}",
                    "stream_node_id": 42,
                    "restore_token": "rt-phase5-secret-never-log",
                }

            def notify_pointer_motion_abs(self, session_handle: str, stream_id: int, x: float, y: float) -> None:
                self.motions.append((session_handle, stream_id, x, y))

            def notify_pointer_button(self, session_handle: str, button_code: int, state: int) -> None:
                self.buttons.append((session_handle, button_code, state))

            def notify_pointer_axis(self, session_handle: str, dx: float, dy: float) -> None:
                self.axes.append((session_handle, dx, dy))

            def notify_keyboard_keycode(self, session_handle: str, keycode: int, state: int) -> None:
                self.keys.append((session_handle, keycode, state))

            def close_session(self, session_handle: str) -> None:
                self.closed_handles.append(session_handle)

        adapter = _MockPortalAdapter()
        with tempfile.TemporaryDirectory() as tmpdir:
            tok_path = Path(tmpdir) / "portal-restore.json"
            state = AgentState(token="test-phase5-agent-token-123456")
            state.portal_bridge = WaylandPortalBridge(
                token_store=PortalTokenStore(tok_path),
                portal_adapter=adapter,
                on_revoke_fallback=state._revoke_hid_fallback,
            )
            srv = ThreadingHTTPServer(("127.0.0.1", 0), make_handler(state))
            th = threading.Thread(target=srv.serve_forever, daemon=True)
            th.start()
            port = srv.server_address[1]
            base = f"http://127.0.0.1:{port}"

            def _call(path: str, method: str = "GET", body: Dict[str, Any] | None = None) -> Tuple[int, Dict[str, Any]]:
                data = json.dumps(body).encode("utf-8") if body is not None else None
                headers = {"Authorization": "Bearer test-phase5-agent-token-123456"}
                if data is not None:
                    headers["Content-Type"] = "application/json"
                req = Request(f"{base}{path}", data=data, headers=headers, method=method)
                with urlopen(req, timeout=3.0) as resp:
                    return resp.status, json.loads(resp.read().decode("utf-8"))

            try:
                # 1. Start portal session and verify 0600 restore token & redacted status
                st, sess = _call("/v1/portal/session", "POST", {})
                self.assertEqual(st, 200)
                self.assertTrue(sess["portal_authorized"])
                self.assertEqual(sess["backend"], "portal-xdg")
                self.assertEqual(stat.S_IMODE(tok_path.stat().st_mode), 0o600)

                _, pstatus = _call("/v1/portal/status")
                self.assertNotIn("rt-phase5-secret-never-log", json.dumps(pstatus))

                # 2. Normalized pointer move + middle click + drag + scroll + shortcut route over portal
                c_move, r_move = _call("/v1/execute", "POST", {"tool": "move_mouse", "args": {"x": 500, "y": 500, "normalized": True}})
                self.assertEqual(c_move, 200)
                self.assertEqual(r_move["backend"], "portal-xdg")

                c_mid, r_mid = _call("/v1/execute", "POST", {"tool": "click_element", "args": {"x": 200, "y": 300, "button": "middle"}})
                self.assertEqual(c_mid, 200)
                self.assertEqual(r_mid["button"], "middle")
                self.assertIn((sess_handle := state.portal_bridge.session_handle, BTN_MIDDLE, 1), adapter.buttons)  # type: ignore[arg-type]
                self.assertIn((sess_handle, BTN_MIDDLE, 0), adapter.buttons)

                c_drag, r_drag = _call("/v1/execute", "POST", {"tool": "drag_and_drop", "args": {"from_x": 100, "from_y": 100, "to_x": 400, "to_y": 400}})
                self.assertEqual(c_drag, 200)
                self.assertEqual(r_drag["backend"], "portal-xdg")
                self.assertIn((sess_handle, BTN_LEFT, 1), adapter.buttons)

                c_scroll, r_scroll = _call("/v1/execute", "POST", {"tool": "scroll_screen", "args": {"direction": "down", "amount": 2}})
                self.assertEqual(c_scroll, 200)
                self.assertEqual(r_scroll["backend"], "portal-xdg")
                self.assertEqual(adapter.axes[-1], (sess_handle, 0.0, 2.0))

                c_key, r_key = _call("/v1/execute", "POST", {"tool": "press_key", "args": {"keys": ["Ctrl", "c"]}})
                self.assertEqual(c_key, 200)
                self.assertEqual(r_key["backend"], "portal-xdg")
                self.assertIn((sess_handle, 29, 1), adapter.keys)

                # 3. HardwareOverrideMonitor double-tap Esc revokes BOTH portal session AND local agent HID state
                backend_calls: List[Tuple[str, Dict[str, Any]]] = []

                def _dual_post(url: str, payload: Dict[str, Any], token: str) -> Tuple[bool, int | None, str | None]:
                    if url.startswith(base):
                        req = Request(
                            url,
                            data=json.dumps(payload).encode("utf-8"),
                            headers={"Authorization": f"Bearer {token}", "Content-Type": "application/json"},
                            method="POST",
                        )
                        with urlopen(req, timeout=2.0) as resp:
                            return True, resp.status, None
                    backend_calls.append((url, payload))
                    return True, 200, None

                with state.lock:
                    state._queued_hid_actions.append("ydotool-pending-1")

                mon = HardwareOverrideMonitor(
                    backend_url="http://127.0.0.1:3000",
                    agent_url=base,
                    agent_token="test-phase5-agent-token-123456",
                    escape_window_ms=400.0,
                    mouse_jitter_threshold_px=24.0,
                    post_fn=_dual_post,
                    portal_revoke_fn=lambda rsn: state.portal_bridge.revoke_session(rsn),
                )
                mon.set_agent_executing(True)
                self.assertFalse(mon.register_escape_press(value=1, key=KEY_ESC_CODE, ts=1.0)["triggered"])
                esc2 = mon.register_escape_press(value=1, key=KEY_ESC_CODE, ts=1.25)
                self.assertTrue(esc2["triggered"])
                self.assertFalse(state.portal_bridge.is_portal_input_ready())
                self.assertIn(sess_handle, adapter.closed_handles)
                self.assertEqual(len(state._queued_hid_actions), 0)
                self.assertTrue(any(u.endswith("/v1/voice/stop-all") for u, _ in backend_calls))

                # 4. Re-restore portal session using saved 0600 token, then trigger physical mouse override
                st2, sess2 = _call("/v1/portal/session", "POST", {})
                self.assertEqual(st2, 200)
                self.assertTrue(sess2["portal_authorized"])
                self.assertEqual(adapter.restore_tokens_seen[-1], "rt-phase5-secret-never-log")
                sess_handle_2 = state.portal_bridge.session_handle
                with state.lock:
                    state._queued_hid_actions.append("ydotool-pending-2")

                mon.set_agent_executing(True)
                mouse_abort = mon.register_mouse_motion(dx=30, dy=0, ts=5.0)
                self.assertTrue(mouse_abort["triggered"])
                self.assertFalse(state.portal_bridge.is_portal_input_ready())
                self.assertIn(sess_handle_2, adapter.closed_handles)
                self.assertEqual(len(state._queued_hid_actions), 0)
                _, health = _call("/v1/health")
                self.assertTrue(health["portal"]["revoked"])
            finally:
                srv.shutdown()
                srv.server_close()

    def test_lock_screen_pauses_hid_and_unlock_restores_or_requires_reauth(self) -> None:
        class _FlakyPortalAdapter:
            def __init__(self) -> None:
                self.counter = 0
                self.fail_next_restore = False
                self.motions: List[Tuple[str, int, float, float]] = []

            def start_xdg_portal(self, *, restore_token: str | None = None) -> Dict[str, Any]:
                if self.fail_next_restore:
                    raise RuntimeError("Portal restore token expired")
                self.counter += 1
                return {
                    "backend": "portal-xdg",
                    "session_handle": f"/org/freedesktop/portal/desktop/session/locktest_{self.counter}",
                    "stream_node_id": 7,
                    "restore_token": "tok-lock-resilience-secret",
                }

            def start_mutter_session(self) -> Dict[str, Any]:
                raise RuntimeError("Mutter unavailable")

            def notify_pointer_motion_abs(self, session_handle: str, stream_id: int, x: float, y: float) -> None:
                self.motions.append((session_handle, stream_id, x, y))

            def close_session(self, _session_handle: str) -> None:
                pass

        class _FakeScreenSaver:
            def __init__(self) -> None:
                self.locked = False
                self.cb: Any = None

            def get_active(self) -> bool:
                return self.locked

            def subscribe(self, cb: Any) -> None:
                self.cb = cb

            def emit(self, locked: bool) -> None:
                self.locked = locked
                if self.cb:
                    self.cb(locked)

        with tempfile.TemporaryDirectory() as tmpdir:
            tok_path = Path(tmpdir) / "portal-restore.json"
            adapter = _FlakyPortalAdapter()
            ss = _FakeScreenSaver()
            bridge = WaylandPortalBridge(
                token_store=PortalTokenStore(tok_path),
                portal_adapter=adapter,
                screensaver_adapter=ss,
            )
            watch_res = bridge.start_lock_watcher()
            self.assertTrue(watch_res["watching"])

            # Start active session
            start_res = bridge.start_or_restore_session()
            self.assertTrue(start_res["portal_authorized"])
            self.assertEqual(bridge.get_status()["portal_state"], "active")
            self.assertFalse(bridge.get_status()["session_locked"])
            self.assertTrue(bridge.is_portal_input_ready())

            # 1. ActiveChanged(True): pauses portal HID input cleanly
            ss.emit(True)
            locked_status = bridge.get_status()
            self.assertTrue(locked_status["session_locked"])
            self.assertEqual(locked_status["portal_state"], "paused_locked")
            self.assertFalse(bridge.is_portal_input_ready())
            self.assertIsNone(bridge.dispatch_pointer_move(px=100, py=100))
            self.assertEqual(len(adapter.motions), 0)

            # 2. ActiveChanged(False) with valid restore token -> active again
            ss.emit(False)
            unlocked_status = bridge.get_status()
            self.assertFalse(unlocked_status["session_locked"])
            self.assertEqual(unlocked_status["portal_state"], "active")
            self.assertTrue(bridge.is_portal_input_ready())
            self.assertIsNotNone(bridge.dispatch_pointer_move(px=100, py=100))
            self.assertEqual(len(adapter.motions), 1)
            self.assertNotIn("tok-lock-resilience-secret", json.dumps(unlocked_status))

            # 3. Lock again, then unlock when restore fails -> reauth_required (no hang)
            ss.emit(True)
            self.assertEqual(bridge.get_status()["portal_state"], "paused_locked")
            adapter.fail_next_restore = True
            ss.emit(False)
            reauth_status = bridge.get_status()
            self.assertFalse(reauth_status["session_locked"])
            self.assertEqual(reauth_status["portal_state"], "reauth_required")
            self.assertFalse(bridge.is_portal_input_ready())

            # 4. /v1/portal/status exposes session_locked and portal_state
            state = AgentState(token="test-lock-status-token-12345")
            state.portal_bridge = bridge
            srv = ThreadingHTTPServer(("127.0.0.1", 0), make_handler(state))
            th = threading.Thread(target=srv.serve_forever, daemon=True)
            th.start()
            try:
                port = srv.server_address[1]
                req = Request(
                    f"http://127.0.0.1:{port}/v1/portal/status",
                    headers={"Authorization": "Bearer test-lock-status-token-12345"},
                )
                with urlopen(req, timeout=3.0) as resp:
                    payload = json.loads(resp.read().decode("utf-8"))
                self.assertIn("session_locked", payload["bridge"])
                self.assertIn("portal_state", payload["bridge"])
                self.assertEqual(payload["bridge"]["portal_state"], "reauth_required")
                self.assertFalse(payload["bridge"]["session_locked"])
            finally:
                srv.shutdown()
                srv.server_close()


if __name__ == "__main__":
    unittest.main()
