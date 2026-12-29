"""No PG driver, network or Docker required. See the report for the real PG drill."""

import hashlib
import io
from pathlib import Path
import json
import sqlite3
import struct
import sys
from contextlib import closing, contextmanager
from types import SimpleNamespace

import pytest

from lumina import db, schema_upgrade
from scripts import migrate_sqlite_to_pg as migration

DSN = "postgresql://example.invalid/lumina"
ORDER = ["users", "sources", "nodes", "edges", "review_logs"]
TRICKY = "O'Reilly \\\\ ? %s \t中文📚\r\n\\quit\n'); DROP TABLE users;-- $verify$"


LEGACY_SQL = Path(__file__).with_name("legacy.sql").read_text()


def seed(path):
    with closing(db.connect(path)) as conn, db.tx(conn):
        for stmt in LEGACY_SQL.split(";")[:-1]:
            conn.execute(stmt)
        conn.executemany("INSERT INTO users VALUES (?,?,?,?,?,?)",
                         [(u, "free", "2026-12", 600, 7, '{ "name": "用户" }') for u in ("张", "a")])
        conn.executemany("INSERT INTO sources VALUES (?,?,?,?,?,?,?,?)", [
            ("s2", "text", "", None, None, "", "provided", "[]"),
            ("s1", "course", TRICKY, "https://example.org/?x=1", "hash", None, "provided",
             '[{"ordinal":0, "body":"中文", "requires": []}]')])
        stamp = "2026-12-12T12:12:12.012300Z"
        conn.executemany("INSERT INTO nodes VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)", [
            ("n2", "张", "s1", 0, "语法", TRICKY, 0, 3, ' [{"text":"原样"}] ',
             1.2345678901234567, 1.0000000000000002, 4, stamp, stamp),
            ("n1", "a", "s1", 0, "语法", "", None, None, "[]", None, None, None, None, stamp),
            ("n3", "a", "s2", -1, "a", "x", None, None, "[]", 1.2e-100, 1e20, 1, stamp, stamp)])
        conn.executemany("INSERT INTO edges VALUES (?,?,?)",
                         [("张", "n2", k) for k in ("语法", "a'b", "X")])
        conn.execute("INSERT INTO review_logs (id,user_id,node_id,mode,rating,reviewed_at) VALUES (?,?,?,?,?,?)",
                     ("r1", "张", "n2", "voice", 4, stamp))


@pytest.fixture
def legacy(tmp_path):
    path = tmp_path / "源 ?#.sqlite3"
    seed(path)
    return path


@pytest.fixture
def source(legacy):
    with closing(db.connect(legacy)) as conn:
        assert db.init_db(conn) == 8
        conn.execute("INSERT INTO documents (id,user_id,kind,title,name_key,updated_at)"
                     " VALUES ('z','a','folder','父','父','now')")
        conn.execute("INSERT INTO documents (id,user_id,parent_id,kind,title,name_key,markdown,updated_at)"
                     " VALUES ('a','a','z','note','子','子',?,'now')", (TRICKY,))
        conn.execute("INSERT INTO annotations (id,user_id,node_id,anchor_json,client_id,created_at)"
                     " VALUES ('q','a','n1','{}','client','now')")
        conn.executemany("INSERT INTO study_days (user_id,local_day,tz,mode) VALUES (?,?,?,?)",
                         [('a', day, 'UTC', 'gentle') for day in ('2026-02-01', '2026-01-01')])
        conn.execute("UPDATE users SET storage_bytes=4294967296 WHERE id='a'")
    return legacy


def test_sqlite_default_and_optional_urls(monkeypatch, tmp_path):
    monkeypatch.setitem(sys.modules, "psycopg", None)
    monkeypatch.delenv("LUMINA_DATABASE_URL", raising=False)
    monkeypatch.setenv("LUMINA_DB", str(tmp_path / "default"))
    for url, filename in [(None, "default"), (f"sqlite:///{tmp_path}/test", "test"), ("sqlite:///:memory:", None)]:
        if url:
            monkeypatch.setenv("LUMINA_DATABASE_URL", url)
        with closing(db.connect()) as conn:
            assert isinstance(conn, sqlite3.Connection)
            assert conn.execute("PRAGMA foreign_keys").fetchone()[0] == 1
            path = conn.execute("PRAGMA database_list").fetchone()[2]
            assert path.endswith(filename) if filename else path == ""
    monkeypatch.setenv("LUMINA_DATABASE_URL", "oops://test")
    with pytest.raises(ValueError):
        db.connect()


def test_pg_bindings_skip_literals_comments_and_escape_percent():
    sql = """SELECT ?, '?''?%s', "?", $$?$$, $q$?$q$, E'it\\'s?', ? % 2 /* ? */ -- ?
             WHERE name LIKE '%abc%' AND id=?"""
    assert db.pg_sql(sql) == """SELECT %s, '?''?%%s', "?", $$?$$, $q$?$q$, E'it\\'s?', %s %% 2 /* ? */ -- ?
             WHERE name LIKE '%%abc%%' AND id=%s"""


class FakePG:
    """Use SQLite to execute the portable subset after checking the driver boundary."""

    def __init__(self):
        self.conn = sqlite3.connect(":memory:", isolation_level=None)
        self.conn.row_factory = sqlite3.Row
        self.conn.execute("PRAGMA foreign_keys=ON")
        self.calls = []

    def execute(self, sql, params=()):
        self.calls.append((sql, params))
        assert "PRAGMA" not in sql and "IMMEDIATE" not in sql and "OR IGNORE" not in sql
        if sql.startswith("DO $structure$"):
            # SQLite cannot run PL/pgSQL. The live PG gate separately exercises the actual catalog query.
            if not self.conn.execute("SELECT 1 FROM sqlite_master WHERE type='table'").fetchone():
                for statement in db.DDL:
                    self.conn.execute(statement)
            assert self.conn.execute("PRAGMA table_info(documents)").fetchone()
            migration.check_source(self.conn)
            return
        if "information_schema.tables" in sql:
            return self.conn.execute("SELECT name FROM sqlite_master WHERE type='table'")
        if "information_schema.columns" in sql:
            return [dict(column_name=c, data_type=t, is_nullable="NO" if req else "YES", column_default=d)
                    for c, t, req, d in schema_upgrade.columns(self.conn, params[0])]
        if "pg_get_constraintdef" in sql:
            if schema_upgrade.sqlite_checks(self.conn) != schema_upgrade.CHECKS:
                return []
            return [dict(relname=t, sql=clause) for t, clause in schema_upgrade.PG_CHECKS]
        if "FROM pg_indexes" in sql:
            return self.conn.execute("SELECT tbl_name AS tablename,sql AS indexdef FROM sqlite_master"
                                     " WHERE type='index' AND sql IS NOT NULL")
        if "c.contype IN" in sql:
            return [dict(relname=t, contype=k, conkey=cols) for t, k, cols in schema_upgrade.indexes(self.conn)[0]]
        if "FROM pg_constraint" in sql:
            return [dict(relname=t, parent=p, conkey=k, confkey=fk, valid=valid)
                    for t, p, k, fk, valid in schema_upgrade.foreign_keys(self.conn)]
        if sql == migration.LOCK or sql.startswith("LOCK TABLE ") and sql.endswith(" IN ACCESS EXCLUSIVE MODE"):
            return
        return self.conn.execute(sql.removesuffix(" FOR UPDATE").replace("%s", "?"), params)

    @contextmanager
    def cursor(self, name=None):
        with closing(self.conn.cursor()) as cursor:
            if name:
                yield SimpleCursor(cursor)
            else:
                yield SimpleNamespace(executemany=lambda sql, rows: cursor.executemany(sql.replace("%s", "?"), rows))

    def close(self):
        self.conn.close()


class SimpleCursor:
    def __init__(self, cursor):
        self.cursor = cursor

    def execute(self, sql):
        self.cursor.execute(sql.replace('COLLATE "C"', "COLLATE BINARY"))

    def __iter__(self):
        return map(dict, self.cursor)


@pytest.fixture
def pg(monkeypatch):
    raw = FakePG()
    rows = SimpleNamespace(dict_row=object())

    def connect(url, **kwargs):
        assert url == DSN and kwargs == {"row_factory": rows.dict_row, "autocommit": True}
        return raw

    monkeypatch.setitem(sys.modules, "psycopg", SimpleNamespace(connect=connect))
    monkeypatch.setitem(sys.modules, "psycopg.rows", rows)
    monkeypatch.setenv("LUMINA_DATABASE_URL", DSN)
    with closing(db.connect()) as conn:
        yield conn


def test_pg_cursor_and_tx_protocol(pg):
    db.init_db(pg)
    assert pg.raw.calls[0][0] == "BEGIN" and pg.raw.calls[-1][0] == "COMMIT"
    assert [s for s, _ in pg.raw.calls if s.startswith("CREATE ")] == list(db.DDL)
    assert db.ensure_user(pg, TRICKY)["id"] == TRICKY
    assert db.ensure_user(pg, TRICKY)["voice_used_sec"] == 0
    with pytest.raises(RuntimeError):
        with db.tx(pg, TRICKY):
            assert pg.execute("UPDATE users SET voice_used_sec=? WHERE id=?", (4, TRICKY)).rowcount == 1
            raise RuntimeError
    assert pg.raw.calls[-4:] == [("BEGIN", ()), ("SELECT id FROM users WHERE id=%s FOR UPDATE", (TRICKY,)),
                                 ("UPDATE users SET voice_used_sec=%s WHERE id=%s", (4, TRICKY)), ("ROLLBACK", ())]
    assert [r["voice_used_sec"] for r in pg.execute("SELECT * FROM users")] == [0]


def fingerprint(rows):
    def encode(v):
        if v is None:
            return b"-"
        if isinstance(v, str):
            return v.encode().hex().encode()
        if isinstance(v, int):
            return str(v).encode()
        return struct.pack("!d", v).hex().encode()
    return hashlib.sha256(b"".join(hashlib.sha256(b"|".join(map(encode, r))).digest() for r in rows)).hexdigest()


def test_legacy_projection_and_offline_upgrade(legacy, tmp_path, capsys):
    with closing(sqlite3.connect(legacy)) as src:
        out = io.StringIO()
        report = migration.legacy_projection(src, out)
        sql = out.getvalue()
        assert list(report) == ORDER and sum(len(t["columns"]) for t in report.values()) == 37
        assert "a''b" in sql and sql.count("DO $verify$") == 5
        with closing(sqlite3.connect(":memory:")) as dst:
            dst.executescript(LEGACY_SQL)
            dst.create_function("decode", 2, lambda value, fmt: bytes.fromhex(value))
            dst.create_function("convert_from", 2, lambda value, encoding: value.decode(encoding))
            for line in sql.splitlines():
                if line.startswith("INSERT"):
                    dst.execute(line)
            assert migration.legacy_projection(dst) == report
        dump = tmp_path / "upgraded.sql"
        migration.main([str(legacy), "--dump-sql", str(dump), "--dry-run"])
        upgraded = json.loads(capsys.readouterr().out)
        assert list(upgraded) == list(migration.TABLES)
        assert sum(len(t["columns"]) for t in upgraded.values()) == 84
        assert dump.read_text().count("DO $verify$") == 8
        assert not src.execute("PRAGMA table_info(documents)").fetchall()
        assert migration.legacy_projection(src) == report


def test_dump_replay_all_columns_order_and_checksums(source, tmp_path, capsys, monkeypatch):
    dump = tmp_path / "out.sql"
    monkeypatch.setitem(sys.modules, "psycopg", None)
    migration.main([str(source), "--dry-run", "--pg-url", DSN, "--dump-sql", str(dump)])
    report = json.loads(capsys.readouterr().out)
    assert report == json.loads((tmp_path / "out.sql.manifest.json").read_text())
    assert list(report) == [*ORDER, "documents", "annotations", "study_days"] and sum(len(t["columns"]) for t in report.values()) == 84
    sql = dump.read_text()
    assert sql.startswith("BEGIN;") and sql.endswith("COMMIT;\n")
    assert "a''b" in sql and sql.count("DO $verify$") == 8
    statements = [s for s in sql.splitlines() if s.startswith("INSERT INTO ")]
    assert list(dict.fromkeys(s.split()[2] for s in statements)) == [*ORDER, "documents", "annotations", "study_days"]
    with closing(sqlite3.connect(source)) as src, closing(sqlite3.connect(":memory:")) as dst:
        db.init_db(dst)
        dst.execute("PRAGMA foreign_keys=ON")
        dst.create_function("decode", 2, lambda value, fmt: bytes.fromhex(value))
        dst.create_function("convert_from", 2, lambda value, encoding: value.decode(encoding))
        long_note = "段落\r\n" * 5000
        assert dst.execute("SELECT " + migration.literal(long_note)).fetchone()[0] == long_note
        for _ in range(2):
            for statement in statements:
                dst.execute(statement)
        assert not dst.execute("PRAGMA foreign_key_check").fetchall()
        assert sql.index("VALUES ('z', 'a'") < sql.index("VALUES ('a', 'a', 'z'")
        assert "4294967296" in sql
        for table in [*ORDER, "documents", "annotations", "study_days"]:
            query = f"SELECT * FROM {table} ORDER BY " + {"edges": "1,2,3", "study_days": "1,2"}.get(table, "1")
            cursor = src.execute(query)
            original = cursor.fetchall()
            assert original == dst.execute(query).fetchall()
            assert report[table] == {"columns": [c[0] for c in cursor.description], "rows": len(original),
                                     "sha256": fingerprint(original)}
            assert report[table]["sha256"] in sql
    with pytest.raises(FileExistsError):
        migration.main([str(source), "--dump-sql", str(source)])


def test_direct_readback_replay_and_rollback(source, pg):
    with closing(sqlite3.connect(source)) as src:
        report = migration.snapshot(src)
        for _ in range(2):
            migration.migrate(src, pg, report)
            assert pg.raw.calls[-1][0] == "COMMIT"
        pg.execute("UPDATE nodes SET body='changed' WHERE id='n2'")
        pg.execute("DELETE FROM review_logs")
        with pytest.raises(ValueError, match="nodes: checksum mismatch"):
            migration.migrate(src, pg, report)
        assert pg.raw.calls[-1][0] == "ROLLBACK"
        assert pg.execute("SELECT body FROM nodes WHERE id='n2'").fetchone()["body"] == "changed"
        assert pg.execute("SELECT count(*) FROM review_logs").fetchone()[0] == 0


def test_readonly_snapshot_includes_committed_wal_and_excludes_later_write(source, monkeypatch, capsys):
    check = migration.check_source
    with closing(db.connect(source)) as writer:
        assert writer.execute("PRAGMA journal_mode=WAL").fetchone()[0] == "wal"
        writer.execute("UPDATE users SET voice_used_sec=22")
        expected = migration.snapshot(writer)

        def concurrent_write(src):
            check(src)
            with pytest.raises(sqlite3.OperationalError, match="readonly"):
                src.execute("DELETE FROM review_logs")
            writer.execute("DELETE FROM review_logs")

        monkeypatch.setattr(migration, "check_source", concurrent_write)
        migration.main([str(source), "--dry-run"])
        assert json.loads(capsys.readouterr().out) == expected
        assert migration.snapshot(writer)["review_logs"]["rows"] == 0


@pytest.mark.parametrize("sql", [
    "UPDATE nodes SET body=char(0)",
    "UPDATE users SET voice_limit_sec=2147483648",
    "UPDATE nodes SET start_sec=1.5",
    "UPDATE nodes SET difficulty=1e999",
    "UPDATE review_logs SET id=NULL",
    "UPDATE review_logs SET user_id='a'",
    "ALTER TABLE nodes ADD COLUMN unhandled TEXT",
])
@pytest.mark.parametrize("fixture", ["legacy", "source"])
def test_bad_source_refused_without_partial_dump(request, fixture, tmp_path, sql):
    source = request.getfixturevalue(fixture)
    with closing(sqlite3.connect(source)) as conn:
        conn.execute(sql)
        conn.commit()
    dump = tmp_path / "bad.sql"
    with pytest.raises(ValueError):
        migration.main([str(source), "--dump-sql", str(dump)])
    assert not dump.exists()
