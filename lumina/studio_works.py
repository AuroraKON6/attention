"""Studio v1.2 jobs, works, config/outline patches, render and exports."""
from __future__ import annotations

import re
import time
from urllib.parse import quote

from fastapi import APIRouter, BackgroundTasks, Body, Depends, HTTPException, Request, Response
from pydantic import ValidationError

from . import ai_access, bailian_ai, db, entitlements, outbound, studio, studio_options as opt, studio_progress
from . import studio_pptx, studio_render as render, studio_store as store, studio_website as web

router = APIRouter(prefix="/v3/studio")


def _config(options, instruction):
    data = options.model_dump()
    if instruction:
        data["instruction"] = instruction
    return data


def _wants_outline(kind, options):
    return (kind == "slides" and options.review_outline) or (kind == "video" and options.review_notes)


def _illustrated(kind, options):
    return kind == "slides" and options.visual_mode == "illustrated"


def _estimate(kind, options, cfg, phase, outline=None):
    return opt.estimate_calls(
        kind, options, text_enabled=bool(cfg.key and cfg.chat), image_enabled=cfg.image_enabled,
        speech_enabled=bool(cfg.speech_key), phase=phase, outline=outline)


def _reserve(conn, uid, authority):
    if ai_access.trusted_center(authority):
        return ai_access.reserve_live(conn, uid, authority)
    try:
        return entitlements.reserve_model_local(conn, uid)
    except HTTPException as exc:
        if exc.status_code != 429:
            raise
        return ai_access.reserve_live(conn, uid, authority)


@router.post("/jobs", status_code=202)
def create_job(data: opt.JobRequest, tasks: BackgroundTasks, response: Response, request: Request,
               ctx=Depends(db.session_ctx)):
    conn, user = ctx
    uid = user["id"]
    if data.mode != "draft" and (ai_access.request_rejected(uid) or ai_access.is_rejected(uid)):
        raise HTTPException(401, "unauthorized")
    authority = ai_access.capture_authority(request, uid)
    cfg = bailian_ai.settings()
    kind = data.studio_kind
    options = data.options
    refs = data.refs()
    if data.mode == "outline" and kind not in ("slides", "video"):
        raise HTTPException(422, "outline_unsupported")
    if data.mode == "generate" and _wants_outline(kind, options):
        raise HTTPException(422, "outline_required")
    if data.mode == "generate" and _illustrated(kind, options) and not cfg.image_enabled:
        raise HTTPException(503, "image_unconfigured")
    material, meta = studio._context(ctx, refs, data.instruction or "", cfg.studio_context_limit)
    outbound.check(data.context_hash, studio._outbound(ctx, refs, material, target=outbound.target_for("studio")))
    title = data.title or (meta["citations"][0]["title"][:96] + " · " + opt.LABELS[kind])
    now = db.fmt(db.now())
    wid = db.new_id("stu_")
    draft = data.mode == "draft"
    run_phase = "outline" if (data.mode == "outline" or (draft and _wants_outline(kind, options))) else "generate"
    work = {
        "schema_version": 2, "id": wid, "studio_kind": kind, "title": title,
        "mode": "model" if (cfg.key and cfg.chat) else "local",
        "status": "draft" if draft else "running", "rev": 1,
        "source_refs": refs, "source_count": len(refs),
        "created_at": now, "updated_at": now,
        "summary": f"{opt.LABELS[kind]} · {len(refs)} 份来源",
        "config_json": _config(options, data.instruction or ""),
        "outline_json": None, "content": None,
        "estimated_calls": _estimate(kind, options, cfg, run_phase),
        "actual_calls": 0, "error": None,
        "job_started_at": None if draft else time.time(), "job_owner": store.INSTANCE_ID,
        "job_lease_until": None if draft else time.time() + store.LEASE_SECONDS,
    }
    store.insert(ctx, work)
    if draft:
        response.status_code = 201
        return opt.work_view(store.normalize(work))
    prepaid = 0
    billing_day = None
    if cfg.key and cfg.chat:
        try:
            billing_day = _reserve(conn, uid, authority)
            prepaid = 0 if billing_day is None else 1
        except HTTPException:
            store.discard(ctx, wid)
            raise
    store.schedule(wid, 1)
    tasks.add_task(render.job_task, wid, uid, 1,
                   phase="outline" if data.mode == "outline" else "generate", prepaid_text=prepaid,
                   authority=authority, billing_day=billing_day)
    return opt.work_view(store.normalize(work))


@router.get("/works/{work_id}")
def get_work(work_id: str, ctx=Depends(db.session_ctx)):
    return opt.work_view(store.load(ctx[0], ctx[1]["id"], work_id))


@router.patch("/works/{work_id}/progress")
def patch_progress(work_id: str, payload: object = Body(None), ctx=Depends(db.session_ctx)):
    conn, uid = ctx[0], ctx[1]["id"]
    with db.tx(conn, uid):
        row = store.lookup(conn, uid, work_id)
        work = store.normalize(store.decode(row))
        if work.get("status") != "ready":
            raise HTTPException(409, "invalid_state")
        try:
            base_rev, progress = studio_progress.parse(payload, work)
        except studio_progress.ProgressError:
            raise HTTPException(422, "invalid_progress") from None
        current = int(work.get("rev", 0))
        if base_rev != current:
            raise store.RevisionConflict(current)
        work["progress_json"] = progress
        work["rev"] = base_rev + 1
        work["updated_at"] = db.fmt(db.now())
        store._write(conn, uid, row, work)
    return opt.work_view(store.prune_mappings(conn, uid, work))


@router.patch("/works/{work_id}/config")
def patch_config(work_id: str, data: opt.ConfigPatch, ctx=Depends(db.session_ctx)):
    conn, user = ctx
    uid = user["id"]
    cfg = bailian_ai.settings()
    new_refs = None
    if data.has_sources():
        try:
            refs = data.refs()
        except ValueError:
            raise HTTPException(422, "invalid_request") from None
        studio._context(ctx, refs, "", cfg.studio_context_limit)
        new_refs = refs

    def apply(work):
        kind = work["studio_kind"]
        current = opt.options_from_config(kind, work.get("config_json"))
        instruction = (work.get("config_json") or {}).get("instruction")
        if "instruction" in data.model_fields_set:
            instruction = data.instruction if data.instruction else None
        if "options" in data.model_fields_set:
            merged = current.model_dump()
            if data.options is not None:
                merged.update(data.options)
            else:
                merged = {}
            try:
                current = opt.parse_options(kind, merged)
            except ValidationError:
                raise HTTPException(422, "invalid_request") from None
        if "title" in data.model_fields_set and data.title is not None:
            work["title"] = data.title
        work["config_json"] = _config(current, instruction)
        if new_refs is not None:
            work["source_refs"] = new_refs
            work["source_count"] = len(new_refs)
        phase = "outline" if _wants_outline(kind, current) else "generate"
        work["estimated_calls"] = _estimate(kind, current, cfg, phase)
        return None

    updated, _result, _prev = store.mutate(conn, uid, work_id, data.base_rev, {"draft"}, apply)
    return opt.work_view(store.prune_mappings(conn, uid, updated))


@router.patch("/works/{work_id}/outline")
def patch_outline(work_id: str, data: opt.OutlinePatch, ctx=Depends(db.session_ctx)):
    conn, user = ctx
    uid = user["id"]
    cfg = bailian_ai.settings()

    def apply(work):
        kind = work["studio_kind"]
        expected = opt.SlideOutline if kind == "slides" else opt.VideoOutline
        if kind not in ("slides", "video") or not isinstance(data.outline, expected):
            raise HTTPException(422, "invalid_request")
        outline = data.outline.model_dump()
        work["outline_json"] = outline
        options = opt.options_from_config(kind, work.get("config_json"))
        if kind == "slides":
            merged = options.model_dump()
            merged["page_count"] = len(outline["slides"])
            try:
                options = opt.parse_options(kind, merged)
            except ValidationError:
                raise HTTPException(422, "invalid_request") from None
            instruction = (work.get("config_json") or {}).get("instruction")
            work["config_json"] = _config(options, instruction)
        work["estimated_calls"] = _estimate(kind, options, cfg, "expand", outline=outline)
        return None

    updated, _result, _prev = store.mutate(conn, uid, work_id, data.base_rev, {"outline_ready"}, apply)
    return opt.work_view(store.prune_mappings(conn, uid, updated))


@router.post("/works/{work_id}/render", status_code=202)
def render_work(work_id: str, data: opt.RenderRequest, tasks: BackgroundTasks, request: Request,
                ctx=Depends(db.session_ctx)):
    conn, user = ctx
    uid = user["id"]
    if ai_access.request_rejected(uid) or ai_access.is_rejected(uid):
        raise HTTPException(401, "unauthorized")
    authority = ai_access.capture_authority(request, uid)
    cfg = bailian_ai.settings()

    def apply(work):
        kind = work["studio_kind"]
        options = opt.options_from_config(kind, work.get("config_json"))
        status = work.get("status")
        if status == "outline_ready":
            phase = "expand"
        elif status in ("draft", "failed"):
            phase = "expand" if work.get("outline_json") else (
                "outline" if _wants_outline(kind, options) else "generate")
        else:
            raise HTTPException(409, "invalid_state")
        if phase == "expand" and not work.get("outline_json"):
            raise HTTPException(409, "invalid_state")
        if phase != "outline" and _illustrated(kind, options) and not cfg.image_enabled:
            raise HTTPException(503, "image_unconfigured")
        work["status"] = "running"
        work["job_started_at"] = time.time()
        work["job_owner"] = store.INSTANCE_ID
        work["job_lease_until"] = time.time() + store.LEASE_SECONDS
        work["error"] = None
        work["estimated_calls"] = _estimate(
            kind, options, cfg, phase, outline=work.get("outline_json") if phase == "expand" else None)
        work["summary"] = work.get("summary") or f"{opt.LABELS[kind]} · {work.get('source_count', 0)} 份来源"
        return phase, options

    updated, result, prev = store.mutate(conn, uid, work_id, data.base_rev,
                                         {"draft", "outline_ready", "failed"}, apply)
    start_rev = updated["rev"]
    refs = updated.get("source_refs") or []
    if refs:  # re-check the live material now: a lock or edit since the draft fails closed before any send
        try:
            material, _meta = studio._context(ctx, refs, "", cfg.studio_context_limit)
            outbound.check(data.context_hash, studio._outbound(ctx, refs, material,
                                                               target=outbound.target_for("studio")))
        except HTTPException:
            store.restore(ctx, uid, work_id, start_rev, prev)
            raise
    phase, _options = result
    prepaid = 0
    billing_day = None
    if cfg.key and cfg.chat:
        try:
            billing_day = _reserve(conn, uid, authority)
            prepaid = 0 if billing_day is None else 1
        except HTTPException:
            store.restore(ctx, uid, work_id, start_rev, prev)
            raise
    store.schedule(work_id, start_rev)
    tasks.add_task(render.job_task, work_id, uid, start_rev, phase=phase, prepaid_text=prepaid,
                   authority=authority, billing_day=billing_day)
    return opt.work_view(store.prune_mappings(conn, uid, updated))


def _disposition(ascii_name, title, ext):
    clean = re.sub(r"[\x00-\x1f\x7f/\\]", "", title or "")[:120].strip()
    stem = clean or ascii_name.rsplit(".", 1)[0]
    return f"attachment; filename=\"{ascii_name}\"; filename*=UTF-8''{quote(stem + ext, safe='')}"


@router.get("/works/{work_id}/export.pptx")
def export_pptx(work_id: str, ctx=Depends(db.session_ctx)):
    conn, user = ctx
    uid = user["id"]
    work = store.load(conn, uid, work_id)
    if work.get("studio_kind") != "slides" or work.get("status") != "ready" or not work.get("content"):
        raise HTTPException(409, "invalid_state")
    assets = store.load_assets(conn, uid, work_id)
    try:
        payload = studio_pptx.build(work, assets)
    except Exception:
        raise HTTPException(409, "invalid_state") from None
    return Response(payload, media_type=studio_pptx.MIME, headers={
        "Content-Disposition": _disposition("attention-slides.pptx", work.get("title", ""), ".pptx")})


@router.get("/works/{work_id}/export.html")
def export_html(work_id: str, ctx=Depends(db.session_ctx)):
    conn, user = ctx
    uid = user["id"]
    work = store.load(conn, uid, work_id)
    if work.get("studio_kind") != "website" or work.get("status") != "ready" or not work.get("content"):
        raise HTTPException(409, "invalid_state")
    try:
        html = web.sanitize((work["content"] or {}).get("html", ""))
    except web.InvalidWebsite:
        raise HTTPException(409, "invalid_state") from None
    return Response(html, media_type="text/html", headers={
        "Content-Disposition": _disposition("attention-website.html", work.get("title", ""), ".html")})
