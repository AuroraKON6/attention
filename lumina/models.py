"""Pydantic request and realtime event boundaries."""

from __future__ import annotations

from typing import Any, Literal

from pydantic import BaseModel, Field, model_validator

class Persona(BaseModel):
    name: str
    style: str


class Avatar(BaseModel):
    vrm_url: str
    voice_id: str
    persona: Persona


class MePatch(BaseModel):
    avatar: Avatar


class SourceIn(BaseModel, extra="forbid"):
    kind: Literal["course", "markdown", "text"]
    title: str | None = None
    url: str | None = None
    text: str | None = None
    requires: dict[str, list[str]] | None = None
    vod_manifest_url: str | None = None

    @model_validator(mode="after")
    def _needs_url_or_text(self) -> "SourceIn":
        if self.url and self.kind != "course":
            raise ValueError("public_url_requires_course")
        if not (self.url or (self.text and self.text.strip())):
            raise ValueError("url_or_text_required")
        return self


class BodyIn(BaseModel, extra="forbid"):
    body: str


class AnnotationIn(BaseModel):
    quote: str
    text: str


class DiffIn(BaseModel):
    selection: str


class DiffAcceptIn(BaseModel):
    preview_id: str


class VoiceIn(BaseModel):
    limit: int = Field(20, ge=1, le=100)


class RateIn(BaseModel):
    rating: int | None = Field(None, ge=1, le=4)
    session_id: str | None = None
    transcript: str | None = None
    seconds: int | None = Field(None, gt=0, lt=2**63, strict=True)
    attempt_id: str | None = Field(None, strict=True, pattern=r"^[A-Za-z0-9_-]{8,64}$")
    expected_rev: int | None = Field(None, ge=0, strict=True)
    intent: Literal["schedule", "extra_practice"] = "schedule"
    practice_kind: Literal["confusion"] | None = None

    @model_validator(mode="after")
    def _exactly_one_mode(self) -> "RateIn":
        voice_parts = (self.session_id, self.transcript, self.seconds)
        if self.rating is not None:
            if any(part is not None for part in voice_parts):
                raise ValueError("rating_and_voice_are_exclusive")
        elif not (self.session_id and self.transcript is not None and self.seconds):
            raise ValueError("rating_or_voice_required")
        # Idempotent retries always carry the same attempt and the revision they expect.
        if (self.attempt_id is None) != (self.expected_rev is None):
            raise ValueError("attempt_and_expected_rev_together")
        if self.intent == "extra_practice" and self.attempt_id is None:
            raise ValueError("extra_practice_requires_attempt")
        if self.intent == "schedule" and self.practice_kind is not None:
            raise ValueError("practice_kind_requires_extra_practice")
        return self


class Envelope(BaseModel):
    v: Literal[1] = 1
    session_id: str
    turn_id: str = ""  # an untargeted barge_in addresses the active turn
    seq: int
    ts_ms: int
    type: Literal["player_tick", "player_paused", "text_selected", "barge_in", "user_utterance", "study_ask", "section_end"]
    payload: dict[str, Any] = Field(default_factory=dict)
