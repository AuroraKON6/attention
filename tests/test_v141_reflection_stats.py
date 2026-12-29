"""Read-only reflection history, tz today boundaries and streak statistics."""

import json
from contextlib import closing

from conftest import A, B
from lumina import db, study_days

TODAY = "2026-01-10"


def connect():
    return closing(db.connect())


def refl(state="great", text="心得", updated="2026-01-10T09:00:00.000000Z"):
    return {"kind": "reflection", "state": state, "text": text, "updated_at": updated}


def seed(uid, day, items=None, *, raw_items=None, tz="Asia/Shanghai", mode="free", focus_sec=0,
         checked_at=None, quiz_json="{}"):
    with connect() as conn:
        db.ensure_user(conn, uid)
        items_json = raw_items if raw_items is not None else json.dumps(items or [], ensure_ascii=False)
        conn.execute(
            "INSERT OR REPLACE INTO study_days(user_id,local_day,tz,mode,items_json,focus_sec,checked_at,quiz_json)"
            " VALUES (?,?,?,?,?,?,?,?)",
            (uid, day, tz, mode, items_json, focus_sec, checked_at, quiz_json))


def get(client, query, headers=A):
    return client.get("/v3/study/reflection" + query, headers=headers)


def test_history_days_sorted_and_stats_span_full_table(client):
    seed("A", "2025-12-31", [refl(text="去年")])
    for day in ("2026-01-03", "2026-01-04", "2026-01-05", "2026-01-08", "2026-01-09"):
        seed("A", day, [refl(text=f"day-{day}")])
    res = get(client, "?from=2026-01-01&to=2026-01-09")
    assert res.status_code == 200, res.text
    assert res.headers["cache-control"] == "private, no-store"
    body = res.json()
    assert body["tz"] == "Asia/Shanghai" and body["today"] == TODAY
    assert [d["local_day"] for d in body["days"]] == [
        "2026-01-03", "2026-01-04", "2026-01-05", "2026-01-08", "2026-01-09"]
    assert body["days"][0] == {
        "local_day": "2026-01-03", "state": "great", "text": "day-2026-01-03",
        "updated_at": "2026-01-10T09:00:00.000000Z"}
    # Current streak tolerates today being empty and counts back from yesterday (08, 09).
    assert body["stats"] == {"current_streak": 2, "longest_streak": 3, "total_days": 6}

    seed("A", TODAY, [refl(text="today")])
    body = get(client, "?from=2026-01-01&to=2026-01-10").json()
    assert [d["local_day"] for d in body["days"]][-1] == TODAY
    assert body["stats"] == {"current_streak": 3, "longest_streak": 3, "total_days": 7}

    seed("A", "2026-01-06", [refl()])
    seed("A", "2026-01-07", [refl()])
    body = get(client, "?from=2026-01-01&to=2026-01-10").json()
    assert body["stats"] == {"current_streak": 8, "longest_streak": 8, "total_days": 9}
    # A different user sees only their own rows.
    assert get(client, "?from=2026-01-01&to=2026-01-10", headers=B).json()["days"] == []
    assert get(client, "?from=2026-01-01&to=2026-01-10", headers=B).json()["stats"] == {
        "current_streak": 0, "longest_streak": 0, "total_days": 0}


def test_tz_today_future_readable_but_excluded_from_streaks(client):
    seed("A", TODAY, [refl(text="上海今天")])
    seed("A", "2026-01-09", [refl(text="昨天")])
    body = get(client, "?from=2026-01-01&to=2026-01-31").json()
    assert body["today"] == TODAY and body["stats"]["current_streak"] == 2

    # 09:00Z is still 2026-01-09 in Honolulu, so the 01-10 row is a readable future day.
    body = get(client, "?from=2026-01-01&to=2026-01-31&tz=Pacific/Honolulu").json()
    assert body["tz"] == "Pacific/Honolulu" and body["today"] == "2026-01-09"
    assert [d["local_day"] for d in body["days"]] == ["2026-01-09", TODAY]
    assert body["stats"] == {"current_streak": 1, "longest_streak": 1, "total_days": 2}
    with connect() as conn:
        assert conn.execute("SELECT COUNT(*) FROM study_days WHERE user_id='A' AND local_day=?",
                            (TODAY,)).fetchone()[0] == 1

    # Saved user zone wins when the request omits tz; invalid zones fall back to the saved zone.
    with connect() as conn:
        conn.execute("UPDATE users SET settings_json=? WHERE id='A'",
                     (json.dumps({"tz": "Pacific/Honolulu"}),))
    body = get(client, "?from=2026-01-01&to=2026-01-31").json()
    assert body["tz"] == "Pacific/Honolulu" and body["today"] == "2026-01-09"
    body = get(client, "?from=2026-01-01&to=2026-01-31&tz=Not/A_Zone").json()
    assert body["tz"] == "Pacific/Honolulu" and body["today"] == "2026-01-09"


def test_corrupt_reflections_are_ignored_and_duplicates_keep_last_valid(client):
    valid = refl(state="calm", text="有效")
    older = refl(state="tired", text="旧值")
    seed("A", "2026-01-02", raw_items="{broken")
    seed("A", "2026-01-03", raw_items="{}")
    seed("A", "2026-01-04", [{"kind": "reflection", "state": "happy", "text": "x", "updated_at": "t"}])
    seed("A", "2026-01-05", [{"kind": "reflection", "state": "great", "text": "", "updated_at": "t"}])
    seed("A", "2026-01-06", [{"kind": "reflection", "state": "great", "text": "x" * 281, "updated_at": "t"}])
    seed("A", "2026-01-07", [{"kind": "reflection", "state": "great", "text": "a\nb", "updated_at": "t"}])
    seed("A", "2026-01-08", [{"kind": "reflection", "state": "great", "text": "ok", "updated_at": ""}])
    seed("A", "2026-01-09", [{"kind": "reflection", "state": "great", "text": 42, "updated_at": "t"}, "junk"])
    seed("A", "2026-01-10", [{**older, "updated_at": "2026-01-10T08:00:00.000000Z"}, "junk",
                             {**valid, "updated_at": "2026-01-10T09:00:00.000000Z"}])
    body = get(client, "?from=2026-01-01&to=2026-01-31").json()
    assert body["days"] == [{"local_day": "2026-01-10", "state": "calm", "text": "有效",
                             "updated_at": "2026-01-10T09:00:00.000000Z"}]
    assert body["stats"] == {"current_streak": 1, "longest_streak": 1, "total_days": 1}
    # A valid reflection plus a later corrupt one still exposes the valid one.
    seed("A", "2026-01-09", [valid, {"kind": "reflection", "state": "bad", "text": "x", "updated_at": "t"}])
    body = get(client, "?from=2026-01-09&to=2026-01-10").json()
    assert [d["local_day"] for d in body["days"]] == ["2026-01-09", "2026-01-10"]
    assert body["stats"]["total_days"] == 2


def test_invalid_ranges_return_422_invalid_range(client):
    cases = [
        "",
        "?from=2026-01-01",
        "?to=2026-01-01",
        "?from=2026-1-1&to=2026-01-02",
        "?from=2026-02-30&to=2026-03-01",
        "?from=2026-01-10&to=2026-01-01",
        "?from=2025-01-01&to=2026-01-03",
        "?from=2026-01-01&to=2027-02-01",
    ]
    for query in cases:
        res = get(client, query)
        assert res.status_code == 422, (query, res.text)
        assert res.json() == {"detail": "invalid_range"}
    assert get(client, "?from=2025-01-01&to=2026-01-02").status_code == 200
    assert get(client, "?from=2026-01-10&to=2026-01-10").status_code == 200
    assert client.get("/v3/study/reflection?from=2026-01-01&to=2026-01-02&bogus=1",
                      headers=A).status_code == 422


def test_read_never_calls_write_helpers_and_never_rewrites_rows(client, monkeypatch):
    seed("A", TODAY, [refl(text="只读")], mode="gentle", focus_sec=90, checked_at="2026-01-10T01:00:00.000000Z")
    with connect() as conn:
        before = [dict(r) for r in conn.execute("SELECT * FROM study_days ORDER BY user_id,local_day")]

    def forbidden(*args, **kwargs):
        raise AssertionError("read path must not touch write helpers")

    for name in ("current", "align", "save", "checked"):
        monkeypatch.setattr(study_days, name, forbidden)
    body = get(client, "?from=2026-01-01&to=2026-01-31").json()
    assert body["days"][0]["text"] == "只读"
    assert body["stats"]["total_days"] == 1
    with connect() as conn:
        after = [dict(r) for r in conn.execute("SELECT * FROM study_days ORDER BY user_id,local_day")]
    assert after == before
