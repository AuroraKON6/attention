"""Selection card drafts: bounded Studio artifacts (kind=studio, origin=studio) with no nodes.

A draft is never scheduled and never indexed. Confirming it goes through the existing
`enroll-fsrs` path, which alone builds a real source, verifies each card's origin and then
drops the draft mapping. CardLint is local and model-free; a card without an origin cannot
be confirmed.
"""

from fastapi import APIRouter, Depends, HTTPException
from pydantic import Field

from . import card_lint, db, origin, studio_enroll, studio_gen as gen, studio_store as store, usage

router = APIRouter(prefix="/v3/studio")
DRAFT_STATUS = "draft"


class Card(gen.Strict):
    front: str = Field(min_length=1, max_length=10000)
    back: str = Field(min_length=1, max_length=20000)
    tag: str | None = Field(None, max_length=120)
    type: str | None = Field(None, max_length=32)


class Draft(gen.Strict):
    title: gen.Text | None = Field(None, max_length=120)
    cards: list[Card] = Field(min_length=1, max_length=16)
    origin: dict | None = None


class Edit(gen.Strict):
    base_rev: int = Field(ge=1)
    cards: list[Card] = Field(min_length=1, max_length=16)
    title: gen.Text | None = Field(None, max_length=120)


def _origin(conn, uid, raw):
    """A reader-supplied origin is verified verbatim now and again at confirmation."""
    if not isinstance(raw, dict):
        return None
    try:
        return origin.build(conn, uid, **{k: v for k, v in raw.items() if k in origin.KEYS and k != "v"})
    except (origin.StaleOrigin, TypeError):
        return None


def _issues(work, indices=None):
    cards = work["content"]["cards"]
    chosen = list(range(len(cards))) if indices is None else list(indices)
    base = (work.get("card_draft") or {}).get("origin")
    return card_lint.lint([dict(cards[i], type=cards[i].get("type") or "flashcard") for i in chosen],
                          [base for _ in chosen])


def _refs(origin_value):
    if not isinstance(origin_value, dict):
        return []
    if origin_value.get("source_id"):
        return ["src:" + origin_value["source_id"]]
    return ["doc:" + origin_value["doc_id"]] if origin_value.get("doc_id") else []


def _view(conn, uid, work):
    issues = _issues(work)
    view = {k: v for k, v in store.prune_mappings(conn, uid, work).items()
            if k not in ("config_json", "outline_json")}
    return dict(view, lint=issues, confirmable=not card_lint.blocking(issues))


def _insert(ctx, work):
    with db.tx(ctx[0], ctx[1]["id"]):
        store._insert_row(ctx[0], work, ctx[1]["id"])
        usage.adjust(ctx[0], ctx[1]["id"], usage.size(store.encode(work)))
    return _view(ctx[0], ctx[1]["id"], store.normalize(work))


@router.post("/card-drafts", status_code=201)
def create_draft(data: Draft, ctx=Depends(db.session_ctx)):
    conn, uid = ctx[0], ctx[1]["id"]
    origin_value = _origin(conn, uid, data.origin)
    now, wid = db.fmt(db.now()), db.new_id("stu_")
    title = data.title or "选区卡片"
    work = {
        "schema_version": 2, "id": wid, "studio_kind": "flashcards", "title": title, "mode": "local",
        "status": DRAFT_STATUS, "rev": 1, "source_refs": _refs(origin_value), "source_count": len(_refs(origin_value)),
        "created_at": now, "updated_at": now, "summary": f"选区卡片草稿 · {len(data.cards)} 张",
        "config_json": {}, "outline_json": None, "content": {"cards": [c.model_dump() for c in data.cards]},
        "content_rev": 1, "estimated_calls": 0, "actual_calls": 0, "error": None,
        "card_draft": {"origin": origin_value, "created_at": now},
    }
    return _insert(ctx, work)


@router.patch("/card-drafts/{artifact_id}")
def edit_draft(artifact_id: str, data: Edit, ctx=Depends(db.session_ctx)):
    conn, uid = ctx[0], ctx[1]["id"]

    def apply(work):
        work["content"] = {"cards": [c.model_dump() for c in data.cards]}
        work["content_rev"] = int(work.get("content_rev", 0)) + 1
        if data.title:
            work["title"] = data.title
        return None

    updated, _result, _prev = store.mutate(conn, uid, artifact_id, data.base_rev, {DRAFT_STATUS}, apply)
    return _view(conn, uid, store.normalize(updated))


@router.get("/card-drafts/{artifact_id}/lint")
def lint_draft(artifact_id: str, ctx=Depends(db.session_ctx)):
    work = store.load(ctx[0], ctx[1]["id"], artifact_id)
    if not work.get("card_draft"):
        raise HTTPException(404, "artifact_not_found")
    issues = _issues(work)
    return {"lint": issues, "confirmable": not card_lint.blocking(issues)}


def confirm(conn, uid, work, indices):
    """Inside the caller's transaction: block on a missing origin, then enroll through the one path."""
    issues = _issues(work, indices)
    if card_lint.blocking(issues):
        raise HTTPException(422, {"detail": "card_lint", "issues": card_lint.blocking(issues)})
    draft = work.get("card_draft") or {}
    try:
        origin.verify(conn, uid, draft.get("origin"))
    except origin.StaleOrigin:
        raise HTTPException(409, "stale_origin") from None
    return studio_enroll.enroll(conn, uid, work, indices)
