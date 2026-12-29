"""One outbound-material builder for every AI path, with a same-source preview hash and audit trail.

`build_outbound` turns exactly what is about to leave the device (texts, images, speech characters,
target service) into a canonical description and a SHA-256 `context_hash`. The preview endpoint
calls it without contacting a model; execution endpoints rebuild and compare, so a material,
revision or target change returns 409 `outbound_preview_stale`. The audit ring keeps only
redacted metadata: never bodies, prompts, keys, URL credentials or absolute paths.
"""

from collections import deque
from hashlib import sha256
import json
import threading
import time
from typing import Literal

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel, Field

from . import ai_visibility, db, prompts

router = APIRouter(prefix="/v3/ai")
PURPOSES = ("search_answer", "rerank", "tutor", "studio", "vibe", "vision", "tts", "agent",
            "concepts", "icap", "grade", "note_diff", "graph_insight", "image_page")
VERSION = "outbound:1"
_AUDIT: dict[str, deque] = {}
_LOCK = threading.Lock()
_LIMIT = 20
_ACTIVE: str | None = None


def _check_target(target: str) -> str:
    value = str(target or "")
    if value and (len(value) > 200 or any(ch in value for ch in " \t\r\n@?#\\")
                  or "://" in value or value.startswith("/")):
        raise HTTPException(422, "invalid_target")
    return value


def check_target(target: str) -> str:
    """Validate a provider/model target before any quota reservation or model call."""
    return _check_target(target)


def build_outbound(*, purpose, target="", texts=(), images=(), speech_chars=0, version=""):
    """`target` is provider/model/service only; `images` are byte counts."""
    if purpose not in PURPOSES:
        raise ValueError("invalid_purpose")
    target = _check_target(target)
    texts, images = [str(t) for t in texts], [int(i) for i in images]
    material = json.dumps({"purpose": purpose, "target": target, "texts": texts, "images": images,
                           "speech_chars": int(speech_chars), "version": version}, sort_keys=True,
                          ensure_ascii=False, separators=(",", ":"), allow_nan=False)
    chars = sum(len(text.encode("utf-16-le")) // 2 for text in texts)
    return {"purpose": purpose, "service": target, "version": version, "chars": chars, "images": len(images),
            "image_bytes": sum(images), "speech_chars": int(speech_chars),
            "context_hash": sha256(material.encode("utf-8")).hexdigest()}


def describe(messages, *, purpose, target="", images=(), speech_chars=0, version=""):
    """Measure a prompt exactly as it will be posted."""
    texts = []
    for message in messages if isinstance(messages, list) else [{"content": messages}]:
        content = message.get("content") if isinstance(message, dict) else message
        if isinstance(content, list):
            texts.extend(part.get("text", "") for part in content if isinstance(part, dict))
        elif isinstance(content, str):
            texts.append(content)
    return build_outbound(purpose=purpose, target=target, texts=texts, images=images,
                          speech_chars=speech_chars, version=version)


def vision_messages(row):
    """The one vision prompt used by both the preview material and image concept extraction."""
    return prompts._messages(
        "仅根据这张图片中可见的文字、图表和结构，按实际密度提炼 0 到 200 个相互独立、值得学习和迁移的核心知识点"
        "（有多少提多少，不强凑也不过度遗漏；图片无明确概念返回空数组 []，切勿编造）。"
        "用中文简述原理、条件或因果。禁止把操作步骤、命令、任务清单当作知识点。不得编造。"
        '只输出严格 JSON 对象 {"concepts":[{"title":"概念名","summary":"一两句解释","tags":["主题"]}]}。'
        "标题不超过 40 字，摘要不超过 180 字，每项最多 5 个短标签，禁止额外字段。",
        title=row["title"], material="这是一张学习资料图片，请结合图片内容提炼知识点。")


def service(config, provider=""):
    """`provider/model` from an adapter config tuple; never the base URL."""
    if not config:
        return "local"
    return (provider + "/" if provider else "") + str(config[2])


def audit(outbound, status):
    return {"time": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()), "purpose": outbound["purpose"],
            "service": outbound["service"], "chars": outbound["chars"], "images": outbound["images"],
            "speech_chars": outbound["speech_chars"], "hash_prefix": outbound["context_hash"][:16],
            "status": status}


def record(uid, outbound, status="sent"):
    """Keep the newest 20 redacted entries for this account only."""
    with _LOCK:
        _AUDIT.setdefault(uid, deque(maxlen=_LIMIT)).append(audit(outbound, status))


def history(uid):
    with _LOCK:
        return list(_AUDIT.get(uid, ()))


def switch_user(uid):
    """A different account signing in drops the previous account's ring at once."""
    global _ACTIVE
    with _LOCK:
        if _ACTIVE is not None and _ACTIVE != uid:
            _AUDIT.pop(_ACTIVE, None)
        _ACTIVE = uid


def clear(uid=None):
    """Log-out or account switch empties the trail at once."""
    global _ACTIVE
    with _LOCK:
        if uid is None:
            _AUDIT.clear()
            _ACTIVE = None
        else:
            _AUDIT.pop(uid, None)
            if _ACTIVE == uid:
                _ACTIVE = None


def check(expected, outbound):
    """A client that previewed must see the same material; old clients without a hash pass through."""
    if expected is not None and expected != outbound["context_hash"]:
        raise HTTPException(409, "outbound_preview_stale")
    return outbound


def resolve_refs(conn, uid, refs):
    """Native revision of every `doc:`/`src:` ref, after the AI-lock check. 404 when one is gone."""
    revs = []
    for ref in refs:
        kind, _, ident = ref.partition(":")
        if kind not in ("doc", "src") or not ident or "\0" in ident:
            raise HTTPException(422, "invalid_source_ref")
        if kind == "doc":
            row = conn.execute("SELECT rev FROM documents WHERE id=? AND user_id=? AND kind='note'",
                               (ident, uid)).fetchone()
            revs.append(f"doc_rev:{row['rev']}" if row else None)
        else:
            row = conn.execute("SELECT snapshot_hash FROM sources WHERE id=? AND (owner_id IS NULL OR owner_id=?)",
                               (ident, uid)).fetchone()
            revs.append("src_rev:" + str(row["snapshot_hash"] or "")[:12] if row else None)
        if row is None:
            raise HTTPException(404, "source_not_found")
    ai_visibility.assert_ai_allowed(conn, uid, doc_ids=[r[4:] for r in refs if r.startswith("doc:")],
                                    source_ids=[r[4:] for r in refs if r.startswith("src:")],
                                    detail="source_not_found")
    return ",".join(revs)


def target_for(purpose, requested=None):
    """The service an execution of this purpose would use, as `provider/model`; never a URL."""
    from . import adapters, bailian_ai
    cfg = bailian_ai.settings()
    provider = getattr(cfg, "provider", "")
    if requested is not None:
        return _check_target(requested)
    if purpose == "tts":
        return service((None, None, cfg.speech_model) if getattr(cfg, "speech_key", "") else None, provider)
    if purpose == "agent":
        return "bailian/attention-agent"
    if purpose == "vision":
        return service(adapters.vision_config(), provider)
    if purpose == "image_page":
        return service((None, None, getattr(cfg, "image_model", "")) if getattr(cfg, "image_enabled", False) else None,
                       provider)
    if purpose == "rerank" and getattr(cfg, "key", "") and getattr(cfg, "embedding", ""):
        return service((None, None, cfg.embedding), provider)
    return service(adapters.llm_config(local_without_key=True), provider)


def _image_for(conn, uid, ref):
    from . import library, storage
    kind, _, ident = ref.partition(":")
    if kind != "src" or not ident or "\0" in ident:
        raise HTTPException(422, "vision_source_required")
    row = conn.execute("SELECT id,kind,title,url,origin,atoms_json,snapshot_hash,owner_id FROM sources "
                       "WHERE id=? AND (owner_id IS NULL OR owner_id=?)", (ident, uid)).fetchone()
    if row is None:
        raise HTTPException(404, "source_not_found")
    ai_visibility.assert_ai_allowed(conn, uid, source_ids=[ident], detail="source_not_found")
    try:
        atoms = json.loads(row["atoms_json"])
    except (ValueError, TypeError):
        atoms = []
    key = next((a.get("_image_key") for a in atoms if isinstance(a, dict) and a.get("image_id")
                and isinstance(a.get("_image_key"), str)), None)
    if not key:
        raise HTTPException(422, "vision_unavailable")
    try:
        data = b"".join(storage.read(key))
    except HTTPException:
        raise HTTPException(404, "image_not_found") from None
    return dict(row), data, library.snapshot(dict(row))


def material(conn, uid, data, target):
    """Build the exact outbound description a preview describes, with zero calls and zero quota."""
    purpose = data.purpose
    query = (data.query or "").strip()
    if purpose == "search_answer":
        from . import explore
        if not query:
            raise HTTPException(422, "q_required")
        _, citations, _ = explore.search_context(conn, uid, query, data.scope, configured=False)
        return build_outbound(purpose=purpose, target=target, texts=sorted(c["passage"] for c in citations),
                              version="live_index")
    if purpose == "agent":
        from . import agent, explore
        if not query:
            raise HTTPException(422, "q_required")
        source = data.source or "library"
        if source == "library" and (data.upload_ids or data.grant_ids):
            raise HTTPException(422, "invalid_source")
        if source == "upload" and (not data.upload_ids or data.grant_ids):
            raise HTTPException(422, "invalid_source")
        if source == "folder" and (not data.grant_ids or data.upload_ids):
            raise HTTPException(422, "invalid_source")
        roots, _cleanup = agent.roots_for(uid, source, data.upload_ids, data.grant_ids)
        citations = []
        if source == "library":
            _, citations, _ = explore.search_context(conn, uid, query, data.scope, configured=False)
        prompt = agent.build_prompt(query, source, roots, citations, data.web_search)
        return build_outbound(purpose=purpose, target=target, texts=[prompt], version="live_index")
    if purpose == "rerank":
        from . import explore
        if not query:
            raise HTTPException(422, "q_required")
        hits = explore.search(conn, uid, query, 20, data.scope, answer="local", ai=True)
        snippets = [hit["snippet"] for hit in hits]
        return build_outbound(purpose=purpose, target=target, texts=[query, *snippets] if snippets else [],
                              version="live_index")
    if purpose == "concepts" and len(data.source_refs) == 1:
        from . import concepts, library
        resolve_refs(conn, uid, data.source_refs)
        kind, _, ident = data.source_refs[0].partition(":")
        if kind == "doc":
            row = conn.execute("SELECT id,title,markdown,rev FROM documents WHERE id=? AND user_id=? AND kind='note'",
                               (ident, uid)).fetchone()
            if row is None:
                raise HTTPException(404, "source_not_found")
            messages = concepts.extract_messages(row, concepts._blocks(row, ident))
            version = str(row["rev"])
        else:
            row = conn.execute("SELECT id,kind,title,url,origin,atoms_json,snapshot_hash,owner_id FROM sources"
                               " WHERE id=? AND (owner_id IS NULL OR owner_id=?)", (ident, uid)).fetchone()
            if row is None:
                raise HTTPException(404, "source_not_found")
            atoms = json.loads(row["atoms_json"])
            if row["origin"] == "image" or (atoms and all(a.get("kind") == "image" for a in atoms)):
                raise HTTPException(422, "vision_source_required")
            messages = concepts.extract_messages(row, concepts._blocks(row, None))
            version = library.snapshot(dict(row))
        return describe(messages, purpose=purpose, target=target, version=version)
    if purpose == "tts" and data.text is not None:
        if not data.text.strip():
            raise HTTPException(422, "text_required")
        return build_outbound(purpose=purpose, target=target, texts=[data.text],
                              speech_chars=len(data.text), version="inline")
    if purpose == "vision":
        if data.annotation_id:
            from . import annotations, storage
            row = annotations._one((conn, {"id": uid}), data.annotation_id)
            ai_visibility.assert_ai_allowed(conn, uid, source_ids=[row["source_id"]], node_ids=[row["node_id"]],
                                            detail="annotation_not_found")
            if not row["image_key"]:
                raise HTTPException(422, "vision_unavailable")
            if not query:
                raise HTTPException(422, "text_required")
            image = b"".join(storage.read(row["image_key"]))
            instruction = "针对学生问题，用本次选文举例讲解。没有图片时不能声称看过图片。资料不足时请学生补充。"
            messages = prompts._messages(instruction, question=query, excerpt=row["quote"])
            from . import adapters
            adapters.attach_image(messages, image, "image/" + row["image_key"].rsplit(".", 1)[-1])
            return describe(messages, purpose=purpose, target=target, images=[len(image)],
                            version="annotation:" + data.annotation_id)
        if not data.source_refs:
            raise HTTPException(422, "source_refs_required")
        row, image, snapshot = _image_for(conn, uid, data.source_refs[0])
        return describe(vision_messages(row), purpose=purpose, target=target, images=[len(image)],
                        version="src_rev:" + snapshot[:12])
    if data.source_refs:
        from . import bailian_ai, studio
        version = resolve_refs(conn, uid, data.source_refs)
        cfg = bailian_ai.settings()
        material_texts, _meta = studio._context((conn, {"id": uid}), data.source_refs,
                                                query, cfg.studio_context_limit)
        speech = sum(len(t) for t in material_texts.values()) if purpose == "tts" else 0
        return build_outbound(purpose=purpose, target=target, texts=list(material_texts.values()),
                              speech_chars=speech, version=version)
    if query:
        from . import explore
        _, citations, _ = explore.search_context(conn, uid, query, data.scope, configured=False)
        return build_outbound(purpose=purpose, target=target, texts=sorted(c["passage"] for c in citations),
                              version="live_index")
    raise HTTPException(422, "source_refs_required")


class Preview(BaseModel, extra="forbid"):
    purpose: str = Field(pattern=r"^(?:" + "|".join(PURPOSES) + r")$")
    source_refs: list[str] = Field(default_factory=list, max_length=50)
    target: str | None = Field(None, max_length=200)
    query: str | None = Field(None, max_length=3000)
    scope: Literal["all", "source", "node", "document", "annotation"] = "all"
    text: str | None = Field(None, max_length=1500)
    annotation_id: str | None = Field(None, min_length=1, max_length=128)
    source: Literal["library", "upload", "folder"] | None = None
    upload_ids: list[str] = Field(default_factory=list, max_length=8)
    grant_ids: list[str] = Field(default_factory=list, max_length=8)
    web_search: bool = False


@router.post("/outbound-preview")
def outbound_preview(data: Preview, ctx=Depends(db.session_ctx)):
    """Zero model calls and zero quota: only measure what an execution would send."""
    conn, user = ctx
    if data.target is not None:
        _check_target(data.target)
    if data.annotation_id is not None and data.purpose != "vision":
        raise HTTPException(422, "invalid_request")
    if data.purpose != "agent" and (data.source is not None or data.upload_ids or data.grant_ids
                                    or data.web_search):
        raise HTTPException(422, "invalid_request")
    target = data.target if data.target is not None else target_for(data.purpose)
    outbound = material(conn, user["id"], data, target)
    return {"context_hash": outbound["context_hash"], "chars": outbound["chars"], "images": outbound["images"],
            "image_bytes": outbound["image_bytes"], "speech_chars": outbound["speech_chars"],
            "service": outbound["service"], "purpose": outbound["purpose"], "version": outbound["version"]}
