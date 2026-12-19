#!/usr/bin/env bash
# Verification script for ULTRON Final Ubuntu Release installation.
# Never prints API keys, pairing tokens, or secret values.
set -euo pipefail

TARGET_REPO="$HOME/Documents/OpenUltron-Complete-Source"
WITH_TESTS=0

for arg in "$@"; do
  case "$arg" in
    --with-tests) WITH_TESTS=1 ;;
    *) TARGET_REPO="$arg" ;;
  esac
done

PASS=0
WARN=0
FAIL=0

ok()   { echo "[PASS] $1"; PASS=$((PASS + 1)); }
warn() { echo "[WARN] $1"; WARN=$((WARN + 1)); }
bad()  { echo "[FAIL] $1"; FAIL=$((FAIL + 1)); }

echo "=== ULTRON Final Ubuntu Release Verification ==="
echo "Target repo : $TARGET_REPO"
echo "Session     : ${XDG_SESSION_TYPE:-unknown} (${XDG_CURRENT_DESKTOP:-unknown})"
echo ""

[[ -d "$TARGET_REPO" ]] && ok "Target repo exists" || { bad "Target repo missing: $TARGET_REPO"; exit 1; }

# 1. Preserved native Ubuntu stack
[[ -d "$TARGET_REPO/src/ultron" ]] && ok "Python backend preserved (src/ultron/)" || warn "src/ultron/ not present in this checkout"
[[ -f "$TARGET_REPO/scripts/start-ultron-linux.sh" ]] && ok "Native launcher preserved (scripts/start-ultron-linux.sh)" || warn "scripts/start-ultron-linux.sh not present"
if command -v systemctl >/dev/null 2>&1; then
  if systemctl is-active --quiet openultron-ydotoold.service 2>/dev/null; then
    ok "openultron-ydotoold.service is active"
  else
    warn "openultron-ydotoold.service is not active (needed for Wayland mouse/keyboard)"
  fi
fi

# 2. Wayland private ydotool socket permissions (no hardcoded UID)
UID_NUM="$(id -u)"
PRIMARY_SOCK="/run/openultron-ydotoold/${UID_NUM}.sock"
ALT_SOCK="/run/user/${UID_NUM}/.ydotool_socket"
if [[ -S "$PRIMARY_SOCK" && -r "$PRIMARY_SOCK" && -w "$PRIMARY_SOCK" ]]; then
  ok "Private ydotool socket ready (rw): $PRIMARY_SOCK"
elif [[ -S "$ALT_SOCK" && -r "$ALT_SOCK" && -w "$ALT_SOCK" ]]; then
  ok "User ydotool socket ready (rw): $ALT_SOCK"
elif [[ -S "$PRIMARY_SOCK" || -S "$ALT_SOCK" ]]; then
  warn "ydotool socket exists but is not readable/writable by UID $UID_NUM"
else
  warn "No ydotool socket found at $PRIMARY_SOCK or $ALT_SOCK"
fi

# 3. Pairing config mode 0600 check (never prints contents)
CFG_PATH="${ULTRON_AGENT_CONFIG_PATH:-$HOME/.config/ultron/agent-pairing.json}"
if [[ -f "$CFG_PATH" ]]; then
  if [[ -L "$CFG_PATH" ]]; then
    bad "Pairing config is a symlink (unsafe): $CFG_PATH"
  else
    MODE="$(stat -c '%a' "$CFG_PATH" 2>/dev/null || stat -f '%Lp' "$CFG_PATH" 2>/dev/null || echo 'unknown')"
    if [[ "$MODE" == "600" ]]; then
      ok "Pairing config has owner-only permissions (0600)"
    else
      warn "Pairing config permissions are $MODE (expected 600): $CFG_PATH"
    fi
  fi
else
  ok "Pairing config not yet created (will be created as mode 0600 on first run)"
fi

# 4. Syntax checks on installed additive files
if [[ -f "$TARGET_REPO/local_agent/ultron_linux_agent.py" ]] && command -v python3 >/dev/null 2>&1; then
  if python3 -m py_compile "$TARGET_REPO/local_agent/ultron_linux_agent.py" 2>/dev/null; then
    ok "Python syntax valid: local_agent/ultron_linux_agent.py"
  else
    bad "Python syntax error in local_agent/ultron_linux_agent.py"
  fi
fi

if [[ -f "$TARGET_REPO/scripts/start-ultron-unified.sh" ]]; then
  if bash -n "$TARGET_REPO/scripts/start-ultron-unified.sh" 2>/dev/null; then
    ok "Shell syntax valid: scripts/start-ultron-unified.sh"
  else
    bad "Shell syntax error in scripts/start-ultron-unified.sh"
  fi
fi

# 5. Environment variable presence (NEVER prints values)
if [[ -n "${GEMINI_API_KEY:-}" ]]; then
  ok "GEMINI_API_KEY is set in environment (value hidden)"
elif [[ -f "$TARGET_REPO/.env" ]] && grep -qE '^[[:space:]]*GEMINI_API_KEY=.' "$TARGET_REPO/.env"; then
  ok "GEMINI_API_KEY is set in .env (value hidden)"
else
  warn "GEMINI_API_KEY not configured (Gemini conversation/research will report unavailable honestly)"
fi

# 6. Optional automated tests
if [[ "$WITH_TESTS" -eq 1 ]]; then
  echo ""
  echo "--- Running automated tests ---"
  if [[ -f "$TARGET_REPO/local_agent/test_agent.py" ]] && command -v python3 >/dev/null 2>&1; then
    if (cd "$TARGET_REPO" && ULTRON_EPHEMERAL_TOKEN=1 python3 -m unittest discover -s local_agent -p "test_*.py" >/dev/null); then
      ok "Local Linux agent Python unit tests passed"
    else
      bad "Local Linux agent Python unit tests failed"
    fi
  fi
  if command -v node >/dev/null 2>&1 && ls "$TARGET_REPO"/server/*.test.ts >/dev/null 2>&1; then
    if [[ -f "$TARGET_REPO/server/voiceCommandRouter.ts" && -f "$TARGET_REPO/server/safety.ts" ]]; then
      if (cd "$TARGET_REPO" && ULTRON_DISABLE_PERSISTED_PAIRING=1 ULTRON_EPHEMERAL_TOKEN=1 ULTRON_EPHEMERAL_MEMORY=1 ULTRON_EPHEMERAL_AUTH=1 ULTRON_EPHEMERAL_AUDIT=1 node --experimental-strip-types --test server/*.test.ts >/dev/null 2>&1); then
        ok "Node server regression tests passed"
      else
        bad "Node server regression tests failed"
      fi
    else
      warn "Optional Node companion files (server/safety.ts, server/voiceCommandRouter.ts) not installed in target repo; skipped Node companion server tests"
    fi
  fi
fi

echo ""
echo "Summary: PASS=$PASS WARN=$WARN FAIL=$FAIL"
[[ "$FAIL" -eq 0 ]]
