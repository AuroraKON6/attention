"""v1.3.0 agent run concurrency limits and release guarantees."""
from __future__ import annotations

import asyncio
import sys

import pytest

from conftest import A
from lumina import agent_auth, agent_runtime, agent_upstream, ai_access


@pytest.fixture(autouse=True)
def clean(monkeypatch):
    monkeypatch.setattr(agent_auth, "run_secret", lambda: "s" * 64)
    asyncio.run(agent_runtime.cancel_all_runs())
    yield
    asyncio.run(agent_runtime.cancel_all_runs())


def _run(uid):
    return agent_runtime.create_run(uid, roots=[], upload_ids=[], web_search=False)


def _discard(run):
    asyncio.run(agent_runtime.discard(run))


def test_per_user_and_global_limits_with_cleanup_reentry():
    first, second = _run("u_one"), _run("u_one")
    with pytest.raises(agent_runtime.AgentLimitError) as exc:
        _run("u_one")
    error = exc.value
    assert (error.scope, error.limit, error.active) == ("user", 2, 2)
    assert error.body() == {"detail": "agent_concurrency_limit", "scope": "user", "limit": 2, "active": 2}
    assert agent_runtime.get_run(first.run_id) is first
    _discard(first)
    assert agent_runtime.get_run(first.run_id) is None
    third = _run("u_one")
    assert agent_runtime.get_run(third.run_id) is third
    _discard(second)
    _discard(third)

    runs = []
    for uid in ("g1", "g2", "g3"):
        runs.extend([_run(uid), _run(uid)])
    with pytest.raises(agent_runtime.AgentLimitError) as exc:
        _run("g4")
    assert (exc.value.scope, exc.value.limit, exc.value.active) == ("global", 6, 6)
    assert exc.value.body() == {"detail": "agent_concurrency_limit", "scope": "global", "limit": 6, "active": 6}
    _discard(runs[0])
    allowed = _run("g4")
    assert agent_runtime.get_run(allowed.run_id) is allowed
    for run in runs[1:]:
        _discard(run)
    _discard(allowed)


def test_rejection_happens_before_token_and_tempdir(monkeypatch):
    issued, dirs = [], []
    original_token, original_mkdtemp = agent_auth.issue_run_token, agent_runtime.tempfile.mkdtemp

    def token(*args, **kwargs):
        issued.append(1)
        return original_token(*args, **kwargs)

    def mkdtemp(*args, **kwargs):
        dirs.append(1)
        return original_mkdtemp(*args, **kwargs)

    monkeypatch.setattr(agent_auth, "issue_run_token", token)
    monkeypatch.setattr(agent_runtime.tempfile, "mkdtemp", mkdtemp)
    first, second = _run("u_spy"), _run("u_spy")
    assert len(issued) == len(dirs) == 2
    with pytest.raises(agent_runtime.AgentLimitError):
        _run("u_spy")
    assert len(issued) == len(dirs) == 2
    _discard(first)
    _discard(second)


def test_http_429_payload_headers_and_unlimited_cannot_bypass(client, monkeypatch):
    monkeypatch.setenv("ATTENTION_AGENT_UPSTREAM_URL", "http://127.0.0.1:9")
    monkeypatch.setenv("ATTENTION_AGENT_UPSTREAM_TOKEN", "upstream-token")
    monkeypatch.setenv("LUMINA_AUTH_USER_ID", "A")
    monkeypatch.setenv("LUMINA_AI_UNLIMITED", "1")
    assert ai_access.is_ai_unlimited("A") is True
    first, second = _run("A"), _run("A")
    asked = client.post("/v3/agent/ask/stream", headers=A, json={"question": "光"})
    assert asked.status_code == 429
    assert asked.json() == {"detail": "agent_concurrency_limit", "scope": "user", "limit": 2, "active": 2}
    assert asked.headers["retry-after"] == "1"
    topic = client.post("/v3/vibe/topics", headers=A, json={"question": "光"}).raise_for_status().json()["topic"]
    vibe = client.post(f"/v3/vibe/topics/{topic['id']}/ask", headers=A,
                       json={"question": "光", "web_search": True})
    assert vibe.status_code == 429
    assert vibe.json() == {"detail": "agent_concurrency_limit", "scope": "user", "limit": 2, "active": 2}
    assert vibe.headers["retry-after"] == "1"
    _discard(first)
    _discard(second)
    assert _run("A").run_id


def test_cancel_spawn_failure_and_generator_close_release_slots(tmp_path, monkeypatch):
    first, second = _run("u_release"), _run("u_release")
    assert asyncio.run(agent_runtime.cancel_run(first.run_id, uid="u_release")) is True
    assert agent_runtime.get_run(first.run_id) is None
    replacement = _run("u_release")
    _discard(second)
    _discard(replacement)

    monkeypatch.setenv("ATTENTION_AGENT_BIN", str(tmp_path / "missing-engine"))
    failing = _run("u_fail")
    events = asyncio.run(_collect(failing, "x"))
    assert events == [("error", {"detail": "agent_unavailable"})]
    assert agent_runtime.get_run(failing.run_id) is None
    recovered = _run("u_fail")
    _discard(recovered)

    script = tmp_path / "sleep_engine.py"
    script.write_text(
        f"#!{sys.executable}\nimport sys,time\nsys.stdin.readline()\n"
        "sys.stdout.write('{\"type\":\"text_delta\",\"text\":\"x\"}\\n')\nsys.stdout.flush()\ntime.sleep(30)\n",
        encoding="utf-8")
    script.chmod(0o755)
    monkeypatch.setenv("ATTENTION_AGENT_BIN", str(script))
    live_a, live_b = _run("u_close"), _run("u_close")

    async def scenario():
        async def consume():
            async for _ in agent_runtime.stream_run(live_a, "http://127.0.0.1:9", {"prompt": "x"}):
                pass
        task = asyncio.create_task(consume())
        for _ in range(80):
            if live_a.proc is not None:
                break
            await asyncio.sleep(0.025)
        assert live_a.proc is not None
        proc = live_a.proc
        task.cancel()
        await asyncio.gather(task, return_exceptions=True)
        assert proc.returncode is not None

    asyncio.run(scenario())
    assert agent_runtime.get_run(live_a.run_id) is None
    replacement = _run("u_close")
    _discard(live_b)
    _discard(replacement)


async def _collect(run, prompt):
    return [item async for item in agent_runtime.stream_run(run, "http://127.0.0.1:9", {"prompt": prompt})]


@pytest.mark.parametrize("target", ["agent", "vibe"])
def test_first_frame_disconnect_releases_slot_and_tempdir(client, monkeypatch, tmp_path, target):
    import json
    import os
    monkeypatch.setenv("ATTENTION_AGENT_UPSTREAM_URL", "http://127.0.0.1:9")
    monkeypatch.setenv("ATTENTION_AGENT_UPSTREAM_TOKEN", "upstream-token")

    async def resolve(origin, token, requested=None, cancel_event=None):
        return "qwen-e2e"

    monkeypatch.setattr(agent_upstream, "resolve_model", resolve)
    created = []
    original = agent_runtime.tempfile.mkdtemp

    def record(*args, **kwargs):
        path = original(*args, **kwargs)
        created.append(path)
        return path

    monkeypatch.setattr(agent_runtime.tempfile, "mkdtemp", record)

    async def slow(run, origin, payload):
        yield "status", {"text": "处理中"}
        await asyncio.Event().wait()

    async def fast(run, origin, payload):
        if target == "vibe":
            yield "delta", {"text": '{"t":"text","md":"完成"}\n'}
        yield "result", {"answer": "完成", "model": "qwen-e2e"}

    topic_id = None
    if target == "vibe":
        topic = client.post("/v3/vibe/topics", headers=A, json={"question": "光"}).raise_for_status().json()["topic"]
        topic_id = topic["id"]

    def target_path():
        return "/v3/agent/ask/stream" if target == "agent" else f"/v3/vibe/topics/{topic_id}/ask"

    def body():
        payload = {"question": "光"}
        if target == "vibe":
            payload["web_search"] = True
        return json.dumps(payload).encode()

    async def invoke(mode):
        started = asyncio.Event()
        sent, request = [], {"type": "http.request", "body": body(), "more_body": False}

        async def receive():
            if request:
                event = request.copy()
                request.clear()
                return event
            if mode == "aclose":
                await started.wait()
                return {"type": "http.disconnect"}
            await asyncio.Event().wait()

        async def send(message):
            sent.append(message)
            if message["type"] == "http.response.body" and message.get("body"):
                if mode == "brokenpipe":
                    raise BrokenPipeError()
                started.set()

        scope = {"type": "http", "asgi": {"version": "3.0"}, "method": "POST", "path": target_path(),
                 "query_string": b"", "headers": [(b"x-user-id", b"A"), (b"content-type", b"application/json"),
                                                   (b"host", b"testserver"), (b"content-length", str(len(body())).encode())]}
        await asyncio.wait_for(client.app(scope, receive, send), 5)
        return sent

    monkeypatch.setattr(agent_runtime, "stream_run", slow)
    for mode in ("brokenpipe", "aclose"):
        for _ in range(2):
            asyncio.run(invoke(mode))
            assert agent_runtime._runs == {}
            assert created and all(not os.path.exists(path) for path in created)

    monkeypatch.setattr(agent_runtime, "stream_run", fast)
    sent = asyncio.run(invoke("normal"))
    assert sent[0]["status"] == 200
    assert any(m["type"] == "http.response.body" and b"event: done" in m.get("body", b"") for m in sent), repr(sent)
    assert agent_runtime._runs == {}
    assert all(not os.path.exists(path) for path in created)
