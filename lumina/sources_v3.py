"""Private snapshots and reader APIs. Shared link imports keep the v1 cache semantics."""

import hashlib
import json
import logging
import re
from typing import Literal
from urllib.parse import parse_qs, urlsplit

from fastapi import APIRouter, Depends, HTTPException, Request, Response
from fastapi.responses import JSONResponse, StreamingResponse
from pydantic import BaseModel, Field, TypeAdapter, ValidationError
from pypdf import PdfReader
from starlette.concurrency import run_in_threadpool

from . import anchors, article, courses, db, import_images, ink, library, office_import, storage, usage
from .models import SourceIn

router = APIRouter(prefix="/v3/sources")

IMAGE_MIMES = {"image/png", "image/jpeg", "image/webp"}
OFFICE_MIMES = {
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document": "docx",
    "application/vnd.openxmlformats-officedocument.presentationml.presentation": "pptx",
}
IMAGE_EXTENSIONS = {".png": "PNG", ".jpg": "JPEG", ".jpeg": "JPEG", ".webp": "WEBP"}
OTHER_EXTENSIONS = {".pdf", ".docx", ".pptx", ".gif", ".bmp", ".svg", ".tif", ".tiff", ".heic", ".ico"}
NON_OFFICE_EXTENSIONS = OTHER_EXTENSIONS - {".docx", ".pptx"}


class Link(BaseModel, extra="forbid"):
    kind: Literal["article", "video"]
    url: str | None = Field(None, min_length=1)
    title: str | None = None
    text: str | None = None


class Pdf(BaseModel, extra="forbid"):
    kind: Literal["pdf"]
    pages: str
    title: str | None = None


class OfficeUpload(BaseModel, extra="forbid"):
    kind: Literal["docx", "pptx", "image"]
    title: str | None = None


class Page(BaseModel, extra="forbid", strict=True):
    page: int
    text: str


class Resume(BaseModel, extra="forbid", strict=True):
    base_rev: int = Field(ge=0)
    node_id: str
    locator: dict


def _atom(index, text, locator, label=None):
    return dict(ordinal=index, concept_key=label or courses.normalize_key(text[:24]) or f"第 {index + 1} 页",
                body=text, start_sec=None, end_sec=None, requires=[], locator=locator)


def article_atoms(blocks, title):
    atoms = []
    section = title
    for i, block in enumerate(blocks):
        if block["kind"] == "heading":
            section = block["text"]
        label = section if block["kind"] == "heading" else f"{section[:80]} · 第 {i + 1} 段"
        atom = _atom(i, block["text"], dict(type="article", block_id=block["block_id"]), label)
        atom.update({k: v for k, v in block.items() if k not in ("block_id", "text")})
        atoms.append(atom)
    return atoms


def pdf_checks(file):
    """Shared PDF admission: magic bytes, encryption, damage and the 1000-page ceiling."""
    stream = file.file
    if file.content_type != "application/pdf" or stream.read(5) != b"%PDF-":
        raise HTTPException(415, "pdf_required")
    try:
        stream.seek(0)
        pdf = PdfReader(stream, strict=True)
        if pdf.is_encrypted:
            raise HTTPException(422, "encrypted_pdf")
        count = pdf.root_object["/Pages"]["/Count"]
        if count > 1000:
            raise HTTPException(413, "too_many_pages")
        if not count or len(pdf.pages) != count:
            raise ValueError
    except HTTPException:
        raise
    except Exception:
        raise HTTPException(422, "damaged_pdf") from None
    stream.seek(0)
    return count


def _pdf(file, pages):
    if usage.size(pages) > 8 * 1024**2:
        raise HTTPException(413, "index_too_large")
    try:
        index = TypeAdapter(list[Page]).validate_json(pages)
    except ValidationError:
        raise HTTPException(422, "invalid_pages") from None
    count = pdf_checks(file)
    if len(index) > 1000:
        raise HTTPException(413, "too_many_pages")
    if len(index) != count or any(p.page != i or "\0" in p.text for i, p in enumerate(index, 1)):
        raise HTTPException(422, "invalid_pages")
    if not any(p.text.strip() for p in index):
        raise HTTPException(422, "scanned_pdf")
    return [_atom(i, p.text.replace("\r\n", "\n").replace("\r", "\n"), dict(type="pdf", page=p.page))
            for i, p in enumerate(index)]


def _video(url):
    canonical, _ = courses.normalize_url(url)
    if courses._BILI.fullmatch(canonical):
        return canonical
    parts = urlsplit(canonical)
    if parts.netloc == "youtu.be":
        video = parts.path[1:]
    elif parts.netloc in ("youtube.com", "www.youtube.com", "m.youtube.com"):
        video = (parse_qs(parts.query).get("v", [""])[0] if parts.path == "/watch" else
                 re.sub("^/(shorts|embed|live)/", "", parts.path))
    else:
        video = ""
    if not re.fullmatch(r"[a-zA-Z0-9_-]{11}", video):
        raise HTTPException(422, "invalid_video")
    return "https://www.youtube.com/watch?v=" + video


def _save(ctx, payload, file, content):
    conn, user = ctx
    title = payload.title
    kind, origin, url, digest = payload.kind, "provided", None, None
    if kind == "pdf":
        atoms = _pdf(file, payload.pages)
        title = title or "PDF"
    elif kind == "article":
        if content is None:
            blocks = article.markdown(payload.text)
            if not blocks:
                raise HTTPException(422, "no_course_content")
            title = title or next((b["text"] for b in blocks if b["kind"] == "heading"), "我的资料")
        else:
            url, data = content
            heading, blocks = article.extract(data)
            title, origin = title or heading or courses.link_title(url), "extracted"
        digest = hashlib.sha256(json.dumps(blocks, ensure_ascii=False).encode()).hexdigest()
        atoms = article_atoms(blocks, title)
    else:
        kind, url = "course", _video(payload.url)
        if payload.text is None:
            status, result = courses.import_source(conn, user, SourceIn(kind=kind, url=url, title=title))
            return status, result["source_id"]
        atoms = courses.compile_atoms(payload.text)
        if not atoms or not any(a.get("cues") for a in atoms):
            raise HTTPException(422, "invalid_subtitles")
        title = title or courses.link_title(url)
    return save_snapshot(ctx, kind, title, atoms, origin=origin, url=url, digest=digest, file=file,
                         review=kind == "course")


def _office_title(filename, fallback):
    stem = re.split(r"[\\/]", filename or "")[-1]
    stem = re.sub(r"\.[^.]+$", "", stem).strip()
    stem = "".join(ch for ch in stem if ord(ch) >= 32 and ch != "\x7f")[:200].strip()
    return stem or fallback


def _office_alt(filename, fallback):
    stem = _office_title(filename, fallback)
    return stem[:200]


def _office_atoms(blocks, title, image_map=None):
    prepared = []
    for index, block in enumerate(blocks):
        meta = {key: value for key, value in block.items() if key not in ("kind", "text")}
        if block["kind"] == "image":
            staged = image_map[block["image"]]
            meta = {"image_id": staged["image_id"], "_image_key": staged["key"],
                    "alt": block["alt"], "page": block["page"]}
        prepared.append(article.block(index, block["kind"], block["text"], **meta))
    atoms = article_atoms(prepared, title)
    for atom in atoms:
        locator = atom.get("locator")
        if isinstance(locator, dict) and locator.get("type") == "article" and type(atom.get("page")) is int:
            locator["page"] = atom["page"]
    return atoms


def _save_office(ctx, payload, file):
    conn, user = ctx
    uid = user["id"]
    filename = re.split(r"[\\/]", file.filename or "")[-1]
    limit = import_images.MAX_UPLOAD if payload.kind == "image" else office_import.MAX_OFFICE
    stream = file.file
    stream.seek(0)
    data = stream.read(limit + 1)
    if len(data) > limit:
        raise HTTPException(413, "image_too_large" if payload.kind == "image" else "office_too_large")
    detected = office_import.classify(data)
    ctype = (file.content_type or "").lower().split(";")[0].strip()
    suffix = "." + filename.rsplit(".", 1)[-1].lower() if "." in filename else ""
    if payload.kind == "image":
        if detected != "image":
            raise HTTPException(415, "invalid_image_type")
        fmt, _, mime = import_images.sniff(data)
        if suffix in IMAGE_EXTENSIONS and IMAGE_EXTENSIONS[suffix] != fmt:
            raise HTTPException(415, "invalid_image_type")
        if suffix in OTHER_EXTENSIONS or (ctype.startswith("image/") and ctype != mime) or (
                ctype and ctype != mime and ctype not in ("application/octet-stream", "binary/octet-stream")):
            raise HTTPException(415, "invalid_image_type")
        title = (payload.title or "").strip()[:200] or _office_title(filename, "图片资料")
        alt = _office_alt(filename, "图片资料")
        with import_images.stage_payloads(uid, [data]) as staged:
            blocks = [{"kind": "image", "text": alt, "alt": alt, "image": 0, "page": 1}]
            atoms = _office_atoms(blocks, title, staged)
            return save_snapshot(ctx, "article", title, atoms, origin="image",
                                 extra_bytes=import_images.unique_bytes(staged))
    if data[:4] not in (b"PK\x03\x04", b"PK\x05\x06", b"PK\x07\x08"):
        raise HTTPException(422, "invalid_office")
    if suffix in (".docx", ".pptx") and suffix[1:] != payload.kind:
        raise HTTPException(422, "invalid_office")
    if suffix in NON_OFFICE_EXTENSIONS or ctype.startswith("image/") or ctype == "application/pdf":
        raise HTTPException(422, "invalid_office")
    if ctype in OFFICE_MIMES and OFFICE_MIMES[ctype] != payload.kind:
        raise HTTPException(422, "invalid_office")
    title = (payload.title or "").strip()[:200] or _office_title(filename, "Word 文档" if payload.kind == "docx" else "PPT 演示文稿")
    blocks, images = office_import.parse(data, payload.kind)
    with import_images.stage_payloads(uid, [image["data"] for image in images]) as staged:
        atoms = _office_atoms(blocks, title, staged)
        return save_snapshot(ctx, "article", title, atoms, origin=payload.kind,
                             extra_bytes=import_images.unique_bytes(staged))


def save_snapshot_locked(conn, uid, kind, title, atoms, *, origin="provided", url=None, digest=None,
                         key=None, blob_bytes=0, review=False):
    """Write a source snapshot inside the caller's user transaction."""
    sid = db.new_id("src_")
    encoded = json.dumps(atoms, ensure_ascii=False)
    digest = digest or hashlib.sha256(encoded.encode()).hexdigest()
    moment = db.fmt(db.now())
    conn.execute("INSERT INTO sources(id,kind,title,url,origin,atoms_json,owner_id,snapshot_hash,"
                 "blob_key,blob_bytes) VALUES(?,?,?,?,?,?,?,?,?,?)",
                 (sid, kind, title, url, origin, encoded, uid, digest, key, blob_bytes))
    for a in atoms:
        conn.execute("INSERT INTO nodes(id,user_id,source_id,ordinal,concept_key,body,start_sec,end_sec,"
                     "review_enabled,next_review_at) VALUES(?,?,?,?,?,?,?,?,?,?)",
                     (db.new_id("nd_"), uid, sid, a["ordinal"], a["concept_key"], a["body"],
                      a["start_sec"], a["end_sec"], int(review), moment))
    usage.adjust(conn, uid, blob_bytes + 2 * sum(usage.size(a["body"]) for a in atoms))
    return sid


def save_snapshot(ctx, kind, title, atoms, *, origin="provided", url=None, digest=None, file=None, review=False,
                  extra_bytes=0):
    conn, user = ctx
    uid = user["id"]
    encoded = json.dumps(atoms, ensure_ascii=False)
    with storage._stage(uid, file.file if file else None, "pdf") as (key, size, sha):
        with db.tx(conn, uid):
            sid = save_snapshot_locked(conn, uid, kind, title, atoms, origin=origin, url=url,
                                       digest=sha or digest or hashlib.sha256(encoded.encode()).hexdigest(),
                                       key=key, blob_bytes=size + extra_bytes, review=review)
    return 201, sid


def _image_keys(value, found):
    if isinstance(value, dict):
        for key, item in value.items():
            if key == "_image_key" and isinstance(item, str):
                found.add(item)
            else:
                _image_keys(item, found)
    elif isinstance(value, list):
        for item in value:
            _image_keys(item, found)


def _removed_refs(value, sid, node_ids):
    if isinstance(value, dict):
        if value.get("source_id") == sid:
            return True
        if isinstance(value.get("node_id"), str) and value["node_id"] in node_ids:
            return True
        return any(_removed_refs(item, sid, node_ids) for item in value.values())
    if isinstance(value, list):
        return any(_removed_refs(item, sid, node_ids) for item in value)
    return False


def _remove_study_references(conn, uid, sid, node_ids):
    for row in conn.execute("SELECT local_day,items_json,quiz_node_id,quiz_json FROM study_days WHERE user_id=?", (uid,)):
        items = json.loads(row["items_json"])
        kept = [item for item in items if not (isinstance(item, dict) and (
            item.get("source_id") == sid or item.get("node_id") in node_ids))]
        try:
            quiz_state = json.loads(row["quiz_json"] or "{}")
        except (TypeError, ValueError):
            quiz_state = {}
        drops_quiz = row["quiz_node_id"] in node_ids or _removed_refs(quiz_state, sid, node_ids)
        if len(kept) != len(items) or drops_quiz:
            conn.execute("UPDATE study_days SET items_json=?,quiz_node_id=?,quiz_json=?,rev=rev+1 "
                         "WHERE user_id=? AND local_day=?",
                         (json.dumps(kept, ensure_ascii=False),
                          None if drops_quiz else row["quiz_node_id"],
                          "{}" if drops_quiz else row["quiz_json"], uid, row["local_day"]))


@router.delete("/{sid}")
def delete_source(sid: str, ctx=Depends(db.session_ctx)):
    conn, user = ctx
    uid = user["id"]
    keys = set()
    with db.tx(conn, uid):
        source = library.sources(ctx, sid)
        if source is None:
            raise HTTPException(404, "source_not_found")
        private = source["owner_id"] == uid
        if private and conn.execute("SELECT 1 FROM nodes WHERE source_id=? AND user_id<>? LIMIT 1",
                                    (sid, uid)).fetchone():
            raise HTTPException(409, "source_in_use")
        before = usage.recount(conn, uid)
        nodes = conn.execute("SELECT id FROM nodes WHERE user_id=? AND source_id=?", (uid, sid)).fetchall()
        node_ids = {row["id"] for row in nodes}
        if private:
            if source["blob_key"]:
                keys.add(source["blob_key"])
            _image_keys(json.loads(source["atoms_json"]), keys)
        annotations = conn.execute("SELECT image_key FROM annotations WHERE user_id=? AND node_id IN "
                                   "(SELECT id FROM nodes WHERE user_id=? AND source_id=?)",
                                   (uid, uid, sid)).fetchall()
        keys.update(row["image_key"] for row in annotations if row["image_key"])
        _remove_study_references(conn, uid, sid, node_ids)
        account = conn.execute("SELECT settings_json FROM users WHERE id=?", (uid,)).fetchone()
        settings = json.loads(account["settings_json"])
        source_ids = settings.get("source_ids", [])
        if sid in source_ids:
            settings["source_ids"] = [item for item in source_ids if item != sid]
            conn.execute("UPDATE users SET settings_json=?,settings_rev=settings_rev+1 WHERE id=?",
                         (json.dumps(settings, ensure_ascii=False), uid))
        params = (uid, uid, sid)
        deleted_annotations = conn.execute(
            "DELETE FROM annotations WHERE user_id=? AND node_id IN "
            "(SELECT id FROM nodes WHERE user_id=? AND source_id=?)", params).rowcount
        deleted_review_logs = conn.execute(
            "DELETE FROM review_logs WHERE user_id=? AND node_id IN "
            "(SELECT id FROM nodes WHERE user_id=? AND source_id=?)", params).rowcount
        conn.execute("DELETE FROM edges WHERE user_id=? AND to_id IN "
                     "(SELECT id FROM nodes WHERE user_id=? AND source_id=?)", params)
        deleted_nodes = conn.execute("DELETE FROM nodes WHERE user_id=? AND source_id=?", (uid, sid)).rowcount
        if private:
            conn.execute("DELETE FROM sources WHERE owner_id=? AND id=?", (uid, sid))
        freed = max(0, before - usage.recount(conn, uid))
        usage.adjust(conn, uid, -freed)
    failures = 0
    for key in keys:
        try:
            storage.delete(key)
        except (OSError, HTTPException):
            failures += 1
    if failures:
        logging.getLogger(__name__).warning(
            "source %s left %d orphan file(s) after committed deletion", sid, failures)
    return dict(source_id=sid, action="deleted" if private else "removed", freed_bytes=freed,
                deleted_nodes=deleted_nodes, deleted_annotations=deleted_annotations,
                deleted_review_logs=deleted_review_logs)


@router.post("")
async def create(request: Request, response: Response, ctx=Depends(db.session_ctx)):
    async with storage._upload(request, "file", 50) as (fields, file):
        if file and fields.get("kind") in ("docx", "pptx", "image"):
            payload = OfficeUpload.model_validate(fields)
            if "\0" in (payload.title or ""):
                raise HTTPException(422, "invalid_request")
            response.status_code, sid = await run_in_threadpool(_save_office, ctx, payload, file)
            result = await run_in_threadpool(lambda: library.summary(library.sources(ctx, sid)))
            return {k: v for k, v in result.items() if k not in ("reader_rev", "resume")}
        payload = (Pdf if file else Link).model_validate(fields)
        content = None
        if not file and any("\0" in (s or "") for s in (payload.text, payload.url)):
            raise HTTPException(422, "invalid_request")
        if payload.kind == "article" and payload.url:
            if "text" in payload.model_fields_set:
                raise HTTPException(422, "invalid_request")
            content = await article.fetch(payload.url)
        elif payload.kind == "article" and payload.text:
            if usage.size(payload.text) > 8 * 1024**2:
                raise HTTPException(413, "article_too_large")
        elif not file and not payload.url:
            raise HTTPException(422, "invalid_request")
        if "\0" in (payload.title or ""):
            raise HTTPException(422, "invalid_request")
        response.status_code, sid = await run_in_threadpool(_save, ctx, payload, file, content)
        result = await run_in_threadpool(lambda: library.summary(library.sources(ctx, sid)))
        return {k: v for k, v in result.items() if k not in ("reader_rev", "resume")}


@router.get("/{sid}/units")
def units(sid: str, around: str | None = None, cursor: str | None = None, limit: int = library.LIMIT,
          ctx=Depends(db.session_ctx)):
    _, rows = anchors.load(ctx, sid)
    items = list(rows.values())
    if around is not None:
        if around not in rows:
            raise HTTPException(404, "node_not_found")
        items = items[max(0, list(rows).index(around) - limit // 2):]
    return library.page(items, cursor, limit, lambda u: (u["ordinal"], u["node_id"]))


@router.get("/{sid}/timeline")
def timeline(sid: str, q: str = "", cursor: str | None = None, limit: int = library.LIMIT,
             ctx=Depends(db.session_ctx)):
    source, rows = anchors.load(ctx, sid)
    if source["kind"] != "course":
        raise HTTPException(422, "video_required")
    cues = [dict(c, node_id=n) for n, u in rows.items() for c in u.get("cues", [])]
    result = library.page([c for c in cues if q.casefold() in c["text"].casefold()], cursor, limit,
                          lambda c: (c["start_ms"], c["cue_index"]))
    return result if cues else dict(result, hint="补交字幕")


@router.patch("/{sid}/resume")
def resume(sid: str, data: Resume, ctx=Depends(db.session_ctx)):
    conn, user = ctx
    anchors.validate(ctx, sid, data.node_id, data.locator)
    with db.tx(conn, user["id"]):
        row = library.sources(ctx, sid)
        rev = row["reader_rev"]
        if data.base_rev != rev:
            return JSONResponse({"detail": "revision_conflict", "rev": rev}, 409)
        state = json.loads(row["reader_json"])
        state["resume"] = data.model_dump(exclude={"base_rev"})
        conn.execute("UPDATE nodes SET reader_json=?, reader_rev=reader_rev+1 WHERE user_id=? AND id=?",
                     (json.dumps(state), user["id"], row["reader_id"]))
    return dict(reader_rev=rev + 1, resume=state["resume"])


@router.get("/{sid}/images/{image_id}")
def source_image(sid: str, image_id: str, ctx=Depends(db.session_ctx)):
    source = library.sources(ctx, sid)
    if not source:
        raise HTTPException(404, "source_not_found")
    try:
        atoms = json.loads(source["atoms_json"])
    except (ValueError, TypeError):
        atoms = []
    key = next((atom.get("_image_key") for atom in atoms
                if isinstance(atom, dict) and atom.get("image_id") == image_id), None)
    if not isinstance(key, str):
        raise HTTPException(404, "image_not_found")
    return StreamingResponse(storage.read(key), media_type=import_images.media_type(key))


@router.get("/{sid}/ink/{page}")
def get_ink(sid: str, page: int, ctx=Depends(db.session_ctx)):
    return ink.get(ctx, sid, page)


@router.put("/{sid}/ink/{page}")
def put_ink(sid: str, page: int, data: ink.InkWrite, ctx=Depends(db.session_ctx)):
    return ink.put(ctx, sid, page, data)


@router.get("/{sid}/file")
def download(sid: str, request: Request, ctx=Depends(db.session_ctx)):
    row = ctx[0].execute("SELECT s.blob_key,s.blob_bytes,s.snapshot_hash FROM nodes n JOIN sources s"
                         " ON s.id=n.source_id AND s.owner_id=n.user_id WHERE n.user_id=? AND s.id=?"
                         " AND s.kind='pdf' LIMIT 1", (ctx[1]["id"], sid)).fetchone()
    if not row or not row["blob_key"]:
        raise HTTPException(404, "file_not_found")
    size = row["blob_bytes"]
    headers = {"Accept-Ranges": "bytes", "ETag": f'"{row["snapshot_hash"]}"'}
    start, stop = 0, size
    if ranges := request.headers.getlist("range"):
        match = re.fullmatch(r"bytes=([0-9]*)-([0-9]*)", ",".join(ranges), re.I)
        def number(raw):
            digits = raw.lstrip("0")
            return size if len(digits) > len(str(size)) else int(digits or "0")

        if not match or not any(match.groups()):
            start = size
        elif not match[1]:
            start = max(0, size - number(match[2]))
        else:
            start = number(match[1])
            if match[2]:
                stop = min(size, number(match[2]) + 1)
        if start >= stop:
            raise HTTPException(416, "invalid_range", headers=dict(headers, **{"Content-Range": f"bytes */{size}"}))
        headers["Content-Range"] = f"bytes {start}-{stop - 1}/{size}"
    headers["Content-Length"] = str(stop - start)
    return StreamingResponse(storage.read(row["blob_key"], (start, stop)), 206 if ranges else 200,
                             headers=headers, media_type="application/pdf")
