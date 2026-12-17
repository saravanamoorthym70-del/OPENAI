"""Transient, click-through guidance layer for GNOME/XWayland.

The overlay reads only short-lived guidance JSON from the current user's
runtime directory. It never captures the screen, accepts input, or calls the
model. On Wayland it uses XWayland so GNOME can place it above normal windows.
"""

from __future__ import annotations

import json
import os
from pathlib import Path

import gi

# Some Ubuntu minimal installs ship GTK3 and pycairo without the tiny PyGObject
# Cairo bridge. Permit a per-user copy installed by install-linux-guidance.sh.
_USER_GI = Path.home() / ".local/share/openultron/python/gi"
if _USER_GI.is_dir() and str(_USER_GI) not in gi.__path__:
    gi.__path__.append(str(_USER_GI))

gi.require_version("Gdk", "3.0")
gi.require_version("GLib", "2.0")
gi.require_version("Gtk", "3.0")
gi.require_foreign("cairo")
from gi.repository import Gdk, GLib, Gtk  # noqa: E402


def _state_path() -> Path:
    runtime = Path(os.environ.get("XDG_RUNTIME_DIR", f"/run/user/{os.getuid()}"))
    return runtime / "openultron-guidance.json"


class GuidanceOverlay:
    def __init__(self) -> None:
        self.state: dict = {}
        self.window = Gtk.Window(type=Gtk.WindowType.TOPLEVEL)
        self.window.set_title("Ultron desktop guidance")
        self.window.set_decorated(False)
        self.window.set_resizable(False)
        self.window.set_accept_focus(False)
        self.window.set_focus_on_map(False)
        self.window.set_skip_taskbar_hint(True)
        self.window.set_skip_pager_hint(True)
        self.window.set_type_hint(Gdk.WindowTypeHint.DOCK)
        self.window.set_keep_above(True)
        self.window.set_app_paintable(True)
        screen = self.window.get_screen()
        visual = screen.get_rgba_visual() if screen else None
        if visual:
            self.window.set_visual(visual)
        self.window.connect("draw", self.draw)
        self.window.connect("realize", self.realized)
        self.resize_to_primary()
        GLib.timeout_add(180, self.refresh)

    def resize_to_primary(self) -> None:
        screen = Gdk.Screen.get_default()
        if not screen:
            return
        monitor = screen.get_primary_monitor()
        rect = screen.get_monitor_geometry(monitor)
        self.window.set_default_size(rect.width, rect.height)
        self.window.move(rect.x, rect.y)

    def realized(self, _window: Gtk.Window) -> None:
        gdk_window = self.window.get_window()
        if gdk_window:
            gdk_window.set_pass_through(True)
            gdk_window.set_keep_above(True)

    def refresh(self) -> bool:
        try:
            data = json.loads(_state_path().read_text(encoding="utf-8"))
            self.state = data if isinstance(data, dict) and data.get("visible") else {}
        except (OSError, ValueError, TypeError):
            self.state = {}
        self.window.queue_draw()
        return True

    @staticmethod
    def rounded_rect(ctx, x: float, y: float, w: float, h: float, radius: float) -> None:
        ctx.new_sub_path()
        ctx.arc(x + w - radius, y + radius, radius, -1.5708, 0)
        ctx.arc(x + w - radius, y + h - radius, radius, 0, 1.5708)
        ctx.arc(x + radius, y + h - radius, radius, 1.5708, 3.14159)
        ctx.arc(x + radius, y + radius, radius, 3.14159, 4.71239)
        ctx.close_path()

    def draw(self, _widget, ctx) -> bool:
        data = self.state
        ctx.set_operator(0)  # CLEAR: leave the entire desktop transparent
        ctx.paint()
        ctx.set_operator(2)  # OVER
        if not data:
            return False

        text = str(data.get("text", ""))[:600]
        label = str(data.get("label", ""))[:80]
        screen = Gdk.Screen.get_default()
        monitor = screen.get_primary_monitor() if screen else 0
        rect = screen.get_monitor_geometry(monitor) if screen else None
        width = rect.width if rect else 1280
        height = rect.height if rect else 720

        if text:
            card_w = min(720, width - 48)
            lines = []
            for paragraph in text.splitlines() or [text]:
                words, line = paragraph.split(), ""
                for word in words:
                    candidate = f"{line} {word}".strip()
                    if len(candidate) > 82 and line:
                        lines.append(line)
                        line = word
                    else:
                        line = candidate
                if line:
                    lines.append(line)
            lines = lines[:7]
            card_h = 52 + len(lines) * 22
            x, y = (width - card_w) / 2, 30
            self.rounded_rect(ctx, x, y, card_w, card_h, 14)
            ctx.set_source_rgba(0.025, 0.018, 0.035, 0.91)
            ctx.fill_preserve()
            ctx.set_source_rgba(0.67, 0.39, 1.0, 0.9)
            ctx.set_line_width(2)
            ctx.stroke()
            ctx.select_font_face("Sans", 0, 1)
            ctx.set_font_size(13)
            ctx.set_source_rgba(0.75, 0.51, 1.0, 1)
            ctx.move_to(x + 18, y + 23)
            ctx.show_text("ULTRON GUIDANCE")
            ctx.set_source_rgba(1, 0.94, 0.94, 1)
            ctx.set_font_size(15)
            for i, line in enumerate(lines):
                ctx.move_to(x + 18, y + 48 + i * 22)
                ctx.show_text(line)

        target = data.get("target")
        if isinstance(target, dict):
            try:
                px = max(0.0, min(1000.0, float(target["x"]))) / 1000 * width
                py = max(0.0, min(1000.0, float(target["y"]))) / 1000 * height
            except (KeyError, TypeError, ValueError):
                return False
            ctx.arc(px, py, 22, 0, 6.28318)
            ctx.set_source_rgba(0.22, 0.95, 0.66, 0.85)
            ctx.set_line_width(3)
            ctx.stroke()
            ctx.arc(px, py, 4, 0, 6.28318)
            ctx.fill()
            if label:
                ctx.select_font_face("Sans", 0, 1)
                ctx.set_font_size(13)
                ctx.move_to(min(px + 30, width - 180), max(py - 14, 24))
                ctx.show_text(label)
        return False


def main() -> None:
    raise SystemExit(
        "Ultron's desktop overlay is disabled because pointer pass-through cannot be guaranteed on Wayland. "
        "Use the guidance shown inside the Ultron window."
    )


if __name__ == "__main__":
    main()
