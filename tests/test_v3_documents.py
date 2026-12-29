"""Tenant, tree, CAS and lossless wiki/Markdown regressions for Wave 1."""

from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
import json
import sqlite3

import pytest

from conftest import A, B, import_course
from lumina import db, links, usage

DOCS = "/v3/documents"


def create(client, title, parent=None, kind="note", who=A, **extra):
    response = client.post(DOCS, headers=who, json=dict(title=title, kind=kind, parent_id=parent, **extra))
    assert response.status_code == 201, response.text
    return response.json()


def listing(client, path=DOCS, who=A, **params):
    response = client.get(path, headers=who, params=params)
    assert response.status_code == 200, response.text
    return response.json()["items"]


def url(row):
    return DOCS + "/" + row["id"]


def patch(client, row, code=200, **extra):
    response = client.patch(url(row), headers=A, json=dict(base_rev=row["rev"], **extra))
    assert response.status_code == code, response.text
    return response.json()


@pytest.mark.parametrize("title", [" ", "/", "／", "．", "..", "a\\b", "a[b", "a]", "|", "#", "^",
                                  "abc\nxyz", "字" * 86, "\x00"])
def test_names(client, title):
    assert client.post(DOCS, headers=A, json=dict(title=title, kind="note")).status_code == 422


def test_normalization_tree_and_cursor(client):
    root = create(client, " Ａ  B ", kind="folder")
    assert root["title"] == "Ａ  B"
    response = client.post(DOCS, headers=A, json=dict(title="a b", kind="note"))
    assert response.status_code == 409 and response.json()["rev"] == 1
    sub = create(client, "层", root["id"], "folder")
    a = create(client, "a b", sub["id"], tags=[" 事实", "事实", "Code", "ＣＯＤＥ"])
    assert a["breadcrumbs"] == [dict(title=r["title"], id=r["id"]) for r in (root, sub)]
    assert a["tags"] == ["事实", "Code"]
    b = create(client, "b", tags=["Code"])
    create(client, "z")
    assert [r["title"] for r in listing(client)] == ["Ａ  B", "b", "z"]
    assert [r["id"] for r in listing(client, parent_id=root["id"])] == [sub["id"]]
    assert [r["id"] for r in listing(client, tag="code")] == [a["id"], b["id"]]
    assert listing(client, tag="code", parent_id=root["id"]) == []
    assert listing(client, "/v3/tags") == [dict(tag="Code", count=2), dict(tag="事实", count=1)]
    assert listing(client, "/v3/tags", B) == []
    first = client.get(DOCS, headers=A, params={"limit": 2}).json()
    assert [r["id"] for r in first["items"]] == [root["id"], b["id"]]
    assert [r["title"] for r in listing(client, cursor=first["next_cursor"])] == ["z"]
    assert set(first["items"][0]) == {"id", "title", "kind", "tags", "updated_at", "rev", "parent_id"}
    for params in ({"limit": 101}, {"cursor": "bad"}, {"user_id": "B"}):
        assert client.get(DOCS, headers=A, params=params).status_code == 422
    assert patch(client, root, 409, parent_id=sub["id"])["detail"] == "folder_cycle"
    patch(client, sub, 409, parent_id=sub["id"])
    patch(client, b, 422, parent_id=a["id"])
    patch(client, b, 409, title="A B")
    patch(client, b, 422, title=None)
    patch(client, a, 409, parent_id=None)
    for values in (dict(markdown="x"), dict(tags=["x"])):
        patch(client, sub, 422, **values)
        assert client.post(DOCS, headers=A, json=dict(kind="folder", title="y", **values)).status_code == 422
    assert client.delete(url(root) + "?base_rev=1", headers=A).status_code == 409
    assert client.delete(url(a), headers=A).status_code == 422
    assert patch(client, a, title="另存", parent_id=None)["breadcrumbs"] == []
    assert client.delete(url(sub) + "?base_rev=1", headers=A).status_code == 204


def test_parallel_creation_patch_and_atomic_failure(client, monkeypatch):
    data = dict(title="并写", kind="note")

    def create_one(_):
        return client.post(DOCS, headers=A, json=data)

    with ThreadPoolExecutor(4) as pool:
        results = list(pool.map(create_one, range(4)))
    assert sorted(r.status_code for r in results) == [201, 409, 409, 409]
    row = listing(client)[0]

    def save_one(value):
        return client.patch(url(row), headers=A, json=dict(base_rev=1, markdown=value))

    with ThreadPoolExecutor(4) as pool:
        results = list(pool.map(save_one, ("1", "2", "三", "四")))
    assert sorted(r.status_code for r in results) == [200, 409, 409, 409]
    assert {r.json()["rev"] for r in results} == {2}
    row = client.get(url(row), headers=A).json()
    ref = create(client, "反链", markdown="[[并写]]")
    rewrite = links.rewrite

    def fail(*args):
        rewrite(*args)
        raise RuntimeError("fault after rewrite")

    with monkeypatch.context() as m:
        m.setattr(links, "rewrite", fail)
        with pytest.raises(RuntimeError, match="fault after rewrite"):
            patch(client, row, title="不应提交")
    for doc in (row, ref):
        assert client.get(url(doc), headers=A).json() == doc
    with closing(db.connect()) as conn:
        assert usage.recount(conn, "A") == conn.execute("SELECT storage_bytes FROM users WHERE id='A'").fetchone()[0]


def test_wiki_projection_disambiguation_paths_and_deletion(client):
    create(client, "私密", who=B)
    root = create(client, "标题")
    folder = create(client, "丙", kind="folder")
    ignored = ("\\[[标题]] ![[标题]] `[[标题]]`\n~~~py\n[[标题]]\n~~~\n"
               "$[[标题]]$ $$\n[[标题]]\n$$\n")
    text = ignored + "🪷 [[标题|别名]] [[标题]] [[私密]]"
    ref = create(client, "引用", markdown=text)
    assert [r["status"] for r in listing(client, url(ref) + "/links")] == ["resolved", "resolved", "unresolved"]
    duplicate = create(client, "标题", folder["id"])
    ref2 = client.get(url(ref), headers=A).json()
    assert ref2["rev"] == 2 and ref2["markdown"] == ignored + "🪷 [[/标题|别名]] [[/标题]] [[私密]]"
    assert patch(client, ref, 409, markdown="旧稿") == {"detail": "revision_conflict", "rev": 2}
    assert client.delete(url(ref) + "?base_rev=1", headers=A).json()["rev"] == 2
    other = create(client, "新引用", markdown="[[标题]] [[丙/标题]]")
    items = listing(client, url(other) + "/links")
    assert items[0]["status"] == "ambiguous" and items[0]["target_id"] is None
    assert items[1]["target_id"] == duplicate["id"]
    assert {i["path"] for i in listing(client, DOCS + "/suggest", q="标题")} == {"/标题", "丙/标题"}
    assert listing(client, DOCS + "/suggest", B, q="标题") == []
    renamed = patch(client, root, title="🪷新题")
    reread = client.get(url(ref), headers=A).json()
    assert reread["markdown"] == ignored + "🪷 [[🪷新题|别名]] [[🪷新题]] [[私密]]"
    back = listing(client, url(renamed) + "/backlinks")
    assert [b["offset"] for b in back] == [links.utf16(ignored + "🪷 "), links.utf16(ignored + "🪷 [[🪷新题|别名]] ")]
    with closing(db.connect()) as conn:
        projection = conn.execute("SELECT links_json FROM documents WHERE id=?", (ref["id"],)).fetchone()[0]
        assert all(set(i) == {"token", "offset", "alias"} for i in json.loads(projection))
    assert client.delete(url(renamed) + "?base_rev=2", headers=A).status_code == 204
    assert {r["status"] for r in listing(client, url(ref) + "/links")} == {"unresolved"}


@pytest.mark.parametrize(("front", "tags"), [
    ("tags: [中文, 'two', 中文]", ["中文", "two"]),
    ('tags: ["#hi", "x,y"]', ["#hi", "x,y"]),
    ("tags:\n  - 单\n  - '双'", ["单", "双"]),
    ("tags: !!python/object/apply:os.system ['echo nope']", []),
    ("tags: [!!python/name:foo]", []),
    ("other: tags: [ignored]", []),
])
def test_markdown_round_trip(client, front, tags):
    data = ("---\ncomplex: |\n  hello\n" + front + "\n---\n\n# 一级\n\n## 二级\n$x^2$\n\n"
            "```py\nprint(123)\n```\n[[双链]]\n\n").replace("\n", "\r\n")
    body = dict(filename="中文 讲义.md", text=data)
    item = client.post(DOCS + "/import", headers=A, json=body).json()
    assert item["tags"] == tags and item["markdown"] == data
    out = client.get(url(item) + "/markdown", headers=A)
    assert out.content == data.encode() and out.headers["content-type"] == "text/markdown; charset=utf-8"
    assert "UTF-8''%E4%B8%AD" in out.headers["content-disposition"]
    for name, code in (("../a.md", 422), ("a.txt", 415), (".md", 422), ("中文 讲义.MD", 409)):
        assert client.post(DOCS + "/import", headers=A, json=dict(body, filename=name)).status_code == code


def test_foreign_document_and_user_fields(client):
    folder = create(client, "个人", kind="folder")
    note = create(client, "私密信息", folder["id"], markdown="confidential")
    foreign = create(client, "冒认", who=B, markdown="[[私密信息]]")
    assert listing(client, url(foreign) + "/links", B)[0]["status"] == "unresolved"
    for path in (url(note), url(note) + "/links", url(note) + "/backlinks", url(note) + "/markdown",
                 DOCS + "?parent_id=" + folder["id"]):
        response = client.get(path, headers=B)
        assert response.status_code == 404 and response.headers["cache-control"] == "private, no-store"
    assert client.patch(url(note), headers=B, json=dict(base_rev=1, title="x")).status_code == 404
    assert client.patch(url(foreign), headers=B, json=dict(base_rev=1, parent_id=folder["id"])).status_code == 404
    assert client.delete(url(note) + "?base_rev=1", headers=B).status_code == 404
    assert client.post(DOCS + "/import", headers=B, json=dict(filename="x.md", text="",
                                                              parent_id=folder["id"])).status_code == 404
    for path, data in [(DOCS, dict(kind="note", title="x")), (DOCS + "/import", dict(filename="x.md", text=""))]:
        assert client.post(path, headers=A, json=dict(data, user_id="B")).status_code == 422
    for field in ("kind", "updated_at", "rev", "links_json", "user_id", "name_key"):
        assert client.patch(url(note), headers=A, json={"base_rev": 1, field: "x"}).status_code == 422


def test_delete_preserves_sources_reviews_and_annotations(client):
    node = import_course(client).json()["nodes"][0]["node_id"]
    client.post(f"/reviews/{node}/rate", headers=A, json={"rating": 3}).raise_for_status()
    doc = create(client, "摘录", markdown="私人笔记")
    create(client, "other", who=B)
    with closing(db.connect()) as conn:
        conn.execute("INSERT INTO annotations (id,user_id,node_id,anchor_json,client_id,created_at)"
                     " VALUES ('a','A',?,'{}','c','t')", (node,))
        for query in ("UPDATE documents SET parent_id=? WHERE user_id='B'",
                      "UPDATE annotations SET user_id='B' WHERE id=?",
                      "INSERT INTO study_days(user_id,local_day,tz,mode,quiz_node_id) VALUES ('B','d','UTC','strict',?)"):
            with pytest.raises(sqlite3.IntegrityError):
                conn.execute(query, (doc["id"] if "documents" in query else "a" if "annotations" in query else node,))
        assert client.delete(url(doc) + "?base_rev=1", headers=A).status_code == 204
        assert [conn.execute(f"SELECT count(*) FROM {t}").fetchone()[0]
                for t in ("sources", "review_logs", "annotations")] == [1, 1, 1]
