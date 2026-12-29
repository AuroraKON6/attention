"""Tenant-scoped, opt-in library answers and speech through the configured AI gateway."""

from __future__ import annotations

from base64 import b64decode
from dataclasses import dataclass, field
from io import BytesIO
import os
import re
from urllib.parse import urlsplit
import wave

from fastapi import APIRouter, Depends, HTTPException, Request, Response
import httpx
from pydantic import BaseModel, Field

from . import adapters, ai_visibility, evidence_window, outbound, agent_auth, agent_runtime, ai_access, db, entitlements, explore, prompts

router = APIRouter(prefix="/v3")
_DASH = "https://dashscope.aliyuncs.com/compatible-mode/v1"
_TOKEN_PLAN = "https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1"
_NATIVE = "/api/v1/services/aigc/multimodal-generation/generation"
_SPEECH_SYNTH = "/api/v1/services/audio/tts/SpeechSynthesizer"


@dataclass(frozen=True)
class Settings:
    provider: str
    base: str
    key: str = field(repr=False)
    chat: str
    vision: str
    embedding: str
    speech_url: str
    speech_model: str
    speech_voice: str
    speech_key: str = field(repr=False)
    image_model: str = ""
    asr_model: str = ""
    chat_models: tuple[dict[str, str], ...] = ()
    note_context_limit: int = 60000
    studio_context_limit: int = 100000

    @property
    def image_enabled(self):
        return bool(self.provider == "bailian" and self.key and self.image_model)

    @property
    def asr_enabled(self):
        return bool(self.provider == "bailian" and self.key and self.asr_model)


def _env(*names: str) -> str:
    return next((v for name in names if (v := os.getenv(name, "").strip())), "")


_PLAN = (
    ("qwen3.8-flash", "极速"), ("qwen4-max", "旗舰"), ("qwen3.8-max", "强推理"),
    ("qwen3.7-plus", "均衡"), ("deepseek-v4-pro", "深度"), ("deepseek-v4.1-flash", "轻量"),
    ("glm-5.4", "智谱"), ("auto", "自动"),
)
_BAILIAN = (("qwen-plus", "均衡"), ("qwen-max", "旗舰"), ("qwen-turbo", "极速"), ("deepseek-v3", "深度"))


def _dedupe(pairs):
    seen, models = set(), []
    for mid, tag in pairs:
        if not mid or mid in seen:
            continue
        seen.add(mid)
        models.append({"id": mid, "tag": tag})
    return tuple(models)


def _chat_models(chat, *, token_plan, bailian, publish):
    """Public ids only. The caller already dropped an empty key or an empty default chat."""
    known = dict(_PLAN + _BAILIAN)
    override = _env("BAILIAN_CHAT_MODEL")
    custom = _env("BAILIAN_CHAT_MODELS")
    if custom:
        extra = []
        for part in custom.split(","):
            mid = publish(part.strip())
            if mid:
                extra.append((mid, known.get(mid, "云端")))
        tag = "默认" if override else known.get(chat, "云端")
        return _dedupe([(chat, tag), *extra])
    if token_plan:
        pairs = [(chat, "默认")] if override else []
        pairs.extend(_PLAN)
        if chat not in {mid for mid, _ in pairs}:
            pairs.insert(0, (chat, known.get(chat, "云端")))
        return _dedupe(pairs)
    if bailian:
        tag = known.get(chat) or ("默认" if override else "云端")
        return _dedupe([(chat, tag), *_BAILIAN])
    return ({"id": chat, "tag": "云端"},)


def _relay_base(url):
    try:
        parts = urlsplit(url)
        if (parts.scheme in ("https", "http") and parts.hostname and "%" not in parts.hostname and parts.port != 0
                and parts.username is None and not re.search(r"[\s\\?#\x00-\x1f]", url)):
            return url.rstrip("/") + "/relay/compatible-mode/v1"
    except ValueError:
        pass
    return ""


def settings(*, relay=True) -> Settings:
    """Keep legacy OpenAI credentials on their own gateway unless Bailian is selected."""
    token = _env("ATTENTION_RELAY_TOKEN")
    proxy = _relay_base(_env("ATTENTION_RELAY_URL")) if relay and token else ""
    dash_key = _env("DASHSCOPE_API_KEY", "BAILIAN_API_KEY")
    if proxy:
        models = _dedupe((mid, tag) for mid, tag in _PLAN if token not in mid)
        chat = models[0]["id"] if models else ""
        return Settings("bailian", proxy, token, chat, chat,
                        _env("OPENAI_EMBEDDING_MODEL", "BAILIAN_EMBEDDING_MODEL"),
                        proxy.removesuffix("/compatible-mode/v1") + _SPEECH_SYNTH,
                        "qwen-audio-3.0-tts-plus", "longanlingxin", token,
                        "qwen-image-3.0-pro" if token not in "qwen-image-3.0-pro" else "",
                        chat_models=models)
    key = dash_key or _env("OPENAI_API_KEY")
    base = _env("DASHSCOPE_BASE_URL", "OPENAI_BASE_URL").rstrip("/")
    token_plan = key.startswith("sk-sp-") or "token-plan." in base
    bailian = bool(dash_key or _env("DASHSCOPE_BASE_URL", "BAILIAN_CHAT_MODEL")
                   or re.match(r"https://(?:dashscope(?:-intl|-us)?|[\w.-]+\.maas)\.aliyuncs\.com/", base))
    if not base:
        base = (_TOKEN_PLAN if token_plan else _DASH) if bailian else "https://api.openai.com/v1"
    chat = _env("BAILIAN_CHAT_MODEL", "OPENAI_MODEL") or (
        ("qwen3.8-flash" if token_plan else "qwen-plus") if bailian else "")
    vision = _env("BAILIAN_VISION_MODEL", "OPENAI_VISION_MODEL") or (
        ("qwen3.8-flash" if token_plan else "qwen-vl-max") if bailian else "")
    embedding = _env("OPENAI_EMBEDDING_MODEL", "BAILIAN_EMBEDDING_MODEL")
    url, model = _env("BAILIAN_TTS_URL"), _env("BAILIAN_TTS_MODEL")
    dedicated = _env("BAILIAN_TTS_API_KEY")
    speech_key = dedicated or (key if bailian or url or model else "")
    speech_model = model or ("qwen-audio-3.0-tts-plus" if token_plan else "qwen-tts")
    speech_voice = _env("BAILIAN_TTS_VOICE") or (
        "longanlingxin" if speech_model.startswith("qwen-audio-3.0-tts")
        else "Cherry" if speech_model.startswith("qwen")
        else "longxiaochun" if speech_model.startswith("cosyvoice") else "alloy")
    if not url:
        gateway = _DASH if dedicated and not bailian else base
        if speech_model.startswith("qwen-audio-3.0-tts") and gateway.endswith("/compatible-mode/v1"):
            url = gateway.removesuffix("/compatible-mode/v1") + _SPEECH_SYNTH
        else:
            native = gateway.endswith("/compatible-mode/v1") and not model.startswith("cosyvoice")
            url = gateway.removesuffix("/compatible-mode/v1") + _NATIVE if native else gateway + "/audio/speech"
    image = _env("BAILIAN_IMAGE_MODEL") or ("qwen-image-3.0-pro" if token_plan else "")
    asr = _env("BAILIAN_ASR_MODEL") or ("qwen-audio-3.0-asr-flash" if token_plan else "")

    def public_model(name):
        return "" if any(secret and secret in name for secret in (key, speech_key, token)) else name

    safe_chat = public_model(chat)
    models = () if not key or not safe_chat else _chat_models(
        safe_chat, token_plan=token_plan, bailian=bailian, publish=public_model)
    models = tuple(item for item in models if public_model(item["id"]))
    return Settings("bailian" if bailian else "openai", base, key, safe_chat, vision, embedding,
                    url, speech_model, speech_voice, speech_key, public_model(image), public_model(asr),
                    models)


@router.get("/ai/capabilities")
def capabilities(ctx=Depends(db.session_ctx)):
    cfg = settings()
    configured = bool(cfg.key and cfg.chat)
    mode = agent_auth.ai_mode()
    try:
        agent_auth.upstream_config()
        agent_runtime.engine_path()
        available = mode != "custom"
    except (HTTPException, RuntimeError):
        available = False
    return dict(configured=configured, provider=cfg.provider if configured else "local",
                chat_model=cfg.chat if configured else None,
                chat_models=list(cfg.chat_models) if configured else [],
                vision_enabled=bool(cfg.key and cfg.vision),
                tts_enabled=bool(cfg.speech_key), embedding_enabled=bool(cfg.key and cfg.embedding),
                image_enabled=cfg.image_enabled, image_model=cfg.image_model if cfg.image_enabled else None,
                asr_enabled=cfg.asr_enabled, note_context_limit=cfg.note_context_limit,
                studio_context_limit=cfg.studio_context_limit,
                ai_mode=mode, agent_available=available, agent_route="relay" if available else "none",
                text_configured=configured, image_configured=cfg.image_enabled,
                tts_configured=bool(cfg.speech_key))


class Ask(BaseModel, extra="forbid", strict=True):
    query: str = Field(min_length=1, max_length=3000, pattern=r"\S")
    scope: explore.SearchScope = "all"
    model: str | None = Field(default=None, min_length=1, max_length=128, pattern=r"\S")
    context_hash: str | None = Field(default=None, pattern=r"^[0-9a-f]{64}$")


class Speech(BaseModel, extra="forbid", strict=True):
    text: str = Field(min_length=1, max_length=1500, pattern=r"\S")
    voice: str | None = Field(default=None, min_length=1, max_length=128, pattern=r"\S")
    context_hash: str | None = Field(default=None, pattern=r"^[0-9a-f]{64}$")


def _summary(query, citations):
    if not citations:
        return "没有找到可以回答这个问题的资料。请换个关键词，或扩大检索范围。"
    terms = set(explore.tokens(query))
    points = {}
    for item in citations:
        sentences = re.split(r"(?<=[。！？；])|\n+", item["snippet"])
        sentence = max(sentences, key=lambda s: len(terms.intersection(explore.tokens(s)))).strip()
        # Numbers in the material aren't navigable reference IDs.
        sentence = re.sub(r"\[(\d+)\]", r"【\1】", sentence)
        points[sentence] = points.get(sentence, "") + f'[{item["index"]}]'
    return "\n".join(f"• {text} {refs}" for text, refs in points.items())


def _answer(query, citations, cfg, model=None):
    excerpts = {f'[{c["index"]}]': dict(title=c["title"], snippet=c.get("passage") or c["snippet"])
                for c in citations}
    messages = prompts._messages(
        "仅以 excerpts 中的片段为证据回答 question，禁止补充外部知识、猜测或编造出处。"
        "用中文先概括结论，再分点说明关键依据或分歧。可用小标题、自然段和多个句子。"
        "每条要点后附对应片段编号，例如「……。[1][2]」。引用只能使用 excerpts 给出的编号。"
        "资料不足时说明缺少什么。返回纯文本，控制在 800 字内。",
        question=query, excerpts=excerpts)
    text = adapters.chat_text(messages, model=model)
    if not text or not text.strip() or cfg.key in text or (cfg.speech_key and cfg.speech_key in text):
        raise adapters.AdapterError("invalid_answer")
    refs = set(re.findall(r"\[\d+\]", text))
    if refs - excerpts.keys() or not re.sub(r"\[\d+\]", "", text).strip():
        raise adapters.AdapterError("invalid_citation")
    if refs:
        return text
    # Only restore a missing reference for a verbatim, substantive passage.
    lines = text.splitlines()
    matched = False
    for i, line in enumerate(lines):
        claim = re.sub(r"^[•*#\d.、\s-]+", "", line).strip(" 。！？!?")
        if len(claim) < 6:
            continue
        for ref, excerpt in excerpts.items():
            if claim in excerpt["snippet"]:
                lines[i] += " " + ref
                matched = True
                break
    if not matched:
        raise adapters.AdapterError("invalid_citation")
    return "\n".join(lines)


def _target_locked(target, hidden):
    locked_docs, locked_sources = hidden
    return bool(isinstance(target, dict) and (
        target.get("doc_id") in locked_docs or target.get("source_id") in locked_sources))


def _unlocked_citations(conn, uid, citations):
    """Drop citations (and their evidence segments) whose origin became AI-locked."""
    hidden = ai_visibility.hidden(conn, uid)
    kept, removed = [], False
    for citation in citations:
        segments = citation.get("segments") or []
        if _target_locked(citation.get("target"), hidden):
            removed = True
            continue
        surviving = [part for part in segments if not _target_locked(part.get("target"), hidden)]
        if len(surviving) != len(segments):
            removed = True
            citation = dict(citation, segments=surviving,
                            passage="\n\n…\n\n".join(part.get("text", "") for part in surviving))
            if segments and not surviving:
                continue
        kept.append(citation)
    if removed:
        kept = [dict(citation, index=i) for i, citation in enumerate(kept, 1)]
    return kept, removed


def _refund_reservation(conn, uid, billing_day):
    if billing_day:
        entitlements.refund_model(conn, uid, billing_day)


@router.post("/search/ask")
def ask(payload: Ask, request: Request, ctx=Depends(db.session_ctx)):
    conn, user = ctx
    if ai_access.request_rejected(user["id"]) or ai_access.is_rejected(user["id"]):
        raise HTTPException(401, "unauthorized")
    cfg = settings()
    query = payload.query.strip()
    configured = bool(cfg.key and cfg.chat)
    chosen = payload.model
    if chosen and (not configured or chosen not in {item["id"] for item in cfg.chat_models}):
        raise HTTPException(422, "invalid_model")
    authority = ai_access.capture_authority(request, user["id"])
    selected = chosen or cfg.chat
    target = outbound.service((None, None, selected), cfg.provider) if configured else "local"
    outbound.check_target(target)  # 422 invalid_target before any reservation or outbound call
    reservation: dict = {}
    refunded = False

    def refund_once():
        nonlocal refunded
        day = reservation.get("billing_day")
        if day and not refunded:
            refunded = True
            _refund_reservation(conn, user["id"], day)

    try:
        if payload.context_hash is not None:
            # Previewed calls describe exactly the same deterministic selection, then reserve after the check.
            hits, citations, coverage = explore.search_context(conn, user["id"], query, payload.scope, configured=False)
            sent = _search_outbound(user["id"], citations, target)
            outbound.check(payload.context_hash, sent)
            if configured and citations:
                reservation["billing_day"] = ai_access.reserve_cloud(conn, user["id"], authority)
        else:
            hits, citations, coverage = explore.search_context(conn, user["id"], query, payload.scope, configured,
                                                               authority=authority, reservation=reservation)
            sent = _search_outbound(user["id"], citations, target)
        # Final lock re-check immediately before any chat call; newly locked material never leaves.
        citations, removed = _unlocked_citations(conn, user["id"], citations)
        if removed:
            if payload.context_hash is not None or (configured and not citations):
                refund_once()
                raise HTTPException(404, "source_not_found")
            sent = _search_outbound(user["id"], citations, target)
        if configured and citations:
            answer = _answer(query, citations, cfg, selected)
            reservation["external_sent"] = True
            mode, provider, used = "model", cfg.provider, selected
        else:
            answer = _summary(query, citations)
            mode = provider = used = "local"
    except adapters.AdapterError as exc:
        # Refund only a reservation whose request provably never reached the upstream on any call.
        if exc.unsent and not reservation.get("external_sent"):
            refund_once()
        raise
    except HTTPException:
        if not reservation.get("external_sent"):
            refund_once()
        raise
    status = "sent" if configured and citations else "local"
    outbound.record(user["id"], sent, status)
    public = citations if payload.context_hash is not None else [
        {key: citation[key] for key in ("index", "title", "channel", "snippet", "target") if key in citation}
        for citation in citations]
    return dict(answer=answer, mode=mode, provider=provider, model=used, citations=public, hits=hits,
                coverage=coverage, support=evidence_window.support(answer, _all_segments(citations)),
                outbound=outbound.audit(sent, status))


def _all_segments(citations):
    return [part for citation in citations for part in citation.get("segments", ())]


def _search_outbound(uid, citations, target):
    """Same-source material for preview and execution: passages are order-independent evidence."""
    return outbound.build_outbound(purpose="search_answer", target=target,
                                   texts=sorted(c["passage"] for c in citations), version="live_index")


def _download(client, endpoint, link):
    # Signed DashScope results may use http. Upgrade OSS to HTTPS. Never forward credentials
    # or follow redirects. A private fixture can return a file only on its own configured origin.
    parts, source = urlsplit(link), urlsplit(endpoint)
    if parts.username is not None or parts.scheme not in ("https", "http") or not parts.hostname:
        raise ValueError("invalid audio origin")
    if re.fullmatch(r"[\w-]+\.oss-[\w-]+\.aliyuncs\.com", parts.hostname) and parts.port is None:
        link = parts._replace(scheme="https").geturl()
    elif (parts.scheme, parts.netloc) != (source.scheme, source.netloc):
        raise ValueError("invalid audio origin")
    result = client.get(link)
    result.raise_for_status()
    return result.content


def _synthesize(client, cfg, text, voice, compatible, *, response_format="mp3"):
    if compatible:
        body = dict(model=cfg.speech_model, input=text, voice=voice, response_format=response_format)
    else:
        body = dict(model=cfg.speech_model, input=dict(text=text, voice=voice, language_type="Auto"))
    res = client.post(cfg.speech_url, headers={"Authorization": "Bearer " + cfg.speech_key}, json=body)
    res.raise_for_status()
    data = res.content
    if "json" in res.headers.get("content-type", "").lower() or data.startswith(b"{"):
        audio = res.json()["output"]["audio"]
        data = b64decode(audio["data"], validate=True) if audio.get("data") else _download(
            client, cfg.speech_url, audio["url"])
    if not data or cfg.speech_key.encode() in data:
        raise ValueError("invalid audio")
    if data.startswith(b"RIFF") and data[8:12] == b"WAVE":
        return data, "audio/wav"
    if data.startswith(b"ID3") or (len(data) >= 2 and data[0] == 255 and data[1] & 224 == 224):
        return data, "audio/mpeg"
    raise ValueError("unsupported audio")


def _combine(parts):
    if len(parts) == 1:
        return parts[0]
    # A native Qwen-TTS request accepts at most 600 characters. Rebuild a single WAV header.
    if any(mime != "audio/wav" for _, mime in parts):
        raise ValueError("expected native WAV")
    output = BytesIO()
    with wave.open(output, "wb") as dest:
        for i, (content, _) in enumerate(parts):
            with wave.open(BytesIO(content), "rb") as source:
                if not i:
                    dest.setparams(source.getparams())
                elif dest.getparams()[:3] != source.getparams()[:3]:
                    raise ValueError("inconsistent WAV")
                dest.writeframes(source.readframes(source.getnframes()))
    return output.getvalue(), "audio/wav"


@router.post("/ai/tts")
def tts(payload: Speech, ctx=Depends(db.session_ctx)):
    cfg = settings()
    if not cfg.speech_key:
        raise HTTPException(503, "tts_unconfigured")
    conn, user = ctx
    compatible = urlsplit(cfg.speech_url).path.rstrip("/").endswith("/audio/speech")
    voice = payload.voice or cfg.speech_voice
    size = 1500 if compatible else 600
    sent = outbound.build_outbound(
        purpose="tts", target=outbound.service((None, None, cfg.speech_model), cfg.provider),
        texts=[payload.text], speech_chars=len(payload.text), version="inline")
    outbound.check(payload.context_hash, sent)
    entitlements.reserve_model(conn, user["id"])
    outbound.record(user["id"], sent)
    try:
        with httpx.Client(timeout=45, follow_redirects=False) as client:
            data, mime = _combine([_synthesize(client, cfg, payload.text[i:i + size], voice, compatible)
                                   for i in range(0, len(payload.text), size)])
    except (httpx.HTTPError, httpx.InvalidURL, ValueError, KeyError, TypeError, AttributeError,
            EOFError, wave.Error) as exc:
        raise adapters.AdapterError("tts_upstream_failed") from exc
    return Response(data, media_type=mime, headers={"Cache-Control": "private, no-store"})
