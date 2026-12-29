"""Free, offline exports of one confirmed flashcard/quiz work: a single-file HTML self-test and Anki TSV.

No quota is reserved, no membership is consulted, nothing is fetched: the HTML carries its own
script and styles under a strict CSP. Both exports are built from the same confirmed content, so a
card's face, back and origin never disagree between the two files.
"""

import html
import json
from urllib.parse import quote

from fastapi import APIRouter, Depends, HTTPException
from fastapi.responses import Response

from . import db, origin, studio_enroll, studio_store as store

router = APIRouter(prefix="/v3/studio")
KINDS = ("flashcards", "quiz")
CSP = "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:;"
TSV_HEADERS = ("#separator:tab", "#html:true")

_CSS = """body{font-family:system-ui,sans-serif;margin:0;background:#f6f3ec;color:#222}
main{max-width:640px;margin:48px auto;padding:0 20px}.card{background:#fff;border-radius:12px;padding:28px;
box-shadow:0 2px 10px rgba(0,0,0,.08);min-height:180px}.meta{color:#777;font-size:13px}
h1{font-size:20px}.front{font-size:20px;margin:14px 0}.back{margin-top:14px;padding-top:14px;
border-top:1px solid #eee;white-space:pre-wrap}.origin{margin-top:10px;font-size:13px;color:#557}
button{margin:18px 8px 0 0;padding:10px 18px;border:0;border-radius:8px;background:#2f5d50;color:#fff;
font-size:15px;cursor:pointer}button:disabled{background:#bbb}.hidden{display:none}"""

_JS = """(function(){var d=document,c=JSON.parse(d.getElementById('deck').textContent),i=0;
function show(){var k=c[i],o=d.getElementById('origin');d.getElementById('front').textContent=k.front;
var b=d.getElementById('back');b.textContent=k.back;b.classList.add('hidden');
o.textContent=k.source||'原出处不可用';o.classList.add('hidden');
d.getElementById('n').textContent=(i+1)+' / '+c.length;
d.getElementById('flip').disabled=false;d.getElementById('next').disabled=true;}
d.getElementById('flip').addEventListener('click',function(){
d.getElementById('back').classList.remove('hidden');d.getElementById('origin').classList.remove('hidden');
d.getElementById('flip').disabled=true;d.getElementById('next').disabled=false;});
d.getElementById('next').addEventListener('click',function(){if(i<c.length-1){i++;show();}});
show();})();"""


def _label(origin, work):
    """A short human origin label; a card without one says so instead of guessing."""
    if not isinstance(origin, dict) or origin.get("v") != 1:
        return "原出处不可用"
    where = origin.get("locator") if isinstance(origin.get("locator"), dict) else {}
    page = origin.get("page") or where.get("page")
    kind = where.get("type")
    if kind == "pdf" and page:
        return f"PDF · 第 {page} 页"
    if origin.get("doc_id"):
        return "笔记" + (f" · 第 {page} 页" if page else "")
    if kind == "studio":
        return work.get("title") or "Studio 作品"
    return kind or "原出处不可用"


def _confirmed(conn, uid, work_id):
    work = store.load(conn, uid, work_id)
    if work.get("studio_kind") not in KINDS or work.get("status") != "ready" or not work.get("content"):
        raise HTTPException(409, "invalid_state")  # only an already confirmed work can be exported
    return work


def _rows(conn, uid, work):
    """(front, back, origin) per card from the same confirmed content both exports share."""
    cards = [(front, back) for front, back in studio_enroll.pairs(work["studio_kind"], work["content"])]
    origins = _origins(conn, uid, work)
    return [dict(front=f, back=b, source=_label(o, work)) for (f, b), o in zip(cards, origins, strict=True)]


def _origins(conn, uid, work):
    """Each card's origin, read from the enrolled source for this content revision; unenrolled cards have none."""
    rev, found = int(work.get("content_rev", 0)), {}
    for mapping in work.get("enrollments") or []:
        if not isinstance(mapping, dict) or mapping.get("content_rev") != rev:
            continue
        row = conn.execute("SELECT atoms_json FROM sources WHERE owner_id=? AND id=?",
                           (uid, mapping.get("source_id"))).fetchone()
        if row is None:
            continue
        for atom in json.loads(row["atoms_json"]):
            if isinstance(atom, dict) and isinstance(atom.get("item_index"), int):
                found[atom["item_index"]] = origin.of_atom(atom)
    return [found.get(index) for index in range(len(_pairs_count(work)))]


def _pairs_count(work):
    content = work["content"]
    return content["cards"] if work["studio_kind"] == "flashcards" else content["questions"]


def _disposition(ascii_name, title, ext):
    clean = "".join(ch for ch in (title or "") if ch.isprintable() and ch not in '/\\:"')[:120].strip()
    return f"attachment; filename=\"{ascii_name}\"; filename*=UTF-8''{quote((clean or ascii_name.rsplit('.', 1)[0]) + ext, safe='')}"


def build_html(work, rows):
    """One self-contained file: every tag is generated here, no external script/link/iframe/form."""
    title = html.escape(work.get("title") or "自测")
    deck = json.dumps(rows, ensure_ascii=False).replace("<", "\\u003c").replace(">", "\\u003e").replace("&", "\\u0026")
    return (
        "<!doctype html><html lang=\"zh\"><head><meta charset=\"utf-8\">"
        "<meta name=\"viewport\" content=\"width=device-width,initial-scale=1\">"
        f"<meta http-equiv=\"Content-Security-Policy\" content=\"{CSP.replace('&', '&amp;').replace('\"', '&quot;')}\">"
        f"<title>{title}</title><style>{_CSS}</style></head><body><main>"
        f"<h1>{title}</h1><p class=\"meta\">闭卷自测 · 共 {len(rows)} 题 · 离线可用</p>"
        "<div class=\"card\"><p id=\"n\" class=\"meta\"></p><p id=\"front\" class=\"front\"></p>"
        "<div id=\"back\" class=\"back hidden\"></div><p id=\"origin\" class=\"origin hidden\"></p></div>"
        "<button id=\"flip\" type=\"button\">翻面</button><button id=\"next\" type=\"button\">下一题</button>"
        f"<script id=\"deck\" type=\"application/json\">{deck}</script>"
        f"<script>{_JS}</script></main></body></html>")


def build_tsv(work, rows):
    """UTF-8, tab separated, Anki HTML mode; field content is escaped, tabs normalised, newlines -> <br>."""
    deck = html.escape((work.get("title") or "自测").replace("\t", " ")).replace("\n", "<br>")

    def field(text):
        lines = [html.escape(line.replace("\t", " ")) for line in str(text).replace("\r\n", "\n").split("\n")]
        return "<br>".join(lines)

    lines = [*TSV_HEADERS, "#deck:" + deck]
    lines.extend("\t".join((field(row["front"]), field(row["back"]), field(row["source"]))) for row in rows)
    return "\n".join(lines) + "\n"


@router.get("/works/{work_id}/export-selftest.html")
def export_selftest(work_id: str, ctx=Depends(db.session_ctx)):
    conn, user = ctx
    work = _confirmed(conn, user["id"], work_id)
    body = build_html(work, _rows(conn, user["id"], work))
    return Response(body, media_type="text/html; charset=utf-8", headers={
        "Content-Security-Policy": CSP, "X-Content-Type-Options": "nosniff",
        "Content-Disposition": _disposition("selftest.html", work.get("title"), ".html")})


@router.get("/works/{work_id}/export-anki.tsv")
def export_anki(work_id: str, ctx=Depends(db.session_ctx)):
    conn, user = ctx
    work = _confirmed(conn, user["id"], work_id)
    body = build_tsv(work, _rows(conn, user["id"], work))
    return Response(body, media_type="text/tab-separated-values; charset=utf-8", headers={
        "X-Content-Type-Options": "nosniff",
        "Content-Disposition": _disposition("cards.tsv", work.get("title"), ".tsv")})
