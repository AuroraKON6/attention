"""Byte accounting shared by legacy writes, document edits and offline upgrades."""

import json
import sqlite3

from . import db


def charge_ai(conn, uid, limit, now):
    """Reserve one outbound request, rolling the counter forward on UTC dates only."""
    day = now.date().isoformat()
    used = "CASE WHEN ai_day=? THEN ai_used ELSE 0 END"
    with db.writer(conn):
        return conn.execute(
            f"UPDATE users SET ai_used=({used})+1, ai_day=? WHERE id=? AND ai_day<=? AND ({used})<?",
            (day, day, uid, day, day, limit)).rowcount == 1


def size(*values):
    return sum(len(value.encode("utf-8")) for value in values)


def ink_bytes(reader_json):
    """Measure only the persisted ink subtree with the same canonical encoding everywhere."""
    try:
        state = json.loads(reader_json or "{}")
    except (ValueError, TypeError):
        return 0
    ink = state.get("ink") if isinstance(state, dict) else None
    if ink is None:
        return 0
    return len(json.dumps(ink, ensure_ascii=False, separators=(",", ":")).encode("utf-8"))


def margins(entries):
    return sum(size(item.get("quote", ""), item["text"]) for item in entries)


def adjust(conn, uid, delta):
    from .entitlements import charge_storage
    if delta:
        charge_storage(conn, uid, delta)


def recount(conn, uid):
    rows = conn.execute("SELECT body,annotations_json,reader_json FROM nodes WHERE user_id=?", (uid,))
    total = sum(size(r["body"]) + margins(json.loads(r["annotations_json"])) + ink_bytes(r["reader_json"])
                for r in rows)
    for row in conn.execute(
        "SELECT atoms_json,blob_bytes FROM sources WHERE owner_id=? OR (owner_id IS NULL"
        " AND url_hash IS NULL AND id IN (SELECT source_id FROM nodes WHERE user_id=?))", (uid, uid)
    ):
        total += row["blob_bytes"] + sum(size(atom["body"]) for atom in json.loads(row["atoms_json"]))
    total += sum(size(row["markdown"]) for row in conn.execute(
        "SELECT markdown FROM documents WHERE user_id=?", (uid,)))
    total += sum(size(row["quote"], row["comment_text"]) + row["image_bytes"] for row in conn.execute(
        "SELECT quote,comment_text,image_bytes FROM annotations WHERE user_id=?", (uid,)))
    return total


def recount_all(conn):
    """Reconcile totals even for a plain sqlite3 connection supplied by the offline upgrader."""
    sqlite = isinstance(conn, sqlite3.Connection)
    if sqlite:
        previous, conn.row_factory = conn.row_factory, sqlite3.Row
    try:
        for user in conn.execute("SELECT id,storage_bytes FROM users"):
            # Offline reconciliation must preserve existing data even after plan expiry.
            actual = recount(conn, user["id"])
            if actual != user["storage_bytes"]:
                conn.execute("UPDATE users SET storage_bytes=? WHERE id=?", (actual, user["id"]))
    finally:
        if sqlite:
            conn.row_factory = previous
