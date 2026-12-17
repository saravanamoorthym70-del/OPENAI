"""Security checks for the local browser-extension pairing socket."""

from __future__ import annotations

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient
from starlette.websockets import WebSocketDisconnect

from ultron.server import browser_tab_bridge


@pytest.fixture
def client(monkeypatch):
    monkeypatch.setattr(browser_tab_bridge, "_TOKEN", "test-private-token")
    app = FastAPI()
    app.include_router(browser_tab_bridge.router)
    return TestClient(app)


def test_bridge_accepts_private_token_as_subprotocol(client):
    with client.websocket_connect(
        "/v1/browser-tabs/bridge",
        headers={"origin": "chrome-extension://test-extension", "host": "127.0.0.1:8000"},
        subprotocols=["ultron.tabs.v1", "ultron.tabs.key.test-private-token"],
    ) as socket:
        assert socket.accepted_subprotocol == "ultron.tabs.v1"


@pytest.mark.parametrize(
    ("origin", "host", "protocols"),
    [
        ("https://attacker.example", "127.0.0.1:8000", ["ultron.tabs.v1", "ultron.tabs.key.test-private-token"]),
        ("chrome-extension://test-extension", "attacker.example", ["ultron.tabs.v1", "ultron.tabs.key.test-private-token"]),
        ("chrome-extension://test-extension", "127.0.0.1:8000", ["ultron.tabs.v1", "ultron.tabs.key.wrong"]),
        ("chrome-extension://test-extension", "127.0.0.1:8000", ["ultron.tabs.v1"]),
    ],
)
def test_bridge_rejects_invalid_origin_host_or_pairing(client, origin, host, protocols):
    with pytest.raises(WebSocketDisconnect):
        with client.websocket_connect(
            "/v1/browser-tabs/bridge",
            headers={"origin": origin, "host": host},
            subprotocols=protocols,
        ):
            pass


def test_bridge_does_not_accept_query_string_credentials(client):
    with pytest.raises(WebSocketDisconnect):
        with client.websocket_connect(
            "/v1/browser-tabs/bridge?token=test-private-token",
            headers={"origin": "chrome-extension://test-extension", "host": "127.0.0.1:8000"},
        ):
            pass
