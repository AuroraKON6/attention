"""Agent sidecar routes: grants, uploads, streaming ask, Anthropic relay and file reads."""

from __future__ import annotations

import json
import os
import re
from urllib.parse import urlsplit

from fastapi import APIRouter, HTTPException, Request
from fastapi.responses import JSONResponse

from . import (
    agent_auth,
    ai_access,
    agent_files,
    agent_runtime,
    agent_upstream,
    anthropic_codec,
    citations as citations_module,
    entitlements,
    evidence_window,
    explore,
    outbound,
    studio,
)
from .tokens import verify_scoped

router = APIRouter(prefix="/v3/agent")
PER_USER, GLOBAL = agent_runtime.PER_USER, agent_runtime.GLOBAL
_UID = re.compile(r"^[A-Za-z0-9_][A-Za-z0-9_.@:-]{0,127}$")
_SCOPES = {"all", "source", "node", "document", "annotation"}
_ASK_KEYS = {"question", "source", "upload_ids", "grant_ids", "web_search", "model", "scope", "effort",
             "context_hash"}
_MAX_BODY = 2 << 20
_SSE_HEADERS = {"Cache-Control": "private, no-store", "X-Accel-Buffering": "no"}


def _service_unconfigured():
    return JSONResponse({"detail": "agent_unavailable"}, 503)


def _require_user(request: Request) -> str:
    uid = request.headers.get("x-user-id", "")
    if not _UID.fullmatch(uid):
        raise HTTPException(401, "unauthorized")
    token = agent_auth.bearer_token(request)
    secret = agent_auth.run_secret()
    if token and secret:
        claims = verify_scoped(token, secret, None)
        if claims and claims.get("scope") in (agent_auth.RUN_SCOPE, agent_auth.CONTROL_SCOPE):
            raise HTTPException(403, "invalid_token_scope")
    return uid


async def _read_body(request: Request, limit: int) -> bytes:
    length = request.headers.get("content-length", "0")
    if not re.fullmatch(r"[0-9]+", length or ""):
        raise HTTPException(400, "invalid_length")
    if len(length) > 12 or int(length) > limit:
        raise HTTPException(413, "body_too_large")
    buf = bytearray()
    async for chunk in request.stream():
        if len(buf) + len(chunk) > limit:
            raise HTTPException(413, "body_too_large")
        buf.extend(chunk)
    return bytes(buf)


async def _json_body(request: Request, limit: int):
    raw = await _read_body(request, limit)
    try:
        return json.loads(raw)
    except (ValueError, RecursionError):
        raise HTTPException(422, "invalid_request") from None


def _error_response(status: int, detail: str) -> JSONResponse:
    return JSONResponse(anthropic_codec.error_body(status, detail), status_code=status,
                        headers={"Cache-Control": "private, no-store", "X-Accel-Buffering": "no"})


def _origin(request: Request) -> str:
    parts = urlsplit(str(request.base_url))
    if parts.scheme not in ("http", "https") or not parts.netloc or parts.username or parts.password:
        raise HTTPException(422, "invalid_origin")
    return f"{parts.scheme}://{parts.netloc}"


def _control_uid(request: Request) -> str | None:
    token = agent_auth.bearer_token(request)
    return agent_auth.verify_control(token) if token else None


@router.post("/grants")
async def create_grant(request: Request):
    uid = _control_uid(request)
    if not uid:
        return JSONResponse({"detail": "unauthorized"}, 401, headers={"WWW-Authenticate": "Bearer"})
    body = await _json_body(request, 16 << 10)
    if not isinstance(body, dict) or set(body) != {"path"}:
        raise HTTPException(422, "invalid_request")
    data = agent_files.register_grant(uid, body.get("path"))
    return JSONResponse(data, headers={"Cache-Control": "private, no-store"})


@router.post("/grants/revoke")
async def revoke_grants(request: Request):
    uid = _control_uid(request)
    if not uid:
        return JSONResponse({"detail": "unauthorized"}, 401, headers={"WWW-Authenticate": "Bearer"})
    await agent_runtime.cancel_user_runs(uid)
    return JSONResponse({"revoked": agent_files.revoke_grants(uid)}, headers={"Cache-Control": "private, no-store"})


@router.post("/uploads")
async def upload(request: Request):
    uid = _require_user(request)
    length = request.headers.get("content-length", "0")
    if not re.fullmatch(r"[0-9]+", length or "") or int(length) > agent_files.MAX_UPLOAD + (1 << 20):
        raise HTTPException(413, "upload_too_large")
    async with request.form() as form:
        file = form.get("file")
        if file is None or not hasattr(file, "read") or not isinstance(getattr(file, "filename", None), str):
            raise HTTPException(422, "invalid_upload")
        data = await file.read(agent_files.MAX_UPLOAD + 1)
        if len(data) > agent_files.MAX_UPLOAD:
            raise HTTPException(413, "upload_too_large")
        result = agent_files.save_upload(uid, file.filename, data)
    return JSONResponse(result, headers={"Cache-Control": "private, no-store"})


def _parse_ask(body) -> dict:
    if not isinstance(body, dict) or not set(body) <= _ASK_KEYS:
        raise HTTPException(422, "invalid_request")
    question = body.get("question")
    if not isinstance(question, str) or not question.strip() or len(question) > 4000 or "\x00" in question:
        raise HTTPException(422, "invalid_question")
    source = body.get("source", "library")
    if source not in ("library", "upload", "folder"):
        raise HTTPException(422, "invalid_source")
    upload_ids = body.get("upload_ids", [])
    grant_ids = body.get("grant_ids", [])
    if not isinstance(upload_ids, list) or not isinstance(grant_ids, list):
        raise HTTPException(422, "invalid_request")
    if source == "library" and (upload_ids or grant_ids):
        raise HTTPException(422, "invalid_source")
    if source == "upload" and (not upload_ids or grant_ids):
        raise HTTPException(422, "invalid_source")
    if source == "folder" and (not grant_ids or upload_ids):
        raise HTTPException(422, "invalid_source")
    web_search = body.get("web_search", False)
    if type(web_search) is not bool:
        raise HTTPException(422, "invalid_web_search")
    model = body.get("model")
    if model is not None and (not isinstance(model, str) or not model or len(model) > 128):
        raise HTTPException(422, "invalid_model")
    scope = body.get("scope", "all")
    if scope not in _SCOPES:
        raise HTTPException(422, "invalid_scope")
    effort = body.get("effort", 1)
    if type(effort) is not int or not 0 <= effort <= 3:
        raise HTTPException(422, "invalid_effort")
    context_hash = body.get("context_hash")
    if context_hash is not None and (not isinstance(context_hash, str) or not re.fullmatch(r"[0-9a-f]{64}", context_hash)):
        raise HTTPException(422, "invalid_context_hash")
    return {"question": question.strip(), "source": source, "upload_ids": upload_ids,
            "grant_ids": grant_ids, "web_search": web_search, "model": model,
            "scope": scope, "effort": effort, "context_hash": context_hash}


def roots_for(uid: str, source: str, upload_ids, grant_ids) -> tuple[list[dict], list[str]]:
    roots, cleanup = [], []
    if source == "upload":
        uploads = agent_files.resolve_uploads(uid, upload_ids)
        for index, item in enumerate(uploads, 1):
            roots.append({"id": f"upload{index}", "label": item["name"], "path": item["dir"]})
            cleanup.append(item["id"])
    elif source == "folder":
        grants = agent_files.resolve_grants(uid, grant_ids)
        for index, item in enumerate(grants, 1):
            roots.append({"id": f"folder{index}", "label": item["label"], "path": str(item["root"])})
    return roots, cleanup


def library_citations(uid: str, question: str, scope: str) -> tuple[list[dict], list[dict]]:
    conn = agent_auth.fresh_user_conn(uid)
    try:
        hits, citations, _ = explore.search_context(conn, uid, question, scope, configured=False)
    finally:
        conn.close()
    safe_hits = []
    for hit in hits:
        if isinstance(hit, dict):
            safe_hits.append({k: v for k, v in hit.items() if k in (
                "channel", "score", "snippet", "target", "source_id", "start_sec", "title")})
    return safe_hits, citations


def build_prompt(question: str, source: str, roots: list[dict], citations: list[dict], web_search: bool) -> str:
    lines = ["你是 Attention 的全库 AI 学习助手。请用中文直接回答问题，引用编号用 [1]、[2] 标注。"]
    if citations:
        lines.append("以下是从用户笔记库检索到的带编号证据，只能引用这些编号：")
        for item in citations:
            lines.append(f"[{item['index']}] {item['title']}：{item['snippet']}")
    if roots:
        lines.append("你可以使用 Read / Glob / Grep 工具查看本次授权的资料目录。"
                     "路径必须使用“根标识/相对路径”，禁止绝对路径：")
        for root in roots:
            lines.append(f"- {root['id']}（{root['label']}）")
        lines.append("回答时注明所引用的文件名称或相对路径。")
    if web_search:
        lines.append("本次已开启联网搜索；涉及最新信息时可结合联网结果作答。")
    lines.append("用户问题：" + question)
    return "\n".join(lines)[:14000]


def prepare_run(uid: str, *, question: str, source: str, upload_ids, grant_ids,
                web_search: bool, citations: list[dict], model: str = "attention-agent",
                context_hash: str | None = None):
    roots, cleanup = roots_for(uid, source, upload_ids, grant_ids)
    prompt = build_prompt(question, source, roots, citations, web_search)
    sent = outbound.build_outbound(purpose="agent", target="bailian/" + str(model), texts=[prompt],
                                   version="live_index")
    outbound.check(context_hash, sent)
    run = agent_runtime.create_run(uid, roots=roots, upload_ids=cleanup, web_search=web_search, model=model)
    outbound.record(uid, sent)
    return run, {"prompt": prompt}


def citation_target(run_id, active_run_id, index, citations, *, active=True):
    """Jump target for a streamed `[n]`; None for stale runs, bad indices or cancelled streams."""
    return citations_module.target(run_id, active_run_id, index, citations, active=active)


def _merge_citation(citations: list[dict], raw: dict) -> bool:
    if raw.get("kind") == "file":
        locator = raw.get("locator") or {}
        for item in citations:
            if item.get("kind") == "file" and item.get("locator") == locator:
                return False
    elif raw.get("kind") == "web":
        for item in citations:
            if item.get("kind") == "web" and item.get("url") == raw.get("url"):
                return False
    item = {**raw, "index": len(citations) + 1}
    citations.append(item)
    return True


async def resolve_run_model(run, origin: str, token: str, requested: str | None) -> str:
    resolved = await agent_upstream.resolve_model(origin, token, requested, cancel_event=run.cancel_event)
    run.model = resolved
    run.model_resolved = True
    return resolved


@router.post("/ask/stream")
async def ask_stream(request: Request):
    uid = _require_user(request)
    if ai_access.request_rejected(uid) or ai_access.is_rejected(uid):
        return JSONResponse({"detail": "unauthorized"}, 401)
    body = _parse_ask(await _json_body(request, 64 << 10))
    try:
        up_origin, up_token = agent_auth.upstream_config()
    except HTTPException as exc:
        return JSONResponse({"detail": exc.detail}, exc.status_code)
    sidecar = _origin(request)
    hits, citations = ([], [])
    if body["source"] == "library":
        hits, citations = library_citations(uid, body["question"], body["scope"])
    try:
        run, payload = prepare_run(uid, question=body["question"], source=body["source"],
                                   upload_ids=body["upload_ids"], grant_ids=body["grant_ids"],
                                   web_search=body["web_search"], citations=citations,
                                   model=body["model"] or "attention-agent",
                                   context_hash=body.get("context_hash"))
    except agent_runtime.AgentLimitError as exc:
        return JSONResponse(exc.body(), 429, {"Retry-After": "1"})
    except HTTPException as exc:
        return JSONResponse({"detail": exc.detail}, exc.status_code)
    handed_off = False
    try:
        try:
            display_model = await resolve_run_model(run, up_origin, up_token, body["model"])
            if not run.active:
                raise HTTPException(409, "interrupted")
        except HTTPException as exc:
            return JSONResponse({"detail": exc.detail}, exc.status_code)

        async def events():
            cites = list(citations)
            chunks, result, failure = [], None, None
            yield studio._event("meta", {"mode": "model", "model": display_model, "citations": cites})
            async for kind, data in agent_runtime.stream_run(run, sidecar, payload):
                if kind == "status":
                    yield studio._event("status", {"text": data["text"]})
                elif kind == "delta":
                    chunks.append(data["text"])
                    yield studio._event("delta", {"text": data["text"]})
                elif kind == "citation":
                    _merge_citation(cites, data)
                elif kind == "result":
                    result = data
                    break
                elif kind == "error":
                    failure = data
                    break
            if result is None:
                err = failure or {"detail": "interrupted"}
                yield studio._event("error", {"detail": err.get("detail", "interrupted"),
                                              **({"status": err["status"]} if err.get("status") else {})})
                return
            answer = result["answer"] or "".join(chunks)
            # Only a complete [n] backed by this run's live citation set is a valid jump target (V14-20).
            segments = [part for citation in cites for part in citation.get("segments", ())
                        if isinstance(part, dict)]
            yield studio._event("done", {"answer": answer, "mode": "model", "provider": "bailian",
                                         "model": display_model, "citations": cites, "hits": hits,
                                         "run_id": run.run_id,
                                         "support": evidence_window.support(answer, segments),
                                         "citation_check": citations_module.validate(answer, cites)})

        response = studio._ChatStream(agent_runtime.RunStream(run, events()), media_type="text/event-stream",
                                      headers={**_SSE_HEADERS, "X-Accel-Buffering": "no"})
        handed_off = True
        return response
    finally:
        if not handed_off:
            await agent_runtime.discard_run(run)


@router.post("/runs/{run_id}/cancel")
async def cancel(request: Request, run_id: str):
    uid = _require_user(request)
    if not re.fullmatch(r"[0-9a-f-]{36}", run_id):
        raise HTTPException(404, "run_not_found")
    ok = await agent_runtime.cancel_run(run_id, uid=uid)
    if not ok:
        raise HTTPException(404, "run_not_found")
    return JSONResponse({"ok": True})


@router.post("/runs/{run_id}/files/read")
async def files_read(request: Request, run_id: str):
    token = agent_auth.bearer_token(request)
    run = agent_runtime.get_run(run_id)
    if not token or run is None or not agent_auth.verify_run_token(token, run):
        return JSONResponse({"detail": "unauthorized"}, 401, headers={"WWW-Authenticate": "Bearer"})
    body = await _json_body(request, 16 << 10)
    if not isinstance(body, dict) or set(body) != {"root", "path"}:
        raise HTTPException(422, "invalid_request")
    root_id, rel = body.get("root"), body.get("path")
    root = next((item for item in run.roots if item["id"] == root_id), None)
    if root is None or not isinstance(rel, str):
        raise HTTPException(422, "invalid_root")
    try:
        root_path = agent_files.canonical_root(root["path"])
        result = agent_files.extract_in_root(root_path, rel)
    except HTTPException as exc:
        return JSONResponse({"detail": exc.detail}, exc.status_code)
    return JSONResponse(result, headers={"Cache-Control": "private, no-store"})


@router.post("/runs/{run_id}/anthropic/v1/messages")
async def anthropic_messages(request: Request, run_id: str, beta: str | None = None):
    token = agent_auth.bearer_token(request)
    run = agent_runtime.get_run(run_id)
    if not token or run is None or not agent_auth.verify_run_token(token, run):
        return _error_response(401, "unauthorized")
    try:
        up_origin, up_token = agent_auth.upstream_config()
    except HTTPException as exc:
        return _error_response(exc.status_code, exc.detail)
    try:
        raw = await _read_body(request, _MAX_BODY)
        body = json.loads(raw)
    except HTTPException as exc:
        return _error_response(exc.status_code, exc.detail)
    except ValueError:
        return _error_response(422, "invalid_request")
    denied, unlimited, live_user = await agent_auth.live_gate(up_origin, up_token, run.uid)
    if denied:
        detail = {401: "unauthorized", 402: "membership_required", 429: "ai_quota"}.get(denied, "upstream_failed")
        return _error_response(denied, detail)
    try:
        model = run.model if run.model_resolved else await resolve_run_model(run, up_origin, up_token, run.model)
    except HTTPException as exc:
        return _error_response(exc.status_code, exc.detail)
    if not run.active:
        return _error_response(409, "interrupted")
    try:
        openai_body = anthropic_codec.convert_request(body, model=model, web_search=run.web_search)
    except anthropic_codec.CodecError as exc:
        return _error_response(exc.status, exc.detail)
    conn = agent_auth.fresh_user_conn(run.uid)
    try:
        denied, billing_day = agent_auth.reserve_for(conn, run.uid, unlimited, live_user)
    finally:
        conn.close()
    if denied:
        detail = {401: "unauthorized", 402: "membership_required", 429: "ai_quota"}.get(denied, "upstream_failed")
        return _error_response(denied, detail)
    if not run.active:
        if not unlimited:
            conn = agent_auth.fresh_user_conn(run.uid)
            try:
                entitlements.refund_model(conn, run.uid, billing_day)
            finally:
                conn.close()
        return _error_response(409, "interrupted")
    secrets = [up_token, run.token, agent_auth.run_secret(), agent_auth.control_secret(),
               os.getenv("ATTENTION_RELAY_TOKEN", "")]
    if not openai_body.get("stream"):
        try:
            data = await agent_upstream.post_chat(openai_body, up_origin, up_token, cancel_event=run.cancel_event)
            message = anthropic_codec.build_message(data, model, secrets)
        except agent_upstream.UpstreamError as exc:
            return _error_response(exc.status, exc.detail)
        except anthropic_codec.CodecError as exc:
            return _error_response(exc.status, exc.detail)
        return JSONResponse(message, headers={"Cache-Control": "private, no-store"})
    manager = agent_upstream.stream_chat(openai_body, up_origin, up_token, cancel_event=run.cancel_event)
    try:
        view = await manager.__aenter__()
    except agent_upstream.UpstreamError as exc:
        return _error_response(exc.status, exc.detail)

    async def stream_body():
        try:
            async for chunk in anthropic_codec.stream_anthropic(view.aiter_chunks(), model=model, secrets=secrets):
                yield chunk
        finally:
            try:
                await manager.__aexit__(None, None, None)
            except Exception:
                pass
            agent_runtime.cleanup_if_unspawned(run)

    return studio._ChatStream(stream_body(), media_type="text/event-stream",
                              headers={**_SSE_HEADERS, "X-Accel-Buffering": "no"})
