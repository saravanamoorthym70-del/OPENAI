#!/usr/bin/env bash
# Safe Rollback Script for ULTRON NVIDIA Provider Migration
# - Restores modified files (e.g. .gitignore or backed-up conflicts) from backup manifest
# - Removes additive files listed in added_files.txt
# - NEVER deletes your private ~/.config/ultron/secrets.env
# - NEVER touches protected files in src/ultron/
set -euo pipefail

BACKUP_ROOT="${ULTRON_BACKUP_DIR:-$HOME/.ultron-nvidia-migration-backups}"
TARGET_REPO="$HOME/Documents/OpenUltron-Complete-Source"
BACKUP_DIR=""

for arg in "$@"; do
  case "$arg" in
    --backup-dir=*) BACKUP_DIR="${arg#*=}" ;;
    --help|-h)
      echo "Usage: $0 [target-repo] [--backup-dir=<path>]"
      exit 0
      ;;
    -*)
      echo "[FAIL] Unknown flag: $arg" >&2
      exit 2
      ;;
    *)
      TARGET_REPO="$arg"
      ;;
  esac
done

if [[ -z "$BACKUP_DIR" ]]; then
  if [[ ! -d "$BACKUP_ROOT" ]]; then
    echo "[FAIL] No backup directory found under $BACKUP_ROOT" >&2
    exit 1
  fi
  BACKUP_DIR="$(find "$BACKUP_ROOT" -mindepth 1 -maxdepth 1 -type d | sort | tail -n 1)"
fi

if [[ -z "$BACKUP_DIR" || ! -d "$BACKUP_DIR" ]]; then
  echo "[FAIL] Invalid backup directory: ${BACKUP_DIR:-<empty>}" >&2
  exit 1
fi

if [[ ! -d "$TARGET_REPO" ]]; then
  echo "[FAIL] Target repository does not exist: $TARGET_REPO" >&2
  exit 1
fi

echo "================================================================"
echo "ULTRON NVIDIA Provider Migration Rollback"
echo "Target repo          : $TARGET_REPO"
echo "Backup manifest      : $BACKUP_DIR"
echo "================================================================"

# 1. Restore modified files from backup
if [[ -f "$BACKUP_DIR/modified_files.txt" ]]; then
  while IFS= read -r rel; do
    [[ -z "$rel" ]] && continue
    if [[ "$rel" == src/ultron/* || "$rel" == *".."* ]]; then
      echo "[SKIP] Protected path refused: $rel"
      continue
    fi
    src="$BACKUP_DIR/orig/$rel"
    dst="$TARGET_REPO/$rel"
    if [[ -f "$src" ]]; then
      mkdir -p "$(dirname "$dst")"
      cp -p "$src" "$dst"
      echo "[RESTORED] $rel"
    else
      echo "[WARN] Missing backup copy for $rel"
    fi
  done < "$BACKUP_DIR/modified_files.txt"
fi

# 2. Remove added files (and clean up empty parent directories created under target repo)
if [[ -f "$BACKUP_DIR/added_files.txt" ]]; then
  while IFS= read -r rel; do
    [[ -z "$rel" ]] && continue
    if [[ "$rel" == src/ultron/* || "$rel" == *".."* || "$rel" == *secrets.env ]]; then
      echo "[SKIP] Protected path refused: $rel"
      continue
    fi
    dst="$TARGET_REPO/$rel"
    if [[ -f "$dst" ]]; then
      rm -f "$dst"
      echo "[REMOVED] $rel"
      # Best-effort cleanup of empty directories without climbing past repo root
      dir="$(dirname "$dst")"
      while [[ "$dir" != "$TARGET_REPO" && "$dir" != "/" ]]; do
        rmdir "$dir" 2>/dev/null || break
        dir="$(dirname "$dir")"
      done
    fi
  done < "$BACKUP_DIR/added_files.txt"
fi

echo "[PASS] Rollback complete. Private ~/.config/ultron/secrets.env (if any) was preserved untouched."
