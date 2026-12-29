"""Trusted subscription snapshots, server limits and study preferences."""

import json
from typing import Literal
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel, Field, field_validator

from . import ai_access, db, entitlement_policy as policy, library, usage

router = APIRouter(prefix="/v3")
# (daily model calls, private bytes). Monthly and annual plans share benefits.
LIMITS = policy.LIMITS


def is_ai_unlimited(uid) -> bool:
    return ai_access.is_ai_unlimited(uid)


def _plan_paid(plan, plan_until, now):
    return policy.decide(plan=plan, plan_until=plan_until, now=now,
                         trusted_center=False, purpose="display")["paid"]


def _benefits_view(user, now, out, unavailable=False):
    day = now.date().isoformat()
    used = user["ai_used"] if user["ai_day"] == day else 0
    return dict(plan=out["effective_plan"], plan_until=out["plan_until"],
                storage_bytes=user["storage_bytes"], storage_limit_bytes=out["storage_limit_bytes"],
                ai_limit=out["daily_limit"], ai_day=day, ai_used=used,
                ai_unlimited=out["ai_unlimited"], ai_unavailable=out["ai_unavailable"] or unavailable,
                features=dict(read=True, export=True, focus=True, strict=True,
                              multiple_sources=out["multiple_sources"], deep_model=out["deep_model"]))


def benefits(user, now, display=False, unavailable=False):
    if display:
        if unavailable or ai_access.is_rejected(user["id"]):
            state = "rejected_401" if ai_access.is_rejected(user["id"]) else "unavailable"
            out = policy.decide(plan=user["plan"], plan_until=user["plan_until"], now=now,
                                ai_unlimited=False, center_state=state, trusted_center=True,
                                purpose="display")
        else:
            snapshot = ai_access.display_snapshot(user["id"])
            if snapshot is not None:
                out = policy.decide(plan=snapshot.plan, plan_until=snapshot.plan_until, now=now,
                                    ai_unlimited=snapshot.ai_unlimited, center_state="ok",
                                    trusted_center=True, purpose="display")
            else:
                out = policy.decide(plan=user["plan"], plan_until=user["plan_until"], now=now,
                                    ai_unlimited=is_ai_unlimited(user["id"]), center_state="ok",
                                    trusted_center=False, purpose="display")
        return _benefits_view(user, now, out, unavailable)
    plan_raw, until_raw = user["plan"], user["plan_until"]
    override = ai_access.central_plan(user["id"])
    if override is not None:
        plan_raw, until_raw = override
    out = policy.decide(plan=plan_raw, plan_until=until_raw, now=now,
                        ai_unlimited=is_ai_unlimited(user["id"]), center_state="ok",
                        trusted_center=override is not None, purpose="reservation")
    return _benefits_view(user, now, out)


@router.get("/entitlements")
def entitlements(ctx=Depends(db.session_ctx)):
    conn, user = ctx
    unavailable = ai_access.refresh_display(user["id"])
    return benefits(account(conn, user["id"]), db.now(), display=True, unavailable=unavailable)


def account(conn, uid):
    return conn.execute("SELECT * FROM users WHERE id=?", (uid,)).fetchone()


def charge_ai(conn, uid):
    """Reserve one configured generation or grade inside the caller's locked user transaction."""
    if is_ai_unlimited(uid):
        return
    now = db.now()
    limit = benefits(account(conn, uid), now)["ai_limit"]
    if not usage.charge_ai(conn, uid, limit, now):
        raise HTTPException(429, "ai_quota")


def reserve_model_local(conn, uid, seconds=None):
    """Commit one local reservation inside db.tx and return its UTC billing day."""
    if is_ai_unlimited(uid):
        return None
    with db.tx(conn, uid):
        if seconds and not db.charge_voice(conn, uid, seconds):
            raise HTTPException(429, "quota_exceeded")
        charge_ai(conn, uid)
        return account(conn, uid)["ai_day"]


def reserve_model(conn, uid, seconds=None):
    """Commit before network I/O, live-checking the centre outside db.tx when configured."""
    return ai_access.reserve_guarded(conn, uid, seconds)


def refund_model_locked(conn, uid, billing_day):
    """Refund inside the caller's locked user transaction."""
    conn.execute(
        "UPDATE users SET ai_used=CASE WHEN ai_used>0 THEN ai_used-1 ELSE 0 END "
        "WHERE id=? AND ai_day=? AND ai_used>0", (uid, billing_day))


def refund_model(conn, uid, billing_day):
    """Refund a known unused reservation only inside its original UTC billing day."""
    with db.tx(conn, uid):
        refund_model_locked(conn, uid, billing_day)


def charge_storage(conn, uid, delta):
    """Apply the net byte delta inside the caller's user transaction, including reductions after expiry."""
    rejected = ai_access.request_rejected(uid)
    user = account(conn, uid)
    if rejected and ((user is not None and user["plan"] in ("pro_month", "pro_year"))
                     or ai_access.rejected_pro(uid)):
        raise HTTPException(401, "unauthorized")
    limit = benefits(user, db.now())["storage_limit_bytes"]
    if rejected:
        limit = min(limit, LIMITS["free"][1])
    if delta and not conn.execute(
        "UPDATE users SET storage_bytes=storage_bytes+? WHERE id=? AND storage_bytes>=?"
        " AND (?<=0 OR storage_bytes<=?)", (delta, uid, -delta, delta, limit - delta)
    ).rowcount:
        raise HTTPException(401 if rejected else 429,
                            "unauthorized" if rejected else "storage_quota")


class Settings(BaseModel, extra="forbid", strict=True):
    mode: Literal["gentle", "strict", "free"] = "gentle"
    minutes: int = Field(45, ge=30, le=60)
    tz: str = "Asia/Shanghai"
    source_ids: list[str] = Field(default_factory=list)
    reminder: str | None = Field(None, pattern=r"^(?:[01][0-9]|2[0-3]):[0-5][0-9]$")
    recall: bool = True
    daily_new_limit: int = Field(20, ge=0, le=500, strict=True)
    review_seconds_estimate: int = Field(45, ge=10, le=300, strict=True)

    @field_validator("tz")
    @classmethod
    def zone(cls, value):
        try:
            ZoneInfo(value)
        except (ValueError, ZoneInfoNotFoundError):
            raise ValueError("invalid_timezone")
        return value


class SettingsPatch(Settings):
    base_rev: int = Field(ge=0)


def preferences(user, now):
    raw = json.loads(user["settings_json"])
    prefs = {**Settings().model_dump(), **raw}
    if prefs.get("effective_at", "") <= db.fmt(now) and "next_tz" in prefs:
        prefs["tz"] = prefs.pop("next_tz")
        del prefs["effective_at"]
    return prefs


def planned(conn, user, prefs, now, validate=False):
    if ai_access.request_rejected(user["id"]):
        raise HTTPException(401, "unauthorized")
    ids = prefs["source_ids"]
    if validate:
        if len(set(ids)) != len(ids):
            raise HTTPException(422, "duplicate_source")
        for sid in ids:
            if "\x00" in sid or not library.sources((conn, user), sid):
                raise HTTPException(404, "source_not_found")
    if len(ids) > 1 and not benefits(user, now)["features"]["multiple_sources"]:
        if validate:
            raise HTTPException(403, "multiple_sources")
        return ids[:1]
    return ids
