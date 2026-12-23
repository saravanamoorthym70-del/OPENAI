#!/usr/bin/env bash
# Cleanly stops Ultron web server (server.ts) and local Linux desktop agent.
# Never touches openultron-ydotoold.service or .env / secrets.env.
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
RUN_DIR="${ROOT_DIR}/.ultron"

stop_pid_file() {
  local label="$1" pidfile="$2"
  [[ -f "$pidfile" ]] || return 0
  local pid
  pid="$(tr -d '[:space:]' < "$pidfile" 2>/dev/null || true)"
  rm -f "$pidfile"
  [[ "$pid" =~ ^[0-9]+$ ]] || return 0
  if kill -0 "$pid" 2>/dev/null; then
    echo "[ultron] Stopping ${label} (PID ${pid})..."
    kill -TERM "$pid" 2>/dev/null || true
    for _ in $(seq 1 15); do
      kill -0 "$pid" 2>/dev/null || break
      sleep 0.2
    done
    if kill -0 "$pid" 2>/dev/null; then
      kill -KILL "$pid" 2>/dev/null || true
    fi
  fi
}

stop_by_pattern() {
  local label="$1" pattern="$2"
  local pids
  pids="$(pgrep -f "$pattern" 2>/dev/null || true)"
  [[ -n "$pids" ]] || return 0
  for pid in $pids; do
    [[ "$pid" == "$$" ]] && continue
    echo "[ultron] Stopping ${label} (PID ${pid})..."
    kill -TERM "$pid" 2>/dev/null || true
  done
  sleep 0.5
  for pid in $pids; do
    [[ "$pid" == "$$" ]] && continue
    if kill -0 "$pid" 2>/dev/null; then
      kill -KILL "$pid" 2>/dev/null || true
    fi
  done
}

stop_pid_file "server.ts" "${RUN_DIR}/server.pid"
stop_pid_file "overlay_renderer" "${RUN_DIR}/overlay_renderer.pid"
stop_pid_file "hardware_override" "${RUN_DIR}/hardware_override.pid"
stop_pid_file "barge_in_listener" "${RUN_DIR}/barge_in_listener.pid"
stop_pid_file "local_agent" "${RUN_DIR}/local_agent.pid"

# Fallback for instances started outside start-ultron.sh (never match notify-send)
stop_pid_list() {
  local label="$1" pattern="$2"
  local pids
  pids="$(ps -eo pid=,args= | awk -v pat="$pattern" '
    $0 ~ pat && $0 !~ /notify-send/ && $0 !~ /awk -v pat/ { print $1 }
  ')"
  [[ -n "$pids" ]] || return 0
  for pid in $pids; do
    [[ "$pid" == "$$" ]] && continue
    echo "[ultron] Stopping ${label} (PID ${pid})..."
    kill -TERM "$pid" 2>/dev/null || true
  done
  sleep 0.5
  for pid in $pids; do
    [[ "$pid" == "$$" ]] && continue
    if kill -0 "$pid" 2>/dev/null; then
      kill -KILL "$pid" 2>/dev/null || true
    fi
  done
}

stop_pid_list "server.ts" "node .*server\\.ts([[:space:]]|$)|tsx .*server\\.ts([[:space:]]|$)"
stop_pid_list "overlay_renderer" "python.*local_agent/overlay_renderer\\.py"
stop_pid_list "hardware_override" "python.*local_agent/hardware_override\\.py"
stop_pid_list "barge_in_listener" "python.*local_agent/barge_in_listener\\.py"
stop_pid_list "wayland_portal_bridge" "python.*local_agent/wayland_portal_bridge\\.py"
stop_pid_list "local_agent" "python.*local_agent/ultron_linux_agent\\.py"

echo "[ultron] Ultron services stopped (openultron-ydotoold.service untouched)."
