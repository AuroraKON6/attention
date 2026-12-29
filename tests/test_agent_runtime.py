import asyncio
import json
import os
import sys
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import pytest
from fastapi.testclient import TestClient

from lumina import agent_auth, agent_files, agent_runtime
from lumina.app import create_app
from lumina.tokens import sign_hs256

pytestmark = pytest.mark.skipif(sys.platform == "win32", reason="fake engine uses POSIX shebang")

FAKE_ENGINE = r'''
import json, os, sys, threading, time
startup = json.loads(sys.stdin.readline())
prompt = startup.get("prompt", "")
roots = startup.get("roots", [])
def emit(obj):
    sys.stdout.write(json.dumps(obj, ensure_ascii=False) + "\n")
    sys.stdout.flush()
def watch():
    try:
        while sys.stdin.readline():
            pass
    except Exception:
        pass
    os._exit(0)
threading.Thread(target=watch, daemon=True).start()
if "MODE_ERROR" in prompt:
    emit({"type": "error", "detail": "membership_required", "status": 402})
    sys.exit(0)
if "MODE_PROTOCOL" in prompt:
    sys.stdout.write("not-json\n")
    sys.stdout.flush()
    sys.exit(0)
if "MODE_SILENT" in prompt:
    sys.exit(0)
if "MODE_LONG" in prompt:
    emit({"type": "text_delta", "text": "x" * 80000})
    emit({"type": "result", "answer": "long-ok", "model": "sonnet"})
    sys.exit(0)
if "MODE_OVER" in prompt:
    emit({"type": "text_delta", "text": "x" * (1024 * 1024 + 4096)})
    sys.exit(0)
if "MODE_SLEEP" in prompt:
    time.sleep(60)
    sys.exit(0)
if "MODE_LEAK" in prompt and roots:
    emit({"type": "status", "text": "路径 " + roots[0]["path"]})
    emit({"type": "citation", "citation": {"kind": "file", "root_id": "bad", "path": "../x", "title": "x", "snippet": "s"}})
emit({"type": "status", "text": "正在检索本地目录…"})
if "VIBE" in prompt:
    answer = (json.dumps({"t": "text", "md": "图解说明 [1]"}, ensure_ascii=False) + "\n" +
              json.dumps({"t": "view", "kind": "draw", "title": "光路", "alt": "空气进入水",
                          "svg": '<svg viewBox="0 0 40 40"><text x="4" y="8">光</text></svg>'},
                         ensure_ascii=False) + "\n")
else:
    answer = "部分完成"
emit({"type": "text_delta", "text": answer[:len(answer) // 2]})
if roots:
    files = []
    try:
        files = os.listdir(roots[0]["path"])
    except OSError:
        pass
    if files:
        emit({"type": "citation", "citation": {"kind": "file", "root_id": roots[0]["id"], "path": files[0], "title": files[0], "snippet": "片段"}})
emit({"type": "text_delta", "text": answer[len(answer) // 2:]})
emit({"type": "result", "answer": answer, "model": "sonnet"})
'''


class Center:
    def __init__(self):
        self.me_hits = 0
        self.chat_calls = []
        self.chat_status = 200
        self.cap_error = False
        self.accounts = {}
        self.chat_reply = [{"choices": [{"delta": {"content": "你好"}, "finish_reason": "stop"}]}]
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
                    return self._send(200, {"user": user}) if user else self._send(401, {"detail": "unauthorized"})
                if self.path == "/relay/capabilities":
                    if center.cap_error:
                        return self._send(500, {"detail": "broken"})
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
                center.chat_calls.append({"auth": self.headers.get("Authorization"), "body": body})
                if center.chat_status != 200:
                    return self._send(center.chat_status, {"detail": "rate_limited"})
                if body.get("stream"):
                    self.send_response(200)
                    self.send_header("Content-Type", "text/event-stream")
                    self.end_headers()
                    for frame in center.chat_reply:
                        self.wfile.write(("data: " + json.dumps(frame) + "\n\n").encode())
                    self.wfile.write(b"data: [DONE]\n\n")
                    return
                return self._send(200, {"choices": [{"finish_reason": "stop", "message": {"content": "ok"}}],
                                         "usage": {"prompt_tokens": 1, "completion_tokens": 1}})

        self.server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.port = self.server.server_address[1]
        threading.Thread(target=self.server.serve_forever, daemon=True).start()

    @property
    def origin(self):
        return f"http://127.0.0.1:{self.port}"

    def close(self):
        self.server.shutdown()
        self.server.server_close()


@pytest.fixture
def fake_engine(tmp_path, monkeypatch):
    script = tmp_path / "fake_engine.py"
    script.write_text(f"#!{sys.executable}\n" + FAKE_ENGINE.lstrip("\n"), encoding="utf-8")
    script.chmod(0o755)
    monkeypatch.setenv("ATTENTION_AGENT_BIN", str(script))
    return str(script)


@pytest.fixture
def world(tmp_path, monkeypatch, clock, fake_engine):
    center = Center()
    secret = "t" * 64
    monkeypatch.setenv("LUMINA_DB", str(tmp_path / "lumina.sqlite3"))
    monkeypatch.setenv("LUMINA_JWT_SECRET", secret)
    monkeypatch.setenv("ATTENTION_AGENT_CONTROL_SECRET", secret)
    monkeypatch.setenv("ATTENTION_AGENT_UPSTREAM_URL", center.origin)
    monkeypatch.setenv("ATTENTION_AGENT_UPSTREAM_TOKEN", "center-pro")
    monkeypatch.setenv("ATTENTION_RELAY_TOKEN", "static-relay-token-must-not-leak")
    monkeypatch.delenv("ATTENTION_AUTH_DB", raising=False)
    monkeypatch.delenv("ATTENTION_AUTH_SECRET", raising=False)
    center.accounts["center-pro"] = {"user_id": "u_agent", "plan": "pro",
                                     "plan_until": "2030-01-01T00:00:00Z"}
    try:
        with TestClient(create_app()) as client:
            yield {"client": client, "center": center, "secret": secret, "tmp": tmp_path,
                   "dbpath": str(tmp_path / "lumina.sqlite3")}
    finally:
        center.close()


def user_token(secret, uid="u_agent"):
    return sign_hs256({"sub": uid, "exp": time.time() + 600}, secret)


def parse_events(text):
    events = []
    for block in text.split("\n\n"):
        if not block.strip():
            continue
        name, data = "", ""
        for line in block.splitlines():
            if line.startswith("event: "):
                name = line[7:]
            elif line.startswith("data: "):
                data += line[6:]
        events.append((name, json.loads(data)))
    return events


def ai_used(dbpath, uid):
    import sqlite3
    conn = sqlite3.connect(dbpath)
    try:
        row = conn.execute("SELECT ai_used FROM users WHERE id=?", (uid,)).fetchone()
        return 0 if row is None else row[0]
    finally:
        conn.close()


def test_stream_run_events_sanitize_and_cleanup(world, monkeypatch):
    upload = agent_files.save_upload("u_agent", "笔记.md", "折射定律\n".encode())
    upload_dir = agent_files.resolve_uploads("u_agent", [upload["upload_id"]])[0]["dir"]
    run = agent_runtime.create_run("u_agent", roots=[{"id": "upload1", "label": "笔记.md", "path": upload_dir}],
                                   upload_ids=[upload["upload_id"]], web_search=False)
    workdir = run.workdir

    async def collect(prompt):
        out = []
        async for event in agent_runtime.stream_run(run, "http://127.0.0.1:9", {"prompt": prompt}):
            out.append(event)
        return out

    events = asyncio.run(collect("MODE_LEAK 请帮我读文件"))
    names = [name for name, _ in events]
    assert names == ["status", "status", "delta", "citation", "delta", "result"]
    assert upload_dir not in json.dumps(events, ensure_ascii=False)
    assert "<目录>" in events[0][1]["text"]
    citation = events[3][1]
    assert citation["kind"] == "file" and citation["locator"] == {"root_id": "upload1", "path": "笔记.md"}
    assert events[-1][1]["answer"] == "部分完成"
    assert not os.path.exists(upload_dir)
    assert not os.path.exists(workdir)
    assert agent_runtime.get_run(run.run_id) is None
    assert not run.active


def test_stream_run_error_protocol_silent_and_timeout(world):
    upload = agent_files.save_upload("u_agent", "err.txt", b"hello")
    upload_dir = agent_files.resolve_uploads("u_agent", [upload["upload_id"]])[0]["dir"]
    err_run = agent_runtime.create_run("u_agent", roots=[{"id": "upload1", "label": "err.txt", "path": upload_dir}],
                                       upload_ids=[upload["upload_id"]], web_search=False)

    async def err_collect():
        return [item async for item in agent_runtime.stream_run(err_run, "http://127.0.0.1:9", {"prompt": "MODE_ERROR"})]

    err_events = asyncio.run(err_collect())
    assert err_events[-1] == ("error", {"detail": "membership_required", "status": 402})
    assert not os.path.exists(upload_dir)
    assert agent_runtime.get_run(err_run.run_id) is None

    def collect(prompt, timeout=None):
        run = agent_runtime.create_run("u_agent", roots=[], upload_ids=[], web_search=False)
        async def go():
            kwargs = {"timeout": timeout} if timeout else {}
            return [e async for e in agent_runtime.stream_run(run, "http://127.0.0.1:9", {"prompt": prompt}, **kwargs)]
        return asyncio.run(go())

    err = collect("MODE_ERROR")
    assert err[-1] == ("error", {"detail": "membership_required", "status": 402})
    proto = collect("MODE_PROTOCOL")
    assert proto[-1] == ("error", {"detail": "engine_protocol_error"})
    silent = collect("MODE_SILENT")
    assert silent[-1] == ("error", {"detail": "interrupted"})
    start = time.monotonic()
    timed = collect("MODE_SLEEP", timeout=0.4)
    assert timed[-1] == ("error", {"detail": "timeout"})
    assert time.monotonic() - start < 8


def test_cancel_and_generator_close_terminate_engine_and_cleanup(world):
    upload = agent_files.save_upload("u_agent", "a.txt", b"hello")
    upload_dir = agent_files.resolve_uploads("u_agent", [upload["upload_id"]])[0]["dir"]
    run = agent_runtime.create_run("u_agent", roots=[{"id": "upload1", "label": "a.txt", "path": upload_dir}],
                                   upload_ids=[upload["upload_id"]], web_search=False)

    async def scenario():
        seen = []

        async def consume():
            async for event in agent_runtime.stream_run(run, "http://127.0.0.1:9", {"prompt": "MODE_SLEEP"}):
                seen.append(event)
        task = asyncio.create_task(consume())
        for _ in range(40):
            if run.proc is not None:
                break
            await asyncio.sleep(0.05)
        assert run.proc is not None
        proc = run.proc
        assert await agent_runtime.cancel_run(run.run_id, uid="u_agent")
        assert not await agent_runtime.cancel_run("00000000-0000-0000-0000-000000000000", uid="u_agent")
        await task
        assert proc.returncode is not None
        assert seen == [("error", {"detail": "interrupted"})]
        assert not os.path.exists(upload_dir)

    asyncio.run(scenario())
    assert agent_runtime.get_run(run.run_id) is None

    # Closing the generator mid-run cleans up too.
    upload2 = agent_files.save_upload("u_agent", "b.txt", b"hello")
    dir2 = agent_files.resolve_uploads("u_agent", [upload2["upload_id"]])[0]["dir"]
    run2 = agent_runtime.create_run("u_agent", roots=[{"id": "upload1", "label": "b.txt", "path": dir2}],
                                    upload_ids=[upload2["upload_id"]], web_search=False)

    async def close_soon():
        async def consume():
            async for _ in agent_runtime.stream_run(run2, "http://127.0.0.1:9", {"prompt": "MODE_SLEEP"}):
                pass
        task = asyncio.create_task(consume())
        for _ in range(40):
            if run2.proc is not None:
                break
            await asyncio.sleep(0.05)
        proc2 = run2.proc
        task.cancel()
        await asyncio.gather(task, return_exceptions=True)
        assert proc2 is None or proc2.returncode is not None
        assert not os.path.exists(dir2)

    asyncio.run(close_soon())
    assert agent_runtime.get_run(run2.run_id) is None


def test_upload_grant_ask_stream_routes(world):
    client, secret, tmp = world["client"], world["secret"], world["tmp"]
    auth = {"Authorization": "Bearer " + user_token(secret)}
    # Upload validation and staging.
    res = client.post("/v3/agent/uploads", headers=auth,
                      files={"file": ("笔记.md", b"# \xe7\xac\x94\xe8\xae\xb0\n\xe6\x8a\x98\xe5\xb0\x84", "text/markdown")})
    assert res.status_code == 200, res.text
    upload = res.json()
    assert set(upload) == {"upload_id", "name", "size", "kind"} and upload["kind"] == "text"
    bad = client.post("/v3/agent/uploads", headers=auth,
                      files={"file": ("../evil.md", b"x", "text/markdown")})
    assert bad.status_code == 422
    bad_type = client.post("/v3/agent/uploads", headers=auth,
                           files={"file": ("fake.pdf", b"not-pdf", "application/pdf")})
    assert bad_type.status_code == 415
    # Ask against the uploaded file.
    res = client.post("/v3/agent/ask/stream", headers=auth, json={
        "question": "帮我读这份笔记", "source": "upload", "upload_ids": [upload["upload_id"]],
        "web_search": False, "model": "qwen-test",
    })
    assert res.status_code == 200, res.text
    events = parse_events(res.text)
    names = [name for name, _ in events]
    assert names == ["meta", "status", "delta", "delta", "done"]
    done = events[-1][1]
    assert done["answer"] == "部分完成" and done["mode"] == "model" and done["model"] == "qwen-test"
    assert done["citations"][0]["kind"] == "file"
    assert done["citations"][0]["locator"] == {"root_id": "upload1", "path": "笔记.md"}
    assert str(tmp) not in res.text
    # Stale upload is cleaned and therefore rejected on a second ask.
    again = client.post("/v3/agent/ask/stream", headers=auth, json={
        "question": "再次", "source": "upload", "upload_ids": [upload["upload_id"]],
    })
    assert again.status_code == 422

    # Grant via control token; renderer-supplied paths are not trusted by the ask route.
    control = agent_auth.sign_control_token("u_agent")
    folder = tmp / "授权目录"
    folder.mkdir()
    (folder / "物理.md").write_text("折射定律\n", encoding="utf-8")
    grant = client.post("/v3/agent/grants", headers={"Authorization": "Bearer " + control},
                        json={"path": str(folder)})
    assert grant.status_code == 200, grant.text
    grant_body = grant.json()
    assert set(grant_body) == {"grant_id", "label"} and grant_body["label"] == "授权目录"
    assert str(folder) not in grant.text
    forbidden = client.post("/v3/agent/grants", headers={"Authorization": "Bearer " + user_token(secret)},
                            json={"path": str(folder)})
    assert forbidden.status_code == 401
    res = client.post("/v3/agent/ask/stream", headers=auth, json={
        "question": "看看资料", "source": "folder", "grant_ids": [grant_body["grant_id"]], "model": "m",
    })
    assert res.status_code == 200
    events = parse_events(res.text)
    done = events[-1][1]
    assert done["citations"][0]["locator"] == {"root_id": "folder1", "path": "物理.md"}
    assert str(folder) not in res.text
    # Invalid source combinations and forged grants are rejected.
    for body in (
        {"question": "q", "source": "upload", "upload_ids": []},
        {"question": "q", "source": "folder", "grant_ids": ["grant_forged"]},
        {"question": "q", "source": "library", "upload_ids": [upload["upload_id"]]},
        {"question": "q", "source": "bogus"},
        {"question": "q", "source": "library", "web_search": "yes"},
        {"question": "q", "source": "library", "extra": 1},
    ):
        res = client.post("/v3/agent/ask/stream", headers=auth, json=body)
        assert res.status_code == 422, body
    revoke = client.post("/v3/agent/grants/revoke", headers={"Authorization": "Bearer " + control})
    assert revoke.status_code == 200 and revoke.json()["revoked"] == 1
    gone = client.post("/v3/agent/ask/stream", headers=auth, json={
        "question": "再看", "source": "folder", "grant_ids": [grant_body["grant_id"]],
    })
    assert gone.status_code == 422


def test_ask_stream_library_citations_and_errors(world, monkeypatch):
    client, secret = world["client"], world["secret"]
    auth = {"Authorization": "Bearer " + user_token(secret)}
    created = client.post("/sources", headers=auth, json={
        "kind": "markdown", "title": "光学讲义", "text": "折射定律描述了入射角与折射角的关系。"})
    assert created.status_code in (200, 201), created.text
    res = client.post("/v3/agent/ask/stream", headers=auth, json={
        "question": "折射定律是什么", "source": "library", "scope": "all", "model": "qwen-test"})
    assert res.status_code == 200
    events = parse_events(res.text)
    meta = events[0][1]
    assert meta["citations"] and "折射定律" in meta["citations"][0]["snippet"]
    done = events[-1][1]
    assert done["answer"] == "部分完成" and done["hits"]
    assert done["citations"][0].get("channel") in {"document", "source", "node", "annotation"}
    # Engine error status is forwarded in the terminal SSE error.
    res = client.post("/v3/agent/ask/stream", headers=auth, json={
        "question": "MODE_ERROR 触发权限错误", "source": "library"})
    assert res.status_code == 200
    events = parse_events(res.text)
    assert events[-1][0] == "error"
    assert events[-1][1] == {"detail": "membership_required", "status": 402}
    # Missing upstream configuration is a 503 before any stream starts.
    monkeypatch.delenv("ATTENTION_AGENT_UPSTREAM_TOKEN")
    res = client.post("/v3/agent/ask/stream", headers=auth, json={"question": "q", "source": "library"})
    assert res.status_code == 503


def test_vibe_agent_stream_keeps_five_events_and_blocks(world):
    client, secret, tmp = world["client"], world["secret"], world["tmp"]
    auth = {"Authorization": "Bearer " + user_token(secret)}
    topic = client.post("/v3/vibe/topics", headers=auth, json={"question": "VIBE 光路"}).json()["topic"]
    folder = tmp / "图解资料"
    folder.mkdir()
    (folder / "光路.md").write_text("折射定律\n", encoding="utf-8")
    control = agent_auth.sign_control_token("u_agent")
    grant = client.post("/v3/agent/grants", headers={"Authorization": "Bearer " + control},
                        json={"path": str(folder)}).json()
    res = client.post(f"/v3/vibe/topics/{topic['id']}/ask", headers=auth, json={
        "question": "VIBE 光路图解", "thread": "", "source": "folder",
        "grant_ids": [grant["grant_id"]], "web_search": False, "model": "qwen-test",
        "scope": "all", "effort": 1,
    })
    assert res.status_code == 200, res.text
    events = parse_events(res.text)
    names = [name for name, _ in events]
    assert names[0] == "meta" and names[-1] == "done" and "status" in names and "delta" in names
    done = events[-1][1]
    qa = done["qa"]
    assert qa["model"] == "qwen-test" and qa["mode"] == "model"
    assert any(block.get("kind") == "draw" for block in qa["blocks"])
    assert qa["citations"] and qa["citations"][0]["kind"] == "file"
    assert world["center"].chat_calls == []  # engine path never calls the legacy adapter


def test_v1_messages_streaming_route_and_enable_search(world):
    client, center = world["client"], world["center"]
    ws_run = agent_runtime.create_run("u_agent", roots=[], upload_ids=[], web_search=True)
    tools = [{"name": "Read", "description": "read", "input_schema": {"type": "object"}},
             {"type": "web_search_20250305", "name": "web_search", "max_uses": 3}]
    body = {"model": "sonnet", "max_tokens": 128, "stream": True, "tools": tools,
            "tool_choice": {"type": "auto"}, "metadata": {"device": "x"},
            "messages": [{"role": "user", "content": "联网查一下"}]}
    res = client.post(f"/v3/agent/runs/{ws_run.run_id}/anthropic/v1/messages?beta=true",
                      headers={"Authorization": "Bearer " + ws_run.token}, json=body)
    assert res.status_code == 200, res.text
    events = parse_events(res.text)
    names = [name for name, _ in events]
    assert names[0] == "message_start" and names[-1] == "message_stop"
    assert any(name == "content_block_delta" and data["delta"]["text"] == "你好" for name, data in events)
    sent = center.chat_calls[-1]["body"]
    assert sent["enable_search"] is True
    assert [t["function"]["name"] for t in sent["tools"]] == ["Read"]
    assert "metadata" not in sent and sent["model"] == "qwen-test"
    assert center.chat_calls[-1]["auth"] == "Bearer center-pro"

    # web_search schema without the run flag is rejected before reservation or upstream I/O.
    used_before = ai_used(world["dbpath"], "u_agent")
    plain_run = agent_runtime.create_run("u_agent", roots=[], upload_ids=[], web_search=False)
    res = client.post(f"/v3/agent/runs/{plain_run.run_id}/anthropic/v1/messages",
                      headers={"Authorization": "Bearer " + plain_run.token}, json=body)
    assert res.status_code == 422
    assert res.json()["error"]["type"] == "invalid_request_error"
    assert ai_used(world["dbpath"], "u_agent") == used_before
    assert len(center.chat_calls) == 1

    # Non-stream function tool call and tool_choice mapping.
    fn_run = agent_runtime.create_run("u_agent", roots=[], upload_ids=[], web_search=False)
    fn_body = {"model": "sonnet", "max_tokens": 64, "stream": False,
               "tools": [{"name": "Glob", "description": "glob", "input_schema": {"type": "object"}}],
               "tool_choice": {"type": "tool", "name": "Glob"},
               "messages": [{"role": "user", "content": "列文件"}]}
    res = client.post(f"/v3/agent/runs/{fn_run.run_id}/anthropic/v1/messages",
                      headers={"Authorization": "Bearer " + fn_run.token}, json=fn_body)
    assert res.status_code == 200, res.text
    assert res.json()["stop_reason"] == "end_turn"
    sent = center.chat_calls[-1]["body"]
    assert sent["tool_choice"] == {"type": "function", "function": {"name": "Glob"}}
    assert "enable_search" not in sent

    # Unknown query parameter is rejected by the shared /v3 whitelist.
    bad_q = client.post(f"/v3/agent/runs/{fn_run.run_id}/anthropic/v1/messages?foo=1",
                        headers={"Authorization": "Bearer " + fn_run.token}, json=fn_body)
    assert bad_q.status_code == 422

    # Upstream 429 keeps its status and is not retried.
    center.chat_status = 429
    calls_before = len(center.chat_calls)
    res = client.post(f"/v3/agent/runs/{fn_run.run_id}/anthropic/v1/messages",
                      headers={"Authorization": "Bearer " + fn_run.token}, json=fn_body)
    assert res.status_code == 429
    assert res.json()["error"]["type"] == "rate_limit_error"
    assert len(center.chat_calls) == calls_before + 1


def test_files_read_route_for_pdf_returns_text_not_base64(world):
    from test_agent_files import pdf_bytes
    client, tmp = world["client"], world["tmp"]
    folder = tmp / "文档目录"
    folder.mkdir()
    (folder / "paper.pdf").write_bytes(pdf_bytes())
    grant = agent_files.register_grant("u_agent", str(folder))
    run = agent_runtime.create_run("u_agent", roots=[
        {"id": "folder1", "label": "文档目录", "path": str(folder.resolve())}], upload_ids=[], web_search=False)
    req = {"root": "folder1", "path": "paper.pdf"}
    ok = client.post(f"/v3/agent/runs/{run.run_id}/files/read",
                     headers={"Authorization": "Bearer " + run.token}, json=req)
    assert ok.status_code == 200
    data = ok.json()
    assert data["kind"] == "pdf" and "[第 1 页]" in data["text"]
    assert "base64" not in ok.text and "JVBERi" not in ok.text and str(folder) not in ok.text
    bad = client.post(f"/v3/agent/runs/{run.run_id}/files/read",
                      headers={"Authorization": "Bearer " + run.token}, json={"root": "folder1", "path": "../x"})
    assert bad.status_code == 422
    wrong = client.post(f"/v3/agent/runs/{run.run_id}/files/read",
                        headers={"Authorization": "Bearer wrong"}, json=req)
    assert wrong.status_code == 401
    assert grant["grant_id"]

def test_stream_run_long_and_oversize_lines(world):
    def collect(prompt):
        run = agent_runtime.create_run("u_agent", roots=[], upload_ids=[], web_search=False)

        async def go():
            return [item async for item in agent_runtime.stream_run(run, "http://127.0.0.1:9", {"prompt": prompt})]

        return run, asyncio.run(go())

    long_run, long_events = collect("MODE_LONG")
    deltas = [data for name, data in long_events if name == "delta"]
    assert deltas and len(deltas[0]["text"]) == 80000
    assert long_events[-1] == ("result", {"answer": "long-ok", "model": "sonnet"})
    assert agent_runtime.get_run(long_run.run_id) is None
    assert not os.path.exists(long_run.workdir)
    over_run, over_events = collect("MODE_OVER")
    assert over_events[-1] == ("error", {"detail": "output_too_large"})
    assert agent_runtime.get_run(over_run.run_id) is None
    assert not os.path.exists(over_run.workdir)
