"""Real DOCX/PPTX/image imports, safety limits, private images and vision concepts."""

from __future__ import annotations

import io
import json
import struct
import zipfile
import zlib
from contextlib import closing

from PIL import Image
import httpx
import pytest

from conftest import A, B
from lumina import db, image_concepts, usage
from scripts.verify_v3_w2 import picture

W = "http://schemas.openxmlformats.org/wordprocessingml/2006/main"
R = "http://schemas.openxmlformats.org/officeDocument/2006/relationships"
A_NS = "http://schemas.openxmlformats.org/drawingml/2006/main"
P = "http://schemas.openxmlformats.org/presentationml/2006/main"
WP = "http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing"
DOCX_NS = f'xmlns:w="{W}" xmlns:r="{R}" xmlns:a="{A_NS}" xmlns:wp="{WP}"'
PPTX_NS = f'xmlns:p="{P}" xmlns:a="{A_NS}" xmlns:r="{R}"'


@pytest.fixture(autouse=True)
def volume(tmp_path, monkeypatch):
    path = tmp_path / "library"
    monkeypatch.setenv("LUMINA_LIBRARY_DIR", str(path))
    return path


def _zip(entries):
    buffer = io.BytesIO()
    with zipfile.ZipFile(buffer, "w", zipfile.ZIP_DEFLATED) as archive:
        for name, data in entries.items():
            archive.writestr(name, data)
    return buffer.getvalue()


def _docx_entries(body, extra=None, rels=None, image=None):
    files = {
        "[Content_Types].xml": '<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"/>',
        "word/document.xml": f'<?xml version="1.0" encoding="UTF-8"?><w:document {DOCX_NS}><w:body>{body}</w:body></w:document>',
    }
    if rels is not None:
        files["word/_rels/document.xml.rels"] = (
            '<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
            + rels + "</Relationships>")
    if image is not None:
        files["word/media/image1.png"] = image
    if extra:
        files.update(extra)
    return files


def make_docx(body, extra=None, rels=None, image=None):
    return _zip(_docx_entries(body, extra, rels, image))


def para(text, style=None, num=None, page_break=False):
    ppr = ""
    if style:
        ppr += f'<w:pStyle w:val="{style}"/>'
    if num:
        ppr += f'<w:numPr><w:ilvl w:val="{num[1]}"/><w:numId w:val="{num[0]}"/></w:numPr>'
    if ppr:
        ppr = f"<w:pPr>{ppr}</w:pPr>"
    runs = '<w:r><w:br w:type="page"/></w:r>' if page_break else ""
    runs += f'<w:r><w:t xml:space="preserve">{text}</w:t></w:r>'
    return f"<w:p>{ppr}{runs}</w:p>"


def table(rows):
    xml = ""
    for row in rows:
        cells = "".join(f"<w:tc><w:p><w:r><w:t>{cell}</w:t></w:r></w:p></w:tc>" for cell in row)
        xml += f"<w:tr>{cells}</w:tr>"
    return f"<w:tbl>{xml}</w:tbl>"


def drawing(rid="rId1", alt="示意图"):
    return (
        '<w:r><w:drawing><wp:inline><wp:docPr id="1" name="Picture 1" '
        f'descr="{alt}"/><a:graphic><a:graphicData><a:blip r:embed="{rid}"/>'
        "</a:graphicData></a:graphic></wp:inline></w:drawing></w:r>"
    )


def numbering():
    return (
        f'<w:numbering {DOCX_NS}>'
        '<w:abstractNum w:abstractNumId="0"><w:lvl w:ilvl="0"><w:numFmt w:val="decimal"/></w:lvl></w:abstractNum>'
        '<w:abstractNum w:abstractNumId="1"><w:lvl w:ilvl="0"><w:numFmt w:val="bullet"/></w:lvl></w:abstractNum>'
        '<w:num w:numId="1"><w:abstractNumId w:val="0"/></w:num>'
        '<w:num w:numId="2"><w:abstractNumId w:val="1"/></w:num>'
        "</w:numbering>"
    )


IMAGE_RELS = (
    f'<Relationship Id="rId1" Type="{R}/image" Target="media/image1.png"/>'
)
PPTX_IMAGE_RELS = (
    f'<Relationship Id="rId1" Type="{R}/image" Target="../media/image1.png"/>'
)


def _pptx_slide(shapes):
    return (
        f'<?xml version="1.0" encoding="UTF-8"?><p:sld {PPTX_NS}><p:cSld><p:spTree>'
        f"{shapes}</p:spTree></p:cSld></p:sld>"
    )


def title_shape(text):
    return (
        '<p:sp><p:nvSpPr><p:cNvPr id="1" name="Title"/><p:cNvSpPr/>'
        '<p:nvPr><p:ph type="title"/></p:nvPr></p:nvSpPr><p:spPr/><p:txBody><a:bodyPr/>'
        f"<a:p><a:r><a:t>{text}</a:t></a:r></a:p></p:txBody></p:sp>"
    )


def body_shape(paragraphs):
    body = ""
    for paragraph in paragraphs:
        if isinstance(paragraph, dict):
            ppr = f'<a:pPr lvl="{paragraph.get("lvl", 0)}">'
            if paragraph["kind"] == "ordered":
                ppr += '<a:buAutoNum type="arabicPeriod"/>'
            else:
                ppr += '<a:buChar char="•"/>'
            ppr += "</a:pPr>"
            body += f"<a:p>{ppr}<a:r><a:t>{paragraph['text']}</a:t></a:r></a:p>"
        else:
            body += f"<a:p><a:r><a:t>{paragraph}</a:t></a:r></a:p>"
    return (
        '<p:sp><p:nvSpPr><p:cNvPr id="2" name="Body"/><p:cNvSpPr/>'
        '<p:nvPr><p:ph type="body"/></p:nvPr></p:nvSpPr><p:spPr/><p:txBody><a:bodyPr/>'
        f"{body}</p:txBody></p:sp>"
    )


def pptx_table(rows):
    xml = ""
    for row in rows:
        cells = "".join(
            f"<a:tc><a:txBody><a:p><a:r><a:t>{cell}</a:t></a:r></a:p></a:txBody></a:tc>" for cell in row)
        xml += f"<a:tr>{cells}</a:tr>"
    return (
        '<p:graphicFrame><p:nvGraphicFramePr/><p:xfrm/><a:graphic><a:graphicData>'
        f"<a:tbl>{xml}</a:tbl></a:graphicData></a:graphic></p:graphicFrame>"
    )


def pptx_pic(rid="rId1", alt="幻灯片图"):
    return (
        '<p:pic><p:nvPicPr><p:cNvPr id="3" name="Picture" '
        f'descr="{alt}"/><p:cNvPicPr/><p:nvPr/></p:nvPicPr>'
        f'<p:blipFill><a:blip r:embed="{rid}"/></p:blipFill><p:spPr/></p:pic>'
    )


def make_pptx(slides, image=None, rels=None):
    files = {
        "[Content_Types].xml": '<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"/>',
    }
    ids = "".join(f'<p:sldId id="{256 + i}" r:id="rId{i + 1}"/>' for i in range(len(slides)))
    files["ppt/presentation.xml"] = (
        f'<?xml version="1.0" encoding="UTF-8"?><p:presentation {PPTX_NS}><p:sldIdLst>{ids}</p:sldIdLst></p:presentation>')
    pres_rels = "".join(
        f'<Relationship Id="rId{i + 1}" Type="{R}/slide" Target="slides/slide{i + 1}.xml"/>'
        for i in range(len(slides)))
    files["ppt/_rels/presentation.xml.rels"] = (
        '<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
        + pres_rels + "</Relationships>")
    for i, slide in enumerate(slides, 1):
        files[f"ppt/slides/slide{i}.xml"] = _pptx_slide(slide)
        if rels is not None:
            files[f"ppt/slides/_rels/slide{i}.xml.rels"] = (
                '<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
                + rels + "</Relationships>")
    if image is not None:
        files["ppt/media/image1.png"] = image
    return _zip(files)


def docx_parts(data, kind="docx", name="讲义.docx", title="光学讲义"):
    return dict(data={"kind": kind, "title": title}, files={"file": (name, data, "")})


def image_parts(data, name="photo.png", mime="image/png", title=None):
    fields = {"kind": "image"}
    if title is not None:
        fields["title"] = title
    return dict(data=fields, files={"file": (name, data, mime)})


def png_bomb(width=20000, height=20000):
    raw = picture("PNG", size=(4, 4))
    index = raw.index(b"IHDR") - 4
    chunk = b"IHDR" + struct.pack(">II", width, height) + raw[index + 16:index + 21]
    return raw[:index + 8] + chunk[4:] + struct.pack(">I", zlib.crc32(chunk) & 0xffffffff) + raw[index + 8 + 13 + 4:]


def encrypt_flag(data):
    raw = bytearray(data)
    for signature, offset in ((b"PK\x03\x04", 6), (b"PK\x01\x02", 8)):
        start = 0
        while (found := raw.find(signature, start)) >= 0:
            flags = int.from_bytes(raw[found + offset:found + offset + 2], "little") | 1
            raw[found + offset:found + offset + 2] = flags.to_bytes(2, "little")
            start = found + 4
    return bytes(raw)


def test_docx_structure_pages_tables_lists_and_embedded_image(client, volume):
    body = (
        para("第一章 光学", "Heading1")
        + para("光的折射遵循折射定律。")
        + para("第一条", num=("1", 0))
        + para("第二条", num=("1", 0))
        + para("要点", num=("2", 0))
        + table([["量", "符号"], ["波长", "λ"]])
        + '<w:p><w:r><w:t>插图前</w:t></w:r>' + drawing() + '<w:r><w:t>插图后</w:t></w:r></w:p>'
        + para("第二页内容", page_break=True)
    )
    data = make_docx(body, extra={"word/numbering.xml": numbering()}, rels=IMAGE_RELS, image=picture("PNG"))
    result = client.post("/v3/sources", headers=A, **docx_parts(data))
    assert result.status_code == 201, result.text
    source = result.json()
    sid = source["source_id"]
    assert source["kind"] == "article" and source["origin"] == "docx" and source["title"] == "光学讲义"
    assert source["capabilities"]["attach_image"] is True
    units = client.get(f"/v3/sources/{sid}/units", headers=A).json()["items"]
    kinds = [unit["kind"] for unit in units]
    assert kinds[0] == "heading" and units[0]["level"] == 1 and units[0]["page"] == 1
    assert "折射定律" in units[1]["body"] and units[1]["page"] == 1
    ordered = [u for u in units if u["kind"] == "list"]
    assert [u["body"] for u in ordered] == ["第一条", "第二条", "要点"]
    assert [u.get("number") for u in ordered] == [1, 2, None]
    table_unit = next(u for u in units if u["kind"] == "table")
    assert table_unit["body"] == "量\t符号\n波长\tλ"
    image_unit = next(u for u in units if u["kind"] == "image")
    assert image_unit["alt"] == "示意图" and image_unit["page"] == 1
    assert image_unit["image_id"].startswith("img_")
    assert image_unit["locator"]["page"] == 1
    last = units[-1]
    assert last["body"] == "第二页内容" and last["page"] == 2 and last["locator"]["page"] == 2
    text = json.dumps(units, ensure_ascii=False)
    assert "_image_key" not in text and "media/image1" not in text
    detail = client.get(f"/v3/sources/{sid}", headers=A).json()
    assert "_image_key" not in json.dumps(detail, ensure_ascii=False)
    image = client.get(f"/v3/sources/{sid}/images/{image_unit['image_id']}", headers=A)
    assert image.status_code == 200 and image.headers["content-type"] == "image/png"
    assert "private" in image.headers["cache-control"]
    assert b"private-camera-info" not in image.content
    with Image.open(io.BytesIO(image.content)) as decoded:
        assert not decoded.getexif()
    assert client.get(f"/v3/sources/{sid}/images/{image_unit['image_id']}", headers=B).status_code == 404
    assert client.get(f"/v3/sources/{sid}/images/img_missing", headers=A).status_code == 404
    with closing(db.connect()) as conn:
        row = conn.execute("SELECT * FROM sources WHERE id=?", (sid,)).fetchone()
        assert row["owner_id"] == "A" and row["blob_key"] is None and row["blob_bytes"] == len(image.content)
        assert usage.recount(conn, "A") == conn.execute("SELECT storage_bytes FROM users WHERE id='A'").fetchone()[0]
    assert not list(volume.rglob("*.pdf"))


def test_pptx_slide_order_tables_images_and_lists(client):
    image = picture("PNG", "blue", (60, 30))
    slide1 = title_shape("第一张幻灯片") + body_shape(
        ["导语段落", {"kind": "bullet", "text": "要点一"}, {"kind": "ordered", "text": "步骤一"},
         {"kind": "ordered", "text": "步骤二"}]
    ) + pptx_table([["名称", "值"], ["折射率", "1.5"]]) + pptx_pic()
    slide2 = title_shape("第二张幻灯片") + body_shape(["第二页正文"])
    data = make_pptx([slide1, slide2], image=image, rels=PPTX_IMAGE_RELS)
    result = client.post("/v3/sources", headers=A, **docx_parts(data, "pptx", "演示.pptx", "物理演示"))
    assert result.status_code == 201, result.text
    source = result.json()
    sid = source["source_id"]
    assert source["kind"] == "article" and source["origin"] == "pptx"
    units = client.get(f"/v3/sources/{sid}/units", headers=A).json()["items"]
    assert units[0]["kind"] == "heading" and units[0]["body"] == "第一张幻灯片" and units[0]["page"] == 1
    assert any(u["kind"] == "list" and u["body"] == "步骤一" and u.get("number") == 1 for u in units)
    table_unit = next(u for u in units if u["kind"] == "table")
    assert table_unit["body"] == "名称\t值\n折射率\t1.5" and table_unit["page"] == 1
    image_unit = next(u for u in units if u["kind"] == "image")
    assert image_unit["page"] == 1 and image_unit["alt"] == "幻灯片图"
    second = [u for u in units if u["page"] == 2]
    assert [u["body"] for u in second] == ["第二张幻灯片", "第二页正文"]
    assert second[0]["kind"] == "heading" and second[0]["locator"]["page"] == 2
    assert client.get(f"/v3/sources/{sid}/images/{image_unit['image_id']}", headers=A).status_code == 200


def test_docx_embedded_image_ask_anchor(client):
    body = para("正文") + '<w:p><w:r>' + drawing(alt="图表") + "</w:r></w:p>"
    data = make_docx(body, rels=IMAGE_RELS, image=picture("PNG"))
    source = client.post("/v3/sources", headers=A, **docx_parts(data)).raise_for_status().json()
    sid = source["source_id"]
    units = client.get(f"/v3/sources/{sid}/units", headers=A).json()["items"]
    image_unit = next(u for u in units if u["kind"] == "image")
    anchor = dict(image_unit["locator"], v=1, snapshot_hash=source["snapshot_hash"])
    meta = dict(client_id="office-img", source_id=sid, node_id=image_unit["node_id"], quote="", anchor=anchor)
    parts = dict(data={"meta": json.dumps(meta)}, files={"image": ("clip.png", picture("PNG"), "image/png")})
    created = client.post("/v3/annotations", headers=A, **parts)
    assert created.status_code == 201, created.text
    item = created.json()
    assert item["image_url"] == f"/v3/annotations/{item['id']}/image"
    assert "第 1 页" in item["markdown"]
    assert client.get(item["image_url"], headers=B).status_code == 404
    bad = dict(meta, client_id="office-bad", quote="正文")
    assert client.post("/v3/annotations", headers=A, data={"meta": json.dumps(bad)},
                       files={"image": ("clip.png", picture("PNG"), "image/png")}).status_code == 422


def test_pure_image_import_private_storage_and_exif(client, volume):
    original = picture("JPEG")
    assert b"private-camera-info" in original
    result = client.post("/v3/sources", headers=A, **image_parts(original, "照片.jpg", "image/jpeg", "我的图片"))
    assert result.status_code == 201, result.text
    source = result.json()
    sid = source["source_id"]
    assert source["kind"] == "article" and source["origin"] == "image" and source["title"] == "我的图片"
    units = client.get(f"/v3/sources/{sid}/units", headers=A).json()["items"]
    assert len(units) == 1
    unit = units[0]
    assert unit["kind"] == "image" and unit["page"] == 1 and unit["locator"]["page"] == 1
    assert unit["image_id"].startswith("img_") and unit["alt"] == "照片"
    assert "_image_key" not in json.dumps(units, ensure_ascii=False)
    response = client.get(f"/v3/sources/{sid}/images/{unit['image_id']}", headers=A)
    assert response.status_code == 200 and response.headers["content-type"] == "image/jpeg"
    assert b"private-camera-info" not in response.content
    with Image.open(io.BytesIO(response.content)) as image:
        assert image.format == "JPEG" and not image.getexif() and image.size == (80, 40)
    assert client.get(f"/v3/sources/{sid}/images/{unit['image_id']}", headers=B).status_code == 404
    assert list(volume.rglob("*.jpeg"))
    assert not list(volume.rglob("*.pdf"))
    with closing(db.connect()) as conn:
        assert usage.recount(conn, "A") == conn.execute("SELECT storage_bytes FROM users WHERE id='A'").fetchone()[0]


def test_image_requires_vision_model_and_meters_once(client, monkeypatch):
    source = client.post("/v3/sources", headers=A, **image_parts(picture("PNG"), "图.png", "image/png")).raise_for_status().json()
    sid = source["source_id"]
    missing = client.post("/v3/ai/extract-concepts", headers=A, json={"source_id": sid})
    assert missing.status_code == 422 and missing.json() == {"detail": "vision_unavailable"}
    assert client.get("/v3/entitlements", headers=A).json()["ai_used"] == 0

    calls = []

    def fake_post(url, **kwargs):
        calls.append((url, kwargs))
        payload = {"choices": [{"message": {"content": json.dumps(
            {"concepts": [{"title": "折射", "summary": "光穿过介质方向改变", "tags": ["光学"]}]})}}]}
        return httpx.Response(200, json=payload, request=httpx.Request("POST", url))

    monkeypatch.setenv("OPENAI_BASE_URL", "https://vision.invalid/v1")
    monkeypatch.setenv("OPENAI_API_KEY", "secret-vision-key")
    monkeypatch.setenv("OPENAI_VISION_MODEL", "vision-model")
    monkeypatch.setattr(image_concepts.httpx, "post", fake_post)
    result = client.post("/v3/ai/extract-concepts", headers=A, json={"source_id": sid})
    assert result.status_code == 200, result.text
    body = result.json()
    assert body["mode"] == "model" and body["concepts"][0]["title"] == "折射"
    assert len(calls) == 1
    url, kwargs = calls[0]
    assert url.endswith("/chat/completions") and kwargs["json"]["model"] == "vision-model"
    content = kwargs["json"]["messages"][-1]["content"]
    assert content[0]["type"] == "text" and content[1]["image_url"]["url"].startswith("data:image/png;base64,")
    assert client.get("/v3/entitlements", headers=A).json()["ai_used"] == 1

    monkeypatch.setenv("LUMINA_AUTH_USER_ID", "A")
    monkeypatch.setenv("LUMINA_AI_UNLIMITED", "1")
    assert client.post("/v3/ai/extract-concepts", headers=A, json={"source_id": sid}).status_code == 200
    assert client.get("/v3/entitlements", headers=A).json()["ai_used"] == 1
    assert len(calls) == 2


@pytest.mark.parametrize("variant,code", [
    ("traversal", 422), ("absolute", 422), ("duplicate", 422), ("xml_large", 413), ("ratio", 413),
    ("entries", 413), ("encrypted", 422), ("corrupt", 422), ("xxe", 422), ("wrong_kind", 422),
    ("bad_rel", 422), ("oversize", 413), ("no_content", 422),
])
def test_docx_rejections(client, volume, variant, code):
    base = para("正常内容")
    if variant == "traversal":
        data = make_docx(base, extra={"../evil.xml": "<x/>"})
    elif variant == "absolute":
        data = make_docx(base, extra={"/abs.xml": "<x/>"})
    elif variant == "duplicate":
        buffer = io.BytesIO()
        with zipfile.ZipFile(buffer, "w") as archive:
            archive.writestr("word/document.xml", f"<w:document {DOCX_NS}><w:body>{base}</w:body></w:document>")
            with pytest.warns(UserWarning, match="Duplicate name"):
                archive.writestr("word/document.xml", f"<w:document {DOCX_NS}><w:body>{base}</w:body></w:document>")
        data = buffer.getvalue()
    elif variant == "xml_large":
        data = make_docx("a" * (8 * 1024**2 + 1))
    elif variant == "ratio":
        data = make_docx("a" * (5 * 1024**2))
    elif variant == "entries":
        data = make_docx(base, extra={f"extra/{i}.xml": "<x/>" for i in range(2049)})
    elif variant == "encrypted":
        data = encrypt_flag(make_docx(base))
    elif variant == "corrupt":
        data = b"PK\x03\x04" + b"not a real zip"
    elif variant == "xxe":
        data = make_docx('<!DOCTYPE x [<!ENTITY xxe SYSTEM "file:///etc/passwd">]><w:p><w:r><w:t>&xxe;</w:t></w:r></w:p>')
    elif variant == "wrong_kind":
        data = make_pptx([title_shape("标题")])
    elif variant == "bad_rel":
        data = make_docx('<w:p><w:r>' + drawing() + "</w:r></w:p>", rels="")
    elif variant == "oversize":
        data = b"PK\x03\x04" + b"\0" * (25 * 1024**2 + 1)
    else:
        data = make_docx("")
    result = client.post("/v3/sources", headers=A, **docx_parts(data))
    assert result.status_code == code, (variant, result.status_code, result.text)
    assert not list(volume.rglob("*.pdf"))


def test_external_relationship_is_never_fetched(client):
    rels = f'<Relationship Id="rId1" Type="{R}/image" Target="http://127.0.0.1:9/evil.png" TargetMode="External"/>'
    body = para("正文") + '<w:p><w:r>' + drawing() + "</w:r></w:p>"
    data = make_docx(body, rels=rels)
    result = client.post("/v3/sources", headers=A, **docx_parts(data))
    assert result.status_code == 201, result.text
    units = client.get(f"/v3/sources/{result.json()['source_id']}/units", headers=A).json()["items"]
    assert [u["body"] for u in units] == ["正文"] and not any(u["kind"] == "image" for u in units)


@pytest.mark.parametrize("variant,code", [
    ("bomb", 413), ("svg", 415), ("pdf_magic", 415), ("ext_mismatch", 415), ("mime_mismatch", 415),
    ("oversize", 413), ("bad_png", 415),
])
def test_image_rejections(client, volume, variant, code):
    if variant == "bomb":
        data, name, mime = png_bomb(), "bomb.png", "image/png"
    elif variant == "svg":
        data, name, mime = b"<svg xmlns='http://www.w3.org/2000/svg'/>", "x.svg", "image/svg+xml"
    elif variant == "pdf_magic":
        data, name, mime = b"%PDF-1.7 fake", "x.png", "image/png"
    elif variant == "ext_mismatch":
        data, name, mime = picture("JPEG"), "x.png", "image/jpeg"
    elif variant == "mime_mismatch":
        data, name, mime = picture("PNG"), "x.png", "image/jpeg"
    elif variant == "oversize":
        data, name, mime = b"\x89PNG\r\n\x1a\n" + b"\0" * (10 * 1024**2), "x.png", "image/png"
    else:
        data, name, mime = b"\x89PNG\r\n\x1a\n" + b"\0" * 40, "x.png", "image/png"
    result = client.post("/v3/sources", headers=A, **image_parts(data, name, mime))
    assert result.status_code == code, (variant, result.status_code, result.text)
    assert not list(volume.rglob("*.png")) and not list(volume.rglob("*.jpeg"))


def test_office_rejects_non_zip_magic(client):
    result = client.post("/v3/sources", headers=A, **docx_parts(b"\x89PNG\r\n\x1a\n" + b"\0" * 20))
    assert result.status_code == 422 and result.json() == {"detail": "invalid_office"}
