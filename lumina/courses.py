"""Public course URLs, atomic compilation, shared cache, pre-flight and plans."""

from __future__ import annotations

import hashlib
import json
import re
from itertools import groupby
from typing import Literal
from urllib.parse import parse_qs, parse_qsl, unquote, urlencode, urlsplit, urlunsplit

from fastapi import APIRouter, Depends, HTTPException, Response

from . import adapters, db, evidence, notes, usage
from .models import SourceIn
from .subtitles import chapter_ranges, compile_atoms, filler, infer, normalize_key, wiki_keys, HEADING

router = APIRouter()
_BILI = re.compile(r"https?://(?:(?:www|m)\.)?bilibili\.com/video/(BV[A-Za-z0-9]+)/?(?:\?([^#]*))?(?:#.*)?")


def normalize_url(url: str) -> tuple[str, str]:
    url = url.strip()
    if re.match(r"(?:(?:(?:www|m)\.)?bilibili\.com|b23\.tv)/", url, re.I):
        url = "https://" + url
    parts, host = adapters.validate_public_url(url)
    scheme, port = parts.scheme, parts.port
    default = 443 if scheme == "https" else 80
    netloc = (f"[{host}]" if ":" in host else host) + (f":{port}" if port and port != default else "")
    normalized = urlunsplit((scheme, netloc, parts.path or "/", parts.query, ""))
    short = re.fullmatch(r"https?://b23\.tv/([A-Za-z0-9]+)/?(?:\?.*)?", normalized)
    if short and adapters.bili_enabled():
        normalized = adapters.bili_redirect(short[1])
        if not _BILI.fullmatch(normalized):
            raise adapters.UrlRejected("invalid_bilibili_redirect")
    if match := _BILI.fullmatch(normalized):
        pages = parse_qs(parts.query, keep_blank_values=True).get("p") if short else None
        pages = pages or parse_qs(match[2] or "", keep_blank_values=True).get("p", ["1"])
        if len(pages) != 1 or not re.fullmatch(r"[0-9]{1,8}", pages[0]) or not int(pages[0]):
            raise adapters.UrlRejected("invalid_bilibili_part")
        page = int(pages[0])
        normalized = f"https://www.bilibili.com/video/{match[1]}" + (f"?p={page}" if page > 1 else "")
    return normalized, hashlib.sha256(normalized.encode("utf-8")).hexdigest()


def link_title(url: str) -> str:
    segments = [segment for segment in urlsplit(url).path.split("/") if segment]
    title = unquote(segments[-1]).replace("-", " ").replace("_", " ").strip() if segments else ""
    return title or urlsplit(url).hostname or "链接课程"


def link_atom(title: str) -> dict:
    return {"ordinal": -1, "concept_key": normalize_key(title) or "链接课程", "body": title,
            "start_sec": None, "end_sec": None, "requires": []}


def _compiled(atoms: list[dict]) -> bool:
    return any(atom["ordinal"] >= 0 for atom in atoms)


def _source_rows(conn, user_id: str, source_id: str):
    rows = conn.execute("SELECT n.* FROM nodes n JOIN sources s ON s.id=n.source_id"
                        " WHERE n.user_id=? AND n.source_id=? AND (s.owner_id IS NULL OR s.owner_id=n.user_id)"
                        " ORDER BY n.ordinal, n.id",
                        (user_id, source_id)).fetchall()
    if not rows:
        raise HTTPException(status_code=404, detail="source_not_found")
    return rows


def _resolve_atoms(row, payload, normalized: str | None, text: str | None, requires: dict):
    saved = json.loads(row["atoms_json"]) if row else []
    if _compiled(saved):
        return saved, row["origin"], True
    if text is not None:
        return compile_atoms(text, requires), "provided", False
    if payload.url and adapters.subtitle_enabled():
        data = adapters.fetch_subtitles(normalized)
        return compile_atoms(data["text"], {**(data.get("requires") or {}), **requires}), "extracted", False
    if normalized and adapters.bili_enabled() and (video := _BILI.fullmatch(normalized)):
        title, chapters, description, duration = adapters.bili_metadata(video[1], int((video[2] or "p=1")[2:]))
        payload.title = payload.title or title
        if not chapters and description:
            chapters = chapter_ranges(description, duration)
        if chapters:
            return compile_atoms(chapters, requires), "extracted", False
    if row is not None:
        return saved, row["origin"], False
    return [link_atom(payload.title or link_title(normalized))], "link", False


def import_source(conn, user, payload: SourceIn) -> tuple[int, dict]:
    uid, moment = user["id"], db.now()
    normalized, url_hash = normalize_url(payload.url) if payload.url else (None, None)
    row = (conn.execute("SELECT * FROM sources WHERE owner_id IS NULL AND url_hash=?", (url_hash,)).fetchone()
           if url_hash else None)
    text = (payload.text or "").strip() or None
    atoms, origin, cache_hit = _resolve_atoms(row, payload, normalized, text, payload.requires or {})
    # Apply user overrides only to known cached ordinals. A lost first-import race may have different content.
    overrides = payload.requires if cache_hit else None
    if not atoms:
        raise adapters.UrlRejected("no_course_content")
    title = payload.title or (atoms[0]["concept_key"] if _compiled(atoms) else link_title(normalized)) or "课程"
    source_id, vod = db.new_id("src_"), payload.vod_manifest_url
    encoded = None if cache_hit else json.dumps(atoms, ensure_ascii=False)
    with db.tx(conn, uid):
        created = row is None and conn.execute(
            "INSERT INTO sources (id,kind,title,url,url_hash,vod_manifest_url,origin,atoms_json)"
            " VALUES (?,?,?,?,?,?,?,?) ON CONFLICT(url_hash) DO NOTHING",
            (source_id, payload.kind, title, normalized, url_hash, vod, origin, encoded)).rowcount
        if not created:
            # Only the first link upgrade wins. Metadata, including a NULL manifest, is immutable.
            upgraded = not cache_hit and _compiled(atoms) and conn.execute(
                "UPDATE sources SET atoms_json=?, origin=? WHERE owner_id IS NULL AND url_hash=? AND origin='link'",
                (encoded, origin, url_hash)).rowcount
            row = conn.execute("SELECT * FROM sources WHERE owner_id IS NULL AND url_hash=?", (url_hash,)).fetchone()
            if row is None:
                raise HTTPException(404, "source_not_found")
            source_id, vod, title = row["id"], row["vod_manifest_url"], row["title"]
            atoms, origin = json.loads(row["atoms_json"]), row["origin"]
            cache_hit = _compiled(atoms) and not upgraded
        nodes = {item["ordinal"]: item["id"] for item in conn.execute(
            "SELECT ordinal, id FROM nodes WHERE user_id=? AND source_id=?", (uid, source_id))}
        existing = set(nodes)
        for atom in atoms:
            if atom["ordinal"] in nodes:
                continue
            nodes[atom["ordinal"]] = db.new_id("nd_")
            conn.execute(
                "INSERT INTO nodes (id,user_id,source_id,ordinal,concept_key,body,start_sec,end_sec,"
                "annotations_json,next_review_at) VALUES (?,?,?,?,?,?,?,?,?,?)",
                (nodes[atom["ordinal"]], uid, source_id, atom["ordinal"], atom["concept_key"],
                 atom["body"], atom["start_sec"], atom["end_sec"], "[]", db.fmt(moment)))
        added = sum(usage.size(a["body"]) for a in atoms if a["ordinal"] not in existing)
        usage.adjust(conn, uid, added * (2 if url_hash is None else 1))
        # Per-user matches must never enter the shared source JSON.
        known = {r["concept_key"] for r in conn.execute(
            "SELECT DISTINCT concept_key FROM nodes WHERE user_id=? AND source_id<>? AND ordinal>=0", (uid, source_id))}
        for atom in atoms:
            ordinal = atom["ordinal"]
            manual = (overrides or {}).get(str(ordinal))
            if ordinal in existing and manual is None:
                continue
            if manual is not None:
                conn.execute("DELETE FROM edges WHERE user_id=? AND to_id=?", (uid, nodes[ordinal]))
                keys = [k for k in map(normalize_key, manual) if k]
            else:
                keys = list(atom["requires"])
                if not atom.get("explicit", True):
                    keys.extend(infer(atom, known))
                    if origin == "provided" and not cache_hit:
                        keys.extend(wiki_keys(atom["body"]))
            for prereq in keys:
                conn.execute("INSERT INTO edges (user_id,to_id,prereq_key) VALUES (?,?,?) ON CONFLICT DO NOTHING",
                             (uid, nodes[atom["ordinal"]], prereq))
        rows = _source_rows(conn, uid, source_id)
    return (201 if created else 200), {
        "source_id": source_id, "url": normalized, "title": title, "origin": origin,
        "compiled": _compiled(atoms), "cache_hit": cache_hit,
        "vod_manifest_url": vod, "nodes": [notes.node_view(item, moment) for item in rows]}


def best_by_concept(views):
    def rank(v):
        return v["health"] != "solid", -v["retrievability"], v["node_id"]

    best = {}
    for view in views:
        key = view["concept_key"]
        if key not in best or rank(view) < rank(best[key]):
            best[key] = view
    return best


def _item(row, filler=False) -> dict:
    return {"source_id": row["source_id"], "node_id": row["id"], "start_sec": row["start_sec"],
            "end_sec": row["end_sec"], "summary": notes.first_sentence(row["body"]), "is_filler": filler}


def _candidates(conn, user_id: str, moment, mastered=False) -> dict:
    rows = conn.execute("SELECT * FROM nodes WHERE user_id=?", (user_id,))
    return best_by_concept(notes.node_view(row, moment) for row in rows
                           if not mastered or (row["ordinal"] >= 0 and not filler(row["body"])))


@router.post("/courses/import")
@router.post("/sources")
def create_source(payload: SourceIn, response: Response, ctx=Depends(db.session_ctx)):
    conn, user = ctx
    response.status_code, body = import_source(conn, user, payload)
    return body


def _timestamp(seconds: int) -> str:
    hours, rest = divmod(seconds, 3600)
    return (f"{hours}:" if hours else "") + f"{rest // 60:02}:{rest % 60:02}"


def _anchor(row) -> str:
    url, start, end = row["url"], row["start_sec"], row["end_sec"]
    if start is None:
        return f"<{url}>" if url else ""
    label = _timestamp(start) + (f"–{_timestamp(end)}" if end is not None else "")
    if url:
        parts = urlsplit(url)
        query = [(k, v) for k, v in parse_qsl(parts.query, keep_blank_values=True) if k not in ("t", "start")]
        url = parts._replace(query=urlencode([*query, ("t", start)])).geturl()
    elif re.match(r"https?://", row["vod_manifest_url"] or ""):
        url = row["vod_manifest_url"].split("#", 1)[0] + f"#t={start}" + (f",{end}" if end is not None else "")
    return f"[{label}](<{url}>)" if url else label


@router.get("/export/markdown")
def export_markdown(source_id: str | None = None, ctx=Depends(db.session_ctx)) -> Response:
    conn, user = ctx
    rows = conn.execute(
        "SELECT n.*, s.url, s.vod_manifest_url, e.prereq_key FROM nodes n JOIN sources s ON s.id=n.source_id"
        " LEFT JOIN edges e ON e.user_id=n.user_id AND e.to_id=n.id"
        " WHERE n.user_id=? AND (s.owner_id IS NULL OR s.owner_id=n.user_id) AND n.source_id=COALESCE(?,n.source_id)"
        " ORDER BY n.source_id, n.ordinal, e.prereq_key", (user["id"], source_id))
    moment = db.now()
    properties = {key: [] for key in ("concept", "health", "stability", "next_review_at")}
    sections = []
    for _, group in groupby(rows, key=lambda row: row["id"]):
        entries = list(group)
        node = notes.node_view(entries[0], moment)
        concept = node["concept_key"]
        for key, values in properties.items():
            values.append(concept if key == "concept" else node[key])
        body = node["body"]
        parts = [] if HEADING.match(body) else [f"## {concept}"]
        if anchor := _anchor(entries[0]):
            parts.append(anchor)
        parts.append(body)
        links = [f"[[{entry['prereq_key']}]]" for entry in entries if entry["prereq_key"]]
        if links:
            parts.append("先修：" + " · ".join(links))
        for note in node["annotations"]:
            margin = f"[!note] L1 页边批注\n{note['quote']}\n\n{note['text']}"
            parts.append("> " + margin.replace("\n", "\n> "))
        sections.append("\n\n".join(parts))
    # Obsidian reads a single YAML header. Lists follow the same order as the notes.
    header = [f"{key}: " + json.dumps(values[0] if len(values) == 1 else values, ensure_ascii=False)
              for key, values in properties.items()]
    content = "\n".join(["---", *header, "---", "", "\n\n".join(sections), ""])
    return Response(content, media_type="text/markdown", headers={
        "Content-Disposition": 'attachment; filename="Lumina.md"', "Cache-Control": "private, no-store"})


@router.get("/sources/{source_id}/preflight")
def preflight(source_id: str, ctx=Depends(db.session_ctx)) -> dict:
    conn, user = ctx
    uid, moment = user["id"], db.now()
    _source_rows(conn, uid, source_id)
    edges = conn.execute(
        "SELECT e.prereq_key, e.to_id FROM edges e"
        " JOIN nodes n ON n.user_id=e.user_id AND n.id=e.to_id"
        " WHERE e.user_id=? AND n.source_id=? ORDER BY n.ordinal, e.prereq_key",
        (uid, source_id)).fetchall()
    seen: set[str] = set()
    gaps: list[dict] = []
    candidates = _candidates(conn, uid, moment) if edges else {}
    for edge in edges:
        key = edge["prereq_key"]
        if key in seen:
            continue
        seen.add(key)
        view = candidates.get(key)
        if view is None:
            gaps.append({"concept_key": key, "reason": "missing", "from_id": None, "to_id": edge["to_id"],
                         "retrievability": None})
            continue
        if view["health"] != "solid":
            gaps.append({"concept_key": key, "reason": "weak", "from_id": view["node_id"],
                         "to_id": edge["to_id"], "retrievability": view["retrievability"]})
    ordered = sorted(gaps, key=lambda gap: (
        0 if gap["reason"] == "missing" else 1,
        gap["retrievability"] if gap["retrievability"] is not None else -1.0,
        gap["concept_key"]))[:3]
    seconds = 60 // len(ordered) if ordered else 0
    warmup = []
    for gap in ordered:
        hint = f"先回忆「{gap['concept_key']}」的定义"
        if gap["from_id"]:
            hint = notes.first_sentence(re.sub(r"^#{1,6}\s+[^\n]*", "", candidates[gap["concept_key"]]["body"])) or hint
        warmup.append({"concept_key": gap["concept_key"], "seconds": seconds, "hint": hint})
    return {"gaps": gaps, "warmup": warmup}


@router.get("/sources/{source_id}/plan")
def plan(source_id: str, playback_mode: Literal["full", "smart_skip", "digest"] = "full",
         ctx=Depends(db.session_ctx)) -> dict:
    conn, user = ctx
    uid, moment = user["id"], db.now()
    rows = [row for row in _source_rows(conn, uid, source_id) if row["ordinal"] >= 0]
    source = conn.execute("SELECT * FROM sources WHERE id=?", (source_id,)).fetchone()
    fillers = {a["ordinal"] for a in json.loads(source["atoms_json"]) if a.get("is_filler")}
    items: list[dict] = []
    skip_ranges: list[dict] = []
    mastered = _candidates(conn, uid, moment, True) if playback_mode == "smart_skip" else {}
    seen = set()
    for row in rows:
        key, filler = row["concept_key"], row["ordinal"] in fillers
        if playback_mode == "digest" and key in seen:
            continue
        seen.add(key)
        match = mastered.get(key)
        # Smart skip needs a solid card that an independent, objective check has proven (V14-12).
        proven = match is not None and evidence.independent(conn, uid, match["node_id"])
        if (playback_mode == "smart_skip" and (filler or match and match["health"] == "solid" and proven)
                and row["end_sec"] is not None and row["end_sec"] > row["start_sec"]):
            skip_ranges.append({
                "node_id": row["id"], "start_sec": row["start_sec"], "end_sec": row["end_sec"],
                "matched_node_id": row["id"] if filler else match["node_id"],
                "reason": "闲聊/过渡段" if filler else f"已掌握「{key}」：solid，R={match['retrievability']:.3f}"})
        else:
            items.append(_item(row, filler))
    return {"source_id": source_id, "playback_mode": playback_mode, "items": items,
            "vod_manifest_url": source["vod_manifest_url"], "skip_ranges": skip_ranges}
