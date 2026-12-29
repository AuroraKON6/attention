"""OOXML PPTX writer tests: native shapes, notes, PNG media, escaping and safety."""
from io import BytesIO
import zipfile
from xml.etree import ElementTree as ET

from PIL import Image
import pytest

from lumina import studio_pptx

P = "{http://schemas.openxmlformats.org/presentationml/2006/main}"
A = "{http://schemas.openxmlformats.org/drawingml/2006/main}"
R = "{http://schemas.openxmlformats.org/officeDocument/2006/relationships}"
REL = "{http://schemas.openxmlformats.org/package/2006/relationships}"
CT = "{http://schemas.openxmlformats.org/package/2006/content-types}"
LAYOUTS = ["cover", "agenda", "comparison", "metrics", "process", "text_image", "summary"]
SPECIAL = "病毒 & <script> \"引号\" '单引' 2026"
DIAGRAMS = {
    "cover": dict(type="cover", headline=SPECIAL, subtitle="副标题 & <b>", highlights=["要点 & <一>", "要点 \"二\""]),
    "agenda": dict(type="agenda", items=[dict(index=1, title="导航 & <a>"), dict(index=2, title="第二项")]),
    "comparison": dict(type="comparison", left=dict(label="左栏 <x>", points=["甲 & 乙"]),
                       right=dict(label="右栏", points=["丙", "丁"])),
    "metrics": dict(type="metrics", items=[dict(label="指标 <m>", value="42%"), dict(label="速度", value="3.5x")]),
    "process": dict(type="process", steps=[dict(order=1, label="输入"), dict(order=2, label="处理 & 输出")]),
    "text_image": dict(type="text_image", caption="图文", points=["左文", "右图"]),
    "summary": dict(type="summary", subtitle="总结副标题", points=["回顾一", "回顾二"]),
}


def webp_bytes(color="red", size=(1280, 720)):
    out = BytesIO()
    Image.new("RGB", size, color).save(out, "WEBP", quality=85)
    return out.getvalue()


def make_work(theme="warm_paper", visual_mode="editorial", images=("s0", "s5")):
    slides = []
    for i, layout in enumerate(LAYOUTS):
        image = visual_mode == "illustrated" or i in (0, 5) and f"s{i}" in images
        aid = f"stua_{i}" if image else None
        slides.append(dict(
            id=f"s{i}", title=f"{SPECIAL} · {layout}", bullets=[f"要点 & {layout} <1>", "第二个要点"],
            layout=layout, speaker_note=f"演讲备注 {layout} & <note> 'q'",
            visual_prompt="visual prompt",
            visual=dict(kind="image" if image else "diagram", asset_id=aid,
                        image_url=("/v3/studio/assets/" + aid) if aid else None, diagram=DIAGRAMS[layout])))
    return dict(id="stu_test", studio_kind="slides", title="测试 & PPT",
                config_json=dict(theme=theme, visual_mode=visual_mode),
                content=dict(subtitle="副标题 & <sub>", slides=slides))


def parse(data: bytes):
    archive = zipfile.ZipFile(BytesIO(data))
    assert archive.testzip() is None
    return archive


def text_of(xml: bytes, tag=P + "sp"):
    root = ET.fromstring(xml)
    return ["".join(node.itertext()) for node in root.iter(tag)], root


def test_package_structure_editorial_layouts_notes_and_images():
    work = make_work()
    assets = {f"stua_{i}": webp_bytes() for i in (0, 5)}
    data = studio_pptx.build(work, assets)
    archive = parse(data)
    names = archive.namelist()
    assert all(not n.startswith("/") and ".." not in n and "\\" not in n for n in names)
    required = {"[Content_Types].xml", "_rels/.rels", "ppt/presentation.xml",
                "ppt/_rels/presentation.xml.rels", "ppt/slideMasters/slideMaster1.xml",
                "ppt/slideMasters/_rels/slideMaster1.xml.rels", "ppt/slideLayouts/slideLayout1.xml",
                "ppt/slideLayouts/_rels/slideLayout1.xml.rels", "ppt/theme/theme1.xml",
                "ppt/notesMasters/notesMaster1.xml", "ppt/notesMasters/_rels/notesMaster1.xml.rels"}
    assert required <= set(names)
    for i in range(1, 8):
        for part in (f"ppt/slides/slide{i}.xml", f"ppt/slides/_rels/slide{i}.xml.rels",
                     f"ppt/notesSlides/notesSlide{i}.xml", f"ppt/notesSlides/_rels/notesSlide{i}.xml.rels"):
            assert part in names
    assert sorted(n for n in names if n.startswith("ppt/media/")) == ["ppt/media/image1.png", "ppt/media/image2.png"]
    for name in names:
        if name.endswith((".xml", ".rels")):
            raw = archive.read(name)
            assert b"<!DOCTYPE" not in raw and b"<!ENTITY" not in raw and b"TargetMode" not in raw
            assert b"vbaProject" not in raw and b"oleObject" not in raw
            if name.endswith(".rels"):
                rels = ET.fromstring(raw)
                for rel in rels:
                    assert rel.attrib["Target"].startswith(("slides/", "slideMasters/", "slideLayouts/",
                                                            "notesMasters/", "notesSlides/", "theme/", "../",
                                                            "ppt/"))
                    assert "://" not in rel.attrib["Target"] and not rel.attrib["Target"].startswith("file:")
    pres = ET.fromstring(archive.read("ppt/presentation.xml"))
    sz = pres.find(P + "sldSz")
    assert sz.attrib["cx"] == "12192000" and sz.attrib["cy"] == "6858000"
    assert len(pres.findall(P + "sldIdLst/" + P + "sldId")) == 7
    master = ET.fromstring(archive.read("ppt/slideMasters/slideMaster1.xml"))
    assert master.find(P + "sldLayoutIdLst/" + P + "sldLayoutId") is not None
    notes_master = ET.fromstring(archive.read("ppt/notesMasters/notesMaster1.xml"))
    assert notes_master.find(P + "notesStyle") is not None
    ct = ET.fromstring(archive.read("[Content_Types].xml"))
    overrides = {node.attrib["PartName"] for node in ct.findall(CT + "Override")}
    assert {"/ppt/slides/slide7.xml", "/ppt/notesSlides/notesSlide7.xml", "/ppt/notesMasters/notesMaster1.xml",
            "/ppt/theme/theme1.xml", "/ppt/slideLayouts/slideLayout1.xml"} <= overrides
    assert {node.attrib["Extension"] for node in ct.findall(CT + "Default")} >= {"rels", "xml", "png"}
    media = archive.read("ppt/media/image1.png")
    with Image.open(BytesIO(media)) as picture:
        assert picture.format == "PNG" and picture.size == (1280, 720)
    for i, layout in enumerate(LAYOUTS, 1):
        slide_xml = archive.read(f"ppt/slides/slide{i}.xml")
        shapes, root = text_of(slide_xml)
        joined = "\n".join(shapes)
        assert f"{SPECIAL} · {layout}" in joined
        assert f"{SPECIAL} · {layout}".replace("&", "&amp;") not in joined
        expected_text = {
            "cover": "要点 & <一>", "agenda": "要点 & agenda <1>", "comparison": "左栏 <x>",
            "metrics": "指标 <m>", "process": "处理 & 输出",
            "text_image": "要点 & text_image <1>", "summary": "回顾一"}[layout]
        assert expected_text in joined
        pics = list(root.iter(P + "pic"))
        if i in (1, 6):
            assert len(pics) == 1
            blip = pics[0].find(".//" + A + "blip")
            rel_id = blip.attrib[R + "embed"]
            rels = ET.fromstring(archive.read(f"ppt/slides/_rels/slide{i}.xml.rels"))
            targets = {rel.attrib["Id"]: rel.attrib["Target"] for rel in rels}
            assert targets[rel_id].startswith("../media/image")
            assert targets["rId1"] == "../slideLayouts/slideLayout1.xml"
            assert targets["rId2"] == f"../notesSlides/notesSlide{i}.xml"
        else:
            assert not pics
        assert len(shapes) >= 3
        notes_xml = archive.read(f"ppt/notesSlides/notesSlide{i}.xml")
        notes_text = "\n".join(text_of(notes_xml)[0])
        assert f"演讲备注 {layout} & <note> 'q'" in notes_text
        notes_rels = ET.fromstring(archive.read(f"ppt/notesSlides/_rels/notesSlide{i}.xml.rels"))
        targets = {rel.attrib["Id"]: rel.attrib["Target"] for rel in notes_rels}
        assert targets["rId1"] == "../notesMasters/notesMaster1.xml"
        assert targets["rId2"] == f"../slides/slide{i}.xml"
    # Diagram values are native editable text, not rasterized.
    assert "42%" in "\n".join(text_of(archive.read("ppt/slides/slide4.xml"))[0])
    assert "处理 & 输出" in "\n".join(text_of(archive.read("ppt/slides/slide5.xml"))[0])
    assert "左栏 <x>" in "\n".join(text_of(archive.read("ppt/slides/slide3.xml"))[0])


def test_themes_and_illustrated_full_page_notes():
    base = make_work(theme="warm_paper")
    seen = set()
    for theme in ("warm_paper", "charcoal", "academic", "mint"):
        work = dict(base, config_json=dict(theme=theme, visual_mode="editorial"))
        data = studio_pptx.build(work, {})
        archive = parse(data)
        slide = archive.read("ppt/slides/slide1.xml").decode()
        assert studio_pptx.PALETTES[theme]["bg"] in slide
        assert studio_pptx.PALETTES[theme]["accent"] in slide
        seen.add(studio_pptx.PALETTES[theme]["bg"])
    assert len(seen) == 4
    illustrated = make_work(visual_mode="illustrated")
    assets = {f"stua_{i}": webp_bytes("blue", (640, 360)) for i in range(7)}
    archive = parse(studio_pptx.build(illustrated, assets))
    assert len([n for n in archive.namelist() if n.startswith("ppt/media/")]) == 7
    for i in range(1, 8):
        slide_xml = archive.read(f"ppt/slides/slide{i}.xml")
        root = ET.fromstring(slide_xml)
        pics = list(root.iter(P + "pic"))
        assert len(pics) == 1 and not list(root.iter(P + "sp"))
        blip = pics[0].find(".//" + A + "blip")
        assert blip.attrib[R + "embed"] == "rId3"
        off = pics[0].find(f".//{A}off")
        ext = pics[0].find(f".//{A}ext")
        assert (off.attrib["x"], off.attrib["y"], ext.attrib["cx"], ext.attrib["cy"]) == (
            "0", "0", "12192000", "6858000")
        notes = "\n".join(text_of(archive.read(f"ppt/notesSlides/notesSlide{i}.xml"))[0])
        assert "演讲备注" in notes
    # A missing/failed illustrated page falls back to structured native shapes.
    fallback = dict(illustrated, content=dict(illustrated["content"], slides=[
        dict(illustrated["content"]["slides"][0], visual=dict(kind="diagram", asset_id=None,
             image_url=None, diagram=dict(type="illustrated_fallback", title="兜底",
                                          subtitle="副标题", points=["要点一", "要点二"])))]))
    fb = parse(studio_pptx.build(fallback, {}))
    root = ET.fromstring(fb.read("ppt/slides/slide1.xml"))
    fallback_text = "\n".join(text_of(fb.read("ppt/slides/slide1.xml"))[0])
    assert not list(root.iter(P + "pic")) and "副标题" in fallback_text and "第二个要点" in fallback_text


def test_bad_assets_and_content_guard():
    work = make_work()
    assets = {"stua_0": b"not-an-image", "stua_5": b""}
    archive = parse(studio_pptx.build(work, assets))
    assert not [n for n in archive.namelist() if n.startswith("ppt/media/")]
    with pytest.raises(ValueError):
        studio_pptx.build(dict(work, content=dict(subtitle="x", slides=[])), {})
    # Direct _editorial receives escaped attribute names safely even with control chars.
    dirty = make_work()
    dirty["content"]["slides"][0]["title"] = "a\x00b <c> & \"d\""
    slide = parse(studio_pptx.build(dirty, {}))
    shapes = "\n".join(text_of(slide.read("ppt/slides/slide1.xml"))[0])
    assert "ab <c> & \"d\"" in shapes

def test_all_slide_shape_ids_are_unique_with_images_and_illustrated():
    slides = []
    for i, layout in enumerate(LAYOUTS):
        aid = f"stua_{i}"
        slides.append(dict(
            id=f"s{i}", title=f"标题 {layout}", bullets=[f"要点 {layout} <1>", "第二个要点"],
            layout=layout, speaker_note=f"备注 {layout}", visual_prompt="p",
            visual=dict(kind="image", asset_id=aid, image_url=f"/v3/studio/assets/{aid}",
                        diagram=DIAGRAMS[layout])))
    work = make_work(images=tuple(f"stua_{i}" for i in range(7)))
    work["content"]["slides"] = slides
    assets = {f"stua_{i}": webp_bytes("red", (160, 90)) for i in range(7)}
    archive = parse(studio_pptx.build(work, assets))
    for i in range(1, 8):
        root = ET.fromstring(archive.read(f"ppt/slides/slide{i}.xml"))
        ids = [int(node.attrib["id"]) for node in root.iter(P + "cNvPr")]
        assert len(ids) == len(set(ids)), f"slide {i} duplicate cNvPr ids: {ids}"
        assert sorted(ids) == list(range(1, len(ids) + 1)), (i, ids)
        if i in (3, 6):
            assert len(list(root.iter(P + "pic"))) == 1
    illustrated = make_work(visual_mode="illustrated")
    illustrated_assets = {f"stua_{i}": webp_bytes("blue", (160, 90)) for i in range(7)}
    archive_i = parse(studio_pptx.build(illustrated, illustrated_assets))
    for i in range(1, 8):
        root = ET.fromstring(archive_i.read(f"ppt/slides/slide{i}.xml"))
        ids = [int(node.attrib["id"]) for node in root.iter(P + "cNvPr")]
        assert len(ids) == len(set(ids)), (i, ids)
        assert sorted(ids) == list(range(1, len(ids) + 1))
        assert len(list(root.iter(P + "pic"))) == 1


def _box(sp):
    off = sp.find(".//" + A + "off")
    ext = sp.find(".//" + A + "ext")
    return int(off.attrib["x"]), int(off.attrib["y"]), int(ext.attrib["cx"]), int(ext.attrib["cy"])


def _shape_text(sp):
    return "".join(sp.itertext())


def test_text_image_without_image_has_no_column_overlap():
    work = make_work(images=())
    slide = work["content"]["slides"][5]
    slide["bullets"] = ["左列要点甲", "左列要点乙"]
    slide["visual"] = dict(kind="diagram", asset_id=None, image_url=None,
                           diagram=dict(type="text_image", caption="图文", points=["右卡片甲", "右卡片乙"]))
    archive = parse(studio_pptx.build(work, {}))
    root = ET.fromstring(archive.read("ppt/slides/slide6.xml"))
    shapes = list(root.findall(".//" + P + "sp"))
    body = next(sp for sp in shapes if "左列要点甲" in _shape_text(sp))
    card = next(sp for sp in shapes if "右卡片甲" in _shape_text(sp))
    bx, _, bw, _ = _box(body)
    cx, _, _, _ = _box(card)
    assert bx + bw < cx, ("text/visual overlap", bx + bw, cx)
    title = next(sp for sp in shapes if "text_image" in _shape_text(sp))
    tx, _, tw, _ = _box(title)
    assert tx + tw < cx, ("title/visual overlap", tx + tw, cx)
    assert len(list(root.iter(P + "pic"))) == 0
    # Without an image or diagram the copy uses the full safe content width and no card is drawn.
    slide["visual"] = dict(kind="diagram", asset_id=None, image_url=None, diagram=None)
    archive2 = parse(studio_pptx.build(work, {}))
    root2 = ET.fromstring(archive2.read("ppt/slides/slide6.xml"))
    shapes2 = list(root2.findall(".//" + P + "sp"))
    body2 = next(sp for sp in shapes2 if "左列要点甲" in _shape_text(sp))
    bx2, _, bw2, _ = _box(body2)
    assert (bx2, bw2) == (640000, studio_pptx.W - 2 * 640000)
    assert not any("右卡片甲" in _shape_text(sp) for sp in shapes2)
