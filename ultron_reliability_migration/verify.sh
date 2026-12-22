#!/usr/bin/env bash
set -euo pipefail
TARGET="${1:-}"
if [[ -z "$TARGET" || ! -d "$TARGET" ]]; then
  echo "Usage: bash verify.sh <target-repo-path>" >&2
  exit 1
fi
for f in \
  server/reliabilityEngine.ts \
  server/reliabilityRouter.ts \
  server/safety.ts \
  frontend/src/lib/reliabilityApi.ts \
  frontend/src/pages/ReliabilityCenterPage.tsx \
  server/reliabilityEngine.test.ts \
  frontend/src/lib/reliabilityApi.test.ts; do
  [[ -f "$TARGET/$f" ]] || { echo "Missing installed file: $f" >&2; exit 1; }
done
grep -q "/v1/reliability" "$TARGET/server.ts" || { echo "server.ts missing /v1/reliability mount" >&2; exit 1; }
grep -q "ReliabilityCenterPage" "$TARGET/frontend/src/App.tsx" || { echo "App.tsx missing ReliabilityCenterPage route" >&2; exit 1; }
grep -q "/reliability" "$TARGET/frontend/src/components/Sidebar/Sidebar.tsx" || { echo "Sidebar.tsx missing /reliability link" >&2; exit 1; }
echo "Verification passed for $TARGET"
