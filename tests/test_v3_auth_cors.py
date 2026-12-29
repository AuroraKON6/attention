"""Browser CORS for the public /auth/* surface (no cookies, explicit origins only)."""
import os

import pytest
from fastapi.testclient import TestClient

from lumina import auth_server, relay


@pytest.fixture(autouse=True)
def clean_env(monkeypatch, tmp_path):
    for key in list(os.environ):
        if key.startswith("ATTENTION_"):
            monkeypatch.delenv(key)
    monkeypatch.setenv("ATTENTION_AUTH_DB", str(tmp_path / "auth" / "auth.sqlite3"))
    monkeypatch.setenv("ATTENTION_AUTH_DEV_OTP", "1")
    monkeypatch.setenv("ATTENTION_AUTH_SEED_TEST_ACCOUNTS", "true")
    auth_server._reset_ip_limits()
    relay._window.clear()
    yield
    auth_server.reset_state()


def test_loopback_preflight_and_actual_config_include_cors_headers():
    with TestClient(relay.app) as client:
        pre = client.options("/auth/send-code", headers={
            "Origin": "http://127.0.0.1:8123",
            "Access-Control-Request-Method": "POST",
            "Access-Control-Request-Headers": "authorization, content-type",
            "Access-Control-Request-Private-Network": "true",
        })
        assert pre.status_code == 204
        assert pre.headers["access-control-allow-origin"] == "http://127.0.0.1:8123"
        assert pre.headers["access-control-allow-methods"] == "GET, POST, OPTIONS"
        assert "Authorization" in pre.headers["access-control-allow-headers"]
        assert "Content-Type" in pre.headers["access-control-allow-headers"]
        assert pre.headers["access-control-allow-private-network"] == "true"
        assert pre.headers["vary"] == "Origin"
        assert pre.headers["cache-control"] == "private, no-store"

        res = client.get("/auth/config", headers={"Origin": "http://localhost:5173"})
        assert res.status_code == 200
        assert res.headers["access-control-allow-origin"] == "http://localhost:5173"
        assert res.headers["vary"] == "Origin"
        assert res.headers["cache-control"] == "private, no-store"
        assert res.headers["x-content-type-options"] == "nosniff"


def test_cors_rejects_unknown_origins_and_supports_explicit_allowlist(monkeypatch):
    with TestClient(relay.app) as client:
        denied = client.get("/auth/config", headers={"Origin": "https://evil.example"})
        assert denied.status_code == 200
        assert "access-control-allow-origin" not in denied.headers
        pre = client.options("/auth/send-code", headers={"Origin": "https://evil.example"})
        assert pre.status_code == 405
        assert "access-control-allow-origin" not in pre.headers

        monkeypatch.setenv("ATTENTION_AUTH_CORS_ORIGINS", "https://study.example.org, https://admin.example.org/")
        for origin in ("https://study.example.org", "https://admin.example.org"):
            ok = client.get("/auth/config", headers={"Origin": origin})
            assert ok.status_code == 200
            assert ok.headers["access-control-allow-origin"] == origin
        assert client.get("/arr/../auth/config", headers={"Origin": "https://evil.example"}).status_code in (200, 404)
        health = client.get("/relay/health", headers={"Origin": "http://127.0.0.1:8123"})
        assert health.status_code == 200
        assert "access-control-allow-origin" not in health.headers


def test_cors_preflight_does_not_create_otp_or_require_json_body():
    with TestClient(relay.app) as client:
        before = client.post("/auth/send-code", json={"identifier": "bad", "purpose": "login"})
        assert before.status_code == 400
        pre = client.options("/auth/verify", headers={
            "Origin": "http://[::1]:9000", "Access-Control-Request-Method": "POST",
            "Access-Control-Request-Headers": "content-type",
        })
        assert pre.status_code == 204
        assert pre.headers["access-control-allow-origin"] == "http://[::1]:9000"
        sent = client.post("/auth/send-code", json={"identifier": "admin@attention.app", "purpose": "login"},
                           headers={"Origin": "http://127.0.0.1:9000"})
        assert sent.status_code == 200 and "dev_code" in sent.json()
        assert sent.headers["access-control-allow-origin"] == "http://127.0.0.1:9000"
