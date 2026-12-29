"""Mac mini central auth: OTP login/register, HS256 sessions, pro membership and relay gate."""
import base64
from datetime import datetime, timezone
import json
import os
import re
import sqlite3
import stat
import time

import httpx
import pytest
from fastapi.testclient import TestClient

from lumina import auth_server, relay, tokens

SECRET = "test-auth-secret-0123456789abcdef-0123456789abcdef"
RELAY_TOKEN = "relay-test-token-0123456789abcdef"
EXACT_402 = {"code": "membership_required",
             "detail": "AI 交互能力为会员专属，基础笔记与检索索引永久免费"}


@pytest.fixture(autouse=True)
def clean_env(monkeypatch):
    for key in list(os.environ):
        if key.startswith(("ATTENTION_", "BAILIAN_", "DASHSCOPE_", "OPENAI_")):
            monkeypatch.delenv(key)
    auth_server._reset_ip_limits()
    relay._window.clear()
    yield
    auth_server.reset_state()


@pytest.fixture
def env(tmp_path, monkeypatch):
    db_dir = tmp_path / "auth-data"
    monkeypatch.setenv("ATTENTION_AUTH_DB", str(db_dir / "auth.sqlite3"))
    monkeypatch.setenv("ATTENTION_AUTH_DEV_OTP", "1")
    monkeypatch.setenv("ATTENTION_AUTH_SEED_TEST_ACCOUNTS", "true")
    monkeypatch.setenv("ATTENTION_RELAY_TOKEN", RELAY_TOKEN)
    monkeypatch.setenv("DASHSCOPE_API_KEY", "sk-fixture-key-not-real")
    auth_server._reset_ip_limits()
    relay._window.clear()
    return db_dir


@pytest.fixture
def api(env):
    with TestClient(relay.app) as client:
        yield client


def send(api, identifier, purpose="login"):
    return api.post("/auth/send-code", json={"identifier": identifier, "purpose": purpose})


def verify(api, identifier, code, purpose="login", **extra):
    return api.post("/auth/verify", json={"identifier": identifier, "code": code, "purpose": purpose, **extra})


def login(api, identifier, purpose="login", **extra):
    res = send(api, identifier, purpose)
    assert res.status_code == 200, res.text
    body = res.json()
    assert body["ok"] is True and body["delivery"] == "local_test" and re.fullmatch(r"\d{6}", body["dev_code"])
    out = verify(api, identifier, body["dev_code"], purpose, **extra)
    assert out.status_code == 200, out.text
    return out.json()


def bearer(token):
    return {"Authorization": "Bearer " + token}


def decode_jwt(token):
    body = token.split(".")[1]
    return json.loads(base64.urlsafe_b64decode(body + "=" * (-len(body) % 4)).decode())


def assert_private(res):
    assert res.headers["cache-control"] == "private, no-store"
    assert res.headers["x-content-type-options"] == "nosniff"


def test_config_seeded_accounts_and_storage_permissions(api, env):
    res = api.get("/auth/config")
    assert res.status_code == 200
    assert_private(res)
    cfg = res.json()
    assert cfg["auth_required"] is True and cfg["channels"] == ["email", "phone"]
    assert cfg["dev_otp"] is True and cfg["smtp_configured"] is False and cfg["sms_configured"] is False
    projected = [(a["user_id"], a["email"], a["phone"], a["display_name"], a["role"], a["plan"],
                  a["plan_until"], a["is_test"]) for a in cfg["test_accounts"]]
    assert projected == [
        ("test_admin", "admin@attention.app", "13800138000", "测试管理员", "admin", "pro", None, True),
        ("test_learner_1", "learner1@attention.app", "13800138001", "林同学（测试号 1）", "user", "free", None, True),
        ("test_learner_2", "learner2@attention.app", "13800138002", "陈同学（测试号 2）", "user", "pro", None, True),
    ]
    assert send(api, "admin@attention.app", "login").status_code == 200
    db_path, secret_path = env / "auth.sqlite3", env / ".auth-secret"
    assert stat.S_IMODE(db_path.stat().st_mode) == 0o600
    assert stat.S_IMODE(secret_path.stat().st_mode) == 0o600
    secret = secret_path.read_text().strip()
    assert len(secret.encode()) >= 32 and secret not in res.text
    conn = sqlite3.connect(db_path)
    conn.row_factory = sqlite3.Row
    assert conn.execute("PRAGMA journal_mode").fetchone()[0].lower() == "wal"
    rows = conn.execute("SELECT user_id,email,phone,role,is_test,disabled,plan,plan_until "
                        "FROM auth_accounts ORDER BY user_id").fetchall()
    assert len(rows) == 3 and all(r["is_test"] == 1 and r["disabled"] == 0 for r in rows)
    auth_server._connection()
    assert conn.execute("SELECT COUNT(*) FROM auth_accounts").fetchone()[0] == 3
    conn.close()


@pytest.mark.parametrize(("user_id", "email", "phone", "name", "role", "plan"), [
    ("test_admin", "admin@attention.app", "13800138000", "测试管理员", "admin", "pro"),
    ("test_learner_1", "learner1@attention.app", "13800138001", "林同学（测试号 1）", "user", "free"),
    ("test_learner_2", "learner2@attention.app", "13800138002", "陈同学（测试号 2）", "user", "pro"),
])
def test_reserved_account_login_email_and_phone(api, user_id, email, phone, name, role, plan):
    for identifier, channel in ((email, "email"), (phone, "phone")):
        res = send(api, identifier, "login")
        assert res.status_code == 200
        body = res.json()
        assert body["channel"] == channel and body["cooldown_sec"] == 60 and body["expires_sec"] == 300
        data = verify(api, identifier, body["dev_code"], "login").json()
        expected = {"user_id": user_id, "username": None, "email": email, "phone": phone,
                    "display_name": name, "role": role, "is_test": True, "plan": plan,
                    "plan_until": None, "ai_unlimited": False}
        assert data["user"] == expected
        assert abs(data["expires_at"] - (int(time.time()) + 7 * 86400)) <= 5
        claims = decode_jwt(data["token"])
        assert claims["sub"] == user_id and claims["iss"] == "attention-auth"
        assert claims["plan"] == plan and claims["plan_until"] is None
        assert tokens.verify_hs256(data["token"], auth_server._signing_secret()) == user_id
        me = api.get("/auth/me", headers=bearer(data["token"]))
        assert me.status_code == 200 and me.json()["user"] == expected
        assert_private(me)


def test_identifier_validation_and_purpose_guards(api):
    bad_values = ("", "   ", "bad", "a@b", "@x.com", "x@", "a..b@x.com", ".a@x.com",
                  "x" * 65 + "@a.com", "12345678901", "12800138000", "1380013800",
                  "138001380001", "+1 4155550100", "138 0013 800a")
    for bad in bad_values:
        res = send(api, bad, "login")
        assert res.status_code == 400 and res.json()["code"] == "invalid_identifier", bad
        assert_private(res)
    assert verify(api, "bad", "123456", "login").status_code == 400
    assert send(api, "admin@attention.app", "bogus").json()["code"] == "invalid_purpose"
    extra = api.post("/auth/send-code", json={"identifier": "admin@attention.app", "purpose": "login", "x": 1})
    assert extra.status_code == 400
    assert send(api, "  ADMIN@Attention.APP  ", "login").status_code == 200
    normalized = send(api, "+86 138-0013-8001", "login")
    assert normalized.status_code == 200 and normalized.json()["channel"] == "phone"
    missing = send(api, "nobody@example.com", "login")
    assert missing.status_code == 404 and missing.json()["code"] == "not_registered"
    assert "尚未注册" in missing.json()["detail"]
    assert send(api, "13912345678", "login").json()["code"] == "not_registered"
    duplicate = send(api, "admin@attention.app", "register")
    assert duplicate.status_code == 409 and duplicate.json()["code"] == "already_registered"
    assert "已注册" in duplicate.json()["detail"]
    assert send(api, "13800138002", "register").status_code == 409


def test_register_email_and_phone_flow_hashed_single_use(api, env, monkeypatch):
    clock = [time.time()]
    monkeypatch.setattr(auth_server, "_now", lambda: clock[0])
    email = "New.Learner@Example.com"
    sent = send(api, email, "register")
    assert sent.status_code == 200 and sent.json()["channel"] == "email"
    code = sent.json()["dev_code"]
    conn = sqlite3.connect(env / "auth.sqlite3")
    conn.row_factory = sqlite3.Row
    row = conn.execute("SELECT * FROM auth_otps WHERE identifier=?", (email.lower(),)).fetchone()
    assert row["code_hash"] != code and len(row["code_hash"]) == 64 and len(row["salt"]) == 32
    assert all(code != str(v) for v in dict(row).values())
    assert row["consumed_at"] is None and row["attempts"] == 0
    verified = verify(api, email, code, "register", display_name="  王小明 \n  ")
    assert verified.status_code == 200, verified.text
    assert_private(verified)
    data = verified.json()
    assert re.fullmatch(r"u_[0-9a-f]{12}", data["user"]["user_id"])
    assert data["user"]["email"] == email.lower() and data["user"]["phone"] is None
    assert data["user"]["display_name"] == "王小明" and data["user"]["role"] == "user"
    assert data["user"]["is_test"] is False and data["user"]["plan"] == "free"
    assert data["user"]["plan_until"] is None
    me = api.get("/auth/me", headers=bearer(data["token"]))
    assert me.status_code == 200 and me.json()["user"] == data["user"]
    replay = verify(api, email, code, "register")
    assert replay.status_code == 400 and replay.json()["code"] == "otp_invalid"
    assert conn.execute("SELECT consumed_at FROM auth_otps WHERE id=?", (row["id"],)).fetchone()[0] is not None
    conn.close()
    clock[0] += 61
    again = login(api, email, "login")
    assert again["user"]["user_id"] == data["user"]["user_id"]
    clock[0] += 61
    sent_phone = send(api, "+86 139-1234-5678", "register")
    assert sent_phone.status_code == 200 and sent_phone.json()["channel"] == "phone"
    phone_user = verify(api, "13912345678", sent_phone.json()["dev_code"], "register").json()["user"]
    assert re.fullmatch(r"u_[0-9a-f]{12}", phone_user["user_id"])
    assert phone_user["phone"] == "13912345678" and phone_user["email"] is None
    assert phone_user["display_name"] == "学习者" and phone_user["plan"] == "free"
    clock[0] += 61
    assert login(api, "13912345678", "login")["user"]["user_id"] == phone_user["user_id"]


def test_send_cooldown_and_hourly_limit(api, monkeypatch):
    clock = [1_900_000_000.0]
    monkeypatch.setattr(auth_server, "_now", lambda: clock[0])
    identifier = "learner2@attention.app"
    assert send(api, identifier, "login").status_code == 200
    again = send(api, identifier, "login")
    assert again.status_code == 429 and again.json()["code"] == "rate_limited"
    assert 1 <= again.json()["retry_after"] <= 60
    assert again.headers["retry-after"] == str(again.json()["retry_after"])
    assert_private(again)
    clock[0] += 61
    for attempt in range(2, 11):
        res = send(api, identifier, "login")
        assert res.status_code == 200, (attempt, res.text)
        clock[0] += 61
    limited = send(api, identifier, "login")
    assert limited.status_code == 429 and limited.json()["code"] == "rate_limited"
    assert limited.json()["retry_after"] > 60
    clock[0] = 1_900_000_000.0 + 3601
    assert send(api, identifier, "login").status_code == 200


def test_code_format_attempts_lockout_and_expiry(api, env, monkeypatch):
    identifier = "13800138000"
    code = send(api, identifier, "login").json()["dev_code"]
    for bad in ("12345", "1234567", "abcdef", "", 123456):
        res = api.post("/auth/verify", json={"identifier": identifier, "code": bad, "purpose": "login"})
        assert res.status_code == 400 and res.json()["code"] == "invalid_code_format", bad
    conn = sqlite3.connect(env / "auth.sqlite3")
    assert conn.execute("SELECT attempts FROM auth_otps WHERE identifier=?", (identifier,)).fetchone()[0] == 0
    wrong = "000000" if code != "000000" else "111111"
    for attempt in range(1, 5):
        res = verify(api, identifier, wrong, "login")
        assert res.status_code == 400 and res.json()["code"] == "otp_invalid"
        assert res.json()["attempts_left"] == 5 - attempt
    fifth = verify(api, identifier, wrong, "login")
    assert fifth.status_code == 429 and fifth.json()["code"] == "too_many_attempts"
    row = conn.execute("SELECT attempts, consumed_at FROM auth_otps WHERE identifier=?", (identifier,)).fetchone()
    assert row[0] == 5 and row[1] is not None
    assert verify(api, identifier, code, "login").status_code == 400
    conn.close()
    clock = [1_900_000_000.0]
    monkeypatch.setattr(auth_server, "_now", lambda: clock[0])
    identifier2 = "13800138002"
    sent = send(api, identifier2, "login")
    assert sent.status_code == 200
    clock[0] += 301
    expired = verify(api, identifier2, sent.json()["dev_code"], "login")
    assert expired.status_code == 400 and expired.json()["code"] == "otp_invalid"


def test_logout_revocation_tampering_and_relay_access(api, env, monkeypatch):
    logged = login(api, "learner1@attention.app", "login")
    token = logged["token"]
    caps = api.get("/relay/capabilities", headers=bearer(token))
    assert caps.status_code == 200 and caps.json()["ok"] is True and caps.json()["models"]
    assert api.get("/auth/me", headers=bearer(token)).status_code == 200
    out = api.post("/auth/logout", headers=bearer(token))
    assert out.status_code == 200 and out.json() == {"ok": True}
    assert_private(out)
    assert api.get("/auth/me", headers=bearer(token)).status_code == 401
    assert api.get("/relay/capabilities", headers=bearer(token)).status_code == 401
    assert api.post("/auth/logout", headers=bearer(token)).status_code == 401
    conn = sqlite3.connect(env / "auth.sqlite3")
    jti = decode_jwt(token)["jti"]
    assert conn.execute("SELECT exp FROM auth_revoked WHERE jti=?", (jti,)).fetchone() is not None
    conn.close()
    fresh = login(api, "13800138001", "login")
    assert api.get("/relay/capabilities", headers=bearer(fresh["token"])).status_code == 200
    assert api.get("/relay/capabilities", headers=bearer(RELAY_TOKEN)).status_code == 200
    assert api.get("/relay/capabilities").status_code == 401
    assert api.get("/auth/me", headers={"Authorization": "Basic abc"}).status_code == 401
    assert api.get("/auth/me", headers={"Authorization": "Bearer"}).status_code == 401
    monkeypatch.setenv("ATTENTION_AUTH_SECRET", SECRET)
    now = int(time.time())
    forged = [
        tokens.sign_hs256({"sub": "test_admin", "iss": "attention-auth", "iat": now,
                           "exp": now + 300, "jti": "a" * 32}, "wrong-secret-" + "x" * 32),
        tokens.sign_hs256({"sub": "test_admin", "iss": "wrong", "iat": now,
                           "exp": now + 300, "jti": "b" * 32}, SECRET),
        tokens.sign_hs256({"sub": "test_admin", "iss": "attention-auth", "iat": now - 600,
                           "exp": now - 1, "jti": "c" * 32}, SECRET),
        tokens.sign_hs256({"sub": "test_admin", "iss": "attention-auth", "iat": now, "exp": now + 300}, SECRET),
        "not-a-jwt", "a.b.c",
    ]
    for bad in forged:
        assert api.get("/auth/me", headers=bearer(bad)).status_code == 401, bad
        assert api.get("/relay/capabilities", headers=bearer(bad)).status_code == 401
    valid = tokens.sign_hs256({"sub": "test_admin", "iss": "attention-auth", "iat": now,
                               "exp": now + 300, "jti": "d" * 32}, SECRET)
    assert api.get("/auth/me", headers=bearer(valid)).status_code == 200
    conn = sqlite3.connect(env / "auth.sqlite3")
    conn.execute("UPDATE auth_accounts SET disabled=1 WHERE user_id='test_admin'")
    conn.commit()
    conn.close()
    assert api.get("/auth/me", headers=bearer(valid)).status_code == 401
    assert api.get("/relay/capabilities", headers=bearer(valid)).status_code == 401
    assert api.post("/auth/redeem", headers=bearer(valid), json={"code": "ATTENTION-PRO-TEST"}).status_code == 401


def test_dev_otp_off_fails_closed_without_leaking(api, env, monkeypatch):
    monkeypatch.setenv("ATTENTION_AUTH_DEV_OTP", "0")
    cfg = api.get("/auth/config").json()
    assert cfg["dev_otp"] is False and cfg["test_accounts"] == []
    assert cfg["smtp_configured"] is False and cfg["sms_configured"] is False
    for identifier, purpose in (("admin@attention.app", "login"), ("13800138001", "login"),
                                ("brand.new@example.com", "register")):
        res = send(api, identifier, purpose)
        assert res.status_code == 503 and res.json()["code"] == "delivery_unavailable"
        assert "dev_code" not in res.json() and "dev_code" not in res.text
    conn = sqlite3.connect(env / "auth.sqlite3")
    assert conn.execute("SELECT COUNT(*) FROM auth_otps").fetchone()[0] == 0
    conn.close()
    monkeypatch.setenv("ATTENTION_AUTH_DEV_OTP", "1")
    monkeypatch.setenv("ATTENTION_AUTH_TEST_ACCOUNTS", "0")
    cfg2 = api.get("/auth/config").json()
    assert cfg2["dev_otp"] is True and cfg2["test_accounts"] == []
    res = send(api, "admin@attention.app", "login")
    assert res.status_code == 200 and len(res.json()["dev_code"]) == 6


def test_smtp_delivery_branches_mocked(api, env, monkeypatch):
    monkeypatch.setenv("ATTENTION_AUTH_DEV_OTP", "0")
    monkeypatch.setenv("ATTENTION_SMTP_HOST", "smtp.invalid")
    monkeypatch.setenv("ATTENTION_SMTP_FROM", "noreply@attention.app")
    monkeypatch.setenv("ATTENTION_SMTP_USER", "mailer")
    monkeypatch.setenv("ATTENTION_SMTP_PASSWORD", "smtp-pass-secret")
    cfg = api.get("/auth/config").json()
    assert cfg["smtp_configured"] is True and cfg["test_accounts"] == [] and cfg["dev_otp"] is False
    ssl_calls = []

    class FakeSSL:
        def __init__(self, host, port, timeout=None, context=None):
            ssl_calls.append(("connect", host, port, timeout))

        def __enter__(self):
            return self

        def __exit__(self, *exc):
            return False

        def login(self, user, password):
            ssl_calls.append(("login", user, password))

        def send_message(self, msg):
            ssl_calls.append(("send", msg["To"], msg.get_content()))

    monkeypatch.setenv("ATTENTION_SMTP_PORT", "465")
    monkeypatch.setattr(auth_server.smtplib, "SMTP_SSL", FakeSSL)
    res = send(api, "admin@attention.app", "login")
    assert res.status_code == 200
    body = res.json()
    assert body["delivery"] == "email" and "dev_code" not in body
    assert "smtp-pass-secret" not in res.text and "smtp.invalid" not in res.text
    sends = [call for call in ssl_calls if call[0] == "send"]
    assert len(sends) == 1 and sends[0][1] == "admin@attention.app" and "登录验证码" in sends[0][2]
    assert ("connect", "smtp.invalid", 465, 8.0) in ssl_calls
    assert ("login", "mailer", "smtp-pass-secret") in ssl_calls
    code = re.search(r"\b\d{6}\b", sends[0][2]).group(0)
    assert verify(api, "admin@attention.app", code, "login").status_code == 200
    monkeypatch.setenv("ATTENTION_SMTP_PORT", "587")
    monkeypatch.setenv("ATTENTION_SMTP_SECURITY", "starttls")
    tls_calls = []

    class FakeSMTP:
        def __init__(self, host, port, timeout=None):
            tls_calls.append(("connect", host, port))

        def __enter__(self):
            return self

        def __exit__(self, *exc):
            return False

        def starttls(self, context=None):
            tls_calls.append(("starttls",))

        def login(self, user, password):
            tls_calls.append(("login", user))

        def send_message(self, msg):
            tls_calls.append(("send", msg["To"], msg.get_content()))

    monkeypatch.setattr(auth_server.smtplib, "SMTP", FakeSMTP)
    res2 = send(api, "learner1@attention.app", "login")
    assert res2.status_code == 200 and res2.json()["delivery"] == "email"
    assert "dev_code" not in res2.json() and ("starttls",) in tls_calls
    code2 = re.search(r"\b\d{6}\b", [c for c in tls_calls if c[0] == "send"][0][2]).group(0)
    assert verify(api, "learner1@attention.app", code2, "login").status_code == 200

    class Failing:
        def __init__(self, *args, **kwargs):
            raise OSError("smtp down")

    monkeypatch.setattr(auth_server.smtplib, "SMTP_SSL", Failing)
    monkeypatch.setenv("ATTENTION_SMTP_PORT", "465")
    monkeypatch.setenv("ATTENTION_SMTP_SECURITY", "ssl")
    failed = send(api, "learner2@attention.app", "login")
    assert failed.status_code == 502 and failed.json()["code"] == "delivery_failed"
    assert "smtp down" not in failed.text and "smtp-pass-secret" not in failed.text
    conn = sqlite3.connect(env / "auth.sqlite3")
    assert conn.execute("SELECT COUNT(*) FROM auth_otps WHERE identifier=?",
                        ("learner2@attention.app",)).fetchone()[0] == 0
    conn.close()


def test_sms_webhook_branch_mocked(api, env, monkeypatch):
    monkeypatch.setenv("ATTENTION_AUTH_DEV_OTP", "0")
    url = "https://sms-gateway.invalid/send"
    token = "sms-token-secret-0123456789"
    monkeypatch.setenv("ATTENTION_SMS_WEBHOOK_URL", url)
    monkeypatch.setenv("ATTENTION_SMS_WEBHOOK_TOKEN", token)
    cfg = api.get("/auth/config").json()
    assert cfg["sms_configured"] is True and cfg["test_accounts"] == []
    calls = []

    def fake_post(target, **kwargs):
        calls.append((target, kwargs))
        return httpx.Response(200, json={"ok": True}, request=httpx.Request("POST", target))

    monkeypatch.setattr(auth_server.httpx, "post", fake_post)
    res = send(api, "+86 138-0013-8000", "login")
    assert res.status_code == 200
    body = res.json()
    assert body["delivery"] == "sms" and body["channel"] == "phone" and "dev_code" not in body
    assert token not in res.text and url not in res.text
    target, kwargs = calls[0]
    assert target == url and kwargs["json"] == {"channel": "sms", "phone": "13800138000",
                                                "code": kwargs["json"]["code"], "purpose": "login",
                                                "expires_in": 300}
    assert re.fullmatch(r"\d{6}", kwargs["json"]["code"])
    assert kwargs["headers"]["Authorization"] == "Bearer " + token
    assert kwargs["follow_redirects"] is False and kwargs["timeout"] <= 10
    assert verify(api, "13800138000", kwargs["json"]["code"], "login").status_code == 200

    def failing(target, **kwargs):
        return httpx.Response(500, request=httpx.Request("POST", target))

    monkeypatch.setattr(auth_server.httpx, "post", failing)
    failed = send(api, "13800138001", "login")
    assert failed.status_code == 502 and failed.json()["code"] == "delivery_failed"
    assert token not in failed.text and "sms-gateway.invalid" not in failed.text
    conn = sqlite3.connect(env / "auth.sqlite3")
    assert conn.execute("SELECT COUNT(*) FROM auth_otps WHERE identifier=?", ("13800138001",)).fetchone()[0] == 0
    conn.close()
    monkeypatch.setattr(auth_server.httpx, "post", fake_post)
    retried = send(api, "13800138001", "login")
    assert retried.status_code == 200 and retried.json()["delivery"] == "sms"


def test_free_account_402_redeem_upgrade_and_realtime_plan(api, env, monkeypatch):
    logged = login(api, "learner1@attention.app", "login")
    token = logged["token"]
    assert logged["user"]["plan"] == "free" and logged["user"]["plan_until"] is None
    assert api.get("/relay/capabilities", headers=bearer(token)).status_code == 200
    for method, path in (("post", "/relay/compatible-mode/v1/chat/completions"),
                         ("post", "/relay/compatible-mode/v1/embeddings"),
                         ("post", "/relay/api/v1/chat/completions")):
        blocked = getattr(api, method)(path, headers=bearer(token), json={"model": "any"})
        assert blocked.status_code == 402, (path, blocked.status_code, blocked.text)
        assert blocked.json() == EXACT_402
        assert_private(blocked)
    assert api.get("/relay/compatible-mode/v1/models", headers=bearer(token)).status_code == 402
    for identifier in ("admin@attention.app", "learner2@attention.app"):
        pro = login(api, identifier, "login")
        assert pro["user"]["plan"] == "pro"
        assert api.get("/relay/capabilities", headers=bearer(pro["token"])).status_code == 200
        # Route validation (422) proves the membership gate admitted this pro token.
        probe = api.post("/relay/compatible-mode/v1/chat/completions", headers=bearer(pro["token"]),
                         json={"model": "wrong"})
        assert probe.status_code == 422
    assert api.post("/auth/redeem", json={"code": "ATTENTION-PRO-TEST"}).status_code == 401
    for bad in ("NOPE", "", "   ", "ATTENTION-PRO-TEST-2"):
        res = api.post("/auth/redeem", headers=bearer(token), json={"code": bad})
        assert res.status_code == 400 and res.json()["code"] == "invalid_code", bad
    extra = api.post("/auth/redeem", headers=bearer(token), json={"code": "ATTENTION-PRO-TEST", "x": 1})
    assert extra.status_code == 400
    redeemed = api.post("/auth/redeem", headers=bearer(token), json={"code": " ATTENTION-PRO-TEST "})
    assert redeemed.status_code == 200, redeemed.text
    assert_private(redeemed)
    result = redeemed.json()
    assert result["ok"] is True and result["plan"] == "pro"
    assert result["user"]["plan"] == "pro" and result["user"]["plan_until"] == result["plan_until"]
    until = datetime.fromisoformat(result["plan_until"].replace("Z", "+00:00"))
    assert abs((until - datetime.now(timezone.utc)).total_seconds() - 365 * 86400) < 120
    me = api.get("/auth/me", headers=bearer(token)).json()
    assert me["user"]["plan"] == "pro" and me["user"]["plan_until"] == result["plan_until"]
    assert api.get("/relay/capabilities", headers=bearer(token)).status_code == 200
    probe = api.post("/relay/compatible-mode/v1/chat/completions", headers=bearer(token), json={"model": "wrong"})
    assert probe.status_code == 422

    def update_account(**fields):
        conn = sqlite3.connect(env / "auth.sqlite3")
        assignments = ", ".join(f"{key}=?" for key in fields)
        conn.execute(f"UPDATE auth_accounts SET {assignments} WHERE user_id='test_learner_1'",
                     tuple(fields.values()))
        conn.commit()
        conn.close()

    update_account(plan="free", plan_until=None)
    downgraded = api.post("/relay/compatible-mode/v1/chat/completions", headers=bearer(token), json={"model": "x"})
    assert downgraded.status_code == 402 and downgraded.json() == EXACT_402
    assert api.get("/auth/me", headers=bearer(token)).json()["user"]["plan"] == "free"
    update_account(plan="pro", plan_until="2020-01-01T00:00:00Z")
    expired = api.post("/relay/compatible-mode/v1/chat/completions", headers=bearer(token), json={"model": "x"})
    assert expired.status_code == 402
    assert api.post("/auth/redeem", headers=bearer(token), json={"code": "ATTENTION-PRO-TEST"}).status_code == 200
    update_account(disabled=1)
    assert api.get("/auth/me", headers=bearer(token)).status_code == 401
    assert api.get("/relay/capabilities", headers=bearer(token)).status_code == 401


def test_redeem_default_code_requires_dev_and_env_codes(api, monkeypatch):
    logged = login(api, "learner1@attention.app", "login")
    token = logged["token"]
    monkeypatch.setenv("ATTENTION_AUTH_DEV_OTP", "0")
    for code in ("ATTENTION-PRO-TEST", "ANY"):
        res = api.post("/auth/redeem", headers=bearer(token), json={"code": code})
        assert res.status_code == 400 and res.json()["code"] == "invalid_code"
    assert api.get("/auth/me", headers=bearer(token)).json()["user"]["plan"] == "free"
    assert api.get("/auth/config").json()["test_accounts"] == []
    monkeypatch.setenv("ATTENTION_PRO_REDEEM_CODES", " PRO-2026-A , PRO-2026-B , ")
    assert api.post("/auth/redeem", headers=bearer(token),
                    json={"code": "ATTENTION-PRO-TEST"}).status_code == 400
    upgraded = api.post("/auth/redeem", headers=bearer(token), json={"code": "PRO-2026-A"})
    assert upgraded.status_code == 200 and upgraded.json()["user"]["plan"] == "pro"
    assert api.get("/auth/me", headers=bearer(token)).json()["user"]["plan"] == "pro"


def test_signing_secret_auto_env_persistence_and_weak(api, env, monkeypatch):
    data = login(api, "admin@attention.app", "login")
    token = data["token"]
    secret_file = env / ".auth-secret"
    assert secret_file.exists() and len(secret_file.read_text().strip()) >= 32
    assert stat.S_IMODE(secret_file.stat().st_mode) == 0o600
    assert stat.S_IMODE((env / "auth.sqlite3").stat().st_mode) == 0o600
    file_secret = secret_file.read_text().strip()
    assert tokens.verify_hs256(token, file_secret) == "test_admin"
    claims = decode_jwt(token)
    assert claims["iss"] == "attention-auth" and claims["exp"] - claims["iat"] == 7 * 86400
    assert claims["plan"] == "pro" and claims["plan_until"] is None and len(claims["jti"]) == 32
    for res in (api.get("/auth/config"), api.get("/auth/me", headers=bearer(token))):
        assert file_secret not in res.text
    auth_server.reset_state()
    assert api.get("/auth/me", headers=bearer(token)).status_code == 200
    monkeypatch.setenv("ATTENTION_AUTH_SECRET", SECRET)
    monkeypatch.setenv("ATTENTION_AUTH_DB", str(env.parent / "other" / "auth.sqlite3"))
    auth_server.reset_state()
    verified = login(api, "admin@attention.app", "login")
    assert tokens.verify_hs256(verified["token"], SECRET) == "test_admin"
    assert not (env.parent / "other" / ".auth-secret").exists()
    monkeypatch.setenv("ATTENTION_AUTH_SECRET", "too-short")
    auth_server.reset_state()
    weak = send(api, "admin@attention.app", "login")
    assert weak.status_code == 503 and weak.json()["code"] == "auth_misconfigured"
    assert "too-short" not in weak.text
