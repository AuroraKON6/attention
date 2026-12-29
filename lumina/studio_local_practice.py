"""Grounded local study aids built only from the supplied material (no model calls)."""
from __future__ import annotations

import re
from itertools import zip_longest

from .studio_budget import shuffled, shuffle_seed

STYLES = {"guide": "学习指南", "cheatsheet": "考前速查", "traps": "易错点清单", "outline": "复习提纲"}
FLASHCARD_COUNTS = {"less": 6, "standard": 10, "more": 16}
QUIZ_COUNTS = {"less": 5, "standard": 10, "more": 15}
REPORT_LABELS = {"learning_overview": "学习总览", "custom": "自定义报告", "brief": "简报", "guide": "学习指南",
                 "blog": "博客", "technical_spec": "技术说明", "runbook": "操作手册", "concept": "概念解析",
                 "problem_solving": "解题思路"}

def facts(material):
    """Interleave snippets so the first chapter cannot monopolize a short study aid. No placeholder facts."""
    groups = []
    for name, text in material.items():
        lines = re.split(r"\n+|(?<=[。！？；])|(?<=\.)\s+", text)
        facts = [s.strip("# \t\r")[:160].strip() for s in lines if s.strip("# \t\r")]
        groups.append([(name[:80], s) for s in dict.fromkeys(facts) if s][:12])
    return [f for row in zip_longest(*groups) for f in row if f][:16]


_facts = facts

def _blank(text, i):
    words = list(re.finditer(r"[a-zA-Z0-9]+|[\u3400-\u9fff]{1,3}", text))
    if not words:
        return "____", text
    match = words[i % len(words)]
    return text[:match.start()] + "____" + text[match.end():], match[0]

def _practice(kind, facts):
    items = []
    for i in range(min(10, max(6, len(facts)))):
        name, text = facts[i % len(facts)]
        cycle = i // len(facts)
        masked, answer = _blank(text, cycle)
        front = f"根据{name}补全原文片段「{masked}」"
        if kind == "flashcards":
            if cycle % 2:
                front = f"在{name}中，「{answer}」出现在哪一句？请复述上下文。"
            items.append(dict(front=front, back=f"{answer}\n\n原文「{text}」", tag=name))
        else:
            choices = list(dict.fromkeys([answer] + [_blank(s, i)[1] for _, s in facts]))[:4]
            if len(choices) == 1:
                choices.append("原文未提及")
            idx = (i * 3 + 1) % len(choices)
            choices.insert(idx, choices.pop(0))
            items.append(dict(id=f"q{i+1}", type="single", question=front, options=choices,
                              answer_index=idx, explanation=f"{name} 原文「{text}」", trap_tag="原文辨析"))
    return dict(cards=items) if kind == "flashcards" else dict(questions=items)

def _report(style, facts):
    lines = ["## " + STYLES[style]]
    for i, (name, text) in enumerate(facts, 1):
        masked, answer = _blank(text, i)
        if style == "traps":
            lines.append(f"### {i}. 辨清原文用词\n\n- 自测「{masked}」\n- 核对「{answer}」\n- 依据 {name}「{text}」")
        elif style == "cheatsheet":
            lines.append(f"- **{text[:12]}** · {text} {name}")
        elif style == "outline":
            lines.append(f"{i}. {name}\n   - {text}")
        else:
            lines.append(f"### {i}. {name}\n\n{text}\n\n合上资料试填「{masked}」\n\n> 答案「{answer}」")
    return dict(style=style, markdown="\n\n".join(lines))

def _local(kind, title, material, style):
    facts = _facts(material)
    summary = " ".join(f"{s} {name.split(']')[0]}]" for name, s in facts[:3])
    if kind in ("flashcards", "quiz"):
        return _practice(kind, facts)
    if kind == "report":
        return _report(style, facts)
    if kind == "mindmap":
        branches = {}
        for i, (name, s) in enumerate(facts):
            branch = branches.setdefault(name, dict(id=f"b{i}", label=name, note=s, children=[]))
            branch["children"].append(dict(id=f"n{i}", label=s[:22], note=s, children=[]))
        return dict(root=dict(id="root", label=title, note=summary, children=list(branches.values())))
    if kind == "infographic":
        return dict(headline=title, subtitle=summary, theme="forest",
                    stats=[dict(label="资料", value=str(len(material))), dict(label="摘录", value=str(len(facts)))],
                    sections=[dict(title=name, icon="◇", points=[s]) for name, s in facts[:8]], takeaway=facts[0][1])
    if kind == "audio":
        dialogue = [dict(speaker="小林", text=f"今天一起读《{title}》。边听边试试补全原文。")]
        for i, (name, s) in enumerate(facts[:6]):
            masked, answer = _blank(s, i)
            source = name.split("] ", 1)[-1]
            dialogue.append(dict(speaker="小禾", text=f"来看《{source}》。{masked.replace('____', '什么')}"))
            dialogue.append(dict(speaker="小林", text=f"这里要填的是「{answer}」。完整的一句是，{s}"))
        return dict(summary=summary, dialogue=dialogue, duration_est_sec=sum(len(d["text"]) for d in dialogue) // 4)
    if kind == "comic":
        panels = []
        first, second = facts[0][1], facts[1 % len(facts)][1]
        masked, answer = _blank(first, 0)
        script = [("小禾", f"《{facts[0][0]}》里有个填空。{masked}"),
                  ("小林", f"会不会是「{answer}」？回原文找找看。"),
                  ("小禾", f"找到了！原句是「{first}」"),
                  ("小林", f"再记一句「{second}」" if second != first else f"下次看到「{answer}」就想起这句话。")]
        for i, (caption, action) in enumerate(zip(("线索", "追问", "查证", "复述"),
                ("小禾在书桌前打开笔记", "小林用放大镜寻找细节", "两人并排比对资料", "小禾合上书向小林讲解"))):
            speaker, line = script[i]
            panels.append(dict(index=i, caption=caption, scene_desc=action + "，主题是" + (second if i == 3 else first),
                               dialogue=[dict(speaker=speaker, line=line)]))
        return dict(title=title, characters=["小林", "小禾"], panels=panels)
    slides, scenes, elapsed = [], [], 0
    for i, step in enumerate(("提出问题", "阅读原文", "寻找依据", "对照细节", "遮住答案", "复述要点")):
        name, s = facts[i % len(facts)]
        masked, answer = _blank(s, i)
        point = masked if i in (0, 4) else s
        narration = (f"读到这里，你能猜出缺少的词吗？{masked.replace('____', '什么')}",
                     f"先完整读一遍原文。{s}", f"把关键词「{answer}」放回上下文。{s}",
                     f"对照前一句，找出这段材料里的不同之处。{s}",
                     f"暂停几秒，自己填空。这里应填「{answer}」。{s}",
                     f"最后，试着用自己的话讲一遍。原文是这样写的。{s}")[i]
        slides.append(dict(title=step, bullets=[point, name], visual_note=f"高亮关键词「{answer}」",
                           speaker_note=narration))
        end = elapsed + max(4, len(narration) / 4)
        scenes.append(dict(index=i, title=step, visual_points=[point, name], narration=narration,
                           start_sec=elapsed, end_sec=end, accent=("forest", "amber", "indigo")[i % 3]))
        elapsed = end
    return dict(subtitle=summary, slides=slides) if kind == "slides" else dict(summary=summary, scenes=scenes)


def _short(name):
    return name.split("] ", 1)[-1][:40] or name[:40]

def _summary_line(facts):
    return " ".join(f"{s} {name.split(']')[0]}]" for name, s in facts[:3])


def _local_report(title, material, options):
    facts = _facts(material)
    style = {"brief": "outline", "technical_spec": "cheatsheet", "runbook": "cheatsheet",
             "problem_solving": "traps"}.get(options.template, "guide")
    md = f"# {REPORT_LABELS[options.template]} · {title}\n\n" + _report(style, facts)["markdown"]
    if options.format == "document":
        return dict(format="document", template=options.template, markdown=md)
    sections = [dict(id=f"s{i + 1}", title=_short(name), body=text, points=[text])
                for i, (name, text) in enumerate(facts[:6])]
    checkpoints = [dict(id=f"c{i + 1}", prompt=f"合上资料，用自己的话解释「{text[:24]}」。",
                        hint=f"参考答案：{text}") for i, (_, text) in enumerate(facts[:4])]
    return dict(format="interactive", template=options.template, markdown=md,
                sections=sections, checkpoints=checkpoints)

def _local_flashcards(title, material, options):
    facts = _facts(material)
    cards = []
    for i in range(FLASHCARD_COUNTS[options.count]):
        name, text = facts[i % len(facts)]
        cycle = i // len(facts)
        masked, answer = _blank(text, i)
        front = (f"在{_short(name)}中，「{answer}」出现在哪一句？请复述上下文。" if cycle % 2
                 else f"根据{_short(name)}补全原文片段「{masked}」")
        back = f"{answer}\n\n原文「{text}」" if options.difficulty != "easy" else answer
        cards.append(dict(front=front, back=back, tag=_short(name)))
    return dict(cards=cards)

def _local_quiz(title, material, options, work_id=None, content_rev=0):
    facts = _facts(material)
    questions = []
    types = options.question_types
    for i in range(QUIZ_COUNTS[options.count]):
        qtype = types[i % len(types)]
        name, text = facts[i % len(facts)]
        label = _short(name)
        masked, answer = _blank(text, i)
        common = dict(id=f"q{i + 1}", type=qtype, explanation=f"{label} 原文「{text}」", trap_tag="原文辨析")
        if qtype == "single":
            choices = list(dict.fromkeys([answer] + [_blank(s, i + 1)[1] for _, s in facts]))[:4]
            if len(choices) == 1:
                choices.append("原文未提及")
            # Options and the answer move together from a stable per-question seed (V14-14).
            seed = shuffle_seed(work_id or "", content_rev, common["id"])
            choices, (idx,) = shuffled(choices, [0], seed)
            q = dict(**common, question=f"根据{label}补全原文片段「{masked}」", options=choices,
                     answer_index=idx, answer_indices=None, accepted_answers=None, rubric=None)
        elif qtype == "multiple":
            tokens = list(dict.fromkeys(re.findall(r"[a-zA-Z0-9]{2,}|[\u3400-\u9fff]{2,4}", text)))
            correct = tokens[:2] if len(tokens) >= 2 else [answer, "原文要点"]
            options = correct + [d for d in ("与原文相反的说法", "资料未提及的概念") if d not in correct]
            while len(options) < 4:
                options.append(f"干扰项{len(options) + 1}")
            options = options[:4]
            options, correct = shuffled(options, [0, 1], shuffle_seed(work_id or "", content_rev, common["id"]))
            q = dict(**common, question=f"根据{label}，下列哪些要点与原文一致？", options=options,
                     answer_index=None, answer_indices=correct, accepted_answers=None, rubric=None)
        elif qtype == "fill":
            q = dict(**common, question=f"补全原文片段「{masked}」", options=[], answer_index=None,
                     answer_indices=None, accepted_answers=[answer], rubric=None)
        else:
            q = dict(**common, question=f"请用自己的话解释{label}中「{text[:28]}」的含义。", options=[],
                     answer_index=None, answer_indices=None, accepted_answers=None,
                     rubric=f"应说明原文要点：{text}")
        questions.append(q)
    return dict(questions=questions)

def _local_comic(title, material, options):
    facts = _facts(material)
    beats = ["线索", "追问", "查证", "复述", "类比", "对比", "总结", "挑战"]
    characters = ["小林", "小禾"]
    panels = []
    for i in range(options.panels):
        name, text = facts[i % len(facts)]
        masked, answer = _blank(text, i)
        speaker = characters[i % 2]
        line = (f"《{_short(name)}》里有个线索。{masked}" if i % 4 == 0 else
                f"会不会是「{answer}」？回原文核对。" if i % 4 == 1 else
                f"找到了，原文说「{text[:80]}」" if i % 4 == 2 else
                f"记住「{answer}」，用自己的话复述一遍。")
        panels.append(dict(index=i, caption=beats[i % len(beats)],
                           scene_desc=f"{speaker}围绕{title}讨论：{text[:90]}",
                           dialogue=[dict(speaker=speaker, line=line)], image_url=None, asset_id=None))
    return dict(title=title, characters=characters, panels=panels)

def local_content(kind, title, material, options, outline=None, work_id=None, content_rev=0):
    if kind in ("slides", "video"):  # outline builders live in studio_gen, which imports this module
        from .studio_gen import local_outline, slides_from_outline, video_from_outline
        build = (slides_from_outline if kind == "slides" else video_from_outline)
        return build(outline or local_outline(kind, title, material, options), options)
    if kind == "audio":
        base = _local("audio", title, material, "guide")
        limit = {"short": 4, "default": 10, "long": 30}[options.duration]
        if options.format == "summary":
            limit = min(limit, 4)
        elif options.format == "immersive":
            limit = min(limit + 4, 30)
        dialogue = base["dialogue"][:max(1, limit)]
        return dict(summary=base["summary"], has_audio=False, audio_url=None,
                    duration_est_sec=sum(len(d["text"]) for d in dialogue) // 4, dialogue=dialogue)
    if kind == "mindmap":
        return _local("mindmap", title, material, "guide")
    if kind == "report":
        return _local_report(title, material, options)
    if kind == "flashcards":
        return _local_flashcards(title, material, options)
    if kind == "quiz":
        return _local_quiz(title, material, options, work_id, content_rev)
    if kind == "infographic":
        base = _local("infographic", title, material, "guide")
        base.update(orientation=options.orientation, visual_style=options.visual_style,
                    detail=options.detail, asset_id=None, image_url=None)
        return base
    if kind == "website":
        from . import studio_website as webmod
        facts = _facts(material)
        return dict(html=webmod.local_html(title, _summary_line(facts)[:160],
                                           [(_short(n), t) for n, t in facts[:8]], options.language))
    if kind == "comic":
        content = _local_comic(title, material, options)
        content["style"] = options.style
        return content
    raise ValueError(kind)
