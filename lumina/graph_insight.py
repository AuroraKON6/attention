"""Server-grounded graph explanations/comparisons, cached in an independent SQLite file."""

from __future__ import annotations

import hashlib
import json
import re
import threading
from collections import defaultdict
from typing import Annotated, Literal

from fastapi import APIRouter, Depends, HTTPException
from fastapi.responses import JSONResponse
from pydantic import BaseModel, Field, model_validator

from . import adapters, ai_visibility, bailian_ai, db, documents, entitlements, graph_cache, library, mindmap, outbound, prompts
from .subtitles import normalize_key

router = APIRouter()
PROMPT_VERSION = "graph-insight-v1"
_DEFAULT_CHAT = adapters.chat_text
_SPACE = re.compile(r"[\s\x00-\x1f\x7f]+")

_EXPLAIN = (
    "你是知识图谱深讲导师。基于 target 的标题、摘要和相连概念，用通俗自然的中文生成笔记原文之外的深度讲解，"
    "不要复述或逐句改写原文摘要。必须包含：1) 一句话直觉核心与一个生活化类比；"
    "2) 它与相连概念的异同点及因果、层级或先后关联；3) 适用边界、常见误解以及何时会失效；"
    "4) 一个简短的迁移例子或自检问题。若提供了学生追问，优先直接回答追问，再补充必要背景。"
    "资料不足时明确说明哪些是推理而非原文事实。不要编造引用、链接、编号或资料中不存在的出处。"
    "总长度约 500 字，使用 Markdown 小标题、列表或短段落。"
)
_COMPARE = (
    "你是知识图谱对比导师。请比较两个 target 的异同，不要复读原文摘要。必须包含："
    "1) 一句话结论；2) 相同点或共同前提；3) 关键差异（可分条或小表格）；"
    "4) 因果、层级或先后关联；5) 各自适用边界、易混场景与一个生活化类比。"
    "若提供了学生追问，优先直接回答追问。不要编造引用、链接、编号或资料中不存在的出处。"
    "总长度约 500 字，使用 Markdown 小标题、列表或短段落。"
)


def _clip(text: str | None, limit: int = 400) -> str:
    return _SPACE.sub(" ", text or "").strip()[:limit].strip()


class InsightRequest(BaseModel, extra="forbid", strict=True):
    view: Literal["note", "library"]
    doc_id: str | None = Field(default=None, min_length=1, max_length=128)
    rev: int | None = Field(default=None, ge=1)
    node_ids: list[Annotated[str, Field(min_length=1, max_length=128)]] = Field(min_length=1, max_length=2)
    model: str | None = Field(default=None, min_length=1, max_length=128, pattern=r"\S")
    question: str | None = Field(default=None, max_length=2000)

    @model_validator(mode="after")
    def validate_targets(self):
        if any("\0" in value for value in self.node_ids) or (self.question and "\0" in self.question):
            raise ValueError("invalid_character")
        if self.view == "note" and not self.doc_id:
            raise ValueError("doc_id_required")
        if len(self.node_ids) == 2 and self.node_ids[0] == self.node_ids[1]:
            raise ValueError("duplicate_node")
        return self


class _Conflict(Exception):
    def __init__(self, rev: int):
        self.rev = rev


class _Flight:
    __slots__ = ("event", "result", "error")

    def __init__(self):
        self.event = threading.Event()
        self.result = None
        self.error = None


_INFLIGHT: dict[tuple[str, str], _Flight] = {}
_INFLIGHT_LOCK = threading.Lock()


def _note_targets(conn, uid, doc_id, rev, node_ids):
    row = conn.execute("SELECT id,title,rev,kind,markdown FROM documents WHERE user_id=? AND id=?",
                       (uid, doc_id)).fetchone()
    if row is None or row["kind"] != "note":
        raise HTTPException(404, "document_not_found")
    if rev is not None and row["rev"] != rev:
        raise _Conflict(row["rev"])
    data = mindmap.build(row["id"], row["title"], row["rev"], row["markdown"] or "")
    by_id = {node["id"]: node for node in data["nodes"]}
    adjacency = defaultdict(list)
    for edge in data["edges"]:
        if edge["source"] in by_id and edge["target"] in by_id:
            adjacency[edge["source"]].append(edge["target"])
            adjacency[edge["target"]].append(edge["source"])
    targets = []
    for nid in node_ids:
        node = by_id.get(nid)
        if node is None:
            raise HTTPException(404, "node_not_found")
        neighbors = []
        for other in adjacency.get(nid, ()):
            if other != nid and other in by_id:
                title = by_id[other]["title"]
                if title not in neighbors:
                    neighbors.append(title)
        targets.append({"id": nid, "title": node["title"], "kind": node["kind"],
                        "summary": node["summary"], "block_id": str(node["block_id"]),
                        "neighbor_titles": sorted(neighbors)})
    citations, seen = [], set()

    def cite(node):
        if len(citations) >= 8:
            return
        block = str(node["block_id"])
        if (row["id"], block) in seen:
            return
        seen.add((row["id"], block))
        citations.append({"doc_id": row["id"], "block_id": block, "label": node["title"]})

    for nid in node_ids:
        cite(by_id[nid])
    for nid in node_ids:
        count = 0
        for other in adjacency.get(nid, ()):
            if other in by_id and count < 4:
                cite(by_id[other])
                count += 1
    snapshot = {"view": "note", "doc_id": row["id"], "rev": row["rev"], "title": row["title"],
                "targets": targets}
    return targets, citations, snapshot, {"title": row["title"]}


def _library_targets(conn, uid, node_ids):
    tree = documents.tree(conn, uid)
    locked_docs = ai_visibility.locked_documents(conn, uid)
    targets, citations, seen = [], [], set()

    def cite(doc_id, block_id, label):
        if len(citations) >= 8:
            return
        key = (doc_id, str(block_id))
        if key in seen:
            return
        seen.add(key)
        citations.append({"doc_id": doc_id, "block_id": str(block_id), "label": label})

    for nid in node_ids:
        row = conn.execute(
            "SELECT id,title,rev,kind,markdown,tags_json,links_json FROM documents WHERE user_id=? AND id=?",
            (uid, nid)).fetchone()
        if row is not None and row["kind"] == "note":
            data = mindmap.build(row["id"], row["title"], row["rev"], row["markdown"] or "")
            root = data["nodes"][0]
            summary = root["summary"] or " ".join(node["title"] for node in data["nodes"][1:7])
            neighbors = []
            for label in json.loads(row["tags_json"] or "[]"):
                if isinstance(label, str) and label not in neighbors:
                    neighbors.append(label)
            for link in json.loads(row["links_json"] or "[]"):
                token = link.get("token") if isinstance(link, dict) else None
                if not isinstance(token, str):
                    continue
                target, _ = tree.resolve(token)
                if target and target != row["id"] and target not in locked_docs:
                    title = tree.rows[target]["title"]
                    if title not in neighbors:
                        neighbors.append(title)
            targets.append({"id": nid, "title": row["title"], "kind": "document",
                            "summary": _clip(summary), "block_id": str(root["block_id"]),
                            "neighbor_titles": sorted(set(neighbors))[:12]})
            cite(row["id"], root["block_id"], row["title"])
            continue
        row = conn.execute(
            "SELECT n.id,n.concept_key,n.body,n.source_id FROM nodes n JOIN sources s ON s.id=n.source_id"
            " WHERE n.user_id=? AND n.id=? AND (s.owner_id IS NULL OR s.owner_id=n.user_id)",
            (uid, nid)).fetchone()
        if row is not None:
            siblings = [item["concept_key"] for item in conn.execute(
                "SELECT concept_key FROM nodes WHERE user_id=? AND source_id=? AND id<>? ORDER BY ordinal LIMIT 8",
                (uid, row["source_id"], row["id"]))]
            targets.append({"id": nid, "title": row["concept_key"], "kind": "concept",
                            "summary": _clip(row["body"]), "block_id": str(row["id"]),
                            "neighbor_titles": sorted({str(s) for s in siblings})})
            cite(row["source_id"], row["id"], row["concept_key"])
            continue
        row = conn.execute("SELECT id,title,kind,atoms_json FROM sources WHERE owner_id=? AND id=?",
                           (uid, nid)).fetchone()
        if row is not None:
            try:
                atoms = json.loads(row["atoms_json"] or "[]")
            except ValueError:
                atoms = []
            # Speaker notes and unverified formulas are not sent as insight material.
            material = {a["ordinal"]: a for a in atoms if isinstance(a, dict) and library.study_material(a)}
            first = next(iter(material.values()), {}).get("body", "")
            concepts = [item["concept_key"] for item in conn.execute(
                "SELECT ordinal,concept_key FROM nodes WHERE user_id=? AND source_id=? ORDER BY ordinal",
                (uid, nid)) if item["ordinal"] in material][:8]
            targets.append({"id": nid, "title": row["title"], "kind": "source",
                            "summary": _clip(first), "block_id": "0",
                            "neighbor_titles": sorted({str(c) for c in concepts})})
            cite(row["id"], "0", row["title"])
            continue
        if nid.startswith("tag:"):
            tag = nid[4:].strip()
            key = normalize_key(tag)
            matches = []
            if key:
                for doc_id, doc_meta in tree.rows.items():
                    if doc_meta["kind"] != "note" or doc_id in locked_docs:
                        continue
                    for label in json.loads(doc_meta["tags_json"] or "[]"):
                        if normalize_key(label) == key:
                            matches.append((doc_id, doc_meta["title"], label))
                            break
            if matches:
                matches.sort(key=lambda item: normalize_key(item[1]))
                titles = [item[1] for item in matches[:12]]
                targets.append({"id": nid, "title": matches[0][2], "kind": "tag",
                                "summary": _clip("包含该标签的笔记：" + "、".join(titles)),
                                "block_id": "0", "neighbor_titles": sorted(set(titles))})
                for doc_id, title, _ in matches[:6]:
                    cite(doc_id, "0", title)
                continue
        raise HTTPException(404, "node_not_found")
    return targets, citations, {"view": "library", "targets": targets}, {}


def cache_key(uid: str, view: str, snapshot: dict, model: str, question: str | None) -> str:
    material = {"user_id": uid, "view": view, "snapshot": snapshot, "model": model or "",
                "question": question or "", "prompt_version": PROMPT_VERSION}
    raw = json.dumps(material, ensure_ascii=False, sort_keys=True, separators=(",", ":"))
    return hashlib.sha256(raw.encode("utf-8")).hexdigest()


def _messages(kind, targets, question, meta):
    public = [{"title": t["title"], "kind": t["kind"], "summary": t["summary"],
               "neighbor_titles": t["neighbor_titles"]} for t in targets]
    data = {"targets": public, "question": question or ""}
    if meta.get("title"):
        data["document"] = meta["title"]
    return prompts._messages(_EXPLAIN if kind == "explain" else _COMPARE, **data)


def _response(key, cached, stored):
    return {"cache_key": key, "cached": cached, "kind": stored.get("kind"),
            "markdown": stored.get("markdown", ""), "citations": stored.get("citations", [])}


def _finish(flight_key, flight, result=None, error=None):
    flight.result, flight.error = result, error
    with _INFLIGHT_LOCK:
        if _INFLIGHT.get(flight_key) is flight:
            del _INFLIGHT[flight_key]
    flight.event.set()


def _raise_shared(error):
    if isinstance(error, HTTPException):
        raise HTTPException(error.status_code, error.detail)
    raise error


@router.post("/v3/graph/insight")
def insight(payload: InsightRequest, ctx=Depends(db.session_ctx)):
    conn, user = ctx
    uid = user["id"]
    kind = "compare" if len(payload.node_ids) == 2 else "explain"
    ordered = sorted(payload.node_ids) if kind == "compare" else list(payload.node_ids)
    # A locked note, or a card derived from one, is absent from this AI context (V14-22).
    selected_docs = [payload.doc_id] if payload.view == "note" else ordered
    ai_visibility.assert_ai_allowed(conn, uid, doc_ids=selected_docs,
                                    source_ids=[] if payload.view == "note" else ordered,
                                    node_ids=[] if payload.view == "note" else ordered,
                                    detail="document_not_found" if payload.view == "note" else "node_not_found")
    try:
        if payload.view == "note":
            targets, citations, snapshot, meta = _note_targets(conn, uid, payload.doc_id, payload.rev, ordered)
        else:
            targets, citations, snapshot, meta = _library_targets(conn, uid, ordered)
    except _Conflict as exc:
        return JSONResponse({"detail": "revision_conflict", "rev": exc.rev}, status_code=409)
    cfg = bailian_ai.settings()
    try:
        llm = adapters.llm_config()
    except Exception:
        llm = None
    # A replaced adapter in tests is a valid model source even without provider env vars.
    configured = bool(cfg.key and cfg.chat) or bool(llm) or adapters.chat_text is not _DEFAULT_CHAT
    available = {m["id"] for m in cfg.chat_models}
    if llm and not available:
        available.add(llm[2])
    if payload.model is not None and available and payload.model not in available:
        raise HTTPException(422, "invalid_model")
    chosen = payload.model or cfg.chat or (llm[2] if llm else "")
    question = (payload.question or "").strip() or None
    key = cache_key(uid, payload.view, snapshot, chosen, question)
    hit = graph_cache.get(uid, key)
    if isinstance(hit, dict) and isinstance(hit.get("markdown"), str):
        return _response(key, True, hit)

    flight_key = (uid, key)
    with _INFLIGHT_LOCK:
        flight = _INFLIGHT.get(flight_key)
        leader = flight is None
        if leader:
            flight = _Flight()
            _INFLIGHT[flight_key] = flight
    if not leader:
        flight.event.wait()
        if flight.error is not None:
            _raise_shared(flight.error)
        return flight.result

    try:
        # A previous leader may have populated the cache between our check and the lock.
        hit = graph_cache.get(uid, key)
        if isinstance(hit, dict) and isinstance(hit.get("markdown"), str):
            response = _response(key, True, hit)
            _finish(flight_key, flight, result=response)
            return response
        if not configured:
            raise HTTPException(503, "model_unconfigured")
        entitlements.reserve_model(conn, uid)
        messages = _messages(kind, targets, question, meta)
        outbound.record(uid, outbound.describe(messages, purpose="graph_insight",
                                               target=outbound.service(llm, getattr(cfg, "provider", "")), version=str(snapshot)))
        try:
            raw = adapters.chat_text(messages, model=payload.model)
        except HTTPException:
            raise
        except Exception:
            raise HTTPException(502, "upstream_failed") from None
        secrets = {s for s in (cfg.key, cfg.speech_key, llm[1] if llm else "") if s}
        if not isinstance(raw, str) or not raw.strip() or any(secret in raw for secret in secrets):
            raise HTTPException(502, "upstream_failed")
        stored = {"kind": kind, "markdown": raw.strip(), "citations": citations}
        graph_cache.put(uid, key, stored)
        response = {"cache_key": key, "cached": False, **stored}
        _finish(flight_key, flight, result=response)
        return response
    except BaseException as exc:
        _finish(flight_key, flight, error=exc)
        raise
