"""Check that upgrades and failed migrations never rewrite a legacy input in place."""

from contextlib import closing
import hashlib
import sqlite3

import pytest

from deploy import verify_pg_sql
from lumina import db, schema_upgrade
from scripts import migrate_sqlite_to_pg as migration
from test_pg_migration import seed


def test_partial_upgrade_preserves_projection_and_recounts(tmp_path):
    path = tmp_path / "db"
    seed(path)
    with closing(sqlite3.connect(path)) as conn:
        before = migration.legacy_projection(conn)
        conn.execute("ALTER TABLE users ADD COLUMN settings_json TEXT NOT NULL DEFAULT '{}'")
        conn.execute("UPDATE users SET settings_json='  {}  '")
        conn.commit()
        assert schema_upgrade.upgrade(conn) == 8
        assert migration.legacy_projection(conn) == before
        assert conn.execute("PRAGMA foreign_keys").fetchone() == (1,)
        assert conn.execute("SELECT settings_json,storage_bytes FROM users WHERE id='a'").fetchone() == ("  {}  ", 1)
        assert schema_upgrade.foreign_keys(conn) == schema_upgrade.FOREIGN_KEYS
        assert len(schema_upgrade.FOREIGN_KEYS) == 11
        assert sum(len(schema_upgrade.columns(conn, t)) for t in migration.TABLES) == 84
        marker = conn.total_changes, conn.execute("PRAGMA schema_version").fetchone()
        assert db.init_db(conn) == 8
        assert marker == (conn.total_changes, conn.execute("PRAGMA schema_version").fetchone())
        with pytest.raises(sqlite3.IntegrityError):
            conn.execute("UPDATE nodes SET review_enabled=2")


@pytest.mark.parametrize("drift", [
    "ALTER TABLE nodes ADD COLUMN reader_json INTEGER",
    "ALTER TABLE nodes ADD COLUMN reader_json TEXT DEFAULT '{}'",
    "ALTER TABLE nodes ADD COLUMN reader_json TEXT NOT NULL DEFAULT '[]'",
    "ALTER TABLE nodes ADD COLUMN reader_rev INTEGER NOT NULL DEFAULT 0",
    "ALTER TABLE sources ADD COLUMN owner_id TEXT",
    "ALTER TABLE sources ADD COLUMN owner_id TEXT REFERENCES users(id) ON DELETE CASCADE",
    "DROP INDEX sources_url; CREATE INDEX sources_url ON sources(url_hash)",
    "ALTER TABLE nodes ADD COLUMN reader_json TEXT NOT NULL DEFAULT '{}';"
    "ALTER TABLE nodes ADD COLUMN reader_rev INTEGER NOT NULL DEFAULT 0;"
    "ALTER TABLE nodes ADD COLUMN review_enabled INTEGER NOT NULL DEFAULT 1",
])
def test_atomic_schema_rejection(tmp_path, drift):
    path = tmp_path / "old.sqlite3"
    seed(path)
    with closing(db.connect(path)) as conn:
        conn.executescript(drift)
        snapshot = list(conn.iterdump())
        with pytest.raises(ValueError):
            db.init_db(conn)
        assert list(conn.iterdump()) == snapshot
        assert not conn.in_transaction


@pytest.mark.parametrize(("token", "replacement"), [
    ("BIGINT", "INTEGER"), ("DEFAULT '[]'", "DEFAULT '{}'"), ("REFERENCES users(id)", "REFERENCES users(id) ON DELETE CASCADE"),
    ("CREATE UNIQUE INDEX", "CREATE INDEX"), ("mode<>'free'", "mode='free'"),
    ("name_key TEXT NOT NULL", "namekey TEXT NOT NULL"),
    ("COMMIT;", "CREATE EXTENSION IF NOT EXISTS vector; COMMIT;"),
])
def test_deploy_drift(token, replacement):
    sql = (verify_pg_sql.HERE / "postgres_init.sql").read_text()
    assert token in sql
    with pytest.raises(ValueError, match="schema drift"):
        verify_pg_sql.verify(sql.replace(token, replacement, 1))


@pytest.mark.parametrize("bad", [2**63, -(2**63)-1, 0.25, "2"])
def test_bigint_boundaries(bad):
    for valid in (-(2**63), 2**63 - 1):
        assert migration.cell(valid, "BIGINT") == str(valid)
    with pytest.raises(ValueError):
        migration.cell(bad, "BIGINT")


def test_private_files_compare_before_pg_and_reject_missing_or_altered(tmp_path):
    path = tmp_path / "db"
    seed(path)
    content = b"private fixture"
    with closing(db.connect(path)) as conn:
        db.init_db(conn)
        conn.execute("UPDATE sources SET owner_id='a',blob_key='k',snapshot_hash=?,blob_bytes=? WHERE id='s2'",
                     (hashlib.sha256(content).hexdigest(), len(content)))
        conn.execute("INSERT INTO annotations(id,user_id,node_id,client_id,anchor_json,image_key,image_bytes,created_at)"
                     " VALUES ('a','a','n1','cid','{}','i',3,'t')")
        db.init_db(conn)
        assert conn.execute("SELECT storage_bytes FROM users WHERE id='a'").fetchone()[0] == 1 + 3 + len(content)
    with pytest.raises(ValueError, match="object root"):
        migration.main([str(path), "--dry-run"])
    dest = tmp_path / "other"
    dest.mkdir()
    for root in (tmp_path, dest):
        (root / "k").write_bytes(content)
        (root / "i").write_bytes(b"abc")
    args = [str(path), "--object-root", str(tmp_path), "--target-object-root", str(dest), "--dry-run"]
    migration.main(args)
    (dest / "i").write_bytes(b"def")
    with pytest.raises(ValueError, match="digest mismatch"):
        migration.main(args)
    (tmp_path / "k").write_bytes(content.upper())
    with pytest.raises(ValueError, match="source digest"):
        migration.main(args)
    (tmp_path / "k").write_bytes(b"bad length")
    with pytest.raises(ValueError, match="size mismatch"):
        migration.main(args)


def test_document_parent_cycle_rejected_before_dump(tmp_path):
    path = tmp_path / "db"
    seed(path)
    with closing(db.connect(path)) as conn:
        db.init_db(conn)
        conn.executemany("INSERT INTO documents (id,user_id,kind,title,name_key,updated_at)"
                         " VALUES (?,'a','folder',?,?,'t')", [("a", "a", "a"), ("b", "b", "b")])
        conn.execute("UPDATE documents SET parent_id=CASE id WHEN 'a' THEN 'b' ELSE 'a' END")
    out = tmp_path / "dump"
    with pytest.raises(ValueError, match="cycle"):
        migration.main([str(path), "--dump-sql", str(out)])
    assert not out.exists()


# Remove each of the seven clauses separately, then try weaker checks with the same count.
@pytest.mark.parametrize(("clause", "replacement"), [
    ("CHECK (review_enabled IN (0,1))", ""),
    ("CHECK (kind IN ('folder','note'))", ""),
    (",\n  CHECK (id<>'' AND (parent_id IS NULL OR parent_id<>id))", ""),
    (",\n  CHECK (kind='note' OR (markdown='' AND tags_json='[]' AND links_json='[]'))", ""),
    (",\n  CHECK ((image_key IS NULL AND image_bytes=0) OR (image_key IS NOT NULL AND image_bytes>0))", ""),
    ("CHECK (mode IN ('free','gentle','strict'))", ""),
    (",\n  CHECK (focus_sec>=0 AND (checked_at IS NULL OR mode<>'free'))", ""),
    ("review_enabled IN (0,1)", "review_enabled IN (0,1) OR 1=1"),
    ("'folder','note'", "'folder','NOTE'"),
    ("tags_json='[]'", "tags_json='[ ]'"),
    ("image_bytes>0", "image_bytes>=0"),
    ("mode<>'free'", "mode='free'"),
    ("plan TEXT NOT NULL", "plan TEXT NOT NULL CHECK (1=1)"),
    ("CHECK (mode IN ('free','gentle','strict'))", "/* CHECK (mode IN ('free','gentle','strict')) */"),
])
def test_sqlite_check_drift_refuses_upgrade_and_export(tmp_path, clause, replacement):
    path = tmp_path / "drift.sqlite3"
    assert sum(clause in sql for sql in db.DDL) == 1
    with closing(db.connect(path)) as conn:
        for sql in db.DDL:
            conn.execute(sql.replace(clause, replacement))
        conn.execute("INSERT INTO users (id,plan,quota_month,voice_limit_sec,avatar_json,storage_bytes)"
                     " VALUES ('a','free','2026-01',600,'{}',999)")
        conn.execute("DROP INDEX documents_tree")
        before = list(conn.iterdump()), conn.total_changes, conn.execute("PRAGMA schema_version").fetchone()[0]
        with pytest.raises(ValueError, match="CHECK"):
            schema_upgrade.upgrade(conn)
        assert before == (list(conn.iterdump()), conn.total_changes, conn.execute("PRAGMA schema_version").fetchone()[0])
        assert not conn.in_transaction
        conn.execute(next(sql for sql in db.DDL if "INDEX IF NOT EXISTS documents_tree" in sql))
    with pytest.raises(ValueError, match="CHECK"):
        migration.main([str(path), "--dry-run"])
