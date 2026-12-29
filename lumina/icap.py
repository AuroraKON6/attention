"""Ephemeral note explanations and recall feedback. Only explicit enrollment writes a card."""

from contextlib import aclosing
import json
from typing import Literal

from fastapi import APIRouter, Depends
from fastapi.responses import StreamingResponse
from pydantic import BaseModel, Field, field_validator

from . import adapters, ai_visibility, article, bailian_ai, db, entitlements, explore, origin, outbound, prompts, sources_v3, study_context

router = APIRouter(prefix="/v3/documents/{doc_id}")


class Gloss(BaseModel, strict=True, extra="forbid"):
    selection: str = Field(min_length=1, max_length=600, pattern=r"\S")
    passage: str = Field(min_length=1, max_length=2400, pattern=r"\S")
    mode: Literal["explain", "simpler", "deeper", "example", "compare"] = "explain"
    previous: str | list[dict] | None = None
    compare_with: str | None = Field(None, max_length=200)
    stream: bool = False

    @field_validator("previous")
    @classmethod
    def bounded(cls, value):
        text = json.dumps(value, ensure_ascii=False, separators=(",", ":")) if isinstance(value, list) else value
        if text and len(text) > 4000:
            raise ValueError("history_too_long")
        return value


class Topic(BaseModel, strict=True, extra="forbid"):
    topic: str = Field(min_length=1, max_length=120, pattern=r"\S")

    @field_validator("*")
    @classmethod
    def no_null_bytes(cls, value):
        # A recall may become a PostgreSQL text value when the student opts in.
        if isinstance(value, str) and "\0" in value:
            raise ValueError("invalid_text")
        return value


class Recall(Topic):
    section_text: str = Field(min_length=1, max_length=4000, pattern=r"\S")
    answer: str = Field(min_length=1, max_length=2500, pattern=r"\S")
    enroll_fsrs: bool = False


class Enrollment(Topic):
    summary: str = Field(min_length=1, max_length=4000, pattern=r"\S")


class Grade(BaseModel, strict=True, extra="forbid", str_strip_whitespace=True):
    verdict: Literal["holds", "partly", "reconsider"]
    feedback: str = Field(min_length=1)
    follow_up: str | None


_LABELS = {"holds": ("✓", "对得上"), "partly": ("≈", "对了一半"), "reconsider": ("?", "再想想")}
_GOALS = {
    "explain": "用 60–140 字讲清底层机制、为什么如此，或作者跳过没写的推理一步。",
    "simpler": "只补一层更生活化的直觉类比，50–110 字。",
    "deeper": "只向底层推进一层，讲清前提条件、边界失效情形或数学、工程本质，80–150 字。",
    "example": "只给 1 个有数字或真实场景的具体微型例子，60–130 字。",
    "compare": "把 selection 与 compare_with（留空时选段落中最易混淆的相邻概念）对比，"
               "只点出 1 个核心分水岭，60–130 字。",
}
_STYLE = (
    "结合 passage 解释 selection。直接用中文纯文本，可少量使用行内 $...$ 或 **...**。"
    "不重复 previous 已讲内容。严禁把词条重复成标题、改写复述原段、结尾反问、"
    "点评或改写用户笔记的措辞，不要寒暄或大段列表。"
)
_RECALL = (
    "仅根据 section_text 检查学生自己写的 answer 是否抓住 topic 的机制与条件，接受同义表达。"
    "严禁替学生重写、润色、代写或给出标准答案段落。用 2–4 句温和克制的中文指出哪部分抓准、"
    "哪一环机制漏了或说反了。只返回严格 JSON 对象，禁止其他字段、代码围栏。"
    '格式为 {"verdict":"holds","feedback":"点评","follow_up":null}。'
    "verdict 只能是 holds（对得上）、partly（对了一半）或 reconsider（再想想）。"
    "holds 时 follow_up 为 null 或 1 句延伸思考，其他两档必须给 1 句精准追问，引导学生自己补全。"
)


def _prepare(ctx, doc_id):
    study_context.note_context(ctx, doc_id)
    ai_visibility.assert_ai_allowed(ctx[0], ctx[1]["id"], doc_ids=[doc_id],
                                    detail="note_not_found")  # locked notes never reach a model
    cfg = bailian_ai.settings()
    config = adapters.llm_config() if cfg.key and cfg.chat else None
    if config:
        entitlements.reserve_model(ctx[0], ctx[1]["id"])
    return config, tuple(key for key in (cfg.key, cfg.speech_key) if key)


def _sent(ctx, messages, config):
    """Redacted audit entry for what leaves for a gloss/recall; nothing is recorded when the answer is local."""
    if config:
        provider = getattr(bailian_ai.settings(), "provider", "")
        outbound.record(ctx[1]["id"], outbound.describe(messages, purpose="icap",
                                                         target=outbound.service(config, provider)))


def _local_gloss(data):
    context = data.passage.replace(data.selection, "…", 1).strip()
    hint = {
        "explain": "先找出这一步的前提，再沿着原文找它带来的结果。",
        "simpler": "先把前提想成开关，观察它开和关时结果有什么变化。",
        "deeper": "试着撤掉一个必要条件，定位推理最先失效的一步。",
        "example": "选一个熟悉的场景，给条件填入具体数字，再推一次结果。",
        "compare": "与「" + (data.compare_with or "相邻概念")[:35] + "」放在同一场景里，只比较各自的成立条件。",
    }
    return f"本地提示 · 结合「{context[:50]}」理解「{data.selection[:40]}」。{hint[data.mode]}"


def _checked(text, keys):
    if not text or not text.strip() or any(key in text for key in keys):
        raise adapters.AdapterError("invalid_gloss")
    return text


def _event(name, **data):
    return f"event: {name}\ndata: {json.dumps(data, ensure_ascii=False)}\n\n"


class _Stream(StreamingResponse):
    async def stream_response(self, send):
        # A broken send can leave the generator suspended at yield, outside __anext__.
        async with aclosing(self.body_iterator):
            await super().stream_response(send)


async def _events(data, messages, config, keys):
    try:
        text = ""
        if not config:
            text = _checked(_local_gloss(data), keys)
            yield _event("delta", text=text)
        else:
            pending = ""
            async with aclosing(adapters.stream_chat_text(messages, config)) as stream:
                async for chunk in stream:
                    pending += chunk
                    if any(key in pending for key in keys):
                        raise adapters.AdapterError("invalid_gloss")
                    # Hold only suffixes that could become a credential in the next delta.
                    keep = max((n for key in keys for n in range(1, min(len(key), len(pending) + 1))
                                if pending.endswith(key[:n])), default=0)
                    safe, pending = pending[:len(pending) - keep], pending[len(pending) - keep:]
                    if safe:
                        text += safe
                        yield _event("delta", text=safe)
            if pending:
                text += pending
                yield _event("delta", text=pending)
        yield _event("done", mode="model" if config else "local", gloss_mode=data.mode, text=_checked(text, keys))
    except adapters.AdapterError:
        yield _event("error", detail="upstream_failed")


@router.post("/gloss")
def gloss(doc_id: str, data: Gloss, ctx=Depends(db.session_ctx)):
    config, keys = _prepare(ctx, doc_id)
    messages = prompts._messages(_STYLE + _GOALS[data.mode], **data.model_dump(exclude={"stream"}))
    _sent(ctx, messages, config)
    if data.stream:
        return _Stream(_events(data, messages, config, keys), media_type="text/event-stream",
                       headers={"X-Accel-Buffering": "no"})
    text = adapters.chat_text(messages) if config else _local_gloss(data)
    return dict(mode="model" if config else "local", gloss_mode=data.mode,
                term=_checked(data.selection, keys), text=_checked(text, keys))


def _model_grade(data, keys):
    messages = prompts._messages(_RECALL, **data.model_dump(exclude={"enroll_fsrs"}))
    raw = adapters.chat_text(messages, json_object=True)
    try:
        grade = Grade.model_validate(json.loads(raw, object_pairs_hook=prompts._unique))
        if grade.verdict != "holds" and not grade.follow_up:
            raise ValueError
        if any(key in field for key in keys for field in (grade.feedback, grade.follow_up or "")):
            raise ValueError
        return grade
    except (TypeError, ValueError, RecursionError):
        raise adapters.AdapterError("invalid_recall_grade") from None


def _local_grade(data, keys):
    def words(text):
        return dict.fromkeys(word for word, _ in explore._terms(text, False)) or dict.fromkeys(explore.tokens(text))

    reference, answer = words(data.section_text), words(data.answer)
    missed = [word for word in reference if word not in answer]
    coverage = (len(reference) - len(missed)) / max(1, len(reference))
    verdict = "holds" if coverage >= .7 else "partly" if coverage >= .3 else "reconsider"
    feedback = "未接入云端模型，仅按词语覆盖估计，无法判断因果是否准确。"
    hints = "、".join(word[:24] for word in missed[:4])
    lowered = hints.casefold()
    feedback += ("还可对照这些词：" + hints + "。" if hints and not any(k.casefold() in lowered for k in keys)
                 else "请对照原文核实条件与结论。")
    return Grade(verdict=verdict, feedback=feedback, follow_up=None if verdict == "holds" else "这些条件如何影响结果？")


def _enroll(ctx, topic, summary, doc_id=None):
    title = "复述 · " + topic.strip()
    atoms = sources_v3.article_atoms([article.block(0, "paragraph", summary.strip())], title)
    atoms[0]["concept_key"] = topic.strip()
    if doc_id:
        origin.derive(ctx[0], ctx[1]["id"], atoms, doc_id=doc_id)
    _, sid = sources_v3.save_snapshot(ctx, "article", title, atoms, review=True)
    return sid


@router.post("/recall-check")
def check(doc_id: str, data: Recall, ctx=Depends(db.session_ctx)):
    config, keys = _prepare(ctx, doc_id)
    if config:
        _sent(ctx, prompts._messages(_RECALL, **data.model_dump(exclude={"enroll_fsrs"})), config)
    grade = _model_grade(data, keys) if config else _local_grade(data, keys)
    glyph, label = _LABELS[grade.verdict]
    sid = _enroll(ctx, data.topic, data.answer, doc_id) if data.enroll_fsrs and grade.verdict == "holds" else None
    return dict(mode="model" if config else "local", glyph=glyph, label=label,
                enrolled_source_id=sid, **grade.model_dump())


@router.post("/recall-enroll")
def enroll(doc_id: str, data: Enrollment, ctx=Depends(db.session_ctx)):
    study_context.note_context(ctx, doc_id)
    return dict(source_id=_enroll(ctx, data.topic, data.summary, doc_id), enrolled=1)
