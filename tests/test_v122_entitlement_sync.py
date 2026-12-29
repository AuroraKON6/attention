"""Deterministic display-only entitlement refresh, isolation and fail-closed regressions."""
from __future__ import annotations

from contextlib import closing
from types import SimpleNamespace

from fastapi.testclient import TestClient
import httpx
import pytest

from lumina import ai_access, db, entitlements, studio_render
from lumina.app import create_app
import test_v122_r2_closure as closure

studio_cloud = pytest.fixture(name="studio_cloud")(closure.studio_cloud.__wrapped__)


@pytest.fixture(autouse=True)
def isolated_library(tmp_path, monkeypatch):
    monkeypatch.setenv("LUMINA_LIBRARY_DIR", str(tmp_path / "library"))


def _local_state(uid, used=10, plan="free"):
    with closing(db.connect()) as conn:
        db.ensure_user(conn, uid)
        day = db.now().date().isoformat()
        conn.execute("UPDATE users SET plan=?,plan_until=NULL,ai_used=?,ai_day=? WHERE id=?",
                     (plan, used, day, uid))
        return day


def _local_row(uid):
    with closing(db.connect()) as conn:
        row = conn.execute("SELECT plan,plan_until,ai_used,ai_day FROM users WHERE id=?",
                           (uid,)).fetchone()
        return dict(row) if row is not None else None


def _vibe_topic(client, headers, question="光"):
    response = client.post("/v3/vibe/topics", headers=headers, json={"question": question})
    assert response.status_code == 201, response.text
    return "/v3/vibe/topics/" + response.json()["topic"]["id"]


def _assert_center_only(requests):
    assert requests
    assert all(auth == "Bearer center-jwt" for _url, auth in requests)
    assert all(closure.LOCAL_SECRET not in (auth or "") for _url, auth in requests)


def test_me_and_entitlements_refresh_upgrade_revoke_and_stay_per_user(
        tmp_path, monkeypatch, studio_cloud):
    closure._desktop_env(tmp_path, monkeypatch)
    uid = "u_display_upgrade"
    state = {"status": 200, "user": {"user_id": uid, "plan": "free", "ai_unlimited": False},
             "requests": []}
    closure._center_proxy(monkeypatch, state)
    original = studio_render.job_task

    def revoke_before_background_call(*args, **kwargs):
        state["user"].update(plan="free", plan_until=None, ai_unlimited=False)
        return original(*args, **kwargs)

    monkeypatch.setattr(studio_render, "job_task", revoke_before_background_call)
    with TestClient(create_app()) as client:
        headers = closure._bearer(uid)
        doc = closure.note(client, headers=headers)
        closure._exhaust_free_quota(uid)
        assert client.get("/me", headers=headers).json()["ai_unlimited"] is False

        state["user"].update(plan="pro", plan_until="2030-01-01T00:00:00Z", ai_unlimited=True)
        me = client.get("/me", headers=headers).json()
        rights = client.get("/v3/entitlements", headers=headers).json()
        assert me["ai_unlimited"] is True and rights["ai_unlimited"] is True
        assert me["plan"] == rights["plan"] == "pro_month"
        assert me["ai_limit"] == rights["ai_limit"] == 200
        assert entitlements.is_ai_unlimited(uid) is False, "display cache must not grant model quota"
        row = _local_row(uid)
        assert row["plan"] == "free" and row["plan_until"] is None, "display must not pollute billing plan"

        other = closure._bearer("B")
        assert client.get("/me", headers=other).json()["ai_unlimited"] is False
        assert client.get("/v3/entitlements", headers=other).json()["ai_unlimited"] is False
        assert client.get("/me", headers=headers).json()["ai_unlimited"] is True

        state["user"].update(plan="free", plan_until=None, ai_unlimited=True)
        assert client.get("/me", headers=headers).json()["ai_limit"] == 10
        studio_cloud.answers[:] = [closure._cards()]
        response = closure._flashcard_job(client, headers, doc)
        assert response.status_code == 202, response.text
        work = client.get("/v3/studio/works/" + response.json()["id"], headers=headers).json()
        assert work["status"] == "failed" and work["error"] == "ai_quota"
        assert studio_cloud.chats == [] and studio_cloud.images == []

        me = client.get("/me", headers=headers).json()
        rights = client.get("/v3/entitlements", headers=headers).json()
        assert me["ai_unlimited"] is False and rights["ai_unlimited"] is False
        assert me["plan"] == rights["plan"] == "free"
        assert me["ai_used"] == rights["ai_used"] == 10
        assert client.get("/me", headers=other).json()["ai_unlimited"] is False
    assert len(state["requests"]) >= 6
    _assert_center_only(state["requests"])


def test_pro_display_and_single_pro_call_never_persist_billing_plan(
        tmp_path, monkeypatch, studio_cloud):
    closure._desktop_env(tmp_path, monkeypatch)
    uid = "u_pro_display"
    state = {"status": 200,
             "user": {"user_id": uid, "plan": "pro", "plan_until": "2030-01-01T00:00:00Z",
                      "ai_unlimited": False},
             "requests": []}
    closure._center_proxy(monkeypatch, state)
    with TestClient(create_app()) as client:
        headers = closure._bearer(uid)
        doc = closure.note(client, headers=headers)
        day = _local_state(uid, used=10)
        me = client.get("/me", headers=headers).json()
        rights = client.get("/v3/entitlements", headers=headers).json()
        assert me["plan"] == rights["plan"] == "pro_month"
        assert me["ai_limit"] == rights["ai_limit"] == 200
        assert me["ai_used"] == rights["ai_used"] == 10
        assert me["ai_unlimited"] is False and rights["ai_unlimited"] is False
        assert _local_row(uid)["plan"] == "free"
        assert _local_row(uid)["plan_until"] is None
        assert entitlements.is_ai_unlimited(uid) is False
        with closing(db.connect()) as conn:
            assert entitlements.benefits(entitlements.account(conn, uid), db.now())["ai_limit"] == 10

        studio_cloud.answers[:] = [closure._cards()]
        response = closure._flashcard_job(client, headers, doc)
        assert response.status_code == 202, response.text
        work = client.get("/v3/studio/works/" + response.json()["id"], headers=headers).json()
        assert work["status"] == "ready" and len(studio_cloud.chats) == 1, work
        row = _local_row(uid)
        assert row["plan"] == "free" and row["plan_until"] is None
        assert row["ai_used"] == 11 and row["ai_day"] == day
        assert ai_access.central_plan(uid) is None
        with closing(db.connect()) as conn:
            assert entitlements.benefits(entitlements.account(conn, uid), db.now())["ai_limit"] == 10
    _assert_center_only(state["requests"])


def test_free_exhausted_unlimited_upgrade_and_revoke_create_and_draft(
        tmp_path, monkeypatch, studio_cloud):
    closure._desktop_env(tmp_path, monkeypatch)
    uid = "u_free_matrix"
    state = {"status": 200,
             "user": {"user_id": uid, "plan": "free", "ai_unlimited": False}, "requests": []}
    closure._center_proxy(monkeypatch, state)
    with TestClient(create_app()) as client:
        headers = closure._bearer(uid)
        doc = closure.note(client, headers=headers)
        _local_state(uid, used=10)
        draft = closure._flashcard_job(client, headers, doc, "draft")
        assert draft.status_code == 201
        draft_id = draft.json()["id"]
        me = client.get("/me", headers=headers).json()
        rights = client.get("/v3/entitlements", headers=headers).json()
        assert me["plan"] == "free" and rights["plan"] == "free"
        assert me["ai_limit"] == rights["ai_limit"] == 10 and me["ai_used"] == 10
        assert me["ai_unlimited"] is False and rights["ai_unlimited"] is False
        assert closure._flashcard_job(client, headers, doc).status_code == 429
        assert client.post(f"/v3/studio/works/{draft_id}/render", headers=headers,
                           json={"base_rev": 1}).status_code == 429
        assert studio_cloud.chats == []

        state["user"].update(plan="free", plan_until=None, ai_unlimited=True)
        me = client.get("/me", headers=headers).json()
        rights = client.get("/v3/entitlements", headers=headers).json()
        assert me["ai_unlimited"] is True and rights["ai_unlimited"] is True
        assert me["plan"] == rights["plan"] == "free" and me["ai_limit"] == 10
        assert me["ai_used"] == rights["ai_used"] == 10
        studio_cloud.answers[:] = [closure._cards(), closure._cards()]
        created = closure._flashcard_job(client, headers, doc)
        assert created.status_code == 202, created.text
        w1 = client.get("/v3/studio/works/" + created.json()["id"], headers=headers).json()
        assert w1["status"] == "ready", w1
        rendered = client.post(f"/v3/studio/works/{draft_id}/render", headers=headers,
                               json={"base_rev": 1})
        assert rendered.status_code == 202, rendered.text
        w2 = client.get(f"/v3/studio/works/{draft_id}", headers=headers).json()
        assert w2["status"] == "ready", w2
        assert len(studio_cloud.chats) == 2
        assert _local_row(uid)["ai_used"] == 10

        state["user"]["ai_unlimited"] = False
        me = client.get("/me", headers=headers).json()
        rights = client.get("/v3/entitlements", headers=headers).json()
        assert me["ai_unlimited"] is False and rights["ai_unlimited"] is False
        assert me["ai_limit"] == rights["ai_limit"] == 10 and me["ai_used"] == 10
        fresh_draft = closure._flashcard_job(client, headers, doc, "draft")
        assert fresh_draft.status_code == 201
        assert closure._flashcard_job(client, headers, doc).status_code == 429
        assert client.post(f"/v3/studio/works/{fresh_draft.json()['id']}/render", headers=headers,
                           json={"base_rev": 1}).status_code == 429
        assert len(studio_cloud.chats) == 2 and _local_row(uid)["ai_used"] == 10
    _assert_center_only(state["requests"])


def test_pro_downgrade_before_click_blocks_studio_search_and_vibe(
        tmp_path, monkeypatch, studio_cloud):
    closure._desktop_env(tmp_path, monkeypatch)
    uid = "u_pro_downgrade_before"
    state = {"status": 200,
             "user": {"user_id": uid, "plan": "pro", "plan_until": "2030-01-01T00:00:00Z",
                      "ai_unlimited": False},
             "requests": []}
    closure._center_proxy(monkeypatch, state)
    with TestClient(create_app()) as client:
        headers = closure._bearer(uid)
        doc = closure.note(client, headers=headers)
        _local_state(uid, used=10)
        me = client.get("/me", headers=headers).json()
        assert me["plan"] == "pro_month" and me["ai_limit"] == 200 and me["ai_used"] == 10
        draft = closure._flashcard_job(client, headers, doc, "draft")
        assert draft.status_code == 201
        draft_id = draft.json()["id"]
        topic = _vibe_topic(client, headers)
        state["user"].update(plan="free", plan_until=None, ai_unlimited=False)
        studio_cloud.answers[:] = []

        create = closure._flashcard_job(client, headers, doc)
        assert create.status_code == 429 and create.json()["detail"] == "ai_quota", create.text
        render = client.post(f"/v3/studio/works/{draft_id}/render", headers=headers,
                             json={"base_rev": 1})
        assert render.status_code == 429 and render.json()["detail"] == "ai_quota", render.text
        detail = client.get(f"/v3/studio/works/{draft_id}", headers=headers).json()
        assert detail["status"] == "draft" and detail["rev"] == 1
        search = client.post("/v3/search/ask", headers=headers, json={"query": "光"})
        assert search.status_code == 429 and search.json()["detail"] == "ai_quota", search.text
        vibe = client.post(topic + "/ask", headers=headers, json={"question": "光"})
        assert vibe.status_code == 429 and vibe.json()["detail"] == "ai_quota", vibe.text
        assert studio_cloud.chats == [] and studio_cloud.images == []
        assert _local_row(uid)["ai_used"] == 10
    _assert_center_only(state["requests"])


def test_pro_downgrade_after_prepaid_refunds_before_upstream(
        tmp_path, monkeypatch, studio_cloud):
    closure._desktop_env(tmp_path, monkeypatch)
    uid = "u_pro_downgrade_after"
    state = {"status": 200,
             "user": {"user_id": uid, "plan": "pro", "plan_until": "2030-01-01T00:00:00Z",
                      "ai_unlimited": False},
             "requests": []}
    closure._center_proxy(monkeypatch, state)
    original = studio_render.job_task

    def downgrade_before_run(*args, **kwargs):
        state["user"].update(plan="free", plan_until=None, ai_unlimited=False)
        return original(*args, **kwargs)

    monkeypatch.setattr(studio_render, "job_task", downgrade_before_run)
    with TestClient(create_app()) as client:
        headers = closure._bearer(uid)
        doc = closure.note(client, headers=headers)
        _local_state(uid, used=10)
        me = client.get("/me", headers=headers).json()
        assert me["plan"] == "pro_month" and me["ai_limit"] == 200
        studio_cloud.answers[:] = [closure._cards()]
        response = closure._flashcard_job(client, headers, doc)
        assert response.status_code == 202, response.text
        work = client.get("/v3/studio/works/" + response.json()["id"], headers=headers).json()
        assert work["status"] == "failed" and work["error"] == "ai_quota", work
        assert work["actual_calls"] == 0
        assert studio_cloud.chats == [] and studio_cloud.images == []
        assert _local_row(uid)["ai_used"] == 10, "unused prepaid must be refunded to 10/10"
        me = client.get("/me", headers=headers).json()
        assert me["plan"] == "free" and me["ai_limit"] == 10 and me["ai_used"] == 10
        assert me["ai_unlimited"] is False
    _assert_center_only(state["requests"])


@pytest.mark.parametrize("mode", ["http401", "http403", "disabled"])
def test_pro_center_denial_fails_closed_for_display_and_all_entries(
        tmp_path, monkeypatch, studio_cloud, mode):
    closure._desktop_env(tmp_path, monkeypatch)
    uid = "u_pro_denied_" + mode
    state = {"status": 200,
             "user": {"user_id": uid, "plan": "pro", "plan_until": "2030-01-01T00:00:00Z",
                      "ai_unlimited": False},
             "requests": []}
    closure._center_proxy(monkeypatch, state)
    with TestClient(create_app()) as client:
        headers = closure._bearer(uid)
        doc = closure.note(client, headers=headers)
        _local_state(uid, used=10)
        me = client.get("/me", headers=headers).json()
        assert me["plan"] == "pro_month" and me["ai_limit"] == 200
        draft = closure._flashcard_job(client, headers, doc, "draft")
        assert draft.status_code == 201
        draft_id = draft.json()["id"]
        topic = _vibe_topic(client, headers)
        if mode == "http401":
            state["status"] = 401
        elif mode == "http403":
            state["status"] = 403
        else:
            state["user"]["disabled"] = True
        state["requests"].clear()
        studio_cloud.answers[:] = [closure._cards()]

        for path in ("/me", "/v3/entitlements"):
            response = client.get(path, headers=headers)
            assert response.status_code == 200, response.text
            data = response.json()
            assert data["plan"] == "free" and data["plan_until"] is None
            assert data["ai_limit"] == 0 and data["ai_unlimited"] is False
            assert data["ai_unavailable"] is True
            assert data["ai_used"] == 10
            assert data["features"]["deep_model"] is False
            assert data["features"]["multiple_sources"] is False
        assert ai_access.display_snapshot(uid) is None

        create = closure._flashcard_job(client, headers, doc)
        assert create.status_code == 401 and create.json()["detail"] == "unauthorized"
        render = client.post(f"/v3/studio/works/{draft_id}/render", headers=headers,
                             json={"base_rev": 1})
        assert render.status_code == 401 and render.json()["detail"] == "unauthorized"
        detail = client.get(f"/v3/studio/works/{draft_id}", headers=headers).json()
        assert detail["status"] == "draft" and detail["rev"] == 1
        search = client.post("/v3/search/ask", headers=headers, json={"query": "光"})
        assert search.status_code == 401 and search.json()["detail"] == "unauthorized"
        vibe = client.post(topic + "/ask", headers=headers, json={"question": "光"})
        assert vibe.status_code == 401 and vibe.json()["detail"] == "unauthorized"
        assert studio_cloud.chats == [] and studio_cloud.images == []
        row = _local_row(uid)
        assert row["ai_used"] == 10 and row["plan"] == "free" and row["plan_until"] is None
    _assert_center_only(state["requests"])


def test_pro_display_snapshot_cleared_after_denial_and_recovers(
        tmp_path, monkeypatch, studio_cloud):
    closure._desktop_env(tmp_path, monkeypatch)
    uid = "u_display_recover"
    state = {"status": 200,
             "user": {"user_id": uid, "plan": "pro", "plan_until": "2030-01-01T00:00:00Z",
                      "ai_unlimited": False}, "requests": []}
    closure._center_proxy(monkeypatch, state)
    with TestClient(create_app()) as client:
        headers = closure._bearer(uid)
        assert client.get("/me", headers=headers).json()["ai_limit"] == 200
        state["status"] = 401
        denied = client.get("/me", headers=headers).json()
        assert denied["ai_limit"] == 0
        assert denied["ai_unavailable"] is True
        assert ai_access.display_snapshot(uid) is None
        state["status"] = 200
        state["user"].update(plan="free", plan_until=None, ai_unlimited=True)
        recovered = client.get("/v3/entitlements", headers=headers).json()
        assert recovered["plan"] == "free" and recovered["ai_limit"] == 10
        assert recovered["ai_unlimited"] is True and recovered["ai_unavailable"] is False
    _assert_center_only(state["requests"])


@pytest.mark.parametrize("missing", ["url", "token"])
def test_display_refresh_without_complete_center_config_makes_no_request(
        tmp_path, monkeypatch, missing):
    closure._desktop_env(tmp_path, monkeypatch)
    if missing == "url":
        monkeypatch.delenv("ATTENTION_AUTH_CENTER_URL")
    else:
        monkeypatch.delenv("ATTENTION_AUTH_CENTER_TOKEN")
    monkeypatch.setenv("LUMINA_AUTH_USER_ID", "A")
    monkeypatch.setenv("LUMINA_AI_UNLIMITED", "1")
    calls = []

    def forbidden_client(**_kwargs):
        calls.append(True)
        raise AssertionError("incomplete centre configuration must not create a client")

    monkeypatch.setattr(ai_access, "httpx", SimpleNamespace(HTTPError=httpx.HTTPError, Client=forbidden_client))
    with TestClient(create_app()) as client:
        me = client.get("/me", headers=closure._bearer("A"))
        rights = client.get("/v3/entitlements", headers=closure._bearer("A"))
        assert me.status_code == rights.status_code == 200
        assert me.json()["ai_unlimited"] is True and rights.json()["ai_unlimited"] is True
    assert calls == []


def test_non_center_cloud_entries_make_no_center_request(tmp_path, monkeypatch, studio_cloud):
    monkeypatch.setenv("LUMINA_DB", str(tmp_path / "local-cloud.sqlite"))
    monkeypatch.setenv("LUMINA_JWT_SECRET", closure.LOCAL_SECRET)
    for name in ("ATTENTION_AUTH_CENTER_URL", "ATTENTION_AUTH_CENTER_TOKEN", "ATTENTION_AUTH_DB",
                 "ATTENTION_AUTH_SECRET", "ATTENTION_AGENT_UPSTREAM_URL",
                 "ATTENTION_AGENT_UPSTREAM_TOKEN", "LUMINA_AUTH_USER_ID", "LUMINA_AI_UNLIMITED"):
        monkeypatch.delenv(name, raising=False)
    calls = []

    def forbidden_client(**_kwargs):
        calls.append(True)
        raise AssertionError("non-centre mode must not create a centre client")

    monkeypatch.setattr(ai_access, "httpx", SimpleNamespace(HTTPError=httpx.HTTPError, Client=forbidden_client))
    with TestClient(create_app()) as client:
        headers = closure._bearer("A")
        doc = closure.note(client, headers=headers)
        studio_cloud.answers[:] = [closure._cards(), "光从空气进入水中会改变方向。[1]"]
        response = closure._flashcard_job(client, headers, doc)
        assert response.status_code == 202, response.text
        work = client.get("/v3/studio/works/" + response.json()["id"], headers=headers).json()
        assert work["status"] == "ready" and len(studio_cloud.chats) == 1
        search = client.post("/v3/search/ask", headers=headers, json={"query": "光"})
        assert search.status_code == 200 and search.json()["mode"] == "model", search.text
        assert _local_row("A")["ai_used"] == 2
    assert calls == []
