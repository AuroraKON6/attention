"""Wave 1A V14-07: 8-table 82 -> 84 column evolution and the evidence_json whitelist."""
from contextlib import closing
import json
import sqlite3

import pytest

from lumina import db, evidence, schema_upgrade
from scripts import backup_restore_v3 as backup, migrate_sqlite_to_pg as migration

STAMP = "2026-01-01T00:00:00.000000Z"


def _columns(path, drop):
    """A current database with the listed tail columns removed: an exact 82 or 83 column schema."""
    with closing(db.connect(path)) as conn:
        db.init_db(conn)
        db.ensure_user(conn, "u")
        for table, column in drop:
            conn.execute(f"ALTER TABLE {table} DROP COLUMN {column}")
    return path


def _seed(path):
    with closing(db.connect(path)) as conn:
        with db.tx(conn):
            _insert_seed(conn)
        from lumina import usage
        usage.recount_all(conn)


def _insert_seed(conn):
        conn.execute("INSERT INTO sources(id,kind,title,origin,atoms_json,owner_id) VALUES ('s','article','t','p','[]','u')")
        conn.execute("INSERT INTO nodes(id,user_id,source_id,ordinal,concept_key,body,next_review_at)"
                     " VALUES ('n','u','s',0,'k','body',?)", (STAMP,))
        conn.execute("INSERT INTO documents(id,user_id,kind,title,name_key,updated_at)"
                     " VALUES ('d','u','folder','f','f',?)", (STAMP,))
        conn.execute("INSERT INTO review_logs(id,user_id,node_id,mode,rating,reviewed_at)"
                     " VALUES ('r','u','n','note',3,?)", (STAMP,))


def _rows(path):
    with closing(sqlite3.connect(path)) as conn:
        return {table: conn.execute(f"SELECT * FROM {table}").fetchall()
                for table in ("users", "sources", "nodes", "review_logs", "documents")}


@pytest.mark.parametrize("drop", [
    [("review_logs", "evidence_json"), ("documents", "ai_excluded")],  # 82 -> 84
    [],  # 84 -> 84
])
def test_upgrade_adds_only_two_tail_columns_and_is_idempotent(tmp_path, drop):
    path = _columns(tmp_path / "live.sqlite3", drop)
    _seed(path)
    before = _rows(path)
    with closing(db.connect(path)) as conn:
        assert sum(len(schema_upgrade.columns(conn, t)) for t in schema_upgrade.TABLES) == (84 - len(drop))
        version = conn.execute("PRAGMA schema_version").fetchone()[0]
        assert schema_upgrade.upgrade(conn) == 8
        assert sum(len(schema_upgrade.columns(conn, t)) for t in schema_upgrade.TABLES) == 84
        if drop:
            assert version != conn.execute("PRAGMA schema_version").fetchone()[0]
        marker = conn.total_changes, conn.execute("PRAGMA schema_version").fetchone()[0]
        assert schema_upgrade.upgrade(conn) == 8  # 84 columns again: nothing changes
        assert marker == (conn.total_changes, conn.execute("PRAGMA schema_version").fetchone()[0])
    after = _rows(path)
    assert {t: [tuple(row[:len(old)]) for row, old in zip(rows, before[t])] for t, rows in after.items()} == before
    with closing(sqlite3.connect(path)) as conn:
        # Old evidence stays unknown and old notes unlocked; nothing is back-filled or inferred.
        assert conn.execute("SELECT evidence_json FROM review_logs").fetchone()[0] == "{}"
        assert conn.execute("SELECT ai_excluded FROM documents").fetchone()[0] == 0


def test_intermediate_83_columns_and_column_drift_are_rejected_atomically(tmp_path):
    path = _columns(tmp_path / "half.sqlite3", [("documents", "ai_excluded")])  # 83 columns
    _seed(path)
    with closing(db.connect(path)) as conn:
        with pytest.raises(ValueError, match="incompatible columns"):
            schema_upgrade.upgrade(conn)
        assert sum(len(schema_upgrade.columns(conn, t)) for t in schema_upgrade.TABLES) == 83
    assert {t: len(rows) for t, rows in _rows(path).items()} == {
        "users": 1, "sources": 1, "nodes": 1, "review_logs": 1, "documents": 1}


def test_frozen_signatures_keep_the_five_table_base_separate():
    assert schema_upgrade.BASE == {"users": 6, "sources": 8, "nodes": 14, "edges": 3, "review_logs": 6}
    assert sum(map(len, schema_upgrade.V3_82.values())) == 82
    assert sum(map(len, schema_upgrade.EXPECTED.values())) == 84
    assert list(schema_upgrade.TABLES) == ["users", "sources", "nodes", "edges", "review_logs",
                                           "documents", "annotations", "study_days"]
    # The two new columns sit at the tail of their tables, after reviewed_at and updated_at.
    assert [c[0] for c in schema_upgrade.EXPECTED["review_logs"]][-2:] == ["reviewed_at", "evidence_json"]
    assert [c[0] for c in schema_upgrade.EXPECTED["documents"]][-2:] == ["updated_at", "ai_excluded"]
    for table in ("users", "sources", "nodes", "edges", "annotations", "study_days"):
        assert schema_upgrade.V3_82[table] == schema_upgrade.EXPECTED[table]


def _old_package(tmp_path):
    """A package exactly as the 1.3 release wrote it: no schema field, an 82 column database."""
    library, output = tmp_path / "library", tmp_path / "old"
    library.mkdir()
    path = _columns(tmp_path / "old.sqlite3", [("review_logs", "evidence_json"), ("documents", "ai_excluded")])
    _seed(path)
    backup.backup(path, library, output)
    manifest = json.loads((output / backup.MANIFEST).read_text())
    assert manifest.pop("schema") == "8x84"
    (output / backup.MANIFEST).write_text(json.dumps(manifest, sort_keys=True) + "\n", encoding="utf-8")
    (output / backup.CHECKSUM).write_text(backup.sha256(output / backup.MANIFEST) + "\n", encoding="ascii")
    return output, path


def test_old_82_package_restores_after_isolated_upgrade_and_new_package_is_tagged(tmp_path):
    bundle, live = _old_package(tmp_path)
    with closing(sqlite3.connect(live)) as conn:
        assert len(conn.execute("PRAGMA table_info(documents)").fetchall()) == 11  # the source is never upgraded
    assert backup.restore(bundle, tmp_path / "restored")["ok"] is True
    with closing(sqlite3.connect(tmp_path / "restored" / backup.DB)) as conn:
        assert len(conn.execute("PRAGMA table_info(review_logs)").fetchall()) == 6  # restored bytes untouched
    assert backup.verify(bundle)["ok"] is True

    upgraded = tmp_path / "new.sqlite3"
    with closing(db.connect(upgraded)) as conn:
        db.init_db(conn)
        db.ensure_user(conn, "u")
    backup.backup(upgraded, tmp_path / "library", tmp_path / "new")
    assert json.loads((tmp_path / "new" / backup.MANIFEST).read_text())["schema"] == "8x84"


def test_restore_failure_rolls_back_and_never_touches_the_live_file(tmp_path):
    bundle, live = _old_package(tmp_path)
    manifest = json.loads((bundle / backup.MANIFEST).read_text())
    manifest["tables"]["documents"] = [0, "0" * 64]  # a digest that matches neither 82 nor 84 columns
    (bundle / backup.MANIFEST).write_text(json.dumps(manifest, sort_keys=True) + "\n", encoding="utf-8")
    (bundle / backup.CHECKSUM).write_text(backup.sha256(bundle / backup.MANIFEST) + "\n", encoding="ascii")
    with pytest.raises(backup.InvalidBackup):
        backup.restore(bundle, tmp_path / "restored")
    assert not (tmp_path / "restored").exists()
    with closing(sqlite3.connect(live)) as conn:
        assert len(conn.execute("PRAGMA table_info(documents)").fetchall()) == 11


def _legacy_signature(path):
    """A 1.2 SQLite file: the eight v3 tables without the two Wave 1A columns."""
    return _columns(path, [("review_logs", "evidence_json"), ("documents", "ai_excluded")])


def test_migration_tool_verifies_old_projection_on_an_isolated_copy(tmp_path):
    path = _legacy_signature(tmp_path / "legacy.sqlite3")
    _seed(path)
    with closing(sqlite3.connect(path)) as src:
        assert migration.check_source(src) is None  # 8/82 is an accepted source signature
        before = migration.snapshot(src, schema=migration.V82)
        with closing(db.connect(":memory:")) as copy:
            src.backup(copy)
            schema_upgrade.upgrade(copy)
            assert migration.snapshot(copy, schema=migration.V82) == before  # 82 column projection intact
        assert len(src.execute("PRAGMA table_info(review_logs)").fetchall()) == 6  # source stays read-only
    good = _columns(tmp_path / "good.sqlite3", [])
    with closing(sqlite3.connect(good)) as src:
        assert migration.check_source(src) is None


BASE = dict(assisted=False, objective_pass=False, hint_used=False, raw_rating=2,
            sched_rating=1, attempt_id="att_01J8M7Q4N6P3", request_sha256="0" * 64, item_rev="doc_rev:7",
            pred_r=0.9, error_cause="reading", duration_ms=18420, new_card=False, practice_kind=None)


def test_evidence_is_canonical_bounded_json_with_a_closed_whitelist():
    raw = evidence.build("spot_check", attempt_id=BASE["attempt_id"], request_sha256=BASE["request_sha256"],
                         raw_rating=2, sched_rating=1, assisted=False, hint_used=False, objective_pass=False,
                         item_rev="doc_rev:7", pred_r=0.9, error_cause="reading", duration_ms=18420,
                         new_card=False, practice_kind=None)
    assert raw == json.dumps(dict(BASE, v=1, source="spot_check"), sort_keys=True, separators=(",", ":"),
                       ensure_ascii=False)
    assert list(json.loads(raw)) == sorted(json.loads(raw)) and len(raw.encode()) <= evidence.LIMIT
    assert evidence.load(raw) == dict(BASE, v=1, source="spot_check")
    assert evidence.load("{}") == {} and evidence.load(None) == {} and evidence.load("not json") == {}


@pytest.mark.parametrize("change", [
    {"source": "teacher"}, {"error_cause": "typo"}, {"practice_kind": "review"}, {"attempt_id": "short"},
    {"attempt_id": "att with space"}, {"request_sha256": "abc"}, {"raw_rating": 5}, {"raw_rating": True},
    {"sched_rating": 0}, {"objective_pass": "yes"}, {"assisted": 0}, {"pred_r": 1.2}, {"duration_ms": -1},
    {"duration_ms": 86_400_001}, {"item_rev": "x" * 81}, {"new_card": "no"},
])
def test_evidence_rejects_values_outside_the_whitelist(change):
    with pytest.raises(ValueError):
        evidence.build(change.pop("source", "spot_check"), **{**BASE, **change})


def test_extra_practice_never_carries_a_scheduled_rating_and_size_is_bounded(monkeypatch):
    with pytest.raises(ValueError):
        evidence.build("extra_practice", **{**BASE, "sched_rating": 3})
    assert "extra_practice" in evidence.SOURCES and "self_rating" in evidence.SOURCES
    monkeypatch.setattr(evidence, "LIMIT", 200)
    with pytest.raises(ValueError, match="evidence_too_large"):
        evidence.build("spot_check", **BASE)
    derived = evidence.log_id("u", "n", BASE["attempt_id"])
    assert derived.startswith("rl_") and len(derived) == 3 + 64 and derived == evidence.log_id("u", "n", BASE["attempt_id"])
    assert derived != evidence.log_id("v", "n", BASE["attempt_id"]) and derived != evidence.log_id("u", "m", BASE["attempt_id"])


def test_documents_ai_excluded_is_a_locked_zero_or_one(tmp_path):
    with closing(db.connect(tmp_path / "ai.sqlite3")) as conn:
        db.init_db(conn)
        db.ensure_user(conn, "u")
        conn.execute("INSERT INTO documents(id,user_id,kind,title,name_key,updated_at) VALUES ('d','u','folder','f','f',?)",
                     (STAMP,))
        assert conn.execute("SELECT ai_excluded FROM documents").fetchone()[0] == 0
        with pytest.raises(sqlite3.IntegrityError):
            conn.execute("UPDATE documents SET ai_excluded=2")
        conn.execute("UPDATE documents SET ai_excluded=1")
        assert conn.execute("SELECT ai_excluded FROM documents").fetchone()[0] == 1
