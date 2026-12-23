#!/usr/bin/env bash
# Cleanly stops Ultron web server (server.ts), local Linux desktop agent, and helpers.
# Never touches openultron-ydotoold.service or .env / secrets.env.
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
RUN_DIR="${ROOT_DIR}/.ultron"
AGENT_PORT="${ULTRON_AGENT_PORT:-47821}"
SERVER_PORT="${ULTRON_PORT:-${PORT:-3000}}"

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

stop_pid_list() {
  local label="$1" pattern="$2"
  local pids
  pids="$(ps -eo pid=,args= | awk -v pat="$pattern" '
    $0 ~ pat && $0 !~ /notify-send/ && $0 !~ /awk -v pat/ && $0 !~ /openultron-ydotoold/ { print $1 }
  ')"
  [[ -n "$pids" ]] || return 0
  for pid in $pids; do
    [[ "$pid" == "$$" ]] && continue
    echo "[ultron] Stopping ${label} (PID ${pid})..."
    kill -TERM "$pid" 2>/dev/null || true
  done
  for _ in $(seq 1 10); do
    local any_alive=0
    for pid in $pids; do
      [[ "$pid" == "$$" ]] && continue
      if kill -0 "$pid" 2>/dev/null; then
        any_alive=1
        break
      fi
    done
    [[ "$any_alive" -eq 0 ]] && break
    sleep 0.15
  done
  for pid in $pids; do
    [[ "$pid" == "$$" ]] && continue
    if kill -0 "$pid" 2>/dev/null; then
      kill -KILL "$pid" 2>/dev/null || true
    fi
  done
}

port_is_listening() {
  local port="$1"
  if command -v python3 >/dev/null 2>&1; then
    python3 - "$port" <<'PY' >/dev/null 2>&1
import socket, sys
port = int(sys.argv[1])
s = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
s.settimeout(0.25)
try:
    sys.exit(0 if s.connect_ex(("127.0.0.1", port)) == 0 else 1)
finally:
    s.close()
PY
    return $?
  fi
  if command -v ss >/dev/null 2>&1; then
    ss -tlnH "sport = :${port}" 2>/dev/null | grep -q .
    return $?
  fi
  return 1
}

wait_for_port_release() {
  local label="$1" port="$2"
  local i
  for i in $(seq 1 15); do
    if ! port_is_listening "$port"; then
      return 0
    fi
    sleep 0.2
  done
  echo "[ultron] WARN: ${label} port ${port} is still listening after 3s." >&2
  return 0
}

stop_pid_file "server.ts" "${RUN_DIR}/server.pid"
stop_pid_file "overlay_renderer" "${RUN_DIR}/overlay_renderer.pid"
stop_pid_file "hardware_override" "${RUN_DIR}/hardware_override.pid"
stop_pid_file "barge_in_listener" "${RUN_DIR}/barge_in_listener.pid"
stop_pid_file "local_agent" "${RUN_DIR}/local_agent.pid"

# Fallback for instances started outside start-ultron.sh (never match notify-send or openultron-ydotoold)
stop_pid_list "server.ts" "node .*server\\.ts([[:space:]]|$)|tsx .*server\\.ts([[:space:]]|$)"
stop_pid_list "overlay_renderer" "python.*local_agent/overlay_renderer\\.py"
stop_pid_list "hardware_override" "python.*local_agent/hardware_override\\.py"
stop_pid_list "barge_in_listener" "python.*local_agent/barge_in_listener\\.py"
stop_pid_list "wayland_portal_bridge" "python.*local_agent/wayland_portal_bridge\\.py"
stop_pid_list "local_agent" "python.*local_agent/ultron_linux_agent\\.py"

# Wait up to 3 seconds each for agent and web server ports to release
wait_for_port_release "local_agent" "$AGENT_PORT"
wait_for_port_release "server.ts" "$SERVER_PORT"

echo "[ultron] Ultron services stopped (openultron-ydotoold.service untouched)."
