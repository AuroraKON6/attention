"""Live AI entitlement checks for requests and background jobs.

Desktop environment flags and verified request credentials are kept only in
process memory; request credentials are never persisted by background jobs.
Display snapshots are strictly isolated from the local billing plan column.
"""

from __future__ import annotations

from contextvars import ContextVar
from dataclasses import dataclass
import os
from threading import Lock

import httpx

from . import entitlement_policy as policy

_CENTRAL_USER: ContextVar["CentralGrant | None"] = ContextVar("lumina_central_user", default=None)
_REQUEST_AUTHORITY: ContextVar["RequestAuthority | None"] = ContextVar(
    "lumina_request_authority", default=None)
_REQUEST_LIVE: ContextVar["RequestLive | None"] = ContextVar("lumina_request_live", default=None)
_DISPLAY: dict[str, "DisplaySnapshot"] = {}
_DISPLAY_LOCK = Lock()
_REJECTED: set[str] = set()
_REJECTED_PRO: set[str] = set()
_REJECTED_LOCK = Lock()


@dataclass(frozen=True)
class RequestAuthority:
    uid: str
    token: str
    center: str


@dataclass(frozen=True)
class CentralGrant:
    uid: str
    ai_unlimited: bool
    plan: str | None
    plan_until: str | None


@dataclass(frozen=True)
class DisplaySnapshot:
    plan: str
    plan_until: str | None
    ai_unlimited: bool
    daily_limit: int


@dataclass(frozen=True)
class RequestLive:
    uid: str
    user: dict | None
    rejected: bool


def capture_authority(request, uid: str) -> RequestAuthority | None:
    from . import agent_auth
    token = agent_auth.bearer_token(request)
    if not token:
        return None
    center = os.getenv("ATTENTION_AUTH_CENTER_URL", "").strip().rstrip("/")
    return RequestAuthority(uid, token, center)


def bind_request_authority(authority: RequestAuthority | None):
    return _REQUEST_AUTHORITY.set(authority)


def reset_request_authority(token) -> None:
    _REQUEST_AUTHORITY.reset(token)


def bind_request_live(live: RequestLive | None):
    return _REQUEST_LIVE.set(live)


def reset_request_live(token) -> None:
    _REQUEST_LIVE.reset(token)


def clear_request_live() -> None:
    _REQUEST_LIVE.set(None)


def mark_rejected(uid: str, was_pro: bool = False) -> None:
    if isinstance(uid, str) and uid:
        if not was_pro:
            snapshot = display_snapshot(uid)
            was_pro = bool(snapshot is not None and snapshot.daily_limit >= policy.DAILY_PAID)
        with _REJECTED_LOCK:
            _REJECTED.add(uid)
            if was_pro:
                _REJECTED_PRO.add(uid)


def clear_rejected(uid: str) -> None:
    if isinstance(uid, str) and uid:
        with _REJECTED_LOCK:
            _REJECTED.discard(uid)
            _REJECTED_PRO.discard(uid)


def rejected_pro(uid: object) -> bool:
    if not isinstance(uid, str) or not uid:
        return False
    with _REJECTED_LOCK:
        return uid in _REJECTED_PRO


def is_rejected(uid: object) -> bool:
    if not isinstance(uid, str) or not uid:
        return False
    with _REJECTED_LOCK:
        return uid in _REJECTED


def request_rejected(uid: object) -> bool:
    if not isinstance(uid, str) or not uid:
        return False
    cached = _REQUEST_LIVE.get()
    return bool(cached is not None and cached.uid == uid and cached.rejected)


def _active_user() -> str:
    return os.getenv("LUMINA_AUTH_USER_ID", "").strip()


def normalise_until(raw) -> str | None:
    """None/empty is permanent; strict ISO-8601 or numeric timestamps must be in the future."""
    from . import db
    return policy.normalise_until(raw, db.now())


def live_snapshot(live_user: dict) -> DisplaySnapshot:
    from . import db
    out = policy.decide(plan=live_user.get("plan"), plan_until=live_user.get("plan_until"),
                        now=db.now(), ai_unlimited=live_user.get("ai_unlimited") is True,
                        center_state="ok", trusted_center=True, purpose="display")
    until = out["plan_until"]
    if out["paid"] and until is None:
        until = policy.PERMANENT_UNTIL
    elif not out["paid"]:
        until = None
    return DisplaySnapshot(out["effective_plan"], until, out["ai_unlimited"], out["daily_limit"])


def live_daily_limit(live_user: dict) -> int:
    return live_snapshot(live_user).daily_limit


def update_display(uid: str, live_user: dict) -> None:
    snapshot = live_snapshot(live_user)
    with _DISPLAY_LOCK:
        _DISPLAY[uid] = snapshot


def cache_display(uid: str, unlimited: bool) -> None:
    """Compatibility helper: update only the in-memory display snapshot."""
    with _DISPLAY_LOCK:
        snapshot = _DISPLAY.get(uid)
        if snapshot is None:
            _DISPLAY[uid] = DisplaySnapshot("free", None, bool(unlimited), 10)
        else:
            _DISPLAY[uid] = DisplaySnapshot(
                snapshot.plan, snapshot.plan_until, bool(unlimited), snapshot.daily_limit)


def clear_display(uid: str) -> None:
    with _DISPLAY_LOCK:
        _DISPLAY.pop(uid, None)


def display_snapshot(uid: object) -> DisplaySnapshot | None:
    if not isinstance(uid, str) or not uid:
        return None
    with _DISPLAY_LOCK:
        return _DISPLAY.get(uid)


def bind_central_user(uid: str, ai_unlimited: bool, plan: str | None = None,
                      plan_until=None):
    """Authoritative live plan and unlimited flag for one request or reservation."""
    from . import db
    grant_plan = grant_until = None
    if plan is not None:
        out = policy.decide(plan=plan, plan_until=plan_until, now=db.now(),
                            ai_unlimited=bool(ai_unlimited), center_state="ok",
                            trusted_center=False, purpose="reservation")
        if out["paid"]:
            grant_plan = out["effective_plan"]
            grant_until = out["plan_until"] if out["plan_until"] is not None else policy.PERMANENT_UNTIL
        else:
            grant_plan = "free"
    return _CENTRAL_USER.set(CentralGrant(uid, bool(ai_unlimited), grant_plan, grant_until))


def reset_central_user(token) -> None:
    _CENTRAL_USER.reset(token)


def is_ai_unlimited(uid: object) -> bool:
    if not isinstance(uid, str) or not uid:
        return False
    central = _CENTRAL_USER.get()
    if central is not None:
        return central.uid == uid and central.ai_unlimited
    active = _active_user()
    return bool(active) and uid == active and os.getenv("LUMINA_AI_UNLIMITED", "").strip() == "1"


def central_plan(uid: object) -> tuple[str, str | None] | None:
    if not isinstance(uid, str) or not uid:
        return None
    central = _CENTRAL_USER.get()
    if central is not None and central.uid == uid and central.plan is not None:
        return central.plan, central.plan_until
    return None


def display_ai_unlimited(uid: object) -> bool:
    snapshot = display_snapshot(uid)
    if snapshot is not None:
        return snapshot.ai_unlimited
    return is_ai_unlimited(uid)


def reset_display_cache() -> None:
    with _DISPLAY_LOCK:
        _DISPLAY.clear()
    with _REJECTED_LOCK:
        _REJECTED.clear()
        _REJECTED_PRO.clear()


def _central_token() -> str:
    return (os.getenv("ATTENTION_AUTH_CENTER_TOKEN", "").strip()
            or os.getenv("ATTENTION_AGENT_UPSTREAM_TOKEN", "").strip())


_REJECTED_CODES = {"disabled", "account_disabled", "invalid_token", "unauthorized", "token_revoked"}


def _center_url(authority: RequestAuthority | None) -> str:
    raw = authority.center if authority is not None else os.getenv("ATTENTION_AUTH_CENTER_URL", "")
    return raw.strip().rstrip("/")


def trusted_center(authority: RequestAuthority | None = None) -> bool:
    """True only with a real centre credential configuration (never a bare BYOK bearer)."""
    if _center_url(authority) and _central_token():
        return True
    return bool(os.getenv("ATTENTION_AUTH_DB", "").strip()
                or os.getenv("ATTENTION_AUTH_SECRET", "").strip())


def _rejected_payload(data) -> bool:
    if not isinstance(data, dict):
        return False
    if data.get("disabled") is True:
        return True
    if any(data.get(key) in _REJECTED_CODES for key in ("detail", "code", "error")):
        return True
    user = data.get("user")
    return isinstance(user, dict) and user.get("disabled") is True


def _unavailable(uid: str) -> tuple[None, bool]:
    return (None, True) if is_rejected(uid) else (None, False)


def _center_decision(state: str) -> dict:
    from . import db
    return policy.decide(now=db.now(), center_state=state, trusted_center=True,
                         purpose="reservation")


def _reject(uid: str, state: str) -> tuple[None, bool]:
    out = _center_decision(state)
    if out["decision"] == "reject_401":
        mark_rejected(uid)
        return None, True
    return _unavailable(uid)


def live_account_status(uid: str, authority: RequestAuthority | None = None) -> tuple[dict | None, bool]:
    """Resolve the live account and whether the identity was explicitly rejected.

    Remote /auth/me checks only use centre credentials; a local sidecar JWT from
    the incoming request is never forwarded to the remote centre. Explicit
    rejections are sticky per uid until a fresh 200 verification or reset.
    """
    from . import auth_server, db
    if authority is not None and authority.uid != uid:
        return _reject(uid, "uid_mismatch")
    cached = _REQUEST_LIVE.get()
    if cached is not None and cached.uid == uid:
        return cached.user, cached.rejected
    center = _center_url(authority)
    central = _central_token()
    user = None
    rejected = False
    if center and central:
        try:
            with httpx.Client(timeout=8, follow_redirects=False, trust_env=False) as client:
                response = client.get(center + "/auth/me", headers={"Authorization": "Bearer " + central})
        except (httpx.HTTPError, ValueError, OSError):
            return _reject(uid, "unavailable")
        if response.status_code in (401, 403):
            return _reject(uid, "rejected_401" if response.status_code == 401 else "rejected_403")
        if response.status_code != 200:
            return _reject(uid, "unavailable")
        try:
            data = response.json()
        except ValueError:
            return _reject(uid, "unavailable")
        if _rejected_payload(data):
            explicit = (isinstance(data, dict) and (data.get("disabled") is True or
                        (isinstance(data.get("user"), dict) and data["user"].get("disabled") is True)))
            return _reject(uid, "explicit_disabled" if explicit else "rejected_401")
        if not isinstance(data, dict):
            return _reject(uid, "unavailable")
        user = data.get("user") if isinstance(data.get("user"), dict) else data
    else:
        token = authority.token if authority is not None else central
        if not token:
            return _reject(uid, "unavailable")
        user = auth_server.verify_bearer(token)
        if not isinstance(user, dict):
            return _reject(uid, "rejected_401")
        if user.get("disabled") is True:
            return _reject(uid, "explicit_disabled")
    if not isinstance(user, dict) or user.get("disabled") is True:
        return _reject(uid, "explicit_disabled" if isinstance(user, dict) else "rejected_401")
    if user.get("user_id") != uid:
        return _reject(uid, "uid_mismatch")
    out = policy.decide(plan=user.get("plan"), plan_until=user.get("plan_until"), now=db.now(),
                        ai_unlimited=user.get("ai_unlimited") is True, center_state="ok",
                        trusted_center=True, purpose="reservation")
    if out["decision"] == "reject_401":
        return _reject(uid, "rejected_401")
    clear_rejected(uid)
    return user, rejected


def live_for_request(uid: str, authority: RequestAuthority | None = None) -> tuple[dict | None, bool]:
    user, rejected = live_account_status(uid, authority)
    if rejected:
        clear_display(uid)
    elif user is not None:
        update_display(uid, user)
    return user, rejected


def refresh_display(uid: str) -> bool:
    """Refresh display-only snapshot outside any db write lock.

    Returns True when the account is rejected/unavailable (fail-closed).
    Never writes the local billing users table.
    """
    if not _center_url(None) or not _central_token():
        if is_rejected(uid):
            clear_display(uid)
            return True
        return False
    user, rejected = live_account_status(uid)
    if rejected or user is None:
        clear_display(uid)
        return True
    update_display(uid, user)
    return False


def live_account(uid: str, authority: RequestAuthority | None = None) -> dict | None:
    """Resolve a background worker's account without inheriting request ContextVars."""
    return live_account_status(uid, authority)[0]


def reserve_live(conn, uid: str, authority: RequestAuthority | None = None, seconds=None) -> str | None:
    """Refresh centre entitlement outside db.tx, then reserve under a per-call plan grant."""
    from fastapi import HTTPException
    from . import db, entitlements
    if authority is not None and not trusted_center(authority):
        return entitlements.reserve_model_local(conn, uid, seconds)
    central_configured = authority is not None or bool(_central_token())
    user, rejected = live_account_status(uid, authority)
    if rejected:
        clear_display(uid)
        raise HTTPException(401, "unauthorized")
    plan = plan_until = None
    if user is not None:
        update_display(uid, user)
        unlimited = user.get("ai_unlimited") is True
        snap = live_snapshot(user)
        plan, plan_until = snap.plan, snap.plan_until
    elif central_configured:
        out = policy.decide(now=db.now(), center_state="unavailable", trusted_center=True,
                            purpose="reservation")
        unlimited, plan, plan_until = out["ai_unlimited"], out["effective_plan"], out["plan_until"]
    else:
        unlimited = entitlements.is_ai_unlimited(uid)
    bound = bind_central_user(uid, unlimited, plan, plan_until)
    try:
        return entitlements.reserve_model_local(conn, uid, seconds)
    finally:
        reset_central_user(bound)


def reserve_cloud(conn, uid: str, authority: RequestAuthority | None = None, seconds=None) -> str | None:
    """Reserve one cloud model call, always live-checking when a trusted centre is configured."""
    from . import entitlements
    if not trusted_center(authority):
        return entitlements.reserve_model_local(conn, uid, seconds)
    return reserve_live(conn, uid, authority, seconds)


def reserve_guarded(conn, uid: str, seconds=None) -> str | None:
    from . import entitlements
    authority = _REQUEST_AUTHORITY.get()
    if authority is not None and authority.uid != uid:
        authority = None
    if not trusted_center(authority):
        return entitlements.reserve_model_local(conn, uid, seconds)
    return reserve_live(conn, uid, authority, seconds)


def check_live(uid: str, authority: RequestAuthority | None = None) -> dict | None:
    """Revalidate an already reserved background call without charging it twice."""
    from fastapi import HTTPException
    if authority is not None and not trusted_center(authority):
        return None
    if authority is None and not _central_token():
        return None
    user, rejected = live_account_status(uid, authority)
    if rejected:
        clear_display(uid)
        raise HTTPException(401, "unauthorized")
    if user is None:
        raise HTTPException(401, "unauthorized")
    update_display(uid, user)
    return user
