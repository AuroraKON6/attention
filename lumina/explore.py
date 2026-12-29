"""Observation graph with live health and the per-request hybrid search index."""

from __future__ import annotations

import json
import math
import re
import unicodedata
from collections import Counter
from functools import lru_cache
from typing import Literal

import httpx
from fastapi import APIRouter, Depends, HTTPException, Query

from . import adapters, ai_access, ai_visibility, annotations, courses, db, entitlements, evidence_window, library, links, notes, outbound

router = APIRouter()
SearchScope = Literal["all", "source", "node", "document", "annotation"]
_HAN = "㐀-䶿一-鿿"
_MATH = {"√": "sqrt", "∇": "nabla", "∂": "partial", "∑": "sum", "∫": "int", "∞": "infty", "∩": "cap"}
_VARIABLE = rf"[^\W\d_{_HAN}][_^]" + r"\{?[^\W_]\}?"
_WORD = re.compile(_VARIABLE + rf"|[{_HAN}]+|[^\W\d_{_HAN}]+|\d+|[{''.join(_MATH)}]")


def tokens(text: str) -> list[str]:
    """Oral reviews still use single Han characters and unstemmed words."""
    return re.findall(rf"[{_HAN}]|[^\W_{_HAN}]+", courses.normalize_key(text or ""))


def _stem(word: str) -> str:
    if len(word) < 4 or not word.isascii() or not re.search("[aeiou]", word):
        return word
    word = re.sub(r"ies$", "y", word)
    word = re.sub(r"(ss|sh|ch|x|z)es$", r"\1", word)
    word = re.sub(r"(?<![siu])s$", "", word)
    if len(word) > 4:
        word = re.sub(r"(.)\1?(ing|ed)$", r"\1", word)
    return word.removesuffix("e")


def _terms(text: str, single: bool, stem=_stem):
    """Keep offsets in the original string, even across length-changing folds."""
    previous = None
    for match in _WORD.finditer(text):
        raw, pos = match.group(), match.start()
        gap = text[previous.end():pos] if previous else ""
        space = gap.isspace() and "\n" not in gap
        if re.match(f"[{_HAN}]", raw):
            if space and re.match(f"[{_HAN}]", previous.group()):
                yield previous.group()[-1] + raw[0], previous.end() - 1
            size = 1 if single else 2
            for i in range(len(raw) - size + 1):
                yield raw[i:i + size], pos + i
        else:
            word = unicodedata.normalize("NFKC", _MATH.get(raw, raw)).casefold()
            word = re.sub(r"[_^{}]", "", word)
            yield stem(word), pos
            if (space or gap in ("-", "‐", "‑", "–", "－")) and word.isascii():
                left = unicodedata.normalize("NFKC", previous.group()).casefold()
                if left.isascii() and left.isalnum():
                    yield stem(left + word), previous.start()
        previous = match


def _node_documents(conn, uid, hidden=()):
    # Fetch the original JSON once per course, even for a thousand subtitles.
    rows = conn.execute(
        "SELECT id,source_id,start_sec,ordinal,concept_key,body,annotations_json"
        " FROM nodes WHERE user_id=? ORDER BY source_id,ordinal", (uid,))
    sources = {s["id"]: (s["title"], {a["ordinal"]: a for a in json.loads(s["atoms_json"])})
               for s in conn.execute("SELECT id,title,atoms_json FROM sources WHERE (owner_id IS NULL OR owner_id=?) AND id IN"
                                     " (SELECT source_id FROM nodes WHERE user_id=?)", (uid, uid))}
    for row in rows:
        if row["source_id"] not in sources or row["source_id"] in hidden:
            continue  # hidden = derived from an AI-locked document: absent from AI context
        title, originals = sources[row["source_id"]]
        atom = originals.get(row["ordinal"], {})
        if not library.study_material(atom):
            continue  # hidden blocks are not indexed, cited or sent as search context
        row = dict(row, locator=atom.get("locator"), source_title=title, cues=atom.get("cues", []))
        yield row, "source", title + "\n" + atom.get("body", "")
        margins = [item["text"] for item in json.loads(row["annotations_json"])]
        yield row, "node", "\n".join([row["body"], *margins])


def _documents(conn, uid, scope, hidden=()):
    """`hidden` = (locked document ids, sources derived from them); local search never passes it."""
    locked_docs, locked_sources = hidden
    if scope not in ("document", "annotation"):
        yield from _node_documents(conn, uid, locked_sources)
    if scope in ("all", "document"):
        for r in conn.execute("SELECT id,title AS concept_key,markdown,tags_json FROM documents"
                              " WHERE user_id=? AND kind='note'", (uid,)):
            if r["id"] in locked_docs:
                continue
            yield r, "document", "\n".join((r["markdown"], r["concept_key"], *json.loads(r["tags_json"])))
    if scope in ("all", "annotation"):
        for r in conn.execute("SELECT a.id,n.concept_key,n.source_id,a.node_id,a.quote,a.comment_text"
                              " FROM annotations a JOIN nodes n ON a.user_id=n.user_id AND a.node_id=n.id"
                              " JOIN sources s ON s.id=n.source_id WHERE a.user_id=?"
                              " AND (s.owner_id IS NULL OR s.owner_id=a.user_id)", (uid,)):
            if r["source_id"] in locked_sources:
                continue
            yield r, "annotation", r["quote"] + "\n" + annotations.decode_comment(r["comment_text"])[0]


def _target(row, channel, pos):
    if channel == "document":
        text = row["markdown"]
        return {"doc_id": row["id"], "offset": links.utf16(text[:pos]) if pos < len(text) else 0}
    if channel == "annotation":
        return {"annotation_id": row["id"], "node_id": row["node_id"], "source_id": row["source_id"]}
    anchor = {"source_id": row["source_id"], "node_id": row["id"], "start_sec": row["start_sec"]}
    if row["locator"]:
        anchor["locator"] = row["locator"]
    return anchor


def _citation_target(row, channel, text, pos, target):
    """A node can contain several short cues. Only seek into verified original cue text."""
    if channel in ("source", "node") and len(row["cues"]) > 1:
        start = len(row["source_title"]) + 1 if channel == "source" else 0
        for cue in row["cues"]:
            if not text.startswith(cue["text"], start):
                break
            end = start + len(cue["text"])
            if start <= pos < end:
                return dict(target, locator=dict(type="video", start_ms=cue["start_ms"]))
            start = end + 1
    return target


def _hit_hidden(hit, hidden):
    """Whether a hit's current origin is AI-locked, by document or derived source."""
    locked_docs, locked_sources = hidden
    target = hit.get("target") or {}
    if target.get("doc_id") in locked_docs or target.get("source_id") in locked_sources:
        return True
    if hit.get("channel") == "document":
        return (target.get("doc_id") or hit.get("node_id")) in locked_docs
    return (target.get("source_id") or hit.get("source_id")) in locked_sources


def _batch_embedding_similarities(query, hits, uid, conn, reservation=None):
    """Embed in provider-sized batches, re-checking locks before every outbound batch."""
    from .bailian_ai import settings
    cfg = settings()
    if not hits or not cfg.embedding:
        return {}
    if not cfg.key:
        raise adapters.ConfigError("incomplete_embedding_config")
    sent = False
    try:
        pending, similarities, query_vector, first = list(hits), {}, None, True
        while pending:
            if conn is not None and uid is not None:
                current = ai_visibility.hidden(conn, uid)
                pending = [hit for hit in pending if not _hit_hidden(hit, current)]
            if not pending:
                break
            if cfg.provider == "bailian":
                size = 10 - (1 if first else 0)
                batch = pending[:size]
            else:
                batch = pending if first else []
            pending = pending[len(batch):]
            inputs = ([query] if first else []) + [hit["snippet"] for hit in batch]
            response = httpx.post(
                cfg.base + "/embeddings", headers={"Authorization": f"Bearer {cfg.key}"},
                json={"model": cfg.embedding, "input": inputs}, timeout=5)
            sent = True
            if reservation is not None:
                reservation["external_sent"] = True
            response.raise_for_status()
            items = sorted(response.json()["data"], key=lambda item: item["index"])
            if [item["index"] for item in items] != list(range(len(inputs))):
                raise ValueError("incomplete batch")
            vectors = []
            for item in items:
                vector = item["embedding"]
                norm = math.hypot(*vector)
                if not norm or not math.isfinite(norm):
                    raise ValueError("invalid embedding")
                vectors.append([v / norm for v in vector])
            if first:
                query_vector, snippet_vectors = vectors[0], vectors[1:]
            else:
                snippet_vectors = vectors
            for hit, vector in zip(batch, snippet_vectors):
                similarities[id(hit)] = math.sumprod(query_vector, vector)
            first = False
        return similarities
    except (httpx.HTTPError, KeyError, TypeError, ValueError, OverflowError) as exc:
        raise adapters.AdapterError("embeddings_upstream_failed",
                                    unsent=not sent and adapters.unsent_failure(exc)) from exc


def _rerank(query, hits, uid=None, conn=None, reservation=None):
    """Equal-weight reciprocal rank fusion, rescaled to a maximum of 1.

    `hits` must already exclude AI-hidden material: locked snippets never leave the device.
    """
    snippets = [h["snippet"] for h in hits]
    if uid is not None:
        target = outbound.target_for("rerank")
        sent = outbound.build_outbound(purpose="rerank", target=target, texts=[query, *snippets],
                                       version="live_index")
        outbound.record(uid, sent, "sent" if target != "local" else "local")
    from .bailian_ai import settings
    if not settings().embedding:
        raw = adapters.embedding_similarities(query, snippets)
        similarities = {id(hit): score for hit, score in zip(hits, raw)} if raw else {}
    else:
        similarities = _batch_embedding_similarities(query, hits, uid, conn, reservation)
    if similarities:
        k, positions = 60, {id(hit): i for i, hit in enumerate(hits)}
        kept = [hit for hit in hits if id(hit) in similarities]
        order = sorted(kept, key=lambda hit: (-similarities[id(hit)], positions[id(hit)]))
        for rank, hit in enumerate(order, 1):
            i = positions[id(hit)]
            rrf = 1 / (k + i + 1) + 1 / (k + rank)
            hit["score"] = round((k + 1) * rrf / 2, 6)
    hits.sort(key=lambda h: (-h["score"], h["node_id"]))

def search(conn, user_id: str, query: str, limit: int, scope=None, *,
           answer: Literal["model", "local"] | None = None, authority=None, ai=False,
           materials: dict | None = None, reservation: dict | None = None) -> list[dict]:
    query = query.strip()
    if len(query) != 1 and not any(c.isalnum() for c in query):
        return []
    single = bool(re.fullmatch(rf"[\W_]*[{_HAN}][\W_]*", query))
    terms = {term for term, _ in _terms(query, single)}
    if not terms:
        return []
    # Keep only query postings, but compute document frequencies and lengths per tenant.
    candidates, df = [], Counter()
    stem = lru_cache(512)(_stem)  # Reuse frequent word forms only within this tenant's query.
    total = count = 0
    hidden = ai_visibility.hidden(conn, user_id)
    for row, channel, text in _documents(conn, user_id, scope, hidden if ai else (set(), set())):
        if scope and scope not in ("all", channel):
            continue
        freq, offsets, length = Counter(), {}, 0
        for term, pos in _terms(text, single, stem):
            length += 1
            if term in terms:
                freq[term] += 1
                offsets.setdefault(term, pos)
        total += length
        count += 1
        if freq:
            df.update(freq.keys())
            candidates.append((row, channel, text, length, freq, offsets))
    idf = {t: math.log((count + 1) / (n + .5)) for t, n in df.items()}
    phrase, scale = courses.normalize_key(query), sum(idf.values())
    best = {}
    for row, channel, text, length, freq, offsets in candidates:
        # BM25+ (k1=1.2, b=.75, delta=.5), with a per-term concept boost.
        k = 1.2 * (.25 + .75 * length * count / total)
        title = {t for t, _ in _terms(row["concept_key"], single)}
        weights = {t: idf[t] * (.5 + 2.2 * tf / (tf + k)) * (1.6 if t in title else 1)
                   for t, tf in freq.items()}
        exact = phrase in courses.normalize_key(text)
        raw = sum(weights.values()) * (2.5 if exact else 1)
        score = round(raw / (scale + raw), 6)
        group = "node" if channel == "source" else channel
        node_id = (group, row["id"]) if scope else row["id"]
        if node_id not in best or score >= best[node_id]["score"]:  # node wins ties
            match = re.search(re.escape(query), text, re.I) if exact else None
            center = match.start() + len(query) // 2 if match else offsets[max(weights, key=weights.get)]
            start = max(0, min(center - 48, len(text) - 96))
            hit = {"node_id": node_id, "channel": channel, "score": score,
                   "snippet": text[start:start + 96].strip(),
                   "_hidden": (row["id"] in hidden[0] if channel == "document"
                               else row["source_id"] in hidden[1])}
            if scope:
                pos = match.start() if match else center
                hit["target"] = _target(row, channel, pos)
                if answer:
                    hit["title"] = row["source_title"] if channel == "source" else row["concept_key"]
                    hit["citation_target"] = _citation_target(row, channel, text, pos, hit["target"])
            else:
                hit.update(source_id=row["source_id"], start_sec=row["start_sec"])
            best[node_id] = hit
            if materials is not None:  # the original row and text behind this hit, for evidence windows
                materials[id(hit)] = (dict(row), channel, text)
    hits = sorted(best.values(), key=lambda h: (-h["score"], h["node_id"]))[:max(20, limit)]
    if hits and answer == "model":
        # One admission per answer, before optional remote reranking and outside all network I/O.
        # The caller keeps this request's own billing day so concurrent refunds stay isolated.
        if reservation is not None:
            reservation["billing_day"] = ai_access.reserve_cloud(conn, user_id, authority)
        else:
            ai_access.reserve_cloud(conn, user_id, authority)
    if answer != "local" and (not scope or entitlements.benefits(
            entitlements.account(conn, user_id), db.now())["features"]["deep_model"]):
        visible = [h for h in hits if not h["_hidden"]]
        if visible:  # locked hits stay locally readable but never enter remote reranking
            _rerank(query, visible, user_id, conn, reservation)
            hits.sort(key=lambda h: (-h["score"], h["node_id"]))
    for hit in hits:
        hit.pop("_hidden", None)
        if scope:
            del hit["node_id"]
    return hits[:limit]


def search_context(conn, uid: str, query: str, scope: SearchScope, configured: bool, authority=None,
                   budget=evidence_window.DEFAULT_BUDGET, reservation: dict | None = None):
    """Keep original hits and trusted navigation data separate from generated text.

    AI context treats locked documents and their derivatives as nonexistent. Each citation also
    carries `passage` and `segments` (original coordinates) for the model, under one budget."""
    materials = {}
    hits = search(conn, uid, query, 8, scope, answer="model" if configured else "local",
                  authority=authority, ai=True, materials=materials, reservation=reservation)
    rows = [materials[id(hit)] for hit in hits]
    citations = [dict(index=i, title=hit.pop("title"), channel=hit["channel"],
                      snippet=hit["snippet"], target=hit.pop("citation_target")) for i, hit in enumerate(hits, 1)]
    coverage = evidence_window.window(citations, rows, budget=budget, query=query,
                                      page_totals=_page_totals(conn, uid, rows))
    return hits, citations, coverage


def _page_totals(conn, uid, rows):
    """Every page of each cited paged source, so uncovered pages can be reported, not implied."""
    wanted = {row["source_id"] for row, channel, _ in rows
              if channel in ("source", "node") and (row.get("locator") or {}).get("page")}
    if not wanted:
        return {}
    totals = {}
    for source in conn.execute(f"SELECT id,atoms_json FROM sources WHERE id IN ({','.join('?' * len(wanted))})",
                               tuple(wanted)):
        try:
            atoms = json.loads(source["atoms_json"])
        except (ValueError, TypeError):
            atoms = []
        pages = set()
        for atom in atoms if isinstance(atoms, list) else ():
            if not isinstance(atom, dict):
                continue
            page = atom.get("page")
            locator = atom.get("locator")
            if type(page) is not int and isinstance(locator, dict):
                page = locator.get("page")
            if type(page) is int and page >= 1:
                pages.add(page)
        totals[source["id"]] = pages
    return totals


@router.get("/v3/search")
def library_search(q: str = Query(min_length=1), scope: SearchScope = "all",
                   limit: int = Query(50, ge=1, le=100), ctx=Depends(db.session_ctx)):
    if not q.strip():
        raise HTTPException(422, "q_required")
    return {"hits": search(ctx[0], ctx[1]["id"], q, limit, scope)}


@router.get("/graph")
def graph(ctx=Depends(db.session_ctx)) -> dict:
    conn, user = ctx
    uid = user["id"]
    moment = db.now()
    rows = conn.execute(
        "SELECT * FROM nodes WHERE user_id=? ORDER BY source_id, ordinal, id", (uid,)
    ).fetchall()
    edge_rows = conn.execute(
        "SELECT to_id, prereq_key FROM edges WHERE user_id=? ORDER BY to_id, prereq_key", (uid,)
    ).fetchall()
    views = [dict(notes.node_view(row, moment), review_enabled=bool(row["review_enabled"])) for row in rows]
    candidates = courses.best_by_concept(views)
    edges = []
    for edge in edge_rows:
        match = candidates.get(edge["prereq_key"])
        edges.append({"from_id": match["node_id"] if match else None,
                      "to_id": edge["to_id"], "prereq_key": edge["prereq_key"]})
    return {"nodes": views, "edges": edges}


@router.get("/search")
def search_route(
    q: str = Query(..., min_length=1),
    limit: int = Query(20, ge=1, le=100),
    ctx=Depends(db.session_ctx),
) -> dict:
    conn, user = ctx
    if not q.strip():
        raise HTTPException(status_code=422, detail="q_required")
    return {"hits": search(conn, user["id"], q, limit)}
