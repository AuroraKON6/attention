"""Single-note mind map built locally from Markdown headings and paragraphs.

No model call is made here. The projection is tenant-scoped and deterministic so the
frontend can render a 300-node ceiling safely and ask for targeted explanations.
"""

from __future__ import annotations

import re

from fastapi import APIRouter, Depends, HTTPException, Query

from . import db

router = APIRouter()
MAX_NODES = 300

_HEADING = re.compile(r"^[ \t]{0,3}(#{1,6})[ \t]+(.+?)[ \t]*#*[ \t]*$")
_FENCE = re.compile(r"^[ \t]{0,3}(`{3,}|~{3,})")
_RULE = re.compile(r"^[ \t]{0,3}([-*_])(?:[ \t]*\1){2,}[ \t]*$")
_WIKI = re.compile(r"!?\[\[([^\]|\r\n]+)(?:\|([^\]\r\n]+))?\]\]")
_LINK = re.compile(r"!?\[([^\]\r\n]*)\]\([^)\r\n]*\)")
_MARK = re.compile(r"[*_`~]+")
_SPACE = re.compile(r"\s+")
_BULLET = re.compile(r"^[ \t]*(?:[-*+]|\d+[.)、])[ \t]+|^[ \t]*>[ \t]?")
_SENTENCE = re.compile(r"^(.{1,38}?[。！？；.!?;])")


def _utf16(value: str) -> int:
    return len(value.encode("utf-16-le")) // 2


def _inline(text: str) -> str:
    text = _WIKI.sub(lambda m: (m[2] or m[1]).strip(), text)
    text = _LINK.sub(lambda m: m[1].strip(), text)
    text = _MARK.sub("", text)
    return _SPACE.sub(" ", text).strip()


def _clean_line(line: str) -> str:
    return _inline(_BULLET.sub("", line.strip()))


def _root_match(title: str, heading: str) -> bool:
    return _SPACE.sub(" ", title).strip().casefold() == heading.strip().casefold()


def build(doc_id: str, title: str, rev: int, markdown: str) -> dict:
    root_id = "n0"
    root = {
        "id": root_id, "parent_id": None, "title": title.strip() or "未命名笔记",
        "summary": "", "block_id": "0", "kind": "root",
    }
    nodes = [root]
    edges: list[dict] = []
    stack: list[tuple[int, str]] = [(0, root_id)]
    by_id = {root_id: root}
    paragraph: list[str] = []
    paragraph_at: int | None = None
    fence: str | None = None
    stopped = False
    seen_heading = False

    def add(parent: str, title_text: str, summary: str, block_id: int, kind: str) -> dict:
        node = {"id": f"n{len(nodes)}", "parent_id": parent, "title": title_text,
                "summary": summary, "block_id": str(block_id), "kind": kind}
        nodes.append(node)
        by_id[node["id"]] = node
        edges.append({"source": parent, "target": node["id"], "type": "contains"})
        return node

    def flush() -> None:
        nonlocal paragraph, paragraph_at, stopped
        if not paragraph or stopped:
            paragraph, paragraph_at = [], None
            return
        text = _SPACE.sub(" ", " ".join(part for part in paragraph if part)).strip()
        at = paragraph_at if paragraph_at is not None else 0
        paragraph, paragraph_at = [], None
        if not text:
            return
        if len(nodes) >= MAX_NODES:
            stopped = True
            return
        match = _SENTENCE.match(text)
        short = (match.group(1) if match else text[:48]).strip()
        if len(short) > 48:
            short = short[:47].rstrip()
        summary = text if len(text) <= 160 else text[:159].rstrip() + "…"
        parent = stack[-1][1]
        node = add(parent, short, summary, at, "paragraph")
        if not root["summary"]:
            root["summary"] = summary
        parent_node = by_id.get(parent)
        if parent_node is not None and parent_node["kind"] == "heading" and not parent_node["summary"]:
            parent_node["summary"] = summary
        return node

    offset = 0
    for raw in markdown.splitlines(keepends=True):
        at = offset
        offset += _utf16(raw)
        if stopped:
            break
        line = raw.rstrip("\r\n")
        fence_match = _FENCE.match(line)
        if fence_match:
            flush()
            mark = fence_match.group(1)[0]
            if fence is None:
                fence = mark
            elif fence == mark:
                fence = None
            continue
        if fence is not None:
            continue
        heading = _HEADING.match(line)
        if heading:
            flush()
            level = len(heading.group(1))
            text = _inline(heading.group(2))
            if not text:
                continue
            first = not seen_heading
            seen_heading = True
            if first and level == 1 and _root_match(root["title"], text):
                root["block_id"] = str(at)
                continue
            if len(nodes) >= MAX_NODES:
                stopped = True
                break
            while len(stack) > 1 and stack[-1][0] >= level:
                stack.pop()
            node = add(stack[-1][1], text[:120], "", at, "heading")
            stack.append((level, node["id"]))
            continue
        if _RULE.match(line):
            flush()
            continue
        if not line.strip():
            flush()
            continue
        cleaned = _clean_line(line)
        if not cleaned:
            continue
        if not paragraph:
            paragraph_at = at
        paragraph.append(cleaned)
    flush()
    return {"doc_id": doc_id, "rev": rev, "root_id": root_id, "nodes": nodes, "edges": edges}


@router.get("/v3/graph/mindmap")
def mindmap(doc_id: str = Query(..., min_length=1, max_length=128),
            ctx=Depends(db.session_ctx)) -> dict:
    conn, user = ctx
    row = conn.execute("SELECT id,title,rev,kind,markdown FROM documents WHERE user_id=? AND id=?",
                       (user["id"], doc_id)).fetchone()
    if row is None or row["kind"] != "note":
        raise HTTPException(404, "document_not_found")
    return build(row["id"], row["title"], row["rev"], row["markdown"] or "")
