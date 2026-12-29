"""Accept only typed JSONL answers. Rebuild all diagrams before they enter a topic."""
import json
import re
from typing import Annotated, Literal, NotRequired, TypedDict
import xml.etree.ElementTree as ET

from pydantic import Field, StringConstraints, TypeAdapter, ValidationError

_SVG_NS = "{http://www.w3.org/2000/svg}"
_XLINK = "{http://www.w3.org/1999/xlink}href"
_MAX_SVG = 32768
_TAGS = set("""svg g defs marker clipPath mask linearGradient radialGradient stop pattern symbol use
rect circle ellipse line polyline polygon path text tspan textPath title desc""".split())
_CSS = set("""fill stroke stroke-width stroke-dasharray stroke-linecap stroke-linejoin opacity fill-opacity
stroke-opacity font-size font-weight font-family text-anchor dominant-baseline""".split())
_ATTRS = _CSS | set("""viewBox preserveAspectRatio id class style x y x1 y1 x2 y2 cx cy r rx ry width height
d points dx dy fill-rule stroke-dashoffset transform alignment-baseline font-style letter-spacing marker-start
marker-mid marker-end markerWidth markerHeight refX refY orient markerUnits clip-path mask offset stop-color
stop-opacity gradientUnits gradientTransform spreadMethod data-step data-say aria-label aria-hidden role href""".split())
_LOCAL = r"#[\w.-]+"
_NUMBER = r"[+-]?(?:[0-9]+(?:\.[0-9]*)?|\.[0-9]+)(?:px|em|%)?"
_VALUE = re.compile(
    rf"(?:var\(--[a-z0-9-]+\)|url\(\s*{_LOCAL}\s*\)|#[0-9a-f]{{3,8}}|rgba?\([0-9.,% /]+\)"
    rf"|[a-z][a-z -]*|{_NUMBER}(?:[ ,]+{_NUMBER})*)", re.I)
_UNSAFE = re.compile(r"(?:javascript|data|vbscript):|expression\(|@import|\\|/\*|[<>]", re.I)


def _style(raw):
    declarations = []
    for part in raw.split(";"):
        name, _, value = part.partition(":")
        name, value = name.strip().lower(), value.strip()
        if name in _CSS and _VALUE.fullmatch(value):
            declarations.append(name + ":" + value)
    return ";".join(declarations)


def _attributes(attrs):
    for key, value in attrs.items():
        if key == _XLINK:
            key = "href"
        if key not in _ATTRS:
            continue
        value = value.strip()
        if key == "style":
            value = _style(value)
        if not value or _UNSAFE.search(re.sub(r"\s+", "", value)):
            continue
        if key == "href" and not re.fullmatch(_LOCAL, value):
            continue
        if re.search(r"url\s*\(", value, re.I) and key != "style" and not re.fullmatch(
                rf"url\(\s*{_LOCAL}\s*\)", value, re.I):
            continue
        if key in _CSS | {"stop-color", "marker-start", "marker-mid", "marker-end", "clip-path", "mask"}:
            if not _VALUE.fullmatch(value):
                continue
        yield key, value


def _clean(node, depth=0):
    tag = node.tag.removeprefix(_SVG_NS)
    if tag not in _TAGS or depth > 48:
        return None
    clean = ET.Element(tag, dict(_attributes(node.attrib)))
    if tag in ("text", "tspan", "textPath", "title", "desc"):
        clean.text = node.text
    for child in node:
        if (safe := _clean(child, depth + 1)) is not None:
            clean.append(safe)
            if tag in ("text", "tspan", "textPath"):
                safe.tail = child.tail
    return clean


def sanitize_svg(raw):
    if not isinstance(raw, str) or re.search(r"<!\s*(?:DOCTYPE|ENTITY)", raw, re.I):
        return None
    try:
        if len(raw.encode()) > _MAX_SVG:
            return None
        root = _clean(ET.fromstring(raw))
        if root is None or root.tag != "svg" or not any(
                el.tag in ("rect", "circle", "ellipse", "line", "polyline", "polygon", "path", "text")
                or (el.tag == "use" and el.get("href")) for el in root.iter()):
            return None
        safe = ET.tostring(root, encoding="unicode")
        return safe if len(safe.encode()) <= _MAX_SVG else None
    except (ET.ParseError, ValueError, LookupError):
        return None


Text = Annotated[str, StringConstraints(min_length=1, pattern=r"\S")]


class Prose(TypedDict):
    t: Literal["text"]
    md: Text


class View(TypedDict):
    t: Literal["view"]
    title: NotRequired[str]
    alt: NotRequired[str]


class Draw(View):
    kind: Literal["draw"]
    svg: Text


class Step(TypedDict, total=False):
    say: str
    md: str
    svg: str


class Steps(View):
    kind: Literal["steps"]
    steps: Annotated[list[Step], Field(min_length=1, max_length=7)]
    svg: NotRequired[str]


class Item(TypedDict):
    name: Text


class Row(TypedDict):
    aspect: Text
    values: list[str]


class Compare(View):
    kind: Literal["compare"]
    items: Annotated[list[Item], Field(min_length=2, max_length=4)]
    rows: Annotated[list[Row], Field(min_length=1)]
    bottom: NotRequired[str]


class Setting(TypedDict):
    label: Text
    value: str


class Line(TypedDict):
    line: Annotated[int, Field(ge=1)]
    note: Text


class Instance(View):
    kind: Literal["instance"]
    lang: NotRequired[str]
    code: NotRequired[str]
    marks: NotRequired[list[Line]]
    rows: NotRequired[list[Setting]]


class Part(TypedDict):
    sym: Text
    means: Text


class Formula(View):
    kind: Literal["formula"]
    tex: Text
    parts: NotRequired[list[Part]]
    read: NotRequired[str]


class Meta(TypedDict):
    t: Literal["meta"]
    title: Annotated[Text, Field(max_length=80)]
    scope: Annotated[Text, Field(max_length=600)]
    starters: Annotated[list[Annotated[Text, Field(max_length=300)]], Field(min_length=3, max_length=3)]


# TypedDict validation also projects away untrusted fields (e.g. a forged kept timestamp).
_BLOCK = TypeAdapter(Prose | Draw | Steps | Compare | Instance | Formula | Meta)


def _valid(block):
    for item in [block, *block.get("steps", [])]:
        if "svg" in item:
            safe = sanitize_svg(item.pop("svg"))
            if safe:
                item["svg"] = safe
    match block.get("kind"):
        case "draw":
            return "svg" in block
        case "steps":
            return all(any(s.strip() for s in step.values()) for step in block["steps"])
        case "compare":
            return all(len(r["values"]) == len(block["items"]) for r in block["rows"])
        case "instance":
            return bool(block.get("code", "").strip() or block.get("rows"))
    return True


def scan(raw):
    """Read complete top-level objects, ignoring a broken line or a cut-off final object."""
    decoder = json.JSONDecoder()
    for line in raw.split("\n"):
        pos = 0
        while pos < len(line):
            start = re.compile(r"\s*").match(line, pos).end()
            if not line.startswith("{", start):
                break
            try:
                obj, pos = decoder.raw_decode(line, start)
                block = _BLOCK.validate_python(obj, strict=True)
                encoded = json.dumps(block, ensure_ascii=False)
                if r"\u0000" not in encoded and not re.search(r"[\ud800-\udfff]", encoded) and _valid(block):
                    yield block
            except ValidationError:
                continue
            except (ValueError, RecursionError):
                break


def extract_answer(raw_text):
    blocks, meta = [], None
    for block in scan(raw_text):
        if block["t"] == "meta":
            meta = {key: value for key, value in block.items() if key != "t"}
        else:
            blocks.append(block)
    return blocks, meta
