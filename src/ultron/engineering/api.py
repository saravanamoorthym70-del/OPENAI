"""Optional FastAPI router adapter for mounting Autonomous Engineering in the native Python server.

Import lazily so the core engineering package remains 100% Python stdlib-only.
"""

from __future__ import annotations

from pathlib import Path
from typing import Any

from ultron.engineering.orchestrator import EngineeringOrchestrator


def create_engineering_router(workspace_root: str | Path) -> Any:
    """Create a FastAPI APIRouter mounted at /v1/engineering when FastAPI is installed."""
    from fastapi import APIRouter, HTTPException, Request

    router = APIRouter(prefix="/v1/engineering", tags=["engineering"])
    orchestrator = EngineeringOrchestrator(workspace_root=workspace_root)

    @router.get("/state")
    async def get_state() -> dict[str, Any]:
        return orchestrator.get_state()

    @router.get("/report")
    async def get_report() -> dict[str, Any]:
        return orchestrator.get_report()

    @router.get("/history")
    async def list_history() -> dict[str, Any]:
        return {"history": orchestrator.list_history()}

    @router.post("/tasks/start")
    async def start_task(request: Request) -> dict[str, Any]:
        body = await request.json()
        try:
            return orchestrator.start_task(
                request=str(body.get("request", "")),
                user_id=str(body.get("user_id", "local-operator")),
                planned_edits=body.get("planned_edits"),
                run_tests=bool(body.get("run_tests", True)),
                include_frontend_tests=bool(body.get("include_frontend_tests", False)),
                auto_approve=bool(body.get("auto_approve", False)),
                background=True,
                max_retries=body.get("max_retries"),
            )
        except (ValueError, RuntimeError) as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc

    @router.post("/tasks/pause")
    async def pause_task() -> dict[str, Any]:
        return orchestrator.pause()

    @router.post("/tasks/resume")
    async def resume_task() -> dict[str, Any]:
        return orchestrator.resume()

    @router.post("/tasks/stop")
    async def stop_task() -> dict[str, Any]:
        return orchestrator.stop_immediately()

    @router.post("/approvals/{approval_id}/decide")
    async def decide_approval(approval_id: str, request: Request) -> dict[str, Any]:
        body = await request.json()
        try:
            return orchestrator.decide_approval(
                approval_id,
                approve=bool(body.get("approve", False)),
                note=str(body.get("note", "")),
            )
        except KeyError as exc:
            raise HTTPException(status_code=404, detail=str(exc)) from exc

    @router.post("/rollback")
    async def rollback() -> dict[str, Any]:
        return orchestrator.rollback()

    @router.get("/memory")
    async def list_memory(user_id: str = "local-operator", kind: str | None = None, query: str = "") -> dict[str, Any]:
        if query.strip():
            entries = orchestrator.memory.search(
                user_id=user_id, query=query, project_id=orchestrator.project_id
            )
        else:
            entries = orchestrator.memory.list_entries(
                user_id=user_id, project_id=orchestrator.project_id, kind=kind
            )
        return {"entries": entries}

    @router.post("/memory")
    async def add_memory(request: Request) -> dict[str, Any]:
        body = await request.json()
        try:
            entry = orchestrator.memory.remember(
                user_id=str(body.get("user_id", "local-operator")),
                project_id=orchestrator.project_id,
                kind=str(body.get("kind", "note")),
                title=str(body.get("title", "")),
                content=str(body.get("content", "")),
                tags=body.get("tags") or [],
            )
            return {"entry": entry.to_dict()}
        except (ValueError, PermissionError) as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc

    @router.delete("/memory/{entry_id}")
    async def delete_memory(entry_id: str, user_id: str = "local-operator") -> dict[str, Any]:
        return {"removed": orchestrator.memory.delete_entry(user_id=user_id, entry_id=entry_id)}

    @router.delete("/memory")
    async def clear_memory(user_id: str = "local-operator") -> dict[str, Any]:
        return {
            "removed_count": orchestrator.memory.clear_user_memory(
                user_id=user_id, project_id=orchestrator.project_id
            )
        }

    return router
