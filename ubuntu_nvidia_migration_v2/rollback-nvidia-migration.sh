#!/usr/bin/env bash
# Safe Rollback Script for ULTRON NVIDIA Provider Migration (v2)
# - Restores modified additive files / .gitignore from backup manifest
# - Removes additive files listed in added_files.txt
# - Delegates integration-* manifests directly to integrate-nvidia-provider.mjs --rollback
# - When auto-selecting, skips integration-* dirs so additive and integration
#   rollbacks remain cleanly separated.
# - NEVER deletes your private ~/.config/ultron/secrets.env
# - NEVER touches protected files in src/ultron/
set -euo pipefail

PKG_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
BACKUP_ROOT="${ULTRON_BACKUP_DIR:-$HOME/.ultron-nvidia-migration-backups}"
TARGET_REPO="$HOME/Documents/OpenUltron-Complete-Source"
BACKUP_DIR=""

for arg in "$@"; do
  case "$arg" in
    --backup-dir=*) BACKUP_DIR="${arg#*=}" ;;
    --help|-h)
      echo "Usage: $0 [target-repo] [--backup-dir=<path>]"
      echo "To roll back automated integration patches specifically:"
      echo "  node \"$PKG_DIR/integrate-nvidia-provider.mjs\" [target-repo] --rollback [--backup-dir=<integration-dir>]"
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
  BACKUP_DIR="$(find "$BACKUP_ROOT" -mindepth 1 -maxdepth 1 -type d ! -name 'integration-*' | sort | tail -n 1)"
fi

if [[ -z "$BACKUP_DIR" || ! -d "$BACKUP_DIR" ]]; then
  echo "[FAIL] Invalid backup directory: ${BACKUP_DIR:-<empty>}" >&2
  exit 1
fi

if [[ ! -d "$TARGET_REPO" ]]; then
  echo "[FAIL] Target repository does not exist: $TARGET_REPO" >&2
  exit 1
fi

# Delegate integration-* manifests safely to the Node integrator rollback handler
if [[ "$(basename "$BACKUP_DIR")" == integration-* ]]; then
  echo "[INFO] Detected automated integration backup manifest; delegating to integrate-nvidia-provider.mjs --rollback"
  exec node "$PKG_DIR/integrate-nvidia-provider.mjs" "$TARGET_REPO" --rollback --backup-dir="$BACKUP_DIR"
fi

is_protected_path() {
  local rel="$1"
  case "$rel" in
    /*|src/ultron/*|scripts/start-ultron-linux.sh|scripts/start-ultron-unified.sh|openultron-ydotoold.service|scripts/ultron-health-check.sh|server.ts|server/companionRouter.ts|server/safety.ts|.env|.env.*|secrets.env|*secrets.env|agent-pairing.json|*.sqlite|*.sqlite3|*.db|*.jsonl|.ultron/*|users.json|audit.json|memory.json|ultron-memory*|*".."*)
      return 0
      ;;
    *)
      return 1
      ;;
  esac
}

echo "================================================================"
echo "ULTRON NVIDIA Provider Migration Rollback (v2 — Additive)"
echo "Target repo          : $TARGET_REPO"
echo "Backup manifest      : $BACKUP_DIR"
echo "================================================================"

# Verify backup belongs to this target repository (prevents cross-repo rollback mistakes)
REAL_TARGET="$(cd "$TARGET_REPO" && pwd -P)"
if [[ -f "$BACKUP_DIR/target_repo.txt" ]]; then
  RECORDED_TARGET="$(head -n 1 "$BACKUP_DIR/target_repo.txt" | tr -d '\r\n')"
  if [[ -n "$RECORDED_TARGET" && -d "$RECORDED_TARGET" ]]; then
    REAL_RECORDED="$(cd "$RECORDED_TARGET" && pwd -P)"
    if [[ "$REAL_TARGET" != "$REAL_RECORDED" ]]; then
      echo "[FAIL] Backup target mismatch: backup belongs to $REAL_RECORDED, not $REAL_TARGET" >&2
      exit 1
    fi
  fi
fi

# Reject empty backup manifests instead of reporting false success
MOD_COUNT=0
ADD_COUNT=0
if [[ -f "$BACKUP_DIR/modified_files.txt" ]]; then
  MOD_COUNT="$(grep -cve '^[[:space:]]*$' "$BACKUP_DIR/modified_files.txt" || true)"
fi
if [[ -f "$BACKUP_DIR/added_files.txt" ]]; then
  ADD_COUNT="$(grep -cve '^[[:space:]]*$' "$BACKUP_DIR/added_files.txt" || true)"
fi
if [[ "$MOD_COUNT" -eq 0 && "$ADD_COUNT" -eq 0 ]]; then
  echo "[FAIL] Backup manifest contains no recorded changes: $BACKUP_DIR" >&2
  exit 1
fi

# 1. Restore modified files from backup
if [[ -f "$BACKUP_DIR/modified_files.txt" ]]; then
  while IFS= read -r rel; do
    [[ -z "$rel" ]] && continue
    if is_protected_path "$rel"; then
      echo "[SKIP] Protected path refused: $rel"
      continue
    fi
    src="$BACKUP_DIR/orig/$rel"
    dst="$TARGET_REPO/$rel"
    if [[ -L "$dst" ]]; then
      echo "[SKIP] Refusing to overwrite symlink during rollback: $dst"
      continue
    fi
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
    if is_protected_path "$rel"; then
      echo "[SKIP] Protected path refused: $rel"
      continue
    fi
    dst="$TARGET_REPO/$rel"
    if [[ -L "$dst" ]]; then
      echo "[SKIP] Refusing to remove symlink during rollback: $dst"
      continue
    fi
    if [[ -f "$dst" ]]; then
      rm -f "$dst"
      echo "[REMOVED] $rel"
      dir="$(dirname "$dst")"
      while [[ "$dir" != "$TARGET_REPO" && "$dir" != "$REAL_TARGET" && "$dir" != "/" ]]; do
        rmdir "$dir" 2>/dev/null || break
        dir="$(dirname "$dir")"
      done
    fi
  done < "$BACKUP_DIR/added_files.txt"
fi

echo "[PASS] Additive rollback complete. Private ~/.config/ultron/secrets.env (if any) was preserved untouched."
