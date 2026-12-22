#!/usr/bin/env bash
# Safe Rollback Script for ULTRON NVIDIA Provider Migration (v3)
# - Rejects symlinked repository roots and unsafe/symlinked backup manifests
# - Restores modified additive files / .gitignore and verifies SHA-256 checksums
# - Removes ONLY additive files listed in added_files.txt
# - Delegates integration-* manifests to integrate-nvidia-provider.mjs --rollback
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

if [[ -L "$TARGET_REPO" ]]; then
  echo "[FAIL] Refusing symlinked repository root: $TARGET_REPO" >&2
  exit 1
fi
if [[ ! -d "$TARGET_REPO" ]]; then
  echo "[FAIL] Target repository does not exist: $TARGET_REPO" >&2
  exit 1
fi
REAL_TARGET="$(cd "$TARGET_REPO" && pwd -P)"

if [[ -z "$BACKUP_DIR" ]]; then
  if [[ -L "$BACKUP_ROOT" || ! -d "$BACKUP_ROOT" ]]; then
    echo "[FAIL] No safe backup directory found under $BACKUP_ROOT" >&2
    exit 1
  fi
  BACKUP_DIR="$(find "$BACKUP_ROOT" -mindepth 1 -maxdepth 1 -type d ! -name 'integration-*' | sort | tail -n 1)"
fi

if [[ -z "$BACKUP_DIR" || -L "$BACKUP_DIR" || ! -d "$BACKUP_DIR" ]]; then
  echo "[FAIL] Invalid or unsafe backup directory: ${BACKUP_DIR:-<empty>}" >&2
  exit 1
fi

if [[ "$(basename "$BACKUP_DIR")" == integration-* ]]; then
  echo "[INFO] Detected integration backup manifest; delegating to integrate-nvidia-provider.mjs --rollback"
  exec node "$PKG_DIR/integrate-nvidia-provider.mjs" "$REAL_TARGET" --rollback --backup-dir="$BACKUP_DIR"
fi

for mf in target_repo.txt modified_files.txt added_files.txt; do
  if [[ -L "$BACKUP_DIR/$mf" ]]; then
    echo "[FAIL] Unsafe backup manifest: symlinked $mf" >&2
    exit 1
  fi
done
if [[ -L "$BACKUP_DIR/orig" ]]; then
  echo "[FAIL] Unsafe backup manifest: symlinked orig directory" >&2
  exit 1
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
echo "ULTRON NVIDIA Provider Migration Rollback (v3 — Additive)"
echo "Target repo          : $REAL_TARGET"
echo "Backup manifest      : $BACKUP_DIR"
echo "================================================================"

if [[ -f "$BACKUP_DIR/target_repo.txt" ]]; then
  RECORDED_TARGET="$(head -n 1 "$BACKUP_DIR/target_repo.txt" | tr -d '\r\n')"
  if [[ -n "$RECORDED_TARGET" && -d "$RECORDED_TARGET" && ! -L "$RECORDED_TARGET" ]]; then
    REAL_RECORDED="$(cd "$RECORDED_TARGET" && pwd -P)"
    if [[ "$REAL_TARGET" != "$REAL_RECORDED" ]]; then
      echo "[FAIL] Backup target mismatch: backup belongs to $REAL_RECORDED, not $REAL_TARGET" >&2
      exit 1
    fi
  else
    echo "[FAIL] Recorded target repo missing or unsafe: $RECORDED_TARGET" >&2
    exit 1
  fi
fi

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

lookup_expected_sha() {
  local target_rel="$1"
  local sum_file="$BACKUP_DIR/checksums_before.txt"
  if [[ -f "$sum_file" && ! -L "$sum_file" ]]; then
    awk -v r="$target_rel" '$2 == r { print $1; exit }' "$sum_file"
  fi
}

# 1. Restore modified files from backup with SHA-256 verification
if [[ -f "$BACKUP_DIR/modified_files.txt" ]]; then
  while IFS= read -r rel; do
    [[ -z "$rel" ]] && continue
    if is_protected_path "$rel"; then
      echo "[SKIP] Protected path refused: $rel"
      continue
    fi
    src="$BACKUP_DIR/orig/$rel"
    dst="$REAL_TARGET/$rel"
    if [[ -L "$dst" || -L "$src" ]]; then
      echo "[SKIP] Refusing symlink during rollback: $rel"
      continue
    fi
    if [[ -f "$src" ]]; then
      exp_sha="$(lookup_expected_sha "$rel" || true)"
      if [[ -n "$exp_sha" ]]; then
        src_sha="$(sha256sum "$src" | awk '{print $1}')"
        if [[ "$src_sha" != "$exp_sha" ]]; then
          echo "[FAIL] Backup copy checksum mismatch for $rel; aborting restore!" >&2
          exit 1
        fi
      fi
      mkdir -p "$(dirname "$dst")"
      cp -p "$src" "$dst"
      if [[ -n "$exp_sha" ]]; then
        got_sha="$(sha256sum "$dst" | awk '{print $1}')"
        if [[ "$got_sha" != "$exp_sha" ]]; then
          echo "[FAIL] Restored file checksum mismatch for $rel!" >&2
          exit 1
        fi
        echo "[RESTORED] $rel (sha256 verified)"
      else
        echo "[RESTORED] $rel"
      fi
    else
      echo "[WARN] Missing backup copy for $rel"
    fi
  done < "$BACKUP_DIR/modified_files.txt"
fi

# 2. Remove added files (and clean empty created parent dirs)
if [[ -f "$BACKUP_DIR/added_files.txt" ]]; then
  while IFS= read -r rel; do
    [[ -z "$rel" ]] && continue
    if is_protected_path "$rel"; then
      echo "[SKIP] Protected path refused: $rel"
      continue
    fi
    dst="$REAL_TARGET/$rel"
    if [[ -L "$dst" ]]; then
      echo "[SKIP] Refusing to remove symlink during rollback: $dst"
      continue
    fi
    if [[ -f "$dst" ]]; then
      rm -f "$dst"
      echo "[REMOVED] $rel"
      dir="$(dirname "$dst")"
      while [[ "$dir" != "$REAL_TARGET" && "$dir" != "/" ]]; do
        rmdir "$dir" 2>/dev/null || break
        dir="$(dirname "$dir")"
      done
    fi
  done < "$BACKUP_DIR/added_files.txt"
fi

echo "[PASS] Additive rollback complete. Private ~/.config/ultron/secrets.env (if any) was preserved untouched."
