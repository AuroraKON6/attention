"""Password hashing, login-attempt throttling and the /auth/password-login endpoint."""

from __future__ import annotations

import base64
import hashlib
import hmac
from math import ceil
import re
import secrets
import sqlite3
import threading

from fastapi import APIRouter, Body, Request

PASSWORD_MAX = 256
SCRYPT_N, SCRYPT_R, SCRYPT_P, SCRYPT_DKLEN = 16384, 8, 1, 32
PBKDF2_ITERATIONS = 600000
LOGIN_WINDOW, LOGIN_PAIR_LIMIT, LOGIN_IP_LIMIT = 600.0, 5, 20
_PHONE = re.compile(r"^1[3-9]\d{9}$")
USERNAME_RE = re.compile(r"^[a-z][a-z0-9_.-]{1,31}$")
_VIRTUAL_LOCK = threading.Lock()
_VIRTUAL_HASH: str | None = None
ACCOUNT_COLUMNS = (
    ("username", "TEXT"),
    ("password_hash", "TEXT NOT NULL DEFAULT ''"),
    ("ai_unlimited", "INTEGER NOT NULL DEFAULT 0"),
    ("token_version", "INTEGER NOT NULL DEFAULT 1"),
)
router = APIRouter()


def migrate(conn: sqlite3.Connection) -> None:
    """Idempotently add password/unlimited columns and login-attempt storage."""
    columns = {row[1] for row in conn.execute("PRAGMA table_info(auth_accounts)")}
    for name, ddl in ACCOUNT_COLUMNS:
        if name not in columns:
            conn.execute(f"ALTER TABLE auth_accounts ADD COLUMN {name} {ddl}")
    conn.execute(
        "CREATE UNIQUE INDEX IF NOT EXISTS auth_accounts_username"
        " ON auth_accounts (lower(username)) WHERE username IS NOT NULL AND username <> ''"
    )
    conn.execute(
        "CREATE TABLE IF NOT EXISTS auth_login_attempts ("
        " id INTEGER PRIMARY KEY AUTOINCREMENT, ip TEXT NOT NULL, identifier TEXT NOT NULL,"
        " attempted_at REAL NOT NULL)"
    )
    conn.execute(
        "CREATE INDEX IF NOT EXISTS auth_login_attempts_pair"
        " ON auth_login_attempts(ip, identifier, attempted_at)"
    )
    conn.execute(
        "CREATE INDEX IF NOT EXISTS auth_login_attempts_ip"
        " ON auth_login_attempts(ip, attempted_at)"
    )


def valid_password(password: object) -> bool:
    return isinstance(password, str) and 1 <= len(password) <= PASSWORD_MAX


def _b64(raw: bytes) -> str:
    return base64.b64encode(raw).decode("ascii")


def hash_password(password: str) -> str:
    if not valid_password(password):
        raise ValueError("invalid_password")
    encoded = password.encode("utf-8")
    salt = secrets.token_bytes(16)
    try:
        digest = hashlib.scrypt(encoded, salt=salt, n=SCRYPT_N, r=SCRYPT_R, p=SCRYPT_P,
                                dklen=SCRYPT_DKLEN, maxmem=64 * 1024 * 1024)
        return f"scrypt${SCRYPT_N}${SCRYPT_R}${SCRYPT_P}${_b64(salt)}${_b64(digest)}"
    except (AttributeError, ValueError, MemoryError, OSError):
        digest = hashlib.pbkdf2_hmac("sha256", encoded, salt, PBKDF2_ITERATIONS, dklen=SCRYPT_DKLEN)
        return f"pbkdf2_sha256${PBKDF2_ITERATIONS}${_b64(salt)}${_b64(digest)}"


def verify_password(password: object, encoded: object) -> bool:
    if not valid_password(password) or not isinstance(encoded, str) or not encoded:
        return False
    try:
        parts = encoded.split("$")
        if parts[0] == "scrypt" and len(parts) == 6:
            n, r, p = int(parts[1]), int(parts[2]), int(parts[3])
            if n != SCRYPT_N or r != SCRYPT_R or p != SCRYPT_P:
                return False
            salt = base64.b64decode(parts[4], validate=True)
            expected = base64.b64decode(parts[5], validate=True)
            if not salt or not expected:
                return False
            actual = hashlib.scrypt(password.encode("utf-8"), salt=salt, n=n, r=r, p=p,
                                    dklen=len(expected), maxmem=64 * 1024 * 1024)
            return hmac.compare_digest(actual, expected)
        if parts[0] == "pbkdf2_sha256" and len(parts) == 4:
            iterations = int(parts[1])
            if iterations != PBKDF2_ITERATIONS:
                return False
            salt = base64.b64decode(parts[2], validate=True)
            expected = base64.b64decode(parts[3], validate=True)
            if not salt or not expected:
                return False
            actual = hashlib.pbkdf2_hmac("sha256", password.encode("utf-8"), salt, iterations, dklen=len(expected))
            return hmac.compare_digest(actual, expected)
    except (ValueError, TypeError, MemoryError, OSError):
        return False
    return False


def _virtual_hash() -> str:
    global _VIRTUAL_HASH
    if _VIRTUAL_HASH is None:
        with _VIRTUAL_LOCK:
            if _VIRTUAL_HASH is None:
                _VIRTUAL_HASH = hash_password(secrets.token_urlsafe(24))
    return _VIRTUAL_HASH


def burn_virtual(password: str) -> None:
    verify_password(password, _virtual_hash())


def normalize_phone(value: str) -> str | None:
    phone = re.sub(r"[\s-]", "", value.strip())
    phone = phone[3:] if phone.startswith("+86") else phone
    return phone if _PHONE.fullmatch(phone) else None


def identifier_key(raw: str) -> str:
    value = raw.strip()
    if "@" in value:
        return value.lower()
    phone = normalize_phone(value)
    return phone if phone else value.lower()


def lookup_account_by_identifier(conn: sqlite3.Connection, raw: str) -> list:
    lowered = raw.strip().lower()
    phone = normalize_phone(raw)
    where = ("lower(user_id)=? OR lower(username)=? OR lower(email)=? OR lower(phone)=?")
    params: list[str] = [lowered] * 4
    if phone:
        where += " OR lower(user_id)=? OR lower(username)=? OR lower(email)=? OR phone=?"
        params += [phone] * 4
    rows = conn.execute(
        f"SELECT * FROM auth_accounts WHERE {where} ORDER BY user_id", params,
    ).fetchall()
    unique: dict[str, object] = {}
    for row in rows:
        unique.setdefault(row["user_id"], row)
    return list(unique.values())


def find_account(conn: sqlite3.Connection, raw: str):
    """Legacy single-row helper: ambiguous identifiers never resolve to an account."""
    matches = lookup_account_by_identifier(conn, raw)
    return matches[0] if len(matches) == 1 else None


def _count_window(conn, where: str, params: tuple, now: float) -> tuple[int, float | None]:
    row = conn.execute(
        f"SELECT COUNT(*) AS n, MIN(attempted_at) AS oldest FROM auth_login_attempts"
        f" WHERE {where} AND attempted_at > ?",
        (*params, now - LOGIN_WINDOW),
    ).fetchone()
    if row is None:
        return 0, None
    return int(row["n"]), row["oldest"]


def _wait_for(oldest: float | None, now: float) -> int:
    if oldest is None:
        return max(1, int(LOGIN_WINDOW))
    return max(1, ceil(oldest + LOGIN_WINDOW - now))


def check_login_rate(conn, ip: str, key: str, now: float) -> int:
    conn.execute("DELETE FROM auth_login_attempts WHERE attempted_at <= ?", (now - LOGIN_WINDOW,))
    count, oldest = _count_window(conn, "ip=? AND identifier=?", (ip, key), now)
    if count >= LOGIN_PAIR_LIMIT:
        return _wait_for(oldest, now)
    count, oldest = _count_window(conn, "ip=?", (ip,), now)
    if count >= LOGIN_IP_LIMIT:
        return _wait_for(oldest, now)
    return 0


def record_login_failure(conn, ip: str, key: str, now: float) -> None:
    conn.execute("INSERT INTO auth_login_attempts (ip, identifier, attempted_at) VALUES (?,?,?)",
                 (ip, key, now))


def clear_login_failures(conn, ip: str, key: str) -> None:
    conn.execute("DELETE FROM auth_login_attempts WHERE ip=? AND identifier=?", (ip, key))


def _password_login_response(identifier: object, password: object, ip: str):
    from . import auth_server as auth

    if not isinstance(identifier, str) or not identifier.strip() or len(identifier.strip()) > 254:
        return auth._err(400, "invalid_identifier", "请输入有效的账号")
    if not valid_password(password):
        return auth._err(400, "invalid_password", "密码长度须为 1 到 256 个字符")
    key = identifier_key(identifier)
    now = auth._now()
    row = None
    with auth._tx() as conn:
        wait = check_login_rate(conn, ip, key, now)
        if wait:
            return auth._err(429, "rate_limited", "尝试次数过多，请稍后再试", {"retry_after": wait})
        matches = lookup_account_by_identifier(conn, identifier)
        if len(matches) != 1:
            burn_virtual(password)
            record_login_failure(conn, ip, key, now)
            return auth._err(401, "invalid_credentials", "账号或密码错误")
        row = matches[0]
        if not row["password_hash"]:
            burn_virtual(password)
            record_login_failure(conn, ip, key, now)
            return auth._err(401, "invalid_credentials", "账号或密码错误")
        if not verify_password(password, row["password_hash"]):
            record_login_failure(conn, ip, key, now)
            return auth._err(401, "invalid_credentials", "账号或密码错误")
        if row["disabled"]:
            return auth._err(403, "account_disabled", "账号已停用，请联系管理员")
        clear_login_failures(conn, ip, key)
    token, expires = auth._issue_token(row, auth._signing_secret())
    return auth._ok({"ok": True, "token": token, "user": auth._public_user(row)})


@router.post("/password-login")
def password_login(request: Request, payload: dict = Body(...)):
    from . import auth_server as auth

    try:
        if not isinstance(payload, dict) or set(payload) != {"identifier", "password"}:
            return auth._err(400, "invalid_request", "请求参数无效")
        client = request.client
        ip = str(client.host) if client and client.host else "unknown"
        return _password_login_response(payload.get("identifier"), payload.get("password"), ip)
    except auth.AuthConfigError:
        return auth._err(503, "auth_misconfigured", "认证服务配置无效")
    except sqlite3.Error:
        return auth._err(503, "storage_unavailable", "认证存储暂不可用")

@router.post("/register")
def register(payload: dict = Body(...)):
    from . import auth_server as auth
    if not auth._otp_login_configured():
        return auth._err(403, "otp_disabled", "当前服务器仅支持账号密码登录")
    if not auth._allow_self_register():
        return auth._err(403, "registration_closed", "当前为受邀内测阶段，暂不开放自助注册")
    return auth.send_code({**payload, "purpose": "register"} if isinstance(payload, dict) else payload)


@router.post("/login")
def login(payload: dict = Body(...)):
    from . import auth_server as auth
    if not auth._otp_login_configured():
        return auth._err(403, "otp_disabled", "当前服务器仅支持账号密码登录")
    body = {**payload, "purpose": payload.get("purpose", "login")} if isinstance(payload, dict) else payload
    return auth.verify(body)


_VIRTUAL_HASH = hash_password(secrets.token_urlsafe(24))
