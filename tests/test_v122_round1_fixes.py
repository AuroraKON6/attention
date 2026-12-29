"""Deterministic regressions for the v1.2.2 cross-family round-one audit."""
from __future__ import annotations

import asyncio
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
from io import BytesIO
import json
import socket
import time
import zipfile
from xml.etree import ElementTree as ET

from fastapi.testclient import TestClient
import pytest

from conftest import A
from lumina import agent_auth, agent_runtime, agent_upstream, auth_server, db, entitlements
from lumina import studio_pptx, studio_render, studio_store as store
from lumina.app import create_app
from lumina.tokens import sign_hs256
from scripts import backup_restore_v3 as backup
from scripts import reconcile_library_blobs as blobs
import test_agent_auth
import test_v3_ops_tools
import test_v3_vibe_learn as vibe_tests
import test_v12_studio_jobs
import test_v122_codex_audit_fixes as audit_fixes

agent_env = pytest.fixture(name="agent_env")(test_agent_auth.env.__wrapped__)
studio_cloud = pytest.fixture(name="studio_cloud")(test_v12_studio_jobs.cloud.__wrapped__)
volume = pytest.fixture(name="volume")(test_v3_ops_tools.store.__wrapped__)
note = test_v12_studio_jobs.note


@pytest.fixture(autouse=True)
def isolated_library(tmp_path, monkeypatch):
    monkeypatch.setenv("LUMINA_LIBRARY_DIR", str(tmp_path / "library"))


def _bearer(secret, uid="A"):
    return {"Authorization": "Bearer " + sign_hs256({"sub": uid, "exp": time.time() + 600}, secret)}


def test_request_jwt_revocation_charges_after_first_background_call(tmp_path, studio_cloud, monkeypatch):
    secret = "request-only-" + "s" * 50
    monkeypatch.setenv("LUMINA_DB", str(tmp_path / "request-jwt.sqlite"))
    monkeypatch.setenv("LUMINA_JWT_SECRET", secret)
    monkeypatch.setenv("ATTENTION_AUTH_SECRET", secret)
    for name in ("ATTENTION_AUTH_CENTER_TOKEN", "ATTENTION_AGENT_UPSTREAM_TOKEN",
                 "LUMINA_AUTH_USER_ID", "LUMINA_AI_UNLIMITED"):
        monkeypatch.delenv(name, raising=False)
    live = {"user_id": "A", "plan": "pro", "plan_until": None, "ai_unlimited": True}
    checks = []

    def verify(token, secret=None):
        checks.append(token)
        return dict(live)

    monkeypatch.setattr(auth_server, "verify_bearer", verify)
    original = studio_render.job_task

    def revoke(*args, **kwargs):
        live["ai_unlimited"] = False
        return original(*args, **kwargs)

    monkeypatch.setattr(studio_render, "job_task", revoke)
    outline = {"subtitle": "复习", "slides": [
        {"id": f"p{i}", "title": f"第 {i} 页", "bullets": ["要点一", "要点二"],
         "layout": "text_image", "visual_prompt": "光学", "speaker_note": "备注"}
        for i in range(3)]}
    studio_cloud.answers[:] = [json.dumps(outline, ensure_ascii=False)]
    with TestClient(create_app()) as client:
        headers = _bearer(secret)
        doc = note(client, headers=headers)
        response = client.post("/v3/studio/jobs", headers=headers, json={
            "studio_kind": "slides", "doc_ids": [doc],
            "options": {"page_count": 3, "visual_mode": "illustrated"}})
        assert response.status_code == 202, response.text
        work = client.get("/v3/studio/works/" + response.json()["id"], headers=headers).json()
        account = client.get("/me", headers=headers).json()
    assert work["status"] == "ready" and work["actual_calls"] == 4, work
    assert len(studio_cloud.images) == 3 and account["ai_used"] > 0
    assert len(checks) >= 4


def test_first_model_resolution_is_revocable_before_chat(agent_env, monkeypatch):
    client, center = agent_env["client"], agent_env["center"]
    uid = "u_first_resolve"
    center.accounts["center-pro"] = {"user_id": uid, "plan": "pro", "plan_until": None}
    monkeypatch.setenv("ATTENTION_AGENT_UPSTREAM_TOKEN", "center-pro")
    import threading
    entered, release = threading.Event(), threading.Event()

    async def suspended(origin, token, requested=None, cancel_event=None):
        entered.set()
        await asyncio.to_thread(release.wait, 3)
        return "qwen-e2e"

    monkeypatch.setattr(agent_upstream, "resolve_model", suspended)
    headers = audit_fixes._user_headers(agent_env, uid)
    control = agent_auth.sign_control_token(uid)
    with ThreadPoolExecutor(1) as pool:
        pending = pool.submit(client.post, "/v3/agent/ask/stream", headers=headers,
                              json={"question": "首次解析期间撤权", "model": "selected-model"})
        assert entered.wait(3)
        revoked = client.post("/v3/agent/grants/revoke", headers={"Authorization": "Bearer " + control})
        assert revoked.status_code == 200
        release.set()
        response = pending.result(5)
    assert response.status_code == 409 and response.json() == {"detail": "interrupted"}
    assert not center.chat_calls and (test_agent_auth._used(agent_env["dbpath"], uid) or 0) == 0


def test_cross_tenant_atom_image_is_invalid_and_blocks_backup(volume, tmp_path):
    database, library = volume
    atoms = [{"ordinal": 0, "body": "正文", "_image_key": test_v3_ops_tools.IMAGE_KEY}]
    test_v3_ops_tools.change(database, "UPDATE sources SET atoms_json=? WHERE id='pdf'", json.dumps(atoms))
    report = blobs.reconcile(database, library)
    assert not report["ok"] and any(row["id"] == "pdf" for row in report["invalid_references"])
    with pytest.raises(backup.InvalidBackup, match="mismatch"):
        backup.backup(database, library, tmp_path / "cross-tenant-backup")


def _running_work(owner, lease):
    wid = db.new_id("stu_")
    now = db.fmt(db.now())
    work = {"schema_version": 2, "id": wid, "studio_kind": "report", "title": "租约作品",
            "mode": "local", "status": "running", "rev": 1, "source_refs": [], "source_count": 0,
            "created_at": now, "updated_at": now, "summary": "", "config_json": {},
            "outline_json": None, "content": None, "estimated_calls": 0, "actual_calls": 0,
            "error": None, "job_started_at": time.time() - 1000, "job_owner": owner,
            "job_lease_until": lease}
    with closing(db.connect()) as conn:
        user = db.ensure_user(conn, "A")
        store.insert((conn, user), work)
    return wid


def test_dead_pid_recovers_immediately_without_known_jobs(client):
    wid = _running_work(f"{socket.gethostname()}:999999:dead-process", time.time() + 1000)
    with closing(db.connect()) as conn:
        store.recover_interrupted(conn)
        work = store.load(conn, "A", wid)
    assert work["status"] == "failed" and work["error"] == "interrupted"
    assert client.delete(f"/v3/studio/artifacts/{wid}", headers=A).status_code == 204


def test_live_lease_survives_long_job_and_preserves_revision(client):
    wid = _running_work(store.INSTANCE_ID, time.time() + 1)
    store.renew_lease(wid, "A", 1)
    with closing(db.connect()) as conn:
        renewed = store.load(conn, "A", wid)
        assert renewed["rev"] == 1 and renewed["job_lease_until"] > time.time() + 60
        store.recover_interrupted(conn)
        alive = store.load(conn, "A", wid)
    assert alive["status"] == "running" and alive["rev"] == 1


def test_refund_is_pinned_to_original_billing_day(client, clock):
    with closing(db.connect()) as conn:
        db.ensure_user(conn, "A")
        billing_day = entitlements.reserve_model(conn, "A")
        assert entitlements.account(conn, "A")["ai_used"] == 1
        clock.advance(days=1)
        conn.execute("UPDATE users SET ai_day=?,ai_used=3 WHERE id='A'", (clock().date().isoformat(),))
        entitlements.refund_model(conn, "A", billing_day)
        assert entitlements.account(conn, "A")["ai_used"] == 3


def test_vibe_agent_model_is_locked_everywhere(client, monkeypatch):
    path = vibe_tests.create(client)
    monkeypatch.setenv("LUMINA_AI_MODE", "relay")
    monkeypatch.setenv("LUMINA_JWT_SECRET", "x" * 40)
    monkeypatch.setenv("ATTENTION_AGENT_UPSTREAM_URL", "https://center.invalid")
    monkeypatch.setenv("ATTENTION_AGENT_UPSTREAM_TOKEN", "token")
    seen = []

    async def resolve(origin, token, requested=None, cancel_event=None):
        assert requested == "selected-model"
        return "qwen-e2e"

    async def stream(run, origin, payload):
        seen.append(run.model)
        yield "status", {"text": "正在调用核准模型"}
        raw = ('{"t":"text","md":"**一致回答**"}\n'
               '{"t":"meta","title":"模型一致","scope":"核验","starters":[]}\n')
        yield "delta", {"text": raw}
        yield "result", {"answer": raw, "model": run.model}

    monkeypatch.setattr(agent_upstream, "resolve_model", resolve)
    monkeypatch.setattr(agent_runtime, "stream_run", stream)
    frames = vibe_tests.events(vibe_tests.ask(client, path, model="selected-model", web_search=True))
    meta, done = frames[0][1], frames[-1][1]
    persisted = vibe_tests.detail(client, path)["qas"][-1]
    assert meta["model"] == done["model"] == done["qa"]["model"] == persisted["model"] == seen[0] == "qwen-e2e"


def test_illustrated_fallback_exports_all_eight_bullets():
    work = audit_fixes._deck_work()
    work["config_json"]["visual_mode"] = "illustrated"
    payload = studio_pptx.build(work, {})
    with zipfile.ZipFile(BytesIO(payload)) as archive:
        for name in archive.namelist():
            if name.endswith((".xml", ".rels")):
                ET.fromstring(archive.read(name))
        slides = [archive.read(f"ppt/slides/slide{index}.xml").decode() for index in range(1, 8)]
    assert all(all(f"唯一要点 {i}" in slide for i in range(8)) for slide in slides)
