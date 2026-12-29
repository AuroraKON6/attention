"""Pure entitlement decision table shared by display, reservation and relay gates.

No environment reads, database calls, I/O or ContextVar access. Callers pass the
current plan snapshot plus the result of centre validation and receive an explicit
decision they can act on.
"""

from __future__ import annotations

from datetime import datetime, timezone
import math
import re
from typing import Mapping

DAILY_FREE, DAILY_PAID = 10, 200
STORAGE_FREE, STORAGE_PAID = 100 * 1024**2, 5 * 1024**3
LIMITS = {"free": (DAILY_FREE, STORAGE_FREE), "pro": (DAILY_PAID, STORAGE_PAID)}
PRO_PLANS = ("pro", "pro_month", "pro_year")
PERMANENT_UNTIL = "9999-12-31T23:59:59.000000Z"
PURPOSES = ("display", "reservation", "relay_access")
CENTER_STATES = ("ok", "unavailable", "rejected_401", "rejected_403", "explicit_disabled")

_NUMBER = re.compile(r"^[+-]?(?:\d+(?:\.\d*)?|\.\d+)$")
_ISO_TS = re.compile(
    r"^\d{4}-\d{2}-\d{2}"
    r"(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?"
    r"(?:Z|[+-](?:[01]\d|2[0-3]):?[0-5]\d)?)?$"
)
_REJECTED = {
    "rejected_401": "reject_401", "rejected_403": "reject_401", "explicit_disabled": "reject_401",
    "unauthorized": "reject_401", "forbidden": "reject_401", "disabled": "reject_401",
    "account_disabled": "reject_401", "uid_mismatch": "reject_401",
}
_UNAVAILABLE = {"unavailable", "network", "timeout", "error", "server_5xx", "invalid_response"}


def _timestamp(value: float) -> datetime | None:
    if not math.isfinite(value):
        return None
    if value >= 1e11:
        value /= 1000.0
    try:
        return datetime.fromtimestamp(value, timezone.utc).replace(tzinfo=None)
    except (OverflowError, OSError, ValueError, TypeError):
        return None


def parse_timestamp(raw) -> datetime | None:
    """Accept strict ISO-8601 or numeric epoch timestamps; reject other formats."""
    if isinstance(raw, bool) or raw is None:
        return None
    if isinstance(raw, (int, float)):
        try:
            return _timestamp(float(raw))
        except (OverflowError, ValueError, TypeError):
            return None
    if not isinstance(raw, str):
        return None
    text = raw.strip()
    if not text:
        return None
    if _NUMBER.fullmatch(text):
        try:
            return _timestamp(float(text))
        except (OverflowError, ValueError, TypeError):
            return None
    if not _ISO_TS.fullmatch(text):
        return None
    source = text[:-1] + "+00:00" if text.endswith("Z") else text
    try:
        moment = datetime.fromisoformat(source)
        if moment.tzinfo is not None:
            moment = moment.astimezone(timezone.utc).replace(tzinfo=None)
        return moment
    except (ValueError, OverflowError, OSError, TypeError):
        return None


def _fmt(moment: datetime) -> str:
    return moment.strftime("%Y-%m-%dT%H:%M:%S.%fZ")


def _now(now) -> datetime:
    if isinstance(now, datetime):
        return now.astimezone(timezone.utc).replace(tzinfo=None) if now.tzinfo else now
    return datetime.now(timezone.utc).replace(tzinfo=None)


def _empty(raw) -> bool:
    return raw is None or (isinstance(raw, str) and not raw.strip())


def normalise_until(raw, now=None) -> str | None:
    """None/empty is permanent; strict ISO-8601 or numeric timestamps must be in the future."""
    if _empty(raw):
        return PERMANENT_UNTIL
    moment = parse_timestamp(raw)
    if moment is None or moment <= _now(now):
        return None
    return _fmt(moment)


def _input(data: Mapping, name: str, default=None):
    value = data.get(name, default)
    return default if value is None and default is not None else value


def decide(inputs: Mapping | None = None, /, **overrides) -> dict:
    """Evaluate the frozen truth table.

    Inputs: plan, plan_until, now, ai_unlimited, center_state, trusted_center, purpose.
    Outputs: effective_plan, plan_until, paid, daily_limit, storage_limit_bytes,
    ai_unlimited, ai_unavailable, multiple_sources, deep_model, decision.
    """
    data = {**dict(inputs), **overrides} if isinstance(inputs, Mapping) else dict(overrides)
    plan = data.get("plan")
    raw_until = data.get("plan_until")
    now = _now(data.get("now"))
    unlimited = data.get("ai_unlimited") is True
    trusted = data.get("trusted_center", True) is True
    purpose = data.get("purpose") or "display"
    if purpose not in PURPOSES:
        purpose = "display"
    state = str(data.get("center_state") or "ok").strip().lower()
    storage_free = LIMITS["free"][1]

    def rejected_out():
        return {"effective_plan": "free", "plan_until": None, "paid": False, "daily_limit": 0,
                "storage_limit_bytes": storage_free, "ai_unlimited": False, "ai_unavailable": True,
                "multiple_sources": False, "deep_model": False, "decision": "reject_401"}

    if state in _REJECTED:
        return rejected_out()
    unavailable = state in _UNAVAILABLE or state not in ("ok",) and state not in _REJECTED
    if unavailable and trusted:
        daily = 0 if purpose == "display" else LIMITS["free"][0]
        return {"effective_plan": "free", "plan_until": None, "paid": False, "daily_limit": daily,
                "storage_limit_bytes": storage_free, "ai_unlimited": False, "ai_unavailable": True,
                "multiple_sources": False, "deep_model": False, "decision": "free_fallback"}

    raw_plan = plan if isinstance(plan, str) else None
    paid = False
    moment = None if _empty(raw_until) else parse_timestamp(raw_until)
    if raw_plan in PRO_PLANS:
        if _empty(raw_until):
            paid = raw_plan == "pro"  # legacy pro without expiry stays permanent
        else:
            paid = moment is not None and moment > now
    if paid:
        effective_plan = "pro_month" if raw_plan == "pro" else raw_plan
    else:
        effective_plan = "free"
    daily, storage = LIMITS["pro" if paid else "free"]
    numeric = not isinstance(raw_until, str) or (raw_until.strip() != "" and _NUMBER.fullmatch(raw_until.strip()))
    if moment is not None and numeric:
        until_out = _fmt(moment)
    elif isinstance(raw_until, str) and raw_until.strip():
        until_out = raw_until
    elif paid:
        until_out = PERMANENT_UNTIL
    else:
        until_out = None
    if purpose == "relay_access":
        decision = "allow" if (paid or unlimited) else "free_fallback"
    else:
        decision = "allow"
    return {"effective_plan": effective_plan, "plan_until": until_out, "paid": paid,
            "daily_limit": daily, "storage_limit_bytes": storage, "ai_unlimited": unlimited,
            "ai_unavailable": False, "multiple_sources": paid, "deep_model": paid or unlimited,
            "decision": decision}


evaluate = decide
