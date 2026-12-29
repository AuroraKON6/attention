"""Wave 1B V14-27/V14-28 season membership, BYOK, cancellation and 168h activation."""

from contextlib import closing
from datetime import datetime, timedelta, timezone
import json
import os

import pytest
from fastapi.testclient import TestClient

from lumina import auth_accounts, auth_season, auth_server, db, evidence, outbound, relay
from lumina.app import create_app


@pytest.fixture(autouse=True)
def clean_env(monkeypatch):
    for key in list(os.environ):
        if key.startswith(("ATTENTION_", "BAILIAN_", "DASHSCOPE_", "OPENAI_")):
            monkeypatch.delenv(key)
    for key in ("LUMINA_AI_UNLIMITED", "LUMINA_AUTH_USER_ID", "LUMINA_JWT_SECRET", "LUMINA_DB", "LUMINA_DATABASE_URL"):
        monkeypatch.delenv(key, raising=False)
    auth_server.reset_state()
    auth_server._reset_ip_limits()
    relay._window.clear()
    outbound.clear()
    yield
    auth_server.reset_state()
    outbound.clear()


@pytest.fixture
def auth_env(tmp_path, monkeypatch):
    monkeypatch.setenv("ATTENTION_AUTH_DB", str(tmp_path / "auth" / "auth.sqlite3"))
    monkeypatch.setenv("ATTENTION_AUTH_SEED_TEST_ACCOUNTS", "false")
    auth_server.reset_state()
    auth_server._reset_ip_limits()
    relay._window.clear()
    return tmp_path


def _bearer(token):
    return {"Authorization": "Bearer " + token}


def _account(uid, plan="free", plan_until=None, first_paid_at=None):
    conn = auth_server._connection()
    with auth_server._tx() as tx:
        tx.execute("INSERT INTO auth_accounts(user_id,email,display_name,role,is_test,disabled,created_at,"
                   "plan,plan_until,first_paid_at) VALUES (?,?,?,?,0,0,?,?,?,?)",
                   (uid, uid + "@test.invalid", uid, "user", "2026-01-01T00:00:00Z", plan, plan_until, first_paid_at))
    row = conn.execute("SELECT * FROM auth_accounts WHERE user_id=?", (uid,)).fetchone()
    token, _ = auth_accounts._issue_token(row, auth_server._signing_secret())
    return token


def _row(uid):
    return auth_server._connection().execute("SELECT * FROM auth_accounts WHERE user_id=?", (uid,)).fetchone()


def test_season_redeem_absolute_ninety_days_repeat_keeps_deadline_and_expired_rejects(auth_env, monkeypatch):
    monkeypatch.setenv("ATTENTION_SEASON_REDEEM_CODES", "SEASON-A,SEASON-B")
    fixed = [datetime(2026, 1, 10, 9, 0, 0, tzinfo=timezone.utc)]
    monkeypatch.setattr(auth_season, "_now", lambda: fixed[0])
    token = _account("u_season")
    with TestClient(relay.app) as api:
        assert api.post("/auth/season/redeem", json={"code": "SEASON-A", "season_id": "s1"}).status_code == 401
        for bad in ({"code": "NOPE", "season_id": "s1"}, {"code": "SEASON-A"},
                    {"code": "SEASON-A", "season_id": "s1", "extra": 1},
                    {"code": "SEASON-A", "season_id": "bad id"}):
            assert api.post("/auth/season/redeem", headers=_bearer(token), json=bad).status_code == 400
        first = api.post("/auth/season/redeem", headers=_bearer(token),
                         json={"code": "SEASON-A", "season_id": "s1"})
        assert first.status_code == 200, first.text
        body = first.json()
        first_until = "2026-04-10T09:00:00Z"
        assert body["ok"] is True and body["repeated"] is False
        assert body["user"]["plan"] == "pro" and body["plan_until"] == first_until
        assert body["first_paid_at"] == "2026-01-10T09:00:00Z"
        row = _row("u_season")
        assert row["plan"] == "pro" and row["plan_until"] == first_until
        assert row["first_paid_at"] == "2026-01-10T09:00:00Z"
        assert len(json.loads(row["season_redemptions"])) == 1

        fixed[0] += timedelta(days=10)
        repeat = api.post("/auth/season/redeem", headers=_bearer(token),
                          json={"code": "SEASON-A", "season_id": "s1"})
        assert repeat.status_code == 200 and repeat.json()["repeated"] is True
        assert repeat.json()["plan_until"] == first_until  # never now + 90 stacking
        assert repeat.json()["first_paid_at"] == "2026-01-10T09:00:00Z"
        assert _row("u_season")["plan_until"] == first_until
        assert len(json.loads(_row("u_season")["season_redemptions"])) == 1

        fixed[0] = datetime(2026, 4, 10, 9, 0, 1, tzinfo=timezone.utc)
        expired = api.post("/auth/season/redeem", headers=_bearer(token),
                           json={"code": "SEASON-A", "season_id": "s1"})
        assert expired.status_code == 410 and expired.json()["code"] == "season_expired"
        assert _row("u_season")["plan_until"] == first_until


def test_permanent_pro_is_never_downgraded_and_byok_only_unlocks_own_key(auth_env, monkeypatch):
    monkeypatch.setenv("ATTENTION_SEASON_REDEEM_CODES", "SEASON-A")
    monkeypatch.setenv("ATTENTION_BYOK_REDEEM_CODES", "BYOK-A")
    fixed = [datetime(2026, 1, 10, 9, 0, 0, tzinfo=timezone.utc)]
    monkeypatch.setattr(auth_season, "_now", lambda: fixed[0])
    pro = _account("u_perm", plan="pro", plan_until=None)
    free = _account("u_byok")
    with TestClient(relay.app) as api:
        redeemed = api.post("/auth/season/redeem", headers=_bearer(pro), json={"code": "SEASON-A", "season_id": "sq"})
        assert redeemed.status_code == 200 and redeemed.json()["user"]["plan"] == "pro"
        assert redeemed.json()["user"]["plan_until"] is None and redeemed.json()["plan_until"] is None
        assert redeemed.json()["first_paid_at"] is None
        assert _row("u_perm")["plan_until"] is None and _row("u_perm")["first_paid_at"] is None
        cancelled = api.post("/auth/season/cancel", headers=_bearer(pro), json={"reason": "exam_finished"})
        assert cancelled.status_code == 200 and cancelled.json()["user"]["plan"] == "pro"
        assert cancelled.json()["cancelled_until"] is None and cancelled.json()["feedback_recorded"] is True
        assert _row("u_perm")["plan"] == "pro" and _row("u_perm")["season_cancel_reason"] == "exam_finished"

        assert api.post("/auth/byok/redeem", json={"code": "BYOK-A"}).status_code == 401
        for bad in ({"code": "NOPE"}, {"code": "BYOK-A", "x": 1}, {"code": 1}):
            assert api.post("/auth/byok/redeem", headers=_bearer(free), json=bad).status_code == 400
        unlocked = api.post("/auth/byok/redeem", headers=_bearer(free), json={"code": "BYOK-A"})
        assert unlocked.status_code == 200 and unlocked.json()["byok_unlocked"] is True
        assert unlocked.json()["byok_unlocked_at"] == "2026-01-10T09:00:00Z"
        assert unlocked.json()["user"]["plan"] == "free" and unlocked.json()["user"]["plan_until"] is None
        repeat = api.post("/auth/byok/redeem", headers=_bearer(free), json={"code": " BYOK-A "})
        assert repeat.status_code == 200 and repeat.json()["byok_unlocked_at"] == "2026-01-10T09:00:00Z"
        row = _row("u_byok")
        assert row["plan"] == "free" and row["plan_until"] is None and row["first_paid_at"] is None
        assert row["byok_unlocked_at"] == "2026-01-10T09:00:00Z"


def test_season_cancel_records_only_whitelisted_reason_and_never_blocks(auth_env, monkeypatch):
    monkeypatch.setenv("ATTENTION_SEASON_REDEEM_CODES", "SEASON-A")
    fixed = [datetime(2026, 1, 10, 9, 0, 0, tzinfo=timezone.utc)]
    monkeypatch.setattr(auth_season, "_now", lambda: fixed[0])
    one = _account("u_cancel1")
    two = _account("u_cancel2")
    with TestClient(relay.app) as api:
        for uid, token in (("u_cancel1", one), ("u_cancel2", two)):
            res = api.post("/auth/season/redeem", headers=_bearer(token), json={"code": "SEASON-A", "season_id": "s"})
            assert res.status_code == 200
        bad_reason = api.post("/auth/season/cancel", headers=_bearer(one), json={"reason": "free text 正文"})
        assert bad_reason.status_code == 200 and bad_reason.json()["feedback_recorded"] is False
        assert bad_reason.json()["user"]["plan"] == "free" and bad_reason.json()["cancelled_until"] is None
        assert _row("u_cancel1")["plan"] == "free" and _row("u_cancel1")["plan_until"] is None
        assert _row("u_cancel1")["season_cancel_reason"] is None
        good = api.post("/auth/season/cancel", headers=_bearer(two), json={"reason": "too_expensive"})
        assert good.status_code == 200 and good.json()["feedback_recorded"] is True
        row = _row("u_cancel2")
        assert row["plan"] == "free" and row["plan_until"] is None
        assert row["season_cancel_reason"] == "too_expensive" and row["season_cancelled_at"] == "2026-01-10T09:00:00Z"
        missing = api.post("/auth/season/cancel", headers=_bearer(two), json={})
        assert missing.status_code == 200 and missing.json()["user"]["plan"] == "free"


def test_legacy_annual_redeem_keeps_365_days_records_first_paid_and_preserves_permanent(auth_env, monkeypatch):
    monkeypatch.setenv("ATTENTION_PRO_REDEEM_CODES", "ANNUAL-A")
    free = _account("u_annual")
    permanent = _account("u_perm2", plan="pro", plan_until=None)
    with TestClient(relay.app) as api:
        res = api.post("/auth/redeem", headers=_bearer(free), json={"code": "ANNUAL-A"})
        assert res.status_code == 200, res.text
        body = res.json()
        until = datetime.fromisoformat(body["plan_until"].replace("Z", "+00:00"))
        assert abs((until - datetime.now(timezone.utc)).total_seconds() - 365 * 86400) < 120
        assert body["user"]["plan"] == "pro" and body["user"]["plan_until"] == body["plan_until"]
        first_paid = body["first_paid_at"]
        assert first_paid and abs((datetime.fromisoformat(first_paid.replace("Z", "+00:00"))
                                   - datetime.now(timezone.utc)).total_seconds()) < 120
        assert _row("u_annual")["first_paid_at"] == first_paid
        again = api.post("/auth/redeem", headers=_bearer(free), json={"code": "ANNUAL-A"})
        assert again.status_code == 200 and again.json()["first_paid_at"] == first_paid
        assert _row("u_annual")["first_paid_at"] == first_paid  # written once
        perm = api.post("/auth/redeem", headers=_bearer(permanent), json={"code": "ANNUAL-A"})
        assert perm.status_code == 200
        assert perm.json()["user"]["plan"] == "pro" and perm.json()["user"]["plan_until"] is None
        assert perm.json()["first_paid_at"] is None and _row("u_perm2")["first_paid_at"] is None


def test_activation_window_own_material_count_unknown_reporting_and_readonly_mirror(auth_env, monkeypatch):
    monkeypatch.setenv("ATTENTION_SEASON_REDEEM_CODES", "SEASON-A")
    monkeypatch.setenv("LUMINA_DB", str(auth_env / "learning.sqlite3"))
    fixed = [datetime(2026, 1, 10, 9, 0, 0, tzinfo=timezone.utc)]
    monkeypatch.setattr(auth_season, "_now", lambda: fixed[0])
    token = _account("u_act")
    permanent = _account("u_oldperm", plan="pro", plan_until=None)
    headers, old_headers = _bearer(token), _bearer(permanent)
    with TestClient(create_app()) as client, TestClient(relay.app) as auth_api:
        before = client.get("/v3/activation", headers=headers)
        assert before.status_code == 200, before.text
        assert before.json() == {"activated": False, "eligible": False, "first_paid_at": "unknown",
                                 "own_material_answer_count": 0, "reporting_enabled": False,
                                 "unknown": True, "window_end": None}
        redeemed = auth_api.post("/auth/season/redeem", headers=headers, json={"code": "SEASON-A", "season_id": "act"})
        assert redeemed.status_code == 200 and redeemed.json()["first_paid_at"] == "2026-01-10T09:00:00Z"
        with closing(db.connect()) as conn:
            settings = json.loads(conn.execute("SELECT settings_json FROM users WHERE id='u_act'").fetchone()["settings_json"])
            assert settings["first_paid_at"] == "2026-01-10T09:00:00Z"
            user = db.ensure_user(conn, "u_act")
            db.ensure_user(conn, "u_oldperm")
            db.ensure_user(conn, "B")
            for ordinal, nid in enumerate(("n_ok1", "n_ok2", "n_assisted", "n_null", "n_old", "n_empty",
                                           "n_shared", "n_foreign", "n_out")):
                sid = "src_shared" if nid == "n_shared" else "src_foreign" if nid == "n_foreign" else "src_own"
                if not conn.execute("SELECT 1 FROM sources WHERE id=?", (sid,)).fetchone():
                    owner = None if nid == "n_shared" else "B" if nid == "n_foreign" else "u_act"
                    conn.execute("INSERT INTO sources(id,kind,title,origin,atoms_json,owner_id) VALUES(?,?,?,?,?,?)",
                                 (sid, "article", sid, "provided", "[]", owner))
                conn.execute("INSERT INTO nodes(id,user_id,source_id,ordinal,concept_key,body,next_review_at)"
                             " VALUES(?,?,?,?,?,?,?)",
                             (nid, "u_act", sid, ordinal, nid, "body", db.fmt(fixed[0].replace(tzinfo=None))))
            start = fixed[0]
            base = dict(raw_rating=3, sched_rating=3, hint_used=False, item_rev="rev")
            cases = [
                ("l_ok1", "n_ok1", start + timedelta(hours=1), dict(assisted=False, objective_pass=True), True),
                ("l_ok2", "n_ok2", start + timedelta(hours=2), dict(assisted=False, objective_pass=False), True),
                ("l_assisted", "n_assisted", start + timedelta(hours=3), dict(assisted=True, objective_pass=True), False),
                ("l_null", "n_null", start + timedelta(hours=4), dict(assisted=False, objective_pass=None), False),
                ("l_old", "n_old", start - timedelta(seconds=1), dict(assisted=False, objective_pass=True), False),
                ("l_empty", "n_empty", start + timedelta(hours=5), None, False),
                ("l_shared", "n_shared", start + timedelta(hours=6), dict(assisted=False, objective_pass=True), False),
                ("l_foreign", "n_foreign", start + timedelta(hours=7), dict(assisted=False, objective_pass=True), False),
                ("l_out", "n_out", start + timedelta(hours=169), dict(assisted=False, objective_pass=True), False),
            ]
            for log_id, nid, when, flags, _counts in cases:
                raw = "{}" if flags is None else evidence.build(
                    "spot_check", attempt_id="att_" + log_id, request_sha256="0" * 64,
                    objective_pass=flags["objective_pass"], **{**base, "assisted": flags["assisted"]})
                conn.execute("INSERT INTO review_logs(id,user_id,node_id,mode,rating,reviewed_at,evidence_json)"
                             " VALUES(?,?,?,?,?,?,?)",
                             (log_id, "u_act", nid, "note", 3, db.fmt(when.replace(tzinfo=None)), raw))
            assert user["id"] == "u_act"

        early = client.get("/v3/activation", headers=headers).json()
        assert early["eligible"] is False and early["activated"] is False
        assert early["first_paid_at"] == "2026-01-10T09:00:00Z"
        assert early["window_end"] == "2026-01-17T09:00:00Z"
        assert early["own_material_answer_count"] == 2 and early["unknown"] is False
        assert early["reporting_enabled"] is False
        fixed[0] = datetime(2026, 1, 17, 9, 0, 0, tzinfo=timezone.utc)
        boundary = client.get("/v3/activation", headers=headers).json()
        assert boundary["eligible"] is True and boundary["activated"] is True
        assert boundary["own_material_answer_count"] == 2 and boundary["window_end"] == "2026-01-17T09:00:00Z"
        fixed[0] += timedelta(seconds=1)
        assert client.get("/v3/activation", headers=headers).json()["activated"] is True

        reported = client.post("/v3/activation/reporting", headers=headers, json={"enabled": True})
        assert reported.status_code == 200 and reported.json() == {"reporting_enabled": True}
        assert client.get("/v3/activation", headers=headers).json()["reporting_enabled"] is True
        assert client.post("/v3/activation/reporting", headers=headers, json={"enabled": 1}).status_code == 422
        declined = client.post("/v3/activation/reporting", headers=headers, json={"enabled": False})
        assert declined.status_code == 200 and declined.json()["reporting_enabled"] is False
        still = client.get("/v3/activation", headers=headers).json()
        assert still["activated"] is True and still["own_material_answer_count"] == 2 and still["reporting_enabled"] is False

        settings = client.get("/v3/study/settings", headers=headers).json()
        assert settings["settings"]["first_paid_at"] == "2026-01-10T09:00:00Z"
        rev = settings["rev"]
        assert client.patch("/v3/study/settings", headers=headers,
                            json={"base_rev": rev, "first_paid_at": "2020-01-01T00:00:00Z"}).status_code == 422
        assert client.patch("/v3/study/settings", headers=headers,
                            json={"base_rev": rev, "activation_reporting": True}).status_code == 422
        changed = client.patch("/v3/study/settings", headers=headers, json={"base_rev": rev, "minutes": 30})
        assert changed.status_code == 200 and changed.json()["settings"]["first_paid_at"] == "2026-01-10T09:00:00Z"
        with closing(db.connect()) as conn:
            stored = json.loads(conn.execute("SELECT settings_json FROM users WHERE id='u_act'").fetchone()["settings_json"])
            assert stored["first_paid_at"] == "2026-01-10T09:00:00Z"

        old = client.get("/v3/activation", headers=old_headers).json()
        assert old["unknown"] is True and old["first_paid_at"] == "unknown"
        assert old["eligible"] is False and old["activated"] is False and old["own_material_answer_count"] == 0


def test_canceled_season_cannot_be_redeemed_again_and_account_stays_free(auth_env, monkeypatch):
    monkeypatch.setenv("ATTENTION_SEASON_REDEEM_CODES", "SEASON-A")
    fixed = [datetime(2026, 1, 10, 9, 0, 0, tzinfo=timezone.utc)]
    monkeypatch.setattr(auth_season, "_now", lambda: fixed[0])
    token = _account("u_cancel_redeem")
    with TestClient(relay.app) as api:
        first = api.post("/auth/season/redeem", headers=_bearer(token),
                         json={"code": "SEASON-A", "season_id": "s1"})
        assert first.status_code == 200 and first.json()["user"]["plan"] == "pro"
        cancelled = api.post("/auth/season/cancel", headers=_bearer(token), json={"reason": "too_expensive"})
        assert cancelled.status_code == 200 and cancelled.json()["user"]["plan"] == "free"
        again = api.post("/auth/season/redeem", headers=_bearer(token),
                         json={"code": "SEASON-A", "season_id": "s1"})
        assert again.status_code == 409 and again.json()["code"] == "season_canceled"
        row = _row("u_cancel_redeem")
        assert row["plan"] == "free" and row["plan_until"] is None
        fresh_season = api.post("/auth/season/redeem", headers=_bearer(token),
                                json={"code": "SEASON-A", "season_id": "s2"})
        assert fresh_season.status_code == 200 and fresh_season.json()["user"]["plan"] == "pro"


def test_activation_falls_back_to_synced_mirror_without_auth_db(tmp_path, monkeypatch):
    monkeypatch.setenv("LUMINA_DB", str(tmp_path / "learning.sqlite3"))
    fixed = datetime(2026, 1, 10, 9, 0, 0, tzinfo=timezone.utc)
    monkeypatch.setattr(auth_season, "_now", lambda: fixed)
    with TestClient(create_app()) as client:
        with closing(db.connect()) as conn:
            db.ensure_user(conn, "A")
            with db.tx(conn, "A"):
                row = conn.execute("SELECT settings_json FROM users WHERE id='A'").fetchone()
                settings = json.loads(row["settings_json"])
                settings["first_paid_at"] = "2026-01-10T09:00:00Z"
                conn.execute("UPDATE users SET settings_json=?,settings_rev=settings_rev+1 WHERE id='A'",
                             (json.dumps(settings, ensure_ascii=False),))
        res = client.get("/v3/activation", headers={"X-User-Id": "A"})
    assert res.status_code == 200, res.text
    body = res.json()
    assert body["first_paid_at"] == "2026-01-10T09:00:00Z" and body["unknown"] is False
    assert body["eligible"] is False and body["activated"] is False
    assert body["window_end"] == "2026-01-17T09:00:00Z"


def test_logout_clears_outbound_ring_and_migration_adds_only_auth_columns(auth_env, monkeypatch):
    token = _account("u_ring")
    sent = outbound.build_outbound(purpose="studio", target="local", texts=["x"])
    outbound.record("u_ring", sent, "local")
    assert len(outbound.history("u_ring")) == 1
    with TestClient(relay.app) as api:
        logged = api.post("/auth/logout", headers=_bearer(token))
        assert logged.status_code == 200 and logged.json() == {"ok": True}
    assert outbound.history("u_ring") == []

    auth_server.reset_state()
    import sqlite3
    path = auth_env / "old-auth.sqlite3"
    with closing(sqlite3.connect(path)) as conn:
        conn.executescript(auth_server.SCHEMA)
        conn.execute("INSERT INTO auth_accounts(user_id,email,display_name,role,is_test,disabled,created_at,"
                     "plan,plan_until) VALUES ('u_old','old@test.invalid','旧账号','user',0,0,"
                     "'2026-01-01T00:00:00Z','free',NULL)")
        conn.commit()
    monkeypatch.setenv("ATTENTION_AUTH_DB", str(path))
    auth_server.reset_state()
    conn = auth_server._connection()
    columns = {row[1] for row in conn.execute("PRAGMA table_info(auth_accounts)")}
    assert {"byok_unlocked_at", "first_paid_at", "season_cancel_reason", "season_cancelled_at",
            "season_redemptions"} <= columns
    row = conn.execute("SELECT * FROM auth_accounts WHERE user_id='u_old'").fetchone()
    assert row["plan"] == "free" and row["first_paid_at"] is None and row["byok_unlocked_at"] is None
    assert row["season_redemptions"] == "[]"
