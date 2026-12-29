"""Normalized vector ink pages stored in the first reader node without schema changes."""

from __future__ import annotations

import json
from typing import Literal

from fastapi import HTTPException
from fastapi.responses import JSONResponse
from pydantic import BaseModel, ConfigDict, Field, field_validator

from . import db, library, usage

PAGE_LIMIT = 256 * 1024
SOURCE_LIMIT = 2 * 1024 * 1024
MAX_STROKES = 200
MAX_POINTS = 2048


class Stroke(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)

    id: str = Field(min_length=1, max_length=64, pattern=r"^[^\x00-\x1f\x7f]+$")
    tool: Literal["pen", "highlighter"]
    color: str = Field(pattern=r"^#[0-9A-Fa-f]{6}$")
    width: float = Field(gt=0, le=1)
    points: list[float] = Field(min_length=2, max_length=MAX_POINTS * 2)

    @field_validator("points")
    @classmethod
    def finite_unit_points(cls, value):
        if len(value) % 2 or any(not 0 <= point <= 1 for point in value):
            raise ValueError("invalid_points")
        return value


class InkWrite(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)

    base_rev: int = Field(ge=0)
    client_id: str = Field(min_length=1, max_length=128, pattern=r"^[^\x00-\x1f\x7f]+$")
    strokes: list[Stroke] = Field(max_length=MAX_STROKES)


def _size(strokes):
    return len(json.dumps(strokes, ensure_ascii=False, separators=(",", ":")).encode("utf-8"))


def _state(row):
    try:
        state = json.loads(row["reader_json"] or "{}")
    except (ValueError, TypeError):
        state = {}
    if not isinstance(state, dict):
        state = {}
    ink = state.get("ink")
    pages = ink.get("pages") if isinstance(ink, dict) else None
    if not isinstance(pages, dict):
        pages = {}
    return state, ink if isinstance(ink, dict) else {}, pages


def _max_page(source):
    if source["kind"] not in ("pdf", "article"):
        raise HTTPException(422, "ink_unsupported")
    try:
        atoms = json.loads(source["atoms_json"] or "[]")
    except (ValueError, TypeError):
        atoms = []
    pages = []
    for atom in atoms if isinstance(atoms, list) else []:
        if not isinstance(atom, dict):
            continue
        locator = atom.get("locator") if isinstance(atom.get("locator"), dict) else {}
        page = atom.get("page", locator.get("page"))
        if type(page) is int and page > 0:
            pages.append(page)
    return max(pages) if pages else 1


def _source(ctx, sid):
    source = library.sources(ctx, sid)
    if source is None:
        raise HTTPException(404, "source_not_found")
    return source


def _check_page(source, page):
    if page < 1 or page > _max_page(source):
        raise HTTPException(422, "invalid_page")


def get(ctx, sid, page):
    source = _source(ctx, sid)
    _check_page(source, page)
    _, _, pages = _state(source)
    entry = pages.get(str(page))
    entry = entry if isinstance(entry, dict) else {}
    strokes = entry.get("strokes")
    client_id = entry.get("client_id")
    return dict(reader_rev=source["reader_rev"], page=page,
                client_id=client_id if isinstance(client_id, str) else None,
                strokes=strokes if isinstance(strokes, list) else [])


def put(ctx, sid, page, data):
    conn, user = ctx
    uid = user["id"]
    strokes = [stroke.model_dump() for stroke in data.strokes]
    if _size(strokes) > PAGE_LIMIT:
        raise HTTPException(413, "ink_too_large")
    with db.tx(conn, uid):
        source = _source(ctx, sid)
        _check_page(source, page)
        current = source["reader_rev"]
        state, ink, pages = _state(source)
        existing = pages.get(str(page))
        if isinstance(existing, dict) and existing.get("client_id") == data.client_id:
            stored = existing.get("strokes")
            return dict(reader_rev=current, page=page, client_id=data.client_id,
                        strokes=stored if isinstance(stored, list) else [])
        if data.base_rev != current:
            return JSONResponse({"detail": "revision_conflict", "rev": current, "reader_rev": current}, 409)
        new_pages = dict(pages)
        new_pages[str(page)] = {"client_id": data.client_id, "strokes": strokes}
        total = sum(_size(entry.get("strokes") if isinstance(entry, dict) else []) for entry in new_pages.values())
        if total > SOURCE_LIMIT:
            raise HTTPException(413, "ink_too_large")
        state["ink"] = {**ink, "pages": new_pages}
        old_json = source["reader_json"] or "{}"
        new_json = json.dumps(state, ensure_ascii=False)
        usage.adjust(conn, uid, usage.ink_bytes(new_json) - usage.ink_bytes(old_json))
        conn.execute("UPDATE nodes SET reader_json=?, reader_rev=reader_rev+1 WHERE user_id=? AND id=?",
                     (new_json, uid, source["reader_id"]))
        return dict(reader_rev=current + 1, page=page, client_id=data.client_id, strokes=strokes)
