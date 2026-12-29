"""Mac mini central auth: email/phone OTP login, register, HS256 sessions and pro plans."""
from __future__ import annotations

import hashlib
import hmac
import os
import re
import secrets
import smtplib
import sqlite3
import ssl
import time
from datetime import datetime, timedelta, timezone
from email.message import EmailMessage
from functools import wraps
from math import ceil
from urllib.parse import urlsplit

import httpx
from fastapi import APIRouter, Body, Request
from fastapi.responses import JSONResponse

from . import auth_passwords, auth_security
from .auth_accounts import (
    ISSUER, JWT_TTL, SCHEMA, TEST_ACCOUNTS, AuthConfigError,
    _allow_self_register, _bearer, _claims_authorized, _connection, _decode_claims,
    _dev_otp, _iso_now, _issue_token, _lock, _maybe_prune, _now,
    _open_db, _otp_login_configured, _otp_login_enabled, _public_user,
    _signing_secret, _sms_configured, _smtp_configured, _test_account_list,
    _tx, reset_state, verify_bearer,
)

__all__ = [
    "ISSUER", "JWT_TTL", "SCHEMA", "TEST_ACCOUNTS", "AuthConfigError", "SecurityMiddleware",
    "router", "has_pro_access", "reset_state", "verify_bearer", "_connection", "_signing_secret",
    "_open_db", "_reset_ip_limits", "_public_user", "_issue_token", "_tx", "_now", "_ok", "_err",
]

OTP_TTL, OTP_COOLDOWN, OTP_HOURLY_LIMIT, OTP_MAX_ATTEMPTS = 300, 60, 10, 5
PRO_DAYS, NETWORK_TIMEOUT = 365, 8.0
IP_WINDOW, IP_LIMIT = 60.0, 300
PRIVATE = {"Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff"}
_EMAIL_DOMAIN = re.compile(r"^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$")
_EMAIL_LOCAL = re.compile(r"^[a-z0-9.!#$%&'*+/=?^_`{|}~-]+$")
_PHONE, _CODE = re.compile(r"^1[3-9]\d{9}$"), re.compile(r"^\d{6}$")


class _DeliveryUnavailable(Exception):
    pass


class _DeliveryFailed(Exception):
    pass


def _reset_ip_limits() -> None:
    auth_security.reset_ip_limits()


SecurityMiddleware = auth_security.SecurityMiddleware


def _ok(data: dict, status: int = 200) -> JSONResponse:
    return JSONResponse(data, status_code=status, headers=PRIVATE)


def _err(status: int, code: str, detail: str, extra: dict | None = None, headers: dict | None = None) -> JSONResponse:
    out = {**PRIVATE, **(headers or {})}
    if extra and "retry_after" in extra:
        out["Retry-After"] = str(extra["retry_after"])
    return JSONResponse({**(extra or {}), "detail": detail, "code": code}, status_code=status, headers=out)


def _unauthorized() -> JSONResponse:
    return _err(401, "unauthorized", "未登录或会话已失效", headers={"WWW-Authenticate": "Bearer"})


def _request_claims(request: Request) -> dict | None:
    token = _bearer(request)
    return _decode_claims(token, _signing_secret()) if token else None


def _safe(fn):
    @wraps(fn)
    def wrapper(*args, **kwargs):
        try:
            return fn(*args, **kwargs)
        except AuthConfigError:
            return _err(503, "auth_misconfigured", "认证服务配置无效")
        except sqlite3.Error:
            return _err(503, "storage_unavailable", "认证存储暂不可用")
    return wrapper


def _normalize_identifier(raw) -> tuple[str, str] | None:
    if not isinstance(raw, str):
        return None
    value = raw.strip()
    if not value or len(value) > 254:
        return None
    if "@" in value:
        email = value.lower()
        local, _, domain = email.partition("@")
        if (not local or len(local) > 64 or local[0] == "." or local[-1] == "." or ".." in local
                or not _EMAIL_LOCAL.fullmatch(local) or not _EMAIL_DOMAIN.fullmatch(domain)):
            return None
        return "email", email
    phone = re.sub(r"[\s-]", "", value)
    phone = phone[3:] if phone.startswith("+86") else phone
    return ("phone", phone) if _PHONE.fullmatch(phone) else None


def _hash_code(secret: str, salt: str, code: str) -> str:
    return hmac.new(secret.encode(), f"{salt}:{code}".encode(), hashlib.sha256).hexdigest()


def _clean_name(raw, channel: str, identifier: str) -> str:
    if isinstance(raw, str):
        cleaned = "".join(ch for ch in raw if ch.isprintable() and ch not in "\r\n\t").strip()
        cleaned = re.sub(r"\s+", " ", cleaned)[:40].strip()
        if cleaned:
            return cleaned
    local = identifier.split("@", 1)[0][:24] if channel == "email" else ""
    return local or "学习者"


def has_pro_access(user: dict) -> bool:
    if not isinstance(user, dict):
        return False
    from . import db, entitlement_policy
    out = entitlement_policy.decide(plan=user.get("plan"), plan_until=user.get("plan_until"),
                                    now=db.now(), ai_unlimited=user.get("ai_unlimited") is True,
                                    center_state="ok", trusted_center=False, purpose="relay_access")
    return out["decision"] == "allow"


def _redeem_codes() -> list[str]:
    codes = [item.strip() for item in os.getenv("ATTENTION_PRO_REDEEM_CODES", "").split(",") if item.strip()]
    return codes + (["ATTENTION-PRO-TEST"] if _dev_otp() and "ATTENTION-PRO-TEST" not in codes else [])


def _send_email(to: str, code: str, purpose: str) -> None:
    host, sender = os.getenv("ATTENTION_SMTP_HOST", "").strip(), os.getenv("ATTENTION_SMTP_FROM", "").strip()
    if not (host and sender):
        raise _DeliveryUnavailable
    try:
        raw_port = os.getenv("ATTENTION_SMTP_PORT", "").strip()
        port = int(raw_port) if raw_port else None
        security = os.getenv("ATTENTION_SMTP_SECURITY", "").strip().lower() or ("ssl" if port == 465 else "starttls")
        port = port if port is not None else (465 if security == "ssl" else 587)
        if not 1 <= port <= 65535 or security not in ("ssl", "starttls", "plain"):
            raise ValueError("invalid smtp configuration")
    except ValueError as exc:
        raise _DeliveryFailed from exc
    action = "注册" if purpose == "register" else "登录"
    message = EmailMessage()
    message["Subject"], message["From"], message["To"] = "Attention 验证码", sender, to
    message.set_content(f"你的 Attention {action}验证码是 {code}，5 分钟内有效。请勿转发给他人。")
    user, password = os.getenv("ATTENTION_SMTP_USER", "").strip(), os.getenv("ATTENTION_SMTP_PASSWORD", "")
    context = ssl.create_default_context()
    try:
        server = (smtplib.SMTP_SSL(host, port, timeout=NETWORK_TIMEOUT, context=context) if security == "ssl"
                  else smtplib.SMTP(host, port, timeout=NETWORK_TIMEOUT))
        with server:
            if security == "starttls":
                server.starttls(context=context)
            if user:
                server.login(user, password)
            server.send_message(message)
    except (smtplib.SMTPException, OSError, ssl.SSLError, ValueError) as exc:
        raise _DeliveryFailed from exc


def _send_sms(phone: str, code: str, purpose: str) -> None:
    url = os.getenv("ATTENTION_SMS_WEBHOOK_URL", "").strip()
    if not url:
        raise _DeliveryUnavailable
    parsed = urlsplit(url)
    if parsed.scheme not in ("http", "https") or not parsed.netloc or parsed.username or parsed.password:
        raise _DeliveryFailed
    headers = {"Content-Type": "application/json"}
    token = os.getenv("ATTENTION_SMS_WEBHOOK_TOKEN", "").strip()
    if token:
        headers["Authorization"] = "Bearer " + token
    payload = {"channel": "sms", "phone": phone, "code": code, "purpose": purpose, "expires_in": OTP_TTL}
    try:
        response = httpx.post(url, json=payload, headers=headers, timeout=NETWORK_TIMEOUT,
                              follow_redirects=False, trust_env=False)
        response.raise_for_status()
    except httpx.HTTPError as exc:
        raise _DeliveryFailed from exc


def _deliver(channel: str, identifier: str, code: str, purpose: str) -> tuple[str, str | None]:
    if channel == "email" and _smtp_configured():
        _send_email(identifier, code, purpose)
        return "email", None
    if channel == "phone" and _sms_configured():
        _send_sms(identifier, code, purpose)
        return "sms", None
    if _dev_otp():
        return "local_test", code
    raise _DeliveryUnavailable


def _drop_otp(otp_id: str) -> None:
    try:
        with _tx() as conn:
            conn.execute("DELETE FROM auth_otps WHERE id=?", (otp_id,))
    except Exception:
        pass


router = APIRouter(prefix="/auth")
router.include_router(auth_passwords.router)


@router.get("/config")
def auth_config():
    otp_enabled = _otp_login_enabled()
    return _ok({"auth_required": True, "channels": ["email", "phone"], "dev_otp": _dev_otp(),
                "smtp_configured": _smtp_configured(), "sms_configured": _sms_configured(),
                "password_login_enabled": True, "otp_login_enabled": otp_enabled,
                "allow_self_register": _allow_self_register() and otp_enabled,
                "test_accounts": _test_account_list()})


@router.post("/send-code")
@_safe
def send_code(payload: dict = Body(...)):
    if not isinstance(payload, dict) or not set(payload) <= {"identifier", "purpose"}:
        return _err(400, "invalid_request", "请求参数无效")
    ident, purpose = _normalize_identifier(payload.get("identifier")), payload.get("purpose")
    if ident is None:
        return _err(400, "invalid_identifier", "请输入有效的邮箱或手机号")
    if purpose not in ("login", "register"):
        return _err(400, "invalid_purpose", "无效的验证码用途")
    if not _otp_login_configured():
        return _err(403, "otp_disabled", "当前服务器仅支持账号密码登录")
    if purpose == "register" and not _allow_self_register():
        return _err(403, "registration_closed", "当前为受邀内测阶段，暂不开放自助注册")
    channel, value = ident
    now = _now()
    code, salt, otp_id = f"{secrets.randbelow(1_000_000):06d}", secrets.token_hex(16), secrets.token_hex(16)
    secret = _signing_secret()
    code_hash = _hash_code(secret, salt, code)
    with _tx() as conn:
        exists = conn.execute(f"SELECT 1 FROM auth_accounts WHERE {channel}=?", (value,)).fetchone()
        if purpose == "login" and exists is None:
            return _err(404, "not_registered", "该账号尚未注册，请先注册")
        if purpose == "register" and exists is not None:
            return _err(409, "already_registered", "该账号已注册，请直接登录")
        latest = conn.execute("SELECT MAX(created_at) AS last FROM auth_otps WHERE identifier=?",
                              (value,)).fetchone()["last"]
        if latest is not None and now - latest < OTP_COOLDOWN:
            return _err(429, "rate_limited", "发送过于频繁，请稍后再试",
                        {"retry_after": max(1, ceil(OTP_COOLDOWN - (now - latest)))})
        window = conn.execute("SELECT COUNT(*) AS n, MIN(created_at) AS oldest FROM auth_otps "
                              "WHERE identifier=? AND created_at > ?", (value, now - 3600)).fetchone()
        if window["n"] >= OTP_HOURLY_LIMIT:
            oldest = window["oldest"] if window["oldest"] is not None else now
            wait = max(1, ceil(3600 - (now - oldest)))
            return _err(429, "rate_limited", "本小时验证码发送次数已达上限", {"retry_after": wait})
        conn.execute("UPDATE auth_otps SET consumed_at=? WHERE identifier=? AND consumed_at IS NULL", (now, value))
        conn.execute("INSERT INTO auth_otps (id,channel,identifier,purpose,code_hash,salt,attempts,"
                     "expires_at,consumed_at,created_at) VALUES (?,?,?,?,?,?,0,?,NULL,?)",
                     (otp_id, channel, value, purpose, code_hash, salt, now + OTP_TTL, now))
    try:
        delivery, dev_code = _deliver(channel, value, code, purpose)
    except _DeliveryUnavailable:
        _drop_otp(otp_id)
        return _err(503, "delivery_unavailable", "当前通道尚未配置，无法发送验证码")
    except _DeliveryFailed:
        _drop_otp(otp_id)
        return _err(502, "delivery_failed", "验证码发送失败，请稍后重试")
    body = {"ok": True, "channel": channel, "cooldown_sec": OTP_COOLDOWN,
            "expires_sec": OTP_TTL, "delivery": delivery}
    if dev_code is not None:
        body["dev_code"] = dev_code
    return _ok(body)


@router.post("/verify")
@_safe
def verify(payload: dict = Body(...)):
    if not isinstance(payload, dict) or not set(payload) <= {"identifier", "code", "purpose", "display_name"}:
        return _err(400, "invalid_request", "请求参数无效")
    ident, purpose, code = _normalize_identifier(payload.get("identifier")), payload.get("purpose"), payload.get("code")
    if ident is None:
        return _err(400, "invalid_identifier", "请输入有效的邮箱或手机号")
    if purpose not in ("login", "register"):
        return _err(400, "invalid_purpose", "无效的验证码用途")
    if not _otp_login_configured():
        return _err(403, "otp_disabled", "当前服务器仅支持账号密码登录")
    if purpose == "register" and not _allow_self_register():
        return _err(403, "registration_closed", "当前为受邀内测阶段，暂不开放自助注册")
    if not isinstance(code, str) or not _CODE.fullmatch(code):
        return _err(400, "invalid_code_format", "请输入 6 位数字验证码")
    if "display_name" in payload and payload["display_name"] is not None and not isinstance(payload["display_name"], str):
        return _err(400, "invalid_display_name", "昵称格式无效")
    channel, value = ident
    display_name, now = _clean_name(payload.get("display_name"), channel, value), _now()
    secret = _signing_secret()
    user_row = None
    with _tx() as conn:
        otp = conn.execute("SELECT * FROM auth_otps WHERE identifier=? AND channel=? AND purpose=? "
                           "AND consumed_at IS NULL AND expires_at > ? "
                           "ORDER BY created_at DESC, rowid DESC LIMIT 1", (value, channel, purpose, now)).fetchone()
        if otp is None:
            return _err(400, "otp_invalid", "验证码无效或已过期，请重新获取")
        if otp["attempts"] >= OTP_MAX_ATTEMPTS:
            conn.execute("UPDATE auth_otps SET consumed_at=? WHERE id=? AND consumed_at IS NULL", (now, otp["id"]))
            return _err(429, "too_many_attempts", "验证码错误次数过多，请重新获取")
        if not hmac.compare_digest(_hash_code(secret, otp["salt"], code), otp["code_hash"]):
            attempts = otp["attempts"] + 1
            if attempts >= OTP_MAX_ATTEMPTS:
                conn.execute("UPDATE auth_otps SET attempts=?, consumed_at=? WHERE id=?", (attempts, now, otp["id"]))
                return _err(429, "too_many_attempts", "验证码错误次数过多，请重新获取")
            conn.execute("UPDATE auth_otps SET attempts=? WHERE id=?", (attempts, otp["id"]))
            return _err(400, "otp_invalid", "验证码不正确", {"attempts_left": OTP_MAX_ATTEMPTS - attempts})
        if purpose == "register":
            if conn.execute(f"SELECT 1 FROM auth_accounts WHERE {channel}=?", (value,)).fetchone():
                return _err(409, "already_registered", "该账号已注册，请直接登录")
            for _ in range(8):
                user_id = "u_" + secrets.token_hex(6)
                if conn.execute("SELECT 1 FROM auth_accounts WHERE user_id=?", (user_id,)).fetchone() is None:
                    break
            else:
                raise sqlite3.OperationalError("user id collision")
            email, phone = (value, None) if channel == "email" else (None, value)
            conn.execute("INSERT INTO auth_accounts (user_id,email,phone,display_name,role,is_test,"
                         "disabled,created_at,plan,plan_until) VALUES (?,?,?,?,'user',0,0,?,'free',NULL)",
                         (user_id, email, phone, display_name, _iso_now()))
            conn.execute("UPDATE auth_otps SET consumed_at=? WHERE id=?", (now, otp["id"]))
            user_row = conn.execute("SELECT * FROM auth_accounts WHERE user_id=?", (user_id,)).fetchone()
        else:
            row = conn.execute(f"SELECT * FROM auth_accounts WHERE {channel}=?", (value,)).fetchone()
            if row is None:
                return _err(404, "not_registered", "该账号尚未注册，请先注册")
            if row["disabled"]:
                return _err(403, "account_disabled", "该账号已被停用")
            conn.execute("UPDATE auth_otps SET consumed_at=? WHERE id=?", (now, otp["id"]))
            user_row = row
    token, expires = _issue_token(user_row, secret)
    return _ok({"token": token, "expires_at": expires, "user": _public_user(user_row)})


@router.get("/me")
@_safe
def auth_me(request: Request):
    claims = _request_claims(request)
    if claims is None:
        return _unauthorized()
    with _lock:
        conn = _connection()
        _maybe_prune(conn, time.time())
        row = _claims_authorized(conn, claims)
        if row is None:
            return _unauthorized()
        user = _public_user(row)
    return _ok({"user": user, "expires_at": claims["exp"]})


@router.post("/logout")
@_safe
def logout(request: Request):
    claims = _request_claims(request)
    if claims is None:
        return _unauthorized()
    with _tx() as conn:
        if _claims_authorized(conn, claims) is None:
            return _unauthorized()
        conn.execute("INSERT OR REPLACE INTO auth_revoked (jti, exp) VALUES (?, ?)",
                     (claims["jti"], claims["exp"]))
        conn.execute("DELETE FROM auth_revoked WHERE exp <= ?", (time.time(),))
    from . import ai_access, outbound
    ai_access.clear_rejected(claims["sub"])
    outbound.clear(claims["sub"])  # leaving the account drops its outbound audit entries
    return _ok({"ok": True})


@router.post("/redeem")
@_safe
def redeem(request: Request, payload: dict = Body(...)):
    claims = _request_claims(request)
    if claims is None:
        return _unauthorized()
    if not isinstance(payload, dict) or set(payload) != {"code"}:
        return _err(400, "invalid_request", "请求参数无效")
    code = payload.get("code")
    if not isinstance(code, str) or not code.strip() or len(code) > 256:
        return _err(400, "invalid_code", "激活码无效")
    candidate, matched = code.strip().encode("utf-8"), False
    for item in _redeem_codes():
        matched |= hmac.compare_digest(candidate, item.encode("utf-8"))
    if not matched:
        return _err(400, "invalid_code", "激活码无效")
    until = (datetime.now(timezone.utc) + timedelta(days=PRO_DAYS)).isoformat(timespec="seconds")
    until = until.replace("+00:00", "Z")
    user, first_paid = None, None
    with _tx() as conn:
        row = _claims_authorized(conn, claims)
        if row is not None:
            # A legacy permanent Pro account keeps `plan_until=NULL`; old paid accounts without a
            # reliable timestamp stay unknown instead of being backfilled.
            permanent = row["plan"] == "pro" and row["plan_until"] is None
            new_until = row["plan_until"] if permanent else until
            if row["plan"] == "free" and not row["first_paid_at"]:
                first_paid = _iso_now()
            conn.execute("UPDATE auth_accounts SET plan='pro', plan_until=?, first_paid_at=COALESCE(first_paid_at, ?)"
                         " WHERE user_id=?", (new_until, first_paid, claims["sub"]))
            fresh = conn.execute("SELECT * FROM auth_accounts WHERE user_id=?", (claims["sub"],)).fetchone()
            user = _public_user(fresh)
            first_paid = fresh["first_paid_at"]
    if user is None:
        return _unauthorized()
    if first_paid:
        from . import auth_season
        auth_season._sync_first_paid(user["user_id"], first_paid)
    return _ok({"ok": True, "user": user, "plan": user["plan"], "plan_until": user["plan_until"],
                "first_paid_at": first_paid})
