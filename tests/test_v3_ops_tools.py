"""Real SQLite databases and private volume fixtures. PostgreSQL runs in verify_v3_docker_ops."""

import hashlib
import json
import sqlite3
from contextlib import closing
from pathlib import Path
from zipfile import ZipFile

import pytest

from lumina import db
from scripts import backup_restore_v3 as backup
from scripts import reconcile_library_blobs as blobs

PDF = b"%PDF-1.7\nprivate binary"
IMAGE = b"\x89PNG\r\n\x1a\nimage"


def object_key(owner, content, suffix):
    tenant = hashlib.sha256(owner.encode()).hexdigest()
    return f"{tenant}/resource/{hashlib.sha256(content).hexdigest()}.{suffix}"


PDF_KEY = object_key("alice", PDF, "pdf")
IMAGE_KEY = object_key("bob", IMAGE, "png")
# Independent expected bytes, including one legacy snapshot per reader even
# when Alice has two nodes. Public source text is never counted as original.
ALICE = len("源甲边注课文📝旧ab".encode()) + len(PDF)
BOB = len("乙引文评语旧c".encode()) + len(IMAGE)


@pytest.fixture
def store(tmp_path):
    database, library = tmp_path / "live.sqlite3", tmp_path / "library"
    for key, content in [(PDF_KEY, PDF), (IMAGE_KEY, IMAGE)]:
        file = library / key
        file.parent.mkdir(parents=True)
        file.write_bytes(content)
    with closing(db.connect(database)) as conn:
        db.init_db(conn)
        for uid, total in (("alice", ALICE), ("bob", BOB)):
            db.ensure_user(conn, uid)
            conn.execute("UPDATE users SET storage_bytes=? WHERE id=?", (total, uid))
        conn.execute("""INSERT INTO sources
            (id,kind,title,origin,atoms_json,owner_id,snapshot_hash,blob_key,blob_bytes)
            VALUES ('pdf','pdf','test','upload','[{"body":"源"}]','alice',?,?,?)""",
                     (hashlib.sha256(PDF).hexdigest(), PDF_KEY, len(PDF)))
        conn.execute("""INSERT INTO sources (id,kind,title,origin,atoms_json,url_hash)
            VALUES ('old','text','test','paste','[{"body":"旧"}]',NULL),
                   ('public','course','test','course','[{"body":"shared"}]','hash')""")
        conn.executemany("""INSERT INTO nodes
            (id,user_id,source_id,ordinal,concept_key,body,next_review_at)
            VALUES (?,?,?,?,'k',?,'2026-01-01')""", [
                ("n1", "alice", "pdf", 0, "甲"), ("n2", "bob", "public", 0, "乙"),
                ("n3", "alice", "old", 0, "a"), ("n4", "alice", "old", 1, "b"),
                ("n5", "bob", "old", 0, "c")])
        conn.execute("""UPDATE nodes SET annotations_json='[{"quote":"边","text":"注"}]' WHERE id='n1'""")
        conn.execute("""INSERT INTO documents (id,user_id,kind,title,name_key,markdown,updated_at)
            VALUES ('d','alice','note','test','test','课文📝','2026-01-01')""")
        conn.execute("""INSERT INTO annotations
            (id,user_id,node_id,anchor_json,quote,comment_text,image_key,image_bytes,client_id,created_at)
            VALUES ('a','bob','n2','{}','引文','评语',?,?,'retry','2026-01-01')""", (IMAGE_KEY, len(IMAGE)))
        conn.execute("INSERT INTO edges VALUES ('alice','n1','pre')")
        conn.execute("INSERT INTO review_logs (id,user_id,node_id,mode,rating,reviewed_at)"
                     " VALUES ('r','alice','n1','text',3,'2026-01-01')")
        conn.execute("""INSERT INTO study_days (user_id,local_day,tz,mode,quiz_node_id)
            VALUES ('bob','2026-01-01','UTC','gentle','n2')""")
    return database, library


def change(database, sql, *params):
    with closing(sqlite3.connect(database, isolation_level=None)) as conn:
        conn.execute(sql, params)


def test_usage_real_files_and_no_writes(store, tmp_path):
    def contents():
        return {p: (p.stat().st_mtime_ns, p.read_bytes()) for p in tmp_path.rglob("*") if p.is_file()}

    before = contents()
    result = blobs.reconcile(*store)
    assert contents() == before
    assert result["ok"] and not result["storage_drift"]
    assert [r["actual_bytes"] for r in result["users"]] == [ALICE, BOB]
    assert result["totals"]["volume_bytes"] == len(PDF + IMAGE)
    assert result["totals"]["metadata_bytes"] == result["totals"]["storage_bytes"] == ALICE + BOB
    with blobs.reader(store[0]) as conn, pytest.raises(sqlite3.OperationalError, match="readonly"):
        conn.execute("UPDATE users SET storage_bytes=0")


def test_opposite_tenant_drifts_do_not_cancel(store):
    change(store[0], "UPDATE users SET storage_bytes=storage_bytes+CASE id WHEN 'alice' THEN 7 ELSE -7 END")
    result = blobs.reconcile(*store)
    assert not result["ok"] and result["storage_drift"] == ["alice", "bob"]
    assert [r["delta_bytes"] for r in result["users"]] == [-7, 7]
    assert result["totals"]["delta_bytes"] == 0


def test_orphan_and_missing_are_independent_and_private(store, capsys):
    database, library = store
    orphan = library / "new-private-upload"
    (library / IMAGE_KEY).rename(orphan)
    assert blobs.main(["--db", str(database), "--library", str(library)]) == 1
    raw = capsys.readouterr().out
    result = json.loads(raw)
    assert "new-private-upload" not in raw and PDF_KEY not in raw and IMAGE_KEY not in raw
    assert result["orphans"][0]["key_sha256"] == blobs.fingerprint(orphan.name)
    assert result["missing"][0]["table"] == "annotations"
    assert result["missing"][0]["id"] == "a"
    assert result["storage_drift"] == ["bob"]
    assert result["totals"]["delta_bytes"] == -len(IMAGE)
    assert result["totals"]["orphan_bytes"] == len(IMAGE)
    assert orphan.read_bytes() == IMAGE


@pytest.mark.parametrize(("key", "content", "uid"), [(PDF_KEY, PDF, "alice"), (IMAGE_KEY, IMAGE, "bob")])
def test_same_length_replacement_then_size_drift(store, key, content, uid):
    file = store[1] / key
    file.write_bytes(b"!" * len(content))
    result = blobs.reconcile(*store)
    assert not result["ok"] and result["sha256_drift"] and not result["size_drift"]
    assert result["storage_drift"] == []
    file.write_bytes(content + b"more")
    result = blobs.reconcile(*store)
    assert result["size_drift"][0]["actual_bytes"] == len(content) + 4
    assert result["totals"]["delta_bytes"] == 4
    assert result["storage_drift"] == [uid]


def test_snapshot_and_metadata_drift_with_correct_file(store):
    change(store[0], "UPDATE sources SET snapshot_hash=?,blob_bytes=1 WHERE id='pdf'", "0" * 64)
    result = blobs.reconcile(*store)
    assert result["sha256_drift"][0]["source"] == "snapshot_hash"
    assert result["size_drift"][0]["expected_bytes"] == 1
    assert result["storage_drift"] == ["alice"]
    assert result["totals"]["delta_bytes"] == 0  # stored usage still equals actual bytes


def test_does_not_follow_a_database_path(store, tmp_path):
    secret = tmp_path / "outside"
    secret.write_bytes(PDF)
    change(store[0], "UPDATE sources SET blob_key='../outside' WHERE id='pdf'")
    result = blobs.reconcile(*store)
    assert not result["ok"] and result["missing"][0]["id"] == "pdf"
    assert len(result["orphans"]) == 1 and secret.read_bytes() == PDF


def test_reference_without_owner_is_not_a_clean_volume(store):
    change(store[0], "UPDATE annotations SET user_id='absent'")
    result = blobs.reconcile(*store)
    assert not result["ok"] and result["invalid_references"][0]["id"] == "a"


def test_duplicate_object_reference(store):
    change(store[0], "UPDATE annotations SET image_key=?,image_bytes=?", PDF_KEY, len(PDF))
    result = blobs.reconcile(*store)
    assert not result["ok"] and len(result["invalid_references"]) == 1
    assert result["invalid_references"][0]["key_sha256"] == blobs.fingerprint(PDF_KEY)


@pytest.mark.parametrize("directory", [False, True])
def test_no_symlinks_in_inventory_or_backup(store, tmp_path, directory):
    (store[1] / "symlink").symlink_to(tmp_path if directory else store[0])
    with pytest.raises(ValueError):
        blobs.reconcile(*store)
    with pytest.raises(ValueError):
        backup.backup(*store, tmp_path / "bad")
    assert not (tmp_path / "bad").exists()


def test_absent_inputs_fail_without_creating_a_db(store, tmp_path, capsys):
    absent = tmp_path / "absent"
    assert blobs.main(["--db", str(absent), "--library", str(store[1])]) == 2
    assert not json.loads(capsys.readouterr().out)["ok"] and not absent.exists()
    with pytest.raises(ValueError, match="directory"):
        blobs.reconcile(store[0], absent)
    assert not absent.exists()


@pytest.fixture
def bundle(store, tmp_path):
    out = tmp_path / "bundle"
    backup.backup(*store, out)
    return out


def test_live_wal_snapshot_independent_restore(store, tmp_path):
    database, library = store
    out, target = tmp_path / "bundle", tmp_path / "restored"
    with closing(db.connect(database)) as writer:
        writer.execute("PRAGMA wal_autocheckpoint=0")
        writer.execute("UPDATE documents SET rev=42")
        writer.execute("BEGIN IMMEDIATE")
        writer.execute("UPDATE documents SET rev=43")
        assert Path(str(database) + "-wal").stat().st_size > 0
        result = backup.backup(database, library, out)
        writer.execute("COMMIT")
    assert result["tables"] == {"users": 2, "nodes": 5, "sources": 3, "documents": 1,
                                "edges": 1, "annotations": 1, "review_logs": 1, "study_days": 1}
    assert result["files"] == 2 and out.stat().st_mode & 0o077 == 0
    (library / PDF_KEY).unlink()
    assert backup.verify(out, result["manifest_sha256"]) == result
    assert backup.restore(out, target) == result
    assert (target / "library" / PDF_KEY).read_bytes() == PDF
    assert (target / "library" / IMAGE_KEY).read_bytes() == IMAGE
    assert blobs.reconcile(target / backup.DB, target / "library")["ok"]
    with blobs.reader(target / backup.DB) as restored, blobs.reader(database) as live:
        assert restored.execute("SELECT rev FROM documents").fetchone()[0] == 42
        assert live.execute("SELECT rev FROM documents").fetchone()[0] == 43


def test_empty_v3_database_and_volume(tmp_path):
    database, library = tmp_path / "empty.sqlite", tmp_path / "empty"
    library.mkdir()
    with closing(db.connect(database)) as conn:
        db.init_db(conn)
    result = backup.backup(database, library, tmp_path / "empty-bundle")
    assert result["files"] == 0 and len(result["tables"]) == 8 and not any(result["tables"].values())
    assert backup.verify(tmp_path / "empty-bundle") == result


def test_unavailable_file_refuses_partial_snapshot(store, tmp_path):
    (store[1] / PDF_KEY).unlink()
    with pytest.raises(backup.InvalidBackup, match="mismatch"):
        backup.backup(*store, tmp_path / "bad")
    assert not (tmp_path / "bad").exists()


def test_backup_cannot_include_itself_or_overwrite_input(store, bundle):
    with pytest.raises(backup.InvalidBackup, match="outside"):
        backup.backup(*store, store[1] / "backup")
    with pytest.raises(backup.InvalidBackup, match="already exists"):
        backup.backup(*store, bundle)
    with pytest.raises(backup.InvalidBackup, match="already exists"):
        backup.restore(bundle, store[1])
    assert (store[1] / PDF_KEY).read_bytes() == PDF


@pytest.mark.parametrize("name", [backup.MANIFEST, backup.CHECKSUM, backup.DB, backup.ZIP])
def test_corruption_refused_before_publish(bundle, tmp_path, name):
    path = bundle / name
    path.write_bytes(path.read_bytes() + b"x")
    with pytest.raises(backup.InvalidBackup, match="checksum"):
        backup.restore(bundle, tmp_path / "bad")
    assert not (tmp_path / "bad").exists()


def reseal(bundle, manifest):
    for name in (backup.DB, backup.ZIP):
        manifest["sha256"][name] = backup.sha256(bundle / name)
    (bundle / backup.MANIFEST).write_text(json.dumps(manifest))
    (bundle / backup.CHECKSUM).write_text(backup.sha256(bundle / backup.MANIFEST))


@pytest.mark.parametrize("damage", ["count", "row", "object", "fk", "unsafe_zip"])
def test_restore_rechecks_beyond_transport_checksums(bundle, tmp_path, damage):
    manifest = json.loads((bundle / backup.MANIFEST).read_text())
    expected = backup.sha256(bundle / backup.MANIFEST)
    if damage == "count":
        manifest["tables"]["study_days"]["rows"] += 1
    elif damage == "row":
        change(bundle / backup.DB, "UPDATE documents SET title='silent change'")
    elif damage == "object":
        manifest["objects"][blobs.fingerprint(IMAGE_KEY)]["sha256"] = "0" * 64
    elif damage == "fk":
        change(bundle / backup.DB, "UPDATE review_logs SET node_id='missing'")
    else:
        with ZipFile(bundle / backup.ZIP, "a") as archive:
            archive.writestr("../outside", b"must never be extracted")
    reseal(bundle, manifest)
    with pytest.raises(backup.InvalidBackup, match="manifest checksum"):
        backup.verify(bundle, expected)
    reason = {"count": "table counts", "row": "table counts", "object": "object checksum",
              "fk": "foreign_key_check", "unsafe_zip": "unsafe archive"}
    with pytest.raises(ValueError, match=reason[damage]):
        backup.restore(bundle, tmp_path / "bad")
    assert not (tmp_path / "bad").exists()


def test_missing_table_is_not_an_empty_table(store, tmp_path):
    change(store[0], "DROP TABLE study_days")
    with pytest.raises(ValueError, match="incompatible tables"):
        backup.backup(*store, tmp_path / "bad")
    assert not (tmp_path / "bad").exists()


def test_cli_clean_and_wrong_database(store, tmp_path, monkeypatch, capsys):
    monkeypatch.setenv("LUMINA_DB", str(store[0]))
    directory = str(tmp_path / "bundle")
    args = ["--library", str(store[1])]
    assert blobs.main(args) == 0
    assert json.loads(capsys.readouterr().out)["ok"]
    assert backup.main(["backup", *args, "--output", directory]) == 0
    created = json.loads(capsys.readouterr().out)
    assert backup.main(["verify", directory]) == 0
    assert json.loads(capsys.readouterr().out) == created
    assert backup.main(["restore", directory, "--target", str(tmp_path / "restored")]) == 0
    assert json.loads(capsys.readouterr().out) == created
    monkeypatch.setenv("LUMINA_DATABASE_URL", "postgresql://private:secret@invalid/other")
    assert backup.main(["backup", *args, "--output", str(tmp_path / "wrong")]) == 2
    assert "secret" not in capsys.readouterr().out
    assert not (tmp_path / "wrong").exists()
