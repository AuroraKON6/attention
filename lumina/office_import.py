"""In-memory, standard-library DOCX/PPTX extraction with strict package limits."""

from __future__ import annotations

import io
import posixpath
import re
import zipfile
import xml.etree.ElementTree as ET
from urllib.parse import unquote

from fastapi import HTTPException

MAX_OFFICE = 25 * 1024**2
MAX_ENTRIES = 2048
MAX_XML = 8 * 1024**2
MAX_TOTAL = 64 * 1024**2
MAX_IMAGE = 10 * 1024**2
MAX_RATIO = 200

from . import office_math, office_parts as parts

W, A, P, R, WP, V = parts.W, parts.A, parts.P, parts.R, parts.WP, parts.V
_MATH = (office_math.M + "oMath", office_math.M + "oMathPara")
_ALT = "{http://schemas.openxmlformats.org/markup-compatibility/2006}AlternateContent"
visible = parts.visible


def _fail(status, code):
    raise HTTPException(status, code)


_clean_text = parts.clean_text
_alt = parts._alt


def _safe_name(name):
    if not name or "\x00" in name or "\\" in name or name.startswith("/") or re.match(r"^[A-Za-z]:", name):
        _fail(422, "unsafe_office")
    if ":" in name:
        _fail(422, "unsafe_office")
    parts = [part for part in name.split("/") if part]
    if not parts or any(part in (".", "..") for part in parts):
        _fail(422, "unsafe_office")
    if not name.endswith("/") and len(parts) != len(name.split("/")):
        _fail(422, "unsafe_office")


class _Package:
    def __init__(self, data):
        try:
            self.zip = zipfile.ZipFile(io.BytesIO(data))
            infos = self.zip.infolist()
        except (zipfile.BadZipFile, zipfile.LargeZipFile, OSError, ValueError, EOFError):
            _fail(422, "invalid_office")
        if len(infos) > MAX_ENTRIES:
            _fail(413, "office_too_large")
        self.names = {}
        total = 0
        for info in infos:
            _safe_name(info.filename)
            if info.filename in self.names:
                _fail(422, "invalid_office")
            if info.flag_bits & 0x1:
                _fail(422, "encrypted_office")
            if info.file_size < 0 or info.compress_size < 0:
                _fail(422, "invalid_office")
            total += info.file_size
            if info.file_size > MAX_TOTAL or total > MAX_TOTAL:
                _fail(413, "office_too_large")
            if info.file_size > 1024**2 and (not info.compress_size or info.file_size / info.compress_size > MAX_RATIO):
                _fail(413, "office_too_large")
            self.names[info.filename] = info
        self.total = 0
        self.cache = {}

    def has(self, name):
        return name in self.names

    def read(self, name, limit):
        if name in self.cache:
            return self.cache[name]
        info = self.names.get(name)
        if info is None:
            _fail(422, "invalid_office")
        if info.file_size > limit:
            _fail(413, "office_too_large")
        try:
            with self.zip.open(info) as stream:
                data = stream.read(limit + 1)
        except (zipfile.BadZipFile, RuntimeError, NotImplementedError, OSError, EOFError, ValueError):
            _fail(422, "invalid_office")
        if len(data) > limit:
            _fail(413, "office_too_large")
        self.total += len(data)
        if self.total > MAX_TOTAL:
            _fail(413, "office_too_large")
        if name.endswith((".xml", ".rels")):
            self.cache[name] = data
        return data

    def xml(self, name):
        data = self.read(name, MAX_XML)
        upper = data.upper()
        if b"<!DOCTYPE" in upper or b"<!ENTITY" in upper:
            _fail(422, "unsafe_office")
        try:
            return ET.fromstring(data)
        except (ET.ParseError, ValueError, RecursionError):
            _fail(422, "invalid_office")


def _rels(pkg, part):
    directory, base = posixpath.split(part)
    relpath = posixpath.join(directory, "_rels", base + ".rels") if directory else "_rels/" + base + ".rels"
    if not pkg.has(relpath):
        return {}
    root = pkg.xml(relpath)
    result = {}
    for rel in root:
        if not rel.tag.endswith("}Relationship"):
            continue
        rid, target, mode = rel.get("Id"), rel.get("Target"), rel.get("TargetMode")
        if not rid or target is None:
            continue
        if mode == "External":
            result[rid] = {"external": True}
            continue
        target = unquote(target)
        if "://" in target or target.startswith("//") or "\\" in target or "\x00" in target:
            _fail(422, "unsafe_office")
        if target.startswith("#"):
            continue
        resolved = target.lstrip("/") if target.startswith("/") else posixpath.join(directory, target)
        resolved = posixpath.normpath(resolved)
        if resolved in (".", "..") or resolved.startswith("../") or resolved.startswith("/"):
            _fail(422, "unsafe_office")
        result[rid] = {"target": resolved}
    return result


class _Images:
    def __init__(self, pkg):
        self.pkg = pkg
        self.items = []
        self.by_target = {}

    def add(self, rels, rid, strict=True):
        if not rid:
            return None
        rel = rels.get(rid)
        if rel is None:
            if strict:
                _fail(422, "invalid_office")
            return None
        if rel.get("external"):
            return None
        target = rel.get("target")
        if not target:
            return None
        if target in self.by_target:
            return self.by_target[target]
        if not self.pkg.has(target):
            _fail(422, "invalid_office")
        raw = self.pkg.read(target, MAX_IMAGE)
        index = len(self.items)
        self.items.append({"data": raw})
        self.by_target[target] = index
        return index


class _Builder:
    def __init__(self):
        self.blocks = []
        self.page = 1
        self.part = "body"  # body | textbox | footnote | speaker_notes

    def content(self):
        return bool(self.blocks)

    def add(self, kind, text, **meta):
        text = _clean_text(text)
        if not text:
            return
        self.blocks.append({"kind": kind, "text": text, "page": self.page, "source_part": self.part, **meta})

    def image(self, index, alt):
        if index is None:
            return
        alt = _alt(alt, f"图片 {len(self.blocks) + 1}")
        self.blocks.append({"kind": "image", "text": alt, "alt": alt, "image": index, "page": self.page})


class _Numbering:
    ORDERED = {
        "decimal", "decimalZero", "lowerLetter", "upperLetter", "lowerRoman", "upperRoman",
        "chineseCounting", "chineseCountingThousand", "ideographDigital", "japaneseCounting",
        "koreanCounting", "decimalEnclosedCircle", "ordinal",
    }

    def __init__(self, pkg):
        self.formats = {}
        self.counters = {}
        if not pkg.has("word/numbering.xml"):
            return
        root = pkg.xml("word/numbering.xml")
        abstract = {}
        for node in root.findall(f"{{{W}}}abstractNum"):
            levels = {}
            for level in node.findall(f"{{{W}}}lvl"):
                ilvl, fmt = level.get(f"{{{W}}}ilvl"), level.find(f"{{{W}}}numFmt")
                if ilvl is not None and fmt is not None:
                    levels[ilvl] = fmt.get(f"{{{W}}}val")
            abstract[node.get(f"{{{W}}}abstractNumId")] = levels
        for node in root.findall(f"{{{W}}}num"):
            num_id, ref = node.get(f"{{{W}}}numId"), node.find(f"{{{W}}}abstractNumId")
            if num_id is not None and ref is not None:
                self.formats[num_id] = abstract.get(ref.get(f"{{{W}}}val"), {})

    def ordered(self, num_id, ilvl):
        return self.formats.get(num_id, {}).get(ilvl) in self.ORDERED

    def next(self, num_id, ilvl):
        counters = self.counters.setdefault(num_id, [0] * 9)
        level = int(ilvl)
        counters[level] += 1
        for deeper in range(level + 1, 9):
            counters[deeper] = 0
        return counters[level]


def _docx_segments(element, images, rels, page):
    segments = []

    def walk(node):
        tag = node.tag
        if tag in _MATH:
            text, verified = office_math.linearize(node, page)
            segments.append(("text", text) if verified else ("math", text))
            return
        if tag == f"{{{W}}}txbxContent":
            segments.append(("textbox", node))
            return
        if tag == _ALT:  # Choice and Fallback repeat one drawing; walk a single branch only.
            next((walk(child) for child in node if len(child)), None)
            return
        if tag in (f"{{{W}}}pPr", f"{{{W}}}rPr", f"{{{W}}}del", f"{{{W}}}moveFrom",
                   f"{{{W}}}instrText", f"{{{W}}}delText", f"{{{W}}}proofErr"):
            return
        if tag == f"{{{W}}}t":
            segments.append(("text", node.text or ""))
        elif tag == f"{{{W}}}tab":
            segments.append(("text", "\t"))
        elif tag == f"{{{W}}}br":
            segments.append(("page",) if node.get(f"{{{W}}}type") == "page" else ("text", "\n"))
        elif tag == f"{{{W}}}cr":
            segments.append(("text", "\n"))
        elif tag == f"{{{W}}}noBreakHyphen":
            segments.append(("text", "-"))
        elif tag == f"{{{W}}}sym":
            try:
                segments.append(("text", chr(int(node.get(f"{{{W}}}char"), 16))))
            except (TypeError, ValueError):
                pass
        elif tag in (f"{{{W}}}drawing", f"{{{W}}}pict"):
            # Pictures are collected, and a text box nested in the same shape becomes its own part.
            (parts.docx_drawing if tag == f"{{{W}}}drawing" else parts.docx_pict)(node, segments, images, rels)
            segments.extend(("textbox", box) for box in node.iter(f"{{{W}}}txbxContent"))
        else:
            for child in node:
                walk(child)

    walk(element)
    return segments


def _docx_paragraph(node, builder, images, rels, numbering):
    ppr = node.find(f"{{{W}}}pPr")
    style = ppr.find(f"{{{W}}}pStyle") if ppr is not None else None
    style_val = (style.get(f"{{{W}}}val") or "") if style is not None else ""
    level = None
    match = re.fullmatch(r"heading\s*([1-6])", style_val, re.I)
    if match:
        level = int(match[1])
    elif style_val.lower() == "title":
        level = 1
    outline = ppr.find(f"{{{W}}}outlineLvl") if ppr is not None else None
    if outline is not None:
        try:
            candidate = int(outline.get(f"{{{W}}}val")) + 1
            if 1 <= candidate <= 6:
                level = candidate
        except (TypeError, ValueError):
            pass
    kind, meta = "paragraph", {}
    num_pr = ppr.find(f"{{{W}}}numPr") if ppr is not None else None
    if level is not None:
        kind, meta = "heading", {"level": level}
    elif num_pr is not None:
        num_id_node, ilvl_node = num_pr.find(f"{{{W}}}numId"), num_pr.find(f"{{{W}}}ilvl")
        num_id = num_id_node.get(f"{{{W}}}val") if num_id_node is not None else "0"
        try:
            ilvl = max(0, min(8, int(ilvl_node.get(f"{{{W}}}val")))) if ilvl_node is not None else 0
        except (TypeError, ValueError):
            ilvl = 0
        if num_id and num_id != "0":
            kind, meta = "list", {"level": ilvl + 1}
            if numbering.ordered(num_id, str(ilvl)):
                meta["number"] = numbering.next(num_id, str(ilvl))
    elif "quote" in style_val.lower():
        kind = "quote"
    if ppr is not None and ppr.find(f"{{{W}}}pageBreakBefore") is not None and builder.content():
        builder.page += 1
    segments = _docx_segments(node, images, rels, builder.page)
    buffer = []

    def flush():
        if buffer:
            builder.add(kind, "".join(buffer), **meta)
            buffer.clear()

    for segment in segments:
        if segment[0] == "text":
            buffer.append(segment[1])
        elif segment[0] == "math":  # an unconfirmed formula keeps its place but marks the block
            buffer.append(segment[1])
            meta.setdefault("formula_status", "unverified")
        elif segment[0] == "page":
            flush()
            builder.page += 1
        elif segment[0] == "textbox":
            flush()
            parts.docx_textbox(segment[1], builder, images, rels, numbering, _docx_paragraph, "textbox")
        else:
            flush()
            builder.image(segment[1], segment[2])
    flush()
    if ppr is not None:
        sect = ppr.find(f"{{{W}}}sectPr")
        kind_node = sect.find(f"{{{W}}}type") if sect is not None else None
        if kind_node is not None and (kind_node.get(f"{{{W}}}val") or "") in ("nextPage", "oddPage", "evenPage"):
            builder.page += 1


def _docx_flow(container, builder, images, rels, numbering):
    for node in container:
        if node.tag == f"{{{W}}}p":
            _docx_paragraph(node, builder, images, rels, numbering)
        elif node.tag == f"{{{W}}}tbl":
            parts.docx_table(node, builder)
        elif node.tag == f"{{{W}}}sdt":
            content = node.find(f"{{{W}}}sdtContent")
            if content is not None:
                _docx_flow(content, builder, images, rels, numbering)


def _parse_docx(pkg):
    document = pkg.xml("word/document.xml")
    if not document.tag.endswith("}document"):
        _fail(422, "invalid_office")
    body = document.find(f"{{{W}}}body")
    if body is None:
        _fail(422, "invalid_office")
    builder = _Builder()
    images = _Images(pkg)
    rels = _rels(pkg, "word/document.xml")
    numbering = _Numbering(pkg)
    _docx_flow(body, builder, images, rels, numbering)
    parts.docx_footnotes(pkg, rels, builder, images, numbering, _docx_paragraph)
    return builder.blocks, images.items


def _pptx_shape(shape, builder, images, rels):
    nv = shape.find(f"{{{P}}}nvSpPr/{{{P}}}nvPr")
    placeholder = nv.find(f"{{{P}}}ph") if nv is not None else None
    is_title = placeholder is not None and (placeholder.get("type") or "") in ("title", "ctrTitle")
    body = shape.find(f"{{{P}}}txBody")
    if body is None:
        return
    counters = [0] * 9
    for paragraph in body.findall(f"{{{A}}}p"):
        ppr = paragraph.find(f"{{{A}}}pPr")
        try:
            lvl = max(0, min(8, int(ppr.get("lvl", "0")))) if ppr is not None else 0
        except (TypeError, ValueError):
            lvl = 0
        bullet = ppr is not None and any(
            ppr.find(f"{{{A}}}{name}") is not None for name in ("buChar", "buAutoNum", "buBlip"))
        text, verified = parts.pptx_text(paragraph, builder.page)
        if not text:
            continue
        status = {} if verified else {"formula_status": "unverified"}
        if is_title:
            builder.add("heading", text, level=1, **status)
        elif bullet:
            meta = {"level": lvl + 1, **status}
            if ppr.find(f"{{{A}}}buAutoNum") is not None:
                counters[lvl] += 1
                for deeper in range(lvl + 1, 9):
                    counters[deeper] = 0
                meta["number"] = counters[lvl]
            builder.add("list", text, **meta)
        else:
            builder.add("paragraph", text, **status)


def _pptx_shapes(container, builder, images, rels):
    for node in container:
        if node.tag == f"{{{P}}}sp":
            _pptx_shape(node, builder, images, rels)
        elif node.tag == f"{{{P}}}pic":
            parts.pptx_picture(node, builder, images, rels)
        elif node.tag == f"{{{P}}}graphicFrame":
            parts.pptx_table(node, builder)
        elif node.tag == f"{{{P}}}grpSp":
            _pptx_shapes(node, builder, images, rels)
        elif node.tag.endswith("}AlternateContent"):
            for branch in node:
                if len(branch):
                    _pptx_shapes(branch, builder, images, rels)
                    break


def _parse_pptx(pkg):
    presentation = pkg.xml("ppt/presentation.xml")
    if not presentation.tag.endswith("}presentation"):
        _fail(422, "invalid_office")
    rels = _rels(pkg, "ppt/presentation.xml")
    slide_list = presentation.find(f"{{{P}}}sldIdLst")
    slides = []
    if slide_list is not None:
        for slide in slide_list.findall(f"{{{P}}}sldId"):
            rid = slide.get(f"{{{R}}}id")
            rel = rels.get(rid) if rid else None
            if not rel or rel.get("external") or not rel.get("target"):
                _fail(422, "invalid_office")
            slides.append(rel["target"])
    builder = _Builder()
    images = _Images(pkg)
    for page, part in enumerate(slides, 1):
        if not pkg.has(part):
            _fail(422, "invalid_office")
        builder.page = page
        root = pkg.xml(part)
        tree = root.find(f"{{{P}}}cSld/{{{P}}}spTree")
        rels = _rels(pkg, part)
        if tree is not None:
            _pptx_shapes(tree, builder, images, rels)
        parts.pptx_notes(pkg, rels, builder)
    return builder.blocks, images.items


def classify(data):
    """Return 'pdf', 'docx', 'pptx', 'image' or None from magic and package structure."""
    if data[:5] == b"%PDF-":
        return "pdf"
    if data.startswith((b"\x89PNG\r\n\x1a\n", b"\xff\xd8\xff")) or (
            data[:4] == b"RIFF" and data[8:12] == b"WEBP"):
        return "image"
    try:
        with zipfile.ZipFile(io.BytesIO(data)) as archive:
            infos = archive.infolist()
            if len(infos) > MAX_ENTRIES:
                return None
            names = {info.filename for info in infos}
    except (zipfile.BadZipFile, zipfile.LargeZipFile, OSError, ValueError, EOFError):
        return None
    if "word/document.xml" in names:
        return "docx"
    if "ppt/presentation.xml" in names:
        return "pptx"
    return None


def parse(data, kind):
    """Parse a DOCX or PPTX byte string into article blocks and raw embedded images."""
    if len(data) > MAX_OFFICE:
        _fail(413, "office_too_large")
    if kind == "docx":
        pkg = _Package(data)
        if not pkg.has("word/document.xml"):
            _fail(422, "invalid_office")
        blocks, images = _parse_docx(pkg)
    elif kind == "pptx":
        pkg = _Package(data)
        if not pkg.has("ppt/presentation.xml"):
            _fail(422, "invalid_office")
        blocks, images = _parse_pptx(pkg)
    else:
        _fail(422, "invalid_office")
    if not blocks:
        _fail(422, "no_course_content")
    return blocks, images
