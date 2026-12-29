import errno
import hashlib
import json
import os
import shutil
import sqlite3
import subprocess
import sys
import threading
import zipfile
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
from io import BytesIO
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from deploy import backup_relay_auth as relay_backup
from lumina import obsidian_zip
from lumina.app import create_app
from lumina.auth_accounts import SCHEMA as AUTH_SCHEMA
from scripts import backup_restore_v3 as backup
from scripts import reconcile_library_blobs as blobs

A = {"X-User-Id": "A"}


@pytest.fixture
def desktop(tmp_path, monkeypatch):
    monkeypatch.setenv("LUMINA_DB", str(tmp_path / "lumina.sqlite3"))
    monkeypatch.setenv("LUMINA_LIBRARY_DIR", str(tmp_path / "library"))
    monkeypatch.setenv("ATTENTION_PARENT_PIPE", "1")
    with TestClient(create_app(), client=("127.0.0.1", 50000)) as client:
        assert client.post("/v3/documents", headers=A, json={"kind": "note", "title": "old", "markdown": "before"}).status_code == 201
        yield client, tmp_path


def export(client):
    response = client.get("/v3/backup/export", headers=A)
    assert response.status_code == 200, response.text
    return response.content, response.headers["x-manifest-sha256"]


def stage(client, content, digest=None):
    return client.post("/v3/backup/restore", headers=A,
                       files={"file": ("attention-v3-backup.zip", content, "application/zip")},
                       params={"expected_sha256": digest} if digest else {})


def titles(root):
    with closing(sqlite3.connect(root / "lumina.sqlite3")) as conn:
        return sorted(row[0] for row in conn.execute("SELECT title FROM documents"))


def test_rollback_archives_wal_shm_and_original_wins_over_candidate_wal(desktop):
    client, root = desktop
    raw, digest = export(client)
    assert client.post("/v3/documents", headers=A, json={"kind": "note", "title": "after-export", "markdown": "keep"}).status_code == 201
    staged = stage(client, raw, digest)
    assert staged.status_code == 200, staged.text
    candidate = staged.json()["candidate_id"]
    assert backup.apply_staged_backup(root, candidate, "A")["ok"]
    # Candidate sidecar commits dirty rows in WAL and crashes without checkpointing.
    script = (
        "import os,sqlite3,sys\n"
        "conn=sqlite3.connect(sys.argv[1])\n"
        "conn.execute('PRAGMA journal_mode=WAL')\n"
        "conn.execute('PRAGMA wal_autocheckpoint=0')\n"
        "conn.execute(\"INSERT INTO documents (id,user_id,parent_id,kind,title,name_key,markdown,tags_json,links_json,rev,updated_at) "
        "VALUES ('doc_dirty','A',NULL,'note','during-health','during-health','dirty','[]','[]',1,'2026-01-01')\")\n"
        "conn.commit()\n"
        "os._exit(0)\n"
    )
    subprocess.run([sys.executable, "-c", script, str(root / "lumina.sqlite3")], check=True)
    assert (root / "lumina.sqlite3-wal").exists() and (root / "lumina.sqlite3-wal").stat().st_size > 0
    assert backup.rollback_staged_backup(root, candidate) == {"ok": True, "rolled_back": True}
    assert not (root / "restore-candidates" / candidate).exists()
    assert titles(root) == ["after-export", "old"]
    with closing(sqlite3.connect(root / "lumina.sqlite3")) as conn:
        assert [row[0] for row in conn.execute("PRAGMA integrity_check")] == ["ok"]
        assert conn.execute("SELECT count(*) FROM documents WHERE title='during-health'").fetchone()[0] == 0


def test_applied_enospc_rolls_back_and_never_leaves_unrollbackable_candidate(desktop, monkeypatch):
    client, root = desktop
    raw, digest = export(client)
    assert client.post("/v3/documents", headers=A, json={"kind": "note", "title": "kept", "markdown": "keep"}).status_code == 201
    staged = stage(client, raw, digest)
    assert staged.status_code == 200
    candidate = staged.json()["candidate_id"]
    original_write_text = Path.write_text

    def fail_applied(self, *args, **kwargs):
        if self.name == "applied.json":
            raise OSError(errno.ENOSPC, "No space left on device")
        return original_write_text(self, *args, **kwargs)

    monkeypatch.setattr(Path, "write_text", fail_applied)
    with pytest.raises(OSError) as error:
        backup.apply_staged_backup(root, candidate, "A")
    assert error.value.errno == errno.ENOSPC
    monkeypatch.setattr(Path, "write_text", original_write_text)
    assert titles(root) == ["kept", "old"]
    with closing(sqlite3.connect(root / "lumina.sqlite3")) as conn:
        assert [row[0] for row in conn.execute("PRAGMA integrity_check")] == ["ok"]
    # Rollback CLI must not claim "candidate was not applied" after auto-rollback.
    assert backup.rollback_staged_backup(root, candidate) == {"ok": True, "rolled_back": True}


def test_windows_without_fwalk_export_restore_apply_and_symlink_rejection(desktop, monkeypatch):
    client, root = desktop
    monkeypatch.delattr(os, "fwalk", raising=False)
    assert client.get("/v3/backup/capabilities", headers=A).json()["available"] is True
    raw, digest = export(client)
    response = stage(client, raw, digest)
    assert response.status_code == 200, response.text
    candidate = response.json()["candidate_id"]
    assert backup.apply_staged_backup(root, candidate, "A")["ok"]
    assert backup.finalize_staged_backup(root, candidate)["ok"]
    (root / "outside.txt").write_text("outside")
    link = root / "library" / "escape.txt"
    try:
        link.symlink_to(root / "outside.txt")
    except OSError:
        pytest.skip("symlink privilege unavailable")
    with pytest.raises(ValueError):
        blobs.inventory(root / "library")


def test_cumulative_outer_and_inner_unpack_budget_rejects_zip_bomb(desktop, monkeypatch):
    client, root = desktop
    before = (root / "lumina.sqlite3").read_bytes()
    database = b"D" * 130343
    inner = BytesIO()
    with zipfile.ZipFile(inner, "w", compression=zipfile.ZIP_DEFLATED) as archive:
        archive.writestr("big.bin", b"a" * 360000)
    library_zip = inner.getvalue()
    assert len(library_zip) < 2000
    manifest = json.dumps({
        "version": 1, "tables": {}, "objects": {},
        "sha256": {"lumina.sqlite3": hashlib.sha256(database).hexdigest(),
                   "library.zip": hashlib.sha256(library_zip).hexdigest()},
    }, sort_keys=True).encode()
    outer = BytesIO()
    with zipfile.ZipFile(outer, "w") as archive:
        archive.writestr("lumina.sqlite3", database)
        archive.writestr("library.zip", library_zip)
        archive.writestr("manifest.json", manifest)
        archive.writestr("manifest.sha256", hashlib.sha256(manifest).hexdigest().encode())
    assert len(database) + len(library_zip) < 262144
    monkeypatch.setattr(backup, "MAX_UNPACKED", 262144)
    response = stage(client, outer.getvalue())
    assert response.status_code in (400, 413, 422)
    assert response.json()["detail"] == "unpacked size limit exceeded"
    assert (root / "lumina.sqlite3").read_bytes() == before
    assert not list((root / "restore-candidates").glob("*"))


def vault(entries):
    output = BytesIO()
    with zipfile.ZipFile(output, "w") as archive:
        for name, data in entries:
            archive.writestr(name, data)
    return output.getvalue()


def import_zip(client, raw, apply=False):
    return client.post("/v3/notes/obsidian/import-zip", headers=A,
                       params={"dry_run": 0 if apply else 1},
                       files={"file": ("vault.zip", raw, "application/zip")})


@pytest.fixture
def obsidian_client(tmp_path, monkeypatch):
    monkeypatch.setenv("LUMINA_DB", str(tmp_path / "lumina.sqlite3"))
    monkeypatch.setenv("LUMINA_LIBRARY_DIR", str(tmp_path / "library"))
    with TestClient(create_app()) as client:
        yield client


def test_obsidian_same_name_folder_note_conflict_preview_matches_apply(obsidian_client):
    raw = vault([("Topic.md", b"note body"), ("Topic/child.md", b"child body"), ("ok.md", b"ok")])
    preview = import_zip(obsidian_client, raw)
    assert preview.status_code == 200, preview.text
    planned = preview.json()
    assert planned["counts"]["conflict"] >= 1
    applied = import_zip(obsidian_client, raw, apply=True)
    assert applied.status_code == 200, applied.text
    assert applied.json()["counts"] == planned["counts"]
    assert [(e["path"], e["action"]) for e in applied.json()["entries"]] == [(e["path"], e["action"]) for e in planned["entries"]]


def test_obsidian_uppercase_extension_and_crlf_roundtrip_without_500(obsidian_client):
    note = b"---\r\ntags: [crlf]\r\n---\r\n# README\r\n\r\nline one\r\nline two\r\n"
    raw = vault([("README.MD", note)])
    applied = import_zip(obsidian_client, raw, apply=True)
    assert applied.status_code == 200, applied.text
    exported = obsidian_client.get("/v3/notes/obsidian/export-zip", headers=A)
    assert exported.status_code == 200
    with zipfile.ZipFile(BytesIO(exported.content)) as archive:
        assert "README.MD" in archive.namelist()
        assert archive.read("README.MD") == note
    for content in (exported.content, raw):
        again = import_zip(obsidian_client, content)
        assert again.status_code == 200, again.text
        result = again.json()
        assert result["counts"]["create"] == 0 and result["counts"]["conflict"] == 0
        assert all(item["action"] == "skip" and item["reason"] == "identical" for item in result["entries"])


def test_obsidian_concurrent_duplicate_attachment_charged_once(obsidian_client, tmp_path, monkeypatch):
    raw = vault([("assets/same.bin", b"12345")])
    barrier = threading.Barrier(2, timeout=10)
    original_plan = obsidian_zip._plan

    def synced_plan(*args, **kwargs):
        result = original_plan(*args, **kwargs)
        barrier.wait()
        return result

    monkeypatch.setattr(obsidian_zip, "_plan", synced_plan)

    def upload():
        response = import_zip(obsidian_client, raw, apply=True)
        return response.status_code, response.json()

    with ThreadPoolExecutor(max_workers=2) as pool:
        results = [future.result(timeout=20) for future in [pool.submit(upload), pool.submit(upload)]]
    assert all(status == 200 for status, _ in results), results
    with closing(sqlite3.connect(tmp_path / "lumina.sqlite3")) as conn:
        rows = conn.execute("SELECT id,blob_key,blob_bytes,snapshot_hash FROM sources "
                            "WHERE kind='note_attachment' AND origin='obsidian'").fetchall()
        assert len(rows) == 1
        assert rows[0][2] == 5
        used = conn.execute("SELECT storage_bytes FROM users WHERE id='A'").fetchone()[0]
        assert used == 5
    library = tmp_path / "library"
    files = [path for path in library.rglob("*") if path.is_file()]
    assert len(files) == 1, files


def _encrypted_payload(tmp_path, database):
    root = tmp_path / "payload"
    root.mkdir(mode=0o700)
    (root / "auth.sqlite3").write_bytes(database)
    secret = b"test-only-signing-secret-with-at-least-32-bytes"
    (root / "signing.secret").write_bytes(secret)
    manifest = {"version": 1, "accounts": {"rows": 1, "sha256": "x"}, "secret_bytes": len(secret),
                "sha256": {"auth.sqlite3": relay_backup._digest(root / "auth.sqlite3"),
                           "signing.secret": relay_backup._digest(root / "signing.secret")}}
    (root / "manifest.json").write_text(json.dumps(manifest, sort_keys=True), encoding="utf-8")
    archive = tmp_path / "bundle.zip"
    with zipfile.ZipFile(archive, "w") as bundle:
        for name in ("auth.sqlite3", "signing.secret", "manifest.json"):
            bundle.write(root / name, name)
    passphrase_file = tmp_path / "passphrase"
    passphrase_file.write_text("test-only-passphrase-2026")
    passphrase_file.chmod(0o600)
    encrypted = tmp_path / "relay-auth-bad.gpg"
    relay_backup._run_gpg(["--symmetric", "--cipher-algo", "AES256", "--output", str(encrypted), str(archive)],
                          b"test-only-passphrase-2026")
    return encrypted, passphrase_file


def test_relay_auth_rejects_renamed_revoked_exp_in_verify_and_restore(tmp_path):
    assert shutil.which("gpg"), "gpg is required for the real encryption drill"
    database = tmp_path / "auth.sqlite3"
    with closing(sqlite3.connect(database)) as conn:
        conn.executescript(AUTH_SCHEMA)
        conn.execute("INSERT INTO auth_accounts (user_id,email,display_name,created_at,password_hash)"
                     " VALUES ('account-1','a@example.test','Learner','2026-01-01','hash')")
        conn.execute("ALTER TABLE auth_revoked RENAME COLUMN exp TO exp_ms")
        conn.commit()
    archive, passphrase = _encrypted_payload(tmp_path, database.read_bytes())
    with pytest.raises(relay_backup.BackupError, match="schema"):
        relay_backup.verify(archive, passphrase)
    target = tmp_path / "restored"
    with pytest.raises(relay_backup.BackupError, match="schema"):
        relay_backup.restore(archive, target, passphrase)
    assert not target.exists()


def test_verify_staged_backup_audits_eight_tables_and_library_before_finalize(desktop):
    client, root = desktop
    raw, digest = export(client)
    staged = stage(client, raw, digest)
    assert staged.status_code == 200
    candidate = staged.json()["candidate_id"]
    assert backup.apply_staged_backup(root, candidate, "A")["ok"]
    checked = backup.verify_staged_backup(root, candidate)
    assert checked == {"ok": True, "manifest_sha256": digest}
    assert (root / "restore-candidates" / candidate / "applied.json").is_file()
    assert backup.finalize_staged_backup(root, candidate)["ok"]
    assert not (root / "restore-candidates" / candidate).exists()
