"""Adversarial study state transitions, using the application's real SQLite transactions."""

from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
from datetime import datetime, timedelta
import json
from threading import Event

import pytest

from conftest import A, B
from lumina import adapters, db

ROOT = "/v3/study/"
GOOD = '{"rating":3,"quality":0.8,"missed":[],"feedback":"解释准确"}'
LOW = '{"rating":1,"quality":0.1,"missed":["条件"],"feedback":"还需补充"}'
FACT = "水受热变成水蒸气"
ANSWER = "比如烧水时，液态水吸收热量后成为气体"


def request(client, path, body=None, code=200, who=A):
    response = client.post(ROOT + path, headers=who, json=body)
    assert response.status_code == code, response.text
    return response.json()


def patch(client, rev=0, code=200, who=A, **fields):
    response = client.patch(ROOT + "settings", headers=who, json=dict(base_rev=rev, **fields))
    assert response.status_code == code, response.text
    return response.json()


def seed(kind="article", texts=(FACT,), sid="one", cues=None, who="A"):
    with closing(db.connect()) as conn:
        db.ensure_user(conn, who)
        atoms = [dict(ordinal=i, body=text, concept_key=text[:6], requires=[], start_sec=None, end_sec=None,
                      cues=cues[i] if cues else []) for i, text in enumerate(texts)]
        conn.execute("INSERT INTO sources(id,kind,title,origin,atoms_json,owner_id) VALUES (?,?,?,'provided',?,?)",
                     (sid, kind, "资料", json.dumps(atoms), who))
        for a in atoms:
            i = a["ordinal"]
            conn.execute("INSERT INTO nodes(id,user_id,source_id,ordinal,concept_key,body,next_review_at,"
                         "review_enabled,reader_json,reader_rev) VALUES (?,?,?,?,?,'手改版',?,0,?,7)",
                         (sid + str(i), who, sid, i, a["concept_key"], db.fmt(db.now()), '{"resume":{"x":5}}'))
    return sid


def rev(d, **data):
    return dict(local_day=d["local_day"], base_rev=d["rev"], **data)


def advance(client, day, through=None, index=0, code=200, **other):
    item = day["items"][index]
    return request(client, "progress", rev(day, item_id=item["item_id"],
                                           through=item["to"] if through is None else through, **other), code)


def ready(client):
    patch(client, mode="strict", source_ids=[seed()])
    day = request(client, "today")
    request(client, "challenge", rev(day), 409)
    return advance(client, day)


def ticket(client, d=None):
    d = d or request(client, "today")
    q = request(client, "challenge", rev(d))
    assert q["question"] == "围绕本节核心观点，说明成立条件并举一个新例子。" and FACT not in q["question"]
    return dict(base_rev=q["rev"], local_day=d["local_day"], challenge_id=q["challenge_id"],
                input="text", answer=ANSWER)


def model(monkeypatch, raw=GOOD):
    monkeypatch.setattr(adapters, "llm_config", lambda: ("url", "key", "model"))
    calls = []

    def send(messages):
        calls.append(messages)
        return raw() if callable(raw) else raw
    monkeypatch.setattr(adapters, "chat_text", send)
    return calls


def ledger(client):
    with closing(db.connect()) as conn:
        user = conn.execute("SELECT * FROM users WHERE id='A'").fetchone()
        logs = conn.execute("SELECT COUNT(*) AS n FROM review_logs").fetchone()["n"]
        return user["ai_used"], user["voice_used_sec"], logs, request(client, "today")["checked_at"]


def test_defaults_cas_free_records(client, clock):
    assert client.get(ROOT + "settings", headers=A).json() == dict(
        rev=0, settings=dict(mode="gentle", minutes=45, tz="Asia/Shanghai", source_ids=[], reminder=None, recall=True,
                             daily_new_limit=20, review_seconds_estimate=45))
    day = request(client, "today")
    assert not day["items"] and not day["checked_at"]
    assert patch(client, source_ids=[seed()], reminder="18:45")["rev"] == 1
    assert patch(client, mode="free", code=409)["rev"] == 1
    patch(client, who=B, source_ids=["one"], code=404)
    day = advance(client, request(client, "today"), 2)
    running = request(client, "focus", rev(day, action="start"))
    clock.advance(seconds=97)
    patch(client, 1, mode="free")
    free = request(client, "today")
    assert free["running"] and free["focus_sec"] == 97 and not free["items"]
    assert free["mode"] == "free" and free["rev"] > running["rev"]
    record = request(client, "records", rev(free, text="今天读了第一节"))
    assert record["items"] == [{"kind": "record", "text": "今天读了第一节", "at": db.fmt(db.now())}]
    assert not record["checked_at"]
    patch(client, 2, mode="gentle")
    active = request(client, "today")
    assert active["running"] and active["items"][-1]["through"] == 2
    assert active["items"][-1]["item_id"] == day["items"][0]["item_id"]
    settled = advance(client, active, index=-1)
    assert settled["checked_at"]
    patch(client, 3, mode="strict")
    assert request(client, "today") == settled
    request(client, "challenge", rev(settled), 409)


@pytest.mark.parametrize("bad", [
    dict(minutes=29), dict(minutes=61), dict(minutes="45"), dict(minutes=45.0), dict(minutes=True),
    dict(tz="America/Unknown"), dict(tz="../UTC"), dict(reminder="25:01"), dict(reminder="8:30"),
    dict(reminder="10:60"), dict(mode="pro"), dict(user_id="B"), dict(recall=1), dict(plan="pro_year"),
    dict(source_ids=["one", "one"]),
])
def test_bad_settings(client, bad):
    patch(client, code=422, **bad)


@pytest.mark.parametrize("kind", ["article", "pdf", "text", "course"])
@pytest.mark.parametrize("minutes", [30, 45, 60])
def test_cut_to_exact_budget_and_tail(client, clock, kind, minutes):
    if kind == "course":
        sid = seed(kind, [FACT, "后半节"], cues=[
            [dict(start_ms=1500, end_ms=30001, text=FACT)],
            [dict(start_ms=29001, end_ms=minutes * 60000 + 1611, text="后半节")]])
    else:
        sid = seed(kind, ["字 🐋\n" * (200 * minutes) + "末"])
    patch(client, source_ids=[sid], minutes=minutes)
    d = request(client, "today")
    assert d == request(client, "today")
    assert sum(i["budget_sec"] for i in d["items"]) == minutes * 60
    if kind == "course":
        assert d["items"][1]["from"] == 30001 and d["items"][1]["to"] == 1500 + minutes * 60000
        d = advance(client, d)
    else:
        assert d["items"][0]["to"] == 800 * minutes
    assert advance(client, d, index=-1)["checked_at"]
    clock.advance(days=1)
    tail = request(client, "today")["items"]
    assert len(tail) == 1 and tail[0]["to"] - tail[0]["from"] == (111 if kind == "course" else 1)
    assert tail[0]["budget_sec"] == (0.111 if kind == "course" else 15)


def test_order_and_resume_separate(client):
    patch(client, source_ids=[seed("pdf", ["", FACT])])
    d = request(client, "today")
    item = d["items"][0]
    assert (item["from"], item["to"], item["unit"], item["budget_sec"]) == (0, 1, "page", 15)
    advance(client, d, index=1, code=409)
    for invalid in (-1, 0, 2, True, 1.0):
        advance(client, d, invalid, code=422)
    advance(client, d, done=True, code=422)
    d2 = advance(client, d)
    advance(client, d, code=409)
    d3 = advance(client, d2, 3, index=1)
    advance(client, d3, 2, index=1, code=422)
    with closing(db.connect()) as conn:
        rows = conn.execute("SELECT reader_rev,reader_json FROM nodes ORDER BY ordinal").fetchall()
        assert json.loads(rows[0]["reader_json"]) == {"resume": {"x": 5}, "plan": [1, 3]}
        assert rows[0]["reader_rev"] == 7 and json.loads(rows[1]["reader_json"]) == {"resume": {"x": 5}}


def test_pure_link_and_shared_source_isolation(client):
    data = {"kind": "course", "url": "https://example.org/v1"}
    sid = client.post("/sources", headers=A, json=data).json()["source_id"]
    patch(client, source_ids=[sid])
    assert request(client, "today")["items"] == []
    patch(client, who=B, source_ids=[sid], code=404)
    client.post("/sources", headers=A, json={**data, "text": "[0-30] 热量：受热导致物态变化。"}).raise_for_status()
    day = request(client, "today")
    assert day["items"][0]["to"] == 30000 and day == request(client, "today")


def test_no_partial_credit_after_removing_plan(client):
    patch(client, source_ids=[seed()])
    advance(client, request(client, "today"), 2)
    patch(client, 1, source_ids=[])
    d = request(client, "today")
    assert d["items"] == [] and not d["checked_at"]
    patch(client, 2, source_ids=["one"])
    assert request(client, "today")["items"][0]["from"] == 2
    request(client, "today", {"local_day": "2020-01-01"}, 422)


def test_single_settings_revision_and_concurrent_open(client):
    with ThreadPoolExecutor(2) as pool:
        responses = list(pool.map(lambda mode: client.patch(ROOT+"settings", json=dict(base_rev=0, mode=mode),
                                                           headers=A), ["gentle", "strict"]))
        assert sorted(r.status_code for r in responses) == [200, 409]
        assert [r.json()["rev"] for r in responses] == [1, 1]
        first, second = pool.map(lambda _: request(client, "today"), range(2))
    assert first == second
    with closing(db.connect()) as conn:
        assert conn.execute("SELECT COUNT(*) FROM study_days").fetchone()[0] == 1


def test_missed_two_days_without_backfill(client, clock):
    sid = seed("course", cues=[[dict(start_ms=0, end_ms=5400000, text=FACT)]])
    patch(client, source_ids=[sid])
    old = advance(client, request(client, "today"), 1080000)
    clock.advance(days=3)
    new = request(client, "today")
    assert len(new["items"]) == 1
    assert (new["items"][0]["from"], new["items"][0]["to"]) == (1080000, 3780000)
    assert new == request(client, "today")
    advance(client, old, code=409)
    query = ROOT + "days?from=2026-01-01&to=2026-01-31"
    assert client.get(query, headers=A).json()["items"] == [old, new]
    assert client.get(query, headers=B).json()["items"] == []


def test_two_devices_timer_and_midnight(client, clock):
    clock.moment = datetime(2026, 1, 10, 15, 58)
    d = request(client, "today")
    request(client, "focus", rev(d, action="start", seconds=59), 422)
    for act in ("start", "stop", "start"):
        with ThreadPoolExecutor(2) as pool:
            responses = list(pool.map(lambda _: client.post(ROOT+"focus", headers=A, json=rev(d, action=act)), range(2)))
        assert sorted(r.status_code for r in responses) == [200, 409]
        d = request(client, "today")
        if act == "stop":
            assert d["focus_sec"] == 40
        clock.advance(seconds=40)
    new = request(client, "today")
    assert new["local_day"] == "2026-01-11" and not new["running"] and not new["focus_sec"]
    old = client.get(ROOT + "days?from=2026-01-10&to=2026-01-10", headers=A).json()["items"][0]
    assert not old["running"] and old["focus_sec"] == 80


@pytest.mark.parametrize("start,hours", [(datetime(2026, 3, 8, 5), 23), (datetime(2026, 11, 1, 4), 25)])
def test_timezone_deferred_and_dst(client, clock, start, hours):
    before = request(client, "today")
    patch(client, tz="America/New_York")
    assert request(client, "today") == before
    clock.moment = start
    d = request(client, "today")
    assert d["tz"] == "America/New_York"
    request(client, "focus", rev(d, action="start"))
    clock.advance(seconds=hours * 3600 + 10)
    assert request(client, "today")["local_day"] != d["local_day"]
    with closing(db.connect()) as conn:
        row = conn.execute("SELECT * FROM study_days WHERE local_day=?", (d["local_day"],)).fetchone()
        assert row["focus_sec"] == hours * 3600 and row["focus_started_at"] is None


def test_westward_timezone_change_does_not_reopen_yesterday(client, clock):
    clock.moment = datetime(2026, 1, 10, 15, 59, 59)
    day = request(client, "today")
    running = request(client, "focus", rev(day, action="start"))
    patch(client, tz="America/New_York")
    clock.advance(seconds=1)
    assert request(client, "today", code=409)["detail"] == "timezone_overlap"
    request(client, "focus", rev(running, action="stop"), 409)
    clock.advance(seconds=13*3600)
    assert request(client, "today")["local_day"] == "2026-01-11"
    with closing(db.connect()) as conn:
        old = conn.execute("SELECT * FROM study_days WHERE local_day='2026-01-10'").fetchone()
        assert old["focus_started_at"] is None and old["focus_sec"] == 1


@pytest.mark.parametrize("raw,text,rating", [(LOW, ANSWER, 1), (GOOD, FACT, 2), (GOOD, FACT * 2, 2),
                                              (GOOD, "水受热不会变成水蒸气", 2)])
def test_valid_but_failed_grade(client, monkeypatch, raw, text, rating):
    calls = model(monkeypatch, raw)
    payload = ticket(client, ready(client))
    payload.update(input="voice", answer=text, seconds=4)
    result = request(client, "checkin", payload)
    assert result["rating"] == rating and not result["passed"] and not result["checked_at"]
    assert ledger(client) == (1, 4, 1, None)
    assert FACT in calls[0][1]["content"] and "手改版" not in calls[0][1]["content"]
    request(client, "checkin", payload, 409)
    assert ledger(client) == (1, 4, 1, None) and len(calls) == 1


@pytest.mark.parametrize("raw", ["{}", "bad json", GOOD[:-1], GOOD.replace("0.8", "0.2"), None])
def test_invalid_grade_reopen(client, monkeypatch, raw):
    payload = ticket(client, ready(client))
    model(monkeypatch, raw)
    request(client, "checkin", dict(payload, input="voice", seconds=3), 502)
    assert ledger(client) == (1, 0, 0, None)
    request(client, "checkin", payload, 409)
    model(monkeypatch)
    assert request(client, "checkin", ticket(client))["passed"]
    assert ledger(client)[:3] == (2, 0, 1)


def test_ticket_wrong_user_expired_missing_model_and_mode(client, monkeypatch, clock):
    payload = ticket(client, ready(client))
    request(client, "checkin", payload, 502)
    request(client, "checkin", dict(payload, rating=4), 422)
    request(client, "checkin", dict(payload, input="voice"), 422)
    request(client, "checkin", dict(payload, seconds=3), 422)
    calls = model(monkeypatch)
    request(client, "checkin", payload, 409, B)
    request(client, "checkin", dict(payload, challenge_id="forged"), 409)
    clock.advance(seconds=120)
    request(client, "checkin", payload, 409)
    payload = ticket(client)
    patch(client, 1, mode="free")
    request(client, "checkin", payload, 409)
    assert ledger(client) == (0, 0, 0, None) and not calls
    patch(client, 2, mode="strict")
    assert ticket(client)["challenge_id"] != payload["challenge_id"]


def test_carry_failed_strict_no_new_work(client, clock, monkeypatch):
    clock.moment = datetime(2026, 1, 10, 15, 59, 49)
    prev = ready(client)
    q = request(client, "challenge", rev(prev))
    assert q["expires_at"] == "2026-01-10T16:00:00.000000Z"
    clock.advance(seconds=15)
    today = request(client, "today")
    assert today["items"] == [] and today["quiz_state"] == "ready"
    fresh = ticket(client, today)
    assert fresh["challenge_id"] != q["challenge_id"]
    model(monkeypatch)
    assert request(client, "checkin", fresh)["passed"]
    rows = client.get(ROOT+"days?from=2026-01-01&to=2026-01-31", headers=A).json()["items"]
    assert rows[0]["checked_at"] is None and rows[1]["checked_at"] == db.fmt(clock())


def test_prior_quiz_gets_priority_after_new_work(client, clock, monkeypatch):
    sid = seed("course", [FACT, "新课"], cues=[[dict(start_ms=0, end_ms=1800000, text=FACT)],
                                            [dict(start_ms=1800000, end_ms=2000000, text="新课")]])
    patch(client, mode="strict", source_ids=[sid], minutes=30)
    first = advance(client, request(client, "today"))
    model(monkeypatch, LOW)
    assert not request(client, "checkin", ticket(client, first))["passed"]
    clock.advance(days=1)
    day = request(client, "today")
    assert day["items"][0]["node_id"] == "one1"
    request(client, "challenge", rev(day), 409)
    model(monkeypatch)
    assert request(client, "checkin", ticket(client, advance(client, day)))["passed"]
    with closing(db.connect()) as conn:
        assert [r["node_id"] for r in conn.execute("SELECT node_id FROM review_logs")] == ["one0", "one0"]


def test_changed_snapshot_cannot_be_graded_with_old_question(client, monkeypatch):
    payload = ticket(client, ready(client))
    calls = model(monkeypatch)
    with closing(db.connect()) as conn:
        conn.execute("UPDATE sources SET atoms_json=?", (json.dumps([dict(ordinal=0, body="另一份内容")]),))
    request(client, "checkin", payload, 409)
    assert ledger(client) == (0, 0, 0, None) and not calls


def test_foreign_ticket_at_matching_revision(client, monkeypatch):
    payload = ticket(client, ready(client))
    calls = model(monkeypatch)
    patch(client, mode="strict", source_ids=[seed(who="B", sid="other")], who=B)
    b = request(client, "today", who=B)
    item = b["items"][0]
    b = request(client, "progress", rev(b, item_id=item["item_id"], through=item["to"]), who=B)
    other = request(client, "challenge", rev(b), who=B)
    assert other["rev"] == payload["base_rev"]
    request(client, "checkin", payload, 409, B)
    assert not calls


@pytest.mark.parametrize("race", ["parallel", "switch", "late", "midnight", "voice", "timeout"])
def test_two_transactions(client, monkeypatch, clock, race):
    payload = ticket(client, ready(client))
    payload.update(input="voice", seconds=1)
    sent, resume = Event(), Event()

    def upstream():
        sent.set()
        assert resume.wait(4)
        if race == "timeout":
            raise TimeoutError()
        return GOOD

    calls = model(monkeypatch, upstream)
    with ThreadPoolExecutor(1) as pool:
        first = pool.submit(client.post, ROOT+"checkin", headers=A, json=payload)
        assert sent.wait(4)
        try:
            request(client, "checkin", payload, 409)
            assert request(client, "today")["quiz_state"] == "grading"
            if race == "switch":
                patch(client, 1, mode="free")
            elif race in ("late", "midnight"):
                clock.advance(seconds=121 if race == "late" else 86400)
            elif race == "voice":
                with closing(db.connect()) as conn:
                    assert db.charge_voice(conn, "A", 600)
        finally:
            resume.set()
        response = first.result()
    assert len(calls) == 1
    if race == "parallel":
        assert response.status_code == 200 and response.json()["passed"]
        request(client, "checkin", payload, 409)
        assert ledger(client) == (1, 1, 1, db.fmt(clock()))
        node = client.get("/nodes/one0", headers=A).json()
        assert node["last_rating"] == 3 and node["next_review_at"] == db.fmt(clock() + timedelta(days=2))
        assert len(client.get("/reviews/due", headers=A).json()["items"]) == 0
    else:
        assert response.status_code == {"voice": 429, "timeout": 502}.get(race, 409)
        assert ledger(client) == (1, 600 if race == "voice" else 0, 0, None)
