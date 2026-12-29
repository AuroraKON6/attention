"""Pure subtitle, chapter and note parsing. No storage or adapter dependencies."""

import json
import math
import re
import unicodedata

from fastapi import HTTPException

_TIME = re.compile(r"^\[\s*(-?\d+(?:\.\d+)?)\s*-\s*(-?\d+(?:\.\d+)?)\s*\]\s*(.*)$")
HEADING = re.compile(r"^#{1,6}\s+(.*)$")
_WIKI = re.compile(r"(?<![!\\])\[\[([^\[\]|\r\n]+)(?:\|[^\[\]\r\n]*)?\]\]")
_STAMP = r"(?:\d{1,3}:)?\d{1,2}:[0-5]\d"
_CHAPTER = re.compile(rf"^({_STAMP})\s+(.+)")
_CUE = re.compile(rf"^({_STAMP}[.,]\d{{3}})\s*-->\s*({_STAMP}[.,]\d{{3}})", re.M)
_TOPIC = re.compile(r"^[^：:]{1,24}[:：]")
_CHAT = re.compile(r"(?:开场白?|片头|片尾|寒暄|闲聊|过渡段?|休息一下|下节课见|大家好|同学们好|各位同学好|"
                   r"欢迎(?:大家)?(?:来到|收看|回来)(?:本课程|本节课|本课|本期视频|今天的课程|我的课堂)?|"
                   r"谢谢大家|感谢观看|再见|(?:请|记得|别忘了|求|支持一下)?(?:一键三连|三连|点赞|投币|收藏|关注))+")
_DEPEND = re.compile(r"(?<![不未非])(?:基于|依赖|利用|根据|用到|需要掌握)(?:前面|之前|上节课)?"
                     r"(?:讲过?的|学过的)?\s*[「“]?([\w /、]{2,80}?)(?=进行|来计算|[^\w /、]|$)")


def normalize_key(text: str) -> str:
    return " ".join(unicodedata.normalize("NFKC", text).casefold().split())


def wiki_keys(body):
    return dict.fromkeys(filter(None, map(normalize_key, _WIKI.findall(body))))


def _concept(body: str, explicit: str | None = None) -> str:
    if explicit and normalize_key(explicit):
        return normalize_key(explicit)
    first = body.splitlines()[0] if body else ""
    head = next((normalize_key(first.split(s, 1)[0]) for s in ("：", ":") if s in first), "")
    return head or normalize_key(body[:24]) or "未命名"


def _atom(ordinal: int, body: str, explicit: str | None, start: int | None, end: int | None) -> dict:
    return {"ordinal": ordinal, "concept_key": _concept(body.strip(), explicit), "body": body.strip(),
            "start_sec": start, "end_sec": end, "requires": []}


def _seconds(stamp: str) -> int:
    return sum(int(n) * 60**i for i, n in enumerate(reversed(stamp.split(":"))))


def filler(body: str) -> bool:
    return bool(_CHAT.fullmatch(re.sub(r"[\s，。！？、：,.!:?]+", "", body)))


def _json_cues(text):
    """Bilibili seconds or JSON3 milliseconds, using the same enclosing seconds as VTT."""
    try:
        data = json.loads(text)
    except (ValueError, RecursionError):
        return
    if not isinstance(data, dict):
        return
    bili = isinstance(data.get("body"), list)
    rows = data["body"] if bili else data.get("events")
    if not isinstance(rows, list):
        return
    for row in rows:
        if not isinstance(row, dict):
            continue
        if bili:
            start, end, body = row.get("from"), row.get("to"), row.get("content")
            if type(start) not in (float, int) or type(end) not in (float, int) or not isinstance(body, str):
                continue
        else:
            start, duration, segs = row.get("tStartMs"), row.get("dDurationMs"), row.get("segs")
            if type(start) is not int or type(duration) is not int or not isinstance(segs, list):
                continue
            if not 0 <= start < start + duration <= 2_147_483_647_000:
                continue
            start, end = start / 1000, (start + duration) / 1000
            body = "".join(s["utf8"] for s in segs if isinstance(s, dict) and isinstance(s.get("utf8"), str))
        if 0 <= start < end <= 2_147_483_647:
            body = " ".join(re.sub(r"[\x00-\x1f\x7f-\x9f\ud800-\udfff]", " ", body).split())
            bounds = round(start * 1000), round(end * 1000)
            if body and bounds[0] < bounds[1]:
                yield body, None, math.floor(start), math.ceil(end), bounds


def _segments(text):
    if text.startswith("{"):
        cues = _json_cues(text)
        yield next(cues, (text, None, None, None, False))
        yield from cues
        return
    run, heading, previous_end = [], None, 0
    for block in re.split(r"\n\s*\n", text):
        if text.startswith("WEBVTT") and re.match(r"^(?:NOTE|STYLE|REGION)\b", block):
            continue
        if cue := _CUE.search(block):
            if run:
                yield "\n".join(run), heading, None, None, False
                run, heading = [], None
            body = re.sub(r"</?(?:b|i|u|c|v|lang|ruby|rt)(?:[. ][^>]*)?>|<[\d:.]+>", "",
                          block[cue.end():].partition("\n")[2]).strip()
            first, last = (_seconds(t[:-4]) * 1000 + int(t[-3:]) for t in cue.group(1, 2))
            if body and last > first:
                yield body, None, first // 1000, (last + 999) // 1000, (first, last)
            continue
        if block.startswith("WEBVTT"):
            continue
        for i, line in enumerate(map(str.strip, block.splitlines())):
            timed, chapter, head = _TIME.match(line), _CHAPTER.match(line), HEADING.match(line)
            paragraph = not i and (not heading or (run[0].startswith("# ") and _TOPIC.match(line)))
            if run and (timed or chapter or head or paragraph):
                yield "\n".join(run), heading, None, None, False
                run, heading = [], None
            if timed:
                bounds = timed.group(1, 2)
                if any(not n.isdecimal() or len(n) > 10 for n in bounds):
                    raise HTTPException(422, "invalid_time_range")
                start, end = map(int, bounds)
                if not previous_end <= start < end < 2**31:
                    raise HTTPException(422, "invalid_time_range")
                previous_end = end
                yield timed[3], None, start, end, False
            elif chapter:
                yield chapter[2], chapter[2], _seconds(chapter[1]), None, False
            else:
                if head:
                    heading = head[1]
                run.append(line)
    if run:
        yield "\n".join(run), heading, None, None, False


def infer(atom, known):
    mentions = (key.strip() for phrase in _DEPEND.findall(normalize_key(atom["body"]))
                for key in re.split("[/、]", phrase))
    return list(dict.fromkeys(k for k in mentions if len(k) >= 2 and k in known and k != atom["concept_key"]))


def compile_atoms(text: str, requires: dict | None = None) -> list[dict]:
    atoms, known, last_short = [], set(), False
    index = 0
    clean = (text or "").strip().lstrip("\ufeff").strip().replace("\r\n", "\n")
    for body, heading, start, end, cue in _segments(clean):
        prev = atoms[-1] if atoms else None
        atom = _atom(len(atoms), body, heading, start, end)
        if start is not None:
            first, last = cue or (start * 1000, end and end * 1000)
            atom["locator"] = dict(type="video", start_ms=first)
            atom["cues"] = [dict(start_ms=first, end_ms=last, cue_index=index, text=body,
                                 precision="millisecond" if cue else "second")]
            index += 1
        atom["is_filler"] = filler(body)
        if prev and start is not None and prev["start_sec"] is not None and start > prev["start_sec"]:
            prev["end_sec"] = min(prev["end_sec"] or start, start)
        short = cue and end - start <= 6
        same_second = cue and prev and start == prev["start_sec"] and prev["end_sec"] is not None
        # A greeting and a lesson sharing an integer second cannot be skipped separately.
        mixed = same_second and atom["is_filler"] != prev["is_filler"]
        if mixed or (short and last_short and (same_second or 0 <= start - prev["end_sec"] <= 2)
                     and end - prev["start_sec"] <= 45 and atom["is_filler"] == prev["is_filler"]
                     and (not _TOPIC.match(body) or atom["concept_key"] == prev["concept_key"])):
            if mixed and prev["is_filler"]:
                prev.update(concept_key=atom["concept_key"], is_filler=False)
            prev["body"] += "\n" + body
            prev["cues"].extend(atom["cues"])
            prev["end_sec"] = max(end, prev["end_sec"])
            last_short = short and not mixed
            continue
        last_short = short
        atoms.append(atom)
    for atom in atoms:
        if "cues" in atom and atom["cues"][0]["end_ms"] is None and atom["end_sec"] is not None:
            atom["cues"][0]["end_ms"] = atom["end_sec"] * 1000
        declared = (requires or {}).get(str(atom["ordinal"]))
        atom["explicit"] = declared is not None
        atom["requires"] = ([k for k in map(normalize_key, declared) if k] if declared is not None
                            else infer(atom, known))
        known.add(atom["concept_key"])
    return atoms


def chapter_ranges(description, duration):
    timeline = {t: m[2] for line in description.splitlines() if (m := _CHAPTER.match(line.strip()))
                and (t := _seconds(m[1])) < duration}
    times = sorted(timeline) + [duration]
    return "\n".join(f"[{a}-{b}] {timeline[a]}" for a, b in zip(times, times[1:]))
