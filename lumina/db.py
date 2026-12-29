"""SQLite by default, optional psycopg. Both use the same eight-table schema."""

from __future__ import annotations

import json
import os
import re
import sqlite3
import uuid
from contextlib import contextmanager, nullcontext
from datetime import datetime, timezone
from threading import Lock
from time import monotonic
from typing import Iterator

from fastapi import Header

from . import ai_access

TIME_FMT = "%Y-%m-%dT%H:%M:%S.%fZ"
DEFAULT_DB = "lumina.sqlite3"
FREE_VOICE_SEC = 600
PENDING_TTL, PENDING_LIMIT, PENDING_PER_USER = 3600, 1024, 64
_WRITER = Lock()

DEFAULT_AVATAR = {
    "vrm_url": "builtin://vrm/akari.vrm",
    "voice_id": "builtin://voice/aoi",
    "persona": {"name": "Lumina", "style": "耐心、简洁，先讲直觉再给例子"},
}

DDL = (
    """CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY, plan TEXT NOT NULL, quota_month TEXT NOT NULL,
  voice_limit_sec INTEGER NOT NULL, voice_used_sec INTEGER NOT NULL DEFAULT 0,
  avatar_json TEXT NOT NULL,
  settings_json TEXT NOT NULL DEFAULT '{}',
  settings_rev INTEGER NOT NULL DEFAULT 0,
  ai_day TEXT NOT NULL DEFAULT '',
  ai_used INTEGER NOT NULL DEFAULT 0,
  storage_bytes BIGINT NOT NULL DEFAULT 0,
  plan_until TEXT
)""",
    """CREATE TABLE IF NOT EXISTS sources (
  id TEXT PRIMARY KEY, kind TEXT NOT NULL, title TEXT NOT NULL,
  url TEXT, url_hash TEXT, vod_manifest_url TEXT,
  origin TEXT NOT NULL, atoms_json TEXT NOT NULL,
  owner_id TEXT REFERENCES users(id),
  snapshot_hash TEXT,
  blob_key TEXT,
  blob_bytes INTEGER NOT NULL DEFAULT 0
)""",
    "CREATE UNIQUE INDEX IF NOT EXISTS sources_url ON sources(url_hash)",
    """CREATE TABLE IF NOT EXISTS nodes (
  id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id),
  source_id TEXT NOT NULL REFERENCES sources(id), ordinal INTEGER NOT NULL,
  concept_key TEXT NOT NULL, body TEXT NOT NULL, start_sec INTEGER, end_sec INTEGER,
  annotations_json TEXT NOT NULL DEFAULT '[]',
  stability DOUBLE PRECISION, difficulty DOUBLE PRECISION, last_rating INTEGER,
  last_review_at TEXT, next_review_at TEXT NOT NULL,
  reader_json TEXT NOT NULL DEFAULT '{}',
  reader_rev INTEGER NOT NULL DEFAULT 0,
  review_enabled INTEGER NOT NULL DEFAULT 1
  CHECK (review_enabled IN (0,1)),
  UNIQUE(user_id,source_id,ordinal), UNIQUE(user_id,id)
)""",
    "CREATE INDEX IF NOT EXISTS nodes_due ON nodes(user_id,next_review_at)",
    "CREATE INDEX IF NOT EXISTS nodes_concept ON nodes(user_id,concept_key)",
    """CREATE TABLE IF NOT EXISTS edges (
  user_id TEXT NOT NULL, to_id TEXT NOT NULL, prereq_key TEXT NOT NULL,
  PRIMARY KEY(user_id,to_id,prereq_key),
  FOREIGN KEY(user_id,to_id) REFERENCES nodes(user_id,id)
)""",
    """CREATE TABLE IF NOT EXISTS review_logs (
  id TEXT PRIMARY KEY, user_id TEXT NOT NULL, node_id TEXT NOT NULL,
  mode TEXT NOT NULL, rating INTEGER NOT NULL, reviewed_at TEXT NOT NULL,
  evidence_json TEXT NOT NULL DEFAULT '{}',
  FOREIGN KEY(user_id,node_id) REFERENCES nodes(user_id,id)
)""",
    "CREATE INDEX IF NOT EXISTS logs_period ON review_logs(user_id,reviewed_at)",
    """CREATE INDEX IF NOT EXISTS sources_owner ON sources(owner_id,id)""",
    """CREATE TABLE IF NOT EXISTS documents (
  id TEXT NOT NULL PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id),
  parent_id TEXT, kind TEXT NOT NULL CHECK (kind IN ('folder','note')),
  title TEXT NOT NULL, name_key TEXT NOT NULL,
  markdown TEXT NOT NULL DEFAULT '', tags_json TEXT NOT NULL DEFAULT '[]',
  links_json TEXT NOT NULL DEFAULT '[]', rev INTEGER NOT NULL DEFAULT 1,
  updated_at TEXT NOT NULL,
  ai_excluded INTEGER NOT NULL DEFAULT 0 CHECK (ai_excluded IN (0,1)),
  UNIQUE(user_id,id),
  FOREIGN KEY(user_id,parent_id) REFERENCES documents(user_id,id),
  CHECK (id<>'' AND (parent_id IS NULL OR parent_id<>id)),
  CHECK (kind='note' OR (markdown='' AND tags_json='[]' AND links_json='[]'))
)""",
    """CREATE UNIQUE INDEX IF NOT EXISTS documents_name
  ON documents(user_id,COALESCE(parent_id,''),name_key)""",
    """CREATE INDEX IF NOT EXISTS documents_tree ON documents(user_id,parent_id,name_key,id)""",
    """CREATE TABLE IF NOT EXISTS annotations (
  id TEXT NOT NULL PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id),
  node_id TEXT NOT NULL, anchor_json TEXT NOT NULL, quote TEXT NOT NULL DEFAULT '',
  comment_text TEXT NOT NULL DEFAULT '', image_key TEXT, image_bytes INTEGER NOT NULL DEFAULT 0,
  client_id TEXT NOT NULL, created_at TEXT NOT NULL, UNIQUE(user_id,client_id),
  FOREIGN KEY(user_id,node_id) REFERENCES nodes(user_id,id),
  CHECK ((image_key IS NULL AND image_bytes=0) OR (image_key IS NOT NULL AND image_bytes>0))
)""",
    """CREATE INDEX IF NOT EXISTS annotations_node ON annotations(user_id,node_id,created_at,id)""",
    """CREATE TABLE IF NOT EXISTS study_days (
  user_id TEXT NOT NULL REFERENCES users(id), local_day TEXT NOT NULL, tz TEXT NOT NULL,
  mode TEXT NOT NULL CHECK (mode IN ('free','gentle','strict')),
  items_json TEXT NOT NULL DEFAULT '[]', focus_sec INTEGER NOT NULL DEFAULT 0,
  focus_started_at TEXT, quiz_node_id TEXT, quiz_json TEXT NOT NULL DEFAULT '{}',
  checked_at TEXT, rev INTEGER NOT NULL DEFAULT 1, PRIMARY KEY(user_id,local_day),
  FOREIGN KEY(user_id,quiz_node_id) REFERENCES nodes(user_id,id),
  CHECK (focus_sec>=0 AND (checked_at IS NULL OR mode<>'free'))
)""",
)


def now() -> datetime:
    """Current UTC time without tzinfo; tests monkeypatch this for a fixed clock."""
    return datetime.now(timezone.utc).replace(tzinfo=None)


def fmt(moment: datetime) -> str:
    return moment.strftime(TIME_FMT)


def parse(value: str | None) -> datetime | None:
    return datetime.strptime(value, TIME_FMT) if value else None


def new_id(prefix: str) -> str:
    return prefix + uuid.uuid4().hex[:16]


def pending(cache: dict, key, item: dict | None = None) -> dict | None:
    """Caller holds the store lock. Fixed TTL keeps expiry in insertion order."""
    tick = monotonic()
    if item is not None:
        cache.pop(key, None)
        owned = [k for k, (_, value) in cache.items() if value["user_id"] == item["user_id"]]
        if len(owned) >= PENDING_PER_USER:  # make room locally before global eviction
            del cache[owned[0]]
        cache[key] = (tick + PENDING_TTL, item)
    while cache:
        oldest = next(iter(cache))
        if len(cache) <= PENDING_LIMIT and cache[oldest][0] > tick:
            break
        del cache[oldest]
    return cache[key][1] if key in cache else None


def pg_sql(sql: str) -> str:
    """Translate bindings in our SQL, leaving quoted text and comments alone."""
    token = r"""--[^\r\n]*|/\*.*?\*/|(\$\w*\$).*?\1|[Ee]'(?:\\.|''|[^'\\])*'|'(?:''|[^'])*'|"(?:""|[^"])*"|\?"""
    return re.sub(token, lambda m: "%s" if m[0] == "?" else m[0], sql.replace("%", "%%"), flags=re.S)


class Postgres:
    def __init__(self, url: str):
        try:
            import psycopg
            from psycopg.rows import dict_row
        except ImportError as exc:
            raise RuntimeError("PostgreSQL requires psycopg. Use uv run --extra pg ...") from exc
        self.raw = psycopg.connect(url, row_factory=dict_row, autocommit=True)

    def execute(self, sql: str, params=None):
        if not sql.lstrip().upper().startswith("PRAGMA "):
            return self.raw.execute(pg_sql(sql), params) if params else self.raw.execute(sql)

    def close(self):
        self.raw.close()


def connect(path=None):
    target = os.fspath(path or os.getenv("LUMINA_DATABASE_URL") or os.getenv("LUMINA_DB", DEFAULT_DB))
    if target.startswith(("postgresql://", "postgres://")):
        return Postgres(target)
    if target.startswith("sqlite://"):
        target = target.removeprefix("sqlite://")
        if target == "/:memory:":
            target = ":memory:"
    elif "://" in target:
        raise ValueError("Unsupported database URL")
    # FastAPI runs sync dependencies in a thread pool: setup and teardown can touch
    # this per-request connection from different threads, so opt out of the guard.
    conn = sqlite3.connect(target, timeout=10.0, isolation_level=None, check_same_thread=False)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA foreign_keys=ON")
    return conn


def init_db(conn):
    from .schema_upgrade import upgrade
    conn.execute("PRAGMA journal_mode=WAL")
    return upgrade(conn)


@contextmanager
def tx(conn, user_id=None):
    pg = isinstance(conn, Postgres)
    with nullcontext() if pg else _WRITER:
        conn.execute("BEGIN" if pg else "BEGIN IMMEDIATE")
        try:
            if pg and user_id is not None:  # serialize read-modify-write operations per user
                conn.execute("SELECT id FROM users WHERE id=? FOR UPDATE", (user_id,))
            yield conn
            conn.execute("COMMIT")
        except BaseException:
            conn.execute("ROLLBACK")
            raise


@contextmanager
def read_tx(conn):
    """One read-only snapshot spanning multi-stage reads (V14-16/V14-11); never takes the writer lock."""
    conn.execute("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY" if isinstance(conn, Postgres) else "BEGIN")
    try:
        yield conn
    finally:
        conn.execute("ROLLBACK")


def ensure_user(conn, user_id: str):
    month = now().strftime("%Y-%m")
    query = "SELECT * FROM users WHERE id=?"
    row = conn.execute(query, (user_id,)).fetchone()
    if row is not None and row["quota_month"] == month:
        return row
    with writer(conn):
        conn.execute(
            "INSERT INTO users (id,plan,quota_month,voice_limit_sec,avatar_json) VALUES (?,?,?,?,?)"
            " ON CONFLICT(id) DO UPDATE SET quota_month=excluded.quota_month, voice_used_sec=0"
            " WHERE users.quota_month<excluded.quota_month",
            (user_id, "free", month, FREE_VOICE_SEC, json.dumps(DEFAULT_AVATAR, ensure_ascii=False)))
        return conn.execute(query, (user_id,)).fetchone()


def writer(conn):
    return nullcontext() if isinstance(conn, Postgres) or conn.in_transaction else _WRITER


def charge_voice(conn, uid: str, seconds: int) -> bool:
    """Rollover and charge atomically, even on a long-lived socket."""
    if not 0 < seconds <= 2_147_483_647:
        return False
    if ai_access.is_ai_unlimited(uid):
        return True
    month = now().strftime("%Y-%m")
    used = "CASE WHEN quota_month=? THEN voice_used_sec ELSE 0 END"
    with writer(conn):
        return conn.execute(
            f"UPDATE users SET voice_used_sec={used}+?, quota_month=?"
            f" WHERE id=? AND quota_month<=? AND ?<=voice_limit_sec-({used})",
            (month, seconds, month, uid, month, seconds, month)).rowcount == 1


def user_view(row) -> dict:
    return {"user_id": row["id"], "plan": row["plan"], "quota_month": row["quota_month"],
            "voice_limit_sec": row["voice_limit_sec"], "voice_used_sec": row["voice_used_sec"],
            "avatar": json.loads(row["avatar_json"])}


def session_ctx(x_user_id: str = Header(alias="X-User-Id")) -> Iterator[tuple]:
    conn = connect()
    try:
        yield conn, ensure_user(conn, x_user_id)
    finally:
        conn.close()
