#!/usr/bin/env bash
set -euo pipefail
DRY_RUN=0
if [[ "${1:-}" == "--dry-run" ]]; then
  DRY_RUN=1
  shift
fi
TARGET="${1:-}"
if [[ -z "$TARGET" || ! -d "$TARGET" ]]; then
  echo "Usage: bash install.sh [--dry-run] <target-repo-path>" >&2
  exit 1
fi
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
FILES=(
  "server.ts"
  "server/readinessEngine.ts"
  "server/reliabilityEngine.ts"
  "server/voiceCommandRouter.ts"
  "server/intentRouter.ts"
  "server/voiceIntelligenceBridge.ts"
  "server/voiceRouter.ts"
  "server/companionRouter.ts"
  "frontend/src/lib/companionApi.ts"
  "frontend/src/pages/CompanionPage.tsx"
)
TESTS=(
  "uvib.test.ts:server/uvib.test.ts"
  "uvibApi.test.ts:frontend/src/lib/uvibApi.test.ts"
)
DOCS=(
  "TEST_REPORT.md:UVIB_TEST_REPORT.md"
)
BACKUP_DIR="$TARGET/.ultron_uvib_backup"

if [[ "$DRY_RUN" -eq 1 ]]; then
  echo "[DRY RUN] Would install UVIB files into $TARGET:"
  for f in "${FILES[@]}"; do echo "  - $f"; done
  for t in "${TESTS[@]}"; do echo "  - ${t#*:}"; done
  for d in "${DOCS[@]}"; do echo "  - ${d#*:}"; done
  exit 0
fi

if [[ ! -d "$BACKUP_DIR" ]]; then
  mkdir -p "$BACKUP_DIR"
  : > "$BACKUP_DIR/created_files.list"
  for f in "${FILES[@]}"; do
    if [[ -f "$TARGET/$f" ]]; then
      mkdir -p "$BACKUP_DIR/$(dirname "$f")"
      cp -p "$TARGET/$f" "$BACKUP_DIR/$f"
    else
      echo "$f" >> "$BACKUP_DIR/created_files.list"
    fi
  done
  for t in "${TESTS[@]}"; do
    dest="${t#*:}"
    if [[ -f "$TARGET/$dest" ]]; then
      mkdir -p "$BACKUP_DIR/$(dirname "$dest")"
      cp -p "$TARGET/$dest" "$BACKUP_DIR/$dest"
    else
      echo "$dest" >> "$BACKUP_DIR/created_files.list"
    fi
  done
  for d in "${DOCS[@]}"; do
    dest="${d#*:}"
    if [[ -f "$TARGET/$dest" ]]; then
      cp -p "$TARGET/$dest" "$BACKUP_DIR/$dest"
    else
      echo "$dest" >> "$BACKUP_DIR/created_files.list"
    fi
  done
fi

for f in "${FILES[@]}"; do
  mkdir -p "$TARGET/$(dirname "$f")"
  cp -p "$SCRIPT_DIR/files/$f" "$TARGET/$f"
done
for t in "${TESTS[@]}"; do
  src="${t%%:*}"
  dest="${t#*:}"
  mkdir -p "$TARGET/$(dirname "$dest")"
  cp -p "$SCRIPT_DIR/tests/$src" "$TARGET/$dest"
done
for d in "${DOCS[@]}"; do
  src="${d%%:*}"
  dest="${d#*:}"
  cp -p "$SCRIPT_DIR/$src" "$TARGET/$dest"
done
echo "Installed ULTRON UVIB v1.0.0 into $TARGET"
