#!/usr/bin/env bash
set -euo pipefail
TARGET="${1:-}"
if [[ -z "$TARGET" || ! -d "$TARGET" ]]; then
  echo "Usage: bash rollback.sh <target-repo-path>" >&2
  exit 1
fi
BACKUP_DIR="$TARGET/.ultron_reliability_backup"
if [[ ! -d "$BACKUP_DIR" ]]; then
  echo "No backup directory found at $BACKUP_DIR" >&2
  exit 1
fi
if [[ -f "$BACKUP_DIR/created_files.list" ]]; then
  while IFS= read -r rel; do
    [[ -n "$rel" ]] && rm -f "$TARGET/$rel"
  done < "$BACKUP_DIR/created_files.list"
fi
(cd "$BACKUP_DIR" && find . -type f ! -name created_files.list -print0) | while IFS= read -r -d "" rel; do
  clean="${rel#./}"
  mkdir -p "$TARGET/$(dirname "$clean")"
  cp -p "$BACKUP_DIR/$clean" "$TARGET/$clean"
done
rm -rf "$BACKUP_DIR"
echo "Rolled back ULTRON RRS cleanly in $TARGET"
