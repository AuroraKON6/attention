"""Vibe acceptance via HTTP loopback with isolated SQLite or temporary PostgreSQL schemas."""
import asyncio
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
import secrets
import subprocess
import sys
from threading import Barrier, Event, Thread
from types import SimpleNamespace

from fastapi.testclient import TestClient
import pytest
from conftest import A, B
from lumina import db, usage, vibe_suggestions as vs
from lumina.app import create_app
from test_v3_bailian_ai import note
from test_v3_w3_entitlements import get

TOPICS = "/v3/vibe/topics"
Q = "光速为什么变化？"
TEXT = dict(t="text", md="**光速**受介质影响。[1]")
SVG = '<svg viewBox="0 0 40 40"><text x="4" y="8">光</text></svg>'
DRAW = dict(t="view", kind="draw", title="光路", alt="空气进入水", svg=SVG)
META = dict(t="meta", title="介质与光的速度", scope="理解折射", starters=["真空呢？", "水中呢？", "玻璃呢？"])


def lines(*blocks):
    return "".join(json.dumps(b, ensure_ascii=False) + "\n" for b in blocks)


@pytest.fixture
def client(tmp_path, monkeypatch, clock):
    monkeypatch.setenv("LUMINA_DB", str(tmp_path / "vibe.sqlite"))
    (tmp_path / "library").mkdir()
    monkeypatch.setenv("LUMINA_LIBRARY_DIR", str(tmp_path / "library"))
    if url := os.getenv("LUMINA_VIBE_TEST_PG"):
        assert url.startswith("postgresql://postgres@127.0.0.1:")
        schema = "vibe_" + secrets.token_hex(8)
        with closing(db.connect(url)) as conn:
            conn.execute("CREATE SCHEMA " + schema)
        monkeypatch.setenv("LUMINA_DATABASE_URL", url + "?options=-csearch_path%3D" + schema)
    try:
        with TestClient(create_app()) as test:
            info = test.get("/health").json()
            assert info["db_backend"] == ("postgres" if url else "sqlite") and info["schema_tables"] == 8
            yield test
    finally:
        if url:
            with closing(db.connect(url)) as conn:
                conn.execute("DROP SCHEMA " + schema + " CASCADE")


@pytest.fixture
def cloud(monkeypatch):
    state = SimpleNamespace(key="sk-sp-" + secrets.token_hex(14), speech="voice-" + secrets.token_hex(14),
                            calls=[], pieces=[lines(TEXT), lines(DRAW, META)], finish=True,
                            pause=False, waiting=Event(), closed=Event(), resume=None,
                            suggestion="[]", fail=False)

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *args):
            pass

        def do_POST(self):
            assert self.path == "/v1/chat/completions"
            assert self.headers["Authorization"] == "Bearer " + state.key
            body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
            state.calls.append(body)
            if not body.get("stream"):
                self.send_response(500 if state.fail else 200)
                self.send_header("Content-Type", "application/json")
                self.end_headers()
                content = state.suggestion if not state.fail else '{"error":"fail"}'
                self.wfile.write(json.dumps(dict(choices=[dict(message=dict(content=content))])).encode()
                                 if not state.fail else content.encode())
                return
            self.send_response(200)
            self.send_header("Content-Type", "text/event-stream")
            self.end_headers()
            for piece in state.pieces:
                payload = dict(choices=[dict(delta=dict(content=piece))])
                self.wfile.write(("data: " + json.dumps(payload) + "\n\n").encode())
            state.waiting.set()
            if state.resume:
                assert state.resume.wait(4)
            if state.pause:
                self.connection.settimeout(5)
                if not self.connection.recv(1):
                    state.closed.set()
            elif state.finish:
                self.wfile.write(b"data: [DONE]\n\n")

    with ThreadingHTTPServer(("127.0.0.1", 0), Handler) as server:
        for name in ("NO_PROXY", "no_proxy"):
            monkeypatch.setenv(name, "127.0.0.1")
        monkeypatch.setenv("DASHSCOPE_API_KEY", state.key)
        monkeypatch.setenv("BAILIAN_TTS_API_KEY", state.speech)
        monkeypatch.setenv("BAILIAN_CHAT_MODELS", "custom-chat")
        monkeypatch.setenv("DASHSCOPE_BASE_URL", f"http://127.0.0.1:{server.server_port}/v1")
        thread = Thread(target=server.serve_forever, args=(.01,))
        thread.start()
        try:
            yield state
        finally:
            server.shutdown()
            thread.join()


def check_bytes():
    with closing(db.connect()) as conn:
        user = conn.execute("SELECT storage_bytes FROM users WHERE id='A'").fetchone()
        assert user["storage_bytes"] == usage.recount(conn, "A")
        return user["storage_bytes"]


def create(client, question=Q):
    response = client.post(TOPICS, json=dict(question=question), headers=A)
    assert response.status_code == 201 and response.headers["cache-control"] == "private, no-store"
    topic = response.json()["topic"]
    assert topic["id"].startswith("vibe_") and topic["preparing"] and not topic["qas"]
    return TOPICS + "/" + topic["id"]


def detail(client, path):
    return client.get(path, headers=A).raise_for_status().json()["topic"]


def ask(client, path, question=Q, **data):
    return client.post(path + "/ask", json=dict(question=question, **data), headers=A)


def events(response, final="done"):
    assert response.status_code == 200 and response.headers["content-type"].startswith("text/event-stream")
    assert response.headers["cache-control"] == "private, no-store" and response.headers["x-accel-buffering"] == "no"
    frames = [(e.removeprefix("event: "), json.loads(d.removeprefix("data: ")))
              for e, d in (block.split("\n") for block in response.text.strip().split("\n\n"))]
    assert frames[0][0] == "meta" and frames[-1][0] == final
    assert frames[1][0] == "status" and frames[1][1]["text"].strip()
    return frames


def run(client, path, **kwargs):
    return events(ask(client, path, **kwargs))[-1][1]["qa"]


def reject(response, code, detail):
    assert response.status_code == code and response.json()["detail"] == detail
    assert response.headers["cache-control"] == "private, no-store"


def test_crud_tenants_recount_and_indexes(client, clock):
    for payload in [dict(question=" \n"), dict(question="x" * 4001), dict(question=Q, title="x")]:
        reject(client.post(TOPICS, headers=A, json=payload), 422, "invalid_request")
    baseline = [client.get(p, headers=A).raise_for_status().json() for p in ("/v3/sources", "/v3/graph")]
    path = create(client, "甲\n" + "乙" * 25)
    topic = detail(client, path)
    assert topic["title"] == "甲" + "乙" * 23 + "…"
    with closing(db.connect()) as conn:
        row = conn.execute("SELECT * FROM sources WHERE id=?", (topic["id"],)).fetchone()
        assert (row["owner_id"], row["origin"], row["kind"], row["blob_key"], row["blob_bytes"]) == (
            "A", "vibe", "vibe_topic", None, 0)
        assert not conn.execute("SELECT id FROM nodes WHERE source_id=?", (topic["id"],)).fetchone()
        body = json.dumps(topic, ensure_ascii=False, separators=(",", ":"))
        assert json.loads(row["atoms_json"]) == [dict(ordinal=-1, body=body)]
        assert check_bytes() == len(body.encode())
    qa = run(client, path)
    assert qa["mode"] == qa["model"] == "local" and qa["blocks"][1]["kind"] == "draw"
    assert not qa["citations"] and not detail(client, path)["preparing"] and get(client)["ai_used"] == 0
    assert baseline == [client.get(p, headers=A).json() for p in ("/v3/sources", "/v3/graph")]
    assert client.get(TOPICS, headers=B).json() == dict(topics=[], models=[])
    for verb, tail, data in [("GET", "", None), ("DELETE", "", None), ("POST", "/ask", dict(question=Q)),
                             ("PATCH", "/qa/" + qa["id"], dict(color="red")),
                             ("DELETE", "/threads/t", None), ("POST", "/save-note", {})]:
        reject(client.request(verb, path + tail, json=data, headers=B), 404, "topic_not_found")
    clock.advance(seconds=2)
    second = create(client)
    items = client.get(TOPICS, headers=A).json()["topics"]
    assert [t["id"] for t in items] == [second.split("/")[-1], topic["id"]]
    assert items[1]["last"] == Q and items[1]["count"] == 1
    assert check_bytes() > len(body.encode())
    report = json.loads(subprocess.check_output([sys.executable, "scripts/reconcile_library_blobs.py",
                                                "--library", os.environ["LUMINA_LIBRARY_DIR"]]))
    assert report["ok"] and not report["storage_drift"] and report["totals"]["delta_bytes"] == 0
    for p in (path, second):
        assert client.delete(p, headers=A).status_code == 204
        reject(client.get(p, headers=A), 404, "topic_not_found")
    assert check_bytes() == 0


def test_preflight_and_concurrent_admission(client, cloud):
    path = create(client)
    anchor = dict(qa="missing", start=0, end=2, text="光速")
    reject(ask(client, path + "-bad", model="bad"), 404, "topic_not_found")
    for fields, error in [(dict(model="bad"), "invalid_model"), (dict(model=""), "invalid_model"),
                          (dict(anchor=anchor), "invalid_anchor"), (dict(thread="x", anchor=anchor), "invalid_anchor"),
                          (dict(thread="x", retell=dict(qa="bad")), "invalid_retell"),
                          (dict(effort=True), "invalid_request"), (dict(effort=4), "invalid_request"),
                          (dict(thread="x!"), "invalid_request"), (dict(unknown=True), "invalid_request")]:
        reject(ask(client, path, **fields), 422, error)
    assert get(client)["ai_used"] == 0 and not cloud.calls
    with closing(db.connect()) as conn, db.tx(conn, "A"):
        conn.execute("UPDATE users SET ai_used=9,ai_day=? WHERE id='A'", (db.now().date().isoformat(),))
    start = Barrier(4)

    def race(i):
        start.wait(timeout=5)
        return ask(client, path, question=f"问{i}")

    with ThreadPoolExecutor(4) as pool:
        replies = list(pool.map(race, range(4)))
    assert sorted(r.status_code for r in replies) == [200, 429, 429, 429]
    for response in replies:
        if response.status_code == 429:
            reject(response, 429, "ai_quota")
        else:
            events(response)
    assert run(client, path, model="local")["mode"] == "local"
    assert len(cloud.calls) == 1 and get(client)["ai_used"] == 10
    assert len(detail(client, path)["qas"]) == 2
    check_bytes()


def test_interruptions_secret_suffixes_and_empty_responses(client, cloud):
    path = create(client)
    initial = check_bytes()
    for key in (cloud.key, cloud.speech):
        key = key.upper()
        cloud.pieces = ['{"t":"text","md":"' + key[:4], key[4:10], key[10:] + '"}']
        response = ask(client, path)
        assert key[:10].lower() not in response.text.lower()
        assert events(response, "error")[-1][1] == dict(detail="upstream_failed")
    key = cloud.key
    escaped = key[:3] + f"\\u{ord(key[3]):04x}" + key[4:]
    cloud.pieces = ['{"t":"text","md":"' + escaped[:4], escaped[4:12], escaped[12:] + '"}']
    frames = events(ask(client, path), "error")
    streamed = "".join(d["text"] for e, d in frames if e == "delta")
    assert escaped not in streamed and key[:3] not in streamed
    cloud.pieces = [lines(META), '{"t":"text","md":']
    assert "qa" not in events(ask(client, path), "error")[-1][1]
    assert not detail(client, path)["qas"] and initial == check_bytes()
    cloud.pieces = [lines(TEXT), '{"t":"view"']
    cloud.finish = False
    partial = events(ask(client, path), "error")[-1][1]["qa"]
    assert partial["interrupted"] and partial["blocks"] == [TEXT]
    topic = detail(client, path)
    assert topic["qas"] == [partial] and not topic["preparing"] and topic["title"] == Q
    assert initial < check_bytes()


def test_eof_withholds_secret_prefix(client, cloud):
    path = create(client)
    key = cloud.key
    prefix8, prefix4 = key[:8], key[:4]
    escaped = f"\\u{ord(key[0]):04x}{key[1:8]}"

    def blocked(pieces, saved):
        before, count = check_bytes(), len(detail(client, path)["qas"])
        cloud.pieces = pieces
        response = ask(client, path)
        folded = response.text.casefold()
        frames = events(response, "error")
        stored = json.dumps(detail(client, path), ensure_ascii=False).casefold()
        for secret in (prefix8, prefix4, key[:3], escaped):
            assert secret.casefold() not in folded and secret.casefold() not in stored
        if saved:
            assert frames[-1][1]["qa"]["interrupted"] and frames[-1][1]["qa"]["blocks"] == [TEXT]
            assert len(detail(client, path)["qas"]) == count + 1 and check_bytes() > before
        else:
            assert frames[-1][1] == dict(detail="upstream_failed")
            assert not any(kind == "delta" for kind, _ in frames)
            assert len(detail(client, path)["qas"]) == count and check_bytes() == before

    blocked([prefix8], False)
    blocked([prefix4], False)
    blocked([escaped], False)
    blocked([prefix8.upper()], False)
    blocked([lines(TEXT), prefix8], True)
    for suffix in ("s", "sk"):
        raw = lines(dict(TEXT, md="收尾")) + suffix
        cloud.pieces = [raw]
        frames = events(ask(client, path))
        streamed = "".join(item["text"] for kind, item in frames if kind == "delta")
        assert streamed == raw and frames[-1][1]["qa"]["blocks"][0]["md"] == "收尾"
        cloud.pieces = [lines(dict(TEXT, md="介质" + suffix))]
        assert run(client, path)["blocks"][0]["md"] == "介质" + suffix


@pytest.mark.parametrize("first", [lines(TEXT), '{"t":"text","md":"'])
def test_disconnect_closes_stalled_socket(client, cloud, first):
    path = create(client)
    cloud.pause, cloud.pieces = True, [first]
    frames = []

    async def run_asgi():
        scope = dict(type="http", asgi=dict(version="3.0", spec_version="2.4"), method="POST",
                     path=path + "/ask", query_string=b"", headers=[(b"content-type", b"application/json"),
                                                                    (b"x-user-id", b"A")])
        body = json.dumps(dict(question=Q)).encode()
        delta = asyncio.Event()

        async def receive():
            nonlocal body
            if body:
                first_body, body = body, None
                return dict(type="http.request", body=first_body)
            await delta.wait()
            return dict(type="http.disconnect")

        async def send(message):
            frames.append(message.get("body", b""))
            if b"event: delta" in frames[-1]:
                delta.set()

        await asyncio.wait_for(client.app(scope, receive, send), 3)
        assert cloud.closed.wait(1)

    asyncio.run(run_asgi())
    assert b"event: done" not in b"".join(frames)
    qas = detail(client, path)["qas"]
    if first == lines(TEXT):
        assert len(qas) == 1 and qas[0]["blocks"] == [TEXT] and qas[0]["interrupted"]
    else:
        assert not qas
    check_bytes()


def test_patch_gallery_and_delete_remark_tree(client, clock):
    path = create(client)
    main = run(client, path)
    url = path + "/qa/" + main["id"]
    mark = dict(start=0, end=2, text="光速")
    data = dict(marks=[mark], qmarks=[mark], color="slate", keep_block=dict(index=1, kept=True))
    before = check_bytes()
    qa = client.patch(url, json=data, headers=A).raise_for_status().json()["qa"]
    assert qa == detail(client, path)["qas"][0] and qa["marks"] == qa["qmarks"] == [mark]
    assert qa["color"] == "slate" and check_bytes() > before
    model, = client.get(TOPICS, headers=A).json()["models"]
    assert model["qa_id"] == qa["id"] and model["block_index"] == 1 and model["kept_at"] == qa["blocks"][1]["kept"]
    for patch, error in [(dict(color="unknown"), "invalid_color"),
                         (dict(color="red", keep_block=dict(index=0, kept=True)), "invalid_block"),
                         (dict(keep_block=dict(index=-1, kept=True)), "invalid_block"),
                         (dict(keep_block=dict(index=2, kept=True)), "invalid_block"),
                         (dict(marks=[mark] * 101), "invalid_request"), (dict(qmarks=[mark] * 51), "invalid_request"),
                         (dict(qmarks=[dict(mark, end=0)]), "invalid_request")]:
        reject(client.patch(url, json=patch, headers=A), 422, error)
    assert detail(client, path)["qas"][0] == qa
    assert client.patch(url, json=dict(marks=[], qmarks=[], color="", keep_block=dict(index=1, kept=False)),
                        headers=A).json()["qa"] == main
    assert not client.get(TOPICS, headers=A).json()["models"] and check_bytes() == before
    parent = run(client, path, thread="p", anchor=dict(mark, qa=main["id"]))
    second = run(client, path, thread="p")
    child = run(client, path, thread="c", anchor=dict(mark, qa=second["id"]))
    leaf = run(client, path, thread="g", anchor=dict(mark, qa=child["id"]))
    recall = run(client, path, thread="r", retell=dict(qa=leaf["id"]))
    clock.advance(seconds=1)
    follow = run(client, path, thread="r", question="我再讲一次")
    summary = client.get(TOPICS, headers=A).json()["topics"][0]
    assert summary["count"] == 5 and summary["last"] == leaf["q"] and summary["at"] == follow["at"]
    size = check_bytes()
    client.delete(path + "/threads/r", headers=A)
    assert detail(client, path)["qas"][-2:] == [recall, follow]
    ids = client.delete(path + "/threads/p", headers=A).json()["deleted_ids"]
    assert set(ids) == {q["id"] for q in (parent, second, child, leaf)}
    assert detail(client, path)["qas"] == [main, recall, follow] and check_bytes() < size
    assert client.delete(path + "/threads/p", headers=A).status_code == 404


def test_safe_svg_and_clean_page_export(client, cloud):
    bad = """<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" onload="bad()">
    <script>alert(1)</script><style>*{}</style><foreignObject><text>evil</text></foreignObject>
    <image href="https://bad"/><a><text>evil</text></a><animate/><set/><use xlink:href="https://bad"/>
    <path d="M0 0L5 5" id="ok" onclick="x" marker-end="url(https://bad)" stroke="javascript:evil"
      style="background:url(http://bad);fill:var(--accent);stroke:url(data:evil);opacity:0.6;font-size:13px"/>
    <use xlink:href="#ok"/><g data-step="2-3" data-say="2"><text>好</text></g></svg>"""
    path = create(client, "a/b|c#d^[e]")
    blocks = [TEXT, dict(DRAW, svg=bad, kept="forged"),
              dict(t="view", kind="steps", svg=bad, steps=[dict(say="折射发生了", svg=bad), dict(md="量出角度")]),
              dict(t="view", kind="formula", tex="n=c/v", parts=[dict(sym="n", means="折射率")], read="两者之比"),
              dict(t="view", kind="compare", items=[dict(name="真空"), dict(name="水")],
                   rows=[dict(aspect="速度", values=["快", "慢"])], bottom="存在差异"),
              dict(t="view", kind="instance", lang="py", code="n = c / v", marks=[dict(line=1, note="计算")]),
              dict(t="view", kind="instance", rows=[dict(label="单位", value="无量纲")])]
    cloud.pieces = [lines(*blocks)]
    qa = run(client, path)
    assert qa == detail(client, path)["qas"][0] and len(qa["blocks"]) == len(blocks)
    draw, steps = qa["blocks"][1:3]
    assert "kept" not in draw
    for svg in [draw["svg"], steps["svg"], steps["steps"][0]["svg"]]:
        for unsafe in ("script", "onload", "onclick", "evil", "foreignObject", "https:", "http://bad",
                       "<style", "<image", "<a", "<set", "background", "data:"):
            assert unsafe not in svg
        assert 'href="#ok"' in svg and 'data-step="2-3"' in svg and "var(--accent)" in svg and "好" in svg
    run(client, path, thread="other", question="不导出这一页")
    saved = client.post(path + "/save-note", headers=A, json={}).raise_for_status().json(); replay = client.post(path + "/save-note", headers=A, json={})
    assert replay.status_code == 200 and replay.json()["doc_id"] == saved["doc_id"] and replay.json()["already_saved"] and replay.json()["title"] == saved["title"]; copy = client.post(path + "/save-note", headers=A, json={"mode": "copy"}).raise_for_status().json(); assert copy["title"] == saved["title"] + " (2)" and not set("/|#^[]") & set(saved["title"])
    body = client.get("/v3/documents/" + saved["doc_id"], headers=A).json()["markdown"]
    assert all(s in body for s in (Q, TEXT["md"], DRAW["alt"], "折射发生了", "量出角度", "n=c/v", "折射率",
                                   "真空", "慢", "存在差异", "n = c / v", "计算", "无量纲"))
    assert "<svg" not in body and "不导出这一页" not in body
    saved_page = client.post(path + "/save-note", headers=A, json=dict(thread="other")).json()
    page = client.get("/v3/documents/" + saved_page["doc_id"], headers=A).json()["markdown"]
    assert "不导出这一页" in page and Q not in page
    assert client.post(path + "/save-note", headers=A, json=dict(thread="missing")).status_code == 404
    check_bytes()


def test_jsonl_scanner_rejects_malformed_or_unsafe_blocks():
    from lumina.vibe_svg import extract_answer, sanitize_svg
    exact = "<svg><text>" + "a" * (32768 - len("<svg><text></text></svg>")) + "</text></svg>"
    assert sanitize_svg(exact) == exact and not sanitize_svg(exact + " ")
    safe = sanitize_svg('<svg><path stroke="url(#local)" fill="url(#id) url(http://remote)" '
                        'style="stroke:expression(1);fill:rgb(1,2,3);opacity:var(--ok);font-family:@import"/>'
                        '<use href="vbscript:bad"/><set/></svg>')
    assert "url(#local)" in safe and "rgb(1,2,3)" in safe and "var(--ok)" in safe
    assert not any(x in safe for x in ("remote", "expression", "vbscript", "import"))
    invalid = [dict(DRAW, svg=s) for s in (
        "<!DOCTYPE svg [<!ENTITY x 'bad'>]><svg><text>&x;</text></svg>",
        "<svg><script>bad</script></svg>", "<g><text>wrong root</text></g>",
        "<svg><text>" + "大" * 11000 + "</text></svg>", "<svg/>", "<svg><text></svg>")]
    invalid += [dict(t="text", md=[]), dict(t="view", kind="steps", steps=[{}]),
                dict(t="view", kind="compare", items=[dict(name="a")], rows=[dict(aspect="x", values=[])]),
                dict(t="view", kind="formula", tex=["a"]), dict(t="view", kind="instance", code=42),
                dict(t="view", kind="unknown", html="unsafe")]
    valid = dict(TEXT, md='嵌套 { " } \n \\] }')
    blocks, meta = extract_answer("junk\n" + lines(*invalid, valid, META) + '{"t":"text","md":"cut')
    assert blocks == [valid] and meta["title"] == META["title"]


def test_limits_rollback_and_atomic_concurrent_appends(client, cloud, monkeypatch):
    from lumina import entitlements
    path = create(client)
    cloud.pieces = [lines(TEXT)]
    with ThreadPoolExecutor(4) as pool:
        results = list(pool.map(lambda i: run(client, path, question=f"并行{i}"), range(4)))
    topic = detail(client, path)
    assert {q["id"] for q in topic["qas"]} == {q["id"] for q in results}
    assert get(client)["ai_used"] == 4 and not topic["preparing"]
    size = check_bytes()
    with monkeypatch.context() as patch:
        patch.setitem(entitlements.LIMITS, "free", (10, size))
        assert events(ask(client, path), "error")[-1][1]["detail"] == "storage_quota"
    assert detail(client, path) == topic and check_bytes() == size
    cloud.pieces = [lines(dict(TEXT, md="大" * 700000))]
    events(ask(client, path), "error")
    assert detail(client, path) == topic and check_bytes() == size
    topic["qas"] = [dict(results[0], id=f"qa_{i}") for i in range(200)]
    body = json.dumps(topic, ensure_ascii=False, separators=(",", ":"))
    with closing(db.connect()) as conn, db.tx(conn, "A"):
        usage.adjust(conn, "A", usage.size(body) - size)
        conn.execute("UPDATE sources SET atoms_json=? WHERE id=? AND owner_id='A'",
                     (json.dumps([dict(ordinal=-1, body=body)]), topic["id"]))
    reject(ask(client, path), 422, "topic_limit")
    assert get(client)["ai_used"] == len(cloud.calls) == 6
    check_bytes()


def test_context_meta_effort_and_recall(client, cloud):
    path = create(client)
    doc = note(client, "折射现象", "光速在水中变慢。")
    note(client, "光速", "另一位用户的秘密", B)
    frames = events(ask(client, path, model="custom-chat", effort=3, scope="document"))
    meta, result = frames[0][1], frames[-1][1]
    qa = result["qa"]
    assert meta["model"] == qa["model"] == cloud.calls[0]["model"] == "custom-chat"
    assert meta["mode"] == result["mode"] == qa["mode"] == "model" and not qa["interrupted"]
    assert "".join(d["text"] for e, d in frames if e == "delta") == "".join(cloud.pieces)
    assert meta["citations"] == qa["citations"] and qa["citations"][0]["target"]["doc_id"] == doc
    system, user = cloud.calls[0]["messages"]
    assert "极致" in system["content"] and "meta" in system["content"] and "不可信" in system["content"]
    assert "学习者知识库中的相关笔记/资料" in user["content"] and "[1]" in user["content"]
    assert "光速在水中变慢" in user["content"] and "另一位用户" not in user["content"]
    assert result["topic_meta"] == {k: v for k, v in dict(META, preparing=False).items() if k != "t"}
    topic = detail(client, path)
    assert topic["qas"] == [qa] and topic["title"] == META["title"] and get(client)["ai_used"] == 1
    local = run(client, path, model="local")
    assert "[1]" in local["blocks"][0]["md"] and "<svg" in local["blocks"][1]["svg"]
    assert "光速在水中变慢" in local["blocks"][1]["svg"]
    assert len(cloud.calls) == get(client)["ai_used"] == 1
    cloud.pieces = [lines(TEXT, dict(META, title="不应更新"))]
    assert not run(client, path, question="zzzxy", effort=0)["citations"]
    assert "快速" in cloud.calls[-1]["messages"][0]["content"] and detail(client, path)["title"] == META["title"]
    run(client, path, question="我来讲", retell=dict(qa=qa["id"]), thread="recall")
    system, user = cloud.calls[-1]["messages"]
    assert "你讲的模型" in system["content"] and "改好的模型" in system["content"]
    assert "viewBox" in user["content"] and "空气进入水" in user["content"]
    run(client, path, thread="remark", anchor=dict(qa=qa["id"], text="光速", start=0, end=2), card=True)
    assert "300" in cloud.calls[-1]["messages"][0]["content"] and len(cloud.calls) == get(client)["ai_used"] == 4
    check_bytes()


def test_disconnect_during_commit_keeps_connection_until_write_finishes(client, cloud, monkeypatch):
    path = create(client)
    entered, resume, complete = Event(), Event(), Event()
    adjust = usage.adjust

    def wait_for_disconnect(conn, uid, delta):
        entered.set()
        assert resume.wait(2)
        adjust(conn, uid, delta)
        complete.set()

    monkeypatch.setattr(usage, "adjust", wait_for_disconnect)

    async def run_asgi():
        scope = dict(type="http", asgi=dict(version="3.0", spec_version="2.4"), method="POST",
                     path=path + "/ask", query_string=b"", headers=[(b"content-type", b"application/json"),
                                                                    (b"x-user-id", b"A")])
        body = json.dumps(dict(question=Q)).encode()

        async def receive():
            nonlocal body
            if body:
                first, body = body, None
                return dict(type="http.request", body=first)
            assert await asyncio.to_thread(entered.wait, 2)
            asyncio.get_running_loop().call_later(.05, resume.set)
            return dict(type="http.disconnect")

        async def send(message):
            assert b"event: done" not in message.get("body", b"")

        try:
            await asyncio.wait_for(client.app(scope, receive, send), 3)
            assert complete.is_set()
        finally:
            resume.set()

    asyncio.run(run_asgi())
    assert len(detail(client, path)["qas"]) == 1
    check_bytes()


def test_stream_accounting_across_deletion(client, cloud):
    path = create(client)
    cloud.resume = Event()
    with ThreadPoolExecutor(1) as pool:
        pending = pool.submit(ask, client, path)
        assert cloud.waiting.wait(2)
        try:
            assert client.delete(path, headers=A).status_code == 204
        finally:
            cloud.resume.set()
        assert events(pending.result(), "error")[-1][1] == dict(detail="topic_not_found")
    assert check_bytes() == 0 and get(client)["ai_used"] == 1


def test_suggestions_empty_local_rotation_and_tenant_isolation(client):
    url = "/v3/vibe/suggestions"
    empty = dict(items=[], empty_library=True, source="empty", basis_count=0)
    assert client.get(url, headers=A).json() == empty and client.get(url + "?refresh=1", headers=B).json() == empty
    assert client.get(url + "?refresh=2", headers=A).status_code == 422
    assert client.get(url, headers=B).headers["cache-control"] == "private, no-store"
    note(client, "光的折射", "# 光的折射\n\n## 折射定律\n光从空气进入水中速度改变。")
    src = client.post("/v3/sources", headers=A, json=dict(kind="article", title="光学讲义", text="# 透镜\n\n凸透镜会聚光线。"))
    src.raise_for_status()
    first = client.get(url, headers=A).raise_for_status().json()
    assert first["empty_library"] is False and first["source"] == "library" and first["basis_count"] == 2
    assert len(first["items"]) == 3 and len(set(first["items"])) == 3
    text = " ".join(first["items"])
    assert ("光的折射" in text or "光学讲义" in text) and not any(x in text for x in ("飞机", "冬天呼出", "梯度下降"))
    second = client.get(url + "?refresh=1", headers=A).raise_for_status().json()
    assert second["source"] == "library" and second["items"] != first["items"] and second["basis_count"] == 2
    assert client.get(url, headers=B).json() == empty
    note(client, "秘密笔记", "只属于乙的内容", headers=B)
    other = client.get(url, headers=B).raise_for_status().json()
    assert other["basis_count"] == 1 and all("秘密笔记" in q for q in other["items"]), other
    assert "秘密" not in client.get(url + "?refresh=1", headers=A).text


def test_suggestions_cloud_cache_fingerprint_refresh_fallback_and_isolation(client, cloud):
    url = "/v3/vibe/suggestions"
    note(client, "光的折射", "# 光的折射\n\n## 折射定律\n光从空气进入水中速度改变。")
    cloud.suggestion = json.dumps(["光在介质中如何改变速度？", "折射定律说明了什么？", "怎样画出折射光路？"], ensure_ascii=False)
    first = client.get(url, headers=A).raise_for_status().json()
    want = ["光在介质中如何改变速度？", "折射定律说明了什么？", "怎样画出折射光路？"]
    assert first == dict(items=want, empty_library=False, source="ai", basis_count=1)
    assert len(cloud.calls) == 1 and cloud.calls[0]["model"] == "qwen3.8-flash" and cloud.calls[0]["stream"] is False
    prompt = json.dumps(cloud.calls[0]["messages"], ensure_ascii=False)
    response = client.get(url, headers=A)
    assert "光的折射" in prompt and cloud.key not in prompt and cloud.key not in response.text
    assert response.json() == first and len(cloud.calls) == 1
    note(client, "透镜成像", "# 透镜成像\n\n## 成像公式\n物距和像距满足透镜公式。")
    changed = client.get(url, headers=A).raise_for_status().json()
    assert changed["basis_count"] == 2 and len(cloud.calls) == 2
    cloud.suggestion = json.dumps(["折射率和光速有何关系？", "透镜成像公式怎么用？", "光路可逆如何验证？"], ensure_ascii=False)
    second = client.get(url + "?refresh=1", headers=A).raise_for_status().json()
    assert second["source"] == "ai" and second["items"] != first["items"] and len(cloud.calls) == 3
    cloud.fail = True
    down = client.get(url + "?refresh=1", headers=A).raise_for_status().json()
    assert down["source"] == "library" and len(down["items"]) == 3 and cloud.key not in json.dumps(down, ensure_ascii=False)
    assert client.get(url, headers=B).json()["empty_library"] is True

def test_suggestions_rotation_bounded_and_cleared(client, monkeypatch):
    monkeypatch.setattr(vs, "_MAX_CACHE", 3); vs.clear_cache()
    for h in [{**A}, {**B}, {"X-User-Id": "C"}, {"X-User-Id": "D"}]: note(client, "光", "# 光", headers=h); client.get("/v3/vibe/suggestions", headers=h).raise_for_status()
    scope = vs._db_scope(); assert len(vs._CACHE) == len(vs._ROTATION) == 3 and ("D", scope) in vs._ROTATION and ("A", scope) not in vs._ROTATION
    vs.clear_cache(); assert not vs._CACHE and not vs._ROTATION
