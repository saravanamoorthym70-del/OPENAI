#!/usr/bin/env python3
"""ULTRON Live Wayland Screen Overlay Renderer (Phase 4).

Lightweight, strictly read-only, transparent, click-through desktop overlay
using GTK4 + gtk4-layer-shell when available in a GNOME/Wayland session,
with clean graceful fallback and structured snapshot rendering when headless.

Polls:
  - GET /v1/realtime/environment  (active user overlay payload)
  - GET /v1/uae/tasks/:taskId     (task-scoped overlay + needs_confirmation)

Never injects input, steals focus, or captures credentials.
"""

from __future__ import annotations

import argparse
import dataclasses
import importlib.util
import json
import logging
import math
import os
import threading
import time
from typing import Any, Callable, Dict, List, Optional, Tuple
from urllib.error import HTTPError, URLError
from urllib.request import Request, urlopen

logger = logging.getLogger("ultron.overlay_renderer")

NORMAL_BOX_COLOR = "#34e1a1"
CONFIRM_BOX_COLOR = "#ff9f1c"
CONFIRM_BORDER_COLOR = "#ff4d4f"


@dataclasses.dataclass(frozen=True)
class OverlayRenderBox:
    step_id: str
    tool_id: str
    label: str
    px: int
    py: int
    pw: int
    ph: int
    status: str
    requires_confirmation: bool
    confirmation_highlight: bool
    border_color: str
    border_width: int
    dashed: bool
    badge_text: str


@dataclasses.dataclass(frozen=True)
class OverlayRenderFrame:
    timestamp: float
    active_window: Optional[str]
    monitor_width: int
    monitor_height: int
    needs_confirmation: bool
    confirmation_highlight_border: Optional[Dict[str, Any]]
    boxes: List[OverlayRenderBox]
    highlight_labels: List[str]
    pending_confirmations: List[Dict[str, Any]]


def detect_overlay_capabilities() -> Dict[str, Any]:
    """Honestly detect GTK4 + gtk4-layer-shell + Wayland/X11 display readiness."""
    has_gi = importlib.util.find_spec("gi") is not None
    has_cairo = importlib.util.find_spec("cairo") is not None
    wayland_display = bool(os.environ.get("WAYLAND_DISPLAY", "").strip())
    x11_display = bool(os.environ.get("DISPLAY", "").strip())
    gtk4_ready = False
    layer_shell_ready = False
    detail = "Headless or PyGObject (gi) not installed; using non-GUI snapshot fallback."

    if has_gi:
        try:
            import gi  # type: ignore

            gi.require_version("Gtk", "4.0")
            from gi.repository import Gtk  # type: ignore  # noqa: F401

            gtk4_ready = True
            try:
                gi.require_version("Gtk4LayerShell", "1.0")
                from gi.repository import Gtk4LayerShell  # type: ignore  # noqa: F401

                layer_shell_ready = True
                detail = "GTK4 + Gtk4LayerShell available."
            except Exception as exc:
                detail = f"GTK4 available without Gtk4LayerShell ({exc}); layer-shell disabled."
        except Exception as exc:
            detail = f"GTK4 unavailable ({exc}); using headless fallback."

    gui_possible = gtk4_ready and (wayland_display or x11_display)
    return {
        "ok": True,
        "has_gi": has_gi,
        "has_cairo": has_cairo,
        "gtk4_ready": gtk4_ready,
        "layer_shell_ready": layer_shell_ready,
        "wayland_display": wayland_display,
        "x11_display": x11_display,
        "gui_possible": gui_possible,
        "mode": "gtk4-layer-shell" if (gui_possible and layer_shell_ready) else ("gtk4-window" if gui_possible else "headless-fallback"),
        "detail": detail,
    }


def _finite_float(val: Any, default: float) -> float:
    if isinstance(val, bool) or not isinstance(val, (int, float)) or not math.isfinite(float(val)):
        return default
    return float(val)


def normalized_box_to_monitor_pixels(
    box: Dict[str, Any],
    normalized_bounds: Optional[Dict[str, Any]] = None,
    monitor_width: int = 1920,
    monitor_height: int = 1080,
    monitor_x: int = 0,
    monitor_y: int = 0,
) -> Tuple[int, int, int, int]:
    """Convert normalized (0..1000) box coordinates into clamped active monitor pixels."""
    mw = max(320, int(monitor_width))
    mh = max(240, int(monitor_height))
    mx = int(monitor_x)
    my = int(monitor_y)

    bounds = normalized_bounds or {}
    min_x = _finite_float(bounds.get("minX"), 0.0)
    min_y = _finite_float(bounds.get("minY"), 0.0)
    max_x = _finite_float(bounds.get("maxX"), 1000.0)
    max_y = _finite_float(bounds.get("maxY"), 1000.0)
    span_x = max(1.0, max_x - min_x)
    span_y = max(1.0, max_y - min_y)

    raw_x = _finite_float(box.get("x"), min_x)
    raw_y = _finite_float(box.get("y"), min_y)
    raw_w = max(1.0, _finite_float(box.get("w"), 48.0))
    raw_h = max(1.0, _finite_float(box.get("h"), 32.0))

    clamped_nx = max(min_x, min(max_x, raw_x))
    clamped_ny = max(min_y, min(max_y, raw_y))
    clamped_nw = max(1.0, min(span_x, raw_w))
    clamped_nh = max(1.0, min(span_y, raw_h))

    rel_x = (clamped_nx - min_x) / span_x
    rel_y = (clamped_ny - min_y) / span_y
    rel_w = clamped_nw / span_x
    rel_h = clamped_nh / span_y

    px = mx + max(0, min(mw - 1, int(round(rel_x * (mw - 1)))))
    py = my + max(0, min(mh - 1, int(round(rel_y * (mh - 1)))))
    pw = max(1, min((mx + mw) - px, int(round(rel_w * mw))))
    ph = max(1, min((my + mh) - py, int(round(rel_h * mh))))
    return px, py, pw, ph


def build_render_frame(
    payload: Dict[str, Any],
    *,
    monitor_width: Optional[int] = None,
    monitor_height: Optional[int] = None,
    monitor_x: int = 0,
    monitor_y: int = 0,
) -> OverlayRenderFrame:
    """Transform a backend overlay response into monitor-pixel render instructions."""
    overlay = payload.get("overlay") if isinstance(payload.get("overlay"), dict) else payload
    if not isinstance(overlay, dict):
        overlay = {}
    task = payload.get("task") if isinstance(payload.get("task"), dict) else {}

    res = overlay.get("screenResolution") if isinstance(overlay.get("screenResolution"), dict) else {}
    mw = int(monitor_width or res.get("width") or 1920)
    mh = int(monitor_height or res.get("height") or 1080)
    mw = max(320, mw)
    mh = max(240, mh)

    bounds = overlay.get("normalizedBounds") if isinstance(overlay.get("normalizedBounds"), dict) else {
        "minX": 0,
        "minY": 0,
        "maxX": 1000,
        "maxY": 1000,
    }
    pending = overlay.get("pendingConfirmations")
    pending_list = [p for p in pending if isinstance(p, dict)] if isinstance(pending, list) else []

    raw_boxes = overlay.get("targetBoxes")
    box_items = [b for b in raw_boxes if isinstance(b, dict)] if isinstance(raw_boxes, list) else []

    needs_confirmation = bool(
        payload.get("needs_confirmation")
        or task.get("needs_confirmation")
        or len(pending_list) > 0
        or any(
            bool(b.get("requiresConfirmation")) and str(b.get("status", "")) == "awaiting_approval"
            for b in box_items
        )
    )

    boxes: List[OverlayRenderBox] = []
    for item in box_items:
        px, py, pw, ph = normalized_box_to_monitor_pixels(
            item,
            normalized_bounds=bounds,
            monitor_width=mw,
            monitor_height=mh,
            monitor_x=monitor_x,
            monitor_y=monitor_y,
        )
        status = str(item.get("status") or "pending")
        req_confirm = bool(item.get("requiresConfirmation"))
        confirm_highlight = needs_confirmation and (req_confirm or status == "awaiting_approval")
        raw_label = str(item.get("label") or item.get("toolId") or "Action").strip()[:80]
        badge = "CONFIRM REQUIRED" if confirm_highlight else status.upper()
        boxes.append(
            OverlayRenderBox(
                step_id=str(item.get("stepId") or ""),
                tool_id=str(item.get("toolId") or ""),
                label=raw_label,
                px=px,
                py=py,
                pw=pw,
                ph=ph,
                status=status,
                requires_confirmation=req_confirm,
                confirmation_highlight=confirm_highlight,
                border_color=CONFIRM_BOX_COLOR if confirm_highlight else NORMAL_BOX_COLOR,
                border_width=4 if confirm_highlight else 2,
                dashed=confirm_highlight,
                badge_text=badge,
            )
        )

    highlight_border: Optional[Dict[str, Any]] = None
    if needs_confirmation:
        first_reason = str(pending_list[0].get("reason") or "Level-2 confirmation required before action.") if pending_list else "Level-2 action paused for confirmation."
        highlight_border = {
            "x": monitor_x + 2,
            "y": monitor_y + 2,
            "width": mw - 4,
            "height": mh - 4,
            "color": CONFIRM_BORDER_COLOR,
            "stroke_width": 6,
            "banner": f"ULTRON PAUSED — CONFIRMATION REQUIRED: {first_reason[:96]}",
        }

    labels = overlay.get("highlightLabels")
    clean_labels = [str(l)[:120] for l in labels if isinstance(l, str) and l.strip()] if isinstance(labels, list) else []
    active_win = overlay.get("activeWindow")
    return OverlayRenderFrame(
        timestamp=time.time(),
        active_window=str(active_win)[:160] if isinstance(active_win, str) and active_win else None,
        monitor_width=mw,
        monitor_height=mh,
        needs_confirmation=needs_confirmation,
        confirmation_highlight_border=highlight_border,
        boxes=boxes,
        highlight_labels=clean_labels,
        pending_confirmations=pending_list,
    )


class OverlayEndpointClient:
    """Read-only HTTP client polling /v1/realtime/environment or /v1/uae/tasks/:taskId."""

    def __init__(
        self,
        backend_url: str = "http://127.0.0.1:3000",
        *,
        auth_token: str = "",
        task_id: Optional[str] = None,
        timeout_s: float = 2.0,
    ) -> None:
        self.backend_url = backend_url.rstrip("/")
        self.auth_token = auth_token.strip()
        self.task_id = task_id.strip() if task_id else None
        self.timeout_s = max(0.3, float(timeout_s))

    def target_url(self) -> str:
        if self.task_id:
            return f"{self.backend_url}/v1/uae/tasks/{self.task_id}"
        return f"{self.backend_url}/v1/realtime/environment"

    def fetch(self) -> Tuple[bool, Optional[Dict[str, Any]], Optional[str]]:
        url = self.target_url()
        headers = {"Accept": "application/json"}
        if self.auth_token:
            headers["Authorization"] = f"Bearer {self.auth_token}"
        req = Request(url, headers=headers, method="GET")
        try:
            with urlopen(req, timeout=self.timeout_s) as resp:
                raw = resp.read().decode("utf-8", errors="replace")
                parsed = json.loads(raw)
                if isinstance(parsed, dict):
                    return True, parsed, None
                return False, None, "Invalid JSON overlay response."
        except HTTPError as exc:
            return False, None, f"HTTP {exc.code} from {url}"
        except URLError as exc:
            return False, None, f"Connection error polling {url}: {exc.reason}"
        except Exception as exc:
            return False, None, f"Overlay poll error: {exc}"


class WaylandOverlayRenderer:
    """Click-through Wayland overlay renderer with automatic headless fallback."""

    def __init__(
        self,
        client: Optional[OverlayEndpointClient] = None,
        *,
        monitor_width: int = 1920,
        monitor_height: int = 1080,
        monitor_x: int = 0,
        monitor_y: int = 0,
        poll_interval_s: float = 0.25,
        on_frame: Optional[Callable[[OverlayRenderFrame], None]] = None,
    ) -> None:
        self.client = client or OverlayEndpointClient()
        self.monitor_width = max(320, int(monitor_width))
        self.monitor_height = max(240, int(monitor_height))
        self.monitor_x = int(monitor_x)
        self.monitor_y = int(monitor_y)
        self.poll_interval_s = max(0.1, float(poll_interval_s))
        self.on_frame = on_frame
        self.capabilities = detect_overlay_capabilities()
        self._lock = threading.Lock()
        self._latest_frame: Optional[OverlayRenderFrame] = None
        self._last_error: Optional[str] = None
        self._stop_event = threading.Event()
        self._poll_thread: Optional[threading.Thread] = None

    def get_latest_frame(self) -> Optional[OverlayRenderFrame]:
        with self._lock:
            return self._latest_frame

    def get_status(self) -> Dict[str, Any]:
        with self._lock:
            frame = self._latest_frame
            err = self._last_error
        return {
            "ok": True,
            "capabilities": self.capabilities,
            "target_url": self.client.target_url(),
            "last_error": err,
            "has_frame": frame is not None,
            "needs_confirmation": frame.needs_confirmation if frame else False,
            "box_count": len(frame.boxes) if frame else 0,
        }

    def update_from_payload(self, payload: Dict[str, Any]) -> OverlayRenderFrame:
        frame = build_render_frame(
            payload,
            monitor_width=self.monitor_width,
            monitor_height=self.monitor_height,
            monitor_x=self.monitor_x,
            monitor_y=self.monitor_y,
        )
        with self._lock:
            prev_confirm = self._latest_frame.needs_confirmation if self._latest_frame else None
            self._latest_frame = frame
            self._last_error = None
        if frame.needs_confirmation and prev_confirm is not True:
            logger.warning("Overlay entering confirmation-paused state (%d box(es)).", len(frame.boxes))
        if self.on_frame:
            self.on_frame(frame)
        return frame

    def poll_once(self) -> Optional[OverlayRenderFrame]:
        ok, payload, err = self.client.fetch()
        if not ok or not payload:
            with self._lock:
                self._last_error = err
            logger.debug("Overlay poll skipped: %s", err)
            return None
        return self.update_from_payload(payload)

    def start_polling(self) -> None:
        if self._poll_thread and self._poll_thread.is_alive():
            return
        self._stop_event.clear()

        def _loop() -> None:
            while not self._stop_event.is_set():
                self.poll_once()
                self._stop_event.wait(timeout=self.poll_interval_s)

        self._poll_thread = threading.Thread(target=_loop, name="ultron-overlay-poll", daemon=True)
        self._poll_thread.start()

    def stop(self) -> None:
        self._stop_event.set()

    def run_gui_if_available(self, max_seconds: Optional[float] = None) -> Dict[str, Any]:
        """Run transparent click-through GTK4/LayerShell loop if display exists; else headless poll."""
        if not self.capabilities.get("gui_possible"):
            logger.info("Running overlay in headless fallback mode: %s", self.capabilities.get("detail"))
            self.poll_once()
            return self.get_status()

        import gi  # type: ignore

        gi.require_version("Gtk", "4.0")
        from gi.repository import Gdk, GLib, Gtk  # type: ignore

        use_layer_shell = bool(self.capabilities.get("layer_shell_ready"))
        LayerShell = None
        if use_layer_shell:
            gi.require_version("Gtk4LayerShell", "1.0")
            from gi.repository import Gtk4LayerShell as LayerShell  # type: ignore

        try:
            import cairo  # type: ignore
        except Exception:
            cairo = None  # type: ignore

        app = Gtk.Application(application_id="ai.openultron.OverlayRenderer")
        renderer = self

        def _hex_to_rgb(hex_color: str) -> Tuple[float, float, float]:
            clean = hex_color.lstrip("#")
            if len(clean) == 6:
                return tuple(int(clean[i : i + 2], 16) / 255.0 for i in (0, 2, 4))  # type: ignore
            return (0.2, 0.88, 0.63)

        def _draw_cb(_area: Any, cr: Any, width: int, height: int) -> None:
            frame = renderer.get_latest_frame()
            cr.set_operator(1)  # CLEAR / transparent background
            cr.paint()
            cr.set_operator(2)  # OVER
            if not frame:
                return
            if frame.confirmation_highlight_border:
                b = frame.confirmation_highlight_border
                r, g, bl = _hex_to_rgb(b["color"])
                cr.set_source_rgba(r, g, bl, 0.92)
                cr.set_line_width(float(b["stroke_width"]))
                cr.rectangle(3, 3, max(1, width - 6), max(1, height - 6))
                cr.stroke()
            for box in frame.boxes:
                r, g, bl = _hex_to_rgb(box.border_color)
                cr.set_source_rgba(r, g, bl, 0.95)
                cr.set_line_width(float(box.border_width))
                if box.dashed:
                    cr.set_dash([8.0, 5.0])
                else:
                    cr.set_dash([])
                cr.rectangle(box.px, box.py, box.pw, box.ph)
                cr.stroke()
                cr.set_dash([])
                cr.select_font_face("Sans", 0, 1)
                cr.set_font_size(13.0)
                cr.move_to(box.px + 4, max(16, box.py - 6))
                cr.show_text(f"{box.label} [{box.badge_text}]")

        def _on_activate(gtk_app: Any) -> None:
            win = Gtk.ApplicationWindow(application=gtk_app)
            win.set_decorated(False)
            win.set_can_target(False)
            win.set_focusable(False)
            if use_layer_shell and LayerShell is not None:
                LayerShell.init_for_window(win)
                LayerShell.set_layer(win, LayerShell.Layer.OVERLAY)
                LayerShell.set_keyboard_mode(win, LayerShell.KeyboardMode.NONE)
                for edge in (
                    LayerShell.Edge.TOP,
                    LayerShell.Edge.BOTTOM,
                    LayerShell.Edge.LEFT,
                    LayerShell.Edge.RIGHT,
                ):
                    LayerShell.set_anchor(win, edge, True)
                LayerShell.set_exclusive_zone(win, -1)

            area = Gtk.DrawingArea()
            area.set_can_target(False)
            area.set_draw_func(_draw_cb)
            win.set_child(area)
            win.present()

            # Click-through empty input region on Wayland surface
            surface = win.get_surface()
            if surface is not None and cairo is not None and hasattr(surface, "set_input_region"):
                surface.set_input_region(cairo.Region())

            def _tick() -> bool:
                renderer.poll_once()
                area.queue_draw()
                return not renderer._stop_event.is_set()

            GLib.timeout_add(int(renderer.poll_interval_s * 1000), _tick)
            if max_seconds is not None and max_seconds > 0:
                GLib.timeout_add(int(max_seconds * 1000), lambda: (gtk_app.quit(), False)[1])

        app.connect("activate", _on_activate)
        app.run(None)
        return self.get_status()


def main(argv: Optional[List[str]] = None) -> int:
    parser = argparse.ArgumentParser(description="ULTRON Live Wayland Screen Overlay Renderer")
    parser.add_argument("--url", default=os.environ.get("ULTRON_BASE_URL", "http://127.0.0.1:3000"))
    parser.add_argument("--task-id", default=None)
    parser.add_argument("--token", default=os.environ.get("ULTRON_API_TOKEN", ""))
    parser.add_argument("--probe", action="store_true", help="Print overlay capabilities and exit.")
    parser.add_argument("--once", action="store_true", help="Poll once and print render frame summary.")
    args = parser.parse_args(argv)

    logging.basicConfig(level=logging.INFO, format="[%(name)s] %(levelname)s: %(message)s")
    if args.probe:
        print(json.dumps(detect_overlay_capabilities(), indent=2))
        return 0

    client = OverlayEndpointClient(backend_url=args.url, auth_token=args.token, task_id=args.task_id)
    renderer = WaylandOverlayRenderer(client=client)
    if args.once:
        frame = renderer.poll_once()
        print(json.dumps({
            "status": renderer.get_status(),
            "frame": dataclasses.asdict(frame) if frame else None,
        }, indent=2))
        return 0
    renderer.run_gui_if_available()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
