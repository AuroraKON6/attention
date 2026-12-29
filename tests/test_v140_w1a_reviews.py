"""Wave 1A V14-11 (idempotent rating, backend four-band preview) and V14-16 (two-stage paging)."""
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
import json
from threading import Barrier

import pytest

from conftest import A, B, import_course
from lumina import db, evidence, fsrs, library, notes, reviews


def _due(client):
    return {item["node_id"]: item for item in client.get("/reviews/due", headers=A).json()["items"]}


def _logs(node_id):
    with closing(db.connect()) as conn:
        return conn.execute("SELECT id,mode,rating,evidence_json FROM review_logs WHERE user_id='A' AND node_id=?"
                            " ORDER BY reviewed_at,id", (node_id,)).fetchall()


def _rate(client, node_id, **body):
    return client.post(f"/reviews/{node_id}/rate", headers=A, json=body)


def test_due_items_carry_backend_preview_and_schedule_revision(client):
    import_course(client)
    item = next(iter(_due(client).values()))
    with closing(db.connect()) as conn:
        row = notes.node_row(conn, "A", item["node_id"])
        expected = {str(r): (fsrs.review(row["stability"], row["difficulty"], None, r, db.now())[3] - db.now()).days
                    for r in (1, 2, 3, 4)}
    assert item["schedule_rev"] == 0 and item["independent_mastered"] is False
    assert item["preview_days"] == expected and set(item["preview_days"]) == {"1", "2", "3", "4"}


def test_attempt_replay_returns_first_rating_without_rescheduling_or_rebilling(client):
    import_course(client)
    node_id = next(iter(_due(client)))
    first = _rate(client, node_id, rating=3, attempt_id="att_00000001", expected_rev=0).json()
    assert first["rating"] == 3 and first["schedule_rev"] == 1 and "idempotent_replay" not in first
    node = first["node"]
    stored = _logs(node_id)
    assert len(stored) == 1 and json.loads(stored[0]["evidence_json"])["source"] == "self_rating"
    before = client.get("/me", headers=A).json()

    replay = _rate(client, node_id, rating=3, attempt_id="att_00000001", expected_rev=0)
    assert replay.status_code == 200 and replay.json()["idempotent_replay"] is True
    assert replay.json()["rating"] == 3 and replay.json()["node"] == node
    assert replay.json()["schedule_rev"] == 1 and replay.json()["preview_days"] == first["preview_days"]
    assert len(_logs(node_id)) == 1
    assert client.get(f"/nodes/{node_id}", headers=A).json()["next_review_at"] == node["next_review_at"]
    assert client.get("/me", headers=A).json()["voice_used_sec"] == before["voice_used_sec"]


def test_same_attempt_with_a_different_request_conflicts(client):
    import_course(client)
    node_id = next(iter(_due(client)))
    assert _rate(client, node_id, rating=3, attempt_id="att_00000001", expected_rev=0).status_code == 200
    clash = _rate(client, node_id, rating=1, attempt_id="att_00000001", expected_rev=0)
    assert clash.status_code == 409 and clash.json() == {"detail": "attempt_conflict"}
    assert len(_logs(node_id)) == 1


def test_new_attempt_on_a_stale_revision_conflicts_with_the_current_preview(client):
    import_course(client)
    node_id = next(iter(_due(client)))
    assert _rate(client, node_id, rating=3, attempt_id="att_00000001", expected_rev=0).json()["schedule_rev"] == 1
    stale = _rate(client, node_id, rating=4, attempt_id="att_00000002", expected_rev=0)
    assert stale.status_code == 409
    body = stale.json()
    assert body["detail"] == "revision_conflict" and body["rev"] == 1
    assert set(body["preview_days"]) == {"1", "2", "3", "4"}
    assert len(_logs(node_id)) == 1  # nothing was scheduled or logged by the rejected attempt
    fresh = _rate(client, node_id, rating=4, attempt_id="att_00000002", expected_rev=1)
    assert fresh.status_code == 200 and fresh.json()["schedule_rev"] == 2
    assert fresh.json()["node"]["last_rating"] == 4 and len(_logs(node_id)) == 2


def test_extra_practice_records_evidence_without_touching_the_schedule(client):
    import_course(client)
    node_id = next(iter(_due(client)))
    rated = _rate(client, node_id, rating=3, attempt_id="att_00000001", expected_rev=0).json()["node"]
    extra = _rate(client, node_id, rating=1, attempt_id="att_00000002", expected_rev=1,
                  intent="extra_practice", practice_kind="confusion")
    assert extra.status_code == 200
    result = extra.json()
    assert result["rating"] == 1 and result["sched_rating"] is None and result["schedule_rev"] == 1
    after = client.get(f"/nodes/{node_id}", headers=A).json()
    for key in ("stability", "difficulty", "last_rating", "last_review_at", "next_review_at"):
        assert after[key] == rated[key]
    logs = _logs(node_id)
    assert len(logs) == 2
    extra_log = next(row for row in logs if evidence.load(row["evidence_json"])["source"] == "extra_practice")
    assert extra_log["rating"] == 1
    record = evidence.load(extra_log["evidence_json"])
    assert record["source"] == "extra_practice" and record["sched_rating"] is None
    assert record["raw_rating"] == 1 and record["practice_kind"] == "confusion"
    replay = _rate(client, node_id, rating=1, attempt_id="att_00000002", expected_rev=1,
                   intent="extra_practice", practice_kind="confusion")
    assert replay.json()["idempotent_replay"] is True and len(_logs(node_id)) == 2
    with closing(db.connect()) as conn:  # extra practice never counts as a scheduled log
        assert reviews.schedule_revs(conn, "A", [node_id]) == {node_id: 1}


def test_voice_attempt_is_graded_and_charged_once(client):
    import_course(client)
    session = client.post("/reviews/voice", headers=A, json={"limit": 1}).json()
    body = {"session_id": session["session_id"], "transcript": session["script"][0]["explanation"],
            "seconds": 30, "attempt_id": "att_voice0001", "expected_rev": 0}
    first = _rate(client, session["script"][0]["node_id"], **body)
    assert first.status_code == 200 and first.json()["mode"] == "voice"
    assert client.get("/me", headers=A).json()["voice_used_sec"] == 30
    replay = _rate(client, session["script"][0]["node_id"], **body)
    assert replay.json()["idempotent_replay"] is True
    assert client.get("/me", headers=A).json()["voice_used_sec"] == 30
    assert len(_logs(session["script"][0]["node_id"])) == 1


def test_concurrent_duplicates_of_one_attempt_leave_a_single_log(client):
    import_course(client)
    node_id = next(iter(_due(client)))
    barrier = Barrier(2)

    def click(_):
        barrier.wait(5)
        return _rate(client, node_id, rating=4, attempt_id="att_race0001", expected_rev=0)

    with ThreadPoolExecutor(2) as pool:
        results = list(pool.map(click, range(2)))
    assert sorted(r.status_code for r in results) == [200, 200]
    assert sorted("idempotent_replay" in r.json() for r in results) == [False, True]
    assert len(_logs(node_id)) == 1


@pytest.mark.parametrize("body", [
    {"rating": 3, "attempt_id": "att_only_one"}, {"rating": 3, "expected_rev": 0},
    {"rating": 3, "attempt_id": "short", "expected_rev": 0}, {"rating": 3, "attempt_id": "att_ok12345", "expected_rev": -1},
    {"rating": 3, "intent": "extra_practice"}, {"rating": 3, "attempt_id": "att_ok12345", "expected_rev": 0, "practice_kind": "confusion"},
    {"rating": 3, "attempt_id": "att_ok12345", "expected_rev": 0, "intent": "later"},
])
def test_attempt_fields_are_validated_as_a_pair(client, body):
    import_course(client)
    node_id = next(iter(_due(client)))
    assert _rate(client, node_id, **body).status_code == 422
    assert _logs(node_id) == []


def test_legacy_rating_without_attempt_keeps_the_old_contract(client):
    import_course(client)
    node_id = next(iter(_due(client)))
    rated = _rate(client, node_id, rating=2).json()
    assert rated["mode"] == "note" and rated["quality"] is None and rated["rating"] == 2
    assert "idempotent_replay" not in rated and rated["node"]["last_rating"] == 2
    assert client.post(f"/reviews/{node_id}/rate", headers=B, json={"rating": 2}).status_code == 404


def _sources(client, count=5):
    for n in range(count):
        import_course(client, url=f"https://courses.example.com/math/limits?lesson={n}",
                      text=f"[0-30] 极限{n}：趋近的值。\n[30-60] 导数{n}：变化率。").raise_for_status()


def test_source_paging_matches_a_full_sort_and_reads_one_page_of_rows(client):
    _sources(client)
    full = sorted(client.get("/v3/sources", headers=A, params={"limit": 100}).json()["items"],
                  key=lambda item: item["source_id"])
    seen, cursor = [], None
    while True:
        page = client.get("/v3/sources", headers=A, params={"limit": 2, **({"cursor": cursor} if cursor else {})}).json()
        seen += page["items"]
        cursor = page["next_cursor"]
        if not cursor:
            break
    assert [item["source_id"] for item in seen] == [item["source_id"] for item in full] == sorted(
        item["source_id"] for item in full)
    assert seen == full  # ordering, fields and details are identical to the single-shot listing
    assert client.get("/v3/sources", headers=A, params={"cursor": "bm90LWN1cnNvcg"}).status_code == 422
    assert client.get("/v3/sources", headers=A, params={"limit": 1, "cursor": full[-1]["source_id"]}).status_code == 422


class _Recorder:
    """A connection that answers the stage-one id query and records every statement it is given."""

    def __init__(self, ids):
        self.ids, self.statements = ids, []

    def execute(self, sql, params=None):
        self.statements.append(" ".join(sql.split()))
        return iter(dict(id=value, atoms_json="[]", url=None, kind="article", title=value, origin="provided",
                         owner_id="A", snapshot_hash=None, reader_rev=0, reader_json="{}") for value in self.ids)


def test_source_stage_one_selects_only_the_sort_key_and_limit_plus_one_ids():
    conn = _Recorder([f"src_{n}" for n in range(7)])
    library.source_page((conn, {"id": "A"}), None, 3)
    selects = [s for s in conn.statements if s.startswith("SELECT")]
    first = [s for s in selects if "atoms_json" not in s][0]
    assert first.startswith("SELECT s.id FROM nodes n") and "atoms_json" not in first and "reader_json" not in first
    assert sum("atoms_json" in s for s in conn.statements) == 1  # one read-back for the page only
    assert "IN (?,?,?)" in [s for s in conn.statements if "atoms_json" in s][0]
    # Both stages run inside one read-only snapshot (V14-11): BEGIN first, ROLLBACK last, nothing between.
    assert conn.statements[0] == "BEGIN" and conn.statements[-1] == "ROLLBACK"
    assert not any(s.startswith(("BEGIN", "COMMIT", "ROLLBACK")) for s in conn.statements[1:-1])


def test_due_queue_ranks_on_light_rows_then_reads_back_only_the_page(client):
    _sources(client, 6)
    due = client.get("/reviews/due", headers=A, params={"limit": 2}).json()
    assert due["total"] == 12 and len(due["items"]) == 2
    reference = sorted(client.get("/reviews/due", headers=A, params={"limit": 100}).json()["items"],
                       key=lambda item: (item["retrievability"], item["next_review_at"], item["node_id"]))
    assert [item["node_id"] for item in due["items"]] == [item["node_id"] for item in reference[:2]]
    assert all(item["schedule_rev"] == 0 for item in due["items"])


class _Traced:
    """Delegates to a real connection while recording every statement in order."""

    def __init__(self, conn, log):
        self._conn, self._log = conn, log

    def execute(self, sql, params=None):
        self._log.append(" ".join(sql.split()))
        return self._conn.execute(sql) if params is None else self._conn.execute(sql, params)

    def __getattr__(self, name):
        return getattr(self._conn, name)


def test_due_reads_one_snapshot_and_scans_the_light_index_only_once(client, monkeypatch):
    import_course(client)
    log, real_connect = [], db.connect

    def traced(*args, **kwargs):
        return _Traced(real_connect(*args, **kwargs), log)

    monkeypatch.setattr(db, "connect", traced)
    due = client.get("/reviews/due", headers=A, params={"limit": 1}).json()
    assert due["total"] == 3 and len(due["items"]) == 1
    light = [s for s in log if s.startswith("SELECT id,stability,last_review_at,next_review_at FROM nodes")]
    assert len(light) == 1  # the total reuses the stage-one scan instead of repeating it
    assert log.count("BEGIN") == 1 and log[-1] == "ROLLBACK"
    begin = log.index("BEGIN")
    assert all(s.startswith("SELECT") for s in log[begin + 1:-1])  # one read-only snapshot, no writes


def test_apply_replay_returns_the_first_result_before_any_model_reservation(client, monkeypatch):
    from lumina.models import RateIn

    import_course(client)
    node_id = next(iter(_due(client)))
    payload = RateIn(session_id="vs_replay001", transcript="趋近的值就是极限", seconds=30,
                     attempt_id="att_apply0001", expected_rev=0)
    with closing(db.connect()) as conn:
        first = reviews._apply(conn, "A", node_id, payload)
        assert first["mode"] == "voice" and first["schedule_rev"] == 1 and "idempotent_replay" not in first

        def forbidden(*args, **kwargs):
            raise AssertionError("a replay must return before any model reservation or grading")

        monkeypatch.setattr(reviews, "_model_grade", forbidden)
        again = reviews._apply(conn, "A", node_id, payload)
    assert again["idempotent_replay"] is True
    assert again["rating"] == first["rating"] and again["mode"] == first["mode"]
    assert again["node"] == first["node"] and again["schedule_rev"] == first["schedule_rev"]
    assert again["preview_days"] == first["preview_days"]
    assert len(_logs(node_id)) == 1
    assert client.get("/me", headers=A).json()["voice_used_sec"] == 30  # charged once, never rebilled
