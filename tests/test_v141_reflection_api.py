"""Daily reflection write API contract: validation, CAS, grading lock and view projection."""

import json
from contextlib import closing

from conftest import A, B
from lumina import db

DAY = "2026-01-10"
STAMP = "2026-01-10T09:00:00.000000Z"
TEXT = "今天把极限的定义真正理顺了"


def connect():
    return closing(db.connect())


def open_day(client, headers=A):
    res = client.post("/v3/study/today", headers=headers)
    assert res.status_code == 200, res.text
    return res.json()


def post(client, payload, headers=A):
    return client.post("/v3/study/reflection", headers=headers, json=payload)


def payload(day, state="great", text="  今天把极限的定义真正理顺了  ", **extra):
    body = {"local_day": day["local_day"], "base_rev": day["rev"], "state": state, "text": text}
    body.update(extra)
    return body


def stored_row(uid, day=DAY):
    with connect() as conn:
        row = conn.execute("SELECT * FROM study_days WHERE user_id=? AND local_day=?", (uid, day)).fetchone()
    return dict(row) if row else None


def test_post_persists_trimmed_reflection_and_replaces_only_old_reflection(client, clock):
    day = open_day(client)
    assert day["reflection"] is None and day["items"] == []
    before = stored_row("A")
    # An unrelated record item must survive replacement untouched.
    with connect() as conn:
        conn.execute("UPDATE study_days SET items_json=? WHERE user_id='A' AND local_day=?",
                     (json.dumps([{"kind": "record", "text": "旧记录", "at": STAMP}], ensure_ascii=False), DAY))
    day = open_day(client)
    res = post(client, payload(day))
    assert res.status_code == 200, res.text
    body = res.json()
    expected = {"state": "great", "text": TEXT, "updated_at": db.fmt(clock.moment)}
    assert body["reflection"] == expected
    assert body["rev"] == day["rev"] + 1
    assert body["items"] == [{"kind": "record", "text": "旧记录", "at": STAMP}]
    assert body["checked_at"] is None and body["quiz_state"] == "none"
    assert body["focus_sec"] == 0 and body["running"] is False
    row = stored_row("A")
    assert row["checked_at"] is None and row["checked_at"] == before["checked_at"]
    assert row["quiz_json"] == before["quiz_json"]
    assert row["focus_sec"] == before["focus_sec"] and row["focus_started_at"] is None
    items = json.loads(row["items_json"])
    assert items == [{"kind": "record", "text": "旧记录", "at": STAMP},
                     {"kind": "reflection", "state": "great", "text": TEXT, "updated_at": db.fmt(clock.moment)}]
    assert row["rev"] == day["rev"] + 1

    clock.advance(seconds=7)
    res = post(client, payload(body, state="calm", text="  缓慢收尾  "))
    assert res.status_code == 200, res.text
    second = res.json()
    assert second["rev"] == body["rev"] + 1
    assert second["reflection"] == {"state": "calm", "text": "缓慢收尾",
                                   "updated_at": db.fmt(clock.moment)}
    row = stored_row("A")
    items = json.loads(row["items_json"])
    assert [i["kind"] for i in items] == ["record", "reflection"]
    assert items[-1]["state"] == "calm" and items[-1]["text"] == "缓慢收尾"
    assert row["checked_at"] is None and row["quiz_json"] == before["quiz_json"]


def test_post_accepts_boundary_text_and_every_state(client, clock):
    day = open_day(client)
    for index, state in enumerate(("great", "steady", "calm", "tired", "stressed")):
        text = "字" * 280 if index == 0 else "😀" * 280 if index == 1 else f"状态-{state}"
        res = post(client, payload(day, state=state, text=text))
        assert res.status_code == 200, res.text
        day = res.json()
        assert day["reflection"]["state"] == state
        assert day["reflection"]["text"] == text
        assert day["rev"] == index + 2


def test_post_rejects_invalid_state_text_extra_and_non_strict_types(client):
    day = open_day(client)
    before = stored_row("A")
    bad_payloads = [
        payload(day, state="happy"),
        payload(day, state="GREAT"),
        payload(day, text="   "),
        payload(day, text=""),
        payload(day, text="a" * 281),
        payload(day, text="第一行\n第二行"),
        payload(day, text="第一行\r\n第二行"),
        payload(day, text="a\tb"),
        payload(day, text="a\x00b"),
        payload(day, text="a\x7fb"),
        payload(day, text="a\u2028b"),
        payload(day, text=123),
        payload(day, text=None),
        payload(day, base_rev=True),
        payload(day, base_rev=0),
        payload(day, base_rev=str(day["rev"])),
        {k: v for k, v in payload(day).items() if k != "text"},
        {k: v for k, v in payload(day).items() if k != "state"},
        {k: v for k, v in payload(day).items() if k != "local_day"},
        payload(day, checked_at="2026-01-10T00:00:00.000000Z"),
        payload(day, extra="x"),
    ]
    for bad in bad_payloads:
        res = post(client, bad)
        assert res.status_code == 422, (bad, res.text)
        assert res.json() == {"detail": "invalid_request"}
    assert stored_row("A") == before


def test_post_cas_conflict_for_revision_day_and_missing_day(client):
    day = open_day(client)
    before = stored_row("A")
    for bad in (
        payload(day, base_rev=day["rev"] + 1),
        payload(day, base_rev=9),
        payload({**day, "local_day": "2026-01-09"}),
        payload({**day, "local_day": "2026-01-11"}),
        payload({**day, "local_day": "not-a-day"}),
    ):
        res = post(client, bad)
        assert res.status_code == 409, res.text
        assert res.json() == {"detail": "revision_conflict", "rev": day["rev"]}
    assert stored_row("A") == before
    res = post(client, {"local_day": DAY, "base_rev": 1, "state": "great", "text": "没有今日"}, headers=B)
    assert res.status_code == 409 and res.json() == {"detail": "revision_conflict", "rev": 0}


def test_post_grading_blocks_and_preserves_raw_flag_even_when_expired(client):
    day = open_day(client)
    with connect() as conn:
        conn.execute("UPDATE study_days SET quiz_json=? WHERE user_id='A' AND local_day=?",
                     (json.dumps({"state": "grading", "expires_at": "2026-01-09T00:00:00.000000Z"}), DAY))
    assert client.post("/v3/study/today", headers=A).json()["quiz_state"] == "expired"
    before = stored_row("A")
    res = post(client, payload(day))
    assert res.status_code == 409, res.text
    assert res.json() == {"detail": "grading_in_progress", "rev": day["rev"]}
    after = stored_row("A")
    assert after == before
    assert json.loads(after["quiz_json"])["state"] == "grading"


def test_reflection_projection_removes_item_and_appears_on_all_day_views(client, clock):
    day = open_day(client)
    res = post(client, payload(day, state="tired", text="有点累但完成了"))
    assert res.status_code == 200, res.text
    written = res.json()
    reflection = {"state": "tired", "text": "有点累但完成了", "updated_at": db.fmt(clock.moment)}
    assert written["reflection"] == reflection
    assert all(item.get("kind") != "reflection" for item in written["items"])

    today = client.post("/v3/study/today", headers=A).json()
    assert today["reflection"] == reflection and today["items"] == []
    days = client.get(f"/v3/study/days?from={DAY}&to={DAY}", headers=A).json()
    assert days["items"][0]["reflection"] == reflection
    assert all(item.get("kind") != "reflection" for item in days["items"][0]["items"])
    started = client.post("/v3/study/focus", headers=A,
                          json={"local_day": DAY, "base_rev": today["rev"], "action": "start"})
    assert started.status_code == 200 and started.json()["reflection"] == reflection
    with connect() as conn:
        conn.execute("UPDATE study_days SET mode='free' WHERE user_id='A' AND local_day=?", (DAY,))
    records = client.post("/v3/study/records", headers=A,
                          json={"local_day": DAY, "base_rev": started.json()["rev"], "text": "记录"})
    assert records.status_code == 200, records.text
    assert records.json()["reflection"] == reflection
    listing = client.get("/v3/study/reflection?from=2026-01-01&to=2026-01-31", headers=A).json()
    assert listing["days"] == [{"local_day": DAY, **reflection}]
    assert listing["stats"] == {"current_streak": 1, "longest_streak": 1, "total_days": 1}
    assert listing["today"] == DAY and listing["tz"] == "Asia/Shanghai"


def test_post_rejects_raw_lf_cr_tab_nul_and_control_chars_before_trim(client):
    day = open_day(client)
    before = stored_row("A")
    for text in ("今天很好\n", "\r今天很好", "今天\n很好", "今天\r很好", "今天\t很好",
                 "今天\x00很好", "今天\x1f很好", "今天\x7f很好", "今天 很好"):
        res = post(client, payload(day, text=text))
        assert res.status_code == 422, (repr(text), res.text)
        assert res.json() == {"detail": "invalid_request"}
    assert stored_row("A") == before


def test_cross_day_reflection_conflict_never_settles_focus_seconds(client, clock):
    day = open_day(client)
    started = "2026-01-10T09:00:00.000000Z"
    with connect() as conn:
        conn.execute(
            "UPDATE study_days SET focus_sec=0, focus_started_at=?, checked_at=NULL, quiz_json='{}'"
            " WHERE user_id='A' AND local_day=?", (started, DAY))
    before = stored_row("A")
    clock.advance(days=1)
    res = post(client, payload(day, text="跨日不应结算"))
    assert res.status_code == 409, res.text
    assert res.json() == {"detail": "revision_conflict", "rev": day["rev"]}
    after = stored_row("A")
    assert after == before
    assert after["focus_sec"] == 0 and after["focus_started_at"] == started
    assert after["rev"] == day["rev"]
