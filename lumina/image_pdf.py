"""Scanned PDFs as image pages (V14-24): the original file is kept, each page is one image atom.

The plain `POST /v3/sources` still rejects a PDF with no text layer (`scanned_pdf`); this explicit
mode is the opt-in path. A transcript is always saved separately as a derived, marked source and
never written back onto the original atoms.
"""

import json

from fastapi import APIRouter, Depends, HTTPException, Request, Response
from pydantic import BaseModel, Field
from starlette.concurrency import run_in_threadpool

from . import db, library, origin, sources_v3, storage

router = APIRouter(prefix="/v3/sources")
ORIGIN = "image_pdf"
TRANSCRIBED = "transcribed"
MAX_PAGES = 1000


def title_of(filename):
    stem = (filename or "").rsplit("/", 1)[-1].rsplit("\\", 1)[-1]
    return stem.rsplit(".", 1)[0].strip()[:200] or "扫描 PDF"


def page_atoms(count):
    return [dict(ordinal=i, concept_key=f"第 {i + 1} 页", body="", start_sec=None, end_sec=None, requires=[],
                 kind="image_page", locator=dict(type="pdf", page=i + 1)) for i in range(count)]


@router.post("/image-pdf", status_code=201)
async def create_image_pdf(request: Request, response: Response, ctx=Depends(db.session_ctx)):
    async with storage._upload(request, "file", 50) as (fields, file):
        if not file:
            raise HTTPException(422, "pdf_required")
        if fields.get("kind") not in (None, "pdf") or set(fields) - {"kind", "title"}:
            raise HTTPException(422, "invalid_request")
        title = (fields.get("title") or "").strip()[:200] or title_of(file.filename)
        if "\0" in title:
            raise HTTPException(422, "invalid_request")
        count = await run_in_threadpool(sources_v3.pdf_checks, file)
        atoms = page_atoms(count)
        kwargs = dict(origin=ORIGIN, file=file, review=False)
        response.status_code, sid = await run_in_threadpool(
            sources_v3.save_snapshot, ctx, "pdf", title, atoms, **kwargs)
        result = await run_in_threadpool(lambda: library.summary(library.sources(ctx, sid)))
    return {k: v for k, v in result.items() if k not in ("reader_rev", "resume")}


class Transcript(BaseModel, extra="forbid"):
    page: int = Field(ge=1, le=MAX_PAGES)
    text: str = Field(min_length=1, max_length=20000, pattern=r"\S")


@router.post("/{sid}/transcribe", status_code=201)
def transcribe(sid: str, data: Transcript, ctx=Depends(db.session_ctx)):
    """Save one page's AI transcript as a derived source marked「AI 转写·待核对」; the PDF is untouched."""
    conn, user = ctx
    row = library.sources(ctx, sid)
    if row is None or row["kind"] != "pdf" or row["owner_id"] != user["id"]:
        raise HTTPException(404, "source_not_found")
    if not any(a.get("kind") == "image_page" and (a.get("locator") or {}).get("page") == data.page
               for a in json.loads(row["atoms_json"])):
        raise HTTPException(422, "image_page_required")
    try:
        built = origin.build(conn, user["id"], source_id=sid, locator=dict(type="pdf", page=data.page),
                             rev=library.snapshot(row), page=data.page)
    except origin.StaleOrigin:
        raise HTTPException(409, "stale_origin") from None
    atoms = [dict(ordinal=0, concept_key=f"AI 转写 · 第 {data.page} 页", body=data.text, start_sec=None, end_sec=None,
                  requires=[], kind="transcript", locator=dict(type="pdf", page=data.page), origin=built)]
    title = f"AI 转写·待核对 · {row['title']} · 第 {data.page} 页"
    _, derived = sources_v3.save_snapshot(ctx, "article", title, atoms, origin=TRANSCRIBED, review=False)
    return {"source_id": sid, "derived_source_id": derived, "page": data.page, "saved_as": TRANSCRIBED,
            "review_required": True}
