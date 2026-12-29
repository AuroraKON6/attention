"""Wave 1A V14-12: neutral strict-quiz tickets, pinned item revisions and revocable mastery."""
from contextlib import closing
from datetime import timedelta
import json

from conftest import A, import_course
from lumina import checkpoint, db, evidence, library
from test_v3_w3_supervision import FACT, GOOD, LOW, model, patch, ready, request, rev, ticket

HARD = '{"rating":2,"quality":0.4,"missed":["例子"],"feedback":"记得但艰难"}'  # band(0.4) == 2
NEUTRAL = "围绕本节核心观点，说明成立条件并举一个新例子。"


def _log(conn, node_id, **fields):
    """Append evidence strictly later than every existing log, so "latest" is unambiguous under a fixed clock."""
    latest = max((db.parse(r[0]) for r in conn.execute("SELECT reviewed_at FROM review_logs")), default=db.now())
    conn.execute("INSERT INTO review_logs (id,user_id,node_id,mode,rating,reviewed_at,evidence_json) VALUES (?,?,?,?,?,?,?)",
                 ("rl_" + fields["attempt_id"], "A", node_id, "note", fields["sched_rating"],
                  db.fmt(latest + timedelta(seconds=1)), evidence.build(**fields)))


def _objective(node_id, passed, attempt, item_rev):
    return dict(source="strict_quiz", attempt_id=attempt, request_sha256="a" * 64, raw_rating=3 if passed else 1,
                sched_rating=3 if passed else 1, assisted=False, hint_used=False, objective_pass=passed,
                item_rev=item_rev)


def _settle(client, monkeypatch, raw, answer=None):
    payload = ticket(client, ready(client))
    if answer:
        payload["answer"] = answer
    calls = model(monkeypatch, raw)
    result = request(client, "checkin", payload)
    return payload, result, calls


def test_strict_ticket_is_neutral_and_pins_the_material_revision(client):
    day = ready(client)
    q = request(client, "challenge", rev(day))
    assert q["question"] == NEUTRAL and FACT not in q["question"] and "手改" not in q["question"]
    with closing(db.connect()) as conn:
        stored = json.loads(conn.execute("SELECT quiz_json FROM study_days WHERE user_id='A'").fetchone()[0])
        source = conn.execute("SELECT * FROM sources WHERE id='one'").fetchone()
    assert stored["item_rev"] == library.snapshot(source)  # the source snapshot hash, not the answer text


def test_objective_failure_forces_one_but_keeps_the_model_rating(client, monkeypatch):
    _, result, calls = _settle(client, monkeypatch, LOW)
    assert calls and result["passed"] is False and result["rating"] == 1
    with closing(db.connect()) as conn:
        row = conn.execute("SELECT rating,evidence_json FROM review_logs WHERE user_id='A' AND node_id='one0'").fetchone()
        node = conn.execute("SELECT last_rating FROM nodes WHERE id='one0'").fetchone()
        record = evidence.load(row["evidence_json"])
        assert evidence.independent(conn, "A", "one0") is False
    assert row["rating"] == node["last_rating"] == record["sched_rating"] == 1
    assert record["raw_rating"] == 1 and record["objective_pass"] is False and record["source"] == "strict_quiz"
    assert record["assisted"] is False and record["hint_used"] is False and record["new_card"] is True
    assert isinstance(record["duration_ms"], int) and record["duration_ms"] >= 0
    assert record["attempt_id"].startswith("quiz_") and len(record["request_sha256"]) == 64
    assert record["item_rev"]


def test_remembered_but_hard_keeps_raw_two_but_schedules_one(client, monkeypatch):
    _, result, _ = _settle(client, monkeypatch, HARD)
    assert result["passed"] is False and result["rating"] == 2  # the response keeps the model raw score
    assert result["sched_rating"] == 1 and result["raw_rating"] == 2
    with closing(db.connect()) as conn:
        row = conn.execute("SELECT rating,evidence_json FROM review_logs WHERE user_id='A' AND node_id='one0'").fetchone()
        node = conn.execute("SELECT last_rating FROM nodes WHERE id='one0'").fetchone()
        record = evidence.load(row["evidence_json"])
        assert evidence.independent(conn, "A", "one0") is False
    assert row["rating"] == node["last_rating"] == record["sched_rating"] == 1
    assert record["raw_rating"] == 2 and record["objective_pass"] is False


def test_negated_answer_downgraded_to_two_still_schedules_one(client, monkeypatch):
    payload = ticket(client, ready(client))
    payload["answer"] = "水不会受热变成水蒸气，相反它始终停留在液态"
    calls = model(monkeypatch, GOOD)  # the model is optimistic; the negation guard demotes it to 2
    result = request(client, "checkin", payload)
    assert calls and result["passed"] is False
    assert result["rating"] == 2 and result["sched_rating"] == 1 and result["raw_rating"] == 2
    with closing(db.connect()) as conn:
        row = conn.execute("SELECT rating,evidence_json FROM review_logs WHERE user_id='A' AND node_id='one0'").fetchone()
        node = conn.execute("SELECT last_rating FROM nodes WHERE id='one0'").fetchone()
        record = evidence.load(row["evidence_json"])
        assert evidence.independent(conn, "A", "one0") is False
    assert row["rating"] == node["last_rating"] == record["sched_rating"] == 1
    assert record["raw_rating"] == 2 and record["objective_pass"] is False


def test_new_material_revision_invalidates_an_outstanding_ticket(client, monkeypatch):
    payload = ticket(client, ready(client))
    calls = model(monkeypatch)
    with closing(db.connect()) as conn:
        # Same answer text (digest unchanged) but a different snapshot: the pinned item_rev no longer matches.
        atoms = json.loads(conn.execute("SELECT atoms_json FROM sources WHERE id='one'").fetchone()[0])
        atoms[0]["concept_key"] = "改过的标签"
        conn.execute("UPDATE sources SET atoms_json=?", (json.dumps(atoms),))
    request(client, "checkin", payload, 409)
    assert not calls
    with closing(db.connect()) as conn:
        assert conn.execute("SELECT count(*) FROM review_logs WHERE user_id='A'").fetchone()[0] == 0


def test_independent_mastery_is_a_projection_that_a_later_failure_revokes(client):
    import_course(client)
    node_id = client.get("/reviews/due", headers=A).json()["items"][0]["node_id"]
    with closing(db.connect()) as conn:
        source = conn.execute("SELECT s.* FROM sources s JOIN nodes n ON n.source_id=s.id WHERE n.id=?",
                              (node_id,)).fetchone()
        rev = library.snapshot(source)
        assert evidence.independent(conn, "A", node_id) is False  # no evidence yet
        with db.tx(conn, "A"):
            _log(conn, node_id, **_objective(node_id, True, "att_pass00001", rev))
        assert evidence.independent(conn, "A", node_id) is True
        with db.tx(conn, "A"):
            _log(conn, node_id, **dict(source="self_rating", attempt_id="att_self00001", request_sha256="b" * 64,
                                       raw_rating=4, sched_rating=4, assisted=True, hint_used=False, objective_pass=None,
                                       item_rev=rev))
        assert evidence.independent(conn, "A", node_id) is True  # a self-rating neither grants nor revokes
        with db.tx(conn, "A"):
            _log(conn, node_id, **_objective(node_id, False, "att_fail00001", rev))
        assert evidence.independent(conn, "A", node_id) is False
        with db.tx(conn, "A"):
            _log(conn, node_id, **_objective(node_id, True, "att_stale0001", "old_snapshot"))
        assert evidence.independent(conn, "A", node_id) is False  # evidence from another material revision
        assert evidence.mastered_map(conn, "A", [node_id, "missing"]) == {node_id: False, "missing": False}


def test_legacy_logs_without_evidence_never_count_as_mastery(client):
    import_course(client)
    node_id = client.get("/reviews/due", headers=A).json()["items"][0]["node_id"]
    assert client.post(f"/reviews/{node_id}/rate", headers=A, json={"rating": 4}).status_code == 200
    with closing(db.connect()) as conn:
        assert conn.execute("SELECT evidence_json FROM review_logs WHERE user_id='A'").fetchone()[0] != "{}"
        assert evidence.independent(conn, "A", node_id) is False  # a self-rating is not objective evidence
    with closing(db.connect()) as conn, db.tx(conn, "A"):  # a pre-1.4 log: evidence unknown
        conn.execute("UPDATE review_logs SET evidence_json='{}' WHERE user_id='A'")
        conn.execute("UPDATE nodes SET last_rating=4 WHERE id=?", (node_id,))
    with closing(db.connect()) as conn:
        assert evidence.independent(conn, "A", node_id) is False


def test_smart_skip_needs_solid_health_and_independent_proof(client, monkeypatch):
    body = import_course(client).json()
    sid, node_id = body["source_id"], body["nodes"][0]["node_id"]
    plan = f"/sources/{sid}/plan"
    client.post(f"/reviews/{node_id}/rate", headers=A, json={"rating": 3})
    assert client.get(plan, headers=A, params={"playback_mode": "smart_skip"}).json()["skip_ranges"] == []
    patch(client, mode="strict", source_ids=[sid])
    day = request(client, "today")
    assert day["items"][0]["node_id"] == node_id
    for item in day["items"]:  # the whole day is read before a strict ticket is available
        day = request(client, "progress", rev(day, item_id=item["item_id"], through=item["to"]))
    q = request(client, "challenge", rev(day))
    model(monkeypatch, GOOD)
    assert request(client, "checkin", dict(base_rev=q["rev"], local_day=day["local_day"],
                                           challenge_id=q["challenge_id"], input="text", answer="比如烧水时"))["passed"]
    skips = client.get(plan, headers=A, params={"playback_mode": "smart_skip"}).json()["skip_ranges"]
    assert len(skips) == 1 and skips[0]["node_id"] == node_id
    with closing(db.connect()) as conn, db.tx(conn, "A"):
        source = conn.execute("SELECT * FROM sources WHERE id=?", (sid,)).fetchone()
        _log(conn, node_id, **_objective(node_id, False, "att_fail00001", library.snapshot(source)))
    assert client.get(plan, headers=A, params={"playback_mode": "smart_skip"}).json()["skip_ranges"] == []
    with closing(db.connect()) as conn, db.tx(conn, "A"):
        source = conn.execute("SELECT * FROM sources WHERE id=?", (sid,)).fetchone()
        # A strict quiz taken with the answer visible is not independent evidence.
        _log(conn, node_id, **dict(_objective(node_id, True, "att_help00001", library.snapshot(source)), assisted=True))
    assert client.get(plan, headers=A, params={"playback_mode": "smart_skip"}).json()["skip_ranges"] == []
    assert checkpoint.QUESTION == NEUTRAL
