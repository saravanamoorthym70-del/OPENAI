#!/usr/bin/env bash
# Unified Ultron local stack launcher (Ubuntu GNOME Wayland / X11)
# - Never prints or modifies .env, ~/.config/ultron/secrets.env, or openultron-ydotoold.service
# Usage:
#   ./scripts/start-ultron.sh                          # local dev mode + hardware layer (when GUI present)
#   ./scripts/start-ultron.sh --restart                # cleanly stop existing stack before starting fresh
#   ./scripts/start-ultron.sh --with-chrome-cdp        # launch isolated Chrome on port 9222 if not listening
#   ./scripts/start-ultron.sh --auth                   # strict auth mode (ULTRON_REQUIRE_AUTH=1)
#   ./scripts/start-ultron.sh --headless               # skip GUI overlay & audio/evdev hardware daemons
#   ./scripts/start-ultron.sh --no-hardware            # alias to skip all Phase 4/5 hardware daemons
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
RUN_DIR="${ROOT_DIR}/.ultron"
AGENT_HOST="${ULTRON_AGENT_HOST:-127.0.0.1}"
AGENT_PORT="${ULTRON_AGENT_PORT:-47821}"
SERVER_PORT="${ULTRON_PORT:-${PORT:-3000}}"
SERVER_HOST="${ULTRON_HOST:-127.0.0.1}"
CDP_PORT="${ULTRON_CDP_PORT:-9222}"
CHROME_USER_DATA_DIR="${ULTRON_CHROME_USER_DATA_DIR:-/tmp/ultron-chrome}"
REQUIRE_AUTH=0
HEADLESS=0
NO_HARDWARE=0
DO_RESTART=0
WITH_CHROME_CDP=0

for arg in "$@"; do
  case "$arg" in
    --restart|-r)
      DO_RESTART=1
      ;;
    --with-chrome-cdp)
      WITH_CHROME_CDP=1
      ;;
    --auth)
      REQUIRE_AUTH=1
      ;;
    --headless)
      HEADLESS=1
      ;;
    --no-hardware)
      NO_HARDWARE=1
      ;;
    -h|--help)
      echo "Usage: $0 [--restart|-r] [--with-chrome-cdp] [--auth] [--headless] [--no-hardware]"
      echo "  --restart, -r      Stop running Ultron services cleanly before starting fresh"
      echo "  --with-chrome-cdp  Launch isolated Chrome with --remote-debugging-port=${CDP_PORT} (if not listening)"
      echo "  --auth             Enable strict authentication (ULTRON_REQUIRE_AUTH=1)"
      echo "  --headless         Run headless without starting GUI overlay/hardware daemons"
      echo "  --no-hardware      Disable overlay, hardware_override, and barge_in helpers"
      exit 0
      ;;
    *)
      echo "Unknown option: $arg (use --help)" >&2
      exit 1
      ;;
  esac
done

if [[ "$DO_RESTART" -eq 1 ]]; then
  echo "[ultron] Restart requested: stopping existing Ultron services..."
  bash "${ROOT_DIR}/scripts/stop-ultron.sh"
fi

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

warn_if_stale_process() {
  local label="$1" pidfile="$2" watch_dir="$3" extra_file="${4:-}"
  "$PYTHON_BIN" - "$label" "$pidfile" "$watch_dir" "$extra_file" <<'PY' || true
import os, sys, time
from pathlib import Path

label, pidfile, watch_dir, extra_file = sys.argv[1:5]
pf = Path(pidfile)
if not pf.is_file():
    sys.exit(0)
try:
    pid = int(pf.read_text(encoding="utf-8").strip())
    proc_mtime = os.stat(f"/proc/{pid}").st_mtime
except Exception:
    sys.exit(0)

newest_mtime = 0.0
newest_path = ""
wdir = Path(watch_dir)
if wdir.is_dir():
    for root, dirs, files in os.walk(wdir):
        dirs[:] = [d for d in dirs if d not in ("__pycache__", "node_modules", ".git")]
        for fn in files:
            if fn.endswith((".py", ".ts", ".js")):
                fp = Path(root) / fn
                try:
                    mt = fp.stat().st_mtime
                except OSError:
                    continue
                if mt > newest_mtime:
                    newest_mtime = mt
                    newest_path = str(fp)
if extra_file:
    ep = Path(extra_file)
    if ep.is_file():
        try:
            mt = ep.stat().st_mtime
            if mt > newest_mtime:
                newest_mtime = mt
                newest_path = str(ep)
        except OSError:
            pass

if newest_mtime > proc_mtime + 1.0:
    print(f"[ultron] WARN: Running {label} (PID {pid}) is older than {newest_path}. Run: bash scripts/start-ultron.sh --restart")
PY
}

# 1. Start local desktop agent if not already healthy
if agent_is_healthy; then
  echo "[ultron] Local agent already healthy on http://${AGENT_HOST}:${AGENT_PORT}"
  warn_if_stale_process "local_agent (ultron_linux_agent.py)" "${RUN_DIR}/local_agent.pid" "${ROOT_DIR}/local_agent"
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
  warn_if_stale_process "server.ts" "${RUN_DIR}/server.pid" "${ROOT_DIR}/server" "${ROOT_DIR}/server.ts"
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

# 2b. Optional isolated Chrome CDP launcher (never exits with "Opening in existing browser session.")
cdp_is_listening() {
  local code
  code="$(curl --silent --max-time 1.5 -o /dev/null -w '%{http_code}' "http://127.0.0.1:${CDP_PORT}/json/version" 2>/dev/null || true)"
  [[ "$code" == "200" ]]
}

if [[ "$WITH_CHROME_CDP" -eq 1 ]]; then
  if cdp_is_listening; then
    echo "[ultron] Isolated Chrome CDP already listening on http://127.0.0.1:${CDP_PORT}"
  else
    CHROME_BIN=""
    for cand in google-chrome google-chrome-stable chromium chromium-browser; do
      if command -v "$cand" >/dev/null 2>&1; then
        CHROME_BIN="$(command -v "$cand")"
        break
      fi
    done
    if [[ -z "$CHROME_BIN" ]]; then
      echo "[ultron] WARN: --with-chrome-cdp requested, but google-chrome/chromium was not found." >&2
    else
      mkdir -p "$CHROME_USER_DATA_DIR"
      chmod 700 "$CHROME_USER_DATA_DIR" 2>/dev/null || true
      CHROME_LOG="${RUN_DIR}/chrome_cdp.log"
      : > "$CHROME_LOG"
      chmod 600 "$CHROME_LOG" 2>/dev/null || true
      echo "[ultron] Launching isolated Chrome CDP (${CHROME_BIN}) on port ${CDP_PORT} with ${CHROME_USER_DATA_DIR}..."
      nohup "$CHROME_BIN" \
        --remote-debugging-port="$CDP_PORT" \
        --user-data-dir="$CHROME_USER_DATA_DIR" \
        --no-first-run \
        --no-default-browser-check \
        about:blank >>"$CHROME_LOG" 2>&1 &
      echo $! > "${RUN_DIR}/chrome_cdp.pid"
      for _ in $(seq 1 20); do
        if cdp_is_listening; then
          break
        fi
        sleep 0.25
      done
      if cdp_is_listening; then
        echo "[ultron] Isolated Chrome CDP ready on http://127.0.0.1:${CDP_PORT}"
      else
        echo "[ultron] WARN: Chrome launched but CDP port ${CDP_PORT} is not yet responding (see .ultron/chrome_cdp.log)." >&2
      fi
    fi
  fi
fi

# 3. Start Wayland Hardware & Portal helper layer unless --headless / --no-hardware
start_helper() {
  local name="$1" pidfile="$2" logfile="$3"
  shift 3
  if [[ -f "$pidfile" ]]; then
    local existing
    existing="$(tr -d '[:space:]' < "$pidfile" 2>/dev/null || true)"
    if [[ "$existing" =~ ^[0-9]+$ ]] && kill -0 "$existing" 2>/dev/null; then
      echo "[ultron] ${name} already running (PID ${existing})"
      return 0
    fi
  fi
  : > "$logfile"
  chmod 600 "$logfile" 2>/dev/null || true
  nohup "$@" >>"$logfile" 2>&1 &
  echo $! > "$pidfile"
  echo "[ultron] Started ${name} (PID $!)"
}

if [[ "$NO_HARDWARE" -eq 1 ]]; then
  echo "[ultron] Hardware layer disabled (--no-hardware); skipping overlay, evdev override, and barge-in."
else
  "$PYTHON_BIN" "${ROOT_DIR}/local_agent/atspi_bridge.py" --probe >/dev/null 2>&1 && \
    echo "[ultron] AT-SPI bridge probe complete (read-only)." || true
  "$PYTHON_BIN" "${ROOT_DIR}/local_agent/wayland_portal_bridge.py" --probe >/dev/null 2>&1 && \
    echo "[ultron] Wayland portal probe complete." || true

  if [[ "$HEADLESS" -eq 1 || ( -z "${WAYLAND_DISPLAY:-}" && -z "${DISPLAY:-}" ) ]]; then
    echo "[ultron] Headless mode detected (--headless or no display); skipping GUI/hardware background daemons."
  else
    start_helper \
      "overlay_renderer" \
      "${RUN_DIR}/overlay_renderer.pid" \
      "${RUN_DIR}/overlay_renderer.log" \
      env ULTRON_BASE_URL="http://127.0.0.1:${SERVER_PORT}" \
      "$PYTHON_BIN" "${ROOT_DIR}/local_agent/overlay_renderer.py" --url "http://127.0.0.1:${SERVER_PORT}"

    start_helper \
      "hardware_override" \
      "${RUN_DIR}/hardware_override.pid" \
      "${RUN_DIR}/hardware_override.log" \
      env ULTRON_BASE_URL="http://127.0.0.1:${SERVER_PORT}" ULTRON_AGENT_URL="http://${AGENT_HOST}:${AGENT_PORT}" YDOTOOL_SOCKET="$YDOTOOL_SOCKET" \
      "$PYTHON_BIN" "${ROOT_DIR}/local_agent/hardware_override.py" --watch --backend-url "http://127.0.0.1:${SERVER_PORT}" --agent-url "http://${AGENT_HOST}:${AGENT_PORT}"

    start_helper \
      "barge_in_listener" \
      "${RUN_DIR}/barge_in_listener.pid" \
      "${RUN_DIR}/barge_in_listener.log" \
      env ULTRON_BASE_URL="http://127.0.0.1:${SERVER_PORT}" ULTRON_AGENT_URL="http://${AGENT_HOST}:${AGENT_PORT}" \
      "$PYTHON_BIN" "${ROOT_DIR}/local_agent/barge_in_listener.py" --watch --backend-url "http://127.0.0.1:${SERVER_PORT}" --agent-url "http://${AGENT_HOST}:${AGENT_PORT}"
  fi
fi

# 4. Print live status summary (never printing tokens/secrets)
AUTH_HEADER=()
if [[ -n "$AGENT_TOKEN" ]]; then
  AUTH_HEADER=(-H "Authorization: Bearer ${AGENT_TOKEN}")
fi

PORTAL_SUMMARY="$(curl --silent --max-time 2 "${AUTH_HEADER[@]}" "http://${AGENT_HOST}:${AGENT_PORT}/v1/portal/status" 2>/dev/null || echo "")"
WORKERS_SUMMARY="$(curl --silent --max-time 2 "${AUTH_HEADER[@]}" "http://${AGENT_HOST}:${AGENT_PORT}/v1/workers/status" 2>/dev/null || echo "")"

"$PYTHON_BIN" - "$PORTAL_SUMMARY" "$WORKERS_SUMMARY" <<'PY' || true
import json, sys
p_raw, w_raw = sys.argv[1], sys.argv[2]
if p_raw:
    try:
        p = json.loads(p_raw)
        print(f"[ultron] /v1/portal/status  -> state={p.get('portal_state')}, authorized={p.get('portal_authorized', p.get('remote_desktop_authorized'))}, locked={p.get('session_locked')}, backend={p.get('active_backend', p.get('backend'))}")
    except Exception:
        print("[ultron] /v1/portal/status  -> unreachable or invalid JSON")
else:
    print("[ultron] /v1/portal/status  -> unavailable")
if w_raw:
    try:
        w = json.loads(w_raw)
        print(f"[ultron] /v1/workers/status -> running={w.get('running', [])}, queue_count={w.get('queue_count', 0)}")
    except Exception:
        print("[ultron] /v1/workers/status -> unreachable or invalid JSON")
else:
    print("[ultron] /v1/workers/status -> unavailable")
PY

if cdp_is_listening; then
  echo "[ultron] Chrome CDP (:${CDP_PORT}) -> listening"
else
  echo "[ultron] Chrome CDP (:${CDP_PORT}) -> not running (use --with-chrome-cdp)"
fi

# Never keep raw token in exported env longer than needed
unset AGENT_TOKEN ULTRON_AGENT_TOKEN

C1="$(check_http_status "http://127.0.0.1:${SERVER_PORT}/v1/companion/status")"
C2="$(check_http_status "http://127.0.0.1:${SERVER_PORT}/api/skydive/status")"
echo "[ultron] /v1/companion/status -> HTTP ${C1}"
echo "[ultron] /api/skydive/status  -> HTTP ${C2}"
echo "Ultron Ready — http://localhost:${SERVER_PORT}"
