#!/usr/bin/env bash
set -euo pipefail
TARGET="${1:-$HOME/Documents/OpenUltron-Complete-Source}"
BACKUP_DIR="$TARGET/.ultron_backups/autonomous_control_latest"
test -f "$BACKUP_DIR/MANIFEST.txt" || { echo "[rollback] ERROR: No backup manifest found at $BACKUP_DIR" >&2; exit 1; }
while IFS= read -r line; do
  ACTION="${line%% *}"
  REL="${line#* }"
  if [[ "$ACTION" == "RESTORE" ]]; then
    mkdir -p "$TARGET/$(dirname "$REL")"
    cp -p "$BACKUP_DIR/orig/$REL" "$TARGET/$REL"
  elif [[ "$ACTION" == "REMOVE" ]]; then
    rm -f "$TARGET/$REL"
  fi
done < "$BACKUP_DIR/MANIFEST.txt"
rm -rf "$BACKUP_DIR"
echo "[rollback] Restored target cleanly."
