"""Zero-dependency OOXML PowerPoint writer for 16:9 Studio decks."""
from __future__ import annotations

from io import BytesIO
import re
from xml.etree import ElementTree as ET
import zipfile

from PIL import Image

P_NS = "http://schemas.openxmlformats.org/presentationml/2006/main"
A_NS = "http://schemas.openxmlformats.org/drawingml/2006/main"
R_NS = "http://schemas.openxmlformats.org/officeDocument/2006/relationships"
REL_NS = "http://schemas.openxmlformats.org/package/2006/relationships"
CT_NS = "http://schemas.openxmlformats.org/package/2006/content-types"
REL_T = "http://schemas.openxmlformats.org/officeDocument/2006/relationships/"
ET.register_namespace("p", P_NS)
ET.register_namespace("a", A_NS)
ET.register_namespace("r", R_NS)
W, H = 12192000, 6858000
DECL = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
MIME = "application/vnd.openxmlformats-officedocument.presentationml.presentation"
_BAD = re.compile(r"[\x00-\x08\x0b\x0c\x0e-\x1f\x7f\ud800-\udfff\ufffe\uffff]")
PALETTES = {
    "warm_paper": dict(bg="F7F2E7", text="2B2420", accent="C65D3B", muted="7C6A5A", card="EFE4D2", soft="E2D3BC"),
    "charcoal": dict(bg="1F1D1B", text="F4EDE2", accent="E08A5B", muted="B8AC9C", card="2E2A26", soft="3E3833"),
    "academic": dict(bg="F3F5F8", text="1D2A3A", accent="2F5D8A", muted="61748B", card="E4EBF3", soft="CEDAE8"),
    "mint": dict(bg="F1F8F4", text="1E3328", accent="2E8B6A", muted="5F7F6F", card="DFF0E7", soft="C2E1D1"),
}
LAYOUT_RANK = {"cover": 0, "text_image": 1, "process": 2, "metrics": 3, "comparison": 4, "summary": 5, "agenda": 6}


def _clean(value) -> str:
    return _BAD.sub("", str("" if value is None else value))


_NS = {"p": P_NS, "a": A_NS, "r": R_NS}


def _q(prefix: str, tag: str) -> str:
    return f"{{{_NS[prefix]}}}{tag}"


class _Ids:
    def __init__(self):
        self.value = 0

    def next_id(self) -> int:
        self.value += 1
        return self.value


def _sub(parent, prefix, tag, attrs=None, text=None):
    node = ET.SubElement(parent, _q(prefix, tag), {k: str(v) for k, v in (attrs or {}).items()})
    if text is not None:
        node.text = _clean(text)
    return node


def _paragraphs(tx_body, items, default):
    for item in items or [dict(text="")]:
        p = _sub(tx_body, "a", "p")
        attrs = {"algn": item.get("align", "l")}
        ppr = _sub(p, "a", "pPr", attrs)
        if item.get("bullet"):
            ppr.set("marL", "228600"); ppr.set("indent", "-228600")
            _sub(ppr, "a", "buChar", {"char": "•"})
        run = _sub(p, "a", "r")
        rpr = _sub(run, "a", "rPr", {"lang": item.get("lang", "zh-CN"),
                                     "sz": int(item.get("size", default[0]) * 100),
                                     **({"b": "1"} if item.get("bold", default[1]) else {})})
        fill = _sub(rpr, "a", "solidFill")
        _sub(fill, "a", "srgbClr", {"val": item.get("color", default[2])})
        _sub(run, "a", "t", text=item.get("text", ""))


def _shape(ids, sp_tree, x, y, w, h, items, pal, *, fill=None, line=None, geom="rect",
           anchor="t", size=20, bold=False, color=None, align="l", name=None):
    sid = ids.next_id()
    sp = _sub(sp_tree, "p", "sp")
    nv = _sub(sp, "p", "nvSpPr")
    _sub(nv, "p", "cNvPr", {"id": sid, "name": _clean(name or f"Shape {sid}")})
    _sub(nv, "p", "cNvSpPr"); _sub(nv, "p", "nvPr")
    pr = _sub(sp, "p", "spPr")
    xfrm = _sub(pr, "a", "xfrm")
    _sub(xfrm, "a", "off", {"x": int(x), "y": int(y)}); _sub(xfrm, "a", "ext", {"cx": int(w), "cy": int(h)})
    g = _sub(pr, "a", "prstGeom", {"prst": geom}); _sub(g, "a", "avLst")
    if fill:
        sf = _sub(pr, "a", "solidFill"); _sub(sf, "a", "srgbClr", {"val": fill})
    else:
        _sub(pr, "a", "noFill")
    ln = _sub(pr, "a", "ln", {"w": 12700} if line else {})
    if line:
        sf = _sub(ln, "a", "solidFill"); _sub(sf, "a", "srgbClr", {"val": line})
    else:
        _sub(ln, "a", "noFill")
    body = _sub(sp, "p", "txBody")
    _sub(body, "a", "bodyPr", {"wrap": "square", "anchor": anchor, "lIns": 91440, "rIns": 91440,
                               "tIns": 45720, "bIns": 45720})
    _sub(body, "a", "lstStyle")
    normalized = []
    for item in items or [dict(text="")]:
        normalized.append({"lang": "zh-CN", "size": size, "bold": bold, "color": color or pal["text"],
                           "align": align, **item})
    _paragraphs(body, normalized, (size, bold, color or pal["text"]))
    return sp


def _text(ids, sp_tree, x, y, w, h, text, pal, bullet=False, **kw):
    items = text if isinstance(text, list) else [dict(text=text, bullet=bullet)]
    return _shape(ids, sp_tree, x, y, w, h, items, pal, **kw)


def _card(ids, sp_tree, x, y, w, h, items, pal, accent=False, **kw):
    kw.setdefault("anchor", "ctr")
    kw.setdefault("fill", pal["card"])
    kw.setdefault("geom", "roundRect")
    if accent:
        kw.setdefault("line", pal["accent"])
    return _shape(ids, sp_tree, x, y, w, h, items, pal, **kw)


def _pic(ids, sp_tree, rid, x, y, w, h, image_size=None):
    sid = ids.next_id()
    pic = _sub(sp_tree, "p", "pic")
    nv = _sub(pic, "p", "nvPicPr")
    _sub(nv, "p", "cNvPr", {"id": sid, "name": f"Picture {sid}"})
    lock = _sub(nv, "p", "cNvPicPr"); _sub(lock, "a", "picLocks", {"noChangeAspect": "1"})
    _sub(nv, "p", "nvPr")
    fill = _sub(pic, "p", "blipFill")
    blip = _sub(fill, "a", "blip")
    blip.set(_q("r", "embed"), rid)
    if image_size:
        source_ratio = image_size[0] / image_size[1]
        target_ratio = w / h
        crop = {}
        if source_ratio > target_ratio:
            crop["l"] = crop["r"] = round((1 - target_ratio / source_ratio) * 50000)
        elif source_ratio < target_ratio:
            crop["t"] = crop["b"] = round((1 - source_ratio / target_ratio) * 50000)
        if crop:
            _sub(fill, "a", "srcRect", crop)
    stretch = _sub(fill, "a", "stretch"); _sub(stretch, "a", "fillRect")
    pr = _sub(pic, "p", "spPr")
    xfrm = _sub(pr, "a", "xfrm")
    _sub(xfrm, "a", "off", {"x": int(x), "y": int(y)}); _sub(xfrm, "a", "ext", {"cx": int(w), "cy": int(h)})
    g = _sub(pr, "a", "prstGeom", {"prst": "rect"}); _sub(g, "a", "avLst")


def _sp_tree(ids, root):
    csld = _sub(root, "p", "cSld")
    tree = _sub(csld, "p", "spTree")
    nv = _sub(tree, "p", "nvGrpSpPr")
    _sub(nv, "p", "cNvPr", {"id": ids.next_id(), "name": ""}); _sub(nv, "p", "cNvGrpSpPr"); _sub(nv, "p", "nvPr")
    grp = _sub(tree, "p", "grpSpPr")
    xfrm = _sub(grp, "a", "xfrm")
    for tag, attrs in (("off", {"x": 0, "y": 0}), ("ext", {"cx": 0, "cy": 0}),
                       ("chOff", {"x": 0, "y": 0}), ("chExt", {"cx": 0, "cy": 0})):
        _sub(xfrm, "a", tag, attrs)
    return tree


def _xml(node) -> bytes:
    return (DECL + ET.tostring(node, encoding="unicode")).encode("utf-8")


def _items(bullets, size=20, get_color=None, get_extra=None):
    out = []
    for i, text in enumerate(bullets):
        item = dict(text=text, bullet=True, size=size)
        if get_color:
            item["color"] = get_color(i)
        if get_extra:
            item.update(get_extra(i))
        out.append(item)
    return out or [dict(text="")]


def _editorial(ids, sp_tree, slide, pal, png_rid, image_size=None):
    layout = slide.get("layout", "text_image")
    title = slide.get("title", ""); bullets = slide.get("bullets") or []
    visual = slide.get("visual") or {}; diagram = visual.get("diagram") or {}
    _shape(ids, sp_tree, 0, 0, W, H, [dict(text="")], pal, fill=pal["bg"])
    _shape(ids, sp_tree, 0, 0, W, 150000, [dict(text="")], pal, fill=pal["accent"])
    body_w = 8000000 if png_rid else W - 2 * 640000
    if png_rid and layout in ("cover", "text_image"):
        _pic(ids, sp_tree, png_rid, 6500000, 0, W - 6500000, H, image_size)
        body_w = 5600000
    elif png_rid:
        _pic(ids, sp_tree, png_rid, 8800000, 380000, 3000000, H - 760000, image_size)
        body_w = 7900000
    if layout == "cover":
        _text(ids, sp_tree, 700000, 1450000, body_w, 1700000, title, pal, size=42, bold=True)
        subtitle = slide.get("subtitle") or diagram.get("subtitle") or ""
        if subtitle:
            _text(ids, sp_tree, 700000, 3150000, body_w, 650000, subtitle, pal, size=20, color=pal["muted"])
        highlights = list(dict.fromkeys((diagram.get("highlights") or []) + bullets))
        _shape(ids, sp_tree, 700000, 3950000, 130000, 1600000, [dict(text="")], pal, fill=pal["accent"])
        _text(ids, sp_tree, 920000, 3950000, body_w - 300000, 1700000,
              _items(highlights, 18, get_extra=lambda i: dict(bullet=False)), pal)
    elif layout == "agenda":
        _text(ids, sp_tree, 640000, 420000, body_w, 700000, title, pal, size=30, bold=True)
        items = [dict(index=i + 1, title=b) for i, b in enumerate(bullets)]
        count = max(1, len(items)); row = min(820000, 5100000 // count)
        for i, entry in enumerate(items):
            y = 1350000 + i * row
            _card(ids, sp_tree, 640000, y, 760000, row - 120000,
                  [dict(text=f"{entry.get('index', i + 1):02d}", size=22, bold=True, color=pal["accent"], align="ctr")], pal)
            _text(ids, sp_tree, 1560000, y, body_w - 1050000, row - 120000,
                  entry.get("title", ""), pal, size=20, anchor="ctr")
    elif layout == "comparison":
        _text(ids, sp_tree, 640000, 420000, body_w, 700000, title, pal, size=30, bold=True)
        half = (len(bullets) + 1) // 2
        left = dict(label=(diagram.get("left") or {}).get("label", "要点 A"), points=bullets[:half])
        right = dict(label=(diagram.get("right") or {}).get("label", "要点 B"), points=bullets[half:])
        col_w = (body_w - 320000) // 2
        for i, side in enumerate((left, right)):
            x = 640000 + i * (col_w + 320000)
            _card(ids, sp_tree, x, 1320000, col_w, 4700000, [
                dict(text=side.get("label", ""), size=24, bold=True, color=pal["accent"], bullet=False),
                *[dict(text=p, size=16, bullet=True) for p in side.get("points", [])]], pal)
    elif layout == "metrics":
        _text(ids, sp_tree, 640000, 420000, body_w, 700000, title, pal, size=30, bold=True)
        metrics = diagram.get("items") or [dict(label=b[:16], value=f"0{i + 1}") for i, b in enumerate(bullets)]
        metrics = metrics[:4] or [dict(label=title, value="—")]
        gap = 220000; card_w = (body_w - gap * (len(metrics) - 1)) // len(metrics)
        for i, metric in enumerate(metrics):
            x = 640000 + i * (card_w + gap)
            _card(ids, sp_tree, x, 1500000, card_w, 2600000, [
                dict(text=metric.get("value", ""), size=40, bold=True, color=pal["accent"], align="l", bullet=False),
                dict(text=metric.get("label", ""), size=16, bullet=False)], pal, anchor="ctr")
        _text(ids, sp_tree, 640000, 4500000, body_w, 1400000,
              _items(bullets, 16), pal)
    elif layout == "process":
        _text(ids, sp_tree, 640000, 420000, body_w, 700000, title, pal, size=30, bold=True)
        steps = diagram.get("steps") or [dict(order=i + 1, label=b[:22]) for i, b in enumerate(bullets)][:5]
        steps = steps[:5] or [dict(order=1, label=title)]
        gap = 150000; box_w = (body_w - gap * (len(steps) - 1)) // len(steps)
        for i, step in enumerate(steps):
            x = 640000 + i * (box_w + gap)
            _card(ids, sp_tree, x, 1650000, box_w, 3300000, [
                dict(text=f"{step.get('order', i + 1):02d}", size=26, bold=True, color=pal["accent"], bullet=False),
                dict(text=step.get("label", ""), size=17, bullet=False)], pal, anchor="ctr")
        _text(ids, sp_tree, 640000, 5000000, body_w, 1400000, _items(bullets, 14), pal)
    elif layout == "summary":
        _text(ids, sp_tree, 640000, 420000, body_w, 700000, title, pal, size=30, bold=True)
        points = list(dict.fromkeys((diagram.get("points") or []) + bullets))
        _shape(ids, sp_tree, 640000, 1320000, 120000, 4600000, [dict(text="")], pal, fill=pal["accent"])
        _card(ids, sp_tree, 900000, 1320000, body_w - 260000, 4600000,
              _items(points, 18), pal, anchor="t")
    else:  # text_image
        copy_w = 5600000 if (png_rid or diagram) else body_w
        _text(ids, sp_tree, 640000, 520000, copy_w, 1100000, title, pal, size=32, bold=True)
        _text(ids, sp_tree, 640000, 1750000, copy_w, 4200000, _items(bullets, 18), pal)
        if not png_rid and diagram:
            points = diagram.get("points") or bullets[:4]
            _card(ids, sp_tree, 6500000, 1350000, 4300000, 4550000,
                  _items(points, 18), pal, anchor="ctr", accent=True)


def _fallback_page(ids, sp_tree, slide, pal):
    title = slide.get("title", ""); bullets = slide.get("bullets") or []
    diagram = (slide.get("visual") or {}).get("diagram") or {}
    points = bullets
    _shape(ids, sp_tree, 0, 0, W, H, [dict(text="")], pal, fill=pal["bg"])
    _shape(ids, sp_tree, 0, 0, 220000, H, [dict(text="")], pal, fill=pal["accent"])
    _text(ids, sp_tree, 620000, 700000, W - 1200000, 1400000, title, pal, size=36, bold=True)
    subtitle = diagram.get("subtitle") or ""
    if subtitle:
        _text(ids, sp_tree, 620000, 2050000, W - 1200000, 600000, subtitle, pal, size=20, color=pal["muted"])
    if len(points) > 4:
        rows = (len(points) + 1) // 2
        size = 18 if len(points) <= 6 else 16
        for column in range(2):
            chunk = points[column * rows:(column + 1) * rows]
            if chunk:
                _text(ids, sp_tree, 620000 + column * 5700000, 2850000, 5400000, 3000000,
                      _items(chunk, size), pal)
        return
    gap = 200000; count = max(1, len(points))
    card_w = (W - 1200000 - gap * (count - 1)) // count
    for i in range(count):
        x = 620000 + i * (card_w + gap)
        _card(ids, sp_tree, x, 2900000, card_w, 2700000,
              [dict(text=points[i % len(points)], size=18, bullet=False)], pal, anchor="ctr")


def _slide_part(slide, pal, png_rid, illustrated, image_size=None):
    ids = _Ids()
    root = ET.Element(_q("p", "sld"))
    tree = _sp_tree(ids, root)
    if illustrated and png_rid:
        _pic(ids, tree, png_rid, 0, 0, W, H, image_size)
    elif illustrated:
        _fallback_page(ids, tree, slide, pal)
    else:
        _editorial(ids, tree, slide, pal, png_rid, image_size)
    clr = _sub(root, "p", "clrMapOvr"); _sub(clr, "a", "masterClrMapping")
    return _xml(root)


def _notes_part(slide):
    ids = _Ids()
    root = ET.Element(_q("p", "notes"))
    tree = _sp_tree(ids, root)
    sp = _sub(tree, "p", "sp")
    nv = _sub(sp, "p", "nvSpPr")
    _sub(nv, "p", "cNvPr", {"id": ids.next_id(), "name": "Notes Placeholder 1"})
    cnv = _sub(nv, "p", "cNvSpPr"); _sub(cnv, "a", "spLocks", {"noGrp": "1"})
    nvpr = _sub(nv, "p", "nvPr"); _sub(nvpr, "p", "ph", {"type": "body", "idx": 1})
    pr = _sub(sp, "p", "spPr"); _sub(pr, "a", "noFill")
    body = _sub(sp, "p", "txBody")
    _sub(body, "a", "bodyPr"); _sub(body, "a", "lstStyle")
    text = _clean(slide.get("speaker_note", ""))
    for line in (text.splitlines() or [""]):
        p = _sub(body, "a", "p")
        run = _sub(p, "a", "r"); _sub(run, "a", "rPr", {"lang": "zh-CN", "sz": 1400})
        _sub(run, "a", "t", text=line)
    clr = _sub(root, "p", "clrMapOvr"); _sub(clr, "a", "masterClrMapping")
    return _xml(root)


def _rels(values) -> bytes:
    root = ET.Element("Relationships", {"xmlns": REL_NS})
    for rid, rtype, target in values:
        ET.SubElement(root, "Relationship", {"Id": rid, "Type": REL_T + rtype, "Target": target})
    return (DECL + ET.tostring(root, encoding="unicode")).encode()


def _content_types(slide_count: int, media_count: int) -> bytes:
    overrides = [
        ("/ppt/presentation.xml", "presentationml.presentation.main+xml"),
        ("/ppt/slideMasters/slideMaster1.xml", "presentationml.slideMaster+xml"),
        ("/ppt/slideLayouts/slideLayout1.xml", "presentationml.slideLayout+xml"),
        ("/ppt/theme/theme1.xml", "theme+xml"),
        ("/ppt/notesMasters/notesMaster1.xml", "presentationml.notesMaster+xml"),
    ]
    overrides += [(f"/ppt/slides/slide{i}.xml", "presentationml.slide+xml") for i in range(1, slide_count + 1)]
    overrides += [(f"/ppt/notesSlides/notesSlide{i}.xml", "presentationml.notesSlide+xml")
                  for i in range(1, slide_count + 1)]
    root = ET.Element("Types", {"xmlns": CT_NS})
    for ext, mime in (("rels", "application/vnd.openxmlformats-package.relationships+xml"),
                      ("xml", "application/xml"), ("png", "image/png")):
        ET.SubElement(root, "Default", {"Extension": ext, "ContentType": mime})
    for part, ctype in overrides:
        ET.SubElement(root, "Override", {"PartName": part,
                      "ContentType": "application/vnd.openxmlformats-officedocument." + ctype})
    return (DECL + ET.tostring(root, encoding="unicode")).encode()


def _presentation_xml(slide_count: int) -> bytes:
    # slide masters rId1, notes master rId2, slides rId3..
    root = ET.Element(_q("p", "presentation"), {"saveSubsetFonts": "1"})
    masters = _sub(root, "p", "sldMasterIdLst")
    _sub(masters, "p", "sldMasterId", {"id": 2147483648}).set(_q("r", "id"), "rId1")
    notes = _sub(root, "p", "notesMasterIdLst")
    _sub(notes, "p", "notesMasterId").set(_q("r", "id"), "rId2")
    ids = _sub(root, "p", "sldIdLst")
    for i in range(slide_count):
        node = _sub(ids, "p", "sldId", {"id": 256 + i})
        node.set(_q("r", "id"), f"rId{3 + i}")
    _sub(root, "p", "sldSz", {"cx": W, "cy": H, "type": "screen16x9"})
    _sub(root, "p", "notesSz", {"cx": 6858000, "cy": 9144000})
    return _xml(root)


_CLR_MAP = ('<p:clrMap bg1="lt1" tx1="dk1" bg2="lt2" tx2="dk2" accent1="accent1" accent2="accent2" '
            'accent3="accent3" accent4="accent4" accent5="accent5" accent6="accent6" hlink="hlink" folHlink="folHlink"/>')
_EMPTY_TREE = ('<p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr>'
               '<p:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/>'
               '<a:chOff x="0" y="0"/><a:chExt cx="0" cy="0"/></a:xfrm></p:grpSpPr></p:spTree>')
NS_DECL = f'xmlns:a="{A_NS}" xmlns:r="{R_NS}" xmlns:p="{P_NS}"'
_THEME = (DECL + f'<a:theme {NS_DECL} name="Lumina"><a:themeElements>'
          '<a:clrScheme name="Lumina">'
          '<a:dk1><a:sysClr val="windowText" lastClr="000000"/></a:dk1>'
          '<a:lt1><a:sysClr val="window" lastClr="FFFFFF"/></a:lt1>'
          '<a:dk2><a:srgbClr val="2B2420"/></a:dk2><a:lt2><a:srgbClr val="F7F2E7"/></a:lt2>'
          '<a:accent1><a:srgbClr val="C65D3B"/></a:accent1><a:accent2><a:srgbClr val="2F5D8A"/></a:accent2>'
          '<a:accent3><a:srgbClr val="2E8B6A"/></a:accent3><a:accent4><a:srgbClr val="E0A65B"/></a:accent4>'
          '<a:accent5><a:srgbClr val="7A5FA8"/></a:accent5><a:accent6><a:srgbClr val="8A7A6A"/></a:accent6>'
          '<a:hlink><a:srgbClr val="2F5D8A"/></a:hlink><a:folHlink><a:srgbClr val="7A5FA8"/></a:folHlink>'
          '</a:clrScheme><a:fontScheme name="Lumina">'
          '<a:majorFont><a:latin typeface="Aptos Display"/><a:ea typeface=""/><a:cs typeface=""/></a:majorFont>'
          '<a:minorFont><a:latin typeface="Aptos"/><a:ea typeface=""/><a:cs typeface=""/></a:minorFont>'
          '</a:fontScheme><a:fmtScheme name="Lumina"><a:fillStyleLst>'
          '<a:solidFill><a:schemeClr val="phClr"/></a:solidFill>'
          '<a:solidFill><a:schemeClr val="phClr"/></a:solidFill>'
          '<a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:fillStyleLst><a:lnStyleLst>'
          '<a:ln w="9525"><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:ln>'
          '<a:ln w="19050"><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:ln>'
          '<a:ln w="28575"><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:ln></a:lnStyleLst>'
          '<a:effectStyleLst><a:effectStyle><a:effectLst/></a:effectStyle>'
          '<a:effectStyle><a:effectLst/></a:effectStyle><a:effectStyle><a:effectLst/></a:effectStyle>'
          '</a:effectStyleLst><a:bgFillStyleLst>'
          '<a:solidFill><a:schemeClr val="phClr"/></a:solidFill>'
          '<a:solidFill><a:schemeClr val="phClr"/></a:solidFill>'
          '<a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:bgFillStyleLst>'
          '</a:fmtScheme></a:themeElements></a:theme>').encode()
_MASTER = (DECL + f'<p:sldMaster {NS_DECL}><p:cSld><p:bg><p:bgRef idx="1001"><a:schemeClr val="bg1"/></p:bgRef></p:bg>'
           f'{_EMPTY_TREE}</p:cSld>{_CLR_MAP}<p:sldLayoutIdLst>'
           '<p:sldLayoutId id="2147483649" r:id="rId1"/></p:sldLayoutIdLst>'
           '<p:txStyles><p:titleStyle><a:lvl1pPr><a:defRPr sz="4400"/></a:lvl1pPr></p:titleStyle>'
           '<p:bodyStyle><a:lvl1pPr><a:defRPr sz="2000"/></a:lvl1pPr></p:bodyStyle>'
           '<p:otherStyle><a:lvl1pPr><a:defRPr sz="1800"/></a:lvl1pPr></p:otherStyle></p:txStyles></p:sldMaster>').encode()
_LAYOUT = (DECL + f'<p:sldLayout {NS_DECL} type="blank" preserve="1"><p:cSld name="Blank">{_EMPTY_TREE}</p:cSld>'
           '<p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr></p:sldLayout>').encode()
_NOTES_MASTER = (DECL + f'<p:notesMaster {NS_DECL}><p:cSld><p:bg><p:bgRef idx="1001"><a:schemeClr val="bg1"/></p:bgRef>'
                 f'</p:bg><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr>'
                 '<p:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/><a:chOff x="0" y="0"/>'
                 '<a:chExt cx="0" cy="0"/></a:xfrm></p:grpSpPr>'
                 '<p:sp><p:nvSpPr><p:cNvPr id="2" name="Notes Placeholder 1"/><p:cNvSpPr><a:spLocks noGrp="1"/>'
                 '</p:cNvSpPr><p:nvPr><p:ph type="body" idx="1"/></p:nvPr></p:nvSpPr>'
                 '<p:spPr><a:xfrm><a:off x="685800" y="4343400"/><a:ext cx="5486400" cy="4114800"/></a:xfrm>'
                 '<a:prstGeom prst="rect"><a:avLst/></a:prstGeom></p:spPr>'
                 '<p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:endParaRPr lang="zh-CN"/></a:p></p:txBody></p:sp>'
                 f'</p:spTree></p:cSld>{_CLR_MAP}<p:notesStyle><a:lvl1pPr><a:defRPr sz="1400"/></a:lvl1pPr>'
                 '</p:notesStyle></p:notesMaster>').encode()
def _png(data):
    if not data:
        return None
    try:
        with Image.open(BytesIO(data)) as image:
            out = BytesIO()
            image.convert("RGB").save(out, "PNG")
            return out.getvalue(), (image.width, image.height)
    except Exception:
        return None, None


def build(work: dict, assets: dict) -> bytes:
    content = work.get("content") or {}
    config = work.get("config_json") or {}
    slides = content.get("slides") or []
    if not slides:
        raise ValueError("no_slides")
    pal = PALETTES.get(config.get("theme"), PALETTES["warm_paper"])
    illustrated = config.get("visual_mode") == "illustrated"
    entries: dict[str, bytes] = {}
    media: list[tuple[str, bytes]] = []
    slide_parts = []
    for i, slide in enumerate(slides, 1):
        visual = slide.get("visual") or {}
        raw = assets.get(visual.get("asset_id")) if visual.get("kind") == "image" else None
        png, image_size = _png(raw) if raw else (None, None)
        rid = None
        if png:
            name = f"image{len(media) + 1}.png"
            media.append((name, png))
            rid = "rId3"
        entries[f"ppt/slides/slide{i}.xml"] = _slide_part(slide, pal, rid, illustrated, image_size)
        rels = [("rId1", "slideLayout", "../slideLayouts/slideLayout1.xml"),
                ("rId2", "notesSlide", f"../notesSlides/notesSlide{i}.xml")]
        if rid:
            rels.append((rid, "image", f"../media/{media[-1][0]}"))
        entries[f"ppt/slides/_rels/slide{i}.xml.rels"] = _rels(rels)
        entries[f"ppt/notesSlides/notesSlide{i}.xml"] = _notes_part(slide)
        entries[f"ppt/notesSlides/_rels/notesSlide{i}.xml.rels"] = _rels([
            ("rId1", "notesMaster", "../notesMasters/notesMaster1.xml"),
            ("rId2", "slide", f"../slides/slide{i}.xml")])
        slide_parts.append(slide)
    n = len(slide_parts)
    pres_rels = [("rId1", "slideMaster", "slideMasters/slideMaster1.xml"),
                 ("rId2", "notesMaster", "notesMasters/notesMaster1.xml")]
    pres_rels += [(f"rId{3 + i}", "slide", f"slides/slide{i + 1}.xml") for i in range(n)]
    entries.update({
        "[Content_Types].xml": _content_types(n, len(media)),
        "_rels/.rels": _rels([("rId1", "officeDocument", "ppt/presentation.xml")]),
        "ppt/presentation.xml": _presentation_xml(n),
        "ppt/_rels/presentation.xml.rels": _rels(pres_rels),
        "ppt/slideMasters/slideMaster1.xml": _MASTER,
        "ppt/slideMasters/_rels/slideMaster1.xml.rels": _rels([
            ("rId1", "slideLayout", "../slideLayouts/slideLayout1.xml"),
            ("rId2", "theme", "../theme/theme1.xml")]),
        "ppt/slideLayouts/slideLayout1.xml": _LAYOUT,
        "ppt/slideLayouts/_rels/slideLayout1.xml.rels": _rels([
            ("rId1", "slideMaster", "../slideMasters/slideMaster1.xml")]),
        "ppt/theme/theme1.xml": _THEME,
        "ppt/notesMasters/notesMaster1.xml": _NOTES_MASTER,
        "ppt/notesMasters/_rels/notesMaster1.xml.rels": _rels([
            ("rId1", "theme", "../theme/theme1.xml")]),
    })
    for name, data in media:
        entries[f"ppt/media/{name}"] = data
    buffer = BytesIO()
    with zipfile.ZipFile(buffer, "w", zipfile.ZIP_DEFLATED) as archive:
        for name, data in entries.items():
            archive.writestr(name, data)
    return buffer.getvalue()
