"""Status frames for the HUD orb: thinking effort and tool use in the reply stream."""

from __future__ import annotations

import json

import pytest

pytest.importorskip("fastapi")

from fastapi import FastAPI  # noqa: E402
from fastapi.testclient import TestClient  # noqa: E402

from ultron.server import assistant_tools, ultron_brain  # noqa: E402


def _script(rounds: int):
    """A fake model that calls one tool for `rounds` rounds, then answers."""
    state = {"n": 0}

    def chat_stream(_convo, **_kwargs):
        state["n"] += 1
        if state["n"] <= rounds:
            call = {
                "id": f"c{state['n']}",
                "function": {"name": "open_app", "arguments": '{"name": "calc"}'},
            }
            return {"content": "", "tool_calls": [call]}
            yield  # pragma: no cover - makes this a generator
        yield "Done, "
        yield "sir."
        return {"content": "Done, sir."}

    return chat_stream


@pytest.fixture
def brain(monkeypatch):
    monkeypatch.setattr(ultron_brain, "_instant", lambda conv, said: None)
    monkeypatch.setattr(ultron_brain, "_prefetch", lambda conv, said: None)
    monkeypatch.setattr(
        ultron_brain, "_run_tool", lambda conv, name, args, said="": "ok"
    )
    monkeypatch.setattr(assistant_tools, "memory_facts", lambda: [])
    ultron_brain._DRAFTS.clear()
    ultron_brain._FINAL.clear()
    return ultron_brain


MSGS = [{"role": "user", "content": "open the calculator"}]


@pytest.mark.parametrize(
    ("rounds", "levels"),
    [(0, ["easy"]), (1, ["easy", "normal"]), (3, ["easy", "normal", "normal", "hard"])],
)
def test_effort_grows_with_tool_rounds(brain, monkeypatch, rounds, levels):
    monkeypatch.setattr(brain, "_chat_stream", _script(rounds))
    items = list(brain.reply_events("t", MSGS))
    efforts = [
        i["level"] for i in items if isinstance(i, dict) and i["type"] == "effort"
    ]
    assert efforts == levels
    tools = [
        (i["name"], i["phase"])
        for i in items
        if isinstance(i, dict) and i["type"] == "tool"
    ]
    assert tools == [("open_app", "start"), ("open_app", "end")] * rounds
    assert "".join(i for i in items if isinstance(i, str)).strip() == "Done, sir."


def test_reply_stream_is_text_only(brain, monkeypatch):
    monkeypatch.setattr(brain, "_chat_stream", _script(2))
    parts = list(brain.reply_stream("t", MSGS))
    assert all(isinstance(p, str) for p in parts)
    assert "".join(parts).strip() == "Done, sir."


def test_interruption_cancels_generation_and_releases_pending_action(brain, monkeypatch):
    monkeypatch.setattr(brain, "_chat_stream", _script(0))
    stream = iter(brain.reply_events("interrupt-test", [{"role": "user", "content": "tell me something"}]))
    assert next(stream) == {"type": "effort", "level": "easy", "round": 0}
    brain._DRAFTS["interrupt-test"] = {"kind": "pc", "say": "Confirm?", "action": "desktop_click", "args": {}}
    brain._interrupt_reply("interrupt-test", cancel_pending=True)
    assert list(stream) == ["Stopped. You have control."]
    assert "interrupt-test" not in brain._DRAFTS


def test_new_turn_supersedes_old_turn(brain, monkeypatch):
    monkeypatch.setattr(brain, "_chat_stream", _script(0))
    older = iter(brain.reply_events("supersede-test", [{"role": "user", "content": "first turn"}]))
    assert next(older) == {"type": "effort", "level": "easy", "round": 0}
    newer = iter(brain.reply_events("supersede-test", [{"role": "user", "content": "second turn"}]))
    assert next(newer) == {"type": "effort", "level": "easy", "round": 0}
    assert list(older) == ["Stopped. You have control."]


def test_interrupt_http_route_cancels_exact_conversation(brain):
    client = _client()
    response = client.post(
        "/v1/ultron/interrupt",
        json={"conversation_id": "http-interrupt-test", "cancel_pending": True},
    )
    assert response.status_code == 200
    assert isinstance(response.json()["generation"], int)


def _client() -> TestClient:
    app = FastAPI()
    app.include_router(ultron_brain.ultron_router)
    return TestClient(app, base_url="http://127.0.0.1")


def test_route_sends_frames_only_when_asked(brain, monkeypatch):
    monkeypatch.setattr(brain, "_chat_stream", _script(1))
    client = _client()
    plain = client.post("/v1/ultron/reply/stream", json={"messages": MSGS})
    assert plain.status_code == 200
    assert brain.EVENT_MARK not in plain.text
    assert plain.text.strip() == "Done, sir."

    monkeypatch.setattr(brain, "_chat_stream", _script(1))
    rich = client.post(
        "/v1/ultron/reply/stream", json={"messages": MSGS, "events": True}
    )
    text, frames = _split(rich.text, brain.EVENT_MARK)
    assert {"type": "tool", "name": "open_app", "phase": "start"} in frames
    assert {"type": "effort", "level": "normal", "round": 1} in frames
    assert text.strip() == "Done, sir."


def _split(body: str, mark: str) -> tuple[str, list[dict]]:
    """Separate answer text from status frames (mark + one JSON line)."""
    head, *rest = body.split(mark)
    text, frames = [head], []
    for chunk in rest:
        line, _, tail = chunk.partition("\n")
        frames.append(json.loads(line))
        text.append(tail)
    return "".join(text), frames
