"""Cross-channel anchors, source ownership, scheduling and per-user UTF-8 accounting."""

from contextlib import closing
import json

import pytest

from conftest import A, B, import_course, private_note
from lumina import adapters, db, usage


def test_sources_paging_origin_and_reader_privacy(client):
    bili = import_course(client, url="https://www.bilibili.com/video/BV17abc?p=3").json()
    import_course(client, headers=B, url=bili["url"]).raise_for_status()
    md = private_note(client).json()
    text = client.post("/sources", headers=A, json={"kind": "text", "text": "fragment"}).json()
    link = client.post("/sources", headers=A, json={
        "kind": "course", "url": "https://youtu.be/12345", "title": "视频"}).json()
    sid = bili["source_id"]
    path = "/v3/sources/" + sid
    with closing(db.connect()) as conn:
        conn.execute("UPDATE nodes SET reader_rev=4, reader_json=? WHERE user_id='A' AND source_id=? AND ordinal=0",
                     (json.dumps({"resume": {"sec": 10}, "private": 123}), sid))
        conn.execute("UPDATE nodes SET reader_rev=99 WHERE source_id=? AND ordinal=1", (sid,))
        conn.execute("UPDATE sources SET blob_key='private-path' WHERE id=?", (sid,))
    first = client.get("/v3/sources?limit=2", headers=A).json()
    last = client.get("/v3/sources", headers=A, params=dict(cursor=first["next_cursor"], limit=2)).json()
    assert last["next_cursor"] is None
    items = first["items"] + last["items"]
    assert [v["source_id"] for v in items] == sorted(v["source_id"] for v in (bili, md, text, link))
    assert sorted(v["kind"] for v in items) == ["markdown", "text", "video", "video"]
    assert all({"owner_id", "user_id", "blob_key", "atoms_json", "reader_json"}.isdisjoint(v) for v in items)
    row = client.get(path, headers=A).json()
    assert (row["reader_rev"], row["resume"], row["unit_count"]) == (4, {"sec": 10}, 3)
    assert (row["provider"], row["part"], row["has_timeline"]) == ("bilibili", 3, True)
    assert "private" not in str(row)
    other = client.get(path, headers=B).json()
    assert other["reader_rev"] == 0 and other["resume"] is None
    assert len(client.get("/v3/sources", headers=B).json()["items"]) == 1
    assert client.get("/v3/sources/" + md["source_id"], headers=B).status_code == 404
    video = client.get("/v3/sources/" + link["source_id"], headers=A).json()
    assert video["provider"] == "youtube" and not video["compiled"] and not video["has_timeline"]
    with closing(db.connect()) as conn:
        conn.execute("UPDATE sources SET owner_id='A',url_hash=NULL WHERE id=?", (sid,))
    assert client.get(path, headers=B).status_code == 404
    assert client.get("/v3/sources", headers=B).json()["items"] == []
    assert client.get("/v3/search?q=asymptote", headers=B).json() == {"hits": []}


def test_typed_search_and_collision_anchors(client, monkeypatch):
    source = import_course(client).json()
    import_course(client, headers=B).raise_for_status()
    sid, node = source["source_id"], source["nodes"][0]["node_id"]
    body = "ß 🚀 𝒙 甲乙 alphafox"
    client.patch("/nodes/" + node, headers=A, json=dict(body=body)).raise_for_status()
    locator = {"page": 1}
    with closing(db.connect()) as conn:
        atoms = json.loads(conn.execute("SELECT atoms_json FROM sources WHERE id=?", (sid,)).fetchone()[0])
        atoms[0]["locator"] = locator
        conn.execute("UPDATE sources SET atoms_json=? WHERE id=?", (json.dumps(atoms), sid))
        conn.execute("INSERT INTO annotations(id,user_id,node_id,client_id,anchor_json,quote,comment_text,created_at)"
                     " VALUES (?,'A',?,'c','{}','alphafox','privatecomment','t')", (node, node))
        conn.execute("INSERT INTO documents(id,user_id,kind,title,name_key,markdown,updated_at)"
                     " VALUES (?,'A','note','Zebrasky','zebrasky',?,'t')", (node, body))
    monkeypatch.setattr(adapters, "embedding_similarities", lambda *_: pytest.fail("free v3 search must stay local"))

    def hits(query, scope="all", who=A, limit=100):
        res = client.get("/v3/search", headers=who, params=dict(q=query, scope=scope, limit=limit))
        assert res.status_code == 200
        return res.json()["hits"]

    all_hits = hits("alphafox")
    assert all_hits == hits("alphafox") and all_hits[:1] == hits("alphafox", limit=1)
    assert len(all_hits) == 3 and {h["channel"] for h in all_hits} == {"node", "document", "annotation"}
    assert all(set(h) == {"target", "channel", "score", "snippet"} for h in all_hits)
    assert hits("alphafox", who=B) == [] and hits("privatecomment", who=B) == []
    assert hits("Zebrasky")[0]["target"] == {"doc_id": node, "offset": 0}
    assert hits("alphafox", "document")[0]["target"] == {"doc_id": node, "offset": 11}
    assert hits("privatecomment", "annotation")[0]["target"] == {
        "annotation_id": node, "source_id": sid, "node_id": node}
    for term, channel in (("asymptote", "source"), ("alphafox", "node")):
        assert hits(term, channel)[0]["target"] == {"source_id": sid, "node_id": node, "start_sec": 0,
                                                   "locator": locator}
    assert len(hits("integral")) == 1
    assert hits("alphafox", "source") == []
    for query in ("q=", "q=+", "q=x&scope=unknown", "q=x&limit=0", "q=x&limit=101", "q=x&user_id=A"):
        assert client.get("/v3/search?" + query, headers=B).status_code == 422


def test_review_disabled_by_default_only_for_opted_out_nodes(client):
    node = import_course(client).json()["nodes"][0]["node_id"]
    with closing(db.connect()) as conn:
        conn.execute("UPDATE nodes SET review_enabled=0 WHERE id=?", (node,))
    due = client.get("/reviews/due", headers=A).json()["items"]
    script = client.post("/reviews/voice", headers=A).json()["script"]
    assert len(due) == len(script) == 2 and node not in {r["node_id"] for r in due + script}
    nodes = client.get("/graph", headers=A).json()["nodes"]
    assert len(nodes) == 3 and [n["node_id"] for n in nodes if not n["review_enabled"]] == [node]
    client.post("/reviews/" + node + "/rate", headers=A, json={"rating": 3}).raise_for_status()
    with closing(db.connect()) as conn:
        assert conn.execute("SELECT review_enabled FROM nodes WHERE id=?", (node,)).fetchone()[0] == 1


def test_storage_counts_legacy_private_original_once_and_shared_only_as_nodes(client):
    course = import_course(client).json()
    import_course(client).raise_for_status()
    import_course(client, headers=B).raise_for_status()
    node = course["nodes"][0]
    shared = sum(len(n["body"].encode()) for n in course["nodes"])

    def check(expected):
        with closing(db.connect()) as conn:
            for uid, amount in [("A", expected), ("B", shared)]:
                counter = conn.execute("SELECT storage_bytes FROM users WHERE id=?", (uid,)).fetchone()[0]
                assert counter == usage.recount(conn, uid) == amount

    check(shared)
    md = private_note(client).json()
    total = shared + 2 * sum(len(n["body"].encode()) for n in md["nodes"])
    check(total)
    path = "/nodes/" + node["node_id"]
    client.patch(path, headers=A, json={"body": "📚"}).raise_for_status()
    total += 4 - len(node["body"].encode())
    check(total)
    entry = client.post(path + "/annotations", headers=A, json={"quote": "📚", "text": "注"}).json()
    check(total + 7)
    client.delete(path + "/annotations/" + entry["id"], headers=A).raise_for_status()
    check(total)
    preview = client.post(path + "/diff", headers=A, json={"selection": "插入"}).json()
    client.post(path + "/diff/accept", headers=A, json={"preview_id": preview["preview_id"]}).raise_for_status()
    check(total + len(preview["append"].encode()))
