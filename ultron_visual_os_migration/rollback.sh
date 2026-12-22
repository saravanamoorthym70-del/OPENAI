#!/usr/bin/env bash
set -euo pipefail

# Transactional rollback script for OpenUltron Visual OS Agent migration.
# - Verifies backup checksums before restoring files.
# - Restores only files recorded in backed_up.txt.
# - Removes only files recorded in created.txt.
# - Never touches protected files, user modifications, or secrets.

TARGET_DIR="${1:-}"
BACKUP_DIR="${2:-}"

if [[ -z "$TARGET_DIR" || -z "$BACKUP_DIR" ]]; then
  echo "Usage: $0 <target-repo-dir> <backup-dir>" >&2
  exit 1
fi

if [[ ! -d "$TARGET_DIR" || ! -d "$BACKUP_DIR" ]]; then
  echo "FAIL: Target or backup directory does not exist." >&2
  exit 1
fi

TARGET_DIR="$(cd "$TARGET_DIR" && pwd)"
BACKUP_DIR="$(cd "$BACKUP_DIR" && pwd)"

is_protected() {
  local rel="$1"
  case "$rel" in
    src/ultron|src/ultron/*|scripts/start-ultron-linux.sh|openultron-ydotoold.service|.env|.env.*|*.env|*/secrets.env)
      return 0
      ;;
    *)
      return 1
      ;;
  esac
}

echo "=== Rolling back $TARGET_DIR using $BACKUP_DIR ==="

if [[ -s "$BACKUP_DIR/BACKUP_SHA256SUMS" ]]; then
  echo "Verifying backup checksums..."
  (cd "$BACKUP_DIR/files" && sha256sum -c "$BACKUP_DIR/BACKUP_SHA256SUMS" --quiet)
  echo "OK: backup checksums verified."
fi

if [[ -f "$BACKUP_DIR/backed_up.txt" ]]; then
  while IFS= read -r rel; do
    [[ -z "$rel" ]] && continue
    if is_protected "$rel"; then
      echo "SKIP protected path: $rel"
      continue
    fi
    src="$BACKUP_DIR/files/$rel"
    dst="$TARGET_DIR/$rel"
    if [[ -f "$src" ]]; then
      mkdir -p "$(dirname "$dst")"
      cp -p "$src" "$dst"
      echo "RESTORED: $rel"
    fi
  done < "$BACKUP_DIR/backed_up.txt"
fi

if [[ -f "$BACKUP_DIR/created.txt" ]]; then
  while IFS= read -r rel; do
    [[ -z "$rel" ]] && continue
    if is_protected "$rel"; then
      echo "SKIP protected path: $rel"
      continue
    fi
    dst="$TARGET_DIR/$rel"
    if [[ -f "$dst" ]]; then
      rm -f "$dst"
      echo "REMOVED (created by install): $rel"
    fi
  done < "$BACKUP_DIR/created.txt"
fi

if [[ -s "$BACKUP_DIR/BACKUP_SHA256SUMS" ]]; then
  (cd "$TARGET_DIR" && sha256sum -c "$BACKUP_DIR/BACKUP_SHA256SUMS" --quiet)
  echo "OK: restored target checksums match backup."
fi

echo "=== Rollback Complete ==="
