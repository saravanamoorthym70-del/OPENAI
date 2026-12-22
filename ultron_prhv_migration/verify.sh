#!/usr/bin/env bash
set -euo pipefail
TARGET="${1:-}"
if [[ -z "$TARGET" || ! -d "$TARGET" ]]; then
  echo "Usage: bash verify.sh <target-repo-path>" >&2
  exit 1
fi
for f in \
  server/readinessEngine.ts \
  server/readinessRouter.ts \
  scripts/ultron-host-validation.sh \
  frontend/src/lib/readinessApi.ts \
  frontend/src/pages/ProductionReadinessPage.tsx \
  server/prhvIntegration.test.ts \
  frontend/src/lib/readinessApi.test.ts \
  ULTRON_PRODUCTION_READINESS.md; do
  [[ -f "$TARGET/$f" ]] || { echo "Missing installed file: $f" >&2; exit 1; }
done
bash -n "$TARGET/scripts/ultron-host-validation.sh"
grep -q "/v1/readiness" "$TARGET/server.ts" || { echo "server.ts missing /v1/readiness mount" >&2; exit 1; }
grep -q "ProductionReadinessPage" "$TARGET/frontend/src/App.tsx" || { echo "App.tsx missing ProductionReadinessPage route" >&2; exit 1; }
grep -q "/readiness" "$TARGET/frontend/src/components/Sidebar/Sidebar.tsx" || { echo "Sidebar.tsx missing /readiness link" >&2; exit 1; }
echo "Verification passed for $TARGET"
