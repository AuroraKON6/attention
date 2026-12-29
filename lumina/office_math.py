"""Linearize OMML formulas (m:oMath / m:oMathPara) in document order. Standard library only (V14-17).

A formula is rendered as plain linear text. Anything not understood here (matrices, aligned arrays,
objects, missing glyphs) becomes a page-stamped placeholder and marks the block unverified, so an
unconfirmed formula can never be treated as a settled statement or an answer key.
"""

M = "{http://schemas.openxmlformats.org/officeDocument/2006/math}"
MC = "{http://schemas.openxmlformats.org/markup-compatibility/2006}"

PENDING = "［公式待核：第 {page} 页］"
# Containers whose children simply concatenate in order.
GROUPS = {"oMath", "oMathPara", "e", "num", "den", "sub", "sup", "deg", "fName", "lim"}
STRUCTURAL = {"r", "f", "sSub", "sSup", "sSubSup", "rad", "d", "nary", "func"}
CHARS = {"sum": "∑", "int": "∫", "prod": "∏", "coprod": "∐", "oint": "∮", "iint": "∬"}


def placeholder(page) -> str:
    return PENDING.format(page=page)


def _wrap(text: str) -> str:
    return text if len(text) == 1 else "{" + text + "}"


def _sequence(node) -> tuple[str, bool]:
    parts, verified = [], True
    for child in node:
        text, ok = _render(child)
        verified = verified and ok
        parts.append(text)
    return "".join(parts), verified


def _part(node, name, required=False) -> tuple[str, bool]:
    """Optional children (m:deg, nary limits) may be absent; a missing required child stays unverified."""
    child = node.find(M + name)
    return _sequence(child) if child is not None else ("", not required)


def _run(node):
    """A math run: only its m:t text is output, so ordinary w:t / a:t is never duplicated."""
    text = "".join(child.text or "" for child in node.iter(M + "t"))
    # Missing glyphs: control characters other than whitespace, or an unpaired surrogate.
    bad = any((ord(ch) < 32 and ch not in "\t\n") or 0xD800 <= ord(ch) <= 0xDFFF for ch in text)
    return text, not bad


def _attribute(node, group, name, default):
    props = node.find(M + group)
    item = props.find(M + name) if props is not None else None
    return item.get(M + "val", default) if item is not None else default


def _script(node, name) -> tuple[str, bool]:
    base, ok = _part(node, "e", required=True)
    for tag, mark in (("sub", "_"), ("sup", "^")):
        if name != "sSup" and tag == "sub" or name != "sSub" and tag == "sup":
            value, found = _part(node, tag, required=True)
            base += mark + _wrap(value)
            ok = ok and found and bool(value)
    return base, ok


def _render(node) -> tuple[str, bool]:
    tag = node.tag
    if tag.startswith(MC):  # mc:AlternateContent repeats one object; take its first branch with content.
        return next((_render(child) for child in node if len(child)), ("", False))
    if not tag.startswith(M):
        # Formatting/annotation elements (m:ctrlPr, w:rPr, ...) carry no math text of their own.
        return "", tag.rsplit("}", 1)[-1].endswith("Pr")
    name = tag[len(M):]
    if name == "r":
        return _run(node)
    if name == "f":
        num, ok_num = _part(node, "num", required=True)
        den, ok_den = _part(node, "den", required=True)
        return f"({num})/({den})", ok_num and ok_den
    if name in ("sSub", "sSup", "sSubSup"):
        return _script(node, name)
    if name == "rad":
        degree, ok_deg = _part(node, "deg")
        body, ok_body = _part(node, "e", required=True)
        return "√" + (f"[{degree}]" if degree else "") + f"({body})", ok_deg and ok_body
    if name == "d":
        inner, ok = _sequence(node)
        return _attribute(node, "dPr", "begChr", "(") + inner + _attribute(node, "dPr", "endChr", ")"), ok
    if name == "nary":
        base, ok = _part(node, "e", required=True)
        text = CHARS.get(_attribute(node, "naryPr", "chr", "∫"), _attribute(node, "naryPr", "chr", "∫"))
        for part, mark in (("sub", "_"), ("sup", "^")):
            value, found = _part(node, part)
            if value:
                text += mark + _wrap(value)
            ok = ok and found
        return text + f" ({base})", ok
    if name == "func":
        label, ok_label = _part(node, "fName", required=True)
        body, ok_body = _part(node, "e", required=True)
        return label + f"({body})", ok_label and ok_body
    if name in GROUPS:
        return _sequence(node)
    return "", False  # matrices, equation arrays, limits, accents, objects: never guessed


def linearize(node, page) -> tuple[str, bool]:
    """Text for one m:oMath / m:oMathPara and whether every part of it was understood."""
    try:
        text, verified = _render(node)
    except (AttributeError, TypeError, ValueError, RecursionError):
        text, verified = "", False
    if not verified or not text.strip():
        return placeholder(page), False
    return text, True
