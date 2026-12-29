"""Resolve native coordinates against a user's immutable source, never the edited node."""

import hashlib
import json
import re
from fastapi import HTTPException

from . import courses, library


def load(ctx, sid):
    source = library.sources(ctx, sid)
    if not source:
        raise HTTPException(404, "source_not_found")
    nodes = ctx[0].execute("SELECT id,ordinal FROM nodes WHERE user_id=? AND source_id=? ORDER BY ordinal",
                           (ctx[1]["id"], sid))
    atoms = {a["ordinal"]: a for a in json.loads(source["atoms_json"])}
    units = {}
    for n in nodes:
        ordinal = n["ordinal"]
        atom = atoms.get(ordinal) or courses.link_atom(source["title"])
        unit = dict(node_id=n["id"], ordinal=ordinal, body=atom["body"], locator=atom.get("locator"))
        if source["kind"] == "course":
            start, end = atom.get("start_sec"), atom.get("end_sec")
            unit["locator"] = atom.get("locator") or dict(type="video", start_ms=(start or 0) * 1000)
            if start is not None:
                unit["cues"] = atom.get("cues") or [dict(cue_index=ordinal, start_ms=start * 1000,
                    end_ms=end and end * 1000, text=atom["body"], precision="second")]
        if source["kind"] == "article":
            unit["kind"] = atom["kind"]
            unit.update({k: atom[k] for k in ("level", "number", "language", "page", "image_id", "alt")
                         if k in atom})
            # Enrolled Studio items keep their structured card so clients answer without flipping.
            unit.update({k: atom[k] for k in ("concept_key", "item_index", "content_rev", "card",
                                             "source_part", "visibility", "formula_status") if k in atom})
        units[n["id"]] = unit
    return source, units


def _require(test):
    if not test:
        raise HTTPException(422, "invalid_anchor")


def _integer(n):
    return type(n) is int and n >= 0


def _selection(body, start, stop, quote):
    raw = body.encode("utf-16-le")
    _require(_integer(start) and _integer(stop) and start < stop <= len(raw) // 2)
    # Comparing the encoded slice also rejects both halves of a split surrogate.
    _require(raw[start * 2:stop * 2] == quote.encode("utf-16-le"))


def _rectangle(rect):
    _require(isinstance(rect, list) and len(rect) == 4 and
             all(type(v) in (int, float) and 0 <= v <= 1 for v in rect))
    x, y, w, h = rect
    _require(w and h and x + w <= 1 and y + h <= 1)


def validate(ctx, sid, nid, anchor, quote=None, image=False, *, replay=False):
    source, units = load(ctx, sid)
    if nid not in units:
        raise HTTPException(404, "node_not_found")
    unit, loc = units[nid], anchor.copy()
    kind = "video" if source["kind"] == "course" else source["kind"]
    _require(loc.get("type") == kind)
    if quote is not None:
        version, digest = loc.pop("v", None), loc.pop("snapshot_hash", None)
        _require(_integer(version) and version == 1 and isinstance(digest, str))
        expected = library.snapshot(source)
        if kind == "video" and "cue_index" not in loc and source["url"]:
            expected = hashlib.sha256(source["url"].encode()).hexdigest()
        if digest != expected:
            raise HTTPException(409, "stale_anchor")
    if kind == "video":
        start = loc.get("start_ms")
        _require(_integer(start))
        if quote is None:
            _require(set(loc) == {"type", "start_ms"})
        else:
            _require(not loc.keys() - {"type", "start_ms", "end_ms", "cue_index", "clock"})
            _require(loc.get("clock") in ("player", "cue", "manual"))
            if "end_ms" in loc:
                _require(_integer(loc["end_ms"]) and loc["end_ms"] > start)
        if "cue_index" in loc:
            index = loc["cue_index"]
            cue = next((c for c in unit.get("cues", []) if c["cue_index"] == index), None)
            _require(_integer(index) and cue and start == cue["start_ms"])
            _require("end_ms" not in loc or loc["end_ms"] == cue["end_ms"])
            _require(not quote or quote == cue["text"])
        else:
            _require(loc.get("clock") != "cue" and not quote)
            timed = sorted((c["start_ms"], c["cue_index"], n) for n, u in units.items() for c in u.get("cues", []))
            prior = next((n for t, _, n in reversed(timed) if t <= start), None)
            target = prior or (timed[0][2] if timed else next(iter(units)))
            _require(nid == target or (replay and unit["ordinal"] == -1))
    elif kind in ("pdf", "article"):
        if kind == "pdf":
            _require(_integer(loc.get("page")))
            if quote is not None:
                rects = loc.pop("rects", None)
                _require(isinstance(rects, list) and rects and (quote or image))
                for rect in rects:
                    _rectangle(rect)
        else:
            if image:
                _require(quote == "" and unit.get("kind") == "image")
            else:
                _require(quote != "")
        if quote:
            _selection(unit["body"], loc.pop("from", None), loc.pop("to", None), quote)
        _require(loc == unit["locator"])
    else:
        _require(False)
    return unit


def markdown(item):
    a, aid = item["anchor"], item["id"]
    if a["type"] == "video":
        sec, ms = divmod(a["start_ms"], 1000)
        label = courses._timestamp(sec) + (f".{ms:03}" if ms else "")
    elif a["type"] == "pdf":
        label = f"第 {a['page']} 页"
    elif a.get("page"):
        label = f"第 {a['page']} 页"
    else:
        label = f"第 {a['block_id'].split('-')[0]} 段"
    url = f"lumina://annotation/{aid}"
    lines = []
    for text in (item["quote"], item["comment"]):
        if text:
            escaped = re.sub(r"([\\\x21-\x2f\x3a-\x40\x5b-\x60\x7b-\x7e])", r"\\\1", text)
            lines.extend("> " + line for line in escaped.split("\n"))
    if item.get("image_url"):
        lines.append(f"![截帧]({url}/image)")
    return "\n".join([*lines, f"[出处 · {label}]({url})"])
