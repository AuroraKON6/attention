import hashlib
import json
import sqlite3
import zipfile
from contextlib import closing
from datetime import datetime, timedelta, timezone
from io import BytesIO

import pytest
from fastapi.testclient import TestClient

from lumina import db
from lumina.app import create_app
from scripts import backup_restore_v3 as backup

A = {"X-User-Id": "A"}


@pytest.fixture
def desktop(tmp_path, monkeypatch):
    monkeypatch.setenv("LUMINA_DB", str(tmp_path / "lumina.sqlite3"))
    monkeypatch.setenv("LUMINA_LIBRARY_DIR", str(tmp_path / "library"))
    monkeypatch.setenv("ATTENTION_PARENT_PIPE", "1")
    with TestClient(create_app(), client=("127.0.0.1", 50000)) as client:
        response = client.post("/v3/documents", headers=A, json={"kind": "note", "title": "old", "markdown": "before"})
        assert response.status_code == 201
        yield client, tmp_path


def export(client):
    response = client.get("/v3/backup/export", headers=A)
    assert response.status_code == 200
    assert response.headers["content-type"] == "application/zip"
    assert 'filename="attention-v3-backup.zip"' in response.headers["content-disposition"]
    assert response.headers["x-manifest-sha256"] == hashlib.sha256(
        zipfile.ZipFile(BytesIO(response.content)).read("manifest.json")).hexdigest()
    return response.content, response.headers["x-manifest-sha256"]


def stage(client, content, digest=None):
    response = client.post("/v3/backup/restore", headers=A,
                           files={"file": ("attention-v3-backup.zip", content, "application/zip")},
                           params={"expected_sha256": digest} if digest else {})
    return response


def test_export_restore_and_one_time_apply(desktop):
    client, root = desktop
    raw, digest = export(client)
    with zipfile.ZipFile(BytesIO(raw)) as archive:
        assert set(archive.namelist()) == {"lumina.sqlite3", "library.zip", "manifest.json", "manifest.sha256"}
        manifest = json.loads(archive.read("manifest.json"))
        assert manifest["version"] == 1 and set(manifest["tables"]) == {
            "users", "sources", "nodes", "documents", "edges", "annotations", "review_logs", "study_days"}
    assert client.post("/v3/documents", headers=A, json={"kind": "note", "title": "new"}).status_code == 201
    response = stage(client, raw, digest)
    assert response.status_code == 200, response.text
    result = response.json()
    assert result["status"] == "validated" and result["tables"]["documents"] == 1
    candidate = result["candidate_id"]
    with pytest.raises(backup.InvalidBackup, match="another user"):
        backup.apply_staged_backup(root, candidate, "B")
    applied = backup.apply_staged_backup(root, candidate, "A")
    assert applied["manifest_sha256"] == digest
    with pytest.raises(backup.InvalidBackup, match="consumed"):
        backup.apply_staged_backup(root, candidate, "A")
    assert backup.finalize_staged_backup(root, candidate)["ok"]
    with closing(db.connect(root / "lumina.sqlite3")) as conn:
        assert [row["title"] for row in conn.execute("SELECT title FROM documents")] == ["old"]


def test_tamper_and_unsafe_restore_never_touch_live_db(desktop):
    client, root = desktop
    raw, digest = export(client)
    before = (root / "lumina.sqlite3").read_bytes()
    variants = []
    damaged = BytesIO()
    with zipfile.ZipFile(BytesIO(raw)) as source, zipfile.ZipFile(damaged, "w") as target:
        for item in source.infolist():
            data = source.read(item)
            target.writestr(item, data + b"x" if item.filename == "lumina.sqlite3" else data)
    variants.append(damaged.getvalue())
    unsafe = BytesIO()
    with zipfile.ZipFile(BytesIO(raw)) as source, zipfile.ZipFile(unsafe, "w") as target:
        for item in source.infolist():
            target.writestr(item, source.read(item))
        target.writestr("../outside", b"no")
    variants.append(unsafe.getvalue())
    for content in variants:
        response = stage(client, content)
        assert response.status_code == 422
        assert (root / "lumina.sqlite3").read_bytes() == before
        assert not (root / "outside").exists()
    assert stage(client, raw, "0" * 64).status_code == 422
    assert (root / "lumina.sqlite3").read_bytes() == before


def test_candidate_expiry_and_desktop_sqlite_gates(desktop, monkeypatch):
    client, root = desktop
    raw, _ = export(client)
    result = stage(client, raw).json()
    descriptor = root / "restore-candidates" / result["candidate_id"] / "candidate.json"
    data = json.loads(descriptor.read_text())
    data["expires_at"] = (datetime.now(timezone.utc) - timedelta(seconds=1)).strftime(db.TIME_FMT)
    descriptor.write_text(json.dumps(data))
    with pytest.raises(backup.InvalidBackup, match="expired"):
        backup.apply_staged_backup(root, result["candidate_id"], "A")
    client.app.state.db_backend = "postgres"
    assert client.get("/v3/backup/capabilities", headers=A).json() == {
        "available": False, "reason": "sqlite_only", "apply": "desktop_ipc"}
    assert client.get("/v3/backup/export", headers=A).status_code == 403
    client.app.state.db_backend = "sqlite"
    monkeypatch.delenv("ATTENTION_PARENT_PIPE")
    assert client.get("/v3/backup/capabilities", headers=A).json()["reason"] == "desktop_only"
    assert client.get("/v3/backup/export", headers=A).status_code == 403


def test_remote_loopback_is_required(tmp_path, monkeypatch):
    monkeypatch.setenv("LUMINA_DB", str(tmp_path / "db.sqlite3"))
    monkeypatch.setenv("LUMINA_LIBRARY_DIR", str(tmp_path / "library"))
    monkeypatch.setenv("ATTENTION_PARENT_PIPE", "1")
    with TestClient(create_app()) as client:
        assert client.get("/v3/backup/capabilities", headers=A).json()["reason"] == "desktop_only"
        assert client.get("/v3/backup/export", headers=A).status_code == 403


def test_apply_failure_rolls_back_partial_switch(desktop, monkeypatch):
    client, root = desktop
    raw, _ = export(client)
    candidate = stage(client, raw).json()["candidate_id"]
    before = (root / "lumina.sqlite3").read_bytes()
    original = backup.os.rename
    calls = []

    def injected(source, destination):
        calls.append((str(source), str(destination)))
        if len(calls) == 4:
            raise OSError("injected switch failure")
        return original(source, destination)

    monkeypatch.setattr(backup.os, "rename", injected)
    with pytest.raises(OSError, match="injected"):
        backup.apply_staged_backup(root, candidate, "A")
    assert (root / "lumina.sqlite3").read_bytes() == before
    assert (root / "library").is_dir()
    with closing(sqlite3.connect(root / "lumina.sqlite3")) as conn:
        assert conn.execute("PRAGMA integrity_check").fetchone()[0] == "ok"
