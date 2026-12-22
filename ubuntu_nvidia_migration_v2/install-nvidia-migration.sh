#!/usr/bin/env bash
# Non-Destructive NVIDIA AI Provider Migration Installer v2 for ULTRON
# Target: ~/Documents/OpenUltron-Complete-Source (Ubuntu 26.04.1 LTS)
#
# Guarantees (v2 hardened preflight):
# - Verifies SHA256SUMS.txt BEFORE touching any file.
# - ALL symlink checks (secrets file, secrets dir, ancestor dirs under $HOME,
#   .gitignore, every destination file & existing parent subdir inside target repo)
#   run strictly in PREFLIGHT before ANY backup dir creation or repo write.
# - Verifies server/nvidia.ts dependencies (server/safety.ts & redactSecrets export)
#   in preflight before copying files.
# - Optionally runs automated additive integration (--apply-integration) via
#   integrate-nvidia-provider.mjs — preflight-checked BEFORE additive writes so
#   ambiguous/conflicting code causes ZERO partial modifications.
# - Refuses to modify protected ULTRON paths (src/ultron/, linux_desktop_control.py,
#   start-ultron-linux.sh, start-ultron-unified.sh, openultron-ydotoold.service,
#   ultron-health-check.sh, .env*, secrets.env, user data/memory stores).
# - Supports --dry-run (safe preview, writes nothing).
# - Supports --init-secrets-template (creates ~/.config/ultron/secrets.env with 0600
#   using canonical NVIDIA_API_KEY_1 / NVIDIA_API_KEY_2 names ONLY if absent).
set -euo pipefail

PKG_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
TARGET_REPO="$HOME/Documents/OpenUltron-Complete-Source"
DRY_RUN=0
OVERWRITE_CONFLICTS=0
INIT_SECRETS_TEMPLATE=0
APPLY_INTEGRATION=0
ALLOW_MISSING_SAFETY=0
BACKUP_ROOT="${ULTRON_BACKUP_DIR:-$HOME/.ultron-nvidia-migration-backups}"
SECRETS_DEST="${ULTRON_SECRETS_FILE:-$HOME/.config/ultron/secrets.env}"

for arg in "$@"; do
  case "$arg" in
    --dry-run) DRY_RUN=1 ;;
    --overwrite-conflicts) OVERWRITE_CONFLICTS=1 ;;
    --init-secrets-template) INIT_SECRETS_TEMPLATE=1 ;;
    --apply-integration) APPLY_INTEGRATION=1 ;;
    --allow-missing-safety) ALLOW_MISSING_SAFETY=1 ;;
    --help|-h)
      echo "Usage: $0 [target-repo] [--dry-run] [--init-secrets-template] [--apply-integration] [--overwrite-conflicts] [--allow-missing-safety]"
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

# Check a path and all existing ancestor directories down to a safe stop root
# (stops at $HOME if inside $HOME, or checks only dir + parent otherwise so
# system-level symlinks like /var -> /private/var never cause false positives).
check_secrets_path_symlinks() {
  local dest="$1"
  local dest_dir
  dest_dir="$(dirname "$dest")"
  local real_home=""
  if [[ -d "${HOME:-}" ]]; then
    real_home="$(cd "$HOME" && pwd -P)"
  fi

  # 1. Check the secrets file path itself (even if not initializing template)
  if [[ -L "$dest" ]]; then
    echo "[FAIL] Preflight refused symlinked secrets file: $dest" >&2
    return 1
  fi
  if [[ -e "$dest" && ! -f "$dest" ]]; then
    echo "[FAIL] Preflight refused non-regular secrets path: $dest" >&2
    return 1
  fi

  # 2. Walk ancestor directories up to $HOME (or direct parent if outside $HOME)
  local check_ancestors=0
  if [[ "$INIT_SECRETS_TEMPLATE" -eq 1 || -e "$dest_dir" || -L "$dest_dir" ]]; then
    check_ancestors=1
  fi
  if [[ "$check_ancestors" -eq 1 ]]; then
    local cur="$dest_dir"
    local stop_at="/"
    local steps=0
    local max_steps=16

    if [[ -n "$HOME" && "$cur" == "$HOME"/* ]]; then
      stop_at="$HOME"
    elif [[ -n "$real_home" && "$cur" == "$real_home"/* ]]; then
      stop_at="$real_home"
    else
      max_steps=2
    fi

    while [[ "$cur" != "$stop_at" && "$cur" != "/" && "$steps" -lt "$max_steps" ]]; do
      if [[ -L "$cur" ]]; then
        echo "[FAIL] Preflight refused symlinked secrets directory or parent: $cur" >&2
        return 1
      fi
      if [[ -e "$cur" && ! -d "$cur" ]]; then
        echo "[FAIL] Preflight refused non-directory in secrets path: $cur" >&2
        return 1
      fi
      cur="$(dirname "$cur")"
      steps=$((steps + 1))
    done
  fi

  return 0
}

# Check every existing parent subdirectory inside TARGET_REPO up to TARGET_REPO
check_repo_subpath_symlinks() {
  local repo_root="$1"
  local rel="$2"
  local dst="$repo_root/$rel"

  if [[ -L "$dst" ]]; then
    echo "[FAIL] Preflight refused symbolic link destination: $dst" >&2
    return 1
  fi

  local dir
  dir="$(dirname "$dst")"
  while [[ "$dir" != "$repo_root" && "$dir" != "/" ]]; do
    if [[ -L "$dir" ]]; then
      echo "[FAIL] Preflight refused symbolic link directory in target repo: $dir" >&2
      return 1
    fi
    if [[ -e "$dir" && ! -d "$dir" ]]; then
      echo "[FAIL] Preflight refused non-directory path in target repo: $dir" >&2
      return 1
    fi
    dir="$(dirname "$dir")"
  done
  return 0
}

echo "================================================================"
echo "ULTRON NVIDIA Provider Additive Migration Installer (v2)"
echo "Package dir          : $PKG_DIR"
echo "Target repo          : $TARGET_REPO"
echo "Dry run              : $DRY_RUN"
echo "Init secrets template: $INIT_SECRETS_TEMPLATE"
echo "Apply integration    : $APPLY_INTEGRATION"
echo "Overwrite conflicts  : $OVERWRITE_CONFLICTS"
echo "================================================================"

# ----------------------------------------------------------------
# PREFLIGHT PHASE (ZERO WRITES, ZERO BACKUP DIRECTORIES CREATED)
# ----------------------------------------------------------------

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
if [[ -L "$TARGET_REPO" ]]; then
  echo "[FAIL] Preflight refused symlinked target repository root: $TARGET_REPO" >&2
  exit 1
fi
REAL_TARGET_REPO="$(cd "$TARGET_REPO" && pwd -P)"

if [[ -d "$REAL_TARGET_REPO/src/ultron" ]]; then
  echo "[PASS] Existing Python backend preserved: $REAL_TARGET_REPO/src/ultron/"
fi

# 2. Secrets directory, parent directories & secrets file symlink checks (PREFLIGHT)
echo "[PREFLIGHT] Checking secrets path hierarchy for symlinks..."
check_secrets_path_symlinks "$SECRETS_DEST"
echo "[PASS] Secrets path hierarchy passed symlink & file-type validation."

# 3. Verify server/nvidia.ts dependencies (existing server/safety.ts & redactSecrets export)
echo "[PREFLIGHT] Verifying server/nvidia.ts dependencies..."
SAFETY_FILE="$REAL_TARGET_REPO/server/safety.ts"
if [[ -L "$SAFETY_FILE" ]]; then
  echo "[FAIL] Preflight refused symlinked server/safety.ts: $SAFETY_FILE" >&2
  exit 1
fi
if [[ -f "$SAFETY_FILE" ]]; then
  if grep -qE 'export[[:space:]]+function[[:space:]]+redactSecrets\b' "$SAFETY_FILE"; then
    echo "[PASS] Dependency verified: server/safety.ts exports redactSecrets()."
  else
    echo "[FAIL] server/safety.ts exists but does not export redactSecrets() required by server/nvidia.ts." >&2
    exit 1
  fi
else
  if [[ "$ALLOW_MISSING_SAFETY" -eq 1 && "$APPLY_INTEGRATION" -eq 0 ]]; then
    echo "[WARN] server/safety.ts not found (allowed via --allow-missing-safety; server/nvidia.ts requires it at runtime)."
  else
    echo "[FAIL] Required dependency missing: $SAFETY_FILE (needed by server/nvidia.ts for redactSecrets)." >&2
    echo "       Zero files were modified. Verify target repo path or inspect patches/README_INTEGRATION_SNIPPETS.md." >&2
    exit 1
  fi
fi

# 4. Node.js runtime check
if command -v node >/dev/null 2>&1; then
  NODE_MAJOR="$(node -p "parseInt(process.versions.node.split('.')[0], 10)" 2>/dev/null || echo 0)"
  if [[ "$NODE_MAJOR" -lt 22 ]]; then
    echo "[WARN] Node.js v$(node -v) detected (< 22). Mock TS tests use --experimental-strip-types (Node 22+)."
  else
    echo "[PASS] Node.js $(node -v) detected."
  fi
else
  if [[ "$APPLY_INTEGRATION" -eq 1 ]]; then
    echo "[FAIL] --apply-integration requires Node.js, which is not installed." >&2
    exit 1
  fi
  echo "[WARN] Node.js not found in PATH; TypeScript tests and health-check CLI require Node.js 22+."
fi

# 5. Collect additive files while refusing protected paths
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

# 6. Repo subpath symlink & conflict detection before ANY write
CONFLICTS=()
TO_ADD=()
UNCHANGED=()
for rel in "${ADDITIVE_FILES[@]}"; do
  src="$PKG_DIR/new_files/$rel"
  dst="$REAL_TARGET_REPO/$rel"
  check_repo_subpath_symlinks "$REAL_TARGET_REPO" "$rel"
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
    echo "  diff -u \"$REAL_TARGET_REPO/$rel\" \"$PKG_DIR/new_files/$rel\"" >&2
  done
  echo "Re-run with --overwrite-conflicts only after reviewing (backups are automatic)." >&2
  exit 1
fi

# 7. .gitignore symlink check & exclusion diff
GITIGNORE_PATH="$REAL_TARGET_REPO/.gitignore"
if [[ -L "$GITIGNORE_PATH" ]]; then
  echo "[FAIL] Preflight refused to modify symbolic link .gitignore: $GITIGNORE_PATH" >&2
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

# 8. If --apply-integration requested, run integrator PREFLIGHT before ANY additive writes!
if [[ "$APPLY_INTEGRATION" -eq 1 ]]; then
  INTEGRATOR="$PKG_DIR/integrate-nvidia-provider.mjs"
  if [[ ! -f "$INTEGRATOR" ]]; then
    echo "[FAIL] Missing integrator script: $INTEGRATOR" >&2
    exit 1
  fi
  echo "[PREFLIGHT] Validating automated integration anchors before writing any files..."
  node "$INTEGRATOR" "$REAL_TARGET_REPO" --preflight --allow-missing-additive
fi

# ----------------------------------------------------------------
# DRY RUN EXIT (ZERO WRITES)
# ----------------------------------------------------------------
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
      echo "[DRY-RUN] Would initialize empty 0600 secrets template (canonical names) at: $SECRETS_DEST"
    fi
  fi
  if [[ "$APPLY_INTEGRATION" -eq 1 ]]; then
    echo "[DRY-RUN] Automated integration preflight succeeded (would run integrate-nvidia-provider.mjs --apply)."
  fi
  echo "[DRY-RUN] No files were written."
  exit 0
fi

# ----------------------------------------------------------------
# WRITE PHASE (ONLY REACHED AFTER ALL PREFLIGHT CHECKS PASSED)
# ----------------------------------------------------------------

# 9. Create timestamped backup manifest only when files will be added/updated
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
  echo "$REAL_TARGET_REPO" > "$BACKUP_DIR/target_repo.txt"
fi

# Copy new additive files
for rel in "${TO_ADD[@]}"; do
  src="$PKG_DIR/new_files/$rel"
  dst="$REAL_TARGET_REPO/$rel"
  mkdir -p "$(dirname "$dst")"
  cp -p "$src" "$dst"
  if [[ "$rel" == *.sh ]]; then chmod 755 "$dst"; fi
  echo "$rel" >> "$BACKUP_DIR/added_files.txt"
  echo "[ADDED] $rel"
done

# Back up and overwrite explicitly approved conflicts
for rel in "${CONFLICTS[@]}"; do
  src="$PKG_DIR/new_files/$rel"
  dst="$REAL_TARGET_REPO/$rel"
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
    echo "# Added by ULTRON NVIDIA provider migration v2 ($STAMP)"
    for line in "${MISSING_IGNORE_LINES[@]}"; do
      echo "$line"
    done
  } >> "$GITIGNORE_PATH"
  echo "[UPDATED] .gitignore (+${#MISSING_IGNORE_LINES[@]} secret exclusion rules)"
fi

# 10. Optionally initialize empty user-owned 0600 secrets template (NEVER overwrites)
if [[ "$INIT_SECRETS_TEMPLATE" -eq 1 ]]; then
  TEMPLATE_SRC="$PKG_DIR/new_files/configs/ultron/secrets.env.example"
  SECRETS_DIR="$(dirname "$SECRETS_DEST")"
  if [[ -e "$SECRETS_DEST" ]]; then
    echo "[PRESERVED] Existing private secrets file left untouched: $SECRETS_DEST"
  else
    mkdir -p -m 700 "$SECRETS_DIR"
    chmod 700 "$SECRETS_DIR"
    install -m 600 "$TEMPLATE_SRC" "$SECRETS_DEST"
    echo "[CREATED] Empty 0600 secrets template created at: $SECRETS_DEST"
    echo "[NOTICE] Use canonical Ubuntu/systemd variable names: NVIDIA_API_KEY_1 and NVIDIA_API_KEY_2."
    echo "[NOTICE] Google AI Studio Secrets are NOT accessible from Ubuntu."
  fi
fi

# 11. Optionally apply automated additive integration (backed up separately under integration-*)
if [[ "$APPLY_INTEGRATION" -eq 1 ]]; then
  node "$PKG_DIR/integrate-nvidia-provider.mjs" "$REAL_TARGET_REPO" --apply
fi

echo ""
echo "================================================================"
echo "[PASS] v2 additive installation complete."
if [[ -n "$BACKUP_DIR" ]]; then
  echo "Additive backup      : $BACKUP_DIR"
else
  echo "Additive backup      : (none needed — already up to date)"
fi
echo "Next steps:"
if [[ "$APPLY_INTEGRATION" -eq 0 ]]; then
  echo "  1. Automated integration: node \"$PKG_DIR/integrate-nvidia-provider.mjs\" \"$REAL_TARGET_REPO\" --apply"
  echo "     (or preview first with --dry-run)"
fi
echo "  2. Edit $SECRETS_DEST locally using NVIDIA_API_KEY_1 / NVIDIA_API_KEY_2 (mode 0600)"
echo "  3. Run \"$PKG_DIR/verify-nvidia-migration.sh\" \"$REAL_TARGET_REPO\""
echo "  4. On Ubuntu with real keys: \"$REAL_TARGET_REPO/scripts/check-ai-providers.sh\" --live"
echo "================================================================"
