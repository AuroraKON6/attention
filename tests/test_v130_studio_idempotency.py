"""v1.3.0 Studio/Vibe save-note and Studio enroll idempotency contracts."""
from __future__ import annotations

from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
import json
from threading import Barrier

from conftest import A, B
from lumina import db, studio_store as store, usage, vibe_learn
from test_v3_bailian_ai import note

ART = "/v3/studio/artifacts"
JOBS = "/v3/studio/jobs"
WORKS = "/v3/studio/works"
TEXT = "光从空气进入水中会改变方向。折射率是光速之比。"


def _artifact(client, kind="quiz", headers=A):
    doc = note(client, "光学", TEXT, headers=headers)
    response = client.post(ART, headers=headers, json={
        "source_refs": ["doc:" + doc], "studio_kind": kind, "title": "光学 / 自测"})
    assert response.status_code == 201, response.text
    return response.json()


def _work(client, wid, headers=A):
    response = client.get(f"{WORKS}/{wid}", headers=headers)
    assert response.status_code == 200, response.text
    return response.json()


def test_save_note_open_or_create_copy_repair_and_public_fields(client):
    data = _artifact(client, "quiz")
    wid, url = data["id"], f"{ART}/{data['id']}"
    assert data["content_rev"] == 1 and data["progress_json"] == {"quiz": None, "report": None}
    assert data["enrollments"] == [] and data["note_save"] is None
    first = client.post(url + "/save-note", headers=A)
    assert first.status_code == 201, first.text
    saved = first.json()
    assert set(saved) == {"doc_id", "title", "already_saved", "rev"}
    assert saved["already_saved"] is False and saved["rev"] == 1 and saved["doc_id"].startswith("doc_")
    replay = client.post(url + "/save-note", headers=A)
    assert replay.status_code == 200 and replay.json() == {
        "doc_id": saved["doc_id"], "title": saved["title"], "already_saved": True, "rev": 1}
    explicit = client.post(url + "/save-note", headers=A, json={"mode": "open_or_create"})
    assert explicit.status_code == 200 and explicit.json()["doc_id"] == saved["doc_id"]
    assert client.post(url + "/save-note", headers=A, json={}).status_code == 200
    copied = client.post(url + "/save-note", headers=A, json={"mode": "copy"})
    assert copied.status_code == 201, copied.text
    copy = copied.json()
    assert copy["already_saved"] is False and copy["doc_id"] != saved["doc_id"]
    assert copy["title"] == saved["title"] + " (2)" and copy["rev"] == 1
    work = _work(client, wid)
    assert work["note_save"] == {"doc_id": saved["doc_id"], "title": saved["title"]}
    assert work["content_rev"] == 1 and work["status"] == "ready"
    assert work["rev"] == 1
    assert client.get(f"/v3/documents/{copy['doc_id']}", headers=A).status_code == 200
    listing = client.get(ART, headers=A).json()["items"]
    assert listing[0]["note_save"] == work["note_save"] and listing[0]["content_rev"] == 1
    assert "progress_json" in listing[0] and "enrollments" in listing[0]

    # Deleting the mapped document repairs the mapping on the next open_or_create.
    assert client.delete(f"/v3/documents/{saved['doc_id']}?base_rev=1", headers=A).status_code == 204
    repaired = client.post(url + "/save-note", headers=A)
    assert repaired.status_code == 201 and repaired.json()["already_saved"] is False
    assert repaired.json()["doc_id"] != saved["doc_id"]
    work = _work(client, wid)
    assert work["note_save"]["doc_id"] == repaired.json()["doc_id"]
    assert work["content_rev"] == 1
    assert work["progress_json"] == {"quiz": None, "report": None}
    assert client.post(url + "/save-note", headers=A).status_code == 200
    assert client.post(url + "/save-note", headers=B).status_code == 404


def test_save_note_rejects_draft_and_requires_ready(client):
    doc = note(client, "光学", TEXT)
    draft = client.post(JOBS, headers=A, json={
        "studio_kind": "flashcards", "mode": "draft", "doc_ids": [doc]}).raise_for_status().json()
    assert draft["status"] == "draft"
    url = f"{ART}/{draft['id']}"
    assert client.post(url + "/save-note", headers=A).status_code == 409
    assert client.post(url + "/enroll-fsrs", headers=A).status_code == 409
    assert client.post(url + "/save-note", headers=A, json={"mode": "copy"}).status_code == 409


def test_enroll_idempotency_order_dangling_and_validation(client):
    data = _artifact(client, "quiz")
    wid, url = data["id"], f"{ART}/{data['id']}"
    for invalid in ([], [1, 1], [-1], [True], [99], list(range(17))):
        response = client.post(url + "/enroll-fsrs", headers=A, json={"indices": invalid})
        assert response.status_code == 422, (invalid, response.text)
    assert client.post(url + "/enroll-fsrs", headers=A, json={"indices": [1, 2], "x": 1}).status_code == 422
    assert client.post(url + "/enroll-fsrs", headers=B, json={"indices": [1, 2]}).status_code == 404
    first = client.post(url + "/enroll-fsrs", headers=A, json={"indices": [3, 1]})
    assert first.status_code == 201, first.text
    enrolled = first.json()
    assert set(enrolled) == {"source_id", "enrolled", "already_enrolled", "rev"}
    assert enrolled["enrolled"] == 2 and enrolled["already_enrolled"] is False
    replay = client.post(url + "/enroll-fsrs", headers=A, json={"indices": [1, 3]})
    assert replay.status_code == 200 and replay.json() == {
        "source_id": enrolled["source_id"], "enrolled": 2, "already_enrolled": True,
        "rev": replay.json()["rev"]}
    work = _work(client, wid)
    assert replay.json()["rev"] == work["rev"]
    assert work["enrollments"] == [{"content_rev": 1, "indices": [1, 3],
                                    "source_id": enrolled["source_id"]}]
    assert work["content_rev"] == 1
    other = client.post(url + "/enroll-fsrs", headers=A, json={"indices": [0]})
    assert other.status_code == 201 and other.json()["source_id"] != enrolled["source_id"]
    assert _work(client, wid)["content_rev"] == 1

    # A dangling mapping (source deleted) is replaced atomically on retry.
    assert client.delete(f"/v3/sources/{enrolled['source_id']}", headers=A).status_code == 200
    rebuilt = client.post(url + "/enroll-fsrs", headers=A, json={"indices": [3, 1]})
    assert rebuilt.status_code == 201 and rebuilt.json()["already_enrolled"] is False
    assert rebuilt.json()["source_id"] != enrolled["source_id"]
    mappings = _work(client, wid)["enrollments"]
    assert {tuple(item["indices"]) for item in mappings} == {(0,), (1, 3)}
    assert next(item for item in mappings if item["indices"] == [1, 3])["source_id"] == rebuilt.json()["source_id"]
    assert client.post(url + "/enroll-fsrs", headers=A, json={"indices": [1, 3]}).status_code == 200


def test_concurrent_double_enroll_creates_one_source(client):
    data = _artifact(client, "flashcards")
    url = f"{ART}/{data['id']}"
    barrier = Barrier(2)

    def click(_):
        barrier.wait(5)
        return client.post(url + "/enroll-fsrs", headers=A, json={"indices": [2, 0]})

    with ThreadPoolExecutor(2) as pool:
        responses = list(pool.map(click, range(2)))
    assert sorted(response.status_code for response in responses) == [200, 201]
    assert len({response.json()["source_id"] for response in responses}) == 1
    mappings = _work(client, data["id"])["enrollments"]
    assert mappings == [{"content_rev": 1, "indices": [0, 2], "source_id": responses[0].json()["source_id"]}]


def test_content_rev_only_advances_on_content_and_legacy_work_is_stable(client, tmp_path):
    with closing(db.connect()) as conn:
        user = db.ensure_user(conn, "A")
        now = db.fmt(db.now())
        content = {"questions": [{
            "id": "q1", "type": "single", "question": "折射？", "options": ["是", "否"],
            "answer_index": 0, "explanation": "是", "trap_tag": "原文"}]}
        legacy = {"schema_version": 2, "id": db.new_id("stu_"), "studio_kind": "quiz",
                  "title": "旧作品", "mode": "local", "status": "ready", "rev": 1,
                  "source_refs": [], "source_count": 0, "created_at": now, "updated_at": now,
                  "summary": "", "config_json": {}, "outline_json": None, "content": content,
                  "estimated_calls": 0, "actual_calls": 0, "error": None}
        store.insert((conn, user), legacy)
    wid = legacy["id"]
    assert _work(client, wid)["content_rev"] == 1
    url = f"{ART}/{wid}"
    assert client.post(url + "/save-note", headers=A).status_code == 201
    assert client.post(url + "/enroll-fsrs", headers=A, json={"indices": [0]}).status_code == 201
    assert _work(client, wid)["content_rev"] == 1
    with closing(db.connect()) as conn:
        with db.tx(conn, "A"):
            row = store.lookup(conn, "A", wid)
            work = store.normalize(store.decode(row))
            work.update(status="running", rev=work["rev"] + 1)
            start = work["rev"]
            store._write(conn, "A", row, work)
        new_content = {"questions": [{
            "id": "q1", "type": "single", "question": "新题？", "options": ["甲", "乙"],
            "answer_index": 1, "explanation": "乙", "trap_tag": "原文"}]}
        assert store.complete(conn, "A", wid, start, {
            "status": "ready", "content": new_content, "summary": "新内容"}) is True
    changed = _work(client, wid)
    assert changed["content_rev"] == 2
    assert len(changed["enrollments"]) == 1
    again = client.post(url + "/enroll-fsrs", headers=A, json={"indices": [0]})
    assert again.status_code == 201 and again.json()["already_enrolled"] is False
    assert len(_work(client, wid)["enrollments"]) == 2
    assert client.post(url + "/enroll-fsrs", headers=A, json={"indices": [0]}).status_code == 200
    assert _work(client, wid)["enrollments"][-1]["content_rev"] == 2


def test_vibe_save_note_per_thread_modes_and_dangling_repair(client, monkeypatch):
    monkeypatch.setattr(vibe_learn.vibe_prompts, "local",
                        lambda *args, **kwargs: json.dumps({"t": "text", "md": "**光**"}, ensure_ascii=False))
    topic = client.post("/v3/vibe/topics", headers=A, json={"question": "光"}).raise_for_status().json()["topic"]
    path = f"/v3/vibe/topics/{topic['id']}"
    for thread in ("", "t2"):
        asked = client.post(path + "/ask", headers=A, json={"question": "光", "thread": thread})
        assert asked.status_code == 200 and "event: done" in asked.text, asked.text
    first = client.post(path + "/save-note", headers=A, json={})
    assert first.status_code == 201, first.text
    saved = first.json()
    assert set(saved) == {"doc_id", "title", "already_saved", "rev"} and saved["already_saved"] is False
    replay = client.post(path + "/save-note", headers=A, json={"thread": "", "mode": "open_or_create"})
    assert replay.status_code == 200 and replay.json()["doc_id"] == saved["doc_id"]
    assert replay.json()["already_saved"] is True
    copied = client.post(path + "/save-note", headers=A, json={"thread": "", "mode": "copy"})
    assert copied.status_code == 201 and copied.json()["doc_id"] != saved["doc_id"]
    assert copied.json()["already_saved"] is False and copied.json()["title"] == saved["title"] + " (2)"
    thread_doc = client.post(path + "/save-note", headers=A, json={"thread": "t2"})
    assert thread_doc.status_code == 201 and thread_doc.json()["doc_id"] != saved["doc_id"]
    stored = client.get(path, headers=A).json()["topic"]
    assert stored["note_saves"][""]["doc_id"] == saved["doc_id"]
    assert stored["note_saves"]["t2"]["doc_id"] == thread_doc.json()["doc_id"]
    assert client.post(path + "/save-note", headers=A, json={"thread": "missing"}).status_code == 404
    assert client.post(path + "/save-note", headers=B, json={}).status_code == 404
    assert client.delete(f"/v3/documents/{saved['doc_id']}?base_rev=1", headers=A).status_code == 204
    repaired = client.post(path + "/save-note", headers=A, json={"thread": ""})
    assert repaired.status_code == 201 and repaired.json()["doc_id"] != saved["doc_id"]
    assert client.get(path, headers=A).json()["topic"]["note_saves"][""]["doc_id"] == repaired.json()["doc_id"]
    with closing(db.connect()) as conn:
        assert conn.execute("SELECT storage_bytes FROM users WHERE id='A'").fetchone()[0] == usage.recount(conn, "A")


def test_deleted_source_and_document_mappings_filtered_on_read_and_rebuilt(client):
    data = _artifact(client, "quiz")
    wid, url = data["id"], f"{ART}/{data['id']}"
    saved = client.post(url + "/save-note", headers=A).json()
    enrolled = client.post(url + "/enroll-fsrs", headers=A, json={"indices": [0]}).json()
    work = _work(client, wid)
    assert work["note_save"]["doc_id"] == saved["doc_id"] and len(work["enrollments"]) == 1
    assert client.delete(f"/v3/documents/{saved['doc_id']}?base_rev=1", headers=A).status_code == 204
    assert client.delete(f"/v3/sources/{enrolled['source_id']}", headers=A).status_code == 200
    work = _work(client, wid)
    assert work["note_save"] is None and work["enrollments"] == []
    detail = client.get(f"{ART}/{wid}", headers=A).json()
    assert detail["note_save"] is None and detail["enrollments"] == []
    listing = client.get(ART, headers=A).json()["items"]
    item = next(entry for entry in listing if entry["id"] == wid)
    assert item["note_save"] is None and item["enrollments"] == []
    rebuilt = client.post(url + "/enroll-fsrs", headers=A, json={"indices": [0]})
    assert rebuilt.status_code == 201 and rebuilt.json()["already_enrolled"] is False
    assert rebuilt.json()["source_id"] != enrolled["source_id"]
    newnote = client.post(url + "/save-note", headers=A)
    assert newnote.status_code == 201 and newnote.json()["doc_id"] != saved["doc_id"]
    work = _work(client, wid)
    assert len(work["enrollments"]) == 1 and work["enrollments"][0]["source_id"] == rebuilt.json()["source_id"]
    assert work["note_save"]["doc_id"] == newnote.json()["doc_id"]
