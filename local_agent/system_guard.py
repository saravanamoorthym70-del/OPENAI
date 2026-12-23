#!/usr/bin/env python3
"""Lightweight read-only System Health & Battery Guard for OpenUltron.

Observes battery, disk space, RAM, CPU load average, and optional Docker socket presence
in a daemon thread, queuing concise TTS-ready alerts without ever killing processes,
running shell commands, stealing focus, or modifying files.
"""

from __future__ import annotations

import os
import shutil
import threading
import time
import uuid
from collections import deque
from pathlib import Path
from typing import Any, Callable, Dict, List, Optional, Tuple

DEFAULT_POLL_INTERVAL_S = 60.0
DEFAULT_ALERT_COOLDOWN_S = 600.0
MAX_HEALTH_ALERTS = 20
LOW_BATTERY_PCT = 20
LOW_DISK_FREE_PCT = 15.0
HIGH_RAM_USED_PCT = 90.0


def _read_battery_info(power_supply_dir: Path = Path("/sys/class/power_supply")) -> Dict[str, Any]:
    if not power_supply_dir.is_dir():
        return {"present": False, "percent": None, "status": "unknown", "charging": None}
    try:
        candidates = sorted(p for p in power_supply_dir.iterdir() if p.name.startswith("BAT"))
    except OSError:
        return {"present": False, "percent": None, "status": "unknown", "charging": None}
    for bat in candidates:
        cap_file = bat / "capacity"
        stat_file = bat / "status"
        try:
            pct = int(cap_file.read_text(encoding="utf-8").strip())
            pct = max(0, min(100, pct))
        except Exception:
            continue
        try:
            raw_status = stat_file.read_text(encoding="utf-8").strip()
        except Exception:
            raw_status = "Unknown"
        low = raw_status.lower()
        charging: Optional[bool]
        if "charging" in low and "discharging" not in low:
            charging = True
        elif "discharging" in low:
            charging = False
        elif "full" in low or "not charging" in low:
            charging = True
        else:
            charging = None
        return {
            "present": True,
            "device": bat.name,
            "percent": pct,
            "status": raw_status,
            "charging": charging,
        }
    return {"present": False, "percent": None, "status": "unknown", "charging": None}


def _read_mem_info(meminfo_path: Path = Path("/proc/meminfo")) -> Dict[str, Any]:
    if not meminfo_path.is_file():
        return {"available": False, "used_percent": None, "total_mb": None, "available_mb": None}
    try:
        values: Dict[str, int] = {}
        for line in meminfo_path.read_text(encoding="utf-8", errors="ignore").splitlines():
            parts = line.split()
            if len(parts) >= 2 and parts[1].isdigit():
                values[parts[0].rstrip(":")] = int(parts[1])
        total_kb = values.get("MemTotal", 0)
        avail_kb = values.get("MemAvailable", values.get("MemFree", 0))
        if total_kb <= 0:
            return {"available": False, "used_percent": None, "total_mb": None, "available_mb": None}
        used_pct = round(((total_kb - avail_kb) / total_kb) * 100.0, 1)
        return {
            "available": True,
            "used_percent": max(0.0, min(100.0, used_pct)),
            "total_mb": round(total_kb / 1024.0, 1),
            "available_mb": round(avail_kb / 1024.0, 1),
        }
    except Exception:
        return {"available": False, "used_percent": None, "total_mb": None, "available_mb": None}


def _read_load_avg(loadavg_path: Path = Path("/proc/loadavg")) -> Dict[str, Any]:
    cores = max(1, int(os.cpu_count() or 1))
    if not loadavg_path.is_file():
        return {"available": False, "load_1m": None, "load_5m": None, "load_15m": None, "cpu_count": cores}
    try:
        parts = loadavg_path.read_text(encoding="utf-8", errors="ignore").strip().split()
        load_1m = float(parts[0])
        load_5m = float(parts[1])
        load_15m = float(parts[2])
        return {
            "available": True,
            "load_1m": round(load_1m, 2),
            "load_5m": round(load_5m, 2),
            "load_15m": round(load_15m, 2),
            "cpu_count": cores,
        }
    except Exception:
        return {"available": False, "load_1m": None, "load_5m": None, "load_15m": None, "cpu_count": cores}


def _read_disk_usage(root_path: str = "/") -> Dict[str, Any]:
    try:
        usage = shutil.disk_usage(root_path)
        total = max(1, int(usage.total))
        free = max(0, int(usage.free))
        free_pct = round((free / total) * 100.0, 1)
        return {
            "available": True,
            "path": root_path,
            "free_percent": free_pct,
            "free_gb": round(free / (1024.0**3), 2),
            "total_gb": round(total / (1024.0**3), 2),
        }
    except Exception:
        return {"available": False, "path": root_path, "free_percent": None, "free_gb": None, "total_gb": None}


def _read_docker_presence(docker_sock: Path = Path("/var/run/docker.sock")) -> Dict[str, Any]:
    return {"socket_present": docker_sock.exists(), "checked": False}


class SystemGuard:
    """Thread-safe observe-and-notify system health monitor with bounded 20-alert ring buffer."""

    def __init__(
        self,
        *,
        poll_interval_s: float = DEFAULT_POLL_INTERVAL_S,
        cooldown_s: float = DEFAULT_ALERT_COOLDOWN_S,
        max_alerts: int = MAX_HEALTH_ALERTS,
        low_battery_pct: int = LOW_BATTERY_PCT,
        low_disk_free_pct: float = LOW_DISK_FREE_PCT,
        high_ram_used_pct: float = HIGH_RAM_USED_PCT,
        battery_reader: Optional[Callable[[], Dict[str, Any]]] = None,
        mem_reader: Optional[Callable[[], Dict[str, Any]]] = None,
        load_reader: Optional[Callable[[], Dict[str, Any]]] = None,
        disk_reader: Optional[Callable[[], Dict[str, Any]]] = None,
        docker_reader: Optional[Callable[[], Dict[str, Any]]] = None,
        clock: Callable[[], float] = time.monotonic,
    ) -> None:
        self.poll_interval_s = max(0.05, float(poll_interval_s))
        self.cooldown_s = max(1.0, float(cooldown_s))
        self.max_alerts = max(1, min(20, int(max_alerts)))
        self.low_battery_pct = max(5, min(50, int(low_battery_pct)))
        self.low_disk_free_pct = max(1.0, min(50.0, float(low_disk_free_pct)))
        self.high_ram_used_pct = max(50.0, min(99.0, float(high_ram_used_pct)))

        self._battery_reader = battery_reader or _read_battery_info
        self._mem_reader = mem_reader or _read_mem_info
        self._load_reader = load_reader or _read_load_avg
        self._disk_reader = disk_reader or _read_disk_usage
        self._docker_reader = docker_reader or _read_docker_presence
        self._clock = clock

        self._lock = threading.Lock()
        self._stop_evt = threading.Event()
        self._thread: Optional[threading.Thread] = None
        self._alerts: deque[Dict[str, Any]] = deque(maxlen=self.max_alerts)
        self._dropped_alerts = 0
        self._last_alert_ts: Dict[str, float] = {}

    def _queue_alert(self, kind: str, severity: str, summary: str, metric: Dict[str, Any]) -> Optional[Dict[str, Any]]:
        now_mono = self._clock()
        with self._lock:
            last = self._last_alert_ts.get(kind, -1e9)
            if (now_mono - last) < self.cooldown_s:
                return None
            self._last_alert_ts[kind] = now_mono
            evt: Dict[str, Any] = {
                "id": f"hlth_{uuid.uuid4().hex[:10]}",
                "kind": kind,
                "severity": severity,
                "summary": summary[:200],
                "metric": metric,
                "timestamp": int(time.time()),
            }
            if len(self._alerts) >= self.max_alerts:
                self._dropped_alerts += 1
            self._alerts.append(evt)
            return evt

    def evaluate_once(self) -> Dict[str, Any]:
        """Collect one read-only snapshot and queue any threshold alerts (respecting cooldown)."""
        battery = self._battery_reader()
        memory = self._mem_reader()
        cpu = self._load_reader()
        disk = self._disk_reader()
        docker = self._docker_reader()

        # 1. Battery <= 20% while discharging
        if (
            battery.get("present")
            and battery.get("charging") is False
            and isinstance(battery.get("percent"), (int, float))
            and battery["percent"] <= self.low_battery_pct
        ):
            pct = int(battery["percent"])
            self._queue_alert(
                "low_battery",
                "warning",
                f"Battery is low at {pct} percent and discharging.",
                {"percent": pct, "status": battery.get("status")},
            )

        # 2. Disk free space < 15%
        if (
            disk.get("available")
            and isinstance(disk.get("free_percent"), (int, float))
            and disk["free_percent"] < self.low_disk_free_pct
        ):
            fp = float(disk["free_percent"])
            self._queue_alert(
                "low_disk",
                "warning",
                f"Disk space is low: {fp:.1f} percent free on {disk.get('path', '/')}.",
                {"free_percent": fp, "free_gb": disk.get("free_gb")},
            )

        # 3. RAM >= 90%
        if (
            memory.get("available")
            and isinstance(memory.get("used_percent"), (int, float))
            and memory["used_percent"] >= self.high_ram_used_pct
        ):
            rp = float(memory["used_percent"])
            self._queue_alert(
                "high_ram",
                "warning",
                f"Memory usage is high at {rp:.1f} percent.",
                {"used_percent": rp, "available_mb": memory.get("available_mb")},
            )

        # 4. Sustained CPU load > core count * 2 (prefer 5-minute load average)
        if cpu.get("available") and isinstance(cpu.get("cpu_count"), int):
            cores = max(1, cpu["cpu_count"])
            sustained = cpu.get("load_5m") if isinstance(cpu.get("load_5m"), (int, float)) else cpu.get("load_1m")
            if isinstance(sustained, (int, float)) and sustained > (cores * 2):
                self._queue_alert(
                    "high_load",
                    "warning",
                    f"CPU load is high ({sustained:.2f} across {cores} cores).",
                    {"load_5m": sustained, "cpu_count": cores},
                )

        with self._lock:
            alerts_copy = list(self._alerts)
            dropped = self._dropped_alerts
            running = bool(self._thread and self._thread.is_alive())

        return {
            "ok": True,
            "observe_only": True,
            "running": running,
            "battery": battery,
            "memory": memory,
            "cpu": cpu,
            "disk": disk,
            "docker": docker,
            "alerts": alerts_copy,
            "alert_count": len(alerts_copy),
            "max_alerts": self.max_alerts,
            "dropped_alerts": dropped,
            "timestamp": int(time.time()),
        }

    def get_health_snapshot(self) -> Dict[str, Any]:
        """Return current read-only system health metrics and pending alert queue."""
        return self.evaluate_once()

    def drain_alerts(self) -> List[Dict[str, Any]]:
        """Read and drain queued system health alerts atomically."""
        with self._lock:
            out = list(self._alerts)
            self._alerts.clear()
            return out

    def _run_loop(self) -> None:
        while not self._stop_evt.is_set():
            try:
                self.evaluate_once()
            except Exception:
                pass
            if self._stop_evt.wait(self.poll_interval_s):
                break

    def start(self) -> Dict[str, Any]:
        with self._lock:
            if self._thread is not None and self._thread.is_alive():
                return {"ok": True, "started": False, "already_running": True}
            self._stop_evt.clear()
            th = threading.Thread(target=self._run_loop, name="ultron-system-guard", daemon=True)
            self._thread = th
        th.start()
        return {"ok": True, "started": True}

    def stop(self, *, join_timeout_s: float = 2.0) -> Dict[str, Any]:
        self._stop_evt.set()
        with self._lock:
            th = self._thread
            self._thread = None
        if th is not None and th.is_alive() and th is not threading.current_thread():
            th.join(timeout=join_timeout_s)
        return {"ok": True, "stopped": True}
