"""Round 2 micro-boundary regressions: CLI identifier collisions and central live auth."""
from contextlib import closing
import os
import sqlite3
import time

from fastapi.testclient import TestClient
import pytest

from lumina import auth_accounts_cli, auth_passwords, auth_server, relay, tokens
from lumina.app import create_app as create_local_app

SECRET = "test-round2-secret-0123456789abcdef-0123456789abcdef"


@pytest.fixture(autouse=True)
def clean_env(monkeypatch):
    for key in list(os.environ):
        if key.startswith(("ATTENTION_", "BAILIAN_", "DASHSCOPE_", "OPENAI_")):
            monkeypatch.delenv(key)
    for key in ("LUMINA_AI_UNLIMITED", "LUMINA_AUTH_USER_ID", "LUMINA_JWT_SECRET", "LUMINA_DB", "LUMINA_DATABASE_URL"):
        monkeypatch.delenv(key, raising=False)
    yield
    auth_server.reset_state()


def cli(db_path, *args, capsys):
    code = auth_accounts_cli.main(["--db", str(db_path), *map(str, args)])
    out = capsys.readouterr()
    return code, out.out + out.err


def create_account(db_path, capsys, username, password="StrongPass-123"):
    code, out = cli(db_path, "create", "--username", username, "--display-name", username,
                    "--password", password, "--ai-unlimited", capsys=capsys)
    assert code == 0, out
    with closing(sqlite3.connect(db_path)) as conn:
        conn.row_factory = sqlite3.Row
        return conn.execute("SELECT * FROM auth_accounts WHERE username=?", (username,)).fetchone()


def test_username_cannot_collide_with_user_id_and_cli_rejects_legacy_ambiguity(tmp_path, capsys, monkeypatch):
    path = tmp_path / "names.sqlite3"
    monkeypatch.setenv("ATTENTION_AUTH_DB", str(path))
    monkeypatch.setenv("ATTENTION_AUTH_DEV_OTP", "1")
    monkeypatch.setenv("ATTENTION_AUTH_SEED_TEST_ACCOUNTS", "false")
    alpha = create_account(path, capsys, "alpha", "AlphaPass-123")
    bravo = create_account(path, capsys, "bravo", "BravoPass-123")
    # New username equal to an existing account user_id is rejected (case-insensitive).
    code, out = cli(path, "create", "--username", alpha["user_id"], "--display-name", "Clash",
                    "--password", "ValidPass-123", capsys=capsys)
    assert code == 1 and "conflict" in out.lower(), out
    with closing(sqlite3.connect(path)) as conn:
        conn.execute("UPDATE auth_accounts SET user_id='U_LEGACYID' WHERE user_id=?", (alpha["user_id"],))
        conn.commit()
    code, out = cli(path, "create", "--username", "u_legacyid", "--display-name", "Clash2",
                    "--password", "ValidPass-123", capsys=capsys)
    assert code == 1 and "conflict" in out.lower(), out
    with closing(sqlite3.connect(path)) as conn:
        conn.execute("UPDATE auth_accounts SET user_id=? WHERE user_id='U_LEGACYID'", (alpha["user_id"],))
        conn.commit()
    code, out = cli(path, "set-username", "--identifier", bravo["user_id"], "--username", alpha["user_id"],
                    capsys=capsys)
    assert code == 1 and "conflict" in out.lower(), out

    # Legacy ambiguity: alpha.user_id == bravo.username. CLI must reject, not pick alpha.
    with closing(sqlite3.connect(path)) as conn:
        conn.row_factory = sqlite3.Row
        conn.execute("UPDATE auth_accounts SET username=? WHERE user_id=?", (alpha["user_id"], bravo["user_id"]))
        conn.commit()
        before = {row["user_id"]: (row["username"], row["password_hash"], row["ai_unlimited"], row["disabled"])
                  for row in conn.execute("SELECT * FROM auth_accounts")}
        assert auth_passwords.find_account(conn, alpha["user_id"]) is None
        rows = auth_passwords.lookup_account_by_identifier(conn, alpha["user_id"])
        assert {row["user_id"] for row in rows} == {alpha["user_id"], bravo["user_id"]}
    for args in (("set-unlimited", "--identifier", alpha["user_id"], "--on"),
                 ("set-password", "--identifier", alpha["user_id"], "--password", "HijackPass-123"),
                 ("disable", "--identifier", alpha["user_id"])):
        code, out = cli(path, *args, capsys=capsys)
        assert code == 1 and "ambiguous" in out.lower() and "user_id" in out, (args, out)
    with closing(sqlite3.connect(path)) as conn:
        conn.row_factory = sqlite3.Row
        after = {row["user_id"]: (row["username"], row["password_hash"], row["ai_unlimited"], row["disabled"])
                 for row in conn.execute("SELECT * FROM auth_accounts")}
    assert after == before


def _mint(secret, uid, tv=1, jti="a" * 32):
    now = int(time.time())
    return tokens.sign_hs256({"sub": uid, "iss": auth_server.ISSUER, "iat": now, "exp": now + 300,
                              "jti": jti, "tv": tv}, secret)


def test_web_cross_process_shared_secret_verifies_legacy_and_live_revokes(tmp_path, capsys, monkeypatch):
    auth_path = tmp_path / "auth" / "auth.sqlite3"
    monkeypatch.setenv("ATTENTION_AUTH_DB", str(auth_path))
    monkeypatch.setenv("ATTENTION_AUTH_SEED_TEST_ACCOUNTS", "false")
    monkeypatch.setenv("LUMINA_JWT_SECRET", SECRET)
    monkeypatch.setenv("LUMINA_DB", str(tmp_path / "local.sqlite3"))
    monkeypatch.setenv("LUMINA_AI_UNLIMITED", "1")
    account = create_account(auth_path, capsys, "betaone", "CentralPass-123")
    uid = account["user_id"]
    monkeypatch.setenv("LUMINA_AUTH_USER_ID", uid)
    token = _mint(SECRET, uid)
    headers = {"Authorization": "Bearer " + token}
    with TestClient(create_local_app()) as client:
        me = client.get("/me", headers=headers)
        assert me.status_code == 200 and me.json()["ai_unlimited"] is True
        assert client.get("/v3/entitlements", headers=headers).json()["ai_unlimited"] is True
        # Revocation and password rotation take effect immediately with no ATTENTION_AUTH_SECRET env.
        assert cli(auth_path, "set-unlimited", "--identifier", uid, "--off", capsys=capsys)[0] == 0
        assert client.get("/me", headers=headers).json()["ai_unlimited"] is False
        assert client.get("/v3/entitlements", headers=headers).json()["ai_unlimited"] is False
        assert cli(auth_path, "set-password", "--identifier", uid, "--password", "RotatedPass-123", capsys=capsys)[0] == 0
        for method, path, body in (("GET", "/me", None), ("GET", "/v3/entitlements", None),
                                   ("POST", "/v3/search/ask", {"query": "x"})):
            assert client.request(method, path, headers=headers, json=body).status_code == 401
        # A token carrying the new token_version works until the account is disabled.
        token2 = _mint(SECRET, uid, tv=2, jti="b" * 32)
        assert client.get("/me", headers={"Authorization": "Bearer " + token2}).status_code == 200
        assert cli(auth_path, "disable", "--identifier", uid, capsys=capsys)[0] == 0
        for method, path, body in (("GET", "/me", None), ("GET", "/v3/entitlements", None),
                                   ("POST", "/v3/search/ask", {"query": "x"})):
            res = client.request(method, path, headers={"Authorization": "Bearer " + token2}, json=body)
            assert res.status_code == 401


def test_web_central_only_config_without_jwt_secret_fails_closed(tmp_path, capsys, monkeypatch):
    auth_path = tmp_path / "auth" / "auth.sqlite3"
    monkeypatch.setenv("ATTENTION_AUTH_DB", str(auth_path))
    monkeypatch.setenv("ATTENTION_AUTH_SEED_TEST_ACCOUNTS", "false")
    monkeypatch.setenv("LUMINA_DB", str(tmp_path / "local.sqlite3"))
    account = create_account(auth_path, capsys, "betaone", "CentralPass-123")
    uid = account["user_id"]
    auth_server.reset_state()
    secret = auth_server._signing_secret()
    token = _mint(secret, uid)
    with TestClient(create_local_app()) as client:
        assert client.get("/health").json()["auth_mode"] == "jwt"
        for path in ("/me", "/v3/entitlements"):
            assert client.get(path, headers={"X-User-Id": "attacker"}).status_code == 401
            assert client.post(path, headers={"X-User-Id": "attacker"}, json={}).status_code in (401, 405)
        assert client.get("/me", headers={"Authorization": "Bearer " + token}).status_code == 200
        assert cli(auth_path, "disable", "--identifier", uid, capsys=capsys)[0] == 0
        assert client.get("/me", headers={"Authorization": "Bearer " + token}).status_code == 401
        assert client.get("/v3/entitlements", headers={"Authorization": "Bearer " + token}).status_code == 401


def test_historical_email_phone_collision_is_ambiguous_for_cli_and_login(tmp_path, capsys, monkeypatch):
    path = tmp_path / "collision.sqlite3"
    monkeypatch.setenv("ATTENTION_AUTH_DB", str(path))
    monkeypatch.setenv("ATTENTION_AUTH_DEV_OTP", "1")
    monkeypatch.setenv("ATTENTION_AUTH_SEED_TEST_ACCOUNTS", "false")
    alpha = create_account(path, capsys, "alpha", "AlphaPass-123")
    bravo = create_account(path, capsys, "bravo", "BravoPass-123")
    # Historical data: alpha's email equals bravo's normalized phone.
    with closing(sqlite3.connect(path)) as conn:
        conn.row_factory = sqlite3.Row
        conn.execute("UPDATE auth_accounts SET email=? WHERE user_id=?", ("13800138000", alpha["user_id"]))
        conn.execute("UPDATE auth_accounts SET phone=? WHERE user_id=?", ("13800138000", bravo["user_id"]))
        conn.commit()
        for identifier in ("13800138000", "+86 138-0013-8000"):
            rows = auth_passwords.lookup_account_by_identifier(conn, identifier)
            assert {row["user_id"] for row in rows} == {alpha["user_id"], bravo["user_id"]}
            assert auth_passwords.find_account(conn, identifier) is None
        before = {row["user_id"]: (row["email"], row["phone"], row["ai_unlimited"])
                  for row in conn.execute("SELECT * FROM auth_accounts")}
    for identifier in ("13800138000", "+86 138-0013-8000"):
        code, out = cli(path, "set-unlimited", "--identifier", identifier, "--on", capsys=capsys)
        assert code == 1 and "ambiguous" in out.lower() and "user_id" in out, (identifier, out)
    with closing(sqlite3.connect(path)) as conn:
        conn.row_factory = sqlite3.Row
        after = {row["user_id"]: (row["email"], row["phone"], row["ai_unlimited"])
                 for row in conn.execute("SELECT * FROM auth_accounts")}
    assert after == before
    auth_server._reset_ip_limits()
    with TestClient(relay.app) as api:
        for identifier in ("13800138000", "+86 138-0013-8000"):
            response = api.post("/auth/password-login", json={"identifier": identifier, "password": "AlphaPass-123"})
            assert response.status_code == 401 and response.json()["code"] == "invalid_credentials", response.text
