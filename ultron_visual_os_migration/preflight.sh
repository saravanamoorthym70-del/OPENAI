#!/usr/bin/env bash
set -euo pipefail

# Read-only preflight check for OpenUltron Visual OS Agent migration.
# Never modifies repository files, secrets, or systemd services.

TARGET_DIR="${1:-$PWD}"
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

echo "=== Ultron Visual OS Agent — Preflight Check ==="
echo "Target repo : $TARGET_DIR"
echo "Package dir : $SCRIPT_DIR"
echo

if [[ ! -d "$TARGET_DIR" ]]; then
  echo "FAIL: Target directory does not exist: $TARGET_DIR" >&2
  exit 1
fi

WARN=0
FAIL=0

check_bin() {
  local name="$1"
  local required="$2"
  if command -v "$name" >/dev/null 2>&1; then
    echo "OK   : found $name ($(command -v "$name"))"
  elif [[ "$required" == "required" ]]; then
    echo "FAIL : missing required binary: $name" >&2
    FAIL=$((FAIL + 1))
  else
    echo "WARN : optional tool not found: $name"
    WARN=$((WARN + 1))
  fi
}

check_bin python3 required
check_bin sha256sum required
check_bin node optional
check_bin npx optional
check_bin ydotool optional
check_bin grim optional
check_bin gnome-screenshot optional
check_bin spectacle optional
check_bin gdbus optional
check_bin tesseract optional
check_bin wlr-randr optional
check_bin xrandr optional

echo
SESSION_TYPE="${XDG_SESSION_TYPE:-unknown}"
echo "Session type : $SESSION_TYPE"
echo "Wayland disp : ${WAYLAND_DISPLAY:-unset}"
echo "Display      : ${DISPLAY:-unset}"

if [[ "$SESSION_TYPE" != "wayland" && -z "${WAYLAND_DISPLAY:-}" ]]; then
  echo "WARN : Not running inside an active Wayland session (live Wayland capture/HID checks skipped)."
  WARN=$((WARN + 1))
fi

YDOTOOL_SOCK="${YDOTOOL_SOCKET:-/run/openultron-ydotoold/1000.sock}"
if [[ -S "$YDOTOOL_SOCK" ]]; then
  echo "OK   : ydotool socket exists: $YDOTOOL_SOCK"
else
  echo "WARN : ydotool socket not present/accessible at $YDOTOOL_SOCK"
  WARN=$((WARN + 1))
fi

if [[ -f "$SCRIPT_DIR/SHA256SUMS" ]]; then
  if (cd "$SCRIPT_DIR" && sha256sum -c SHA256SUMS --quiet); then
    echo "OK   : package SHA256SUMS verified"
  else
    echo "FAIL : package SHA256SUMS verification failed" >&2
    FAIL=$((FAIL + 1))
  fi
else
  echo "FAIL : missing SHA256SUMS in package" >&2
  FAIL=$((FAIL + 1))
fi

echo
echo "Protected path check (will never be modified by install.sh):"
for p in "src/ultron" "src/ultron/server/linux_desktop_control.py" "scripts/start-ultron-linux.sh" "openultron-ydotoold.service" ".env"; do
  if [[ -e "$TARGET_DIR/$p" ]]; then
    echo "PRESENT (protected): $p"
  else
    echo "ABSENT  (protected): $p"
  fi
done

echo
echo "Target file status:"
for rel in \
  "local_agent/ultron_linux_agent.py" \
  "server/intentRouter.ts" \
  "server/safety.ts" \
  "server/skydiveRouter.ts" \
  "local_agent/test_agent.py" \
  "server/skydiveRouter.test.ts"; do
  if [[ -f "$TARGET_DIR/$rel" ]]; then
    echo "MODIFY (backup first): $rel"
  else
    echo "CREATE (new file)    : $rel"
  fi
done

echo
echo "Summary: failures=$FAIL warnings=$WARN"
if [[ "$FAIL" -gt 0 ]]; then
  exit 1
fi
