"""Tenant-owned visual learning topics in the existing sources ledger."""
import asyncio
from contextlib import aclosing, contextmanager
from hashlib import sha256
import json
import re
from typing import Annotated, Literal

from fastapi import APIRouter, Depends, HTTPException, Request, Response
from fastapi.responses import JSONResponse
from pydantic import BaseModel, Field, model_validator
from starlette.concurrency import run_in_threadpool

from . import adapters, agent as agent_module, agent_auth, agent_runtime, ai_access, ai_visibility, bailian_ai, db, explore, outbound, studio, usage
from . import vibe_prompts, vibe_suggestions, vibe_svg

router = APIRouter(prefix="/v3/vibe")
router.include_router(vibe_suggestions.router)
TOPICS = "/topics"
TOPIC = TOPICS + "/{topic_id}"
TAG_COLORS = set("red pink coral orange brown sand lime green mint teal cyan sky indigo violet purple magenta gray slate".split())
MAX_BYTES = 2 * 1024**2
Thread = Annotated[str, Field(pattern=r"^[A-Za-z0-9_-]{0,64}$")]
_OWNER = "owner_id=? AND kind='vibe_topic' AND origin='vibe'"


class Strict(BaseModel, extra="forbid", strict=True):
    pass


class Question(Strict):
    question: str = Field(min_length=1, max_length=4000, pattern=r"\S")

    @model_validator(mode="after")
    def valid_question(self):
        if "\0" in self.question:
            raise ValueError("invalid_question")
        return self


class Mark(Strict):
    start: int = Field(ge=0)
    end: int
    text: str = Field(min_length=1, max_length=600, pattern=r"^[^\x00]+$")

    @model_validator(mode="after")
    def ordered(self):
        if self.end <= self.start:
            raise ValueError("invalid_range")
        return self


class Retell(Strict):
    qa: str


class Anchor(Mark):
    qa: str


class Ask(Question):
    thread: Thread = ""
    anchor: Anchor | None = None
    retell: Retell | None = None
    card: bool = False
    model: str | None = None
    scope: explore.SearchScope = "all"
    effort: int = Field(default=1, ge=0, le=3)
    source: Literal["library", "upload", "folder"] = "library"
    upload_ids: list[str] = Field(default_factory=list, max_length=8)
    grant_ids: list[str] = Field(default_factory=list, max_length=8)
    web_search: bool = False


class Keep(Strict):
    index: int
    kept: bool


class Patch(Strict):
    marks: list[Mark] = Field(default_factory=list, max_length=100)
    qmarks: list[Mark] = Field(default_factory=list, max_length=50)
    color: str | None = None
    keep_block: Keep | None = None


class Page(Strict):
    thread: Thread = ""
    mode: Literal["open_or_create", "copy"] = "open_or_create"


def _encode(value):
    return json.dumps(value, ensure_ascii=False, separators=(",", ":"), allow_nan=False)


def _load(conn, uid, topic_id):
    if "\0" not in topic_id:
        row = conn.execute(f"SELECT atoms_json FROM sources WHERE {_OWNER} AND id=?", (uid, topic_id)).fetchone()
        if row:
            body = json.loads(row["atoms_json"])[0]["body"]
            return json.loads(body), usage.size(body)
    raise HTTPException(404, "topic_not_found")


def _store(conn, uid, topic, previous=None):
    body = _encode(topic)
    size = usage.size(body)
    if size > MAX_BYTES:
        raise HTTPException(422, "topic_limit")
    usage.adjust(conn, uid, size - (previous or 0))
    atoms = _encode([dict(ordinal=-1, body=body)])
    fields = (topic["title"], atoms, sha256(body.encode()).hexdigest(), uid, topic["id"])
    if previous is None:
        conn.execute("INSERT INTO sources(title,atoms_json,snapshot_hash,owner_id,id,kind,origin,blob_key,blob_bytes)"
                     " VALUES(?,?,?,?,?,'vibe_topic','vibe',NULL,0)", fields)
    else:
        conn.execute(f"UPDATE sources SET title=?,atoms_json=?,snapshot_hash=? WHERE {_OWNER} AND id=?", fields)


@contextmanager
def _edit(ctx, topic_id):
    conn, uid = ctx[0], ctx[1]["id"]
    with db.tx(conn, uid):
        topic, previous = _load(conn, uid, topic_id)
        yield topic
        topic["updated_at"] = db.fmt(db.now())
        _store(conn, uid, topic, previous)


def _recalls(qas):
    return {q["thread"] for q in qas if q["retell"]}


def _topic_allowed(conn, uid, topic):
    """An old topic that once cited a now-locked object must not resend that history."""
    doc_ids, source_ids, node_ids, annotation_ids = set(), set(), set(), set()
    for qa in topic.get("qas", []):
        if not isinstance(qa, dict):
            continue
        for citation in qa.get("citations") or []:
            target = citation.get("target") if isinstance(citation, dict) else None
            if not isinstance(target, dict):
                continue
            for key, bucket in (("doc_id", doc_ids), ("source_id", source_ids),
                                ("node_id", node_ids), ("annotation_id", annotation_ids)):
                if isinstance(target.get(key), str) and target[key]:
                    bucket.add(target[key])
    if annotation_ids:
        marks = ",".join("?" * len(annotation_ids))
        for row in conn.execute("SELECT n.id,n.source_id FROM annotations a JOIN nodes n ON n.id=a.node_id"
                                f" AND n.user_id=a.user_id WHERE a.user_id=? AND a.id IN ({marks})",
                                (uid, *annotation_ids)).fetchall():
            source_ids.add(row["source_id"])
            node_ids.add(row["id"])
    ai_visibility.assert_ai_allowed(conn, uid, doc_ids=doc_ids, source_ids=source_ids, node_ids=node_ids)


@router.get(TOPICS)
def listing(ctx=Depends(db.session_ctx)):
    rows = ctx[0].execute(f"SELECT atoms_json FROM sources WHERE {_OWNER}", (ctx[1]["id"],))
    topics, models = [], []
    for row in rows:
        topic = json.loads(json.loads(row["atoms_json"])[0]["body"])
        qas = topic["qas"]
        recalls = _recalls(qas)
        asked = [q for q in qas if q["thread"] not in recalls]
        topics.append(dict(id=topic["id"], title=topic["title"], scope=topic["scope"], preparing=topic["preparing"],
                           count=len(asked), last=asked[-1]["q"] if asked else "",
                           at=qas[-1]["at"] if qas else topic["created_at"]))
        for qa in qas:
            for i, block in enumerate(qa["blocks"]):
                if block.get("kept") and block.get("kind") == "draw":
                    models.append(dict(topic_id=topic["id"], topic_title=topic["title"], qa_id=qa["id"],
                                       thread=qa["thread"], block_index=i, title=block.get("title") or topic["title"],
                                       alt=block.get("alt", ""), svg=block["svg"], kept_at=block["kept"]))
    topics.sort(key=lambda t: t["at"], reverse=True)
    models.sort(key=lambda m: m["kept_at"], reverse=True)
    return dict(topics=topics, models=models)


@router.post(TOPICS, status_code=201)
def create(data: Question, ctx=Depends(db.session_ctx)):
    conn, uid = ctx[0], ctx[1]["id"]
    if ai_access.request_rejected(uid) or ai_access.is_rejected(uid):
        raise HTTPException(401, "unauthorized")
    now = db.fmt(db.now())
    title = "".join(data.question.strip().splitlines())
    topic = dict(id=db.new_id("vibe_"), title=title[:24] + ("…" if len(title) > 24 else ""), scope="", brief="",
                 starters=[], preparing=True, created_at=now, updated_at=now, qas=[])
    with db.tx(conn, uid):
        _store(conn, uid, topic)
    return dict(topic=topic)


@router.get(TOPIC)
def detail(topic_id: str, ctx=Depends(db.session_ctx)):
    return dict(topic=_load(ctx[0], ctx[1]["id"], topic_id)[0])


@router.delete(TOPIC, status_code=204)
def delete(topic_id: str, ctx=Depends(db.session_ctx)):
    conn, uid = ctx[0], ctx[1]["id"]
    with db.tx(conn, uid):
        _, size = _load(conn, uid, topic_id)
        conn.execute(f"DELETE FROM sources WHERE {_OWNER} AND id=?", (uid, topic_id))
        usage.adjust(conn, uid, -size)
    return Response(status_code=204)


@router.patch(TOPIC + "/qa/{qa_id}")
def patch(topic_id: str, qa_id: str, data: Patch, ctx=Depends(db.session_ctx)):
    with _edit(ctx, topic_id) as topic:
        qa = next((q for q in topic["qas"] if q["id"] == qa_id), None)
        if not qa:
            raise HTTPException(404, "qa_not_found")
        if "color" in data.model_fields_set:
            if data.color and data.color not in TAG_COLORS:
                raise HTTPException(422, "invalid_color")
            qa["color"] = data.color or None
        qa.update(data.model_dump(include={"marks", "qmarks"}, exclude_unset=True))
        if keep := data.keep_block:
            if not 0 <= keep.index < len(qa["blocks"]):
                raise HTTPException(422, "invalid_block")
            block = qa["blocks"][keep.index]
            if block["t"] != "view" or block["kind"] != "draw":
                raise HTTPException(422, "invalid_block")
            if keep.kept:
                block["kept"] = db.fmt(db.now())
            else:
                block.pop("kept", None)
    return dict(qa=qa)


@router.delete(TOPIC + "/threads/{thread_id}")
def remove_page(topic_id: str, thread_id: str, ctx=Depends(db.session_ctx)):
    with _edit(ctx, topic_id) as topic:
        qas = topic["qas"]
        recalls = _recalls(qas)
        if thread_id in recalls or not any(q["thread"] == thread_id for q in qas):
            raise HTTPException(404, "thread_not_found")
        pages = {thread_id}
        while True:
            removed = {q["id"] for q in qas if q["thread"] in pages}
            children = {q["thread"] for q in qas if q["anchor"] and q["anchor"]["qa"] in removed}
            new = children - pages - recalls
            if not new:
                break
            pages.update(new)
        topic["qas"] = [q for q in qas if q["id"] not in removed]
    return dict(deleted_ids=[q["id"] for q in qas if q["id"] in removed])


@router.post(TOPIC + "/save-note", status_code=201)
def save_note(topic_id: str, response: Response, data: Page | None = None, ctx=Depends(db.session_ctx)):
    conn, uid = ctx[0], ctx[1]["id"]
    thread = data.thread if data else ""
    mode = data.mode if data else "open_or_create"
    with db.tx(conn, uid):
        topic, previous = _load(conn, uid, topic_id)
        page = [q for q in topic["qas"] if q["thread"] == thread]
        if not page:
            raise HTTPException(404, "thread_not_found")
        mappings = topic.setdefault("note_saves", {})
        existing = studio._saved_document(conn, uid, mappings.get(thread))
        if existing is not None and mode == "open_or_create":
            response.status_code = 200
            return dict(doc_id=existing["id"], title=existing["title"], already_saved=True, rev=existing["rev"])
        title = studio._note_title(topic["title"])
        markdown = f"# {title}\n\n" + vibe_prompts.markdown(page)
        result = studio._create_note_locked(conn, uid, title, markdown)
        if existing is None:
            mappings[thread] = dict(doc_id=result["doc_id"], title=result["title"])
            topic["updated_at"] = db.fmt(db.now())
            _store(conn, uid, topic, previous)
    return dict(**result, already_saved=False)


def _check_ask(topic, data):
    if len(topic["qas"]) >= 200:
        raise HTTPException(422, "topic_limit")
    ids = {q["id"] for q in topic["qas"]}
    if data.anchor and (not data.thread or data.anchor.qa not in ids):
        raise HTTPException(422, "invalid_anchor")
    if data.retell and (not data.thread or data.retell.qa not in ids):
        raise HTTPException(422, "invalid_retell")


def _safe(text, secrets):
    folded = text.casefold()
    if not text or any(key in folded for key in secrets):
        raise adapters.AdapterError("invalid_answer")
    return text


# A JSON escape or SVG character reference can itself span several deltas.
_ESCAPE = re.compile(r"\\u([0-9a-fA-F]{4})|&#x([0-9a-fA-F]{1,6});|&#([0-9]{1,7});")
_PARTIAL = re.compile(r"(?:\\(?:u[0-9a-fA-F]{0,3})?|&(?:#(?:x[0-9a-fA-F]{0,6}|[0-9]{0,7}))?)\Z")


def _safe_cut(raw, secrets):
    _safe(raw, secrets)
    partial = _PARTIAL.search(raw)
    stop = partial.start() if partial else len(raw)
    if not stop:
        return 0
    spans = []

    def decode(match):
        spans.append(match.span())
        a, b, c = match.groups()
        value = int(c) if c else int(a or b, 16)
        return chr(value) if value <= 0x10FFFF else "\ufffd"

    folded = _safe(_ESCAPE.sub(decode, raw[:stop]), secrets).casefold()
    keep = max((n for key in secrets for n in range(1, min(len(key), len(folded) + 1))
                if folded.endswith(key[:n])), default=0)
    # Translate the withheld suffix back into the original JSONL offsets.
    cut = stop - keep
    for start, end in reversed(spans):
        if end <= cut:
            break
        cut -= end - start - 1
    return max(0, cut)


def _unescape(raw):
    def decode(match):
        a, b, c = match.groups()
        value = int(c) if c else int(a or b, 16)
        return chr(value) if value <= 0x10FFFF else "\ufffd"

    return _ESCAPE.sub(decode, raw)


def _release_tail(tail, secrets):
    """At EOF, withhold a real secret prefix and release a 1-2 character ending."""
    folded = _unescape(tail).casefold()
    _safe(folded, secrets)
    for key in secrets:
        limit = min(len(key), len(folded))
        keep = max((n for n in range(1, limit + 1) if folded.endswith(key[:n])), default=0)
        if keep >= min(3, len(key)):
            raise adapters.AdapterError("invalid_answer")
    return tail


async def _chunks(messages, config, secrets, local):
    if local is not None:
        yield _safe(local, secrets)
        return
    pending = ""
    async with aclosing(adapters.stream_chat_text(messages, config)) as stream:
        async for piece in stream:
            pending += piece
            if cut := _safe_cut(pending, secrets):
                chunk, pending = pending[:cut], pending[cut:]
                yield chunk
    if pending:
        cut = _safe_cut(pending, secrets)
        if cut:
            yield pending[:cut]
        tail = pending[cut:]
        if tail:
            yield _release_tail(tail, secrets)


def _finish(ctx, meta, data, raw, interrupted, secrets):
    blocks, info = vibe_svg.extract_answer(raw)
    if not blocks:
        return None
    # Check decoded strings as well (including XML character references and JSON escapes).
    _safe(_encode([blocks, info]), secrets)
    with _edit(ctx, meta["topic_id"]) as topic:
        _check_ask(topic, data)
        qa = dict(id=db.new_id("qa_"), at=db.fmt(db.now()), q=data.question, thread=data.thread,
                  anchor=data.anchor.model_dump() if data.anchor else None,
                  retell=data.retell.model_dump() if data.retell else None, color=None,
                  model=meta["model"], mode=meta["mode"], blocks=blocks, citations=meta["citations"],
                  interrupted=interrupted, marks=[], qmarks=[])
        topic["qas"].append(qa)
        if topic["preparing"] and not data.thread:
            topic.update(info or {}, preparing=False)
        topic_meta = {k: topic[k] for k in ("title", "scope", "starters", "preparing")}
        result = dict(qa=qa, topic_meta=topic_meta, mode=meta["mode"], model=meta["model"])
        _safe(_encode(result), secrets)
    return result


async def _agent_stream(agent, meta, secrets):
    run, sidecar_origin, payload = agent
    async for kind, data in agent_runtime.stream_run(run, sidecar_origin, payload):
        if kind == "status":
            yield "status", data
        elif kind == "delta":
            yield "delta", data
        elif kind == "citation":
            _safe(_encode(data), secrets)
            if not any(item.get("locator") == data.get("locator") and item.get("url") == data.get("url")
                       for item in meta["citations"]):
                meta["citations"].append({**data, "index": len(meta["citations"]) + 1})
        elif kind == "error":
            status = data.get("status")
            detail = str(data.get("detail") or "upstream_failed")[:120]
            if status == 402:
                raise HTTPException(402, "membership_required")
            if status == 401:
                raise HTTPException(401, "unauthorized")
            raise HTTPException(status or 502, detail)


async def _events(ctx, meta, data, messages, config, secrets, local, agent=None):
    yield studio._event("meta", meta)
    if agent is None:
        yield studio._event("status", dict(text="正在提炼本地资料…" if local else "正在构思图解…"))
    reply, size = [], 0
    interrupted = disconnected = False
    detail = "upstream_failed"
    try:
        if agent is None:
            async def plain():
                async for chunk in _chunks(messages, config, secrets, local):
                    yield "delta", {"text": chunk}
            source = plain()
        else:
            source = _agent_stream(agent, meta, secrets)
        async with aclosing(source) as stream:
            async for kind, payload in stream:
                if kind == "status":
                    yield studio._event("status", dict(text=payload["text"]))
                    continue
                chunk = payload["text"]
                size += usage.size(chunk)
                if size > MAX_BYTES:
                    raise HTTPException(422, "topic_limit")
                reply.append(chunk)
                yield studio._event("delta", dict(text=chunk))
    except (asyncio.CancelledError, GeneratorExit):
        # The upstream socket has already closed. No further ASGI sends on this path.
        disconnected = interrupted = True
    except (adapters.AdapterError, UnicodeError):
        interrupted = True
    except HTTPException as exc:
        interrupted, detail = True, exc.detail

    # Keep the request connection alive until the user's write has committed or rolled back.
    save = asyncio.create_task(run_in_threadpool(_finish, ctx, meta, data, "".join(reply), interrupted, secrets))
    result = None
    try:
        try:
            result = await asyncio.shield(save)
        except asyncio.CancelledError:
            disconnected = True
            await save
    except HTTPException as exc:
        detail = exc.detail
    except adapters.AdapterError:
        pass
    if disconnected:
        return
    if result and not interrupted:
        yield studio._event("done", result)
    else:
        error = dict(detail=detail)
        if result:
            error["qa"] = result["qa"]
        yield studio._event("error", error)


@router.post(TOPIC + "/ask")
async def ask(topic_id: str, data: Ask, request: Request, ctx=Depends(db.session_ctx)):
    conn, uid = ctx[0], ctx[1]["id"]
    if ai_access.request_rejected(uid) or ai_access.is_rejected(uid):
        raise HTTPException(401, "unauthorized")
    topic, _ = _load(conn, uid, topic_id)
    _check_ask(topic, data)
    cfg = bailian_ai.settings()
    agent_mode = (data.source != "library" or data.web_search) and data.model != "local"
    if not agent_mode and data.model not in (None, "local") and data.model not in {m["id"] for m in cfg.chat_models}:
        raise HTTPException(422, "invalid_model")
    if agent_mode:
        up_origin, up_token = agent_auth.upstream_config()
        citations = []
        if data.source == "library":
            _, citations = agent_module.library_citations(uid, data.question, data.scope)
        try:
            run, payload = agent_module.prepare_run(
                uid, question=data.question, source=data.source, upload_ids=data.upload_ids,
                grant_ids=data.grant_ids, web_search=data.web_search, citations=citations,
                model=data.model or "attention-agent")
        except agent_runtime.AgentLimitError as exc:
            return JSONResponse(exc.body(), 429, {"Retry-After": "1"})
        handed_off = False
        try:
            model = await agent_module.resolve_run_model(run, up_origin, up_token, data.model)
            if not run.active:
                raise HTTPException(409, "interrupted")
            meta = dict(topic_id=topic_id, thread=data.thread, mode="model", model=model, citations=citations)
            raw_secrets = (cfg.key, cfg.speech_key, up_token, run.token,
                           agent_auth.run_secret(), agent_auth.control_secret())
            secrets = {s.casefold() for s in raw_secrets if s}
            _safe(_encode(meta), secrets)
            stream = _events(ctx, meta, data, None, None, secrets, None,
                             agent=(run, agent_module._origin(request), payload))
            response = studio._ChatStream(agent_runtime.RunStream(run, stream), media_type="text/event-stream",
                                          headers={"X-Accel-Buffering": "no"})
            handed_off = True
            return response
        finally:
            if not handed_off:
                await agent_runtime.discard_run(run)
    cloud = bool(cfg.key and cfg.chat and data.model != "local")
    model = (data.model or cfg.chat) if cloud else "local"
    secrets = {s.casefold() for s in (cfg.key, cfg.speech_key) if s}
    if cloud:
        _topic_allowed(conn, uid, topic)
    # Local retrieval never books a second call, even when there are library hits.
    _, citations, _ = explore.search_context(conn, uid, data.question, data.scope, configured=False)
    meta = dict(topic_id=topic_id, thread=data.thread, mode="model" if cloud else "local",
                model=model, citations=citations)
    _safe(_encode(meta), secrets)
    messages = local = None
    if cloud:
        messages = vibe_prompts.messages(topic, data, citations)
        outbound.record(uid, outbound.describe(messages, purpose="vibe",
                                               target=outbound.service((cfg.base, cfg.key, model), getattr(cfg, "provider", ""))))
        authority = ai_access.capture_authority(request, uid)
        await asyncio.to_thread(ai_access.reserve_cloud, conn, uid, authority)
    else:
        local = vibe_prompts.local(data.question, citations, data.card)
    stream = _events(ctx, meta, data, messages, (cfg.base, cfg.key, model), secrets, local)
    return studio._ChatStream(stream, media_type="text/event-stream", headers={"X-Accel-Buffering": "no"})
