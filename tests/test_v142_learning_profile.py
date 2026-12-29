"""Learning stage gate: read-only reads, strict writes and old settings compatibility."""

import json
import time
from contextlib import closing

import pytest
from fastapi.testclient import TestClient

from conftest import A, B
from lumina import db, entitlements
from lumina.app import create_app
from lumina.tokens import sign_hs256

URL = "/v3/settings/learning-profile"
DEFAULT = {"learning_stage": "general", "paper_suite_enabled": False}
STUDY_KEYS = set(entitlements.Settings.model_fields)
STUDY = {"mode": "strict", "minutes": 30, "tz": "UTC", "source_ids": ["s1"], "reminder": "08:00",
         "recall": False, "daily_new_limit": 7, "review_seconds_estimate": 60}


def row(uid):
    with closing(db.connect()) as conn:
        found = conn.execute("SELECT * FROM users WHERE id=?", (uid,)).fetchone()
    return dict(found) if found else None


def seed(uid="A", settings=None, **columns):
    with closing(db.connect()) as conn:
        db.ensure_user(conn, uid)
        fields = {"settings_json": json.dumps(settings if settings is not None else {}, ensure_ascii=False),
                  **columns}
        sql = "UPDATE users SET " + ",".join(f"{key}=?" for key in fields) + " WHERE id=?"
        conn.execute(sql, (*fields.values(), uid))


def study_days(uid="A"):
    with closing(db.connect()) as conn:
        return [dict(r) for r in conn.execute("SELECT * FROM study_days WHERE user_id=? ORDER BY local_day", (uid,))]


def test_get_defaults_without_creating_user_or_writing(client, monkeypatch):
    assert client.get(URL, headers=A).json() == DEFAULT
    assert row("A") is None

    seed("A", {"learning_profile": {"learning_stage": "undergrad", "paper_suite_enabled": True}})
    before = row("A")

    def forbidden(*args, **kwargs):
        raise AssertionError("read path must not write")

    monkeypatch.setattr(db, "tx", forbidden)
    monkeypatch.setattr(db, "ensure_user", forbidden)
    assert client.get(URL, headers=A).json() == {"learning_stage": "undergrad", "paper_suite_enabled": True}
    assert row("A") == before


@pytest.mark.parametrize("raw", [
    "not json", "", "null", "[]", '{"learning_profile": null}',
    '{"learning_profile": {"learning_stage": "college", "paper_suite_enabled": false}}',
    '{"learning_profile": {"learning_stage": "undergrad"}}',
    '{"learning_profile": {"learning_stage": "undergrad", "paper_suite_enabled": 1}}',
    '{"learning_profile": {"learning_stage": "general", "paper_suite_enabled": true}}',
    '{"learning_profile": {"learning_stage": "undergrad", "paper_suite_enabled": true, "extra": 1}}',
])
def test_get_corrupt_profile_falls_back_to_defaults(client, raw):
    seed("A", {"learning_profile": {"learning_stage": "undergrad", "paper_suite_enabled": True}})
    with closing(db.connect()) as conn:
        conn.execute("UPDATE users SET settings_json=? WHERE id='A'", (raw,))
    before = row("A")
    res = client.get(URL, headers=A)
    assert res.status_code == 200 and res.json() == DEFAULT
    assert row("A") == before


def test_get_never_rolls_month_or_touches_usage(client, clock):
    settings = {**STUDY, "first_paid_at": "2026-01-01T00:00:00Z", "learning_profile": {
        "learning_stage": "grad_research", "paper_suite_enabled": True}}
    seed("A", settings, quota_month="2020-01", voice_used_sec=123, ai_day="2020-01-01",
         ai_used=5, storage_bytes=99, settings_rev=7)
    before = row("A")
    assert before["quota_month"] == "2020-01" and before["voice_used_sec"] == 123
    res = client.get(URL, headers=A)
    assert res.status_code == 200
    assert res.json() == {"learning_stage": "grad_research", "paper_suite_enabled": True}
    assert row("A") == before


def test_patch_stages_preserves_settings_rev_usage_and_study_days(client, clock):
    settings = {**STUDY, "first_paid_at": "2026-01-01T00:00:00Z", "activation_reporting": True,
                "custom": {"nested": [1, 2]}}
    seed("A", settings, quota_month="2020-01", voice_used_sec=321, ai_day="2020-01-01",
         ai_used=9, storage_bytes=42, settings_rev=5)
    with closing(db.connect()) as conn:
        conn.execute("INSERT INTO study_days(user_id,local_day,tz,mode,items_json,rev) VALUES (?,?,?,?,?,?)",
                     ("A", "2026-01-10", "Asia/Shanghai", "strict", '[{"kind":"record"}]', 3))
    days_before = study_days("A")
    cases = [
        ("general", False), ("middle_high", False), ("exam_self", False),
        ("undergrad", False), ("undergrad", True), ("grad_research", False), ("grad_research", True),
    ]
    for stage, enabled in cases:
        expected = {"learning_stage": stage, "paper_suite_enabled": enabled}
        res = client.patch(URL, headers=A, json=expected)
        assert res.status_code == 200, res.text
        assert res.json() == expected
        stored = row("A")
        body = json.loads(stored["settings_json"])
        assert body["learning_profile"] == expected
        for key, value in {**settings, "learning_profile": expected}.items():
            assert body[key] == value
        assert stored["settings_rev"] == 5
        assert stored["quota_month"] == "2020-01" and stored["voice_used_sec"] == 321
        assert stored["ai_day"] == "2020-01-01" and stored["ai_used"] == 9 and stored["storage_bytes"] == 42
        assert stored["plan"] == "free" and stored["plan_until"] is None
        assert study_days("A") == days_before
        assert client.get(URL, headers=A).json() == expected

    fresh = client.patch(URL, headers={"X-User-Id": "C"},
                         json={"learning_stage": "undergrad", "paper_suite_enabled": True})
    assert fresh.status_code == 200
    created = row("C")
    assert created["settings_rev"] == 0 and created["quota_month"] == db.now().strftime("%Y-%m")
    assert json.loads(created["settings_json"]) == {
        "learning_profile": {"learning_stage": "undergrad", "paper_suite_enabled": True}}


@pytest.mark.parametrize("stage", ["general", "middle_high", "exam_self"])
def test_patch_rejects_paper_suite_outside_university(client, stage):
    seed("A", {"learning_profile": {"learning_stage": "undergrad", "paper_suite_enabled": True}})
    before = row("A")
    res = client.patch(URL, headers=A, json={"learning_stage": stage, "paper_suite_enabled": True})
    assert res.status_code == 422 and res.json() == {"detail": "invalid_learning_profile"}
    assert row("A") == before


@pytest.mark.parametrize("payload", [
    {"learning_stage": "undergrad"},
    {"paper_suite_enabled": True},
    {"learning_stage": "undergrad", "paper_suite_enabled": 1},
    {"learning_stage": "undergrad", "paper_suite_enabled": 0},
    {"learning_stage": "undergrad", "paper_suite_enabled": "true"},
    {"learning_stage": "undergrad", "paper_suite_enabled": None},
    {"learning_stage": "UNDERGRAD", "paper_suite_enabled": True},
    {"learning_stage": "undergrad ", "paper_suite_enabled": True},
    {"learning_stage": "college", "paper_suite_enabled": False},
    {"learning_stage": 1, "paper_suite_enabled": True},
    {"learning_stage": None, "paper_suite_enabled": True},
    {"learning_stage": "undergrad", "paper_suite_enabled": True, "extra": 1},
    {"learning_stage": "undergrad", "paper_suite_enabled": True, "base_rev": 0},
    [],
])
def test_patch_rejects_strict_type_extra_and_missing_fields(client, payload):
    seed("A", {"learning_profile": {"learning_stage": "undergrad", "paper_suite_enabled": True}}, settings_rev=3)
    before = row("A")
    res = client.patch(URL, headers=A, json=payload)
    assert res.status_code == 422, res.text
    assert res.json() == {"detail": "invalid_request"}
    assert row("A") == before


def test_tenants_isolated_and_me_adds_profile_without_extra_fields(client):
    seed("A", STUDY)
    seed("B", STUDY)
    a = client.patch(URL, headers=A, json={"learning_stage": "undergrad", "paper_suite_enabled": True})
    assert a.status_code == 200
    a_stored = row("A")["settings_json"]
    b = client.patch(URL, headers=B, json={"learning_stage": "general", "paper_suite_enabled": False})
    assert b.status_code == 200
    assert row("A")["settings_json"] == a_stored
    assert client.get(URL, headers=A).json() == {"learning_stage": "undergrad", "paper_suite_enabled": True}
    assert client.get(URL, headers=B).json() == DEFAULT

    me = client.get("/me", headers=A)
    assert me.status_code == 200
    body = me.json()
    assert body["learning_profile"] == {"learning_stage": "undergrad", "paper_suite_enabled": True}
    assert body["user_id"] == "A" and body["plan"] == "free" and "features" in body
    ent = client.get("/v3/entitlements", headers=A)
    assert ent.status_code == 200 and "learning_profile" not in ent.json()

    with closing(db.connect()) as conn:
        conn.execute("UPDATE users SET settings_json='broken' WHERE id='A'")
    assert client.get("/me", headers=A).json()["learning_profile"] == DEFAULT


def test_study_settings_matches_main_f0e0840_keys_and_excludes_learning_profile(client):
    profile = {"learning_stage": "undergrad", "paper_suite_enabled": True}
    extra = {"first_paid_at": "2026-01-01T00:00:00Z", "activation_reporting": False,
             "custom": {"nested": [1, 2]}}
    seed("A", {**STUDY, **extra, "learning_profile": profile}, settings_rev=2)
    res = client.get("/v3/study/settings", headers=A)
    assert res.status_code == 200
    body = res.json()
    assert set(body) == {"settings", "rev"}
    assert set(body["settings"]) == STUDY_KEYS | {"first_paid_at", "activation_reporting", "custom"}
    assert "learning_profile" not in body["settings"]
    assert body["rev"] == 2
    assert {key: body["settings"][key] for key in STUDY} == STUDY
    stored = row("A")
    assert stored["settings_rev"] == 2 and json.loads(stored["settings_json"])["learning_profile"] == profile

    patched = client.patch("/v3/study/settings", headers=A,
                           json={"base_rev": 2, "minutes": 50, "recall": True, "reminder": None})
    assert patched.status_code == 200, patched.text
    out = patched.json()
    assert set(out["settings"]) == STUDY_KEYS | {"first_paid_at", "activation_reporting", "custom"}
    assert "learning_profile" not in out["settings"] and out["rev"] == 3
    assert out["settings"]["minutes"] == 50 and out["settings"]["recall"] is True
    assert out["settings"]["mode"] == "strict" and out["settings"]["first_paid_at"] == extra["first_paid_at"]
    after = row("A")
    saved = json.loads(after["settings_json"])
    assert after["settings_rev"] == 3
    assert saved["learning_profile"] == profile
    assert saved["first_paid_at"] == extra["first_paid_at"]
    assert saved["custom"] == extra["custom"]
    stale = client.patch("/v3/study/settings", headers=A, json={"base_rev": 2, "minutes": 45})
    assert stale.status_code == 409 and stale.json()["detail"] == "revision_conflict"
    assert row("A")["settings_rev"] == 3

    # Timezone PATCH mirrors f0e0840's exact key set (minus learning_profile), including legacy mirrors.
    zoned = client.patch("/v3/study/settings", headers=A, json={"base_rev": 3, "tz": "UTC"})
    assert zoned.status_code == 200, zoned.text
    zbody = zoned.json()
    assert set(zbody["settings"]) == STUDY_KEYS | {
        "first_paid_at", "activation_reporting", "custom", "next_tz", "effective_at"}
    assert "learning_profile" not in zbody["settings"]
    assert zbody["settings"]["next_tz"] == "UTC" and zbody["rev"] == 4
    zsaved = json.loads(row("A")["settings_json"])
    assert zsaved["learning_profile"] == profile and zsaved["custom"] == extra["custom"]
    assert set(zsaved) == set(zbody["settings"]) | {"learning_profile"}

    fresh = client.get("/v3/study/settings", headers={"X-User-Id": "F"})
    assert fresh.status_code == 200
    assert set(fresh.json()["settings"]) == STUDY_KEYS and fresh.json()["rev"] == 0


def test_jwt_gate_and_tenant_identity_for_profile_routes(tmp_path, monkeypatch):
    monkeypatch.setenv("LUMINA_DB", str(tmp_path / "jwt.sqlite3"))
    secret = "v142-secret"
    monkeypatch.setenv("LUMINA_JWT_SECRET", secret)
    token = sign_hs256({"sub": "A", "exp": time.time() + 3600}, secret)
    auth = {"Authorization": f"Bearer {token}", "X-User-Id": "B"}
    with TestClient(create_app()) as client:
        assert client.get(URL, headers=A).status_code == 401
        assert client.patch(URL, headers=A, json=DEFAULT).status_code == 401
        assert client.get(URL, headers={"Authorization": "Bearer bad", "X-User-Id": "A"}).status_code == 401
        assert client.get(URL, headers=auth).json() == DEFAULT
        assert row("A") is None and row("B") is None
        res = client.patch(URL, headers=auth, json={"learning_stage": "undergrad", "paper_suite_enabled": True})
        assert res.status_code == 200 and res.json() == {"learning_stage": "undergrad", "paper_suite_enabled": True}
        assert row("B") is None
        assert client.get(URL, headers=auth).json() == {"learning_stage": "undergrad", "paper_suite_enabled": True}
        me = client.get("/me", headers=auth)
        assert me.status_code == 200 and me.json()["user_id"] == "A"
        assert me.json()["learning_profile"] == {"learning_stage": "undergrad", "paper_suite_enabled": True}
