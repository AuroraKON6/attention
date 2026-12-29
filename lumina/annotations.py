"""Immutable excerpts and private, re-encoded page or video crops."""

import hashlib
import io
import json
from pathlib import Path

from fastapi import APIRouter, Depends, HTTPException, Request, Response
from fastapi.responses import StreamingResponse
from PIL import Image
from typing import Literal
from pydantic import BaseModel, Field, field_validator
from starlette.concurrency import run_in_threadpool

from . import anchors, db, library, storage, usage

router = APIRouter(prefix="/v3/annotations")
_TYPES = {"image/png": "PNG", "image/jpeg": "JPEG", "image/webp": "WEBP"}


class Selection(BaseModel, extra="forbid", strict=True):
    source_id: str
    node_id: str
    anchor: dict
    quote: str

    @field_validator("quote")
    @classmethod
    def normalize(cls, value):
        return value.replace("\r\n", "\n").replace("\r", "\n")

    def resolve(self, ctx, image=False, replay=False):
        return anchors.validate(ctx, self.source_id, self.node_id, self.anchor, self.quote, image, replay=replay)


INTENTS = ("highlight", "card", "ask", "insert")


def encode_comment(comment, intent):
    """Canonical JSON for new records; legacy plain text stays untouched."""
    return json.dumps({"v": 1, "intent": intent, "comment": comment}, sort_keys=True, ensure_ascii=False,
                      separators=(",", ":"))


def is_encoded(raw):
    if isinstance(raw, str) and raw.startswith("{"):
        try:
            data = json.loads(raw)
        except ValueError:
            return False
        return (isinstance(data, dict) and set(data) == {"v", "intent", "comment"} and data["v"] == 1
                and data["intent"] in INTENTS and isinstance(data["comment"], str))
    return False


def decode_comment(raw):
    """Return (comment, intent); anything that is not our canonical object is legacy `highlight` text."""
    if is_encoded(raw):
        data = json.loads(raw)
        return data["comment"], data["intent"]
    return raw or "", "highlight"


def stored_comment(data):
    """A client that names an intent gets the canonical JSON record; legacy calls keep plain text."""
    if "intent" in data.model_fields_set:
        return encode_comment(data.comment, data.intent)
    return data.comment


class Annotation(Selection):
    client_id: str = Field(min_length=1)
    comment: str = ""
    intent: Literal["highlight", "card", "ask", "insert"] = "highlight"


def _decode(file):
    fmt = _TYPES.get(file.content_type)
    if not fmt:
        raise HTTPException(415, "invalid_image_type")
    stream = file.file
    sha = hashlib.file_digest(stream, "sha256").hexdigest()
    stream.seek(0)
    try:
        with Image.open(stream, formats=[fmt]) as img:
            if img.width * img.height > 8_000_000:
                raise HTTPException(413, "image_too_large")
            img.load()
            clean = img.convert("RGB" if fmt == "JPEG" else "RGBA")
            clean.info.clear()
            result = io.BytesIO()
            clean.save(result, format=fmt)
            if result.tell() > 3 * 1024**2:
                raise HTTPException(413, "image_too_large")
            return result, fmt.lower(), sha
    except (Image.DecompressionBombError, Image.DecompressionBombWarning):
        raise HTTPException(413, "image_too_large") from None
    except (ValueError, OSError, SyntaxError):
        raise HTTPException(415, "invalid_image_type") from None


def _rows(ctx, predicate, *params):
    return ctx[0].execute("SELECT a.*,n.source_id FROM annotations a JOIN nodes n ON n.user_id=a.user_id"
                          " AND n.id=a.node_id JOIN sources s ON s.id=n.source_id"
                          " WHERE a.user_id=? AND (s.owner_id IS NULL OR s.owner_id=a.user_id) AND " + predicate,
                          (ctx[1]["id"], *params))


def _view(row):
    loc = json.loads(row["anchor_json"])
    loc.pop("_upload_sha256", None)
    comment, intent = decode_comment(row["comment_text"])
    item = dict(id=row["id"], source_id=row["source_id"], node_id=row["node_id"], anchor=loc,
                quote=row["quote"], comment=comment)
    if is_encoded(row["comment_text"]):
        item["intent"] = intent
    if row["image_key"]:
        item["image_url"] = f"/v3/annotations/{row['id']}/image"
    return dict(item, markdown=anchors.markdown(item))


def _one(ctx, aid):
    row = _rows(ctx, "a.id=?", aid).fetchone()
    if not row:
        raise HTTPException(404, "annotation_not_found")
    return row


def resolve(ctx, aid):
    row = _one(ctx, aid)
    data = _view(row)
    selection = Selection(**{k: data[k] for k in Selection.model_fields})
    unit = selection.resolve(ctx, bool(row["image_key"]), replay=True)
    return data, unit, row["image_key"]


class _Replay(Exception):
    pass


def _save(ctx, data, file):
    conn, user = ctx
    if "_upload_sha256" in data.anchor or any("\0" in s for s in
            (data.client_id, data.source_id, data.node_id, data.quote, data.comment)):
        raise HTTPException(422, "invalid_request")
    uid, aid = user["id"], db.new_id("ann_")
    stream, ext, digest = _decode(file) if file else (None, None, None)
    loc = data.anchor.copy()
    if digest:
        loc["_upload_sha256"] = digest
    encoded = json.dumps(loc, sort_keys=True, allow_nan=False)

    def existing():
        row = _rows(ctx, "a.client_id=?", data.client_id).fetchone()
        if row:
            if (row["source_id"], row["node_id"], row["quote"], row["comment_text"], row["anchor_json"]) != (
                    data.source_id, data.node_id, data.quote, stored_comment(data), encoded):
                raise HTTPException(409, "client_id_conflict")
            raise _Replay(_view(row))

    try:
        existing()
        data.resolve(ctx, bool(file))
        with storage._stage(uid, stream, ext) as (key, size, _):
            with db.tx(conn, uid):
                existing()
                conn.execute("INSERT INTO annotations(id,user_id,node_id,anchor_json,quote,comment_text,"
                             "image_key,image_bytes,client_id,created_at) VALUES(?,?,?,?,?,?,?,?,?,?)",
                             (aid, uid, data.node_id, encoded, data.quote, stored_comment(data), key, size,
                              data.client_id, db.fmt(db.now())))
                usage.adjust(conn, uid, size + usage.size(data.quote, data.comment))
    except _Replay as replay:
        return 200, replay.args[0]
    return 201, _view(_one(ctx, aid))


@router.post("")
async def create(request: Request, response: Response, ctx=Depends(db.session_ctx)):
    async with storage._upload(request, "image", 3) as (fields, image):
        if image:
            if set(fields) != {"meta"}:
                raise HTTPException(422, "invalid_multipart")
            fields = json.loads(fields["meta"])
        data = Annotation.model_validate(fields)
        response.status_code, item = await run_in_threadpool(_save, ctx, data, image)
        return item


@router.get("")
def listing(source_id: str, node_id: str | None = None, cursor: str | None = None, limit: int = library.LIMIT,
            ctx=Depends(db.session_ctx)):
    if not library.sources(ctx, source_id):
        raise HTTPException(404, "source_not_found")
    if node_id is not None and not ctx[0].execute("SELECT 1 FROM nodes WHERE user_id=? AND source_id=? AND id=?",
                                                 (ctx[1]["id"], source_id, node_id)).fetchone():
        raise HTTPException(404, "node_not_found")
    rows = _rows(ctx, "n.source_id=? AND n.id=COALESCE(?,n.id)", source_id, node_id)
    result = library.page(rows, cursor, limit, lambda r: (r["created_at"], r["id"]))
    result["items"] = [_view(row) for row in result["items"]]
    return result


@router.get("/{aid}")
def detail(aid: str, ctx=Depends(db.session_ctx)):
    return resolve(ctx, aid)[0]


@router.get("/{aid}/image")
def image(aid: str, ctx=Depends(db.session_ctx)):
    key = _one(ctx, aid)["image_key"]
    if not key:
        raise HTTPException(404, "image_not_found")
    return StreamingResponse(storage.read(key), media_type="image/" + Path(key).suffix[1:])
