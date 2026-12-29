"""Sandbox boundary for generated single-page Studio websites."""
from __future__ import annotations

import re
from html.parser import HTMLParser

LIMIT = 1024 * 1024
CSP = "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:"
CSP_META = f'<meta http-equiv="Content-Security-Policy" content="{CSP}">'
_FORBIDDEN = {"link", "iframe", "object", "embed", "base"}
_VOID = {"area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta", "param",
         "source", "track", "wbr"}
_URL_ATTRS = ("src", "href", "srcset", "poster", "data", "action", "formaction", "background",
              "manifest", "cite", "longdesc", "xlink:href", "codebase", "classid", "profile")
_REMOTE = re.compile(r"^(?:https?:|ftp:|wss?:|file:|//)", re.I)
_SCRIPT_URL = re.compile(r"^(?:javascript:|vbscript:)", re.I)
_MEDIA_DATA = ("data:image/", "data:audio/", "data:video/")
_CSS_COMMENT = re.compile(r"/\*.*?\*/", re.S)
_CSS_ESCAPE = re.compile(r"\\([0-9a-fA-F]{1,6})[ \t\r\n\f]?|\\(\r\n|[\n\r\f])|\\(.)", re.S)
_CSS_URL = re.compile(r"url\s*\(", re.I)
_CSS_IMPORT = re.compile(r"@import", re.I)


class InvalidWebsite(ValueError):
    pass


def _css_unescape(text: str) -> str:
    def replace(match: re.Match[str]) -> str:
        if match.group(1):
            code = int(match.group(1), 16)
            return chr(code) if 0 < code <= 0x10FFFF and not 0xD800 <= code <= 0xDFFF else "\ufffd"
        if match.group(2):
            return ""
        return match.group(3) or ""

    return _CSS_ESCAPE.sub(replace, text)


def _check_css(text: str) -> None:
    """Reject @import and every url() target except data: and # fragments."""
    css = _CSS_COMMENT.sub("", _css_unescape(text))
    if "/*" in css:
        raise InvalidWebsite("invalid_style")
    if _CSS_IMPORT.search(css):
        raise InvalidWebsite("remote_url")
    pos = 0
    while True:
        match = _CSS_URL.search(css, pos)
        if not match:
            return
        i, n = match.end(), len(css)
        while i < n and css[i] in " \t\r\n\f":
            i += 1
        if i >= n:
            raise InvalidWebsite("remote_url")
        quote = css[i]
        if quote in "'\"":
            end = css.find(quote, i + 1)
            if end < 0:
                raise InvalidWebsite("remote_url")
            target = css[i + 1:end]
            i = end + 1
            while i < n and css[i] in " \t\r\n\f":
                i += 1
            if i >= n or css[i] != ")":
                raise InvalidWebsite("remote_url")
        else:
            end = css.find(")", i)
            if end < 0:
                raise InvalidWebsite("remote_url")
            target = css[i:end]
        target = target.strip()
        if not (target.lower().startswith("data:") or target.startswith("#")):
            raise InvalidWebsite("remote_url")
        pos = end + 1


class _Checker(HTMLParser):
    def __init__(self, html: str):
        super().__init__(convert_charrefs=False)
        self.html = html
        self.lines = [0] + [i + 1 for i, ch in enumerate(html) if ch == "\n"]
        self.csp_spans: list[tuple[int, int]] = []
        self.head_insert: int | None = None
        self.html_insert: int | None = None
        self.stack: list[str] = []
        self.in_style = 0

    def _offset(self) -> int:
        line, col = self.getpos()
        return self.lines[line - 1] + col

    def _check(self, tag: str, attrs):
        values = {}
        for name, value in attrs:
            values[name.lower()] = "" if value is None else value
        if tag in _FORBIDDEN:
            raise InvalidWebsite("forbidden_tag")
        if tag == "meta":
            equiv = values.get("http-equiv", "").strip().lower()
            if equiv == "refresh":
                raise InvalidWebsite("meta_refresh")
            if equiv == "content-security-policy":
                start = self._offset()
                raw = self.get_starttag_text() or ""
                self.csp_spans.append((start, start + len(raw)))
                return
        if tag == "script" and any(k in values for k in ("src", "href", "xlink:href")):
            raise InvalidWebsite("external_script")
        if tag == "img":
            src = values.get("src", "").strip()
            if src and not src.lower().startswith("data:image/"):
                raise InvalidWebsite("external_image")
        if tag == "source":
            for key in ("src", "srcset"):
                val = values.get(key, "").strip()
                if val and not val.lower().startswith(_MEDIA_DATA):
                    raise InvalidWebsite("external_media")
        for key in _URL_ATTRS:
            value = values.get(key, "").strip()
            if not value:
                continue
            if key == "srcset":
                for part in value.split(","):
                    url = part.strip().split()[0] if part.strip() else ""
                    if url and not url.lower().startswith("data:image/"):
                        raise InvalidWebsite("remote_url")
                continue
            if _REMOTE.match(value):
                raise InvalidWebsite("remote_url")
            if key in ("href", "action", "formaction", "data") and (
                    _SCRIPT_URL.match(value) or value.lower().startswith("data:")):
                raise InvalidWebsite("remote_url")
            if key in ("src", "poster") and _SCRIPT_URL.match(value):
                raise InvalidWebsite("remote_url")
        style = values.get("style", "")
        if style:
            _check_css(style)

    def handle_starttag(self, tag, attrs):
        tag = tag.lower()
        start = self._offset()
        raw = self.get_starttag_text() or ""
        self._check(tag, attrs)
        end = start + len(raw)
        if tag == "html" and not self.stack and self.html_insert is None:
            self.html_insert = end
        if tag == "head" and self.head_insert is None and all(open_tag == "html" for open_tag in self.stack):
            self.head_insert = end
        if tag == "style":
            self.in_style += 1
        if tag not in _VOID:
            self.stack.append(tag)

    def handle_startendtag(self, tag, attrs):
        self._check(tag.lower(), attrs)

    def handle_endtag(self, tag):
        tag = tag.lower()
        if tag == "style":
            self.in_style = max(0, self.in_style - 1)
        if tag in _VOID:
            return
        if not self.stack or self.stack[-1] != tag:
            raise InvalidWebsite("invalid_html")
        self.stack.pop()

    def handle_data(self, data):
        if self.in_style:
            _check_css(data)

    def handle_decl(self, decl):
        if decl.strip().lower().startswith("doctype html"):
            return


def _removed_before(pos: int, spans: list[tuple[int, int]]) -> int:
    return sum(end - start for start, end in spans if end <= pos)


def sanitize(html: str) -> str:
    if not isinstance(html, str) or not html.strip():
        raise InvalidWebsite("empty_html")
    if len(html.encode("utf-8")) > LIMIT:
        raise InvalidWebsite("html_too_large")
    parser = _Checker(html)
    try:
        parser.feed(html)
        if "<" in parser.rawdata:
            raise InvalidWebsite("unclosed_tag")
        parser.close()
        if parser.stack or parser.in_style:
            raise InvalidWebsite("unclosed_tag")
    except InvalidWebsite:
        raise
    except Exception as exc:
        raise InvalidWebsite("invalid_html") from exc
    spans = sorted(parser.csp_spans)
    stripped = html
    for start, end in reversed(spans):
        stripped = stripped[:start] + stripped[end:]
    if parser.head_insert is not None:
        pos = parser.head_insert - _removed_before(parser.head_insert, spans)
        result = stripped[:pos] + CSP_META + stripped[pos:]
    elif parser.html_insert is not None:
        pos = parser.html_insert - _removed_before(parser.html_insert, spans)
        result = stripped[:pos] + "<head>" + CSP_META + "</head>" + stripped[pos:]
    else:
        result = CSP_META + stripped
    if len(result.encode("utf-8")) > LIMIT:
        raise InvalidWebsite("html_too_large")
    return result


_TEMPLATE = """<!doctype html>
<html lang="__LANG__"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>__TITLE__</title><style>
:root{--bg:#f6f1e7;--card:#fffaf0;--ink:#2b2420;--accent:#c65d3b;--muted:#7c6a5a}
*{box-sizing:border-box}body{margin:0;font-family:system-ui,sans-serif;background:var(--bg);color:var(--ink)}
header{padding:32px 20px;border-bottom:4px solid var(--accent)}
main{max-width:900px;margin:0 auto;padding:20px}
nav{display:flex;gap:8px;flex-wrap:wrap;margin:16px 0}
button{cursor:pointer;border:1px solid var(--accent);background:var(--card);color:var(--ink);padding:8px 12px;border-radius:8px}
button[aria-selected="true"]{background:var(--accent);color:#fff}
section{display:none;background:var(--card);border-radius:12px;padding:18px;margin:12px 0}
section.active{display:block}h2{margin-top:0}
.progress{display:flex;gap:8px;align-items:center;margin:16px 0}
input{padding:8px;border-radius:8px;border:1px solid var(--muted);width:110px}
ul{line-height:1.7}.badge{display:inline-block;background:var(--accent);color:#fff;border-radius:99px;padding:2px 10px;margin-right:6px}
</style></head><body><header><span class="badge">互动指南</span><h1>__TITLE__</h1><p>__SUBTITLE__</p></header>
<main><nav id="tabs">__TABS__</nav><div id="panels">__PANELS__</div>
<div class="progress"><label>已掌握条目 <input id="done" type="number" min="0" value="0"></label>
<label>总条目 <input id="total" type="number" min="1" value="__TOTAL__"></label>
<button id="calc">计算完成度</button><strong id="result">0%</strong></div>
</main><script>
var tabs=document.querySelectorAll('#tabs button');
tabs.forEach(function(tab){tab.addEventListener('click',function(){
  tabs.forEach(function(t){t.setAttribute('aria-selected','false')});
  document.querySelectorAll('#panels section').forEach(function(s){s.classList.remove('active')});
  tab.setAttribute('aria-selected','true');
  var panel=document.getElementById(tab.dataset.target);if(panel)panel.classList.add('active');
});});
document.getElementById('calc').addEventListener('click',function(){
  var done=Number(document.getElementById('done').value)||0;
  var total=Math.max(1,Number(document.getElementById('total').value)||1);
  document.getElementById('result').textContent=Math.min(100,Math.round(done/total*100))+'%';
});
</script></body></html>"""


def local_html(title: str, subtitle: str, sections, language: str) -> str:
    from html import escape
    tabs, panels = [], []
    for i, (name, text) in enumerate(sections):
        target = f"p{i}"
        tabs.append(f'<button data-target="{target}" aria-selected="{"true" if i == 0 else "false"}">'
                    f'{escape(name)}</button>')
        panels.append(f'<section id="{target}" class="{"active" if i == 0 else ""}"><h2>{escape(name)}</h2>'
                      f'<p>{escape(text)}</p></section>')
    return (_TEMPLATE.replace("__LANG__", language).replace("__TITLE__", escape(title))
            .replace("__SUBTITLE__", escape(subtitle)).replace("__TABS__", "".join(tabs))
            .replace("__PANELS__", "".join(panels)).replace("__TOTAL__", str(max(1, len(sections)))))
