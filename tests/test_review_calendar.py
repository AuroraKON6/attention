"""FSRS-6 review calendar: tenant isolation, timezone day buckets and real aggregates."""

from contextlib import closing
from datetime import datetime

from conftest import A, B, import_course, private_note
from lumina import db

PATH = "/reviews/calendar"


def _set_node(conn, user_id, node_id, **fields):
    assignments = ", ".join(f"{key}=?" for key in fields)
    conn.execute(f"UPDATE nodes SET {assignments} WHERE user_id=? AND id=?",
                 (*fields.values(), user_id, node_id))


def _log(conn, user_id, node_id, at, rating=3, mode="note"):
    conn.execute(
        "INSERT INTO review_logs (id,user_id,node_id,mode,rating,reviewed_at) VALUES (?,?,?,?,?,?)",
        (db.new_id("rl_"), user_id, node_id, mode, rating, db.fmt(at)),
    )


def _day(body, date):
    return next((day for day in body["days"] if day["date"] == date), None)


def test_empty_library_returns_zero_summary_and_no_invented_days(client):
    for range_ in ("day", "week", "month", "year"):
        body = client.get(PATH, headers=A, params={"range": range_}).json()
        assert body["range"] == range_
        assert body["anchor"] == "2026-01-10"
        assert body["today"] == "2026-01-10"
        assert body["tz"] == "Asia/Shanghai"
        assert body["summary"] == {"due": 0, "overdue": 0, "done": 0, "scheduled": 0}
        assert body["days"] == []
    year = client.get(PATH, headers=A, params={"range": "year"}).json()
    assert year["start"] == "2026-01-01" and year["end"] == "2026-12-31"
    assert year["months"] == [{"month": m, "due": 0, "done": 0, "scheduled": 0} for m in range(1, 13)]
    month = client.get(PATH, headers=A).json()
    assert month["range"] == "month"
    assert (month["start"], month["end"]) == ("2026-01-01", "2026-01-31")
    assert "months" not in month
    # Invalid range / anchor shapes are rejected before touching the calendar.
    assert client.get(PATH, headers=A, params={"range": "decade"}).status_code == 422
    assert client.get(PATH, headers=A, params={"anchor": "2026-1-1"}).status_code == 422
    assert client.get(PATH, headers=A, params={"anchor": "2026-02-31"}).status_code == 422


def test_anchor_year_out_of_range_is_rejected_without_overflow(client):
    for anchor in ("9999-12-31", "1969-12-31", "0001-01-01"):
        res = client.get(PATH, headers=A, params={"anchor": anchor})
        assert res.status_code == 400
        assert res.json()["detail"] == "anchor_year_out_of_range"
    for range_ in ("day", "week", "month", "year"):
        assert client.get(PATH, headers=A, params={"range": range_, "anchor": "9998-12-31"}).status_code == 200


def test_overdue_today_future_nodes_logs_and_four_views(client):
    body = import_course(client).json()
    n0, n1, n2 = (node["node_id"] for node in body["nodes"])
    with closing(db.connect()) as conn:
        _set_node(conn, "A", n0, next_review_at="2026-01-08T20:00:00.000000Z")
        _set_node(conn, "A", n2, next_review_at="2026-01-12T02:00:00.000000Z")
        _log(conn, "A", n0, datetime(2026, 1, 10, 1, 0), rating=3)
        _log(conn, "A", n0, datetime(2026, 1, 10, 2, 0), rating=2)
        _log(conn, "A", n2, datetime(2026, 1, 9, 15, 30), rating=4, mode="voice")
        # 2026-01-09T16:30Z is already 2026-01-10 00:30 in Asia/Shanghai.
        _log(conn, "A", n2, datetime(2026, 1, 9, 16, 30), rating=4)

    month = client.get(PATH, headers=A, params={"range": "month", "anchor": "2026-01-10"}).json()
    assert len(month["days"]) == 31
    today = _day(month, "2026-01-10")
    assert (today["due"], today["overdue"], today["done"]) == (2, 1, 3)
    assert [item["status"] for item in today["items"]] == ["overdue", "due", "done", "done", "done"]
    assert {item["node_id"] for item in today["items"] if item["status"] != "done"} == {n0, n1}
    overdue_item = today["items"][0]
    assert overdue_item["concept"] == "极限" and overdue_item["snippet"].startswith("极限")
    assert overdue_item["stability"] is None and overdue_item["next_review_at"] == "2026-01-08T20:00:00.000000Z"
    done_items = [item for item in today["items"] if item["status"] == "done"]
    assert all(item["rating"] in (2, 3, 4) and item["reviewed_at"] for item in done_items)

    yesterday = _day(month, "2026-01-09")
    assert (yesterday["due"], yesterday["overdue"], yesterday["done"]) == (0, 0, 1)
    assert yesterday["items"][0]["mode"] == "voice" and yesterday["items"][0]["rating"] == 4
    future = _day(month, "2026-01-12")
    assert (future["due"], future["overdue"], future["done"]) == (1, 0, 0)
    assert future["items"][0]["status"] == "upcoming" and future["items"][0]["node_id"] == n2
    assert month["summary"] == {"due": 2, "overdue": 1, "done": 4, "scheduled": 3}
    assert _day(month, "2026-01-11")["items"] == []

    utc = client.get(PATH, headers=A, params={"anchor": "2026-01-10", "tz": "UTC"}).json()
    assert utc["tz"] == "UTC"
    assert (_day(utc, "2026-01-09")["done"], _day(utc, "2026-01-10")["done"]) == (2, 2)
    assert _day(utc, "2026-01-10")["overdue"] == 1
    assert utc["summary"] == {"due": 2, "overdue": 1, "done": 4, "scheduled": 3}

    day = client.get(PATH, headers=A, params={"range": "day", "anchor": "2026-01-12"}).json()
    assert day["start"] == day["end"] == "2026-01-12"
    assert len(day["days"]) == 1
    assert (day["days"][0]["due"], day["days"][0]["items"][0]["status"]) == (1, "upcoming")
    assert day["summary"] == {"due": 0, "overdue": 0, "done": 0, "scheduled": 1}

    week = client.get(PATH, headers=A, params={"range": "week", "anchor": "2026-01-10"}).json()
    assert (week["start"], week["end"]) == ("2026-01-05", "2026-01-11")
    assert len(week["days"]) == 7
    assert week["summary"] == {"due": 2, "overdue": 1, "done": 4, "scheduled": 2}
    assert _day(week, "2026-01-12") is None

    year = client.get(PATH, headers=A, params={"range": "year", "anchor": "2026-01-10"}).json()
    assert (year["start"], year["end"]) == ("2026-01-01", "2026-12-31")
    assert [item["date"] for item in year["days"]] == ["2026-01-09", "2026-01-10", "2026-01-12"]
    assert all("items" not in item for item in year["days"])
    assert year["summary"] == {"due": 2, "overdue": 1, "done": 4, "scheduled": 3}
    assert len(year["months"]) == 12 and year["months"][0] == {"month": 1, "due": 2, "done": 4, "scheduled": 3}
    assert all(entry == {"month": m, "due": 0, "done": 0, "scheduled": 0}
               for m, entry in enumerate(year["months"], 1) if m != 1)


def test_timezone_setting_override_and_safe_fallback(client, clock):
    body = import_course(client).json()
    n0, n1 = (node["node_id"] for node in body["nodes"][:2])
    clock.moment = datetime(2026, 1, 11, 3, 0, 0)  # 2026-01-10 22:00 in New York
    with closing(db.connect()) as conn:
        conn.execute("UPDATE users SET settings_json=? WHERE id=?", ('{"tz": "America/New_York"}', "A"))
        _set_node(conn, "A", n0, next_review_at="2026-01-11T01:00:00.000000Z")
        _set_node(conn, "A", n1, next_review_at="2026-01-11T06:00:00.000000Z")

    local = client.get(PATH, headers=A, params={"range": "day"}).json()
    assert local["tz"] == "America/New_York"
    assert local["today"] == "2026-01-10"
    assert local["days"][0]["date"] == "2026-01-10" and local["days"][0]["due"] == 2
    month = client.get(PATH, headers=A, params={"anchor": "2026-01-10"}).json()
    assert _day(month, "2026-01-10")["due"] == 2
    assert _day(month, "2026-01-11")["due"] == 1
    assert _day(month, "2026-01-11")["items"][0]["status"] == "upcoming"
    assert _day(month, "2026-01-11")["items"][0]["node_id"] == n1

    shanghai = client.get(PATH, headers=A, params={"range": "day", "tz": "Asia/Shanghai"}).json()
    assert shanghai["tz"] == "Asia/Shanghai" and shanghai["today"] == "2026-01-11"
    assert shanghai["summary"]["due"] == 3 and shanghai["days"][0]["overdue"] == 1

    fallback = client.get(PATH, headers=A, params={"range": "day", "tz": "Not/AZone"}).json()
    assert fallback["tz"] == "America/New_York" and fallback["today"] == "2026-01-10"

    with closing(db.connect()) as conn:
        conn.execute("UPDATE users SET settings_json=? WHERE id=?", ('{"tz": "Mars/Olympus"}', "A"))
    default = client.get(PATH, headers=A, params={"range": "day"}).json()
    assert default["tz"] == "Asia/Shanghai" and default["today"] == "2026-01-11"
    still_local = client.get(PATH, headers=A, params={"range": "day", "tz": "Bad/Zone"}).json()
    assert still_local["tz"] == "Asia/Shanghai"


def test_cross_tenant_isolation_and_disabled_nodes(client):
    body = import_course(client).json()
    n0, n1 = (node["node_id"] for node in body["nodes"][:2])
    client.post(f"/reviews/{n0}/rate", headers=A, json={"rating": 3})
    with closing(db.connect()) as conn:
        _set_node(conn, "A", n1, review_enabled=0)

    mine = client.get(PATH, headers=A, params={"range": "month"}).json()
    assert mine["summary"] == {"due": 1, "overdue": 0, "done": 1, "scheduled": 2}
    today_items = _day(mine, "2026-01-10")["items"]
    assert {item["concept"] for item in today_items} == {"极限", "积分"}
    assert [item["status"] for item in today_items] == ["due", "done"]
    assert all(item["concept"] != "导数" for item in today_items)
    assert client.get(PATH, headers=B).json()["summary"] == {"due": 0, "overdue": 0, "done": 0, "scheduled": 0}
    assert client.get(PATH, headers=B).json()["days"] == []

    other = private_note(client, headers=B, title="乙的私人讲义").json()
    other_ids = [node["node_id"] for node in other["nodes"]]
    theirs = client.get(PATH, headers=B, params={"range": "month"}).json()
    assert theirs["summary"]["scheduled"] == len(other_ids)
    assert {item["node_id"] for item in _day(theirs, "2026-01-10")["items"]} == set(other_ids)
    assert theirs["summary"]["done"] == 0
    again = client.get(PATH, headers=A, params={"range": "month"}).json()
    assert all(item["node_id"] not in other_ids for item in _day(again, "2026-01-10")["items"])

    for node in body["nodes"]:
        with closing(db.connect()) as conn:
            _set_node(conn, "A", node["node_id"], review_enabled=0)
    with closing(db.connect()) as conn:
        conn.execute("DELETE FROM review_logs WHERE user_id=?", ("A",))
    disabled = client.get(PATH, headers=A, params={"range": "month"}).json()
    assert disabled["summary"] == {"due": 0, "overdue": 0, "done": 0, "scheduled": 0}
    assert disabled["days"] == []


def test_real_rating_refreshes_calendar_and_item_cap(client):
    body = import_course(client).json()
    node_id = body["nodes"][0]["node_id"]
    rated = client.post(f"/reviews/{node_id}/rate", headers=A, json={"rating": 4}).json()
    calendar = client.get(PATH, headers=A, params={"range": "month"}).json()
    today = _day(calendar, "2026-01-10")
    assert (today["due"], today["overdue"], today["done"]) == (2, 0, 1)
    done = next(item for item in today["items"] if item["status"] == "done")
    assert done["rating"] == 4 and done["node_id"] == node_id
    assert done["next_review_at"] == rated["node"]["next_review_at"]
    scheduled = _day(calendar, "2026-01-18")
    assert scheduled["due"] == 1 and scheduled["items"][0]["status"] == "upcoming"
    assert scheduled["items"][0]["node_id"] == node_id
    assert calendar["summary"] == {"due": 2, "overdue": 0, "done": 1, "scheduled": 3}

    text = "\n\n".join(f"概念{i}：第 {i} 条正文。" for i in range(35))
    many = client.post("/sources", headers=B, json={"kind": "text", "title": "批量", "text": text}).json()
    assert len(many["nodes"]) == 35
    crowd = client.get(PATH, headers=B, params={"range": "day"}).json()
    assert crowd["days"][0]["due"] == 35
    assert len(crowd["days"][0]["items"]) == 30
    assert crowd["summary"]["scheduled"] == 35
