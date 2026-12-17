"""Ultron's explicit local mode and pre-output automatic fallback."""

from __future__ import annotations

import httpx
import pytest

pytest.importorskip("respx")
import respx

from ultron.server import ultron_brain


def test_local_chat_streams_from_ollama_without_tool_schemas(monkeypatch):
    monkeypatch.setenv("OLLAMA_HOST", "127.0.0.1:11434")
    monkeypatch.setenv("ULTRON_OLLAMA_MODEL", "qwen3.5:2b")
    request_body = {}
    payload = (
        b'{"message":{"content":"Hello"},"done":false}\n'
        b'{"message":{"content":" there."},"done":true}\n'
    )

    def capture(request):
        request_body.update(__import__("json").loads(request.content))
        return httpx.Response(200, content=payload)

    with respx.mock:
        respx.post("http://127.0.0.1:11434/api/chat").mock(side_effect=capture)
        stream = ultron_brain._ollama_chat_stream(
            [{"role": "user", "content": "hello"}], 350
        )
        chunks = []
        while True:
            try:
                chunks.append(next(stream))
            except StopIteration as done:
                final = done.value
                break

    assert "".join(chunks) == "Hello there."
    assert final["provider"] == "ollama"
    assert final["content"] == "Hello there."
    assert "tools" not in request_body
    assert request_body["think"] is False
    assert request_body["model"] == "qwen3.5:2b"
    assert "no tools" in request_body["messages"][-1]["content"]


def test_auto_mode_falls_back_only_before_cloud_text(monkeypatch):
    def failed_cloud(*_args, **_kwargs):
        raise httpx.ConnectError("cloud offline")
        yield  # pragma: no cover

    def local(*_args, **_kwargs):
        yield "Local answer."
        return {"role": "assistant", "content": "Local answer.", "provider": "ollama"}

    monkeypatch.setattr(ultron_brain, "_cloud_chat_stream", failed_cloud)
    monkeypatch.setattr(ultron_brain, "_ollama_chat_stream", local)
    assert list(ultron_brain._chat_stream([], provider_mode="auto")) == ["Local answer."]


def test_auto_mode_does_not_splice_local_reply_after_partial_cloud(monkeypatch):
    def partial_cloud(*_args, **_kwargs):
        yield "Cloud partial"
        raise httpx.ReadError("connection lost")

    def local(*_args, **_kwargs):
        raise AssertionError("must not fall back after visible text")
        yield  # pragma: no cover

    monkeypatch.setattr(ultron_brain, "_cloud_chat_stream", partial_cloud)
    monkeypatch.setattr(ultron_brain, "_ollama_chat_stream", local)
    stream = ultron_brain._chat_stream([], provider_mode="auto")
    assert next(stream) == "Cloud partial"
    with pytest.raises(httpx.ReadError):
        next(stream)
