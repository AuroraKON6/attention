"""Yearly study activity aggregates only the caller's real rows across four tables."""

import json
from contextlib import closing
from datetime import datetime

from conftest import A, B
from lumina import db

STAMP = "2026-01-10T00:00:00.000000Z"


def connect():
    return closing(db.connect())


def node(conn, uid, suffix="1"):
    db.ensure_user(conn, uid)
    source = f"src-{uid}-{suffix}"
    nid = f"node-{uid}-{suffix}"
    conn.execute("INSERT OR IGNORE INTO sources(id,kind,title,origin,atoms_json,owner_id) VALUES (?,?,?,?,?,?)",
                 (source, "article", "资料", "provided", "[]", uid))
    conn.execute("INSERT OR IGNORE INTO nodes(id,user_id,source_id,ordinal,concept_key,body,next_review_at)"
                 " VALUES (?,?,?,?,?,?,?)", (nid, uid, source, 1, "k", "正文", STAMP))
    return nid


def study_day(conn, uid, day, *, focus_sec=0, mode="gentle", checked_at=None, items=(), tz="Asia/Shanghai"):
    db.ensure_user(conn, uid)
    conn.execute(
        "INSERT INTO study_days(user_id,local_day,tz,mode,items_json,focus_sec,checked_at)"
        " VALUES (?,?,?,?,?,?,?)",
        (uid, day, tz, mode, json.dumps(list(items), ensure_ascii=False), focus_sec, checked_at))


def review(conn, uid, day, stamp, nid, index):
    db.ensure_user(conn, uid)
    conn.execute("INSERT INTO review_logs(id,user_id,node_id,mode,rating,reviewed_at) VALUES (?,?,?,?,?,?)",
                 (f"rl-{uid}-{index}", uid, nid, "note", 3, stamp))


def note(conn, uid, index, stamp, kind="note"):
    db.ensure_user(conn, uid)
    conn.execute(
        "INSERT INTO documents(id,user_id,kind,title,name_key,updated_at) VALUES (?,?,?,?,?,?)",
        (f"doc-{uid}-{index}", uid, kind, f"标题{index}", f"标题{index}", stamp))


def annotation(conn, uid, stamp, nid, index):
    db.ensure_user(conn, uid)
    conn.execute(
        "INSERT INTO annotations(id,user_id,node_id,anchor_json,quote,comment_text,client_id,created_at)"
        " VALUES (?,?,?,?,?,?,?,?)",
        (f"ann-{uid}-{index}", uid, nid, "{}", "摘录", "", f"client-{uid}-{index}", stamp))


def get(client, headers=A, query=""):
    res = client.get("/v3/study/activity" + query, headers=headers)
    assert res.status_code == 200, res.text
    assert res.headers["cache-control"] == "private, no-store"
    return res.json()


def test_empty_account_returns_exact_zero_without_fake_days(client):
    body = get(client)
    assert body == {
        "year": 2026, "today": "2026-01-10", "tz": "Asia/Shanghai",
        "total": 0, "active_days": 0, "focus_minutes": 0,
        "current_streak": 0, "longest_streak": 0, "days": [],
    }
    assert get(client, B) == body


def test_aggregates_focus_records_tasks_checkin_reviews_notes_annotations(client):
    with connect() as conn:
        nid = node(conn, "A")
        items = [
            {"kind": "record", "text": "自主记录", "at": STAMP},
            {"kind": "record", "text": "第二条", "at": STAMP},
            {"item_id": "done", "source_id": "src", "node_id": nid, "from": 0, "to": 10, "through": 10},
            {"item_id": "partial", "source_id": "src", "node_id": nid, "from": 0, "to": 10, "through": 5},
        ]
        study_day(conn, "A", "2026-01-10", focus_sec=1500, checked_at=STAMP, items=items)
        study_day(conn, "A", "2026-01-09", focus_sec=3000)
        study_day(conn, "A", "2026-01-08", focus_sec=59, mode="free")
        for i in range(3):
            review(conn, "A", "2026-01-10", STAMP, nid, i)
        note(conn, "A", 1, STAMP)
        note(conn, "A", 2, STAMP)
        note(conn, "A", 3, STAMP, kind="folder")
        annotation(conn, "A", STAMP, nid, 1)
        annotation(conn, "A", STAMP, nid, 2)

    body = get(client)
    assert body["year"] == 2026 and body["today"] == "2026-01-10" and body["tz"] == "Asia/Shanghai"
    assert body["active_days"] == 2
    assert [d["date"] for d in body["days"]] == ["2026-01-09", "2026-01-10"]
    first, second = body["days"]
    # focus 25 min -> 1 focus unit, 2 records + 1 completed task + 1 check-in
    assert second == {
        "date": "2026-01-10", "count": 12, "level": 4, "focus_min": 25,
        "reviews": 3, "notes": 2, "annotations": 2, "checked_in": True,
    }
    # 50 min -> 3 focus units, nothing else
    assert first == {
        "date": "2026-01-09", "count": 3, "level": 2, "focus_min": 50,
        "reviews": 0, "notes": 0, "annotations": 0, "checked_in": False,
    }
    assert body["total"] == 15 and body["focus_minutes"] == 75
    assert body["current_streak"] == 2 and body["longest_streak"] == 2


def test_focus_threshold_units_and_level_boundaries(client):
    with connect() as conn:
        study_day(conn, "A", "2026-01-02", focus_sec=59, mode="free")   # below 60s: no activity
        study_day(conn, "A", "2026-01-03", focus_sec=60)                  # 1 unit -> level 1
        study_day(conn, "A", "2026-01-04", focus_sec=1799)                # 1 unit
        study_day(conn, "A", "2026-01-05", focus_sec=1800)                # 2 units -> level 1
        study_day(conn, "A", "2026-01-06", focus_sec=2700)                # 3 units -> level 2
        study_day(conn, "A", "2026-01-07", focus_sec=5400)                # 6 units -> level 3
        study_day(conn, "A", "2026-01-08", focus_sec=9900)                # 11 units -> level 4
    body = get(client)
    by_day = {d["date"]: d for d in body["days"]}
    assert "2026-01-02" not in by_day
    assert (by_day["2026-01-03"]["count"], by_day["2026-01-03"]["level"], by_day["2026-01-03"]["focus_min"]) == (1, 1, 1)
    assert by_day["2026-01-04"]["count"] == 1
    assert by_day["2026-01-05"]["count"] == 2 and by_day["2026-01-05"]["level"] == 1
    assert by_day["2026-01-06"]["count"] == 3 and by_day["2026-01-06"]["level"] == 2
    assert by_day["2026-01-07"]["count"] == 6 and by_day["2026-01-07"]["level"] == 3
    assert by_day["2026-01-08"]["count"] == 11 and by_day["2026-01-08"]["level"] == 4
    assert body["focus_minutes"] == sum(d["focus_min"] for d in body["days"])


def test_local_timezone_splits_utc_timestamps_across_days_and_years(client):
    with connect() as conn:
        nid = node(conn, "A")
        # 02:00Z is still the previous local day in New York (UTC-5), but already the same day in Shanghai.
        review(conn, "A", "2026-01-10", "2026-01-10T02:00:00.000000Z", nid, 1)
        note(conn, "A", 1, "2026-01-10T04:30:00.000000Z")
        annotation(conn, "A", "2026-01-10T05:30:00.000000Z", nid, 1)
        # 2025-12-31T23:30Z is 2026-01-01 in Shanghai, still 2025 in UTC.
        note(conn, "A", 2, "2025-12-31T23:30:00.000000Z")

    ny = get(client, query="?tz=America/New_York&year=2026")
    assert ny["tz"] == "America/New_York"
    assert {d["date"]: d for d in ny["days"]} == {
        "2026-01-09": {"date": "2026-01-09", "count": 2, "level": 1, "focus_min": 0,
                       "reviews": 1, "notes": 1, "annotations": 0, "checked_in": False},
        "2026-01-10": {"date": "2026-01-10", "count": 1, "level": 1, "focus_min": 0,
                       "reviews": 0, "notes": 0, "annotations": 1, "checked_in": False},
    }
    sh = get(client, query="?tz=Asia/Shanghai&year=2026")
    assert sh["days"] == [{"date": "2026-01-01", "count": 1, "level": 1, "focus_min": 0,
                           "reviews": 0, "notes": 1, "annotations": 0, "checked_in": False},
                          {"date": "2026-01-10", "count": 3, "level": 2, "focus_min": 0,
                           "reviews": 1, "notes": 1, "annotations": 1, "checked_in": False}]
    assert get(client, query="?tz=UTC&year=2025")["days"][0]["date"] == "2025-12-31"


def test_year_filter_default_tz_and_invalid_timezone_fallback(client):
    with connect() as conn:
        study_day(conn, "A", "2025-06-01", focus_sec=900)
        study_day(conn, "A", "2026-01-05", focus_sec=900)
        conn.execute("UPDATE users SET settings_json=? WHERE id='A'", (json.dumps({"tz": "UTC"}),))
    assert get(client)["tz"] == "UTC"
    assert get(client)["year"] == 2026 and [d["date"] for d in get(client)["days"]] == ["2026-01-05"]
    old = get(client, query="?year=2025")
    assert old["year"] == 2025 and [d["date"] for d in old["days"]] == ["2025-06-01"]
    assert old["today"] == "2026-01-10"
    # Invalid zone falls back to the saved zone without failing.
    fallback = get(client, query="?tz=Not/A_Zone&year=2026")
    assert fallback["tz"] == "UTC" and [d["date"] for d in fallback["days"]] == ["2026-01-05"]
    assert client.get("/v3/study/activity?year=2019", headers=A).status_code == 422
    assert client.get("/v3/study/activity?year=2027", headers=A).status_code == 422
    assert client.get("/v3/study/activity?bogus=1", headers=A).status_code == 422


def test_streaks_today_grace_yesterday_and_longest(client):
    with connect() as conn:
        study_day(conn, "A", "2026-01-01", focus_sec=900)
        for day in ("2026-01-02", "2026-01-03", "2026-01-04"):
            study_day(conn, "A", day, focus_sec=900)
        study_day(conn, "A", "2026-01-07", focus_sec=900)
        study_day(conn, "A", "2026-01-08", focus_sec=900)
        study_day(conn, "A", "2026-01-09", focus_sec=900)
        # Today (01-10) has no activity yet: streak tolerates yesterday (08, 09 -> 2? 07-09 -> 3).
    body = get(client)
    assert body["current_streak"] == 3 and body["longest_streak"] == 4
    with connect() as conn:
        study_day(conn, "B", "2026-01-10", focus_sec=900)
        study_day(conn, "A", "2026-01-10", focus_sec=900)
    body = get(client)
    assert body["current_streak"] == 4 and body["longest_streak"] == 4
    # A gap before today resets current streak to zero even when other days are active.
    with connect() as conn:
        conn.execute("DELETE FROM study_days WHERE user_id='A' AND local_day IN ('2026-01-09','2026-01-10')")
    body = get(client)
    assert body["current_streak"] == 0 and body["longest_streak"] == 4
    # Historical year never reports a live current streak.
    with connect() as conn:
        study_day(conn, "A", "2025-12-31", focus_sec=900)
        study_day(conn, "A", "2025-12-30", focus_sec=900)
    old = get(client, query="?year=2025")
    assert old["current_streak"] == 0 and old["longest_streak"] == 2


def test_running_focus_adds_live_elapsed_for_today(client, clock):
    start = db.fmt(datetime(2026, 1, 10, 8, 0, 0))
    with connect() as conn:
        db.ensure_user(conn, "A")
        conn.execute(
            "INSERT INTO study_days(user_id,local_day,tz,mode,focus_sec,focus_started_at)"
            " VALUES ('A','2026-01-10','Asia/Shanghai','gentle',600,?)", (start,))
    body = get(client)
    day = body["days"][0]
    # 600 stored seconds + 3600 running seconds = 70 minutes, 4 focus units.
    assert day["focus_min"] == 70 and day["count"] == 4 and day["level"] == 2
    clock.advance(seconds=300)
    assert get(client)["days"][0]["focus_min"] == 75


def test_strict_cross_tenant_isolation(client):
    with connect() as conn:
        node_a, node_b = node(conn, "A"), node(conn, "B")
        study_day(conn, "A", "2026-01-10", focus_sec=900, checked_at=STAMP)
        review(conn, "A", "2026-01-10", STAMP, node_a, 1)
        note(conn, "A", 1, STAMP)
        annotation(conn, "A", STAMP, node_a, 1)
        for i in range(6):
            study_day(conn, "B", f"2026-01-0{i + 1}", focus_sec=7200, checked_at=STAMP)
            for j in range(4):
                review(conn, "B", f"2026-01-0{i + 1}", STAMP, node_b, i * 10 + j)
            note(conn, "B", i + 1, STAMP)
            annotation(conn, "B", STAMP, node_b, i)
    a = get(client, A)
    assert {d["date"] for d in a["days"]} == {"2026-01-10"}
    assert (a["total"], a["active_days"], a["focus_minutes"]) == (5, 1, 15)
    b = get(client, B)
    # Six focus/check-in days (54) plus reviews, notes and annotations stamped on 2026-01-10 (36).
    assert b["active_days"] == 7 and b["total"] == 90 and b["focus_minutes"] == 720
    assert {d["date"] for d in b["days"]} == {f"2026-01-0{i}" for i in range(1, 7)} | {"2026-01-10"}
