"""Whitelisted review evidence (review_logs.evidence_json) and the independent-mastery projection."""

from __future__ import annotations

import hashlib
import json
import re

from . import library

LIMIT = 512
SOURCES = ("self_rating", "recall", "strict_quiz", "spot_check", "extra_practice")
OBJECTIVE = ("strict_quiz", "spot_check")
REQUIRED = ("v", "source", "assisted", "objective_pass", "hint_used", "raw_rating", "sched_rating",
            "attempt_id", "request_sha256")
OPTIONAL = ("item_rev", "pred_r", "error_cause", "duration_ms", "new_card", "practice_kind")
ERROR_CAUSES = ("concept", "reading", "steps", None)
_ATTEMPT = re.compile(r"[A-Za-z0-9_-]{8,64}")
_SHA = re.compile(r"[0-9a-f]{64}")


def dumps(value) -> str:
    return json.dumps(value, sort_keys=True, separators=(",", ":"), ensure_ascii=False, allow_nan=False)


def log_id(uid: str, node_id: str, attempt_id: str) -> str:
    """Derived primary key: one attempt of one node by one user yields one log."""
    return "rl_" + hashlib.sha256(f"{uid}\0{node_id}\0{attempt_id}".encode()).hexdigest()


def request_digest(node_id: str, payload) -> str:
    """Hash what is being answered; the attempt key and the expected revision are not part of it."""
    fields = ("rating", "session_id", "transcript", "seconds", "intent", "practice_kind")
    body = {name: getattr(payload, name, None) for name in fields}
    body["node_id"] = node_id
    return hashlib.sha256(dumps(body).encode()).hexdigest()


def validate(data: dict) -> None:
    if set(data) != set(REQUIRED + OPTIONAL):
        raise ValueError("evidence_keys")
    if data["v"] != 1 or data["source"] not in SOURCES or data["error_cause"] not in ERROR_CAUSES:
        raise ValueError("evidence_value")
    if data["practice_kind"] not in ("confusion", None):
        raise ValueError("evidence_value")
    # Extra practice records evidence only: it never carries a scheduled rating or a confusion tag elsewhere.
    if data["source"] == "extra_practice" and data["sched_rating"] is not None:
        raise ValueError("evidence_extra_practice")
    if data["source"] != "extra_practice" and data["practice_kind"] is not None:
        raise ValueError("evidence_practice_kind")
    if not isinstance(data["attempt_id"], str) or not _ATTEMPT.fullmatch(data["attempt_id"]):
        raise ValueError("evidence_attempt")
    if not isinstance(data["request_sha256"], str) or not _SHA.fullmatch(data["request_sha256"]):
        raise ValueError("evidence_digest")
    for name in ("assisted", "hint_used"):
        if not isinstance(data[name], bool):
            raise ValueError("evidence_value")
    if data["objective_pass"] is not None and not isinstance(data["objective_pass"], bool):
        raise ValueError("evidence_value")
    if data["new_card"] is not None and not isinstance(data["new_card"], bool):
        raise ValueError("evidence_value")
    if type(data["raw_rating"]) is not int or not 1 <= data["raw_rating"] <= 4:
        raise ValueError("evidence_rating")
    if data["sched_rating"] is not None and (type(data["sched_rating"]) is not int
                                             or not 1 <= data["sched_rating"] <= 4):
        raise ValueError("evidence_rating")
    if data["pred_r"] is not None and not (isinstance(data["pred_r"], (int, float)) and 0 <= data["pred_r"] <= 1):
        raise ValueError("evidence_value")
    if data["duration_ms"] is not None and (type(data["duration_ms"]) is not int
                                            or not 0 <= data["duration_ms"] <= 86_400_000):
        raise ValueError("evidence_value")
    if data["item_rev"] is not None and (not isinstance(data["item_rev"], str) or len(data["item_rev"]) > 80):
        raise ValueError("evidence_value")


def build(source: str, **fields) -> str:
    """Serialize one whitelisted record; every optional key is always present (null when unknown)."""
    data = dict(v=1, source=source, attempt_id=fields.pop("attempt_id"), request_sha256=fields.pop("request_sha256"))
    data.update({name: None for name in OPTIONAL})
    data.update({name: fields.pop(name, None) for name in ("assisted", "objective_pass", "hint_used", "sched_rating")})
    data["raw_rating"] = fields.pop("raw_rating")
    data.update(fields)
    validate(data)
    raw = dumps(data)
    if len(raw.encode("utf-8")) > LIMIT:
        raise ValueError("evidence_too_large")
    return raw


def load(raw) -> dict:
    """Older logs are `{}`: evidence unknown, never inferred."""
    try:
        data = json.loads(raw or "{}")
    except (ValueError, TypeError):
        return {}
    return data if isinstance(data, dict) else {}


def item_rev(conn, node_row) -> str | None:
    """The revision of the material an item was answered from: its source snapshot hash."""
    row = conn.execute("SELECT * FROM sources WHERE id=?", (node_row["source_id"],)).fetchone()
    return library.snapshot(row) if row else None


def independent_mastered(conn, uid: str, node_id: str, current_rev: str | None) -> bool:
    """Read projection, not a column: the latest independent objective evidence for this item decides."""
    rows = conn.execute("SELECT evidence_json FROM review_logs WHERE user_id=? AND node_id=?"
                        " ORDER BY reviewed_at DESC,id DESC", (uid, node_id))
    for row in rows:
        data = load(row["evidence_json"])
        if _independent(data):
            # A later independent failure revokes mastery; stale evidence from another revision proves nothing.
            return data["objective_pass"] is True and data.get("item_rev") == current_rev
    return False


def independent(conn, uid: str, node_id: str) -> bool:
    """The projection for a node's current material revision."""
    row = conn.execute("SELECT * FROM nodes WHERE id=?", (node_id,)).fetchone()
    return row is not None and independent_mastered(conn, uid, node_id, item_rev(conn, row))


def _independent(data: dict) -> bool:
    return (data.get("source") in OBJECTIVE and data.get("objective_pass") is not None
            and data.get("assisted") is False and data.get("hint_used") is False)


def mastered_map(conn, uid: str, node_ids: list[str]) -> dict[str, bool]:
    """Batch the projection for one page: one query for revisions, one for their logs, newest first."""
    result = dict.fromkeys(node_ids, False)
    revs = {}
    for row in conn.execute(f"SELECT n.id,s.snapshot_hash,s.atoms_json,s.kind,s.origin,s.url FROM nodes n"
                            f" JOIN sources s ON s.id=n.source_id WHERE n.user_id=? AND n.id IN ({','.join('?' * len(node_ids))})",
                            (uid, *node_ids)):
        revs[row["id"]] = library.snapshot(row)
    rows = conn.execute(f"SELECT node_id,evidence_json FROM review_logs WHERE user_id=?"
                        f" AND node_id IN ({','.join('?' * len(node_ids))}) ORDER BY reviewed_at DESC,id DESC",
                        (uid, *node_ids))
    for row in rows:
        data = load(row["evidence_json"])
        if row["node_id"] in revs and _independent(data):
            result[row["node_id"]] = data["objective_pass"] is True and data.get("item_rev") == revs.pop(row["node_id"])
    return result
