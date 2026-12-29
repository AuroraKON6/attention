"""Single-use strict quizzes. Reserve and settle in separate user transactions."""

from datetime import timedelta
from hashlib import sha256
from typing import Literal

from fastapi import APIRouter, Depends, HTTPException, Response
from fastapi.responses import JSONResponse
from pydantic import Field, model_validator

from . import adapters, ai_visibility, db, entitlements as rights, evidence, explore, fsrs, notes, outbound, reviews, schedule
from . import study_days as days
from .documents import conflict

router = APIRouter(prefix="/v3/study")
# Neutral wording: the ticket never quotes the answer passage back into the question.
QUESTION = "围绕本节核心观点，说明成立条件并举一个新例子。"


class Answer(days.Revision):
    challenge_id: str
    input: Literal["text", "voice"]
    answer: str = Field(min_length=1, max_length=4000)
    seconds: int = Field(0, ge=0, le=120)

    @model_validator(mode="after")
    def validate_input(self):
        if (self.input == "voice") != bool(self.seconds) or not explore.tokens(self.answer):
            raise ValueError("invalid_answer")
        return self


def reference(conn, uid, item):
    atom = schedule.original(conn, uid, item)
    start, stop = item["from"], item["to"]
    body = atom["body"]
    if item["unit"] == "char":
        body = body[start:stop]
    elif item["unit"] == "ms" and atom.get("cues"):
        body = " ".join(c["text"] for c in atom["cues"] if c["start_ms"] < stop and (c["end_ms"] or 0) > start)
    return body.strip()[:800]


def eligible(d):
    if d["mode"] != "strict" or d["checked_at"]:
        return False
    return schedule.complete(d) if schedule.tasks(d) else bool(d["quiz"].get("carry"))


@router.post("/challenge")
def challenge(p: days.Revision, ctx=Depends(db.session_ctx)):
    conn, uid = ctx[0], ctx[1]["id"]
    with db.tx(conn, uid):
        now = db.now()
        d = days.checked(conn, uid, p, now)
        if isinstance(d, Response):
            return d
        if not eligible(d) or days.view(d, now)["quiz_state"] == "grading":
            return conflict(d, "quiz_unavailable")
        carry = d["quiz"].get("carry")
        candidates = [item for item in [carry, *schedule.tasks(d)] if item]
        ai_visibility.assert_ai_allowed(conn, uid, node_ids=[item["node_id"] for item in candidates],
                                        detail="source_not_found")
        limits = rights.benefits(rights.account(conn, uid), now)
        if not limits["ai_unlimited"] and limits["ai_used"] >= limits["ai_limit"]:
            raise HTTPException(429, "ai_quota")
        for item in candidates:
            if explore.tokens(body := reference(conn, uid, item)):
                break
        else:
            raise HTTPException(422, "no_quiz_text")
        expires = min(now + timedelta(seconds=120), schedule.midnight(d["local_day"], d["tz"]))
        ticket = dict(challenge_id=db.new_id("quiz_"), expires_at=db.fmt(expires), rev=d["rev"] + 1,
                      question=QUESTION)
        d["quiz_node_id"] = item["node_id"]
        # The ticket pins the material revision; both asking and settling re-check it.
        d["quiz"] = dict(ticket, range=item, carry=carry, state="pending", digest=sha256(body.encode()).hexdigest(),
                         item_rev=evidence.item_rev(conn, notes.node_row(conn, uid, item["node_id"])),
                         issued_at=db.fmt(now))
        days.save(conn, d)
        return ticket


def valid(d, p, now, state):
    q = d["quiz"]
    return (eligible(d) and q.get("challenge_id") == p.challenge_id and q["state"] == state
            and q["rev"] == p.base_rev and q["expires_at"] > db.fmt(now)
            and d["quiz_node_id"] == q["range"]["node_id"])


def _abort_prepaid(conn, uid, p, node_id, ticket_id, billing_day):
    """Release a reservation that never reached the model and clear only this ticket's grading."""
    with db.tx(conn, uid):
        if billing_day is not None:
            rights.refund_model_locked(conn, uid, billing_day)
        row = conn.execute("SELECT * FROM study_days WHERE user_id=? AND local_day=?",
                           (uid, p.local_day)).fetchone()
        current = days.decode(row) if row else None
        if (current is not None and current.get("quiz_node_id") == node_id
                and current["quiz"].get("challenge_id") == ticket_id
                and current["quiz"].get("state") == "grading"):
            current["quiz"]["state"] = "failed"
            days.save(conn, current)


@router.post("/checkin")
def checkin(p: Answer, ctx=Depends(db.session_ctx)):
    conn, uid = ctx[0], ctx[1]["id"]
    with db.tx(conn, uid):
        now = db.now()
        d = days.checked(conn, uid, p, now)
        if isinstance(d, Response):
            return d
        if d.get("quiz_node_id"):
            ai_visibility.assert_ai_allowed(conn, uid, node_ids=[d["quiz_node_id"]],
                                            detail="source_not_found")
        if not valid(d, p, now, "pending"):
            return conflict(d, "invalid_ticket")
        # Pin this ticket's original material node; a later settings/re-plan may clear quiz_node_id.
        node_id, ticket_id = d["quiz_node_id"], d["quiz"]["challenge_id"]
        user = rights.account(conn, uid)
        body = reference(conn, uid, d["quiz"]["range"])
        if sha256(body.encode()).hexdigest() != d["quiz"]["digest"]:
            return conflict(d, "invalid_ticket")
        if d["quiz"].get("item_rev") != evidence.item_rev(conn, notes.node_row(conn, uid, d["quiz_node_id"])):
            return conflict(d, "invalid_ticket")
        if (p.seconds and not rights.is_ai_unlimited(uid)
                and p.seconds > user["voice_limit_sec"] - user["voice_used_sec"]):
            raise HTTPException(429, "quota_exceeded")
        config = adapters.llm_config()
        if not config:
            raise HTTPException(502, "model_missing")
        target = outbound.service(config)
        outbound.check_target(target)  # 422 invalid_target before any reservation or grading flag
        unlimited = rights.is_ai_unlimited(uid)
        rights.charge_ai(conn, uid)
        billing_day = None if unlimited else rights.account(conn, uid)["ai_day"]
        d["quiz"]["state"] = "grading"
        days.save(conn, d)
    try:
        sent = outbound.describe(reviews.build_oral_grade_messages(body, p.answer), purpose="grade",
                                 target=target)
    except Exception:
        _abort_prepaid(conn, uid, p, node_id, ticket_id, billing_day)
        raise
    # Last lock re-check before the real grading call. Always check the ticket's original node:
    # a concurrent settings PATCH may have re-planned and cleared quiz_node_id in the stored day.
    locked = False
    invalid = None
    with db.tx(conn, uid):
        row = conn.execute("SELECT * FROM study_days WHERE user_id=? AND local_day=?",
                           (uid, p.local_day)).fetchone()
        current = days.decode(row) if row else None
        try:
            ai_visibility.assert_ai_allowed(conn, uid, node_ids=[node_id],
                                            detail="source_not_found")
        except HTTPException:
            locked = True
            if billing_day is not None:
                rights.refund_model_locked(conn, uid, billing_day)
                billing_day = None
            # Only end grading when the stored day still carries this exact ticket.
            if (current is not None and current.get("quiz_node_id") == node_id
                    and current["quiz"].get("challenge_id") == ticket_id
                    and current["quiz"].get("state") == "grading"):
                current["quiz"]["state"] = "failed"
                days.save(conn, current)
        if not locked:
            if current is None:
                if billing_day is not None:
                    rights.refund_model_locked(conn, uid, billing_day)
                    billing_day = None
                locked = True
            else:
                quiz = current["quiz"]
                matches = (current.get("quiz_node_id") == node_id
                           and quiz.get("challenge_id") == ticket_id)
                # Reuse full ticket validity (node/ticket match, rev, not expired) before any model call.
                if not (matches and valid(current, p, db.now(), "grading")):
                    # Ticket was re-planned, superseded or expired before grading: refund before any call.
                    if billing_day is not None:
                        rights.refund_model_locked(conn, uid, billing_day)
                        billing_day = None
                    if matches and quiz.get("state") == "grading":
                        quiz["state"] = "failed"
                        days.save(conn, current)
                    invalid = current["rev"]
    if locked:
        return JSONResponse({"detail": "source_not_found"}, status_code=404)
    if invalid is not None:
        return JSONResponse({"detail": "invalid_ticket", "rev": invalid}, status_code=409)
    unsent = False
    try:
        grade = reviews.grade_answer(body, p.answer)
        error = "invalid_grade"
    except (adapters.AdapterError, TimeoutError) as exc:
        grade, error = None, "grading_failed"
        unsent = isinstance(exc, adapters.AdapterError) and exc.unsent
    finally:
        outbound.record(uid, sent)
    with db.tx(conn, uid):
        now = db.now()
        if unsent and billing_day is not None:
            # The connection never opened: release this request's own reservation exactly once.
            rights.refund_model_locked(conn, uid, billing_day)
            billing_day = None
        d = days.checked(conn, uid, p.model_copy(update={"base_rev": p.base_rev + 1}), now)
        if isinstance(d, Response):
            return d
        if not valid(d, p, now, "grading") or body != reference(conn, uid, d["quiz"]["range"]):
            if (d.get("quiz_node_id") == node_id and d["quiz"].get("challenge_id") == ticket_id
                    and d["quiz"].get("state") == "grading"):
                d["quiz"]["state"] = "failed"
                days.save(conn, d)
            return conflict(d, "invalid_ticket")
        row = notes.node_row(conn, uid, d["quiz_node_id"])
        if d["quiz"].get("item_rev") != evidence.item_rev(conn, row):
            if d["quiz"].get("state") == "grading":
                d["quiz"]["state"] = "failed"
                days.save(conn, d)
            return conflict(d, "invalid_ticket")
        limits = rights.benefits(rights.account(conn, uid), now)
        if not grade:
            status = 502
        elif not limits["ai_unlimited"] and limits["ai_used"] > limits["ai_limit"]:
            status, error = 429, "ai_quota"
        elif p.seconds and not db.charge_voice(conn, uid, p.seconds):
            status, error = 429, "quota_exceeded"
        else:
            status = 200
        if status != 200:
            d["quiz"]["state"] = "failed"
            days.save(conn, d)
            return JSONResponse({"detail": error, "rev": d["rev"]}, status_code=status)
        # The quiz verdict is the objective check (same criterion as the check-in). Without an objective
        # pass the schedule is always 1 whatever the model scored; the raw score (e.g. "remembered but
        # hard" = 2) survives only in raw_rating and is no proof of mastery (V14-12 §2).
        objective = grade["rating"] >= 3
        scheduled = grade["rating"] if objective else 1
        raw = evidence.build(
            "strict_quiz", attempt_id=p.challenge_id, request_sha256=d["quiz"]["digest"],
            raw_rating=grade["rating"], sched_rating=scheduled,
            assisted=False, hint_used=False, objective_pass=objective, item_rev=d["quiz"]["item_rev"],
            pred_r=fsrs.retrievability(row["stability"], db.parse(row["last_review_at"]), now),
            new_card=row["last_review_at"] is None,
            duration_ms=min(86_400_000, max(0, int((now - db.parse(d["quiz"]["issued_at"])).total_seconds() * 1000))))
        reviews.record_grade(conn, uid, row, "voice" if p.seconds else "note", dict(grade, rating=scheduled), now, raw)
        passed = objective
        if passed:
            d["checked_at"] = db.fmt(now)
        result = dict(passed=passed, rating=grade["rating"], sched_rating=scheduled, raw_rating=grade["rating"],
                      feedback=grade["feedback"], checked_at=d["checked_at"], rev=d["rev"] + 1)
        d["quiz"].update(state="passed" if passed else "failed", result=result)
        days.save(conn, d)
        return result
