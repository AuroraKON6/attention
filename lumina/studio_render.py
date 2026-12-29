"""Background Studio v2 renderer: paid model/image/TTS calls and graceful fallbacks."""
from __future__ import annotations

import json
import math
import re
from urllib.parse import urlsplit

from fastapi import HTTPException

from . import adapters  # noqa: F401 - tests patch adapters.chat_text through this module
from . import ai_access, bailian_ai, db, outbound, prompts, studio as studio_api
from . import studio_budget as accounting, studio_gen as gen, studio_options as opt
from . import studio_media as media
from . import studio_store as store, studio_website as web
from .studio_budget import Budget, JobFailure

CHANNELS = accounting.CHANNELS


def _flatten(text, limit=200):
    return " ".join(str(text or "").split())[:limit]


def _schema(model):
    return json.dumps(model.model_json_schema(), ensure_ascii=False, separators=(",", ":"))


def insufficient(kind, material, cloud_text):
    """Stop loss before any paid call (V14-14): nothing to build from, or under two facts for cards."""
    count = len(gen.facts(material))
    return count == 0 or (cloud_text and kind in ("flashcards", "quiz") and count < 2)


def _channels(*parts) -> dict:
    return {channel: sum(int((part or {}).get(channel, 0)) for part in parts) for channel in CHANNELS}


def _ask(budget, model, kind, phase, options, title, material, instruction, outline=None):
    goal = (gen.goal(kind, phase, options)
            + " 只返回符合下列 JSON Schema 的 JSON 对象，不加围栏或额外字段。\n" + _schema(model))
    data = dict(title=title, sources=material, instruction=instruction or "",
                options=options.model_dump())
    if outline is not None:
        data["outline"] = outline
    raw = budget.text(prompts._messages(goal, **data))
    if raw is None:
        return None
    try:
        return model.model_validate_json(raw)
    except (ValueError, RecursionError):
        raise JobFailure("upstream_failed") from None


def _outline(kind, options, budget, title, material, instruction, expand=None):
    if budget.cloud_text:
        model = opt.SlideOutline if kind == "slides" else opt.VideoOutline
        parsed = _ask(budget, model, kind, "expand" if expand is not None else "outline",
                      options, title, material, instruction, outline=expand)
        if parsed is None:
            raise JobFailure("upstream_failed")
        data = parsed.model_dump()
        if kind == "slides":
            if expand is not None:
                if [s["id"] for s in data["slides"]] != [s["id"] for s in expand["slides"]]:
                    raise JobFailure("upstream_failed")
            elif len(data["slides"]) != options.page_count:
                raise JobFailure("upstream_failed")
        elif expand is not None:
            if [s["id"] for s in data["scenes"]] != [s["id"] for s in expand["scenes"]]:
                raise JobFailure("upstream_failed")
        return data
    if expand is not None:
        return expand
    return gen.local_outline(kind, title, material, options)


def _attach(obj, data, images):
    aid = db.new_id("stua_")
    images[aid] = data
    obj.update(asset_id=aid, image_url=f"/v3/studio/assets/{aid}")


def _slide_prompt(slide, style):
    base = (slide.get("visual_prompt") or "").strip()
    if not base:
        bullets = slide.get("bullets") or [""]
        base = f"{slide.get('title', '')}; {bullets[0]}"
    return f"{base}. {style}, warm editorial palette, clean composition, no text, no watermark."[:480]


def _slide_images(content, options, budget):
    images = {}
    slides = content.get("slides") or []
    subtitle = content.get("subtitle", "")
    if options.visual_mode == "illustrated":
        if not budget.cfg.image_enabled:
            raise JobFailure("image_unconfigured")
        for slide in slides:
            diagram = dict(type="illustrated_fallback", title=slide.get("title", ""),
                           subtitle=subtitle, points=(slide.get("bullets") or [])[:5])
            slide["visual"] = dict(kind="diagram", asset_id=None, image_url=None, diagram=diagram)
            data = budget.image(_slide_prompt(slide, "full-page 16:9 illustrated study page"), "1280*720")
            if data:
                _attach(slide["visual"], data, images)
                slide["visual"]["kind"] = "image"
                slide["visual"]["diagram"] = diagram
        return images
    if not (budget.cfg.image_enabled and options.use_image_model):
        return images
    order = {name: i for i, name in enumerate(opt.VISUAL_LAYOUTS)}
    ranked = sorted(range(len(slides)),
                    key=lambda i: (order.get(slides[i].get("layout"), 99), i))[:min(4, len(slides))]
    for i in ranked:
        slide = slides[i]
        data = budget.image(_slide_prompt(slide, "16:9 editorial study slide illustration"), "1280*720")
        if data:
            visual = slide.setdefault("visual", dict(kind="diagram", asset_id=None, image_url=None,
                                                     diagram=gen.diagram_for(slide.get("layout", "text_image"),
                                                                             slide, [s.get("title", "") for s in slides],
                                                                             subtitle)))
            _attach(visual, data, images)
            visual["kind"] = "image"
    return images


def _kind_images(kind, options, content, budget):
    images = {}
    if not budget.cfg.image_enabled:
        return images
    if kind == "flashcards" and options.include_images:
        for card in content["cards"]:
            data = budget.image(f"Clean study illustration for flashcard: {card['front'][:120]}. No text.", "1024*1024")
            if data:
                _attach(card, data, images)
    elif kind == "quiz" and options.include_images:
        for question in content["questions"]:
            data = budget.image(f"Clean educational illustration for quiz: {question['question'][:120]}. No text.", "1024*1024")
            if data:
                _attach(question, data, images)
    elif kind == "infographic" and options.use_image_model:
        size = {"landscape": "1280*720", "portrait": "720*1280", "square": "1024*1024"}[options.orientation]
        prompt = (f"Infographic visual, {options.visual_style} style, topic: {content.get('headline', '')}; "
                  f"{content.get('subtitle', '')}. No text, no watermark.")
        data = budget.image(prompt[:480], size)
        if data:
            _attach(content, data, images)
    elif kind == "comic":
        style = {"auto": "清新插画", "watercolor": "水彩", "manga": "漫画", "flat": "扁平插画",
                 "clay": "黏土"}[options.style]
        chars = "、".join(content.get("characters") or [])
        for panel in content["panels"]:
            prompt = (f"单格教学漫画，{style}，色彩统一，人物造型一致。纯画面，禁止任何文字、字母、数字、"
                      f"标注、水印或对话框。角色：{chars}。场景：{panel['scene_desc']}")
            data = budget.image(prompt[:480], "1024*1024")
            if data:
                _attach(panel, data, images)
    return images


def _model_for(kind, options):
    if kind == "report":
        return opt.InteractiveReport if options.format == "interactive" else opt.DocumentReport
    return {"audio": gen.Audio, "mindmap": gen.Mindmap, "flashcards": gen.Flashcards,
            "quiz": opt.QuizV2, "infographic": gen.Infographic, "website": opt.WebsiteDoc,
            "comic": opt.ComicV2}[kind]


def _model_content(kind, options, parsed, work_id="", content_rev=0):
    if kind == "audio":
        if parsed.has_audio or parsed.audio_url is not None:
            raise JobFailure("upstream_failed")
        return parsed.model_dump()
    if kind == "mindmap":
        return parsed.model_dump()
    if kind == "report":
        data = parsed.model_dump()
        data.update(format=options.format, template=options.template)
        return data
    if kind == "flashcards":
        data = parsed.model_dump()
        if len(data["cards"]) != gen.FLASHCARD_COUNTS[options.count]:
            raise JobFailure("upstream_failed")
        return data
    if kind == "quiz":
        data = parsed.model_dump()
        if len(data["questions"]) != gen.QUIZ_COUNTS[options.count]:
            raise JobFailure("upstream_failed")
        if any(q["type"] not in options.question_types for q in data["questions"]):
            raise JobFailure("upstream_failed")
        accounting.shuffle_quiz(data["questions"], work_id, content_rev)
        return data
    if kind == "infographic":
        data = parsed.model_dump()
        data.update(orientation=options.orientation, visual_style=options.visual_style,
                    detail=options.detail, asset_id=None, image_url=None)
        return data
    if kind == "website":
        return dict(html=parsed.html)
    if kind == "comic":
        data = parsed.model_dump()
        if len(data["panels"]) != options.panels:
            raise JobFailure("upstream_failed")
        data["style"] = options.style
        return data
    raise JobFailure("upstream_failed")


def _narrate(cfg, kind, content, budget):
    compatible = urlsplit(cfg.speech_url).path.rstrip("/").endswith("/audio/speech")
    texts = ([d["text"] for d in content["dialogue"]] if kind == "audio"
             else [scene["narration"] for scene in content["scenes"]])
    jobs = [(index, text[offset:offset + 600])
            for index, text in enumerate(texts) for offset in range(0, len(text), 600)]
    if not jobs:
        return None
    pieces, totals = [], [0] * len(texts)
    for index, chunk in jobs:
        piece = budget.speech(chunk, compatible)
        if piece is None:
            return None
        pieces.append((index, *piece))
        totals[index] += piece[4]
    channels, width, rate = pieces[0][1:4]
    if any(piece[1:4] != (channels, width, rate) for piece in pieces):
        return None
    audio = media._wav(channels, width, rate, [piece[4] for piece in pieces])
    cursor = 0
    if kind == "video":
        for scene, frames in zip(content["scenes"], totals, strict=True):
            scene.update(start_sec=cursor / rate, end_sec=(cursor + frames) / rate)
            cursor += frames
    else:
        content["duration_est_sec"] = math.ceil(sum(totals) / rate)
    return audio


def _content(kind, options, cfg, title, material, instruction, budget, work_id, outline=None, content_rev=0):
    if insufficient(kind, material, budget.cloud_text):
        raise JobFailure("insufficient_material")
    images = {}
    if kind == "slides":
        outline_data = _outline("slides", options, budget, title, material, instruction, expand=outline)
        content = gen.slides_from_outline(outline_data, options)
    elif kind == "video":
        outline_data = _outline("video", options, budget, title, material, instruction, expand=outline)
        content = gen.video_from_outline(outline_data, options)
    elif budget.cloud_text:
        parsed = _ask(budget, _model_for(kind, options), kind, "generate", options,
                      title, material, instruction)
        if parsed is None:
            raise JobFailure("upstream_failed")
        content = _model_content(kind, options, parsed, work_id, content_rev)
    else:
        content = gen.local_content(kind, title, material, options, outline=outline,
                                    work_id=work_id, content_rev=content_rev)
    if kind == "website":
        try:
            content["html"] = web.sanitize(content.get("html", ""))
        except web.InvalidWebsite:
            raise JobFailure("upstream_failed") from None
    if kind in ("flashcards", "quiz"):
        key = "cards" if kind == "flashcards" else "questions"
        for item in content[key]:
            item.setdefault("asset_id", None)
            item.setdefault("image_url", None)
    if kind in ("slides", "video"):
        if kind == "slides":
            images = _slide_images(content, options, budget)
        else:
            images = {}
    else:
        images = _kind_images(kind, options, content, budget)
    audio = None
    if kind in ("audio", "video") and cfg.speech_key:
        audio = _narrate(cfg, kind, content, budget)
    if kind in ("audio", "video"):
        if audio:
            content["has_audio"] = True
            content["audio_url"] = f"/v3/studio/artifacts/{work_id}/media"
        else:
            content["has_audio"] = False
            content["audio_url"] = None
    return content, images, audio


def _outline_summary(kind, outline):
    if kind == "slides":
        return _flatten(outline.get("subtitle", ""))
    return _flatten(outline.get("summary", ""))


def _summary(kind, content):
    if kind in ("audio", "video"):
        raw = content.get("summary", "")
    elif kind == "slides":
        raw = content.get("subtitle", "")
    elif kind == "mindmap":
        root = content.get("root") or {}
        raw = root.get("note") or root.get("label", "")
    elif kind == "report":
        raw = content.get("markdown", "")
    elif kind == "flashcards":
        cards = content.get("cards") or [{}]
        raw = cards[0].get("front", "")
    elif kind == "quiz":
        questions = content.get("questions") or [{}]
        raw = questions[0].get("question", "")
    elif kind == "infographic":
        raw = content.get("subtitle") or content.get("headline", "")
    elif kind == "website":
        raw = re.sub(r"<[^>]+>", " ", content.get("html", ""))
    else:
        raw = content.get("title", "")
    return _flatten(raw) or opt.LABELS.get(kind, kind)


def _fail(conn, uid, work_id, start_rev, work, error, calls=0, refund_day=None, budget=None):
    """A failed work keeps its config, outline and source refs so the user can retry or edit."""
    updates = dict(status="failed", error=error, content=None,
                   outline_json=work.get("outline_json"), summary="",
                   actual_calls=work.get("actual_calls", 0) + calls)
    if budget is not None:
        updates.update(_spent(work, budget))
    try:
        store.complete(conn, uid, work_id, start_rev, updates, refund_day=refund_day,
                       allow_over_quota=True)
    except Exception:
        pass


def _spent(work, budget):
    return dict(usage_json=accounting.merge_usage(work.get("usage_json"), budget.usage),
                actual_calls_by_channel=_channels(work.get("actual_calls_by_channel"), budget.by_channel),
                mode_by_channel=budget.mode_by_channel)


def execute(conn, work_id, uid, start_rev, phase, prepaid_text, authority=None, billing_day=None):
    cfg = bailian_ai.settings()
    user = db.ensure_user(conn, uid)
    ctx = (conn, user)
    try:
        work = store.load(conn, uid, work_id)
    except HTTPException:
        return
    if work.get("status") != "running" or work.get("rev") != start_rev:
        return
    kind = work["studio_kind"]
    try:
        options = opt.options_from_config(kind, work.get("config_json"))
    except Exception:
        options = opt.parse_options(kind)
    instruction = (work.get("config_json") or {}).get("instruction") or ""
    estimates = opt.estimate_channels(kind, options, text_enabled=bool(cfg.key and cfg.chat),
                                      image_enabled=cfg.image_enabled, speech_enabled=bool(cfg.speech_key),
                                      phase="outline" if phase == "outline" else "generate")
    budget = Budget(conn, uid, cfg, prepaid_text, authority, billing_day, estimates, kind, options)
    try:
        material, _meta = studio_api._context(ctx, work.get("source_refs") or [], instruction,
                                               cfg.studio_context_limit)
        sent = studio_api._outbound(ctx, work.get("source_refs") or [], material,
                                    target=outbound.target_for("studio"))
    except HTTPException as exc:
        detail = "source_not_found" if exc.status_code == 404 else "upstream_failed"
        _fail(conn, uid, work_id, start_rev, work, detail, 0,
              refund_day=billing_day if prepaid_text else None, budget=budget)
        return
    outbound.record(uid, sent, "sent")
    try:
        if phase == "outline":
            # Same stop loss as generate: never spend a paid outline call on empty or thin material.
            fact_count = len(gen.facts(material))
            if fact_count == 0 or (budget.cloud_text and fact_count < 2):
                raise JobFailure("insufficient_material")
            outline = _outline(kind, options, budget, work["title"], material, instruction)
            refund = budget.refund_day()  # settle the refund before merging usage into the work
            updates = dict(status="outline_ready", outline_json=outline, content=None, error=None,
                           mode=budget.mode, actual_calls=work.get("actual_calls", 0) + budget.calls,
                           summary=_outline_summary(kind, outline), **_spent(work, budget))
            store.complete(conn, uid, work_id, start_rev, updates, refund_day=refund)
            return
        outline_in = work.get("outline_json") if phase == "expand" else None
        content, images, audio = _content(kind, options, cfg, work["title"], material, instruction,
                                          budget, work_id, outline=outline_in,
                                          content_rev=int(work.get("content_rev", 0)) + 1)
        refund = budget.refund_day()  # an unused prepaid reservation must show refunded=1 in usage_json
        updates = dict(status="ready", content=content, error=None, mode=budget.mode,
                       actual_calls=work.get("actual_calls", 0) + budget.calls,
                       summary=_summary(kind, content), **_spent(work, budget))
        try:
            store.complete(conn, uid, work_id, start_rev, updates, images=images, audio=audio,
                           refund_day=refund)
        except HTTPException as exc:
            detail = str(exc.detail) if isinstance(exc.detail, str) else "upstream_failed"
            _fail(conn, uid, work_id, start_rev, work,
                  detail if detail in ("storage_quota", "ai_quota") else "upstream_failed",
                  budget.calls, refund_day=budget.refund_day(), budget=budget)
    except JobFailure as exc:
        _fail(conn, uid, work_id, start_rev, work, str(exc), budget.calls,
              refund_day=budget.refund_day(), budget=budget)
    except HTTPException as exc:
        detail = ("ai_quota" if exc.status_code == 429 else
                  "unauthorized" if exc.status_code in (401, 403) else "upstream_failed")
        _fail(conn, uid, work_id, start_rev, work, detail, budget.calls,
              refund_day=budget.refund_day(), budget=budget)
    except Exception:
        _fail(conn, uid, work_id, start_rev, work, "upstream_failed", budget.calls,
              refund_day=budget.refund_day(), budget=budget)


def job_task(work_id, uid, start_rev, *, phase="generate", prepaid_text=0, authority=None, billing_day=None):
    conn = db.connect()
    ai_access.clear_request_live()
    bound = None
    if ai_access.trusted_center(authority):
        live_user, rejected = ai_access.live_for_request(uid, authority)
        if rejected or live_user is None:
            bound = ai_access.bind_central_user(uid, False, "free", None)
        else:
            bound = ai_access.bind_central_user(uid, bool(live_user.get("ai_unlimited")),
                                                live_user.get("plan"), live_user.get("plan_until"))
    store.start(work_id, uid, start_rev)
    try:
        execute(conn, work_id, uid, start_rev, phase, prepaid_text, authority, billing_day)
    except Exception:
        try:
            work = store.load(conn, uid, work_id)
            if work.get("status") == "running" and work.get("rev") == start_rev:
                _fail(conn, uid, work_id, start_rev, work, "interrupted", 0)
        except Exception:
            pass
    finally:
        if bound is not None:
            ai_access.reset_central_user(bound)
        store.finish(work_id, start_rev)
        conn.close()
