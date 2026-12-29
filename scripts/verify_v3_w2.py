"""Wave 2 real JWT HTTP/WS proof. Use --postgres for an additional disposable PG and --public for RFC Editor."""

import argparse
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing, contextmanager
from datetime import UTC, datetime, timedelta
import hashlib
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import io
import json
import os
from pathlib import Path
import runpy
import secrets
import subprocess
import sys
import tempfile
from threading import Thread
import time

import httpx
from PIL import Image
from pypdf import PdfWriter
from pypdf.generic import DecodedStreamObject, DictionaryObject, NameObject
from websockets.sync.client import connect

ROOT = Path(__file__).resolve().parents[1]
BILI = "https://www.bilibili.com/video/BV16x411V7Qg?p=2"
YT = "https://www.youtube.com/watch?v=aqz-KE-bpKQ"
VTT = "WEBVTT\n\n00:00.000 --> 00:01.237\nWave optics\n\n00:01.241 --> 00:03.905\nRefraction"
RECT = [[0.1, 0.15, 0.72, 0.06]]


def pdf_fixture(count=100, encrypted=False, blank=False):
    """Real selectable text. WinAnsi '~' maps to a rocket surrogate pair in the PDF ToUnicode CMap."""
    writer, pages, buffer = PdfWriter(), [], io.BytesIO()
    cmap = DecodedStreamObject()
    cmap.set_data(b"""/CIDInit /ProcSet findresource begin
12 dict begin begincmap
/CIDSystemInfo << /Registry (Adobe) /Ordering (UCS) /Supplement 0 >> def
/CMapName /Test-UCS def /CMapType 2 def
1 begincodespacerange <00> <FF> endcodespacerange
1 beginbfrange
<20> <7D> <0020>
endbfrange
1 beginbfchar
<7E> <D83DDE80>
endbfchar
endcmap CMapName currentdict /CMap defineresource pop end end""")
    font = DictionaryObject({NameObject(k): NameObject(v) for k, v in
                             [("/Type", "/Font"), ("/Subtype", "/Type1"), ("/BaseFont", "/Helvetica")]})
    font[NameObject("/ToUnicode")] = writer._add_object(cmap)
    fonts = DictionaryObject({NameObject("/F1"): writer._add_object(font)})
    for i in range(1, count + 1):
        page = writer.add_blank_page(width=612, height=792)
        if i == 3:
            page.rotate(90)
        raw = "" if blank or i == 2 else f"Wave ~ optics prism refraction {i}"
        if raw:
            page[NameObject("/Resources")] = DictionaryObject({NameObject("/Font"): fonts})
            text = DecodedStreamObject()
            text.set_data(f"BT /F1 16 Tf 60 660 Td ({raw}) Tj ET".encode())
            page[NameObject("/Contents")] = writer._add_object(text)
        pages.append(dict(page=i, text=raw.replace("~", "🚀")))
    if encrypted:
        writer.encrypt("private")
    writer.write(buffer)
    return buffer.getvalue(), pages


def picture(fmt="PNG", color="orange", size=(80, 40)):
    data = io.BytesIO()
    exif = Image.Exif()
    exif[0x010E] = "private-camera-info"
    Image.new("RGB", size, color).save(data, format=fmt, exif=exif)
    return data.getvalue()


def pdf_parts(binary, pages):
    return dict(data={"kind": "pdf", "pages": json.dumps(pages, ensure_ascii=False), "title": "Optics"},
                files={"file": ("../../file.pdf", binary, "application/pdf")})


def image_parts(data, image, mime="image/png"):
    return dict(data={"meta": json.dumps(data)}, files={"image": ("crop", image, mime)})


class Model(BaseHTTPRequestHandler):
    """Controlled external boundary. Only record fixture traffic in memory."""

    def log_message(self, *args):
        pass

    def do_POST(self):
        request = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        self.server.calls.append(request)
        content = request["messages"][-1]["content"]
        if "force_failure" in str(content):
            return self.send_error(502)
        if "interrupt_me" in str(content):
            self.send_response(200)
            self.send_header("Content-Type", "text/event-stream")
            self.end_headers()
            self.wfile.write(b'data: {"choices":[{"delta":{"content":"first"}}]}\n\n')
            time.sleep(.5)
            return
        answer = "Which condition changes in the new example?" if request["stream"] else json.dumps(
            dict(quality=.75, rating=3, feedback="Explain why.", missed=[]))
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.end_headers()
        self.wfile.write(json.dumps({"choices": [{"message": {"content": answer}}]}).encode())


@contextmanager
def live(folder, database, backend, model=None):
    from e2e_support import free_port
    port, secret = free_port(), secrets.token_hex(32)
    env = {k: v for k, v in os.environ.items() if not k.startswith(("LUMINA_", "OPENAI_", "LIVEKIT_", "PG"))}
    env.update(LUMINA_DATABASE_URL=str(database), LUMINA_LIBRARY_DIR=str(folder / "private"), LUMINA_JWT_SECRET=secret)
    if backend == "postgres":
        env["PGPASSWORD"] = os.environ["PGPASSWORD"]
    if model:
        env.update(OPENAI_BASE_URL=f"http://127.0.0.1:{model.server_port}/v1", OPENAI_API_KEY="fixture",
                   OPENAI_MODEL="text", OPENAI_VISION_MODEL="vision", NO_PROXY="127.0.0.1", no_proxy="127.0.0.1")
    cmd = [sys.executable, "-m", "uvicorn", "lumina.app:app", "--host", "127.0.0.1", "--port", str(port)]
    with httpx.Client(base_url=f"http://127.0.0.1:{port}", trust_env=False, timeout=20) as client:
        proc = subprocess.Popen(cmd, cwd=ROOT, env=env, stdout=subprocess.PIPE, stderr=subprocess.STDOUT)
        try:
            for _ in range(150):
                assert proc.poll() is None, "uvicorn startup failed"
                try:
                    health = client.get("/health").raise_for_status().json()
                    break
                except httpx.TransportError:
                    time.sleep(.1)
            else:
                raise TimeoutError("uvicorn")
            assert health["auth_mode"] == "jwt" and health["schema_tables"] == 8 and health["db_backend"] == backend
            print(datetime.now(UTC).isoformat(), backend, "PID", proc.pid, "port", port, "controlled model", bool(model))
            yield client, secret
        finally:
            proc.terminate()
            out = proc.communicate(timeout=10)[0].decode()
            assert "Traceback" not in out and secret not in out and "?token=" not in out, out[-1200:]


def exercise(client, secret, model, public):
    from e2e_support import ws_send
    from verify_saas_auth import issue
    from lumina import db

    def headers(user):
        return {"Authorization": "Bearer " + issue(secret, user), "X-User-Id": "B" if user == "A" else "A"}

    def request(method, path, code=200, who="A", **kwargs):
        response = client.request(method, "/v3/" + path, headers={**headers(who), **kwargs.pop("headers", {})}, **kwargs)
        assert response.status_code == code, (path, code, response.status_code, response.content[:150])
        assert response.headers["cache-control"] == "private, no-store"
        return response.json() if "json" in response.headers["content-type"] else response.content

    def post(path, data, code=201):
        return request("POST", path, code, json=data)

    assert client.get("/v3/sources").status_code == 401
    binary, pages = pdf_fixture()
    source = request("POST", "sources", 201, **pdf_parts(binary, pages))
    sid, digest = source["source_id"], source["snapshot_hash"]
    assert source["unit_count"] == 100 and digest == hashlib.sha256(binary).hexdigest()
    path = f"sources/{sid}/"
    units = request("GET", path + "units?limit=100")["items"]
    assert [u["body"] for u in units] == [p["text"] for p in pages]
    assert request("GET", path + "file") == binary
    assert request("GET", path + "file", 206, headers={"Range": "bytes=200-301"}) == binary[200:302]
    request("GET", path + "file", 416, headers={"Range": "bytes=6-2"})
    request("GET", path + "file", 404, "B")
    for args in (pdf_fixture(1, encrypted=True), pdf_fixture(1, blank=True), (binary[:400], pages)):
        request("POST", "sources", 422, **pdf_parts(*args))
    first, last = units[0]["node_id"], units[-1]["node_id"]
    position = dict(base_rev=0, node_id=last, locator=units[-1]["locator"])
    assert request("PATCH", path + "resume", json=position)["reader_rev"] == 1
    assert request("PATCH", path + "resume", 409, json=position)["rev"] == 1
    point = dict(source_id=sid, node_id=first)
    anchor = dict(v=1, snapshot_hash=digest, type="pdf", page=1, rects=RECT, **{"from": 5, "to": 7})
    inline = dict(point, anchor=anchor, quote="🚀")
    post("annotations", dict(inline, client_id="stale", anchor=dict(anchor, snapshot_hash="bad")), 409)
    ann = post("annotations", dict(inline, client_id="quote"))
    crop = dict(point, anchor={k: v for k, v in anchor.items() if k not in ("from", "to")}, quote="", client_id="crop")
    parts = image_parts(crop, picture())
    saved = request("POST", "annotations", 201, **parts)
    assert request("POST", "annotations", **parts) == saved
    assert b"private-camera-info" not in request("GET", saved["image_url"][4:])
    request("GET", saved["image_url"][4:], 404, "B")
    doc = post("documents", dict(kind="note", title="Reading", markdown=ann["markdown"] + "\n" + saved["markdown"]))
    assert ann["id"] in request("GET", "documents/" + doc["id"])["markdown"]
    assert request("GET", "annotations/" + ann["id"]) == ann
    print("PDF 100 incl blank + rotation, 200/206/416/422/404, CAS, UTF-16, stale 409, crop, document OK")
    for url in (BILI, YT):
        video = post("sources", dict(kind="video", url=url, text=VTT))
        vid = video["source_id"]
        info = request("GET", f"sources/{vid}")
        assert info["part"] == (2 if url == BILI else None)
        cues = request("GET", f"sources/{vid}/timeline")["items"]
        assert [(c["start_ms"], c["end_ms"]) for c in cues] == [(0, 1237), (1241, 3905)]
        cue = cues[1]
        addr = dict(type="video", v=1, snapshot_hash=video["snapshot_hash"], start_ms=1241, end_ms=3905,
                    cue_index=1, clock="cue")
        selected = dict(source_id=vid, node_id=cue["node_id"], quote=cue["text"], anchor=addr)
        post("annotations", dict(selected, client_id=info["provider"]))
    print("Bilibili P2 + YouTube private cues, 0/1241 ms OK")
    if public:
        web = post("sources", dict(kind="article", url="https://www.rfc-editor.org/rfc/rfc9110.html"))
        assert "9110" in web["title"] and web["unit_count"] > 1000
        blocks = request("GET", f"sources/{web['source_id']}/units")["items"]
        block = next(b for b in blocks if len(b["body"]) > 40)
        text = block["body"][:20]
        selection = dict(source_id=web["source_id"], node_id=block["node_id"], quote=text, client_id="web",
                         anchor=dict(block["locator"], v=1, snapshot_hash=web["snapshot_hash"],
                                     **{"from": 0, "to": len(text.encode("utf-16-le")) // 2}))
        mark = post("annotations", selection)
        assert request("GET", "annotations/" + mark["id"])["quote"] == text
        print("HTTPS RFC Editor", web["title"], web["unit_count"], "blocks, selection OK")

    def socket(user):
        return connect(f"ws://127.0.0.1:{client.base_url.port}/ws/tutor/ws", additional_headers=headers(user), proxy=None)

    seq = [0]

    def read(ws, turn, first_only=False):
        replies = []
        while True:
            msg = json.loads(ws.recv(timeout=5))
            assert msg["turn_id"] == turn
            if msg["type"] in ("tutor_reply", "interrupted"):
                replies.append(msg["payload"])
                if first_only or replies[-1]["final"]:
                    return replies

    def send(ws, turn, payload, event="study_ask", first_only=False):
        ws_send(ws, "ws", turn, event, payload, seq)
        return read(ws, turn, first_only)

    query = dict(text="Why?", input="text")
    with socket("A") as ws:
        frames = send(ws, "text", dict(query, **inline))
        assert frames[0]["context"]["node_id"] == first and frames[-1]["source"] == "model"
        assert "🚀" in model.calls[-1]["messages"][1]["content"] and "prism" not in str(model.calls[-1])
        send(ws, "vision", dict(query, annotation_id=saved["id"]))
        assert model.calls[-1]["model"] == "vision"
        assert model.calls[-1]["messages"][1]["content"][1]["image_url"]["url"].startswith("data:image/png;base64,")
        frames = send(ws, "voice", dict(query, **selected, input="voice", seconds=3))
        assert frames[0]["context"]["locator"]["start_ms"] == 1241 and model.calls[-1]["model"] == "text"
        assert "image_url" not in str(model.calls[-1])
        assert send(ws, "end", point, "section_end")[-1]["source"] == "model"
        assert send(ws, "bad", dict(query, **inline, text="force_failure"))[-1]["error"] == "upstream_failed"
        send(ws, "slow", dict(query, **inline, text="interrupt_me"), first_only=True)
        ws_send(ws, "ws", "next", "study_ask", dict(query, **inline), seq)
        interrupt = read(ws, "slow")[-1]
        assert interrupt["latency_ms"] <= 150
        assert read(ws, "next")[-1]["source"] == "model"
    total = len(model.calls)
    with socket("B") as ws:
        assert send(ws, "foreign", dict(query, annotation_id=ann["id"]))[-1]["error"] == "invalid_context"
        assert len(model.calls) == total
    recall = post("recalls", dict(node_id=first, input="text", answer="Wave optics involves refraction."))
    assert recall["rating"] == 3 and recall["grader"] == "model"
    next_at = db.parse(recall["next_review_at"])
    rated = client.get("/nodes/" + first, headers=headers("A")).json()
    assert next_at - db.parse(rated["last_review_at"]) == timedelta(days=2)
    assert post("reviews/enroll", dict(node_id=first), 200)["next_review_at"] == recall["next_review_at"]
    assert client.get("/me", headers=headers("A")).json()["voice_used_sec"] == 3
    print("WS text/image/voice/section/upstream/tenant OK, interruption", interrupt["latency_ms"], "ms, Good +2 days")
    assert request("GET", "entitlements")["ai_used"] == len(model.calls) == 8
    assert request("GET", "entitlements", who="B")["ai_used"] == 0
    with socket("A") as ws:
        send(ws, "ninth", dict(query, **inline))

    def preview(_):
        return client.post(f"/nodes/{first}/diff", headers=headers("A"), json={"selection": "Wave"}).status_code

    with ThreadPoolExecutor(2) as pool:
        assert sorted(pool.map(preview, range(2))) == [200, 429]
    with socket("A") as ws:
        denied = send(ws, "denied", dict(query, **inline, input="voice", seconds=3))[-1]
        assert denied["error"] == "ai_quota"
    assert request("GET", "entitlements")["ai_used"] == len(model.calls) == 10
    assert client.get("/me", headers=headers("A")).json()["voice_used_sec"] == 3
    print("10 actual model requests including failure and L3 race, denied voice turn billed zero")
    return sid, saved


def verify(folder, database, backend, public):
    from lumina import db, usage
    with ThreadingHTTPServer(("127.0.0.1", 0), Model) as model:
        model.calls = []
        Thread(target=model.serve_forever, daemon=True).start()
        try:
            with live(folder, database, backend, model) as (client, secret):
                sid, saved = exercise(client, secret, model, public)
        finally:
            model.shutdown()
    from verify_saas_auth import issue
    with live(folder, database, backend) as (client, secret):
        client.headers["Authorization"] = "Bearer " + issue(secret, "A")
        assert client.get("/v3/sources/" + sid).json()["reader_rev"] == 1
        assert client.get(saved["image_url"]).status_code == 200
    with closing(db.connect(database)) as conn:
        for user in conn.execute("SELECT id,storage_bytes FROM users"):
            assert usage.recount(conn, user["id"]) == user["storage_bytes"]
        assert len(conn.execute("SELECT * FROM review_logs").fetchall()) == 1
    print(backend, "restart, private image, resume, usage and one FSRS log OK")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--postgres", action="store_true")
    parser.add_argument("--public", action="store_true")
    args = parser.parse_args()
    if not __debug__:
        raise RuntimeError("assertions required")
    sys.path.insert(0, str(ROOT))
    with tempfile.TemporaryDirectory(prefix="w2-") as tmp:
        folder = Path(tmp)
        verify(folder, folder / "db.sqlite", "sqlite", args.public)
        if args.postgres:
            with runpy.run_path(str(ROOT / "verify"))["postgres"]() as env:
                os.environ["PGPASSWORD"] = env["PGPASSWORD"]
                verify(folder, env["LUMINA_E2E_PG_URL"], "postgres", False)
    print("PASS Wave 2")


if __name__ == "__main__":
    main()
