"""Validated Studio quiz/report progress snapshots stored in work JSON."""

from __future__ import annotations

import json

MAX_TEXT = 20000
MAX_ANSWERS = 200
MAX_CHECKPOINTS = 500
MAX_BYTES = 256 * 1024
SELF_RATINGS = ("pending", "met", "needs_review")
ANSWER_KEYS = {"picked", "text", "submitted", "self_rating"}


class ProgressError(ValueError):
    """Raised for any malformed progress snapshot (mapped to 422 invalid_progress)."""


def _fail():
    raise ProgressError("invalid_progress")


def _questions(content) -> dict:
    items = content.get("questions") if isinstance(content, dict) else None
    if not isinstance(items, list):
        return {}
    return {item["id"]: item for item in items if isinstance(item, dict) and isinstance(item.get("id"), str)}


def _checkpoints(content) -> set[str]:
    items = content.get("checkpoints") if isinstance(content, dict) else None
    if not isinstance(items, list):
        return set()
    return {item["id"] for item in items if isinstance(item, dict) and isinstance(item.get("id"), str)}


def _answer(raw, question: dict) -> dict:
    if not isinstance(raw, dict) or not set(raw) <= ANSWER_KEYS:
        _fail()
    options = question.get("options") if isinstance(question.get("options"), list) else []
    picked = raw.get("picked", [])
    if not isinstance(picked, list):
        _fail()
    clean = []
    for index in picked:
        if type(index) is not int or not 0 <= index < len(options):
            _fail()
        clean.append(index)
    picked = sorted(set(clean))
    text = raw.get("text", "")
    if not isinstance(text, str):
        _fail()
    text = text.replace("\0", "")
    if len(text) > MAX_TEXT:
        _fail()
    submitted = raw.get("submitted", False)
    if type(submitted) is not bool:
        _fail()
    rating = raw.get("self_rating")
    if rating not in (None, *SELF_RATINGS):
        _fail()
    if question.get("type") != "short" and rating is not None:
        _fail()
    if rating is not None and not submitted:
        _fail()
    return {"picked": picked, "text": text, "submitted": submitted, "self_rating": rating}


def _quiz(raw, content) -> dict:
    if not isinstance(raw, dict) or not set(raw) <= {"cursor", "answers"}:
        _fail()
    if "cursor" not in raw or "answers" not in raw:
        _fail()
    questions = _questions(content)
    cursor = raw["cursor"]
    if type(cursor) is not int or not 0 <= cursor < len(questions):
        _fail()
    answers = raw["answers"]
    if not isinstance(answers, dict) or len(answers) > MAX_ANSWERS:
        _fail()
    normalized = {}
    for key in sorted(answers):
        question = questions.get(key)
        if not isinstance(key, str) or question is None:
            _fail()
        normalized[key] = _answer(answers[key], question)
    return {"cursor": cursor, "answers": normalized}


def _report(raw, content) -> dict:
    if not isinstance(raw, dict) or set(raw) != {"completed_checkpoint_ids"}:
        _fail()
    ids = raw["completed_checkpoint_ids"]
    valid = _checkpoints(content)
    if not isinstance(ids, list) or len(ids) > MAX_CHECKPOINTS:
        _fail()
    for item in ids:
        if not isinstance(item, str) or item not in valid:
            _fail()
    return {"completed_checkpoint_ids": sorted(set(ids))}


def parse(payload, work: dict) -> tuple[int, dict]:
    """Validate a full progress snapshot against the ready work content."""
    if not isinstance(payload, dict) or set(payload) != {"base_rev", "progress"}:
        _fail()
    base_rev = payload["base_rev"]
    if type(base_rev) is not int or base_rev < 0:
        _fail()
    raw = payload["progress"]
    if not isinstance(raw, dict) or not set(raw) <= {"quiz", "report"}:
        _fail()
    quiz_raw, report_raw = raw.get("quiz"), raw.get("report")
    kind = work.get("studio_kind")
    content = work.get("content") if isinstance(work.get("content"), dict) else {}
    if quiz_raw is not None:
        if kind != "quiz":
            _fail()
        quiz = _quiz(quiz_raw, content)
    else:
        quiz = None
    if report_raw is not None:
        if kind != "report":
            _fail()
        report = _report(report_raw, content)
    else:
        report = None
    if kind == "quiz" and quiz is None and report is None:
        pass
    progress = {"quiz": quiz, "report": report}
    encoded = json.dumps(progress, ensure_ascii=False, sort_keys=True, separators=(",", ":")).encode("utf-8")
    if len(encoded) > MAX_BYTES:
        _fail()
    return base_rev, progress


validate = parse
