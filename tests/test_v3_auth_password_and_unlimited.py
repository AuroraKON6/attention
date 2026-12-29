"""Invited password login, session versioning, unlimited-AI gates and local env trust."""
import base64
from contextlib import closing
import json
import os
import re
import sqlite3
import stat
import time

from fastapi.testclient import TestClient
import pytest

from lumina import auth_accounts_cli, auth_passwords, auth_server, db, entitlements, relay, tokens
from lumina.app import create_app as create_local_app

SECRET = "test-auth-secret-0123456789abcdef-0123456789abcdef"
RELAY_TOKEN = "relay-test-token-0123456789abcdef"
EXACT_402 = {"code": "membership_required",
             "detail": "AI 交互能力为会员专属，基础笔记与检索索引永久免费"}


@pytest.fixture(autouse=True)
def clean_env(monkeypatch):
    for key in list(os.environ):
        if key.startswith(("ATTENTION_", "BAILIAN_", "DASHSCOPE_", "OPENAI_")):
            monkeypatch.delenv(key)
    monkeypatch.delenv("LUMINA_AI_UNLIMITED", raising=False)
    monkeypatch.delenv("LUMINA_AUTH_USER_ID", raising=False)
    auth_server._reset_ip_limits()
    relay._window.clear()
    yield
    auth_server.reset_state()


@pytest.fixture
def env(tmp_path, monkeypatch):
    path = tmp_path / "auth-data" / "auth.sqlite3"
    monkeypatch.setenv("ATTENTION_AUTH_DB", str(path))
    monkeypatch.setenv("ATTENTION_AUTH_DEV_OTP", "1")
    monkeypatch.setenv("ATTENTION_AUTH_SEED_TEST_ACCOUNTS", "true")
    monkeypatch.setenv("ATTENTION_RELAY_TOKEN", RELAY_TOKEN)
    monkeypatch.setenv("DASHSCOPE_API_KEY", "sk-fixture-key-not-real")
    auth_server._reset_ip_limits()
    relay._window.clear()
    return path


@pytest.fixture
def api(env):
    with TestClient(relay.app) as client:
        yield client


def bearer(token):
    return {"Authorization": "Bearer " + token}


def decode_jwt(token):
    body = token.split(".")[1]
    return json.loads(base64.urlsafe_b64decode(body + "=" * (-len(body) % 4)).decode())


def login_password(api, identifier, password, headers=None):
    return api.post("/auth/password-login", headers=headers, json={"identifier": identifier, "password": password})


def cli(db_path, *args, capsys):
    code = auth_accounts_cli.main(["--db", str(db_path), *map(str, args)])
    out = capsys.readouterr()
    return code, out.out + out.err


def create_via_cli(db_path, capsys, username="beta1", password="StrongPass-123", *extra):
    code, out = cli(db_path, "create", "--username", username, "--display-name", username,
                    "--password", password, *extra, capsys=capsys)
    assert code == 0, out
    return out


def password_login_ok(api, identifier="beta1", password="StrongPass-123"):
    res = login_password(api, identifier, password)
    assert res.status_code == 200, res.text
    return res.json()


def test_password_hash_format_fallback_and_limits(monkeypatch):
    encoded = auth_passwords.hash_password("correct horse")
    assert re.fullmatch(r"scrypt\$16384\$8\$1\$[A-Za-z0-9+/=]+\$[A-Za-z0-9+/=]+", encoded)
    assert auth_passwords.verify_password("correct horse", encoded)
    assert not auth_passwords.verify_password("wrong", encoded)
    assert not auth_passwords.verify_password("", encoded)
    assert not auth_passwords.verify_password("x" * 257, encoded)
    with pytest.raises(ValueError):
        auth_passwords.hash_password("")
    with pytest.raises(ValueError):
        auth_passwords.hash_password("x" * 257)

    def no_scrypt(*args, **kwargs):
        raise AttributeError("scrypt unavailable")
    monkeypatch.setattr(auth_passwords.hashlib, "scrypt", no_scrypt)
    fallback = auth_passwords.hash_password("fallback-pass")
    assert fallback.startswith("pbkdf2_sha256$600000$")
    assert auth_passwords.verify_password("fallback-pass", fallback)
    assert not auth_passwords.verify_password("nope", fallback)


def test_cli_create_list_password_login_and_no_hash_leak(env, capsys, api):
    path = env
    code, out = cli(path, "create", "--username", "betaone", "--display-name", "内测同学",
                    "--email", "beta1@example.com", "--phone", "13800138010", "--role", "user",
                    "--plan", "free", "--ai-unlimited", "--generate-password", capsys=capsys)
    assert code == 0, out
    password = next(line.split("password:", 1)[1].strip() for line in out.splitlines() if line.startswith("password:"))
    assert len(password) == 16 and re.fullmatch(r"[A-HJ-NP-Za-km-z2-9]{16}", password)
    assert "scrypt$" not in out
    if os.name != "nt":
        assert stat.S_IMODE(path.stat().st_mode) == 0o600
    with closing(sqlite3.connect(path)) as conn:
        row = conn.execute("SELECT password_hash FROM auth_accounts WHERE lower(username)='betaone'").fetchone()
        assert row[0].startswith("scrypt$16384$8$1$") and password not in row[0]

    code, listed = cli(path, "list", "--json", capsys=capsys)
    assert code == 0, listed
    rows = json.loads(listed)
    assert len(rows) == 1
    assert set(rows[0]) == {"username", "display_name", "role", "plan", "ai_unlimited", "disabled", "has_password", "is_test"}
    assert rows[0]["username"] == "betaone" and rows[0]["ai_unlimited"] is True and rows[0]["has_password"] is True
    assert "scrypt" not in listed and "password_hash" not in listed

    for identifier in ("betaone", "BETAONE", "beta1@example.com", "BETA1@EXAMPLE.COM", "+86 138-0013-8010"):
        res = login_password(api, identifier, password)
        assert res.status_code == 200, (identifier, res.text)
        assert res.headers["cache-control"] == "private, no-store" and res.headers["x-content-type-options"] == "nosniff"
        body = res.json()
        assert body["ok"] is True and body["token"]
        user = body["user"]
        assert user["username"] == "betaone" and user["ai_unlimited"] is True
        assert "password_hash" not in user
        assert decode_jwt(body["token"])["tv"] == 1
        me = api.get("/auth/me", headers=bearer(body["token"]))
        assert me.status_code == 200 and me.json()["user"] == user

    # Duplicate usernames are rejected by the lower(username) unique index/check.
    duplicate = cli(path, "create", "--username", "betaone", "--display-name", "dup",
                    "--password", "AnotherPass-123", capsys=capsys)
    assert duplicate[0] == 1 and "already exists" in duplicate[1]


def test_password_login_errors_disabled_and_rate_limit(env, capsys, api):
    create_via_cli(env, capsys, "ratelimit", "RightPass-123")
    for identifier in ("ratelimit", "nobody", "learner1@attention.app"):
        wrong = login_password(api, identifier, "WrongPass-123")
        assert wrong.status_code == 401, (identifier, wrong.text)
        assert wrong.json()["code"] == "invalid_credentials" and wrong.json()["detail"] == "账号或密码错误"
    # Four prior failures: next wrong still 401, then the pair is locked at >=5.
    for _ in range(4):
        res = login_password(api, "ratelimit", "WrongPass-123")
        assert res.status_code == 401
    blocked = login_password(api, "ratelimit", "RightPass-123")
    assert blocked.status_code == 429 and blocked.json()["code"] == "rate_limited"
    assert int(blocked.headers["retry-after"]) >= 1 and blocked.json()["retry_after"] >= 1

    # No proxy-header bypass: the same test-client host remains locked for this pair.
    assert login_password(api, "ratelimit", "RightPass-123",
                          headers={"X-Forwarded-For": "203.0.113.1"}).status_code == 429

    code, out = cli(env, "create", "--username", "second", "--display-name", "Second",
                    "--password", "SecondPass-123", capsys=capsys)
    assert code == 0, out
    for _ in range(4):
        assert login_password(api, "second", "bad").status_code == 401
    assert login_password(api, "second", "SecondPass-123").status_code == 200
    for _ in range(3):
        assert login_password(api, "second", "bad").status_code == 401

    # Disabled account: wrong password remains 401, correct password returns 403.
    code, out = cli(env, "disable", "--identifier", "second", capsys=capsys)
    assert code == 0, out
    wrong_disabled = login_password(api, "second", "bad")
    assert wrong_disabled.status_code == 401
    right_disabled = login_password(api, "second", "SecondPass-123")
    assert right_disabled.status_code == 403
    assert right_disabled.json()["code"] == "account_disabled" and "账号已停用" in right_disabled.json()["detail"]
    assert cli(env, "enable", "--identifier", "second", capsys=capsys)[0] == 0
    assert login_password(api, "second", "SecondPass-123").status_code == 200


def test_login_ip_limit_window_and_clock(env, capsys, api, monkeypatch):
    now = 1000.0
    monkeypatch.setattr(auth_server, "_now", lambda: now)
    assert api.get("/auth/config").status_code == 200
    with closing(sqlite3.connect(env)) as conn:
        for index in range(20):
            conn.execute("INSERT INTO auth_login_attempts (ip, identifier, attempted_at) VALUES (?,?,?)",
                         ("testclient", f"user{index}", now - 1))
        conn.commit()
    assert login_password(api, "anything", "pass").status_code == 429
    now = 1000.0 + 601
    assert login_password(api, "anything", "pass").status_code == 401


def test_set_password_bumps_token_version_and_legacy_tv(env, capsys, api, monkeypatch):
    create_via_cli(env, capsys, "rotator", "FirstPass-123")
    old = password_login_ok(api, "rotator", "FirstPass-123")
    old_token = old["token"]
    assert api.get("/auth/me", headers=bearer(old_token)).status_code == 200

    secret = auth_server._signing_secret
    legacy_now = int(time.time())
    legacy = tokens.sign_hs256({"sub": old["user"]["user_id"], "iss": auth_server.ISSUER, "iat": legacy_now,
                                "exp": legacy_now + 300, "jti": "e" * 32}, secret())
    assert api.get("/auth/me", headers=bearer(legacy)).status_code == 200

    code, out = cli(env, "set-password", "--identifier", "rotator", "--password", "SecondPass-123", capsys=capsys)
    assert code == 0 and "token_version=2" in out, out
    assert api.get("/auth/me", headers=bearer(old_token)).status_code == 401
    assert api.get("/relay/capabilities", headers=bearer(old_token)).status_code == 401
    assert api.get("/auth/me", headers=bearer(legacy)).status_code == 401
    assert login_password(api, "rotator", "FirstPass-123").status_code == 401
    new = password_login_ok(api, "rotator", "SecondPass-123")
    assert decode_jwt(new["token"])["tv"] == 2
    assert api.get("/auth/me", headers=bearer(new["token"])).status_code == 200
    assert api.post("/auth/logout", headers=bearer(new["token"])).status_code == 200
    assert api.get("/auth/me", headers=bearer(new["token"])).status_code == 401


def test_invite_and_otp_switches_and_seed_purge(tmp_path, monkeypatch, capsys):
    path = tmp_path / "invite" / "auth.sqlite3"
    monkeypatch.setenv("ATTENTION_AUTH_DB", str(path))
    monkeypatch.setenv("ATTENTION_AUTH_DEV_OTP", "1")
    monkeypatch.setenv("ATTENTION_AUTH_ALLOW_SELF_REGISTER", "false")
    monkeypatch.setenv("ATTENTION_AUTH_SEED_TEST_ACCOUNTS", "false")
    create_via_cli(path, capsys, "worker", "WorkerPass-123", "--email", "worker@example.com")
    with TestClient(relay.app) as api:
        cfg = api.get("/auth/config").json()
        assert cfg["password_login_enabled"] is True and cfg["allow_self_register"] is False
        assert cfg["otp_login_enabled"] is True and cfg["test_accounts"] == []
        for res in (api.post("/auth/send-code", json={"identifier": "new@example.com", "purpose": "register"}),
                    api.post("/auth/register", json={"identifier": "new@example.com"})):
            assert res.status_code == 403 and res.json()["code"] == "registration_closed"
        assert "受邀内测" in res.json()["detail"]
        assert api.post("/auth/send-code", json={"identifier": "worker@example.com", "purpose": "login"}).status_code == 200
        assert api.post("/auth/verify", json={"identifier": "worker@example.com", "code": "123456",
                                              "purpose": "register"}).json()["code"] == "registration_closed"
    with closing(sqlite3.connect(path)) as conn:
        assert conn.execute("SELECT COUNT(*) FROM auth_accounts WHERE is_test=1").fetchone()[0] == 0
    auth_server.reset_state()

    # OTP login disabled closes all OTP endpoints while password login stays enabled.
    monkeypatch.setenv("ATTENTION_AUTH_OTP_LOGIN", "false")
    monkeypatch.setenv("ATTENTION_AUTH_ALLOW_SELF_REGISTER", "true")
    monkeypatch.setenv("ATTENTION_AUTH_SEED_TEST_ACCOUNTS", "true")
    with TestClient(relay.app) as api:
        cfg = api.get("/auth/config").json()
        assert cfg["otp_login_enabled"] is False and cfg["allow_self_register"] is False
        for path_name, body in (("/auth/send-code", {"identifier": "admin@attention.app", "purpose": "login"}),
                                ("/auth/login", {"identifier": "admin@attention.app", "code": "123456"}),
                                ("/auth/register", {"identifier": "new@example.com"})):
            res = api.post(path_name, json=body)
            assert res.status_code == 403 and res.json()["code"] == "otp_disabled", (path_name, res.text)
        assert api.post("/auth/send-code", json={"identifier": "admin@attention.app",
                                                 "purpose": "register"}).json()["code"] == "otp_disabled"
    # Default seed creates the three local test accounts and purge removes only is_test rows.
    auth_server.reset_state()
    monkeypatch.delenv("ATTENTION_AUTH_OTP_LOGIN")
    monkeypatch.setenv("ATTENTION_AUTH_SEED_TEST_ACCOUNTS", "false")
    no_seed = tmp_path / "noseed" / "auth.sqlite3"
    monkeypatch.setenv("ATTENTION_AUTH_DB", str(no_seed))
    with TestClient(relay.app) as api:
        assert api.get("/auth/config").json()["test_accounts"] == []
    with closing(sqlite3.connect(no_seed)) as conn:
        assert conn.execute("SELECT COUNT(*) FROM auth_accounts").fetchone()[0] == 0
    auth_server.reset_state()
    monkeypatch.setenv("ATTENTION_AUTH_SEED_TEST_ACCOUNTS", "true")
    seeded = tmp_path / "seeded" / "auth.sqlite3"
    monkeypatch.setenv("ATTENTION_AUTH_DB", str(seeded))
    with TestClient(relay.app) as api:
        cfg = api.get("/auth/config").json()
        assert [a["user_id"] for a in cfg["test_accounts"]] == ["test_admin", "test_learner_1", "test_learner_2"]
        assert all(a["ai_unlimited"] is False for a in cfg["test_accounts"])
    create_via_cli(seeded, capsys, "keepme", "KeepPass-123")
    code, out = cli(seeded, "purge-seeded-tests", capsys=capsys)
    assert code == 0 and "deleted 3" in out, out
    code, listed = cli(seeded, "list", "--json", capsys=capsys)
    assert code == 0 and [row["username"] for row in json.loads(listed)] == ["keepme"]
    assert json.loads(listed)[0]["is_test"] is False
    # Unset ATTENTION_AUTH_SEED_TEST_ACCOUNTS defaults to no seeded test accounts.
    auth_server.reset_state()
    monkeypatch.delenv("ATTENTION_AUTH_SEED_TEST_ACCOUNTS", raising=False)
    default_db = tmp_path / "default-unset" / "auth.sqlite3"
    monkeypatch.setenv("ATTENTION_AUTH_DB", str(default_db))
    with TestClient(relay.app) as api:
        assert api.get("/auth/config").json()["test_accounts"] == []
    with closing(sqlite3.connect(default_db)) as conn:
        assert conn.execute("SELECT COUNT(*) FROM auth_accounts").fetchone()[0] == 0


def test_unlimited_relay_gate_rate_and_toggle(env, capsys, api, monkeypatch):
    create_via_cli(env, capsys, "freeuser", "FreePass-123")
    create_via_cli(env, capsys, "vip", "VipPass-123", "--ai-unlimited")
    free_token = password_login_ok(api, "freeuser", "FreePass-123")["token"]
    vip = password_login_ok(api, "vip", "VipPass-123")
    vip_token = vip["token"]
    assert vip["user"]["ai_unlimited"] is True
    assert api.get("/relay/capabilities", headers=bearer(vip_token)).status_code == 200
    probe = api.post("/relay/compatible-mode/v1/chat/completions", headers=bearer(vip_token), json={"model": "wrong"})
    assert probe.status_code == 422
    blocked = api.post("/relay/compatible-mode/v1/chat/completions", headers=bearer(free_token), json={"model": "wrong"})
    assert blocked.status_code == 402 and blocked.json() == EXACT_402
    # test_learner_1 remains an ordinary free teacher account (402).
    assert api.post("/auth/send-code", json={"identifier": "learner1@attention.app", "purpose": "login"}).status_code == 200

    monkeypatch.setattr(relay, "RATE", 1)
    monkeypatch.setattr(relay, "CONCURRENT", 1)
    relay._window.clear()
    for expected in (200, 429, 429):
        response = api.get("/relay/capabilities", headers=bearer(vip_token))
        assert response.status_code == expected
        if expected == 429:
            assert response.json() == {"detail": "rate_limited"} and response.headers["retry-after"] == "60"
    server = {"Authorization": "Bearer " + RELAY_TOKEN}
    assert api.get("/relay/capabilities", headers=server).status_code == 200
    assert api.get("/relay/capabilities", headers=server).status_code == 429

    # Runtime toggle off immediately blocks the next relay call; on restores access.
    code, out = cli(env, "set-unlimited", "--identifier", "vip", "--off", capsys=capsys)
    assert code == 0 and "off" in out
    assert password_login_ok(api, "vip", "VipPass-123")["user"]["ai_unlimited"] is False
    v = password_login_ok(api, "vip", "VipPass-123")["token"]
    res = api.post("/relay/compatible-mode/v1/chat/completions", headers=bearer(v), json={"model": "wrong"})
    assert res.status_code == 402 and res.json() == EXACT_402
    code, out = cli(env, "set-unlimited", "--identifier", "vip", "--on", capsys=capsys)
    assert code == 0 and "on" in out
    vip_token = password_login_ok(api, "vip", "VipPass-123")["token"]
    assert api.post("/relay/compatible-mode/v1/chat/completions", headers=bearer(vip_token),
                    json={"model": "wrong"}).status_code == 422


def test_local_entitlements_and_checkpoint_voice_exempt_only_trusted_env(client, monkeypatch, clock):
    from test_v3_w3_supervision import GOOD, ANSWER, model, ready, request, rev

    monkeypatch.setenv("LUMINA_AUTH_USER_ID", "A")
    monkeypatch.setenv("LUMINA_AI_UNLIMITED", "1")
    yes = client.get("/v3/entitlements", headers={"X-User-Id": "A"}).json()
    assert yes["ai_unlimited"] is True and yes["features"]["deep_model"] is True
    assert client.get("/me", headers={"X-User-Id": "A"}).json()["ai_unlimited"] is True
    other = client.get("/v3/entitlements", headers={"X-User-Id": "B"}).json()
    assert other["ai_unlimited"] is False and other["features"]["deep_model"] is False
    assert client.get("/me", headers={"X-User-Id": "B"}).json()["ai_unlimited"] is False

    # Forged HTTP headers/bodies cannot grant unlimited status.
    forged = client.get("/v3/entitlements", headers={"X-User-Id": "B", "X-AI-Unlimited": "1",
                                                     "LUMINA_AI_UNLIMITED": "1"}).json()
    assert forged["ai_unlimited"] is False

    with closing(db.connect()) as conn:
        db.ensure_user(conn, "A")
        db.ensure_user(conn, "B")
        day = db.now().date().isoformat()
        conn.execute("UPDATE users SET ai_used=10,ai_day=?,voice_used_sec=600 WHERE id IN ('A','B')", (day,))
        entitlements.charge_ai(conn, "A")  # no raise, no extra charge
        entitlements.reserve_model(conn, "A", 5)
        assert db.charge_voice(conn, "A", 5) is True
        row = conn.execute("SELECT ai_used,voice_used_sec FROM users WHERE id='A'").fetchone()
        assert (row["ai_used"], row["voice_used_sec"]) == (10, 600)
        with pytest.raises(Exception) as exc:
            entitlements.charge_ai(conn, "B")
        assert getattr(exc.value, "status_code", None) == 429 and exc.value.detail == "ai_quota"
        assert db.charge_voice(conn, "B", 5) is False

    # checkpoint challenge/checkin bypass both daily and voice guards under trusted env.
    d = ready(client)
    with closing(db.connect()) as conn:
        conn.execute("UPDATE users SET ai_used=10,ai_day=?,voice_used_sec=600 WHERE id='A'",
                     (db.now().date().isoformat(),))
    model(monkeypatch, GOOD)
    q = request(client, "challenge", rev(d))
    payload = dict(base_rev=q["rev"], local_day=d["local_day"], challenge_id=q["challenge_id"],
                   input="voice", seconds=5, answer=ANSWER)
    result = request(client, "checkin", payload)
    assert result["passed"] is True
    with closing(db.connect()) as conn:
        row = conn.execute("SELECT ai_used,voice_used_sec FROM users WHERE id='A'").fetchone()
        assert (row["ai_used"], row["voice_used_sec"]) == (10, 600)
    # Removing the trusted env restores normal limits immediately.
    monkeypatch.delenv("LUMINA_AI_UNLIMITED")
    assert client.get("/v3/entitlements", headers={"X-User-Id": "A"}).json()["ai_unlimited"] is False


def test_username_rules_collisions_and_ambiguous_identifier_rejection(tmp_path, capsys, monkeypatch):
    path = tmp_path / "names" / "auth.sqlite3"
    monkeypatch.setenv("ATTENTION_AUTH_DB", str(path))
    monkeypatch.setenv("ATTENTION_AUTH_DEV_OTP", "1")
    monkeypatch.setenv("ATTENTION_AUTH_SEED_TEST_ACCOUNTS", "false")
    for bad in ("a", "12345", "13800138000", "bad@name", "Beta", "has space", "x" * 33, "9lives"):
        code, out = cli(path, "create", "--username", bad, "--display-name", "Bad",
                        "--password", "ValidPass-123", capsys=capsys)
        assert code == 1, (bad, out)
    code, out = cli(path, "create", "--username", "alpha", "--display-name", "Alpha",
                    "--email", "alpha@example.com", "--phone", "13800138040",
                    "--password", "AlphaPass-123", capsys=capsys)
    assert code == 0, out
    with closing(sqlite3.connect(path)) as conn:
        conn.row_factory = sqlite3.Row
        uid = conn.execute("SELECT user_id FROM auth_accounts WHERE username='alpha'").fetchone()["user_id"]
        conn.execute("UPDATE auth_accounts SET phone='takenname' WHERE user_id=?", (uid,))
        conn.commit()
    code, out = cli(path, "create", "--username", "takenname", "--display-name", "T",
                    "--password", "ValidPass-123", capsys=capsys)
    assert code == 1 and "conflicts" in out, out
    with closing(sqlite3.connect(path)) as conn:
        conn.execute("UPDATE auth_accounts SET phone='13800138040', email='mailname' WHERE user_id=?", (uid,))
        conn.commit()
    code, out = cli(path, "create", "--username", "mailname", "--display-name", "M",
                    "--password", "ValidPass-123", capsys=capsys)
    assert code == 1 and "conflicts" in out, out
    # set-username validates the same format and collision constraints.
    code, out = cli(path, "set-username", "--identifier", uid, "--username", "Bad@Name", capsys=capsys)
    assert code == 1, out
    code, out = cli(path, "set-username", "--identifier", uid, "--username", "renamed", capsys=capsys)
    assert code == 0 and "renamed" in out, out

    # Legacy ambiguous data: one account's phone equals another account's username.
    code, out = cli(path, "create", "--username", "bravo", "--display-name", "Bravo",
                    "--password", "BravoPass-123", capsys=capsys)
    assert code == 0, out
    with closing(sqlite3.connect(path)) as conn:
        conn.row_factory = sqlite3.Row
        alpha_id = conn.execute("SELECT user_id FROM auth_accounts WHERE username='renamed'").fetchone()["user_id"]
        bravo_row = conn.execute("SELECT user_id,password_hash,ai_unlimited FROM auth_accounts WHERE username='bravo'").fetchone()
        bravo_id, bravo_hash = bravo_row["user_id"], bravo_row["password_hash"]
        conn.execute("UPDATE auth_accounts SET phone='13800138040' WHERE user_id=?", (alpha_id,))
        conn.execute("UPDATE auth_accounts SET username='13800138040' WHERE user_id=?", (bravo_id,))
        conn.commit()
        alpha_hash = conn.execute("SELECT password_hash FROM auth_accounts WHERE user_id=?", (alpha_id,)).fetchone()["password_hash"]
    with TestClient(relay.app) as api:
        for password in ("AlphaPass-123", "BravoPass-123"):
            res = login_password(api, "13800138040", password)
            assert res.status_code == 401 and res.json()["code"] == "invalid_credentials", res.text
    for args in (("set-unlimited", "--identifier", "13800138040", "--on"),
                 ("set-password", "--identifier", "13800138040", "--password", "HijackPass-123")):
        code, out = cli(path, *args, capsys=capsys)
        assert code == 1 and "ambiguous" in out.lower() and "user_id" in out, out
    with closing(sqlite3.connect(path)) as conn:
        conn.row_factory = sqlite3.Row
        alpha = conn.execute("SELECT ai_unlimited,password_hash FROM auth_accounts WHERE user_id=?", (alpha_id,)).fetchone()
        bravo = conn.execute("SELECT ai_unlimited,password_hash FROM auth_accounts WHERE user_id=?", (bravo_id,)).fetchone()
        assert alpha["ai_unlimited"] == 0 and alpha["password_hash"] == alpha_hash
        assert bravo["ai_unlimited"] == 0 and bravo["password_hash"] == bravo_hash
    # Exact user_id remains a safe operator escape hatch.
    code, out = cli(path, "set-unlimited", "--identifier", alpha_id, "--on", capsys=capsys)
    assert code == 0 and "on" in out, out
    code, out = cli(path, "set-password", "--identifier", alpha_id, "--password", "NewAlphaPass-123", capsys=capsys)
    assert code == 0, out
    with closing(sqlite3.connect(path)) as conn:
        conn.row_factory = sqlite3.Row
        alpha = conn.execute("SELECT ai_unlimited,password_hash FROM auth_accounts WHERE user_id=?", (alpha_id,)).fetchone()
        bravo = conn.execute("SELECT ai_unlimited,password_hash FROM auth_accounts WHERE user_id=?", (bravo_id,)).fetchone()
        assert alpha["ai_unlimited"] == 1 and alpha["password_hash"] != alpha_hash
        assert bravo["ai_unlimited"] == 0 and bravo["password_hash"] == bravo_hash


def test_web_central_auth_enforces_live_revocation_and_unlimited_authority(tmp_path, capsys, monkeypatch):
    auth_path = tmp_path / "central" / "auth.sqlite3"
    monkeypatch.setenv("ATTENTION_AUTH_DB", str(auth_path))
    monkeypatch.setenv("ATTENTION_AUTH_SECRET", SECRET)
    monkeypatch.setenv("ATTENTION_AUTH_DEV_OTP", "1")
    monkeypatch.setenv("ATTENTION_AUTH_SEED_TEST_ACCOUNTS", "false")
    monkeypatch.setenv("LUMINA_JWT_SECRET", SECRET)
    monkeypatch.setenv("LUMINA_DB", str(tmp_path / "local.sqlite3"))
    monkeypatch.setenv("LUMINA_AI_UNLIMITED", "1")
    create_via_cli(auth_path, capsys, "betaone", "CentralPass-123", "--ai-unlimited")
    with closing(sqlite3.connect(auth_path)) as conn:
        uid = conn.execute("SELECT user_id FROM auth_accounts WHERE username='betaone'").fetchone()[0]
    monkeypatch.setenv("LUMINA_AUTH_USER_ID", uid)
    with TestClient(relay.app) as relay_api:
        token = password_login_ok(relay_api, "betaone", "CentralPass-123")["token"]
    headers = bearer(token)
    with TestClient(create_local_app()) as client:
        me = client.get("/me", headers=headers)
        assert me.status_code == 200 and me.json()["ai_unlimited"] is True
        ent = client.get("/v3/entitlements", headers=headers)
        assert ent.status_code == 200 and ent.json()["ai_unlimited"] is True
        # Centre live ai_unlimited=False overrides LUMINA_AI_UNLIMITED=1 + matching env user id.
        code, out = cli(auth_path, "set-unlimited", "--identifier", uid, "--off", capsys=capsys)
        assert code == 0, out
        assert client.get("/me", headers=headers).json()["ai_unlimited"] is False
        revoked = client.get("/v3/entitlements", headers=headers).json()
        assert revoked["ai_unlimited"] is False and revoked["features"]["deep_model"] is False
        assert cli(auth_path, "set-unlimited", "--identifier", uid, "--on", capsys=capsys)[0] == 0
        assert client.get("/me", headers=headers).json()["ai_unlimited"] is True
        # Password change bumps token_version: old JWT must be rejected everywhere, not granted env unlimited.
        assert cli(auth_path, "set-password", "--identifier", uid, "--password", "RotatedPass-123", capsys=capsys)[0] == 0
        for method, path, body in (("GET", "/me", None), ("GET", "/v3/entitlements", None),
                                   ("POST", "/v3/search/ask", {"query": "test"})):
            res = client.request(method, path, headers=headers, json=body)
            assert res.status_code == 401, (path, res.status_code, res.text)
        with TestClient(relay.app) as relay_api:
            fresh = password_login_ok(relay_api, "betaone", "RotatedPass-123")["token"]
        assert cli(auth_path, "disable", "--identifier", uid, capsys=capsys)[0] == 0
        for method, path, body in (("GET", "/me", None), ("GET", "/v3/entitlements", None),
                                   ("POST", "/v3/search/ask", {"query": "test"})):
            res = client.request(method, path, headers=bearer(fresh), json=body)
            assert res.status_code == 401, (path, res.status_code, res.text)
    # Shared-secret mode is also detected when ATTENTION_AUTH_DB is absent.
    from lumina import app as app_module
    monkeypatch.delenv("ATTENTION_AUTH_DB")
    assert app_module._central_auth_enabled(SECRET) is True
    monkeypatch.setenv("ATTENTION_AUTH_SECRET", "different-secret-" + "x" * 32)
    assert app_module._central_auth_enabled(SECRET) is False


def test_relay_proxy_headers_default_off_and_xff_cannot_split_rate_key(env, capsys, monkeypatch, api):
    monkeypatch.delenv("ATTENTION_TRUST_PROXY_HEADERS", raising=False)
    assert relay.proxy_headers_enabled() is False and relay.uvicorn_options()["proxy_headers"] is False
    monkeypatch.setenv("ATTENTION_TRUST_PROXY_HEADERS", "true")
    assert relay.proxy_headers_enabled() is True and relay.uvicorn_options()["proxy_headers"] is True
    monkeypatch.setenv("ATTENTION_TRUST_PROXY_HEADERS", "1")
    assert relay.proxy_headers_enabled() is False
    create_via_cli(env, capsys, "xffuser", "XffPass-123")
    for index in range(5):
        res = login_password(api, "xffuser", "bad", headers={"X-Forwarded-For": f"203.0.113.{index + 1}"})
        assert res.status_code == 401
    blocked = login_password(api, "xffuser", "bad", headers={"X-Forwarded-For": "198.51.100.9"})
    assert blocked.status_code == 429 and blocked.json()["code"] == "rate_limited"
