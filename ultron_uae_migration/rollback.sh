#!/usr/bin/env bash
set -euo pipefail
TARGET="${1:-$HOME/Documents/OpenUltron-Complete-Source}"
BACKUP_DIR="$TARGET/.ultron_backups/uae_latest"
test -f "$BACKUP_DIR/MANIFEST.txt" || { echo "[rollback] No backup manifest found at $BACKUP_DIR" >&2; exit 1; }
while IFS= read -r line; do
  action="${line%% *}"
  rel="${line#* }"
  if [[ "$action" == "RESTORE" ]]; then
    cp -p "$BACKUP_DIR/orig/$rel" "$TARGET/$rel"
  elif [[ "$action" == "REMOVE" ]]; then
    rm -f "$TARGET/$rel"
  fi
done < "$BACKUP_DIR/MANIFEST.txt"
rm -rf "$BACKUP_DIR"
echo "[rollback] Restored target to pre-UAE state."
