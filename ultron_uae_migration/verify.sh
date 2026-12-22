#!/usr/bin/env bash
set -euo pipefail
TARGET="${1:-$HOME/Documents/OpenUltron-Complete-Source}"
test -d "$TARGET" || { echo "[verify] ERROR: Target missing: $TARGET" >&2; exit 1; }
(cd "$TARGET" && npx tsx --test server/universalActionEngine.test.ts)
(cd "$TARGET" && npm --prefix frontend run test -- --run src/lib/uaeApi.test.ts)
echo "[verify] UAE verification completed."
