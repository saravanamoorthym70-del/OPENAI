"""Coding Agent for ULTRON's Autonomous Engineering System.

Enforces inspect-before-edit discipline, generates unified diff patch previews,
creates timestamped backups before modifying files, records non-destructive Git
checkpoints, and performs exact atomic rollbacks.
"""

from __future__ import annotations

import difflib
import hashlib
import os
import shutil
import tempfile
import uuid
from datetime import datetime, timezone
from pathlib import Path

from ultron.engineering.models import FileChangeRecord, GitCheckpoint
from ultron.engineering.security_agent import SecurityAgent
from ultron.engineering.terminal_agent import TerminalExecutionAgent


def _sha256_bytes(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


class CodingAgent:
    """Safely inspects, diffs, backs up, modifies, and rolls back workspace files."""

    name = "CodingAgent"

    def __init__(
        self,
        workspace_root: str | Path,
        security_agent: SecurityAgent,
        terminal_agent: TerminalExecutionAgent,
        *,
        backup_base_dir: str | Path | None = None,
    ) -> None:
        self.workspace_root = Path(workspace_root).resolve()
        self.security = security_agent
        self.terminal = terminal_agent
        if backup_base_dir is not None:
            self.backup_base_dir = Path(backup_base_dir).resolve()
        else:
            self.backup_base_dir = (
                Path(tempfile.gettempdir()) / f"ultron-engineering-backups-{os.getuid()}"
            )
        self.backup_base_dir.mkdir(parents=True, exist_ok=True)
        try:
            os.chmod(self.backup_base_dir, 0o700)
        except OSError:
            pass
        self._inspected_paths: set[str] = set()
        self.change_log: list[FileChangeRecord] = []

    def create_git_checkpoint(self, task_id: str) -> GitCheckpoint:
        """Capture a read-only Git checkpoint snapshot and backup directory (never destructive)."""
        stamp = datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%SZ")
        task_backup_dir = self.backup_base_dir / f"{task_id}-{stamp}"
        task_backup_dir.mkdir(parents=True, exist_ok=True)
        try:
            os.chmod(task_backup_dir, 0o700)
        except OSError:
            pass

        rev = self.terminal.run_command(["git", "rev-parse", "HEAD"], timeout_s=10.0)
        if rev.exit_code != 0:
            return GitCheckpoint(
                available=False,
                status_summary="Workspace is not a Git repository; filesystem backups enabled.",
                backup_dir=str(task_backup_dir),
            )
        branch_res = self.terminal.run_command(
            ["git", "rev-parse", "--abbrev-ref", "HEAD"], timeout_s=10.0
        )
        status_res = self.terminal.run_command(["git", "status", "--short"], timeout_s=10.0)
        dirty = bool(status_res.stdout_excerpt.strip())
        return GitCheckpoint(
            available=True,
            branch=branch_res.stdout_excerpt.strip() or "HEAD",
            commit_sha=rev.stdout_excerpt.strip(),
            dirty=dirty,
            status_summary=(
                f"Dirty working tree ({len(status_res.stdout_excerpt.splitlines())} modified entries)"
                if dirty
                else "Clean Git working tree"
            ),
            backup_dir=str(task_backup_dir),
        )

    def read_file(self, relative_path: str) -> str:
        """Inspect an existing file within the workspace before editing."""
        check = self.security.validate_path(relative_path, mode="read")
        if not check.allowed or not check.resolved_path or not check.relative_path:
            raise PermissionError(check.reason)
        if not check.resolved_path.is_file():
            raise FileNotFoundError(f"File not found: {check.relative_path}")
        content = check.resolved_path.read_text(encoding="utf-8")
        self._inspected_paths.add(check.relative_path)
        return content

    def preview_change(
        self,
        relative_path: str,
        new_content: str,
        *,
        reason: str = "Autonomous code update",
        allow_create: bool = True,
    ) -> FileChangeRecord:
        """Generate a unified diff preview and validate security before touching disk."""
        check = self.security.validate_path(relative_path, mode="write")
        if not check.allowed or not check.resolved_path or not check.relative_path:
            raise PermissionError(check.reason)

        secret_findings = self.security.scan_content_for_secrets(
            new_content, file_path=check.relative_path
        )
        if secret_findings:
            raise PermissionError(
                f"Blocked edit to '{check.relative_path}': {secret_findings[0].message}"
            )

        target = check.resolved_path
        exists = target.exists()
        if exists:
            old_text = target.read_text(encoding="utf-8")
            self._inspected_paths.add(check.relative_path)
            before_sha = _sha256_bytes(old_text.encode("utf-8"))
            action = "modify"
        else:
            if not allow_create:
                raise FileNotFoundError(f"Cannot modify missing file: {check.relative_path}")
            old_text = ""
            before_sha = None
            action = "create"

        diff_lines = list(
            difflib.unified_diff(
                old_text.splitlines(keepends=True),
                new_content.splitlines(keepends=True),
                fromfile=f"a/{check.relative_path}",
                tofile=f"b/{check.relative_path}",
                n=3,
            )
        )
        diff_text = "".join(diff_lines)
        after_sha = _sha256_bytes(new_content.encode("utf-8"))

        return FileChangeRecord(
            id=f"chg-{uuid.uuid4().hex[:8]}",
            path=check.relative_path,
            action=action,
            reason=reason,
            before_sha256=before_sha,
            after_sha256=after_sha,
            unified_diff=diff_text,
            applied=False,
        )

    def apply_change(
        self,
        relative_path: str,
        new_content: str,
        *,
        reason: str,
        backup_dir: str | Path | None = None,
        require_prior_read: bool = True,
        allow_create: bool = True,
    ) -> FileChangeRecord:
        """Atomically back up and write a validated change to disk."""
        check = self.security.validate_path(relative_path, mode="write")
        if not check.allowed or not check.resolved_path or not check.relative_path:
            raise PermissionError(check.reason)

        target = check.resolved_path
        if target.exists() and require_prior_read and check.relative_path not in self._inspected_paths:
            # Inspect before editing automatically so we never blind-overwrite
            self.read_file(check.relative_path)

        record = self.preview_change(
            check.relative_path, new_content, reason=reason, allow_create=allow_create
        )

        # Back up original file before modifying
        backup_path_str: str | None = None
        if target.exists():
            bdir = Path(backup_dir) if backup_dir else (self.backup_base_dir / "ad-hoc")
            backup_file = bdir / check.relative_path
            backup_file.parent.mkdir(parents=True, exist_ok=True)
            shutil.copy2(target, backup_file)
            backup_path_str = str(backup_file)

        target.parent.mkdir(parents=True, exist_ok=True)
        fd, tmp_name = tempfile.mkstemp(prefix=".ultron-edit-", dir=str(target.parent))
        try:
            with os.fdopen(fd, "w", encoding="utf-8") as handle:
                handle.write(new_content)
                handle.flush()
                os.fsync(handle.fileno())
            if target.exists():
                shutil.copymode(target, tmp_name)
            os.replace(tmp_name, target)
        except Exception:
            try:
                os.unlink(tmp_name)
            except OSError:
                pass
            raise

        record.backup_path = backup_path_str
        record.applied = True
        self.change_log.append(record)
        return record

    def rollback_changes(self, changes: list[FileChangeRecord] | None = None) -> list[str]:
        """Restore all applied changes in reverse chronological order."""
        targets = list(reversed(changes if changes is not None else self.change_log))
        restored: list[str] = []
        for record in targets:
            if not record.applied or record.rolled_back:
                continue
            check = self.security.validate_path(record.path, mode="write")
            if not check.allowed or not check.resolved_path:
                continue
            dest = check.resolved_path
            if record.action == "create":
                if dest.exists():
                    dest.unlink()
                record.rolled_back = True
                restored.append(record.path)
            elif record.backup_path and Path(record.backup_path).is_file():
                dest.parent.mkdir(parents=True, exist_ok=True)
                shutil.copy2(record.backup_path, dest)
                record.rolled_back = True
                restored.append(record.path)
        return restored
