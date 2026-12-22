#!/usr/bin/env bash
# Non-Destructive NVIDIA AI Provider Migration Installer for ULTRON
# Target: ~/Documents/OpenUltron-Complete-Source (Ubuntu 26.04.1 LTS)
#
# Guarantees:
# - Verifies SHA256SUMS.txt BEFORE touching any file.
# - Refuses to modify protected ULTRON paths (src/ultron/, linux_desktop_control.py,
#   start-ultron-linux.sh, openultron-ydotoold.service, ultron-health-check.sh,
#   server.ts, companionRouter.ts, safety.ts, .env, secrets.env).
# - Detects conflicts with existing files and aborts unless --overwrite-conflicts is set.
# - Supports --dry-run (safe preview, writes nothing).
# - Supports --init-secrets-template (creates ~/.config/ultron/secrets.env with 0600 ONLY
#   if absent; never copies real keys and never overwrites an existing secrets file).
# - Creates timestamped backup manifest compatible with rollback-nvidia-migration.sh.
set -euo pipefail

PKG_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
TARGET_REPO="$HOME/Documents/OpenUltron-Complete-Source"
DRY_RUN=0
OVERWRITE_CONFLICTS=0
INIT_SECRETS_TEMPLATE=0
BACKUP_ROOT="${ULTRON_BACKUP_DIR:-$HOME/.ultron-nvidia-migration-backups}"
SECRETS_DEST="${ULTRON_SECRETS_FILE:-$HOME/.config/ultron/secrets.env}"

for arg in "$@"; do
  case "$arg" in
    --dry-run) DRY_RUN=1 ;;
    --overwrite-conflicts) OVERWRITE_CONFLICTS=1 ;;
    --init-secrets-template) INIT_SECRETS_TEMPLATE=1 ;;
    --help|-h)
      echo "Usage: $0 [target-repo] [--dry-run] [--init-secrets-template] [--overwrite-conflicts]"
      echo "Default target-repo: $HOME/Documents/OpenUltron-Complete-Source"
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

is_protected_path() {
  local rel="$1"
  case "$rel" in
    /*|src/ultron/*|scripts/start-ultron-linux.sh|scripts/start-ultron-unified.sh|openultron-ydotoold.service|scripts/ultron-health-check.sh|server.ts|server/companionRouter.ts|server/safety.ts|.env|.env.*|secrets.env|*.secrets.env|configs/ultron/secrets.env|agent-pairing.json|*.sqlite|*.sqlite3|*.db|*.jsonl|.ultron/*|users.json|audit.json|memory.json|ultron-memory*|*".."*)
      return 0
      ;;
    *)
      return 1
      ;;
  esac
}

echo "================================================================"
echo "ULTRON NVIDIA Provider Additive Migration Installer"
echo "Package dir          : $PKG_DIR"
echo "Target repo          : $TARGET_REPO"
echo "Dry run              : $DRY_RUN"
echo "Init secrets template: $INIT_SECRETS_TEMPLATE"
echo "Overwrite conflicts  : $OVERWRITE_CONFLICTS"
echo "================================================================"

# 1. Verify package checksums BEFORE doing anything
if [[ ! -f "$PKG_DIR/SHA256SUMS.txt" ]]; then
  echo "[FAIL] Missing SHA256SUMS.txt in $PKG_DIR" >&2
  exit 1
fi
echo "[PREFLIGHT] Verifying package SHA-256 checksums..."
(cd "$PKG_DIR" && sha256sum -c SHA256SUMS.txt >/dev/null)
echo "[PASS] Package SHA-256 integrity verified."

if [[ ! -d "$TARGET_REPO" ]]; then
  echo "[FAIL] Target repository does not exist: $TARGET_REPO" >&2
  exit 1
fi

if [[ -d "$TARGET_REPO/src/ultron" ]]; then
  echo "[PASS] Existing Python backend preserved: $TARGET_REPO/src/ultron/"
fi

# 2. Collect additive files while refusing protected paths
ADDITIVE_FILES=()
if [[ -d "$PKG_DIR/new_files" ]]; then
  while IFS= read -r -d '' file; do
    rel="${file#"$PKG_DIR/new_files/"}"
    if is_protected_path "$rel"; then
      echo "[SKIP] Protected path refused: $rel"
      continue
    fi
    ADDITIVE_FILES+=("$rel")
  done < <(find "$PKG_DIR/new_files" -type f -print0 | sort -z)
fi

if [[ "${#ADDITIVE_FILES[@]}" -eq 0 ]]; then
  echo "[FAIL] No additive files found in $PKG_DIR/new_files" >&2
  exit 1
fi

# 3. Conflict detection before any write
CONFLICTS=()
TO_ADD=()
UNCHANGED=()
for rel in "${ADDITIVE_FILES[@]}"; do
  src="$PKG_DIR/new_files/$rel"
  dst="$TARGET_REPO/$rel"
  if [[ -L "$dst" ]]; then
    echo "[FAIL] Refusing to overwrite symbolic link destination: $dst" >&2
    exit 1
  fi
  if [[ -e "$dst" ]]; then
    if cmp -s "$src" "$dst"; then
      UNCHANGED+=("$rel")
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
  echo "[ABORT] ${#CONFLICTS[@]} conflict(s) detected. Zero files were modified." >&2
  echo "Review diffs first:" >&2
  for rel in "${CONFLICTS[@]}"; do
    echo "  diff -u \"$TARGET_REPO/$rel\" \"$PKG_DIR/new_files/$rel\"" >&2
  done
  echo "Re-run with --overwrite-conflicts only after reviewing (backups are automatic)." >&2
  exit 1
fi

# 4. Determine missing .gitignore secret exclusion entries
GITIGNORE_PATH="$TARGET_REPO/.gitignore"
if [[ -L "$GITIGNORE_PATH" ]]; then
  echo "[FAIL] Refusing to modify symbolic link .gitignore: $GITIGNORE_PATH" >&2
  exit 1
fi
REQUIRED_IGNORE_LINES=(
  ".env"
  ".env.*"
  "secrets.env"
  "*.secrets.env"
  "configs/ultron/secrets.env"
  ".ultron-nvidia-migration-backups/"
  "!.env.example"
  "!configs/ultron/secrets.env.example"
)
MISSING_IGNORE_LINES=()
if [[ -f "$GITIGNORE_PATH" ]]; then
  for line in "${REQUIRED_IGNORE_LINES[@]}"; do
    if ! grep -Fxq "$line" "$GITIGNORE_PATH"; then
      MISSING_IGNORE_LINES+=("$line")
    fi
  done
else
  MISSING_IGNORE_LINES=("${REQUIRED_IGNORE_LINES[@]}")
fi

if [[ "$DRY_RUN" -eq 1 ]]; then
  echo ""
  echo "[DRY-RUN] Would add ${#TO_ADD[@]} file(s):"
  for rel in "${TO_ADD[@]}"; do echo "  + $rel"; done
  if [[ "${#CONFLICTS[@]}" -gt 0 ]]; then
    echo "[DRY-RUN] Would back up and overwrite ${#CONFLICTS[@]} conflicting file(s):"
    for rel in "${CONFLICTS[@]}"; do echo "  ~ $rel"; done
  fi
  if [[ "${#MISSING_IGNORE_LINES[@]}" -gt 0 ]]; then
    echo "[DRY-RUN] Would append ${#MISSING_IGNORE_LINES[@]} exclusion rule(s) to .gitignore:"
    for line in "${MISSING_IGNORE_LINES[@]}"; do echo "  + $line"; done
  else
    echo "[DRY-RUN] .gitignore already covers all secret exclusion rules."
  fi
  if [[ "$INIT_SECRETS_TEMPLATE" -eq 1 ]]; then
    if [[ -e "$SECRETS_DEST" ]]; then
      echo "[DRY-RUN] Private secrets file already exists (would preserve untouched): $SECRETS_DEST"
    else
      echo "[DRY-RUN] Would initialize empty 0600 secrets template at: $SECRETS_DEST"
    fi
  fi
  echo "[DRY-RUN] No files were written."
  exit 0
fi

# 5. Create timestamped backup manifest only when files will be added/updated
BACKUP_DIR=""
if [[ "${#TO_ADD[@]}" -gt 0 || "${#CONFLICTS[@]}" -gt 0 || "${#MISSING_IGNORE_LINES[@]}" -gt 0 ]]; then
  STAMP="$(date +%Y%m%d-%H%M%S)"
  BACKUP_DIR="$BACKUP_ROOT/$STAMP"
  if [[ -e "$BACKUP_DIR" ]]; then
    BACKUP_DIR="$BACKUP_ROOT/${STAMP}-$$"
  fi
  mkdir -p -m 700 "$BACKUP_DIR/orig"
  : > "$BACKUP_DIR/added_files.txt"
  : > "$BACKUP_DIR/modified_files.txt"
  echo "$TARGET_REPO" > "$BACKUP_DIR/target_repo.txt"
fi

# Copy new additive files
for rel in "${TO_ADD[@]}"; do
  src="$PKG_DIR/new_files/$rel"
  dst="$TARGET_REPO/$rel"
  mkdir -p "$(dirname "$dst")"
  cp -p "$src" "$dst"
  if [[ "$rel" == *.sh ]]; then chmod 755 "$dst"; fi
  echo "$rel" >> "$BACKUP_DIR/added_files.txt"
  echo "[ADDED] $rel"
done

# Back up and overwrite explicitly approved conflicts
for rel in "${CONFLICTS[@]}"; do
  src="$PKG_DIR/new_files/$rel"
  dst="$TARGET_REPO/$rel"
  mkdir -p "$(dirname "$BACKUP_DIR/orig/$rel")"
  cp -p "$dst" "$BACKUP_DIR/orig/$rel"
  cp -p "$src" "$dst"
  if [[ "$rel" == *.sh ]]; then chmod 755 "$dst"; fi
  echo "$rel" >> "$BACKUP_DIR/modified_files.txt"
  echo "[UPDATED] $rel (backup saved)"
done

# Update .gitignore safely (with backup) if exclusions are missing
if [[ "${#MISSING_IGNORE_LINES[@]}" -gt 0 ]]; then
  if [[ -f "$GITIGNORE_PATH" ]]; then
    cp -p "$GITIGNORE_PATH" "$BACKUP_DIR/orig/.gitignore"
    echo ".gitignore" >> "$BACKUP_DIR/modified_files.txt"
  else
    echo ".gitignore" >> "$BACKUP_DIR/added_files.txt"
  fi
  {
    if [[ -f "$GITIGNORE_PATH" ]]; then echo ""; fi
    echo "# Added by ULTRON NVIDIA provider migration ($STAMP)"
    for line in "${MISSING_IGNORE_LINES[@]}"; do
      echo "$line"
    done
  } >> "$GITIGNORE_PATH"
  echo "[UPDATED] .gitignore (+${#MISSING_IGNORE_LINES[@]} secret exclusion rules)"
fi

# 6. Optionally initialize empty user-owned 0600 secrets template (NEVER overwrites existing file)
if [[ "$INIT_SECRETS_TEMPLATE" -eq 1 ]]; then
  TEMPLATE_SRC="$PKG_DIR/new_files/configs/ultron/secrets.env.example"
  SECRETS_DIR="$(dirname "$SECRETS_DEST")"
  if [[ -L "$SECRETS_DIR" ]]; then
    echo "[FAIL] Refusing to touch symlinked secrets directory: $SECRETS_DIR" >&2
    exit 1
  fi
  if [[ -L "$SECRETS_DEST" ]]; then
    echo "[FAIL] Refusing to touch symlinked secrets path: $SECRETS_DEST" >&2
    exit 1
  fi
  if [[ -e "$SECRETS_DEST" ]]; then
    echo "[PRESERVED] Existing private secrets file left untouched: $SECRETS_DEST"
  else
    mkdir -p -m 700 "$SECRETS_DIR"
    chmod 700 "$SECRETS_DIR"
    install -m 600 "$TEMPLATE_SRC" "$SECRETS_DEST"
    echo "[CREATED] Empty 0600 secrets template created at: $SECRETS_DEST"
    echo "[NOTICE] Google AI Studio Secrets are NOT accessible from Ubuntu."
    echo "[NOTICE] Edit $SECRETS_DEST locally to add your own Gemini/NVIDIA keys."
  fi
fi

echo ""
echo "================================================================"
echo "[PASS] Additive installation complete."
if [[ -n "$BACKUP_DIR" ]]; then
  echo "Backup manifest      : $BACKUP_DIR"
else
  echo "Backup manifest      : (none needed — already up to date)"
fi
echo "Next steps:"
echo "  1. Review patches/README_INTEGRATION_SNIPPETS.md to wire server.ts & companionRouter.ts"
echo "  2. Edit $SECRETS_DEST locally (must stay mode 0600)"
echo "  3. Run ./verify-nvidia-migration.sh \"$TARGET_REPO\""
echo "  4. On Ubuntu with real keys: \"$TARGET_REPO/scripts/check-ai-providers.sh\" --live"
echo "================================================================"
