import stat
import warnings
import zipfile
from contextlib import closing
from io import BytesIO

import pytest
from fastapi.testclient import TestClient

from lumina import db
from lumina.app import create_app
from scripts import reconcile_library_blobs as blobs

A = {"X-User-Id": "A"}
B = {"X-User-Id": "B"}
NOTE = "---\ntags: [study, math]\n---\n# Alpha\n\n[[Beta]]\n"


def vault(entries=None):
    output = BytesIO()
    with zipfile.ZipFile(output, "w") as archive:
        for name, data in (entries or {"folder/a.md": NOTE.encode(), "assets/a.png": b"png-bytes"}).items():
            archive.writestr(name, data)
    return output.getvalue()


def import_zip(client, raw, apply=False, headers=A):
    return client.post("/v3/notes/obsidian/import-zip", headers=headers,
                       params={"dry_run": 0 if apply else 1},
                       files={"file": ("vault.zip", raw, "application/zip")})


@pytest.fixture
def client(tmp_path, monkeypatch):
    monkeypatch.setenv("LUMINA_DB", str(tmp_path / "lumina.sqlite3"))
    monkeypatch.setenv("LUMINA_LIBRARY_DIR", str(tmp_path / "library"))
    with TestClient(create_app()) as client:
        yield client


def test_preview_apply_export_roundtrip_and_usage(client, tmp_path):
    raw = vault()
    preview = import_zip(client, raw)
    assert preview.status_code == 200, preview.text
    assert preview.json()["dry_run"] is True
    assert preview.json()["counts"] == {"create": 4, "skip": 0, "conflict": 0, "folders": 2, "attachments": 1}
    assert not client.get("/v3/documents", headers=A).json()["items"]
    applied = import_zip(client, raw, apply=True)
    assert applied.status_code == 200, applied.text
    assert len(applied.json()["created_doc_ids"]) == 3
    assert all(item["action"] == "skip" for item in import_zip(client, raw).json()["entries"])
    exported = client.get("/v3/notes/obsidian/export-zip", headers=A)
    assert exported.status_code == 200
    assert exported.headers["x-archive-sha256"]
    assert 'filename="attention-obsidian.zip"' in exported.headers["content-disposition"]
    with zipfile.ZipFile(BytesIO(exported.content)) as archive:
        assert set(archive.namelist()) == {"assets/", "folder/", "folder/a.md", "assets/a.png"}
        assert archive.read("folder/a.md").decode() == NOTE
        assert archive.read("assets/a.png") == b"png-bytes"
    roundtrip = import_zip(client, exported.content)
    assert roundtrip.status_code == 200, roundtrip.text
    assert roundtrip.json()["counts"]["create"] == roundtrip.json()["counts"]["conflict"] == 0
    assert all(item["action"] == "skip" and item["reason"] == "identical"
               for item in roundtrip.json()["entries"])
    with closing(db.connect(tmp_path / "lumina.sqlite3")) as conn:
        account = conn.execute("SELECT storage_bytes FROM users WHERE id='A'").fetchone()[0]
        assert account == len(NOTE.encode()) + len(b"png-bytes")
        attachment = conn.execute("SELECT id FROM sources WHERE kind='note_attachment' AND blob_key IS NOT NULL").fetchone()
        assert attachment
        assert blobs.audit(conn, blobs.inventory(tmp_path / "library"))["ok"]
    assert client.delete(f"/v3/sources/{attachment['id']}", headers=A).status_code == 404
    assert client.get("/v3/sources", headers=A).json()["items"] == []
    assert import_zip(client, raw, headers=B).json()["counts"]["create"] == 4


def test_conflicts_do_not_overwrite_and_apply_is_atomic(client):
    raw = vault()
    assert import_zip(client, raw, apply=True).status_code == 200
    conflict = vault({"folder/a.md": b"changed", "assets/a.png": b"changed-image"})
    preview = import_zip(client, conflict)
    assert preview.json()["counts"]["conflict"] == 2
    assert import_zip(client, conflict, apply=True).status_code == 200
    exported = client.get("/v3/notes/obsidian/export-zip", headers=A).content
    with zipfile.ZipFile(BytesIO(exported)) as archive:
        assert archive.read("folder/a.md").decode() == NOTE
        assert archive.read("assets/a.png") == b"png-bytes"
    mixed = vault({"new/good.md": b"safe", "../escape.md": b"bad"})
    assert import_zip(client, mixed, apply=True).status_code == 422
    assert all(item["title"] != "good" for item in client.get("/v3/documents", headers=A).json()["items"])


@pytest.mark.parametrize("kind", ["absolute", "parent", "backslash", "duplicate", "symlink"])
def test_unsafe_archives_are_rejected(client, kind):
    output = BytesIO()
    with zipfile.ZipFile(output, "w") as archive:
        if kind == "absolute":
            archive.writestr("/absolute.md", "bad")
        elif kind == "parent":
            archive.writestr("a/../escape.md", "bad")
        elif kind == "backslash":
            archive.writestr("a\\escape.md", "bad")
        elif kind == "duplicate":
            archive.writestr("same.md", "one")
            with warnings.catch_warnings():
                warnings.simplefilter("ignore", UserWarning)
                archive.writestr("same.md", "two")
        else:
            info = zipfile.ZipInfo("link.md")
            info.create_system = 3
            info.external_attr = (stat.S_IFLNK | 0o777) << 16
            archive.writestr(info, "target")
    assert import_zip(client, output.getvalue(), apply=True).status_code == 422
    assert client.get("/v3/documents", headers=A).json()["items"] == []


def test_note_limit_and_multipart_fields(client):
    large = vault({"large.md": b"x" * (8 * 1024**2 + 1)})
    assert import_zip(client, large).status_code == 413
    response = client.post("/v3/notes/obsidian/import-zip", headers=A,
                           data={"unexpected": "1"}, files={"file": ("vault.zip", vault(), "application/zip")})
    assert response.status_code == 422
