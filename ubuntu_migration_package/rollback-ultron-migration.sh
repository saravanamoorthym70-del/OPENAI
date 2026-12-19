#!/usr/bin/env bash
set -euo pipefail

# Non-destructive rollback script for Ultron Ubuntu migration.
# Restores ONLY files recorded in a timestamped migration backup manifest,
# preserving unrelated local edits and never running git reset --hard.

TARGET_REPO="${1:-$HOME/Documents/OpenUltron-Complete-Source}"
BACKUP_DIR="${2:-}"
DRY_RUN=0

if [[ "${3:-}" == "--dry-run" || "${2:-}" == "--dry-run" || "${1:-}" == "--dry-run" ]]; then
  DRY_RUN=1
  if [[ "$BACKUP_DIR" == "--dry-run" ]]; then
    BACKUP_DIR=""
  fi
fi

if [[ -z "$BACKUP_DIR" ]]; then
  echo "Usage: $0 <target-repo> <backup-dir> [--dry-run]" >&2
  echo "Example: $0 ~/Documents/OpenUltron-Complete-Source ~/.ultron-migration-backups/20261218-090000 --dry-run" >&2
  exit 2
fi

if [[ ! -d "$TARGET_REPO" ]]; then
  echo "Target repo not found: $TARGET_REPO" >&2
  exit 1
fi

MANIFEST_ADDED="$BACKUP_DIR/added_files.txt"
MANIFEST_MODIFIED="$BACKUP_DIR/modified_files.txt"

if [[ ! -d "$BACKUP_DIR" ]]; then
  echo "Backup directory not found: $BACKUP_DIR" >&2
  exit 1
fi

echo "================================================================"
echo "Ultron Non-Destructive Rollback"
echo "Target repo : $TARGET_REPO"
echo "Backup dir  : $BACKUP_DIR"
echo "Dry run     : $DRY_RUN"
echo "================================================================"

if [[ -f "$MANIFEST_MODIFIED" ]]; then
  echo ""
  echo "--- Restoring backed-up modified files ---"
  while IFS= read -r rel; do
    [[ -z "$rel" || "$rel" == \#* ]] && continue
    if [[ "$rel" == *".."* || "$rel" == /* ]]; then
      echo "[SKIP] Unsafe path in manifest: $rel" >&2
      continue
    fi
    src="$BACKUP_DIR/orig/$rel"
    dst="$TARGET_REPO/$rel"
    if [[ ! -f "$src" ]]; then
      echo "[SKIP] Backup copy missing: $src"
      continue
    fi
    if [[ "$DRY_RUN" -eq 1 ]]; then
      echo "[DRY-RUN] Restore: $src -> $dst"
    else
      mkdir -p "$(dirname "$dst")"
      cp -p "$src" "$dst"
      echo "[RESTORED] $rel"
    fi
  done < "$MANIFEST_MODIFIED"
else
  echo "[INFO] No modified_files.txt manifest found in $BACKUP_DIR"
fi

if [[ -f "$MANIFEST_ADDED" ]]; then
  echo ""
  echo "--- Removing files newly added by migration (archived first) ---"
  ARCHIVE_DIR="$BACKUP_DIR/rolled_back_added"
  while IFS= read -r rel; do
    [[ -z "$rel" || "$rel" == \#* ]] && continue
    if [[ "$rel" == *".."* || "$rel" == /* ]]; then
      echo "[SKIP] Unsafe path in manifest: $rel" >&2
      continue
    fi
    dst="$TARGET_REPO/$rel"
    if [[ ! -e "$dst" ]]; then
      echo "[SKIP] Already absent: $rel"
      continue
    fi
    if [[ "$DRY_RUN" -eq 1 ]]; then
      echo "[DRY-RUN] Archive & remove: $dst"
    else
      mkdir -p "$(dirname "$ARCHIVE_DIR/$rel")"
      mv "$dst" "$ARCHIVE_DIR/$rel"
      echo "[ARCHIVED] $rel -> $ARCHIVE_DIR/$rel"
    fi
  done < "$MANIFEST_ADDED"
else
  echo "[INFO] No added_files.txt manifest found in $BACKUP_DIR"
fi

echo ""
echo "Rollback finished. Unrelated user edits in $TARGET_REPO were preserved."
echo "Note: ~/.config/ultron/agent-pairing.json and openultron-ydotoold.service were NOT touched."
