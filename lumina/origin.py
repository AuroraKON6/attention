"""Native origin (v1) for derived atoms: one builder, one verifier, never an approximate jump.

The origin object lives inside the source's atom JSON. `sources.origin` stays the text label.
Offsets are UTF-16 code units of the referenced body (source atom body or document Markdown).
"""

import json

from fastapi import APIRouter, Depends, HTTPException
from fastapi.responses import JSONResponse
from pydantic import BaseModel

from . import db

router = APIRouter(prefix="/v3/origin")
KEYS = ("v", "source_id", "doc_id", "locator", "rev", "page", "utf16_start", "utf16_end", "excerpt")
_RESERVED = ("v", "source_id", "doc_id", "rev", "excerpt", "utf16_start", "utf16_end")


class StaleOrigin(Exception):
    def __init__(self, reason: str):
        super().__init__(reason)
        self.reason = reason


def utf16(text: str) -> int:
    return len(text.encode("utf-16-le")) // 2


def _target(conn, uid, source_id, doc_id):
    if bool(source_id) == bool(doc_id):
        raise StaleOrigin("target")
    if doc_id:
        row = conn.execute("SELECT rev,markdown FROM documents WHERE id=? AND user_id=? AND kind='note'",
                           (doc_id, uid)).fetchone()
        if row is None:
            raise StaleOrigin("missing")
        return "doc", str(row["rev"]), row["markdown"]
    row = conn.execute("SELECT snapshot_hash,atoms_json,owner_id FROM sources WHERE id=?", (source_id,)).fetchone()
    if row is None or not (row["owner_id"] is None or row["owner_id"] == uid):
        raise StaleOrigin("missing")
    atoms = [a for a in json.loads(row["atoms_json"]) if isinstance(a, dict) and a.get("ordinal", -1) >= 0]
    return "src", str(row["snapshot_hash"] or ""), atoms


def _shaped_locator(locator):
    return isinstance(locator, dict) and isinstance(locator.get("type"), str) and 0 < len(locator["type"]) <= 32


def _locator(locator):
    if not _shaped_locator(locator) or any(k in locator for k in _RESERVED):
        raise StaleOrigin("locator")
    if "page" in locator and (type(locator["page"]) is not int or locator["page"] < 1):
        raise StaleOrigin("locator")
    try:
        return json.loads(json.dumps(locator, ensure_ascii=False, allow_nan=False))
    except (TypeError, ValueError):
        raise StaleOrigin("locator") from None


def _atom_text(atoms, locator):
    """The original atom named by this locator, or None when no atom carries it."""
    if not isinstance(locator, dict) or not isinstance(atoms, list):
        return None
    for atom in atoms:
        if not isinstance(atom, dict):
            continue
        own = atom.get("locator")
        if isinstance(own, dict) and own.get("type") == locator.get("type") and all(
                locator[k] == own[k] for k in locator if k in own and k not in ("artifact_id",)):
            return atom
    return None


def build(conn, uid, *, source_id=None, doc_id=None, locator, rev=None, page=None,
          utf16_start=None, utf16_end=None, excerpt=None):
    """Validate against the live target and return the canonical origin, or raise StaleOrigin."""
    kind, current, body = _target(conn, uid, source_id, doc_id)
    if rev is not None and str(rev) != current:
        raise StaleOrigin("rev")
    if page is not None and (type(page) is not int or page < 1):
        raise StaleOrigin("page")
    locator = _locator(locator)
    if (utf16_start is None) != (utf16_end is None):
        raise StaleOrigin("locator")
    atom = _atom_text(body, locator) if kind == "src" else None
    text = body if kind == "doc" else atom["body"] if atom else None
    start = stop = None
    if excerpt is not None:
        if not isinstance(excerpt, str) or not excerpt.strip():
            raise StaleOrigin("excerpt")
        if utf16_start is None:
            if text is None:  # fall back to the first original atom holding the excerpt verbatim
                atom = next((a for a in body if excerpt in str(a.get("body", ""))), None) if kind == "src" else None
                text = str(atom["body"]) if atom else body if kind == "doc" else None
            start = text.find(excerpt) if text is not None else -1
            if start < 0:
                raise StaleOrigin("excerpt")
            start = utf16(text[:start])
            stop = start + utf16(excerpt)
        else:
            if text is None:
                raise StaleOrigin("locator")
            if (type(utf16_start) is not int or type(utf16_end) is not int
                    or not 0 <= utf16_start < utf16_end <= utf16(text)):
                raise StaleOrigin("out_of_range")
            if text.encode("utf-16-le")[utf16_start * 2:utf16_end * 2] != excerpt.encode("utf-16-le"):
                raise StaleOrigin("excerpt")
            start, stop = utf16_start, utf16_end
    elif utf16_start is not None:
        raise StaleOrigin("excerpt")
    return {"v": 1, "source_id": source_id or None, "doc_id": doc_id or None, "locator": locator,
            "rev": current, "page": page, "utf16_start": start, "utf16_end": stop, "excerpt": excerpt}


def of_atom(atom):
    """Read an origin back; anything that is not a well-formed v1 object is treated as absent."""
    origin = atom.get("origin") if isinstance(atom, dict) else None
    if not isinstance(origin, dict) or origin.get("v") != 1 or origin.get("rev") in (None, ""):
        return None
    if bool(origin.get("source_id")) == bool(origin.get("doc_id")):
        return None
    if not _shaped_locator(origin.get("locator")):
        return None
    return origin


def stamp(atoms, origin_value):
    if not of_atom({"origin": origin_value}):
        raise StaleOrigin("origin")
    for atom in atoms:
        atom["origin"] = json.loads(json.dumps(origin_value, ensure_ascii=False, allow_nan=False))
    return atoms


def _native_locator(conn, source_id, doc_id):
    if doc_id:
        return {"type": "article"}
    row = conn.execute("SELECT kind,atoms_json FROM sources WHERE id=?", (source_id,)).fetchone()
    if row is not None:
        try:
            atoms = json.loads(row["atoms_json"])
        except (ValueError, TypeError):
            atoms = []
        for atom in atoms if isinstance(atoms, list) else ():
            locator = atom.get("locator") if isinstance(atom, dict) else None
            if _shaped_locator(locator) and not any(k in locator for k in _RESERVED):
                return {k: v for k, v in locator.items() if k in ("type", "page", "block_id", "start_ms",
                                                                   "cue_index", "offset")}
    return {"type": "source"}


def derive(conn, uid, atoms, *, source_id=None, doc_id=None, artifact_id=None):
    """Give every derived atom an origin that names its real parent and the parent's revision."""
    if source_id is None and doc_id is None:
        return atoms
    locator = _native_locator(conn, source_id, doc_id)
    if artifact_id:
        locator["artifact_id"] = artifact_id
    try:
        origin_value = build(conn, uid, source_id=source_id, doc_id=doc_id, locator=locator)
    except StaleOrigin:
        raise HTTPException(409, "stale_origin") from None
    for atom in atoms:
        atom["origin"] = json.loads(json.dumps(origin_value, ensure_ascii=False, allow_nan=False))
    return atoms


def parent_ref(conn, uid, work):
    """The first material a Studio work was built from, as an origin parent."""
    refs = [r for r in (work.get("source_refs") or []) if isinstance(r, str)]
    for ref in refs:
        kind, _, ident = ref.partition(":")
        if kind == "doc" and conn.execute("SELECT 1 FROM documents WHERE id=? AND user_id=?", (ident, uid)).fetchone():
            return {"doc_id": ident}
        if kind == "src" and conn.execute("SELECT 1 FROM sources WHERE id=? AND (owner_id IS NULL OR owner_id=?)",
                                          (ident, uid)).fetchone():
            return {"source_id": ident}
    return {}


def verify(conn, uid, origin_value):
    """Re-read the target revision and coordinates; only an exact match is navigable."""
    if not isinstance(origin_value, dict) or origin_value.get("v") != 1:
        raise StaleOrigin("missing")
    kind, current, body = _target(conn, uid, origin_value.get("source_id"), origin_value.get("doc_id"))
    if str(origin_value.get("rev")) != current:
        raise StaleOrigin("rev")
    locator = origin_value.get("locator")
    if not _shaped_locator(locator):
        raise StaleOrigin("locator")
    if "page" in locator and (type(locator["page"]) is not int or locator["page"] < 1):
        raise StaleOrigin("locator")
    start, stop = origin_value.get("utf16_start"), origin_value.get("utf16_end")
    excerpt = origin_value.get("excerpt")
    if (start is None) != (stop is None):
        raise StaleOrigin("locator")
    if start is not None and (type(start) is not int or type(stop) is not int or start < 0 or stop <= start):
        raise StaleOrigin("out_of_range")
    if excerpt is not None:
        if not isinstance(excerpt, str) or not excerpt.strip():
            raise StaleOrigin("excerpt")
        found = None
        if kind == "doc":
            text = body
        elif start is None:
            found = _atom_text(body, locator)
            if found is None:
                found = next((a for a in body if excerpt in str(a.get("body", ""))), None)
            if found is None:
                raise StaleOrigin("excerpt")
            text = str(found["body"])
        else:
            found = _atom_text(body, locator)
            if found is None:
                raise StaleOrigin("locator")
            text = str(found["body"])
        if start is None:
            start = text.find(excerpt)
            if start < 0:
                raise StaleOrigin("excerpt")
            start = utf16(text[:start])
            stop = start + utf16(excerpt)
        if stop > utf16(text):
            raise StaleOrigin("out_of_range")
        if text.encode("utf-16-le")[start * 2:stop * 2] != excerpt.encode("utf-16-le"):
            raise StaleOrigin("excerpt")
    elif start is not None:
        text = body if kind == "doc" else None
        if kind == "src":
            found = _atom_text(body, locator)
            text = str(found["body"]) if found is not None else None
        if text is None:
            raise StaleOrigin("locator")
        if stop > utf16(text):
            raise StaleOrigin("out_of_range")
    page = origin_value.get("page")
    if page is not None and (type(page) is not int or page < 1):
        raise StaleOrigin("page")
    return True


def attach(conn, uid, views):
    """Add `origin` only to node views whose atom carries one; legacy cards keep their old shape."""
    sids = {v["source_id"] for v in views if v.get("source_id")}
    if not sids:
        return views
    origins = {}
    for row in conn.execute(f"SELECT id,atoms_json FROM sources WHERE id IN ({','.join('?' * len(sids))})",
                            tuple(sids)):
        try:
            atoms = json.loads(row["atoms_json"])
        except (ValueError, TypeError):
            atoms = []
        origins[row["id"]] = {a.get("ordinal"): of_atom(a) for a in atoms if isinstance(a, dict)}
    for view in views:
        origin_value = origins.get(view.get("source_id"), {}).get(view.get("ordinal"))
        if origin_value is not None:
            view["origin"] = origin_value
    return views


class Check(BaseModel, extra="forbid"):
    origin: dict


@router.post("/check")
def check(data: Check, ctx=Depends(db.session_ctx)):
    conn, user = ctx
    try:
        verify(conn, user["id"], data.origin)
    except StaleOrigin as exc:
        return JSONResponse({"ok": False, "detail": "stale_origin", "reason": exc.reason}, status_code=409)
    return {"ok": True}
