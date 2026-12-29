"""Studio v1.2 works/jobs API, options, state machine, quota and provider flows."""
import json
import os
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from io import BytesIO
from pathlib import Path
import secrets
from threading import Barrier, Event, Lock, Thread
from types import SimpleNamespace
import wave

from fastapi.testclient import TestClient
from PIL import Image
import pytest

from conftest import A, B
from lumina import bailian_ai, db, entitlements, relay
from lumina.app import create_app
from test_v3_studio import audit

JOBS = "/v3/studio/jobs"
WORKS = "/v3/studio/works"
ART = "/v3/studio/artifacts"
TEXT = "光从空气进入水中会改变方向。折射率是光速之比。入射角与折射角满足折射定律。"
KINDS = "audio slides video mindmap report flashcards quiz infographic website comic".split()


@pytest.fixture
def client(tmp_path, monkeypatch, clock):
    for key in ("BAILIAN_TTS_VOICE", "BAILIAN_IMAGE_MODEL", "BAILIAN_ASR_MODEL"):
        monkeypatch.delenv(key, raising=False)
    for name in ("NO_PROXY", "no_proxy"):
        monkeypatch.setenv(name, "127.0.0.1")
    monkeypatch.setenv("LUMINA_DB", str(tmp_path / "v12.sqlite"))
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


def note(client, title="光学", body=TEXT, headers=A):
    return client.post("/v3/documents", headers=headers, json=dict(
        kind="note", title=title, markdown=body)).raise_for_status().json()["id"]


def wave_bytes(frames, rate=24000):
    out = BytesIO()
    with wave.open(out, "wb") as stream:
        stream.setparams((1, 2, rate, 0, "NONE", ""))
        stream.writeframes(bytes(frames * 2))
    return out.getvalue()


@pytest.fixture
def cloud(monkeypatch):
    state = SimpleNamespace(key="sk-sp-" + secrets.token_urlsafe(22), chats=[], images=[], speech=[],
                            answers=[], fail_image=0, fail_tts=False, hold=None, entered=None,
                            wavs={}, lock=Lock())
    buf = BytesIO()
    Image.new("RGB", (64, 36), "orange").save(buf, "PNG")
    png = buf.getvalue()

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
            req = json.loads(self.rfile.read(int(self.headers.get("Content-Length") or 0)))
            if self.headers.get("Authorization") != "Bearer " + state.key:
                return self.send({}, status=401)
            if self.path.endswith("/chat/completions"):
                if state.hold is not None:
                    state.entered.set()
                    if not state.hold.wait(8):
                        return self.send({}, status=504)
                with state.lock:
                    state.chats.append(req)
                    answer = state.answers.pop(0) if state.answers else "{}"
                return self.send(dict(choices=[dict(message=dict(content=answer))]))
            if self.path == bailian_ai._SPEECH_SYNTH:
                with state.lock:
                    state.speech.append(req)
                    idx = len(state.speech)
                    state.wavs[idx] = wave_bytes(12000 + len(req["input"]["text"]))
                if state.fail_tts:
                    return self.send({}, status=503)
                return self.send(dict(output=dict(audio=dict(url=state.origin + "/speech/" + str(idx)))))
            if self.path == bailian_ai._NATIVE:
                with state.lock:
                    state.images.append(req)
                    count = len(state.images)
                if state.fail_image == count:
                    return self.send({}, status=504)
                message = dict(content=[dict(image=state.origin + "/image")])
                return self.send(dict(output=dict(choices=[dict(message=message)])))
            self.send({}, status=404)

        def do_GET(self):
            if self.path.startswith("/speech/"):
                return self.send(state.wavs[int(self.path.rsplit("/", 1)[-1])], "audio/wav")
            self.send(png, "image/png")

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


def job(client, ref, kind, mode="generate", headers=A, **options):
    body = dict(studio_kind=kind, mode=mode, doc_ids=[ref], options=options)
    return client.post(JOBS, headers=headers, json=body)


def work(client, wid, headers=A):
    return client.get(WORKS + "/" + wid, headers=headers).json()


def megapng(data):
    with Image.open(BytesIO(data)) as image:
        return image.format, image.size


def test_options_ten_kinds_draft_patch_and_me(client, cloud):
    doc = note(client)
    me = client.get("/me", headers=A).json()
    ent = client.get("/v3/entitlements", headers=A).json()
    for key in ("plan_until", "storage_bytes", "storage_limit_bytes", "ai_used", "ai_limit", "ai_day"):
        assert key in me and me[key] == ent[key]
    initial = me["storage_bytes"]
    ids = {}
    for kind in KINDS:
        res = client.post(JOBS, headers=A, json=dict(studio_kind=kind, mode="draft", doc_ids=[doc]))
        assert res.status_code == 201, res.text
        data = res.json()
        assert data["schema_version"] == 2 and data["status"] == "draft" and data["rev"] == 1
        assert data["studio_kind"] == kind and data["content"] is None and data["outline_json"] is None
        assert data["config_json"]["language"] == "zh-CN" and data["actual_calls"] == 0
        assert data["source_refs"] == ["doc:" + doc] and data["source_count"] == 1
        assert client.get(WORKS + "/" + data["id"], headers=A).json() == data
        assert client.get(WORKS + "/" + data["id"], headers=B).status_code == 404
        ids[kind] = data["id"]
    assert client.get("/me", headers=A).json()["ai_used"] == 0
    assert client.get("/me", headers=A).json()["storage_bytes"] > initial
    for kind in KINDS:
        assert client.delete(f"{ART}/{ids[kind]}", headers=A).status_code == 204
    assert client.get("/me", headers=A).json()["storage_bytes"] == initial
    ids["slides"] = client.post(JOBS, headers=A, json=dict(
        studio_kind="slides", mode="draft", doc_ids=[doc])).json()["id"]
    wid = ids["slides"]
    res = client.patch(WORKS + f"/{wid}/config", headers=A, json=dict(
        base_rev=1, title="折射 · 讲义", instruction=" 重视角度 ", options=dict(page_count=4, theme="mint")))
    assert res.status_code == 200, res.text
    patched = res.json()
    assert patched["rev"] == 2 and patched["title"] == "折射 · 讲义"
    assert patched["config_json"]["page_count"] == 4 and patched["config_json"]["theme"] == "mint"
    assert patched["config_json"]["format"] == "detailed" and patched["config_json"]["instruction"] == "重视角度"
    assert patched["estimated_calls"] == 1 + 4
    stale = client.patch(WORKS + f"/{wid}/config", headers=A, json=dict(base_rev=1, title="旧"))
    assert stale.status_code == 409 and stale.json() == {"detail": "revision_conflict", "current_rev": 2}
    assert client.patch(WORKS + f"/{wid}/config", headers=B, json=dict(base_rev=2, title="x")).status_code == 404
    assert client.patch(WORKS + f"/{wid}/config", headers=A, json=dict(
        base_rev=2, options=dict(unknown=1))).status_code == 422
    assert client.patch(WORKS + f"/{wid}/config", headers=A, json=dict(
        base_rev=2, options=dict(page_count=99))).status_code == 422
    assert client.patch(WORKS + "/missing/config", headers=A, json=dict(base_rev=0)).status_code == 404
    for kind, opts in [("slides", dict(review_outline=True)), ("video", dict(review_notes=True))]:
        bad = client.post(JOBS, headers=A, json=dict(studio_kind=kind, doc_ids=[doc], options=opts))
        assert bad.status_code == 422 and bad.json() == {"detail": "outline_required"}
    bad = client.post(JOBS, headers=A, json=dict(studio_kind="report", mode="outline", doc_ids=[doc]))
    assert bad.status_code == 422 and bad.json() == {"detail": "outline_unsupported"}
    for body in (
            dict(studio_kind="slides", doc_ids=[doc], options=dict(page_count="8")),
            dict(studio_kind="slides", doc_ids=[doc], options=dict(review_outline=1)),
            dict(studio_kind="slides", doc_ids=[doc], options=dict(extra=1)),
            dict(studio_kind="report", doc_ids=[doc], options=dict(format="document")),
            dict(studio_kind="report", doc_ids=[doc], options=dict(format="interactive", template="brief")),
            dict(studio_kind="quiz", doc_ids=[doc], options=dict(question_types=[])),
            dict(studio_kind="comic", doc_ids=[doc], options=dict(panels=9)),
            dict(studio_kind="unknown", doc_ids=[doc]),
            dict(studio_kind="quiz"),
            dict(studio_kind="quiz", doc_ids=["bad:id"]),
            dict(studio_kind="quiz", doc_ids=[doc], source_refs=["file:" + doc])):
        assert client.post(JOBS, headers=A, json=body).status_code == 422, body
    assert client.get("/me", headers=A).json()["ai_used"] == 0


def test_local_generate_all_ten_kinds_and_compat(client):
    doc = note(client)
    expects = {
        "audio": dict(format="summary", duration="short"),
        "slides": dict(page_count=6, format="presentation", theme="charcoal"),
        "video": dict(format="explainer", visual_style="anime"),
        "mindmap": dict(language="zh-CN"),
        "report": dict(format="interactive", template="custom"),
        "flashcards": dict(count="less", include_images=True),
        "quiz": dict(count="less", question_types=["single", "multiple", "fill", "short"]),
        "infographic": dict(orientation="portrait", visual_style="clay", detail="concise"),
        "website": dict(language="zh-CN"),
        "comic": dict(panels=3, style="manga"),
    }
    made = []
    for kind, opts in expects.items():
        res = job(client, doc, kind, "generate", **opts)
        assert res.status_code == 202, (kind, res.text)
        snapshot = res.json()
        assert snapshot["status"] == "running" and snapshot["rev"] == 1
        data = work(client, snapshot["id"])
        assert data["status"] == "ready" and data["rev"] == 2 and data["error"] is None, (kind, data)
        assert data["mode"] == "local" and data["actual_calls"] == 0
        content = data["content"]
        assert "配图·" not in json.dumps(content, ensure_ascii=False)
        if kind == "slides":
            assert len(content["slides"]) == 6 and content["theme"] == "charcoal"
            layouts = {s["layout"] for s in content["slides"]}
            assert layouts <= {"cover", "agenda", "comparison", "metrics", "process", "text_image", "summary"}
            assert all(set(s["visual"]) >= {"kind", "asset_id", "image_url", "diagram"} for s in content["slides"])
            assert all(s["visual"]["kind"] == "diagram" and s["visual"]["diagram"] for s in content["slides"])
        elif kind == "video":
            assert len(content["scenes"]) == 6 and content["has_audio"] is False and content["audio_url"] is None
            assert all(s["end_sec"] > s["start_sec"] for s in content["scenes"])
            assert content["visual_style"] == "anime"
        elif kind == "report":
            assert content["format"] == "interactive" and content["template"] == "custom"
            assert content["sections"] and content["checkpoints"] and content["markdown"]
        elif kind == "flashcards":
            assert len(content["cards"]) == 6
            assert all("asset_id" in c and "image_url" in c for c in content["cards"])
        elif kind == "quiz":
            assert len(content["questions"]) == 5
            assert {q["type"] for q in content["questions"]} == {"single", "multiple", "fill", "short"}
        elif kind == "infographic":
            assert content["orientation"] == "portrait" and content["detail"] == "concise"
            assert content["asset_id"] is None and content["image_url"] is None
        elif kind == "website":
            html = content["html"]
            assert "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:" in html
            assert "http://" not in html and "https://" not in html
        elif kind == "comic":
            assert len(content["panels"]) == 3 and content["style"] == "manga"
            assert all(p["asset_id"] is None for p in content["panels"])
        made.append(data["id"])
    assert client.get("/me", headers=A).json()["ai_used"] == 0
    # Legacy artifact detail/list read v2 records with normalized fields and guards.
    listing = client.get(ART, headers=A).json()["items"]
    assert {i["id"] for i in listing} >= set(made)
    assert all(i["schema_version"] == 2 and i["status"] == "ready" for i in listing)
    assert all("content" not in i and "source_refs" not in i for i in listing)
    quiz = [m for m in made if work(client, m)["studio_kind"] == "quiz"][0]
    saved = client.post(f"{ART}/{quiz}/save-note", headers=A)
    assert saved.status_code == 201
    enrolled = client.post(f"{ART}/{quiz}/enroll-fsrs", headers=A)
    assert enrolled.status_code == 201 and enrolled.json()["enrolled"] == 5
    assert client.post(f"{ART}/{quiz}/save-note", headers=B).status_code == 404
    # Website export is sanitized attachment; other kinds reject export state.
    website = [m for m in made if work(client, m)["studio_kind"] == "website"][0]
    exported = client.get(WORKS + f"/{website}/export.html", headers=A)
    assert exported.status_code == 200 and exported.headers["content-type"].startswith("text/html")
    assert "attachment;" in exported.headers["content-disposition"] and "attention-website.html" in exported.headers["content-disposition"]
    assert "default-src 'none'" in exported.text
    assert client.get(WORKS + f"/{website}/export.pptx", headers=A).status_code == 409
    assert client.get(WORKS + f"/{website}/export.html", headers=B).status_code == 404
    # Delete removes v2 works; artifacts no longer resolve.
    for wid in made:
        assert client.delete(f"{ART}/{wid}", headers=A).status_code == 204
    assert all(client.get(WORKS + "/" + wid, headers=A).status_code == 404 for wid in made)


def test_slides_outline_render_images_export_and_cleanup(client, cloud):
    doc = note(client)
    outline = dict(subtitle="折射总览", slides=[
        dict(id=f"s{i}", title=["封面", "指标卡", "流程", "对比", "总结"][i],
             bullets=[TEXT[:30], "要点二"], layout=["cover", "metrics", "process", "comparison", "summary"][i],
             visual_prompt=f"refraction concept {i}", speaker_note=f"讲者备注 {i}")
        for i in range(5)])
    cloud.answers[:] = [json.dumps(outline, ensure_ascii=False)]
    res = client.post(JOBS, headers=A, json=dict(studio_kind="slides", mode="outline", doc_ids=[doc],
                                                 options=dict(page_count=5)))
    assert res.status_code == 202
    wid = res.json()["id"]
    data = work(client, wid)
    assert data["status"] == "outline_ready" and data["rev"] == 2 and data["mode"] == "model"
    assert data["outline_json"]["subtitle"] == "折射总览" and data["content"] is None
    assert data["actual_calls"] == data["estimated_calls"] == 1 and len(cloud.chats) == 1
    assert client.get("/me", headers=A).json()["ai_used"] == 1
    assert client.post(WORKS + f"/{wid}/render", headers=B, json=dict(base_rev=2)).status_code == 404
    # PATCH outline updates page_count and costs zero AI.
    patched_outline = dict(outline, slides=[dict(s, title=s["title"] + "改") for s in outline["slides"][:4]])
    res = client.patch(WORKS + f"/{wid}/outline", headers=A, json=dict(base_rev=2, outline=patched_outline))
    assert res.status_code == 200, res.text
    patched = res.json()
    assert patched["rev"] == 3 and patched["config_json"]["page_count"] == 4
    assert patched["estimated_calls"] == 1 + 4
    assert client.patch(WORKS + f"/{wid}/outline", headers=A, json=dict(
        base_rev=2, outline=patched_outline)).status_code == 409
    assert client.patch(WORKS + f"/{wid}/outline", headers=A, json=dict(
        base_rev=3, outline=dict(summary="x", scenes=[dict(id="a", title="t", visual_points=["p"], narration="n")] * 3))).status_code == 422
    assert client.get("/me", headers=A).json()["ai_used"] == 1
    expanded = dict(patched_outline)
    expanded["slides"] = [dict(s, bullets=[TEXT[:40], "要点二", "要点三"], speaker_note=f"详细讲者备注 {i}")
                          for i, s in enumerate(patched_outline["slides"])]
    cloud.answers[:] = [json.dumps(expanded, ensure_ascii=False)]
    res = client.post(WORKS + f"/{wid}/render", headers=A, json=dict(base_rev=3))
    assert res.status_code == 202 and res.json()["status"] == "running" and res.json()["rev"] == 4
    data = work(client, wid)
    assert data["status"] == "ready" and data["rev"] == 5 and data["error"] is None
    assert data["mode"] == "model" and len(data["content"]["slides"]) == 4
    assert data["estimated_calls"] == 1 + 4
    assert data["actual_calls"] == 1 + 1 + 4 and len(cloud.chats) == 2 and len(cloud.images) == 4
    assert [r["parameters"]["size"] for r in cloud.images] == ["1280*720"] * 4
    assert cloud.images[0]["parameters"]["n"] == 1 and cloud.images[0]["parameters"]["watermark"] is False
    assert client.get("/me", headers=A).json()["ai_used"] == 6
    for i, slide in enumerate(data["content"]["slides"]):
        visual = slide["visual"]
        assert slide["layout"] == patched_outline["slides"][i]["layout"]
        assert visual["kind"] == "image" and visual["asset_id"].startswith("stua_")
        assert visual["image_url"] == "/v3/studio/assets/" + visual["asset_id"]
        assert visual["diagram"] and "配图" not in json.dumps(slide, ensure_ascii=False)
        asset = client.get(visual["image_url"], headers=A)
        assert asset.status_code == 200 and asset.headers["cache-control"] == "private, no-store"
        assert megapng(asset.content) == ("WEBP", (1280, 720))
        assert client.get(visual["image_url"], headers=B).status_code == 404
    ppt = client.get(WORKS + f"/{wid}/export.pptx", headers=A)
    assert ppt.status_code == 200 and ppt.headers["content-type"] == (
        "application/vnd.openxmlformats-officedocument.presentationml.presentation")
    assert "attachment;" in ppt.headers["content-disposition"]
    assert ppt.headers["cache-control"] == "private, no-store"
    assert len(cloud.images) == 4 and client.get("/me", headers=A).json()["ai_used"] == 6
    assert client.post(WORKS + f"/{wid}/render", headers=A, json=dict(base_rev=5)).status_code == 409
    assert client.patch(WORKS + f"/{wid}/config", headers=A, json=dict(base_rev=5, title="x")).status_code == 409
    assert client.post(f"{ART}/{wid}/save-note", headers=A).status_code == 201
    before = client.get("/me", headers=A).json()["storage_bytes"]
    assert client.delete(f"{ART}/{wid}", headers=A).status_code == 204
    assert client.get(WORKS + "/" + wid, headers=A).status_code == 404
    assert all(client.get(s["visual"]["image_url"], headers=A).status_code == 404
               for s in data["content"]["slides"])
    assert client.get("/me", headers=A).json()["storage_bytes"] < before
    assert len(list(Path(os.environ["LUMINA_LIBRARY_DIR"]).rglob("*.webp"))) == 0
    audit(0)


def test_illustrated_and_image_failures_fallback(client, cloud):
    doc = note(client)
    cloud.fail_image = 2
    outline = dict(subtitle="绘本", slides=[
        dict(id=f"p{i}", title=f"画面 {i}", bullets=["看点一", "看点二"], layout="text_image",
             visual_prompt=f"scene {i}", speaker_note=f"备注 {i}") for i in range(3)])
    cloud.answers[:] = [json.dumps(outline, ensure_ascii=False), json.dumps(outline, ensure_ascii=False),
                        json.dumps(outline, ensure_ascii=False)]
    res = client.post(JOBS, headers=A, json=dict(studio_kind="slides", doc_ids=[doc],
                                                 options=dict(page_count=3, visual_mode="illustrated")))
    assert res.status_code == 202
    data = work(client, res.json()["id"])
    assert data["status"] == "ready"
    kinds = [s["visual"]["kind"] for s in data["content"]["slides"]]
    assert kinds == ["image", "diagram", "diagram"]
    assert len(cloud.images) == 2
    assert all(s["visual"]["diagram"]["type"] == "illustrated_fallback" for s in data["content"]["slides"])
    assert all("配图" not in json.dumps(s, ensure_ascii=False) for s in data["content"]["slides"])
    ppt = client.get(WORKS + f"/{data['id']}/export.pptx", headers=A)
    assert ppt.status_code == 200
    # Illustrated without image capability is rejected before creating a work.
    monkeypatch = pytest.MonkeyPatch()
    monkeypatch.setenv("DASHSCOPE_API_KEY", "")
    monkeypatch.setenv("OPENAI_API_KEY", "")
    try:
        res = client.post(JOBS, headers=A, json=dict(studio_kind="slides", doc_ids=[doc],
                                                     options=dict(page_count=3, visual_mode="illustrated")))
        assert res.status_code == 503 and res.json() == {"detail": "image_unconfigured"}
    finally:
        monkeypatch.undo()


def test_concurrency_running_delete_and_quota_race(client, cloud, monkeypatch):
    doc = note(client)
    # Same-rev double render: exactly one 202 and the other 409 revision_conflict.
    quiz_answer = json.dumps(dict(questions=[
        dict(id=f"q{i}", type="single", question=f"题 {i}", options=["甲", "乙"], answer_index=0,
             explanation="解析", trap_tag="辨析") for i in range(5)]), ensure_ascii=False)
    res = job(client, doc, "quiz", "draft", count="less")
    wid = res.json()["id"]
    cloud.answers[:] = [quiz_answer]
    barrier = Barrier(2)

    def start(_):
        barrier.wait(5)
        r = client.post(WORKS + f"/{wid}/render", headers=A, json=dict(base_rev=1))
        return r.status_code, r.json()

    with ThreadPoolExecutor(2) as pool:
        results = list(pool.map(start, range(2)))
    codes = sorted(code for code, _ in results)
    assert codes == [202, 409], results
    conflict = next(body for code, body in results if code == 409)
    assert conflict["detail"] == "revision_conflict" and conflict["current_rev"] >= 2
    ready = work(client, wid)
    assert ready["status"] == "ready" and ready["rev"] == 3
    # A running work cannot be deleted or patched; release the held provider call afterwards.
    res = job(client, doc, "slides", "draft", page_count=3)
    running_id = res.json()["id"]
    outline = dict(subtitle="s", slides=[dict(id=f"s{i}", title=f"t{i}", bullets=["b"], layout="cover",
                                              visual_prompt="p", speaker_note="n") for i in range(3)])
    cloud.answers[:] = [json.dumps(outline, ensure_ascii=False)]
    cloud.hold, cloud.entered = Event(), Event()
    with ThreadPoolExecutor(1) as pool:
        pending = pool.submit(client.post, WORKS + f"/{running_id}/render", headers=A, json={"base_rev": 1})
        assert cloud.entered.wait(5)
        assert work(client, running_id)["status"] == "running"
        assert client.delete(f"{ART}/{running_id}", headers=A).status_code == 409
        assert client.patch(WORKS + f"/{running_id}/config", headers=A, json=dict(base_rev=2, title="x")).status_code == 409
        cloud.hold.set()
        assert pending.result(timeout=8).status_code == 202
    cloud.hold = None
    rendered = work(client, running_id)
    assert rendered["status"] == "ready" and rendered["rev"] == 3
    assert client.delete(f"{ART}/{running_id}", headers=A).status_code == 204
    # Failed work is deletable and reports its error.
    cloud.answers[:] = ["not-json"]
    res = job(client, doc, "quiz", count="less")
    failed_id = res.json()["id"]
    failed = work(client, failed_id)
    assert failed["status"] == "failed" and failed["error"] == "upstream_failed"
    assert client.delete(f"{ART}/{failed_id}", headers=A).status_code == 204
    # Last AI unit race across two new jobs: one 202, one 429 ai_quota, one charged call.
    before_used = client.get("/me", headers=A).json()["ai_used"]
    before_chats = len(cloud.chats)
    monkeypatch.setitem(entitlements.LIMITS, "free", (before_used + 1, 10 * 1024**2))
    cloud.answers[:] = [quiz_answer]
    barrier = Barrier(2)

    def launch(_):
        barrier.wait(5)
        return job(client, doc, "quiz", "generate", count="less").status_code

    with ThreadPoolExecutor(2) as pool:
        codes = sorted(pool.map(launch, range(2)))
    assert codes == [202, 429], codes
    assert client.get("/me", headers=A).json()["ai_used"] == before_used + 1
    assert len(cloud.chats) == before_chats + 1
    rows = client.get(ART, headers=A).json()["items"]
    assert sum(1 for r in rows if r["status"] == "ready" and r["studio_kind"] == "quiz") >= 1
    assert all(r["status"] != "running" for r in rows)


def test_website_cloud_safety_audio_video_report_and_limits(client, cloud, monkeypatch):
    doc = note(client)
    monkeypatch.setitem(entitlements.LIMITS, "free", (100, 100 * 1024**2))
    # Website rejects unsafe model HTML and accepts inline-only HTML with fixed CSP.
    cloud.answers[:] = [json.dumps(dict(html='<html><head><meta http-equiv="Content-Security-Policy" content="default-src *">'
                                             '</head><body><script src="https://evil.test/x.js"></script></body></html>'))]
    bad = job(client, doc, "website")
    data = work(client, bad.json()["id"])
    assert data["status"] == "failed" and data["error"] == "upstream_failed"
    safe = ('<html><head><meta http-equiv="Content-Security-Policy" content="default-src *"></head>'
            '<body><h1>互动指南</h1><p id="out">0</p><button onclick="document.getElementById(\'out\').textContent=42">'
            '计算</button><img src="data:image/png;base64,AAAA" onerror="this.remove()"></body></html>')
    cloud.answers[:] = [json.dumps(dict(html=safe))]
    good = job(client, doc, "website")
    w = work(client, good.json()["id"])
    assert w["status"] == "ready"
    html = w["content"]["html"]
    assert html.count("Content-Security-Policy") == 1
    assert "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:" in html
    assert "default-src *" not in html and "https://" not in html
    exported = client.get(WORKS + f"/{w['id']}/export.html", headers=A)
    assert exported.status_code == 200 and exported.text == html
    # Audio: one text + real TTS chunks (each <=600 chars), private WAV media.
    audio = dict(summary="折射概览", has_audio=False, audio_url=None, duration_est_sec=3,
                 dialogue=[dict(speaker="甲", text="短句"), dict(speaker="乙", text="长" * 1300)])
    cloud.answers[:] = [json.dumps(audio, ensure_ascii=False)]
    res = job(client, doc, "audio", duration="short")
    audio_work = work(client, res.json()["id"])
    assert audio_work["status"] == "ready" and audio_work["content"]["has_audio"] is True
    assert audio_work["content"]["audio_url"] == f"/v3/studio/artifacts/{audio_work['id']}/media"
    assert len(cloud.speech) == 4 and all(len(r["input"]["text"]) <= 600 for r in cloud.speech)
    assert audio_work["actual_calls"] == 5
    media_res = client.get(audio_work["content"]["audio_url"], headers=A)
    assert media_res.status_code == 200 and media_res.headers["content-type"] == "audio/wav"
    with wave.open(BytesIO(media_res.content)) as wav:
        assert wav.getnframes() == sum(12000 + len(r["input"]["text"]) for r in cloud.speech)
    assert client.get(audio_work["content"]["audio_url"], headers=B).status_code == 404
    # Video outline -> reviewed notes -> expand with TTS timing.
    outline = dict(summary="折射视频", scenes=[
        dict(id=f"v{i}", title=f"镜{i}", visual_points=["要点"], narration=f"第 {i} 镜旁白")
        for i in range(3)])
    cloud.answers[:] = [json.dumps(outline, ensure_ascii=False), json.dumps(outline, ensure_ascii=False)]
    res = client.post(JOBS, headers=A, json=dict(studio_kind="video", mode="outline", doc_ids=[doc],
                                                 options=dict(format="explainer", review_notes=True)))
    vid = res.json()["id"]
    assert work(client, vid)["status"] == "outline_ready"
    res = client.post(WORKS + f"/{vid}/render", headers=A, json=dict(base_rev=2))
    assert res.status_code == 202
    v = work(client, vid)
    assert v["status"] == "ready" and len(v["content"]["scenes"]) == 3
    assert v["content"]["has_audio"] is True and v["content"]["visual_style"] == "auto"
    assert v["content"]["scenes"][-1]["end_sec"] > v["content"]["scenes"][0]["start_sec"]
    assert v["content"]["scenes"][0]["start_sec"] == 0
    # Report document templates accept 8, reject learning_overview; interactive keeps markdown.
    report_markdown = "## 总结\n\n" + TEXT
    cloud.answers[:] = [json.dumps(dict(markdown=report_markdown))]
    res = job(client, doc, "report", format="document", template="runbook")
    r = work(client, res.json()["id"])
    assert r["status"] == "ready" and r["content"] == dict(format="document", template="runbook",
                                                           markdown=report_markdown)
    interactive = dict(markdown=report_markdown, sections=[dict(id="s1", title="折射", body=TEXT, points=[TEXT])],
                       checkpoints=[dict(id="c1", prompt="解释折射", hint=TEXT)])
    cloud.answers[:] = [json.dumps(interactive, ensure_ascii=False)]
    res = job(client, doc, "report", format="interactive")
    r = work(client, res.json()["id"])
    assert r["status"] == "ready" and r["content"]["format"] == "interactive" and r["content"]["sections"]
    # Quiz model count/type validation, include_images, and flashcard exact counts.
    wrong = dict(questions=[dict(id="q1", type="single", question="Q", options=["甲", "乙"], answer_index=0,
                                 explanation="e", trap_tag="t")])
    cloud.answers[:] = [json.dumps(wrong)]
    res = job(client, doc, "quiz", count="less")
    assert work(client, res.json()["id"])["status"] == "failed"
    cards = [dict(front=f"正面 {i}", back="背面", tag="光") for i in range(6)]
    cloud.answers[:] = [json.dumps(dict(cards=cards), ensure_ascii=False)]
    cloud.images.clear()
    res = job(client, doc, "flashcards", count="less", include_images=True)
    f = work(client, res.json()["id"])
    assert f["status"] == "ready" and len(f["content"]["cards"]) == 6
    assert all(c["asset_id"].startswith("stua_") for c in f["content"]["cards"])
    assert len(cloud.images) == 6 and all(r["parameters"]["size"] == "1024*1024" for r in cloud.images)
    # Infographic orientation sizes and comic failure fallback.
    info = dict(headline="折射", subtitle=TEXT, theme="indigo", stats=[dict(label="介质", value="2")],
                sections=[dict(title="角", icon="λ", points=[TEXT])], takeaway=TEXT)
    for orientation, size in (("landscape", "1280*720"), ("portrait", "720*1280"), ("square", "1024*1024")):
        cloud.answers[:] = [json.dumps(info, ensure_ascii=False)]
        cloud.images.clear()
        res = job(client, doc, "infographic", orientation=orientation)
        data = work(client, res.json()["id"])
        assert data["status"] == "ready" and data["content"]["orientation"] == orientation
        assert data["content"]["asset_id"].startswith("stua_")
        assert cloud.images[-1]["parameters"]["size"] == size
    cloud.fail_image = 2
    cloud.images.clear()
    cloud.answers[:] = [json.dumps(dict(title="折射漫画", characters=["小光"], panels=[
        dict(index=i, caption=f"格{i}", scene_desc=TEXT + f"#{i}", dialogue=[dict(speaker="小光", line="看这里")])
        for i in range(4)]), ensure_ascii=False)]
    res = job(client, doc, "comic", panels=4, style="flat")
    c = work(client, res.json()["id"])
    assert c["status"] == "ready"
    assert [bool(p["asset_id"]) for p in c["content"]["panels"]] == [True, False, False, False]
    assert len(cloud.images) == 2 and c["content"]["style"] == "flat"


def test_unlimited_and_relay_sizes(client, cloud, monkeypatch):
    doc = note(client)
    monkeypatch.setenv("LUMINA_AUTH_USER_ID", "A")
    monkeypatch.setenv("LUMINA_AI_UNLIMITED", "1")
    quiz_answer = json.dumps(dict(questions=[
        dict(id=f"q{i}", type="single", question=f"题 {i}", options=["甲", "乙"], answer_index=0,
             explanation="解析", trap_tag="辨析") for i in range(5)]), ensure_ascii=False)
    cloud.answers[:] = [quiz_answer]
    res = job(client, doc, "quiz", count="less")
    data = work(client, res.json()["id"])
    assert data["status"] == "ready" and data["actual_calls"] == 1, (data["error"], data["actual_calls"], data["rev"])
    assert client.get("/me", headers=A).json()["ai_used"] == 0
    assert client.get("/me", headers=A).json()["ai_unlimited"] is True
    cfg = SimpleNamespace(image_model="qwen-image-3.0-pro", base="https://up.invalid/compatible-mode/v1",
                          key="k" + secrets.token_hex(8), chat_models=[], vision="", embedding="",
                          speech_model="")
    body = dict(model=cfg.image_model, input=dict(messages=[dict(role="user", content=[dict(text="画")])]))
    for size in ("1280*720", "720*1280", "1024*1024"):
        endpoint, key = relay._route(relay.IMAGE, {**body, "parameters": dict(size=size, n=1, watermark=False)}, cfg)
        assert endpoint.endswith(bailian_ai._NATIVE) and key == cfg.key
