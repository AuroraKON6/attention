"""Studio acceptance with disposable SQLite/PG storage and a real loopback provider."""
import asyncio
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from io import BytesIO
import json
import os
from pathlib import Path
import secrets
import subprocess
import sys
from threading import Barrier, Lock, Thread
import time
from types import SimpleNamespace
import wave

from fastapi.testclient import TestClient
from PIL import Image
import pytest

from conftest import A, B, PausedSSE, upstream
from lumina import bailian_ai, db, entitlements, study_context, usage
from lumina.app import create_app
from lumina.tokens import sign_hs256
from test_v3_bailian_ai import note
from test_v3_w2_study_ws import ask, send
from test_v3_w3_entitlements import get

ROOT = "/v3/studio"
ART, CHAT, SOURCES = ROOT + "/artifacts", ROOT + "/chat", ROOT + "/sources"
CAP = "/v3/ai/capabilities"
KINDS = "audio slides mindmap report flashcards quiz infographic video comic".split()
QUESTION = dict(role="user", content="请解释折射率")
HISTORY = [dict(role="user", content="光速？"), dict(role="assistant", content="介质会影响光速。")]
TEXT = "光从空气进入水中会改变方向。折射率是光速之比。入射角与折射角满足折射定律。"

@pytest.fixture
def client(tmp_path, monkeypatch, clock):
    for key in ("BAILIAN_TTS_VOICE", "BAILIAN_IMAGE_MODEL", "BAILIAN_ASR_MODEL"):
        monkeypatch.delenv(key, raising=False)
    for name in ("NO_PROXY", "no_proxy"):
        monkeypatch.setenv(name, "127.0.0.1")
    monkeypatch.setenv("LUMINA_DB", str(tmp_path / "studio.sqlite"))
    monkeypatch.setenv("LUMINA_LIBRARY_DIR", str(tmp_path / "library"))
    if url := os.getenv("LUMINA_STUDIO_TEST_PG"):
        assert url.startswith("postgresql://postgres@127.0.0.1:")
        schema = "studio_" + secrets.token_hex(8)
        with closing(db.connect(url)) as conn:
            conn.execute("CREATE SCHEMA " + schema)
        monkeypatch.setenv("LUMINA_DATABASE_URL", url + "?options=-csearch_path%3D" + schema)
    try:
        with TestClient(create_app()) as test:
            yield test
    finally:
        if url:
            with closing(db.connect(url)) as conn:
                conn.execute("DROP SCHEMA " + schema + " CASCADE")

@pytest.fixture
def refs(client):
    doc = note(client, "光学", TEXT)
    sid = client.post("/v3/sources", headers=A, json=dict(
        kind="article", title="棱镜", text="不同频率的光折射率不同，形成色散。")).raise_for_status().json()["source_id"]
    return ["doc:" + doc, "src:" + sid]

def _wave(frames, rate=24000):
    output = BytesIO()
    with wave.open(output, "wb") as stream:
        stream.setparams((1, 2, rate, 0, "NONE", ""))
        stream.writeframes(bytes(frames * 2))
    return output.getvalue()

def _spoken(text, mode, idx=1):
    rate = 16000 if mode == "rate" and idx > 1 else 24000
    raw = _wave(0 if mode == "empty" else 12000 + len(text), rate)
    if mode == "short":
        return raw[:-2]
    data = bytearray(raw)
    if mode == "huge":
        data[4:8] = data[40:44] = (0x10000000).to_bytes(4, "little")
        return bytes(data)
    data[4:8], data[40:44] = (0x7FFFFFBF).to_bytes(4, "little"), (0x7FFFFF9B).to_bytes(4, "little")
    return bytes(data[:-1] if mode == "half" else data)

@pytest.fixture
def cloud(monkeypatch):
    state = SimpleNamespace(key="sk-sp-" + secrets.token_urlsafe(22), chats=[], speech=[], images=[],
                            downloads=[], answer="光速之比。[1]", pieces=None, fail_image=0, fail_tts=False,
                            wav_mode="stream", gate=None, wavs={}, lock=Lock())
    buf = BytesIO()
    Image.new("RGB", (8, 8), "orange").save(buf, "PNG")

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *args):
            pass

        def send(self, body, mime="application/json", status=200):
            if not isinstance(body, bytes):
                body = json.dumps(body).encode()
            self.send_response(status)
            self.send_header("Content-Type", mime)
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def do_POST(self):
            req = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
            if self.headers.get("Authorization") != "Bearer " + state.key:
                return self.send({}, status=401)
            if self.path.endswith("/chat/completions"):
                state.chats.append(req)
                if req["stream"]:
                    lines = [json.dumps(dict(choices=[dict(delta=dict(content=p))]))
                             for p in state.pieces or [state.answer]]
                    return self.send("".join("data: " + line + "\n\n" for line in lines + ["[DONE]"]).encode(),
                                     "text/event-stream")
                return self.send(dict(choices=[dict(message=dict(content=state.answer))]))
            if self.path == bailian_ai._SPEECH_SYNTH:
                if state.gate:
                    state.gate.wait(5)
                with state.lock:
                    state.speech.append(req)
                    idx = len(state.speech)
                    state.wavs[idx] = _spoken(req["input"]["text"], state.wav_mode, idx)
                if state.fail_tts:
                    return self.send(dict(error=state.key), status=503)
                return self.send(dict(output=dict(audio=dict(url=state.origin + "/speech/" + str(idx)))))
            if self.path == bailian_ai._NATIVE:
                if state.gate:
                    state.gate.wait(5)
                with state.lock:
                    state.images.append(req)
                text = req["input"]["messages"][0]["content"][0]["text"]
                if state.fail_image and text.endswith("#" + str(state.fail_image - 1)):
                    return self.send({}, status=504)
                message = dict(content=[dict(image=state.origin + "/image")])
                return self.send(dict(output=dict(choices=[dict(message=message)])))
            self.send({}, status=404)

        def do_GET(self):
            state.downloads.append((self.path, bool(self.headers.get("Authorization"))))
            if self.path.startswith("/speech/"):
                return self.send(state.wavs[int(self.path.rsplit("/", 1)[-1])], "audio/wav")
            self.send(buf.getvalue(), "image/png")

    with ThreadingHTTPServer(("127.0.0.1", 0), Handler) as server:
        state.origin = f"http://127.0.0.1:{server.server_port}"
        monkeypatch.setenv("DASHSCOPE_API_KEY", state.key)
        monkeypatch.setenv("DASHSCOPE_BASE_URL", state.origin + "/compatible-mode/v1")
        thread = Thread(target=server.serve_forever, args=(.01,))
        thread.start()
        try:
            yield state
        finally:
            server.shutdown()
            thread.join()

def chat(client, refs, headers=A, **fields):
    data = dict(source_refs=refs, messages=HISTORY + [QUESTION], stream=False)
    return client.post(CHAT, headers=headers, json={**data, **fields})

def create(client, refs, kind, **fields):
    return client.post(ART, headers=A, json=dict(source_refs=refs, studio_kind=kind, **fields))

def events(response):
    assert response.headers["content-type"].startswith("text/event-stream")
    return [(e.removeprefix("event: "), json.loads(d.removeprefix("data: ")))
            for e, d in (block.splitlines() for block in response.text.strip().split("\n\n"))]

def test_settings_and_note_context(client, cloud, monkeypatch):
    caps = client.get(CAP, headers=A).json()
    assert caps["image_enabled"] and caps["image_model"] == "qwen-image-3.0-pro"
    assert caps["asr_enabled"] and caps["note_context_limit"] == 60000 and caps["studio_context_limit"] == 100000
    monkeypatch.setenv("BAILIAN_IMAGE_MODEL", "custom-image")
    monkeypatch.setenv("BAILIAN_ASR_MODEL", "custom-asr")
    assert bailian_ai.settings().asr_model == "custom-asr"
    assert client.get(CAP, headers=A).json()["image_model"] == "custom-image"
    monkeypatch.setenv("BAILIAN_IMAGE_MODEL", cloud.key)
    assert cloud.key not in client.get(CAP, headers=A).text
    excerpt = "光" * 59999 + "速"
    doc = note(client, body=excerpt + "界外")
    data = dict(input="text", text="解释", doc_id=doc, history=HISTORY)
    with client.websocket_connect("/ws/tutor/test", headers=A) as ws:
        assert ask(ws, data)[-1]["source"] == "model"
        send(ws, dict(data, selection="z" * 327680), "oversized")
        full = [dict(QUESTION, content="问" * 4000)] * 10
        assert ask(ws, dict(data, selection=excerpt, history=full), "full")[-1]["source"] == "model"
        assert ask(ws, dict(data, selection=excerpt + "界"), "over")[-1]["error"] == "invalid_context"
        for i, bad in enumerate([HISTORY * 6, [dict(QUESTION, role="system")], [dict(QUESTION, admin=True)],
                                 [dict(QUESTION, content="x" * 4001)], [dict(QUESTION, content=" ")]]):
            assert ask(ws, dict(data, history=bad), str(i))[-1]["error"] == "invalid_context"
    messages = cloud.chats[0]["messages"]
    assert messages[1:-1] == HISTORY
    assert len(cloud.chats) == 2 and cloud.chats[-1]["messages"][1:-1] == full
    assert json.loads(messages[-1]["content"].splitlines()[1])["excerpt"] == excerpt
    assert study_context.NoteQuestion.model_validate(dict(data, selection=excerpt)).selection == excerpt
    with pytest.raises(ValueError):
        study_context.NoteQuestion.model_validate(dict(data, selection=excerpt + "界"))

def test_sources_local_chat_and_strict_validation(client, refs):
    items = client.get(SOURCES, headers=A).json()["items"]
    assert {s["ref"] for s in items} == set(refs)
    assert {s["kind"] for s in items} == {"note", "article"}
    assert all(s["chars"] and (s["updated_at"] is None) == (s["kind"] == "article") for s in items)
    assert client.get(SOURCES, headers=B).json()["items"] == []
    reply = chat(client, refs).raise_for_status().json()
    assert reply["sources_used"] == 2 and reply["context_chars"] == sum(s["chars"] for s in items)
    assert reply["mode"] == "local" and "折射率" in reply["reply"]
    assert [c["ref"] for c in reply["citations"]] == refs
    assert [c["index"] for c in reply["citations"]] == [1, 2]
    frames = events(chat(client, refs, stream=True))
    assert frames[0] == ("meta", {k: reply[k] for k in ("citations", "context_chars", "sources_used")})
    assert "".join(d["text"] for e, d in frames if e == "delta") == reply["reply"]
    assert frames[-1] == ("done", dict(mode="local", reply=reply["reply"]))
    for ref in refs:
        assert chat(client, [ref], B).status_code == 404
        assert client.post(ART, headers=B, json=dict(studio_kind="quiz", source_refs=[ref])).status_code == 404
    assert chat(client, refs + ["src:missing"]).status_code == 404
    for invalid in ([], ["file:x"], refs * 26):
        assert chat(client, invalid).status_code == create(client, invalid, "quiz").status_code == 422
    for invalid in ([], HISTORY, [QUESTION] * 21, [dict(QUESTION, extra=1)], [dict(QUESTION, content=" ")],
                    [dict(QUESTION, content="x" * 4001)], [dict(QUESTION, role="system"), QUESTION]):
        assert chat(client, refs, messages=invalid).status_code == 422
    for invalid in (dict(stream=1), dict(foo="bar"), dict(preset="no")):
        assert chat(client, refs, **invalid).status_code == 422
    for invalid in (dict(foo="bar"), dict(options={"x": True}), dict(options=dict(report_style="other")),
                    dict(options=dict(use_image_model=1)), dict(title=""), dict(instruction="x" * 501)):
        assert create(client, refs, "audio", **invalid).status_code == 422
    assert get(client)["ai_used"] == 0

def test_jwt_owner_overrides_forged_user(client, refs, monkeypatch):
    secret = secrets.token_urlsafe(36)
    monkeypatch.setenv("LUMINA_JWT_SECRET", secret)
    token = sign_hs256(dict(sub="B", exp=time.time() + 60), secret)
    forged = {**A, "Authorization": "Bearer " + token}
    aid = create(client, refs, "quiz").raise_for_status().json()["id"]
    with TestClient(create_app()) as secure:
        assert secure.get(ART, headers=A).status_code == 401
        assert secure.get(ART, headers=forged).json() == {"items": []}
        assert chat(secure, refs, forged).status_code == 404
        assert secure.delete(ART + "/" + aid, headers=forged).status_code == 404
        assert secure.post(ART + "/" + aid + "/enroll-fsrs", headers=forged).status_code == 404
    assert client.get(ART + "/" + aid, headers=A).status_code == 200

def test_model_conversions_retain_content_and_do_not_rebill(client, refs, cloud):
    for kind in KINDS:
        cloud.answer = json.dumps(model_content(kind))
        data = create(client, refs, kind).raise_for_status().json()
        url = ART + "/" + data["id"]
        doc = client.post(url + "/save-note", headers=A).raise_for_status().json()["doc_id"]
        body = client.get("/v3/documents/" + doc, headers=A).json()["markdown"]
        assert TEXT in body and body.startswith("# ")
        if kind in ("quiz", "flashcards"):
            result = client.post(url + "/enroll-fsrs", headers=A, json={"indices": [2]}).raise_for_status().json()
            assert result["enrolled"] == 1
            unit, = client.get("/v3/sources/" + result["source_id"] + "/units", headers=A).json()["items"]
            assert TEXT in unit["body"] and "2" in unit["concept_key"]  # V14-13: body keeps answer + explanation
    assert len(cloud.chats) == get(client)["ai_used"] == 9
    audit(6)

def test_stream_disconnect_cancels_paused_provider(client, refs, monkeypatch):
    paused = PausedSSE("有")
    upstream(monkeypatch, paused)
    body = json.dumps(dict(source_refs=refs, messages=[QUESTION])).encode()
    frames = []

    async def run():
        scope = dict(type="http", asgi=dict(version="3.0", spec_version="2.4"), method="POST",
                     path=CHAT, query_string=b"", headers=[(b"content-type", b"application/json"), (b"x-user-id", b"A")])
        first = True

        async def receive():
            nonlocal first
            if first:
                first = False
                return dict(type="http.request", body=body)
            assert await asyncio.to_thread(paused.waiting.wait, 2)
            return dict(type="http.disconnect")

        async def send(message):
            frames.append(message.get("body", b""))

        await asyncio.wait_for(client.app(scope, receive, send), 2.5)
        assert paused.closed.is_set()

    asyncio.run(run())
    assert b"event: meta" in b"".join(frames) and b"event: done" not in b"".join(frames)

def model_content(kind):
    media = dict(summary=TEXT, has_audio=False, audio_url=None)
    return {
        "audio": dict(**media, duration_est_sec=6, dialogue=[
            dict(speaker="甲", text="折射率是什么？"), dict(speaker="乙", text=TEXT * 20)]),
        "slides": dict(subtitle=TEXT, slides=[dict(title=str(i), bullets=[TEXT], visual_note="波形",
                                                 speaker_note="观察折射") for i in range(5)]),
        "mindmap": dict(root=dict(id="r", label="光", note=TEXT, children=[
            dict(id="s", label="折射", note=TEXT, children=[])])),
        "report": dict(style="guide", markdown="## 折射\n\n" + TEXT),
        "flashcards": dict(cards=[dict(front=f"折射 {i}", back=TEXT, tag="光") for i in range(6)]),
        "quiz": dict(questions=[dict(id=str(i), type="judge", question=TEXT + str(i), options=["对", "错"],
                                     answer_index=0, explanation=TEXT, trap_tag="折射") for i in range(5)]),
        "infographic": dict(headline="折射", subtitle=TEXT, theme="indigo", stats=[dict(label="介质", value="2")],
                            sections=[dict(title="角", icon="λ", points=[TEXT])], takeaway=TEXT),
        "video": dict(**media, scenes=[dict(index=i, title=str(i), visual_points=[TEXT], narration=TEXT,
                                          start_sec=i, end_sec=i+1, accent="forest") for i in range(5)]),
        "comic": dict(title="折射", characters=["小光"], panels=[
            dict(index=i, caption="水面", scene_desc=TEXT + "#" + str(i), dialogue=[dict(speaker="小光", line=TEXT)],
                 image_url=None, asset_id=None) for i in range(4)]),
    }[kind]

def audit(count):
    output = subprocess.check_output([sys.executable, "scripts/reconcile_library_blobs.py",
                                      "--library", os.environ["LUMINA_LIBRARY_DIR"]])
    report = json.loads(output)
    print("Studio reconcile", report["ok"], report["totals"], "storage_drift", report["storage_drift"])
    assert report["ok"] and report["storage_drift"] == [] and report["totals"]["delta_bytes"] == 0
    assert report["totals"]["files"] == count and all(u["delta_bytes"] == 0 for u in report["users"])

def assert_media(client, url, mime):
    result = client.get(url, headers=A).raise_for_status()
    assert result.headers["content-type"] == mime and result.headers["cache-control"] == "private, no-store"
    assert client.get(url, headers=B).status_code == 404
    for spec, expected in (("0-5", result.content[:6]), ("-4", result.content[-4:]), ("5-", result.content[5:])):
        part = client.get(url, headers={**A, "Range": "bytes=" + spec})
        assert part.status_code == 206 and part.content == expected
        assert part.headers["content-range"].endswith("/" + str(len(result.content)))
    assert client.get(url, headers={**A, "Range": "bytes=99999999-"}).status_code == 416
    return result.content

def test_all_cloud_roundtrips_and_reconcile(client, refs, cloud):
    initial = get(client)["storage_bytes"]
    urls, media = [], []
    for kind in KINDS:
        cloud.answer = json.dumps(model_content(kind))
        response = create(client, refs, kind, instruction="重视角度")
        assert response.status_code == 201 and cloud.key not in response.text
        data = response.json()
        assert data["mode"] == "model" and data["studio_kind"] == kind
        assert cloud.chats[-1]["response_format"] == {"type": "json_object"}
        prompt = cloud.chats[-1]["messages"][-1]["content"]
        assert "重视角度" in prompt and TEXT in prompt and "色散" in prompt
        url, content = ART + "/" + data["id"], data["content"]
        urls.append(url)
        assert client.get(url, headers=A).json() == data
        if kind in ("audio", "video"):
            assert content["has_audio"] and content["audio_url"] == url + "/media"
            media.append(content["audio_url"])
            wav = assert_media(client, media[-1], "audio/wav")
            texts = [d["text"] for d in content["dialogue"]] if kind == "audio" else [
                scene["narration"] for scene in content["scenes"]]
            frames = [12000 + len(text[i:i + 600]) for text in texts for i in range(0, len(text), 600)]
            with wave.open(BytesIO(wav)) as audio:
                assert audio.getnframes() == sum(frames) and int.from_bytes(wav[40:44], "little") == sum(frames) * 2
            assert int.from_bytes(wav[4:8], "little") == len(wav) - 8 < 0x10000000
            if kind == "video":
                assert len(frames) == 5
                for i, scene in enumerate(content["scenes"]):
                    assert scene["start_sec"] == pytest.approx(sum(frames[:i]) / 24000)
                    assert scene["end_sec"] == pytest.approx(sum(frames[:i+1]) / 24000)
            else:
                assert len(frames) >= 3 and all(len(x["input"]["text"]) <= 600 for x in cloud.speech)
        elif kind == "comic":
            for p in content["panels"]:
                assert p["asset_id"].startswith("stua_") and p["image_url"] == ROOT + "/assets/" + p["asset_id"]
                media.append(p["image_url"])
                image = assert_media(client, media[-1], "image/webp")
                with Image.open(BytesIO(image)) as picture:
                    assert picture.format == "WEBP"
            assert len(cloud.images) == 4
            assert all(r["model"] == "qwen-image-3.0-pro" and r["parameters"]["size"] == "1024*1024"
                       for r in cloud.images)
        else:
            assert content == model_content(kind)
    assert len(client.get(ART, headers=A).json()["items"]) == 9
    assert len(cloud.chats) == get(client)["ai_used"] == 9 and not any(auth for _, auth in cloud.downloads)
    with closing(db.connect()) as conn:
        rows = conn.execute("SELECT * FROM sources WHERE origin='studio'").fetchall()
        assert len(rows) == 13
        for row in rows:
            assert row["owner_id"] == "A" and row["url"] is row["url_hash"] is None
            atom, = json.loads(row["atoms_json"])
            assert atom["ordinal"] == -1
            if row["kind"] == "studio_asset":
                assert ART + "/" + json.loads(atom["body"])["parent_id"] in urls
    audit(6)
    for url in urls:
        assert client.delete(url, headers=A).status_code == 204
    assert all(client.get(url, headers=A).status_code == 404 for url in media)
    assert get(client)["storage_bytes"] == initial
    audit(0)


def test_media_failures_and_rollback(client, refs, cloud, monkeypatch):
    cloud.fail_tts, cloud.fail_image = True, 2
    for kind in ("audio", "video"):
        cloud.answer = json.dumps(model_content(kind))
        res = create(client, refs, kind).raise_for_status().json()["content"]
        assert not res["has_audio"] and res["audio_url"] is None and TEXT in str(res)
    cloud.answer = json.dumps(model_content("comic"))
    create(client, refs, "comic", options=dict(use_image_model=False)).raise_for_status()
    assert not cloud.images
    data = create(client, refs, "comic").raise_for_status().json()
    assert [bool(p["image_url"]) for p in data["content"]["panels"]] == [True, False, True, True]
    audit(3)
    before = get(client)["storage_bytes"]
    monkeypatch.setitem(entitlements.LIMITS, "free", (10, before + 1))
    assert create(client, refs, "comic").status_code == 429
    assert get(client)["storage_bytes"] == before
    assert len(list(Path(os.environ["LUMINA_LIBRARY_DIR"]).rglob("*.webp"))) == 3
    audit(3)


def _clip(kind, n):
    content = model_content(kind)
    key = {"flashcards": "cards", "slides": "slides", "quiz": "questions", "video": "scenes"}[kind]
    content[key] = content[key][:n]
    return content, key


def _prompt(cloud):
    return "\n".join(message["content"] for message in cloud.chats[-1]["messages"])


def test_media_hints_and_short_faithful_outputs(client, refs, cloud, monkeypatch):
    monkeypatch.setitem(entitlements.LIMITS, "free", (40, 100 * 1024**2))
    cloud.answer = json.dumps(dict(model_content("audio"), asset_id=None, image_url=None))
    assert create(client, refs, "audio").status_code == 502
    audio = _prompt(cloud)
    assert "asset_id" not in audio and "image_url" not in audio
    assert "媒体由服务器生成，has_audio 填 false，audio_url 填 null，不要输出未在 Schema 中定义的字段。" in audio
    cloud.answer = "{}"
    assert create(client, refs, "slides").status_code == 502
    slides = _prompt(cloud)
    assert all(token not in slides for token in ("asset_id", "image_url", "has_audio", "audio_url"))
    assert "严格遵守 JSON Schema，不要输出未定义的额外字段。" in slides and "5–12" in slides
    cloud.answer = json.dumps(dict(model_content("comic"), has_audio=False, audio_url=None))
    assert create(client, refs, "comic").status_code == 502
    comic = _prompt(cloud)
    assert "has_audio" not in comic and "audio_url" not in comic
    assert "图片由服务器生成，每格的 asset_id、image_url 填 null，不要输出未在 Schema 中定义的字段。" in comic
    made = []
    for kind, n in (("flashcards", 5), ("slides", 3), ("quiz", 3), ("video", 3)):
        content, key = _clip(kind, n)
        cloud.answer = json.dumps(content)
        data = create(client, refs, kind).raise_for_status().json()
        stored = client.get(ART + "/" + data["id"], headers=A).json()
        assert data["mode"] == "model" and stored == data and len(stored["content"][key]) == n
        made.append(data["id"])
        system = cloud.chats[-1]["messages"][0]["content"]
        if kind == "flashcards":
            assert "6–16" in system
        elif kind == "quiz":
            assert "5–10" in system
        elif kind == "video":
            assert "5–8" in system and "asset_id" not in system and "image_url" not in system
    for kind in ("flashcards", "quiz", "slides", "video"):
        content, _ = _clip(kind, 0)
        cloud.answer = json.dumps(content)
        assert create(client, refs, kind).status_code == 502
    assert {item["id"] for item in client.get(ART, headers=A).json()["items"]} == set(made)


def test_malformed_generation_rejected_before_media_or_storage(client, refs, cloud):
    quiz = model_content("quiz")
    quiz["questions"][0]["answer_index"] = 2
    tree = model_content("mindmap")
    tree["root"]["children"] *= 61
    deep = model_content("mindmap")
    for i in range(3):
        deep = dict(root=dict(label="光", id=str(i), note=TEXT, children=[deep["root"]]))
    for kind, content in [("quiz", quiz), ("mindmap", tree), ("mindmap", deep),
                          ("slides", dict(slides=[], subtitle="短")), ("report", dict(style="guide", markdown=cloud.key)),
                          ("video", dict(model_content("video"), foo=1))]:
        cloud.answer = json.dumps(content)
        res = create(client, refs, kind)
        assert res.status_code == 502 and cloud.key not in res.text
    assert not cloud.speech and not client.get(ART, headers=A).json()["items"]


def test_chat_budget_relevance_sse_secrets(client, refs, cloud):
    many = ["doc:" + note(client, name, name * 50000 + "折射率" + name + "焦点")
            for name in ("甲", "乙", "丙")] + refs
    result = chat(client, many, preset="plain").raise_for_status().json()
    assert result["mode"] == "model" and result["sources_used"] == 5
    assert 99000 <= result["context_chars"] <= 100000
    messages = cloud.chats[-1]["messages"]
    assert messages[1:-1] == HISTORY
    prompt = messages[-1]["content"]
    assert all(30000 < prompt.count(name) < 34000 and name + "焦点" in prompt for name in "甲乙丙")
    assert "[4] 光学" in prompt and "[5] 棱镜" in prompt and TEXT in prompt
    cloud.pieces = ["有依据", "。[2]"]
    frames = events(chat(client, refs, stream=True))
    assert frames[-1] == ("done", dict(mode="model", reply="有依据。[2]"))
    assert "".join(d["text"] for e, d in frames if e == "delta") == "有依据。[2]"
    cloud.answer, cloud.pieces = cloud.key, ["回答" + cloud.key[:4], cloud.key[4:]]
    failed = chat(client, refs)
    assert failed.status_code == 502 and cloud.key not in failed.text
    failure = events(chat(client, refs, stream=True))
    assert failure[-1][0] == "error" and cloud.key[:4] not in str(failure)


def test_last_unit(client, refs, cloud, monkeypatch):
    monkeypatch.setitem(entitlements.LIMITS, "free", (1, 1000000))
    barrier = Barrier(2)

    def compete(_):
        barrier.wait(5)
        return chat(client, refs).status_code

    with ThreadPoolExecutor(2) as workers:
        assert sorted(workers.map(compete, range(2))) == [200, 429]
    assert create(client, refs, "comic").status_code == 429
    assert get(client)["ai_used"] == len(cloud.chats) == 1 and not cloud.images


@pytest.mark.parametrize("kind", KINDS)
def test_local_lifecycle(client, refs, kind):
    initial = get(client)["storage_bytes"]
    res = create(client, refs, kind, title="光学 / 温习", options={"report_style": "traps"})
    assert res.status_code == 201, res.text
    data = res.json()
    assert data["mode"] == "local" and data["source_refs"] == refs and data["source_count"] == 2
    assert data["id"].startswith("stu_") and "折射" in str(data["content"])
    if kind == "report":
        assert data["content"]["style"] == "traps"
    url = ART + "/" + data["id"]
    assert client.get(url, headers=A).json() == data
    assert client.get(ART, headers=A).json()["items"] == [
        {k: v for k, v in data.items() if k not in ("source_refs", "content")}]
    assert client.get(ART, headers=B).json()["items"] == []
    assert len(client.get(SOURCES, headers=A).json()["items"]) == 2
    assert len(client.get("/v3/sources", headers=A).json()["items"]) == 1
    for method, suffix in [("get", ""), ("delete", ""), ("get", "/media"),
                           ("post", "/save-note"), ("post", "/enroll-fsrs")]:
        assert getattr(client, method)(url + suffix, headers=B).status_code == 404
    charged = get(client)["storage_bytes"] - initial
    assert charged > 0 and get(client)["ai_used"] == 0
    saved = client.post(url + "/save-note", headers=A)
    assert saved.status_code == 201 and saved.json()["already_saved"] is False
    replay = client.post(url + "/save-note", headers=A)
    assert replay.status_code == 200 and replay.json()["doc_id"] == saved.json()["doc_id"] and replay.json()["already_saved"]
    assert "折射" in (body := client.get("/v3/documents/" + saved.json()["doc_id"], headers=A).json()["markdown"]) and "asset_id" not in body
    enroll = url + "/enroll-fsrs"
    if kind in ("flashcards", "quiz"):
        for invalid in ([], [1, 1], [-1], [True], [99]):
            assert client.post(enroll, headers=A, json={"indices": invalid}).status_code == 422
        enrolled = client.post(enroll, headers=A, json={"indices": [1, 3]})
        assert enrolled.status_code == 201 and enrolled.json()["enrolled"] == 2
        assert len(client.get("/reviews/due", headers=A).json()["items"]) == 2
        assert client.post(enroll, headers=A).json()["enrolled"] >= 5
    else:
        assert client.post(enroll, headers=A).status_code == 422
    with closing(db.connect()) as conn: artifact_bytes = sum((row["blob_bytes"] or 0) + usage.size(json.loads(row["atoms_json"])[0]["body"]) for row in conn.execute("SELECT atoms_json,blob_bytes FROM sources WHERE owner_id='A' AND kind IN ('studio','studio_asset') AND origin='studio'"))
    before = get(client)["storage_bytes"]
    assert client.delete(url, headers=A).status_code == 204 and client.get(url, headers=A).status_code == 404
    assert get(client)["storage_bytes"] == before - artifact_bytes
    assert get(client)["ai_used"] == 0


def test_stream_headers_parallel_media(client, refs, cloud):
    stamped = _spoken("甲", "stream")
    assert int.from_bytes(stamped[4:8], "little") == 0x7FFFFFBF and int.from_bytes(stamped[40:44], "little") == 0x7FFFFF9B
    content = model_content("audio")
    content["dialogue"] = [dict(speaker="甲", text="甲乙丙"), dict(speaker="乙", text="丁戊己")]
    cloud.answer, cloud.gate = json.dumps(content), Barrier(2)
    data = create(client, refs, "audio").raise_for_status().json()["content"]
    raw = assert_media(client, data["audio_url"], "audio/wav")
    assert data["has_audio"] and data["duration_est_sec"] == 2 and int.from_bytes(raw[4:8], "little") == len(raw) - 8 < 0x10000000
    with wave.open(BytesIO(raw)) as audio:
        assert audio.getnframes() == 24006 and int.from_bytes(raw[40:44], "little") == audio.getnframes() * 2
    video = model_content("video")
    video["scenes"] = video["scenes"][:3]
    cloud.answer, cloud.gate = json.dumps(video), Barrier(3)
    made = create(client, refs, "video").raise_for_status().json()["content"]
    step, filmed = (12000 + len(TEXT)) / 24000, assert_media(client, made["audio_url"], "audio/wav")
    assert made["has_audio"] and [s["start_sec"] for s in made["scenes"]] == pytest.approx([0, step, step * 2])
    assert made["scenes"][-1]["end_sec"] == pytest.approx(step * 3) and int.from_bytes(filmed[4:8], "little") == len(filmed) - 8 < 0x10000000
    for mode in ("half", "empty", "short"):
        cloud.wav_mode, cloud.gate, cloud.answer = mode, None, json.dumps(model_content("audio"))
        assert not (body := create(client, refs, "audio").raise_for_status().json()["content"])["has_audio"] and body["audio_url"] is None
    cloud.wav_mode, cloud.gate, cloud.answer = "stream", Barrier(4), json.dumps(model_content("comic"))
    panels = create(client, refs, "comic").raise_for_status().json()["content"]["panels"]
    assert [p["index"] for p in panels] == [0, 1, 2, 3] and all(p["image_url"] for p in panels)
    cloud.fail_image, cloud.gate = 2, Barrier(4)
    failed = create(client, refs, "comic").raise_for_status().json()["content"]["panels"]
    assert [bool(p["image_url"]) for p in failed] == [True, False, True, True]
    audit(9)


def test_huge_header_truncation_rejected(client, refs, cloud):
    cloud.wav_mode, cloud.answer = "huge", json.dumps(model_content("audio"))
    body = create(client, refs, "audio").raise_for_status().json()["content"]
    assert not body["has_audio"] and body["audio_url"] is None and TEXT in str(body)


def test_inconsistent_wav_params_rejected(client, refs, cloud):
    cloud.wav_mode, cloud.answer = "rate", json.dumps(model_content("audio"))
    body = create(client, refs, "audio").raise_for_status().json()["content"]
    assert not body["has_audio"] and body["audio_url"] is None and TEXT in str(body)
