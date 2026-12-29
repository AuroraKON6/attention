"""SQLite account storage, account seeding and HS256 session verification."""

from __future__ import annotations

import base64
from contextlib import contextmanager, suppress
from datetime import datetime, timezone
import json
import os
from pathlib import Path
import re
import secrets
import sqlite3
import threading
import time

from . import auth_passwords
from .tokens import sign_hs256, verify_hs256

ISSUER = "attention-auth"
JWT_TTL = 7 * 24 * 3600
TEST_ACCOUNTS = (
    ("test_admin", "admin@attention.app", "13800138000", "测试管理员", "admin", "pro"),
    ("test_learner_1", "learner1@attention.app", "13800138001", "林同学（测试号 1）", "user", "free"),
    ("test_learner_2", "learner2@attention.app", "13800138002", "陈同学（测试号 2）", "user", "pro"),
)
_JTI = re.compile(r"^[A-Za-z0-9_-]{16,64}$")
SCHEMA = """
CREATE TABLE IF NOT EXISTS auth_accounts (
 user_id TEXT PRIMARY KEY, email TEXT UNIQUE, phone TEXT UNIQUE, display_name TEXT NOT NULL,
 role TEXT NOT NULL DEFAULT 'user', is_test INTEGER NOT NULL DEFAULT 0,
 disabled INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL,
 plan TEXT NOT NULL DEFAULT 'free', plan_until TEXT,
 username TEXT, password_hash TEXT NOT NULL DEFAULT '',
 ai_unlimited INTEGER NOT NULL DEFAULT 0, token_version INTEGER NOT NULL DEFAULT 1);
CREATE TABLE IF NOT EXISTS auth_otps (
 id TEXT PRIMARY KEY, channel TEXT NOT NULL, identifier TEXT NOT NULL, purpose TEXT NOT NULL,
 code_hash TEXT NOT NULL, salt TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0,
 expires_at REAL NOT NULL, consumed_at REAL, created_at REAL NOT NULL);
CREATE INDEX IF NOT EXISTS auth_otps_lookup ON auth_otps(identifier, created_at);
CREATE TABLE IF NOT EXISTS auth_revoked (jti TEXT PRIMARY KEY, exp REAL NOT NULL);
"""
_lock = threading.RLock()
_state_key: str | None = None
_state_conn: sqlite3.Connection | None = None
_secret_key: tuple | None = None
_secret_value: str | None = None
_last_prune = 0.0


class AuthConfigError(Exception):
    """Raised when server-side auth configuration is unsafe or unusable."""


def _now() -> float:
    return time.time()


def _iso_now() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds").replace("+00:00", "Z")


def _env_flag(name: str, default: bool = True) -> bool:
    raw = os.getenv(name)
    return default if raw is None else raw.strip().lower() not in ("0", "false")


def _dev_otp() -> bool:
    return os.getenv("ATTENTION_AUTH_DEV_OTP", "").strip() == "1"


def _test_list_enabled() -> bool:
    return os.getenv("ATTENTION_AUTH_TEST_ACCOUNTS", "1").strip() != "0"


def _allow_self_register() -> bool:
    return _env_flag("ATTENTION_AUTH_ALLOW_SELF_REGISTER", True)


def _otp_login_configured() -> bool:
    return _env_flag("ATTENTION_AUTH_OTP_LOGIN", True)


def _seed_test_accounts() -> bool:
    return os.getenv("ATTENTION_AUTH_SEED_TEST_ACCOUNTS", "").strip().lower() in ("true", "1")


def _smtp_configured() -> bool:
    return bool(os.getenv("ATTENTION_SMTP_HOST", "").strip() and os.getenv("ATTENTION_SMTP_FROM", "").strip())


def _sms_configured() -> bool:
    return bool(os.getenv("ATTENTION_SMS_WEBHOOK_URL", "").strip())


def _otp_login_enabled() -> bool:
    return _otp_login_configured() and (_dev_otp() or _smtp_configured() or _sms_configured())


def _registration_open() -> bool:
    return _allow_self_register() and _otp_login_enabled()


def _db_path() -> str:
    raw = os.getenv("ATTENTION_AUTH_DB", "").strip()
    if not raw:
        return str(Path.home() / ".attention-relay" / "auth.sqlite3")
    return raw if raw == ":memory:" else str(Path(raw).expanduser())


def _read_or_create_secret(path: Path) -> str:
    path.parent.mkdir(parents=True, exist_ok=True)
    try:
        with os.fdopen(os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600), "w") as fh:
            fh.write(secrets.token_hex(32))
    except FileExistsError:
        pass
    with suppress(OSError):
        os.chmod(path, 0o600)
    try:
        value = path.read_text(encoding="ascii").strip()
    except OSError as exc:
        raise AuthConfigError("auth secret unreadable") from exc
    if len(value.encode()) < 32:
        raise AuthConfigError("auth secret too short")
    return value


def _signing_secret() -> str:
    global _secret_key, _secret_value
    env = os.getenv("ATTENTION_AUTH_SECRET", "")
    if env.strip():
        if len(env.encode("utf-8")) < 32:
            raise AuthConfigError("ATTENTION_AUTH_SECRET must be at least 32 bytes")
        return env
    path = _db_path()
    key = ("memory",) if path == ":memory:" else ("file", str(Path(path).parent / ".auth-secret"))
    if _secret_key == key and _secret_value:
        return _secret_value
    value = secrets.token_hex(32) if path == ":memory:" else _read_or_create_secret(Path(path).parent / ".auth-secret")
    _secret_key, _secret_value = key, value
    return value


def reset_state() -> None:
    """Drop cached connection/secret so the next call re-reads env and persisted files."""
    global _state_key, _state_conn, _secret_key, _secret_value, _last_prune
    with _lock:
        if _state_conn is not None:
            with suppress(sqlite3.Error):
                _state_conn.close()
        _state_key = _state_conn = _secret_key = _secret_value = None
        _last_prune = 0.0


def _open_db(path: str) -> sqlite3.Connection:
    if path != ":memory:":
        file_path = Path(path)
        file_path.parent.mkdir(parents=True, exist_ok=True)
        if not file_path.exists():
            os.close(os.open(file_path, os.O_CREAT | os.O_RDWR, 0o600))
        with suppress(OSError):
            os.chmod(file_path, 0o600)
    conn = sqlite3.connect(path, check_same_thread=False, timeout=5.0, isolation_level=None)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA busy_timeout=5000")
    if path != ":memory:":
        conn.execute("PRAGMA journal_mode=WAL")
        conn.execute("PRAGMA synchronous=NORMAL")
    conn.executescript(SCHEMA)
    columns = {row[1] for row in conn.execute("PRAGMA table_info(auth_accounts)")}
    for name, ddl in (("plan", "TEXT NOT NULL DEFAULT 'free'"), ("plan_until", "TEXT")):
        if name not in columns:
            conn.execute(f"ALTER TABLE auth_accounts ADD COLUMN {name} {ddl}")
    auth_passwords.migrate(conn)
    from .auth_season import migrate as migrate_season
    migrate_season(conn)  # V14-27/28 columns stay in this auth database only
    conn.execute("BEGIN IMMEDIATE")
    try:
        if _seed_test_accounts():
            for uid, email, phone, name, role, plan in TEST_ACCOUNTS:
                conn.execute(
                    "INSERT OR IGNORE INTO auth_accounts (user_id,email,phone,display_name,role,is_test,"
                    "disabled,created_at,plan,plan_until) VALUES (?,?,?,?,?,1,0,?,?,NULL)",
                    (uid, email, phone, name, role, _iso_now(), plan))
                conn.execute("UPDATE auth_accounts SET plan=? WHERE user_id=? AND is_test=1", (plan, uid))
        conn.execute("DELETE FROM auth_revoked WHERE exp <= ?", (time.time(),))
        conn.execute("COMMIT")
    except BaseException:
        conn.execute("ROLLBACK")
        conn.close()
        raise
    return conn


def _connection() -> sqlite3.Connection:
    global _state_key, _state_conn
    with _lock:
        path = _db_path()
        if _state_conn is not None and _state_key == path:
            return _state_conn
        if _state_conn is not None:
            with suppress(sqlite3.Error):
                _state_conn.close()
        _state_conn, _state_key = _open_db(path), path
        return _state_conn


@contextmanager
def _tx():
    with _lock:
        conn = _connection()
        conn.execute("BEGIN IMMEDIATE")
        try:
            yield conn
            conn.execute("COMMIT")
        except BaseException:
            with suppress(sqlite3.Error):
                conn.execute("ROLLBACK")
            raise


def _public_user(row) -> dict:
    keys = ("user_id", "username", "email", "phone", "display_name", "role", "is_test", "plan",
            "plan_until", "ai_unlimited")
    return {key: (bool(row[key]) if key in ("is_test", "ai_unlimited") else row[key]) for key in keys}


def _bearer(request) -> str | None:
    headers = request.headers.getlist("authorization")
    if len(headers) != 1:
        return None
    scheme, sep, token = headers[0].partition(" ")
    token = token.strip()
    ok = sep and scheme.lower() == "bearer" and token and " " not in token and len(token) <= 4096
    return token if ok else None


def _decode_claims(token: str, secret: str) -> dict | None:
    subject = verify_hs256(token, secret)
    if subject is None:
        return None
    try:
        body = token.split(".")[1]
        claims = json.loads(base64.urlsafe_b64decode(body + "=" * (-len(body) % 4)).decode("utf-8"))
    except (ValueError, TypeError, RecursionError):
        return None
    jti = claims.get("jti") if isinstance(claims, dict) else None
    if (not isinstance(claims, dict) or claims.get("sub") != subject or claims.get("iss") != ISSUER
            or not isinstance(jti, str) or not _JTI.fullmatch(jti)
            or type(claims.get("exp")) not in (int, float)):
        return None
    return claims


def _issue_token(row, secret: str) -> tuple[str, int]:
    now = int(time.time())
    expires = now + JWT_TTL
    claims = {"sub": row["user_id"], "iss": ISSUER, "iat": now, "exp": expires,
              "jti": secrets.token_hex(16), "plan": row["plan"], "plan_until": row["plan_until"],
              "tv": row["token_version"]}
    return sign_hs256(claims, secret), expires


def _maybe_prune(conn: sqlite3.Connection, now: float) -> None:
    global _last_prune
    if now - _last_prune < 3600:
        return
    _last_prune = now
    conn.execute("DELETE FROM auth_revoked WHERE exp <= ?", (now,))
    conn.execute("DELETE FROM auth_otps WHERE created_at < ? AND (consumed_at IS NOT NULL OR expires_at <= ?)",
                 (now - 86400, now))


def _claims_authorized(conn: sqlite3.Connection, claims: dict):
    if conn.execute("SELECT 1 FROM auth_revoked WHERE jti=?", (claims["jti"],)).fetchone() is not None:
        return None
    row = conn.execute("SELECT * FROM auth_accounts WHERE user_id=? AND disabled=0",
                       (claims["sub"],)).fetchone()
    tv = claims.get("tv", 1)
    if row is None or type(tv) is not int or tv < 1 or row["token_version"] != tv:
        return None
    return row


def verify_bearer(token: str, secret: str | None = None) -> dict | None:
    """Validate a Mac mini Auth JWT and return the live account row (plan/disabled re-read)."""
    if not isinstance(token, str) or token.count(".") != 2:
        return None
    try:
        secret = secret or _signing_secret()
        claims = _decode_claims(token, secret)
        if claims is None:
            return None
        with _lock:
            conn = _connection()
            _maybe_prune(conn, time.time())
            row = _claims_authorized(conn, claims)
            return _public_user(row) if row is not None else None
    except Exception:
        return None


def _test_account_list() -> list[dict]:
    if not (_dev_otp() and _test_list_enabled()):
        return []
    ids = [item[0] for item in TEST_ACCOUNTS]
    try:
        with _lock:
            rows = _connection().execute("SELECT * FROM auth_accounts WHERE user_id IN (?,?,?)", tuple(ids)).fetchall()
            by_id = {row["user_id"]: row for row in rows}
        return [_public_user(by_id[uid]) for uid in ids if uid in by_id]
    except Exception:
        return []
