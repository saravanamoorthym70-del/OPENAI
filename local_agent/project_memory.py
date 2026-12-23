#!/usr/bin/env python3
"""Zero-dependency Local Project Memory & Smart Context Recall (SQLite + FTS5).

Stores solved fixes, project notes, and recurring patterns in ~/.config/ultron/memory.db
(mode 0600, parent dir 0700, created lazily).

Security guarantees:
- All SQL queries are strictly parameterized.
- Secret redaction masks API keys, Bearer tokens, passwords, and private keys before saving.
- Refuses protected paths (.env, secrets.env, src/ultron/, openultron-ydotoold.service).
- Automatic fallback to parameterized LIKE queries if FTS5 is unavailable.
"""

from __future__ import annotations

import os
import re
import sqlite3
import threading
import time
from pathlib import Path
from typing import Any, Dict, List, Optional, Sequence

try:
    from context_reader import redact_sensitive_text
except ImportError:
    from local_agent.context_reader import redact_sensitive_text

_PROTECTED_SEGMENTS = (".env", "secrets.env", "openultron-ydotoold.service", "src/ultron")


def _is_protected_db_path(path: Path) -> bool:
    low = str(path.resolve()).lower().replace("\\", "/")
    return any(seg in low for seg in _PROTECTED_SEGMENTS)


def _normalize_tags(tags: Optional[Sequence[str] | str]) -> str:
    if tags is None:
        return ""
    if isinstance(tags, str):
        parts = [p.strip().lower() for p in re.split(r"[,\s]+", tags) if p.strip()]
    else:
        parts = [str(p).strip().lower() for p in tags if str(p).strip()]
    # Deduplicate preserving order
    seen: set[str] = set()
    uniq: List[str] = []
    for p in parts[:20]:
        clean = re.sub(r"[^a-z0-9._-]", "", p)[:32]
        if clean and clean not in seen:
            seen.add(clean)
            uniq.append(clean)
    return ",".join(uniq)


def _build_fts_query(raw: str) -> str:
    tokens = re.findall(r"[A-Za-z0-9_]+", raw)[:12]
    if not tokens:
        return ""
    return " OR ".join(f'"{t}"*' for t in tokens)


class ProjectMemoryStore:
    """Thread-safe local SQLite + FTS5 memory store with secret redaction."""

    def __init__(self, *, db_path: Optional[Path] = None, home_dir: Optional[Path] = None) -> None:
        base_home = (home_dir or Path.home()).resolve()
        resolved = (db_path or (base_home / ".config" / "ultron" / "memory.db")).resolve()
        if _is_protected_db_path(resolved):
            raise PermissionError("Refusing to place memory database at a protected path.")
        self.db_path = resolved
        self._lock = threading.Lock()
        self._conn: Optional[sqlite3.Connection] = None
        self._fts_enabled = False

    def _ensure_conn(self) -> sqlite3.Connection:
        if self._conn is not None:
            return self._conn
        parent = self.db_path.parent
        parent.mkdir(parents=True, exist_ok=True)
        try:
            os.chmod(parent, 0o700)
        except OSError:
            pass
        conn = sqlite3.connect(str(self.db_path), check_same_thread=False)
        conn.row_factory = sqlite3.Row
        try:
            os.chmod(self.db_path, 0o600)
        except OSError:
            pass

        conn.execute(
            """
            CREATE TABLE IF NOT EXISTS memories (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                title TEXT NOT NULL,
                content TEXT NOT NULL,
                project TEXT NOT NULL DEFAULT 'default',
                tags TEXT NOT NULL DEFAULT '',
                updated_at INTEGER NOT NULL,
                UNIQUE(project, title)
            )
            """
        )
        try:
            conn.execute(
                """
                CREATE VIRTUAL TABLE IF NOT EXISTS memory_fts
                USING fts5(title, content, project, tags, content='memories', content_rowid='id')
                """
            )
            conn.execute(
                """
                CREATE TRIGGER IF NOT EXISTS memories_ai AFTER INSERT ON memories BEGIN
                    INSERT INTO memory_fts(rowid, title, content, project, tags)
                    VALUES (new.id, new.title, new.content, new.project, new.tags);
                END
                """
            )
            conn.execute(
                """
                CREATE TRIGGER IF NOT EXISTS memories_ad AFTER DELETE ON memories BEGIN
                    INSERT INTO memory_fts(memory_fts, rowid, title, content, project, tags)
                    VALUES('delete', old.id, old.title, old.content, old.project, old.tags);
                END
                """
            )
            conn.execute(
                """
                CREATE TRIGGER IF NOT EXISTS memories_au AFTER UPDATE ON memories BEGIN
                    INSERT INTO memory_fts(memory_fts, rowid, title, content, project, tags)
                    VALUES('delete', old.id, old.title, old.content, old.project, old.tags);
                    INSERT INTO memory_fts(rowid, title, content, project, tags)
                    VALUES (new.id, new.title, new.content, new.project, new.tags);
                END
                """
            )
            self._fts_enabled = True
        except sqlite3.OperationalError:
            self._fts_enabled = False
        conn.commit()
        self._conn = conn
        return conn

    def _row_to_dict(self, row: sqlite3.Row) -> Dict[str, Any]:
        tags_raw = str(row["tags"] or "")
        return {
            "id": int(row["id"]),
            "title": str(row["title"]),
            "content": str(row["content"]),
            "project": str(row["project"]),
            "tags": [t for t in tags_raw.split(",") if t],
            "updated_at": int(row["updated_at"]),
        }

    def remember(
        self,
        title: str,
        content: str,
        project: str = "default",
        tags: Optional[Sequence[str] | str] = None,
    ) -> int:
        clean_title, _ = redact_sensitive_text(str(title or "").strip()[:200])
        clean_content, _ = redact_sensitive_text(str(content or "").strip()[:16_000])
        if not clean_title or not clean_content:
            raise ValueError("title and content are required.")
        clean_project = re.sub(r"[^a-zA-Z0-9._-]", "_", str(project or "default").strip())[:64] or "default"
        clean_tags = _normalize_tags(tags)
        now = int(time.time())

        with self._lock:
            conn = self._ensure_conn()
            cur = conn.execute(
                """
                INSERT INTO memories(title, content, project, tags, updated_at)
                VALUES (?, ?, ?, ?, ?)
                ON CONFLICT(project, title) DO UPDATE SET
                    content = excluded.content,
                    tags = excluded.tags,
                    updated_at = excluded.updated_at
                """,
                (clean_title, clean_content, clean_project, clean_tags, now),
            )
            row = conn.execute(
                "SELECT id FROM memories WHERE project = ? AND title = ?",
                (clean_project, clean_title),
            ).fetchone()
            conn.commit()
            return int(row["id"] if row else cur.lastrowid)

    def recall(
        self,
        query: str,
        project: Optional[str] = None,
        limit: int = 5,
    ) -> List[Dict[str, Any]]:
        safe_limit = max(1, min(50, int(limit)))
        clean_project = re.sub(r"[^a-zA-Z0-9._-]", "_", project.strip())[:64] if project and project.strip() else None
        raw_q = str(query or "").strip()
        if not raw_q:
            return self.list_recent(limit=safe_limit, project=clean_project)

        with self._lock:
            conn = self._ensure_conn()
            if self._fts_enabled:
                fts_q = _build_fts_query(raw_q)
                if fts_q:
                    try:
                        if clean_project:
                            rows = conn.execute(
                                """
                                SELECT m.id, m.title, m.content, m.project, m.tags, m.updated_at
                                FROM memory_fts f
                                JOIN memories m ON m.id = f.rowid
                                WHERE memory_fts MATCH ? AND m.project = ?
                                ORDER BY bm25(memory_fts), m.updated_at DESC
                                LIMIT ?
                                """,
                                (fts_q, clean_project, safe_limit),
                            ).fetchall()
                        else:
                            rows = conn.execute(
                                """
                                SELECT m.id, m.title, m.content, m.project, m.tags, m.updated_at
                                FROM memory_fts f
                                JOIN memories m ON m.id = f.rowid
                                WHERE memory_fts MATCH ?
                                ORDER BY bm25(memory_fts), m.updated_at DESC
                                LIMIT ?
                                """,
                                (fts_q, safe_limit),
                            ).fetchall()
                        return [self._row_to_dict(r) for r in rows]
                    except sqlite3.OperationalError:
                        pass

            # Parameterized LIKE fallback
            like = f"%{raw_q}%"
            if clean_project:
                rows = conn.execute(
                    """
                    SELECT id, title, content, project, tags, updated_at
                    FROM memories
                    WHERE project = ? AND (title LIKE ? OR content LIKE ? OR tags LIKE ?)
                    ORDER BY updated_at DESC
                    LIMIT ?
                    """,
                    (clean_project, like, like, like, safe_limit),
                ).fetchall()
            else:
                rows = conn.execute(
                    """
                    SELECT id, title, content, project, tags, updated_at
                    FROM memories
                    WHERE title LIKE ? OR content LIKE ? OR tags LIKE ? OR project LIKE ?
                    ORDER BY updated_at DESC
                    LIMIT ?
                    """,
                    (like, like, like, like, safe_limit),
                ).fetchall()
            return [self._row_to_dict(r) for r in rows]

    def forget(self, entry_id: int) -> bool:
        eid = int(entry_id)
        with self._lock:
            conn = self._ensure_conn()
            cur = conn.execute("DELETE FROM memories WHERE id = ?", (eid,))
            conn.commit()
            return cur.rowcount > 0

    def list_recent(self, limit: int = 10, project: Optional[str] = None) -> List[Dict[str, Any]]:
        safe_limit = max(1, min(100, int(limit)))
        clean_project = re.sub(r"[^a-zA-Z0-9._-]", "_", project.strip())[:64] if project and project.strip() else None
        with self._lock:
            conn = self._ensure_conn()
            if clean_project:
                rows = conn.execute(
                    """
                    SELECT id, title, content, project, tags, updated_at
                    FROM memories WHERE project = ?
                    ORDER BY updated_at DESC, id DESC LIMIT ?
                    """,
                    (clean_project, safe_limit),
                ).fetchall()
            else:
                rows = conn.execute(
                    """
                    SELECT id, title, content, project, tags, updated_at
                    FROM memories
                    ORDER BY updated_at DESC, id DESC LIMIT ?
                    """,
                    (safe_limit,),
                ).fetchall()
            return [self._row_to_dict(r) for r in rows]

    def close(self) -> None:
        with self._lock:
            if self._conn is not None:
                try:
                    self._conn.close()
                except Exception:
                    pass
                self._conn = None
