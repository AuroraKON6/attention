"""Plan from confirmed positions only. All offsets are half-open, in Unicode characters or ms."""

import hashlib
import json
from datetime import UTC, datetime, timedelta
from zoneinfo import ZoneInfo

from fastapi import HTTPException

from . import db, library


def local_day(now, tz):
    return now.replace(tzinfo=UTC).astimezone(ZoneInfo(tz)).date().isoformat()


def midnight(day, tz):
    tomorrow = datetime.fromisoformat(day) + timedelta(days=1)
    return tomorrow.replace(tzinfo=ZoneInfo(tz)).astimezone(UTC).replace(tzinfo=None)


def elapsed(d, now):
    start = db.parse(d["focus_started_at"])
    end = midnight(d["local_day"], d["tz"])
    return max(0, int((min(now, end) - start).total_seconds())) if start else 0


def head(conn, uid, sid):
    return conn.execute("SELECT id,reader_json FROM nodes WHERE user_id=? AND source_id=?"
                        " ORDER BY ordinal LIMIT 1", (uid, sid)).fetchone()


def advance(conn, uid, item, through):
    sid = item["source_id"]
    node = conn.execute("SELECT n.ordinal FROM nodes n JOIN sources s ON n.source_id=s.id"
                        " WHERE n.user_id=? AND n.id=? AND s.id=? AND (s.owner_id IS NULL OR s.owner_id=?)",
                        (uid, item["node_id"], sid, uid)).fetchone()
    if not node:
        raise HTTPException(404, "source_not_found")
    first = head(conn, uid, sid)
    reader = json.loads(first["reader_json"])
    reader["plan"] = [node["ordinal"], through]
    conn.execute("UPDATE nodes SET reader_json=? WHERE user_id=? AND id=?",
                 (json.dumps(reader, ensure_ascii=False), uid, first["id"]))
    item["through"] = through


def span(atom):
    if cues := [c for c in atom.get("cues", []) if c["end_ms"] is not None]:
        return min(c["start_ms"] for c in cues), max(c["end_ms"] for c in cues)
    loc = atom.get("locator") or {}
    if "start_ms" in loc and "end_ms" in loc:
        return loc["start_ms"], loc["end_ms"]
    if atom.get("start_sec") is not None and atom.get("end_sec") is not None:
        return atom["start_sec"] * 1000, atom["end_sec"] * 1000
    return 0, 0


def segments(conn, uid, sid):
    src = library.sources((conn, {"id": uid}), sid)
    if not src:
        raise HTTPException(404, "source_not_found")
    nodes = {n["ordinal"]: n["id"] for n in conn.execute(
        "SELECT id,ordinal FROM nodes WHERE user_id=? AND source_id=?", (uid, sid))}
    ordinal, offset = json.loads(src["reader_json"]).get("plan", [-1, 0])
    end = 0
    for atom in sorted(json.loads(src["atoms_json"]), key=lambda a: a["ordinal"]):
        index, body = atom["ordinal"], atom["body"]
        if index < 0 or index not in nodes or not library.study_material(atom):
            continue  # speaker notes and unverified formulas never become study items or quiz text
        if src["kind"] in ("course", "video"):
            start, stop = span(atom)
            start, end, unit = max(end, start), max(end, stop), "ms"
        elif src["kind"] == "pdf" and not body.strip():
            start, stop, unit = 0, 1, "page"
        else:
            start, stop, unit = 0, len(body), "char"
        if index == ordinal:
            start = max(start, offset)
        if index >= ordinal and start < stop:
            yield nodes[index], unit, start, stop, body


def cost(unit, start, stop, body):
    if unit == "ms":
        return stop - start
    return max(15000, 150 * sum(not c.isspace() for c in body[start:stop]))


def task(uid, sid, node, unit, start, stop, ms):
    digest = hashlib.sha256(json.dumps([uid, sid, node, unit, start, stop]).encode()).hexdigest()[:24]
    return {"item_id": digest, "source_id": sid, "node_id": node, "unit": unit,
            "from": start, "to": stop, "budget_sec": ms / 1000, "through": start}


def tasks(day):
    return [i for i in day["items"] if "item_id" in i]


def complete(day):
    items = tasks(day)
    return bool(items) and all(i["through"] == i["to"] for i in items)


def carry_quiz(last):
    if not last or last["checked_at"]:
        return None
    if last["quiz"].get("carry"):
        return last["quiz"]["carry"]
    if last["mode"] == "strict" and complete(last):
        return last["quiz"].get("range") or next((i for i in tasks(last) if i["unit"] != "page"), None)


def plan(conn, uid, ids, minutes, day, previous=None):
    # Same-day edits retain credit for exactly the confirmed prefix, even after a free interlude.
    kept = [i for i in day["items"] if "item_id" not in i or i["through"] == i["to"]]
    partial = {i["node_id"]: i["from"] for i in tasks(day) if i["from"] < i["through"] < i["to"]}
    left = minutes * 60000 - sum(round(i.get("budget_sec", 0) * 1000) for i in kept)
    # Revisit unfinished sources first, without replaying any historical day.
    carry = [i["source_id"] for i in tasks(previous) if i["through"] < i["to"] and i["source_id"] in ids] if previous else []
    for sid in dict.fromkeys(carry + ids):
        for node, unit, through, stop, body in segments(conn, uid, sid):
            start = partial.get(node, through)
            ms = cost(unit, start, stop, body)
            cut = ms > left
            if cut:
                if left <= 0 or (unit != "ms" and left < 15000):
                    return kept
                if unit == "ms":
                    stop, ms = start + left, left
                else:
                    chars = (i for i in range(start, stop) if not body[i].isspace())
                    stop = next(i for n, i in enumerate(chars) if n == left // 150)
                stop = max(stop, through)
                ms = cost(unit, start, stop, body)
            kept.append(dict(task(uid, sid, node, unit, start, stop, ms), through=through))
            if cut:
                return kept
            left -= ms
    return kept


def original(conn, uid, item):
    row = conn.execute("SELECT n.ordinal,s.atoms_json FROM nodes n JOIN sources s ON s.id=n.source_id"
                       " WHERE n.user_id=? AND n.id=? AND s.id=? AND (s.owner_id IS NULL OR s.owner_id=?)",
                       (uid, item["node_id"], item["source_id"], uid)).fetchone()
    if row:
        for atom in json.loads(row["atoms_json"]):
            if atom["ordinal"] == row["ordinal"]:
                return atom
    raise HTTPException(404, "source_not_found")
