"""Read-only yearly study activity aggregated from real user rows on both databases."""

import json
from datetime import UTC, date, datetime, timedelta
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

from fastapi import APIRouter, Depends, HTTPException, Query

from . import db, entitlements as rights, schedule

router = APIRouter()
MIN_YEAR = 2020


def zone(name):
    if not isinstance(name, str) or not name.strip():
        return None
    try:
        return ZoneInfo(name.strip())
    except (ValueError, ZoneInfoNotFoundError, KeyError):
        return None


def resolve_tz(user, requested):
    """Requested zone wins; invalid input falls back to the user's saved zone, then UTC."""
    if requested:
        found = zone(requested)
        if found:
            return requested.strip(), found
    try:
        saved = rights.preferences(user, db.now()).get("tz")
    except (ValueError, TypeError, KeyError, json.JSONDecodeError):
        saved = None
    name = saved if isinstance(saved, str) else ""
    found = zone(name)
    if found:
        return name.strip(), found
    for fallback in ("Asia/Shanghai", "UTC"):
        found = zone(fallback)
        if found:
            return fallback, found
    raise HTTPException(500, "timezone_unavailable")


def local_date(stamp, tz):
    """Convert a stored UTC timestamp to the user's local calendar date."""
    if not isinstance(stamp, str) or not stamp:
        return None
    try:
        moment = db.parse(stamp)
        if moment is None:
            moment = datetime.fromisoformat(stamp.replace("Z", "+00:00")).replace(tzinfo=None)
    except (ValueError, TypeError):
        return None
    return moment.replace(tzinfo=UTC).astimezone(tz).date()


def focus_units(focus_sec):
    return max(1, focus_sec // 900) if focus_sec >= 60 else 0


def focus_minutes(focus_sec):
    return int((focus_sec + 30) // 60) if focus_sec > 0 else 0


def level(count):
    if count >= 11:
        return 4
    if count >= 6:
        return 3
    if count >= 3:
        return 2
    return 1


def item_units(raw):
    """Count self-written records and completed task segments stored in items_json."""
    try:
        items = json.loads(raw or "[]")
    except (ValueError, TypeError):
        return 0
    if not isinstance(items, list):
        return 0
    total = 0
    for item in items:
        if not isinstance(item, dict):
            continue
        if item.get("kind") == "reflection":
            continue
        if item.get("kind") == "record":
            total += 1
        elif "item_id" in item and "to" in item and item.get("through") == item.get("to"):
            total += 1
    return total


def streaks(active, today, current_year):
    ordered = sorted(active)
    longest = run = 0
    previous = None
    for day in ordered:
        run = run + 1 if previous and (day - previous).days == 1 else 1
        longest = max(longest, run)
        previous = day
    current = 0
    if current_year:
        cursor = today
        if cursor not in active and (cursor - timedelta(days=1)) in active:
            cursor -= timedelta(days=1)
        while cursor in active:
            current += 1
            cursor -= timedelta(days=1)
    return current, longest


def aggregate(conn, uid, year, tz, now, today):
    buckets = {}

    def bucket(day):
        return buckets.setdefault(day, {
            "focus_sec": 0, "study_units": 0, "reviews": 0, "notes": 0, "annotations": 0,
            "checked_in": False,
        })

    start_local = datetime(year, 1, 1, tzinfo=tz)
    end_local = datetime(year + 1, 1, 1, tzinfo=tz)
    start_utc = start_local.astimezone(UTC).replace(tzinfo=None)
    end_utc = end_local.astimezone(UTC).replace(tzinfo=None)
    lo, hi = db.fmt(start_utc), db.fmt(end_utc)

    rows = conn.execute(
        "SELECT local_day,tz,focus_sec,focus_started_at,items_json,checked_at FROM study_days"
        " WHERE user_id=? AND local_day BETWEEN ? AND ?",
        (uid, f"{year}-01-01", f"{year}-12-31"))
    for row in rows:
        day = row["local_day"]
        try:
            parsed = date.fromisoformat(day)
        except (TypeError, ValueError):
            continue
        if parsed.year != year:
            continue
        b = bucket(day)
        sec = max(0, int(row["focus_sec"] or 0))
        if row["focus_started_at"]:
            try:
                sec += schedule.elapsed(dict(row), now)
            except (TypeError, ValueError, ZoneInfoNotFoundError):
                pass
        b["focus_sec"] += sec
        b["study_units"] += focus_units(sec) + item_units(row["items_json"])
        if row["checked_at"] is not None:
            b["checked_in"] = True

    for sql, column, field in (
        ("SELECT reviewed_at FROM review_logs WHERE user_id=? AND reviewed_at>=? AND reviewed_at<?",
         "reviewed_at", "reviews"),
        ("SELECT updated_at FROM documents WHERE user_id=? AND kind='note'"
         " AND updated_at>=? AND updated_at<?", "updated_at", "notes"),
        ("SELECT created_at FROM annotations WHERE user_id=? AND created_at>=? AND created_at<?",
         "created_at", "annotations"),
    ):
        for row in conn.execute(sql, (uid, lo, hi)):
            day = local_date(row[column], tz)
            if day is None or day.year != year:
                continue
            bucket(day.isoformat())[field] += 1

    return buckets


@router.get("/activity")
def activity(year: int | None = Query(None), tz: str | None = Query(None),
             ctx=Depends(db.session_ctx)):
    conn, user = ctx
    uid = user["id"]
    now = db.now()
    tz_name, tz = resolve_tz(user, tz)
    today = now.replace(tzinfo=UTC).astimezone(tz).date()
    current_year = today.year
    if year is None:
        year = current_year
    if year < MIN_YEAR or year > current_year:
        raise HTTPException(422, "invalid_year")

    buckets = aggregate(conn, uid, year, tz, now, today)
    days = []
    active = set()
    total = focus_total = 0
    for day in sorted(buckets):
        b = buckets[day]
        count = b["study_units"] + b["reviews"] + b["notes"] + b["annotations"] + int(b["checked_in"])
        if count <= 0:
            continue
        minutes = focus_minutes(b["focus_sec"])
        days.append({
            "date": day,
            "count": count,
            "level": level(count),
            "focus_min": minutes,
            "reviews": b["reviews"],
            "notes": b["notes"],
            "annotations": b["annotations"],
            "checked_in": b["checked_in"],
        })
        active.add(date.fromisoformat(day))
        total += count
        focus_total += minutes

    current_streak, longest_streak = streaks(active, today, year == current_year)
    return {
        "year": year,
        "today": today.isoformat(),
        "tz": tz_name,
        "total": total,
        "active_days": len(days),
        "focus_minutes": focus_total,
        "current_streak": current_streak,
        "longest_streak": longest_streak,
        "days": days,
    }
