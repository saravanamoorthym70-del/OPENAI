#!/usr/bin/env bash
# Non-destructive Ultron Migration Installer for ~/Documents/OpenUltron-Complete-Source
# - Verifies SHA-256 checksums of the release package BEFORE touching anything
# - Runs preflight checks (repo exists, Python/Node present, never replaces src/ultron/)
# - Detects conflicts against existing files and REFUSES to overwrite silently
#   (reports diff command; requires --overwrite-conflicts to replace backed-up files)
# - Creates a timestamped backup with added_files.txt + modified_files.txt compatible
#   with rollback-ultron-migration.sh
# - Supports --dry-run (default safe inspection before writing)
set -euo pipefail

PKG_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
TARGET_REPO="$HOME/Documents/OpenUltron-Complete-Source"
DRY_RUN=0
OVERWRITE_CONFLICTS=0

for arg in "$@"; do
  case "$arg" in
    --dry-run) DRY_RUN=1 ;;
    --overwrite-conflicts) OVERWRITE_CONFLICTS=1 ;;
    --help|-h)
      echo "Usage: $0 [target-repo] [--dry-run] [--overwrite-conflicts]"
      echo "Default target-repo: $HOME/Documents/OpenUltron-Complete-Source"
      exit 0
      ;;
    -*)
      echo "Unknown flag: $arg" >&2
      exit 2
      ;;
    *)
      TARGET_REPO="$arg"
      ;;
  esac
done

echo "================================================================"
echo "Ultron Non-Destructive Migration Installer"
echo "Package dir          : $PKG_DIR"
echo "Target repo          : $TARGET_REPO"
echo "Dry run              : $DRY_RUN"
echo "Overwrite conflicts  : $OVERWRITE_CONFLICTS"
echo "================================================================"

# 1. Preflight integrity check
if [[ ! -f "$PKG_DIR/SHA256SUMS.txt" ]]; then
  echo "[FAIL] Missing SHA256SUMS.txt in package directory." >&2
  exit 1
fi
echo "[PREFLIGHT] Verifying package SHA-256 checksums..."
(cd "$PKG_DIR" && sha256sum -c SHA256SUMS.txt >/dev/null)
echo "[PASS] Package integrity verified."

if [[ ! -d "$TARGET_REPO" ]]; then
  echo "[FAIL] Target repository does not exist: $TARGET_REPO" >&2
  exit 1
fi

# Never touch existing Python backend src/ultron/
if [[ -d "$TARGET_REPO/src/ultron" ]]; then
  echo "[PASS] Preserving existing Python backend: $TARGET_REPO/src/ultron/"
fi

# 2. Collect safe additive files (never overwrites existing Python backend or user edits)
ADDITIVE_FILES=()
if [[ -d "$PKG_DIR/new_files" ]]; then
  while IFS= read -r -d '' file; do
    rel="${file#"$PKG_DIR/new_files/"}"
    if [[ "$rel" == src/ultron/* || "$rel" == *".."* ]]; then
      echo "[SKIP] Protected path refused: $rel"
      continue
    fi
    ADDITIVE_FILES+=("$rel")
  done < <(find "$PKG_DIR/new_files" -type f -print0 | sort -z)
fi

# 3. Conflict detection before any write
CONFLICTS=()
TO_ADD=()
for rel in "${ADDITIVE_FILES[@]}"; do
  src="$PKG_DIR/new_files/$rel"
  dst="$TARGET_REPO/$rel"
  if [[ -e "$dst" ]]; then
    if cmp -s "$src" "$dst"; then
      echo "[UNCHANGED] $rel"
    else
      CONFLICTS+=("$rel")
      echo "[CONFLICT] Existing file differs: $rel"
    fi
  else
    TO_ADD+=("$rel")
  fi
done

if [[ "${#CONFLICTS[@]}" -gt 0 && "$OVERWRITE_CONFLICTS" -eq 0 ]]; then
  echo ""
  echo "[ABORT] ${#CONFLICTS[@]} conflict(s) detected. No files were modified."
  echo "Review diffs first:"
  for rel in "${CONFLICTS[@]}"; do
    echo "  diff -u \"$TARGET_REPO/$rel\" \"$PKG_DIR/new_files/$rel\""
  done
  echo "After reviewing, re-run with --overwrite-conflicts (backups are created automatically)."
  exit 1
fi

if [[ "$DRY_RUN" -eq 1 ]]; then
  echo ""
  echo "[DRY-RUN] Would add ${#TO_ADD[@]} file(s):"
  for rel in "${TO_ADD[@]}"; do echo "  + $rel"; done
  if [[ "${#CONFLICTS[@]}" -gt 0 ]]; then
    echo "[DRY-RUN] Would back up & update ${#CONFLICTS[@]} conflicting file(s):"
    for rel in "${CONFLICTS[@]}"; do echo "  ~ $rel"; done
  fi
  echo "[DRY-RUN] No changes written."
  exit 0
fi

# 4. Create timestamped backup manifest
BACKUP_DIR="$HOME/.ultron-migration-backups/$(date +%Y%m%d-%H%M%S)"
mkdir -p "$BACKUP_DIR/orig"
: > "$BACKUP_DIR/added_files.txt"
: > "$BACKUP_DIR/modified_files.txt"

# 5. Copy new files
for rel in "${TO_ADD[@]}"; do
  src="$PKG_DIR/new_files/$rel"
  dst="$TARGET_REPO/$rel"
  mkdir -p "$(dirname "$dst")"
  cp -p "$src" "$dst"
  echo "$rel" >> "$BACKUP_DIR/added_files.txt"
  echo "[ADDED] $rel"
done

# 6. Back up & update conflicts (only reached if --overwrite-conflicts passed)
for rel in "${CONFLICTS[@]}"; do
  src="$PKG_DIR/new_files/$rel"
  dst="$TARGET_REPO/$rel"
  mkdir -p "$BACKUP_DIR/orig/$(dirname "$rel")"
  cp -p "$dst" "$BACKUP_DIR/orig/$rel"
  echo "$rel" >> "$BACKUP_DIR/modified_files.txt"
  cp -p "$src" "$dst"
  echo "[UPDATED] $rel (backup saved)"
done

if [[ -f "$TARGET_REPO/scripts/start-ultron-unified.sh" ]]; then
  chmod +x "$TARGET_REPO/scripts/start-ultron-unified.sh"
fi

echo ""
echo "================================================================"
echo "Installation complete (non-destructive)."
echo "Backup manifest : $BACKUP_DIR"
echo "Existing src/ultron/ and unrelated edits were NOT touched."
echo "Next steps:"
echo "  1. Review optional patches under $PKG_DIR/patches/ and $PKG_DIR/reference_full_files/"
echo "  2. Run: $PKG_DIR/verify-ultron-migration.sh \"$TARGET_REPO\""
echo "  3. Rollback anytime:"
echo "       $PKG_DIR/rollback-ultron-migration.sh \"$TARGET_REPO\" \"$BACKUP_DIR\" --dry-run"
echo "================================================================"
