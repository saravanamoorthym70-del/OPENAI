#!/usr/bin/env bash
# Unified Ultron Linux Desktop Launcher (Ubuntu GNOME Wayland / X11)
# - Detects Wayland vs X11 session automatically
# - Checks private openultron-ydotoold socket readiness
# - Starts the loopback Python local desktop agent on 127.0.0.1:47821 via env vars
#   (so users never need a second manual terminal)
# - Preserves your existing Python backend: if scripts/start-ultron-linux.sh exists,
#   delegates application launch to it instead of replacing src/ultron/ with Node.js
# - Cleans up the managed local agent automatically on exit
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PROJECT_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"
AGENT_SCRIPT="${PROJECT_ROOT}/local_agent/ultron_linux_agent.py"
EXISTING_LINUX_LAUNCHER="${PROJECT_ROOT}/scripts/start-ultron-linux.sh"
AGENT_HOST="${ULTRON_AGENT_HOST:-127.0.0.1}"
AGENT_PORT="${ULTRON_AGENT_PORT:-47821}"
UID_NUM="$(id -u)"
PRIMARY_SOCK="/run/openultron-ydotoold/${UID_NUM}.sock"
ALT_SOCK="/run/user/${UID_NUM}/.ydotool_socket"

AGENT_PID=""
cleanup() {
  if [[ -n "${AGENT_PID}" ]] && kill -0 "${AGENT_PID}" 2>/dev/null; then
    echo "[ultron] Stopping managed local Linux agent (PID ${AGENT_PID})..."
    kill -TERM "${AGENT_PID}" 2>/dev/null || true
    for _ in 1 2 3 4 5; do
      if ! kill -0 "${AGENT_PID}" 2>/dev/null; then break; fi
      sleep 0.2
    done
    kill -KILL "${AGENT_PID}" 2>/dev/null || true
    wait "${AGENT_PID}" 2>/dev/null || true
  fi
}
trap cleanup EXIT INT TERM

echo "[ultron] Session type : ${XDG_SESSION_TYPE:-unknown}"
echo "[ultron] Desktop      : ${XDG_CURRENT_DESKTOP:-unknown}"

# Load optional local .env safely if present (never prints secrets)
if [[ -f "${PROJECT_ROOT}/.env" ]]; then
  set -a
  # shellcheck disable=SC1090
  source "${PROJECT_ROOT}/.env"
  set +a
fi

if [[ "${XDG_SESSION_TYPE:-}" == "wayland" ]]; then
  if [[ -n "${ULTRON_YDOTOOL_SOCKET:-}" && -S "${ULTRON_YDOTOOL_SOCKET}" ]]; then
    export YDOTOOL_SOCKET="${ULTRON_YDOTOOL_SOCKET}"
    echo "[ultron] ydotool sock : ${YDOTOOL_SOCKET} (override ready)"
  elif [[ -S "${PRIMARY_SOCK}" ]]; then
    export YDOTOOL_SOCKET="${PRIMARY_SOCK}"
    export ULTRON_YDOTOOL_SOCKET="${PRIMARY_SOCK}"
    echo "[ultron] ydotool sock : ${PRIMARY_SOCK} (private service ready)"
  elif [[ -S "${ALT_SOCK}" ]]; then
    export YDOTOOL_SOCKET="${ALT_SOCK}"
    export ULTRON_YDOTOOL_SOCKET="${ALT_SOCK}"
    echo "[ultron] ydotool sock : ${ALT_SOCK} (user socket ready)"
  else
    echo "[ultron] WARNING: No ydotool Unix socket found at ${PRIMARY_SOCK} or ${ALT_SOCK}."
    echo "[ultron]          Start openultron-ydotoold.service to enable physical input control."
  fi
elif [[ "${XDG_SESSION_TYPE:-}" == "x11" ]]; then
  if command -v xdotool >/dev/null 2>&1; then
    echo "[ultron] X11 backend  : xdotool ready"
  else
    echo "[ultron] WARNING: xdotool not found; install xdotool for X11 mouse/keyboard control."
  fi
fi

# Start loopback Python local agent automatically unless already listening
agent_already_up() {
  python3 - <<EOF >/dev/null 2>&1
import urllib.request
urllib.request.urlopen("http://${AGENT_HOST}:${AGENT_PORT}/v1/health", timeout=0.6)
EOF
}

if [[ -f "${AGENT_SCRIPT}" ]] && command -v python3 >/dev/null 2>&1; then
  if agent_already_up; then
    echo "[ultron] Local agent  : already running on http://${AGENT_HOST}:${AGENT_PORT}"
  else
    echo "[ultron] Local agent  : starting on http://${AGENT_HOST}:${AGENT_PORT}..."
    ULTRON_AGENT_HOST="${AGENT_HOST}" \
    ULTRON_AGENT_PORT="${AGENT_PORT}" \
    ULTRON_YDOTOOL_SOCKET="${ULTRON_YDOTOOL_SOCKET:-}" \
      python3 "${AGENT_SCRIPT}" &
    AGENT_PID=$!
    # Wait briefly for agent startup and 0600 pairing config write
    for _ in $(seq 1 15); do
      if ! kill -0 "${AGENT_PID}" 2>/dev/null; then
        echo "[ultron] WARNING: Local agent exited early; continuing in browser/backend mode."
        AGENT_PID=""
        break
      fi
      if [[ -f "${ULTRON_AGENT_CONFIG_PATH:-$HOME/.config/ultron/agent-pairing.json}" ]]; then
        break
      fi
      sleep 0.2
    done
  fi
else
  echo "[ultron] Local agent  : not present (running app backend only)"
fi

cd "${PROJECT_ROOT}"

# Preserve existing Ubuntu Python backend launcher when present
if [[ -x "${EXISTING_LINUX_LAUNCHER}" && -d "${PROJECT_ROOT}/src/ultron" ]]; then
  echo "[ultron] Launching existing Python/Tauri Ultron stack via scripts/start-ultron-linux.sh..."
  "${EXISTING_LINUX_LAUNCHER}" "$@"
else
  export PORT="${PORT:-3000}"
  echo "[ultron] Launching Ultron web/API server on http://127.0.0.1:${PORT} ..."
  if [[ "${NODE_ENV:-}" == "production" && -d "${PROJECT_ROOT}/frontend/dist" ]]; then
    npm run start
  else
    npm run dev
  fi
fi
