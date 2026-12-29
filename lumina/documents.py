"""Independent folder and Markdown documents. All mutations hold the user's write lock."""

import json
import re
from typing import Literal
from urllib.parse import quote

from fastapi import APIRouter, Depends, HTTPException, Query, Response
from fastapi.responses import JSONResponse
from pydantic import BaseModel, Field

from . import db, library, links, usage
from .library import LIMIT, page
from .subtitles import normalize_key

router = APIRouter(prefix="/v3")
DOCS = "/documents"
DOC = DOCS + "/{doc}"


class Create(BaseModel, extra="forbid"):
    kind: Literal["note", "folder"]
    title: str
    parent_id: str | None = None
    markdown: str = ""
    tags: list[str] = []
    ai_excluded: int = Field(0, ge=0, le=1, strict=True)


class Patch(BaseModel, extra="forbid"):
    base_rev: int = Field(ge=1, strict=True)
    title: str | None = None
    parent_id: str | None = None
    markdown: str | None = None
    tags: list[str] | None = None
    ai_excluded: int = Field(0, ge=0, le=1, strict=True)


class Import(BaseModel, extra="forbid"):
    filename: str
    parent_id: str | None = None
    text: str


def snapshot(ctx=Depends(db.session_ctx)):
    """Keep the revision, path, links and body from one read snapshot."""
    conn = ctx[0]
    conn.execute("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY" if isinstance(conn, db.Postgres) else "BEGIN")
    try:
        yield ctx
    finally:
        conn.execute("ROLLBACK")


def tree(conn, uid):
    rows = conn.execute("SELECT id,parent_id,kind,title,name_key,tags_json,rev,updated_at,ai_excluded"
                        " FROM documents WHERE user_id=?", (uid,))
    return links.Tree(dict(r) for r in rows)


def metadata(row):
    locked = row["ai_excluded"] if "ai_excluded" in row.keys() else 0
    return {**{k: row[k] for k in ("id", "parent_id", "kind", "title", "rev", "updated_at")},
            "tags": json.loads(row["tags_json"]), "ai_excluded": locked}


def effective(index, row):
    """The strictest value along the parent chain: one locked ancestor locks every descendant."""
    if row["ai_excluded"] if "ai_excluded" in row.keys() else 0:
        return 1
    return max((index.get(a["id"])["ai_excluded"] for a in index.ancestors(row["parent_id"])), default=0)


def view(index, row):
    return dict(metadata(row), effective_ai_excluded=effective(index, row))


def detail(conn, uid, index, doc):
    row = index.get(doc)
    return dict(view(index, row), markdown=links.body(conn, uid, doc), breadcrumbs=index.ancestors(row["parent_id"]))


def conflict(row, reason="revision_conflict"):
    return JSONResponse({"detail": reason, "rev": row["rev"]}, status_code=409)


def save(ctx, data, doc=None):
    conn, user = ctx
    uid = user["id"]
    with db.tx(conn, uid):
        before = tree(conn, uid)
        old = None
        if doc is None:
            doc, rev, original = db.new_id("doc_"), 1, ""
            fields = data.model_dump()
        else:
            old = before.get(doc)
            if data.base_rev != old["rev"]:
                return conflict(old)
            rev, original = old["rev"] + 1, links.body(conn, uid, doc)
            fields = dict(metadata(old), markdown=original, ai_excluded=old["ai_excluded"])
            fields.update(data.model_dump(exclude_unset=True, exclude={"base_rev"}))
        title, parent, kind = fields["title"], fields["parent_id"], fields["kind"]
        markdown, tags = fields["markdown"], fields["tags"]
        if None in (title, markdown, tags) or "\0" in markdown or any("\0" in t for t in tags):
            raise HTTPException(422, "invalid_document")
        if kind == "folder" and (markdown or tags):
            raise HTTPException(422, "folder_content")
        title = title.strip()
        key = normalize_key(title)
        if (key in ("", ".", "..") or usage.size(key) > 255 or re.search(r"[/\\|#^\[\]]", key)
                or re.search(r"[\x00-\x1f\x7f]", title)):
            raise HTTPException(422, "invalid_title")
        before.ancestors(parent, doc)
        for row in before.rows.values():
            if row["id"] != doc and row["parent_id"] == parent and row["name_key"] == key:
                return conflict(row, "duplicate_name")
        display = {}
        for tag in tags:
            if tag.strip():
                display.setdefault(normalize_key(tag), tag.strip())
        values = (title, key, parent, markdown, json.dumps(list(display.values()), ensure_ascii=False),
                  links.project(markdown), rev, db.fmt(db.now()), fields["ai_excluded"])
        if rev == 1:
            conn.execute("INSERT INTO documents (title,name_key,parent_id,markdown,tags_json,links_json,"
                         "rev,updated_at,ai_excluded,user_id,id,kind) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)",
                         (*values, uid, doc, kind))
        else:
            if conn.execute("UPDATE documents SET title=?,name_key=?,parent_id=?,markdown=?,tags_json=?,"
                            "links_json=?,rev=?,updated_at=?,ai_excluded=? WHERE user_id=? AND id=? AND rev=?",
                            (*values, uid, doc, rev - 1)).rowcount != 1:
                raise HTTPException(409, "revision_conflict")
        delta = usage.size(markdown) - usage.size(original)
        after = tree(conn, uid)
        if old is None or title != old["title"] or parent != old["parent_id"]:
            delta += links.rewrite(conn, uid, before, after, doc)
        usage.adjust(conn, uid, delta)
        return detail(conn, uid, after, doc)


@router.get(DOCS)
def listing(parent_id: str | None = None, tag: str | None = None, cursor: str | None = None,
            limit: int = LIMIT, ctx=Depends(db.session_ctx)):
    index = tree(ctx[0], ctx[1]["id"])
    index.ancestors(parent_id)
    rows = []
    for r in index.rows.values():
        if not ((tag and parent_id is None) or r["parent_id"] == parent_id):
            continue
        item = {k: v for k, v in metadata(r).items() if k != "ai_excluded"}
        eff = effective(index, r)
        if eff or r["ai_excluded"]:
            item["ai_excluded"], item["effective_ai_excluded"] = r["ai_excluded"], eff
        rows.append(item)
    if tag:
        rows = [r for r in rows if normalize_key(tag) in map(normalize_key, r["tags"])]
    return page(rows, cursor, limit, lambda r: (normalize_key(r["title"]), r["id"]))


@router.post(DOCS, status_code=201)
def create(data: Create, ctx=Depends(db.session_ctx)):
    return save(ctx, data)


@router.get(DOCS + "/suggest")
def suggest(q: str = "", cursor: str | None = None, limit: int = LIMIT, ctx=Depends(db.session_ctx)):
    index = tree(ctx[0], ctx[1]["id"])
    rows = [dict(id=d, title=index.get(d)["title"], path=index.path(d))
            for d in index.paths if normalize_key(q) in normalize_key(index.path(d))]
    return page(rows, cursor, limit, lambda r: (normalize_key(r["path"]), r["id"]))


@router.post(DOCS + "/import", status_code=201)
def import_note(data: Import, ctx=Depends(db.session_ctx)):
    if not data.filename.lower().endswith(".md"):
        raise HTTPException(415, "markdown_required")
    return save(ctx, Create(kind="note", title=data.filename[:-3], parent_id=data.parent_id,
                            markdown=data.text, tags=library.frontmatter(data.text)))


@router.get(DOC)
def read(doc: str, ctx=Depends(snapshot)):
    conn, uid = ctx[0], ctx[1]["id"]
    return detail(conn, uid, tree(conn, uid), doc)


@router.patch(DOC)
def edit(doc: str, data: Patch, ctx=Depends(db.session_ctx)):
    return save(ctx, data, doc)


@router.delete(DOC, status_code=204)
def delete(doc: str, base_rev: int = Query(ge=1), ctx=Depends(db.session_ctx)):
    conn, uid = ctx[0], ctx[1]["id"]
    with db.tx(conn, uid):
        index = tree(conn, uid)
        row = index.get(doc)
        if base_rev != row["rev"]:
            return conflict(row)
        if any(r["parent_id"] == doc for r in index.rows.values()):
            return conflict(row, "folder_not_empty")
        usage.adjust(conn, uid, -usage.size(links.body(conn, uid, doc)))
        conn.execute("DELETE FROM documents WHERE user_id=? AND id=?", (uid, doc))
    return Response(status_code=204)


@router.get(DOC + "/links")
def outgoing(doc: str, cursor: str | None = None, limit: int = LIMIT, ctx=Depends(snapshot)):
    conn, uid = ctx[0], ctx[1]["id"]
    return page(tree(conn, uid).links(conn, uid, doc, False), cursor, limit, lambda r: (doc, r["offset"]))


@router.get(DOC + "/backlinks")
def incoming(doc: str, cursor: str | None = None, limit: int = LIMIT, ctx=Depends(snapshot)):
    conn, uid = ctx[0], ctx[1]["id"]
    return page(tree(conn, uid).links(conn, uid, doc, True), cursor, limit, lambda r: (r["doc_id"], r["offset"]))


@router.get(DOC + "/markdown")
def export(doc: str, ctx=Depends(snapshot)):
    item = read(doc, ctx)
    if item["kind"] != "note":
        raise HTTPException(409, "note_required")
    safe = re.sub(r'[:*?"<>]', "_", item["title"]).strip(". ")
    return Response(item["markdown"], media_type="text/markdown", headers={
        "Content-Disposition": "attachment; filename*=UTF-8''" + quote(safe + ".md", safe="")})


@router.get("/tags")
def tags(cursor: str | None = None, limit: int = LIMIT, ctx=Depends(db.session_ctx)):
    counts = {}
    for row in tree(ctx[0], ctx[1]["id"]).rows.values():
        for tag in json.loads(row["tags_json"]):
            counts.setdefault(normalize_key(tag), dict(tag=tag, count=0))["count"] += 1
    return page(counts.values(), cursor, limit, lambda r: (normalize_key(r["tag"]),))
