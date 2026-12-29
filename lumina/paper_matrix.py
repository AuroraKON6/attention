"""Read-only paper evidence matrix from one database snapshot."""

import json
import re
import unicodedata

from fastapi import APIRouter, Header, HTTPException
from fastapi.responses import Response

from . import db, learning_profile

router = APIRouter(prefix="/v3")

MAX_DOCS = 30
PREFIX_CHARS = 4097
FRONTMATTER_BYTES = 4096
BOM_BYTES = len("\ufeff".encode("utf-8"))
FIELD_BYTES = 512
MAX_CITATIONS = 8
MAX_PARAMS = 400
MAX_RESPONSE = 512 * 1024
TITLE_CHARS = 200

CELL_KEYS = ("question", "method", "finding", "limitation", "source")
WHITELIST = ("read_pass", *CELL_KEYS)
READ_PASSES = ("0", "1", "2", "3")
CITATION = re.compile(r"lumina://annotation/([A-Za-z0-9_-]{1,64})")

PROFILE_SQL = "SELECT settings_json FROM users WHERE id=?"
FOLDER_SQL = "SELECT id FROM documents WHERE user_id=? AND id=? AND kind='folder'"
NOTES_ROOT_SQL = ("SELECT id,title,substr(markdown,1,4097) AS prefix,rev,updated_at FROM documents"
                  " WHERE user_id=? AND kind='note' AND parent_id IS NULL ORDER BY name_key,id LIMIT 31")
NOTES_FOLDER_SQL = ("SELECT id,title,substr(markdown,1,4097) AS prefix,rev,updated_at FROM documents"
                    " WHERE user_id=? AND kind='note' AND parent_id=? ORDER BY name_key,id LIMIT 31")
CITATIONS_SQL = ("SELECT a.id,a.anchor_json,n.source_id,s.title,s.kind"
                 " FROM annotations a JOIN nodes n ON n.user_id=a.user_id AND n.id=a.node_id"
                 " JOIN sources s ON s.id=n.source_id"
                 " WHERE a.user_id=? AND (s.owner_id IS NULL OR s.owner_id=a.user_id)"
                 " AND a.id IN ({})")


def _blank_fields():
    return {key: None for key in CELL_KEYS}


def _status(status, reason=None, read_pass=None, fields=None):
    return {"status": status, "reason": reason, "read_pass": read_pass,
            "fields": fields if fields is not None else _blank_fields()}


def _parse_lines(lines):
    values, seen, previous = {}, set(), None
    for line in lines:
        if any(unicodedata.category(ch) == "Cc" for ch in line):
            return None, "control_char"
        stripped = line.strip(" \t")
        if not stripped or stripped.startswith("#"):
            continue
        if line[0] in " \t":
            if previous == "other":
                continue
            return None, "nested_or_block"
        if line.startswith("-"):
            return None, "nested_or_block"
        if ":" not in line:
            return None, "malformed_line"
        key_part, _, value_part = line.partition(":")
        key = key_part.strip()
        if key not in WHITELIST:
            previous = "other"
            continue
        if key in seen:
            return None, "duplicate_key"
        seen.add(key)
        value = value_part.strip(" ")
        if not value:
            if key == "read_pass":
                return None, "invalid_read_pass"
            values[key] = None
            previous = "white"
            continue
        if value[0] in "|>":
            return None, "nested_or_block"
        if value[0] in "&*":
            return None, "anchor_or_alias"
        if value[0] in "{[":
            return None, "flow_collection"
        if value[0] == "!":
            return None, "tag"
        if len(value.encode("utf-8")) > FIELD_BYTES:
            return None, "field_too_long"
        if key == "read_pass" and value not in READ_PASSES:
            return None, "invalid_read_pass"
        values[key] = value
        previous = "white"
    return {key: values.get(key) for key in CELL_KEYS} | {"read_pass": values.get("read_pass")}, None


def parse_frontmatter(text):
    """Parse only top-level whitelisted single-line keys; never reserialize input."""
    if not isinstance(text, str):
        text = ""
    has_bom = text.startswith("\ufeff")
    body = text[1:] if has_bom else text
    bom_bytes = BOM_BYTES if has_bom else 0
    first_nl = body.find("\n")
    if first_nl < 0:
        opening = body[:-1] if body.endswith("\r") else body
        if opening.rstrip(" ") != "---":
            return _status("no_frontmatter")
        return _status("invalid_frontmatter", "unclosed_frontmatter")
    opening = body[:first_nl]
    if opening.endswith("\r"):
        opening = opening[:-1]
    if opening.rstrip(" ") != "---":
        return _status("no_frontmatter")
    offset = bom_bytes + len(body[:first_nl + 1].encode("utf-8"))
    pos, lines, closing_end = first_nl + 1, [], None
    while True:
        newline = body.find("\n", pos)
        end = len(body) if newline < 0 else newline
        raw = body[pos:end]
        content = raw[:-1] if raw.endswith("\r") else raw
        line_end = offset + len(raw.encode("utf-8"))
        if content.rstrip(" ") == "---":
            closing_end = line_end + (1 if newline >= 0 else 0)
            break
        lines.append(content)
        offset = line_end + (1 if newline >= 0 else 0)
        if newline < 0:
            break
        pos = newline + 1
    if closing_end is None:
        return _status("invalid_frontmatter",
                       "frontmatter_too_long" if len(text) >= PREFIX_CHARS else "unclosed_frontmatter")
    if closing_end > FRONTMATTER_BYTES:
        return _status("invalid_frontmatter", "frontmatter_too_long")
    parsed, reason = _parse_lines(lines)
    if reason:
        return _status("invalid_frontmatter", reason)
    fields = {key: parsed[key] for key in CELL_KEYS}
    return _status("ok", read_pass=parsed["read_pass"], fields=fields)


def _cell_ids(text):
    if not text:
        return []
    ids = []
    for aid in CITATION.findall(text):
        if aid not in ids:
            ids.append(aid)
            if len(ids) == MAX_CITATIONS:
                break
    return ids


def _timestamp(start_ms):
    sec, ms = divmod(start_ms, 1000)
    hours, rest = divmod(sec, 3600)
    clock = (f"{hours}:" if hours else "") + f"{rest // 60:02}:{rest % 60:02}"
    return clock + (f".{ms:03}" if ms else "")


def _label(kind, anchor, page):
    anchor_type = anchor.get("type")
    if kind == "pdf" or anchor_type == "pdf":
        return f"第 {page} 页" if page is not None else "PDF"
    if kind == "course" or anchor_type == "video":
        start = anchor.get("start_ms")
        return _timestamp(start) if type(start) is int and start >= 0 else "视频"
    if page is not None:
        return f"第 {page} 页"
    block = anchor.get("block_id")
    if isinstance(block, str) and block:
        return f"第 {block.split('-')[0]} 段"
    return "文章"


def _clip(value):
    return value[:TITLE_CHARS] if isinstance(value, str) else ""


def _verified(row):
    try:
        anchor = json.loads(row["anchor_json"] or "{}")
    except (TypeError, ValueError):
        anchor = {}
    if not isinstance(anchor, dict):
        anchor = {}
    page = anchor.get("page")
    if type(page) is not int:
        page = None
    kind = row["kind"]
    return {"id": row["id"], "verified": True, "source_id": row["source_id"],
            "source_title": _clip(row["title"]), "source_kind": kind, "page": page,
            "label": _label(kind, anchor, page)}


def _lookup(conn, uid, ids):
    found, ordered = {}, sorted(ids)
    step = MAX_PARAMS - 1
    for start in range(0, len(ordered), step):
        chunk = ordered[start:start + step]
        marks = ",".join("?" for _ in chunk)
        for row in conn.execute(CITATIONS_SQL.format(marks), (uid, *chunk)).fetchall():
            found[row["id"]] = _verified(row)
    return found


def _cells(parsed, ids, found):
    cells = {}
    ok = parsed["status"] == "ok"
    for key in CELL_KEYS:
        text = parsed["fields"][key] if ok else None
        citations = []
        for aid in ids[key]:
            citations.append(found.get(aid) or {"id": aid, "verified": False})
        cells[key] = {"text": text, "citations": citations,
                      "has_verified_evidence": any(item["verified"] for item in citations)}
    return cells


@router.get("/documents/paper-matrix")
def paper_matrix(parent_id: str | None = None, x_user_id: str = Header(alias="X-User-Id")):
    parent = parent_id or None
    conn = db.connect()
    try:
        with db.read_tx(conn):
            row = conn.execute(PROFILE_SQL, (x_user_id,)).fetchone()
            profile = learning_profile.parse_profile(row["settings_json"] if row is not None else None)
            if not profile["paper_suite_enabled"]:
                raise HTTPException(403, "paper_suite_disabled")
            if parent is not None:
                folder = conn.execute(FOLDER_SQL, (x_user_id, parent)).fetchone()
                if folder is None:
                    raise HTTPException(404, "document_not_found")
                rows = conn.execute(NOTES_FOLDER_SQL, (x_user_id, parent)).fetchall()
            else:
                rows = conn.execute(NOTES_ROOT_SQL, (x_user_id,)).fetchall()
            entries = []
            for item in rows[:MAX_DOCS]:
                parsed = parse_frontmatter(item["prefix"] or "")
                ids = {key: _cell_ids(parsed["fields"][key]) if parsed["status"] == "ok" else []
                       for key in CELL_KEYS}
                entries.append((item, parsed, ids))
            wanted = {aid for _, _, ids in entries for values in ids.values() for aid in values}
            found = _lookup(conn, x_user_id, wanted)
    finally:
        conn.close()
    docs = []
    for item, parsed, ids in entries:
        docs.append({"id": item["id"], "title": _clip(item["title"]), "rev": item["rev"],
                     "updated_at": item["updated_at"], "parse_status": parsed["status"],
                     "parse_reason": parsed["reason"], "read_pass": parsed["read_pass"],
                     "cells": _cells(parsed, ids, found)})
    payload = {"parent_id": parent, "limit": MAX_DOCS, "scanned_count": len(docs),
               "over_limit": len(rows) > MAX_DOCS, "docs": docs}
    body = json.dumps(payload, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
    if len(body) > MAX_RESPONSE:
        raise HTTPException(413, "paper_matrix_too_large")
    return Response(content=body, media_type="application/json")
