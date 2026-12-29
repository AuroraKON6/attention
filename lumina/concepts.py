"""Preview teaching concepts without scheduling anything until the reader opts in."""

import json
import re
from typing import Annotated

from fastapi import APIRouter, Depends, HTTPException, Query
from pydantic import BaseModel, Field, StringConstraints, model_validator

from . import adapters, ai_visibility, article, bailian_ai, db, entitlements, image_concepts, library, origin, outbound, prompts, sources_v3, study_context

router = APIRouter(prefix="/v3/ai")
Label = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=80,
                                         pattern=r"^[^\x00\r\n]+$")]


class Target(BaseModel, extra="forbid", strict=True):
    doc_id: str | None = Field(None, min_length=1)
    source_id: str | None = Field(None, min_length=1)
    context_hash: str | None = Field(None, pattern=r"^[0-9a-f]{64}$")

    @model_validator(mode="after")
    def one_target(self):
        if bool(self.doc_id) == bool(self.source_id):
            raise ValueError("one_target_required")
        return self

    def resolve(self, ctx):
        if self.doc_id:
            return study_context.note_context(ctx, self.doc_id)
        row = library.sources(ctx, self.source_id)
        if row is None:
            raise HTTPException(404, "source_not_found")
        ai_visibility.assert_ai_allowed(ctx[0], ctx[1]["id"], source_ids=[self.source_id],
                                        detail="source_not_found")
        return row


class Concept(BaseModel, extra="forbid", strict=True, str_strip_whitespace=True):
    title: Label
    summary: str = Field(min_length=1, max_length=600, pattern=r"^[^\x00]+$")
    tags: list[Label] = Field(max_length=8)


class Extraction(BaseModel, extra="forbid", strict=True):
    concepts: list[Concept] = Field(min_length=0, max_length=200)


class Enrollment(Target):
    concepts: list[Concept] = Field(min_length=1, max_length=200)


def _blocks(row, doc):
    if doc:
        return article.markdown(row["markdown"])
    atoms = json.loads(row["atoms_json"])
    if row["kind"] in ("text", "markdown"):
        return article.markdown("\n\n".join(a["body"] for a in atoms))
    return [dict(kind=a.get("kind", "paragraph"), level=a.get("level"), text=a["body"]) for a in atoms]


def _headings(blocks):
    cards = {}
    for i, block in enumerate(blocks):
        if block["kind"] != "heading" or block.get("level") not in (1, 2, 3):
            continue
        title = block["text"].strip()
        if not title or len(title) > 80 or "\n" in title:
            continue
        following = blocks[i + 1] if i + 1 < len(blocks) else None
        summary = (following["text"][:180] if following and following["kind"] in ("paragraph", "quote")
                   else title)
        cards[title] = Concept(title=title, summary=summary, tags=[])
        if len(cards) == 200:
            break
    return list(cards.values())


def _material(blocks):
    text = "\n\n".join(("#" * (b.get("level") or 1) + " " if b["kind"] == "heading" else "") + b["text"]
                       for b in blocks)
    if len(text) <= 24000:
        return text
    # Sample six windows across long notes, including the final section.
    starts = ((len(text) - 4000) * i // 5 for i in range(6))
    return "\n[…]\n".join(text[start:start + 4000] for start in starts)


def extract_messages(row, blocks):
    return prompts._messages(
        "仅根据材料按实际密度提炼 0 到 200 个相互独立、值得学习和迁移的核心知识点"
        "（有多少提多少，不强凑也不过度遗漏；材料过短或无明确概念返回空数组 []，切勿编造）。"
        "用中文简述原理、条件或因果。"
        "禁止把目录提示、文件路径、操作步骤、命令、任务清单当作知识点。不得编造。"
        '只输出严格 JSON 对象 {"concepts":[{"title":"概念名","summary":"一两句解释","tags":["主题"]}]}。'
        "标题不超过 40 字，摘要不超过 180 字，每项最多 5 个短标签，禁止额外字段。",
        title=row["title"], material=_material(blocks))


def concept_version(ctx, target, row):
    if target.doc_id:
        doc_row = ctx[0].execute("SELECT rev FROM documents WHERE id=? AND user_id=?",
                                 (target.doc_id, ctx[1]["id"])).fetchone()
        return str(doc_row["rev"]) if doc_row else ""
    return library.snapshot(row)


@router.post("/extract-concepts")
def extract(target: Target, limit: int | None = Query(None, ge=1, le=200), ctx=Depends(db.session_ctx)):
    row = target.resolve(ctx)
    ai_visibility.assert_ai_allowed(ctx[0], ctx[1]["id"], doc_ids=[target.doc_id], source_ids=[target.source_id],
                                    detail="note_not_found" if target.doc_id else "source_not_found")
    if target.source_id:
        atoms = json.loads(row["atoms_json"])
        if row["origin"] == "image" or (atoms and all(atom.get("kind") == "image" for atom in atoms)):
            return image_concepts.extract(ctx, row, limit, target.context_hash)
    blocks = _blocks(row, target.doc_id)
    cfg = bailian_ai.settings()
    if not (cfg.key and cfg.chat):
        concepts = _headings(blocks)
        return dict(mode="local", concepts=concepts[:limit] if limit else concepts)
    if not blocks:
        raise HTTPException(422, "no_course_content")
    messages = extract_messages(row, blocks)
    version = concept_version(ctx, target, row)
    config = adapters.llm_config()
    sent = outbound.describe(messages, purpose="concepts",
                             target=outbound.service(config, getattr(cfg, "provider", "")), version=version)
    outbound.check(target.context_hash, sent)
    entitlements.reserve_model(ctx[0], ctx[1]["id"])
    outbound.record(ctx[1]["id"], sent)
    raw = adapters.chat_text(messages, json_object=True)
    try:
        result = Extraction.model_validate_json(raw)
        titles = {c.title.casefold() for c in result.concepts}
        if len(titles) != len(result.concepts) or any(re.search(
                r"^(?:请先读|工作目录|操作步骤|第[一二三四五六七八九十\d]+步|目录$)|(?:^|[\s：])(?:/|[a-z]:\\)", t)
                for t in titles):
            raise ValueError("invalid_title")
        if any(key and key in result.model_dump_json() for key in (cfg.key, cfg.speech_key)):
            raise ValueError("invalid_content")
    except ValueError:
        raise adapters.AdapterError("invalid_concepts") from None
    return dict(mode="model", concepts=result.concepts[:limit] if limit else result.concepts)


@router.post("/concepts/review", status_code=201)
def review(payload: Enrollment, ctx=Depends(db.session_ctx)):
    # A private collection keeps original highlights, body text and review progress intact.
    title = "复习 · " + payload.resolve(ctx)["title"]
    blocks = [article.block(i, "paragraph", c.title if c.title == c.summary else f"{c.title}：{c.summary}")
              for i, c in enumerate(payload.concepts)]
    atoms = sources_v3.article_atoms(blocks, title)
    for atom, card in zip(atoms, payload.concepts):
        atom.update(concept_key=card.title, tags=card.tags)
    origin.derive(ctx[0], ctx[1]["id"], atoms, source_id=payload.source_id, doc_id=payload.doc_id)
    _, sid = sources_v3.save_snapshot(ctx, "article", title, atoms, review=True)
    return dict(source_id=sid, enrolled=len(atoms))
