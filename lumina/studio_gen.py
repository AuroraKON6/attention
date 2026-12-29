"""Studio content schemas, grounded local study aids and structured model outputs."""
from __future__ import annotations

import json
from typing import Annotated, Literal

from pydantic import BaseModel, Field, StringConstraints, model_validator

from . import adapters, prompts
from .studio_local_practice import (  # noqa: F401 - facts/local_content are re-exported for callers
    FLASHCARD_COUNTS, QUIZ_COUNTS, REPORT_LABELS, _facts, _local, _short, _summary_line, facts, local_content)

Kind = Literal["audio", "slides", "mindmap", "report", "flashcards", "quiz", "infographic", "video", "comic"]
Style = Literal["guide", "cheatsheet", "traps", "outline"]
Theme = Literal["forest", "amber", "indigo"]
Text = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, pattern=r"^[^\x00]+$")]
Points = Annotated[list[Text], Field(min_length=1, max_length=12)]

class Strict(BaseModel, extra="forbid", strict=True, allow_inf_nan=False):
    pass

class Speech(Strict):
    speaker: Text
    text: Text = Field(max_length=3000)

class Soundtrack(Strict):
    summary: Text
    has_audio: bool = False
    audio_url: str | None = None

class Audio(Soundtrack):
    duration_est_sec: int = Field(ge=0)
    dialogue: list[Speech] = Field(min_length=1, max_length=30)

class Slide(Strict):
    title: Text
    bullets: Points
    visual_note: Text
    speaker_note: Text

class Slides(Strict):
    subtitle: Text
    slides: list[Slide] = Field(min_length=3, max_length=12)

class Branch(Strict):
    id: Text
    label: Text
    note: Text
    children: list[Branch] = Field(max_length=59)

class Mindmap(Strict):
    root: Branch

    @model_validator(mode="after")
    def bounded(self):
        stack, seen = [(self.root, 1)], set()
        if not self.root.children:
            raise ValueError("missing_branches")
        while stack:
            node, level = stack.pop()
            if level > 4 or len(seen) >= 60 or node.id in seen:
                raise ValueError("invalid_tree")
            seen.add(node.id)
            stack.extend((child, level + 1) for child in node.children)
        return self

class Report(Strict):
    style: Style
    markdown: Text

class Card(Strict):
    front: Text
    back: Text
    tag: Text

class Flashcards(Strict):
    cards: list[Card] = Field(min_length=2, max_length=16)

class Question(Strict):
    id: Text
    type: Literal["single", "judge"]
    question: Text
    options: list[Text] = Field(min_length=2, max_length=8)
    answer_index: int = Field(ge=0)
    explanation: Text
    trap_tag: Text

    @model_validator(mode="after")
    def answer(self):
        if self.answer_index >= len(self.options) or (self.type == "judge" and len(self.options) != 2):
            raise ValueError("invalid_answer")
        return self

class Quiz(Strict):
    questions: list[Question] = Field(min_length=2, max_length=10)

class Stat(Strict):
    label: Text
    value: Text

class Section(Strict):
    title: Text
    icon: Text
    points: Points

class Infographic(Strict):
    headline: Text
    subtitle: Text
    theme: Theme
    stats: list[Stat] = Field(min_length=1, max_length=12)
    sections: list[Section] = Field(min_length=1, max_length=12)
    takeaway: Text

class Scene(Strict):
    index: int = Field(ge=0)
    title: Text
    visual_points: Points
    narration: Text = Field(max_length=3000)
    start_sec: float = Field(ge=0)
    end_sec: float = Field(ge=0)
    accent: Theme

class Video(Soundtrack):
    scenes: list[Scene] = Field(min_length=3, max_length=8)

class Line(Strict):
    speaker: Text
    line: Text

class Panel(Strict):
    index: int = Field(ge=0)
    caption: Text
    scene_desc: Text
    dialogue: list[Line] = Field(min_length=1, max_length=8)
    image_url: str | None = None
    asset_id: str | None = None

class Comic(Strict):
    title: Text
    characters: Points
    panels: list[Panel] = Field(min_length=4, max_length=4)

FORMATS = {
    "audio": (Audio, "播客概览", "两位主持人用问答方式串联证据、解释因果，写出可直接朗读的口语稿。"),
    "slides": (Slides, "演示文稿", "设计 5–12 页，逐页给出简短要点、示意图建议和讲者备注。"),
    "mindmap": (Mindmap, "思维导图", "按从属关系组织 2–4 层树，节点最多 60 个，id 唯一，叶子 children 为空数组。"),
    "report": (Report, "学习报告", "写 Markdown，按指定 style 组织标题、推理、例子和自测，公式用 $...$。"),
    "flashcards": (Flashcards, "记忆卡片", "生成 6–16 张独立问答卡，正面一个问题，背面写简洁答案和依据。"),
    "quiz": (Quiz, "自测题", "出 5–10 道单选或判断题，答案唯一，answer_index 从 0 起，解析指出干扰项的陷阱。"),
    "infographic": (Infographic, "信息图", "按主题分栏，提供短图标、关键数字和结论。没有统计数据时用概念作对照。"),
    "video": (Video, "视频概览", "设计 5–8 个连续分镜，逐镜写旁白、画面要点和连续起止秒数。"),
    "comic": (Comic, "四格漫画", "固定角色，以提问、误解、验证、领悟画四格。逐格写构图和简练对白。"),
}

def _model_hint(kind):
    if kind in ("audio", "video"):
        return "媒体由服务器生成，has_audio 填 false，audio_url 填 null，不要输出未在 Schema 中定义的字段。"
    if kind == "comic":
        return "图片由服务器生成，每格的 asset_id、image_url 填 null，不要输出未在 Schema 中定义的字段。"
    return "严格遵守 JSON Schema，不要输出未定义的额外字段。"

def generate(cfg, kind, title, material, instruction, style, work_id=None, content_rev=0):
    from .studio_budget import shuffle_quiz
    model, label, guidance = FORMATS[kind]
    if not (cfg.key and cfg.chat):
        return "local", model.model_validate(_local(kind, title, material, style)).model_dump()
    schema = json.dumps(model.model_json_schema(), ensure_ascii=False, separators=(",", ":"))
    goal = (f"仅依据 sources 的内容用中文生成{label}（{kind}）。{guidance}"
            "兼顾各来源，必要时用 [1] 这样的序号标记证据。不得杜撰。"
            "只返回符合下列 JSON Schema 的内容对象，不加围栏或额外字段。"
            + _model_hint(kind) + "\n" + schema)
    messages = prompts._messages(goal, title=title, sources=material, instruction=instruction,
                                 report_style=style if kind == "report" else None)
    raw = adapters.chat_text(messages, json_object=True)
    try:
        output = model.model_validate_json(raw)
        if any(key and key in output.model_dump_json() for key in (cfg.key, cfg.speech_key)):
            raise ValueError("secret")
        if isinstance(output, Soundtrack) and (output.audio_url is not None or output.has_audio):
            raise ValueError("external_media")
        if kind == "comic" and any(p.asset_id is not None or p.image_url is not None for p in output.panels):
            raise ValueError("external_asset")
        if kind == "report" and output.style != style:
            raise ValueError("wrong_style")
    except (ValueError, RecursionError):
        raise adapters.AdapterError("invalid_generation") from None
    data = output.model_dump()
    if kind == "quiz":
        shuffle_quiz(data["questions"], work_id or "", content_rev)
    return "model", data

# --- v1.2 Studio v2 guidance and grounded local fallbacks ---
V2_HINTS = {
    "audio": "输出 summary、dialogue（speaker/text）与 duration_est_sec；has_audio=false，audio_url=null。",
    "slides": "输出 subtitle 与 slides；每页 id、title、1–8 条 bullets、layout（cover/agenda/comparison/metrics/process/text_image/summary）、visual_prompt（≤500）、speaker_note（≤4000）。",
    "video": "输出 summary 与 3–12 个 scenes；每镜 id、title、visual_points、narration。",
    "mindmap": "输出 root 树，id 唯一、最多 60 节点、最深 4 层。",
    "report": "严格遵守 JSON Schema；公式用 $...$，不得杜撰。",
    "flashcards": "输出 cards（front/back/tag），数量必须与要求一致。",
    "quiz": "输出 questions，题型只能使用允许类型；single 用 answer_index，multiple 用 answer_indices（至少 2 项），fill 用 accepted_answers，short 用 rubric。",
    "infographic": "输出 headline、subtitle、theme、stats、sections、takeaway；不输出图片字段。",
    "website": "只返回单个自包含 HTML 文档的 html 字段；可用内联 style/script；禁止外部 script/link/img/字体、iframe、object、embed、base、远程 URL、meta refresh 与 CSP meta；不超过 1 MiB。",
    "comic": "输出 title、characters 与 panels；每格 index 连续从 0 开始，含 caption、scene_desc、dialogue；asset_id/image_url 填 null。",
}
def goal(kind, phase, options):
    """Short model instruction; schema and sources are added by the renderer."""
    lang = getattr(options, "language", "zh-CN")
    hints = V2_HINTS[kind]
    if kind == "audio":
        detail = {"deep": "深度解读", "summary": "精炼摘要", "immersive": "沉浸讲解"}[options.format]
        return f"用 {lang} 生成{detail}音频概览（时长档位 {options.duration}），两位主持人问答串联证据。{hints}"
    if kind == "slides":
        mode = {"editorial": "商业图文 editorial", "illustrated": "整页 AI 视觉绘本 illustrated"}[options.visual_mode]
        prefix = "在给定大纲基础上充实每一页要点与讲者备注，保持页数与 id 一致" if phase == "expand" else "规划演示文稿内容"
        return (f"{prefix}，风格 {mode}、{options.format}，共恰好 {options.page_count} 页，主题 {options.theme}，"
                f"语言 {lang}。presentation 每页大字少要点且 speaker_note 必填；{hints}")
    if kind == "video":
        prefix = "在给定大纲基础上充实分镜与旁白，保持镜数" if phase == "expand" else "设计视频概览"
        return (f"{prefix}，格式 {options.format}，视觉风格 {options.visual_style}，语言 {lang}。{hints}")
    if kind == "report":
        return f"用 {lang} 生成 {REPORT_LABELS[options.template]} 报告（{options.format}）。{hints}"
    if kind == "flashcards":
        return f"用 {lang} 生成 {options.count} 档（{FLASHCARD_COUNTS[options.count]} 张，数量必须精确）{options.difficulty} 难度记忆卡。{hints}"
    if kind == "quiz":
        return (f"用 {lang} 生成 {options.count} 档（{QUIZ_COUNTS[options.count]} 题，数量必须精确）{options.difficulty} 难度自测题；"
                f"只允许题型 {','.join(options.question_types)}。{hints}")
    if kind == "infographic":
        return f"用 {lang} 生成信息图，方向 {options.orientation}、风格 {options.visual_style}、详细程度 {options.detail}。{hints}"
    if kind == "website":
        return f"用 {lang} 生成交互式视觉指南/信息中心/交互式计算器单页网站。{hints}"
    if kind == "comic":
        return f"用 {lang} 生成恰好 {options.panels} 格漫画，风格 {options.style}。{hints}"
    return f"用 {lang} 生成 {kind}。{hints}"


def local_outline(kind, title, material, options):
    snippets = _facts(material)
    if kind == "video":
        count = 4 if options.format == "brief" else 6
        steps = ["导入问题", "核心概念", "关键证据", "细节对照", "易错辨析", "总结迁移"]
        scenes = []
        for i in range(count):
            name, text = snippets[i % len(snippets)]
            scenes.append(dict(id=f"v{i + 1}", title=f"{steps[i % len(steps)]}：{_short(name)}",
                               visual_points=[text[:140], f"要点 {i + 1}"],
                               narration=f"第 {i + 1} 幕。{text} 这一步帮助我们理解{_short(name)}。"))
        return dict(summary=_summary_line(snippets), scenes=scenes)
    count = options.page_count
    middles = ["agenda", "comparison", "metrics", "process", "text_image"]
    layouts = ["cover"] + [middles[i % len(middles)] for i in range(count - 2)] + ["summary"]
    topics = [_short(snippets[i % len(snippets)][0]) for i in range(count)]
    bullets_n = 2 if options.format == "presentation" else 4
    slides = []
    for i, layout in enumerate(layouts):
        name, text = snippets[i % len(snippets)]
        bset = []
        for j in range(bullets_n):
            _, snippet = snippets[(i + j) % len(snippets)]
            bset.append(snippet[:160])
        if layout == "cover":
            stitle = title
            bset = [f"围绕「{_short(name)}」梳理 {len(material)} 份来源的核心观点", text[:120]]
        elif layout == "agenda":
            stitle = "内容导航"
            bset = [f"{k + 1}. {topics[k]}" for k in range(min(5, count))]
        elif layout == "summary":
            stitle = "要点回顾"
        else:
            stitle = topics[i]
        prompt = (f"16:9 editorial illustration, clean modern study deck, warm neutral palette, "
                  f"concept: {stitle}, {text[:120]}, no text, no watermark")
        note = (f"这一页围绕{stitle}展开。{text} 讲清它与{_short(name)}的关系，并提醒听众核对原文依据。")
        slides.append(dict(id=f"s{i + 1}", title=stitle, bullets=bset, layout=layout,
                           visual_prompt=prompt[:500], speaker_note=note[:4000]))
    return dict(subtitle=_summary_line(snippets)[:400], slides=slides)

def diagram_for(layout, slide, titles, subtitle):
    bullets = slide.get("bullets") or [slide.get("title", "要点")]
    title = slide.get("title", "")
    if layout == "cover":
        return dict(type="cover", headline=title, subtitle=subtitle, highlights=bullets[:3])
    if layout == "agenda":
        return dict(type="agenda", items=[dict(index=i + 1, title=b[:40]) for i, b in enumerate(bullets)])
    if layout == "comparison":
        half = max(1, (len(bullets) + 1) // 2)
        right = bullets[half:] or bullets[-1:]
        return dict(type="comparison",
                    left=dict(label=bullets[0][:24], points=bullets[1:half] or bullets[:1]),
                    right=dict(label=right[0][:24], points=right[1:] or right))
    if layout == "metrics":
        import re as _re
        items = []
        for i, bullet in enumerate(bullets[:4]):
            match = _re.search(r"[0-9]+(?:\.[0-9]+)?\s*(?:%|％|倍|年|个月|天|小时|分钟|秒|ms|GB|MB|KB|万|亿|项|个|步|条|页)?", bullet)
            value = match.group(0).strip() if match and match.group(0).strip() else f"{i + 1:02d}"
            label = bullet.replace(match.group(0), "", 1).strip(" ：:，,") if match else bullet
            items.append(dict(label=(label or title)[:24], value=value))
        return dict(type="metrics", items=items)
    if layout == "process":
        return dict(type="process", steps=[dict(order=i + 1, label=b[:26], detail=b) for i, b in enumerate(bullets[:5])])
    if layout == "summary":
        return dict(type="summary", subtitle=subtitle, points=bullets[:6])
    return dict(type="text_image", caption=title, points=bullets[:5])

def slides_from_outline(outline, options=None):
    slides = outline["slides"]
    titles = [s["title"] for s in slides]
    subtitle = outline.get("subtitle", "")
    out = []
    for slide in slides:
        item = dict(slide)
        item["visual_prompt"] = slide.get("visual_prompt", "")[:500]
        item["speaker_note"] = slide.get("speaker_note", "")[:4000]
        item["visual"] = dict(kind="diagram", asset_id=None, image_url=None,
                              diagram=diagram_for(slide["layout"], slide, titles, subtitle))
        out.append(item)
    content = dict(subtitle=subtitle, slides=out)
    if options is not None:
        content["theme"] = options.theme
    return content

def video_from_outline(outline, options=None):
    scenes, cursor = [], 0.0
    accents = ("forest", "amber", "indigo")
    for i, scene in enumerate(outline["scenes"]):
        duration = max(4.0, len(scene["narration"]) / 4)
        scenes.append(dict(index=i, title=scene["title"], visual_points=scene["visual_points"],
                           narration=scene["narration"], start_sec=cursor, end_sec=cursor + duration,
                           accent=accents[i % 3]))
        cursor += duration
    content = dict(summary=outline["summary"], has_audio=False, audio_url=None, scenes=scenes)
    if options is not None:
        content["visual_style"] = options.visual_style
    return content
