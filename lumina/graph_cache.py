"""Independent, safely deletable SQLite cache for graph insight responses.

The file lives next to the main database (or at LUMINA_GRAPH_CACHE_DB) and never
touches the eight core tables or PostgreSQL migrations.
"""

from __future__ import annotations

import json
import os
import sqlite3
import threading
from contextlib import closing
from datetime import timedelta

from . import db

TTL_DAYS = 30
MAX_ENTRIES = 256
MAX_BYTES = 64 * 1024
SCHEMA = """CREATE TABLE IF NOT EXISTS graph_insight_cache(
  user_id TEXT NOT NULL,
  cache_key TEXT NOT NULL,
  response_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  last_used_at TEXT NOT NULL,
  PRIMARY KEY(user_id, cache_key)
)"""
_LOCK = threading.Lock()


def database_path() -> str:
    override = os.getenv("LUMINA_GRAPH_CACHE_DB", "").strip()
    if override:
        return override
    raw = (os.getenv("LUMINA_DATABASE_URL") or os.getenv("LUMINA_DB") or db.DEFAULT_DB).strip()
    if raw.startswith("sqlite://"):
        raw = raw.removeprefix("sqlite://")
        if raw.startswith("//"):
            raw = "/" + raw.lstrip("/")
    if raw in (":memory:", "/:memory:"):
        return ":memory:"
    if "://" in raw:
        return "/data/r3-cache.sqlite3"
    return os.path.join(os.path.dirname(os.path.abspath(raw)), "r3-cache.sqlite3")


def _connect() -> sqlite3.Connection:
    path = database_path()
    if path != ":memory:":
        parent = os.path.dirname(os.path.abspath(path))
        if parent:
            os.makedirs(parent, exist_ok=True)
    conn = sqlite3.connect(path, timeout=10.0, isolation_level=None)
    conn.row_factory = sqlite3.Row
    conn.execute(SCHEMA)
    if os.name != "nt" and path != ":memory:":
        try:
            os.chmod(path, 0o600)
        except OSError:
            pass
    return conn


def get(user_id: str, cache_key: str):
    now = db.now()
    with _LOCK, closing(_connect()) as conn:
        row = conn.execute(
            "SELECT response_json,created_at FROM graph_insight_cache WHERE user_id=? AND cache_key=?",
            (user_id, cache_key)).fetchone()
        if row is None:
            return None
        created = db.parse(row["created_at"])
        if created is None or now - created >= timedelta(days=TTL_DAYS):
            conn.execute("DELETE FROM graph_insight_cache WHERE user_id=? AND cache_key=?",
                         (user_id, cache_key))
            return None
        try:
            value = json.loads(row["response_json"])
        except (TypeError, ValueError):
            conn.execute("DELETE FROM graph_insight_cache WHERE user_id=? AND cache_key=?",
                         (user_id, cache_key))
            return None
        conn.execute("UPDATE graph_insight_cache SET last_used_at=? WHERE user_id=? AND cache_key=?",
                     (db.fmt(now), user_id, cache_key))
        return value


def put(user_id: str, cache_key: str, response) -> bool:
    if isinstance(response, str):
        raw = response
    else:
        try:
            raw = json.dumps(response, ensure_ascii=False, separators=(",", ":"), allow_nan=False)
        except (TypeError, ValueError):
            return False
    if len(raw.encode("utf-8")) > MAX_BYTES:
        return False
    try:
        json.loads(raw)
    except (TypeError, ValueError):
        return False
    now = db.now()
    stamp = db.fmt(now)
    cutoff = db.fmt(now - timedelta(days=TTL_DAYS))
    with _LOCK, closing(_connect()) as conn:
        conn.execute("BEGIN IMMEDIATE")
        try:
            conn.execute("DELETE FROM graph_insight_cache WHERE user_id=? AND created_at<=?",
                         (user_id, cutoff))
            conn.execute(
                "INSERT INTO graph_insight_cache(user_id,cache_key,response_json,created_at,last_used_at)"
                " VALUES(?,?,?,?,?) ON CONFLICT(user_id,cache_key) DO UPDATE SET"
                " response_json=excluded.response_json,created_at=excluded.created_at,"
                " last_used_at=excluded.last_used_at",
                (user_id, cache_key, raw, stamp, stamp))
            stale = conn.execute(
                "SELECT cache_key FROM graph_insight_cache WHERE user_id=?"
                " ORDER BY last_used_at DESC, rowid DESC LIMIT -1 OFFSET ?",
                (user_id, MAX_ENTRIES)).fetchall()
            if stale:
                conn.executemany(
                    "DELETE FROM graph_insight_cache WHERE user_id=? AND cache_key=?",
                    [(user_id, row["cache_key"]) for row in stale])
            conn.execute("COMMIT")
        except BaseException:
            conn.execute("ROLLBACK")
            raise
    return True
