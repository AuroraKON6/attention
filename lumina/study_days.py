"""Server-local study dates, serialized per user on both databases."""

import json
import re
import unicodedata
from datetime import UTC, date
from typing import Literal

from fastapi import APIRouter, Depends, Header, HTTPException, Query, Response
from pydantic import BaseModel, Field, field_validator

from . import db, entitlements as rights, library, schedule, study_activity
from .documents import conflict

router = APIRouter(prefix="/v3/study")
router.include_router(study_activity.router)

REFLECTION_STATES = ("great", "steady", "calm", "tired", "stressed")
REFLECTION_LIMIT = 280
DAY_PATTERN = re.compile(r"^\d{4}-\d{2}-\d{2}$")


class OpenDay(BaseModel, extra="forbid"):
    pass


class Revision(BaseModel, extra="forbid", strict=True):
    local_day: str
    base_rev: int = Field(ge=1)


class Focus(Revision):
    action: Literal["start", "stop"]


class Record(Revision):
    text: str = Field(min_length=1, max_length=4000)


class Progress(Revision):
    item_id: str
    through: int


def clean_reflection_text(value):
    """Return the trimmed 1..280 code-point plain text, or None when invalid."""
    if not isinstance(value, str):
        return None
    if any(unicodedata.category(ch) == "Cc" or ch in "\u2028\u2029" for ch in value):
        return None
    text = value.strip()
    if not 1 <= len(text) <= REFLECTION_LIMIT:
        return None
    return text


class Reflection(Revision):
    state: Literal["great", "steady", "calm", "tired", "stressed"]
    text: str

    @field_validator("text")
    @classmethod
    def plain_text(cls, value):
        cleaned = clean_reflection_text(value)
        if cleaned is None:
            raise ValueError("invalid_reflection_text")
        return cleaned


def reflection_of(items):
    """Read the last valid stored reflection object without trusting corrupted JSON."""
    if not isinstance(items, list):
        return None
    found = None
    for item in items:
        if not isinstance(item, dict) or item.get("kind") != "reflection":
            continue
        state, updated = item.get("state"), item.get("updated_at")
        text = clean_reflection_text(item.get("text"))
        if state in REFLECTION_STATES and text is not None and isinstance(updated, str) and updated:
            found = {"state": state, "text": text, "updated_at": updated}
    return found


def decode(row):
    d = dict(row)
    d["items"] = json.loads(d.pop("items_json"))
    d["quiz"] = json.loads(d.pop("quiz_json"))
    return d


def save(conn, d):
    d["rev"] += 1
    conn.execute("UPDATE study_days SET mode=?,items_json=?,focus_sec=?,focus_started_at=?,"
                 "quiz_node_id=?,quiz_json=?,checked_at=?,rev=? WHERE user_id=? AND local_day=?",
                 (d["mode"], json.dumps(d["items"], ensure_ascii=False), d["focus_sec"], d["focus_started_at"],
                  d["quiz_node_id"], json.dumps(d["quiz"], ensure_ascii=False), d["checked_at"],
                  d["rev"], d["user_id"], d["local_day"]))


def view(d, now):
    result = {k: d[k] for k in ("local_day", "tz", "mode", "rev", "checked_at")}
    quiz = d["quiz"]
    state = quiz.get("state", "none")
    if state in ("pending", "grading") and quiz["expires_at"] <= db.fmt(now):
        state = "expired"
    if d["mode"] == "strict" and state == "none" and (schedule.complete(d) or (quiz.get("carry") and not schedule.tasks(d))):
        state = "ready"
    raw_items = d["items"] if isinstance(d["items"], list) else []
    reflection = reflection_of(raw_items)
    items = [i for i in raw_items
             if not (isinstance(i, dict) and i.get("kind") == "reflection")
             and (d["mode"] != "free" or not isinstance(i, dict) or "item_id" not in i)]
    running = bool(d["focus_started_at"]) and now < schedule.midnight(d["local_day"], d["tz"])
    return dict(result, items=items, focus_sec=d["focus_sec"] + schedule.elapsed(d, now), running=running,
                quiz_state=state, reflection=reflection)


def current(conn, uid, now):
    user = rights.account(conn, uid)
    prefs = rights.preferences(user, now)
    today = schedule.local_day(now, prefs["tz"])
    row = conn.execute("SELECT * FROM study_days WHERE user_id=? ORDER BY local_day DESC LIMIT 1", (uid,)).fetchone()
    last = decode(row) if row else None
    if last and now >= schedule.midnight(last["local_day"], last["tz"]):
        if last["focus_started_at"]:
            last["focus_sec"] += schedule.elapsed(last, now)
            last["focus_started_at"] = None
            save(conn, last)
        return user, prefs, today, None, last
    day = last if last and last["local_day"] == today else None
    if day and not day["checked_at"] and day["mode"] != "free":
        allowed = rights.planned(conn, user, prefs, now)
        if any(i["source_id"] not in allowed and i["through"] < i["to"] for i in schedule.tasks(day)):
            align(conn, user, prefs, day, now)
    return user, prefs, today, day, last


def checked(conn, uid, p, now):
    _, _, today, d, last = current(conn, uid, now)
    if p.local_day != today or not d or p.base_rev != d["rev"]:
        return conflict(last or {"rev": 0})
    return d


def align(conn, user, prefs, d, now, previous=None):
    d["mode"] = prefs["mode"]
    d["quiz_node_id"] = None
    d["quiz"] = {"carry": d["quiz"].get("carry")}
    if d["mode"] != "free":
        ids = rights.planned(conn, user, prefs, now)
        d["items"] = schedule.plan(conn, user["id"], ids, prefs["minutes"], d, previous)
        if d["mode"] == "gentle" and schedule.complete(d):
            d["checked_at"] = db.fmt(now)
    save(conn, d)


def settings_view(prefs):
    """Mirror main@f0e0840: return all stored study preferences except v1.4.2 learning_profile."""
    return {key: value for key, value in prefs.items() if key != "learning_profile"}


@router.get("/settings")
def settings(ctx=Depends(db.session_ctx)):
    prefs = rights.preferences(ctx[1], db.now())
    return {"settings": settings_view(prefs), "rev": ctx[1]["settings_rev"]}


@router.patch("/settings")
def patch(p: rights.SettingsPatch, ctx=Depends(db.session_ctx)):
    conn, uid = ctx[0], ctx[1]["id"]
    with db.tx(conn, uid):
        now = db.now()
        user, prefs, today, d, _ = current(conn, uid, now)
        if user["settings_rev"] != p.base_rev:
            return conflict({"rev": user["settings_rev"]})
        changes = p.model_dump(exclude_unset=True, exclude={"base_rev"})
        if "tz" in changes:
            tz = changes.pop("tz")
            prefs.update(next_tz=tz, effective_at=db.fmt(schedule.midnight(today, prefs["tz"])))
        prefs.update(changes)
        if "source_ids" in changes:
            rights.planned(conn, user, prefs, now, validate=True)
        if d and not d["checked_at"] and changes.keys() & {"minutes", "mode", "source_ids"}:
            align(conn, user, prefs, d, now)
        conn.execute("UPDATE users SET settings_json=?,settings_rev=settings_rev+1 WHERE id=?", (json.dumps(prefs), uid))
        return {"settings": settings_view(prefs), "rev": p.base_rev + 1}


@router.post("/today")
def today(payload: OpenDay | None = None, ctx=Depends(db.session_ctx)):
    conn, uid = ctx[0], ctx[1]["id"]
    with db.tx(conn, uid):
        now = db.now()
        user, prefs, date_key, d, last = current(conn, uid, now)
        if not d:
            if last and date_key <= last["local_day"]:
                return conflict(last, "timezone_overlap")
            conn.execute("INSERT INTO study_days(user_id,local_day,tz,mode) VALUES (?,?,?,?)",
                         (uid, date_key, prefs["tz"], prefs["mode"]))
            d = decode(conn.execute("SELECT * FROM study_days WHERE user_id=? AND local_day=?", (uid, date_key)).fetchone())
            d["rev"] = 0
            d["quiz"]["carry"] = schedule.carry_quiz(last)
            align(conn, user, prefs, d, now, last)
        elif d["mode"] != "free" and not d["checked_at"] and not schedule.tasks(d):
            ids = rights.planned(conn, user, prefs, now)
            if any(next(schedule.segments(conn, uid, sid), None) for sid in ids):
                align(conn, user, prefs, d, now)
        return view(d, now)


@router.get("/days")
def days(start: date = Query(alias="from"), to: date = Query(), cursor: str | None = None,
         limit: int = library.LIMIT, ctx=Depends(db.session_ctx)):
    if start > to:
        raise HTTPException(422, "invalid_range")
    rows = ctx[0].execute("SELECT * FROM study_days WHERE user_id=? AND local_day BETWEEN ? AND ? ORDER BY local_day",
                          (ctx[1]["id"], start.isoformat(), to.isoformat()))
    now = db.now()
    return library.page([view(decode(r), now) for r in rows], cursor, limit, lambda d: (d["local_day"],))


def change(ctx, p):
    conn, uid = ctx[0], ctx[1]["id"]
    with db.tx(conn, uid):
        now = db.now()
        d = checked(conn, uid, p, now)
        if isinstance(d, Response):
            return d
        if isinstance(p, Focus):
            if (p.action == "stop") != bool(d["focus_started_at"]):
                return conflict(d, "focus_state")
            if d["quiz"].get("state") in ("pending", "grading"):
                d["quiz"]["state"] = "expired"
            d["focus_sec"] += schedule.elapsed(d, now)
            d["focus_started_at"] = db.fmt(now) if p.action == "start" else None
        elif isinstance(p, Record):
            if d["mode"] != "free" or not p.text.strip():
                return conflict(d, "record_unavailable")
            d["items"].append(dict(kind="record", text=p.text.strip(), at=db.fmt(now)))
        else:
            first = next((i for i in schedule.tasks(d) if i["through"] < i["to"]), None)
            if d["mode"] == "free" or d["checked_at"] or not first or p.item_id != first["item_id"]:
                return conflict(d, "item_order")
            if not first["through"] < p.through <= first["to"]:
                raise HTTPException(422, "invalid_progress")
            schedule.advance(conn, uid, first, p.through)
            if d["mode"] == "gentle" and schedule.complete(d):
                d["checked_at"] = db.fmt(now)
        save(conn, d)
        return view(d, now)


def _reflection_tz(conn, uid, requested, now):
    """Resolve the effective timezone with SELECT-only SQL (never touches users rows)."""
    if requested:
        found = study_activity.zone(requested)
        if found:
            return requested.strip(), found
    row = conn.execute("SELECT settings_json FROM users WHERE id=?", (uid,)).fetchone()
    raw = ""
    if row is not None:
        try:
            raw = row["settings_json"] or "{}"
        except (KeyError, IndexError, TypeError):
            raw = "{}"
    try:
        saved = json.loads(raw)
        prefs = {**rights.Settings().model_dump(), **saved} if isinstance(saved, dict) else rights.Settings().model_dump()
    except (TypeError, ValueError):
        prefs = rights.Settings().model_dump()
    if isinstance(prefs.get("effective_at"), str) and prefs.get("effective_at", "") <= db.fmt(now) and "next_tz" in prefs:
        prefs["tz"] = prefs.pop("next_tz")
    name = prefs.get("tz") if isinstance(prefs.get("tz"), str) else ""
    found = study_activity.zone(name)
    if found:
        return name.strip(), found
    for fallback in ("Asia/Shanghai", "UTC"):
        found = study_activity.zone(fallback)
        if found:
            return fallback, found
    raise HTTPException(500, "timezone_unavailable")


@router.get("/reflection")
def reflection(start: str | None = Query(None, alias="from"), to: str | None = Query(None),
               tz: str | None = Query(None), x_user_id: str = Header(alias="X-User-Id")):
    if (not isinstance(start, str) or not isinstance(to, str)
            or not DAY_PATTERN.match(start) or not DAY_PATTERN.match(to)):
        raise HTTPException(422, "invalid_range")
    try:
        begin, end = date.fromisoformat(start), date.fromisoformat(to)
    except ValueError:
        raise HTTPException(422, "invalid_range")
    if begin > end or (end - begin).days > 366:
        raise HTTPException(422, "invalid_range")
    conn = db.connect()
    try:
        with db.read_tx(conn):
            now = db.now()
            tz_name, zone = _reflection_tz(conn, x_user_id, tz, now)
            today = now.replace(tzinfo=UTC).astimezone(zone).date()
            rows = conn.execute("SELECT local_day,items_json FROM study_days WHERE user_id=? ORDER BY local_day",
                                (x_user_id,)).fetchall()
    finally:
        conn.close()
    days_out, active = [], set()
    total = 0
    for row in rows:
        try:
            local_day = date.fromisoformat(row["local_day"])
            items = json.loads(row["items_json"] or "[]")
        except (TypeError, ValueError):
            continue
        stored = reflection_of(items)
        if stored is None:
            continue
        total += 1
        if local_day <= today:
            active.add(local_day)
        if begin <= local_day <= end:
            days_out.append({"local_day": row["local_day"], **stored})
    days_out.sort(key=lambda day: day["local_day"])
    current_streak, longest_streak = study_activity.streaks(active, today, True)
    return {"tz": tz_name, "today": today.isoformat(), "days": days_out,
            "stats": {"current_streak": current_streak, "longest_streak": longest_streak, "total_days": total}}


@router.post("/reflection")
def save_reflection(p: Reflection, x_user_id: str = Header(alias="X-User-Id")):
    conn = db.connect()
    try:
        with db.tx(conn, x_user_id):
            uid = x_user_id
            now = db.now()
            user_row = conn.execute("SELECT * FROM users WHERE id=?", (uid,)).fetchone()
            if user_row is not None:
                try:
                    prefs = rights.preferences(dict(user_row), now)
                    today = schedule.local_day(now, prefs["tz"])
                except (KeyError, TypeError, ValueError, json.JSONDecodeError):
                    today = schedule.local_day(now, "Asia/Shanghai")
            else:
                today = schedule.local_day(now, "Asia/Shanghai")
            latest = conn.execute(
                "SELECT rev FROM study_days WHERE user_id=? ORDER BY local_day DESC LIMIT 1", (uid,)).fetchone()
            latest_rev = latest["rev"] if latest is not None else 0
            if p.local_day != today:
                return conflict({"rev": latest_rev})
            row = conn.execute("SELECT * FROM study_days WHERE user_id=? AND local_day=?",
                               (uid, today)).fetchone()
            if row is None:
                return conflict({"rev": latest_rev})
            if p.base_rev != row["rev"]:
                return conflict({"rev": row["rev"]})
            try:
                quiz = json.loads(row["quiz_json"] or "{}")
            except (TypeError, ValueError):
                quiz = {}
            if isinstance(quiz, dict) and quiz.get("state") == "grading":
                return conflict(row, "grading_in_progress")
            try:
                items = json.loads(row["items_json"] or "[]")
            except (TypeError, ValueError):
                items = []
            if not isinstance(items, list):
                items = []
            items = [item for item in items if not (isinstance(item, dict) and item.get("kind") == "reflection")]
            items.append({"kind": "reflection", "state": p.state, "text": p.text, "updated_at": db.fmt(now)})
            new_rev = row["rev"] + 1
            conn.execute(
                "UPDATE study_days SET items_json=?, rev=? WHERE user_id=? AND local_day=?",
                (json.dumps(items, ensure_ascii=False), new_rev, uid, today))
            d = decode(row)
            d["items"] = items
            d["rev"] = new_rev
            return view(d, now)
    finally:
        conn.close()


@router.post("/focus")
def focus(p: Focus, ctx=Depends(db.session_ctx)):
    return change(ctx, p)


@router.post("/records")
def records(p: Record, ctx=Depends(db.session_ctx)):
    return change(ctx, p)


@router.post("/progress")
def progress(p: Progress, ctx=Depends(db.session_ctx)):
    return change(ctx, p)
