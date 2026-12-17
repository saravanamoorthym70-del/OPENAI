"""Linux desktop input validation and confirmation checks (no real input)."""

from __future__ import annotations

from ultron.server import linux_desktop_control as control


def test_safe_click_uses_wayland_backend(monkeypatch):
    calls = []
    monkeypatch.setattr(control, "_backend", lambda: "/usr/bin/ydotool")
    monkeypatch.setattr(control, "_run_sequence", lambda commands: calls.extend(commands) or "ok")
    assert control.run("desktop_click", {"x": 540, "y": 280, "intent": "Open menu"}, "open menu") == "ok"
    assert calls == [
        ["mousemove", "--absolute", "-x", "540", "-y", "280"],
        ["click", "0xC0"],
    ]


def test_wayland_sequence_stops_after_first_failed_command(monkeypatch):
    monkeypatch.setenv("XDG_SESSION_TYPE", "x11")
    monkeypatch.delenv("WAYLAND_DISPLAY", raising=False)
    calls = []

    class Result:
        returncode = 1
        stderr = "daemon rejected input"
        stdout = ""

    def run(command, **_kwargs):
        calls.append(command)
        return Result()

    monkeypatch.setattr(control, "_backend", lambda: "/usr/bin/ydotool")
    monkeypatch.setattr(control.subprocess, "run", run)
    result = control._run_sequence([["mousemove", "--absolute", "-x", "1", "-y", "2"], ["click", "0xC0"]])
    assert "daemon rejected input" in result
    assert calls == [["/usr/bin/ydotool", "mousemove", "--absolute", "-x", "1", "-y", "2"]]


def test_risky_click_waits_for_confirmation(monkeypatch):
    monkeypatch.setattr(control, "_backend", lambda: "/usr/bin/ydotool")
    monkeypatch.setattr(control, "_run", lambda _args: (_ for _ in ()).throw(AssertionError("input ran before confirmation")))
    result = control.run("desktop_click", {"x": 10, "y": 20, "intent": "Submit payment"}, "submit payment")
    assert result["action"] == "desktop_click"
    assert result["args"]["x"] == 10
    assert "confirm" in result


def test_type_blocks_credentials(monkeypatch):
    monkeypatch.setattr(control, "_backend", lambda: "/usr/bin/ydotool")
    monkeypatch.setattr(control, "_run", lambda _args: (_ for _ in ()).throw(AssertionError("secret reached input")))
    assert "won't type" in control.run("desktop_type", {"text": "api_key=supersecret"}, "type this")


def test_click_rejects_out_of_bounds_coordinates(monkeypatch):
    monkeypatch.setattr(control, "_backend", lambda: "/usr/bin/ydotool")
    assert "outside" in control.run("desktop_click", {"x": -1, "y": 10, "intent": "menu"}, "click menu")


def test_wayland_daemon_setup_error_is_actionable(monkeypatch, tmp_path):
    monkeypatch.setenv("XDG_SESSION_TYPE", "wayland")
    monkeypatch.setenv("YDOTOOL_SOCKET", str(tmp_path / "missing.sock"))
    monkeypatch.setattr(control.shutil, "which", lambda name: "/usr/bin/ydotool" if name == "ydotool" else None)
    result = control.run("desktop_keys", {"keys": "enter"}, "press enter")
    assert "private ydotool daemon" in result
    assert "install-ydotoold-system.sh" in result
