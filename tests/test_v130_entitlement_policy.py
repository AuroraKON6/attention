"""v1.3.0 frozen entitlement decision table and its display/reservation callers."""
from __future__ import annotations

from datetime import datetime
import math

import pytest

from lumina import ai_access, auth_server, db, entitlement_policy as policy, entitlements


NOW = datetime(2026, 1, 10, 9, 0, 0)
FUTURE = "2030-01-01T00:00:00Z"
PAST = "2020-01-01T00:00:00Z"
FREE_STORAGE = 100 * 1024**2
PAID_STORAGE = 5 * 1024**3


def _decide(**overrides):
    values = {"plan": "free", "plan_until": None, "now": NOW, "ai_unlimited": False,
              "center_state": "ok", "trusted_center": True, "purpose": "display"}
    values.update(overrides)
    return policy.decide(values)


def _expected(effective="free", until=None, paid=False, daily=10, storage=FREE_STORAGE,
              unlimited=False, unavailable=False, multiple=False, deep=False, decision="allow"):
    return {"effective_plan": effective, "plan_until": until, "paid": paid, "daily_limit": daily,
            "storage_limit_bytes": storage, "ai_unlimited": unlimited, "ai_unavailable": unavailable,
            "multiple_sources": multiple, "deep_model": deep, "decision": decision}


def test_paid_plans_require_future_expiry_except_legacy_pro_permanent():
    for plan, effective in (("pro", "pro_month"), ("pro_month", "pro_month"), ("pro_year", "pro_year")):
        for purpose in ("display", "reservation", "relay_access"):
            assert _decide(plan=plan, plan_until=FUTURE, purpose=purpose) == _expected(
                effective, FUTURE, True, 200, PAID_STORAGE, multiple=True, deep=True)
        assert _decide(plan=plan, plan_until="", purpose="display") == (
            _expected("pro_month", policy.PERMANENT_UNTIL, True, 200, PAID_STORAGE, multiple=True, deep=True)
            if plan == "pro" else _expected())
        assert _decide(plan=plan, plan_until="   ", purpose="display") == (
            _expected("pro_month", policy.PERMANENT_UNTIL, True, 200, PAID_STORAGE, multiple=True, deep=True)
            if plan == "pro" else _expected())
    assert _decide(plan="pro", plan_until=None) == _expected(
        "pro_month", policy.PERMANENT_UNTIL, True, 200, PAID_STORAGE, multiple=True, deep=True)
    for plan in ("pro_month", "pro_year"):
        assert _decide(plan=plan, plan_until=None) == _expected()
        assert _decide(plan=plan, plan_until="") == _expected()


def test_expired_invalid_unknown_and_boundary_dates_are_free():
    for plan in ("pro", "pro_month", "pro_year"):
        for raw in (PAST, "2026-01-10T09:00:00", "2099-99-99", "not-a-date", True, math.inf, -1):
            out = _decide(plan=plan, plan_until=raw)
            assert out["paid"] is False and out["effective_plan"] == "free"
            assert out["daily_limit"] == 10 and out["storage_limit_bytes"] == FREE_STORAGE
            assert out["multiple_sources"] is False and out["deep_model"] is False
            assert out["decision"] == "allow"
    for plan in ("free", "legacy", "", None, 123):
        out = _decide(plan=plan, plan_until=FUTURE, purpose="relay_access")
        assert out["paid"] is False and out["effective_plan"] == "free"
        assert out["decision"] == "free_fallback"
    for raw in (1893456000, 1893456000000, "1893456000"):
        numeric = _decide(plan="pro_month", plan_until=raw)
        assert numeric["paid"] is True and numeric["plan_until"] == "2030-01-01T00:00:00.000000Z"
        assert "9999" not in numeric["plan_until"]
        expired = _decide(plan="pro_month", plan_until=raw, now=datetime(2030, 1, 1, 0, 0, 1))
        assert expired["paid"] is False and expired["daily_limit"] == 10
    assert _decide(plan="pro_month", plan_until="2099-01-01")["paid"] is True
    out = _decide(plan="pro_month", plan_until=PAST, purpose="display")
    assert out["plan_until"] == PAST and out["paid"] is False


def test_unlimited_is_independent_from_plan_and_relay_membership():
    free_unlimited = _decide(plan="free", ai_unlimited=True)
    assert free_unlimited == _expected(unlimited=True, deep=True)
    for purpose in ("reservation", "relay_access"):
        out = _decide(plan="free", ai_unlimited=True, purpose=purpose)
        assert out["effective_plan"] == "free" and out["paid"] is False
        assert out["daily_limit"] == 10 and out["multiple_sources"] is False
        assert out["ai_unlimited"] is True and out["deep_model"] is True
        assert out["decision"] == "allow"
    paid_unlimited = _decide(plan="pro_year", plan_until=FUTURE, ai_unlimited=True)
    assert paid_unlimited["paid"] is True and paid_unlimited["effective_plan"] == "pro_year"
    assert paid_unlimited["daily_limit"] == 200 and paid_unlimited["storage_limit_bytes"] == PAID_STORAGE
    assert paid_unlimited["multiple_sources"] is True and paid_unlimited["deep_model"] is True
    assert paid_unlimited["ai_unlimited"] is True


@pytest.mark.parametrize("state", ["rejected_401", "rejected_403", "explicit_disabled"])
def test_explicit_center_rejections_fail_closed_everywhere(state):
    for purpose in ("display", "reservation", "relay_access"):
        out = _decide(plan="pro_year", plan_until=FUTURE, ai_unlimited=True,
                      center_state=state, purpose=purpose)
        assert out == _expected(daily=0, decision="reject_401", unavailable=True)


def test_center_unavailable_display_and_reservation_fail_closed():
    display = _decide(plan="pro_year", plan_until=FUTURE, ai_unlimited=True,
                      center_state="unavailable", purpose="display")
    assert display == _expected(daily=0, unavailable=True, decision="free_fallback")
    reservation = _decide(plan="pro_year", plan_until=FUTURE, ai_unlimited=True,
                          center_state="unavailable", purpose="reservation")
    assert reservation == _expected(daily=10, unavailable=True, decision="free_fallback")
    relay = _decide(plan="pro_year", plan_until=FUTURE, ai_unlimited=True,
                    center_state="unavailable", purpose="relay_access")
    assert relay == _expected(daily=10, unavailable=True, decision="free_fallback")
    unknown = _decide(plan="pro_month", plan_until=FUTURE, center_state="bogus")
    assert unknown["ai_unavailable"] is True and unknown["paid"] is False


def test_untrusted_center_keeps_local_plan_and_local_unlimited():
    paid = _decide(plan="pro_month", plan_until=FUTURE, center_state="unavailable",
                   trusted_center=False, purpose="display")
    assert paid["paid"] is True and paid["ai_unavailable"] is False
    assert paid["effective_plan"] == "pro_month" and paid["daily_limit"] == 200
    free = _decide(plan="free", center_state="unavailable", trusted_center=False, purpose="reservation")
    assert free["effective_plan"] == "free" and free["ai_unavailable"] is False
    unlimited = _decide(plan="free", ai_unlimited=True, center_state="unavailable",
                        trusted_center=False, purpose="relay_access")
    assert unlimited["ai_unlimited"] is True and unlimited["decision"] == "allow"


def test_limits_normalisation_and_positional_mapping_input():
    assert policy.LIMITS == {"free": (10, FREE_STORAGE), "pro": (200, PAID_STORAGE)}
    assert policy.LIMITS is entitlements.LIMITS
    assert policy.normalise_until(None, NOW) == policy.PERMANENT_UNTIL
    assert policy.normalise_until("", NOW) == policy.PERMANENT_UNTIL
    assert policy.normalise_until(FUTURE, NOW) == "2030-01-01T00:00:00.000000Z"
    assert policy.normalise_until(PAST, NOW) is None
    assert policy.normalise_until("bad", NOW) is None
    mapped = {"plan": "pro_month", "plan_until": FUTURE, "now": NOW, "ai_unlimited": False,
              "center_state": "ok", "trusted_center": True, "purpose": "display"}
    assert policy.decide(mapped)["paid"] is True
    assert policy.decide(mapped, purpose="relay_access")["decision"] == "allow"


def test_live_snapshot_and_relay_membership_use_policy():
    permanent = ai_access.live_snapshot({"plan": "pro", "plan_until": None, "ai_unlimited": False})
    assert (permanent.plan, permanent.daily_limit) == ("pro_month", 200)
    assert permanent.plan_until == policy.PERMANENT_UNTIL
    month_empty = ai_access.live_snapshot({"plan": "pro_month", "plan_until": None})
    assert (month_empty.plan, month_empty.plan_until, month_empty.daily_limit) == ("free", None, 10)
    month_future = ai_access.live_snapshot({"plan": "pro_month", "plan_until": FUTURE})
    assert month_future.plan == "pro_month" and month_future.daily_limit == 200
    free_unlimited = ai_access.live_snapshot({"plan": "free", "ai_unlimited": True})
    assert (free_unlimited.plan, free_unlimited.daily_limit, free_unlimited.ai_unlimited) == ("free", 10, True)
    assert auth_server.has_pro_access({"plan": "pro", "plan_until": None}) is True
    assert auth_server.has_pro_access({"plan": "pro", "plan_until": FUTURE}) is True
    assert auth_server.has_pro_access({"plan": "pro", "plan_until": PAST}) is False
    assert auth_server.has_pro_access({"plan": "pro_month", "plan_until": None}) is False
    assert auth_server.has_pro_access({"plan": "free", "ai_unlimited": True}) is True
    assert auth_server.has_pro_access({"plan": "free", "ai_unlimited": False}) is False


def test_benefits_display_unavailable_rejected_and_local_paid(monkeypatch):
    day = NOW.date().isoformat()
    user = {"id": "u_policy", "plan": "pro_month", "plan_until": db.fmt(NOW.replace(year=2030)),
            "storage_bytes": 321, "ai_used": 7, "ai_day": day}
    local = entitlements.benefits(user, NOW, display=True, unavailable=False)
    assert local["plan"] == "pro_month" and local["ai_limit"] == 200
    assert local["storage_limit_bytes"] == PAID_STORAGE and local["ai_unavailable"] is False
    assert local["features"] == {"read": True, "export": True, "focus": True, "strict": True,
                                 "multiple_sources": True, "deep_model": True}
    unavailable = entitlements.benefits(user, NOW, display=True, unavailable=True)
    assert unavailable["plan"] == "free" and unavailable["plan_until"] is None
    assert unavailable["ai_limit"] == 0 and unavailable["ai_unlimited"] is False
    assert unavailable["ai_unavailable"] is True and unavailable["storage_limit_bytes"] == FREE_STORAGE
    assert unavailable["features"]["multiple_sources"] is False and unavailable["features"]["deep_model"] is False
    assert all(unavailable["features"][key] for key in ("read", "export", "focus", "strict"))
    assert unavailable["storage_bytes"] == 321 and unavailable["ai_used"] == 7
    assert ai_access.display_snapshot("u_policy") is None
    monkeypatch.setattr(ai_access, "is_rejected", lambda uid: uid == "u_policy")
    rejected = entitlements.benefits(user, NOW, display=True)
    assert rejected["plan"] == "free" and rejected["ai_limit"] == 0 and rejected["ai_unavailable"] is True
