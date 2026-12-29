"""Wave 1A V14-15 (Obsidian ZIP round trip) and V14-17 (Office formulas and hidden parts)."""
import hashlib
import json
import zipfile
from contextlib import closing
from io import BytesIO

import pytest
from conftest import A, B
from fastapi.testclient import TestClient
from test_v3_office_import import (
    PPTX_NS,
    R,
    _zip,
    docx_parts,
    make_docx,
    make_pptx,
    para,
    title_shape,
)
from test_v130_obsidian_zip import import_zip, vault

from lumina import db, library, office_math, studio
from lumina.app import create_app


@pytest.fixture
def client(tmp_path, monkeypatch):
    """Same isolated vault as the v1.3 ZIP tests: a fresh database and private volume per test."""
    monkeypatch.setenv("LUMINA_DB", str(tmp_path / "lumina.sqlite3"))
    monkeypatch.setenv("LUMINA_LIBRARY_DIR", str(tmp_path / "library"))
    with TestClient(create_app()) as test_client:
        yield test_client

MANIFEST = ".attention/obsidian-roundtrip.json"
NS = ('xmlns:m="http://schemas.openxmlformats.org/officeDocument/2006/math" '
      'xmlns:mc="http://schemas.openxmlformats.org/markup-compatibility/2006"')


def _note(client, markdown, tags=None, title="笔记", headers=A):
    fields = {"kind": "note", "title": title, "markdown": markdown}
    if tags is not None:
        fields["tags"] = tags
    return client.post("/v3/documents", headers=headers, json=fields)


def _export(client, headers=A):
    exported = client.get("/v3/notes/obsidian/export-zip", headers=headers)
    assert exported.status_code == 200
    return BytesIO(exported.content)


def _entries(archive):
    with zipfile.ZipFile(archive) as zipped:
        return {name: zipped.read(name) for name in zipped.namelist()}


A_NS = "http://schemas.openxmlformats.org/drawingml/2006/main"


# ---------------------------------------------------------------- V14-15

def test_independent_tags_are_injected_into_the_export_copy_only(client):
    original = "围绕折射率的独立笔记。"
    assert _note(client, original, tags=["考研", "数学"]).status_code == 201
    files = _entries(_export(client))
    note = files["笔记.md"].decode()
    assert note == '---\ntags: ["考研", "数学"]\n---\n' + original  # JSON double-quoted strings
    assert MANIFEST not in files
    stored = client.get("/v3/documents", headers=A).json()["items"][0]
    assert client.get("/v3/documents/" + stored["id"], headers=A).json()["markdown"] == original  # library untouched
    # Round trip: the injected header is transparent and the note is judged identical, not conflicting.
    imported = import_zip(client, _export(client).getvalue(), apply=True).json()
    assert imported["counts"]["conflict"] == 0 and imported["created_doc_ids"] == []
    assert all(item["action"] == "skip" and item["reason"] == "identical" for item in imported["entries"]
               if item["kind"] == "note")


def test_matching_frontmatter_is_exported_as_original_bytes(client):
    note = '---\ntags: [study, math]\n---\n# Alpha\n\n[[Beta]]\n'
    assert _note(client, note, tags=["study", "math"]).status_code == 201
    assert _entries(_export(client))["笔记.md"].decode() == note


def test_complex_yaml_or_disagreeing_tags_go_through_the_manifest(client):
    complex_note = "---\naliases: [x]\ntags: {a: 1}\n---\n复杂 YAML 正文。"
    disagree = "---\ntags: [front, matter]\n---\n标签不一致正文。"
    for index, (markdown, tags) in enumerate(((complex_note, ["独立"]), (disagree, ["库内"]))):
        assert _note(client, markdown, tags=tags, title=f"n{index}").status_code == 201
    files = _entries(_export(client))
    manifest = json.loads(files[MANIFEST])
    assert manifest["v"] == 1 and manifest["missing_attachments"] == []
    assert files["n0.md"].decode() == complex_note  # the body is exported verbatim
    rows = {row["path"]: row for row in manifest["documents"]}
    assert set(rows) == {"n0.md", "n1.md"}
    assert rows["n0.md"]["tags"] == ["独立"] and rows["n0.md"]["doc_id"].startswith("doc_")
    assert rows["n0.md"]["frontmatter_sha256"] == hashlib.sha256(
        b"---\naliases: [x]\ntags: {a: 1}\n---\n").hexdigest()
    # Another account imports the same vault: independent tags are restored from the manifest.
    imported = import_zip(client, _export(client).getvalue(), apply=True, headers=B).json()
    assert imported["counts"]["conflict"] == 0
    tags = {row["title"]: json.loads(row["tags_json"]) for row in _documents(client, B)}
    assert tags == {"n0": ["独立"], "n1": ["库内"]}
    # A second import of the identical archive is identical, with zero false conflicts.
    again = import_zip(client, _export(client, headers=B).getvalue(), apply=True, headers=B).json()
    assert again["counts"]["conflict"] == 0 and again["created_doc_ids"] == []
    assert MANIFEST not in [item["path"] for item in again["entries"]]  # the manifest is never a note


def _documents(client, headers):
    ids = [item["id"] for item in client.get("/v3/documents", headers=headers).json()["items"]]
    rows = []
    for doc_id in ids:
        row = client.get("/v3/documents/" + doc_id, headers=headers).json()
        rows.append(dict(row, tags_json=json.dumps(row["tags"])))
    return rows


def test_missing_attachments_are_listed_and_everything_else_still_exports(client):
    raw = vault({"folder/a.md": "---\ntags: [study]\n---\n# Alpha\n\n![[ghost.png]]\n![pic](gone.jpg)\n",
                 "assets/a.png": b"png-bytes"})
    assert import_zip(client, raw, apply=True).status_code == 200
    files = _entries(_export(client))
    assert files["assets/a.png"] == b"png-bytes"  # what exists is exported
    manifest = json.loads(files[MANIFEST])
    assert {(m["target"], m["note"], m["reason"]) for m in manifest["missing_attachments"]} == {
        ("ghost.png", "folder/a.md", "not_in_library"), ("folder/gone.jpg", "folder/a.md", "not_in_library")}
    assert "ghost.png" not in files
    # Importing the export with its manifest creates no conflict and no ".attention" folder or note.
    imported = import_zip(client, _export(client).getvalue(), apply=True).json()
    assert imported["counts"]["conflict"] == 0 and imported["counts"]["folders"] == 2
    assert not any(".attention" in item["path"] for item in imported["entries"])


def test_export_manifest_records_frontmatter_digest_only_for_listed_notes(client):
    assert _note(client, "无标签正文。").status_code == 201
    files = _entries(_export(client))
    assert MANIFEST not in files and files["笔记.md"] == "无标签正文。".encode()


def test_missing_physical_blob_degrades_to_the_manifest_and_the_vault_still_exports(client, tmp_path):
    raw = vault({"folder/a.md": "# Alpha\n\n![[a.png]]\n", "folder/b.md": "# Beta\n\n正文完好。\n",
                 "assets/a.png": b"png-bytes"})
    assert import_zip(client, raw, apply=True).status_code == 200
    with closing(db.connect()) as conn:
        key = conn.execute("SELECT blob_key FROM sources WHERE kind='note_attachment' AND blob_key IS NOT NULL"
                           ).fetchone()[0]
    (tmp_path / "library" / key).unlink()  # the physical blob disappears while the library row survives
    exported = client.get("/v3/notes/obsidian/export-zip", headers=A)
    assert exported.status_code == 200
    files = _entries(BytesIO(exported.content))
    assert files["folder/a.md"].decode() == "# Alpha\n\n![[a.png]]\n"
    assert files["folder/b.md"].decode() == "# Beta\n\n正文完好。\n"
    assert "assets/a.png" not in files
    manifest = json.loads(files[MANIFEST])
    assert {(m["target"], m["note"], m["reason"]) for m in manifest["missing_attachments"]} == {
        ("assets/a.png", "folder/a.md", "blob_missing")}


# ---------------------------------------------------------------- V14-17

def _units(client, sid):
    return client.get(f"/v3/sources/{sid}/units", headers=A).json()["items"]


def test_docx_formulas_are_linearized_or_flagged_instead_of_dropped(client):
    frac = ('<m:oMath><m:f><m:num><m:r><m:t>a</m:t></m:r></m:num><m:den><m:r><m:t>b</m:t></m:r></m:den></m:f></m:oMath>')
    matrix = '<m:oMath><m:m><m:mr><m:e><m:r><m:t>1</m:t></m:r></m:e></m:mr></m:m></m:oMath>'
    body = (f'<w:p {NS}><w:r><w:t xml:space="preserve">已知 </w:t></w:r>{frac}<w:r><w:t xml:space="preserve">，求。</w:t></w:r></w:p>'
            + f'<w:p {NS}><w:r><w:t>矩阵：</w:t></w:r>{matrix}</w:p>'
            + para("普通段落"))
    data = make_docx(body)
    sid = client.post("/v3/sources", headers=A, **docx_parts(data, "docx", "公式.docx", "公式讲义")).json()["source_id"]
    units = _units(client, sid)
    assert [u["body"] for u in units] == ["已知 (a)/(b)，求。", "矩阵：［公式待核：第 1 页］", "普通段落"]
    assert "formula_status" not in units[0] and units[0]["source_part"] == "body"
    assert units[1]["formula_status"] == "unverified" and units[1]["source_part"] == "body"
    with closing(db.connect()) as conn:
        atoms = json.loads(conn.execute("SELECT atoms_json FROM sources WHERE id=?", (sid,)).fetchone()[0])
    assert library.study_material(atoms[0]) and not library.study_material(atoms[1])
    assert "题库" not in units[1]["body"]


def test_docx_textboxes_and_footnotes_are_tagged_with_their_source_part(client):
    box = '<w:txbxContent>' + para("文本框内容") + '</w:txbxContent>'
    textbox = ('<w:p><w:r><mc:AlternateContent><mc:Choice Requires="wps"><w:drawing><wp:inline>'
               '<wps:txbx>' + box + '</wps:txbx></wp:inline></w:drawing></mc:Choice><mc:Fallback><w:pict>'
               '<v:shape><v:textbox>' + box + '</v:textbox></v:shape></w:pict></mc:Fallback></mc:AlternateContent></w:r></w:p>')
    footnotes = ('<w:footnotes xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">'
                 '<w:footnote w:id="-1"><w:p><w:separator/></w:p></w:footnote>'
                 '<w:footnote w:id="0"><w:p><w:continuationSeparator/></w:p></w:footnote>'
                 '<w:footnote w:id="1">' + para("脚注一") + '</w:footnote></w:footnotes>')
    rels = f'<Relationship Id="rId9" Type="{R}/footnotes" Target="footnotes.xml"/>'
    ns = (NS + ' xmlns:wps="http://schemas.microsoft.com/office/word/2010/wordprocessingShape"'
          ' xmlns:v="urn:schemas-microsoft-com:vml"')
    data = make_docx(para("正文段落") + textbox.replace("<w:p>", f"<w:p {ns}>", 1),
                     extra={"word/footnotes.xml": footnotes}, rels=rels)
    sid = client.post("/v3/sources", headers=A, **docx_parts(data, "docx", "框.docx", "框讲义")).json()["source_id"]
    units = _units(client, sid)
    assert [(u["body"], u["source_part"]) for u in units] == [
        ("正文段落", "body"), ("文本框内容", "textbox"), ("脚注一", "footnote")]
    assert "文本框内容" not in units[0]["body"] and len([u for u in units if u["body"] == "文本框内容"]) == 1


def test_pptx_speaker_notes_are_hidden_blocks_that_never_become_study_material(client):
    P = "http://schemas.openxmlformats.org/presentationml/2006/main"
    notes = (f'<p:notes xmlns:p="{P}" xmlns:a="{A_NS}"><p:cSld><p:spTree>'
             + title_shape("备注：这页要强调折射条件") + '</p:spTree></p:cSld></p:notes>')
    slide_rels = ('<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
                  f'<Relationship Id="rIdN" Type="{R}/notesSlide" Target="../notesSlides/notesSlide1.xml"/>'
                  "</Relationships>")
    merged = _zip({**_entries(BytesIO(make_pptx([title_shape("第一张")]))),
                   "ppt/notesSlides/notesSlide1.xml": notes, "ppt/slides/_rels/slide1.xml.rels": slide_rels})
    sid = client.post("/v3/sources", headers=A, **docx_parts(merged, "pptx", "备注.pptx", "备注演示")).json()["source_id"]
    units = _units(client, sid)
    visible = [u for u in units if u.get("visibility") != "hidden"]
    hidden = [u for u in units if u.get("visibility") == "hidden"]
    assert [u["body"] for u in visible] == ["第一张"]
    assert [u["body"] for u in hidden] == ["备注：这页要强调折射条件"]
    assert hidden[0]["source_part"] == "speaker_notes" and hidden[0]["page"] == 1
    with closing(db.connect()) as conn:
        row = conn.execute("SELECT * FROM sources WHERE id=?", (sid,)).fetchone()
        assert "备注" not in studio._text(row)  # not selected for Studio
        atoms = json.loads(row["atoms_json"])
    assert [library.study_material(a) for a in atoms] == [True, False]


def test_office_math_linearizes_common_constructs_in_document_order():
    W = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"'
    import xml.etree.ElementTree as ET

    def math(inner):
        root = ET.fromstring(f'<w:p xmlns:m="http://schemas.openxmlformats.org/officeDocument/2006/math" {W}>{inner}</w:p>')
        return next(node for node in root.iter() if node.tag in (office_math.M + "oMath", office_math.M + "oMathPara"))

    run = lambda text: f'<m:r><m:t>{text}</m:t></m:r>'
    assert office_math.linearize(math(f'<m:oMath>{run("y")}<m:sSup><m:e>{run("x")}</m:e><m:sup>{run("2")}</m:sup></m:sSup></m:oMath>'), 2) == ("yx^2", True)
    assert office_math.linearize(math('<m:oMath><m:nary><m:naryPr><m:chr m:val="∑"/></m:naryPr><m:sub>'
                                      + run("i=1") + '</m:sub><m:sup>' + run("n") + '</m:sup><m:e>' + run("i") + '</m:e></m:nary></m:oMath>'), 4) == ("∑_{i=1}^n (i)", True)
    assert office_math.linearize(math(f'<m:oMath><m:sSub><m:e>{run("x")}</m:e><m:sub>{run("k")}</m:sub></m:sSub></m:oMath>'), 1) == ("x_k", True)
    assert office_math.linearize(math(f'<m:oMath><m:d><m:e>{run("a+b")}</m:e></m:d><m:rad><m:deg/><m:e>{run("c")}</m:e></m:rad></m:oMath>'), 1) == ("(a+b)√(c)", True)
    root = ET.fromstring(f'<w:p xmlns:m="http://schemas.openxmlformats.org/officeDocument/2006/math" {W}>'
                         '<m:oMath><m:r><m:t/></m:r></m:oMath></w:p>')
    root.find(".//" + office_math.M + "t").text = chr(1)  # a missing glyph is not valid XML text
    assert office_math.linearize(root.find(".//" + office_math.M + "oMath"), 3) == ("［公式待核：第 3 页］", False)
    assert office_math.linearize(math(f'<m:oMath><m:limLow><m:e>{run("lim")}</m:e><m:lim>{run("n")}</m:lim></m:limLow></m:oMath>'), 5) == ("［公式待核：第 5 页］", False)
    assert office_math.placeholder(9) == "［公式待核：第 9 页］"


def test_optional_math_children_may_be_absent_but_required_ones_stay_unverified():
    import xml.etree.ElementTree as ET

    def math(inner):
        root = ET.fromstring('<m:oMath xmlns:m="http://schemas.openxmlformats.org/officeDocument/2006/math">'
                             + inner + '</m:oMath>')
        return root

    run = lambda text: f'<m:r><m:t>{text}</m:t></m:r>'
    # A square root without m:deg and a sum without limits linearize fully verified (V14-17).
    assert office_math.linearize(math(f'<m:rad><m:e>{run("x")}</m:e></m:rad>'), 2) == ("√(x)", True)
    assert office_math.linearize(math('<m:nary><m:naryPr><m:chr m:val="∑"/></m:naryPr><m:e>'
                                      + run("i") + '</m:e></m:nary>'), 4) == ("∑ (i)", True)
    # Missing required structure is still flagged, never guessed.
    assert office_math.linearize(math(f'<m:f><m:num>{run("a")}</m:num></m:f>'), 1) == ("［公式待核：第 1 页］", False)
    assert office_math.linearize(math(f'<m:rad><m:deg>{run("3")}</m:deg></m:rad>'), 1) == ("［公式待核：第 1 页］", False)
    assert office_math.linearize(math(f'<m:sSub><m:sub>{run("k")}</m:sub></m:sSub>'), 1) == ("［公式待核：第 1 页］", False)


FRAC = ('<m:oMath><m:f><m:num><m:r><m:t>a</m:t></m:r></m:num>'
        '<m:den><m:r><m:t>b</m:t></m:r></m:den></m:f></m:oMath>')
MATRIX = '<m:oMath><m:m><m:mr><m:e><m:r><m:t>1</m:t></m:r></m:e></m:mr></m:m></m:oMath>'


def _cell(inner):
    return f'<w:tc><w:p {NS}>{inner}</w:p></w:tc>'


def test_docx_table_cells_linearize_formulas_in_order_and_flag_unverified_tables(client):
    run = lambda text: f'<w:r><w:t xml:space="preserve">{text}</w:t></w:r>'
    good = ('<w:tbl><w:tr>' + _cell(run("已知 ") + FRAC) + _cell(run("求值")) + '</w:tr></w:tbl>')
    bad = ('<w:tbl><w:tr>' + _cell(run("矩阵：") + MATRIX) + _cell(run("对照")) + '</w:tr></w:tbl>')
    body = para("表格前") + good + para("分页", page_break=True) + bad
    sid = client.post("/v3/sources", headers=A, **docx_parts(make_docx(body), "docx", "表.docx", "表格讲义")).json()["source_id"]
    units = _units(client, sid)
    tables = [u for u in units if u["kind"] == "table"]
    assert tables[0]["body"] == "已知 (a)/(b)\t求值" and "formula_status" not in tables[0]
    assert tables[1]["body"] == "矩阵：［公式待核：第 2 页］\t对照"
    assert tables[1]["formula_status"] == "unverified" and tables[1]["page"] == 2
    with closing(db.connect()) as conn:
        atoms = json.loads(conn.execute("SELECT atoms_json FROM sources WHERE id=?", (sid,)).fetchone()[0])
    flagged = [a for a in atoms if a.get("formula_status") == "unverified"]
    assert len(flagged) == 1 and not library.study_material(flagged[0])
    assert library.study_material(next(a for a in atoms if a["kind"] == "table" and "formula_status" not in a))


def test_pptx_formulas_keep_their_page_and_unverified_blocks_never_become_study_material(client):
    m_ns = 'xmlns:m="http://schemas.openxmlformats.org/officeDocument/2006/math"'
    slide2 = (f'<?xml version="1.0"?><p:sld {PPTX_NS} {m_ns}><p:cSld><p:spTree>'
              + title_shape("第二张") +
              '<p:sp><p:nvSpPr><p:cNvPr id="2" name="Body"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr><p:spPr/>'
              '<p:txBody><a:bodyPr/><a:p><a:r><a:t>矩阵：</a:t></a:r>' + MATRIX + '</a:p>'
              '<a:p><a:r><a:t>分式：</a:t></a:r>' + FRAC + '</a:p></p:txBody></p:sp>'
              '</p:spTree></p:cSld></p:sld>')
    merged = _zip({**_entries(BytesIO(make_pptx([title_shape("第一张"), title_shape("第二张")]))),
                   "ppt/slides/slide2.xml": slide2})
    sid = client.post("/v3/sources", headers=A, **docx_parts(merged, "pptx", "式.pptx", "公式演示")).json()["source_id"]
    units = _units(client, sid)
    assert [u["body"] for u in units] == ["第一张", "第二张", "矩阵：［公式待核：第 2 页］", "分式：(a)/(b)"]
    assert units[2]["formula_status"] == "unverified" and units[2]["page"] == 2
    assert "formula_status" not in units[3] and units[3]["page"] == 2
    with closing(db.connect()) as conn:
        row = conn.execute("SELECT * FROM sources WHERE id=?", (sid,)).fetchone()
        atoms = json.loads(row["atoms_json"])
    assert not library.study_material(atoms[2]) and library.study_material(atoms[3])
    assert "公式待核" not in studio._text(row) and "分式：(a)/(b)" in studio._text(row)
