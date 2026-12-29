"""Learning stage gate stored additively in users.settings_json."""

import json
from typing import Literal

from fastapi import APIRouter, Header, HTTPException
from pydantic import BaseModel

from . import db

router = APIRouter(prefix="/v3")

STAGES = ("general", "middle_high", "exam_self", "undergrad", "grad_research")
PAPER_STAGES = ("undergrad", "grad_research")
DEFAULT = {"learning_stage": "general", "paper_suite_enabled": False}


class Profile(BaseModel, extra="forbid", strict=True):
    learning_stage: Literal["general", "middle_high", "exam_self", "undergrad", "grad_research"]
    paper_suite_enabled: bool


def default_profile():
    return dict(DEFAULT)


def parse_profile(raw):
    """Return a safe profile from stored settings_json or a settings mapping."""
    if isinstance(raw, str):
        try:
            data = json.loads(raw)
        except (TypeError, ValueError):
            data = None
    else:
        data = raw if isinstance(raw, dict) else None
    stored = data.get("learning_profile") if isinstance(data, dict) else None
    if (isinstance(stored, dict)
            and set(stored) == {"learning_stage", "paper_suite_enabled"}
            and stored.get("learning_stage") in STAGES
            and type(stored.get("paper_suite_enabled")) is bool
            and (not stored["paper_suite_enabled"] or stored["learning_stage"] in PAPER_STAGES)):
        return {"learning_stage": stored["learning_stage"],
                "paper_suite_enabled": stored["paper_suite_enabled"]}
    return default_profile()


def of_user(user):
    """Read the profile from a user row without issuing another query."""
    try:
        raw = user["settings_json"]
    except (KeyError, IndexError, TypeError):
        return default_profile()
    return parse_profile(raw)


def _settings_object(raw):
    if isinstance(raw, str):
        try:
            data = json.loads(raw)
        except (TypeError, ValueError):
            return {}
    else:
        data = raw
    return data if isinstance(data, dict) else {}


@router.get("/settings/learning-profile")
def get_profile(x_user_id: str = Header(alias="X-User-Id")):
    conn = db.connect()
    try:
        with db.read_tx(conn):
            row = conn.execute("SELECT settings_json FROM users WHERE id=?", (x_user_id,)).fetchone()
            raw = row["settings_json"] if row is not None else None
    finally:
        conn.close()
    return parse_profile(raw)


@router.patch("/settings/learning-profile")
def patch_profile(p: Profile, x_user_id: str = Header(alias="X-User-Id")):
    if p.paper_suite_enabled and p.learning_stage not in PAPER_STAGES:
        raise HTTPException(422, "invalid_learning_profile")
    profile = p.model_dump()
    conn = db.connect()
    try:
        with db.tx(conn, x_user_id):
            conn.execute(
                "INSERT INTO users (id,plan,quota_month,voice_limit_sec,avatar_json) VALUES (?,?,?,?,?)"
                " ON CONFLICT(id) DO NOTHING",
                (x_user_id, "free", db.now().strftime("%Y-%m"), db.FREE_VOICE_SEC,
                 json.dumps(db.DEFAULT_AVATAR, ensure_ascii=False)))
            row = conn.execute("SELECT settings_json FROM users WHERE id=?", (x_user_id,)).fetchone()
            settings = _settings_object(row["settings_json"] if row is not None else None)
            settings["learning_profile"] = {"learning_stage": profile["learning_stage"],
                                            "paper_suite_enabled": profile["paper_suite_enabled"]}
            conn.execute("UPDATE users SET settings_json=? WHERE id=?",
                         (json.dumps(settings, ensure_ascii=False), x_user_id))
    finally:
        conn.close()
    return profile
