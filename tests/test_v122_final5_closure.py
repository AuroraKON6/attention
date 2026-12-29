"""Final five Codex/Cursor closures: live non-AI plan gates, sticky rejection, strict dates and async loop."""
from __future__ import annotations

import asyncio
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
import json
import threading
import time
from types import SimpleNamespace

from fastapi.testclient import TestClient
import httpx
import pytest

from lumina import agent_auth, ai_access, db
from lumina.app import create_app
import test_v122_r2_closure as closure

studio_cloud = pytest.fixture(name="studio_cloud")(closure.studio_cloud.__wrapped__)


@pytest.fixture(autouse=True)
def isolated_library(tmp_path, monkeypatch):
    monkeypatch.setenv("LUMINA_LIBRARY_DIR", str(tmp_path / "library"))


def _set_user(uid, *, used=0, storage=0, plan="free", until=None):
    with closing(db.connect()) as conn:
        db.init_db(conn)
        db.ensure_user(conn, uid)
        conn.execute("UPDATE users SET plan=?,plan_until=?,ai_used=?,ai_day=?,storage_bytes=? WHERE id=?",
                     (plan, until, used, db.now().date().isoformat(), storage, uid))


def _seed_sources(uid, *ids):
    with closing(db.connect()) as conn:
        db.init_db(conn)
        db.ensure_user(conn, uid)
        atoms = json.dumps([dict(ordinal=0, body="资料正文", concept_key="资料", requires=[],
                                 start_sec=None, end_sec=None, cues=[])])
        for sid in ids:
            conn.execute("INSERT INTO sources(id,kind,title,origin,atoms_json,owner_id)"
                         " VALUES (?,?,?,'provided',?,?)", (sid, "article", "资料", atoms, uid))
            conn.execute("INSERT INTO nodes(id,user_id,source_id,ordinal,concept_key,body,"
                         "next_review_at,review_enabled,reader_json,reader_rev)"
                         " VALUES (?,?,?,?,?,?,?,0,'{}',0)",
                         (sid + "n", uid, sid, 0, "资料", "资料正文", db.fmt(db.now())))


def _local_user(uid):
    with closing(db.connect()) as conn:
        return dict(conn.execute("SELECT plan,plan_until,storage_bytes,ai_used FROM users WHERE id=?",
                                 (uid,)).fetchone())


def _center(monkeypatch, state):
    def handler(request):
        state["requests"].append((str(request.url), request.headers.get("authorization")))
        delay = state.get("delay", 0.0)
        if delay:
            if state.get("started") is not None:
                state["started"].set()
            time.sleep(delay)
        if str(request.url) != "https://center.invalid/auth/me":
            return httpx.Response(404, json={"detail": "not_found"})
        if state["status"] != 200:
            return httpx.Response(state["status"], json={"detail": state.get("detail", "unauthorized")})
        return httpx.Response(200, json={"user": dict(state["user"])})

    real_client = httpx.Client

    def fake_client(**kwargs):
        kwargs.pop("transport", None)
        return real_client(transport=httpx.MockTransport(handler), **kwargs)

    monkeypatch.setattr(ai_access, "httpx",
                        SimpleNamespace(HTTPError=httpx.HTTPError, Client=fake_client))


def test_live_pro_storage_and_multi_source_allow_then_downgrade_and_deny(
        tmp_path, monkeypatch):
    closure._desktop_env(tmp_path, monkeypatch)
    uid = "u_live_plan_gates"
    state = {"status": 200,
             "user": {"user_id": uid, "plan": "pro", "plan_until": "2030-01-01T00:00:00Z",
                      "ai_unlimited": False},
             "requests": []}
    _center(monkeypatch, state)
    with TestClient(create_app()) as client:
        _seed_sources(uid, "s1", "s2")
        _set_user(uid, storage=100 * 1024**2, plan="free", until=None)
        headers = closure._bearer(uid)
        created = client.post("/v3/documents", headers=headers,
                              json={"kind": "note", "title": "超限笔记", "markdown": "x"})
        assert created.status_code == 201, created.text
        assert _local_user(uid)["storage_bytes"] > 100 * 1024**2
        assert _local_user(uid)["plan"] == "free" and _local_user(uid)["plan_until"] is None
        settings = client.patch("/v3/study/settings", headers=headers,
                                json={"base_rev": 0, "source_ids": ["s1", "s2"]})
        assert settings.status_code == 200, settings.text
        assert settings.json()["settings"]["source_ids"] == ["s1", "s2"]

        state["user"].update(plan="free", plan_until=None)
        blocked = client.post("/v3/documents", headers=headers,
                              json={"kind": "note", "title": "降级笔记", "markdown": "y"})
        assert blocked.status_code == 429 and blocked.json()["detail"] == "storage_quota"
        multi = client.patch("/v3/study/settings", headers=headers,
                             json={"base_rev": 1, "source_ids": ["s1", "s2"]})
        assert multi.status_code == 403 and multi.json()["detail"] == "multiple_sources"

        state["status"] = 401
        denied_doc = client.post("/v3/documents", headers=headers,
                                 json={"kind": "note", "title": "禁号笔记", "markdown": "z"})
        assert denied_doc.status_code == 401 and denied_doc.json()["detail"] == "unauthorized"
        denied_multi = client.patch("/v3/study/settings", headers=headers,
                                    json={"base_rev": 1, "source_ids": ["s1", "s2"]})
        assert denied_multi.status_code == 401 and denied_multi.json()["detail"] == "unauthorized"
        assert _local_user(uid)["plan"] == "free" and _local_user(uid)["plan_until"] is None
    assert state["requests"] and all(auth == "Bearer center-jwt" for _u, auth in state["requests"])


def test_sticky_rejection_survives_503_and_only_200_recovers(
        tmp_path, monkeypatch, studio_cloud):
    closure._desktop_env(tmp_path, monkeypatch)
    uid = "u_sticky_denied"
    state = {"status": 200,
             "user": {"user_id": uid, "plan": "pro", "plan_until": "2030-01-01T00:00:00Z",
                      "ai_unlimited": False},
             "requests": []}
    _center(monkeypatch, state)
    with TestClient(create_app()) as client:
        _seed_sources(uid, "s1", "s2")
        _set_user(uid, plan="pro_month", until=db.fmt(db.now().replace(year=2030)))
        headers = closure._bearer(uid)
        doc = closure.note(client, headers=headers)
        topic = client.post("/v3/vibe/topics", headers=headers, json={"question": "光"})
        assert topic.status_code == 201
        topic_path = "/v3/vibe/topics/" + topic.json()["topic"]["id"]
        studio_cloud.answers[:] = ["光从空气进入水中会改变方向。[1]"]
        studio_cloud.chats.clear()

        state["status"] = 401
        me = client.get("/me", headers=headers)
        assert me.status_code == 200
        assert me.json()["plan"] == "free" and me.json()["ai_limit"] == 0
        assert me.json()["ai_unavailable"] is True and me.json()["ai_unlimited"] is False
        rights = client.get("/v3/entitlements", headers=headers).json()
        assert rights["ai_limit"] == 0 and rights["ai_unavailable"] is True

        state["status"] = 503
        for path in ("/me", "/v3/entitlements"):
            data = client.get(path, headers=headers).json()
            assert data["plan"] == "free" and data["ai_limit"] == 0
            assert data["ai_unavailable"] is True and data["ai_unlimited"] is False
        assert ai_access.is_rejected(uid) is True
        search = client.post("/v3/search/ask", headers=headers, json={"query": "光"})
        assert search.status_code == 401 and search.json()["detail"] == "unauthorized"
        vibe = client.post(topic_path + "/ask", headers=headers, json={"question": "光"})
        assert vibe.status_code == 401
        job = client.post("/v3/studio/jobs", headers=headers,
                          json={"studio_kind": "flashcards", "doc_ids": [doc],
                                "options": {"count": "less"}})
        assert job.status_code == 401 and job.json()["detail"] == "unauthorized"
        storage = client.post("/v3/documents", headers=headers,
                              json={"kind": "note", "title": "拒绝写入", "markdown": "x"})
        assert storage.status_code == 401 and storage.json()["detail"] == "unauthorized"
        settings = client.patch("/v3/study/settings", headers=headers,
                                json={"base_rev": 0, "source_ids": ["s1", "s2"]})
        assert settings.status_code == 401 and settings.json()["detail"] == "unauthorized"
        assert studio_cloud.chats == []
        assert _local_user(uid)["plan"] == "pro_month", "legacy DB plan is never used or rewritten"

        async def blocked_live_gate():
            async def upstream_503(origin, token):
                return 502, None
            original = agent_auth.live_me
            agent_auth.live_me = upstream_503
            try:
                return await agent_auth.live_gate("https://center.invalid", "t", uid)
            finally:
                agent_auth.live_me = original

        assert asyncio.run(blocked_live_gate()) == (401, False, None)

        state["status"] = 200
        state["user"].update(plan="free", plan_until=None, ai_unlimited=False)
        recovered = client.get("/me", headers=headers).json()
        assert recovered["plan"] == "free" and recovered["ai_limit"] == 10
        assert recovered["ai_unavailable"] is False and ai_access.is_rejected(uid) is False
        search = client.post("/v3/search/ask", headers=headers, json={"query": "光"})
        assert search.status_code == 200 and search.json()["mode"] == "model"
        assert len(studio_cloud.chats) == 1
    assert all(auth == "Bearer center-jwt" for _u, auth in state["requests"])
    assert all(closure.LOCAL_SECRET not in (auth or "") for _u, auth in state["requests"])


@pytest.mark.parametrize("until", [
    "not-a-date", "2099-99-99", "2020-01-01T00:00:00Z",
    "9999-12-31T23:59:59+00:99", "0001-01-01T00:00:00+01:00",
])
def test_invalid_or_expired_plan_until_blocks_the_eleventh_call(
        tmp_path, monkeypatch, studio_cloud, until):
    closure._desktop_env(tmp_path, monkeypatch)
    uid = "u_bad_until_" + until.replace("-", "_")[:10]
    state = {"status": 200,
             "user": {"user_id": uid, "plan": "pro", "plan_until": until,
                      "ai_unlimited": False}, "requests": []}
    _center(monkeypatch, state)
    assert ai_access.normalise_until(until) is None
    with TestClient(create_app()) as client:
        _set_user(uid, used=10)
        headers = closure._bearer(uid)
        doc = closure.note(client, headers=headers)
        me_response = client.get("/me", headers=headers)
        assert me_response.status_code == 200, me_response.text
        me = me_response.json()
        assert me["plan"] == "free" and me["ai_limit"] == 10 and me["ai_used"] == 10
        rights_response = client.get("/v3/entitlements", headers=headers)
        assert rights_response.status_code == 200, rights_response.text
        rights = rights_response.json()
        assert rights["plan"] == "free" and rights["ai_limit"] == 10
        studio_cloud.answers[:] = [closure._cards()]
        response = closure._flashcard_job(client, headers, doc)
        assert response.status_code == 429 and response.json()["detail"] == "ai_quota"
        assert studio_cloud.chats == [] and _local_user(uid)["ai_used"] == 10


def test_vibe_centre_check_does_not_block_event_loop(tmp_path, monkeypatch, studio_cloud):
    closure._desktop_env(tmp_path, monkeypatch)
    uid = "u_async_vibe"
    state = {"status": 200, "user": {"user_id": uid, "plan": "free", "ai_unlimited": False},
             "delay": 0.0, "started": threading.Event(), "requests": []}
    _center(monkeypatch, state)
    with TestClient(create_app()) as client:
        _set_user(uid, used=0)
        headers = closure._bearer(uid)
        topic = client.post("/v3/vibe/topics", headers=headers, json={"question": "光"})
        assert topic.status_code == 201, topic.text
        topic_path = "/v3/vibe/topics/" + topic.json()["topic"]["id"]
        studio_cloud.answers[:] = ["光从空气进入水中会改变方向。[1]"]
        state["delay"] = 0.3
        state["started"].clear()
        with ThreadPoolExecutor(2) as pool:
            pending = pool.submit(client.post, topic_path + "/ask", headers=headers,
                                  json={"question": "光"})
            assert state["started"].wait(2)
            begin = time.perf_counter()
            health = client.get("/health")
            elapsed = time.perf_counter() - begin
            vibe = pending.result(5)
        assert health.status_code == 200 and elapsed < 0.1, (elapsed, health.text)
        assert vibe.status_code == 200, vibe.text
