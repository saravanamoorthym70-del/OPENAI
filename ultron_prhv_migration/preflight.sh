#!/usr/bin/env bash
set -euo pipefail
TARGET="${1:-}"
if [[ -z "$TARGET" || ! -d "$TARGET" ]]; then
  echo "Usage: bash preflight.sh <target-repo-path>" >&2
  exit 1
fi
for req in server.ts server/universalActionEngine.ts server/reliabilityEngine.ts frontend/src/App.tsx frontend/src/components/Sidebar/Sidebar.tsx; do
  if [[ ! -f "$TARGET/$req" ]]; then
    echo "Preflight failed: missing required base file $req in $TARGET" >&2
    exit 1
  fi
done
echo "Preflight passed for $TARGET"
