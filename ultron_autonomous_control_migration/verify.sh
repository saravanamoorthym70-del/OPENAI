#!/usr/bin/env bash
set -euo pipefail
TARGET="${1:-$HOME/Documents/OpenUltron-Complete-Source}"
test -d "$TARGET" || { echo "[verify] ERROR: Target missing: $TARGET" >&2; exit 1; }
(cd "$TARGET" && python3 -m py_compile local_agent/ultron_linux_agent.py)
(cd "$TARGET" && npx tsx --test server/permissionManager.test.ts server/terminalExecutor.test.ts server/systemTools.test.ts server/permissionsRouter.test.ts)
(cd "$TARGET" && PYTHONPATH=local_agent python3 -m unittest local_agent/test_agent.py)
echo "[verify] OK"
