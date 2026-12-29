"""Tenant-scoped source summaries and keyset pagination for library lists."""

import base64
import hashlib
import json
import re
from urllib.parse import parse_qs, urlsplit

from fastapi import APIRouter, Depends, HTTPException, Query

from . import db

router = APIRouter(prefix="/v3")
LIMIT = Query(50, ge=1, le=100)


def page(rows, cursor, limit, key):
    rows = sorted(rows, key=key)
    if cursor is not None:
        try:
            after = json.loads(base64.urlsafe_b64decode(cursor))
            if not isinstance(after, list) or not after or (rows and len(after) != len(key(rows[0]))):
                raise ValueError
            rows = [r for r in rows if list(key(r)) > after]
        except (ValueError, TypeError, RecursionError):
            raise HTTPException(422, "invalid_cursor")
    token = base64.urlsafe_b64encode(json.dumps(key(rows[limit - 1])).encode()).decode() if len(rows) > limit else None
    return {"items": rows[:limit], "next_cursor": token}


def study_material(atom) -> bool:
    """Hidden blocks (speaker notes) and blocks with an unverified formula are never study material:
    they stay out of quizzes, concept extraction, Studio selection and outbound context."""
    return atom.get("visibility") != "hidden" and atom.get("formula_status") != "unverified"


def snapshot(row):
    data = row["url"] if row["kind"] == "course" and row["origin"] == "link" else row["atoms_json"]
    return row["snapshot_hash"] or hashlib.sha256(data.encode()).hexdigest()


def summary(row, detail=False):
    atoms = json.loads(row["atoms_json"])
    url = row["url"]
    video = row["kind"] == "course"
    timeline = any(a.get("start_sec") is not None for a in atoms)
    scanned = bool(atoms) and all(a.get("kind") == "image_page" for a in atoms if a["ordinal"] >= 0)
    result = {"source_id": row["id"], "kind": "video" if video else row["kind"],
              "title": row["title"], "url": url, "origin": row["origin"],
              "ownership": "shared" if row["owner_id"] is None else "private",
              "compiled": any(a["ordinal"] >= 0 for a in atoms),
              "unit_count": sum(a["ordinal"] >= 0 for a in atoms),
              "snapshot_hash": snapshot(row),
              "reader_rev": row["reader_rev"], "resume": json.loads(row["reader_json"]).get("resume"),
              "capabilities": {"text_layer": not video or timeline, "timeline": video and timeline,
                               "seek": video and bool(url or timeline),
                               "attach_image": video or row["kind"] == "pdf" or
                               (row["kind"] == "article" and any(a.get("image_id") for a in atoms))}}
    if scanned:  # image-page PDF (V14-24): pages are pictures, never a selectable text layer
        result["capabilities"].update(image_mode=True, text_layer=False)
    if detail:
        parts = urlsplit(url or "")
        host = parts.hostname or ""
        provider = ("bilibili" if host in ("www.bilibili.com", "bilibili.com") else "youtube"
                    if host in ("youtu.be", "youtube.com", "www.youtube.com", "m.youtube.com") else None)
        part = parse_qs(parts.query).get("p", ["1"])[0]
        page = int(part) if provider == "bilibili" and re.fullmatch(r"[0-9]{1,8}", part) else None
        result.update(provider=provider, part=page or None, has_timeline=timeline)
        if video and url:
            result["video_hash"] = hashlib.sha256(url.encode()).hexdigest()
    return result


def sources(ctx, sid=None):
    conn, user = ctx
    sql = ("SELECT s.id,s.title,s.url,s.origin,s.snapshot_hash,s.atoms_json,s.kind,n.reader_rev,n.reader_json,"
           " n.id AS reader_id,s.blob_key,s.blob_bytes,s.owner_id"
           " FROM nodes n JOIN sources s ON s.id=n.source_id WHERE n.user_id=?"
           " AND (s.owner_id IS NULL OR s.owner_id=n.user_id)"
           " AND n.ordinal=(SELECT min(ordinal) FROM nodes WHERE user_id=n.user_id AND source_id=s.id)")
    if sid is not None:
        return conn.execute(sql + " AND s.id=?", (user["id"], sid)).fetchone()
    return conn.execute(sql, (user["id"],))


_BASE = (" FROM nodes n JOIN sources s ON s.id=n.source_id WHERE n.user_id=?"
         " AND (s.owner_id IS NULL OR s.owner_id=n.user_id)"
         " AND n.ordinal=(SELECT min(ordinal) FROM nodes WHERE user_id=n.user_id AND source_id=s.id)")


def source_page(ctx, cursor, limit):
    """Stage one reads only the sort key and keeps limit+1 ids; stage two loads just those rows.
    Both stages share one read-only snapshot so a concurrent write cannot skew the page (V14-11)."""
    conn, user = ctx
    with db.read_tx(conn):
        ids = [row["id"] for row in conn.execute("SELECT s.id" + _BASE, (user["id"],))]
        result = page(ids, cursor, limit, lambda sid: (sid,))
        wanted = result["items"]
        if not wanted:
            rows = {}
        else:
            rows = {row["id"]: row for row in conn.execute(
                "SELECT s.id,s.title,s.url,s.origin,s.snapshot_hash,s.atoms_json,s.kind,n.reader_rev,n.reader_json,"
                " n.id AS reader_id,s.blob_key,s.blob_bytes,s.owner_id" + _BASE
                + f" AND s.id IN ({','.join('?' * len(wanted))})", (user["id"], *wanted))}
        result["items"] = [summary(rows[sid]) for sid in wanted]
    return result


@router.get("/sources")
def source_list(cursor: str | None = None, limit: int = LIMIT, ctx=Depends(db.session_ctx)):
    return source_page(ctx, cursor, limit)


@router.get("/sources/{sid}")
def source_detail(sid: str, ctx=Depends(db.session_ctx)):
    row = sources(ctx, sid)
    if not row:
        raise HTTPException(404, "source_not_found")
    return summary(row, True)


def frontmatter(text):
    """Recognize only a top-level list of string tags. Never load or reserialize YAML."""
    header = re.match(r"\ufeff?---[ \t]*\r?\n(.*?)^---[ \t]*\r?$", text, re.M | re.S)
    if not header:
        return []
    match = re.search(r"^tags:[ \t]*([^\r\n]*)([^\S\n]*\n(?:[ \t]*-[ \t]+[^\n]*\n)*)?", header[1], re.M)
    if not match:
        return []
    inline = match[1].strip()
    if not inline:
        values = re.findall(r"^[ \t]*-[ \t]+(.+)$", match[2] or "", re.M)
    elif inline.startswith("[") and inline.endswith("]"):
        try:
            values = json.loads(inline)
            return [v for v in values if isinstance(v, str) and not re.search(r"[\ud800-\udfff]", v)]
        except (ValueError, RecursionError):
            # YAML's bare and single-quoted strings can share a list with quoted commas.
            field = re.compile(r"""\s*('(?:''|[^'])*'|"(?:\\.|[^"\\])*"|[^,'"\s][^,]*)\s*(?:,|$)""")
            content, values, pos = inline[1:-1].strip(), [], 0
            while pos < len(content):
                item = field.match(content, pos)
                if not item:
                    return []
                values.append(item[1])
                pos = item.end()
    else:
        return []
    tags = []
    for raw in values:
        tag = raw.strip()
        if tag.startswith(("!", "&", "*", "{", "[")):
            return []
        if tag[:1] in ("'", '"') and tag.endswith(tag[0]):
            tag = tag[1:-1].replace("''", "'") if tag[0] == "'" else tag[1:-1]
        tags.append(tag)
    return tags
