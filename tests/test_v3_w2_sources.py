"""Real PDF bytes, private snapshots and a pinned socket driven through controlled DNS and HTTP."""

import asyncio
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
import gzip
import hashlib
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import io
import json
import socket
import ssl
from threading import Thread
import zlib

from fastapi import HTTPException
from pypdf import PdfReader
import pytest

from conftest import A, B
from lumina import adapters, article, db, storage, usage
from scripts.verify_v3_w2 import BILI, VTT, YT, pdf_fixture, pdf_parts

URL = "http://news.example/science/start"
PUBLIC = "93.184.216.34"
HTML = """<html><head><title>Science</title></head><body><nav>skip navigation</nav>
<article><h1>Wave optics</h1><div class="ad">Advertisement</div><script>steal()</script>
<p>Optical systems refract light at different angles.</p>
<p>A sample of carefully selected geometry can better explain this.</p>
<form>please register</form><p>Optical systems refract light at different angles.</p>
<ul><li>Example one</li><li>Example two</li></ul><pre>print(123)</pre></article></body></html>""".encode()


@pytest.fixture(autouse=True)
def volume(tmp_path, monkeypatch):
    path = tmp_path / "library"
    monkeypatch.setenv("LUMINA_LIBRARY_DIR", str(path))
    return path


def upload(client, *args):
    return client.post("/v3/sources", headers=A, **pdf_parts(*args))


def test_private_markdown_order_and_review_isolation(client):
    text = ("# 教材\r\n\r\n请先读以下文件。这里没有概念标题。\n\n## 热学\n\n"
            "- 相同\n- 相同\n\n> 保留引用\n\n~~~py\n# 代码注释\n  print(1)\n~~~\n\n### 热量")
    data = dict(kind="article", text=text)
    result = client.post("/v3/sources", headers=A, json=data).raise_for_status().json()
    assert result["title"] == "教材" and result["url"] is None and result["origin"] == "provided"
    sid = result["source_id"]
    path = f"/v3/sources/{sid}/units"
    items = client.get(path, headers=A).json()["items"]
    assert [i["kind"] for i in items] == ["heading", "paragraph", "heading", "list", "list", "quote", "code", "heading"]
    assert [i["level"] for i in items if i["kind"] == "heading"] == [1, 2, 3]
    assert items[-2]["body"] == "# 代码注释\n  print(1)"
    assert items[3]["body"] == items[4]["body"] == "相同" and items[3]["locator"] != items[4]["locator"]
    assert client.get(path, headers=B).status_code == 404
    assert not client.get("/reviews/due", headers=A).json()["items"]
    assert not client.get("/v3/graph?kind=concept", headers=A).json()["nodes"]
    with closing(db.connect()) as conn:
        row = conn.execute("SELECT * FROM sources WHERE id=?", (sid,)).fetchone()
        assert row["owner_id"] == "A" and row["url_hash"] is None
        assert all(not r["review_enabled"] and "请先读" not in r["concept_key"] for r in
                   conn.execute("SELECT * FROM nodes WHERE source_id=?", (sid,)))
        assert usage.recount(conn, "A") == conn.execute("SELECT storage_bytes FROM users WHERE id='A'").fetchone()[0]


@pytest.mark.parametrize("fields", [{}, dict(text=" "), dict(text="a\0b"), dict(text="a", url=URL)])
def test_invalid_private_article(client, fields):
    assert client.post("/v3/sources", headers=A, json=dict(kind="article", **fields)).status_code == 422


def test_malformed_pdf_pages_json_returns_invalid_pages(client, volume):
    parts = pdf_parts(*pdf_fixture(1))
    parts["data"]["pages"] = '[{"page":1,"text":'
    result = client.post("/v3/sources", headers=A, **parts)
    assert result.status_code == 422
    assert result.json() == {"detail": "invalid_pages"}
    assert not list(volume.rglob("*.pdf"))
    assert not client.get("/v3/sources", headers=A).json()["items"]


def test_pdf_100_pages_range_and_resume(client, volume):
    binary, pages = pdf_fixture()
    reader = PdfReader(io.BytesIO(binary))
    assert len(reader.pages) == 100 and reader.pages[2].rotation == 90
    assert [p.extract_text() for p in reader.pages] == [p["text"] for p in pages]
    result = upload(client, binary, pages)
    assert result.status_code == 201, result.text
    obj = result.json()
    sid, digest = obj["source_id"], hashlib.sha256(binary).hexdigest()
    assert obj["snapshot_hash"] == digest and obj["unit_count"] == 100
    assert obj["capabilities"] == dict(text_layer=True, timeline=False, seek=False, attach_image=True)
    path = f"/v3/sources/{sid}/"
    first = client.get(path + "units", headers=A).json()
    last = client.get(path + "units", params={"cursor": first["next_cursor"]}, headers=A).json()
    assert len(first["items"]) == 50 and last["next_cursor"] is None
    assert first["items"][1]["body"] == "" and last["items"][-1]["body"] == pages[-1]["text"]
    unit = last["items"][-1]
    nid = unit["node_id"]
    assert client.get(path + f"units?around={nid}&limit=2", headers=A).json()["items"][-1] == unit
    assert client.get(path + "units?around=missing", headers=A).status_code == 404
    client.patch("/nodes/" + nid, headers=A, json={"body": "edited"}).raise_for_status()
    assert client.get(path + f"units?around={nid}&limit=1", headers=A).json()["items"] == [unit]
    assert client.get("/reviews/due", headers=A).json()["items"] == []
    assert client.post("/reviews/voice", headers=A).json()["script"] == []
    assert client.get(path + "timeline", headers=A).status_code == 422
    for suffix in ("file", "units", "timeline"):
        assert client.get(path + suffix, headers=B).status_code == 404
    response = client.get(path + "file", headers=A)
    assert response.content == binary and response.headers["accept-ranges"] == "bytes"
    assert response.headers["etag"] == f'"{digest}"' and "content-range" not in response.headers
    assert response.headers["cache-control"] == "private, no-store"
    size = len(binary)
    for requested, start, end in [("0-0", 0, 1), ("34-45", 34, 46), ("150-", 150, size),
                                  ("-17", size - 17, size), ("0-9999999", 0, size)]:
        r = client.get(path + "file", headers=dict(A, Range="bytes=" + requested))
        assert r.status_code == 206 and r.content == binary[start:end]
        assert r.headers["content-range"] == f"bytes {start}-{end - 1}/{size}"
        assert int(r.headers["content-length"]) == end - start
    for invalid in ("bytes=-", "bytes=4-2", f"bytes={size}-", "bytes=-0", "bytes=3-4,6-8", "abc", "bytes= 0-1"):
        r = client.get(path + "file", headers=dict(A, Range=invalid))
        assert r.status_code == 416 and r.headers["Content-Range"] == f"bytes */{size}"
    with closing(db.connect()) as conn:
        row = conn.execute("SELECT * FROM sources WHERE id=?", (sid,)).fetchone()
        assert row["owner_id"] == "A" and row["url_hash"] is None
        key = row["blob_key"]
        assert key.startswith(hashlib.sha256(b"A").hexdigest() + "/") and key.endswith(digest + ".pdf")
        assert (volume / key).read_bytes() == binary and row["blob_bytes"] == size
        assert usage.recount(conn, "A") == conn.execute("SELECT storage_bytes FROM users WHERE id='A'").fetchone()[0]
        conn.execute("UPDATE nodes SET reader_json=? WHERE source_id=? AND ordinal=0", ('{"through":3}', sid))
    data = dict(base_rev=0, node_id=nid, locator=unit["locator"])
    for locator in (dict(type="pdf", page=99), dict(type="pdf", page=100, extra=0)):
        assert client.patch(path + "resume", headers=A, json=dict(data, locator=locator)).status_code == 422
    assert client.patch(path + "resume", headers=B, json=data).status_code == 404
    with ThreadPoolExecutor(2) as pool:
        responses = list(pool.map(lambda _: client.patch(path + "resume", headers=A, json=data), range(2)))
    ok, stale = sorted(responses, key=lambda r: r.status_code)
    assert ok.status_code == 200 and stale.status_code == 409
    assert ok.json()["reader_rev"] == stale.json()["rev"] == 1
    assert client.get(path[:-1], headers=A).json()["resume"] == ok.json()["resume"]
    with closing(db.connect()) as conn:
        rows = conn.execute("SELECT * FROM nodes WHERE reader_rev>0").fetchall()
        assert len(rows) == 1 and rows[0]["ordinal"] == 0 and json.loads(rows[0]["reader_json"])["through"] == 3


@pytest.mark.parametrize("variant,code", [
    ("scan", 422), ("broken", 422), ("encrypted", 422), ("mime", 415), ("magic", 415), ("wrong_count", 422),
    ("bad_order", 422), ("non_integer", 422), ("too_many", 413), ("index_size", 413), ("unknown", 422)])
def test_rejected_pdf(client, volume, variant, code):
    binary, pages = pdf_fixture(1001 if variant == "too_many" else 3, variant == "encrypted", variant == "scan")
    if variant == "broken":
        binary = binary[:90]
    if variant == "magic":
        binary = b"not-a-pdf"
    if variant == "wrong_count":
        pages.pop()
    if variant == "bad_order":
        pages.reverse()
    if variant == "non_integer":
        pages[0]["page"] = True
    if variant == "index_size":
        pages[0]["text"] = "a" * (8 * 1024**2)
    parts = pdf_parts(binary, pages)
    if variant == "mime":
        parts["files"]["file"] = ("fake.pdf", binary, "image/png")
    if variant == "unknown":
        parts["data"]["user_id"] = "B"
    result = client.post("/v3/sources", headers=A, **parts)
    assert result.status_code == code and not list(volume.rglob("*.pdf"))
    assert not client.get("/v3/sources", headers=A).json()["items"]


@pytest.mark.parametrize("total", [False, True])
def test_limits_count_actual_chunks_without_content_length(total):
    from starlette.requests import Request

    async def run():
        chunks = iter([b"--x\r\nContent-Disposition: form-data; name=\"file\"; filename=\"f\"\r\n\r\n",
                       *([b"x" * 1024**2] * 61)])

        async def receive():
            return dict(type="http.request", body=next(chunks), more_body=True)

        req = Request(dict(type="http", method="POST", path="/", headers=[
            (b"content-type", b"multipart/form-data; boundary=x")]), receive)
        with pytest.raises(HTTPException) as err:
            async with storage._upload(req, "file", 100 if total else 50):
                pytest.fail("oversize accepted")
        assert err.value.status_code == 413
        assert err.value.detail == ("request_too_large" if total else "part_too_large")
    asyncio.run(run())


def test_exclusive_storage_and_failure_cleanup(client, volume, monkeypatch):
    binary, pages = pdf_fixture(1)
    upload(client, binary, pages).raise_for_status()
    key = str(next(volume.rglob("*.pdf")).relative_to(volume))
    with pytest.raises(FileExistsError):
        storage.put(key, io.BytesIO(b"replace"))
    assert b"".join(storage.read(key, (2, 18))) == binary[2:18]
    with pytest.raises(HTTPException):
        storage.delete("../file.pdf")

    def fail(*args):
        raise OSError("artificial failure")

    with monkeypatch.context() as patch:
        patch.setattr(usage, "adjust", fail)
        with pytest.raises(OSError):
            upload(client, binary, pages)
    monkeypatch.setattr(storage.shutil, "copyfileobj", fail)
    assert upload(client, binary, pages).status_code == 502
    assert [volume / key] == list(volume.rglob("*.pdf"))
    assert b"".join(storage.read(key)) == binary
    assert len(client.get("/v3/sources", headers=A).json()["items"]) == 1


@pytest.fixture
def network(monkeypatch):
    """Run h11 over a real local socket, mapping only the already-approved address to loopback."""
    class Server(BaseHTTPRequestHandler):
        def log_message(self, *args):
            pass

        def do_GET(self):
            requests.append((self.path, self.headers))
            code, headers, data = responses.pop(0)
            self.send_response(code)
            for k, v in headers.items():
                self.send_header(k, v)
            self.end_headers()
            self.wfile.write(data)

    requests, responses, dns, calls, tls = [], [], [], [], []
    server = ThreadingHTTPServer(("127.0.0.1", 0), Server)
    server_thread = Thread(target=server.serve_forever, kwargs=dict(poll_interval=.01))
    server_thread.start()
    original_peer = socket.socket.getpeername
    original_open = asyncio.open_connection
    state = dict(peer=PUBLIC, requests=requests, responses=responses, dns=dns, connects=calls, tls=tls)

    def connect(sock, endpoint):
        calls.append(endpoint)
        assert endpoint in ((PUBLIC, 80), (PUBLIC, 443))
        return real_connect(sock, server.server_address)

    def peer(sock):
        addr = original_peer(sock)
        if addr == server.server_address:
            return state["peer"], addr[1]
        return addr

    async def resolve(loop, host, port, **kwargs):
        assert host in ("news.example", "next.example")
        return [(socket.AF_INET6 if ":" in ip else socket.AF_INET, socket.SOCK_STREAM, 6, "", (ip, port))
                for ip in dns.pop(0)]

    async def open_stream(*, sock, **kwargs):
        if kwargs:
            tls.append(kwargs)
        return await original_open(sock=sock)

    real_connect = socket.socket.connect
    monkeypatch.setattr(asyncio.BaseEventLoop, "getaddrinfo", resolve)
    monkeypatch.setattr(socket.socket, "connect", connect)
    monkeypatch.setattr(asyncio, "open_connection", open_stream)
    monkeypatch.setattr(socket.socket, "getpeername", peer)
    monkeypatch.setenv("HTTP_PROXY", "http://127.0.0.1:1")
    try:
        yield state
    finally:
        server.shutdown()
        server.server_close()
        server_thread.join()


@pytest.mark.parametrize("url", ["http://localhost", "file:///tmp", "https://user@news.example", "http://127.1",
                                  "http://0x7f000001", "http://169.254.169.254", "https://[::ffff:127.0.0.1]",
                                  "https://news.example:80", "http://news.example:443", "http://news.example\\@evil",
                                  "https://news.\nexample", "http://192.168.1.1", "http://[::1]"])
def test_url_rejects_before_dns(network, url):
    with pytest.raises(adapters.UrlRejected):
        asyncio.run(article.fetch(url))
    assert network["connects"] == []


@pytest.mark.parametrize("answers", [[], [PUBLIC, "127.0.0.1"], ["10.0.0.1"], ["::ffff:192.168.1.1", PUBLIC],
                                      ["169.254.169.254"], ["::1"], ["fe80::abcd"], ["fd00::1"], ["100.100.100.200"]])
def test_dns_rejects_any_non_public_answer(network, answers):
    network["dns"].append(answers)
    with pytest.raises(adapters.UrlRejected):
        asyncio.run(article.fetch(URL))
    assert network["connects"] == []


def test_dns_pin_and_no_cookie_auth_or_proxy(network):
    network["dns"].extend([[PUBLIC], ["127.0.0.1"]])
    network["responses"].append((200, {"Content-Type": "text/html; charset=UTF-8"}, HTML))
    url = URL.replace("http:", "https:")
    assert asyncio.run(article.fetch(url)) == (url, HTML)
    assert network["dns"] == [["127.0.0.1"]] and network["connects"] == [(PUBLIC, 443)]
    target, headers = network["requests"][0]
    assert target == "/science/start" and headers["Host"] == "news.example"
    assert not {"cookie", "authorization", "proxy-authorization"} & {k.lower() for k in headers}
    tls, = network["tls"]
    assert tls["server_hostname"] == "news.example" and tls["ssl"].check_hostname
    assert tls["ssl"].verify_mode == ssl.CERT_REQUIRED


def test_peer_disagrees_no_request(network):
    network["dns"].append([PUBLIC])
    network["peer"] = "10.0.0.5"
    with pytest.raises(adapters.UrlRejected, match="peer_mismatch"):
        asyncio.run(article.fetch(URL))
    assert not network["requests"]


@pytest.mark.parametrize("location", ["http://169.254.169.254", "//next.example/", "/same", "http://news.example:88"])
def test_redirect_rechecks_every_hop(network, location):
    network["dns"].extend([[PUBLIC], ["127.0.0.1"]])
    network["responses"].append((302, {"Location": location}, b""))
    with pytest.raises(adapters.UrlRejected):
        asyncio.run(article.fetch(URL))
    assert len(network["connects"]) == len(network["requests"]) == 1


def test_redirect_max_three(network):
    network["dns"].extend([[PUBLIC]] * 5)
    network["responses"].extend([(302, {"Location": "../again"}, b"")] * 4)
    with pytest.raises(adapters.UrlRejected, match="too_many_redirects"):
        asyncio.run(article.fetch(URL))
    assert len(network["connects"]) == 4


@pytest.mark.parametrize("encoding", ["gzip", "deflate", "identity", "mime"])
def test_response_caps_and_type(network, encoding):
    network["dns"].append([PUBLIC])
    raw = b"a" * (5 * 1024**2 + 1)
    if encoding == "mime":
        fields, data = {"Content-Type": "text/htmlx"}, b""
    else:
        fields = {"Content-Type": "text/html", "Content-Encoding": encoding}
        data = {"gzip": gzip.compress, "deflate": zlib.compress, "identity": bytes}[encoding](raw)
    network["responses"].append((200, fields, data))
    with pytest.raises(HTTPException) as err:
        asyncio.run(article.fetch(URL))
    assert err.value.status_code == (415 if encoding == "mime" else 413)


def test_relative_redirect_and_article_snapshot(network, client, monkeypatch):
    network["dns"].extend([[PUBLIC], [PUBLIC]])
    network["responses"].extend([(302, {"Location": "../article", "Set-Cookie": "test=private"}, b""),
        (200, {"Content-Type": "text/html", "Content-Encoding": "gzip"}, gzip.compress(HTML))])
    result = asyncio.run(article.fetch(URL))
    assert result == ("http://news.example/article", HTML) and not network["requests"][1][1]["Cookie"]

    async def fetched(url):
        return result

    monkeypatch.setattr(article, "fetch", fetched)
    payload = dict(kind="article", url=URL)
    first, second = [client.post("/v3/sources", headers=A, json=payload).raise_for_status().json() for _ in range(2)]
    assert first["source_id"] != second["source_id"] and first["snapshot_hash"] == second["snapshot_hash"]
    assert first["url"] == result[0] and first["title"] == "Science"
    path = "/v3/sources/" + first["source_id"]
    assert client.get(path, headers=B).status_code == 404
    units = client.get(path + "/units", headers=A).json()["items"]
    assert [u["kind"] for u in units] == ["heading", "paragraph", "paragraph", "paragraph", "list", "list", "code"]
    assert units[1]["body"] == units[3]["body"] and units[1]["locator"] != units[3]["locator"]
    assert not any(t in str(units) for t in ("navigation", "Advertisement", "steal()", "register"))
    assert not client.get("/reviews/due", headers=A).json()["items"]
    assert client.post("/v3/sources", headers=A, json=dict(payload, text="x")).status_code == 422
    with pytest.raises(HTTPException):
        article.extract(b"<html><form>login</form><script>load()</script></html>")


@pytest.mark.parametrize("text,first,last", [
    (VTT, 0, 1237), ("1\n00:00:07,007 --> 00:00:09,111\nWave", 7007, 9111),
    (json.dumps(dict(body=[dict(content="Wave", **{"from": 1.001, "to": 3.777})])), 1001, 3777),
    (json.dumps(dict(events=[dict(tStartMs=9001, dDurationMs=512, segs=[dict(utf8="Wave")])])), 9001, 9513),
    ("00:00 Wave\n01:02 Optics", 0, 62000)])
def test_private_video_formats_and_cache(client, text, first, last):
    body = dict(kind="video", url=BILI)
    link = client.post("/v3/sources", headers=A, json=body).json()
    assert not link["compiled"] and link["unit_count"] == 0
    src = client.post("/v3/sources", headers=A, json=dict(body, text=text)).raise_for_status().json()
    sid = src["source_id"]
    assert src["compiled"] and sid != link["source_id"] and src["url"] == BILI
    assert client.post("/v3/sources", headers=B, json=body).status_code == 200
    assert client.get(f"/v3/sources/{sid}/timeline", headers=B).status_code == 404
    assert client.get(f"/v3/sources/{link['source_id']}/timeline", headers=B).json()["hint"] == "补交字幕"
    data = client.get(f"/v3/sources/{sid}/timeline?q=wave", headers=A).json()["items"]
    assert len(data) == 1 and data[0]["start_ms"] == first and data[0]["end_ms"] == last
    assert data[0]["cue_index"] == 0
    if text == VTT:
        assert src["unit_count"] == 1
        assert client.get(f"/v3/sources/{sid}/timeline?q=refraction", headers=A).json()["items"][0]["cue_index"] == 1
    with closing(db.connect()) as conn:
        row = conn.execute("SELECT * FROM sources WHERE id=?", (sid,)).fetchone()
        assert row["url_hash"] is None and row["owner_id"] == "A"
        assert json.loads(row["atoms_json"])[0]["cues"][0]["start_ms"] == first


def test_legacy_seconds_and_original_text(client):
    body = dict(kind="course", url=YT, text="[3-6] Light\n[8-11] Momentum")
    src = client.post("/sources", headers=A, json=body).json()
    sid = src["source_id"]
    with closing(db.connect()) as conn:
        atoms = json.loads(conn.execute("SELECT atoms_json FROM sources WHERE id=?", (sid,)).fetchone()[0])
        for atom in atoms:
            del atom["locator"], atom["cues"]
        conn.execute("UPDATE sources SET atoms_json=? WHERE id=?", (json.dumps(atoms), sid))
    path = f"/v3/sources/{sid}/timeline"
    data = client.get(path, headers=A, params=dict(limit=1)).json()
    assert data["items"] == [dict(node_id=src["nodes"][0]["node_id"], text="Light", cue_index=0,
                                  start_ms=3000, end_ms=6000, precision="second")]
    second = client.get(path, headers=A, params=dict(cursor=data["next_cursor"])).json()
    assert second["items"][0]["start_ms"] == 8000 and second["next_cursor"] is None


def test_long_adjacent_repeats_and_nested_sections():
    repeated = "Optics and refraction in prisms. " * 4
    raw = (f"<html><body><section><p>{repeated}</p><p>{repeated}</p></section>"
           "<section id='content'><p>Another section on polarization of light beams.</p></section></body></html>")
    _, blocks = article.extract(raw.encode())
    assert len(blocks) == 3 and "polarization" in blocks[2]["text"]
    first, second = blocks[:2]
    assert first["text"] == second["text"] == repeated.strip()
    assert first["block_id"] != second["block_id"]
    assert first["block_id"].split("-")[1] == second["block_id"].split("-")[1]


@pytest.mark.parametrize("wall", ["Please sign in to continue reading the rest of the article.",
                                  "Please enable JavaScript to view this page.", "登录后继续阅读更多内容。"])
def test_login_or_js_only_page(wall):
    with pytest.raises(HTTPException) as error:
        article.extract(f"<html><p>{wall}</p></html>".encode())
    assert error.value.status_code == 422 and error.value.detail == "no_article_paste_text"


@pytest.mark.parametrize("phase", ["dns", "connect"])
def test_timeout_includes_resolution_and_connect(network, monkeypatch, phase):
    network["dns"].append([PUBLIC])
    timeout = asyncio.timeout
    limits = []

    def shortened(seconds):
        limits.append(seconds)
        return timeout(seconds / 100)

    async def stall(*args, **kwargs):
        await asyncio.sleep(.5)

    monkeypatch.setattr(asyncio, "timeout", shortened)
    if phase == "dns":
        monkeypatch.setattr(asyncio.BaseEventLoop, "getaddrinfo", stall)
    else:
        monkeypatch.setattr(asyncio.SelectorEventLoop, "sock_connect", stall)
    with pytest.raises(adapters.AdapterError) as error:
        asyncio.run(article.fetch(URL))
    assert isinstance(error.value.__cause__, TimeoutError)
    assert limits == ([10] if phase == "dns" else [10, 3])
    assert not network["requests"]


def test_incomplete_multipart_closes_spool(client, volume):
    data = b'--x\r\nContent-Disposition: form-data; name="file"; filename="oops"\r\n\r\n' + b"x" * (2 * 1024**2)
    result = client.post("/v3/sources", content=data, headers={**A, "Content-Type": "multipart/form-data; boundary=x"})
    assert result.status_code == 422 and not volume.exists()


@pytest.mark.parametrize("data", [dict(kind="video", url=YT, text=""), dict(kind="video", url=YT, text="untimed"),
                                  dict(kind="video", url="https://youtube.com.invalid/watch?v=aqz-KE-bpKQ"),
                                  dict(kind="video", url=YT, user_id="B"), dict(kind="pdf", pages=[])])
def test_invalid_source_never_creates_link(client, data):
    assert client.post("/v3/sources", headers=A, json=data).status_code == 422
    assert not client.get("/v3/sources", headers=A).json()["items"]
