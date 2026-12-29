"""v1.3.0 relay admission counts, health metrics and symmetric release."""
from __future__ import annotations

import asyncio
import json
import os
import secrets
import threading

from fastapi.testclient import TestClient
import httpx
import pytest

from lumina import auth_server, relay, relay_runtime

CHAT = "/relay/compatible-mode/v1/chat/completions"
CAPS = "/relay/capabilities"
HEALTH = "/relay/health"
MODEL = "qwen3.8-flash"
TOKEN, KEY, SPEECH_KEY = (secrets.token_urlsafe(28) for _ in range(3))
AUTH = {"Authorization": "Bearer " + TOKEN}


@pytest.fixture
def env(monkeypatch):
    for name in list(os.environ):
        if name.startswith(("ATTENTION_", "BAILIAN_", "DASHSCOPE_", "OPENAI_")):
            monkeypatch.delenv(name)
    monkeypatch.setenv("ATTENTION_RELAY_TOKEN", TOKEN)
    monkeypatch.setenv("DASHSCOPE_API_KEY", KEY)
    monkeypatch.setenv("DASHSCOPE_BASE_URL", "https://token-plan.gateway.invalid/compatible-mode/v1")
    monkeypatch.setenv("BAILIAN_TTS_API_KEY", SPEECH_KEY)
    monkeypatch.setenv("BAILIAN_EMBEDDING_MODEL", "embed")
    relay_runtime.reset()
    relay._window.clear()
    yield
    relay_runtime.reset()


@pytest.fixture
def client(env):
    with TestClient(relay.app) as api:
        yield api


def _body(response):
    return response.json()


def test_health_fields_defaults_latency_percentiles_and_no_slot(client):
    body = client.get(HEALTH).json()
    assert body == {
        "ok": True, "service": "attention-relay", "configured": True, "provider": "bailian",
        "active": 0, "rejected": {"concurrency": 0, "rate": 0},
        "upstream_latency_ms": {"p50": None, "p95": None, "samples": 0},
        "limits": {"concurrent": 8, "rate_per_minute": 120},
    }
    relay_runtime.reset()
    client.get(CAPS, headers={"Authorization": "Bearer wrong"})
    assert client.get(HEALTH).json()["rejected"] == {"concurrency": 0, "rate": 0}
    for value in (0.1, 0.2, 0.3, 0.4):
        relay_runtime.record_latency(value)
    metrics = client.get(HEALTH).json()["upstream_latency_ms"]
    assert metrics == {"p50": 200.0, "p95": 400.0, "samples": 4}
    relay_runtime.reset()
    for index in range(300):
        relay_runtime.record_latency(index / 1000)
    rolling = client.get(HEALTH).json()["upstream_latency_ms"]
    assert rolling == {"p50": 171.0, "p95": 287.0, "samples": 256}


def test_capabilities_reuses_health_snapshot_without_secrets(client):
    relay_runtime.record_latency(0.25)
    caps = client.get(CAPS, headers=AUTH)
    assert caps.status_code == 200
    payload = caps.json()
    health_keys = {"ok", "service", "configured", "provider", "active", "rejected",
                   "upstream_latency_ms", "limits"}
    assert health_keys <= set(payload)
    fresh = client.get(HEALTH).json()
    for key in ("rejected", "upstream_latency_ms", "limits"):
        assert payload[key] == fresh[key]
    assert payload["upstream_latency_ms"] == {"p50": 250.0, "p95": 250.0, "samples": 1}
    for secret in (TOKEN, KEY, SPEECH_KEY):
        assert secret not in caps.text


def test_upstream_request_records_latency_and_releases_slot(client, monkeypatch):
    queue = []

    def upstream(request):
        assert request.headers["authorization"] == "Bearer " + KEY
        return queue.pop(0)

    real_client = httpx.AsyncClient
    monkeypatch.setattr(relay, "_client",
                        lambda: real_client(transport=httpx.MockTransport(upstream)))
    queue.append(httpx.Response(200, json={"choices": [{"message": {"content": "ok"}}]}))
    response = client.post(CHAT, headers=AUTH, json={
        "model": MODEL, "messages": [{"role": "user", "content": "问"}]})
    assert response.status_code == 200, response.text
    health = client.get(HEALTH).json()
    assert health["active"] == 0 and health["upstream_latency_ms"]["samples"] == 1
    assert health["upstream_latency_ms"]["p50"] is not None
    assert health["upstream_latency_ms"]["p50"] == health["upstream_latency_ms"]["p95"]


def test_rate_limit_per_token_window_and_health_counts(client, monkeypatch):
    now = [1000.0]
    monkeypatch.setattr(relay, "RATE", 2)
    monkeypatch.setattr(relay, "CONCURRENT", 8)
    monkeypatch.setattr(relay, "monotonic", lambda: now[0])
    assert client.get(CAPS, headers=AUTH).status_code == 200
    assert client.get(CAPS, headers=AUTH).status_code == 200
    limited = client.get(CAPS, headers=AUTH)
    assert limited.status_code == 429 and _body(limited) == {"detail": "rate_limited"}
    assert limited.headers["retry-after"] == "60"
    body = client.get(HEALTH).json()
    assert body["active"] == 0 and body["rejected"] == {"concurrency": 0, "rate": 1}
    assert body["limits"] == {"concurrent": 8, "rate_per_minute": 2}
    now[0] += 60
    assert client.get(CAPS, headers=AUTH).status_code == 200
    assert client.get(HEALTH).json()["rejected"] == {"concurrency": 0, "rate": 1}

    # Per-token windows are independent for distinct authenticated tokens.
    relay_runtime.reset()
    monkeypatch.setattr(relay, "RATE", 1)
    monkeypatch.setattr(relay, "monotonic", lambda: 5000.0)
    users = {"tok-a": "u-a", "tok-b": "u-b"}
    monkeypatch.setattr(auth_server, "verify_bearer", lambda token: {
        "user_id": users[token], "plan": "pro", "plan_until": None, "ai_unlimited": False}
        if token in users else None)
    assert client.get(CAPS, headers={"Authorization": "Bearer tok-a"}).status_code == 200
    assert client.get(CAPS, headers={"Authorization": "Bearer tok-a"}).status_code == 429
    assert client.get(CAPS, headers={"Authorization": "Bearer tok-b"}).status_code == 200


def test_concurrency_limit_release_and_unlimited_enforcement(client, monkeypatch):
    monkeypatch.setattr(relay, "RATE", 10)
    monkeypatch.setattr(relay, "CONCURRENT", 1)
    relay_runtime.reset()
    route = next(route for route in relay.app.routes if getattr(route, "path", None) == CAPS)
    started, release = threading.Event(), threading.Event()
    original = route.dependant.call

    def slow():
        started.set()
        release.wait(5)
        return original()

    monkeypatch.setattr(route.dependant, "call", slow)

    async def call_caps():
        sent = []

        async def receive():
            return {"type": "http.request", "body": b"", "more_body": False}

        async def send(message):
            sent.append(message)

        scope = {"type": "http", "asgi": {"version": "3.0", "spec_version": "2.4"}, "http_version": "1.1",
                 "method": "GET", "scheme": "http", "path": CAPS, "raw_path": CAPS.encode(),
                 "query_string": b"", "root_path": "",
                 "headers": [(b"authorization", ("Bearer " + TOKEN).encode()), (b"host", b"testserver")],
                 "client": ("127.0.0.1", 1234), "server": ("testserver", 80)}
        await relay.app(scope, receive, send)
        start = next(message for message in sent if message["type"] == "http.response.start")
        headers = {key.decode().lower(): value.decode() for key, value in start["headers"]}
        body = b"".join(message.get("body", b"") for message in sent if message["type"] == "http.response.body")
        return start["status"], headers, body

    async def scenario():
        first = asyncio.create_task(call_caps())
        try:
            for _ in range(80):
                if started.is_set():
                    break
                await asyncio.sleep(0.025)
            assert started.is_set()
            status, headers, body = await call_caps()
            assert status == 429 and json.loads(body) == {"detail": "concurrency_limit"}
            assert headers["retry-after"] == "1"
            snapshot = relay_runtime.snapshot(10, 1)
            assert snapshot["active"] == 1 and snapshot["rejected"] == {"concurrency": 1, "rate": 0}
        finally:
            release.set()
        status, _headers, _body = await first
        assert status == 200
        assert relay_runtime.snapshot(10, 1)["active"] == 0

    asyncio.run(scenario())
    monkeypatch.setattr(route.dependant, "call", original)

    # ai_unlimited still pays resource limits, for both concurrency and rate.
    monkeypatch.setattr(auth_server, "verify_bearer", lambda token: {
        "user_id": "vip", "plan": "free", "plan_until": None, "ai_unlimited": True}
        if token == "vip-token" else None)
    relay_runtime.reset()
    monkeypatch.setattr(relay, "CONCURRENT", 0)
    blocked = client.get(CAPS, headers={"Authorization": "Bearer vip-token"})
    assert blocked.status_code == 429 and blocked.json() == {"detail": "concurrency_limit"}
    assert blocked.headers["retry-after"] == "1"
    relay_runtime.reset()
    monkeypatch.setattr(relay, "CONCURRENT", 8)
    monkeypatch.setattr(relay, "RATE", 0)
    blocked = client.get(CAPS, headers={"Authorization": "Bearer vip-token"})
    assert blocked.status_code == 429 and blocked.json() == {"detail": "rate_limited"}
    assert blocked.headers["retry-after"] == "60"
    assert relay_runtime.snapshot(0, 8)["rejected"] == {"concurrency": 0, "rate": 1}
    assert relay_runtime.snapshot(0, 8)["active"] == 0


def test_error_paths_release_slots_and_health_ignores_slots(client, monkeypatch):
    monkeypatch.setattr(relay, "RATE", 120)
    monkeypatch.setattr(relay, "CONCURRENT", 8)
    relay_runtime.reset()
    invalid = client.post(CHAT, headers=AUTH, json={"model": "wrong", "messages": []})
    assert invalid.status_code == 422
    assert relay_runtime.snapshot(120, 8)["active"] == 0
    monkeypatch.setattr(relay, "CONCURRENT", 0)
    assert client.get(HEALTH).status_code == 200
    assert client.get(HEALTH).json()["limits"]["concurrent"] == 0
