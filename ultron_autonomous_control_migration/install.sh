#!/usr/bin/env bash
set -euo pipefail
DRY_RUN=0
TARGET=""
for arg in "$@"; do
  case "$arg" in
    --dry-run) DRY_RUN=1 ;;
    *) TARGET="$arg" ;;
  esac
done
TARGET="${TARGET:-$HOME/Documents/OpenUltron-Complete-Source}"
SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
BACKUP_DIR="$TARGET/.ultron_backups/autonomous_control_latest"

FILES=(
  "server.ts"
  "server/permissionManager.ts"
  "server/terminalExecutor.ts"
  "server/systemTools.ts"
  "server/permissionsRouter.ts"
  "server/safety.ts"
  "server/voiceCommandRouter.ts"
  "server/orchestrator.ts"
  "local_agent/ultron_linux_agent.py"
  "frontend/src/lib/systemControlApi.ts"
  "frontend/src/pages/SystemControlPage.tsx"
  "frontend/src/App.tsx"
  "frontend/src/components/Sidebar/Sidebar.tsx"
)
TESTS=(
  "server/permissionManager.test.ts"
  "server/terminalExecutor.test.ts"
  "server/systemTools.test.ts"
  "server/permissionsRouter.test.ts"
  "server/autonomousControlIntegration.test.ts"
  "frontend/src/lib/systemControlApi.test.ts"
  "local_agent/test_agent.py"
)

if [[ "$DRY_RUN" -eq 1 ]]; then
  echo "[install --dry-run] Target: $TARGET (no files modified)"
  for rel in "${FILES[@]}"; do echo "  would install: $rel"; done
  for rel in "${TESTS[@]}"; do echo "  would install test: $rel"; done
  exit 0
fi

test -d "$TARGET" || { echo "[install] ERROR: Target missing: $TARGET" >&2; exit 1; }
(cd "$SCRIPT_DIR" && sha256sum -c SHA256SUMS >/dev/null)

if [[ ! -f "$BACKUP_DIR/MANIFEST.txt" ]]; then
  mkdir -p "$BACKUP_DIR"
  : > "$BACKUP_DIR/MANIFEST.txt"
  for rel in "${FILES[@]}" "${TESTS[@]}"; do
    if [[ -f "$TARGET/$rel" ]]; then
      mkdir -p "$BACKUP_DIR/orig/$(dirname "$rel")"
      cp -p "$TARGET/$rel" "$BACKUP_DIR/orig/$rel"
      echo "RESTORE $rel" >> "$BACKUP_DIR/MANIFEST.txt"
    else
      echo "REMOVE $rel" >> "$BACKUP_DIR/MANIFEST.txt"
    fi
  done
fi

for rel in "${FILES[@]}"; do
  mkdir -p "$TARGET/$(dirname "$rel")"
  cp -p "$SCRIPT_DIR/files/$rel" "$TARGET/$rel"
done
for rel in "${TESTS[@]}"; do
  mkdir -p "$TARGET/$(dirname "$rel")"
  cp -p "$SCRIPT_DIR/tests/$rel" "$TARGET/$rel"
done
echo "[install] Applied autonomous control files and tests to $TARGET"
