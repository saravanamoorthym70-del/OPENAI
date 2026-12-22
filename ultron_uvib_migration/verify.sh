#!/usr/bin/env bash
set -euo pipefail
TARGET="${1:-}"
if [[ -z "$TARGET" || ! -d "$TARGET" ]]; then
  echo "Usage: bash verify.sh <target-repo-path>" >&2
  exit 1
fi
for f in \
  server.ts \
  server/readinessEngine.ts \
  server/reliabilityEngine.ts \
  server/voiceCommandRouter.ts \
  server/intentRouter.ts \
  server/voiceIntelligenceBridge.ts \
  server/voiceRouter.ts \
  server/companionRouter.ts \
  server/uvib.test.ts \
  frontend/src/lib/companionApi.ts \
  frontend/src/pages/CompanionPage.tsx \
  frontend/src/lib/uvibApi.test.ts \
  UVIB_TEST_REPORT.md; do
  [[ -f "$TARGET/$f" ]] || { echo "Missing installed UVIB file: $f" >&2; exit 1; }
done
grep -q "/v1/voice" "$TARGET/server.ts" || { echo "server.ts missing /v1/voice mount" >&2; exit 1; }
grep -q "setVoiceBridge" "$TARGET/server/companionRouter.ts" || { echo "companionRouter.ts missing setVoiceBridge hook" >&2; exit 1; }
grep -q "Unified Voice Intelligence Bridge Status" "$TARGET/frontend/src/pages/CompanionPage.tsx" || { echo "CompanionPage.tsx missing UVIB live strip" >&2; exit 1; }
echo "UVIB verification passed for $TARGET"
