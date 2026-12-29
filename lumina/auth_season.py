"""Season membership, one-time BYOK unlock, exit reasons and first-payment activation (V14-27/28).

Everything here lives in the independent auth database; the learning eight-table schema is never
touched. A season is an absolute 90-day deadline that never stacks, permanent Pro is never
downgraded, and `first_paid_at` is written exactly once (unknown stays unknown).
"""

from contextlib import closing
import hmac
import json
import os
from pathlib import Path
import re
import sqlite3
from datetime import datetime, timedelta, timezone

from fastapi import APIRouter, Depends, Request
from fastapi.responses import JSONResponse

from . import auth_accounts as accounts, db
from .auth_server import _err, _ok, _request_claims, _safe

SEASON_DAYS = 90
ACTIVATION_WINDOW_H = 168
REASONS = ("exam_finished", "not_useful", "too_expensive", "other")
SEASON_ID = re.compile(r"^[A-Za-z0-9_-]{1,64}$")
COLUMNS = (("byok_unlocked_at", "TEXT"), ("first_paid_at", "TEXT"), ("season_cancel_reason", "TEXT"),
           ("season_cancelled_at", "TEXT"), ("season_redemptions", "TEXT NOT NULL DEFAULT '[]'"))
router = APIRouter(prefix="/auth")
learning = APIRouter(prefix="/v3")


def migrate(conn: sqlite3.Connection) -> None:
    """Add this wave's columns to auth_accounts only; existing rows keep their defaults."""
    present = {row[1] for row in conn.execute("PRAGMA table_info(auth_accounts)")}
    for name, ddl in COLUMNS:
        if name not in present:
            conn.execute(f"ALTER TABLE auth_accounts ADD COLUMN {name} {ddl}")


def _now() -> datetime:
    return datetime.now(timezone.utc)


def _iso(moment: datetime) -> str:
    return moment.isoformat(timespec="seconds").replace("+00:00", "Z")


def _parse(value):
    try:
        return datetime.fromisoformat(value.replace("Z", "+00:00"))
    except (TypeError, ValueError, AttributeError):
        return None


def _matches(value, codes) -> bool:
    return isinstance(value, str) and any(hmac.compare_digest(value, item) for item in codes)


def _dev_code(value: str) -> bool:
    return os.getenv("ATTENTION_AUTH_DEV_OTP", "").strip() == "1" and bool(value)


def _season_codes():
    raw = os.getenv("ATTENTION_SEASON_REDEEM_CODES", "")
    if not raw.strip():
        raw = os.getenv("ATTENTION_PRO_REDEEM_CODES", "")
    values = [item.strip() for item in raw.split(",") if item.strip()]
    if _dev_code("1"):
        values.append("ATTENTION-SEASON-TEST")
    return values


def _byok_codes():
    values = [item.strip() for item in os.getenv("ATTENTION_BYOK_REDEEM_CODES", "").split(",") if item.strip()]
    if _dev_code("1"):
        values.append("ATTENTION-BYOK-TEST")
    return values


def _redemptions(row) -> list[dict]:
    try:
        data = json.loads(row["season_redemptions"] or "[]")
    except (ValueError, TypeError):
        return []
    return data if isinstance(data, list) else []


def _mark_first_paid(conn, row, now: str) -> bool:
    """Record the free→paid moment once; an account already paid without it stays `unknown`."""
    if row["plan"] != "free" or row["first_paid_at"]:
        return False
    conn.execute("UPDATE auth_accounts SET first_paid_at=? WHERE user_id=? AND first_paid_at IS NULL",
                 (now, row["user_id"]))
    return True


@router.post("/season/redeem")
@_safe
def season_redeem(request: Request, payload: dict = None):
    claims = _request_claims(request)
    if claims is None:
        return _err(401, "unauthorized", "未登录或会话已失效", headers={"WWW-Authenticate": "Bearer"})
    if (not isinstance(payload, dict) or set(payload) != {"code", "season_id"}
            or not isinstance(payload["code"], str) or not isinstance(payload["season_id"], str)
            or not SEASON_ID.fullmatch(payload["season_id"])):
        return _err(400, "invalid_request", "请求参数无效")
    code = payload["code"].strip()
    if not code or len(code) > 256 or not _matches(code, _season_codes()):
        return _err(400, "invalid_code", "激活码无效")
    now, first = _now(), None
    fresh = None
    with accounts._tx() as conn:
        row = accounts._claims_authorized(conn, claims)
        if row is None:
            return _err(401, "unauthorized", "未登录或会话已失效", headers={"WWW-Authenticate": "Bearer"})
        history = _redemptions(row)
        first = next((item for item in history if item.get("season_id") == payload["season_id"]
                      and isinstance(item, dict)), None)
        if first is not None:  # the same season never stacks: its first absolute deadline is kept
            if first.get("canceled_at"):
                return _err(409, "season_canceled", "该赛季已取消，无法重复兑换")
            first_until = _parse(first.get("plan_until"))
            if first_until is None or first_until <= now:
                return _err(410, "season_expired", "该赛季已结束")
        else:
            until = _iso(now + timedelta(days=SEASON_DAYS))
            permanent = row["plan"] == "pro" and row["plan_until"] is None
            if not permanent:  # a permanent Pro account is never downgraded to a dated season
                conn.execute("UPDATE auth_accounts SET plan='pro',plan_until=? WHERE user_id=?",
                             (until, row["user_id"]))
            history.append(dict(season_id=payload["season_id"], redeemed_at=_iso(now), plan_until=until))
            conn.execute("UPDATE auth_accounts SET season_redemptions=? WHERE user_id=?",
                         (json.dumps(history, ensure_ascii=False), row["user_id"]))
            _mark_first_paid(conn, row, _iso(now))
        fresh = conn.execute("SELECT * FROM auth_accounts WHERE user_id=?", (row["user_id"],)).fetchone()
    if fresh["first_paid_at"]:
        _sync_first_paid(fresh["user_id"], fresh["first_paid_at"])
    return _ok({"ok": True, "user": accounts._public_user(fresh), "plan_until": fresh["plan_until"],
                "repeated": first is not None, "first_paid_at": fresh["first_paid_at"]})


@router.post("/byok/redeem")
@_safe
def byok_redeem(request: Request, payload: dict = None):
    """Unlock the learner's own key only: no Pro, no cloud quota, no relay grant."""
    claims = _request_claims(request)
    if claims is None:
        return _err(401, "unauthorized", "未登录或会话已失效", headers={"WWW-Authenticate": "Bearer"})
    code = payload.get("code") if isinstance(payload, dict) else None
    if (not isinstance(payload, dict) or set(payload) != {"code"} or not isinstance(code, str)
            or len(code) > 256 or not _matches(code.strip(), _byok_codes())):
        return _err(400, "invalid_code", "激活码无效")
    now = _iso(_now())
    with accounts._tx() as conn:
        row = accounts._claims_authorized(conn, claims)
        if row is None:
            return _err(401, "unauthorized", "未登录或会话已失效", headers={"WWW-Authenticate": "Bearer"})
        if not row["byok_unlocked_at"]:
            conn.execute("UPDATE auth_accounts SET byok_unlocked_at=? WHERE user_id=? AND byok_unlocked_at IS NULL",
                         (now, row["user_id"]))
        fresh = conn.execute("SELECT * FROM auth_accounts WHERE user_id=?", (row["user_id"],)).fetchone()
    return _ok({"ok": True, "byok_unlocked": True, "byok_unlocked_at": fresh["byok_unlocked_at"],
                "user": accounts._public_user(fresh)})


@router.post("/season/cancel")
@_safe
def season_cancel(request: Request, payload: dict = None):
    """Leave the season now; a bad or missing reason never blocks the cancellation itself."""
    claims = _request_claims(request)
    if claims is None:
        return _err(401, "unauthorized", "未登录或会话已失效", headers={"WWW-Authenticate": "Bearer"})
    reason = payload.get("reason") if isinstance(payload, dict) else None
    recorded = isinstance(reason, str) and reason in REASONS  # no free text is ever stored
    now = _iso(_now())
    with accounts._tx() as conn:
        row = accounts._claims_authorized(conn, claims)
        if row is None:
            return _err(401, "unauthorized", "未登录或会话已失效", headers={"WWW-Authenticate": "Bearer"})
        seasonal = bool(_redemptions(row)) or row["plan"] != "pro"
        if seasonal and not (row["plan"] == "pro" and row["plan_until"] is None):
            conn.execute("UPDATE auth_accounts SET plan='free',plan_until=NULL WHERE user_id=?", (row["user_id"],))
            history = _redemptions(row)
            if history:  # a canceled season id can never be redeemed again into a free account
                marked = [dict(item, canceled_at=now) if isinstance(item, dict) and not item.get("canceled_at")
                          else item for item in history]
                conn.execute("UPDATE auth_accounts SET season_redemptions=? WHERE user_id=?",
                             (json.dumps(marked, ensure_ascii=False), row["user_id"]))
        if recorded:
            conn.execute("UPDATE auth_accounts SET season_cancel_reason=?,season_cancelled_at=? WHERE user_id=?",
                         (reason, now, row["user_id"]))
        fresh = conn.execute("SELECT * FROM auth_accounts WHERE user_id=?", (row["user_id"],)).fetchone()
    return _ok({"ok": True, "user": accounts._public_user(fresh), "feedback_recorded": recorded,
                "cancelled_until": fresh["plan_until"]})


def _learning_configured() -> bool:
    return bool(os.getenv("LUMINA_DATABASE_URL") or os.getenv("LUMINA_DB")
                or Path(db.DEFAULT_DB).exists())


def _sync_first_paid(uid, value):
    """Read-only mirror into the learning profile: `first_paid_at` is server-written, never by the client."""
    if not value or not _learning_configured():
        return
    try:
        with closing(db.connect()) as conn, db.tx(conn, uid):
            db.ensure_user(conn, uid)
            row = conn.execute("SELECT settings_json FROM users WHERE id=?", (uid,)).fetchone()
            settings = json.loads(row["settings_json"])
            if settings.get("first_paid_at") != value:
                settings["first_paid_at"] = value
                conn.execute("UPDATE users SET settings_json=?,settings_rev=settings_rev+1 WHERE id=?",
                             (json.dumps(settings, ensure_ascii=False), uid))
    except Exception:  # the learning profile is a mirror; the auth database remains the source of truth
        return


def _auth_first_paid(uid):
    """(first_paid_at, found): found is False without an auth database or an account row."""
    if not os.getenv("ATTENTION_AUTH_DB", "").strip():
        return None, False
    try:
        with accounts._lock:
            row = accounts._connection().execute("SELECT first_paid_at FROM auth_accounts WHERE user_id=?",
                                                 (uid,)).fetchone()
    except Exception:
        return None, False
    if row is None:
        return None, False
    return row["first_paid_at"], True


def first_paid_at(uid):
    """`first_paid_at` from the auth database, or None when no auth database is configured."""
    return _auth_first_paid(uid)[0]


@learning.get("/activation")
def activation(request: Request, ctx=Depends(db.session_ctx)):
    """Local 168-hour activation: own-material answers inside the window; nothing is uploaded."""
    conn, user = ctx
    uid = user["id"]
    paid, found = _auth_first_paid(uid)
    if paid:
        _sync_first_paid(uid, paid)
    settings = json.loads(conn.execute("SELECT settings_json FROM users WHERE id=?", (uid,)).fetchone()["settings_json"])
    if not found:  # no auth DB/account yet: read the server-written read-only mirror in the learning profile
        mirror = settings.get("first_paid_at")
        paid = mirror if isinstance(mirror, str) and mirror.strip() else None
    now = _now()
    start = _parse(paid)
    if start is None:
        return {"activated": False, "eligible": False, "first_paid_at": paid or "unknown", "unknown": True,
                "own_material_answer_count": 0, "reporting_enabled": settings.get("activation_reporting") is True,
                "window_end": None}
    window_end = start + timedelta(hours=ACTIVATION_WINDOW_H)
    from . import evidence
    rows = conn.execute(
        "SELECT r.reviewed_at,r.evidence_json FROM review_logs r JOIN nodes n ON n.id=r.node_id AND n.user_id=r.user_id"
        " JOIN sources s ON s.id=n.source_id AND s.owner_id=r.user_id WHERE r.user_id=?", (uid,)).fetchall()
    count = 0
    for row in rows:
        moment = _parse(row["reviewed_at"])
        if moment is None or not (start <= moment < window_end):
            continue
        record = evidence.load(row["evidence_json"])
        if record.get("assisted") is False and isinstance(record.get("objective_pass"), bool):
            count += 1
    eligible = now >= window_end
    return {"activated": bool(eligible and count), "eligible": eligible, "first_paid_at": paid,
            "unknown": False, "own_material_answer_count": count,
            "reporting_enabled": settings.get("activation_reporting") is True, "window_end": _iso(window_end)}


@learning.post("/activation/reporting")
def set_reporting(payload: dict, ctx=Depends(db.session_ctx)):
    """Reporting is opt-in and off by default; declining never disables the computation above."""
    conn, user = ctx
    if not isinstance(payload, dict) or set(payload) != {"enabled"} or type(payload["enabled"]) is not bool:
        return JSONResponse({"detail": "invalid_request"}, 422)
    with db.tx(conn, user["id"]):
        row = conn.execute("SELECT settings_json FROM users WHERE id=?", (user["id"],)).fetchone()
        settings = json.loads(row["settings_json"])
        settings["activation_reporting"] = payload["enabled"]
        conn.execute("UPDATE users SET settings_json=?,settings_rev=settings_rev+1 WHERE id=?",
                     (json.dumps(settings, ensure_ascii=False), user["id"]))
    return {"reporting_enabled": payload["enabled"]}
