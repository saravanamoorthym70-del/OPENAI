#!/usr/bin/env bash
# One-command live host & end-to-end diagnostic script for OpenUltron (Ubuntu GNOME Wayland).
# Strictly read-only by default; never prints secrets or reads .env contents beyond reading token silently for local probe.
# Usage: bash scripts/ultron-live-check.sh [--smoke]
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
AGENT_HOST="${ULTRON_AGENT_HOST:-127.0.0.1}"
AGENT_PORT="${ULTRON_AGENT_PORT:-47821}"
SERVER_PORT="${ULTRON_PORT:-${PORT:-3000}}"
CDP_PORT="${ULTRON_CDP_PORT:-9222}"
RUN_SMOKE=0

for arg in "$@"; do
  case "$arg" in
    --smoke) RUN_SMOKE=1 ;;
    -h|--help)
      echo "Usage: $0 [--smoke]"
      echo "  --smoke   Send a harmless 'refresh this page' probe to verify fast-path routing."
      exit 0
      ;;
    *)
      echo "Unknown option: $arg (use --help)" >&2
      exit 1
      ;;
  esac
done

REQUIRED_FAILS=0
REMEDIATIONS=()

# Silently extract agent token for local loopback diagnostic requests (never print or log it)
AGENT_TOKEN=""
if [[ -f "${ROOT_DIR}/.env" ]]; then
  line="$(grep -m1 -E "^[[:space:]]*ULTRON_AGENT_TOKEN=" "${ROOT_DIR}/.env" 2>/dev/null || true)"
  if [[ -n "$line" ]]; then
    val="${line#*=}"
    val="${val%\"}"
    val="${val#\"}"
    val="${val%\'}"
    val="${val#\'}"
    AGENT_TOKEN="$val"
  fi
fi

AUTH_ARGS=()
if [[ -n "$AGENT_TOKEN" ]]; then
  AUTH_ARGS=(-H "Authorization: Bearer ${AGENT_TOKEN}")
fi

print_row() {
  local status="$1" check="$2" detail="$3" fix="${4:-}"
  printf '%-6s | %-32s | %s\n' "$status" "$check" "$detail"
  if [[ -n "$fix" ]]; then
    REMEDIATIONS+=("[$status] $check -> $fix")
  fi
}

echo "STATUS | CHECK                            | DETAIL"
echo "-------+----------------------------------+--------------------------------------------"

# 1. Core services & ports
agent_code="$(curl --silent --max-time 2 "${AUTH_ARGS[@]}" -o /dev/null -w '%{http_code}' "http://${AGENT_HOST}:${AGENT_PORT}/v1/health" 2>/dev/null || true)"
agent_code="${agent_code:-000}"
if [[ "$agent_code" == "200" ]]; then
  print_row "PASS" "local_agent (:${AGENT_PORT})" "HTTP 200 /v1/health"
else
  REQUIRED_FAILS=$((REQUIRED_FAILS + 1))
  print_row "FAIL" "local_agent (:${AGENT_PORT})" "HTTP ${agent_code}" "bash scripts/start-ultron.sh --restart"
fi

srv_code="$(curl --silent --max-time 2 -o /dev/null -w '%{http_code}' "http://127.0.0.1:${SERVER_PORT}/api/skydive/status" 2>/dev/null || true)"
srv_code="${srv_code:-000}"
if [[ "$srv_code" == "200" || "$srv_code" == "401" ]]; then
  print_row "PASS" "server.ts (:${SERVER_PORT})" "HTTP ${srv_code} /api/skydive/status"
else
  REQUIRED_FAILS=$((REQUIRED_FAILS + 1))
  print_row "FAIL" "server.ts (:${SERVER_PORT})" "HTTP ${srv_code}" "bash scripts/start-ultron.sh --restart"
fi

cdp_code="$(curl --silent --max-time 1.5 -o /dev/null -w '%{http_code}' "http://127.0.0.1:${CDP_PORT}/json/version" 2>/dev/null || true)"
cdp_code="${cdp_code:-000}"
if [[ "$cdp_code" == "200" ]]; then
  print_row "PASS" "Chrome CDP (:${CDP_PORT})" "Isolated Chrome CDP ready"
else
  print_row "WARN" "Chrome CDP (:${CDP_PORT})" "Not listening (HTTP ${cdp_code})" "bash scripts/start-ultron.sh --with-chrome-cdp"
fi

# 2. Live subsystem endpoints
if [[ "$agent_code" == "200" ]]; then
  portal_json="$(curl --silent --max-time 2 "${AUTH_ARGS[@]}" "http://${AGENT_HOST}:${AGENT_PORT}/v1/portal/status" 2>/dev/null || echo "")"
  if [[ -n "$portal_json" ]]; then
    portal_info="$(python3 - "$portal_json" <<'PY' 2>/dev/null || echo "invalid"
import json, sys
p = json.loads(sys.argv[1])
auth = p.get("portal_authorized", p.get("remote_desktop_authorized"))
print(f"authorized={auth}, locked={p.get('session_locked')}, state={p.get('portal_state')}, backend={p.get('active_backend', p.get('backend'))}")
PY
)"
    print_row "PASS" "Portal status" "$portal_info"
  else
    print_row "WARN" "Portal status" "Endpoint unreachable" "curl -s http://127.0.0.1:${AGENT_PORT}/v1/portal/status"
  fi

  workers_json="$(curl --silent --max-time 2 "${AUTH_ARGS[@]}" "http://${AGENT_HOST}:${AGENT_PORT}/v1/workers/status" 2>/dev/null || echo "")"
  if [[ -n "$workers_json" ]]; then
    workers_info="$(python3 - "$workers_json" <<'PY' 2>/dev/null || echo "invalid"
import json, sys
w = json.loads(sys.argv[1])
print(f"running={w.get('running', [])}, queue_count={w.get('queue_count', 0)}")
PY
)"
    print_row "PASS" "Workers status" "$workers_info"
  else
    print_row "WARN" "Workers status" "Endpoint unreachable" "bash scripts/start-ultron.sh --restart"
  fi
fi

# 3. Host readiness (groups, binaries, Python modules, restore file perms)
USER_GROUPS="$(id -nG "${USER:-$(id -un)}" 2>/dev/null || true)"
for grp in video input; do
  if printf ' %s ' "$USER_GROUPS" | grep -q " ${grp} "; then
    print_row "PASS" "Group: ${grp}" "${USER:-user} is a member"
  else
    print_row "WARN" "Group: ${grp}" "Missing membership" "sudo usermod -aG ${grp} \$USER && echo 'Log out and back in'"
  fi
done

for bin in brightnessctl grim ydotool; do
  if command -v "$bin" >/dev/null 2>&1; then
    print_row "PASS" "Binary: ${bin}" "$(command -v "$bin")"
  else
    print_row "WARN" "Binary: ${bin}" "Not installed" "sudo apt install -y ${bin}"
  fi
done

for mod in dbus_next evdev; do
  if python3 -c "import ${mod}" >/dev/null 2>&1; then
    print_row "PASS" "Python: ${mod}" "Importable"
  else
    print_row "WARN" "Python: ${mod}" "Missing" "python3 -m pip install --user ${mod//_/-}"
  fi
done

RESTORE_FILE="${HOME}/.config/ultron/portal-restore.json"
if [[ -f "$RESTORE_FILE" ]]; then
  perms="$(stat -c '%a' "$RESTORE_FILE" 2>/dev/null || stat -f '%Lp' "$RESTORE_FILE" 2>/dev/null || echo "???")"
  if [[ "$perms" == "600" ]]; then
    print_row "PASS" "portal-restore.json" "Exists (mode 0600)"
  else
    print_row "WARN" "portal-restore.json" "Insecure mode ${perms} (expected 0600)" "chmod 600 ~/.config/ultron/portal-restore.json"
  fi
else
  print_row "WARN" "portal-restore.json" "Not created yet" "Open Wayland RemoteDesktop portal session once via POST /v1/portal/session"
fi

# 4. Optional harmless smoke test (fast-path routing verification)
if [[ "$RUN_SMOKE" -eq 1 ]]; then
  smoke_resp="$(curl --silent --max-time 5 -X POST -H 'Content-Type: application/json' \
    -d '{"transcript":"refresh this page","interactionMode":"text"}' \
    "http://127.0.0.1:${SERVER_PORT}/v1/voice/turn" 2>/dev/null || echo "")"
  if [[ -z "$smoke_resp" ]]; then
    REQUIRED_FAILS=$((REQUIRED_FAILS + 1))
    print_row "FAIL" "Smoke: refresh this page" "No response from /v1/voice/turn" "bash scripts/start-ultron.sh --restart"
  else
    smoke_check="$(python3 - "$smoke_resp" <<'PY' 2>/dev/null || echo "FAIL|invalid JSON"
import json, sys
d = json.loads(sys.argv[1])
txt = json.dumps(d).lower()
if "do it yourself" in txt or "cannot refresh" in txt or "can't refresh" in txt:
    print("FAIL|Fell back to LLM refusal")
elif d.get("ok") is True or d.get("route") or d.get("tool") or d.get("reply") or d.get("error"):
    print(f"PASS|route={d.get('route', d.get('kind', 'ok'))}")
else:
    print("WARN|Unexpected response shape")
PY
)"
    s_stat="${smoke_check%%|*}"
    s_det="${smoke_check#*|}"
    if [[ "$s_stat" == "FAIL" ]]; then
      REQUIRED_FAILS=$((REQUIRED_FAILS + 1))
      print_row "FAIL" "Smoke: refresh this page" "$s_det" "bash scripts/start-ultron.sh --restart"
    else
      print_row "$s_stat" "Smoke: refresh this page" "$s_det"
    fi
  fi
fi

unset AGENT_TOKEN

if [[ "${#REMEDIATIONS[@]}" -gt 0 ]]; then
  echo ""
  echo "Suggested fixes:"
  for line in "${REMEDIATIONS[@]}"; do
    echo "  - $line"
  done
fi

if [[ "$REQUIRED_FAILS" -gt 0 ]]; then
  echo ""
  echo "RESULT: FAIL (${REQUIRED_FAILS} required check(s) failed)"
  exit 1
fi
echo ""
echo "RESULT: PASS (all required checks passed)"
exit 0
