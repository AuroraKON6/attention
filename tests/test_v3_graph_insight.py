"""Graph insight tests: grounded citations, caching, in-flight merging, failures, TTL/LRU."""

from __future__ import annotations

import json
import os
import stat
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing

from fastapi import FastAPI
from fastapi.testclient import TestClient
import pytest

from lumina import adapters, db, graph_cache, graph_insight, mindmap
from lumina.subtitles import normalize_key

A = {"X-User-Id": "A"}
B = {"X-User-Id": "B"}


@pytest.fixture
def host(tmp_path, monkeypatch):
    monkeypatch.setenv("LUMINA_DB", str(tmp_path / "main.sqlite3"))
    monkeypatch.setenv("LUMINA_GRAPH_CACHE_DB", str(tmp_path / "r3-cache.sqlite3"))
    monkeypatch.setenv("DASHSCOPE_API_KEY", "test-secret-key")
    monkeypatch.setenv("DASHSCOPE_BASE_URL", "https://llm.invalid/v1")
    monkeypatch.setenv("BAILIAN_CHAT_MODEL", "qwen-plus")
    app = FastAPI()
    app.include_router(mindmap.router)
    app.include_router(graph_insight.router)
    with closing(db.connect()) as conn:
        db.init_db(conn)
    calls = []

    def fake(messages, *, json_object=False, model=None):
        calls.append({"messages": messages, "model": model})
        return "## 直觉类比\n\n梯度下降像下山。\n\n## 适用边界\n\n学习率需要调小。[99]"
    monkeypatch.setattr(adapters, "chat_text", fake)
    graph_insight._INFLIGHT.clear()
    client = TestClient(app)
    yield {"client": client, "app": app, "calls": calls, "dir": tmp_path}
    graph_insight._INFLIGHT.clear()


def seed(user: str, title: str, markdown: str, *, doc_id: str | None = None) -> str:
    doc_id = doc_id or db.new_id("doc_")
    with closing(db.connect()) as conn:
        db.ensure_user(conn, user)
        with db.tx(conn, user):
            conn.execute(
                "INSERT INTO documents(id,user_id,parent_id,kind,title,name_key,markdown,tags_json,links_json,rev,updated_at)"
                " VALUES(?,?,NULL,'note',?,?,?,'[]','[]',1,?)",
                (doc_id, user, title, normalize_key(title), markdown, db.fmt(db.now())))
    return doc_id


def used(user: str) -> int:
    with closing(db.connect()) as conn:
        row = conn.execute("SELECT ai_used FROM users WHERE id=?", (user,)).fetchone()
        return int(row["ai_used"] if row else 0)


def note(n=0):
    markdown = (
        "# 优化方法\n\n"
        "梯度下降沿负梯度方向迭代更新参数。\n\n"
        "## 学习率\n\n"
        "学习率决定每一步的步长大小。\n\n"
        "### 衰减策略\n\n"
        "步长随训练进程逐步减小。\n\n"
        "## 动量法\n\n"
        "动量法积累历史梯度方向以越过平缓区。\n"
    )
    return f"优化笔记{n}", markdown


def mindmap_of(client, doc_id, headers=A):
    return client.get("/v3/graph/mindmap", params={"doc_id": doc_id}, headers=headers).raise_for_status().json()


def test_explain_cache_citations_quota_and_separate_cache_db(host):
    client = host["client"]
    title, markdown = note()
    doc = seed("A", title, markdown)
    graph = mindmap_of(client, doc)
    by_title = {node["title"]: node for node in graph["nodes"]}
    target = by_title["学习率"]
    body = {"view": "note", "doc_id": doc, "rev": 1, "node_ids": [target["id"]]}
    first = client.post("/v3/graph/insight", headers=A, json=body)
    assert first.status_code == 200, first.text
    data = first.json()
    assert data["cached"] is False and data["kind"] == "explain"
    assert "直觉类比" in data["markdown"] and "[99]" in data["markdown"]
    assert len(data["cache_key"]) == 64
    assert data["citations"], "server must construct real citations"
    blocks = {node["block_id"] for node in graph["nodes"]}
    for citation in data["citations"]:
        assert set(citation) == {"doc_id", "block_id", "label"}
        assert citation["doc_id"] == doc
        assert citation["block_id"] in blocks
        assert citation["label"] in by_title or citation["label"] == graph["nodes"][0]["title"]
    assert any(citation["label"] == "学习率" for citation in data["citations"])
    assert len(host["calls"]) == 1 and used("A") == 1
    prompt = json.dumps(host["calls"][0]["messages"], ensure_ascii=False)
    for phrase in ("直觉", "类比", "异同", "因果", "边界", "不要复述"):
        assert phrase in prompt

    again = client.post("/v3/graph/insight", headers=A, json=body).json()
    assert again["cached"] is True
    assert again["cache_key"] == data["cache_key"]
    assert again["markdown"] == data["markdown"]
    assert again["citations"] == data["citations"]
    assert len(host["calls"]) == 1 and used("A") == 1, "cache hit must not call model or reserve quota"

    # The cache lives in its own SQLite file and never creates a table in the main DB.
    cache_path = host["dir"] / "r3-cache.sqlite3"
    assert cache_path.is_file()
    if os.name != "nt":
        assert stat.S_IMODE(cache_path.stat().st_mode) == 0o600
    with closing(db.connect()) as conn:
        main_tables = {r["name"] for r in conn.execute("SELECT name FROM sqlite_master WHERE type='table'")}
    assert "graph_insight_cache" not in main_tables
    with closing(db.connect(cache_path)) as conn:
        rows = conn.execute("SELECT cache_key,created_at,last_used_at,length(response_json) AS n"
                            " FROM graph_insight_cache WHERE user_id='A'").fetchall()
    assert len(rows) == 1 and rows[0]["cache_key"] == data["cache_key"]
    assert rows[0]["n"] < graph_cache.MAX_BYTES

    # Follow-up question changes the key, reaches the prompt, and calls the model once more.
    ask = client.post("/v3/graph/insight", headers=A, json={**body, "question": "举个生活中的例子"}).json()
    assert ask["cached"] is False and ask["cache_key"] != data["cache_key"]
    assert len(host["calls"]) == 2 and used("A") == 2
    assert "举个生活中的例子" in json.dumps(host["calls"][1]["messages"], ensure_ascii=False)

    # Explicit model override must be a configured model and is part of the cache key.
    bad = client.post("/v3/graph/insight", headers=A, json={**body, "model": "not-a-model"})
    assert bad.status_code == 422
    other_model = client.post("/v3/graph/insight", headers=A, json={**body, "model": "qwen-max"})
    assert other_model.status_code == 200
    assert other_model.json()["cached"] is False
    assert other_model.json()["cache_key"] != data["cache_key"]
    assert host["calls"][-1]["model"] == "qwen-max"
    assert used("A") == 3


def test_compare_grounded_pair_and_order_independent_key(host):
    client = host["client"]
    title, markdown = note()
    doc = seed("A", title, markdown)
    graph = mindmap_of(client, doc)
    by_title = {node["title"]: node for node in graph["nodes"]}
    pair = [by_title["学习率"]["id"], by_title["动量法"]["id"]]
    response = client.post("/v3/graph/insight", headers=A,
                           json={"view": "note", "doc_id": doc, "rev": 1, "node_ids": pair})
    assert response.status_code == 200
    data = response.json()
    assert data["kind"] == "compare"
    labels = [citation["label"] for citation in data["citations"]]
    assert "学习率" in labels and "动量法" in labels
    prompt = json.dumps(host["calls"][0]["messages"], ensure_ascii=False)
    assert "学习率" in prompt and "动量法" in prompt and "相同点" in prompt and "差异" in prompt
    assert used("A") == 1

    reversed_response = client.post("/v3/graph/insight", headers=A,
                                    json={"view": "note", "doc_id": doc, "rev": 1, "node_ids": pair[::-1]})
    assert reversed_response.status_code == 200
    assert reversed_response.json()["cached"] is True
    assert reversed_response.json()["cache_key"] == data["cache_key"]
    assert len(host["calls"]) == 1 and used("A") == 1


def test_same_key_concurrent_requests_merge_inflight(host):
    client = host["client"]
    title, markdown = note()
    doc = seed("A", title, markdown)
    graph = mindmap_of(client, doc)
    target = next(node for node in graph["nodes"] if node["title"] == "学习率")
    body = {"view": "note", "doc_id": doc, "rev": 1, "node_ids": [target["id"]]}
    calls = []
    lock = threading.Lock()

    def slow(messages, *, json_object=False, model=None):
        with lock:
            calls.append(model)
        time.sleep(0.35)
        return "## 并发\n\n只应调用一次模型。"

    adapters.chat_text = slow
    barrier = threading.Barrier(2)

    def request():
        with TestClient(host["app"]) as local:
            barrier.wait()
            return local.post("/v3/graph/insight", headers=A, json=body)

    with ThreadPoolExecutor(max_workers=2) as pool:
        futures = [pool.submit(request), pool.submit(request)]
        responses = [future.result(timeout=10) for future in futures]
    assert all(response.status_code == 200 for response in responses), [r.text for r in responses]
    bodies = [response.json() for response in responses]
    assert len(calls) == 1, "concurrent identical requests must share one model call"
    assert used("A") == 1, "quota must be reserved only once"
    assert bodies[0]["markdown"] == bodies[1]["markdown"]
    assert bodies[0]["cache_key"] == bodies[1]["cache_key"]
    assert any(body["cached"] is False for body in bodies)
    third = client.post("/v3/graph/insight", headers=A, json=body).json()
    assert third["cached"] is True and len(calls) == 1 and used("A") == 1


def test_model_failure_and_leaked_secret_never_cache(host, monkeypatch):
    client = host["client"]
    title, markdown = note()
    doc = seed("A", title, markdown)
    graph = mindmap_of(client, doc)
    target = next(node for node in graph["nodes"] if node["title"] == "动量法")
    body = {"view": "note", "doc_id": doc, "rev": 1, "node_ids": [target["id"]]}
    original = adapters.chat_text

    def boom(*args, **kwargs):
        raise adapters.AdapterError("upstream_failed")

    monkeypatch.setattr(adapters, "chat_text", boom)
    failed = client.post("/v3/graph/insight", headers=A, json=body)
    assert failed.status_code == 502 and failed.json() == {"detail": "upstream_failed"}
    assert used("A") == 1
    with closing(db.connect(graph_cache.database_path())) as conn:
        assert conn.execute("SELECT COUNT(*) AS n FROM graph_insight_cache").fetchone()["n"] == 0

    def explode(*args, **kwargs):
        raise RuntimeError("unexpected upstream crash")

    monkeypatch.setattr(adapters, "chat_text", explode)
    crashed = client.post("/v3/graph/insight", headers=A, json=body)
    assert crashed.status_code == 502 and crashed.json() == {"detail": "upstream_failed"}
    with closing(db.connect(graph_cache.database_path())) as conn:
        assert conn.execute("SELECT COUNT(*) AS n FROM graph_insight_cache").fetchone()["n"] == 0

    def leaky(*args, **kwargs):
        return "泄漏密钥 " + "test-secret-key"

    monkeypatch.setattr(adapters, "chat_text", leaky)
    leaked = client.post("/v3/graph/insight", headers=A, json=body)
    assert leaked.status_code == 502
    with closing(db.connect(graph_cache.database_path())) as conn:
        assert conn.execute("SELECT COUNT(*) AS n FROM graph_insight_cache").fetchone()["n"] == 0

    monkeypatch.setattr(adapters, "chat_text", original)
    ok = client.post("/v3/graph/insight", headers=A, json=body).json()
    assert ok["cached"] is False
    assert len(host["calls"]) >= 1
    assert client.post("/v3/graph/insight", headers=A, json=body).json()["cached"] is True


def test_validation_tenant_isolation_library_view_and_unlimited(host, monkeypatch):
    client = host["client"]
    title, markdown = note()
    doc = seed("A", title, markdown)
    other_doc = seed("B", title, markdown)
    graph = mindmap_of(client, doc)
    node_id = graph["nodes"][1]["id"]
    headers_ok = {"view": "note", "doc_id": doc, "rev": 1, "node_ids": [node_id]}
    assert client.post("/v3/graph/insight", headers=B, json=headers_ok).status_code == 404
    assert client.post("/v3/graph/insight", headers=A,
                       json={**headers_ok, "node_ids": ["n999"]}).status_code == 404
    assert client.post("/v3/graph/insight", headers=A,
                       json={**headers_ok, "doc_id": None}).status_code == 422
    assert client.post("/v3/graph/insight", headers=A,
                       json={**headers_ok, "node_ids": [node_id, node_id]}).status_code == 422
    assert client.post("/v3/graph/insight", headers=A,
                       json={**headers_ok, "node_ids": [node_id, "n1", "n2"]}).status_code == 422
    assert client.post("/v3/graph/insight", headers=A,
                       json={**headers_ok, "extra": True}).status_code == 422
    assert client.post("/v3/graph/insight", headers=A,
                       json={**headers_ok, "rev": 99}).status_code == 409
    assert client.post("/v3/graph/insight", headers=B,
                       json={"view": "library", "node_ids": [doc]}).status_code == 404
    assert client.post("/v3/graph/insight", headers=B,
                       json={"view": "library", "node_ids": [other_doc]}).status_code == 200
    library = client.post("/v3/graph/insight", headers=A,
                          json={"view": "library", "node_ids": [doc]}).json()
    assert library["kind"] == "explain" and library["citations"][0]["doc_id"] == doc
    assert used("A") == 1 and used("B") == 1, "cache keys are isolated per user"

    monkeypatch.setenv("LUMINA_AUTH_USER_ID", "A")
    monkeypatch.setenv("LUMINA_AI_UNLIMITED", "1")
    night = seed("A", "无限账号", "# 无限\n\n测试无限额度。")
    unlimited = client.post("/v3/graph/insight", headers=A,
                            json={"view": "note", "doc_id": night, "rev": 1, "node_ids": ["n0"]})
    assert unlimited.status_code == 200
    assert used("A") == 1, "ai_unlimited accounts must not consume daily quota"


def test_unconfigured_model_fails_without_cache(host, monkeypatch):
    client = host["client"]
    title, markdown = note()
    doc = seed("A", title, markdown)
    monkeypatch.setattr(adapters, "chat_text", graph_insight._DEFAULT_CHAT)
    monkeypatch.delenv("DASHSCOPE_API_KEY", raising=False)
    monkeypatch.delenv("DASHSCOPE_BASE_URL", raising=False)
    monkeypatch.delenv("BAILIAN_CHAT_MODEL", raising=False)
    response = client.post("/v3/graph/insight", headers=A,
                           json={"view": "note", "doc_id": doc, "rev": 1, "node_ids": ["n0"]})
    assert response.status_code == 503 and response.json() == {"detail": "model_unconfigured"}
    with closing(db.connect(graph_cache.database_path())) as conn:
        assert conn.execute("SELECT COUNT(*) AS n FROM graph_insight_cache").fetchone()["n"] == 0


def test_cache_ttl_lru_cap_and_size_limit(host, clock):
    assert graph_cache.database_path().endswith("r3-cache.sqlite3")
    assert graph_cache.put("U", "long", {"text": "ok"}) is True
    assert graph_cache.get("U", "long") == {"text": "ok"}
    clock.advance(days=29)
    assert graph_cache.get("U", "long") == {"text": "ok"}
    clock.advance(days=2)
    assert graph_cache.get("U", "long") is None
    with closing(db.connect(graph_cache.database_path())) as conn:
        assert conn.execute("SELECT COUNT(*) AS n FROM graph_insight_cache").fetchone()["n"] == 0

    for index in range(256):
        clock.advance(seconds=1)
        assert graph_cache.put("U", f"k{index:03d}", {"i": index}) is True
    clock.advance(seconds=1)
    assert graph_cache.get("U", "k000") == {"i": 0}  # touch the oldest entry
    clock.advance(seconds=1)
    assert graph_cache.put("U", "newest", {"i": 999}) is True
    with closing(db.connect(graph_cache.database_path())) as conn:
        keys = {row["cache_key"] for row in conn.execute(
            "SELECT cache_key FROM graph_insight_cache WHERE user_id='U'")}
    assert len(keys) == graph_cache.MAX_ENTRIES == 256
    assert "k000" in keys and "newest" in keys and "k001" not in keys

    small = "a" * (graph_cache.MAX_BYTES - 20)
    assert graph_cache.put("U", "fits", {"x": small}) is True
    assert graph_cache.put("U", "too-big", {"x": small + "b" * 100}) is False
    with closing(db.connect(graph_cache.database_path())) as conn:
        row = conn.execute("SELECT COUNT(*) AS n FROM graph_insight_cache WHERE cache_key='too-big'").fetchone()
    assert row["n"] == 0
    if os.name != "nt":
        assert stat.S_IMODE(os.stat(graph_cache.database_path()).st_mode) == 0o600
