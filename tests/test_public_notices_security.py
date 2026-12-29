"""Anonymous public notice routes must never follow symlinks or escape the static root."""

import os
import time

import pytest
from fastapi.testclient import TestClient

from lumina import app as app_module
from lumina import tokens

SECRET = "public-notices-test-secret-0123456789abcdef"
SENTINEL = "SENTINEL-OUTSIDE-STATIC-ROOT-7f3a"


def _token():
    return tokens.sign_hs256({"sub": "alice", "exp": time.time() + 300}, SECRET)


@pytest.fixture
def secured(tmp_path, monkeypatch):
    dist = tmp_path / "dist"
    (dist / "licenses").mkdir(parents=True)
    (dist / "THIRD_PARTY_NOTICES.txt").write_text("notices-index-ok", encoding="utf-8")
    (dist / "licenses" / "LICENSE_PDFJS.txt").write_text("pdfjs-license-ok", encoding="utf-8")
    (dist / "licenses" / "LICENSE_WEB_RUNTIME.txt").write_text("web-runtime-ok", encoding="utf-8")
    outside = tmp_path / "outside"
    outside.mkdir()
    (outside / "notice.txt").write_text(SENTINEL, encoding="utf-8")
    (outside / "LICENSE_PDFJS.txt").write_text(SENTINEL, encoding="utf-8")
    monkeypatch.setenv("LUMINA_JWT_SECRET", SECRET)
    monkeypatch.setenv("LUMINA_DB", str(tmp_path / "lumina.sqlite3"))
    monkeypatch.setenv("LUMINA_LIBRARY_DIR", str(tmp_path / "library"))
    monkeypatch.setattr(app_module, "_DIST", dist)
    with TestClient(app_module.create_app()) as client:
        yield client, dist, outside


def test_public_notices_and_licenses_are_served_without_auth(secured):
    client, _, _ = secured
    for path, body in (
        ("/THIRD_PARTY_NOTICES.txt", "notices-index-ok"),
        ("/licenses/LICENSE_PDFJS.txt", "pdfjs-license-ok"),
        ("/licenses/LICENSE_WEB_RUNTIME.txt", "web-runtime-ok"),
    ):
        response = client.get(path)
        assert response.status_code == 200, path
        assert response.text == body
        assert response.headers["content-type"].startswith("text/plain")
    assert client.get("/me").status_code == 401
    assert client.get("/licenses/unknown.txt").status_code == 401
    assert client.get("/licenses/unknown.txt", headers={"Authorization": "Bearer " + _token()}).status_code == 404


def test_symlinked_notice_file_is_not_followed(secured):
    client, dist, outside = secured
    target = dist / "THIRD_PARTY_NOTICES.txt"
    target.unlink()
    os.symlink(outside / "notice.txt", target)
    response = client.get("/THIRD_PARTY_NOTICES.txt")
    assert response.status_code == 404
    assert SENTINEL not in response.text


def test_symlinked_license_file_is_not_followed(secured):
    client, dist, outside = secured
    target = dist / "licenses" / "LICENSE_PDFJS.txt"
    target.unlink()
    os.symlink(outside / "LICENSE_PDFJS.txt", target)
    response = client.get("/licenses/LICENSE_PDFJS.txt")
    assert response.status_code == 404
    assert SENTINEL not in response.text
    assert client.get("/licenses/LICENSE_WEB_RUNTIME.txt").text == "web-runtime-ok"


def test_symlinked_licenses_directory_is_not_followed(secured):
    client, dist, outside = secured
    licenses = dist / "licenses"
    for child in licenses.iterdir():
        child.unlink()
    licenses.rmdir()
    os.symlink(outside, licenses)
    for name in ("LICENSE_PDFJS.txt", "LICENSE_WEB_RUNTIME.txt"):
        response = client.get("/licenses/" + name)
        assert response.status_code == 404, name
        assert SENTINEL not in response.text
    assert client.get("/THIRD_PARTY_NOTICES.txt").status_code == 200


@pytest.mark.parametrize("path", [
    "/licenses/../outside/notice.txt",
    "/licenses/%2e%2e/outside/notice.txt",
    "/licenses/%2e%2e%2foutside%2fnotice.txt",
    "/licenses/..%2fTHIRD_PARTY_NOTICES.txt",
    "/licenses/%2e%2e/%2e%2e/etc/passwd",
    "/licenses/unknown.txt",
])
def test_unknown_names_and_traversal_never_leak_outside_bytes(secured, path):
    client, _, _ = secured
    anonymous = client.get(path)
    assert anonymous.status_code in (401, 404), (path, anonymous.status_code)
    assert SENTINEL not in anonymous.text
    assert "notices-index-ok" not in anonymous.text
    authed = client.get(path, headers={"Authorization": "Bearer " + _token()})
    assert authed.status_code in (401, 404), (path, authed.status_code)
    assert SENTINEL not in authed.text
    assert "notices-index-ok" not in authed.text
