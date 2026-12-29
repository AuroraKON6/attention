"""v1.3.0 source deletion: ownership, dependent rows, quota, files and shared isolation."""
from __future__ import annotations

from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
import io
import json
from threading import Barrier

from PIL import Image
import pytest

from conftest import A, B, import_course
from lumina import db, usage


@pytest.fixture(autouse=True)
def volume(tmp_path, monkeypatch):
    path = tmp_path / "library"
    monkeypatch.setenv("LUMINA_LIBRARY_DIR", str(path))
    return path


def _png(color="red"):
    buffer = io.BytesIO()
    Image.new("RGB", (6, 6), color).save(buffer, "PNG")
    return buffer.getvalue()


def _article(client, title="私有讲义", text="折射定律描述了入射角与折射角的关系。", headers=A):
    return client.post("/v3/sources", headers=headers, json={
        "kind": "article", "title": title, "text": text}).raise_for_status().json()["source_id"]


def _image_source(client, headers=A):
    response = client.post("/v3/sources", headers=headers, data={"kind": "image", "title": "图片资料"},
                           files={"file": ("pic.png", _png(), "image/png")})
    assert response.status_code == 201, response.text
    return response.json()["source_id"]


def _files(volume):
    return sorted(path for path in volume.rglob("*") if path.is_file())


def _counts(uid):
    with closing(db.connect()) as conn:
        return usage.recount(conn, uid), conn.execute(
            "SELECT storage_bytes FROM users WHERE id=?", (uid,)).fetchone()[0]


def test_private_delete_cleans_dependencies_files_and_quota(client, volume):
    sid = _image_source(client)
    detail = client.get(f"/v3/sources/{sid}", headers=A)
    assert detail.status_code == 200 and detail.json()["ownership"] == "private"
    listed = client.get("/v3/sources", headers=A).json()["items"]
    assert [(item["source_id"], item["ownership"]) for item in listed] == [(sid, "private")]
    unit = client.get(f"/v3/sources/{sid}/units", headers=A).json()["items"][0]
    nid = unit["node_id"]
    annotation = client.post("/v3/annotations", headers=A, data={"meta": json.dumps({
        "source_id": sid, "node_id": nid,
        "anchor": {**unit["locator"], "v": 1, "snapshot_hash": detail.json()["snapshot_hash"]},
        "quote": "", "client_id": "img-note", "comment": "截图批注"}, ensure_ascii=False)},
        files={"image": ("clip.png", _png("blue"), "image/png")})
    assert annotation.status_code == 201, annotation.text
    files_before = _files(volume)
    assert len(files_before) >= 2
    stamp = db.fmt(db.now())
    settings = {"mode": "gentle", "minutes": 45, "tz": "Asia/Shanghai", "source_ids": [sid, "other"],
                "reminder": None, "recall": True}
    items = [{"item_id": "keep", "source_id": "other", "node_id": "n2", "unit": "char",
              "from": 0, "to": 1, "budget_sec": 1, "through": 0},
             {"item_id": "drop", "source_id": sid, "node_id": nid, "unit": "char",
              "from": 0, "to": 1, "budget_sec": 1, "through": 0}]
    quiz = {"state": "pending", "range": {"source_id": sid, "node_id": nid}, "carry": {"node_id": nid}}
    with closing(db.connect()) as conn:
        with db.tx(conn, "A"):
            conn.execute("UPDATE users SET settings_json=?,settings_rev=7 WHERE id='A'",
                         (json.dumps(settings, ensure_ascii=False),))
            conn.execute("INSERT INTO study_days(user_id,local_day,tz,mode,items_json,quiz_node_id,"
                         "quiz_json,rev) VALUES ('A','2026-01-01','UTC','strict',?,?,?,3)",
                         (json.dumps(items, ensure_ascii=False), nid, json.dumps(quiz)))
            conn.execute("INSERT INTO edges(user_id,to_id,prereq_key) VALUES ('A',?,'光学')", (nid,))
            conn.execute("INSERT INTO review_logs(id,user_id,node_id,mode,rating,reviewed_at)"
                         " VALUES ('rl_private','A',?,'note',4,?)", (nid, stamp))
    before_recount, before_storage = _counts("A")
    response = client.delete(f"/v3/sources/{sid}", headers=A)
    assert response.status_code == 200, response.text
    body = response.json()
    assert body == {"source_id": sid, "action": "deleted",
                    "freed_bytes": body["freed_bytes"], "deleted_nodes": 1,
                    "deleted_annotations": 1, "deleted_review_logs": 1}
    assert body["freed_bytes"] > 0
    after_recount, after_storage = _counts("A")
    assert body["freed_bytes"] == before_recount - after_recount
    assert after_storage == before_storage - body["freed_bytes"] == after_recount
    assert _files(volume) == []
    assert client.get(f"/v3/sources/{sid}", headers=A).status_code == 404
    assert client.delete(f"/v3/sources/{sid}", headers=A).status_code == 404
    with closing(db.connect()) as conn:
        assert conn.execute("SELECT 1 FROM sources WHERE id=?", (sid,)).fetchone() is None
        assert conn.execute("SELECT 1 FROM nodes WHERE source_id=?", (sid,)).fetchall() == []
        assert conn.execute("SELECT 1 FROM annotations WHERE user_id='A'").fetchall() == []
        assert conn.execute("SELECT 1 FROM review_logs WHERE user_id='A'").fetchall() == []
        assert conn.execute("SELECT 1 FROM edges WHERE user_id='A'").fetchall() == []
        user = conn.execute("SELECT settings_json,settings_rev FROM users WHERE id='A'").fetchone()
        assert json.loads(user["settings_json"])["source_ids"] == ["other"] and user["settings_rev"] == 8
        day = conn.execute("SELECT items_json,quiz_node_id,quiz_json,rev FROM study_days "
                           "WHERE user_id='A' AND local_day='2026-01-01'").fetchone()
        assert [item["item_id"] for item in json.loads(day["items_json"])] == ["keep"]
        assert day["quiz_node_id"] is None and json.loads(day["quiz_json"]) == {} and day["rev"] == 4


def test_shared_delete_removes_only_current_user_and_keeps_shared_row(client):
    first = import_course(client, A)
    assert first.status_code == 201, first.text
    sid = first.json()["source_id"]
    second = import_course(client, B)
    assert second.status_code == 200 and second.json()["source_id"] == sid
    for headers in (A, B):
        detail = client.get(f"/v3/sources/{sid}", headers=headers).json()
        assert detail["ownership"] == "shared"
        assert client.get("/v3/sources", headers=headers).json()["items"][0]["ownership"] == "shared"
    node_a = client.get(f"/v3/sources/{sid}/units", headers=A).json()["items"][0]["node_id"]
    node_b = client.get(f"/v3/sources/{sid}/units", headers=B).json()["items"][0]["node_id"]
    stamp = db.fmt(db.now())
    with closing(db.connect()) as conn:
        with db.tx(conn, "A"):
            conn.execute("INSERT INTO annotations(id,user_id,node_id,anchor_json,client_id,created_at)"
                         " VALUES ('ann_a','A',?,'{}','a1',?)", (node_a, stamp))
            conn.execute("INSERT INTO review_logs(id,user_id,node_id,mode,rating,reviewed_at)"
                         " VALUES ('rl_a','A',?,'note',4,?)", (node_a, stamp))
            conn.execute("INSERT INTO edges(user_id,to_id,prereq_key) VALUES ('A',?,'极限')", (node_a,))
        with db.tx(conn, "B"):
            conn.execute("INSERT INTO annotations(id,user_id,node_id,anchor_json,client_id,created_at)"
                         " VALUES ('ann_b','B',?,'{}','b1',?)", (node_b, stamp))
            conn.execute("INSERT INTO review_logs(id,user_id,node_id,mode,rating,reviewed_at)"
                         " VALUES ('rl_b','B',?,'note',4,?)", (node_b, stamp))
    before_a, storage_a = _counts("A")
    _, storage_b = _counts("B")
    b_units = client.get(f"/v3/sources/{sid}/units", headers=B).json()["items"]
    a_nodes = client.get(f"/v3/sources/{sid}/units", headers=A).json()["items"]
    response = client.delete(f"/v3/sources/{sid}", headers=A)
    assert response.status_code == 200, response.text
    body = response.json()
    assert body["action"] == "removed" and body["deleted_nodes"] == len(a_nodes)
    assert body["deleted_annotations"] == 1 and body["deleted_review_logs"] == 1
    after_a, new_storage_a = _counts("A")
    assert body["freed_bytes"] == before_a - after_a
    assert new_storage_a == storage_a - body["freed_bytes"] == after_a
    assert client.get(f"/v3/sources/{sid}", headers=A).status_code == 404
    assert client.delete(f"/v3/sources/{sid}", headers=A).status_code == 404
    assert client.get(f"/v3/sources/{sid}", headers=B).status_code == 200
    assert client.get(f"/v3/sources/{sid}/units", headers=B).json()["items"] == b_units
    with closing(db.connect()) as conn:
        assert conn.execute("SELECT 1 FROM sources WHERE id=?", (sid,)).fetchone() is not None
        assert conn.execute("SELECT 1 FROM annotations WHERE id='ann_a'").fetchone() is None
        assert conn.execute("SELECT 1 FROM annotations WHERE id='ann_b'").fetchone() is not None
        assert conn.execute("SELECT 1 FROM review_logs WHERE id='rl_b'").fetchone() is not None
        assert conn.execute("SELECT count(*) AS n FROM nodes WHERE source_id=? AND user_id='B'",
                            (sid,)).fetchone()["n"] == len(b_units)
    _, storage_b_after = _counts("B")
    assert storage_b_after == storage_b
    final = client.delete(f"/v3/sources/{sid}", headers=B)
    assert final.status_code == 200 and final.json()["action"] == "removed"
    with closing(db.connect()) as conn:
        assert conn.execute("SELECT 1 FROM sources WHERE id=?", (sid,)).fetchone() is not None
        assert conn.execute("SELECT count(*) AS n FROM nodes WHERE source_id=?", (sid,)).fetchone()["n"] == 0
    assert client.delete(f"/v3/sources/{sid}", headers=B).status_code == 404


def test_private_in_use_is_conflict_and_other_private_is_not_found(client):
    sid = _article(client)
    node_a = client.get(f"/v3/sources/{sid}/units", headers=A).json()["items"][0]["node_id"]
    with closing(db.connect()) as conn:
        db.ensure_user(conn, "B")
        with db.tx(conn, "B"):
            conn.execute("INSERT INTO nodes(id,user_id,source_id,ordinal,concept_key,body,next_review_at)"
                         " VALUES ('nd_b_cross','B',?,0,'跨租户','正文',?)", (sid, db.fmt(db.now())))
    blocked = client.delete(f"/v3/sources/{sid}", headers=A)
    assert blocked.status_code == 409 and blocked.json() == {"detail": "source_in_use"}
    assert client.get(f"/v3/sources/{sid}", headers=A).status_code == 200
    assert client.get(f"/v3/sources/{sid}/units", headers=A).json()["items"][0]["node_id"] == node_a
    assert client.delete(f"/v3/sources/{sid}", headers=B).status_code == 404
    with closing(db.connect()) as conn:
        assert conn.execute("SELECT 1 FROM sources WHERE id=?", (sid,)).fetchone() is not None


def test_studio_and_vibe_internal_objects_are_not_visible_sources(client):
    topic = client.post("/v3/vibe/topics", headers=A, json={"question": "光"}).raise_for_status().json()["topic"]
    assert client.delete(f"/v3/sources/{topic['id']}", headers=A).status_code == 404
    doc = client.post("/v3/documents", headers=A, json={
        "kind": "note", "title": "光学", "markdown": "折射定律描述光的方向变化。"}).raise_for_status().json()["id"]
    artifact = client.post("/v3/studio/artifacts", headers=A, json={
        "source_refs": ["doc:" + doc], "studio_kind": "flashcards"}).raise_for_status().json()
    too = client.delete(f"/v3/sources/{artifact['id']}", headers=A)
    assert too.status_code == 404 and too.json() == {"detail": "source_not_found"}
    assert client.get(f"/v3/vibe/topics/{topic['id']}", headers=A).status_code == 200
    assert client.get(f"/v3/studio/artifacts/{artifact['id']}", headers=A).status_code == 200


def test_concurrent_delete_has_at_most_one_winner(client):
    sid = _article(client, title="并发资料")
    before, _ = _counts("A")
    barrier = Barrier(2)

    def remove(_):
        barrier.wait(5)
        return client.delete(f"/v3/sources/{sid}", headers=A).status_code

    with ThreadPoolExecutor(2) as pool:
        statuses = sorted(pool.map(remove, range(2)))
    assert statuses == [200, 404]
    after, stored = _counts("A")
    assert after == stored and after < before
    assert client.delete(f"/v3/sources/{sid}", headers=A).status_code == 404
