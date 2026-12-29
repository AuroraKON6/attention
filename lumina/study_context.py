"""Tutor context and voluntary section recall on an original atom."""

import json
import re
from typing import Literal

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel, Field, model_validator

from . import adapters, ai_visibility, anchors, annotations, bailian_ai, db, entitlements, notes, prompts, reviews, storage

router = APIRouter(prefix="/v3")


class Input(BaseModel, strict=True, extra="forbid"):
    input: Literal["voice", "text"]
    seconds: int | None = Field(None, gt=0, lt=2**63)

    @model_validator(mode="after")
    def duration(self):
        if (self.input == "voice") != (self.seconds is not None):
            raise ValueError("invalid_seconds")
        return self


class Question(Input):
    text: str = Field(pattern=r"\S")
    annotation_id: str | None = None
    model: str | None = Field(None, min_length=1, max_length=80)


class ChatTurn(BaseModel, strict=True, extra="forbid"):
    role: Literal["user", "assistant"]
    content: str = Field(min_length=1, max_length=4000, pattern=r"\S")


class NoteQuestion(Input):
    doc_id: str = Field(min_length=1)
    selection: str | None = Field(None, max_length=60000, pattern=r"\S")
    history: list[ChatTurn] | None = Field(None, max_length=10)
    text: str = Field(max_length=3000, pattern=r"\S")
    model: str | None = Field(None, min_length=1, max_length=80)
    attempt: str | None = Field(None, min_length=3, max_length=3000, pattern=r"\S")
    follow_ups: int = Field(0, ge=0, le=50)
    next_step_only: bool = False


def attempt_sentences(attempt: str) -> list[str]:
    """The learner's own understanding: exactly three non-empty sentences, 3..3000 characters."""
    return [part.strip() for part in re.split(r"[。！？!?；;\n]+", attempt) if part.strip()]


def note_context(ctx, doc_id):
    """A note for tutor/ICAP/Studio context; an AI-locked note is refused by the one server guard."""
    row = ctx[0].execute("SELECT title,markdown FROM documents WHERE id=? AND user_id=? AND kind='note'",
                         (doc_id, ctx[1]["id"])).fetchone()
    if not row:
        raise HTTPException(404, "note_not_found")
    ai_visibility.assert_ai_allowed(ctx[0], ctx[1]["id"], doc_ids=[doc_id], detail="note_not_found")
    return row


class Section(BaseModel, strict=True, extra="forbid"):
    source_id: str
    node_id: str


def _resolve_model(config, model, *, vision: bool):
    allowed = {item["id"] for item in bailian_ai.settings().chat_models}
    if model not in allowed:
        raise ValueError("invalid_model")
    return config if vision else (config[0], config[1], model)


def prepare(ctx, event, payload):
    image, seconds, query, model = None, None, "", None
    step_only = False
    if event == "section_end":
        section = Section.model_validate(payload)
        settings = ctx[0].execute("SELECT settings_json FROM users WHERE id=?", (ctx[1]["id"],)).fetchone()
        ai_visibility.assert_ai_allowed(ctx[0], ctx[1]["id"], source_ids=[section.source_id],
                                        detail="source_not_found")
        unit = anchors.load(ctx, section.source_id)[1].get(section.node_id)
        allowed = json.loads(settings["settings_json"]).get("recall", True)
        if not allowed or not unit or unit["ordinal"] < 0 or not unit["body"].strip():
            raise ValueError("invalid_section")
        context = dict(section.model_dump(), locator=unit["locator"])
        excerpt = unit["body"]
        instruction = "只提一道需要学生把本节原理迁移到新情境的问题，不给答案。"
        local = f"把「{notes.first_sentence(excerpt)[:100]}」用在一个新例子里，改变一个条件后，结果会怎样？"
    elif "doc_id" in payload:
        note = NoteQuestion.model_validate(payload)
        model = note.model
        body = note_context(ctx, note.doc_id)["markdown"]
        selected = (note.selection or "").replace("\r\n", "\n").replace("\r", "\n")
        if selected and selected not in body.replace("\r\n", "\n").replace("\r", "\n"):
            raise ValueError("invalid_selection")
        excerpt = selected or body[:60000]
        context = dict(doc_id=note.doc_id)
        query, seconds = note.text, note.seconds
        step_only = prompts.degrade(consecutive=note.follow_ups, next_step_only=note.next_step_only)
        if note.attempt is not None and len(attempt_sentences(note.attempt)) != 3:
            raise ValueError("invalid_attempt")
        instruction = ("依据这段笔记用中文回答学生的问题。按要求讲解、总结或出自测题，"
                       "优先说明原因并举例。笔记可能被截断，证据不足时直说。")
        local = (f"笔记里写道「{excerpt[:180]}」。试用自己的话解释核心观点，再举一个例子检验它。"
                 if excerpt.strip() else "先写下想讨论的内容，再选中一段提问吧。")
        if note.attempt is not None:
            local = (f"原文是「{excerpt[:160]}」。先保留你的三句理解，再对照遗漏的条件和可能的反例。")
    else:
        fields = payload.copy()
        if "annotation_id" in fields:
            ask = Question.model_validate(fields)
            if not ask.annotation_id:
                raise ValueError("missing_annotation")
            data, unit, image = annotations.resolve(ctx, ask.annotation_id)
        else:
            data = {k: fields.pop(k) for k in annotations.Selection.model_fields if k in fields}
            selection = annotations.Selection.model_validate(data)
            unit = selection.resolve(ctx)
            data = selection.model_dump()
            ask = Question.model_validate(fields)
        ai_visibility.assert_ai_allowed(ctx[0], ctx[1]["id"], source_ids=[data["source_id"]],
                                        node_ids=[data["node_id"]],
                                        detail="annotation_not_found" if ask.annotation_id else "source_not_found")
        model = ask.model
        seconds, query = ask.seconds, ask.text
        loc = {k: v for k, v in data["anchor"].items() if k not in ("v", "snapshot_hash")}
        context = dict(source_id=data["source_id"], node_id=data["node_id"], locator=loc)
        if ask.annotation_id:
            context["annotation_id"] = ask.annotation_id
        excerpt = data["quote"]
        if not excerpt and "cue_index" in loc:
            excerpt = next(c["text"] for c in unit["cues"] if c["cue_index"] == loc["cue_index"])
        instruction = "针对学生问题，用本次选文举例讲解。没有图片时不能声称看过图片。资料不足时请学生补充。"
        local = (f"选文是「{excerpt[:180]}」。试着找出其中的条件和结论，再用一个反例检验它们。"
                 if excerpt else "这个时间点没有选文，请补充你想问的内容。")
    vision_cfg = adapters.vision_config() if image else None
    used_vision = bool(vision_cfg)
    config = vision_cfg
    instruction = prompts.STEP_ONLY if step_only else instruction
    messages = prompts._messages(instruction, question=query, excerpt=excerpt)
    if "doc_id" in context and payload.get("attempt") is not None:
        # The original text and the learner's three sentences travel as separate message segments.
        system = prompts.ATTEMPT_REVIEW + (prompts.STEP_ONLY if step_only else "")
        messages = [*prompts._messages(system)[:1], prompts.data_message(original=excerpt),
                    prompts.data_message(attempt=payload["attempt"])]
    if config:
        adapters.attach_image(messages, b"".join(storage.read(image)), "image/" + image.rsplit(".", 1)[1])
    elif image and not excerpt:
        raise HTTPException(422, "vision_unavailable")
    elif "doc_id" in context:
        messages[1:1] = [turn.model_dump() for turn in note.history or []]
        config = adapters.llm_config(local_without_key=True)
    else:
        config = adapters.llm_config()
    if model and config:
        config = _resolve_model(config, model, vision=used_vision)
    return seconds, (context, messages, local, config)


class Recall(Input):
    node_id: str
    answer: str = Field(pattern=r"\S")


class Enroll(BaseModel, extra="forbid"):
    node_id: str


def _unit(ctx, nid):
    row = notes.node_row(ctx[0], ctx[1]["id"], nid)
    return anchors.load(ctx, row["source_id"])[1][nid]


@router.post("/recalls", status_code=201)
def recall(data: Recall, ctx=Depends(db.session_ctx)):
    body = _unit(ctx, data.node_id)["body"]
    if not body.strip():
        raise HTTPException(422, "empty_reference")
    if (data.seconds and not entitlements.is_ai_unlimited(ctx[1]["id"])
            and data.seconds > ctx[1]["voice_limit_sec"] - ctx[1]["voice_used_sec"]):
        raise HTTPException(429, "quota_exceeded")
    result = reviews._apply(ctx[0], ctx[1]["id"], data.node_id, data, body)
    feedback = "试用另一个例子解释适用条件。" if result["rating"] >= 3 else "请对照原文补充关键条件和结论。"
    return dict(rating=result["rating"], feedback=result.get("feedback", feedback),
                grader="model" if "feedback" in result else "local", next_review_at=result["node"]["next_review_at"])


@router.post("/reviews/enroll")
def enroll(data: Enroll, ctx=Depends(db.session_ctx)):
    conn, user = ctx
    _unit(ctx, data.node_id)
    with db.tx(conn, user["id"]):
        changed = conn.execute("UPDATE nodes SET review_enabled=1 WHERE user_id=? AND id=? AND review_enabled=0",
                               (user["id"], data.node_id)).rowcount
        row = notes.node_row(conn, user["id"], data.node_id)
    return dict(node_id=data.node_id, review_enabled=True, enrolled=bool(changed), next_review_at=row["next_review_at"])
