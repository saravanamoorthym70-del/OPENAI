#!/usr/bin/env bash
set -uo pipefail

# Single read-only automated verification script for the actual Ubuntu host.
# Checks repo structure, private openultron-ydotoold socket, file permissions,
# pairing/memory/auth/audit security (never prints secret values), deps, and
# runs isolated unit tests when requested (--with-tests).

TARGET_REPO="${1:-$HOME/Documents/OpenUltron-Complete-Source}"
RUN_TESTS=0
if [[ "${2:-}" == "--with-tests" || "${1:-}" == "--with-tests" ]]; then
  RUN_TESTS=1
  if [[ "${1:-}" == "--with-tests" ]]; then
    TARGET_REPO="$HOME/Documents/OpenUltron-Complete-Source"
  fi
fi

UID_NUM="$(id -u)"
PRIVATE_SOCK="/run/openultron-ydotoold/${UID_NUM}.sock"
LEGACY_SOCK="/run/user/${UID_NUM}/.ydotool_socket"
CONFIG_DIR="${HOME}/.config/ultron"
PAIRING_CFG="${ULTRON_AGENT_CONFIG_PATH:-$CONFIG_DIR/agent-pairing.json}"
MEMORY_CFG="${ULTRON_MEMORY_PATH:-$CONFIG_DIR/memory-store.json}"
USERS_CFG="${ULTRON_USERS_PATH:-$CONFIG_DIR/users.json}"
AUDIT_CFG="${ULTRON_AUDIT_PATH:-$CONFIG_DIR/audit.jsonl}"

PASS=0
WARN=0
FAIL=0

ok()   { echo "[PASS] $1"; PASS=$((PASS + 1)); }
warn() { echo "[WARN] $1"; WARN=$((WARN + 1)); }
fail() { echo "[FAIL] $1"; FAIL=$((FAIL + 1)); }

echo "================================================================"
echo "Ultron Release Verification (Ubuntu Host / Read-Only)"
echo "Target repo : $TARGET_REPO"
echo "User UID    : $UID_NUM"
echo "Session     : ${XDG_SESSION_TYPE:-unknown} / ${XDG_CURRENT_DESKTOP:-unknown}"
echo "================================================================"

echo ""
echo "--- 1. Repository & Preserved Python Backend ---"
if [[ -d "$TARGET_REPO" ]]; then
  ok "Found repository directory: $TARGET_REPO"
else
  fail "Repository directory not found: $TARGET_REPO"
fi

for rel in "src/ultron" "frontend" "scripts/start-ultron-linux.sh" "server.ts"; do
  if [[ -e "$TARGET_REPO/$rel" ]]; then
    ok "Present: $rel"
  else
    warn "Not found in checkout: $rel"
  fi
done

if [[ -f "$TARGET_REPO/src/ultron/server/linux_desktop_control.py" ]]; then
  ok "Existing Python desktop control module preserved: src/ultron/server/linux_desktop_control.py"
else
  warn "src/ultron/server/linux_desktop_control.py not found (check path in your checkout)"
fi

for rel in \
  "local_agent/ultron_linux_agent.py" \
  "scripts/start-ultron-unified.sh" \
  "server/intentRouter.ts" \
  "server/security.ts" \
  "server/memoryStore.ts" \
  "server/developerMode.ts" \
  "server/safety.ts" \
  "server/voiceCommandRouter.ts" \
  "server/companionRouter.ts" \
  "frontend/src/lib/workspaceApi.ts" \
  "frontend/src/components/Companion/WorkspaceSuitePanel.tsx"
do
  if [[ -f "$TARGET_REPO/$rel" ]]; then
    ok "Release file present: $rel"
  else
    warn "Release file not yet installed: $rel"
  fi
done

if [[ -f "$TARGET_REPO/local_agent/ultron_linux_agent.py" ]] && command -v python3 >/dev/null 2>&1; then
  if python3 -m py_compile "$TARGET_REPO/local_agent/ultron_linux_agent.py" 2>/dev/null; then
    ok "Python syntax check passed: local_agent/ultron_linux_agent.py"
  else
    fail "Python syntax error in: local_agent/ultron_linux_agent.py"
  fi
fi

if [[ -f "$TARGET_REPO/scripts/start-ultron-unified.sh" ]]; then
  if bash -n "$TARGET_REPO/scripts/start-ultron-unified.sh" 2>/dev/null; then
    ok "Shell syntax check passed: scripts/start-ultron-unified.sh"
  else
    fail "Shell syntax error in: scripts/start-ultron-unified.sh"
  fi
fi

echo ""
echo "--- 2. Private ydotool Systemd Service & Socket ---"
if command -v systemctl >/dev/null 2>&1; then
  if systemctl is-active --quiet openultron-ydotoold.service 2>/dev/null; then
    ok "openultron-ydotoold.service is active"
  else
    warn "openultron-ydotoold.service is not active"
  fi
  if systemctl is-enabled --quiet openultron-ydotoold.service 2>/dev/null; then
    ok "openultron-ydotoold.service is enabled at boot"
  else
    warn "openultron-ydotoold.service is not enabled at boot"
  fi
else
  warn "systemctl not available in this environment"
fi

if [[ -S "$PRIVATE_SOCK" ]]; then
  SOCK_MODE="$(stat -c '%a' "$PRIVATE_SOCK" 2>/dev/null || echo 'unknown')"
  SOCK_OWNER="$(stat -c '%U:%G' "$PRIVATE_SOCK" 2>/dev/null || echo 'unknown')"
  if [[ -r "$PRIVATE_SOCK" && -w "$PRIVATE_SOCK" ]]; then
    ok "Private Unix socket ready: $PRIVATE_SOCK (mode=$SOCK_MODE, owner=$SOCK_OWNER)"
  else
    fail "Private Unix socket NOT read/write by current user: $PRIVATE_SOCK (mode=$SOCK_MODE, owner=$SOCK_OWNER)"
  fi
else
  fail "Private Unix socket missing or not a socket: $PRIVATE_SOCK"
fi

if [[ -S "$LEGACY_SOCK" ]]; then
  warn "Legacy socket also present: $LEGACY_SOCK (agent prioritizes $PRIVATE_SOCK)"
fi

echo ""
echo "--- 3. Owner-Only (0600) Runtime Config Security (values hidden) ---"
check_0600() {
  local label="$1"
  local fpath="$2"
  if [[ -f "$fpath" ]]; then
    local mode
    mode="$(stat -c '%a' "$fpath" 2>/dev/null || echo 'unknown')"
    if [[ "$mode" == "600" ]]; then
      ok "$label permissions OK (0600): $fpath"
    else
      fail "$label permissions too open ($mode): $fpath (fix: chmod 600 \"$fpath\")"
    fi
  else
    warn "$label not yet created: $fpath"
  fi
}

check_0600 "Pairing config" "$PAIRING_CFG"
check_0600 "Memory store" "$MEMORY_CFG"
check_0600 "Users store" "$USERS_CFG"
check_0600 "Audit log" "$AUDIT_CFG"

echo ""
echo "--- 4. Runtime & System Dependencies ---"
for bin in python3 node npm; do
  if command -v "$bin" >/dev/null 2>&1; then
    ok "$bin available: $(command -v "$bin")"
  else
    fail "Required binary missing: $bin"
  fi
done

for bin in ydotool ydotoold tesseract wl-copy wl-paste playerctl wpctl pactl brightnessctl loginctl gnome-screenshot xdg-open; do
  if command -v "$bin" >/dev/null 2>&1; then
    ok "Desktop binary available: $bin"
  else
    warn "Optional desktop binary missing: $bin"
  fi
done

echo ""
echo "--- 5. Environment Variable Presence (values hidden) ---"
for var in GEMINI_API_KEY OLLAMA_BASE_URL OLLAMA_MODEL ULTRON_REQUIRE_AUTH ULTRON_ADMIN_PASSCODE ULTRON_SESSION_SECRET YDOTOOL_SOCKET ULTRON_YDOTOOL_SOCKET ULTRON_AGENT_PORT; do
  if [[ -n "${!var:-}" ]]; then
    ok "Env var set: $var"
  else
    warn "Env var unset: $var"
  fi
done

if [[ "$RUN_TESTS" -eq 1 && -d "$TARGET_REPO" ]]; then
  echo ""
  echo "--- 6. Isolated Automated Test Suite (--with-tests) ---"
  if [[ -d "$TARGET_REPO/local_agent" ]]; then
    if (cd "$TARGET_REPO" && ULTRON_EPHEMERAL_TOKEN=1 python3 -m unittest discover -s local_agent -p "test_*.py"); then
      ok "Python agent unit tests passed"
    else
      fail "Python agent unit tests failed"
    fi
  fi
  if [[ -f "$TARGET_REPO/server/intentRouter.test.ts" ]]; then
    if (cd "$TARGET_REPO" && ULTRON_DISABLE_PERSISTED_PAIRING=1 ULTRON_EPHEMERAL_TOKEN=1 ULTRON_EPHEMERAL_MEMORY=1 ULTRON_EPHEMERAL_AUTH=1 ULTRON_EPHEMERAL_AUDIT=1 node --experimental-strip-types --test server/*.test.ts); then
      ok "Node server unit tests passed"
    else
      fail "Node server unit tests failed"
    fi
  fi
  if [[ -f "$TARGET_REPO/frontend/package.json" ]]; then
    if (cd "$TARGET_REPO" && npm --prefix frontend run test -- --run); then
      ok "Frontend Vitest suite passed"
    else
      fail "Frontend Vitest suite failed"
    fi
  fi
fi

echo ""
echo "================================================================"
echo "Summary: PASS=$PASS  WARN=$WARN  FAIL=$FAIL"
echo "Note: Passing this script verifies files, socket, permissions, and"
echo "      simulated tests only. Verify physical mouse/keyboard/brightness"
echo "      on your GNOME Wayland desktop after launching."
echo "================================================================"

if [[ "$FAIL" -gt 0 ]]; then
  exit 1
fi
exit 0
