"""DOCX/PPTX part walkers: drawings, tables, text boxes, footnotes and speaker notes (V14-17).

Text boxes, footnotes and speaker notes are ordinary blocks tagged with their source part; speaker
notes are hidden by default and never enter the question bank, concepts, Studio or outbound material.
"""
import re

W = "http://schemas.openxmlformats.org/wordprocessingml/2006/main"
A = "http://schemas.openxmlformats.org/drawingml/2006/main"
P = "http://schemas.openxmlformats.org/presentationml/2006/main"
R = "http://schemas.openxmlformats.org/officeDocument/2006/relationships"
WP = "http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing"
V = "urn:schemas-microsoft-com:vml"
MC = "http://schemas.openxmlformats.org/markup-compatibility/2006"


def clean_text(text):
    text = text.replace("\r\n", "\n").replace("\r", "\n").replace("\x00", "")
    text = "".join(ch for ch in text if ch in "\n\t" or ord(ch) >= 32)
    return text.strip()


def _alt(text, fallback):
    text = clean_text(text or "").replace("\n", " ").replace("\t", " ")
    text = re.sub(r"\s+", " ", text).strip()[:200]
    return text or fallback


def visible(block) -> bool:
    """Hidden blocks stay readable to their owner but out of quizzes, Studio and outbound material."""
    from .library import study_material
    return study_material(block)


def docx_drawing(element, segments, images, rels):
    doc_pr = next((node for node in element.iter() if node.tag == f"{{{WP}}}docPr"), None)
    alt = (doc_pr.get("descr") or doc_pr.get("title") or doc_pr.get("name") or "") if doc_pr is not None else ""
    for blip in element.iter(f"{{{A}}}blip"):
        embed, link = blip.get(f"{{{R}}}embed"), blip.get(f"{{{R}}}link")
        rid = embed or link
        if not rid:
            continue
        index = images.add(rels, rid, strict=bool(embed))
        if index is not None:
            segments.append(("image", index, alt))


def docx_pict(element, segments, images, rels):
    shape = next((node for node in element.iter() if node.tag == f"{{{V}}}shape"), None)
    alt = (shape.get("alt") or shape.get("title") or "") if shape is not None else ""
    for data in element.iter(f"{{{V}}}imagedata"):
        rid = data.get(f"{{{R}}}id")
        if not rid:
            continue
        index = images.add(rels, rid, strict=False)
        if index is not None:
            segments.append(("image", index, alt))


def docx_cell_text(cell, page=1):
    """Cell text in document order; embedded OMML linearizes in place exactly like paragraphs."""
    from . import office_math
    parts, verified = [], True

    def walk(node):
        nonlocal verified
        if node.tag in (office_math.M + "oMath", office_math.M + "oMathPara"):
            text, ok = office_math.linearize(node, page)
            parts.append(text)
            verified = verified and ok
        elif node.tag == f"{{{W}}}t":
            parts.append(node.text or "")
        elif node.tag == f"{{{W}}}tab":
            parts.append("\t")
        elif node.tag in (f"{{{W}}}br", f"{{{W}}}cr"):
            parts.append("\n")
        else:
            for child in node:
                walk(child)

    values = []
    for paragraph in cell.findall(f"{{{W}}}p"):
        parts.clear()
        walk(paragraph)
        value = clean_text("".join(parts)).replace("\n", " ")
        if value:
            values.append(value)
    return " ".join(values), verified


def docx_table(table, builder):
    rows, verified = [], True
    for row in table.findall(f"{{{W}}}tr"):
        cells = []
        for cell in row.findall(f"{{{W}}}tc"):
            text, ok = docx_cell_text(cell, builder.page)
            cells.append(text)
            verified = verified and ok
        if any(cells):
            rows.append("\t".join(cells))
    if rows:
        meta = {} if verified else {"formula_status": "unverified"}
        builder.add("table", "\n".join(rows), **meta)


def docx_textbox(content, builder, images, rels, numbering, paragraph, part):
    """A w:txbxContent holds its own paragraphs; emit them as blocks of their own source part."""
    outer = builder.part
    builder.part = part
    try:
        for node in content:
            if node.tag == f"{{{W}}}p":
                paragraph(node, builder, images, rels, numbering)
            elif node.tag == f"{{{W}}}tbl":
                docx_table(node, builder)
    finally:
        builder.part = outer


def docx_footnotes(pkg, rels, builder, images, numbering, paragraph):
    """Word footnotes are appended after the body flow, each tagged with its source part."""
    target = next((rel["target"] for rel in rels.values() if rel.get("target", "").endswith("footnotes.xml")), None)
    if target is None or not pkg.has(target):
        return
    root = pkg.xml(target)
    outer = builder.part
    builder.part = "footnote"
    try:
        for note in root.findall(f"{{{W}}}footnote"):
            if note.get(f"{{{W}}}id") in ("-1", "0"):  # separator and continuationSeparator
                continue
            for node in note.findall(f"{{{W}}}p"):
                paragraph(node, builder, images, rels, numbering)
    finally:
        builder.part = outer


def pptx_text(element, page=1):
    """Shape text in document order with the verified flag; formulas are linearized, never dropped."""
    from . import office_math
    parts, verified = [], True

    def walk(node):
        nonlocal verified
        if node.tag.startswith(office_math.M) and node.tag.endswith(("}oMath", "}oMathPara")):
            text, ok = office_math.linearize(node, page)
            parts.append(text)
            verified = verified and ok
        elif node.tag == f"{{{A}}}t":
            parts.append(node.text or "")
        elif node.tag == f"{{{A}}}br":
            parts.append("\n")
        elif node.tag == f"{{{A}}}tab":
            parts.append("\t")
        else:
            for child in node:
                walk(child)

    walk(element)
    return clean_text("".join(parts)), verified


def pptx_table(frame, builder):
    table = frame.find(f".//{{{A}}}tbl")
    if table is None:
        return
    rows, verified = [], True
    for row in table.findall(f"{{{A}}}tr"):
        cells = []
        for cell in row.findall(f"{{{A}}}tc"):
            paragraphs = [pptx_text(p, builder.page) for p in cell.findall(f"{{{A}}}txBody/{{{A}}}p")]
            cells.append(" ".join(text for text, _ in paragraphs if text))
            verified = verified and all(ok for _, ok in paragraphs)
        if any(cells):
            rows.append("\t".join(cells))
    if rows:
        meta = {} if verified else {"formula_status": "unverified"}
        builder.add("table", "\n".join(rows), **meta)


def pptx_picture(picture, builder, images, rels):
    nv = picture.find(f"{{{P}}}nvPicPr/{{{P}}}cNvPr")
    alt = (nv.get("descr") or nv.get("title") or nv.get("name") or "") if nv is not None else ""
    blip = picture.find(f".//{{{A}}}blip")
    if blip is None:
        return
    embed, link = blip.get(f"{{{R}}}embed"), blip.get(f"{{{R}}}link")
    rid = embed or link
    if not rid:
        return
    index = images.add(rels, rid, strict=bool(embed))
    if index is not None:
        builder.image(index, alt)


def pptx_notes(pkg, rels, builder):
    """Speaker notes of one slide: hidden blocks, so they are never study material by default."""
    target = next((rel["target"] for rel in rels.values()
                   if rel.get("target", "").split("/")[-1].startswith("notesSlide")), None)
    if target is None or not pkg.has(target):
        return
    tree = pkg.xml(target).find(f"{{{P}}}cSld/{{{P}}}spTree")
    if tree is None:
        return
    for shape in tree.iter(f"{{{P}}}sp"):
        for paragraph in shape.findall(f"{{{P}}}txBody/{{{A}}}p"):
            text, verified = pptx_text(paragraph, builder.page)
            if text:
                meta = {} if verified else {"formula_status": "unverified"}
                builder.add("paragraph", text, source_part="speaker_notes", visibility="hidden", **meta)
