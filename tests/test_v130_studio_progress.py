"""v1.3.0 Studio progress persistence: validation, revisions, conflicts and storage."""
from __future__ import annotations

from contextlib import closing
import json

from conftest import A, B
from lumina import db, studio_store as store, usage
from test_v3_bailian_ai import note

JOBS = "/v3/studio/jobs"
WORKS = "/v3/studio/works"
TEXT = "光从空气进入水中会改变方向。折射率是光速之比。入射角与折射角满足折射定律。"


def _ready_work(client, kind, options, headers=A):
    doc = note(client, "光学" + db.new_id("n"), TEXT, headers=headers)
    response = client.post(JOBS, headers=headers, json={
        "studio_kind": kind, "doc_ids": [doc], "options": options})
    assert response.status_code == 202, response.text
    wid = response.json()["id"]
    work = client.get(f"{WORKS}/{wid}", headers=headers).json()
    assert work["status"] == "ready", work
    return wid, work


def _quiz_payload(base_rev, quiz):
    return {"base_rev": base_rev, "progress": {"quiz": quiz, "report": None}}


def _report_payload(base_rev, checkpoint_ids):
    return {"base_rev": base_rev, "progress": {
        "quiz": None, "report": {"completed_checkpoint_ids": checkpoint_ids}}}


def _patch(client, wid, payload, headers=A):
    return client.patch(f"{WORKS}/{wid}/progress", headers=headers, json=payload)


def test_quiz_progress_validation_roundtrip_conflict_and_revision(client):
    wid, work = _ready_work(client, "quiz", {"count": "less", "question_types": ["single", "short"]})
    assert work["content_rev"] == 1 and work["progress_json"] == {"quiz": None, "report": None}
    questions = work["content"]["questions"]
    assert [q["type"] for q in questions[:2]] == ["single", "short"]
    q1, q2 = questions[0]["id"], questions[1]["id"]
    valid_answer = {"picked": [0], "text": "", "submitted": True, "self_rating": None}
    short_answer = {"picked": [], "text": "我的解释\x00尾", "submitted": True, "self_rating": "pending"}
    invalid_quizzes = [
        {"cursor": -1, "answers": {}},
        {"cursor": len(questions), "answers": {}},
        {"cursor": True, "answers": {}},
        {"cursor": 0},
        {"answers": {}},
        {"cursor": 0, "answers": {"missing": valid_answer}},
        {"cursor": 0, "answers": {q1: {**valid_answer, "picked": [99]}}},
        {"cursor": 0, "answers": {q1: {**valid_answer, "picked": [-1]}}},
        {"cursor": 0, "answers": {q1: {**valid_answer, "picked": [True]}}},
        {"cursor": 0, "answers": {q1: {**valid_answer, "self_rating": "pending"}}},
        {"cursor": 0, "answers": {q1: {**valid_answer, "self_rating": "met"}}},
        {"cursor": 0, "answers": {q2: {**short_answer, "submitted": False}}},
        {"cursor": 0, "answers": {q2: {**short_answer, "self_rating": "great"}}},
        {"cursor": 0, "answers": {q2: {**short_answer, "text": "x" * 20001}}},
        {"cursor": 0, "answers": {q2: {**short_answer, "submitted": 1}}},
        {"cursor": 0, "answers": {q2: {**short_answer, "extra": 1}}},
        {"cursor": 0, "answers": {f"q{i}": short_answer for i in range(201)}},
    ]
    for quiz in invalid_quizzes:
        response = _patch(client, wid, _quiz_payload(work["rev"], quiz))
        assert response.status_code == 422 and response.json() == {"detail": "invalid_progress"}, (quiz, response.text)
    for payload in (
            {"base_rev": True, "progress": {"quiz": None, "report": None}},
            {"base_rev": -1, "progress": {"quiz": None, "report": None}},
            {"base_rev": work["rev"]},
            {"base_rev": work["rev"], "progress": {"quiz": None, "report": None}, "extra": 1},
            {"base_rev": work["rev"], "progress": {"quiz": None, "report": None, "other": None}},
            _quiz_payload(work["rev"], {"cursor": 0, "answers": {q1: valid_answer}}) | {
                "progress": {"quiz": {"cursor": 0, "answers": {q1: valid_answer}}, "report": {
                    "completed_checkpoint_ids": []}}},
    ):
        response = _patch(client, wid, payload)
        assert response.status_code == 422 and response.json() == {"detail": "invalid_progress"}, response.text
    assert _patch(client, wid, None).status_code == 422
    assert _patch(client, wid, _report_payload(work["rev"], ["c1"])).status_code == 422

    before_storage = client.get("/me", headers=A).json()["storage_bytes"]
    quiz = {"cursor": 1, "answers": {
        q2: short_answer,
        q1: {**valid_answer, "text": "单选项\x00说明", "picked": [0, 0]},
    }}
    response = _patch(client, wid, _quiz_payload(work["rev"], quiz))
    assert response.status_code == 200, response.text
    updated = response.json()
    assert updated["id"] == wid and updated["rev"] == work["rev"] + 1
    assert updated["content_rev"] == 1 and updated["content"] == work["content"]
    assert updated["progress_json"] == {"quiz": {"cursor": 1, "answers": {
        q1: {"picked": [0], "text": "单选项说明", "submitted": True, "self_rating": None},
        q2: {"picked": [], "text": "我的解释尾", "submitted": True, "self_rating": "pending"},
    }}, "report": None}
    assert client.get(f"{WORKS}/{wid}", headers=A).json()["progress_json"] == updated["progress_json"]
    after_storage = client.get("/me", headers=A).json()["storage_bytes"]
    assert after_storage >= before_storage
    with closing(db.connect()) as conn:
        assert conn.execute("SELECT storage_bytes FROM users WHERE id='A'").fetchone()[0] == usage.recount(conn, "A")
    conflict = _patch(client, wid, _quiz_payload(work["rev"], {"cursor": 0, "answers": {}}))
    assert conflict.status_code == 409
    assert conflict.json() == {"detail": "revision_conflict", "current_rev": updated["rev"]}
    assert client.get(f"{WORKS}/{wid}", headers=A).json()["progress_json"] == updated["progress_json"]

    ratings = {qid: {**short_answer, "self_rating": rating} for qid, rating in
               zip([q["id"] for q in questions if q["type"] == "short"],
                   ("met", "needs_review"), strict=True)}
    if len(ratings) == 2:
        replacement = _quiz_payload(updated["rev"], {"cursor": 0, "answers": ratings})
        final = _patch(client, wid, replacement)
        assert final.status_code == 200 and set(final.json()["progress_json"]["quiz"]["answers"]) == set(ratings)
        assert final.json()["rev"] == updated["rev"] + 1
        last_rev = final.json()["rev"]
    else:
        last_rev = updated["rev"]
    cleared = _patch(client, wid, _quiz_payload(last_rev, None))
    assert cleared.status_code == 200
    assert cleared.json()["progress_json"] == {"quiz": None, "report": None}
    assert cleared.json()["content_rev"] == 1
    assert _patch(client, wid, _quiz_payload(cleared.json()["rev"], None), headers=B).status_code == 404
    assert _patch(client, "stu_missing", _quiz_payload(0, None)).status_code == 404


def test_report_progress_validation_and_roundtrip(client):
    wid, work = _ready_work(client, "report", {"format": "interactive"})
    ids = [item["id"] for item in work["content"]["checkpoints"]]
    assert len(ids) >= 2
    for bad in ("c99", [True], list(ids) * 300):
        response = _patch(client, wid, _report_payload(work["rev"], bad))
        assert response.status_code == 422 and response.json() == {"detail": "invalid_progress"}, bad
    assert _patch(client, wid, {"base_rev": work["rev"], "progress": {
        "quiz": {"cursor": 0, "answers": {}}, "report": None}}).status_code == 422
    assert _patch(client, wid, {"base_rev": work["rev"], "progress": {
        "quiz": None, "report": {"completed_checkpoint_ids": ids[:2], "extra": 1}}}).status_code == 422
    response = _patch(client, wid, _report_payload(work["rev"], [ids[1], ids[0], ids[1]]))
    assert response.status_code == 200, response.text
    data = response.json()
    assert data["rev"] == work["rev"] + 1 and data["content_rev"] == 1
    assert data["progress_json"] == {"quiz": None, "report": {
        "completed_checkpoint_ids": sorted(ids[:2])}}
    replay = _patch(client, wid, _report_payload(data["rev"], ids[:1]))
    assert replay.status_code == 200
    assert replay.json()["progress_json"]["report"]["completed_checkpoint_ids"] == sorted(ids[:1])

    document_id, document = _ready_work(client, "report", {"format": "document", "template": "guide"})
    assert "checkpoints" not in document["content"]
    assert _patch(client, document_id, _report_payload(document["rev"], ["c1"])).status_code == 422
    empty = _patch(client, document_id, _report_payload(document["rev"], []))
    assert empty.status_code == 200
    assert empty.json()["progress_json"] == {"quiz": None, "report": {"completed_checkpoint_ids": []}}


def test_progress_state_errors_and_non_quiz_report_kinds(client):
    doc = note(client, "光学", TEXT)
    draft = client.post(JOBS, headers=A, json={
        "studio_kind": "quiz", "mode": "draft", "doc_ids": [doc]}).raise_for_status().json()
    empty = {"base_rev": draft["rev"], "progress": {"quiz": None, "report": None}}
    draft_progress = _patch(client, draft["id"], empty)
    assert draft_progress.status_code == 409 and draft_progress.json() == {"detail": "invalid_state"}
    wid, work = _ready_work(client, "quiz", {"count": "less", "question_types": ["single", "short"]})
    for state in ("running", "failed"):
        with closing(db.connect()) as conn:
            with db.tx(conn, "A"):
                row = store.lookup(conn, "A", wid)
                value = store.normalize(store.decode(row))
                value["status"] = state
                store._write(conn, "A", row, value)
        response = _patch(client, wid, _quiz_payload(work["rev"], None))
        assert response.status_code == 409 and response.json() == {"detail": "invalid_state"}
    other_id, other = _ready_work(client, "flashcards", {"count": "less"})
    assert _patch(client, other_id, _quiz_payload(other["rev"], {"cursor": 0, "answers": {}})).status_code == 422
    response = _patch(client, other_id, {"base_rev": other["rev"], "progress": {
        "quiz": None, "report": None}})
    assert response.status_code == 200
    assert response.json()["progress_json"] == {"quiz": None, "report": None}
    assert response.json()["content_rev"] == 1


def test_canonical_progress_size_limit(client):
    client.get("/me", headers=A)
    with closing(db.connect()) as conn:
        user = db.ensure_user(conn, "A")
        now = db.fmt(db.now())
        questions = [{"id": f"q{i}", "type": "short", "question": "解释", "options": [],
                      "answer_index": None, "answer_indices": None, "accepted_answers": None,
                      "rubric": "要点", "explanation": "说明", "trap_tag": "辨析"} for i in range(21)]
        work = {"schema_version": 2, "id": db.new_id("stu_"), "studio_kind": "quiz", "title": "大量作答",
                "mode": "local", "status": "ready", "rev": 1, "source_refs": [], "source_count": 0,
                "created_at": now, "updated_at": now, "summary": "", "config_json": {},
                "outline_json": None, "content": {"questions": questions}, "estimated_calls": 0,
                "actual_calls": 0, "error": None}
        store.insert((conn, user), work)
    text = "字" * 12000
    answers = {f"q{i}": {"picked": [], "text": text, "submitted": True, "self_rating": None}
               for i in range(21)}
    payload = _quiz_payload(1, {"cursor": 0, "answers": answers})
    assert len(json.dumps(payload["progress"], ensure_ascii=False).encode()) > 256 * 1024
    response = _patch(client, work["id"], payload)
    assert response.status_code == 422 and response.json() == {"detail": "invalid_progress"}
    assert client.get(f"{WORKS}/{work['id']}", headers=A).json()["progress_json"] == {
        "quiz": None, "report": None}
    assert client.get(f"/v3/studio/works/{work['id']}", headers=B).status_code == 404
