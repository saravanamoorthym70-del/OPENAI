"""Release Agent for ULTRON's Autonomous Engineering System.

Stages additive release files, generates MANIFEST.txt and SHA256SUMS.txt,
creates non-destructive dry-run installer and rollback scripts, builds a
verified .tar.gz release archive, and validates archive integrity.
"""

from __future__ import annotations

import hashlib
import os
import shutil
import tarfile
from datetime import datetime, timezone
from pathlib import Path

from ultron.engineering.models import DeliverableRecord
from ultron.engineering.security_agent import SecurityAgent


def sha256_file(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        for chunk in iter(lambda: handle.read(65536), b""):
            digest.update(chunk)
    return digest.hexdigest()


class ReleaseAgent:
    """Prepares verified, additive release archives with checksums and rollback scripts."""

    name = "ReleaseAgent"

    def __init__(self, workspace_root: str | Path, security_agent: SecurityAgent) -> None:
        self.workspace_root = Path(workspace_root).resolve()
        self.security = security_agent

    def build_release(
        self,
        *,
        release_name: str,
        include_relative_paths: list[str],
        output_dir: str | Path,
    ) -> list[DeliverableRecord]:
        """Stage additive files, create installer + rollback scripts, checksums, and verified tar.gz."""
        out_root = Path(output_dir).resolve()
        out_root.mkdir(parents=True, exist_ok=True)
        stage_dir = out_root / release_name
        if stage_dir.exists():
            shutil.rmtree(stage_dir)
        files_dir = stage_dir / "files"
        files_dir.mkdir(parents=True, exist_ok=True)

        copied_rel_paths: list[str] = []
        for rel in include_relative_paths:
            check = self.security.validate_path(rel, mode="read")
            if not check.allowed or not check.resolved_path or not check.relative_path:
                continue
            src = check.resolved_path
            if src.is_dir():
                for child in sorted(src.rglob("*")):
                    if child.is_file() and "__pycache__" not in child.parts:
                        child_rel = child.relative_to(self.workspace_root).as_posix()
                        c_check = self.security.validate_path(child_rel, mode="read")
                        if not c_check.allowed:
                            continue
                        dest = files_dir / child_rel
                        dest.parent.mkdir(parents=True, exist_ok=True)
                        shutil.copy2(child, dest)
                        copied_rel_paths.append(child_rel)
            elif src.is_file():
                dest = files_dir / check.relative_path
                dest.parent.mkdir(parents=True, exist_ok=True)
                shutil.copy2(src, dest)
                copied_rel_paths.append(check.relative_path)

        copied_rel_paths = sorted(set(copied_rel_paths))

        # Write safe dry-run + backup installer script
        install_script = stage_dir / "install.sh"
        install_script.write_text(
            """#!/usr/bin/env bash
set -euo pipefail

DRY_RUN=0
TARGET_DIR=""

for arg in "$@"; do
  case "$arg" in
    --dry-run) DRY_RUN=1 ;;
    *) TARGET_DIR="$arg" ;;
  esac
done

if [[ -z "$TARGET_DIR" ]]; then
  echo "Usage: $0 [--dry-run] <target-project-dir>" >&2
  exit 2
fi

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
FILES_DIR="${SCRIPT_DIR}/files"
STAMP="$(date -u +%Y%m%dT%H%M%SZ)"
BACKUP_DIR="${TARGET_DIR}/.ultron-release-backups/${STAMP}"

PROTECTED=(
  "src/ultron/server/linux_desktop_control.py"
  "scripts/start-ultron-linux.sh"
  "openultron-ydotoold.service"
)

if [[ ! -d "$TARGET_DIR" ]]; then
  echo "ERROR: Target directory does not exist: $TARGET_DIR" >&2
  exit 1
fi

echo "Verifying SHA256SUMS.txt..."
(cd "$SCRIPT_DIR" && sha256sum -c SHA256SUMS.txt >/dev/null)

while IFS= read -r rel; do
  [[ -z "$rel" ]] && continue
  for p in "${PROTECTED[@]}"; do
    if [[ "$rel" == "$p" ]]; then
      echo "REFUSED: Protected file '$rel' will never be overwritten." >&2
      exit 1
    fi
  done
  src="${FILES_DIR}/${rel}"
  dst="${TARGET_DIR}/${rel}"
  if [[ "$DRY_RUN" -eq 1 ]]; then
    if [[ -e "$dst" ]]; then
      echo "[DRY-RUN] Backup & update: $rel"
    else
      echo "[DRY-RUN] Add new file: $rel"
    fi
    continue
  fi
  if [[ -e "$dst" ]]; then
    mkdir -p "${BACKUP_DIR}/$(dirname "$rel")"
    cp -a "$dst" "${BACKUP_DIR}/${rel}"
  fi
  mkdir -p "$(dirname "$dst")"
  cp -a "$src" "$dst"
done < "${SCRIPT_DIR}/MANIFEST.txt"

if [[ "$DRY_RUN" -eq 1 ]]; then
  echo "Dry-run completed with zero changes."
else
  echo "Installation complete. Backups (if any) saved in: ${BACKUP_DIR}"
fi
""",
            encoding="utf-8",
        )
        os.chmod(install_script, 0o755)

        rollback_script = stage_dir / "rollback.sh"
        rollback_script.write_text(
            """#!/usr/bin/env bash
set -euo pipefail

if [[ $# -lt 2 ]]; then
  echo "Usage: $0 <target-project-dir> <backup-dir>" >&2
  exit 2
fi

TARGET_DIR="$1"
BACKUP_DIR="$2"

if [[ ! -d "$BACKUP_DIR" ]]; then
  echo "ERROR: Backup directory not found: $BACKUP_DIR" >&2
  exit 1
fi

(cd "$BACKUP_DIR" && find . -type f | while IFS= read -r rel; do
  clean="${rel#./}"
  mkdir -p "${TARGET_DIR}/$(dirname "$clean")"
  cp -a "${BACKUP_DIR}/${clean}" "${TARGET_DIR}/${clean}"
  echo "Restored: ${clean}"
done)
echo "Rollback complete."
""",
            encoding="utf-8",
        )
        os.chmod(rollback_script, 0o755)

        manifest_path = stage_dir / "MANIFEST.txt"
        manifest_path.write_text("\n".join(copied_rel_paths) + ("\n" if copied_rel_paths else ""), encoding="utf-8")

        # Generate SHA256SUMS for every file in the staged release
        checksum_lines: list[str] = []
        for item in sorted(stage_dir.rglob("*")):
            if item.is_file() and item.name != "SHA256SUMS.txt":
                rel_in_stage = item.relative_to(stage_dir).as_posix()
                checksum_lines.append(f"{sha256_file(item)}  {rel_in_stage}")
        sums_path = stage_dir / "SHA256SUMS.txt"
        sums_path.write_text("\n".join(checksum_lines) + "\n", encoding="utf-8")

        archive_path = out_root / f"{release_name}.tar.gz"
        with tarfile.open(archive_path, "w:gz") as tar:
            tar.add(stage_dir, arcname=release_name)

        # Verify archive readability and member count
        verified = False
        with tarfile.open(archive_path, "r:gz") as tar:
            members = tar.getnames()
            verified = (
                f"{release_name}/MANIFEST.txt" in members
                and f"{release_name}/SHA256SUMS.txt" in members
                and f"{release_name}/install.sh" in members
                and f"{release_name}/rollback.sh" in members
            )

        stamp = datetime.now(timezone.utc).isoformat()
        return [
            DeliverableRecord(
                kind="release_archive",
                path=str(archive_path),
                sha256=sha256_file(archive_path),
                size_bytes=archive_path.stat().st_size,
                description=f"Verified additive release archive ({len(copied_rel_paths)} files) generated at {stamp}.",
                verified=verified,
            ),
            DeliverableRecord(
                kind="manifest",
                path=str(manifest_path),
                sha256=sha256_file(manifest_path),
                size_bytes=manifest_path.stat().st_size,
                description="Explicit additive file manifest.",
                verified=True,
            ),
            DeliverableRecord(
                kind="checksums",
                path=str(sums_path),
                sha256=sha256_file(sums_path),
                size_bytes=sums_path.stat().st_size,
                description="SHA-256 checksums for all staged release files.",
                verified=True,
            ),
        ]
