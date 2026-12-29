"""Read-only FSRS-6 review calendar: tenant-scoped, local-timezone day buckets."""

from __future__ import annotations

import json
from datetime import date, datetime, time, timedelta, timezone
from typing import Literal
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

from fastapi import APIRouter, Depends, HTTPException, Query

from . import db, notes

router = APIRouter()
DEFAULT_TZ = "Asia/Shanghai"
MAX_DAY_ITEMS = 30
MIN_YEAR = 1970
MAX_YEAR = 9998
STATUS_ORDER = {"overdue": 0, "due": 1, "upcoming": 2, "done": 3}


def _zone_or_none(name: str | None) -> tuple[str, ZoneInfo] | None:
    if not name or not isinstance(name, str):
        return None
    try:
        return name, ZoneInfo(name)
    except (ValueError, ZoneInfoNotFoundError, OSError):
        return None


def resolve_tz(requested: str | None, user) -> tuple[str, ZoneInfo]:
    """Explicit tz, then the user's saved study tz, then Asia/Shanghai, then UTC."""
    settings_tz = None
    try:
        raw = user["settings_json"] if "settings_json" in user.keys() else "{}"
        settings = json.loads(raw or "{}")
        if isinstance(settings, dict):
            settings_tz = settings.get("tz") or settings.get("timezone")
    except (TypeError, ValueError, KeyError, AttributeError):
        settings_tz = None
    for candidate in (requested, settings_tz, DEFAULT_TZ, "UTC"):
        resolved = _zone_or_none(candidate)
        if resolved:
            return resolved
    return "UTC", ZoneInfo("UTC")


def _bounds(range_: str, anchor: date) -> tuple[date, date]:
    if range_ == "day":
        return anchor, anchor
    if range_ == "week":
        start = anchor - timedelta(days=anchor.weekday())
        return start, start + timedelta(days=6)
    if range_ == "month":
        start = anchor.replace(day=1)
        following = (start.replace(day=28) + timedelta(days=4)).replace(day=1)
        return start, following - timedelta(days=1)
    start = date(anchor.year, 1, 1)
    return start, date(anchor.year, 12, 31)


def _local_day(moment: datetime, zone: ZoneInfo) -> date:
    return moment.replace(tzinfo=timezone.utc).astimezone(zone).date()


def _utc_start(day: date, zone: ZoneInfo) -> datetime:
    return datetime.combine(day, time.min, tzinfo=zone).astimezone(timezone.utc).replace(tzinfo=None)


def _snippet(text: str, limit: int = 96) -> str:
    line = notes.first_sentence(text or "")
    return line if len(line) <= limit else line[: limit - 1].rstrip() + "…"


def _cell(buckets: dict, day: date) -> dict:
    return buckets.setdefault(day, {"due": 0, "overdue": 0, "done": 0, "items": []})


def _day_payload(day: date, cell: dict | None, include_items: bool) -> dict:
    data = cell or {"due": 0, "overdue": 0, "done": 0, "items": []}
    out = {"date": day.isoformat(), "due": data["due"], "overdue": data["overdue"], "done": data["done"]}
    if include_items:
        entries = sorted(data["items"], key=lambda entry: entry[0])
        out["items"] = [entry[1] for entry in entries[:MAX_DAY_ITEMS]]
    return out


@router.get("/reviews/calendar")
def calendar(
    range_: Literal["day", "week", "month", "year"] = Query("month", alias="range"),
    anchor: str | None = Query(None, pattern=r"^\d{4}-\d{2}-\d{2}$"),
    tz: str | None = Query(None),
    ctx=Depends(db.session_ctx),
) -> dict:
    conn, user = ctx
    uid = user["id"]
    moment = db.now()
    tz_name, zone = resolve_tz(tz, user)
    today = _local_day(moment, zone)
    if anchor is None:
        anchor_day = today
    else:
        try:
            anchor_day = date.fromisoformat(anchor)
        except ValueError as exc:
            raise HTTPException(422, "invalid_anchor") from exc
    if not MIN_YEAR <= anchor_day.year <= MAX_YEAR:
        raise HTTPException(400, "anchor_year_out_of_range")
    start, end = _bounds(range_, anchor_day)
    utc_start, utc_end = _utc_start(start, zone), _utc_start(end + timedelta(days=1), zone)

    node_rows = conn.execute(
        "SELECT id, concept_key, body, stability, next_review_at FROM nodes"
        " WHERE user_id=? AND review_enabled=1",
        (uid,),
    ).fetchall()
    log_rows = conn.execute(
        "SELECT l.id, l.node_id, l.mode, l.rating, l.reviewed_at,"
        " n.concept_key, n.body, n.stability, n.next_review_at"
        " FROM review_logs l LEFT JOIN nodes n ON n.user_id=l.user_id AND n.id=l.node_id"
        " WHERE l.user_id=? AND l.reviewed_at>=? AND l.reviewed_at<?",
        (uid, db.fmt(utc_start), db.fmt(utc_end)),
    ).fetchall()

    buckets: dict[date, dict] = {}
    for row in node_rows:
        next_at = db.parse(row["next_review_at"])
        if next_at is None:
            continue
        due_day = _local_day(next_at, zone)
        if due_day <= today:
            bucket_day, overdue = today, due_day < today
            status = "overdue" if overdue else "due"
        else:
            bucket_day, overdue, status = due_day, False, "upcoming"
        if bucket_day < start or bucket_day > end:
            continue
        cell = _cell(buckets, bucket_day)
        cell["due"] += 1
        cell["overdue"] += int(overdue)
        cell["items"].append((
            (STATUS_ORDER[status], row["next_review_at"] or "", row["id"]),
            {"node_id": row["id"], "concept": row["concept_key"], "snippet": _snippet(row["body"]),
             "status": status, "stability": row["stability"], "next_review_at": row["next_review_at"]},
        ))

    for row in log_rows:
        reviewed = db.parse(row["reviewed_at"])
        if reviewed is None:
            continue
        bucket_day = _local_day(reviewed, zone)
        if bucket_day < start or bucket_day > end:
            continue
        cell = _cell(buckets, bucket_day)
        cell["done"] += 1
        cell["items"].append((
            (STATUS_ORDER["done"], row["reviewed_at"] or "", row["id"]),
            {"node_id": row["node_id"], "concept": row["concept_key"] or "已删除知识点",
             "snippet": _snippet(row["body"] or ""), "status": "done",
             "stability": row["stability"], "next_review_at": row["next_review_at"],
             "reviewed_at": row["reviewed_at"], "rating": row["rating"], "mode": row["mode"]},
        ))

    summary = {"due": 0, "overdue": 0, "done": 0, "scheduled": 0}
    for day, cell in buckets.items():
        summary["scheduled"] += cell["due"]
        summary["done"] += cell["done"]
        summary["overdue"] += cell["overdue"]
        if day <= today:
            summary["due"] += cell["due"]

    if range_ == "year":
        days = [_day_payload(day, buckets[day], False) for day in sorted(buckets)
                if buckets[day]["due"] or buckets[day]["done"]]
    else:
        has_logs = bool(log_rows) or bool(conn.execute(
            "SELECT 1 FROM review_logs WHERE user_id=? LIMIT 1", (uid,)).fetchone())
        if not node_rows and not has_logs:
            days = []  # empty library: no invented calendar days or cards
        else:
            days = []
            cursor = start
            while cursor <= end:
                days.append(_day_payload(cursor, buckets.get(cursor), True))
                cursor += timedelta(days=1)

    payload = {"range": range_, "anchor": anchor_day.isoformat(), "today": today.isoformat(),
               "start": start.isoformat(), "end": end.isoformat(), "tz": tz_name,
               "summary": summary, "days": days}
    if range_ == "year":
        months = [{"month": month, "due": 0, "done": 0, "scheduled": 0} for month in range(1, 13)]
        for day, cell in buckets.items():
            if day.year != start.year:
                continue
            entry = months[day.month - 1]
            entry["scheduled"] += cell["due"]
            entry["done"] += cell["done"]
            if day <= today:
                entry["due"] += cell["due"]
        payload["months"] = months
    return payload
