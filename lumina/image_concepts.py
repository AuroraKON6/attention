"""Single-image vision concept extraction, metered like text extraction."""

from __future__ import annotations

import json
import re

import httpx
from fastapi import HTTPException
from pydantic import BaseModel, Field, StringConstraints
from typing import Annotated

from . import adapters, bailian_ai, entitlements, import_images, library, outbound, storage

Label = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=80,
                                         pattern=r"^[^\x00\r\n]+$")]


class Concept(BaseModel, extra="forbid", strict=True, str_strip_whitespace=True):
    title: Label
    summary: str = Field(min_length=1, max_length=600, pattern=r"^[^\x00]+$")
    tags: list[Label] = Field(max_length=8)


class Extraction(BaseModel, extra="forbid", strict=True):
    concepts: list[Concept] = Field(min_length=0, max_length=200)


def _image(row):
    atoms = json.loads(row["atoms_json"])
    atom = next((item for item in atoms if item.get("image_id")), None)
    if atom is None:
        raise HTTPException(422, "vision_unavailable")
    key = atom.get("_image_key")
    if not isinstance(key, str) or not key:
        raise HTTPException(404, "image_not_found")
    try:
        data = b"".join(storage.read(key))
    except HTTPException:
        raise HTTPException(404, "image_not_found") from None
    return data, import_images.media_type(key)


def _validate(raw, cfg):
    try:
        result = Extraction.model_validate_json(raw)
        titles = {concept.title.casefold() for concept in result.concepts}
        if len(titles) != len(result.concepts) or any(re.search(
                r"^(?:请先读|工作目录|操作步骤|第[一二三四五六七八九十\d]+步|目录$)|(?:^|[\s：])(?:/|[a-z]:\\)", title)
                for title in titles):
            raise ValueError("invalid_title")
        if any(key and key in result.model_dump_json() for key in (cfg.key, cfg.speech_key)):
            raise ValueError("invalid_content")
        return result
    except ValueError:
        raise adapters.AdapterError("invalid_concepts") from None


def extract(ctx, row, limit=None, context_hash=None):
    vision = adapters.vision_config()
    if vision is None:
        raise HTTPException(422, "vision_unavailable")
    data, mime = _image(row)
    messages = outbound.vision_messages(row)
    adapters.attach_image(messages, data, mime)
    cfg = bailian_ai.settings()
    sent = outbound.describe(messages, purpose="vision", target=outbound.service(vision, getattr(cfg, "provider", "")),
                             images=[len(data)], version="src_rev:" + library.snapshot(row)[:12])
    outbound.check(context_hash, sent)
    entitlements.reserve_model(ctx[0], ctx[1]["id"])
    outbound.record(ctx[1]["id"], sent)
    try:
        request = adapters._chat_request(vision, messages, False)
        request["json"]["response_format"] = {"type": "json_object"}
        raw = adapters._message(httpx.post(**request, timeout=45))
    except (httpx.HTTPError, httpx.InvalidURL, KeyError, IndexError, TypeError, ValueError, AttributeError):
        raise adapters.AdapterError("llm_upstream_failed") from None
    result = _validate(raw, cfg)
    concepts = result.concepts[:limit] if limit else result.concepts
    return dict(mode="model", concepts=concepts)
