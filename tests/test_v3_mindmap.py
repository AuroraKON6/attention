"""Independent mind-map projection tests: deterministic parser, tenant isolation, 300-node cap."""

from __future__ import annotations

from contextlib import closing

from fastapi import FastAPI
from fastapi.testclient import TestClient
import pytest

from lumina import adapters, db, graph_insight, mindmap
from lumina.subtitles import normalize_key


@pytest.fixture
def host(tmp_path, monkeypatch):
    monkeypatch.setenv("LUMINA_DB", str(tmp_path / "main.sqlite3"))
    monkeypatch.setenv("LUMINA_GRAPH_CACHE_DB", str(tmp_path / "r3-cache.sqlite3"))
    app = FastAPI()
    app.include_router(mindmap.router)
    app.include_router(graph_insight.router)
    with closing(db.connect()) as conn:
        db.init_db(conn)
    client = TestClient(app)
    return client, app


def seed(user: str, title: str, markdown: str, *, kind: str = "note", doc_id: str | None = None) -> str:
    doc_id = doc_id or db.new_id("doc_")
    with closing(db.connect()) as conn:
        db.ensure_user(conn, user)
        with db.tx(conn, user):
            conn.execute(
                "INSERT INTO documents(id,user_id,parent_id,kind,title,name_key,markdown,tags_json,links_json,rev,updated_at)"
                " VALUES(?,?,NULL,?,?,?,?,'[]','[]',1,?)",
                (doc_id, user, kind, title, normalize_key(title), markdown, db.fmt(db.now())))
    return doc_id


def test_mindmap_hierarchy_no_llm_and_tenant_isolation(host, monkeypatch):
    client, _ = host
    monkeypatch.setattr(adapters, "chat_text", lambda *a, **k: (_ for _ in ()).throw(AssertionError("must not call model")))
    markdown = (
        "# 深度学习笔记\n\n"
        "第一段介绍梯度下降与学习率。\n\n"
        "## 梯度下降\n\n"
        "沿负梯度方向迭代更新参数。\n\n"
        "### 学习率\n\n"
        "学习率过大容易震荡，过小收敛缓慢。\n\n"
        "```md\n# 代码块里的标题不是节点\n```\n\n"
        "## 反向传播\n\n"
        "反向传播用链式法则回传误差。\n"
    )
    doc = seed("A", "深度学习笔记", markdown)
    response = client.get("/v3/graph/mindmap", params={"doc_id": doc}, headers={"X-User-Id": "A"})
    assert response.status_code == 200
    data = response.json()
    assert data["doc_id"] == doc and data["rev"] == 1
    nodes = data["nodes"]
    ids = [node["id"] for node in nodes]
    assert data["root_id"] == data["root_id"] == nodes[0]["id"]
    assert nodes[0]["kind"] == "root" and nodes[0]["parent_id"] is None
    assert nodes[0]["title"] == "深度学习笔记"
    assert all(set(node) == {"id", "parent_id", "title", "summary", "block_id", "kind"} for node in nodes)
    assert len(ids) == len(set(ids))
    assert len(nodes) <= 300
    by_title = {node["title"]: node for node in nodes}
    assert "代码块里的标题不是节点" not in by_title
    assert by_title["梯度下降"]["parent_id"] == nodes[0]["id"]
    assert by_title["学习率"]["parent_id"] == by_title["梯度下降"]["id"]
    assert by_title["反向传播"]["parent_id"] == nodes[0]["id"]
    assert any(node["kind"] == "paragraph" and "负梯度" in node["summary"] for node in nodes)
    assert by_title["梯度下降"]["summary"].startswith("沿负梯度")
    id_set = set(ids)
    assert len(data["edges"]) == len(nodes) - 1
    for edge in data["edges"]:
        assert edge["type"] == "contains"
        assert edge["source"] in id_set and edge["target"] in id_set
        child = next(node for node in nodes if node["id"] == edge["target"])
        assert child["parent_id"] == edge["source"]
    assert all(node["block_id"].isdigit() for node in nodes)

    folder = seed("A", "文件夹", "", kind="folder")
    assert client.get("/v3/graph/mindmap", params={"doc_id": folder}, headers={"X-User-Id": "A"}).status_code == 404
    assert client.get("/v3/graph/mindmap", params={"doc_id": "doc_missing"}, headers={"X-User-Id": "A"}).status_code == 404
    other = seed("B", "别人的笔记", "# 私密\n\n不应被 A 读取。")
    assert client.get("/v3/graph/mindmap", params={"doc_id": other}, headers={"X-User-Id": "A"}).status_code == 404
    assert client.get("/v3/graph/mindmap", params={"doc_id": doc}, headers={"X-User-Id": "B"}).status_code == 404
    assert client.get("/v3/graph/mindmap", headers={"X-User-Id": "A"}).status_code == 422
    assert client.get("/v3/graph/mindmap", params={"doc_id": doc, "extra": "1"},
                      headers={"X-User-Id": "A"}).status_code == 200


def test_mindmap_caps_at_300_nodes(host, monkeypatch):
    client, _ = host
    monkeypatch.setattr(adapters, "chat_text", lambda *a, **k: (_ for _ in ()).throw(AssertionError("no model")))
    lines = ["# 巨型笔记", ""]
    for i in range(220):
        lines.extend([f"## 章节 {i}", "", f"这是第 {i} 段的核心内容，用于验证节点数量上限。"])
    doc = seed("A", "巨型笔记", "\n".join(lines) + "\n")
    data = client.get("/v3/graph/mindmap", params={"doc_id": doc}, headers={"X-User-Id": "A"}).json()
    assert len(data["nodes"]) == 300
    assert len(data["edges"]) == 299
    ids = {node["id"] for node in data["nodes"]}
    assert len(ids) == 300
    assert all(edge["source"] in ids and edge["target"] in ids for edge in data["edges"])
    assert all(node["parent_id"] is None or node["parent_id"] in ids for node in data["nodes"])


def test_empty_note_still_returns_root(host):
    client, _ = host
    doc = seed("A", "空白笔记", "")
    data = client.get("/v3/graph/mindmap", params={"doc_id": doc}, headers={"X-User-Id": "A"}).json()
    assert data["nodes"] == [{"id": "n0", "parent_id": None, "title": "空白笔记",
                              "summary": "", "block_id": "0", "kind": "root"}]
    assert data["edges"] == []
