"""Reflection isolation: heatmap, FSRS and source-deletion reference cleanup."""

import json
from contextlib import closing

from conftest import A, B
from lumina import db, schedule, sources_v3, study_activity

DAY = "2026-01-10"
STAMP = "2026-01-10T09:00:00.000000Z"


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
    return source, nid


def study_day(conn, uid, day, *, focus_sec=0, mode="gentle", checked_at=None, items=()):
    db.ensure_user(conn, uid)
    conn.execute(
        "INSERT INTO study_days(user_id,local_day,tz,mode,items_json,focus_sec,checked_at)"
        " VALUES (?,?,?,?,?,?,?)",
        (uid, day, "Asia/Shanghai", mode, json.dumps(list(items), ensure_ascii=False), focus_sec, checked_at))


def reflection(text="今日复盘"):
    return {"kind": "reflection", "state": "great", "text": text, "updated_at": STAMP}


def activity(client, headers=A):
    res = client.get("/v3/study/activity?year=2026", headers=headers)
    assert res.status_code == 200, res.text
    return res.json()


def test_reflection_does_not_change_heatmap_counts_levels_or_active_days(client):
    with connect() as conn:
        nodes = {uid: node(conn, uid)[1] for uid in ("A", "B")}
        for uid in ("A", "B"):
            items = [
                {"kind": "record", "text": "记录", "at": STAMP},
                {"item_id": "done", "source_id": "s", "node_id": nodes[uid],
                 "from": 0, "to": 10, "through": 10},
            ]
            if uid == "A":
                items.append(reflection())
            study_day(conn, uid, DAY, focus_sec=1500, checked_at=STAMP, items=items)
        study_day(conn, "A", "2026-01-09", mode="free", items=[reflection("只有复盘")])
    body_a, body_b = activity(client, A), activity(client, B)
    assert body_a == body_b
    assert body_a["active_days"] == 1 and body_a["total"] == 4
    assert [d["date"] for d in body_a["days"]] == [DAY]
    assert body_a["days"][0]["count"] == 4 and body_a["days"][0]["level"] == 2
    assert body_a["current_streak"] == 1 and body_a["longest_streak"] == 1

    day = client.post("/v3/study/today", headers=A).json()
    res = client.post("/v3/study/reflection", headers=A,
                      json={"local_day": day["local_day"], "base_rev": day["rev"],
                            "state": "steady", "text": "今天平稳"})
    assert res.status_code == 200, res.text
    assert activity(client, A) == body_a


def test_item_units_explicitly_skips_reflection_even_when_task_shaped():
    raw = json.dumps([
        reflection(),
        {"kind": "reflection", "item_id": "looks-like-task", "from": 0, "to": 10, "through": 10},
        {"kind": "record", "text": "记录", "at": STAMP},
        {"item_id": "done", "source_id": "s", "node_id": "n", "from": 0, "to": 10, "through": 10},
    ], ensure_ascii=False)
    assert study_activity.item_units(raw) == 2
    assert study_activity.item_units(json.dumps([reflection()], ensure_ascii=False)) == 0
    assert study_activity.item_units("{broken") == 0
    assert schedule.tasks({"items": [reflection(), {"item_id": "done", "through": 1, "to": 1}]}) == [
        {"item_id": "done", "through": 1, "to": 1}]
    assert schedule.complete({"items": [reflection()]}) is False


def test_reflection_write_does_not_touch_fsrs_nodes_or_review_logs(client):
    with connect() as conn:
        source, nid = node(conn, "A")
        conn.execute("UPDATE nodes SET stability=?,difficulty=?,last_rating=?,last_review_at=?,"
                     "next_review_at=?,reader_json=? WHERE user_id='A' AND id=?",
                     (3.5, 4.25, 3, "2026-01-09T00:00:00.000000Z", "2026-01-12T00:00:00.000000Z",
                      json.dumps({"plan": [1, 0]}), nid))
        conn.execute("INSERT INTO review_logs(id,user_id,node_id,mode,rating,reviewed_at) VALUES (?,?,?,?,?,?)",
                     ("rl-1", "A", nid, "note", 3, "2026-01-09T00:00:00.000000Z"))
        conn.execute("UPDATE users SET settings_json=? WHERE id='A'",
                     (json.dumps({"source_ids": [source]}),))
    day = client.post("/v3/study/today", headers=A).json()
    with connect() as conn:
        node_before = dict(conn.execute("SELECT * FROM nodes WHERE user_id='A' AND id=?", (nid,)).fetchone())
        logs_before = [dict(r) for r in conn.execute("SELECT * FROM review_logs WHERE user_id='A' ORDER BY id")]
        day_before = dict(conn.execute("SELECT * FROM study_days WHERE user_id='A' AND local_day=?",
                                       (day["local_day"],)).fetchone())
    res = client.post("/v3/study/reflection", headers=A,
                      json={"local_day": day["local_day"], "base_rev": day["rev"],
                            "state": "great", "text": "复盘不改 FSRS"})
    assert res.status_code == 200, res.text
    with connect() as conn:
        node_after = dict(conn.execute("SELECT * FROM nodes WHERE user_id='A' AND id=?", (nid,)).fetchone())
        logs_after = [dict(r) for r in conn.execute("SELECT * FROM review_logs WHERE user_id='A' ORDER BY id")]
        day_after = dict(conn.execute("SELECT * FROM study_days WHERE user_id='A' AND local_day=?",
                                      (day["local_day"],)).fetchone())
    assert node_after == node_before
    assert logs_after == logs_before
    assert day_after["checked_at"] == day_before["checked_at"]
    assert day_after["quiz_json"] == day_before["quiz_json"]
    assert day_after["quiz_node_id"] == day_before["quiz_node_id"]
    assert day_after["focus_sec"] == day_before["focus_sec"]
    assert day_after["focus_started_at"] == day_before["focus_started_at"]
    assert day_after["rev"] == day_before["rev"] + 1


def test_remove_study_references_preserves_reflection_and_leaves_row_untouched(client):
    with connect() as conn:
        source, nid = node(conn, "A")
        study_day(conn, "A", DAY, items=[
            reflection("保留"),
            {"item_id": "task", "source_id": source, "node_id": nid, "from": 0, "to": 10, "through": 5},
        ])
        study_day(conn, "A", "2026-01-09", mode="free", items=[reflection("仅复盘")])
        conn.execute("UPDATE study_days SET rev=7 WHERE user_id='A' AND local_day='2026-01-09'")
    with connect() as conn, db.tx(conn, "A"):
        sources_v3._remove_study_references(conn, "A", source, [nid])
        rows = {r["local_day"]: dict(r) for r in conn.execute("SELECT * FROM study_days WHERE user_id='A'")}
    assert json.loads(rows[DAY]["items_json"]) == [reflection("保留")]
    assert rows[DAY]["rev"] == 2
    assert rows["2026-01-09"]["rev"] == 7
    assert json.loads(rows["2026-01-09"]["items_json"]) == [reflection("仅复盘")]
    body = client.get("/v3/study/reflection?from=2026-01-01&to=2026-01-31", headers=A).json()
    assert [d["text"] for d in body["days"]] == ["仅复盘", "保留"]
    assert body["stats"]["total_days"] == 2


def test_reflection_get_is_strict_read_only_across_month_and_never_settles(client, clock, monkeypatch):
    with connect() as conn:
        study_day(conn, "A", "2026-01-09", focus_sec=0, mode="gentle", checked_at=STAMP,
                  items=[reflection("昨日复盘")])
        conn.execute("UPDATE study_days SET focus_started_at=?, rev=3 WHERE user_id='A' AND local_day='2026-01-09'",
                     ("2026-01-09T09:00:00.000000Z",))
        conn.execute("UPDATE users SET quota_month='2025-12', voice_used_sec=484 WHERE id='A'")
        user_before = dict(conn.execute("SELECT * FROM users WHERE id='A'").fetchone())
        day_before = dict(conn.execute("SELECT * FROM study_days WHERE user_id='A' AND local_day='2026-01-09'").fetchone())
    calls = {"tx": 0, "ensure_user": 0, "resolve_tz": 0}
    real_tx, real_ensure, real_resolve = db.tx, db.ensure_user, study_activity.resolve_tz
    def counted_tx(*args, **kwargs):
        calls["tx"] += 1
        return real_tx(*args, **kwargs)
    def counted_ensure(*args, **kwargs):
        calls["ensure_user"] += 1
        return real_ensure(*args, **kwargs)
    def counted_resolve(*args, **kwargs):
        calls["resolve_tz"] += 1
        return real_resolve(*args, **kwargs)
    monkeypatch.setattr(db, "tx", counted_tx)
    monkeypatch.setattr(db, "ensure_user", counted_ensure)
    monkeypatch.setattr(study_activity, "resolve_tz", counted_resolve)
    clock.advance(days=1)
    res = client.get("/v3/study/reflection?from=2026-01-01&to=2026-01-31", headers=A)
    assert res.status_code == 200, res.text
    assert res.json()["days"] == [{"local_day": "2026-01-09", "state": "great", "text": "昨日复盘", "updated_at": STAMP}]
    with connect() as conn:
        assert dict(conn.execute("SELECT * FROM users WHERE id='A'").fetchone()) == user_before
        assert dict(conn.execute("SELECT * FROM study_days WHERE user_id='A' AND local_day='2026-01-09'").fetchone()) == day_before
    assert calls == {"tx": 0, "ensure_user": 0, "resolve_tz": 0}
