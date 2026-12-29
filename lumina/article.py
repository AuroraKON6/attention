"""Fetch static HTML through one DNS decision per hop, then extract text offline."""

import asyncio
import hashlib
import ipaddress
import re
import socket
import ssl
import unicodedata
import warnings
import zlib
from urllib.parse import quote, urljoin

import h11
from fastapi import HTTPException
from lxml import html, etree
from markdown_it import MarkdownIt

from .adapters import _public_ip, validate_public_url, AdapterError, UrlRejected

# Trafilatura probes an unused optional SOCKS downloader on import.
with warnings.catch_warnings():
    warnings.filterwarnings("ignore", "SOCKS support in urllib3", module="urllib3.contrib.socks")
    from trafilatura import bare_extraction
    from trafilatura.utils import detect_encoding

_LIMIT = 5 * 1024**2


def block(index, kind, text, **meta):
    digest = hashlib.sha256(text.encode()).hexdigest()
    return dict(block_id=f"{index + 1}-{digest}", kind=kind, text=text, **meta)


def markdown(text):
    """CommonMark block structure with literal inline Markdown and stable UTF-16 selection targets."""
    blocks, stack = [], []
    parser = MarkdownIt("commonmark", {"html": False})
    for token in parser.parse(text.removeprefix("\ufeff")):
        if token.nesting == 1:
            stack.append(token)
            continue
        if token.nesting == -1:
            stack.pop()
            continue
        body = token.content.removesuffix("\n")
        if not body.strip():
            continue
        kind, meta = "paragraph", {}
        if token.type in ("fence", "code_block"):
            kind = "code"
            if token.info.strip():
                meta["language"] = token.info.split()[0][:40]
        elif any(parent.tag == "blockquote" for parent in stack):
            kind = "quote"
        elif items := [parent for parent in stack if parent.tag == "li"]:
            kind = "list"
            meta["level"] = len(items)
            if items[-1].info:
                meta["number"] = int(items[-1].info)
        elif stack and stack[-1].type == "heading_open":
            kind = "heading"
            meta["level"] = int(stack[-1].tag[1])
        blocks.append(block(len(blocks), kind, body, **meta))
    return blocks


def _clean(url):
    if not url or re.search(r"[\x00-\x20\x7f-\x9f\\]", url):
        raise UrlRejected("invalid_url")
    return url


async def _open(host, port):
    loop = asyncio.get_running_loop()
    answers = await loop.getaddrinfo(host, port, type=socket.SOCK_STREAM, proto=socket.IPPROTO_TCP)
    if not answers or any(not _public_ip(ipaddress.ip_address(a[4][0])) for a in answers):
        raise UrlRejected("private_ip")
    family, _, _, _, endpoint = answers[0]
    sock = socket.socket(family, socket.SOCK_STREAM)
    sock.setblocking(False)
    try:
        async with asyncio.timeout(3):
            await loop.sock_connect(sock, endpoint)
            if ipaddress.ip_address(sock.getpeername()[0]) != ipaddress.ip_address(endpoint[0]):
                raise UrlRejected("peer_mismatch")
            tls = dict(ssl=ssl.create_default_context(), server_hostname=host) if port == 443 else {}
            return await asyncio.open_connection(sock=sock, **tls)
    except BaseException:
        sock.close()
        raise


async def _response(reader, writer, host, target):
    codec = h11.Connection(h11.CLIENT)
    headers = [(b"Host", host.encode()), (b"Accept", b"text/html"), (b"Accept-Encoding", b"gzip, deflate")]
    writer.write(codec.send(h11.Request(method="GET", target=target, headers=headers)))
    writer.write(codec.send(h11.EndOfMessage()))
    await writer.drain()
    body, decoder = bytearray(), None
    while True:
        event = codec.next_event()
        if event is h11.NEED_DATA:
            codec.receive_data(await reader.read(65536))
        elif isinstance(event, h11.Response):
            fields = dict(event.headers)
            if event.status_code in (301, 302, 303, 307, 308):
                return _clean(fields.get(b"location", b"").decode("latin1")), None
            if event.status_code != 200:
                raise AdapterError("article_http_error")
            if fields.get(b"content-type", b"").split(b";")[0].strip().lower() != b"text/html":
                raise HTTPException(415, "html_required")
            encoding = fields.get(b"content-encoding", b"identity").lower()
            if encoding in (b"gzip", b"deflate"):
                decoder = zlib.decompressobj(31 if encoding == b"gzip" else 15)
            elif encoding != b"identity":
                raise HTTPException(415, "unsupported_encoding")
        elif isinstance(event, h11.Data):
            body.extend(decoder.decompress(event.data, _LIMIT + 1 - len(body)) if decoder else event.data)
            if len(body) > _LIMIT:
                raise HTTPException(413, "article_too_large")
            if decoder and decoder.unused_data:
                raise AdapterError("invalid_compression")
        elif isinstance(event, h11.EndOfMessage):
            if decoder and not decoder.eof:
                raise AdapterError("invalid_compression")
            return None, bytes(body)
        elif isinstance(event, h11.ConnectionClosed):
            raise AdapterError("article_disconnected")


async def fetch(url):
    try:
        async with asyncio.timeout(10):
            for hop in range(4):
                parts, host = validate_public_url(_clean(url))
                port = 443 if parts.scheme == "https" else 80
                if (parts.port not in (None, port) or parts.netloc.endswith(":") or
                        ("[" in parts.netloc and not re.fullmatch(r"\[[^]]+](?::[0-9]+)?", parts.netloc))):
                    raise UrlRejected("invalid_port")
                target = quote((parts.path or "/") + ("?" + parts.query if parts.query else ""), safe="/:?=%&+,;@!$'()*")
                reader, writer = await _open(host, port)
                try:
                    location, body = await _response(reader, writer, f"[{host}]" if ":" in host else host, target)
                finally:
                    writer.close()
                if location is None:
                    return parts._replace(fragment="").geturl(), body
                url = urljoin(url, location)
    except (OSError, h11.ProtocolError, zlib.error) as exc:
        raise AdapterError("article_failed") from exc
    raise UrlRejected("too_many_redirects")


def extract(data):
    try:
        # No automatic decompression, external parser resources or fallback network calls.
        encoding = next(iter(detect_encoding(data)), "utf-8")
        tree = html.fromstring(data.decode(encoding, "replace"), parser=html.HTMLParser(no_network=True))
        title = tree.findtext(".//title")
        for tag in tree.xpath("//nav|//aside|//form|//script|//style|//footer|//header/nav|//ins|"
                              "//*[@role='advertisement' or @class='ad' or @class='ads' or @id='ad']"):
            tag.drop_tree()
        # Multi-section documents can contain a nested "content" ID that would win over the whole text.
        body = tree.find("body")
        if body is not None and not body.xpath(".//main|.//article") and len(body.findall(".//section")) > 1:
            body.tag = "article"
            body.set("id", "main-content")
        # Keep genuinely repeated consecutive paragraphs distinct through Trafilatura's adjacent dedup.
        previous = None
        for paragraph in tree.iter("p"):
            current = paragraph.text_content()
            if current and current == previous:
                paragraph.text = "\u2063" + (paragraph.text or "")
                current = None
            previous = current
        doc = bare_extraction(tree, output_format="xml", include_formatting=True, include_comments=False,
                              include_images=False, fast=True)
    except (etree.Error, ValueError, LookupError):
        doc = None
    blocks = []
    for block in doc.body if doc else ():
        for item in block if block.tag == "list" else [block]:
            kind = {"head": "heading", "item": "list", "code": "code"}.get(item.tag, "paragraph")
            if item.get("rend") == "pre" or item.find("code") is not None:
                kind = "code"
            text = unicodedata.normalize("NFC", "".join(item.itertext()).strip().removeprefix("\u2063"))
            if text:
                digest = hashlib.sha256(text.encode()).hexdigest()
                blocks.append(dict(block_id=f"{len(blocks) + 1}-{digest}", kind=kind, text=text))
    plain = "\n".join(b["text"] for b in blocks)
    wall = r"登录后|登录(以)?继续|请先登录|启用\s*JavaScript|(?:sign in|log in|subscribe) to (?:continue|read)|enable javascript"
    if all(b["kind"] == "heading" for b in blocks) or (len(plain) < 500 and re.search(wall, plain, re.I)):
        raise HTTPException(422, "no_article_paste_text")
    return title, blocks
