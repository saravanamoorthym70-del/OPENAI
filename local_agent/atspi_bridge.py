#!/usr/bin/env python3
"""ULTRON Hybrid AT-SPI Accessibility Tree Bridge (Phase 4).

Strictly read-only, non-blocking OS accessibility bridge for GNOME/Wayland & X11.
- Uses pyatspi (AT-SPI2 over D-Bus) when available, with safe optional fallback.
- Enforces a strict deadline timeout and node/depth caps so slow apps never hang ULTRON.
- Maps all window & interactive element bounding boxes to 0..1000 normalized coordinates.
- Masks password fields and redacts potential credential tokens from accessibility labels.
"""

from __future__ import annotations

import argparse
import importlib.util
import json
import os
import re
import time
from typing import Any, Dict, Iterable, List, Optional, Tuple

INTERACTIVE_ROLES = frozenset(
    {
        "push button",
        "toggle button",
        "check box",
        "radio button",
        "text",
        "entry",
        "password text",
        "menu item",
        "check menu item",
        "radio menu item",
        "link",
        "combo box",
        "page tab",
        "tab",
        "list item",
        "slider",
        "spin button",
        "switch",
        "tool bar",
    }
)

WINDOW_ROLES = frozenset({"frame", "dialog", "window", "application frame"})

_SECRET_RE = [
    (re.compile(r"AIza[0-9A-Za-z_-]{20,}"), "[REDACTED_GOOGLE_KEY]"),
    (re.compile(r"\bsk-[0-9A-Za-z_-]{16,}\b"), "[REDACTED_API_KEY]"),
    (re.compile(r"\bghp_[0-9A-Za-z]{20,}\b"), "[REDACTED_GITHUB_TOKEN]"),
    (re.compile(r"Bearer\s+[A-Za-z0-9._~+/-]+=*", re.IGNORECASE), "Bearer [REDACTED_TOKEN]"),
]


def _redact(text: str) -> str:
    out = text
    for pat, repl in _SECRET_RE:
        out = pat.sub(repl, out)
    return out


def detect_atspi_capabilities() -> Dict[str, Any]:
    has_pyatspi = importlib.util.find_spec("pyatspi") is not None
    wayland_display = bool(os.environ.get("WAYLAND_DISPLAY", "").strip())
    x11_display = bool(os.environ.get("DISPLAY", "").strip())
    dbus_session = bool(os.environ.get("DBUS_SESSION_BUS_ADDRESS", "").strip())
    available = has_pyatspi and dbus_session and (wayland_display or x11_display)
    return {
        "ok": True,
        "read_only": True,
        "has_pyatspi": has_pyatspi,
        "dbus_session": dbus_session,
        "display_present": wayland_display or x11_display,
        "available": available,
        "backend": "pyatspi" if available else "unavailable",
    }


def pixel_bbox_to_normalized(
    x: float,
    y: float,
    w: float,
    h: float,
    screen_width: int = 1920,
    screen_height: int = 1080,
) -> Dict[str, float]:
    """Convert pixel bounding box to clamped 0..1000 normalized coordinates."""
    sw = max(1, int(screen_width))
    sh = max(1, int(screen_height))

    nx = max(0.0, min(1000.0, (float(x) / sw) * 1000.0))
    ny = max(0.0, min(1000.0, (float(y) / sh) * 1000.0))
    nw = max(0.0, min(1000.0 - nx, (max(0.0, float(w)) / sw) * 1000.0))
    nh = max(0.0, min(1000.0 - ny, (max(0.0, float(h)) / sh) * 1000.0))
    cx = max(0.0, min(1000.0, nx + nw / 2.0))
    cy = max(0.0, min(1000.0, ny + nh / 2.0))
    return {
        "x": round(nx, 2),
        "y": round(ny, 2),
        "w": round(nw, 2),
        "h": round(nh, 2),
        "cx": round(cx, 2),
        "cy": round(cy, 2),
    }


def normalize_atspi_records(
    raw_nodes: Iterable[Dict[str, Any]],
    *,
    screen_width: int = 1920,
    screen_height: int = 1080,
    interactive_only: bool = True,
    max_nodes: int = 80,
) -> Dict[str, Any]:
    """Normalize plain dict AT-SPI records (fallback/DBus/mock) into 0..1000 schema."""
    sw = max(320, int(screen_width))
    sh = max(240, int(screen_height))
    active_window: Optional[Dict[str, Any]] = None
    elements: List[Dict[str, Any]] = []

    for node in raw_nodes:
        if not isinstance(node, dict):
            continue
        role = str(node.get("role") or "").strip().lower()
        app_name = _redact(str(node.get("app") or "Unknown")).strip()[:80]
        raw_name = str(node.get("name") or "").strip()
        is_password = role == "password text"
        name = "[REDACTED_PASSWORD_FIELD]" if is_password else _redact(raw_name)[:140]
        focused = bool(node.get("focused", False))

        bx = float(node.get("x", 0) or 0)
        by = float(node.get("y", 0) or 0)
        bw = float(node.get("w", node.get("width", 0)) or 0)
        bh = float(node.get("h", node.get("height", 0)) or 0)
        has_box = bw > 0 and bh > 0
        bbox_norm = pixel_bbox_to_normalized(bx, by, bw, bh, sw, sh) if has_box else None

        if role in WINDOW_ROLES and (focused or active_window is None):
            active_window = {
                "app": app_name,
                "title": name,
                "role": role,
                "focused": focused,
                "bbox_px": {"x": int(round(bx)), "y": int(round(by)), "w": int(round(bw)), "h": int(round(bh))}
                if has_box
                else None,
                "bbox_norm": bbox_norm,
            }

        is_interactive = role in INTERACTIVE_ROLES or bool(node.get("interactive"))
        if interactive_only and not is_interactive:
            continue
        if not name and not has_box:
            continue
        elements.append(
            {
                "app": app_name,
                "role": role or "unknown",
                "label": name,
                "interactive": is_interactive,
                "focused": focused,
                "bbox_px": {"x": int(round(bx)), "y": int(round(by)), "w": int(round(bw)), "h": int(round(bh))}
                if has_box
                else None,
                "bbox_norm": bbox_norm,
            }
        )
        if len(elements) >= max(1, int(max_nodes)):
            break

    return {
        "ok": True,
        "read_only": True,
        "backend": "normalized-records",
        "active_window": active_window,
        "screen_resolution": {"width": sw, "height": sh},
        "normalized_bounds": {"minX": 0, "minY": 0, "maxX": 1000, "maxY": 1000},
        "elements": elements,
        "count": len(elements),
    }


def _read_pyatspi_extents(node: Any, pyatspi_mod: Any) -> Optional[Tuple[int, int, int, int]]:
    try:
        comp = node.queryComponent()
        coord_type = getattr(pyatspi_mod, "DESKTOP_COORDS", 0)
        ext = comp.getExtents(coord_type)
        if ext.width > 0 and ext.height > 0:
            return int(ext.x), int(ext.y), int(ext.width), int(ext.height)
    except Exception:
        return None
    return None


def _is_focused(node: Any, pyatspi_mod: Any) -> bool:
    try:
        st = node.getState()
        focused_state = getattr(pyatspi_mod, "STATE_FOCUSED", None)
        active_state = getattr(pyatspi_mod, "STATE_ACTIVE", None)
        return bool(
            (focused_state is not None and st.contains(focused_state))
            or (active_state is not None and st.contains(active_state))
        )
    except Exception:
        return False


def inspect_accessibility_tree(
    *,
    screen_width: int = 1920,
    screen_height: int = 1080,
    timeout_s: float = 0.8,
    max_nodes: int = 80,
    max_depth: int = 5,
    interactive_only: bool = True,
    desktop_override: Any = None,
    pyatspi_override: Any = None,
) -> Dict[str, Any]:
    """Read-only, bounded-timeout inspection of active window and UI elements."""
    started = time.monotonic()
    deadline = started + max(0.05, min(5.0, float(timeout_s)))
    sw = max(320, int(screen_width))
    sh = max(240, int(screen_height))

    pyatspi_mod = pyatspi_override
    if pyatspi_mod is None:
        if importlib.util.find_spec("pyatspi") is None and desktop_override is None:
            return {
                "ok": True,
                "read_only": True,
                "available": False,
                "backend": "unavailable",
                "active_window": None,
                "screen_resolution": {"width": sw, "height": sh},
                "normalized_bounds": {"minX": 0, "minY": 0, "maxX": 1000, "maxY": 1000},
                "elements": [],
                "count": 0,
                "truncated": False,
                "elapsed_ms": round((time.monotonic() - started) * 1000.0, 2),
                "message": "pyatspi not installed or headless session; returning empty read-only fallback.",
            }
        if desktop_override is None:
            try:
                import pyatspi as _pyatspi  # type: ignore

                pyatspi_mod = _pyatspi
            except Exception as exc:
                return {
                    "ok": True,
                    "read_only": True,
                    "available": False,
                    "backend": "unavailable",
                    "active_window": None,
                    "screen_resolution": {"width": sw, "height": sh},
                    "normalized_bounds": {"minX": 0, "minY": 0, "maxX": 1000, "maxY": 1000},
                    "elements": [],
                    "count": 0,
                    "truncated": False,
                    "elapsed_ms": round((time.monotonic() - started) * 1000.0, 2),
                    "message": f"AT-SPI import unavailable ({exc}).",
                }

    try:
        desktop = desktop_override if desktop_override is not None else pyatspi_mod.Registry.getDesktop(0)
    except Exception as exc:
        return {
            "ok": True,
            "read_only": True,
            "available": False,
            "backend": "unavailable",
            "active_window": None,
            "screen_resolution": {"width": sw, "height": sh},
            "normalized_bounds": {"minX": 0, "minY": 0, "maxX": 1000, "maxY": 1000},
            "elements": [],
            "count": 0,
            "truncated": False,
            "elapsed_ms": round((time.monotonic() - started) * 1000.0, 2),
            "message": f"AT-SPI desktop registry unavailable ({exc}).",
        }

    collected_raw: List[Dict[str, Any]] = []
    truncated = False

    def _walk(node: Any, app_name: str, depth: int) -> None:
        nonlocal truncated
        if node is None:
            return
        if time.monotonic() >= deadline or len(collected_raw) >= max_nodes * 2:
            truncated = True
            return
        try:
            role = str(node.getRoleName() or "").strip().lower()
        except Exception:
            role = ""
        try:
            name = str(node.name or "").strip()
        except Exception:
            name = ""
        ext = _read_pyatspi_extents(node, pyatspi_mod)
        focused = _is_focused(node, pyatspi_mod)
        if role in WINDOW_ROLES or role in INTERACTIVE_ROLES or not interactive_only:
            rec: Dict[str, Any] = {
                "app": app_name,
                "role": role,
                "name": name,
                "focused": focused,
            }
            if ext is not None:
                rec["x"], rec["y"], rec["w"], rec["h"] = ext
            collected_raw.append(rec)

        if depth >= max_depth:
            return
        try:
            for child in node:
                if time.monotonic() >= deadline:
                    truncated = True
                    return
                _walk(child, app_name, depth + 1)
                if truncated:
                    return
        except Exception:
            return

    try:
        for app in desktop:
            if time.monotonic() >= deadline:
                truncated = True
                break
            if app is None:
                continue
            try:
                app_name = str(getattr(app, "name", "") or "Unknown")
            except Exception:
                app_name = "Unknown"
            _walk(app, app_name, 0)
            if truncated:
                break
    except Exception:
        pass

    normalized = normalize_atspi_records(
        collected_raw,
        screen_width=sw,
        screen_height=sh,
        interactive_only=interactive_only,
        max_nodes=max_nodes,
    )
    normalized["available"] = True
    normalized["backend"] = "pyatspi"
    normalized["truncated"] = truncated
    normalized["elapsed_ms"] = round((time.monotonic() - started) * 1000.0, 2)
    return normalized


def fuse_visual_with_atspi(
    query: str,
    snapshot: Dict[str, Any],
    visual_candidates: Optional[List[Dict[str, Any]]] = None,
) -> Dict[str, Any]:
    """Fuse OS AT-SPI interactive metadata with visual pixel candidates in 0..1000 bounds."""
    q_norm = re.sub(r"\s+", " ", query.lower()).strip()
    elements = snapshot.get("elements") if isinstance(snapshot.get("elements"), list) else []
    atspi_matches: List[Dict[str, Any]] = []
    for el in elements:
        label = str(el.get("label") or "").lower()
        role = str(el.get("role") or "").lower()
        bbox_norm = el.get("bbox_norm")
        if not q_norm or not bbox_norm:
            continue
        score = 0.0
        if q_norm == label:
            score = 0.96
        elif q_norm in label:
            score = 0.86
        else:
            q_tokens = [t for t in q_norm.split(" ") if t]
            hits = sum(1 for t in q_tokens if t in label or t in role)
            if hits:
                score = min(0.82, 0.45 + (hits / len(q_tokens)) * 0.35)
        if score > 0.4:
            atspi_matches.append(
                {
                    "source": "atspi",
                    "app": el.get("app"),
                    "role": role,
                    "label": el.get("label"),
                    "confidence": round(score, 2),
                    "x": bbox_norm["cx"],
                    "y": bbox_norm["cy"],
                    "w": bbox_norm["w"],
                    "h": bbox_norm["h"],
                }
            )

    fused = list(atspi_matches)
    for vc in visual_candidates or []:
        if isinstance(vc, dict):
            fused.append({"source": "visual", **vc})
    fused.sort(key=lambda item: float(item.get("confidence", 0.0)), reverse=True)
    return {
        "ok": True,
        "read_only": True,
        "query": query,
        "active_window": snapshot.get("active_window"),
        "best": fused[0] if fused else None,
        "candidates": fused[:6],
    }


def main(argv: Optional[List[str]] = None) -> int:
    parser = argparse.ArgumentParser(description="ULTRON Read-Only Hybrid AT-SPI Bridge")
    parser.add_argument("--probe", action="store_true")
    parser.add_argument("--timeout", type=float, default=0.8)
    parser.add_argument("--width", type=int, default=1920)
    parser.add_argument("--height", type=int, default=1080)
    args = parser.parse_args(argv)

    if args.probe:
        print(json.dumps(detect_atspi_capabilities(), indent=2))
        return 0
    print(json.dumps(inspect_accessibility_tree(
        screen_width=args.width,
        screen_height=args.height,
        timeout_s=args.timeout,
    ), indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
