"""Engineering Memory store for ULTRON's Autonomous Engineering System.

Stores repository architecture snapshots, engineering decisions, completed tasks,
and unresolved defects with:
- Strict user_id and project_id isolation
- Secret detection/rejection before persistence
- Owner-only directory (0o700) and file (0o600) permissions
- Atomic non-symlink writes
- User-controlled delete and clear operations
"""

from __future__ import annotations

import json
import os
import tempfile
import threading
import uuid
from pathlib import Path
from typing import Any

from ultron.engineering.models import EngineeringMemoryEntry, utc_now_iso
from ultron.engineering.security_agent import SecurityAgent

VALID_MEMORY_KINDS: frozenset[str] = frozenset(
    {"architecture", "decision", "task", "defect", "note"}
)


def default_engineering_state_dir() -> Path:
    """Return owner-private state directory for ULTRON engineering persistence."""
    env_override = os.environ.get("ULTRON_ENGINEERING_STATE_DIR", "").strip()
    if env_override:
        return Path(env_override).expanduser()
    xdg_state = os.environ.get("XDG_STATE_HOME", "").strip()
    base = Path(xdg_state).expanduser() if xdg_state else Path.home() / ".local" / "state"
    return base / "ultron" / "engineering"


class EngineeringMemory:
    """Persistent, user-isolated, secret-safe engineering knowledge store."""

    name = "EngineeringMemory"

    def __init__(
        self,
        storage_path: str | Path | None = None,
        *,
        security_agent: SecurityAgent | None = None,
        ephemeral: bool = False,
    ) -> None:
        self._lock = threading.RLock()
        self._ephemeral = ephemeral or os.environ.get("ULTRON_EPHEMERAL_MEMORY") == "1"
        self._security = security_agent or SecurityAgent(Path.cwd())
        if storage_path is not None:
            self._path = Path(storage_path)
        else:
            self._path = default_engineering_state_dir() / "engineering_memory.json"
        self._entries: list[EngineeringMemoryEntry] = []
        if not self._ephemeral:
            self._load()

    @property
    def storage_path(self) -> Path:
        return self._path

    def _ensure_private_dir(self) -> None:
        parent = self._path.parent
        parent.mkdir(parents=True, exist_ok=True)
        try:
            os.chmod(parent, 0o700)
        except OSError:
            pass

    def _load(self) -> None:
        with self._lock:
            if not self._path.exists() or self._path.is_symlink():
                self._entries = []
                return
            try:
                raw = json.loads(self._path.read_text(encoding="utf-8"))
                items = raw.get("entries", []) if isinstance(raw, dict) else []
                loaded: list[EngineeringMemoryEntry] = []
                for item in items:
                    if not isinstance(item, dict):
                        continue
                    loaded.append(
                        EngineeringMemoryEntry(
                            id=str(item.get("id", f"mem-{uuid.uuid4().hex[:8]}")),
                            user_id=str(item.get("user_id", "")),
                            project_id=str(item.get("project_id", "default")),
                            kind=str(item.get("kind", "note")),
                            title=str(item.get("title", "")),
                            content=str(item.get("content", "")),
                            tags=[str(t) for t in item.get("tags", []) if isinstance(t, str)],
                            created_at=str(item.get("created_at", utc_now_iso())),
                            updated_at=str(item.get("updated_at", utc_now_iso())),
                        )
                    )
                self._entries = loaded
            except (OSError, ValueError):
                self._entries = []

    def _save(self) -> None:
        if self._ephemeral:
            return
        with self._lock:
            if self._path.is_symlink():
                raise PermissionError("Refusing to write engineering memory to a symlink path.")
            self._ensure_private_dir()
            payload = {
                "version": 1,
                "updated_at": utc_now_iso(),
                "entries": [e.to_dict() for e in self._entries],
            }
            fd, tmp_name = tempfile.mkstemp(
                prefix=".eng-mem-", suffix=".tmp", dir=str(self._path.parent)
            )
            try:
                os.fchmod(fd, 0o600)
                with os.fdopen(fd, "w", encoding="utf-8") as handle:
                    json.dump(payload, handle, indent=2)
                    handle.flush()
                    os.fsync(handle.fileno())
                os.replace(tmp_name, self._path)
                os.chmod(self._path, 0o600)
            except Exception:
                try:
                    os.unlink(tmp_name)
                except OSError:
                    pass
                raise

    def remember(
        self,
        *,
        user_id: str,
        project_id: str,
        kind: str,
        title: str,
        content: str,
        tags: list[str] | None = None,
    ) -> EngineeringMemoryEntry:
        """Persist an engineering memory entry after secret and isolation validation."""
        clean_user = user_id.strip()
        if not clean_user:
            raise ValueError("user_id is required for engineering memory isolation.")
        clean_kind = kind.strip().lower()
        if clean_kind not in VALID_MEMORY_KINDS:
            raise ValueError(f"Unsupported engineering memory kind: {kind}")

        findings = self._security.scan_content_for_secrets(f"{title}\n{content}")
        if findings:
            raise PermissionError("Refusing to store secrets or credentials in engineering memory.")

        now = utc_now_iso()
        entry = EngineeringMemoryEntry(
            id=f"emem-{uuid.uuid4().hex[:10]}",
            user_id=clean_user,
            project_id=project_id.strip() or "default",
            kind=clean_kind,
            title=title.strip()[:200],
            content=content.strip()[:4000],
            tags=[t.strip() for t in (tags or []) if t.strip()][:12],
            created_at=now,
            updated_at=now,
        )
        with self._lock:
            self._entries.insert(0, entry)
            # Keep bounded to prevent unbounded disk growth
            if len(self._entries) > 500:
                self._entries = self._entries[:500]
            self._save()
        return entry

    def list_entries(
        self,
        *,
        user_id: str,
        project_id: str | None = None,
        kind: str | None = None,
    ) -> list[dict[str, Any]]:
        clean_user = user_id.strip()
        if not clean_user:
            return []
        with self._lock:
            results = [
                e.to_dict()
                for e in self._entries
                if e.user_id == clean_user
                and (project_id is None or e.project_id == project_id)
                and (kind is None or e.kind == kind)
            ]
        return results

    def search(
        self,
        *,
        user_id: str,
        query: str,
        project_id: str | None = None,
    ) -> list[dict[str, Any]]:
        q = query.strip().lower()
        if not q:
            return self.list_entries(user_id=user_id, project_id=project_id)
        entries = self.list_entries(user_id=user_id, project_id=project_id)
        return [
            e
            for e in entries
            if q in e["title"].lower()
            or q in e["content"].lower()
            or any(q in t.lower() for t in e.get("tags", []))
        ]

    def delete_entry(self, *, user_id: str, entry_id: str) -> bool:
        clean_user = user_id.strip()
        with self._lock:
            before = len(self._entries)
            self._entries = [
                e
                for e in self._entries
                if not (e.id == entry_id and e.user_id == clean_user)
            ]
            removed = len(self._entries) < before
            if removed:
                self._save()
            return removed

    def clear_user_memory(self, *, user_id: str, project_id: str | None = None) -> int:
        clean_user = user_id.strip()
        with self._lock:
            before = len(self._entries)
            self._entries = [
                e
                for e in self._entries
                if not (
                    e.user_id == clean_user
                    and (project_id is None or e.project_id == project_id)
                )
            ]
            removed = before - len(self._entries)
            if removed:
                self._save()
            return removed
