#!/usr/bin/env python3
"""Automated unit & HTTP integration tests for Ultron Local Linux Desktop Agent."""

from __future__ import annotations

import json
import math
import os
import socket
import tempfile
import threading
import time
import unittest
from http.server import ThreadingHTTPServer
from pathlib import Path
from unittest import mock
from urllib.error import HTTPError
from urllib.request import Request, urlopen

from ultron_linux_agent import (
    AgentState,
    is_allowed_origin,
    load_or_create_pairing_token,
    make_handler,
    redact_secrets,
    resolve_confined_home_path,
    save_pairing_config,
)


class TestUltronLinuxAgent(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp_home = tempfile.TemporaryDirectory()
        self.home_path = Path(self.tmp_home.name).resolve()
        (self.home_path / "Documents").mkdir(parents=True, exist_ok=True)
        (self.home_path / "Documents" / "notes.txt").write_text("Ultron local notes", encoding="utf-8")

        self.tmp_backlight = tempfile.TemporaryDirectory()
        self.backlight_path = Path(self.tmp_backlight.name).resolve()

        self.token = "test-ultron-pairing-token-123456"
        self.state = AgentState(
            token=self.token,
            home_dir=self.home_path,
            backlight_dir=self.backlight_path,
        )
        self.server = ThreadingHTTPServer(("127.0.0.1", 0), make_handler(self.state))
        self.port = self.server.server_address[1]
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()

    def tearDown(self) -> None:
        self.server.shutdown()
        self.server.server_close()
        self.tmp_home.cleanup()
        self.tmp_backlight.cleanup()

    def _create_sysfs_backlight(
        self,
        name: str = "intel_backlight",
        brightness: int = 500,
        max_brightness: int = 1000,
        actual_brightness: int | None = None,
    ) -> Path:
        dev = self.backlight_path / name
        dev.mkdir(parents=True, exist_ok=True)
        (dev / "brightness").write_text(f"{brightness}\n", encoding="utf-8")
        (dev / "max_brightness").write_text(f"{max_brightness}\n", encoding="utf-8")
        if actual_brightness is not None:
            (dev / "actual_brightness").write_text(f"{actual_brightness}\n", encoding="utf-8")
        return dev

    def _request(self, path: str, method: str = "GET", body: dict | None = None, token: str | None = None, origin: str | None = None):
        headers: dict[str, str] = {}
        if token is not None:
            headers["Authorization"] = f"Bearer {token}"
        if origin is not None:
            headers["Origin"] = origin
        data = None
        if body is not None:
            headers["Content-Type"] = "application/json"
            data = json.dumps(body).encode("utf-8")
        req = Request(f"http://127.0.0.1:{self.port}{path}", data=data, headers=headers, method=method)
        try:
            with urlopen(req, timeout=4) as resp:
                return resp.status, json.loads(resp.read().decode("utf-8"))
        except HTTPError as err:
            return err.code, json.loads(err.read().decode("utf-8"))

    def test_requires_valid_bearer_token(self) -> None:
        code, data = self._request("/v1/health")
        self.assertEqual(code, 401)
        self.assertFalse(data["ok"])

        code_bad, _ = self._request("/v1/health", token="wrong-token")
        self.assertEqual(code_bad, 401)

        code_ok, ok_data = self._request("/v1/health", token=self.token)
        self.assertEqual(code_ok, 200)
        self.assertTrue(ok_data["ok"])

    def test_origin_allowlist_blocks_untrusted_sites(self) -> None:
        self.assertTrue(is_allowed_origin("http://localhost:3000"))
        self.assertTrue(is_allowed_origin("http://127.0.0.1:3000"))
        self.assertTrue(is_allowed_origin("https://example-preview.run.app"))
        self.assertFalse(is_allowed_origin("https://evil.example.com"))

        code, data = self._request("/v1/health", token=self.token, origin="https://evil.example.com")
        self.assertEqual(code, 403)
        self.assertFalse(data["ok"])

    def test_blocks_non_allowlisted_and_shell_injection_tools(self) -> None:
        code, data = self._request(
            "/v1/execute",
            method="POST",
            body={"tool": "run_shell", "args": {"cmd": "rm -rf /"}},
            token=self.token,
        )
        self.assertEqual(code, 400)
        self.assertIn("allowlist", data["error"].lower())

        code2, data2 = self._request(
            "/v1/execute",
            method="POST",
            body={"tool": "launch_app", "args": {"app": "firefox; cat /etc/passwd"}},
            token=self.token,
        )
        self.assertEqual(code2, 400)
        self.assertFalse(data2["ok"])

    def test_home_path_confinement_blocks_traversal(self) -> None:
        safe = resolve_confined_home_path("Documents/notes.txt", self.home_path)
        self.assertEqual(safe, self.home_path / "Documents" / "notes.txt")

        with self.assertRaises(ValueError):
            resolve_confined_home_path("/etc/passwd", self.home_path)
        with self.assertRaises(ValueError):
            resolve_confined_home_path("../../etc/shadow", self.home_path)
        with self.assertRaises(ValueError):
            resolve_confined_home_path(str(self.home_path), self.home_path)

    def test_find_recent_documents_returns_home_docs(self) -> None:
        code, data = self._request(
            "/v1/execute",
            method="POST",
            body={"tool": "find_recent_documents", "args": {"query": "notes", "limit": 5}},
            token=self.token,
        )
        self.assertEqual(code, 200)
        self.assertTrue(data["ok"])
        self.assertEqual(len(data["documents"]), 1)
        self.assertTrue(data["documents"][0]["path"].endswith("notes.txt"))

    def test_stop_increments_generation(self) -> None:
        before = self.state.cancel_generation
        code, data = self._request(
            "/v1/stop",
            method="POST",
            body={"reason": "Emergency test stop"},
            token=self.token,
        )
        self.assertEqual(code, 200)
        self.assertTrue(data["ok"])
        self.assertEqual(data["generation"], before + 1)

    def test_capabilities_endpoint_and_secret_redaction(self) -> None:
        code, data = self._request("/v1/capabilities", token=self.token)
        self.assertEqual(code, 200)
        self.assertIn("tools_installed", data)
        self.assertIn("allowlisted_operations", data)
        for required_tool in (
            "get_desktop_status",
            "capture_screen",
            "inspect_accessibility_tree",
            "find_visible_element",
            "open_application",
            "open_document",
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
            "get_brightness",
            "lock_screen",
            "cancel_current_action",
        ):
            self.assertIn(required_tool, data["allowlisted_operations"])

        redacted = redact_secrets("Authorization: Bearer supersecret123 AIzaSyD1234567890123456789012")
        self.assertNotIn("supersecret123", redacted)
        self.assertNotIn("AIzaSyD1234567890123456789012", redacted)

    def test_phase2_get_desktop_status_and_cancel_current_action(self) -> None:
        code, data = self._request(
            "/v1/execute",
            method="POST",
            body={"tool": "get_desktop_status", "args": {}},
            token=self.token,
        )
        self.assertEqual(code, 200)
        self.assertTrue(data["ok"])
        self.assertIn("desktop_session", data)
        self.assertIn("capabilities", data)
        self.assertIn("tools_installed", data["capabilities"])

        before = self.state.cancel_generation
        code_cancel, cancel_data = self._request(
            "/v1/execute",
            method="POST",
            body={"tool": "cancel_current_action", "args": {"reason": "User test cancel"}},
            token=self.token,
        )
        self.assertEqual(code_cancel, 200)
        self.assertTrue(cancel_data["ok"])
        self.assertEqual(cancel_data["generation"], before + 1)

    def test_phase2_find_visible_element_and_strict_input_validation(self) -> None:
        # Empty query rejected
        code_empty, _ = self._request(
            "/v1/execute",
            method="POST",
            body={"tool": "find_visible_element", "args": {"query": ""}},
            token=self.token,
        )
        self.assertEqual(code_empty, 400)

        # Valid query returns structured target payload even without live AT-SPI desktop
        code_find, find_data = self._request(
            "/v1/execute",
            method="POST",
            body={"tool": "find_visible_element", "args": {"query": "Save button", "intendedAction": "click"}},
            token=self.token,
        )
        self.assertEqual(code_find, 200)
        self.assertTrue(find_data["ok"])
        self.assertIn("tier", find_data)
        self.assertIn("confidence", find_data)
        self.assertTrue(find_data["needsClarification"])

        # Invalid scroll direction rejected
        code_scroll, scroll_data = self._request(
            "/v1/execute",
            method="POST",
            body={"tool": "scroll_screen", "args": {"direction": "diagonal", "amount": 3}},
            token=self.token,
        )
        self.assertEqual(code_scroll, 400)
        self.assertFalse(scroll_data["ok"])

        # Shell metacharacters in press_key rejected
        code_key, key_data = self._request(
            "/v1/execute",
            method="POST",
            body={"tool": "press_key", "args": {"keys": ["Ctrl; rm -rf /"]}},
            token=self.token,
        )
        self.assertEqual(code_key, 400)
        self.assertFalse(key_data["ok"])

        # Invalid negative coordinates in click_element rejected
        code_click, click_data = self._request(
            "/v1/execute",
            method="POST",
            body={"tool": "click_element", "args": {"x": -10, "y": 50}},
            token=self.token,
        )
        self.assertEqual(code_click, 400)
        self.assertFalse(click_data["ok"])

    def test_brightness_relative_increase_and_decrease_verified(self) -> None:
        dev = self._create_sysfs_backlight("intel_backlight", brightness=500, max_brightness=1000)

        code_inc, inc = self._request(
            "/v1/execute",
            method="POST",
            body={"tool": "set_brightness_relative", "args": {"direction": "increase", "amount": 10}},
            token=self.token,
        )
        self.assertEqual(code_inc, 200)
        self.assertTrue(inc["ok"])
        self.assertTrue(inc["verified"])
        self.assertEqual(inc["status"], "completed")
        self.assertEqual(inc["before_percent"], 50)
        self.assertEqual(inc["after_percent"], 60)
        self.assertEqual(inc["delta_percent"], 10)
        self.assertEqual(int((dev / "brightness").read_text(encoding="utf-8").strip()), 600)

        code_dec, dec = self._request(
            "/v1/execute",
            method="POST",
            body={"tool": "set_brightness_relative", "args": {"direction": "decrease", "amount": 15}},
            token=self.token,
        )
        self.assertEqual(code_dec, 200)
        self.assertTrue(dec["ok"])
        self.assertTrue(dec["verified"])
        self.assertEqual(dec["before_percent"], 60)
        self.assertEqual(dec["after_percent"], 45)
        self.assertEqual(int((dev / "brightness").read_text(encoding="utf-8").strip()), 450)

    def test_brightness_absolute_read_and_invalid_values(self) -> None:
        dev = self._create_sysfs_backlight("amdgpu_bl0", brightness=300, max_brightness=1000)

        code_set, set_res = self._request(
            "/v1/execute",
            method="POST",
            body={"tool": "set_brightness", "args": {"level": 75}},
            token=self.token,
        )
        self.assertEqual(code_set, 200)
        self.assertTrue(set_res["ok"])
        self.assertTrue(set_res["verified"])
        self.assertEqual(set_res["after_percent"], 75)
        self.assertEqual(int((dev / "brightness").read_text(encoding="utf-8").strip()), 750)

        code_get, get_res = self._request(
            "/v1/execute",
            method="POST",
            body={"tool": "get_brightness", "args": {}},
            token=self.token,
        )
        self.assertEqual(code_get, 200)
        self.assertTrue(get_res["ok"])
        self.assertEqual(get_res["percent"], 75)

        for bad_tool, bad_args in [
            ("set_brightness", {"level": 0}),
            ("set_brightness", {"level": 105}),
            ("set_brightness", {"level": -5}),
            ("set_brightness_relative", {"direction": "increase", "amount": 0}),
            ("set_brightness_relative", {"direction": "increase", "amount": 101}),
            ("set_brightness_relative", {"direction": "sideways", "amount": 10}),
        ]:
            code_bad, bad = self._request(
                "/v1/execute",
                method="POST",
                body={"tool": bad_tool, "args": bad_args},
                token=self.token,
            )
            self.assertEqual(code_bad, 400, f"Expected 400 for {bad_tool} {bad_args}")
            self.assertFalse(bad["ok"])

    def test_brightness_missing_device_reports_device_missing(self) -> None:
        # backlight_path is empty and container has no brightnessctl/gdbus
        with mock.patch("ultron_linux_agent.shutil.which", return_value=None):
            code, data = self._request(
                "/v1/execute",
                method="POST",
                body={"tool": "set_brightness_relative", "args": {"direction": "increase", "amount": 10}},
                token=self.token,
            )
        self.assertEqual(code, 200)
        self.assertFalse(data["ok"])
        self.assertFalse(data["verified"])
        self.assertEqual(data["status"], "device_missing")

    def test_brightness_permission_denied_reports_permission_required(self) -> None:
        dev = self._create_sysfs_backlight("intel_backlight", brightness=500, max_brightness=1000)
        br_file = dev / "brightness"

        if os.geteuid() != 0:
            br_file.chmod(0o444)
            try:
                with mock.patch("ultron_linux_agent.shutil.which", return_value=None):
                    code, data = self._request(
                        "/v1/execute",
                        method="POST",
                        body={"tool": "set_brightness_relative", "args": {"direction": "increase", "amount": 10}},
                        token=self.token,
                    )
            finally:
                br_file.chmod(0o644)
        else:
            # Root ignores POSIX 0444 mode bits; raise PermissionError on sysfs write_text
            orig_write = Path.write_text

            def deny_brightness_write(path_self: Path, *args, **kwargs):
                if path_self.resolve() == br_file.resolve():
                    raise PermissionError(13, "Permission denied", str(path_self))
                return orig_write(path_self, *args, **kwargs)

            with mock.patch("ultron_linux_agent.shutil.which", return_value=None), mock.patch.object(
                Path, "write_text", new=deny_brightness_write
            ):
                code, data = self._request(
                    "/v1/execute",
                    method="POST",
                    body={"tool": "set_brightness_relative", "args": {"direction": "increase", "amount": 10}},
                    token=self.token,
                )

        self.assertEqual(code, 200)
        self.assertFalse(data["ok"])
        self.assertFalse(data["verified"])
        self.assertEqual(data["status"], "permission_required")
        self.assertIn("video", data["error"].lower())

    def test_brightness_verification_failure_when_hardware_does_not_update(self) -> None:
        # actual_brightness stays frozen at 500 even after writing 600 to brightness
        self._create_sysfs_backlight(
            "intel_backlight",
            brightness=500,
            max_brightness=1000,
            actual_brightness=500,
        )
        with mock.patch("ultron_linux_agent.shutil.which", return_value=None):
            code, data = self._request(
                "/v1/execute",
                method="POST",
                body={"tool": "set_brightness_relative", "args": {"direction": "increase", "amount": 10}},
                token=self.token,
            )
        self.assertEqual(code, 200)
        self.assertFalse(data["ok"])
        self.assertFalse(data["verified"])
        self.assertEqual(data["status"], "verification_failed")
        self.assertEqual(data["before_percent"], 50)
        self.assertEqual(data["target_percent"], 60)
        self.assertEqual(data["after_percent"], 50)

    def _setup_fake_ydotool(self) -> tuple[tempfile.TemporaryDirectory, Path, Path, Path]:
        tmp_bin = tempfile.TemporaryDirectory()
        bin_dir = Path(tmp_bin.name)
        log_file = bin_dir / "ydotool.jsonl"
        fake_sock = bin_dir / ".ydotool_socket"
        uds = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        uds.bind(str(fake_sock))
        uds.listen(1)
        self.addCleanup(uds.close)
        fake_sock.chmod(0o600)
        script = bin_dir / "ydotool"
        script.write_text(
            "#!/usr/bin/env python3\n"
            "import json, os, sys, time\n"
            "args = sys.argv[1:]\n"
            "log_path = os.environ.get('FAKE_YDOTOOL_LOG', '')\n"
            "if log_path:\n"
            "    with open(log_path, 'a', encoding='utf-8') as f:\n"
            "        f.write(json.dumps({'argv': args, 'socket': os.environ.get('YDOTOOL_SOCKET', '')}) + '\\n')\n"
            "is_release = (len(args) >= 2 and args[0] == 'key' and all(a.endswith(':0') for a in args[1:])) or (len(args) == 2 and args[0] == 'click' and args[1] in ('0x80', '0x81', '0x82'))\n"
            "sleep_s = float(os.environ.get('FAKE_YDOTOOL_SLEEP', '0') or '0')\n"
            "if sleep_s > 0 and not is_release:\n"
            "    time.sleep(sleep_s)\n"
            "exit_code = int(os.environ.get('FAKE_YDOTOOL_EXIT', '0') or '0')\n"
            "if exit_code != 0 and not is_release:\n"
            "    sys.stderr.write('simulated ydotool failure\\n')\n"
            "    sys.exit(exit_code)\n"
            "sys.exit(0)\n",
            encoding="utf-8",
        )
        script.chmod(0o755)
        self.state.ydotool_socket = str(fake_sock)
        return tmp_bin, bin_dir, log_file, fake_sock

    def _read_fake_log(self, log_file: Path) -> list[dict]:
        if not log_file.exists():
            return []
        return [json.loads(line) for line in log_file.read_text(encoding="utf-8").splitlines() if line.strip()]

    def test_wayland_mouse_move_explicit_and_center(self) -> None:
        tmp_bin, bin_dir, log_file, fake_sock = self._setup_fake_ydotool()
        try:
            env_patch = {
                "PATH": f"{bin_dir}:{os.environ.get('PATH', '')}",
                "XDG_SESSION_TYPE": "wayland",
                "FAKE_YDOTOOL_LOG": str(log_file),
            }
            with mock.patch.dict(os.environ, env_patch, clear=False), mock.patch.object(
                self.state, "_get_screen_center", return_value=(960, 540, "1920x1080")
            ):
                code, data = self._request(
                    "/v1/execute",
                    method="POST",
                    body={"tool": "move_mouse", "args": {"x": 420, "y": 310}},
                    token=self.token,
                )
                self.assertEqual(code, 200)
                self.assertTrue(data["ok"])
                self.assertTrue(data["verified"])

                code_c, data_c = self._request(
                    "/v1/execute",
                    method="POST",
                    body={"tool": "move_mouse", "args": {"position": "center"}},
                    token=self.token,
                )
                self.assertEqual(code_c, 200)
                self.assertTrue(data_c["ok"])
                self.assertTrue(data_c["verified"])

                caps_code, caps = self._request("/v1/capabilities", token=self.token)
                self.assertEqual(caps_code, 200)
                self.assertTrue(caps["ydotool_socket_ready"])
                self.assertEqual(caps["ydotool_socket"], str(fake_sock))
                self.assertIn("move_mouse", caps["allowlisted_operations"])

            entries = self._read_fake_log(log_file)
            self.assertEqual(len(entries), 2)
            self.assertEqual(entries[0]["argv"], ["mousemove", "--absolute", "-x", "420", "-y", "310"])
            self.assertEqual(entries[0]["socket"], str(fake_sock))
            self.assertEqual(entries[1]["argv"], ["mousemove", "--absolute", "-x", "960", "-y", "540"])
            self.assertEqual(entries[1]["socket"], str(fake_sock))
        finally:
            tmp_bin.cleanup()

    def test_wayland_click_double_click_and_right_click(self) -> None:
        tmp_bin, bin_dir, log_file, fake_sock = self._setup_fake_ydotool()
        try:
            env_patch = {
                "PATH": f"{bin_dir}:{os.environ.get('PATH', '')}",
                "XDG_SESSION_TYPE": "wayland",
                "FAKE_YDOTOOL_LOG": str(log_file),
            }
            with mock.patch.dict(os.environ, env_patch, clear=False):
                # Left click at current pointer (no mousemove needed)
                c1, d1 = self._request(
                    "/v1/execute",
                    method="POST",
                    body={"tool": "click_element", "args": {"atCurrentPointer": True}},
                    token=self.token,
                )
                self.assertEqual(c1, 200)
                self.assertTrue(d1["ok"])
                self.assertTrue(d1["verified"])

                # Double click at coordinates
                c2, d2 = self._request(
                    "/v1/execute",
                    method="POST",
                    body={"tool": "double_click_element", "args": {"x": 300, "y": 200}},
                    token=self.token,
                )
                self.assertEqual(c2, 200)
                self.assertTrue(d2["ok"])

                # Right click at coordinates
                c3, d3 = self._request(
                    "/v1/execute",
                    method="POST",
                    body={"tool": "right_click_element", "args": {"x": 150, "y": 250}},
                    token=self.token,
                )
                self.assertEqual(c3, 200)
                self.assertTrue(d3["ok"])

            entries = self._read_fake_log(log_file)
            argvs = [e["argv"] for e in entries]
            self.assertIn(["click", "0xC0"], argvs)
            self.assertIn(["mousemove", "--absolute", "-x", "300", "-y", "200"], argvs)
            self.assertIn(["click", "--repeat", "2", "0xC0"], argvs)
            self.assertIn(["mousemove", "--absolute", "-x", "150", "-y", "250"], argvs)
            self.assertIn(["click", "0xC1"], argvs)
            for entry in entries:
                self.assertEqual(entry["socket"], str(fake_sock))
        finally:
            tmp_bin.cleanup()

    def test_wayland_type_text_press_key_and_scroll_screen(self) -> None:
        tmp_bin, bin_dir, log_file, fake_sock = self._setup_fake_ydotool()
        try:
            env_patch = {
                "PATH": f"{bin_dir}:{os.environ.get('PATH', '')}",
                "XDG_SESSION_TYPE": "wayland",
                "FAKE_YDOTOOL_LOG": str(log_file),
            }
            with mock.patch.dict(os.environ, env_patch, clear=False):
                c_type, d_type = self._request(
                    "/v1/execute",
                    method="POST",
                    body={"tool": "type_text", "args": {"text": "ULTRON REAL DESKTOP TEST"}},
                    token=self.token,
                )
                self.assertEqual(c_type, 200)
                self.assertTrue(d_type["ok"])
                self.assertTrue(d_type["verified"])

                c_key, d_key = self._request(
                    "/v1/execute",
                    method="POST",
                    body={"tool": "press_key", "args": {"keys": ["Ctrl", "l"]}},
                    token=self.token,
                )
                self.assertEqual(c_key, 200)
                self.assertTrue(d_key["ok"])

                c_ent, d_ent = self._request(
                    "/v1/execute",
                    method="POST",
                    body={"tool": "press_key", "args": {"keys": ["Return"]}},
                    token=self.token,
                )
                self.assertEqual(c_ent, 200)
                self.assertTrue(d_ent["ok"])

                c_sd, d_sd = self._request(
                    "/v1/execute",
                    method="POST",
                    body={"tool": "scroll_screen", "args": {"direction": "down", "amount": 3}},
                    token=self.token,
                )
                self.assertEqual(c_sd, 200)
                self.assertTrue(d_sd["ok"])

                c_sr, d_sr = self._request(
                    "/v1/execute",
                    method="POST",
                    body={"tool": "scroll_screen", "args": {"direction": "right", "amount": 2}},
                    token=self.token,
                )
                self.assertEqual(c_sr, 200)
                self.assertTrue(d_sr["ok"])

            entries = self._read_fake_log(log_file)
            argvs = [e["argv"] for e in entries]
            self.assertIn(["type", "--key-delay", "12", "--", "ULTRON REAL DESKTOP TEST"], argvs)
            self.assertIn(["key", "29:1", "38:1", "38:0", "29:0"], argvs)
            self.assertIn(["key", "28:1", "28:0"], argvs)
            self.assertIn(["mousemove", "--wheel", "-x", "0", "-y", "-3"], argvs)
            self.assertIn(["mousemove", "--wheel", "-x", "2", "-y", "0"], argvs)
            for entry in entries:
                self.assertEqual(entry["socket"], str(fake_sock))
        finally:
            tmp_bin.cleanup()

    def test_mouse_and_keyboard_validation_rejects_invalid_args(self) -> None:
        bad_cases = [
            ("move_mouse", {}),
            ("move_mouse", {"x": -1, "y": 50}),
            ("move_mouse", {"x": 10001, "y": 50}),
            ("move_mouse", {"x": True, "y": 50}),
            ("click_element", {"x": 10001, "y": 10}),
            ("click_element", {}),
            ("type_text", {"text": ""}),
            ("scroll_screen", {"direction": "down", "amount": 99}),
            ("press_key", {"keys": []}),
            ("press_key", {"keys": ["Return; id"]}),
        ]
        for tool_name, args in bad_cases:
            code, data = self._request(
                "/v1/execute",
                method="POST",
                body={"tool": tool_name, "args": args},
                token=self.token,
            )
            self.assertEqual(code, 400, f"Expected 400 for {tool_name} {args}, got {code}: {data}")
            self.assertFalse(data["ok"])

    def test_ydotool_failure_reports_error_and_releases_stuck_inputs(self) -> None:
        tmp_bin, bin_dir, log_file, _ = self._setup_fake_ydotool()
        try:
            env_patch = {
                "PATH": f"{bin_dir}:{os.environ.get('PATH', '')}",
                "XDG_SESSION_TYPE": "wayland",
                "FAKE_YDOTOOL_LOG": str(log_file),
                "FAKE_YDOTOOL_EXIT": "1",
            }
            with mock.patch.dict(os.environ, env_patch, clear=False):
                code, data = self._request(
                    "/v1/execute",
                    method="POST",
                    body={"tool": "click_element", "args": {"x": 100, "y": 100}},
                    token=self.token,
                )
                self.assertEqual(code, 422)
                self.assertFalse(data["ok"])
                self.assertFalse(data.get("verified", False))

            argvs = [e["argv"] for e in self._read_fake_log(log_file)]
            self.assertIn(["key", "29:0", "42:0", "56:0", "125:0"], argvs)
            self.assertIn(["click", "0x80"], argvs)
            self.assertIn(["click", "0x81"], argvs)
            self.assertIn(["click", "0x82"], argvs)
        finally:
            tmp_bin.cleanup()

    def test_ydotool_timeout_and_stop_during_active_action_release_inputs(self) -> None:
        tmp_bin, bin_dir, log_file, _ = self._setup_fake_ydotool()
        try:
            # 1. Direct timeout check via run_cmd
            env_timeout = {
                "PATH": f"{bin_dir}:{os.environ.get('PATH', '')}",
                "XDG_SESSION_TYPE": "wayland",
                "FAKE_YDOTOOL_LOG": str(log_file),
                "FAKE_YDOTOOL_SLEEP": "3.0",
            }
            with mock.patch.dict(os.environ, env_timeout, clear=False):
                with self.assertRaises(TimeoutError):
                    self.state.run_cmd(["ydotool", "type", "--", "SLOW"], timeout=0.25, env=self.state._ydotool_env())

            # 2. Stop during an active slow HTTP execution cancels & releases held inputs
            result_holder: dict = {}

            def run_slow_click() -> None:
                c, d = self._request(
                    "/v1/execute",
                    method="POST",
                    body={"tool": "click_element", "args": {"atCurrentPointer": True}},
                    token=self.token,
                )
                result_holder["code"] = c
                result_holder["data"] = d

            with mock.patch.dict(os.environ, env_timeout, clear=False):
                worker = threading.Thread(target=run_slow_click, daemon=True)
                worker.start()
                import time
                time.sleep(0.25)
                stop_code, stop_data = self._request(
                    "/v1/stop",
                    method="POST",
                    body={"reason": "Stop during active mouse click"},
                    token=self.token,
                )
                worker.join(timeout=4.0)

            self.assertEqual(stop_code, 200)
            self.assertTrue(stop_data["ok"])
            self.assertTrue(stop_data["inputs_released"])
            self.assertIn(result_holder.get("code"), (409, 500))
            self.assertFalse(result_holder.get("data", {}).get("ok", True))

            argvs = [e["argv"] for e in self._read_fake_log(log_file)]
            self.assertIn(["key", "29:0", "42:0", "56:0", "125:0"], argvs)
            self.assertIn(["click", "0x80"], argvs)
        finally:
            tmp_bin.cleanup()

    def test_private_openultron_ydotoold_socket_default_and_inspection(self) -> None:
        with mock.patch.dict(os.environ, {"ULTRON_YDOTOOL_SOCKET": "", "YDOTOOL_SOCKET": ""}, clear=False):
            with mock.patch("ultron_linux_agent.os.path.exists", return_value=False):
                resolved = self.state._resolve_ydotool_socket()
        self.assertIn("/run/openultron-ydotoold/", resolved)
        self.assertTrue(resolved.endswith(".sock"))

        missing = self.state._inspect_ydotool_socket("/run/openultron-ydotoold/nonexistent-test.sock")
        self.assertFalse(missing["exists"])
        self.assertFalse(missing["ready"])

        # Regular file is NOT accepted as a ready Unix domain socket
        with tempfile.NamedTemporaryFile() as tmpf:
            not_sock = self.state._inspect_ydotool_socket(tmpf.name)
            self.assertTrue(not_sock["exists"])
            self.assertFalse(not_sock["is_socket"])
            self.assertFalse(not_sock["ready"])

        # Real health endpoint exposes ydotool_socket_status
        code, health = self._request("/v1/health", token=self.token)
        self.assertEqual(code, 200)
        self.assertIn("ydotool_socket", health)
        self.assertIn("ydotool_socket_status", health)

    def test_relative_mouse_movement_via_ydotool_and_bounds(self) -> None:
        tmp_bin, bin_dir, log_file, fake_sock = self._setup_fake_ydotool()
        try:
            env = {
                "PATH": f"{bin_dir}:{os.environ.get('PATH', '')}",
                "XDG_SESSION_TYPE": "wayland",
                "FAKE_YDOTOOL_LOG": str(log_file),
            }
            with mock.patch.dict(os.environ, env, clear=False):
                code, data = self._request(
                    "/v1/execute",
                    method="POST",
                    body={"tool": "move_mouse", "args": {"relative": True, "dx": 50, "dy": -30}},
                    token=self.token,
                )
            self.assertEqual(code, 200)
            self.assertTrue(data["ok"])
            self.assertTrue(data["verified"])
            self.assertTrue(data["relative"])
            self.assertEqual(data["ydotool_socket"], str(fake_sock))
            entries = self._read_fake_log(log_file)
            self.assertEqual(entries[-1]["argv"], ["mousemove", "-x", "50", "-y", "-30"])

            # Out-of-bounds relative move rejected with 400
            code_bad, bad = self._request(
                "/v1/execute",
                method="POST",
                body={"tool": "move_mouse", "args": {"relative": True, "dx": 99999, "dy": 0}},
                token=self.token,
            )
            self.assertEqual(code_bad, 400)
            self.assertFalse(bad["ok"])
        finally:
            tmp_bin.cleanup()

    def test_persistent_pairing_config_uses_mode_0600_and_reuses_token(self) -> None:
        with tempfile.TemporaryDirectory() as tmp_cfg_dir:
            cfg_path = Path(tmp_cfg_dir) / "agent-pairing.json"
            token1 = load_or_create_pairing_token(cfg_path)
            self.assertGreaterEqual(len(token1), 16)
            save_pairing_config(
                "http://127.0.0.1:47821",
                token1,
                "/run/openultron-ydotoold/1000.sock",
                cfg_path,
            )
            mode = cfg_path.stat().st_mode & 0o777
            self.assertEqual(mode, 0o600)
            token2 = load_or_create_pairing_token(cfg_path)
            self.assertEqual(token1, token2)

    def test_wayland_and_x11_window_list_and_focus_fallbacks(self) -> None:
        with mock.patch.dict(os.environ, {"XDG_SESSION_TYPE": "wayland", "WAYLAND_DISPLAY": "wayland-0"}, clear=False):
            self.assertEqual(self.state._detect_session_type(), "wayland")

            # 1. GNOME Shell Eval enabled on Wayland -> uses gnome-shell-dbus
            dbus_list_out = """(true, '[{"id":"101","title":"OpenUltron - Visual Studio Code","wm_class":"Code","focused":true}]')\n"""
            dbus_focus_out = """(true, '{"found":true,"title":"OpenUltron - Visual Studio Code","wm_class":"Code"}')\n"""

            with mock.patch("ultron_linux_agent.shutil.which", side_effect=lambda name: f"/usr/bin/{name}" if name in ("gdbus", "wmctrl") else None):
                with mock.patch.object(self.state, "run_cmd", side_effect=[(0, dbus_list_out, ""), (0, dbus_focus_out, "")]) as run_mock:
                    listed = self.state.execute_tool("list_windows", {})
                    focused = self.state.execute_tool("focus_window", {"title": "VS Code"})

            self.assertEqual(listed["backend"], "gnome-shell-dbus")
            self.assertIn("OpenUltron - Visual Studio Code [focused]", listed["windows"])
            self.assertEqual(focused["backend"], "gnome-shell-dbus")
            self.assertIn("Visual Studio Code", focused["message"])
            self.assertEqual(run_mock.call_args_list[0][0][0][0], "gdbus")

            # 2. GNOME Shell Eval restricted (false, '') -> falls back to wmctrl on XWayland
            with mock.patch("ultron_linux_agent.shutil.which", side_effect=lambda name: f"/usr/bin/{name}" if name in ("gdbus", "wmctrl") else None):
                with mock.patch.object(
                    self.state,
                    "run_cmd",
                    side_effect=[
                        (0, "(false, '')\n", ""),
                        (0, "0x01200003  0 host Google Chrome\n", ""),
                        (0, "(false, '')\n", ""),
                        (0, "", ""),
                    ],
                ):
                    wl_list = self.state.execute_tool("list_windows", {})
                    wl_focus = self.state.execute_tool("focus_window", {"title": "Chrome"})
            self.assertEqual(wl_list["backend"], "wmctrl")
            self.assertEqual(wl_focus["backend"], "wmctrl")

            # 3. GNOME Eval restricted and wmctrl unavailable -> raises honest restriction error
            with mock.patch("ultron_linux_agent.shutil.which", side_effect=lambda name: "/usr/bin/gdbus" if name == "gdbus" else None):
                with mock.patch.object(self.state, "run_cmd", return_value=(0, "(false, '')\n", "")):
                    with self.assertRaises(RuntimeError) as ctx_list:
                        self.state.execute_tool("list_windows", {})
                    self.assertIn("restricted", str(ctx_list.exception).lower())
                    with self.assertRaises(RuntimeError) as ctx_focus:
                        self.state.execute_tool("focus_window", {"title": "Chrome"})
                    self.assertIn("wayland", str(ctx_focus.exception).lower())

        # 4. X11 session uses wmctrl directly
        with mock.patch.dict(os.environ, {"XDG_SESSION_TYPE": "x11", "WAYLAND_DISPLAY": "", "DISPLAY": ":0"}, clear=False):
            self.assertEqual(self.state._detect_session_type(), "x11")
            with mock.patch("ultron_linux_agent.shutil.which", side_effect=lambda name: "/usr/bin/wmctrl" if name == "wmctrl" else None):
                with mock.patch.object(
                    self.state,
                    "run_cmd",
                    side_effect=[(0, "0x02a00001  0 host Terminal\n", ""), (0, "", "")],
                ):
                    x_list = self.state.execute_tool("list_windows", {})
                    x_focus = self.state.execute_tool("focus_window", {"title": "Terminal"})
            self.assertEqual(x_list["backend"], "wmctrl")
            self.assertEqual(x_focus["backend"], "wmctrl")

    def test_release12_wake_word_state_machine_endpoints_and_stop_reset(self) -> None:
        from wake_word import WakeWordEngine, matches_wake_phrase, strip_wake_phrase

        self.assertTrue(matches_wake_phrase("Hey Ultron, what is my CPU usage?"))
        self.assertTrue(matches_wake_phrase("Ultron open Firefox"))
        self.assertFalse(matches_wake_phrase("What is the weather today?"))
        self.assertEqual(strip_wake_phrase("Hey Ultron, what is the battery?"), "what is the battery?")

        # Endpoint 1: default 'off'
        c0, d0 = self._request("/v1/wake-word/status", token=self.token)
        self.assertEqual(c0, 200)
        self.assertEqual(d0["state"], "off")

        # Endpoint 2: enable when no python audio backend -> graceful 'unavailable' fallback
        with mock.patch("wake_word.WakeWordEngine.detect_backend", return_value="none"):
            c1, d1 = self._request(
                "/v1/wake-word/toggle",
                method="POST",
                body={"enabled": True},
                token=self.token,
            )
            self.assertEqual(c1, 200)
            self.assertEqual(d1["state"], "unavailable")
            self.assertTrue(d1["browser_fallback"])

        # Endpoint 3: trigger -> 'awake', then /v1/stop -> resets back to 'off'
        c2, d2 = self._request(
            "/v1/wake-word/trigger",
            method="POST",
            body={"phrase": "Hey Ultron", "ttl_seconds": 30},
            token=self.token,
        )
        self.assertEqual(c2, 200)
        self.assertEqual(d2["state"], "awake")

        c_stop, d_stop = self._request(
            "/v1/stop",
            method="POST",
            body={"reason": "Escx2"},
            token=self.token,
        )
        self.assertEqual(c_stop, 200)
        self.assertEqual(d_stop["wake_word"]["state"], "off")

        # Simulated available engine transitions off -> listening_wake -> awake -> off
        eng = WakeWordEngine(backend_override="openwakeword")
        self.assertEqual(eng.get_status()["state"], "off")
        self.assertEqual(eng.set_enabled(True)["state"], "listening_wake")
        self.assertEqual(eng.trigger_detected("Ultron")["state"], "awake")
        self.assertEqual(eng.reset_to_off("Escx2")["state"], "off")

    def test_release12_system_stats_volume_network_close_app_power_and_clipboard(self) -> None:
        # 1. get_system_stats reads synthetic power_supply + thermal + real cpu/ram/disk
        with tempfile.TemporaryDirectory() as ps_dir, tempfile.TemporaryDirectory() as th_dir:
            bat = Path(ps_dir) / "BAT0"
            bat.mkdir()
            (bat / "capacity").write_text("84\n", encoding="utf-8")
            (bat / "status").write_text("Discharging\n", encoding="utf-8")
            tz = Path(th_dir) / "thermal_zone0"
            tz.mkdir()
            (tz / "temp").write_text("47500\n", encoding="utf-8")
            self.state.power_supply_dir = Path(ps_dir)
            self.state.thermal_dir = Path(th_dir)

            c_stats, stats = self._request(
                "/v1/execute",
                method="POST",
                body={"tool": "get_system_stats", "args": {}},
                token=self.token,
            )
        self.assertEqual(c_stats, 200)
        self.assertTrue(stats["ok"])
        self.assertEqual(stats["battery_percent"], 84)
        self.assertEqual(stats["thermal_celsius"], 47.5)
        self.assertGreater(stats["cpu_count"], 0)
        self.assertGreater(stats["ram_total_mb"], 0)

        # 2. set_volume & mute_audio + validation
        with mock.patch("ultron_linux_agent.shutil.which", side_effect=lambda n: "/usr/bin/wpctl" if n == "wpctl" else None):
            with mock.patch.object(self.state, "run_cmd", return_value=(0, "", "")) as run_mock:
                c_vol, d_vol = self._request(
                    "/v1/execute",
                    method="POST",
                    body={"tool": "set_volume", "args": {"level": 65}},
                    token=self.token,
                )
                c_mute, d_mute = self._request(
                    "/v1/execute",
                    method="POST",
                    body={"tool": "mute_audio", "args": {"muted": True}},
                    token=self.token,
                )
        self.assertEqual(c_vol, 200)
        self.assertEqual(d_vol["volume_percent"], 65)
        self.assertEqual(c_mute, 200)
        self.assertTrue(d_mute["muted"])
        self.assertEqual(run_mock.call_args_list[0][0][0], ["wpctl", "set-volume", "@DEFAULT_AUDIO_SINK@", "65%"])
        self.assertEqual(run_mock.call_args_list[1][0][0], ["wpctl", "set-mute", "@DEFAULT_AUDIO_SINK@", "1"])

        c_bad_vol, _ = self._request(
            "/v1/execute",
            method="POST",
            body={"tool": "set_volume", "args": {"level": 150}},
            token=self.token,
        )
        self.assertEqual(c_bad_vol, 400)

        # 3. get_network_status, toggle_wifi, toggle_bluetooth
        with mock.patch("ultron_linux_agent.shutil.which", side_effect=lambda n: f"/usr/bin/{n}" if n in ("nmcli", "rfkill") else None):
            with mock.patch.object(
                self.state,
                "run_cmd",
                side_effect=[
                    (0, "wlp0s20f3:wifi:connected:HomeWiFi\n", ""),
                    (0, "enabled\n", ""),
                    (0, "0: hci0: Bluetooth\n\tSoft blocked: no\n", ""),
                    (0, "", ""),
                    (0, "", ""),
                ],
            ):
                c_net, d_net = self._request("/v1/execute", method="POST", body={"tool": "get_network_status", "args": {}}, token=self.token)
                c_wifi, d_wifi = self._request("/v1/execute", method="POST", body={"tool": "toggle_wifi", "args": {"enabled": False}}, token=self.token)
                c_bt, d_bt = self._request("/v1/execute", method="POST", body={"tool": "toggle_bluetooth", "args": {"enabled": True}}, token=self.token)
        self.assertEqual(c_net, 200)
        self.assertEqual(d_net["wifi"], "enabled")
        self.assertEqual(d_net["bluetooth"], "on")
        self.assertEqual(c_wifi, 200)
        self.assertFalse(d_wifi["wifi_enabled"])
        self.assertEqual(c_bt, 200)
        self.assertTrue(d_bt["bluetooth_enabled"])

        # 4. close_app rejects protected processes & shell chars, succeeds safely on user apps
        c_prot, d_prot = self._request(
            "/v1/execute",
            method="POST",
            body={"tool": "close_app", "args": {"app": "systemd"}},
            token=self.token,
        )
        self.assertEqual(c_prot, 400)
        self.assertIn("protected", d_prot["error"].lower())

        with mock.patch("ultron_linux_agent.shutil.which", side_effect=lambda n: "/usr/bin/pkill" if n == "pkill" else None):
            with mock.patch.object(self.state, "run_cmd", return_value=(0, "", "")):
                c_close, d_close = self._request(
                    "/v1/execute",
                    method="POST",
                    body={"tool": "close_app", "args": {"app": "firefox"}},
                    token=self.token,
                )
        self.assertEqual(c_close, 200)
        self.assertEqual(d_close["app"], "firefox")

        # 5. system_power validation + execution mock
        c_bad_pwr, _ = self._request(
            "/v1/execute",
            method="POST",
            body={"tool": "system_power", "args": {"action": "halt_and_catch_fire"}},
            token=self.token,
        )
        self.assertEqual(c_bad_pwr, 400)

        with mock.patch("ultron_linux_agent.shutil.which", side_effect=lambda n: f"/usr/bin/{n}" if n in ("loginctl", "systemctl") else None):
            with mock.patch.object(self.state, "run_cmd", return_value=(0, "", "")):
                c_lock, d_lock = self._request("/v1/execute", method="POST", body={"tool": "system_power", "args": {"action": "lock"}}, token=self.token)
                c_susp, d_susp = self._request("/v1/execute", method="POST", body={"tool": "system_power", "args": {"action": "suspend"}}, token=self.token)
        self.assertEqual(c_lock, 200)
        self.assertEqual(d_lock["action"], "lock")
        self.assertEqual(c_susp, 200)
        self.assertEqual(d_susp["action"], "suspend")

        # 6. clipboard_read / clipboard_write aliases
        with mock.patch("ultron_linux_agent.shutil.which", side_effect=lambda n: "/usr/bin/wl-paste" if n == "wl-paste" else "/usr/bin/wl-copy" if n == "wl-copy" else None):
            with mock.patch.object(self.state, "run_cmd", side_effect=[(0, "", ""), (0, "copied hello", "")]):
                c_cw, d_cw = self._request("/v1/execute", method="POST", body={"tool": "clipboard_write", "args": {"text": "copied hello"}}, token=self.token)
                c_cr, d_cr = self._request("/v1/execute", method="POST", body={"tool": "clipboard_read", "args": {}}, token=self.token)
        self.assertEqual(c_cw, 200)
        self.assertTrue(d_cw["ok"])
        self.assertEqual(c_cr, 200)
        self.assertEqual(d_cr["text"], "copied hello")

    def test_vision_capture_with_and_without_tesseract_and_missing_tools(self) -> None:
        # 1. Successful capture + active window + OCR via tesseract (and temp file unlinked)
        created_tmp: list[Path] = []

        def fake_capture(mode: str = "full", max_width: int = 1024) -> Path:
            fd, name = tempfile.mkstemp(prefix="ultron_test_cap_", suffix=".png")
            os.close(fd)
            p = Path(name)
            p.write_bytes(b"\x89PNG\r\n\x1a\nfakeframe")
            os.chmod(p, 0o600)
            created_tmp.append(p)
            return p

        with mock.patch("ultron_linux_agent.shutil.which", side_effect=lambda n: f"/usr/bin/{n}" if n in ("tesseract", "xdotool") else None):
            with mock.patch.object(self.state, "_capture_temp_png", side_effect=fake_capture):
                with mock.patch.object(
                    self.state,
                    "run_cmd",
                    side_effect=[
                        (0, "VS Code — main.py\n", ""),
                        (0, "TypeError: cannot read properties\n", ""),
                    ],
                ):
                    code, data = self._request("/vision/capture?image=1&ocr=1", token=self.token)

        self.assertEqual(code, 200)
        self.assertTrue(data["ok"])
        self.assertEqual(data["active_window"], "VS Code — main.py")
        self.assertTrue(data["ocr_available"])
        self.assertIn("TypeError: cannot read properties", data["ocr_text"])
        self.assertTrue(data["imageDataUrl"].startswith("data:image/png;base64,"))
        self.assertTrue(all(not p.exists() for p in created_tmp))

        # 2. Graceful degradation when tesseract binary is absent
        with mock.patch("ultron_linux_agent.shutil.which", return_value=None):
            with mock.patch.object(self.state, "_capture_temp_png", side_effect=fake_capture):
                code2, data2 = self._request(
                    "/vision/capture",
                    method="POST",
                    body={"mode": "window", "include_ocr": True, "include_image": False},
                    token=self.token,
                )

        self.assertEqual(code2, 200)
        self.assertTrue(data2["ok"])
        self.assertFalse(data2["ocr_available"])
        self.assertEqual(data2["ocr_text"], "")
        self.assertNotIn("imageDataUrl", data2)
        self.assertTrue(all(not p.exists() for p in created_tmp))

        # 3. Missing screen-capture binaries returns structured 422 error without crashing server
        with mock.patch("ultron_linux_agent.shutil.which", return_value=None):
            code3, data3 = self._request("/vision/capture", token=self.token)
        self.assertEqual(code3, 422)
        self.assertFalse(data3["ok"])
        self.assertIn("screen-capture backend", data3["error"].lower())

    def test_open_url_valid_youtube_and_rejects_unsafe_urls(self) -> None:
        yt_url = "https://www.youtube.com/results?search_query=aeroplane%20from%20scene"
        with mock.patch("ultron_linux_agent.shutil.which", side_effect=lambda n: "/usr/bin/xdg-open" if n == "xdg-open" else None):
            with mock.patch("ultron_linux_agent.subprocess.Popen") as popen_mock:
                code, data = self._request(
                    "/v1/execute",
                    method="POST",
                    body={"tool": "open_url", "args": {"url": yt_url, "query": "aeroplane from scene", "service": "youtube"}},
                    token=self.token,
                )
        self.assertEqual(code, 200)
        self.assertTrue(data["ok"])
        self.assertTrue(data["verified"])
        self.assertEqual(data["url"], yt_url)
        popen_mock.assert_called_once()
        argv = popen_mock.call_args[0][0]
        self.assertEqual(argv, ["/usr/bin/xdg-open", yt_url])
        self.assertEqual(popen_mock.call_args[1].get("shell"), False)

        for bad_url in [
            "file:///etc/passwd",
            "javascript:alert(1)",
            "https://www.youtube.com/results?q=test;rm+-rf",
            "https://youtube.com/watch?v=abc def",
            "",
        ]:
            c_bad, _ = self._request(
                "/v1/execute",
                method="POST",
                body={"tool": "open_url", "args": {"url": bad_url}},
                token=self.token,
            )
            self.assertEqual(c_bad, 400, f"Expected 400 for unsafe URL: {bad_url!r}")

    def test_open_url_site_alias_bare_domain_and_youtube_autoplay(self) -> None:
        with mock.patch("ultron_linux_agent.shutil.which", side_effect=lambda n: "/usr/bin/xdg-open" if n == "xdg-open" else None):
            with mock.patch("ultron_linux_agent.subprocess.Popen") as popen_mock:
                c_gh, d_gh = self._request(
                    "/v1/execute",
                    method="POST",
                    body={"tool": "open_url", "args": {"url": "github"}},
                    token=self.token,
                )
                c_dom, d_dom = self._request(
                    "/v1/execute",
                    method="POST",
                    body={"tool": "open_url", "args": {"url": "github.com"}},
                    token=self.token,
                )
        self.assertEqual(c_gh, 200)
        self.assertEqual(d_gh["url"], "https://github.com")
        self.assertEqual(c_dom, 200)
        self.assertEqual(d_dom["url"], "https://github.com")
        for call in popen_mock.call_args_list:
            self.assertEqual(call[1].get("shell"), False)
            self.assertEqual(call[1].get("start_new_session"), True)

        # YouTube autoplay resolves direct video ID when urlopen returns search HTML
        fake_html = b'{"videoId":"dQw4w9WgXcQ","title":{"runs":[{"text":"Test"}]}}'

        class _FakeResp:
            def __enter__(self):
                return self

            def __exit__(self, *_):
                return False

            def read(self, _n=-1):
                return fake_html

        with mock.patch("ultron_linux_agent.urlopen", return_value=_FakeResp()):
            with mock.patch("ultron_linux_agent.shutil.which", side_effect=lambda n: "/usr/bin/xdg-open" if n == "xdg-open" else None):
                with mock.patch("ultron_linux_agent.subprocess.Popen") as popen_mock:
                    c_yt, d_yt = self._request(
                        "/v1/execute",
                        method="POST",
                        body={
                            "tool": "open_url",
                            "args": {
                                "url": "https://www.youtube.com/results?search_query=aeroplane%20from%20scene",
                                "query": "aeroplane from scene",
                                "service": "youtube",
                                "autoplay": True,
                            },
                        },
                        token=self.token,
                    )
        self.assertEqual(c_yt, 200)
        self.assertEqual(d_yt["url"], "https://www.youtube.com/watch?v=dQw4w9WgXcQ&autoplay=1")
        popen_mock.assert_called_once()
        self.assertEqual(popen_mock.call_args[0][0], ["/usr/bin/xdg-open", "https://www.youtube.com/watch?v=dQw4w9WgXcQ&autoplay=1"])

    def test_open_application_desktop_lookup_binary_fallback_and_real_error(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            desktop_dir = Path(tmpdir)
            (desktop_dir / "org.gnome.Calculator.desktop").write_text(
                "[Desktop Entry]\nName=Calculator\nExec=gnome-calculator\n",
                encoding="utf-8",
            )
            with mock.patch("ultron_linux_agent.DESKTOP_SEARCH_DIRS", (desktop_dir,)):
                with mock.patch("ultron_linux_agent.shutil.which", side_effect=lambda n: "/usr/bin/gtk-launch" if n == "gtk-launch" else None):
                    with mock.patch("ultron_linux_agent.subprocess.Popen") as popen_mock:
                        code, data = self._request(
                            "/v1/execute",
                            method="POST",
                            body={"tool": "open_application", "args": {"app": "calculator"}},
                            token=self.token,
                        )
                self.assertEqual(code, 200)
                self.assertTrue(data["ok"])
                self.assertEqual(data["desktop_id"], "org.gnome.Calculator")
                popen_mock.assert_called_once()
                self.assertEqual(popen_mock.call_args[0][0], ["gtk-launch", "org.gnome.Calculator"])
                self.assertEqual(popen_mock.call_args[1].get("start_new_session"), True)

                # Nonexistent app MUST return error even when gtk-launch exists on PATH
                with mock.patch("ultron_linux_agent.shutil.which", side_effect=lambda n: "/usr/bin/gtk-launch" if n == "gtk-launch" else None):
                    with mock.patch("ultron_linux_agent.subprocess.Popen") as popen_mock2:
                        c_miss, d_miss = self._request(
                            "/v1/execute",
                            method="POST",
                            body={"tool": "open_application", "args": {"app": "definitely-not-installed-app-xyz"}},
                            token=self.token,
                        )
                self.assertGreaterEqual(c_miss, 400)
                self.assertFalse(d_miss["ok"])
                popen_mock2.assert_not_called()

    def test_normalized_coords_grounding_and_validation(self) -> None:
        px, py, meta = self.state.map_normalized_coords(500, 500, width=1920, height=1080)
        self.assertEqual((px, py), (960, 540))
        self.assertEqual(meta["screen"]["width"], 1920)
        self.assertEqual(meta["screen"]["height"], 1080)

        px0, py0, _ = self.state.map_normalized_coords(0, 0, width=2560, height=1440)
        self.assertEqual((px0, py0), (0, 0))
        pxm, pym, _ = self.state.map_normalized_coords(1000, 1000, width=2560, height=1440)
        self.assertEqual((pxm, pym), (2559, 1439))

        for bad_x, bad_y in [(-1, 10), (1001, 10), (float("nan"), 10), (True, 10)]:
            with self.assertRaises(ValueError):
                self.state.map_normalized_coords(bad_x, bad_y, width=1920, height=1080)

        code, data = self._request(
            "/v1/ground",
            method="POST",
            body={"x": 250, "y": 500, "w": 100, "h": 80, "label": "Search Bar", "screen_width": 1920, "screen_height": 1080},
            token=self.token,
        )
        self.assertEqual(code, 200)
        self.assertTrue(data["ok"])
        self.assertEqual(data["annotation"]["x"], 0.25)
        self.assertEqual(data["annotation"]["y"], 0.5)
        self.assertEqual(data["annotation"]["label"], "Search Bar")

    def test_pacing_modes_and_frame_buffer_verification(self) -> None:
        c1, d1 = self._request("/v1/pacing", method="POST", body={"mode": "deliberate"}, token=self.token)
        self.assertEqual(c1, 200)
        self.assertEqual(d1["mode"], "deliberate")
        self.assertEqual(d1["profile"]["capture_fps"], 0.5)

        c2, d2 = self._request("/v1/pacing", method="POST", body={"mode": "fast"}, token=self.token)
        self.assertEqual(c2, 200)
        self.assertEqual(d2["mode"], "high_speed")
        self.assertEqual(d2["profile"]["capture_fps"], 3.0)

        c_bad, _ = self._request("/v1/pacing", method="POST", body={"mode": "invalid"}, token=self.token)
        self.assertEqual(c_bad, 400)

        # Ring buffer stays capped at maxlen=8
        for i in range(12):
            self.state._append_frame_record(f"frame-{i}".encode("utf-8"), active_window="Firefox")
        cb, db = self._request("/v1/vision/buffer", token=self.token)
        self.assertEqual(cb, 200)
        self.assertEqual(db["buffer_size"], 8)
        self.assertEqual(db["frames"][0]["seq"], 5)

        # Closed-loop verify_frame_change detects hash change & cleans up temp file
        with tempfile.TemporaryDirectory() as tmpdir:
            temp_png = Path(tmpdir) / "post.png"
            temp_png.write_bytes(b"new-frame-bytes")
            with mock.patch.object(self.state, "_capture_temp_png", return_value=temp_png):
                res = self.state.verify_frame_change("old-hash", max_retries=1, delay_s=0.0)
            self.assertTrue(res["ok"])
            self.assertTrue(res["changed"])
            self.assertFalse(temp_png.exists())

    def test_drag_and_drop_normalized_via_ydotool(self) -> None:
        tmp_bin, bin_dir, log_file, _ = self._setup_fake_ydotool()
        try:
            env_patch = {
                "PATH": f"{bin_dir}:{os.environ.get('PATH', '')}",
                "XDG_SESSION_TYPE": "wayland",
                "FAKE_YDOTOOL_LOG": str(log_file),
            }
            with mock.patch.dict(os.environ, env_patch, clear=False), mock.patch.object(
                self.state, "get_screen_resolution", return_value=(1920, 1080, "1920x1080")
            ):
                code, data = self._request(
                    "/v1/execute",
                    method="POST",
                    body={
                        "tool": "drag_and_drop",
                        "args": {"from_x": 0, "from_y": 500, "to_x": 500, "to_y": 500, "normalized": True, "label": "Slider"},
                    },
                    token=self.token,
                )
            self.assertEqual(code, 200)
            self.assertTrue(data["ok"])
            self.assertEqual(data["from"], {"x": 0, "y": 540})
            self.assertEqual(data["to"], {"x": 960, "y": 540})
            argvs = [e["argv"] for e in self._read_fake_log(log_file)]
            self.assertIn(["mousemove", "--absolute", "-x", "0", "-y", "540"], argvs)
            self.assertIn(["click", "0x40"], argvs)
            self.assertIn(["mousemove", "--absolute", "-x", "960", "-y", "540"], argvs)
            self.assertIn(["click", "0x80"], argvs)
        finally:
            tmp_bin.cleanup()

    def test_kill_switch_double_esc_and_physical_mouse_abort(self) -> None:
        # Single Escape does not trigger
        r1 = self.state.register_escape_press(ts=10.0)
        self.assertFalse(r1["triggered"])
        # Second Escape within 600ms triggers kill switch
        r2 = self.state.register_escape_press(ts=10.35)
        self.assertTrue(r2["triggered"])
        self.assertEqual(r2["source"], "double_esc")

        # Far-apart Escape presses do not trigger
        r3 = self.state.register_escape_press(ts=20.0)
        r4 = self.state.register_escape_press(ts=21.0)
        self.assertFalse(r3["triggered"])
        self.assertFalse(r4["triggered"])

        # Physical mouse movement beyond threshold triggers abort
        with self.state.lock:
            self.state._last_agent_pointer = (500, 500)
            self.state._last_agent_pointer_ts = 30.0
        m_small = self.state.check_physical_mouse_abort(510, 510, threshold_px=65.0, ts=30.5)
        self.assertFalse(m_small["triggered"])
        m_big = self.state.check_physical_mouse_abort(700, 500, threshold_px=65.0, ts=30.6)
        self.assertTrue(m_big["triggered"])
        self.assertEqual(m_big["source"], "physical_mouse")

        # /v1/abort-signal endpoint works
        code, data = self._request(
            "/v1/abort-signal",
            method="POST",
            body={"signal": "barge_in", "reason": "User spoke stop"},
            token=self.token,
        )
        self.assertEqual(code, 200)
        self.assertTrue(data["triggered"])
        self.assertEqual(data["source"], "barge_in")

    def test_security_audit_poc_bounds_caps_and_abort_cleanup(self) -> None:
        # 1. Invalid threshold_px values must return 400 (never silently coerce or DoS)
        for bad_thresh in (-5, 0, True, "abc", float("nan"), 99999):
            if isinstance(bad_thresh, float) and math.isnan(bad_thresh):
                with self.assertRaises(ValueError):
                    self.state.check_physical_mouse_abort(500, 500, threshold_px=bad_thresh)
                continue
            code, data = self._request(
                "/v1/abort-signal",
                method="POST",
                body={"signal": "physical_mouse", "x": 500, "y": 500, "threshold_px": bad_thresh},
                token=self.token,
            )
            self.assertEqual(code, 400, f"Expected 400 for threshold_px={bad_thresh!r}, got {code}: {data}")

        # 2. Grounding at (1000, 1000) stays strictly within 0..1 overlay frame
        cg, dg = self._request(
            "/v1/ground",
            method="POST",
            body={"x": 1000, "y": 1000, "w": 80, "h": 80, "label": "Corner", "screen_width": 1920, "screen_height": 1080},
            token=self.token,
        )
        self.assertEqual(cg, 200)
        ann = dg["annotation"]
        self.assertLessEqual(ann["x"] + ann["w"], 1.0000001)
        self.assertLessEqual(ann["y"] + ann["h"], 1.0000001)

        # 3. Oversized frame is not buffered in RAM, and stop_all clears buffer bytes
        oversized = b"x" * (4 * 1024 * 1024 + 16)
        meta_big = self.state._append_frame_record(oversized, active_window="4K Display")
        self.assertFalse(meta_big["image_buffered"])
        self.state._append_frame_record(b"small-frame", active_window="Editor")
        self.assertGreater(self.state._frame_buffer_bytes, 0)
        self.state.stop_all("Privacy clear test", source="manual")
        self.assertEqual(len(self.state.frame_buffer), 0)
        self.assertEqual(self.state._frame_buffer_bytes, 0)

        # 4. Mid-drag cancellation aborts before subsequent HID steps execute
        step_calls: list[list[str]] = []

        def fake_run(cmd: list[str], timeout: float = 10.0, input_text=None, env=None):
            step_calls.append(cmd)
            if len(step_calls) == 1:
                self.state.stop_all("Mid-drag cancel", source="double_esc")
            return 0, "", ""

        tmp_bin, bin_dir, _, _ = self._setup_fake_ydotool()
        try:
            env_patch = {"PATH": f"{bin_dir}:{os.environ.get('PATH', '')}", "XDG_SESSION_TYPE": "wayland"}
            with mock.patch.dict(os.environ, env_patch, clear=False), mock.patch.object(
                self.state, "run_cmd", side_effect=fake_run
            ):
                with self.assertRaises(InterruptedError):
                    self.state.execute_tool("drag_and_drop", {"from_x": 100, "from_y": 100, "to_x": 600, "to_y": 600})
            self.assertEqual(len(step_calls), 1, "Queued drag steps must NOT run after emergency stop!")
        finally:
            tmp_bin.cleanup()

    def test_autonomous_system_tools_and_controlled_command(self) -> None:
        # Prepare confined test files in fake home_dir
        docs = self.state.home_dir / "Documents"
        docs.mkdir(parents=True, exist_ok=True)
        src_file = docs / "hello.txt"
        src_file.write_text("hello linux", encoding="utf-8")
        secret_file = docs / ".env"
        secret_file.write_text("GEMINI_API_KEY=secret123456\n", encoding="utf-8")
        link_to_secret = docs / "innocent.txt"
        link_to_secret.symlink_to(secret_file)

        # list_directory hides .env even when showHidden=True
        code, listed = self._request(
            "/v1/execute",
            method="POST",
            body={"tool": "list_directory", "args": {"path": str(docs), "showHidden": True}},
            token=self.token,
        )
        self.assertEqual(code, 200)
        names = [e["name"] for e in listed["entries"]]
        self.assertIn("hello.txt", names)
        self.assertNotIn(".env", names)

        # search_files finds hello.txt and excludes .env / symlinks
        code, found = self._request(
            "/v1/execute",
            method="POST",
            body={"tool": "search_files", "args": {"path": str(docs), "query": "hello"}},
            token=self.token,
        )
        self.assertEqual(code, 200)
        self.assertEqual(len(found["matches"]), 1)
        self.assertEqual(found["matches"][0]["name"], "hello.txt")

        # make_directory
        new_dir = docs / "sub" / "folder"
        code, mk = self._request(
            "/v1/execute",
            method="POST",
            body={"tool": "make_directory", "args": {"path": str(new_dir)}},
            token=self.token,
        )
        self.assertEqual(code, 200)
        self.assertTrue(new_dir.is_dir())

        # copy_file
        dst_file = new_dir / "hello-copy.txt"
        code, cp = self._request(
            "/v1/execute",
            method="POST",
            body={"tool": "copy_file", "args": {"source": str(src_file), "destination": str(dst_file)}},
            token=self.token,
        )
        self.assertEqual(code, 200)
        self.assertTrue(dst_file.is_file())

        # copy_file refuses overwrite without flag
        code, _ = self._request(
            "/v1/execute",
            method="POST",
            body={"tool": "copy_file", "args": {"source": str(src_file), "destination": str(dst_file)}},
            token=self.token,
        )
        self.assertNotEqual(code, 200)

        # Protected write blocked with 403
        code, _ = self._request(
            "/v1/execute",
            method="POST",
            body={"tool": "make_directory", "args": {"path": str(self.state.home_dir / "src/ultron/evil")}},
            token=self.token,
        )
        self.assertEqual(code, 403)

        # Inspection tools return structured OK
        for insp_tool in ("list_processes", "list_services", "get_installed_apps"):
            code, res = self._request(
                "/v1/execute",
                method="POST",
                body={"tool": insp_tool, "args": {"limit": 10}},
                token=self.token,
            )
            self.assertEqual(code, 200, f"{insp_tool} failed: {res}")
            self.assertTrue(res["ok"])

        # run_command: safe argv command with metacharacters stays literal (shell=False)
        code, echo_res = self._request(
            "/v1/execute",
            method="POST",
            body={"tool": "run_command", "args": {"command": "echo", "args": ["safe; api_key=sk-secret9876543210abcdef"], "cwd": str(docs)}},
            token=self.token,
        )
        self.assertEqual(code, 200)
        self.assertNotIn("sk-secret9876543210abcdef", echo_res["stdout"])
        self.assertIn("[REDACTED", echo_res["stdout"])

        # run_command: hard-blocked commands must return HTTP 403
        blocked = [
            ("sudo", ["ls"]),
            ("bash", ["-c", "id"]),
            ("mkfs.ext4", ["/dev/sda1"]),
            ("ufw", ["disable"]),
            ("env", []),
            ("cat", [str(secret_file)]),
            ("cat", [str(link_to_secret)]),
            ("git", ["reset", "--hard"]),
            ("git", ["push", "--force"]),
            ("git", ["-c", "core.sshCommand=sh", "status"]),
            ("find", [".", "-exec", "id", ";"]),
            ("rm", ["-rf", "/"]),
            ("chmod", ["4755", "x"]),
            ("systemctl", ["disable", "apparmor"]),
        ]
        for cmd, argv in blocked:
            code, data = self._request(
                "/v1/execute",
                method="POST",
                body={"tool": "run_command", "args": {"command": cmd, "args": argv, "cwd": str(docs)}},
                token=self.token,
            )
            self.assertEqual(code, 403, f"Expected 403 for {cmd} {argv}, got {code}: {data}")

    def test_brightness_brightnessctl_and_gnome_dbus_fallback(self) -> None:
        orig_dir = self.state.backlight_dir
        self.state.backlight_dir = Path("/sys/class/backlight")
        try:
            # 1. brightnessctl succeeds first (uses +10% relative syntax)
            bctl_pct = {"val": 50}
            seen_cmds: list[list[str]] = []

            def fake_run_bctl(argv: list[str], timeout: float = 3.0, cwd: str | None = None):
                seen_cmds.append(list(argv))
                if argv[:2] == ["brightnessctl", "-m"]:
                    return 0, f"intel_backlight,backlight,{bctl_pct['val'] * 10},{bctl_pct['val']}%,1000\n", ""
                if argv[:2] == ["brightnessctl", "set"]:
                    self.assertEqual(argv[2], "+10%")
                    bctl_pct["val"] = 60
                    return 0, "", ""
                return 1, "", "unexpected"

            with mock.patch("ultron_linux_agent.shutil.which", side_effect=lambda b: f"/usr/bin/{b}" if b in ("brightnessctl", "gdbus") else None), \
                 mock.patch.object(self.state, "_list_sysfs_backlights", return_value=[]), \
                 mock.patch.object(self.state, "run_cmd", side_effect=fake_run_bctl):
                code, data = self._request(
                    "/v1/execute",
                    method="POST",
                    body={"tool": "set_brightness_relative", "args": {"direction": "increase", "amount": 10}},
                    token=self.token,
                )
            self.assertEqual(code, 200)
            self.assertTrue(data["ok"])
            self.assertTrue(data["verified"])
            self.assertEqual(data["backend"], "brightnessctl")
            self.assertEqual(data["after_percent"], 60)

            # 2. brightnessctl permission denied -> GNOME SettingsDaemon D-Bus succeeds cleanly
            gnome_pct = {"val": 40}

            def fake_run_gnome(argv: list[str], timeout: float = 3.0, cwd: str | None = None):
                if argv[:2] == ["brightnessctl", "-m"]:
                    return 0, f"intel_backlight,backlight,400,{gnome_pct['val']}%,1000\n", ""
                if argv[:2] == ["brightnessctl", "set"]:
                    return 1, "", "Permission denied"
                if argv[0] == "gdbus" and any("Properties.Set" in a for a in argv):
                    gnome_pct["val"] = 50
                    return 0, "()", ""
                if argv[0] == "gdbus" and any("Properties.Get" in a for a in argv):
                    return 0, f"(<int32 {gnome_pct['val']}>,)", ""
                return 1, "", "failed"

            with mock.patch("ultron_linux_agent.shutil.which", side_effect=lambda b: f"/usr/bin/{b}" if b in ("brightnessctl", "gdbus") else None), \
                 mock.patch.object(self.state, "_list_sysfs_backlights", return_value=[]), \
                 mock.patch.object(self.state, "run_cmd", side_effect=fake_run_gnome):
                code, data = self._request(
                    "/v1/execute",
                    method="POST",
                    body={"tool": "set_brightness_relative", "args": {"direction": "increase", "amount": 10}},
                    token=self.token,
                )
            self.assertEqual(code, 200)
            self.assertTrue(data["ok"])
            self.assertTrue(data["verified"])
            self.assertEqual(data["backend"], "gnome-gdbus")
            self.assertEqual(data["after_percent"], 50)

            # 3. All methods fail -> returns honest permission_required (never fake success)
            def fake_run_all_fail(argv: list[str], timeout: float = 3.0, cwd: str | None = None):
                if argv[:2] == ["brightnessctl", "-m"]:
                    return 0, "intel_backlight,backlight,400,40%,1000\n", ""
                if argv[:2] == ["brightnessctl", "set"]:
                    return 1, "", "Permission denied"
                if argv[0] == "gdbus" and "Properties.Set" in argv:
                    return 1, "", "Permission denied"
                return 1, "", "Permission denied"

            with mock.patch("ultron_linux_agent.shutil.which", side_effect=lambda b: f"/usr/bin/{b}" if b in ("brightnessctl", "gdbus") else None), \
                 mock.patch.object(self.state, "_list_sysfs_backlights", return_value=[]), \
                 mock.patch.object(self.state, "run_cmd", side_effect=fake_run_all_fail):
                code, data = self._request(
                    "/v1/execute",
                    method="POST",
                    body={"tool": "set_brightness_relative", "args": {"direction": "increase", "amount": 10}},
                    token=self.token,
                )
            self.assertEqual(code, 200)
            self.assertFalse(data["ok"])
            self.assertFalse(data["verified"])
            self.assertEqual(data["status"], "permission_required")
        finally:
            self.state.backlight_dir = orig_dir

    def test_web_controller_inspect_security_actions_and_verify(self) -> None:
        from web_controller import WebController

        class _MockCDP:
            def __init__(self) -> None:
                self.url = "https://example.com/login"
                self.title = "Example Login"
                self.text = "Sign in to your account"
                self.clicked: list[Any] = []
                self.typed: list[tuple[Any, str]] = []

            def inspect_page(self):
                return {
                    "url": self.url,
                    "title": self.title,
                    "text_summary": self.text,
                    "interactive_elements": [
                        {"ref": "e1", "role": "textbox", "type": "password", "name": "password", "selector": "#pw", "value": "SuperSecret123!"},
                        {"ref": "e2", "role": "textbox", "type": "text", "name": "api_token", "selector": "#tok", "value": "tok_live_abc"},
                        {"ref": "e3", "role": "button", "type": "submit", "text": "Pay Now", "selector": "#pay"},
                        {"ref": "e4", "role": "button", "type": "button", "text": "Open Docs", "selector": "#docs"},
                    ],
                    "console_errors": [],
                    "page_errors": [],
                }

            def navigate(self, url: str):
                before = self.url
                self.url = url
                self.title = "Docs"
                self.text = "Welcome to documentation"
                return {"before_url": before, "after_url": url, "title": self.title, "ready_state": "complete"}

            def click(self, target: Any):
                self.clicked.append(target)
                return {"ok": True, "target": target}

            def type_text(self, target: Any, text: str):
                self.typed.append((target, text))
                return {"ok": True}

            def press_key(self, key: str):
                return {"ok": True, "key": key}

            def scroll(self, direction: str, amount: int):
                return {"ok": True, "direction": direction, "amount": amount}

        mock_cdp = _MockCDP()
        orig_wc = self.state.web_controller
        self.state.web_controller = WebController(cdp_client=mock_cdp)
        try:
            # 1. /v1/web/inspect redacts password and token values
            code, snap = self._request("/v1/web/inspect", method="GET", token=self.token)
            self.assertEqual(code, 200)
            self.assertTrue(snap["ok"])
            self.assertNotIn("SuperSecret123!", json.dumps(snap))
            self.assertNotIn("tok_live_abc", json.dumps(snap))
            self.assertEqual(snap["interactive_elements"][0]["value"], "[REDACTED]")
            self.assertEqual(snap["interactive_elements"][1]["value"], "[REDACTED]")

            # 2. Dangerous schemes blocked cleanly (400)
            for bad_url in ("javascript:alert(1)", "file:///etc/passwd", "data:text/html,<script>1</script>"):
                code, err = self._request(
                    "/v1/web/action",
                    method="POST",
                    body={"action": "navigate", "url": bad_url},
                    token=self.token,
                )
                self.assertEqual(code, 400, f"Expected 400 for {bad_url}")
                self.assertFalse(err["ok"])

            # 3. Payment button triggers Level-2 confirmation gate (needs_confirmation=True)
            code, gated = self._request(
                "/v1/web/action",
                method="POST",
                body={"action": "click", "target": "e3"},
                token=self.token,
            )
            self.assertEqual(code, 202)
            self.assertTrue(gated["needs_confirmation"])
            self.assertEqual(len(mock_cdp.clicked), 0)

            # 4. Non-sensitive click + type succeed
            code, clk = self._request(
                "/v1/web/action",
                method="POST",
                body={"action": "click", "target": "e4"},
                token=self.token,
            )
            self.assertEqual(code, 200)
            self.assertTrue(clk["ok"])
            self.assertEqual(mock_cdp.clicked[-1], "#docs")

            code, typ = self._request(
                "/v1/web/action",
                method="POST",
                body={"action": "type_text", "target": "e1", "text": "my-pass"},
                token=self.token,
            )
            self.assertEqual(code, 200)
            self.assertEqual(typ["typed_preview"], "[REDACTED]")

            # 5. Navigate + verify_state true and false
            code, nav = self._request(
                "/v1/web/action",
                method="POST",
                body={"action": "navigate", "url": "https://example.com/docs"},
                token=self.token,
            )
            self.assertEqual(code, 200)
            self.assertEqual(nav["after_url"], "https://example.com/docs")

            code, v_ok = self._request(
                "/v1/web/verify",
                method="POST",
                body={"expected": {"url_contains": "/docs", "title_contains": "Docs"}},
                token=self.token,
            )
            self.assertEqual(code, 200)
            self.assertTrue(v_ok["verified"])

            code, v_fail = self._request(
                "/v1/web/verify",
                method="POST",
                body={"expected": {"url_contains": "/checkout"}},
                token=self.token,
            )
            self.assertEqual(code, 200)
            self.assertFalse(v_fail["verified"])
        finally:
            self.state.web_controller = orig_wc

    def test_download_file_and_install_package_security(self) -> None:
        # 1. Dangerous URL schemes rejected
        for bad_url in ("javascript:alert(1)", "file:///etc/passwd", "data:text/plain,hi"):
            code, data = self._request(
                "/v1/execute",
                method="POST",
                body={"tool": "download_file", "args": {"url": bad_url, "filename": "x.txt"}},
                token=self.token,
            )
            self.assertEqual(code, 400)
            self.assertFalse(data["ok"])

        # 2. Protected filename (.env) rejected with 403
        code, data = self._request(
            "/v1/execute",
            method="POST",
            body={"tool": "download_file", "args": {"url": "https://example.com/f", "filename": ".env"}},
            token=self.token,
        )
        self.assertEqual(code, 403)
        self.assertFalse(data["ok"])

        # 3. Valid download saves strictly inside ~/Downloads/ and returns SHA-256 checksum
        import hashlib, io

        payload = b"hello ultron download verification"

        class _FakeResp(io.BytesIO):
            def __enter__(self):
                return self

            def __exit__(self, *args):
                return False

        with mock.patch("ultron_linux_agent.urlopen", return_value=_FakeResp(payload)):
            code, dl = self._request(
                "/v1/execute",
                method="POST",
                body={"tool": "download_file", "args": {"url": "https://example.com/report.txt", "filename": "../report.txt"}},
                token=self.token,
            )
        self.assertEqual(code, 200)
        self.assertTrue(dl["ok"])
        self.assertTrue(dl["verified"])
        self.assertEqual(dl["bytes"], len(payload))
        self.assertEqual(dl["sha256"], hashlib.sha256(payload).hexdigest())
        self.assertTrue(str(dl["path"]).startswith(str((self.state.home_dir / "Downloads").resolve()) + os.sep))
        self.assertEqual(Path(dl["path"]).read_bytes(), payload)

        # 4. Package install rejects shell metacharacters / chaining / leading flags
        for bad_pkg in ("requests; id", "pkg && rm -rf /", "--index-url=http://evil", "a b"):
            code, bad = self._request(
                "/v1/execute",
                method="POST",
                body={"tool": "install_package", "args": {"manager": "pip", "package": bad_pkg}},
                token=self.token,
            )
            self.assertEqual(code, 400, f"Expected 400 for bad pkg {bad_pkg!r}")
            self.assertFalse(bad["ok"])

        # 5. Valid package install invokes argv without shell
        seen: list[list[str]] = []

        def fake_pkg_run(argv: list[str], timeout: float = 120.0, cwd: str | None = None):
            seen.append(list(argv))
            return 0, "Successfully installed requests", ""

        with mock.patch.object(self.state, "run_cmd", side_effect=fake_pkg_run):
            code, inst = self._request(
                "/v1/execute",
                method="POST",
                body={"tool": "install_package", "args": {"manager": "pip", "package": "requests"}},
                token=self.token,
            )
        self.assertEqual(code, 200)
        self.assertTrue(inst["ok"])
        self.assertTrue(inst["verified"])
        self.assertEqual(seen[-1], ["python3", "-m", "pip", "install", "--user", "requests"])

    def test_background_workers_downloads_and_drain(self) -> None:
        downloads_dir = self.state.home_dir / "Downloads"
        downloads_dir.mkdir(parents=True, exist_ok=True)
        # Pre-existing file should be captured in initial snapshot and not spammed
        (downloads_dir / "existing.txt").write_text("old", encoding="utf-8")

        try:
            code, started = self._request(
                "/v1/workers/start",
                method="POST",
                body={"workers": ["downloads"], "poll_interval_s": 0.05},
                token=self.token,
            )
            self.assertEqual(code, 200)
            self.assertTrue(started["ok"])
            self.assertIn("downloads", started["started"])

            code, status = self._request("/v1/workers/status", method="GET", token=self.token)
            self.assertEqual(code, 200)
            self.assertIn("downloads", status["running"])
            self.assertTrue(status["observe_only"])

            # Partial / temp / hidden files must be ignored
            (downloads_dir / "video.mp4.crdownload").write_bytes(b"partial")
            (downloads_dir / "archive.zip.part").write_bytes(b"partial")
            (downloads_dir / "notes.tmp").write_bytes(b"partial")
            (downloads_dir / ".hidden.pdf").write_bytes(b"hidden")
            time.sleep(0.18)

            code, empty = self._request("/v1/workers/events", method="GET", token=self.token)
            self.assertEqual(code, 200)
            self.assertEqual(empty["count"], 0)
            self.assertEqual(empty["events"], [])

            # Completed file must emit a single notification event
            report_bytes = b"%PDF-1.4 fake completed report"
            (downloads_dir / "report.pdf").write_bytes(report_bytes)

            events: list[dict[str, object]] = []
            deadline = time.time() + 1.5
            while time.time() < deadline:
                code, polled = self._request("/v1/workers/events", method="GET", token=self.token)
                self.assertEqual(code, 200)
                if polled["count"] > 0:
                    events = polled["events"]
                    break
                time.sleep(0.05)

            self.assertEqual(len(events), 1)
            evt = events[0]
            self.assertEqual(evt["worker"], "downloads")
            self.assertEqual(evt["kind"], "download_completed")
            self.assertEqual(evt["filename"], "report.pdf")
            self.assertEqual(evt["size_bytes"], len(report_bytes))
            self.assertIsInstance(evt["timestamp"], int)

            # Second drain must return empty queue
            code, drained = self._request("/v1/workers/events", method="GET", token=self.token)
            self.assertEqual(code, 200)
            self.assertEqual(drained["count"], 0)
        finally:
            code, stopped = self._request("/v1/workers/stop", method="POST", body={}, token=self.token)
            self.assertEqual(code, 200)
            self.assertTrue(stopped["ok"])
            self.assertEqual(stopped["status"]["running"], [])

    def test_background_workers_ring_buffer_and_workspace_prep(self) -> None:
        from background_workers import BackgroundWorkerManager

        mgr = BackgroundWorkerManager(
            home_dir=self.state.home_dir,
            poll_interval_s=0.05,
            process_inspector=lambda: (True, False, True),
            cdp_prober=lambda: True,
        )
        # Emit 65 events and confirm ring buffer stays strictly bounded at 50
        for idx in range(65):
            mgr._emit_event("downloads", "download_completed", f"evt-{idx}", {"seq": idx})

        status = mgr.get_status()
        self.assertEqual(status["max_events"], 50)
        self.assertEqual(status["queue_count"], 50)
        self.assertEqual(status["dropped_events"], 15)

        drained = mgr.drain_events()
        self.assertEqual(len(drained), 50)
        self.assertEqual([e["seq"] for e in drained], list(range(15, 65)))
        self.assertEqual(mgr.get_status()["queue_count"], 0)

        # Workspace prep one-shot check (no shell, no focus steal)
        ws_evt = mgr.prepare_workspace(check_cdp=True, wait=True)
        self.assertEqual(ws_evt["worker"], "workspace_prep")
        self.assertEqual(ws_evt["kind"], "workspace_status")
        self.assertTrue(ws_evt["chrome_running"])
        self.assertTrue(ws_evt["chrome_cdp_enabled"])
        self.assertTrue(ws_evt["vscode_running"])
        self.assertIn("CDP ready", ws_evt["summary"])
        self.assertIn("VS Code running", ws_evt["summary"])

    def test_background_workers_build_watcher_and_clean_stop_all(self) -> None:
        import json as _json
        import threading as _threading

        # Protected directories must be refused with 403
        for rel in (".config/ultron", "src/ultron"):
            prot = self.state.home_dir / rel
            prot.mkdir(parents=True, exist_ok=True)
            code, resp = self._request(
                "/v1/workers/start",
                method="POST",
                body={"workers": ["build_watcher"], "build_dir": str(prot)},
                token=self.token,
            )
            self.assertEqual(code, 403, f"Expected 403 for protected dir {rel}")
            self.assertFalse(resp["ok"])

        proj = self.state.home_dir / "demo_project"
        proj.mkdir(parents=True, exist_ok=True)

        try:
            code, started = self._request(
                "/v1/workers/start",
                method="POST",
                body={
                    "workers": ["downloads", "build_watcher"],
                    "build_dir": str(proj),
                    "poll_interval_s": 0.05,
                },
                token=self.token,
            )
            self.assertEqual(code, 200)
            self.assertEqual(sorted(started["started"]), ["build_watcher", "downloads"])

            # Allow worker thread to record initial baseline snapshot before writing completion file
            time.sleep(0.1)
            # Write build completion status file
            status_file = proj / ".ultron-build-status.json"
            status_file.write_text(_json.dumps({"status": "ok", "errors": 0}), encoding="utf-8")

            events: list[dict[str, object]] = []
            deadline = time.time() + 1.5
            while time.time() < deadline:
                code, polled = self._request("/v1/workers/events", method="GET", token=self.token)
                self.assertEqual(code, 200)
                if polled["count"] > 0:
                    events.extend(polled["events"])
                    if any(e.get("worker") == "build_watcher" for e in events):
                        break
                time.sleep(0.05)

            build_events = [e for e in events if e.get("worker") == "build_watcher"]
            self.assertEqual(len(build_events), 1)
            self.assertEqual(build_events[0]["kind"], "build_completed")
            self.assertEqual(build_events[0]["summary"], "Build finished with 0 errors.")
        finally:
            stop_result = self.state.stop_all()
            self.assertIn("workers_stopped", stop_result)

        # Verify zero dangling worker threads remain alive
        worker_threads = [
            th.name
            for th in _threading.enumerate()
            if th.is_alive() and th.name.startswith("ultron-worker-")
        ]
        self.assertEqual(worker_threads, [])
        self.assertEqual(self.state.workers.get_status()["running"], [])

    def test_wake_word_listener_cooldown_lock_pause_and_stop(self) -> None:
        from wake_word_listener import CHUNK_BYTES, WakeWordListener

        clock_val = [10.0]
        triggers: list[dict[str, object]] = []
        locked = [True]
        tts = [False]
        frames = [b"\x00" * CHUNK_BYTES for _ in range(12)]
        frame_idx = [0]

        class _FakeModel:
            def predict(self, _samples):
                return {"hey_ultron": 0.92}

        def _reader():
            if frame_idx[0] >= len(frames):
                return None
            chunk = frames[frame_idx[0]]
            frame_idx[0] += 1
            return chunk

        listener = WakeWordListener(
            threshold=0.5,
            cooldown_s=2.0,
            is_session_locked=lambda: locked[0],
            is_tts_speaking=lambda: tts[0],
            on_wake=lambda evt: triggers.append(evt),
            model_override=_FakeModel(),
            frame_reader=_reader,
            clock=lambda: clock_val[0],
        )
        # Verify HTTP status route
        code, st_resp = self._request("/v1/wake/status", method="GET", token=self.token)
        self.assertEqual(code, 200)
        self.assertTrue(st_resp["ok"])

        # Starts cleanly, pauses while session_locked=True
        res = listener.start()
        self.assertTrue(res["ok"])
        time.sleep(0.08)
        self.assertEqual(len(triggers), 0)
        self.assertEqual(listener.get_status()["paused_reason"], "session_locked")

        # Unlock -> first trigger fires, immediate second frame suppressed by 2s cooldown
        locked[0] = False
        deadline = time.time() + 1.0
        while time.time() < deadline and len(triggers) == 0:
            time.sleep(0.02)
        self.assertEqual(len(triggers), 1)
        self.assertEqual(triggers[0]["phrase"], "hey_ultron")
        self.assertFalse(listener._emit_wake("hey_ultron", 0.95))  # within 2s cooldown
        self.assertEqual(len(triggers), 1)

        # Advance past cooldown -> triggers again
        clock_val[0] = 13.0
        self.assertTrue(listener._emit_wake("hey_ultron", 0.95))
        self.assertEqual(len(triggers), 2)

        # Clean stop leaves zero dangling wake-word threads
        stop_res = listener.stop()
        self.assertTrue(stop_res["stopped"])
        wake_threads = [t.name for t in threading.enumerate() if t.is_alive() and t.name == "ultron-wake-word"]
        self.assertEqual(wake_threads, [])

    def test_routine_engine_validation_execution_and_abort(self) -> None:
        from routine_engine import RoutineEngine

        # List built-in routines over HTTP
        code, listing = self._request("/v1/routines", method="GET", token=self.token)
        self.assertEqual(code, 200)
        names = {r["name"] for r in listing["routines"]}
        self.assertTrue({"coding_mode", "study_mode", "wrap_up"}.issubset(names))

        # Reject shell string and destructive/protected steps
        for bad_steps, expected_code in (
            ([{"action": "open_app", "app": "code", "cmd": "rm -rf /"}], 400),
            ([{"action": "delete_file", "path": "foo.txt"}], 403),
            ([{"action": "install_package", "package": "curl"}], 403),
            ([{"action": "open_url", "url": "https://example.com/.env"}], 403),
        ):
            c_bad, _ = self._request(
                "/v1/routines/save",
                method="POST",
                body={"name": "bad_routine", "steps": bad_steps},
                token=self.token,
            )
            self.assertEqual(c_bad, expected_code)

        # Save valid custom routine (mode 0600)
        c_save, saved = self._request(
            "/v1/routines/save",
            method="POST",
            body={
                "name": "focus_test",
                "description": "Test focus mode",
                "steps": [
                    {"action": "set_brightness", "level": 60},
                    {"action": "open_app", "app": "code"},
                ],
            },
            token=self.token,
        )
        self.assertEqual(c_save, 200)
        self.assertTrue(saved["ok"])
        self.assertEqual(oct(self.state.routines.config_path.stat().st_mode & 0o777), "0o600")

        # Execute with mocked tool runner & verify abort stops remaining steps
        ran: list[str] = []
        engine = RoutineEngine(
            home_dir=self.state.home_dir,
            execute_tool=lambda tool, _args: (ran.append(tool) or {"ok": True, "message": f"{tool} ok"}),
        )
        full = engine.run_routine("focus_test")
        self.assertTrue(full["ok"])
        self.assertFalse(full["aborted"])
        self.assertEqual(ran, ["set_brightness", "open_application"])

        ran2: list[str] = []

        def _abort_after_first(tool: str, _args: dict[str, object]) -> dict[str, object]:
            ran2.append(tool)
            engine2.abort()
            return {"ok": True, "message": "done"}

        engine2 = RoutineEngine(home_dir=self.state.home_dir, execute_tool=_abort_after_first)
        aborted = engine2.run_routine("coding_mode")
        self.assertFalse(aborted["ok"])
        self.assertTrue(aborted["aborted"])
        self.assertEqual(len(ran2), 1)
        self.assertEqual(aborted["steps"][-1]["detail"], "Aborted by stop_all.")

    def test_context_reader_redaction_truncation_and_atspi(self) -> None:
        from context_reader import get_screen_context, read_active_window_context, read_clipboard

        raw_clip = (
            "OPENAI_API_KEY=sk-1234567890abcdefghijklmnop\n"
            "Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.abcdef123456\n"
            "Gemini key AIzaSyD1234567890abcdefghijklmno\n"
            + ("X" * 300)
        )
        clip = read_clipboard(
            max_chars=240,
            runner=lambda _argv, _timeout: (0, raw_clip, ""),
            which_fn=lambda name: "/usr/bin/wl-paste" if name == "wl-paste" else None,
        )
        self.assertTrue(clip["available"])
        self.assertTrue(clip["truncated"])
        self.assertTrue(clip["redacted"])
        self.assertLessEqual(len(clip["text"]), 260)
        self.assertNotIn("sk-1234567890", clip["text"])
        self.assertNotIn("eyJhbGciOiJIUzI1NiJ9", clip["text"])
        self.assertNotIn("AIzaSyD1234567890", clip["text"])

        win = read_active_window_context(
            max_chars=500,
            inspector=lambda **_kw: {
                "available": True,
                "active_window": {"app": "Code", "title": "server.ts - VS Code"},
                "elements": [
                    {"role": "text", "name": "TypeError: undefined is not a function", "focused": True},
                    {"role": "button", "name": "Run Tests", "focused": False},
                ],
                "truncated": False,
            },
        )
        self.assertTrue(win["available"])
        self.assertEqual(win["app"], "Code")
        self.assertIn("server.ts", win["title"])
        self.assertEqual(win["focused"]["role"], "text")
        self.assertIn("TypeError", win["text"])

        snap = get_screen_context(
            clipboard_reader=lambda _m: clip,
            window_reader=lambda _m: win,
        )
        self.assertTrue(snap["ok"])
        self.assertEqual(snap["active_window"]["app"], "Code")

        # HTTP routes respond cleanly in headless mode
        c_http, d_http = self._request("/v1/context/snapshot", method="GET", token=self.token)
        self.assertEqual(c_http, 200)
        self.assertTrue(d_http["ok"])

    def test_project_memory_fts5_redaction_and_forget(self) -> None:
        # 1. Remember entries (including a secret that must be redacted before persisting)
        c1, r1 = self._request(
            "/v1/memory/remember",
            method="POST",
            body={
                "title": "Brightness Fix",
                "content": "Use brightnessctl then GNOME D-Bus fallback; token Bearer supersecretvalue12345",
                "project": "openultron",
                "tags": ["ubuntu", "brightness"],
            },
            token=self.token,
        )
        self.assertEqual(c1, 200)
        id1 = r1["id"]

        c2, r2 = self._request(
            "/v1/memory/remember",
            method="POST",
            body={
                "title": "YouTube Autoplay",
                "content": "Resolve watch?v id and launch google-chrome with AIzaSyAbcdef1234567890xyz",
                "project": "openultron",
                "tags": ["youtube", "chrome"],
            },
            token=self.token,
        )
        self.assertEqual(c2, 200)
        id2 = r2["id"]
        self.assertNotEqual(id1, id2)

        # 2. FTS5 recall ranks brightness entry first and confirms secrets were masked
        c_rec, rec = self._request(
            "/v1/memory/recall?q=brightness+gnome&project=openultron&limit=5",
            method="GET",
            token=self.token,
        )
        self.assertEqual(c_rec, 200)
        self.assertGreaterEqual(rec["count"], 1)
        self.assertEqual(rec["results"][0]["title"], "Brightness Fix")
        self.assertNotIn("supersecretvalue12345", rec["results"][0]["content"])
        self.assertIn("[REDACTED_TOKEN]", rec["results"][0]["content"])

        c_yt, yt_rec = self._request(
            "/v1/memory/recall?q=youtube&limit=5",
            method="GET",
            token=self.token,
        )
        self.assertEqual(c_yt, 200)
        self.assertNotIn("AIzaSyAbcdef1234567890xyz", yt_rec["results"][0]["content"])

        # 3. Verify DB permissions are 0600
        self.assertEqual(oct(self.state.memory_store.db_path.stat().st_mode & 0o777), "0o600")

        # 4. Recent list & forget (DELETE)
        c_recent, recent = self._request("/v1/memory/recent?limit=10", method="GET", token=self.token)
        self.assertEqual(c_recent, 200)
        self.assertEqual(recent["count"], 2)

        c_del, d_del = self._request(f"/v1/memory/{id1}", method="DELETE", token=self.token)
        self.assertEqual(c_del, 200)
        self.assertTrue(d_del["ok"])

        c_after, after = self._request("/v1/memory/recall?q=brightness", method="GET", token=self.token)
        self.assertEqual(c_after, 200)
        self.assertEqual(after["count"], 0)

    def test_system_guard_alerts_cooldown_and_clean_stop(self) -> None:
        from system_guard import SystemGuard

        clock_val = [100.0]
        bat_state = {"present": True, "percent": 15, "status": "Discharging", "charging": False}
        mem_state = {"available": True, "used_percent": 94.5, "total_mb": 16000.0, "available_mb": 880.0}
        disk_state = {"available": True, "path": "/", "free_percent": 9.2, "free_gb": 18.4, "total_gb": 200.0}
        load_state = {"available": True, "load_1m": 10.5, "load_5m": 9.0, "load_15m": 6.2, "cpu_count": 4}

        guard = SystemGuard(
            poll_interval_s=0.05,
            cooldown_s=60.0,
            battery_reader=lambda: dict(bat_state),
            mem_reader=lambda: dict(mem_state),
            disk_reader=lambda: dict(disk_state),
            load_reader=lambda: dict(load_state),
            docker_reader=lambda: {"socket_present": False, "checked": False},
            clock=lambda: clock_val[0],
        )

        # First evaluation queues all 4 distinct alerts
        snap1 = guard.get_health_snapshot()
        self.assertTrue(snap1["ok"])
        self.assertTrue(snap1["observe_only"])
        kinds1 = {a["kind"] for a in snap1["alerts"]}
        self.assertEqual(kinds1, {"low_battery", "low_disk", "high_ram", "high_load"})

        # Immediate repeat evaluation inside cooldown does NOT duplicate alerts
        snap2 = guard.get_health_snapshot()
        self.assertEqual(snap2["alert_count"], 4)

        # Drain clears queue atomically
        drained = guard.drain_alerts()
        self.assertEqual(len(drained), 4)
        self.assertEqual(guard.drain_alerts(), [])

        # Inside cooldown -> still suppressed; past cooldown -> alerts fire again
        clock_val[0] = 120.0
        self.assertEqual(guard.get_health_snapshot()["alert_count"], 0)
        clock_val[0] = 170.0
        self.assertEqual(guard.get_health_snapshot()["alert_count"], 4)

        # Bounded 20-alert ring buffer check
        for idx in range(28):
            clock_val[0] += 100.0
            guard._queue_alert(f"kind_{idx}", "warning", f"alert-{idx}", {"seq": idx})
        self.assertEqual(len(guard.drain_alerts()), 20)

        # Start polling thread and verify clean shutdown leaves zero dangling threads
        self.assertTrue(guard.start()["started"])
        time.sleep(0.08)
        self.assertTrue(guard.stop()["stopped"])
        guard_threads = [t.name for t in threading.enumerate() if t.is_alive() and t.name == "ultron-system-guard"]
        self.assertEqual(guard_threads, [])

        # HTTP endpoints respond cleanly and drain alerts
        c_sys, d_sys = self._request("/v1/health/system", method="GET", token=self.token)
        self.assertEqual(c_sys, 200)
        self.assertTrue(d_sys["ok"])
        self.assertIn("battery", d_sys)
        self.assertIn("memory", d_sys)
        self.assertIn("disk", d_sys)
        self.assertIn("cpu", d_sys)

        c_al, d_al = self._request("/v1/health/alerts", method="GET", token=self.token)
        self.assertEqual(c_al, 200)
        self.assertTrue(d_al["ok"])
        self.assertIsInstance(d_al["alerts"], list)


if __name__ == "__main__":
    unittest.main()




