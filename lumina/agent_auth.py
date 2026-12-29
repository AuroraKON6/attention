"""Run/control token verification, live membership checks and per-call quota reservation."""

from __future__ import annotations

import hashlib
import hmac
import os
import secrets
import time
from datetime import datetime, timezone

import httpx
from fastapi import HTTPException

from . import ai_access, db, entitlements
from .tokens import sign_hs256, verify_scoped

RUN_TTL = 900
CONTROL_TTL = 60
RUN_SCOPE = "agent_run"
CONTROL_SCOPE = "agent_control"


def run_secret() -> str:
    return os.getenv("LUMINA_JWT_SECRET", "").strip()


def control_secret() -> str:
    return (os.getenv("ATTENTION_AGENT_CONTROL_SECRET", "").strip()
            or os.getenv("LUMINA_JWT_SECRET", "").strip())


def token_hash(token: str) -> str:
    return hashlib.sha256(token.encode()).hexdigest()


def issue_run_token(uid: str, run_id: str, *, secret: str | None = None, ttl: int = RUN_TTL,
                    now: float | None = None) -> tuple[str, str, float]:
    key = run_secret() if secret is None else secret
    if not key:
        raise RuntimeError("agent_secret_missing")
    moment = time.time() if now is None else now
    expires = moment + ttl
    token = sign_hs256({"sub": uid, "scope": RUN_SCOPE, "run_id": run_id, "iat": int(moment),
                        "exp": expires, "jti": secrets.token_hex(8)}, key)
    return token, token_hash(token), expires


def sign_control_token(uid: str, *, secret: str | None = None, ttl: int = CONTROL_TTL,
                       now: float | None = None) -> str:
    key = control_secret() if secret is None else secret
    if not key:
        raise RuntimeError("control_secret_missing")
    moment = time.time() if now is None else now
    return sign_hs256({"sub": uid, "scope": CONTROL_SCOPE, "iat": int(moment),
                       "exp": moment + ttl, "jti": secrets.token_hex(8)}, key)


def verify_control(token: str) -> str | None:
    key = control_secret()
    if not key or len(key.encode()) < 32:
        return None
    claims = verify_scoped(token, key, CONTROL_SCOPE)
    return claims["sub"] if claims else None


def verify_run_token(token: str, run) -> dict | None:
    key = run_secret()
    if not key or run is None:
        return None
    claims = verify_scoped(token, key, RUN_SCOPE)
    if not claims:
        return None
    if not isinstance(claims.get("run_id"), str) or not hmac.compare_digest(claims["run_id"], run.run_id):
        return None
    if not hmac.compare_digest(claims["sub"], run.uid):
        return None
    digest = token_hash(token)
    if not hmac.compare_digest(digest, run.token_sha256):
        return None
    if not run.active or time.time() >= run.expires:
        return None
    return claims


def bearer_token(request) -> str:
    headers = request.headers.getlist("authorization")
    if len(headers) != 1:
        return ""
    scheme, _, token = headers[0].partition(" ")
    token = token.strip()
    if scheme.lower() != "bearer" or not token or " " in token or len(token) > 4096:
        return ""
    return token


def ai_mode() -> str:
    explicit = os.getenv("LUMINA_AI_MODE", "").strip()
    if explicit in ("custom", "relay", "local"):
        return explicit
    if any(os.getenv(name, "").strip() for name in
           ("DASHSCOPE_API_KEY", "BAILIAN_API_KEY", "OPENAI_API_KEY")):
        return "custom"
    if any(os.getenv(name, "").strip() for name in
           ("ATTENTION_AGENT_UPSTREAM_URL", "ATTENTION_RELAY_URL")):
        return "relay"
    return "local"


def upstream_config() -> tuple[str, str]:
    if ai_mode() == "custom":
        raise HTTPException(503, "agent_unavailable")
    origin = os.getenv("ATTENTION_AGENT_UPSTREAM_URL", "").strip().rstrip("/")
    token = os.getenv("ATTENTION_AGENT_UPSTREAM_TOKEN", "").strip()
    if not origin or not token:
        raise HTTPException(503, "agent_unconfigured")
    try:
        parts = origin.split("://", 1)
        if len(parts) != 2 or parts[0] not in ("http", "https") or not parts[1] or "/" in parts[1]:
            raise ValueError
    except ValueError:
        raise HTTPException(503, "agent_unconfigured") from None
    return origin, token


def _user_from_me(data) -> dict | None:
    if not isinstance(data, dict):
        return None
    user = data.get("user") if isinstance(data.get("user"), dict) else data
    if not isinstance(user, dict) or not isinstance(user.get("user_id"), str) or not user["user_id"]:
        return None
    return user


async def live_me(origin: str, token: str) -> tuple[int, dict | None]:
    """Ask the centre for the live account row. Never trusts cached desktop flags."""
    try:
        async with httpx.AsyncClient(timeout=8, follow_redirects=False, trust_env=False) as client:
            response = await client.get(origin + "/auth/me", headers={"Authorization": "Bearer " + token})
    except (httpx.HTTPError, ValueError, OSError):
        return 502, None
    if response.status_code in (401, 403):
        return 401, None
    if response.status_code != 200:
        return 502, None
    try:
        user = _user_from_me(response.json())
    except ValueError:
        return 502, None
    return (200, user) if user else (502, None)


async def live_gate(origin: str, token: str, uid: str) -> tuple[int, bool, dict | None]:
    """Re-read the live account row from the centre before every model request."""
    status, user = await live_me(origin, token)
    if status == 200 and user is not None:
        if user.get("user_id") != uid or user.get("disabled") is True:
            ai_access.mark_rejected(uid)
            return 401, False, None
        ai_access.clear_rejected(uid)
        sync_live_plan(uid, user)
        unlimited = user.get("ai_unlimited") is True
        if not (unlimited or has_live_access(user)):
            return 402, False, None
        return 0, unlimited, user
    if status in (401, 403):
        ai_access.mark_rejected(uid)
        return status, False, None
    if ai_access.is_rejected(uid):
        return 401, False, None
    return 502, False, None


def _local_plan_until(raw) -> str:
    if raw is None or raw == "":
        return db.fmt(datetime(9999, 12, 31, 23, 59, 59))
    try:
        return db.fmt(db.parse(str(raw)))
    except ValueError:
        pass
    try:
        moment = datetime.fromisoformat(str(raw).replace("Z", "+00:00"))
        if moment.tzinfo is not None:
            moment = moment.astimezone(timezone.utc).replace(tzinfo=None)
        return db.fmt(moment)
    except (ValueError, TypeError):
        return db.fmt(datetime(9999, 12, 31, 23, 59, 59))


def sync_live_plan(uid: str, live_user: dict) -> None:
    """Update the in-memory display snapshot only; never rewrite billing plan columns."""
    ai_access.update_display(uid, live_user)


def reserve_for(conn, uid: str, unlimited: bool, live_user: dict | None = None):
    """Commit one model reservation and return its denial status and UTC billing day."""
    try:
        plan = plan_until = None
        if live_user is not None:
            sync_live_plan(uid, live_user)
            snap = ai_access.live_snapshot(live_user)
            plan, plan_until = snap.plan, snap.plan_until
        bound = ai_access.bind_central_user(uid, unlimited, plan, plan_until)
        try:
            billing_day = entitlements.reserve_model_local(conn, uid)
        finally:
            ai_access.reset_central_user(bound)
    except HTTPException as exc:
        return (429 if exc.status_code == 429 else exc.status_code), None
    return 0, billing_day


def has_live_access(user: dict) -> bool:
    if user.get("ai_unlimited") is True:
        return True
    if user.get("plan") != "pro":
        return False
    return ai_access.normalise_until(user.get("plan_until")) is not None


def fresh_user_conn(uid: str):
    conn = db.connect()
    try:
        db.ensure_user(conn, uid)
        return conn
    except Exception:
        conn.close()
        raise
