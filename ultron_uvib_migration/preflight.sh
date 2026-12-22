#!/usr/bin/env bash
set -euo pipefail
TARGET="${1:-}"
if [[ -z "$TARGET" || ! -d "$TARGET" ]]; then
  echo "Usage: bash preflight.sh <target-repo-path>" >&2
  exit 1
fi
for req in \
  server.ts \
  server/companionRouter.ts \
  server/universalActionEngine.ts \
  server/reliabilityEngine.ts \
  server/readinessEngine.ts \
  server/voiceCommandRouter.ts \
  server/intentRouter.ts \
  frontend/src/lib/companionApi.ts \
  frontend/src/pages/CompanionPage.tsx; do
  if [[ ! -f "$TARGET/$req" ]]; then
    echo "Preflight failed: missing required base file $req in $TARGET" >&2
    exit 1
  fi
done
echo "UVIB preflight passed for $TARGET"
