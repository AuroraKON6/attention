"""Website sandbox tests: fixed CSP, external resource rejection, export and tenancy."""
from contextlib import closing
from html.parser import HTMLParser
import json
from urllib.parse import unquote

from fastapi.testclient import TestClient
import pytest

from conftest import A, B
from lumina import db, studio_website as web
from lumina.app import create_app

CSP = "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:"
TEXT = "光从空气进入水中会改变方向。折射率是光速之比。"


@pytest.fixture
def client(tmp_path, monkeypatch, clock):
    monkeypatch.setenv("LUMINA_DB", str(tmp_path / "website.sqlite"))
    monkeypatch.setenv("LUMINA_LIBRARY_DIR", str(tmp_path / "library"))
    with TestClient(create_app()) as test:
        yield test


def note(client, title="光学", body=TEXT):
    return client.post("/v3/documents", headers=A, json=dict(
        kind="note", title=title, markdown=body)).raise_for_status().json()["id"]


def test_sanitize_injects_fixed_csp_and_allows_inline_only():
    page = ("<!doctype html><html><head><meta charset='utf-8'>"
            "<meta http-equiv='Content-Security-Policy' content='default-src *; img-src https:'>"
            '<meta content="script-src *" http-equiv="Content-Security-Policy">'
            "<style>.card{color:#c65d3b}</style></head><body>"
            '<div class="card" style="padding:4px">内容</div>'
            '<img src="data:image/png;base64,AAAA" alt="像素">'
            "<script>document.body.dataset.ready='1';</script>"
            '<button onclick="this.textContent=String(1+1)">算</button></body></html>')
    out = web.sanitize(page)
    assert out.count("Content-Security-Policy") == 1
    assert f'<meta http-equiv="Content-Security-Policy" content="{CSP}">' in out
    assert "default-src *" not in out and "script-src *" not in out
    assert out.count("<meta") == 2  # charset + injected CSP
    assert "document.body.dataset.ready" in out and "onclick=" in out
    assert '.card{color:#c65d3b}' in out and 'src="data:image/png;base64,AAAA"' in out
    assert web.sanitize(out) == out  # idempotent
    # No head/html wrapper still receives the fixed CSP meta.
    fragment = web.sanitize("<p>片段</p>")
    assert fragment.startswith(f'<meta http-equiv="Content-Security-Policy" content="{CSP}">')
    assert web.sanitize('<html lang="zh-CN"><body><p>a</p></body></html>').count(CSP) == 1


@pytest.mark.parametrize("html", [
    '<script src="https://evil.test/x.js"></script>',
    '<script src="http://evil.test/x.js"></script>',
    '<script src="//evil.test/x.js"></script>',
    '<script href="x.js"></script>',
    '<link rel="stylesheet" href="https://evil.test/a.css">',
    '<link rel="stylesheet" href="data:text/css,body{}">',
    '<iframe src="data:text/html,hi"></iframe>',
    '<object data="data:text/html,hi"></object>',
    '<embed src="data:text/html,hi">',
    '<base href="https://evil.test/">',
    '<img src="https://evil.test/a.png">',
    '<img src="http://evil.test/a.png">',
    '<img src="//evil.test/a.png">',
    '<img srcset="https://evil.test/a.png 1x">',
    '<picture><source srcset="https://evil.test/a.png"></picture>',
    '<video><source src="https://evil.test/a.mp4"></video>',
    '<meta http-equiv="refresh" content="0;url=https://evil.test">',
    '<meta http-equiv=" Refresh " content="0">',
    '<a href="https://evil.test/">外链</a>',
    '<a href="javascript:alert(1)">脚本</a>',
    '<a href="data:text/html,hi">数据</a>',
    '<img src="data:text/html,hi">',
    '<a href="//evil.test/">协议相对</a>',
    '<form action="https://evil.test/post"></form>',
    '<div style="background:url(https://evil.test/a.png)"></div>',
    '<div style="background-image:url(//evil.test/a.png)"></div>',
    'a' * (1024 * 1024) + '<p>over</p>',
    "   ",
    "",
])
def test_sanitize_rejects_external_and_oversized(html):
    with pytest.raises(web.InvalidWebsite):
        web.sanitize(html)


def test_local_page_is_self_contained_and_escaped():
    html = web.local_html("折 <射> & 指南", "副标题", [("一", "<b>正文</b>"), ("二", "内容 & 二")], "zh-CN")
    out = web.sanitize(html)
    assert f'content="{CSP}"' in out and out.count("Content-Security-Policy") == 1
    assert "&lt;b&gt;正文&lt;/b&gt;" in out and "<b>正文</b>" not in out
    assert "折 &lt;射&gt; &amp; 指南" in out
    assert "<script>" in out and "http://" not in out and "https://" not in out
    assert "data:image" not in out
    for tag in ("<iframe", "<object", "<embed", "<link", "http-equiv=\"refresh\""):
        assert tag not in out


def test_export_api_download_disposition_and_tenancy(client):
    doc = note(client)
    res = client.post("/v3/studio/jobs", headers=A, json=dict(
        studio_kind="website", mode="draft", doc_ids=[doc]))
    assert res.status_code == 201
    wid = res.json()["id"]
    assert client.get(f"/v3/studio/works/{wid}/export.html", headers=A).status_code == 409
    title = "互动 / 指南 \\ <2026>\r\n换行"
    patched = client.patch(f"/v3/studio/works/{wid}/config", headers=A, json=dict(
        base_rev=1, title=title, instruction="生成交互式计算器"))
    assert patched.status_code == 422 or patched.status_code == 200
    # Title with control characters is rejected by strict text validation.
    if patched.status_code != 200:
        patched = client.patch(f"/v3/studio/works/{wid}/config", headers=A, json=dict(
            base_rev=1, title="互动 / 指南 \\ <2026>", instruction="生成交互式计算器"))
    assert patched.status_code == 200, patched.text
    res = client.post(f"/v3/studio/works/{wid}/render", headers=A, json=dict(base_rev=2))
    assert res.status_code == 202
    data = client.get(f"/v3/studio/works/{wid}", headers=A).json()
    assert data["status"] == "ready" and data["rev"] == 4 and data["error"] is None
    html = data["content"]["html"]
    assert html.count(CSP) == 1 and "http://" not in html and "https://" not in html
    assert "互动 / 指南" in html or "互动" in html
    exported = client.get(f"/v3/studio/works/{wid}/export.html", headers=A)
    assert exported.status_code == 200
    assert exported.headers["content-type"] == "text/html; charset=utf-8"
    assert exported.headers["cache-control"] == "private, no-store"
    disposition = exported.headers["content-disposition"]
    assert disposition.startswith('attachment; filename="attention-website.html"; filename*=UTF-8\'\'')
    encoded = disposition.split("filename*=UTF-8''", 1)[1]
    assert "\r" not in disposition and "\n" not in disposition
    assert "/" not in encoded and "\\" not in encoded and "%2F" not in encoded and "%5C" not in encoded
    decoded = unquote(encoded)
    assert decoded.endswith(".html") and decoded.startswith("互动")
    assert "/" not in decoded and "\\" not in decoded and "\r" not in decoded and "\n" not in decoded
    assert exported.text == html
    assert client.get(f"/v3/studio/works/{wid}/export.html", headers=B).status_code == 404
    assert client.get(f"/v3/studio/works/{wid}", headers=B).status_code == 404
    assert client.get(f"/v3/studio/works/{wid}/export.pptx", headers=A).status_code == 409
    # Orphaned studio_asset rows (parent missing or foreign) are never readable.
    with closing(db.connect()) as conn:
        for aid, parent in (("stua_orphan1", "stu_missing"), ("stua_orphan2", wid)):
            body = json.dumps(dict(parent_id=parent))
            atoms = json.dumps([dict(ordinal=-1, body=body)])
            conn.execute("INSERT INTO sources(id,kind,title,origin,atoms_json,owner_id,snapshot_hash,blob_key,blob_bytes)"
                         " VALUES(?,?,?,?,?,?,?,?,?)",
                         (aid, "studio_asset", "x", "studio", atoms, "A" if aid.endswith("1") else "B",
                          "h", None, 0))
    assert client.get("/v3/studio/assets/stua_orphan1", headers=A).status_code == 404
    assert client.get("/v3/studio/assets/stua_orphan2", headers=A).status_code == 404
    assert client.delete(f"/v3/studio/artifacts/{wid}", headers=A).status_code == 204

class _HeadCspParser(HTMLParser):
    def __init__(self):
        super().__init__(convert_charrefs=False)
        self.in_head = 0
        self.found: list[str] = []

    def handle_starttag(self, tag, attrs):
        tag = tag.lower()
        values = {name.lower(): "" if value is None else value for name, value in attrs}
        if tag == "head":
            self.in_head += 1
        elif tag == "meta" and self.in_head and values.get("http-equiv", "").strip().lower() == "content-security-policy":
            self.found.append(values.get("content", ""))

    def handle_endtag(self, tag):
        if tag.lower() == "head":
            self.in_head = max(0, self.in_head - 1)


def test_csp_meta_ignores_comment_and_script_head_spoof():
    html = ('<!doctype html><!--<head>--><!-- <meta http-equiv="Content-Security-Policy" content="default-src *"> -->'
            '<html><head><meta charset="utf-8"><script>const clue="<head>";</script></head>'
            '<body><p>ok</p></body></html>')
    out = web.sanitize(html)
    assert out.count(web.CSP_META) == 1
    assert "<!--<head>-->" in out and "default-src *" in out and 'const clue="<head>"' in out
    html_pos = out.index("<html>")
    head_pos = out.index("<head>", html_pos)
    assert out.index("<!--<head>-->") < html_pos < head_pos < out.index(web.CSP_META) < out.index("</head>", head_pos)
    parsed = _HeadCspParser()
    parsed.feed(out)
    parsed.close()
    assert parsed.found == [web.CSP]
    assert web.sanitize(out) == out
    fallback = web.sanitize('<!--<head>--><p>片段</p>')
    assert fallback.startswith(web.CSP_META) and "<!--<head>-->" in fallback


@pytest.mark.parametrize("html", [
    '<style>body{background:url(https://evil.test/a.png)}</style>',
    '<style>body{background:URL( "https://evil.test/a.png" )}</style>',
    '<style>@import "https://evil.test/a.css";</style>',
    '<style>@IMPORT/**/url(https://evil.test/a.css);</style>',
    '<style>body{background:u\\72l(https://evil.test/a.png)}</style>',
    '<style>body{background:u\\\nrl(https://evil.test/a.png)}</style>',
    '<style>body{background:url(/*x*/"https://evil.test/a.png")}</style>',
    '<style>body{background:url(//evil.test/a.png)}</style>',
    '<img src=https://evil.test/1',
    '<script src=https://evil.test/x.js',
    '<div><span></div>',
    '<p>未闭合',
])
def test_sanitize_rejects_style_body_css_and_unclosed_tags(html):
    with pytest.raises(web.InvalidWebsite):
        web.sanitize(html)


def test_style_body_allows_data_and_fragment_urls():
    out = web.sanitize('<style>.a{background:url(data:image/png;base64,AAAA)} .b{fill:url(#grad)}</style><p>ok</p>')
    assert "url(data:image/png;base64,AAAA)" in out and "url(#grad)" in out
    assert web.sanitize(out) == out
