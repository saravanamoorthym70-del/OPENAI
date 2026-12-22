#!/usr/bin/env bash
# Unified Ultron local stack launcher (Ubuntu GNOME Wayland / X11)
# - Never prints or modifies .env, ~/.config/ultron/secrets.env, or openultron-ydotoold.service
# - Usage:
#     ./scripts/start-ultron.sh         # local dev mode (ULTRON_REQUIRE_AUTH=0)
#     ./scripts/start-ultron.sh --auth  # strict auth mode (ULTRON_REQUIRE_AUTH=1)
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
RUN_DIR="${ROOT_DIR}/.ultron"
AGENT_HOST="${ULTRON_AGENT_HOST:-127.0.0.1}"
AGENT_PORT="${ULTRON_AGENT_PORT:-47821}"
SERVER_PORT="${ULTRON_PORT:-${PORT:-3000}}"
SERVER_HOST="${ULTRON_HOST:-127.0.0.1}"
REQUIRE_AUTH=0

for arg in "$@"; do
  case "$arg" in
    --auth)
      REQUIRE_AUTH=1
      ;;
    -h|--help)
      echo "Usage: $0 [--auth]"
      echo "  --auth   Enable strict authentication (ULTRON_REQUIRE_AUTH=1)"
      exit 0
      ;;
    *)
      echo "Unknown option: $arg (use --help)" >&2
      exit 1
      ;;
  esac
done

mkdir -p "$RUN_DIR"
chmod 700 "$RUN_DIR" 2>/dev/null || true

# Export default Wayland ydotool socket without modifying the service
UID_NUM="$(id -u)"
export YDOTOOL_SOCKET="${YDOTOOL_SOCKET:-/run/openultron-ydotoold/${UID_NUM}.sock}"
export ULTRON_YDOTOOL_SOCKET="${ULTRON_YDOTOOL_SOCKET:-$YDOTOOL_SOCKET}"

# Read ULTRON_AGENT_TOKEN from .env safely (never echo its value)
AGENT_TOKEN=""
read_env_key() {
  local key="$1" file="$2"
  [[ -f "$file" ]] || return 0
  local line val
  line="$(grep -m1 -E "^[[:space:]]*${key}=" "$file" 2>/dev/null || true)"
  [[ -n "$line" ]] || return 0
  val="${line#*=}"
  val="${val%\"}"
  val="${val#\"}"
  val="${val%\'}"
  val="${val#\'}"
  printf '%s' "$val"
}

AGENT_TOKEN="$(read_env_key "ULTRON_AGENT_TOKEN" "${ROOT_DIR}/.env")"
if [[ -n "$AGENT_TOKEN" ]]; then
  export ULTRON_AGENT_TOKEN="$AGENT_TOKEN"
fi

# Pick Python runtime (.venv first, then python3)
PYTHON_BIN=""
if [[ -x "${ROOT_DIR}/.venv/bin/python" ]]; then
  PYTHON_BIN="${ROOT_DIR}/.venv/bin/python"
elif command -v python3 >/dev/null 2>&1; then
  PYTHON_BIN="$(command -v python3)"
else
  echo "[ultron] ERROR: python3 not found." >&2
  exit 1
fi

# Pick tsx runtime
TSX_BIN=""
if [[ -x "${ROOT_DIR}/node_modules/.bin/tsx" ]]; then
  TSX_BIN="${ROOT_DIR}/node_modules/.bin/tsx"
elif command -v npx >/dev/null 2>&1; then
  TSX_BIN="npx tsx"
else
  echo "[ultron] ERROR: tsx / npx not found. Run npm/bun install first." >&2
  exit 1
fi

agent_is_healthy() {
  local code
  if [[ -n "$AGENT_TOKEN" ]]; then
    code="$(curl --silent --max-time 2 -H "Authorization: Bearer ${AGENT_TOKEN}" -o /dev/null -w '%{http_code}' "http://${AGENT_HOST}:${AGENT_PORT}/v1/health" 2>/dev/null || true)"
  else
    code="$(curl --silent --max-time 2 -o /dev/null -w '%{http_code}' "http://${AGENT_HOST}:${AGENT_PORT}/v1/health" 2>/dev/null || true)"
  fi
  [[ "$code" == "200" ]]
}

check_http_status() {
  local url="$1"
  curl --silent --max-time 2 -o /dev/null -w '%{http_code}' "$url" 2>/dev/null || echo "000"
}

# 1. Start local desktop agent if not already healthy
if agent_is_healthy; then
  echo "[ultron] Local agent already healthy on http://${AGENT_HOST}:${AGENT_PORT}"
else
  echo "[ultron] Starting local Linux desktop agent on http://${AGENT_HOST}:${AGENT_PORT}..."
  AGENT_LOG="${RUN_DIR}/local_agent.log"
  : > "$AGENT_LOG"
  chmod 600 "$AGENT_LOG" 2>/dev/null || true
  nohup env \
    ULTRON_AGENT_HOST="$AGENT_HOST" \
    ULTRON_AGENT_PORT="$AGENT_PORT" \
    YDOTOOL_SOCKET="$YDOTOOL_SOCKET" \
    ULTRON_YDOTOOL_SOCKET="$ULTRON_YDOTOOL_SOCKET" \
    "$PYTHON_BIN" "${ROOT_DIR}/local_agent/ultron_linux_agent.py" \
    >>"$AGENT_LOG" 2>&1 &
  echo $! > "${RUN_DIR}/local_agent.pid"

  agent_ok=0
  for _ in $(seq 1 25); do
    if agent_is_healthy; then
      agent_ok=1
      break
    fi
    sleep 0.25
  done
  if [[ "$agent_ok" -ne 1 ]]; then
    echo "[ultron] ERROR: Local agent failed health check at http://${AGENT_HOST}:${AGENT_PORT}/v1/health (see .ultron/local_agent.log)." >&2
    exit 1
  fi
  echo "[ultron] Local agent healthy on http://${AGENT_HOST}:${AGENT_PORT}"
fi

# 2. Start server.ts if not already healthy
server_is_ready() {
  local c1 c2
  c1="$(check_http_status "http://127.0.0.1:${SERVER_PORT}/v1/companion/status")"
  c2="$(check_http_status "http://127.0.0.1:${SERVER_PORT}/api/skydive/status")"
  if [[ "$REQUIRE_AUTH" -eq 1 ]]; then
    [[ ( "$c1" == "200" || "$c1" == "401" ) && ( "$c2" == "200" || "$c2" == "401" ) ]]
  else
    [[ "$c1" == "200" && "$c2" == "200" ]]
  fi
}

if server_is_ready; then
  echo "[ultron] Web server already healthy on http://127.0.0.1:${SERVER_PORT}"
else
  echo "[ultron] Starting Ultron web server on http://${SERVER_HOST}:${SERVER_PORT} (ULTRON_REQUIRE_AUTH=${REQUIRE_AUTH})..."
  SERVER_LOG="${RUN_DIR}/server.log"
  : > "$SERVER_LOG"
  chmod 600 "$SERVER_LOG" 2>/dev/null || true
  cd "$ROOT_DIR"
  ENV_FILE_ARG=""
  if [[ -f "${ROOT_DIR}/.env" ]]; then
    ENV_FILE_ARG="--env-file=${ROOT_DIR}/.env"
  fi
  if [[ "$TSX_BIN" == "npx tsx" ]]; then
    nohup env \
      ULTRON_HOST="$SERVER_HOST" \
      ULTRON_PORT="$SERVER_PORT" \
      ULTRON_REQUIRE_AUTH="$REQUIRE_AUTH" \
      YDOTOOL_SOCKET="$YDOTOOL_SOCKET" \
      ULTRON_YDOTOOL_SOCKET="$ULTRON_YDOTOOL_SOCKET" \
      npx tsx $ENV_FILE_ARG server.ts \
      >>"$SERVER_LOG" 2>&1 &
  else
    nohup env \
      ULTRON_HOST="$SERVER_HOST" \
      ULTRON_PORT="$SERVER_PORT" \
      ULTRON_REQUIRE_AUTH="$REQUIRE_AUTH" \
      YDOTOOL_SOCKET="$YDOTOOL_SOCKET" \
      ULTRON_YDOTOOL_SOCKET="$ULTRON_YDOTOOL_SOCKET" \
      "$TSX_BIN" $ENV_FILE_ARG server.ts \
      >>"$SERVER_LOG" 2>&1 &
  fi
  echo $! > "${RUN_DIR}/server.pid"

  srv_ok=0
  for _ in $(seq 1 40); do
    if server_is_ready; then
      srv_ok=1
      break
    fi
    sleep 0.5
  done
  if [[ "$srv_ok" -ne 1 ]]; then
    echo "[ultron] ERROR: server.ts failed readiness check on port ${SERVER_PORT} (see .ultron/server.log)." >&2
    exit 1
  fi
fi

# Never keep raw token in exported env longer than needed
unset AGENT_TOKEN

C1="$(check_http_status "http://127.0.0.1:${SERVER_PORT}/v1/companion/status")"
C2="$(check_http_status "http://127.0.0.1:${SERVER_PORT}/api/skydive/status")"
echo "[ultron] /v1/companion/status -> HTTP ${C1}"
echo "[ultron] /api/skydive/status  -> HTTP ${C2}"
echo "Ultron Ready — http://localhost:${SERVER_PORT}"
