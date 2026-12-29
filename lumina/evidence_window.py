"""Evidence windows for model context and per-sentence support against the original text.

A passage is built only from contiguous original segments. Neighbouring segments keep their own
coordinates and are never spliced into one "continuous" quotation. A sentence counts as supported
only when it occurs, whole, inside one single segment; existence is not proof of a correct inference.
"""

import json
import re
import unicodedata

DEFAULT_BUDGET, HARD_LIMIT = 2048, 4096
_MARK = re.compile(r"`{1,3}[^`\n]*`{1,3}|\*\*|__|~~|^\s{0,3}#{1,6}\s|^\s{0,3}>\s?|^\s*[-*+]\s|^\s*\d+[.)]\s"
                   r"|<[^<>\n]{1,80}>|\[\\?\^?\\?\d{1,3}\\?\]")
_CITE = re.compile(r"\[(\d{1,3})\]")
_SENTENCE = re.compile(r"[^。！？!?；;\n]+[。！？!?；;]?")
_PAGE_TYPES = ("pdf", "article", "docx", "pptx")


def utf16(text: str) -> int:
    return len(text.encode("utf-16-le")) // 2


def plain(text: str) -> str:
    """Strip Markdown decoration and citation markers, then normalise whitespace."""
    cleaned = _MARK.sub("", text or "")
    cleaned = re.sub(r"\s+", " ", unicodedata.normalize("NFC", cleaned)).strip()
    return cleaned


def sentences(text: str) -> list[str]:
    out = []
    for chunk in re.split(r"\n+", text or ""):
        out.extend(s for s in (plain(m.group()) for m in _SENTENCE.finditer(chunk)) if s)
    return out


def support(answer: str, segments) -> list[dict]:
    """Each answer sentence: `supported` only when >= 6 characters and inside ONE evidence segment."""
    bodies = [plain(s["text"]) for s in segments if isinstance(s, dict) and isinstance(s.get("text"), str)]
    result = []
    for sentence in sentences(answer):
        kept = _CITE.sub("", sentence)
        ok = len(kept) >= 6 and any(kept in body for body in bodies)
        result.append({"text": sentence, "supported": ok, "chars": len(kept)})
    return result


def segment(target, start, end, text):
    return {"target": target, "start": start, "end": end, "text": text}


def node_segments(hit, row, margins=True):
    """The atom body and each margin are separate original segments with their own coordinates."""
    body = row["body"]
    out = [segment(hit["target"], 0, utf16(body), body)] if body else []
    margins = json_margins(row.get("annotations_json")) if margins else []
    for margin in margins:
        text = margin.get("text") or ""
        if text:
            out.append(segment(dict(hit["target"], margin_id=margin.get("id")), 0, utf16(text), text))
    return out


def json_margins(raw):
    try:
        data = json.loads(raw) if isinstance(raw, str) else (raw or [])
    except (ValueError, TypeError):
        return []
    return [m for m in data if isinstance(m, dict)] if isinstance(data, list) else []


def document_segments(hit, row, query, width=512, windows=3):
    """Bounded windows of the note around query terms, each with its true UTF-16 coordinates."""
    text = row["markdown"]
    if not text:
        return []
    terms = [t for t in re.split(r"\s+", query.strip()) if t]
    positions = []
    for term in terms:
        positions.extend(m.start() for m in re.finditer(re.escape(term), text))
    positions = sorted(set(positions)) or [0]
    spans, cursor = [], 0
    for pos in positions:
        start = max(cursor, min(pos - width // 3, len(text) - width))
        start = max(0, start)
        if start >= len(text):
            continue
        stop = min(len(text), start + width)
        spans.append((start, stop))
        cursor = stop
        if len(spans) == windows:
            break
    return [segment(dict(hit["target"], offset=utf16(text[:s])), utf16(text[:s]), utf16(text[:e]), text[s:e])
            for s, e in spans]


def annotation_segments(hit, row):
    out = []
    if row["quote"]:
        out.append(segment(hit["target"], 0, utf16(row["quote"]), row["quote"]))
    from .annotations import decode_comment
    comment = decode_comment(row["comment_text"])[0]
    if comment and comment.strip():
        out.append(segment(dict(hit["target"], comment=True), 0, utf16(comment), comment))
    return out


def window(citations, materials, *, budget=DEFAULT_BUDGET, page_totals=None, query=""):
    """Fill `passage`/`segments` under one total budget; report pages and truncation honestly."""
    budget = max(0, min(int(budget), HARD_LIMIT))
    remaining, truncated, included = budget, False, {}
    for citation in citations:
        row, channel = materials[citation["index"] - 1][:2]
        if channel == "node":
            parts = node_segments(citation, row)
        elif channel == "source":
            parts = node_segments(citation, row, margins=False)
        elif channel == "document":
            parts = document_segments(citation, row, query)
        else:
            parts = annotation_segments(citation, row)
        kept = []
        for part in parts:
            if remaining <= 0:
                truncated = True
                break
            if len(part["text"]) > remaining:  # cut on a segment boundary only; never merge neighbours
                truncated = True
                continue
            kept.append(part)
            remaining -= len(part["text"])
        citation["segments"] = kept
        citation["passage"] = "\n\n…\n\n".join(part["text"] for part in kept)
        loc = row.get("locator") or {}
        if channel in ("source", "node") and isinstance(loc, dict) and loc.get("type") in _PAGE_TYPES:
            page = loc.get("page") or row.get("page")
            if type(page) is int and page >= 1:
                pages = included.setdefault(row["source_id"], set())
                if kept:
                    pages.add(page)
    totals = page_totals or {}
    return {"included_pages": sorted(p for ps in included.values() for p in ps),
            "uncovered_pages": sorted(p for sid, ps in included.items() for p in totals.get(sid, ()) if p not in ps),
            "truncated": truncated}
