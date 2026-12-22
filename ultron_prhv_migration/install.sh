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
  "server/readinessRouter.ts"
  "server/universalActionEngine.ts"
  "scripts/ultron-host-validation.sh"
  "frontend/src/lib/readinessApi.ts"
  "frontend/src/pages/ProductionReadinessPage.tsx"
  "frontend/src/App.tsx"
  "frontend/src/components/Sidebar/Sidebar.tsx"
)
TESTS=(
  "prhvIntegration.test.ts:server/prhvIntegration.test.ts"
  "readinessApi.test.ts:frontend/src/lib/readinessApi.test.ts"
)
DOCS=(
  "ULTRON_PRODUCTION_READINESS.md"
  "ULTRON_INTEGRATION_TEST_REPORT.md"
  "ULTRON_SECURITY_AUDIT.md"
  "ULTRON_HOST_VALIDATION_REPORT.md"
  "ULTRON_KNOWN_LIMITATIONS.md"
)
BACKUP_DIR="$TARGET/.ultron_prhv_backup"

if [[ "$DRY_RUN" -eq 1 ]]; then
  echo "[DRY RUN] Would install PRHV files into $TARGET:"
  for f in "${FILES[@]}"; do echo "  - $f"; done
  for t in "${TESTS[@]}"; do echo "  - ${t#*:}"; done
  for d in "${DOCS[@]}"; do echo "  - $d"; done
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
    if [[ -f "$TARGET/$d" ]]; then
      cp -p "$TARGET/$d" "$BACKUP_DIR/$d"
    else
      echo "$d" >> "$BACKUP_DIR/created_files.list"
    fi
  done
fi

for f in "${FILES[@]}"; do
  mkdir -p "$TARGET/$(dirname "$f")"
  cp -p "$SCRIPT_DIR/files/$f" "$TARGET/$f"
done
chmod +x "$TARGET/scripts/ultron-host-validation.sh"
for t in "${TESTS[@]}"; do
  src="${t%%:*}"
  dest="${t#*:}"
  mkdir -p "$TARGET/$(dirname "$dest")"
  cp -p "$SCRIPT_DIR/tests/$src" "$TARGET/$dest"
done
for d in "${DOCS[@]}"; do
  cp -p "$SCRIPT_DIR/docs/$d" "$TARGET/$d"
done
echo "Installed ULTRON PRHV v1.0.0 into $TARGET"
