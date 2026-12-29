"""Strict v1.2 Studio options, job/patch/outline wire models and call estimates."""
from __future__ import annotations

from typing import Annotated, Any, Literal, Union
from pydantic import BaseModel, Field, StringConstraints, field_validator, model_validator

StudioKind = Literal["audio", "slides", "video", "mindmap", "report", "flashcards", "quiz",
                     "infographic", "website", "comic"]
JobMode = Literal["generate", "draft", "outline"]
Language = Annotated[str, Field(min_length=2, max_length=32, pattern=r"^[A-Za-z]{2,3}(?:-[A-Za-z0-9]{2,8})*$")]
Ref = Annotated[str, Field(pattern=r"^(?:doc|src):[^\s:\x00]{1,128}$")]
SourceId = Annotated[str, Field(min_length=1, max_length=128, pattern=r"^[^\s:\x00]+$")]
Text = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=4000, pattern=r"^[^\x00]+$")]
Title = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=120, pattern=r"^[^\x00]+$")]
Note = Annotated[str, Field(max_length=4000, pattern=r"^[^\x00]*$")]
Prompt = Annotated[str, Field(max_length=500, pattern=r"^[^\x00]*$")]
Layout = Literal["cover", "agenda", "comparison", "metrics", "process", "text_image", "summary"]
ReportTemplate = Literal["learning_overview", "custom", "brief", "guide", "blog", "technical_spec",
                         "runbook", "concept", "problem_solving"]
QuestionType = Literal["single", "multiple", "fill", "short"]
LABELS = {"audio": "音频概览", "slides": "演示文稿", "video": "视频概览", "mindmap": "思维导图",
          "report": "学习报告", "flashcards": "记忆卡片", "quiz": "自测题", "infographic": "信息图",
          "website": "互动网站", "comic": "漫画"}


class Strict(BaseModel, extra="forbid", strict=True, allow_inf_nan=False):
    pass


class AudioOptions(Strict):
    format: Literal["deep", "summary", "immersive"] = "deep"
    duration: Literal["short", "default", "long"] = "default"
    language: Language = "zh-CN"


class SlidesOptions(Strict):
    format: Literal["detailed", "presentation"] = "detailed"
    visual_mode: Literal["editorial", "illustrated"] = "editorial"
    theme: Literal["warm_paper", "charcoal", "academic", "mint"] = "warm_paper"
    page_count: int = Field(8, ge=3, le=20)
    duration_minutes: int | None = Field(None, ge=3, le=60)
    review_outline: bool = False
    use_image_model: bool = True
    language: Language = "zh-CN"


class VideoOptions(Strict):
    format: Literal["brief", "explainer"] = "brief"
    visual_style: Literal["auto", "custom", "classic", "whiteboard", "cute", "anime"] = "auto"
    review_notes: bool = False
    language: Language = "zh-CN"


class MindmapOptions(Strict):
    language: Language = "zh-CN"


class ReportOptions(Strict):
    format: Literal["interactive", "document"] = "interactive"
    template: ReportTemplate = "learning_overview"
    language: Language = "zh-CN"

    @model_validator(mode="after")
    def template_for_format(self):
        if self.format == "interactive" and self.template not in ("learning_overview", "custom"):
            raise ValueError("invalid_template")
        if self.format == "document" and self.template == "learning_overview":
            raise ValueError("invalid_template")
        return self


class FlashcardsOptions(Strict):
    count: Literal["less", "standard", "more"] = "standard"
    difficulty: Literal["easy", "medium", "hard"] = "medium"
    include_images: bool = False
    language: Language = "zh-CN"


class QuizOptions(Strict):
    count: Literal["less", "standard", "more"] = "standard"
    difficulty: Literal["easy", "medium", "hard"] = "medium"
    include_images: bool = False
    question_types: list[QuestionType] = Field(default_factory=lambda: ["single", "multiple"])
    language: Language = "zh-CN"

    @field_validator("question_types")
    @classmethod
    def unique_types(cls, value):
        seen = list(dict.fromkeys(value))
        if not 1 <= len(seen) <= 4:
            raise ValueError("invalid_question_types")
        return seen


class InfographicOptions(Strict):
    orientation: Literal["landscape", "portrait", "square"] = "landscape"
    visual_style: Literal["auto", "cute", "clay", "sketch", "anime"] = "auto"
    detail: Literal["concise", "standard", "detailed"] = "standard"
    use_image_model: bool = True
    language: Language = "zh-CN"


class WebsiteOptions(Strict):
    language: Language = "zh-CN"


class ComicOptions(Strict):
    style: Literal["auto", "watercolor", "manga", "flat", "clay"] = "auto"
    panels: int = Field(4, ge=2, le=8)
    language: Language = "zh-CN"


OPTIONS_BY_KIND: dict[str, type[Strict]] = {
    "audio": AudioOptions, "slides": SlidesOptions, "video": VideoOptions, "mindmap": MindmapOptions,
    "report": ReportOptions, "flashcards": FlashcardsOptions, "quiz": QuizOptions,
    "infographic": InfographicOptions, "website": WebsiteOptions, "comic": ComicOptions}
OptionsUnion = Union[AudioOptions, SlidesOptions, VideoOptions, MindmapOptions, ReportOptions,
                     FlashcardsOptions, QuizOptions, InfographicOptions, WebsiteOptions, ComicOptions]
Options = OptionsUnion


def parse_options(kind: str, value=None):
    cls = OPTIONS_BY_KIND[kind]
    if isinstance(value, cls):
        return value
    if value is None:
        return cls()
    return cls.model_validate(value)


def options_from_config(kind: str, config: dict | None):
    data = {k: v for k, v in (config or {}).items() if k != "instruction"}
    return parse_options(kind, data)


def _instruction(value):
    if value is None:
        return None
    value = value.strip()
    if len(value) > 500:
        raise ValueError("instruction_too_long")
    return value


def merge_refs(source_refs, doc_ids, source_ids) -> list[str]:
    refs = list(dict.fromkeys([*source_refs, *(f"doc:{x}" for x in doc_ids), *(f"src:{x}" for x in source_ids)]))
    if not 1 <= len(refs) <= 50:
        raise ValueError("source_count")
    return refs


class JobRequest(Strict):
    studio_kind: StudioKind
    context_hash: str | None = Field(None, pattern=r"^[0-9a-f]{64}$")
    mode: JobMode = "generate"
    source_refs: list[Ref] = Field(default_factory=list, max_length=50)
    source_ids: list[SourceId] = Field(default_factory=list, max_length=50)
    doc_ids: list[SourceId] = Field(default_factory=list, max_length=50)
    title: Title | None = None
    instruction: str | None = None
    options: OptionsUnion | None = None

    @model_validator(mode="before")
    @classmethod
    def parse_kind_options(cls, data):
        if isinstance(data, dict) and "studio_kind" in data:
            kind = data["studio_kind"]
            if kind in OPTIONS_BY_KIND:
                raw = data.get("options")
                if raw is None:
                    raw = OPTIONS_BY_KIND[kind]()
                elif isinstance(raw, dict):
                    raw = parse_options(kind, raw)
                data = {**data, "options": raw}
        return data

    @model_validator(mode="after")
    def validate_request(self):
        if self.options is None:
            self.options = parse_options(self.studio_kind)
        elif not isinstance(self.options, OPTIONS_BY_KIND[self.studio_kind]):
            raise ValueError("options_kind_mismatch")
        self.instruction = _instruction(self.instruction)
        self.source_refs = merge_refs(self.source_refs, self.doc_ids, self.source_ids)
        return self

    def refs(self) -> list[str]:
        return list(self.source_refs)


class RenderRequest(Strict):
    base_rev: int = Field(ge=0)
    context_hash: str | None = Field(None, pattern=r"^[0-9a-f]{64}$")


class ConfigPatch(Strict):
    base_rev: int = Field(ge=0)
    title: Title | None = None
    instruction: str | None = None
    options: dict[str, Any] | None = None
    source_refs: list[Ref] | None = Field(None, max_length=50)
    source_ids: list[SourceId] | None = Field(None, max_length=50)
    doc_ids: list[SourceId] | None = Field(None, max_length=50)

    @model_validator(mode="after")
    def trim_instruction(self):
        if "instruction" in self.model_fields_set:
            self.instruction = _instruction(self.instruction)
        return self

    def has_sources(self) -> bool:
        return any(k in self.model_fields_set for k in ("source_refs", "doc_ids", "source_ids"))

    def refs(self) -> list[str]:
        return merge_refs(self.source_refs if self.source_refs is not None else [],
                          self.doc_ids if self.doc_ids is not None else [],
                          self.source_ids if self.source_ids is not None else [])


class OutlineSlide(Strict):
    id: Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=64, pattern=r"^[^\x00]+$")]
    title: Text
    bullets: list[Text] = Field(min_length=1, max_length=8)
    layout: Layout
    visual_prompt: Prompt = ""
    speaker_note: Note = ""


class SlideOutline(Strict):
    subtitle: Text
    slides: list[OutlineSlide] = Field(min_length=3, max_length=20)

    @model_validator(mode="after")
    def unique_ids(self):
        ids = [s.id for s in self.slides]
        if len(set(ids)) != len(ids):
            raise ValueError("duplicate_slide_id")
        return self


class OutlineScene(Strict):
    id: Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=64, pattern=r"^[^\x00]+$")]
    title: Text
    visual_points: list[Text] = Field(min_length=1, max_length=12)
    narration: Note


class VideoOutline(Strict):
    summary: Text
    scenes: list[OutlineScene] = Field(min_length=3, max_length=12)

    @model_validator(mode="after")
    def unique_ids(self):
        ids = [s.id for s in self.scenes]
        if len(set(ids)) != len(ids):
            raise ValueError("duplicate_scene_id")
        return self


class OutlinePatch(Strict):
    base_rev: int = Field(ge=0)
    outline: SlideOutline | VideoOutline


class WorkSummary(Strict):
    id: str
    studio_kind: StudioKind
    title: str
    mode: Literal["model", "local"]
    source_count: int = Field(ge=0)
    created_at: str
    summary: str
    schema_version: int
    status: Literal["draft", "outline_ready", "running", "ready", "failed"]
    rev: int
    updated_at: str
    estimated_calls: int = Field(ge=0)
    actual_calls: int = Field(ge=0)
    error: str | None = None
    content_rev: int = Field(default=0, ge=0)
    progress_json: dict[str, Any] = Field(default_factory=dict)
    enrollments: list[dict[str, Any]] = Field(default_factory=list)
    note_save: dict[str, Any] | None = None


class Work(WorkSummary):
    source_refs: list[Ref] = Field(default_factory=list)
    config_json: dict[str, Any] = Field(default_factory=dict)
    outline_json: dict[str, Any] | None = None
    content: dict[str, Any] | None = None


SUMMARY_KEYS = ("id", "studio_kind", "title", "mode", "source_count", "created_at", "summary",
                "schema_version", "status", "rev", "updated_at", "estimated_calls", "actual_calls", "error",
                "content_rev", "progress_json", "enrollments", "note_save",
                "usage_json", "actual_calls_by_channel", "mode_by_channel")
WORK_EXTRA = ("source_refs", "config_json", "outline_json", "content")


def summary_view(work: dict) -> dict:
    return {key: work.get(key, [] if key == "source_refs" else None) for key in SUMMARY_KEYS}


def work_view(work: dict) -> dict:
    view = summary_view(work)
    for key in WORK_EXTRA:
        view[key] = work.get(key)
    return view


FLASHCARD_COUNTS = {"less": 6, "standard": 10, "more": 16}
QUIZ_COUNTS = {"less": 5, "standard": 10, "more": 15}
VISUAL_LAYOUTS = ("cover", "text_image", "process", "metrics", "comparison", "summary", "agenda")
AUDIO_CHUNKS = {"short": 4, "default": 8, "long": 14}


def _chunks(text: str) -> int:
    return max(1, (len(text) + 599) // 600)


def estimate_channels(kind: str, options, *, text_enabled: bool, image_enabled: bool,
                      speech_enabled: bool = False, phase: str = "generate", outline=None) -> dict[str, int]:
    """Per-channel view of the contract 5.2 estimate: text, attempted image and TTS requests."""
    if phase == "outline":
        return {"text": 1 if text_enabled else 0, "image": 0, "speech": 0}
    text = 1 if text_enabled else 0
    images = 0
    if kind == "slides":
        illustrated = getattr(options, "visual_mode", "editorial") == "illustrated"
        pages = len(outline["slides"]) if outline and outline.get("slides") else options.page_count
        if illustrated:
            images = pages if image_enabled else 0
        elif image_enabled and options.use_image_model:
            images = min(4, pages)
    elif kind == "flashcards":
        if options.include_images:
            images = FLASHCARD_COUNTS[options.count] if image_enabled else 0
    elif kind == "quiz":
        if options.include_images:
            images = QUIZ_COUNTS[options.count] if image_enabled else 0
    elif kind == "infographic":
        images = 1 if options.use_image_model and image_enabled else 0
    elif kind == "comic":
        images = options.panels if image_enabled else 0
    speech = 0
    if speech_enabled and kind in ("audio", "video"):
        if kind == "audio":
            speech = AUDIO_CHUNKS[options.duration]
        elif outline and outline.get("scenes"):
            speech = sum(_chunks(scene.get("narration", "")) for scene in outline["scenes"])
        else:
            speech = 4 if options.format == "brief" else 6
    return {"text": text, "image": images, "speech": speech}


def estimate_calls(kind: str, options, *, text_enabled: bool, image_enabled: bool,
                   speech_enabled: bool = False, phase: str = "generate", outline=None) -> int:
    return sum(estimate_channels(kind, options, text_enabled=text_enabled, image_enabled=image_enabled,
                                 speech_enabled=speech_enabled, phase=phase, outline=outline).values())


class ReportSection(Strict):
    id: Text
    title: Text
    body: Text
    points: list[Text] = Field(min_length=1, max_length=8)


class ReportCheckpoint(Strict):
    id: Text
    prompt: Text
    hint: Text


class InteractiveReport(Strict):
    markdown: Text
    sections: list[ReportSection] = Field(min_length=1, max_length=12)
    checkpoints: list[ReportCheckpoint] = Field(min_length=1, max_length=12)


class DocumentReport(Strict):
    markdown: Text


class QuizQuestion(Strict):
    id: Text
    type: Literal["single", "multiple", "fill", "short"]
    question: Text
    options: list[Text] = Field(default_factory=list, max_length=8)
    answer_index: int | None = Field(default=None, ge=0)
    answer_indices: list[int] | None = None
    accepted_answers: list[Text] | None = None
    rubric: Text | None = None
    explanation: Text
    trap_tag: Text

    @model_validator(mode="after")
    def check_type(self):
        opts = self.options
        bad = False
        if self.type == "single":
            bad = (not 2 <= len(opts) <= 8 or self.answer_index is None or self.answer_index >= len(opts)
                   or self.answer_indices is not None or self.accepted_answers is not None or self.rubric is not None)
        elif self.type == "multiple":
            indices = self.answer_indices or []
            bad = (not 2 <= len(opts) <= 8 or len(indices) < 2 or len(set(indices)) != len(indices)
                   or any(i < 0 or i >= len(opts) for i in indices) or self.answer_index is not None
                   or self.accepted_answers is not None or self.rubric is not None)
        elif self.type == "fill":
            bad = (bool(opts) or self.answer_index is not None or self.answer_indices is not None
                   or self.rubric is not None or not self.accepted_answers
                   or not 1 <= len(self.accepted_answers) <= 8)
        else:
            bad = (bool(opts) or self.answer_index is not None or self.answer_indices is not None
                   or self.accepted_answers is not None or not self.rubric)
        if bad:
            raise ValueError("invalid_answer")
        return self


class QuizV2(Strict):
    questions: list[QuizQuestion] = Field(min_length=1, max_length=20)


class WebsiteDoc(Strict):
    html: Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=1_100_000)]


class DialogueLine(Strict):
    speaker: Text
    line: Text


class ComicPanelV2(Strict):
    index: int = Field(ge=0)
    caption: Text
    scene_desc: Text
    dialogue: list[DialogueLine] = Field(min_length=1, max_length=8)
    image_url: str | None = None
    asset_id: str | None = None


class ComicV2(Strict):
    title: Text
    characters: list[Text] = Field(min_length=1, max_length=12)
    panels: list[ComicPanelV2] = Field(min_length=2, max_length=8)

    @model_validator(mode="after")
    def check_panels(self):
        if [p.index for p in self.panels] != list(range(len(self.panels))):
            raise ValueError("invalid_panel_order")
        if any(p.asset_id is not None or p.image_url is not None for p in self.panels):
            raise ValueError("external_asset")
        return self
