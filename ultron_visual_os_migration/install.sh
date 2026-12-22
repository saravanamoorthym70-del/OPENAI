#!/usr/bin/env bash
set -euo pipefail

# Transactional, additive installer for OpenUltron Visual OS Agent.
# - Displays all intended changes before applying them.
# - Refuses to modify protected paths or secrets.
# - Verifies SHA256SUMS before touching the target repo.
# - Backs up every pre-existing file with checksums and tracks newly created files.
# - Automatically rolls back on any error.
# - Idempotent: identical files are skipped cleanly.

DRY_RUN=0
TARGET_DIR=""

while [[ $# -gt 0 ]]; do
  case "$1" in
    --dry-run)
      DRY_RUN=1
      shift
      ;;
    --help|-h)
      echo "Usage: $0 [--dry-run] <target-repo-dir>"
      exit 0
      ;;
    *)
      TARGET_DIR="$1"
      shift
      ;;
  esac
done

TARGET_DIR="${TARGET_DIR:-$PWD}"
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

if [[ ! -d "$TARGET_DIR" ]]; then
  echo "FAIL: Target directory does not exist: $TARGET_DIR" >&2
  exit 1
fi
TARGET_DIR="$(cd "$TARGET_DIR" && pwd)"

# 1. Verify package integrity before doing anything
echo "=== Verifying package SHA256SUMS ==="
(cd "$SCRIPT_DIR" && sha256sum -c SHA256SUMS --quiet)
echo "OK: package checksums verified."

# Explicit allowlist of destination relative paths (source:dest)
ITEMS=(
  "files/local_agent/ultron_linux_agent.py:local_agent/ultron_linux_agent.py"
  "files/server/intentRouter.ts:server/intentRouter.ts"
  "files/server/safety.ts:server/safety.ts"
  "files/server/skydiveRouter.ts:server/skydiveRouter.ts"
  "tests/local_agent/test_agent.py:local_agent/test_agent.py"
  "tests/server/skydiveRouter.test.ts:server/skydiveRouter.test.ts"
)

# Guard against protected paths ever appearing in ITEMS
is_protected() {
  local rel="$1"
  case "$rel" in
    src/ultron|src/ultron/*|scripts/start-ultron-linux.sh|openultron-ydotoold.service|.env|.env.*|*.env|*/secrets.env)
      return 0
      ;;
    *)
      return 1
      ;;
  esac
}

echo
echo "=== Planned Changes for $TARGET_DIR ==="
TO_APPLY=()
for pair in "${ITEMS[@]}"; do
  src_rel="${pair%%:*}"
  dst_rel="${pair##*:}"
  if is_protected "$dst_rel"; then
    echo "FAIL: Refusing protected destination path: $dst_rel" >&2
    exit 1
  fi
  src="$SCRIPT_DIR/$src_rel"
  dst="$TARGET_DIR/$dst_rel"
  if [[ ! -f "$src" ]]; then
    echo "FAIL: Missing source file in package: $src_rel" >&2
    exit 1
  fi
  if [[ -f "$dst" ]]; then
    src_sum="$(sha256sum "$src" | awk '{print $1}')"
    dst_sum="$(sha256sum "$dst" | awk '{print $1}')"
    if [[ "$src_sum" == "$dst_sum" ]]; then
      echo "SKIP (identical) : $dst_rel"
      continue
    fi
    echo "UPDATE (backup)  : $dst_rel"
  else
    echo "CREATE (new)     : $dst_rel"
  fi
  TO_APPLY+=("$pair")
done

if [[ "${#TO_APPLY[@]}" -eq 0 ]]; then
  echo
  echo "Nothing to apply — target is already up to date (idempotent)."
  exit 0
fi

if [[ "$DRY_RUN" -eq 1 ]]; then
  echo
  echo "DRY RUN complete — no files were modified."
  exit 0
fi

TIMESTAMP="$(date -u +%Y%m%dT%H%M%SZ)"
BACKUP_DIR="$TARGET_DIR/.ultron-backup-visual-os-$TIMESTAMP"
mkdir -p "$BACKUP_DIR/files"
: > "$BACKUP_DIR/created.txt"
: > "$BACKUP_DIR/backed_up.txt"
: > "$BACKUP_DIR/BACKUP_SHA256SUMS"

ROLLBACK_NEEDED=1
cleanup_on_error() {
  local rc=$?
  if [[ "$ROLLBACK_NEEDED" -eq 1 && "$rc" -ne 0 ]]; then
    echo
    echo "ERROR detected (exit $rc) — running transactional rollback from $BACKUP_DIR" >&2
    "$SCRIPT_DIR/rollback.sh" "$TARGET_DIR" "$BACKUP_DIR" || true
  fi
  exit "$rc"
}
trap cleanup_on_error EXIT

echo
echo "=== Creating Backup at $BACKUP_DIR ==="
for pair in "${TO_APPLY[@]}"; do
  src_rel="${pair%%:*}"
  dst_rel="${pair##*:}"
  dst="$TARGET_DIR/$dst_rel"
  if [[ -L "$dst" ]]; then
    echo "FAIL: Refusing to overwrite symlink: $dst_rel" >&2
    exit 1
  fi
  if [[ -f "$dst" ]]; then
    mkdir -p "$BACKUP_DIR/files/$(dirname "$dst_rel")"
    cp -p "$dst" "$BACKUP_DIR/files/$dst_rel"
    echo "$dst_rel" >> "$BACKUP_DIR/backed_up.txt"
    (cd "$BACKUP_DIR/files" && sha256sum "$dst_rel") >> "$BACKUP_DIR/BACKUP_SHA256SUMS"
  else
    echo "$dst_rel" >> "$BACKUP_DIR/created.txt"
  fi
done

echo "=== Applying Files ==="
for pair in "${TO_APPLY[@]}"; do
  src_rel="${pair%%:*}"
  dst_rel="${pair##*:}"
  src="$SCRIPT_DIR/$src_rel"
  dst="$TARGET_DIR/$dst_rel"
  mkdir -p "$(dirname "$dst")"
  tmp="$(mktemp "$(dirname "$dst")/.ultron_tmp.XXXXXX")"
  cp -p "$src" "$tmp"
  mv -f "$tmp" "$dst"
  src_sum="$(sha256sum "$src" | awk '{print $1}')"
  dst_sum="$(sha256sum "$dst" | awk '{print $1}')"
  if [[ "$src_sum" != "$dst_sum" ]]; then
    echo "FAIL: Post-copy checksum mismatch on $dst_rel" >&2
    exit 1
  fi
  echo "APPLIED: $dst_rel"
done

ROLLBACK_NEEDED=0
echo
echo "=== Install Complete ==="
echo "Backup saved at: $BACKUP_DIR"
echo "Run verify next: $SCRIPT_DIR/verify.sh \"$TARGET_DIR\""
echo "Rollback cmd   : $SCRIPT_DIR/rollback.sh \"$TARGET_DIR\" \"$BACKUP_DIR\""
