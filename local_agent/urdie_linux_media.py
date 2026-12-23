#!/usr/bin/env python3
"""
ULTRON Real-Time Desktop Intelligence Engine (URDIE) — Linux-Native Companion Module.

Additive module designed for Ubuntu 26.04 LTS (GNOME / Wayland).
- Does NOT replace local_agent/ultron_linux_agent.py or modify src/ultron/.
- Does NOT use macOS-only APIs (no ScreenCaptureKit, Quartz CGEvent, IOKit, AXUIElement).
- Does NOT bypass Wayland security restrictions or require unrestricted root access.
- Honestly reports available vs missing Linux capabilities (PipeWire, GStreamer,
  XDG Desktop Portal, ydotool, AT-SPI, evdev, VAAPI hardware H.264).
"""

from __future__ import annotations

import abc
import dataclasses
import importlib.util
import json
import os
import shutil
import subprocess
import sys
import time
from typing import Any, Callable, Dict, List, Optional, Tuple


# ---------------------------------------------------------------------------
# 1. Monitor Geometry & 0-1000 Normalized Coordinate Mapping
# ---------------------------------------------------------------------------

@dataclasses.dataclass(frozen=True)
class MonitorGeometry:
    monitor_id: str
    name: str
    x: int = 0
    y: int = 0
    width: int = 1920
    height: int = 1080
    scale: float = 1.0
    rotation: int = 0  # 0 | 90 | 180 | 270
    primary: bool = True


def _rotate_normalized(nx: float, ny: float, rotation: int) -> Tuple[float, float]:
    if rotation == 90:
        return (1000.0 - ny, nx)
    if rotation == 180:
        return (1000.0 - nx, 1000.0 - ny)
    if rotation == 270:
        return (ny, 1000.0 - nx)
    return (nx, ny)


def normalized_to_display(
    nx: float,
    ny: float,
    monitor: MonitorGeometry,
    window_bounds: Optional[Tuple[int, int, int, int]] = None,
) -> Dict[str, Any]:
    """Convert normalized 0..1000 coordinates into logical and physical display pixels."""
    if not (0.0 <= nx <= 1000.0 and 0.0 <= ny <= 1000.0):
        raise ValueError(f"Normalized coordinates ({nx}, {ny}) must be within 0..1000.")

    if window_bounds is not None:
        wx, wy, ww, wh = window_bounds
        base_x = max(monitor.x, wx)
        base_y = max(monitor.y, wy)
        base_w = max(1, min(monitor.width, ww))
        base_h = max(1, min(monitor.height, wh))
    else:
        base_x, base_y, base_w, base_h = monitor.x, monitor.y, monitor.width, monitor.height

    rx, ry = _rotate_normalized(nx, ny, monitor.rotation)
    raw_lx = base_x + (rx / 1000.0) * base_w
    raw_ly = base_y + (ry / 1000.0) * base_h
    lx = max(monitor.x, min(monitor.x + monitor.width - 1, round(raw_lx)))
    ly = max(monitor.y, min(monitor.y + monitor.height - 1, round(raw_ly)))
    scale = monitor.scale if monitor.scale > 0 else 1.0
    return {
        "monitor_id": monitor.monitor_id,
        "logical_x": lx,
        "logical_y": ly,
        "physical_x": round(lx * scale),
        "physical_y": round(ly * scale),
        "scale": scale,
        "rotation": monitor.rotation,
        "clamped": (lx != round(raw_lx)) or (ly != round(raw_ly)),
    }


# ---------------------------------------------------------------------------
# 2. Truthful Linux Environment & Capability Probe
# ---------------------------------------------------------------------------

def urdie_environment_probe() -> Dict[str, Any]:
    bins = {
        name: shutil.which(name)
        for name in (
            "pipewire",
            "wireplumber",
            "gst-launch-1.0",
            "gst-inspect-1.0",
            "ffmpeg",
            "ydotool",
            "xdotool",
            "wl-copy",
            "xclip",
            "gdbus",
            "dbus-send",
        )
    }
    py_mods = {
        mod: importlib.util.find_spec(mod) is not None
        for mod in ("gi", "pyatspi", "aiortc", "av", "PIL", "cv2", "mss", "numpy", "evdev")
    }
    wayland_display = os.environ.get("WAYLAND_DISPLAY", "")
    x11_display = os.environ.get("DISPLAY", "")
    raw_session = os.environ.get("XDG_SESSION_TYPE", "").lower()
    if raw_session == "wayland" or wayland_display:
        session_type = "wayland"
    elif raw_session == "x11" or x11_display:
        session_type = "x11"
    else:
        session_type = "headless"

    # Check VAAPI hardware encoder only when gst-inspect-1.0 is present
    vaapi_h264 = False
    if bins["gst-inspect-1.0"]:
        try:
            proc = subprocess.run(
                ["gst-inspect-1.0", "vaapih264enc"],
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
                timeout=2,
                check=False,
            )
            vaapi_h264 = proc.returncode == 0
        except Exception:
            vaapi_h264 = False

    ydotool_socket = _find_ydotool_socket()
    return {
        "session_type": session_type,
        "wayland_display": bool(wayland_display),
        "x11_display": bool(x11_display),
        "binaries": {k: {"available": bool(v), "path": v} for k, v in bins.items()},
        "python_modules": py_mods,
        "ydotool_socket": ydotool_socket,
        "ydotool_socket_ready": bool(ydotool_socket and os.path.exists(ydotool_socket)),
        "capabilities": {
            "pipewire_capture": bool(bins["pipewire"]) and session_type != "headless",
            "xdg_desktop_portal": bool(bins["gdbus"] or bins["dbus-send"]) and session_type != "headless",
            "gstreamer_available": bool(bins["gst-launch-1.0"]),
            "hardware_h264_vaapi": vaapi_h264,
            "atspi_available": py_mods["pyatspi"] and session_type != "headless",
            "evdev_available": py_mods["evdev"] and session_type != "headless",
            "native_overlay_exclusion": False,
        },
        "overlay_exclusion_note": (
            "GNOME/Wayland XDG Desktop Portal does not guarantee native per-window overlay exclusion "
            "across compositor versions; use region masking or in-app overlay isolation."
        ),
    }


def _find_ydotool_socket() -> Optional[str]:
    uid = os.getuid() if hasattr(os, "getuid") else 1000
    candidates = [
        os.environ.get("YDOTOOL_SOCKET", ""),
        f"/run/openultron-ydotoold/{uid}.sock",
        "/run/openultron-ydotoold/1000.sock",
        f"/run/user/{uid}/.ydotool_socket",
    ]
    for path in candidates:
        if path and os.path.exists(path):
            return path
    return candidates[1]


# ---------------------------------------------------------------------------
# 3. GStreamer Media Pipeline Builder (H.264 -> VP8 -> VP9 + Opus)
# ---------------------------------------------------------------------------

def build_gstreamer_video_argv(
    pipewire_node_id: int,
    *,
    width: int = 1280,
    height: int = 720,
    fps: int = 12,
    bitrate_kbps: int = 2500,
    preferred_codec: str = "H264",
    use_vaapi_h264: bool = False,
) -> List[str]:
    """Build a safe shell=False GStreamer argv pipeline for PipeWire capture."""
    safe_fps = max(1, min(60, int(fps)))
    safe_w = max(320, min(3840, int(width)))
    safe_h = max(240, min(2160, int(height)))
    safe_br = max(200, min(20000, int(bitrate_kbps)))
    codec = preferred_codec.upper()

    base = [
        "gst-launch-1.0",
        "-e",
        "pipewiresrc",
        f"path={int(pipewire_node_id)}",
        "do-timestamp=true",
        "!",
        "videoconvert",
        "!",
        "videoscale",
        "!",
        f"video/x-raw,width={safe_w},height={safe_h},framerate={safe_fps}/1",
        "!",
        "queue",
        "max-size-buffers=2",
        "leaky=downstream",
        "!",
    ]
    if codec == "H264":
        if use_vaapi_h264:
            enc = ["vaapih264enc", f"bitrate={safe_br}", "keyframe-period=30", "!", "h264parse", "!", "rtph264pay"]
        else:
            enc = [
                "x264enc",
                "tune=zerolatency",
                "speed-preset=ultrafast",
                f"bitrate={safe_br}",
                "key-int-max=30",
                "!",
                "rtph264pay",
            ]
    elif codec == "VP9":
        enc = ["vp9enc", f"target-bitrate={safe_br * 1000}", "deadline=1", "cpu-used=8", "!", "rtpvp9pay"]
    else:
        enc = ["vp8enc", f"target-bitrate={safe_br * 1000}", "deadline=1", "cpu-used=8", "!", "rtpvp8pay"]
    return base + enc


def build_gstreamer_opus_audio_argv(*, bitrate_bps: int = 48000) -> List[str]:
    """Build a safe shell=False GStreamer argv pipeline for Opus microphone capture."""
    safe_br = max(16000, min(128000, int(bitrate_bps)))
    return [
        "gst-launch-1.0",
        "-e",
        "pulsesrc",
        "!",
        "audioconvert",
        "!",
        "audioresample",
        "!",
        "audio/x-raw,rate=48000,channels=1",
        "!",
        "queue",
        "max-size-buffers=4",
        "leaky=downstream",
        "!",
        "opusenc",
        f"bitrate={safe_br}",
        "audio-type=voice",
        "!",
        "rtpopuspay",
    ]


# ---------------------------------------------------------------------------
# 4. DesktopInputProvider Abstraction (ydotool + XDG/GNOME + AT-SPI fallback)
# ---------------------------------------------------------------------------

APPROVED_LAUNCH_APPS = {
    "firefox": ["firefox"],
    "google-chrome": ["google-chrome"],
    "chromium": ["chromium"],
    "code": ["code"],
    "vscode": ["code"],
    "gnome-terminal": ["gnome-terminal"],
    "terminal": ["gnome-terminal"],
    "nautilus": ["nautilus"],
    "files": ["nautilus"],
    "gedit": ["gedit"],
    "gnome-text-editor": ["gnome-text-editor"],
    "gnome-calculator": ["gnome-calculator"],
    "calculator": ["gnome-calculator"],
    "gnome-control-center": ["gnome-control-center"],
    "settings": ["gnome-control-center"],
}


class DesktopInputProvider(abc.ABC):
    @abc.abstractmethod
    def move_pointer(self, x: int, y: int) -> Dict[str, Any]: ...

    @abc.abstractmethod
    def click(self, x: int, y: int, button: str = "left") -> Dict[str, Any]: ...

    @abc.abstractmethod
    def drag(self, fx: int, fy: int, tx: int, ty: int) -> Dict[str, Any]: ...

    @abc.abstractmethod
    def scroll(self, dy: int, dx: int = 0) -> Dict[str, Any]: ...

    @abc.abstractmethod
    def type_text(self, text: str) -> Dict[str, Any]: ...

    @abc.abstractmethod
    def press_key(self, keycode: str) -> Dict[str, Any]: ...

    @abc.abstractmethod
    def hotkey(self, keycodes: List[str]) -> Dict[str, Any]: ...

    @abc.abstractmethod
    def paste_text(self, text: str) -> Dict[str, Any]: ...

    @abc.abstractmethod
    def launch_application(self, app_id: str) -> Dict[str, Any]: ...

    @abc.abstractmethod
    def switch_workspace(self, direction: str) -> Dict[str, Any]: ...


class YdotoolInputProvider(DesktopInputProvider):
    """Wayland-compatible Linux input provider using ydotool (shell=False, no root)."""

    def __init__(self, socket_path: Optional[str] = None, dry_run: bool = False) -> None:
        self.socket_path = socket_path or _find_ydotool_socket()
        self.dry_run = dry_run
        self._last_synthetic_ts: float = 0.0

    @property
    def last_synthetic_ts(self) -> float:
        return self._last_synthetic_ts

    def _run(self, argv: List[str], timeout: float = 4.0) -> Dict[str, Any]:
        if self.dry_run:
            return {"ok": True, "executed": False, "dry_run": True, "backend": "ydotool-dry-run", "argv": argv}
        if not shutil.which(argv[0]):
            return {"ok": False, "executed": False, "backend": "ydotool-missing", "error": f"{argv[0]} not installed."}
        env = dict(os.environ)
        if self.socket_path:
            env["YDOTOOL_SOCKET"] = self.socket_path
        self._last_synthetic_ts = time.monotonic()
        try:
            proc = subprocess.run(argv, env=env, capture_output=True, text=True, timeout=timeout, check=False)
            return {
                "ok": proc.returncode == 0,
                "executed": proc.returncode == 0,
                "backend": "ydotool",
                "returncode": proc.returncode,
                "stderr": proc.stderr.strip()[:240],
            }
        except Exception as exc:
            return {"ok": False, "executed": False, "backend": "ydotool", "error": str(exc)}

    def move_pointer(self, x: int, y: int) -> Dict[str, Any]:
        return self._run(["ydotool", "mousemove", "--absolute", "-x", str(int(x)), "-y", str(int(y))])

    def click(self, x: int, y: int, button: str = "left") -> Dict[str, Any]:
        btn_map = {"left": "0xC0", "right": "0xC1", "middle": "0xC2"}
        code = btn_map.get(button.lower(), "0xC0")
        mv = self.move_pointer(x, y)
        if not mv["ok"]:
            return mv
        return self._run(["ydotool", "click", code])

    def drag(self, fx: int, fy: int, tx: int, ty: int) -> Dict[str, Any]:
        steps = [
            ["ydotool", "mousemove", "--absolute", "-x", str(int(fx)), "-y", str(int(fy))],
            ["ydotool", "click", "0x40"],
            ["ydotool", "mousemove", "--absolute", "-x", str(int(tx)), "-y", str(int(ty))],
            ["ydotool", "click", "0x80"],
        ]
        for argv in steps:
            res = self._run(argv)
            if not res["ok"]:
                return res
        return {"ok": True, "executed": not self.dry_run, "backend": "ydotool", "detail": f"drag {fx},{fy}->{tx},{ty}"}

    def scroll(self, dy: int, dx: int = 0) -> Dict[str, Any]:
        return self._run(["ydotool", "mousemove", "--wheel", "-x", str(int(dx)), "-y", str(int(dy))])

    def type_text(self, text: str) -> Dict[str, Any]:
        safe_text = text.replace("\x00", "")[:2000]
        return self._run(["ydotool", "type", "--", safe_text])

    def press_key(self, keycode: str) -> Dict[str, Any]:
        if not keycode.isdigit():
            return {"ok": False, "executed": False, "error": "ydotool press_key expects numeric Linux evdev keycode."}
        return self._run(["ydotool", "key", f"{keycode}:1", f"{keycode}:0"])

    def hotkey(self, keycodes: List[str]) -> Dict[str, Any]:
        if not keycodes or not all(k.isdigit() for k in keycodes):
            return {"ok": False, "executed": False, "error": "ydotool hotkey expects numeric Linux evdev keycodes."}
        downs = [f"{k}:1" for k in keycodes]
        ups = [f"{k}:0" for k in reversed(keycodes)]
        return self._run(["ydotool", "key"] + downs + ups)

    def paste_text(self, text: str) -> Dict[str, Any]:
        if self.dry_run:
            return {"ok": True, "executed": False, "dry_run": True, "backend": "wl-copy+ydotool"}
        if not shutil.which("wl-copy"):
            return {"ok": False, "executed": False, "error": "wl-copy is required for Wayland clipboard paste."}
        try:
            subprocess.run(["wl-copy"], input=text, text=True, timeout=3, check=True)
        except Exception as exc:
            return {"ok": False, "executed": False, "error": f"Clipboard write failed: {exc}"}
        return self.hotkey(["29", "47"])  # Ctrl+V

    def launch_application(self, app_id: str) -> Dict[str, Any]:
        key = app_id.strip().lower()
        argv = APPROVED_LAUNCH_APPS.get(key)
        if not argv:
            return {"ok": False, "executed": False, "error": f"Application '{app_id}' is not in the approved allowlist."}
        if self.dry_run:
            return {"ok": True, "executed": False, "dry_run": True, "argv": argv}
        if not shutil.which(argv[0]):
            return {"ok": False, "executed": False, "error": f"Binary '{argv[0]}' not found."}
        try:
            subprocess.Popen(argv, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, start_new_session=True)
            return {"ok": True, "executed": True, "backend": "xdg-launch", "app": key}
        except Exception as exc:
            return {"ok": False, "executed": False, "error": str(exc)}

    def switch_workspace(self, direction: str) -> Dict[str, Any]:
        if direction not in ("left", "right"):
            return {"ok": False, "executed": False, "error": "direction must be 'left' or 'right'."}
        # GNOME default: Ctrl+Alt+Left (105) / Right (106)
        arrow = "105" if direction == "left" else "106"
        return self.hotkey(["29", "56", arrow])


# ---------------------------------------------------------------------------
# 5. User Interruption / Takeover Monitor (Honest Origin Confidence)
# ---------------------------------------------------------------------------

class LocalInputInterruptMonitor:
    """Tracks physical vs synthetic input timestamps with honest confidence reporting."""

    def __init__(
        self,
        on_takeover: Callable[[str, str], None],
        synthetic_grace_sec: float = 0.25,
    ) -> None:
        self._on_takeover = on_takeover
        self._synthetic_grace_sec = max(0.05, min(2.0, synthetic_grace_sec))
        self._last_synthetic_ts = 0.0
        self.evdev_available = importlib.util.find_spec("evdev") is not None

    def mark_synthetic_input(self, ts: Optional[float] = None) -> None:
        self._last_synthetic_ts = ts if ts is not None else time.monotonic()

    def process_input_event(self, origin: str, ts: Optional[float] = None, *, is_hardware_device: bool = False) -> bool:
        """Return True if a physical user takeover was triggered."""
        now = ts if ts is not None else time.monotonic()
        if not is_hardware_device and (now - self._last_synthetic_ts) <= self._synthetic_grace_sec:
            return False
        confidence = "hardware" if is_hardware_device and self.evdev_available else "heuristic"
        self._on_takeover(origin, confidence)
        return True


def _main(argv: List[str]) -> int:
    if "--probe" in argv:
        print(json.dumps(urdie_environment_probe(), indent=2))
        return 0
    if "--benchmark" in argv:
        m = MonitorGeometry(monitor_id="primary-0", name="Primary", width=1920, height=1080, scale=1.25)
        t0 = time.perf_counter()
        for i in range(1000):
            normalized_to_display(float(i % 1000), float((i * 3) % 1000), m)
        coord_ms = (time.perf_counter() - t0) * 1000.0
        print(json.dumps({
            "coordinate_maps": 1000,
            "total_ms": round(coord_ms, 3),
            "avg_us_per_map": round((coord_ms * 1000.0) / 1000.0, 3),
            "probe": urdie_environment_probe()["capabilities"],
        }, indent=2))
        return 0
    print(json.dumps({"ok": True, "module": "urdie_linux_media", "usage": ["--probe", "--benchmark"]}))
    return 0


if __name__ == "__main__":
    raise SystemExit(_main(sys.argv[1:]))
