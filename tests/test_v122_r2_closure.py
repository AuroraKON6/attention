"""Deterministic regressions for the v1.2.2 final four-defect closure."""
from __future__ import annotations

from contextlib import closing, contextmanager
import json
import socket
from types import SimpleNamespace
import time

from fastapi.testclient import TestClient
import httpx
import pytest

from conftest import A
from lumina import ai_access, auth_server, db, studio_render, studio_store as store
from lumina.app import create_app
from lumina.tokens import sign_hs256
from scripts import backup_restore_v3 as backup
from scripts import reconcile_library_blobs as blobs
import test_v12_studio_jobs
import test_v3_ops_tools

studio_cloud = pytest.fixture(name="studio_cloud")(test_v12_studio_jobs.cloud.__wrapped__)
volume = pytest.fixture(name="volume")(test_v3_ops_tools.store.__wrapped__)
note = test_v12_studio_jobs.note

LOCAL_SECRET = "local-sidecar-" + "s" * 60


@pytest.fixture(autouse=True)
def isolated_library(tmp_path, monkeypatch):
    monkeypatch.setenv("LUMINA_LIBRARY_DIR", str(tmp_path / "library"))


def _bearer(uid="A", secret=LOCAL_SECRET):
    token = sign_hs256({"sub": uid, "exp": time.time() + 600}, secret)
    return {"Authorization": "Bearer " + token}


def _center_proxy(monkeypatch, state):
    def handler(request):
        state["requests"].append((str(request.url), request.headers.get("authorization")))
        if str(request.url) != "https://center.invalid/auth/me":
            return httpx.Response(404, json={"detail": "not_found"})
        if state["status"] != 200:
            return httpx.Response(state["status"], json={"detail": state.get("detail", "unauthorized")})
        return httpx.Response(200, json={"user": dict(state["user"])})

    real_client = httpx.Client

    def fake_client(**kwargs):
        kwargs.pop("transport", None)
        return real_client(transport=httpx.MockTransport(handler), **kwargs)

    fake = SimpleNamespace(HTTPError=httpx.HTTPError, Client=fake_client)
    monkeypatch.setattr(ai_access, "httpx", fake)


def _desktop_env(tmp_path, monkeypatch):
    monkeypatch.setenv("LUMINA_DB", str(tmp_path / "desktop.sqlite"))
    monkeypatch.setenv("LUMINA_JWT_SECRET", LOCAL_SECRET)
    for name in ("ATTENTION_AUTH_DB", "ATTENTION_AUTH_SECRET", "ATTENTION_AGENT_UPSTREAM_URL",
                 "ATTENTION_AGENT_UPSTREAM_TOKEN", "LUMINA_AUTH_USER_ID", "LUMINA_AI_UNLIMITED"):
        monkeypatch.delenv(name, raising=False)
    monkeypatch.setenv("ATTENTION_AUTH_CENTER_URL", "https://center.invalid")
    monkeypatch.setenv("ATTENTION_AUTH_CENTER_TOKEN", "center-jwt")


def _cards():
    return json.dumps({"cards": [{"front": f"正面{i}", "back": "背面", "tag": "光"} for i in range(6)]},
                      ensure_ascii=False)


def _slides():
    return json.dumps({"subtitle": "复习", "slides": [
        {"id": f"p{i}", "title": f"第 {i} 页", "bullets": ["要点一", "要点二"],
         "layout": "text_image", "visual_prompt": "光学", "speaker_note": "备注"}
        for i in range(3)]}, ensure_ascii=False)


def test_desktop_center_credential_normal_zero_waste_and_unlimited_revocation(
        tmp_path, monkeypatch, studio_cloud):
    _desktop_env(tmp_path, monkeypatch)
    state = {"status": 200, "user": {"user_id": "u_desktop", "plan": "free", "ai_unlimited": False},
             "requests": []}
    _center_proxy(monkeypatch, state)
    with TestClient(create_app()) as client:
        headers = _bearer("u_desktop")
        doc = note(client, headers=headers)
        studio_cloud.answers[:] = [_cards()]
        response = client.post("/v3/studio/jobs", headers=headers, json={
            "studio_kind": "flashcards", "doc_ids": [doc], "options": {"count": "less"}})
        assert response.status_code == 202, response.text
        work = client.get("/v3/studio/works/" + response.json()["id"], headers=headers).json()
        assert work["status"] == "ready", work
        assert len(studio_cloud.chats) == 1
        assert client.get("/me", headers=headers).json()["ai_used"] == 1
    assert state["requests"], "the centre must be consulted"
    assert all(auth == "Bearer center-jwt" for _url, auth in state["requests"])
    assert all(LOCAL_SECRET not in (auth or "") for _url, auth in state["requests"])

    # Unlimited desktop user: four provider calls, zero quota consumed, centre-only auth.
    unlimited = "u_desktop_unlimited"
    monkeypatch.setenv("LUMINA_AUTH_USER_ID", unlimited)
    monkeypatch.setenv("LUMINA_AI_UNLIMITED", "1")
    monkeypatch.setenv("LUMINA_DB", str(tmp_path / "desktop-unlimited.sqlite"))
    state["user"] = {"user_id": unlimited, "plan": "free", "ai_unlimited": True}
    state["requests"].clear()
    studio_cloud.chats.clear()
    studio_cloud.images.clear()
    with TestClient(create_app()) as client:
        headers = _bearer(unlimited)
        doc = note(client, headers=headers)
        studio_cloud.answers[:] = [_slides()]
        response = client.post("/v3/studio/jobs", headers=headers, json={
            "studio_kind": "slides", "doc_ids": [doc],
            "options": {"page_count": 3, "visual_mode": "illustrated"}})
        assert response.status_code == 202, response.text
        work = client.get("/v3/studio/works/" + response.json()["id"], headers=headers).json()
        assert work["status"] == "ready" and work["actual_calls"] == 4, work
        assert len(studio_cloud.chats) == 1 and len(studio_cloud.images) == 3
        assert client.get("/me", headers=headers).json()["ai_used"] == 0
        assert state["requests"] and all(auth == "Bearer center-jwt" for _u, auth in state["requests"])
        assert all(LOCAL_SECRET not in (auth or "") for _u, auth in state["requests"])
        # Centre revokes unlimited immediately; cached desktop env must not exempt the next job.
        state["user"]["ai_unlimited"] = False
        studio_cloud.answers[:] = [_cards()]
        response = client.post("/v3/studio/jobs", headers=headers, json={
            "studio_kind": "flashcards", "doc_ids": [doc], "options": {"count": "less"}})
        assert response.status_code == 202, response.text
        work = client.get("/v3/studio/works/" + response.json()["id"], headers=headers).json()
        assert work["status"] == "ready", work
        assert client.get("/me", headers=headers).json()["ai_used"] == 1


def test_center_unlimited_refunds_prepaid_without_cached_desktop_env(
        tmp_path, monkeypatch, studio_cloud):
    _desktop_env(tmp_path, monkeypatch)
    uid = "u_desktop_live_unlimited"
    state = {"status": 200, "user": {"user_id": uid, "plan": "free", "ai_unlimited": True},
             "requests": []}
    _center_proxy(monkeypatch, state)
    with TestClient(create_app()) as client:
        headers = _bearer(uid)
        doc = note(client, headers=headers)
        studio_cloud.answers[:] = [_cards()]
        response = client.post("/v3/studio/jobs", headers=headers, json={
            "studio_kind": "flashcards", "doc_ids": [doc], "options": {"count": "less"}})
        assert response.status_code == 202, response.text
        work = client.get("/v3/studio/works/" + response.json()["id"], headers=headers).json()
        assert work["status"] == "ready" and work["actual_calls"] == 1, work
        assert client.get("/me", headers=headers).json()["ai_used"] == 0
    assert state["requests"] and all(auth == "Bearer center-jwt" for _u, auth in state["requests"])


def _exhaust_free_quota(uid):
    with closing(db.connect()) as conn:
        db.ensure_user(conn, uid)
        conn.execute("UPDATE users SET plan='free',plan_until=NULL,ai_used=10,ai_day=? WHERE id=?",
                     (db.now().date().isoformat(), uid))


def _flashcard_job(client, headers, doc, mode="generate"):
    return client.post("/v3/studio/jobs", headers=headers, json={
        "studio_kind": "flashcards", "mode": mode, "doc_ids": [doc], "options": {"count": "less"}})


def test_exhausted_local_cache_rechecks_unlimited_for_create_and_draft_render(
        tmp_path, monkeypatch, studio_cloud):
    _desktop_env(tmp_path, monkeypatch)
    uid = "u_desktop_upgraded"
    state = {"status": 200, "user": {"user_id": uid, "plan": "free", "ai_unlimited": False},
             "requests": []}
    _center_proxy(monkeypatch, state)
    with TestClient(create_app()) as client:
        headers = _bearer(uid)
        doc = note(client, headers=headers)
        draft = _flashcard_job(client, headers, doc, "draft")
        assert draft.status_code == 201
        _exhaust_free_quota(uid)
        assert client.get("/me", headers=headers).json()["ai_used"] == 10
        state["user"]["ai_unlimited"] = True
        state["requests"].clear()
        studio_cloud.answers[:] = [_cards(), _cards()]

        created = _flashcard_job(client, headers, doc)
        assert created.status_code == 202, created.text
        assert len(state["requests"]) >= 1
        assert client.get("/v3/studio/works/" + created.json()["id"], headers=headers).json()["status"] == "ready"

        before_render = len(state["requests"])
        rendered = client.post(f"/v3/studio/works/{draft.json()['id']}/render", headers=headers,
                               json={"base_rev": 1})
        assert rendered.status_code == 202, rendered.text
        assert len(state["requests"]) > before_render
        assert client.get("/v3/studio/works/" + draft.json()["id"], headers=headers).json()["status"] == "ready"
        assert len(studio_cloud.chats) == 2
        assert client.get("/me", headers=headers).json()["ai_used"] == 10
    assert all(auth == "Bearer center-jwt" for _url, auth in state["requests"])


@pytest.mark.parametrize("action", ["create", "render"])
@pytest.mark.parametrize("mode", ["limited", "http401", "http403", "disabled"])
def test_exhausted_local_cache_live_denial_has_zero_model_calls(
        tmp_path, monkeypatch, studio_cloud, action, mode):
    _desktop_env(tmp_path, monkeypatch)
    uid = "u_desktop_denied_" + action + "_" + mode
    state = {"status": 200, "user": {"user_id": uid, "plan": "free", "ai_unlimited": False},
             "requests": []}
    if mode == "http401":
        state["status"] = 401
    elif mode == "http403":
        state["status"] = 403
    elif mode == "disabled":
        state["user"]["disabled"] = True
    _center_proxy(monkeypatch, state)
    with TestClient(create_app()) as client:
        headers = _bearer(uid)
        doc = note(client, headers=headers)
        draft = _flashcard_job(client, headers, doc, "draft")
        assert draft.status_code == 201
        _exhaust_free_quota(uid)
        state["requests"].clear()
        if action == "create":
            response = _flashcard_job(client, headers, doc)
        else:
            work_id = draft.json()["id"]
            response = client.post(f"/v3/studio/works/{work_id}/render", headers=headers,
                                   json={"base_rev": 1})
        expected = 429 if mode == "limited" else 401
        assert response.status_code == expected, response.text
        assert response.json()["detail"] == ("ai_quota" if mode == "limited" else "unauthorized")
        assert len(state["requests"]) == 1
        assert studio_cloud.chats == [] and studio_cloud.images == []
        if action == "create":
            with closing(db.connect()) as conn:
                count = conn.execute("SELECT COUNT(*) FROM sources WHERE owner_id=? AND kind='studio' "
                                     "AND origin='studio'", (uid,)).fetchone()[0]
            assert count == 1, "only the pre-existing draft may remain"
        else:
            work = client.get("/v3/studio/works/" + work_id, headers=headers).json()
            assert work["status"] == "draft" and work["rev"] == 1


@pytest.mark.parametrize("mode", ["http401", "http403", "disabled"])
def test_desktop_disabled_after_submit_aborts_zero_calls_and_refunds(
        tmp_path, monkeypatch, studio_cloud, mode):
    _desktop_env(tmp_path, monkeypatch)
    uid = "u_desktop_disabled"
    state = {"status": 200, "user": {"user_id": uid, "plan": "free", "ai_unlimited": False},
             "requests": []}
    _center_proxy(monkeypatch, state)
    original = studio_render.job_task

    def disable_before_run(*args, **kwargs):
        if mode == "http401":
            state["status"] = 401
        elif mode == "http403":
            state["status"] = 403
        else:
            state["user"]["disabled"] = True
        return original(*args, **kwargs)

    monkeypatch.setattr(studio_render, "job_task", disable_before_run)
    with TestClient(create_app()) as client:
        headers = _bearer(uid)
        doc = note(client, headers=headers)
        response = client.post("/v3/studio/jobs", headers=headers, json={
            "studio_kind": "slides", "doc_ids": [doc],
            "options": {"page_count": 3, "visual_mode": "illustrated"}})
        assert response.status_code == 202, response.text
        work = client.get("/v3/studio/works/" + response.json()["id"], headers=headers).json()
        assert work["status"] == "failed" and work["error"] == "unauthorized", work
        assert work["actual_calls"] == 0
        assert studio_cloud.chats == [] and studio_cloud.images == []
        assert client.get("/me", headers=headers).json()["ai_used"] == 0
    assert state["requests"] and all(auth == "Bearer center-jwt" for _u, auth in state["requests"])
    assert all(LOCAL_SECRET not in (auth or "") for _u, auth in state["requests"])


def test_local_verify_bearer_rejection_aborts_and_refunds(tmp_path, monkeypatch, studio_cloud):
    monkeypatch.setenv("LUMINA_DB", str(tmp_path / "local-verify.sqlite"))
    for name in ("LUMINA_JWT_SECRET", "ATTENTION_AUTH_DB", "ATTENTION_AUTH_SECRET",
                 "ATTENTION_AUTH_CENTER_URL", "ATTENTION_AUTH_CENTER_TOKEN",
                 "LUMINA_AUTH_USER_ID", "LUMINA_AI_UNLIMITED"):
        monkeypatch.delenv(name, raising=False)
    monkeypatch.setenv("ATTENTION_AGENT_UPSTREAM_TOKEN", "central-token")
    state = {"revoked": False}

    def verify(token, secret=None):
        if state["revoked"]:
            return None
        return {"user_id": "A", "plan": "free", "ai_unlimited": False}

    monkeypatch.setattr(auth_server, "verify_bearer", verify)
    original = studio_render.job_task

    def revoke_before_run(*args, **kwargs):
        state["revoked"] = True
        return original(*args, **kwargs)

    monkeypatch.setattr(studio_render, "job_task", revoke_before_run)
    with TestClient(create_app()) as client:
        doc = note(client)
        response = client.post("/v3/studio/jobs", headers=A, json={
            "studio_kind": "slides", "doc_ids": [doc],
            "options": {"page_count": 3, "visual_mode": "illustrated"}})
        assert response.status_code == 202, response.text
        work = client.get("/v3/studio/works/" + response.json()["id"], headers=A).json()
        assert work["status"] == "failed" and work["error"] == "unauthorized", work
        assert work["actual_calls"] == 0
        assert studio_cloud.chats == [] and studio_cloud.images == []
        assert client.get("/me", headers=A).json()["ai_used"] == 0


def _running_work(owner, lease, *, uid="A"):
    wid = db.new_id("stu_")
    now = db.fmt(db.now())
    work = {"schema_version": 2, "id": wid, "studio_kind": "report", "title": "租约作品",
            "mode": "local", "status": "running", "rev": 1, "source_refs": [], "source_count": 0,
            "created_at": now, "updated_at": now, "summary": "", "config_json": {},
            "outline_json": None, "content": None, "estimated_calls": 0, "actual_calls": 0,
            "error": None, "job_started_at": time.time() - 1000, "job_owner": owner,
            "job_lease_until": lease}
    with closing(db.connect()) as conn:
        user = db.ensure_user(conn, uid)
        store.insert((conn, user), work)
    return wid


def test_recover_rechecks_renewed_lease_inside_lock(client, monkeypatch):
    wid = _running_work("remote-host:4242:remote-instance", time.time() - 5)
    original_tx = db.tx
    fired = {"done": False}

    @contextmanager
    def renew_before_lock(conn, user_id=None):
        if not fired["done"]:
            fired["done"] = True
            with closing(db.connect()) as other:
                row = other.execute("SELECT atoms_json FROM sources WHERE id=?", (wid,)).fetchone()
                data = json.loads(json.loads(row["atoms_json"])[0]["body"])
                data["job_lease_until"] = time.time() + 89
                body = json.dumps(data, ensure_ascii=False, separators=(",", ":"))
                atoms = json.dumps([{"ordinal": -1, "body": body}], ensure_ascii=False, separators=(",", ":"))
                other.execute("UPDATE sources SET atoms_json=? WHERE id=?", (atoms, wid))
        with original_tx(conn, user_id):
            yield

    monkeypatch.setattr(store.db, "tx", renew_before_lock)
    with closing(db.connect()) as conn:
        store.recover_interrupted(conn)
        work = store.load(conn, "A", wid)
    assert fired["done"]
    assert work["status"] == "running" and work["rev"] == 1
    assert work["job_owner"] == "remote-host:4242:remote-instance"
    assert work["job_lease_until"] > time.time() + 60


def test_recover_at_full_storage_succeeds_cleans_transient_and_keeps_startup(client):
    wid = _running_work(f"{socket.gethostname()}:999999:dead-process", time.time() + 1000)
    limit = 100 * 1024**2
    with closing(db.connect()) as conn:
        conn.execute("UPDATE users SET storage_bytes=? WHERE id='A'", (limit,))
        store.recover_interrupted(conn)
        work = store.load(conn, "A", wid)
        stored = conn.execute("SELECT storage_bytes FROM users WHERE id='A'").fetchone()[0]
    assert work["status"] == "failed" and work["error"] == "interrupted" and work["rev"] == 2
    for field in ("job_owner", "job_lease_until", "job_started_at"):
        assert field not in work
    assert stored <= limit


@pytest.mark.parametrize(("handle", "exit_code", "last_error", "expected"), [
    (123, 259, 0, True),
    (123, 0, 0, False),
    (0, 0, 5, True),
    (0, 0, 87, False),
])
def test_windows_pid_alive_uses_kernel32(monkeypatch, handle, exit_code, last_error, expected):
    import ctypes

    closed = []

    class Kernel32:
        def OpenProcess(self, access, inherit, pid):
            assert access == (0x00100000 | 0x1000) and inherit is False and pid == 4242
            return handle

        def GetLastError(self):
            return last_error

        def GetExitCodeProcess(self, current, out):
            assert current == handle
            ctypes.cast(out, ctypes.POINTER(ctypes.c_ulong)).contents.value = exit_code
            return 1

        def CloseHandle(self, current):
            closed.append(current)
            return 1

    monkeypatch.setattr(store, "os", SimpleNamespace(name="nt"))
    monkeypatch.setattr(store, "_kernel32", lambda: Kernel32())
    assert store._pid_alive(4242) is expected
    assert closed == ([handle] if handle else [])


def test_escaped_image_key_is_detected_and_blocks_backup(volume, tmp_path):
    database, library = volume
    escaped = ('[{"ordinal":0,"body":"正文","\\u005fimage_key":"'
               + test_v3_ops_tools.IMAGE_KEY + '"}]')
    assert "_image_key" not in escaped
    test_v3_ops_tools.change(database, "UPDATE sources SET atoms_json=? WHERE id='pdf'", escaped)
    report = blobs.reconcile(database, library)
    assert not report["ok"]
    assert any(row["id"] == "pdf" for row in report["invalid_references"])
    with pytest.raises(backup.InvalidBackup, match="mismatch"):
        backup.backup(database, library, tmp_path / "escaped-key-backup")
