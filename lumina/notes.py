"""Live notes: node views, body edits, L1 margins and L3 confirmed diffs."""

from __future__ import annotations

import json
import threading

from fastapi import APIRouter, Depends, HTTPException, Response

from . import adapters, ai_visibility, db, entitlements, fsrs, origin, usage
from .models import AnnotationIn, BodyIn, DiffAcceptIn, DiffIn
from .prompts import build_note_diff_messages

router = APIRouter()
_PREVIEWS: dict[tuple[str, str], tuple[float, dict]] = {}
_LOCK = threading.Lock()


def first_sentence(text: str) -> str:
    clean = (text or "").strip()
    if not clean:
        return ""
    line = clean.splitlines()[0].strip()
    for mark in "。！？!?":
        index = line.find(mark)
        if index >= 0:
            return line[: index + 1]
    return line


def node_view(row, moment=None) -> dict:
    moment = moment or db.now()
    r = fsrs.retrievability(row["stability"], db.parse(row["last_review_at"]), moment)
    return {
        "source_id": row["source_id"], "node_id": row["id"], "start_sec": row["start_sec"],
        "ordinal": row["ordinal"], "concept_key": row["concept_key"], "body": row["body"],
        "end_sec": row["end_sec"], "annotations": json.loads(row["annotations_json"]),
        "stability": row["stability"], "difficulty": row["difficulty"],
        "last_rating": row["last_rating"], "last_review_at": row["last_review_at"],
        "next_review_at": row["next_review_at"], "retrievability": r,
        "health": fsrs.health(row["last_rating"], r),
    }


def node_row(conn, user_id: str, node_id: str):
    row = conn.execute(
        "SELECT * FROM nodes WHERE user_id=? AND id=?", (user_id, node_id)
    ).fetchone()
    if row is None:
        raise HTTPException(status_code=404, detail="node_not_found")
    return row


def make_preview(user_id: str, node_id: str, selection: str, body: str) -> dict:
    from contextlib import closing
    with closing(db.connect()) as conn:
        ai_visibility.assert_ai_allowed(conn, user_id, node_ids=[node_id],
                                        detail="node_not_found")  # locked derivative: no model call
    if adapters.llm_config():
        # WS previews run independently of the receive loop and its connection.
        with closing(db.connect()) as conn:
            entitlements.reserve_model(conn, user_id)
    item = {"preview_id": db.new_id("pv_"), "node_id": node_id,
            "append": adapters.l3_append(selection, build_note_diff_messages(selection, body))}
    with _LOCK:
        db.pending(_PREVIEWS, (user_id, node_id), {**item, "user_id": user_id})
    return item


def take_preview(user_id: str, node_id: str, preview_id: str) -> dict:
    with _LOCK:
        item = db.pending(_PREVIEWS, (user_id, node_id))
        if item is None or item["preview_id"] != preview_id:
            raise HTTPException(status_code=404, detail="preview_not_found")
        _PREVIEWS.pop((user_id, node_id), None)
    return item


@router.get("/nodes/{node_id}")
def get_node(node_id: str, ctx=Depends(db.session_ctx)) -> dict:
    conn, user = ctx
    return origin.attach(conn, user["id"], [node_view(node_row(conn, user["id"], node_id))])[0]


@router.patch("/nodes/{node_id}")
def patch_node(node_id: str, payload: BodyIn, ctx=Depends(db.session_ctx)) -> dict:
    conn, user = ctx
    with db.tx(conn, user["id"]):
        old = node_row(conn, user["id"], node_id)
        usage.adjust(conn, user["id"], usage.size(payload.body) - usage.size(old["body"]))
        conn.execute(
            "UPDATE nodes SET body=? WHERE user_id=? AND id=?", (payload.body, user["id"], node_id)
        )
        return node_view(node_row(conn, user["id"], node_id))


@router.post("/nodes/{node_id}/annotations", status_code=201)
def add_annotation(node_id: str, payload: AnnotationIn, ctx=Depends(db.session_ctx)) -> dict:
    conn, user = ctx
    with db.tx(conn, user["id"]):
        row = node_row(conn, user["id"], node_id)
        annotations = json.loads(row["annotations_json"])
        entry = {"id": db.new_id("l1_"), "quote": payload.quote, "text": payload.text}
        annotations.append(entry)
        usage.adjust(conn, user["id"], usage.margins([entry]))
        conn.execute(
            "UPDATE nodes SET annotations_json=? WHERE user_id=? AND id=?",
            (json.dumps(annotations, ensure_ascii=False), user["id"], node_id),
        )
    return entry


@router.delete("/nodes/{node_id}/annotations/{annotation_id}", status_code=204)
def delete_annotation(node_id: str, annotation_id: str, ctx=Depends(db.session_ctx)) -> Response:
    conn, user = ctx
    with db.tx(conn, user["id"]):
        row = node_row(conn, user["id"], node_id)
        annotations = json.loads(row["annotations_json"])
        kept = [item for item in annotations if item["id"] != annotation_id]
        if len(kept) == len(annotations):
            raise HTTPException(status_code=404, detail="annotation_not_found")
        usage.adjust(conn, user["id"], usage.margins(kept) - usage.margins(annotations))
        conn.execute(
            "UPDATE nodes SET annotations_json=? WHERE user_id=? AND id=?",
            (json.dumps(kept, ensure_ascii=False), user["id"], node_id),
        )
    return Response(status_code=204)


@router.post("/nodes/{node_id}/diff")
def preview_diff(node_id: str, payload: DiffIn, ctx=Depends(db.session_ctx)) -> dict:
    conn, user = ctx
    row = node_row(conn, user["id"], node_id)
    return make_preview(user["id"], node_id, payload.selection, row["body"])


@router.post("/nodes/{node_id}/diff/accept")
def accept_diff(node_id: str, payload: DiffAcceptIn, ctx=Depends(db.session_ctx)) -> dict:
    conn, user = ctx
    item = take_preview(user["id"], node_id, payload.preview_id)
    with db.tx(conn, user["id"]):
        usage.adjust(conn, user["id"], usage.size(item["append"]))
        conn.execute("UPDATE nodes SET body=body || ? WHERE user_id=? AND id=?",
                     (item["append"], user["id"], node_id))
        return node_view(node_row(conn, user["id"], node_id))
