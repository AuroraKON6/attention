import io
import os
import stat
import zipfile

import pytest
from fastapi import HTTPException
from PIL import Image
from pypdf import PdfWriter

from lumina import agent_files


def docx_bytes(text="光学讲义\n折射定律描述光路。"):
    w = "http://schemas.openxmlformats.org/wordprocessingml/2006/main"
    r = "http://schemas.openxmlformats.org/officeDocument/2006/relationships"
    body = "".join(f"<w:p><w:r><w:t>{line}</w:t></w:r></w:p>" for line in text.splitlines())
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", zipfile.ZIP_DEFLATED) as z:
        z.writestr("[Content_Types].xml", '<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"/>')
        z.writestr("word/document.xml", f'<?xml version="1.0" encoding="UTF-8"?><w:document xmlns:w="{w}" xmlns:r="{r}"><w:body>{body}</w:body></w:document>')
        z.writestr("word/_rels/document.xml.rels",
                   '<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
                   f'<Relationship Id="rId9" Type="{r}/hyperlink" Target="http://127.0.0.1:9/never-fetch" TargetMode="External"/>'
                   "</Relationships>")
    return buf.getvalue()


def pptx_bytes():
    p = "http://schemas.openxmlformats.org/presentationml/2006/main"
    a = "http://schemas.openxmlformats.org/drawingml/2006/main"
    r = "http://schemas.openxmlformats.org/officeDocument/2006/relationships"
    slide = (f'<?xml version="1.0"?><p:sld xmlns:p="{p}" xmlns:a="{a}" xmlns:r="{r}"><p:cSld><p:spTree>'
             '<p:sp><p:nvSpPr><p:cNvPr id="1" name="T"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr><p:spPr/><p:txBody><a:bodyPr/>'
             "<a:p><a:r><a:t>第一张幻灯片</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:sld>")
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", zipfile.ZIP_DEFLATED) as z:
        z.writestr("[Content_Types].xml", '<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"/>')
        z.writestr("ppt/presentation.xml", f'<?xml version="1.0"?><p:presentation xmlns:p="{p}" xmlns:r="{r}"><p:sldIdLst><p:sldId id="256" r:id="rId1"/></p:sldIdLst></p:presentation>')
        z.writestr("ppt/_rels/presentation.xml.rels", '<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
                   f'<Relationship Id="rId1" Type="{r}/slide" Target="slides/slide1.xml"/></Relationships>')
        z.writestr("ppt/slides/slide1.xml", slide)
    return buf.getvalue()


def pdf_bytes(pages=1, encrypted=False):
    writer = PdfWriter()
    for _ in range(pages):
        writer.add_blank_page(width=200, height=200)
    if encrypted:
        writer.encrypt("pw")
    out = io.BytesIO()
    writer.write(out)
    return out.getvalue()


def png_bytes():
    buf = io.BytesIO()
    Image.new("RGB", (20, 12), "orange").save(buf, format="PNG")
    return buf.getvalue()


@pytest.fixture
def granted(tmp_path):
    root = tmp_path / "我的资料"
    (root / "notes").mkdir(parents=True)
    (root / "notes" / "a.md").write_text("# 标题\n中文内容\n", encoding="utf-8")
    (root / ".env").write_text("SECRET=1\n")
    (root / "p.pdf").write_bytes(pdf_bytes())
    (root / "enc.pdf").write_bytes(pdf_bytes(encrypted=True))
    (root / "bad.pdf").write_bytes(b"%PDF-broken")
    (root / "many.pdf").write_bytes(pdf_bytes(65))
    (root / "d.docx").write_bytes(docx_bytes())
    (root / "s.pptx").write_bytes(pptx_bytes())
    (root / "i.png").write_bytes(png_bytes())
    (root / "fake.png").write_bytes(b"\x89PNG\r\n\x1a\nnotreally")
    outside = tmp_path / "outside.txt"
    outside.write_text("secret-outside", encoding="utf-8")
    os.symlink(outside, root / "link.txt")
    os.symlink(tmp_path, root / "linkdir")
    grant = agent_files.register_grant("u1", str(root))
    return root, grant


def test_grant_registration_and_rejection(tmp_path, granted):
    root, grant = granted
    assert set(grant) == {"grant_id", "label"}
    assert grant["label"] == "我的资料"
    assert str(root) not in str(grant)
    entries = agent_files.resolve_grants("u1", [grant["grant_id"]])
    assert entries[0]["root"] == root.resolve()
    with pytest.raises(HTTPException) as exc:
        agent_files.resolve_grants("u2", [grant["grant_id"]])
    assert exc.value.status_code == 422
    for bad in ("relative/path", "\\\\server\\share", "\\\\?\\C:\\x", "//host/share",
                f"{root}/tail.", f"{root}/a:stream", f"{root}/NOTE~1", str(root / "notes" / "a.md")):
        with pytest.raises(HTTPException) as exc:
            agent_files.register_grant("u1", bad)
        assert exc.value.status_code == 422, bad
    assert agent_files.revoke_grants("u1") == 1
    with pytest.raises(HTTPException):
        agent_files.resolve_grants("u1", [grant["grant_id"]])
    assert agent_files.revoke_grants("u1") == 0


def test_grant_ttl_expiry(monkeypatch, granted):
    root, grant = granted
    moment = [agent_files._now()]
    monkeypatch.setattr(agent_files, "_now", lambda: moment[0])
    agent_files.register_grant("u1", str(root))
    gid = agent_files.resolve_grants("u1", [grant["grant_id"]])[0]["id"]
    moment[0] += agent_files.GRANT_TTL + 1
    with pytest.raises(HTTPException):
        agent_files.resolve_grants("u1", [gid])


def test_resolve_and_extract_text_documents(granted):
    root, grant = granted
    entry = agent_files.resolve_grants("u1", [grant["grant_id"]])[0]
    base = entry["root"]
    for rel in ("../outside.txt", "/etc/passwd", "notes/a.md\x00", ".env", ".git/config",
                "lumina.sqlite3", "preferences.json", ".auth-secret", "NOTE~1.MD",
                "PROGRA~1.PDF", "PROGRA~1", "link.txt",
                "linkdir/outside.txt", "notes/./a.md", "C:\\Windows\\win.ini"):
        with pytest.raises(HTTPException):
            agent_files.resolve_in_root(base, rel)
    text = agent_files.extract_in_root(base, "notes/a.md")
    assert text["kind"] == "text" and "中文内容" in text["text"] and str(root) not in text["text"]
    pdf = agent_files.extract_in_root(base, "p.pdf")
    assert pdf["kind"] == "pdf" and "[第 1 页]" in pdf["text"]
    assert "data:application/pdf" not in pdf["text"] and "JVBERi" not in pdf["text"]
    docx = agent_files.extract_in_root(base, "d.docx")
    assert docx["kind"] == "docx" and "折射定律" in docx["text"]
    assert "never-fetch" not in docx["text"]
    pptx = agent_files.extract_in_root(base, "s.pptx")
    assert pptx["kind"] == "pptx" and "第一张幻灯片" in pptx["text"]
    image = agent_files.extract_in_root(base, "i.png")
    assert image["kind"] == "image" and "image/png" in image["text"]
    assert "base64" not in image["text"] and len(image["text"]) < 200
    for rel, status in (("enc.pdf", 422), ("bad.pdf", 422), ("many.pdf", 413), ("fake.png", 415)):
        with pytest.raises(HTTPException) as exc:
            agent_files.extract_in_root(base, rel)
        assert exc.value.status_code == status, rel


def test_upload_validation_cleanup_and_ttl(tmp_path, monkeypatch):
    text = "上传的中文笔记\n第二行".encode()
    saved = agent_files.save_upload("u1", "笔记.txt", text)
    assert saved["name"] == "笔记.txt" and saved["size"] == len(text) and saved["kind"] == "text"
    entry = agent_files.resolve_uploads("u1", [saved["upload_id"]])[0]
    directory = entry["dir"]
    assert stat.S_IMODE(os.stat(directory).st_mode) == 0o700
    file_path = os.path.join(directory, "笔记.txt")
    assert stat.S_IMODE(os.stat(file_path).st_mode) == 0o600
    extracted = agent_files.extract_in_root(entry and agent_files.canonical_root(directory), "笔记.txt")
    assert "上传的中文笔记" in extracted["text"] and "base64" not in extracted["text"]
    with pytest.raises(HTTPException) as exc:
        agent_files.resolve_uploads("u2", [saved["upload_id"]])
    assert exc.value.status_code == 422
    agent_files.cleanup_uploads([saved["upload_id"]])
    assert not os.path.exists(directory)
    for bad_name in ("../evil.txt", ".env", ".hidden.txt", "a/b.txt", "a\\b.txt", "", "x" * 200 + ".txt",
                     "NOTE~1.MD", "PROGRA~1.PDF", "PROGRA~1"):
        with pytest.raises(HTTPException):
            agent_files.save_upload("u1", bad_name, b"hello")
    with pytest.raises(HTTPException) as exc:
        agent_files.save_upload("u1", "fake.pdf", b"not-pdf")
    assert exc.value.status_code == 415
    with pytest.raises(HTTPException) as exc:
        agent_files.save_upload("u1", "fake.docx", b"PK\x03\x04notoffice")
    assert exc.value.status_code == 415
    with pytest.raises(HTTPException) as exc:
        agent_files.save_upload("u1", "evil.png", b"\x89PNG\r\n\x1a\nnotreally")
    assert exc.value.status_code == 415
    with pytest.raises(HTTPException) as exc:
        agent_files.save_upload("u1", "notes.exe", b"MZ")
    assert exc.value.status_code == 415
    monkeypatch.setattr(agent_files, "MAX_UPLOAD", 8)
    with pytest.raises(HTTPException) as exc:
        agent_files.save_upload("u1", "big.txt", b"123456789")
    assert exc.value.status_code == 413
    monkeypatch.setattr(agent_files, "MAX_UPLOAD", 25 * 1024**2)
    good = agent_files.save_upload("u1", "a.txt", b"ok")
    entry = agent_files.resolve_uploads("u1", [good["upload_id"]])[0]
    moment = [agent_files._now()]
    monkeypatch.setattr(agent_files, "_now", lambda: moment[0])
    moment[0] += agent_files.UPLOAD_TTL + 1
    assert agent_files.sweep_uploads() == 0
    assert not os.path.exists(entry["dir"])
    upload = agent_files.save_upload("u1", "doc.docx", docx_bytes())
    entry = agent_files.resolve_uploads("u1", [upload["upload_id"]])[0]
    extracted = agent_files.extract_in_root(agent_files.canonical_root(entry["dir"]), "doc.docx")
    assert "折射定律" in extracted["text"]
    agent_files.cleanup_uploads([upload["upload_id"]])
