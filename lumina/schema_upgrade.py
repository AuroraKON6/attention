"""Additive upgrades and catalog checks. The portable DDL defines all column positions."""

import re
import sqlite3
from contextlib import closing

from . import db, usage

TABLES = tuple(sql.split()[5] for sql in db.DDL if sql.startswith("CREATE TABLE"))
BASE = dict(zip(TABLES, (6, 8, 14, 3, 6)))
EXTRA = {"owner_id": " REFERENCES users(id)", "review_enabled": " CHECK (review_enabled IN (0,1))",
         "ai_excluded": " CHECK (ai_excluded IN (0,1))"}
# pg_get_constraintdef(..., true) deparses IN as ANY and omits redundant parentheses.
PG_CHECKS = sorted([
    ("nodes", "CHECK (review_enabled = ANY (ARRAY[0, 1]))"),
    ("documents", "CHECK (kind = ANY (ARRAY['folder'::text, 'note'::text]))"),
    ("documents", "CHECK (id <> ''::text AND (parent_id IS NULL OR parent_id <> id))"),
    ("documents", "CHECK (kind = 'note'::text OR markdown = ''::text AND tags_json = '[]'::text AND links_json = '[]'::text)"),
    ("documents", "CHECK (ai_excluded = ANY (ARRAY[0, 1]))"),
    ("annotations", "CHECK (image_key IS NULL AND image_bytes = 0 OR image_key IS NOT NULL AND image_bytes > 0)"),
    ("study_days", "CHECK (mode = ANY (ARRAY['free'::text, 'gentle'::text, 'strict'::text]))"),
    ("study_days", "CHECK (focus_sec >= 0 AND (checked_at IS NULL OR mode <> 'free'::text))"),
])
CATALOG = " FROM pg_constraint c JOIN pg_class t ON t.oid=c.conrelid WHERE t.relnamespace=current_schema()::regnamespace"


def columns(conn, table):
    if isinstance(conn, db.Postgres):
        rows = conn.execute("SELECT column_name,data_type,is_nullable,column_default FROM information_schema.columns"
                            " WHERE table_schema=current_schema() AND table_name=? ORDER BY ordinal_position", (table,))
        return [(r["column_name"], r["data_type"].upper(), r["is_nullable"] == "NO",
                 re.sub(r"::(?:text|bigint)$", "", r["column_default"] or "") or None) for r in rows]
    return [(r[1], r[2], bool(r[3] or r[5]), r[4]) for r in conn.execute(f"PRAGMA table_xinfo({table})")]


def foreign_keys(conn):
    if isinstance(conn, db.Postgres):
        rows = conn.execute("SELECT t.relname,c.confrelid::regclass::text AS parent,c.conkey,c.confkey,"
                            " c.confdeltype='a' AND c.confupdtype='a' AND c.convalidated AS valid"
                            + CATALOG + " AND c.contype='f'")
        return sorted(tuple(r.values()) for r in rows if r["relname"] in TABLES)
    groups = {}
    for table in TABLES:
        for r in conn.execute(f"PRAGMA foreign_key_list({table})"):
            pair = groups.setdefault((table, r[0]), (table, r[2], [], [], r[5] == r[6] == "NO ACTION"))
            for names, field, target in ((pair[2], r[3], table), (pair[3], r[4], r[2])):
                names.append([c[0] for c in EXPECTED.get(target, [])].index(field) + 1)
    return sorted(groups.values())


def indexes(conn):
    if isinstance(conn, db.Postgres):
        rows = conn.execute("SELECT t.relname,c.contype,c.conkey" + CATALOG + " AND c.contype IN ('u','p')")
        keys = [tuple(r.values()) for r in rows if r["relname"] in TABLES]
        rows = conn.execute("SELECT tablename,indexdef FROM pg_indexes WHERE schemaname=current_schema()")
        definitions = [r["indexdef"] for r in rows if r["tablename"] in TABLES
                       and not re.search(r"_(pkey|key) ON ", r["indexdef"])]
    else:
        definitions = [r[0] for r in conn.execute("SELECT sql,tbl_name FROM sqlite_master"
                       " WHERE type='index' AND sql IS NOT NULL") if r[1] in TABLES]
        keys = [(t, r[3][0], [col[1] + 1 for col in conn.execute("SELECT * FROM pragma_index_info(?)", (r[1],))])
                for t in TABLES for r in conn.execute(f"PRAGMA index_list({t})") if r[3] in ("pk", "u")]
    clean = [re.sub(r" IF NOT EXISTS| USING btree|::text|(?<= ON )\w+\.|\s+", "", s) for s in definitions]
    return sorted(keys), sorted(clean)


def sqlite_checks(conn):
    """Scan balanced CHECK expressions, preserving literal contents and Boolean grouping."""
    checks = []
    for table, sql in conn.execute("SELECT name,sql FROM sqlite_master WHERE type='table'"):
        if table not in TABLES:
            continue
        tokens = re.findall(r"""--[^\n]*|/\*.*?\*/|'(?:''|[^'])*'|"(?:""|[^"])*"|\w+|\S""", sql, re.S)
        words = iter(t.lower() if t.isidentifier() else t for t in tokens if not t.startswith(("--", "/*")))
        for token in words:
            if token == "check":
                expr = [next(words)]
                depth = 1
                while depth:
                    expr.append(next(words))
                    depth += (expr[-1] == "(") - (expr[-1] == ")")
                checks.append((table, expr))
    return sorted(checks)


with closing(sqlite3.connect(":memory:")) as ref:
    for statement in db.DDL:
        ref.execute(statement)
    EXPECTED = {t: columns(ref, t) for t in TABLES}
    FOREIGN_KEYS, INDEXES, CHECKS = foreign_keys(ref), indexes(ref), sqlite_checks(ref)

# The frozen eight-table 82-column signature, independent of the five-table BASE.
_TAIL = (",\n  evidence_json TEXT NOT NULL DEFAULT '{}'",
         ",\n  ai_excluded INTEGER NOT NULL DEFAULT 0 CHECK (ai_excluded IN (0,1))")
with closing(sqlite3.connect(":memory:")) as ref82:
    for statement in db.DDL:
        for clause in _TAIL:
            statement = statement.replace(clause, "")
        ref82.execute(statement)
    V3_82 = {t: columns(ref82, t) for t in TABLES}
    V3_82_CHECKS = sqlite_checks(ref82)
if sum(map(len, EXPECTED.values())) != 84 or sum(map(len, V3_82.values())) != 82:
    raise RuntimeError("frozen 8x84 / 8x82 column signatures drifted")


def apply_schema(conn):
    pg = isinstance(conn, db.Postgres)
    sql = ("SELECT table_name AS name FROM information_schema.tables WHERE table_schema=current_schema()"
           if pg else "SELECT name FROM sqlite_master WHERE type='table'")
    present = {r["name"] if pg else r[0] for r in conn.execute(sql)}.intersection(TABLES)
    if present and not present.issuperset(BASE):
        raise ValueError("incomplete legacy schema")
    if present and pg:
        conn.execute(f"LOCK TABLE {', '.join(sorted(present))} IN ACCESS EXCLUSIVE MODE")
    if present == set(TABLES):
        # Eight-table inputs are exactly 82 or 84; reject any 83-column intermediate.
        found = {t: columns(conn, t) for t in TABLES}
        if not (all(found[t] == V3_82[t] for t in TABLES) or all(found[t] == EXPECTED[t] for t in TABLES)):
            raise ValueError("incompatible columns")
    for table in sorted(present, key=TABLES.index):
        expected, found = EXPECTED[table], columns(conn, table)
        if table in BASE:
            if found != expected[:len(found)] or len(found) < BASE[table]:
                raise ValueError(f"{table}: incompatible columns")
        elif found not in (V3_82[table], expected):
            raise ValueError(f"{table}: incompatible columns")
        for name, kind, required, default in expected[len(found):]:
            spec = kind + (" NOT NULL" if required else "") + (" DEFAULT " + default if default else "")
            conn.execute(f"ALTER TABLE {table} ADD COLUMN {name} {spec}" + EXTRA.get(name, ""))
    for sql in db.DDL:
        conn.execute(sql)
    if pg:
        query = "SELECT t.relname,pg_get_constraintdef(c.oid,true) AS sql" + CATALOG + " AND c.contype='c'"
        checks = sorted((r["relname"], r["sql"]) for r in conn.execute(query) if r["relname"] in TABLES)
    else:
        checks = sqlite_checks(conn)
    if checks != (PG_CHECKS if pg else CHECKS):
        raise ValueError("incompatible CHECK constraints")
    if indexes(conn) != INDEXES or foreign_keys(conn) != FOREIGN_KEYS:
        raise ValueError("incompatible keys or indexes")
    if not pg and conn.execute("PRAGMA foreign_key_check").fetchone():
        raise ValueError("SQLite foreign_key_check failed")
    if any(columns(conn, table) != expected for table, expected in EXPECTED.items()):
        raise ValueError("incomplete schema")
    return len(TABLES)


def upgrade(conn):
    conn.execute("PRAGMA foreign_keys=ON")
    with db.tx(conn):
        count = apply_schema(conn)
        usage.recount_all(conn)
        return count
