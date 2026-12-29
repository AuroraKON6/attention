"""Read the graph through the same public endpoints used to populate the library."""

import json
import os
import re
import secrets
from collections import Counter
from contextlib import closing
from time import perf_counter
from urllib.parse import urlsplit

import pytest

from conftest import A, B, import_course
from lumina import article, db, knowledge_graph, links, usage
from scripts.verify_v3_w2 import BILI, RECT, VTT, pdf_fixture, pdf_parts


@pytest.fixture(autouse=True)
def private(tmp_path, monkeypatch):
    monkeypatch.setenv("LUMINA_LIBRARY_DIR", str(tmp_path / "objects"))
    if base := os.getenv("LUMINA_E2E_PG_URL"):
        assert urlsplit(base).hostname == "127.0.0.1" and not urlsplit(base).query
        schema = "graph_" + secrets.token_hex(8)
        with closing(db.connect(base)) as conn:
            conn.execute(f"CREATE SCHEMA {schema}")
            monkeypatch.setenv("LUMINA_DATABASE_URL", base + "?options=-csearch_path%3D" + schema)
            try:
                yield
            finally:
                conn.execute(f"DROP SCHEMA {schema} CASCADE")
    else:
        yield


def create(client, title, markdown="", *, headers=A, **fields):
    payload = {"kind": "note", "title": title, "markdown": markdown, **fields}
    return client.post("/v3/documents", headers=headers, json=payload).raise_for_status().json()["id"]


def read(client, headers=A, **filters):
    response = client.get("/v3/graph", headers=headers, params=filters).raise_for_status()
    assert response.headers["cache-control"] == "private, no-store"
    result = response.json()
    ids = {n["id"] for n in result["nodes"]}
    assert len(ids) == len(result["nodes"])
    assert all(e["source"] in ids and e["target"] in ids for e in result["edges"])
    assert result["stats"]["links"] == len(result["edges"])
    incoming = Counter(e["target"] for e in result["edges"])
    outgoing = Counter(e["source"] for e in result["edges"])
    for n in result["nodes"]:
        assert n["in_degree"] == incoming[n["id"]]
        assert n["out_degree"] == outgoing[n["id"]]
        assert n["degree"] == n["in_degree"] + n["out_degree"]
    return result


def test_empty_and_invalid(client):
    assert read(client) == dict(nodes=[], edges=[], tags=[], folders=[],
                                stats=dict(documents=0, sources=0, concepts=0, links=0, tags=0))
    for query in ("kind=bad", "user_id=B"):
        assert client.get("/v3/graph?" + query, headers=A).status_code == 422
    assert client.get("/v3/graph").status_code == 422


def test_projection_uses_tree_and_exact_links_and_filters(client):
    root = create(client, "物理", kind="folder")
    child = create(client, "波动", kind="folder", parent_id=root)
    first = create(client, "透镜", "焦距 Lens", tags=["Optics"], parent_id=child)
    other = create(client, "透镜")
    main = create(client, "光学", "[[透镜]] [[物理/波动/透镜|焦距]] [[物理/波动/透镜]] "
                  "[[失效]] \x60[[/透镜]]\x60 ![[/透镜]]", tags=["ＯＰＴＩＣＳ", "物理"], parent_id=root)
    graph = read(client)
    assert graph["stats"] == dict(documents=3, tags=2, sources=0, concepts=0, links=1)
    assert graph["edges"] == [dict(type="wikilink", source=main, target=first)]
    nodes = {n["id"]: n for n in graph["nodes"]}
    assert nodes[first]["folder_path"] == "物理/波动"
    assert nodes[first]["folder_ids"] == [root, child]
    assert nodes[first]["word_count"] == 3
    assert nodes[first]["in_degree"] == nodes[main]["out_degree"] == 1
    assert nodes[other]["in_degree"] == 0
    assert set(nodes["tag:optics"]["document_ids"]) == {first, main}
    assert {f["path"] for f in graph["folders"]} == {"物理", "物理/波动"}
    assert len(graph["tags"]) == 2
    for fields in (dict(folder_id=root), dict(tag=" optics ")):
        filtered = read(client, kind="document", **fields)
        assert {n["id"] for n in filtered["nodes"]} == {first, main}
        assert filtered["edges"] == graph["edges"]
    sub = read(client, kind="document", folder_id=child, tag="Optics")
    assert [n["id"] for n in sub["nodes"]] == [first]
    assert not sub["edges"] and sub["nodes"][0]["in_degree"] == 0
    assert not read(client, folder_id=child, tag="物理")["nodes"]
    assert not read(client, kind="source")["nodes"]


@pytest.fixture
def citations(client, monkeypatch):
    async def fetch(url):
        return url, (b"<html><article><h1>Optics</h1><p>Lens optics and principles of refraction.</p>"
                     b"<p>In particular, angles determine the final outcome.</p></article></html>")

    monkeypatch.setattr(article, "fetch", fetch)
    result = {}
    for kind, body in [
        ("pdf", pdf_parts(*pdf_fixture(2))),
        ("article", {"json": dict(kind="article", url="https://news.example")}),
        ("video", {"json": dict(kind="video", url=BILI, text=VTT)}),
    ]:
        src = client.post("/v3/sources", headers=A, **body).raise_for_status().json()
        sid = src["source_id"]
        units = client.get(f"/v3/sources/{sid}/units", headers=A).json()["items"]
        unit = next(u for u in units if kind != "article" or u["body"].startswith("Lens"))
        anchor = dict(v=1, snapshot_hash=src["snapshot_hash"], type=kind)
        if kind == "video":
            anchor.update(start_ms=1241, end_ms=3905, cue_index=1, clock="cue")
            quote = "Refraction"
        else:
            anchor.update(unit["locator"], **{"from": 0, "to": 4})
            if kind == "pdf":
                anchor.update(rects=RECT)
            quote = unit["body"][:4]
        data = dict(source_id=sid, node_id=unit["node_id"], client_id=kind, anchor=anchor, quote=quote)
        result[kind] = client.post("/v3/annotations", headers=A, json=data).raise_for_status().json()
    return result


def test_real_citations_deduplicate_and_keep_replay_ids(client, citations):
    pdf = citations["pdf"]
    markdown = "\n\n".join(c["markdown"] for c in citations.values())
    doc = create(client, "折射", markdown + f"\n![截图](lumina://annotation/{pdf['id']}/image)", tags=["波"])
    url = "lumina://annotation/" + pdf["id"]
    create(client, "示例代码", f"\x60[代码]({url})\x60 [错误]({url}/other)\n~~~\n{url}\n~~~")
    graph = read(client)
    sources = {n["kind"]: n for n in graph["nodes"] if n["type"] == "source"}
    assert sources.keys() == citations.keys()
    citations_only = [e for e in graph["edges"] if e["type"] == "citation"]
    assert len(citations_only) == 3
    assert [e for e in graph["edges"] if e["type"] != "citation"] == [
        dict(type="belongs", source=n["source_id"], target=n["id"])
        for n in graph["nodes"] if n["type"] == "concept"]
    for kind, ann in citations.items():
        assert sources[kind]["id"] == ann["source_id"]
        assert sources[kind]["annotation_count"] == 1
        assert dict(type="citation", source=doc, target=ann["source_id"],
                    annotation_ids=[ann["id"]]) in graph["edges"]
    assert read(client, tag="波")["edges"] == citations_only
    assert read(client, kind="source")["stats"]["sources"] == 3
    assert all(n["source_id"] == citations["video"]["source_id"] for n in read(client, kind="concept")["nodes"])


def test_concept_prerequisites_match_legacy_and_review_status(client, clock):
    import_course(client).raise_for_status()
    legacy = client.get("/graph", headers=A).json()
    resolved = [e for e in legacy["edges"] if e["from_id"]]
    assert resolved
    data = read(client, kind="concept")
    assert all(n["type"] == "concept" and n["due"] and n["mastery"] == 0 for n in data["nodes"])
    assert data["stats"]["concepts"] == 3
    assert data["edges"] == [dict(type="prereq", source=e["from_id"], target=e["to_id"]) for e in resolved]
    nid = resolved[0]["from_id"]
    client.post(f"/reviews/{nid}/rate", headers=A, json={"rating": 3}).raise_for_status()
    node = next(n for n in read(client)["nodes"] if n["id"] == nid)
    assert not node["due"] and node["mastery"] == 1
    clock.advance(days=3)
    node = next(n for n in read(client)["nodes"] if n["id"] == nid)
    assert node["due"] and 0 < node["mastery"] < 1


def test_tenant_isolation_even_with_guessed_references_and_inconsistent_owner(client, citations):
    folder = create(client, "私人文件夹", kind="folder")
    create(client, "私人笔记", tags=["私有标签"], parent_id=folder)
    import_course(client).raise_for_status()
    assert not read(client, B)["nodes"]
    pdf = citations["pdf"]
    create(client, "测试", f"[[私人笔记]] [猜测](lumina://annotation/{pdf['id']})", headers=B)
    assert client.get("/v3/graph", params={"folder_id": folder}, headers=B).status_code == 404
    assert not read(client, B, tag="私有标签")["nodes"]
    # Simulate a stale node pointing at a private source in a migrated database.
    with closing(db.connect()) as conn, db.tx(conn, "B"):
        conn.execute("INSERT INTO nodes(id,user_id,source_id,ordinal,concept_key,body,next_review_at)"
                     " VALUES('bad','B',?,0,'wrong','private',?)", (pdf["source_id"], db.fmt(db.now())))
    graph = read(client, B)
    assert graph["stats"] == dict(documents=1, sources=0, concepts=0, links=0, tags=0)
    assert not graph["folders"] and not graph["tags"]
    assert pdf["id"] not in str(graph) and pdf["source_id"] not in str(graph)
    # A shared public course can have a different node and prerequisite set for B.
    import_course(client, B, requires={"1": []}).raise_for_status()
    graph_b = read(client, B)
    assert graph_b["edges"] == [dict(type="belongs", source=n["source_id"], target=n["id"])
                                for n in graph_b["nodes"] if n["type"] == "concept"]
    assert len(graph_b["edges"]) == 3
    assert graph_b["stats"]["sources"] == 1
    assert {n["id"] for n in read(client, B, kind="concept")["nodes"]}.isdisjoint(
        n["id"] for n in read(client, kind="concept")["nodes"])


def upload(client, title, text, kind="text"):
    return client.post("/sources", headers=A, json=dict(kind=kind, title=title, text=text)).raise_for_status().json()


@pytest.mark.parametrize("kind", ["text", "markdown"])
def test_concepts_ignore_only_old_noise_and_keep_parent(client, kind):
    noise = ["工作目录是 /users/foo", "请先读以下文件", "1. 绑定。用本地夹具把所有环节彻底接通并验证实际请求。",
             "操作步骤", "第十步", "目录", "来自 /var/config", r"C:\work\plan", "这是超过二十五个字的长段落开头，旧解析器曾经把它截断塞入概念列表。"]
    upload(client, "旧导入", "\n\n".join(noise), kind)
    upload(client, "机器学习", "梯度下降：更新参数。\n\n反向传播：沿链求导。\n\n偏导数：固定其他自变量。", kind)
    for title in ("复习 · 明确收录", "复述 · 手动复述"):
        upload(client, title, "操作步骤：明确加入。", kind)
    upload(client, "课程", "[0-60] 第一步：准备。", "course")
    graph = read(client)
    concepts = read(client, kind="concept")["nodes"]
    assert sorted(n["title"] for n in concepts) == sorted(["梯度下降", "反向传播", "偏导数", "操作步骤", "操作步骤", "第一步"])
    assert graph["stats"]["sources"] == 5
    assert [e for e in graph["edges"] if e["type"] == "belongs"] == [
        dict(type="belongs", source=n["source_id"], target=n["id"]) for n in concepts]
    idx = client.post("/v3/graph/index-note", headers=A).raise_for_status().json()
    assert idx["concepts"] == 6
    body = client.get("/v3/documents/" + idx["doc_id"], headers=A).json()["markdown"]
    assert "旧导入" in body and "梯度下降" in body and "工作目录" not in body


def test_related_uses_complete_words_and_caps_both_endpoints(client):
    upload(client, "模型训练", "梯度下降：参数更新。\n\nloss：衡量偏差。")
    titles = ["优化器", "反向推导", "高阶导数", "初始条件", "自适应", "动量法", "随机性", "训练循环"]
    notes = [create(client, t, "[[优化器]]" if i == 1 else "", tags=["ＡＩ" if i else "ai"])
             for i, t in enumerate(titles)]
    match = create(client, "模型训练", "梯度下降 的步长决定梯度下降的收敛速度。")
    partial = create(client, "lossless", "glossary lossless")
    direct = create(client, "梯度下降推导")
    graph = read(client)
    assert graph == read(client)
    nodes = {n["id"]: n for n in graph["nodes"]}
    pairs = set()
    counts = Counter()
    for edge in graph["edges"]:
        pair = frozenset([edge["source"], edge["target"]])
        assert len(pair) == 2 and pair not in pairs
        pairs.add(pair)
        if edge["type"] == "related":
            counts.update(pair)
            assert 0 < edge["weight"] <= 1 and edge["reason"]
    assert max(counts.values()) == 3
    assert counts[match] == 2 and counts[partial] == 0 and counts[direct] == 1
    assert sum(counts[n] for n in notes) >= 12
    assert any({nodes[k]["type"] for k in p} == {"source", "document"} and match in p for p in pairs)
    assert all(n["type"] != "concept" or {n["id"], n["source_id"]} in pairs for n in nodes.values())


def totals():
    with closing(db.connect()) as conn:
        row = conn.execute("SELECT storage_bytes,ai_used FROM users WHERE id='A'").fetchone()
        assert row["storage_bytes"] == usage.recount(conn, "A")
        return row["storage_bytes"], row["ai_used"]


def test_index_note_projection_revision_quota_and_privacy(client):
    folder = create(client, "手册", kind="folder")
    a = create(client, "同名", tags=["中文", "标签\n[[不存在]]"])
    b = create(client, "同名", parent_id=folder)
    c = create(client, "独立笔记", parent_id=folder)
    create(client, "乙私有笔记", headers=B)
    upload(client, "微积分", "偏导数：固定其他自变量。")
    endpoint = "/v3/graph/index-note"
    before, ai = totals()
    result = client.post(endpoint, headers=A)
    assert result.status_code == 201
    doc = result.json()["doc_id"]
    path = "/v3/documents/" + doc
    assert result.json() == dict(doc_id=doc, title="知识库索引", created=True, linked_notes=3, sources=1, concepts=1)
    original = client.get(path, headers=A).json()
    body = original["markdown"]
    assert original["rev"] == 1 and original["parent_id"] is None and original["kind"] == "note"
    assert body.startswith("# 知识库索引\n") and "## 笔记" in body and "## 原始资料" in body and "## 核心概念" in body
    assert all(t in body for t in ("[[/同名]]", "[[手册/同名]]", "[[独立笔记]]", "#中文", "微积分", "偏导数"))
    assert "乙私有笔记" not in body
    assert totals() == (before + usage.size(body), ai)
    outgoing = client.get(path + "/links", headers=A).json()["items"]
    assert len(outgoing) == 3 and {link["target_id"] for link in outgoing} == {a, b, c}
    assert {e["target"] for e in read(client)["edges"] if e["source"] == doc and e["type"] == "wikilink"} == {a, b, c}
    assert client.get(path, headers=B).status_code == 404
    assert client.post(endpoint + "?user_id=A", headers=B).status_code == 422
    other = client.post(endpoint, headers=B).json()
    assert other["doc_id"] != doc and other["linked_notes"] == 1 and other["concepts"] == other["sources"] == 0
    client.patch(path, headers=A, json=dict(base_rev=1, markdown="旧稿" * 500, tags=["保留"])).raise_for_status()
    assert totals() == (before + usage.size("旧稿" * 500), ai)
    for rev in (3, 4):
        update = client.post(endpoint, headers=A)
        assert update.status_code == 200 and update.json() == {**result.json(), "created": False}
        saved = client.get(path, headers=A).json()
        assert saved["rev"] == rev and saved["markdown"] == body and saved["tags"] == ["保留"]
        assert totals() == (before + usage.size(body), ai)


def test_index_name_conflict_and_atomic_storage_rollback(client):
    create(client, "知识库索引", kind="folder")
    endpoint = "/v3/graph/index-note"
    assert client.post(endpoint, headers=A).status_code == 409
    assert not read(client)["nodes"]
    folder = create(client, "子目录", kind="folder", headers=B)
    nested = create(client, "知识库索引", parent_id=folder, headers=B)
    ref = create(client, "导航", "[[知识库索引]]", headers=B)
    with closing(db.connect()) as conn, db.tx(conn, "B"):
        conn.execute("UPDATE users SET storage_bytes=2000000000 WHERE id='B'")
    assert client.post(endpoint, headers=B).status_code == 429
    assert read(client, B)["stats"]["documents"] == 2
    with closing(db.connect()) as conn, db.tx(conn, "B"):
        conn.execute("UPDATE users SET storage_bytes=? WHERE id='B'", (usage.recount(conn, "B"),))
    doc = client.post(endpoint, headers=B).raise_for_status().json()["doc_id"]
    assert doc != nested
    assert client.get("/v3/documents/" + ref + "/links", headers=B).json()["items"][0]["target_id"] == nested
    assert client.get("/v3/documents/" + doc + "/links", headers=B).json()["items"][0]["target_id"] in (ref, nested)


def test_refresh_index_projects_current_titles_and_offsets_after_each_mutation(client):
    endpoint = "/v3/graph/index-note"
    first = create(client, "基础", tags=["阅读📖"])
    index = client.post(endpoint, headers=A).raise_for_status().json()["doc_id"]
    path = "/v3/documents/" + index

    def refresh(expected):
        old = client.get(path, headers=A).json()
        before, ai = totals()
        response = client.post(endpoint, headers=A)
        assert response.status_code == 200 and response.json()["doc_id"] == index
        assert response.json()["linked_notes"] == len(expected)
        saved = client.get(path, headers=A).json()
        assert saved["rev"] == old["rev"] + 1
        text = saved["markdown"]
        assert totals() == (before + usage.size(text) - usage.size(old["markdown"]), ai)
        tokens = [(m[1], len(text[:m.start()].encode("utf-16-le")) // 2)
                  for m in re.finditer(r"\[\[([^\[\]]+)\]\]", text)]
        with closing(db.connect()) as conn:
            raw = conn.execute("SELECT links_json FROM documents WHERE id=? AND user_id='A'", (index,)).fetchone()
            assert raw["links_json"] == links.project(text)
            assert json.loads(raw["links_json"]) == [dict(token=t, alias=None, offset=o) for t, o in tokens]
        outgoing = client.get(path + "/links", headers=A).json()["items"]
        assert [(e["token"], e["offset"]) for e in outgoing] == tokens
        assert all(e["status"] == "resolved" for e in outgoing)
        assert len(outgoing) == len(expected) and {e["token"]: e["target_id"] for e in outgoing} == expected
        assert {e["target"] for e in read(client)["edges"]
                if e["type"] == "wikilink" and e["source"] == index} == set(expected.values())

    added = create(client, "练习")
    refresh({"基础": first, "练习": added})
    client.patch("/v3/documents/" + added, headers=A, json=dict(base_rev=1, title="新练习📘")).raise_for_status()
    refresh({"基础": first, "新练习📘": added})
    client.delete("/v3/documents/" + first + "?base_rev=1", headers=A).raise_for_status()
    refresh({"新练习📘": added})
    client.delete("/v3/documents/" + added + "?base_rev=2", headers=A).raise_for_status()
    refresh({})


@pytest.mark.parametrize("kind", ["text", "markdown"])
def test_slash_concepts_survive_path_and_instruction_filter(client, kind):
    keep = ["TCP/IP", "输入/输出", "Precision/Recall", "HTTP/2"]
    noise = ["/users/foo/bar", "来自 /var/config", "~/notes", "~/项目/提纲", r"C:\work\plan",
             "工作目录是 /users/foo/bar", "请先读以下文件", "1. 绑定。用本地夹具把流程全部串联后再检查每个步骤。"]
    upload(client, "协议和度量", "\n\n".join([*(name + "：定义。" for name in keep), *noise]), kind)
    graph = read(client)
    assert {n["title"] for n in graph["nodes"] if n["type"] == "concept"} == {n.casefold() for n in keep}
    assert len([e for e in graph["edges"] if e["type"] == "belongs"]) == len(keep)


def test_shared_prefix_matching_is_bounded_and_exact(client):
    prefix = "同" * 18
    names = [prefix + f"{i:03d}" for i in range(300)]
    upload(client, "术语集", "\n\n".join(name + "：定义。" for name in names))
    expected = {}
    for i in range(24):
        name = names[i * 12]
        text = "同" * 7900 + f" {name} {name} {name}0 {names[-1]}"
        expected[create(client, f"练习 {i}", text)] = name
    start = perf_counter()
    graph = read(client)
    elapsed = perf_counter() - start
    assert graph["stats"]["concepts"] == 300
    titles = {n["id"]: n["title"] for n in graph["nodes"]}
    related = [e for e in graph["edges"] if e["type"] == "related"]
    assert len(related) == len(expected) and all(e["weight"] == .66 for e in related)
    assert {e["source"]: titles[e["target"]] for e in related} == expected
    assert elapsed < .5, f"graph took {elapsed:.3f}s"

    start = perf_counter()
    trie = knowledge_graph._trie(names + ["同同", "loss", "loss rate", "rate"])
    sample = "同" * 64000 + " " + names[0] + " " + names[-1] + " loss rate lossless gloss rate"
    assert knowledge_graph._matches(sample, trie) == Counter({
        "同同": 63999 + 17 * 2, names[0]: 1, names[-1]: 1, "loss": 1, "loss rate": 1, "rate": 2})
    assert perf_counter() - start < .5
