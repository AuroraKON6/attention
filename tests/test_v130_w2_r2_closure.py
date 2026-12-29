import errno
import json
import os
import sqlite3
import subprocess
import sys
import zipfile
from contextlib import closing, contextmanager
from io import BytesIO
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from lumina.app import create_app
from scripts import backup_restore_v3 as backup
from scripts import reconcile_library_blobs as blobs

A = {"X-User-Id": "A"}
ROOT = Path(__file__).resolve().parents[1]


@pytest.fixture
def desktop(tmp_path, monkeypatch):
    monkeypatch.setenv("LUMINA_DB", str(tmp_path / "lumina.sqlite3"))
    monkeypatch.setenv("LUMINA_LIBRARY_DIR", str(tmp_path / "library"))
    monkeypatch.setenv("ATTENTION_PARENT_PIPE", "1")
    with TestClient(create_app(), client=("127.0.0.1", 50000)) as client:
        response = client.post("/v3/documents", headers=A,
                               json={"kind": "note", "title": "old", "markdown": "before"})
        assert response.status_code == 201
        yield client, tmp_path


def export(client):
    response = client.get("/v3/backup/export", headers=A)
    assert response.status_code == 200, response.text
    return response.content, response.headers["x-manifest-sha256"]


def stage(client, content, digest):
    response = client.post("/v3/backup/restore", headers=A, params={"expected_sha256": digest},
                           files={"file": ("attention-v3-backup.zip", content, "application/zip")})
    assert response.status_code == 200, response.text
    return response.json()["candidate_id"]


def check_titles(root, expected):
    with closing(sqlite3.connect(root / "lumina.sqlite3")) as conn:
        assert sorted(row[0] for row in conn.execute("SELECT title FROM documents")) == expected
        assert [row[0] for row in conn.execute("PRAGMA integrity_check")] == ["ok"]


def helper(root, candidate, action):
    command = [sys.executable, "desktop/backend_entry.py", "--" + action + "-staged-backup",
               "--data-dir", str(root), "--candidate-id", candidate]
    if action == "apply":
        command += ["--user-id", "A"]
    result = subprocess.run(command, cwd=ROOT, text=True, capture_output=True)
    assert result.returncode == 0, result.stdout + result.stderr
    return json.loads(result.stdout)


def test_original_wal_archive_failure_preserves_all_live_wal_rows(desktop, monkeypatch):
    client, root = desktop
    raw, digest = export(client)
    assert client.post("/v3/documents", headers=A,
                       json={"kind": "note", "title": "second", "markdown": "two"}).status_code == 201
    candidate = stage(client, raw, digest)
    script = (
        "import os,sqlite3,sys\n"
        "conn=sqlite3.connect(sys.argv[1])\n"
        "conn.execute('PRAGMA journal_mode=WAL')\n"
        "conn.execute('PRAGMA wal_autocheckpoint=0')\n"
        "conn.execute(\"INSERT INTO documents (id,user_id,parent_id,kind,title,name_key,markdown,tags_json,links_json,rev,updated_at) "
        "VALUES ('doc_wal','A',NULL,'note','third-in-wal','third-in-wal','three','[]','[]',1,'2026-01-01')\")\n"
        "conn.commit()\n"
        "os._exit(0)\n"
    )
    subprocess.run([sys.executable, "-c", script, str(root / "lumina.sqlite3")], check=True)
    wal = root / "lumina.sqlite3-wal"
    assert wal.is_file() and wal.stat().st_size > 0
    original_rename = backup.os.rename
    injected = False

    def fail_archive(source, destination):
        nonlocal injected
        if not injected and Path(source) == wal and Path(destination).parent.name == "rollback":
            injected = True
            raise OSError("injected original WAL archive failure")
        return original_rename(source, destination)

    monkeypatch.setattr(backup.os, "rename", fail_archive)
    with pytest.raises(OSError, match="injected original WAL archive failure"):
        backup.apply_staged_backup(root, candidate, "A")
    assert injected
    assert not (root / "restore-candidates" / candidate / "failed").exists()
    check_titles(root, ["old", "second", "third-in-wal"])


def test_enospc_rollback_allocates_no_files_or_directories(desktop, monkeypatch):
    client, root = desktop
    raw, digest = export(client)
    assert client.post("/v3/documents", headers=A,
                       json={"kind": "note", "title": "kept", "markdown": "two"}).status_code == 201
    candidate = stage(client, raw, digest)
    original_write, original_mkdir = Path.write_text, Path.mkdir
    original_os_mkdir, original_os_open, original_path_open = os.mkdir, os.open, Path.open
    full = False

    def no_space(*args, **kwargs):
        raise OSError(errno.ENOSPC, "No space left on device")

    def write_text(self, *args, **kwargs):
        nonlocal full
        if full or self.name == "applied.json":
            full = True
            no_space()
        return original_write(self, *args, **kwargs)

    def mkdir(self, *args, **kwargs):
        if full:
            no_space()
        return original_mkdir(self, *args, **kwargs)

    def os_mkdir(*args, **kwargs):
        if full:
            no_space()
        return original_os_mkdir(*args, **kwargs)

    def os_open(path, flags, *args, **kwargs):
        if full and flags & (os.O_CREAT | os.O_WRONLY | os.O_RDWR | os.O_TRUNC | os.O_APPEND):
            no_space()
        return original_os_open(path, flags, *args, **kwargs)

    def path_open(self, mode="r", *args, **kwargs):
        if full and set(mode) & set("wxa+"):
            no_space()
        return original_path_open(self, mode, *args, **kwargs)

    monkeypatch.setattr(Path, "write_text", write_text)
    monkeypatch.setattr(Path, "mkdir", mkdir)
    monkeypatch.setattr(os, "mkdir", os_mkdir)
    monkeypatch.setattr(os, "open", os_open)
    monkeypatch.setattr(Path, "open", path_open)
    with pytest.raises(OSError) as error:
        backup.apply_staged_backup(root, candidate, "A")
    assert error.value.errno == errno.ENOSPC and full
    assert not (root / "restore-candidates" / candidate / "failed").exists()
    check_titles(root, ["kept", "old"])
    assert backup.rollback_staged_backup(root, candidate) == {"ok": True, "rolled_back": True}


def test_windows_zero_direntry_identity_real_attachment_and_cli_chain(desktop, monkeypatch):
    client, root = desktop
    vault = BytesIO()
    with zipfile.ZipFile(vault, "w") as archive:
        archive.writestr("assets/five.bin", b"12345")
    imported = client.post("/v3/notes/obsidian/import-zip", headers=A, params={"dry_run": 0},
                           files={"file": ("vault.zip", vault.getvalue(), "application/zip")})
    assert imported.status_code == 200, imported.text
    attachments = [path for path in (root / "library").rglob("*") if path.is_file()]
    assert len(attachments) == 1 and attachments[0].read_bytes() == b"12345"
    monkeypatch.delattr(os, "fwalk", raising=False)
    real_scandir = os.scandir

    class ZeroIdentityEntry:
        def __init__(self, entry):
            self.entry = entry

        def __getattr__(self, name):
            return getattr(self.entry, name)

        def stat(self, *, follow_symlinks=True):
            values = list(self.entry.stat(follow_symlinks=follow_symlinks))
            values[1] = values[2] = 0
            return os.stat_result(values)

    @contextmanager
    def scandir(path):
        with real_scandir(path) as entries:
            yield (ZeroIdentityEntry(entry) for entry in entries)

    monkeypatch.setattr(os, "scandir", scandir)
    with attachments[0].open("rb") as stream:
        opened = os.fstat(stream.fileno())
        assert opened.st_dev != 0 and opened.st_ino != 0
    raw, digest = export(client)
    candidate = stage(client, raw, digest)
    assert helper(root, candidate, "apply")["manifest_sha256"] == digest
    assert helper(root, candidate, "verify")["manifest_sha256"] == digest
    candidate_root = root / "restore-candidates" / candidate
    assert (candidate_root / "candidate.json").is_file()
    assert (candidate_root / "rollback" / "lumina.sqlite3").is_file()
    assert helper(root, candidate, "finalize")["ok"] is True
    assert not candidate_root.exists()
    outside = root / "outside.txt"
    outside.write_text("outside")
    (root / "library" / "escape.txt").symlink_to(outside)
    with pytest.raises(ValueError):
        blobs.inventory(root / "library")


def test_native_os_readonly_rollback_validation_after_restore(desktop, monkeypatch):
    client, root = desktop
    raw, digest = export(client)
    assert client.post("/v3/documents", headers=A,
                       json={"kind": "note", "title": "kept", "markdown": "two"}).status_code == 201
    candidate = stage(client, raw, digest)
    database = root / "lumina.sqlite3"
    with closing(sqlite3.connect(database)) as conn:
        conn.execute("PRAGMA wal_checkpoint(TRUNCATE)")
    for suffix in ("-wal", "-shm"):
        Path(str(database) + suffix).unlink(missing_ok=True)
    original_sha = backup.sha256(database)
    original_rollback, original_write = backup._rollback_paths, Path.write_text

    def seal_after_restore(*args):
        result = original_rollback(*args)
        root.chmod(0o555)
        return result

    def fail_applied(self, *args, **kwargs):
        if self.name == "applied.json":
            raise OSError(errno.ENOSPC, "No space left on device")
        return original_write(self, *args, **kwargs)

    monkeypatch.setattr(backup, "_rollback_paths", seal_after_restore)
    monkeypatch.setattr(Path, "write_text", fail_applied)
    try:
        with pytest.raises(OSError) as error:
            backup.apply_staged_backup(root, candidate, "A")
        assert error.value.errno == errno.ENOSPC
        assert helper(root, candidate, "rollback") == {"ok": True, "rolled_back": True}
        assert backup.sha256(database) == original_sha
        assert not Path(str(database) + "-wal").exists()
        assert not Path(str(database) + "-shm").exists()
        with blobs.reader(database) as conn:
            assert sorted(row[0] for row in conn.execute("SELECT title FROM documents")) == ["kept", "old"]
            assert [row[0] for row in conn.execute("PRAGMA integrity_check")] == ["ok"]
    finally:
        root.chmod(0o755)


def test_cli_verify_uncheckpointed_wal_never_changes_bytes_or_creates_shm(desktop):
    client, root = desktop
    raw, digest = export(client)
    candidate = stage(client, raw, digest)
    assert helper(root, candidate, "apply")["manifest_sha256"] == digest
    script = (
        "import os,sqlite3,sys\n"
        "from lumina import usage\n"
        "conn=sqlite3.connect(sys.argv[1])\n"
        "conn.execute('PRAGMA journal_mode=WAL')\n"
        "conn.execute('PRAGMA wal_autocheckpoint=0')\n"
        "conn.execute(\"INSERT INTO documents (id,user_id,parent_id,kind,title,name_key,markdown,tags_json,links_json,rev,updated_at) "
        "VALUES ('doc_verify_wal','A',NULL,'note','wal-verify','wal-verify',?,'[]','[]',1,'2026-01-01')\", ('x' * 8192,))\n"
        "usage.recount_all(conn)\n"
        "conn.commit()\n"
        "os._exit(0)\n"
    )
    subprocess.run([sys.executable, "-c", script, str(root / "lumina.sqlite3")], cwd=ROOT, check=True)
    database = root / "lumina.sqlite3"
    wal, shm = Path(str(database) + "-wal"), Path(str(database) + "-shm")
    assert wal.stat().st_size > 4096 and shm.is_file()
    database_bytes, wal_bytes = database.read_bytes(), wal.read_bytes()
    original_db_sha, original_wal_sha = backup.sha256(database), backup.sha256(wal)

    def assert_unchanged():
        assert database.read_bytes() == database_bytes and wal.read_bytes() == wal_bytes
        assert backup.sha256(database) == original_db_sha and backup.sha256(wal) == original_wal_sha
        candidate_root = root / "restore-candidates" / candidate
        assert (candidate_root / "candidate.json").is_file()
        assert (candidate_root / "rollback" / "lumina.sqlite3").is_file()

    assert helper(root, candidate, "verify")["manifest_sha256"] == digest
    assert_unchanged()
    shm.unlink()
    root.chmod(0o555)
    try:
        assert helper(root, candidate, "verify")["manifest_sha256"] == digest
        assert_unchanged()
        assert not shm.exists()
    finally:
        root.chmod(0o755)
