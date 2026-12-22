#!/usr/bin/env bash
set -euo pipefail
TARGET="${1:-$HOME/Documents/OpenUltron-Complete-Source}"
test -d "$TARGET" || { echo "[preflight] ERROR: Target missing: $TARGET" >&2; exit 1; }
for req in server/permissionManager.ts server/terminalExecutor.ts server/systemTools.ts; do
  test -f "$TARGET/$req" || { echo "[preflight] ERROR: Missing prerequisite $req (install Autonomous Linux Control v1.1.0 first)" >&2; exit 1; }
done
echo "[preflight] Target OK: $TARGET"
