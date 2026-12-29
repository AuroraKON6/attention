import json
import sqlite3
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import pytest
from fastapi.testclient import TestClient

from lumina import agent_auth, agent_runtime
from lumina.app import create_app


class Center:
    def __init__(self):
        self.me_hits = 0
        self.cap_hits = 0
        self.chat_calls = []
        self.accounts = {}
        self.chat_status = 200
        self.on_chat = None
        center = self

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *args):
                pass

            def _send(self, status, payload):
                body = json.dumps(payload).encode()
                self.send_response(status)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

            def do_GET(self):
                auth = self.headers.get("Authorization", "")
                token = auth[7:] if auth.startswith("Bearer ") else ""
                if self.path == "/auth/me":
                    center.me_hits += 1
                    user = center.accounts.get(token)
                    if user is None:
                        return self._send(401, {"detail": "unauthorized"})
                    return self._send(200, {"user": user})
                if self.path == "/relay/capabilities":
                    center.cap_hits += 1
                    if token not in center.accounts:
                        return self._send(401, {"detail": "unauthorized"})
                    return self._send(200, {"chat_models": [{"id": "qwen-test"}]})
                self._send(404, {"detail": "not_found"})

            def do_POST(self):
                length = int(self.headers.get("Content-Length", "0"))
                raw = self.rfile.read(length)
                if self.path != "/relay/compatible-mode/v1/chat/completions":
                    return self._send(404, {"detail": "not_found"})
                body = json.loads(raw or b"{}")
                auth = self.headers.get("Authorization", "")
                center.chat_calls.append({"auth": auth, "body": body})
                if center.on_chat:
                    center.on_chat(body)
                if center.chat_status != 200:
                    detail = "rate_limited" if center.chat_status == 429 else "upstream_failed"
                    return self._send(center.chat_status, {"detail": detail})
                if body.get("stream"):
                    self.send_response(200)
                    self.send_header("Content-Type", "text/event-stream")
                    self.end_headers()
                    frame = {"choices": [{"delta": {"content": "ok"}, "finish_reason": "stop"}]}
                    self.wfile.write(("data: " + json.dumps(frame) + "\n\ndata: [DONE]\n\n").encode())
                    return
                return self._send(200, {"choices": [{"finish_reason": "stop",
                                                      "message": {"content": "ok"}}],
                                         "usage": {"prompt_tokens": 1, "completion_tokens": 1}})

        self.server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.port = self.server.server_address[1]
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()

    @property
    def origin(self):
        return f"http://127.0.0.1:{self.port}"

    def close(self):
        self.server.shutdown()
        self.server.server_close()


@pytest.fixture
def env(tmp_path, monkeypatch, clock):
    center = Center()
    secret = "s" * 64
    monkeypatch.setenv("LUMINA_DB", str(tmp_path / "lumina.sqlite3"))
    monkeypatch.setenv("LUMINA_JWT_SECRET", secret)
    monkeypatch.setenv("ATTENTION_AGENT_CONTROL_SECRET", secret)
    monkeypatch.setenv("ATTENTION_AGENT_UPSTREAM_URL", center.origin)
    monkeypatch.setenv("ATTENTION_AGENT_UPSTREAM_TOKEN", "center-free")
    for name in ("ATTENTION_RELAY_TOKEN", "ATTENTION_RELAY_URL", "DASHSCOPE_API_KEY", "OPENAI_API_KEY"):
        monkeypatch.delenv(name, raising=False)
    monkeypatch.delenv("ATTENTION_AUTH_DB", raising=False)
    monkeypatch.delenv("ATTENTION_AUTH_SECRET", raising=False)
    try:
        with TestClient(create_app()) as client:
            yield {"client": client, "center": center, "secret": secret, "dbpath": str(tmp_path / "lumina.sqlite3")}
    finally:
        center.close()


def _make_run(uid):
    return agent_runtime.create_run(uid, roots=[], upload_ids=[], web_search=False)


def _messages(client, run, token=None, body=None):
    return client.post(f"/v3/agent/runs/{run.run_id}/anthropic/v1/messages",
                       headers={"Authorization": "Bearer " + (token or run.token)},
                       json=body or {"model": "sonnet", "max_tokens": 64, "stream": False,
                                     "messages": [{"role": "user", "content": "你好"}]})


def _used(dbpath, uid):
    conn = sqlite3.connect(dbpath)
    try:
        row = conn.execute("SELECT ai_used FROM users WHERE id=?", (uid,)).fetchone()
        return None if row is None else row[0]
    finally:
        conn.close()


def test_entitlement_matrix_and_single_charge(env, monkeypatch):
    client, center = env["client"], env["center"]
    cases = [
        ("u_free", "center-free", {"user_id": "u_free", "plan": "free"},
         {"user_id": "u_free", "plan": "free"}, 402, 0, 0),
        ("u_pro", "center-pro", {"user_id": "u_pro", "plan": "pro", "plan_until": "2030-01-01T00:00:00Z"},
         {"user_id": "u_pro", "plan": "pro", "plan_until": "2030-01-01T00:00:00Z"}, 200, 1, 1),
        ("u_expired", "center-expired", {"user_id": "u_expired", "plan": "pro", "plan_until": "2020-01-01T00:00:00Z"},
         {"user_id": "u_expired", "plan": "pro", "plan_until": "2020-01-01T00:00:00Z"}, 402, 0, 0),
        ("u_unlimited", "center-unlimited", {"user_id": "u_unlimited", "plan": "free", "ai_unlimited": True},
         {"user_id": "u_unlimited", "plan": "free", "ai_unlimited": True}, 200, 0, 1),
        ("u_revoked", "center-revoked", None,
         {"user_id": "u_revoked", "plan": "pro"}, 401, 0, 0),
    ]
    for uid, token, me_user, stored_user, expected, expected_used, expected_calls in cases:
        if me_user is not None:
            center.accounts[token] = me_user
        monkeypatch.setenv("ATTENTION_AGENT_UPSTREAM_TOKEN", token)
        run = _make_run(uid)
        before_me, before_chat = center.me_hits, len(center.chat_calls)
        res = _messages(client, run)
        assert res.status_code == expected, (uid, res.status_code, res.text)
        assert center.me_hits - before_me == 1, uid
        assert len(center.chat_calls) - before_chat == expected_calls, uid
        assert (_used(env["dbpath"], uid) or 0) == expected_used, uid
        if expected == 402:
            assert res.json()["error"]["type"] == "permission_error"
        if expected_calls:
            assert center.chat_calls[-1]["auth"] == "Bearer " + token
            assert center.chat_calls[-1]["body"]["model"] == "qwen-test"


def test_static_relay_token_is_never_used_or_injected(env, monkeypatch):
    client, center = env["client"], env["center"]
    monkeypatch.setenv("ATTENTION_RELAY_TOKEN", "static-relay-token-abcdefghijklmnop")
    monkeypatch.delenv("ATTENTION_AGENT_UPSTREAM_TOKEN", raising=False)
    monkeypatch.setenv("ATTENTION_AGENT_UPSTREAM_URL", center.origin)
    run = _make_run("u_static")
    res = _messages(client, run)
    assert res.status_code == 503
    assert res.json()["error"]["message"] == "agent_unconfigured"
    assert center.chat_calls == []
    import os

    from lumina import agent_runtime as runtime
    environ = runtime.build_env(run, "http://127.0.0.1:1234", "/bin/echo")
    assert "static-relay-token" not in json.dumps(environ)
    for key in environ:
        assert "RELAY" not in key.upper()
    assert environ["ANTHROPIC_AUTH_TOKEN"] == run.token
    assert environ["ANTHROPIC_BASE_URL"].endswith(f"/v3/agent/runs/{run.run_id}/anthropic")
    assert "ATTENTION_AGENT_UPSTREAM_TOKEN" not in environ
    assert os.getenv("ATTENTION_RELAY_TOKEN") not in json.dumps(environ)


def test_reserve_commits_before_upstream_and_continuation_charges_each_call(env, monkeypatch):
    client, center = env["client"], env["center"]
    uid = "u_pro"
    center.accounts["center-pro"] = {"user_id": uid, "plan": "pro", "plan_until": "2030-01-01T00:00:00Z"}
    monkeypatch.setenv("ATTENTION_AGENT_UPSTREAM_TOKEN", "center-pro")
    seen = []
    center.on_chat = lambda body: seen.append(_used(env["dbpath"], uid))
    run = _make_run(uid)
    body1 = {"model": "sonnet", "max_tokens": 64, "stream": False,
             "messages": [{"role": "user", "content": "第一轮"}]}
    res1 = _messages(client, run, body=body1)
    assert res1.status_code == 200 and seen[-1] == 1
    body2 = {"model": "sonnet", "max_tokens": 64, "stream": False,
             "messages": [
                 {"role": "user", "content": "第一轮"},
                 {"role": "assistant", "content": [{"type": "tool_use", "id": "t1", "name": "Read",
                                                    "input": {"file_path": "folder1/a.md"}}]},
                 {"role": "user", "content": [{"type": "tool_result", "tool_use_id": "t1", "content": "内容"}]},
             ]}
    res2 = _messages(client, run, body=body2)
    assert res2.status_code == 200 and seen[-1] == 2
    assert center.me_hits == 2 and len(center.chat_calls) == 2
    assert _used(env["dbpath"], uid) == 2
    # Upstream mapping preserves tool history and id.
    sent = center.chat_calls[-1]["body"]["messages"]
    assert sent[-2]["tool_calls"][0]["id"] == "t1"
    assert sent[-1] == {"role": "tool", "tool_call_id": "t1", "content": "内容"}


def test_429_and_upstream_errors_do_not_retry(env, monkeypatch):
    client, center = env["client"], env["center"]
    uid = "u_pro"
    center.accounts["center-pro"] = {"user_id": uid, "plan": "pro", "plan_until": "2030-01-01T00:00:00Z"}
    monkeypatch.setenv("ATTENTION_AGENT_UPSTREAM_TOKEN", "center-pro")
    center.chat_status = 429
    run = _make_run(uid)
    res = _messages(client, run)
    assert res.status_code == 429
    assert res.json()["error"]["type"] == "rate_limit_error"
    assert len(center.chat_calls) == 1
    assert _used(env["dbpath"], uid) == 1
    center.chat_status = 502
    res = _messages(client, run)
    assert res.status_code == 502 and len(center.chat_calls) == 2


def test_scope_isolation_and_run_token_binding(env, monkeypatch):
    client, center = env["client"], env["center"]
    uid = "u_scope"
    center.accounts["center-pro"] = {"user_id": uid, "plan": "pro", "plan_until": "2030-01-01T00:00:00Z"}
    monkeypatch.setenv("ATTENTION_AGENT_UPSTREAM_TOKEN", "center-pro")
    run = _make_run(uid)
    other = _make_run(uid)
    control = agent_auth.sign_control_token(uid)
    assert agent_auth.verify_control(control) == uid
    assert agent_auth.verify_control(run.token) is None
    assert agent_auth.verify_run_token(control, run) is None
    assert agent_auth.verify_run_token(run.token, other) is None
    assert agent_auth.verify_run_token(run.token, run) is not None
    assert agent_auth.sign_control_token(uid, ttl=-1) and agent_auth.verify_control(
        agent_auth.sign_control_token(uid, ttl=-1)) is None
    run.expires = 0
    assert agent_auth.verify_run_token(run.token, run) is None
    run.expires = agent_auth.time.time() + 600
    # Run tokens cannot register directory grants (scope mismatch).
    ok_res = client.post("/v3/agent/grants", headers={"Authorization": "Bearer " + control},
                         json={"path": "/tmp"})
    # /tmp resolves but may be rejected only by platform rules; either way not 401.
    assert ok_res.status_code in (200, 422)
    bad = client.post("/v3/agent/grants", headers={"Authorization": "Bearer " + run.token},
                      json={"path": "/tmp"})
    assert bad.status_code == 401
    # Control tokens cannot call the model endpoint.
    res = _messages(client, run, token=control)
    assert res.status_code == 401
    # Inactive run tokens are rejected.
    run.active = False
    assert _messages(client, run).status_code == 401
    run.active = True
    # Missing or malformed Authorization fails.
    res = client.post(f"/v3/agent/runs/{run.run_id}/anthropic/v1/messages", json={})
    assert res.status_code == 401


def test_live_unlimited_requires_fresh_auth_and_ignores_cached_env(env, monkeypatch):
    client, center = env["client"], env["center"]
    uid = "u_env_unlimited"
    center.accounts["center-free"] = {"user_id": uid, "plan": "free", "ai_unlimited": False}
    monkeypatch.setenv("ATTENTION_AGENT_UPSTREAM_TOKEN", "center-free")
    monkeypatch.setenv("LUMINA_AUTH_USER_ID", uid)
    monkeypatch.setenv("LUMINA_AI_UNLIMITED", "1")
    run = _make_run(uid)
    res = _messages(client, run)
    assert res.status_code == 402
    assert not _used(env["dbpath"], uid)
    assert center.chat_calls == []
    # Mismatched account identity from the centre is rejected.
    center.accounts["center-other"] = {"user_id": "someone_else", "plan": "pro",
                                       "ai_unlimited": True}
    monkeypatch.setenv("ATTENTION_AGENT_UPSTREAM_TOKEN", "center-other")
    res = _messages(client, _make_run(uid))
    assert res.status_code == 401


def test_token_claims_and_window_are_strict(env):
    secret = env["secret"]
    import time

    from lumina.tokens import sign_hs256, verify_scoped
    now = time.time()
    good = sign_hs256({"sub": "u1", "scope": "agent_run", "run_id": "r", "exp": now + 60}, secret)
    assert verify_scoped(good, secret, "agent_run")["sub"] == "u1"
    assert verify_scoped(good, secret, "agent_control") is None
    expired = sign_hs256({"sub": "u1", "scope": "agent_run", "exp": now - 1}, secret)
    assert verify_scoped(expired, secret, "agent_run") is None
    future = sign_hs256({"sub": "u1", "scope": "agent_run", "nbf": now + 60, "exp": now + 120}, secret)
    assert verify_scoped(future, secret, "agent_run") is None
    tampered = good[:-2] + ("aa" if not good.endswith("aa") else "bb")
    assert verify_scoped(tampered, secret, "agent_run") is None
    assert verify_scoped(good, secret + "x", "agent_run") is None
    assert verify_scoped("not.a.jwt", secret, "agent_run") is None

def test_scoped_agent_tokens_cannot_access_business_routes(env, monkeypatch):
    client, center = env["client"], env["center"]
    uid = "u_scope_biz"
    center.accounts["center-pro"] = {"user_id": uid, "plan": "pro", "plan_until": "2030-01-01T00:00:00Z"}
    monkeypatch.setenv("ATTENTION_AGENT_UPSTREAM_TOKEN", "center-pro")
    run = _make_run(uid)
    control = agent_auth.sign_control_token(uid)
    import time
    from lumina.tokens import sign_hs256
    user = sign_hs256({"sub": uid, "exp": time.time() + 600}, env["secret"])
    assert client.get("/me", headers={"Authorization": "Bearer " + user}).status_code == 200
    for token in (run.token, control):
        headers = {"Authorization": "Bearer " + token}
        assert client.get("/me", headers=headers).status_code == 401
        assert client.get("/v3/documents", headers=headers).status_code == 401
        assert client.post("/v3/documents", headers=headers,
                           json={"kind": "note", "title": "被拒绝", "markdown": ""}).status_code == 401
        assert client.post("/v3/agent/ask/stream", headers=headers,
                           json={"question": "q", "source": "library"}).status_code == 401
        assert client.post("/v3/agent/uploads", headers=headers,
                           files={"file": ("a.txt", b"hello", "text/plain")}).status_code == 401
        assert client.post(f"/v3/agent/runs/{run.run_id}/cancel", headers=headers).status_code == 401
    assert client.post("/v3/agent/grants", headers={"Authorization": "Bearer " + run.token},
                       json={"path": "/tmp"}).status_code == 401
    assert client.post(f"/v3/agent/runs/{run.run_id}/anthropic/v1/messages",
                       headers={"Authorization": "Bearer " + control},
                       json={"model": "sonnet", "messages": [{"role": "user", "content": "hi"}]}).status_code == 401
    assert client.post(f"/v3/agent/runs/{run.run_id}/files/read",
                       headers={"Authorization": "Bearer " + control},
                       json={"root": "x", "path": "a"}).status_code == 401
