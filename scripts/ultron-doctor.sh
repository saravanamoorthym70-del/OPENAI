#!/usr/bin/env bash
set -u

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
PASS_COUNT=0
WARN_COUNT=0
FAIL_COUNT=0

pass() { printf '[PASS] %-24s %s\n' "$1" "$2"; PASS_COUNT=$((PASS_COUNT + 1)); }
warn() { printf '[WARN] %-24s %s\n' "$1" "$2"; WARN_COUNT=$((WARN_COUNT + 1)); }
fail() { printf '[FAIL] %-24s %s\n' "$1" "$2"; FAIL_COUNT=$((FAIL_COUNT + 1)); }

echo "=== Ultron Local System Doctor ==="
echo "Session: XDG_SESSION_TYPE=${XDG_SESSION_TYPE:-unset} WAYLAND_DISPLAY=${WAYLAND_DISPLAY:-unset} DISPLAY=${DISPLAY:-unset}"

# 1. openultron-ydotoold.service + socket 0600
if command -v systemctl >/dev/null 2>&1; then
  if systemctl --user is-active --quiet openultron-ydotoold.service 2>/dev/null || systemctl is-active --quiet openultron-ydotoold.service 2>/dev/null; then
    pass "ydotoold.service" "openultron-ydotoold.service is active"
  else
    warn "ydotoold.service" "openultron-ydotoold.service not active in current scope"
  fi
else
  warn "ydotoold.service" "systemctl not available"
fi

YDO_SOCK="${ULTRON_YDOTOOL_SOCKET:-${YDOTOOL_SOCKET:-/run/openultron-ydotoold/$(id -u).sock}}"
if [ -S "$YDO_SOCK" ]; then
  SOCK_MODE="$(stat -c '%a' "$YDO_SOCK" 2>/dev/null || echo 'unknown')"
  if [ "$SOCK_MODE" = "600" ]; then
    pass "ydotoold.socket" "$YDO_SOCK (mode $SOCK_MODE)"
  else
    warn "ydotoold.socket" "$YDO_SOCK has mode $SOCK_MODE (expected 600)"
  fi
else
  warn "ydotoold.socket" "Socket not found at $YDO_SOCK"
fi

# 2. Local Linux agent (127.0.0.1:47821) — never print raw token
AGENT_HOST="${ULTRON_AGENT_HOST:-127.0.0.1}"
AGENT_PORT="${ULTRON_AGENT_PORT:-47821}"
AGENT_URL="http://${AGENT_HOST}:${AGENT_PORT}/v1/health"
AGENT_TOK="${ULTRON_AGENT_TOKEN:-}"
if [ -z "$AGENT_TOK" ] && [ -f "$HOME/.config/ultron/agent-pairing.json" ] && command -v python3 >/dev/null 2>&1; then
  AGENT_TOK="$(python3 -c 'import json,os,sys
p=os.path.expanduser("~/.config/ultron/agent-pairing.json")
try: print(json.load(open(p)).get("token",""), end="")
except Exception: pass' 2>/dev/null || true)"
fi

if [ -n "$AGENT_TOK" ]; then
  AGENT_CODE="$(curl --silent --max-time 2 -H "Authorization: Bearer $AGENT_TOK" -o /dev/null -w '%{http_code}' "$AGENT_URL" 2>/dev/null || true)"
else
  AGENT_CODE="$(curl --silent --max-time 2 -o /dev/null -w '%{http_code}' "$AGENT_URL" 2>/dev/null || true)"
fi
unset AGENT_TOK

if [ "$AGENT_CODE" = "200" ]; then
  pass "local_agent" "Healthy at $AGENT_URL (HTTP 200)"
elif [ "$AGENT_CODE" = "401" ]; then
  warn "local_agent" "Reachable at $AGENT_URL (HTTP 401; provide ULTRON_AGENT_TOKEN or agent-pairing.json)"
else
  fail "local_agent" "Unreachable at $AGENT_URL (HTTP ${AGENT_CODE:-000})"
fi

# 3. OmniRoute, Ollama, and Backend HTTP checks
check_http() {
  local name="$1" url="$2" required="$3"
  local code
  code="$(curl --silent --max-time 2 -o /dev/null -w '%{http_code}' "$url" 2>/dev/null || true)"
  if [[ "$code" == 2* ]]; then
    pass "$name" "$url (HTTP $code)"
    return 0
  elif [ "$required" = "1" ]; then
    fail "$name" "$url (HTTP ${code:-000})"
    return 1
  else
    warn "$name" "$url unavailable (HTTP ${code:-000})"
    return 1
  fi
}

OMNI_URL="${OMNIROUTE_URL:-http://127.0.0.1:20128}"
OLLAMA_URL="${OLLAMA_BASE_URL:-http://127.0.0.1:11434}"
check_http "omniroute" "${OMNI_URL%/}/api/health" 0 || true
check_http "ollama" "${OLLAMA_URL%/}/api/tags" 0 || true

BACKEND_PORT="${ULTRON_PORT:-${PORT:-3000}}"
if ! check_http "backend" "http://127.0.0.1:${BACKEND_PORT}/health" 0; then
  check_http "backend_alt" "http://127.0.0.1:8000/health" 0 || true
fi

# 4. Secrets & .env permission hygiene (0600)
check_perm_0600() {
  local label="$1" fpath="$2"
  if [ ! -e "$fpath" ]; then
    warn "$label" "Not found ($fpath)"
    return
  fi
  if [ -L "$fpath" ]; then
    fail "$label" "Symlink rejected for security ($fpath)"
    return
  fi
  local mode
  mode="$(stat -c '%a' "$fpath" 2>/dev/null || echo 'unknown')"
  if [ "$mode" = "600" ] || [ "$mode" = "400" ]; then
    pass "$label" "$fpath (mode $mode)"
  else
    fail "$label" "$fpath has insecure mode $mode (run: chmod 600 $fpath)"
  fi
}

check_perm_0600 "secrets.env" "$HOME/.config/ultron/secrets.env"
check_perm_0600 "workspace.env" "$ROOT_DIR/.env"

# 5. Wayland / X11 desktop utility check
for bin in gdbus wmctrl ydotool gio; do
  if command -v "$bin" >/dev/null 2>&1; then
    pass "bin:$bin" "$(command -v "$bin")"
  else
    warn "bin:$bin" "not found in PATH"
  fi
done

echo "=== Summary: PASS=$PASS_COUNT WARN=$WARN_COUNT FAIL=$FAIL_COUNT ==="
if [ "$FAIL_COUNT" -gt 0 ]; then
  exit 1
fi
exit 0
