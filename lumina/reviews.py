"""Due queues, note/voice rating, spoken scripts and the periodic summary."""

from __future__ import annotations

import json
import math
import re
import threading
from datetime import datetime, time, timedelta, timezone
from zoneinfo import ZoneInfo

from fastapi import APIRouter, Depends, HTTPException, Query
from fastapi.responses import JSONResponse

from . import adapters, ai_visibility, db, entitlements, evidence, explore, fsrs, notes, origin, outbound, review_calendar
from .models import RateIn, VoiceIn
from .prompts import band, build_oral_grade_messages, parse_oral_grade

router = APIRouter()
_SESSIONS: dict[str, tuple[float, dict]] = {}
_LOCK = threading.Lock()
_NEG = re.compile(r"不(?:需要|是|能|会|必|用|可以|应|要|等于|表示|代表)|无需|并非|没有|相反|\b(?:not|never|cannot)\b", re.I)
_LIGHT = ("SELECT id,stability,last_review_at,next_review_at FROM nodes WHERE user_id=? AND review_enabled=1"
          " AND next_review_at<=? AND last_review_at IS NOT NULL")
_NEW = ("SELECT id,next_review_at FROM nodes WHERE user_id=? AND review_enabled=1 AND next_review_at<=?"
        " AND last_review_at IS NULL")


class _Conflict(Exception):
    """409 body carried out of a rolled-back transaction."""

    def __init__(self, body: dict):
        super().__init__(body["detail"])
        self.body = body


def _negated(text: str, shared: set[str]) -> set[tuple]:
    # Compare local predicates, ignoring unrelated asides such as “我不会背，…”.
    return {tuple(explore.tokens(clause[m.end():m.end() + 32])[:2])
            for clause in re.split(r"[,，。;；!?！？\n]", text) if _NEG.search(clause)
            if "相反" in clause or shared.intersection(explore.tokens(clause))
            for m in _NEG.finditer(clause)}


def quality(body: str, transcript: str | None) -> float:
    known = set(explore.tokens(body))
    shared = known.intersection(explore.tokens(transcript or ""))
    heading, sep, _ = body.replace("：", ":").partition(":")
    keys = {t for t in known if t.isascii()} | set(explore.tokens(heading if sep else ""))
    q = (len(shared) + len(shared & keys)) / max(1, len(known) + len(keys))
    if _negated(body, shared) != _negated(transcript or "", shared):
        q = min(q, 0.49)
    return round(q, 6)


def _model_grade(conn, uid, node_id, transcript, reference=None):
    try:
        if not adapters.llm_config() or not explore.tokens(transcript):
            return None, None
        body = reference if reference is not None else notes.node_row(conn, uid, node_id)["body"]
        if not body.strip():
            return None, None
        ai_visibility.assert_ai_allowed(conn, uid, node_ids=[node_id],
                                        detail="node_not_found")  # a card born from a locked note is not sent
        entitlements.reserve_model(conn, uid)
        messages = build_oral_grade_messages(body, transcript)
        outbound.record(uid, outbound.describe(messages, purpose="grade",
                                               target=outbound.service(adapters.llm_config())))
        grade = _adjust_grade(body, transcript, parse_oral_grade(adapters.chat_text(messages)))
    except adapters.AdapterError:
        return None, None
    return body, grade


def _adjust_grade(body, transcript, grade):
    spoken = explore.tokens(transcript)
    if grade and grade["rating"] > 2:
        reference = explore.tokens(body)
        shared = set(reference).intersection(spoken)
        if _negated(body, shared) != _negated(transcript, shared):
            grade.update(quality=0.49, rating=2, missed=["命题方向"], feedback="请核对否定词，再解释结论成立的条件。")
        elif reference and spoken == reference * (len(spoken) // len(reference)):
            grade.update(quality=0.49, rating=2, missed=["独立解释"], feedback="请换自己的话，用一个新例子说明原理。")
    return grade


def grade_answer(body, transcript):
    grade = parse_oral_grade(adapters.chat_text(build_oral_grade_messages(body, transcript)))
    return _adjust_grade(body, transcript, grade)


def due_ids(conn, user_id: str, moment) -> list[str]:
    """Previously scheduled cards that are due, ranked by retrievability; the whole queue stays light."""
    ranked = sorted(
        (fsrs.retrievability(r["stability"], db.parse(r["last_review_at"]), moment), r["next_review_at"], r["id"])
        for r in conn.execute(_LIGHT, (user_id, db.fmt(moment))))
    return [item[2] for item in ranked]


def new_ids(conn, user_id: str, moment) -> list[str]:
    """Cards never scheduled yet: they are offered only after every due old card (V14-23)."""
    rows = conn.execute(_NEW, (user_id, db.fmt(moment))).fetchall()
    return [r["id"] for r in sorted(rows, key=lambda r: (r["next_review_at"], r["id"]))]


def _day_bounds(moment, tz):
    """UTC bounds of the user's local day; the new-card count resets at local midnight."""
    zone = ZoneInfo(tz)
    local = moment.replace(tzinfo=timezone.utc).astimezone(zone)
    start = datetime.combine(local.date(), time(), zone).astimezone(timezone.utc).replace(tzinfo=None)
    return db.fmt(start), db.fmt(start + timedelta(days=1))


def new_used(conn, user_id: str, moment, tz) -> int:
    """First ratings of new cards already answered today, counted from their evidence."""
    low, high = _day_bounds(moment, tz)
    rows = conn.execute("SELECT evidence_json FROM review_logs WHERE user_id=? AND reviewed_at>=? AND reviewed_at<?"
                        " AND evidence_json LIKE ?", (user_id, low, high, '%"new_card":true%')).fetchall()
    count = 0
    for row in rows:
        try:
            count += json.loads(row["evidence_json"]).get("new_card") is True
        except (ValueError, AttributeError):
            continue
    return count


def _fetch(conn, user_id: str, ids: list[str]) -> dict:
    if not ids:
        return {}
    return {r["id"]: r for r in conn.execute(
        f"SELECT * FROM nodes WHERE user_id=? AND id IN ({','.join('?' * len(ids))})", (user_id, *ids))}


def _new_allowance(conn, user_id, moment, prefs, fresh_count):
    cap = prefs.get("daily_new_limit")
    if type(cap) is not int:
        cap = entitlements.Settings().daily_new_limit
    remaining = max(0, cap - new_used(conn, user_id, moment, prefs["tz"]))
    return min(fresh_count, remaining), remaining


def queue(conn, user_id: str, moment, prefs, limit=None):
    """Old due cards first (retrievability order), then new cards inside today's remaining allowance."""
    old, fresh = due_ids(conn, user_id, moment), new_ids(conn, user_id, moment)
    allowed, remaining = _new_allowance(conn, user_id, moment, prefs, len(fresh))
    ids = (old + fresh[:allowed])[:limit] if limit is not None else old + fresh[:allowed]
    return ids, dict(total=len(old) + len(fresh), daily_new_remaining=remaining)


def due_rows(conn, user_id: str, moment, limit: int | None = None):
    """Stage two reads back only this page, in the same order as GET /reviews/due."""
    ids, _ = queue(conn, user_id, moment, entitlements.preferences(
        entitlements.account(conn, user_id), moment), limit)
    rows = _fetch(conn, user_id, ids)
    return [rows[node_id] for node_id in ids]


def preview_days(row, moment) -> dict[str, int]:
    """One state and one moment drive the backend preview for ratings 1..4."""
    last = db.parse(row["last_review_at"])
    return {str(r): (fsrs.review(row["stability"], row["difficulty"], last, r, moment)[3] - moment).days
            for r in (1, 2, 3, 4)}


def schedule_revs(conn, uid: str, node_ids: list[str]) -> dict[str, int]:
    """Scheduled logs per node; every older log counts, extra practice does not."""
    counts = dict.fromkeys(node_ids, 0)
    if node_ids:
        rows = conn.execute(f"SELECT node_id,evidence_json FROM review_logs WHERE user_id=?"
                            f" AND node_id IN ({','.join('?' * len(node_ids))})", (uid, *node_ids))
        for row in rows:
            if evidence.load(row["evidence_json"]).get("source") != "extra_practice":
                counts[row["node_id"]] += 1
    return counts


@router.get("/reviews/due")
def due(limit: int = Query(20, ge=1, le=100), ctx=Depends(db.session_ctx)) -> dict:
    conn, user = ctx
    moment = db.now()
    # One read snapshot and one light ID scan serve both the page and the total (V14-16).
    prefs = entitlements.preferences(entitlements.account(conn, user["id"]), moment)
    with db.read_tx(conn):
        # One light scan of old cards, one of new cards: old cards first in their original (R) order,
        # new cards only inside today's remaining allowance. No card is ever silently rescheduled.
        all_ids, fresh = due_ids(conn, user["id"], moment), new_ids(conn, user["id"], moment)
        allowed, remaining = _new_allowance(conn, user["id"], moment, prefs, len(fresh))
        ids, total = (all_ids + fresh[:allowed])[:limit], len(all_ids) + len(fresh)
        if total == 0:
            return {"items": [], "total": 0}
        low, _ = _day_bounds(moment, prefs["tz"])
        overdue = conn.execute("SELECT COUNT(*) AS overdue FROM nodes WHERE user_id=? AND review_enabled=1"
                               " AND last_review_at IS NOT NULL AND next_review_at<?",
                               (user["id"], low)).fetchone()["overdue"]
        rows, revs = _fetch(conn, user["id"], ids), schedule_revs(conn, user["id"], ids)
        proven = evidence.mastered_map(conn, user["id"], ids)
        items = [dict(notes.node_view(rows[node_id], moment), schedule_rev=revs[node_id],
                      independent_mastered=proven[node_id], preview_days=preview_days(rows[node_id], moment))
                 for node_id in ids]
        origin.attach(conn, user["id"], items)
    # The whole processable queue drives the estimate, independent of this page's limit.
    daily_new_remaining = remaining
    full_queue = len(all_ids) + allowed
    minutes = math.ceil(full_queue * prefs.get("review_seconds_estimate", 45) / 60)
    return {"items": items, "total": total, "overdue_total": overdue,
            "daily_new_remaining": daily_new_remaining, "estimated_minutes": minutes}


@router.post("/reviews/voice", status_code=201)
def voice(payload: VoiceIn | None = None, ctx=Depends(db.session_ctx)) -> dict:
    conn, user = ctx
    moment = db.now()
    rows = due_rows(conn, user["id"], moment, payload.limit if payload else 20)
    script = [{"source_id": row["source_id"], "node_id": row["id"], "start_sec": row["start_sec"],
               "prompt": f"请解释「{row['concept_key']}」",
               "explanation": notes.first_sentence(row["body"])} for row in rows]
    session_id = db.new_id("vs_")
    url, token = adapters.livekit_token(f"lumina-{user['id']}", user["id"])
    pending = dict.fromkeys((row["id"] for row in rows), True)
    if pending:
        with _LOCK:
            db.pending(_SESSIONS, session_id, {"user_id": user["id"], "pending": pending})
    return {"session_id": session_id, "script": script, "livekit_url": url, "livekit_token": token}


def record_grade(conn, uid, row, mode, grade, moment, evidence_json="{}", log_id=None, schedule=True):
    """Reschedule and log inside the active user transaction. Extra practice only logs evidence."""
    node_id = row["id"]
    rating = grade["rating"]
    if schedule:
        stability, difficulty, _, next_at = fsrs.review(
            row["stability"], row["difficulty"], db.parse(row["last_review_at"]), rating, moment
        )
        conn.execute(
            "UPDATE nodes SET review_enabled=1, stability=?, difficulty=?, last_rating=?, last_review_at=?,"
            " next_review_at=? WHERE user_id=? AND id=?",
            (stability, difficulty, rating, db.fmt(moment), db.fmt(next_at), uid, node_id),
        )
    conn.execute(
        "INSERT INTO review_logs (id,user_id,node_id,mode,rating,reviewed_at,evidence_json) VALUES (?,?,?,?,?,?,?)",
        (log_id or db.new_id("rl_"), uid, node_id, mode, rating, db.fmt(moment), evidence_json),
    )


def _replay(conn, uid, node_id, payload):
    """The first rating of an attempt answers every retry of it; a different request conflicts."""
    attempt_id = getattr(payload, "attempt_id", None)
    if attempt_id is None:
        return None
    row = conn.execute("SELECT mode,rating,evidence_json FROM review_logs WHERE id=?",
                       (evidence.log_id(uid, node_id, attempt_id),)).fetchone()
    if row is None:
        return None
    stored = evidence.load(row["evidence_json"])
    if stored.get("request_sha256") != evidence.request_digest(node_id, payload):
        raise _Conflict({"detail": "attempt_conflict"})
    moment = db.now()
    fresh = notes.node_row(conn, uid, node_id)
    return dict(mode=row["mode"], quality=None, rating=row["rating"], sched_rating=stored["sched_rating"],
                idempotent_replay=True, node=origin.attach(conn, uid, [notes.node_view(fresh, moment)])[0],
                schedule_rev=schedule_revs(conn, uid, [node_id])[node_id], preview_days=preview_days(fresh, moment))


def _apply(conn, uid: str, node_id: str, payload, reference=None) -> dict:
    """Charge, reschedule and log in one transaction; rollback leaves nothing behind."""
    recall = reference is not None
    transcript = payload.answer if recall else payload.transcript
    mode = "voice" if payload.seconds else "note"
    # Callers with pre-attempt payloads (recalls) keep the plain scheduling path.
    extra = getattr(payload, "intent", "schedule") == "extra_practice"
    replay = _replay(conn, uid, node_id, payload)  # before any model reservation
    if replay is not None:
        return replay
    if transcript is not None:
        body, model = _model_grade(conn, uid, node_id, transcript, reference)
    moment = db.now()
    with db.tx(conn, uid):
        row = notes.node_row(conn, uid, node_id)
        replay = _replay(conn, uid, node_id, payload)  # the derived primary key is the final guard
        if replay is not None:
            return replay
        schedule_rev = schedule_revs(conn, uid, [node_id])[node_id]
        if getattr(payload, "attempt_id", None) is not None and payload.expected_rev != schedule_rev:
            raise _Conflict(dict(detail="revision_conflict", rev=schedule_rev, preview_days=preview_days(row, moment)))
        if transcript is not None:
            if mode == "voice" and not db.charge_voice(conn, uid, payload.seconds):
                raise HTTPException(status_code=429, detail="quota_exceeded")
            target = reference if recall else row["body"]
            if model and body == target:
                grade = model
            else:
                q = quality(target, transcript)
                grade = {"quality": q, "rating": band(q)}
        else:
            grade = {"quality": None, "rating": payload.rating}
        attempt_id = getattr(payload, "attempt_id", None) or db.new_id("att_")
        raw = evidence.build(
            "extra_practice" if extra else "recall" if transcript is not None else "self_rating",
            attempt_id=attempt_id, request_sha256=evidence.request_digest(node_id, payload),
            raw_rating=grade["rating"], sched_rating=None if extra else grade["rating"],
            assisted=transcript is None, hint_used=False, objective_pass=None,
            item_rev=evidence.item_rev(conn, row), pred_r=fsrs.retrievability(
                row["stability"], db.parse(row["last_review_at"]), moment),
            new_card=None if extra else row["last_review_at"] is None,
            practice_kind=getattr(payload, "practice_kind", None))
        record_grade(conn, uid, row, mode, grade, moment, raw, evidence.log_id(uid, node_id, attempt_id),
                     schedule=not extra)
        fresh = notes.node_row(conn, uid, node_id)
    rev = schedule_revs(conn, uid, [node_id])[node_id]
    result = dict(mode=mode, **grade, node=origin.attach(conn, uid, [notes.node_view(fresh, moment)])[0],
                  schedule_rev=rev,
                  preview_days=preview_days(fresh, moment))
    return dict(result, sched_rating=None) if extra else result


@router.post("/reviews/{node_id}/rate")
def rate(node_id: str, payload: RateIn, ctx=Depends(db.session_ctx)) -> dict:
    conn, user = ctx
    uid = user["id"]
    try:
        if payload.rating is not None:
            return _apply(conn, uid, node_id, payload)
        # Reserve one answer without holding the session lock or a DB transaction across HTTP.
        replay = _replay(conn, uid, node_id, payload)
        if replay is not None:
            return replay
        with _LOCK:
            session = db.pending(_SESSIONS, payload.session_id)
            if session is None or session["user_id"] != uid or not session["pending"].get(node_id):
                raise HTTPException(status_code=404, detail="session_not_found")
            if (not entitlements.is_ai_unlimited(uid)
                    and payload.seconds > user["voice_limit_sec"] - user["voice_used_sec"]):
                raise HTTPException(status_code=429, detail="quota_exceeded")
            session["pending"][node_id] = False
        try:
            result = _apply(conn, uid, node_id, payload)
        except Exception:
            with _LOCK:
                session["pending"][node_id] = True
            raise
        with _LOCK:
            del session["pending"][node_id]
            if not session["pending"]:
                _SESSIONS.pop(payload.session_id, None)
        return result
    except _Conflict as exc:
        return JSONResponse(exc.body, status_code=409)


@router.get("/reviews/summary")
def summary(days: int = Query(7, ge=1, le=365), ctx=Depends(db.session_ctx)) -> dict:
    conn, user = ctx
    since = db.fmt(db.now() - timedelta(days=days))
    row = conn.execute(
        "SELECT COUNT(*) AS total, COUNT(DISTINCT node_id) AS distinct_nodes,"
        " COUNT(*) FILTER (WHERE rating=1) AS again, COUNT(*) FILTER (WHERE mode='voice') AS voice"
        " FROM review_logs WHERE user_id=? AND reviewed_at>=?",
        (user["id"], since),
    ).fetchone()
    return {"days": days, "review_count": row["total"], "distinct_nodes": row["distinct_nodes"],
            "again_count": row["again"], "voice_count": row["voice"]}


router.include_router(review_calendar.router)
