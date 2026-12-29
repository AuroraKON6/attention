"""Trusted plan, daily model admission and net storage/voice races."""

from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
from datetime import timedelta
from threading import Barrier

from fastapi import HTTPException
import pytest

from conftest import A
from lumina import db, entitlements, usage
from test_v3_w3_supervision import model, patch, ready, request, rev, seed, ticket


def get(client):
    response = client.get("/v3/entitlements", headers=A)
    assert response.status_code == 200 and response.headers["cache-control"] == "private, no-store"
    return response.json()


def grant(plan, seconds):
    with closing(db.connect()) as conn:
        db.ensure_user(conn, "A")
        until = db.fmt(db.now() + timedelta(seconds=seconds)) if seconds is not None else None
        conn.execute("UPDATE users SET plan=?,plan_until=? WHERE id='A'", (plan, until))
        return until


@pytest.mark.parametrize("plan,seconds,paid", [
    ("free", None, False), ("pro_month", 1, True), ("pro_year", 7200, True), ("pro_month", -1, False),
    ("pro_year", 0, False), ("legacy", 7200, False), ("pro_year", None, False),
])
def test_effective_plan_and_no_user_upgrade(client, plan, seconds, paid):
    until = grant(plan, seconds)
    limits = get(client)
    assert limits["plan"] == (plan if paid else "free")
    assert limits["plan_until"] == until
    assert limits["features"]["read"] and limits["features"]["export"] and limits["features"]["strict"]
    assert limits["features"]["deep_model"] is paid and limits["features"]["multiple_sources"] is paid
    assert (limits["ai_limit"], limits["storage_limit_bytes"]) == entitlements.LIMITS["pro" if paid else "free"]
    assert not limits["ai_used"] and limits["ai_day"] == "2026-01-10"
    assert client.patch("/v3/entitlements", headers=A, json={"plan": "pro_year"}).status_code == 405
    assert client.get("/v3/entitlements?plan=pro_year", headers=A).status_code == 422
    patch(client, code=422, plan="pro_month")
    assert get(client) == limits


def test_multisource_order_and_expiry_keeps_data(client, clock):
    ids = [seed(sid="z"), seed(sid="a")]
    patch(client, source_ids=ids, code=403)
    grant("pro_year", 3)
    patch(client, source_ids=ids)
    assert [i["source_id"] for i in request(client, "today")["items"]] == ids
    clock.advance(days=1)
    assert [i["source_id"] for i in request(client, "today")["items"]] == ids[:1]
    assert len(client.get("/v3/sources", headers=A).json()["items"]) == 2
    assert client.get("/export/markdown", headers=A).status_code == 200
    patch(client, rev=1, mode="free")
    assert request(client, "today")["items"] == []


@pytest.mark.parametrize("resource", ["ai", "voice", "storage"])
def test_last_unit_two_connections(client, monkeypatch, resource):
    monkeypatch.setitem(entitlements.LIMITS, "free", (1, 1))
    get(client)
    with closing(db.connect()) as conn:
        conn.execute("UPDATE users SET voice_limit_sec=1 WHERE id='A'")
    together = Barrier(2)

    def compete(_):
        with closing(db.connect()) as conn:
            together.wait(3)
            if resource == "voice":
                return db.charge_voice(conn, "A", 1)
            if resource == "ai":
                return usage.charge_ai(conn, "A", 1, db.now())
            try:
                with db.tx(conn, "A"):
                    entitlements.charge_storage(conn, "A", 1)
                return True
            except HTTPException as exc:
                assert exc.status_code == 429 and exc.detail == "storage_quota"
                return False

    with ThreadPoolExecutor(2) as pool:
        assert sorted(pool.map(compete, range(2))) == [False, True]
    assert get(client)["ai_used"] == int(resource == "ai")
    assert get(client)["storage_bytes"] == int(resource == "storage")
    assert client.get("/me", headers=A).json()["voice_used_sec"] == int(resource == "voice")


def test_reduction_allowed_after_expiry_and_rollback(client, monkeypatch, clock):
    monkeypatch.setitem(entitlements.LIMITS, "free", (1, 1))
    grant("pro_month", 30)
    with closing(db.connect()) as conn:
        with db.tx(conn, "A"):
            entitlements.charge_storage(conn, "A", usage.size("嗨"))
        clock.advance(seconds=31)
        with db.tx(conn, "A"):
            entitlements.charge_storage(conn, "A", -1)
            entitlements.charge_storage(conn, "A", 0)
        assert get(client)["storage_bytes"] == 2
        with pytest.raises(HTTPException), db.tx(conn, "A"):
            entitlements.charge_storage(conn, "A", -1)
            entitlements.charge_storage(conn, "A", 1)
        assert get(client)["storage_bytes"] == 2


def test_utc_day_not_local_day_and_no_charge_for_quota_rejection(client, clock, monkeypatch):
    monkeypatch.setitem(entitlements.LIMITS, "free", (1, 5000))
    d = ready(client)
    calls = model(monkeypatch)
    payload = ticket(client, d)
    with closing(db.connect()) as conn:
        assert db.charge_voice(conn, "A", 600)
        request(client, "checkin", dict(payload, input="voice", seconds=1), 429)
        assert get(client)["ai_used"] == 0
        assert usage.charge_ai(conn, "A", 1, clock())
    request(client, "checkin", payload, 429)
    request(client, "challenge", rev(request(client, "today")), 429)
    assert not calls and get(client)["ai_used"] == 1
    clock.advance(seconds=7*3600)
    assert request(client, "today")["local_day"] == "2026-01-11"
    assert get(client)["ai_used"] == 1
    request(client, "challenge", rev(request(client, "today")), 429)
    clock.advance(seconds=8*3600)
    assert get(client)["ai_used"] == 0
    assert request(client, "checkin", ticket(client))["passed"]
    assert len(calls) == 1 and get(client)["ai_used"] == 1
    assert client.get("/me", headers=A).json()["voice_used_sec"] == 600
