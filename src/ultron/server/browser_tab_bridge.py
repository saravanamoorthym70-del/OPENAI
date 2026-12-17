"""Local bridge between Ultron and its explicitly installed browser extension.

The extension reads tab titles locally to match user-provided keep words. It
returns only counts; tab names and URLs are never sent to Ultron or a model.
"""

from __future__ import annotations

import asyncio
import hmac
import os
import queue
import secrets
import threading
from typing import Any

from fastapi import APIRouter, WebSocket, WebSocketDisconnect

router = APIRouter()
_TOKEN = os.environ.get("ULTRON_BROWSER_BRIDGE_TOKEN", "").strip()
_OUTBOUND: queue.Queue[dict[str, Any]] = queue.Queue()
_PENDING: dict[str, queue.Queue[dict[str, Any]]] = {}
_LOCK = threading.Lock()
_CONNECTED = threading.Event()


def close_tabs(keep_titles: list[str], timeout: float = 12.0) -> str:
    """Close tabs in the attached browser window, preserving title matches."""
    if not _TOKEN:
        return "Browser tab control isn't configured. Start Ultron with its tab bridge enabled."
    keep = [str(item).strip()[:80] for item in keep_titles if str(item).strip()]
    if not keep:
        return "Tell me at least one tab title to keep; I won't close every tab."
    if not _CONNECTED.wait(timeout=timeout):
        return "The Ultron Tab Control extension isn't connected in Firefox or Chrome."

    request_id = secrets.token_hex(16)
    response: queue.Queue[dict[str, Any]] = queue.Queue(maxsize=1)
    with _LOCK:
        _PENDING[request_id] = response
    _OUTBOUND.put({"id": request_id, "action": "close_tabs", "keep_titles": keep})
    try:
        result = response.get(timeout=timeout)
    except queue.Empty:
        return "The browser didn't respond in time; no completion was confirmed."
    finally:
        with _LOCK:
            _PENDING.pop(request_id, None)

    status = result.get("status")
    if status == "no_keep_match":
        return "I couldn't find any tabs matching the titles to keep, so I closed nothing."
    if status != "ok":
        return "The browser couldn't close those tabs; nothing was confirmed closed."
    closed = max(0, int(result.get("closed", 0)))
    preserved = max(0, int(result.get("preserved", 0)))
    return f"Closed {closed} tab{'s' if closed != 1 else ''}; kept {preserved} matching tab{'s' if preserved != 1 else ''}."


@router.websocket("/v1/browser-tabs/bridge")
async def browser_tabs_bridge(websocket: WebSocket) -> None:
    """Authenticated local WebSocket used only by the installed extension."""
    origin = websocket.headers.get("origin", "")
    host = (websocket.headers.get("host") or "").lower()
    host_name = host[host.find("]") + 1 :] if host.startswith("[") else host.split(":", 1)[0]
    protocols = websocket.scope.get("subprotocols", [])
    marker = "ultron.tabs.v1"
    credentials = [
        item.removeprefix("ultron.tabs.key.")
        for item in protocols
        if isinstance(item, str) and item.startswith("ultron.tabs.key.")
    ]
    extension_origin = origin.startswith(("chrome-extension://", "moz-extension://"))
    local_host = host_name in {"127.0.0.1", "localhost", "::1"}
    if (
        not _TOKEN
        or not extension_origin
        or not local_host
        or protocols.count(marker) != 1
        or len(credentials) != 1
        or not hmac.compare_digest(credentials[0], _TOKEN)
    ):
        await websocket.close(code=1008)
        return

    await websocket.accept(subprotocol=marker)
    _CONNECTED.set()

    async def send_commands() -> None:
        while True:
            try:
                command = _OUTBOUND.get_nowait()
            except queue.Empty:
                await asyncio.sleep(0.1)
                if not _OUTBOUND.empty():
                    continue
                # Keep Chromium's MV3 service worker alive while the extension
                # is paired and waiting for a voice command.
                await asyncio.sleep(19.9)
                await websocket.send_json({"action": "heartbeat"})
                continue
            await websocket.send_json(command)

    sender = asyncio.create_task(send_commands())
    try:
        while True:
            message = await websocket.receive_json()
            if not isinstance(message, dict) or message.get("type") != "result":
                continue
            request_id = str(message.get("id", ""))
            with _LOCK:
                waiting = _PENDING.get(request_id)
            if waiting is not None:
                waiting.put(
                    {
                        "status": str(message.get("status", "error")),
                        "closed": message.get("closed", 0),
                        "preserved": message.get("preserved", 0),
                    }
                )
    except WebSocketDisconnect:
        pass
    finally:
        sender.cancel()
        _CONNECTED.clear()
