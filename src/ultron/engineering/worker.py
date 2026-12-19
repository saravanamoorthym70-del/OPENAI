"""Stdio JSON-RPC worker for ULTRON's Autonomous Engineering System.

Allows the ULTRON backend to communicate with EngineeringOrchestrator over
stdin/stdout pipes with zero extra network ports and zero shell execution.
"""

from __future__ import annotations

import json
import os
import sys
from pathlib import Path
from typing import Any

from ultron.engineering.orchestrator import EngineeringOrchestrator


def _dispatch(orchestrator: EngineeringOrchestrator, method: str, params: dict[str, Any]) -> Any:
    if method == "ping":
        return {"ok": True, "workspace_root": str(orchestrator.workspace_root)}
    if method == "get_state":
        return orchestrator.get_state()
    if method == "get_report":
        return orchestrator.get_report()
    if method == "list_history":
        return {"history": orchestrator.list_history()}
    if method == "start_task":
        return orchestrator.start_task(
            request=str(params.get("request", "")),
            user_id=str(params.get("user_id", "local-operator")),
            planned_edits=params.get("planned_edits") if isinstance(params.get("planned_edits"), list) else None,
            run_tests=bool(params.get("run_tests", True)),
            include_frontend_tests=bool(params.get("include_frontend_tests", False)),
            auto_approve=bool(params.get("auto_approve", False)),
            background=bool(params.get("background", True)),
            max_retries=int(params["max_retries"]) if params.get("max_retries") is not None else None,
        )
    if method == "pause":
        return orchestrator.pause()
    if method == "resume":
        return orchestrator.resume()
    if method == "stop_immediately":
        return orchestrator.stop_immediately()
    if method == "decide_approval":
        return orchestrator.decide_approval(
            params.get("approval_id"),
            approve=bool(params.get("approve", False)),
            note=str(params.get("note", "")),
        )
    if method == "rollback":
        return orchestrator.rollback()
    if method == "memory_list":
        user_id = str(params.get("user_id", "local-operator"))
        kind = params.get("kind")
        query = str(params.get("query", "")).strip()
        if query:
            entries = orchestrator.memory.search(
                user_id=user_id, query=query, project_id=orchestrator.project_id
            )
        else:
            entries = orchestrator.memory.list_entries(
                user_id=user_id,
                project_id=orchestrator.project_id,
                kind=str(kind) if kind else None,
            )
        return {"entries": entries}
    if method == "memory_remember":
        entry = orchestrator.memory.remember(
            user_id=str(params.get("user_id", "local-operator")),
            project_id=orchestrator.project_id,
            kind=str(params.get("kind", "note")),
            title=str(params.get("title", "")),
            content=str(params.get("content", "")),
            tags=params.get("tags") if isinstance(params.get("tags"), list) else [],
        )
        return {"entry": entry.to_dict()}
    if method == "memory_delete":
        removed = orchestrator.memory.delete_entry(
            user_id=str(params.get("user_id", "local-operator")),
            entry_id=str(params.get("entry_id", "")),
        )
        return {"removed": removed}
    if method == "memory_clear":
        removed_count = orchestrator.memory.clear_user_memory(
            user_id=str(params.get("user_id", "local-operator")),
            project_id=orchestrator.project_id,
        )
        return {"removed_count": removed_count}
    raise ValueError(f"Unknown engineering RPC method: {method}")


def main() -> int:
    workspace = os.environ.get("ULTRON_ENGINEERING_WORKSPACE", "").strip() or os.getcwd()
    state_dir = os.environ.get("ULTRON_ENGINEERING_STATE_DIR", "").strip() or None
    mem_path = Path(state_dir) / "engineering_memory.json" if state_dir else None
    ephemeral = os.environ.get("ULTRON_EPHEMERAL_MEMORY") == "1"

    orchestrator = EngineeringOrchestrator(
        workspace_root=workspace,
        memory_storage_path=mem_path,
        ephemeral_memory=ephemeral,
    )

    for raw_line in sys.stdin:
        line = raw_line.strip()
        if not line:
            continue
        req_id: Any = None
        try:
            payload = json.loads(line)
            req_id = payload.get("id")
            method = str(payload.get("method", ""))
            params = payload.get("params") if isinstance(payload.get("params"), dict) else {}
            result = _dispatch(orchestrator, method, params)
            response = {"id": req_id, "ok": True, "result": result}
        except Exception as exc:
            response = {
                "id": req_id,
                "ok": False,
                "error": str(exc),
                "error_type": type(exc).__name__,
            }
        sys.stdout.write(json.dumps(response) + "\n")
        sys.stdout.flush()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
