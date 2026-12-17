"""The provider status endpoint exposes health, never provider credentials."""

from __future__ import annotations

from pathlib import Path

import pytest

pytest.importorskip("fastapi")
pytest.importorskip("respx")

import httpx  # noqa: E402
import respx  # noqa: E402
from fastapi import FastAPI  # noqa: E402
from fastapi.testclient import TestClient  # noqa: E402

from ultron.server import ultron_brain  # noqa: E402


def _client() -> TestClient:
    app = FastAPI()
    app.include_router(ultron_brain.ultron_router)
    return TestClient(app, base_url="http://127.0.0.1")


def test_model_readiness_requires_the_exact_tag(monkeypatch):
    monkeypatch.setenv("ULTRON_OLLAMA_MODEL", "qwen3.5:2b")
    assert ultron_brain._ollama_model_is_installed(["qwen3.5:2b"])
    assert not ultron_brain._ollama_model_is_installed(["qwen3.5:4b"])


def test_untagged_configured_model_matches_only_latest(monkeypatch):
    monkeypatch.setenv("ULTRON_OLLAMA_MODEL", "qwen3.5")
    assert ultron_brain._ollama_model_is_installed(["qwen3.5:latest"])
    assert not ultron_brain._ollama_model_is_installed(["qwen3.5:2b"])


def test_desktop_overlay_fails_closed_and_legacy_state_can_be_cleared(tmp_path, monkeypatch):
    state = tmp_path / "guidance.json"
    state.write_text('{"visible":true}', encoding="utf-8")
    monkeypatch.setattr(ultron_brain, "_guidance_path", lambda: state)
    client = _client()

    rejected = client.post(
        "/v1/ultron/guidance",
        json={"visible": True, "text": "Do not show this on the desktop"},
    )
    assert rejected.status_code == 501
    assert "cannot be guaranteed" in rejected.json()["detail"]
    assert state.exists()

    cleared = client.post("/v1/ultron/guidance", json={"visible": False})
    assert cleared.status_code == 200
    assert cleared.json() == {"visible": False}
    assert not state.exists()


def test_sentinel_uses_local_graphics_and_model_assets():
    sentinel = Path(__file__).parents[2] / "frontend/public/sentinel"
    html = (sentinel / "index.html").read_text(encoding="utf-8")
    assert '"three": "./vendor/build/three.module.js"' in html
    assert '"three/addons/": "./vendor/examples/jsm/"' in html
    assert "url: './vendor/models/LeePerrySmith.glb'" in html
    assert "https://cdn.jsdelivr.net" not in html
    assert (sentinel / "vendor/build/three.module.js").is_file()
    assert (sentinel / "vendor/models/LeePerrySmith.glb").is_file()


@respx.mock
def test_provider_status_reports_gateway_and_local_models_without_keys():
    respx.get("http://127.0.0.1:20128/api/health").mock(
        return_value=httpx.Response(200, json={"status": "ok", "secret": "must not be returned"})
    )
    respx.get("http://127.0.0.1:11434/api/tags").mock(
        return_value=httpx.Response(200, json={"models": [{"name": "qwen-local:latest"}]})
    )
    response = _client().get("/v1/ultron/provider-status")
    assert response.status_code == 200
    assert response.json() == {
        "cloud": {"name": "OmniRoute", "model": "ultron-free", "available": True},
        "local": {
            "name": "Ollama",
            "available": True,
            "models": ["qwen-local:latest"],
            "configured_model": "qwen3.5:2b",
            "model_ready": False,
        },
    }


@respx.mock
def test_provider_status_reports_unavailable_when_services_do_not_respond():
    respx.get("http://127.0.0.1:20128/api/health").mock(side_effect=httpx.ConnectError("offline"))
    respx.get("http://127.0.0.1:11434/api/tags").mock(side_effect=httpx.ConnectError("offline"))
    response = _client().get("/v1/ultron/provider-status")
    assert response.status_code == 200
    assert response.json()["cloud"]["available"] is False
    assert response.json()["local"] == {
        "name": "Ollama",
        "available": False,
        "models": [],
        "configured_model": "qwen3.5:2b",
        "model_ready": False,
    }
