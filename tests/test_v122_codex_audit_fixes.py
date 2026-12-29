"""Deterministic regressions for the v1.2.2 independent Codex audit."""
from __future__ import annotations

import asyncio
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
from io import BytesIO
import json
import os
from pathlib import Path
import zipfile
from xml.etree import ElementTree as ET

from fastapi.testclient import TestClient
from PIL import Image
import pytest

from conftest import A
from lumina import agent_auth, agent_files, agent_runtime, agent_upstream, anthropic_codec, auth_server
from lumina import ai_access, bailian_ai, db, entitlements, studio_gen, studio_options, studio_pptx, studio_render, usage
from lumina.app import create_app
from scripts import backup_restore_v3 as backup
from scripts import reconcile_library_blobs as blobs
from scripts.verify_v3_w2 import pdf_fixture, pdf_parts, picture
import test_agent_auth
import test_v12_studio_jobs
from test_v3_office_import import (
    IMAGE_RELS, PPTX_IMAGE_RELS, drawing, make_docx, make_pptx, para, pptx_pic, title_shape,
)

agent_env = pytest.fixture(name="agent_env")(test_agent_auth.env.__wrapped__)
studio_cloud = pytest.fixture(name="studio_cloud")(test_v12_studio_jobs.cloud.__wrapped__)
note = test_v12_studio_jobs.note


@pytest.fixture(autouse=True)
def audit_volume(tmp_path, monkeypatch):
    monkeypatch.setenv("LUMINA_LIBRARY_DIR", str(tmp_path / "library"))


def _user_headers(fixture, uid):
    from lumina.tokens import sign_hs256
    token = sign_hs256({"sub": uid, "exp": agent_auth.time.time() + 600}, fixture["secret"])
    return {"Authorization": "Bearer " + token}


def test_custom_mode_rejects_relay_and_reports_capabilities(client, monkeypatch):
    monkeypatch.setenv("LUMINA_AI_MODE", "custom")
    monkeypatch.setenv("ATTENTION_AGENT_UPSTREAM_URL", "https://center.invalid")
    monkeypatch.setenv("ATTENTION_AGENT_UPSTREAM_TOKEN", "token")
    response = client.post("/v3/agent/ask/stream", headers=A, json={"question": "私有笔记"})
    assert response.status_code == 503 and response.json() == {"detail": "agent_unavailable"}
    caps = client.get("/v3/ai/capabilities", headers=A).json()
    assert caps["ai_mode"] == "custom"
    assert caps["agent_available"] is False and caps["agent_route"] == "none"
    assert set(("text_configured", "image_configured", "tts_configured")) <= caps.keys()


def test_ask_stream_reports_allowed_execution_model(client, monkeypatch):
    monkeypatch.setenv("LUMINA_AI_MODE", "relay")
    monkeypatch.setenv("LUMINA_JWT_SECRET", "x" * 40)
    monkeypatch.setenv("ATTENTION_AGENT_UPSTREAM_URL", "https://center.invalid")
    monkeypatch.setenv("ATTENTION_AGENT_UPSTREAM_TOKEN", "token")

    async def resolve(origin, token, requested=None, cancel_event=None):
        assert requested == "selected-model"
        return "qwen-e2e"

    async def stream(run, origin, payload):
        assert run.model == "qwen-e2e"
        yield "delta", {"text": "回答"}
        yield "result", {"answer": "回答", "model": "qwen-e2e"}

    monkeypatch.setattr(agent_upstream, "resolve_model", resolve)
    monkeypatch.setattr(agent_runtime, "stream_run", stream)
    response = client.post("/v3/agent/ask/stream", headers=A,
                           json={"question": "问题", "model": "selected-model"})
    assert response.status_code == 200, response.text
    frames = [json.loads(line[5:]) for line in response.text.splitlines() if line.startswith("data:")]
    assert frames[0]["model"] == "qwen-e2e" and frames[-1]["model"] == "qwen-e2e"
    assert "selected-model" not in response.text


def test_model_allowlist_selects_requested_or_real_default(monkeypatch):
    import httpx

    def handler(request):
        return httpx.Response(200, json={"chat_models": [{"id": "qwen-e2e"}, {"id": "qwen-alt"}]})

    real_client = httpx.AsyncClient
    monkeypatch.setattr(agent_upstream.httpx, "AsyncClient",
                        lambda **kwargs: real_client(transport=httpx.MockTransport(handler)))
    agent_upstream.reset_model_cache()
    assert asyncio.run(agent_upstream.resolve_model("https://center.invalid", "t", "qwen-alt")) == "qwen-alt"
    agent_upstream.reset_model_cache()
    assert asyncio.run(agent_upstream.resolve_model("https://center.invalid", "t", "unknown")) == "qwen-e2e"


def _office_payload(kind):
    png = picture("PNG")
    if kind == "image":
        return {"kind": kind}, {"file": ("one.png", png, "image/png")}
    if kind == "docx":
        data = make_docx(para("正文") + "<w:p>" + drawing() + drawing() + "</w:p>", rels=IMAGE_RELS, image=png)
    else:
        data = make_pptx([title_shape("一") + pptx_pic(), pptx_pic()], image=png, rels=PPTX_IMAGE_RELS)
    return {"kind": kind}, {"file": ("deck." + kind, data, "")}


@pytest.mark.parametrize("kind", ["image", "docx", "pptx"])
def test_office_objects_backup_restore_and_drift(client, tmp_path, monkeypatch, kind):
    library = tmp_path / "library"
    monkeypatch.setenv("LUMINA_LIBRARY_DIR", str(library))
    fields, files = _office_payload(kind)
    assert client.post("/v3/sources", headers=A, data=fields, files=files).status_code == 201
    database = Path(os.environ["LUMINA_DB"])
    report = blobs.reconcile(database, library)
    assert report["ok"], report
    assert not report["orphans"] and not report["missing"] and report["totals"]["delta_bytes"] == 0
    bundle, restored = tmp_path / "bundle", tmp_path / "restored"
    result = backup.backup(database, library, bundle)
    assert backup.restore(bundle, restored) == result
    assert blobs.reconcile(restored / backup.DB, restored / "library")["ok"]
    keys = list(blobs.inventory(library))
    target = library / keys[0]
    original = target.read_bytes()
    target.unlink()
    report = blobs.reconcile(database, library)
    assert not report["ok"] and report["missing"]
    target.write_bytes(bytes([original[0] ^ 1]) + original[1:])
    report = blobs.reconcile(database, library)
    assert not report["ok"] and report["sha256_drift"]


def test_ink_backup_recount_clear_and_restore(client, tmp_path, monkeypatch):
    library = tmp_path / "library"
    monkeypatch.setenv("LUMINA_LIBRARY_DIR", str(library))
    binary, index = pdf_fixture(3)
    source = client.post("/v3/sources", headers=A, **pdf_parts(binary, index)).raise_for_status().json()
    sid = source["source_id"]
    stroke = {"id": "500", "tool": "pen", "color": "#123456", "width": 0.004,
              "points": [0.1, 0.2] * 500}
    saved = client.put(f"/v3/sources/{sid}/ink/1", headers=A,
                       json={"base_rev": 0, "client_id": "ink", "strokes": [stroke]})
    assert saved.status_code == 200
    before = client.get("/me", headers=A).json()["storage_bytes"]
    bundle = tmp_path / "ink-backup"
    backup.backup(os.environ["LUMINA_DB"], library, bundle)
    with closing(db.connect()) as conn:
        assert usage.recount(conn, "A") == before
        usage.recount_all(conn)
    assert client.get("/me", headers=A).json()["storage_bytes"] == before
    cleared = client.put(f"/v3/sources/{sid}/ink/1", headers=A,
                         json={"base_rev": 1, "client_id": "clear", "strokes": []})
    assert cleared.status_code == 200
    with closing(db.connect()) as conn:
        assert usage.recount(conn, "A") == client.get("/me", headers=A).json()["storage_bytes"]
    backup.backup(os.environ["LUMINA_DB"], library, tmp_path / "clear-backup")
    assert backup.verify(tmp_path / "ink-backup")["ok"]


def test_agent_downgrade_updates_only_same_account(agent_env, monkeypatch):
    client = agent_env["client"]
    uid = "u_downgrade"
    live = {"user_id": uid, "plan": "pro", "plan_until": None, "ai_unlimited": True}

    async def me(origin, token):
        return 200, dict(live)

    monkeypatch.setattr(agent_auth, "live_me", me)
    assert asyncio.run(agent_auth.live_gate("https://center.invalid", "t", uid)) == (0, True, live)
    first = client.get("/v3/entitlements", headers=_user_headers(agent_env, uid)).json()
    assert first["plan"] == "pro_month" and first["ai_limit"] == 200
    live.update(plan="free", ai_unlimited=False)
    denied, unlimited, _ = asyncio.run(agent_auth.live_gate("https://center.invalid", "t", uid))
    assert denied == 402 and not unlimited
    second = client.get("/v3/entitlements", headers=_user_headers(agent_env, uid)).json()
    assert second["plan"] == "free" and second["ai_limit"] == 10
    assert second["storage_limit_bytes"] == 100 * 1024**2
    assert client.get("/v3/entitlements", headers=_user_headers(agent_env, "A")).json()["ai_limit"] == 10


def test_cancel_during_model_resolution_has_no_charge_or_chat(agent_env, monkeypatch):
    client, center = agent_env["client"], agent_env["center"]
    uid = "u_cancel_resolve"
    center.accounts["center-pro"] = {"user_id": uid, "plan": "pro", "plan_until": None}
    monkeypatch.setenv("ATTENTION_AGENT_UPSTREAM_TOKEN", "center-pro")
    run = test_agent_auth._make_run(uid)
    import threading
    entered, release = threading.Event(), threading.Event()

    async def suspended(origin, token, requested=None, cancel_event=None):
        entered.set()
        await asyncio.to_thread(release.wait, 3)
        return "qwen-e2e"

    monkeypatch.setattr(agent_upstream, "resolve_model", suspended)
    with ThreadPoolExecutor(1) as pool:
        pending = pool.submit(test_agent_auth._messages, client, run)
        assert entered.wait(3)
        cancelled = client.post(f"/v3/agent/runs/{run.run_id}/cancel",
                                headers=_user_headers(agent_env, uid))
        assert cancelled.status_code == 200
        release.set()
        response = pending.result(5)
    assert response.status_code == 409 and not center.chat_calls
    assert client.get("/me", headers=_user_headers(agent_env, uid)).json()["ai_used"] == 0


async def _codec_bytes(raw):
    async def chunks():
        for value in raw:
            yield bytes([value])
    return [item async for item in anthropic_codec.stream_anthropic(chunks(), model="m", secrets=[])]


def test_codec_byte_split_utf8_paths_and_literal_error_text():
    frames = [
        {"choices": [{"delta": {"content": "你好，event: error 是正文"}}]},
        {"choices": [{"delta": {"tool_calls": [{"index": 0, "id": "r1", "function": {
            "name": "Read", "arguments": json.dumps({"file_path": "folder1/讲义.md"}, ensure_ascii=False)}}]}}]},
        {"choices": [{"delta": {}, "finish_reason": "tool_calls"}]},
    ]
    raw = "".join("data: " + json.dumps(f, ensure_ascii=False) + "\n\n" for f in frames).encode()
    raw += b"data: [DONE]\n\n"
    output = b"".join(asyncio.run(_codec_bytes(raw))).decode()
    assert "你好，event: error 是正文" in output and "folder1/讲义.md" in output
    assert "event: message_stop" in output and "�" not in output


def test_upload_revoke_and_lifespan_cleanup(tmp_path, monkeypatch):
    other = tmp_path / "unrelated"
    other.write_text("keep")
    first = agent_files.save_upload("revoke-me", "a.txt", b"a")
    first_dir = Path(agent_files._uploads[first["upload_id"]]["dir"])
    agent_files.revoke_grants("revoke-me")
    assert not first_dir.exists()
    second = agent_files.save_upload("shutdown", "b.txt", b"b")
    second_dir = Path(agent_files._uploads[second["upload_id"]]["dir"])
    monkeypatch.setenv("LUMINA_DB", str(tmp_path / "clean.sqlite"))
    with TestClient(create_app()):
        assert second_dir.exists() and other.exists()
    assert not second_dir.exists() and other.read_text() == "keep"


def test_studio_refreshes_unlimited_before_every_call(client, studio_cloud, monkeypatch):
    doc = note(client)
    live = {"user_id": "A", "plan": "pro", "plan_until": None, "ai_unlimited": True}
    monkeypatch.setenv("LUMINA_AUTH_USER_ID", "A")
    monkeypatch.setenv("LUMINA_AI_UNLIMITED", "1")
    monkeypatch.setenv("ATTENTION_AGENT_UPSTREAM_TOKEN", "central-token")
    checks = []

    def verify(token, secret=None):
        checks.append(token)
        return dict(live)

    monkeypatch.setattr(auth_server, "verify_bearer", verify)
    original = studio_render.job_task

    def revoke(*args, **kwargs):
        live["ai_unlimited"] = False
        monkeypatch.delenv("LUMINA_AI_UNLIMITED")
        return original(*args, **kwargs)

    monkeypatch.setattr(studio_render, "job_task", revoke)
    outline = {"subtitle": "复习", "slides": [
        {"id": f"p{i}", "title": f"第 {i} 页", "bullets": ["要点一", "要点二"],
         "layout": "text_image", "visual_prompt": "光学", "speaker_note": "备注"}
        for i in range(3)]}
    studio_cloud.answers[:] = [json.dumps(outline, ensure_ascii=False)]
    response = client.post("/v3/studio/jobs", headers=A, json={
        "studio_kind": "slides", "doc_ids": [doc],
        "options": {"page_count": 3, "visual_mode": "illustrated"},
    })
    assert response.status_code == 202, response.text
    work = client.get("/v3/studio/works/" + response.json()["id"], headers=A).json()
    assert work["status"] == "ready" and work["actual_calls"] == 4, work
    assert len(checks) == 4 and client.get("/me", headers=A).json()["ai_used"] == 4


def test_prepaid_text_still_rechecks_live_identity(client, studio_cloud, monkeypatch):
    monkeypatch.setenv("ATTENTION_AGENT_UPSTREAM_TOKEN", "central-token")
    checks = []

    def verify(token, secret=None):
        checks.append(token)
        return {"user_id": "A", "plan": "free", "ai_unlimited": False}

    monkeypatch.setattr(auth_server, "verify_bearer", verify)
    monkeypatch.setattr(studio_render.adapters, "chat_text", lambda *args, **kwargs: "{}")
    with closing(db.connect()) as conn:
        db.ensure_user(conn, "A")
        budget = studio_render.Budget(conn, "A", bailian_ai.settings(), prepaid_text=1)
        assert budget.text([]) == "{}" and len(checks) == 1
        assert entitlements.account(conn, "A")["ai_used"] == 0


def test_background_account_uses_center_session_without_agent_upstream(monkeypatch):
    import httpx
    monkeypatch.setenv("ATTENTION_AUTH_CENTER_URL", "https://center.invalid")
    monkeypatch.setenv("ATTENTION_AUTH_CENTER_TOKEN", "center-jwt")
    monkeypatch.delenv("ATTENTION_AGENT_UPSTREAM_TOKEN", raising=False)
    calls = []

    def handler(request):
        calls.append(request)
        assert request.url == "https://center.invalid/auth/me"
        assert request.headers["Authorization"] == "Bearer center-jwt"
        return httpx.Response(200, json={"user": {"user_id": "A", "plan": "pro", "ai_unlimited": True}})

    real_client = httpx.Client
    monkeypatch.setattr(ai_access.httpx, "Client", lambda **kwargs: real_client(transport=httpx.MockTransport(handler)))
    assert ai_access.live_account("A")["ai_unlimited"] is True
    assert ai_access.live_account("other") is None
    assert len(calls) == 2


def test_studio_live_flag_flips_and_last_quota(client, studio_cloud, monkeypatch):
    monkeypatch.setenv("ATTENTION_AGENT_UPSTREAM_TOKEN", "central-token")
    values = iter([True, False, True, False])
    monkeypatch.setattr(auth_server, "verify_bearer", lambda token, secret=None: {
        "user_id": "A", "plan": "free", "ai_unlimited": next(values)})
    monkeypatch.setattr(studio_render.adapters, "chat_text", lambda *args, **kwargs: "{}")
    with closing(db.connect()) as conn:
        db.ensure_user(conn, "A")
        budget = studio_render.Budget(conn, "A", bailian_ai.settings())
        for _ in range(4):
            assert budget.text([{"role": "user", "content": "x"}]) == "{}"
        assert budget.calls == 4 and entitlements.account(conn, "A")["ai_used"] == 2
        monkeypatch.setitem(entitlements.LIMITS, "free", (entitlements.account(conn, "A")["ai_used"] + 1, 100 * 1024**2))
        monkeypatch.setattr(auth_server, "verify_bearer", lambda token, secret=None: {
            "user_id": "A", "plan": "free", "ai_unlimited": False})
        assert budget.text([]) == "{}"
        with pytest.raises(studio_render.JobFailure, match="ai_quota"):
            budget.text([])


def test_missing_source_refunds_unused_reservation(client, studio_cloud, monkeypatch):
    doc = note(client)
    original = studio_render.job_task

    def remove_then_run(*args, **kwargs):
        with closing(db.connect()) as conn:
            conn.execute("DELETE FROM documents WHERE id=?", (doc,))
        return original(*args, **kwargs)

    monkeypatch.setattr(studio_render, "job_task", remove_then_run)
    response = client.post("/v3/studio/jobs", headers=A,
                           json={"studio_kind": "report", "doc_ids": [doc]})
    assert response.status_code == 202
    work = client.get("/v3/studio/works/" + response.json()["id"], headers=A).json()
    assert work["status"] == "failed" and work["error"] == "source_not_found"
    assert work["actual_calls"] == 0 and not studio_cloud.chats
    assert client.get("/me", headers=A).json()["ai_used"] == 0


def test_lost_job_recovers_failed_then_retry_and_delete(client, monkeypatch):
    doc = note(client)
    with monkeypatch.context() as paused:
        paused.setattr(studio_render, "job_task", lambda *args, **kwargs: None)
        response = client.post("/v3/studio/jobs", headers=A,
                               json={"studio_kind": "report", "doc_ids": [doc]})
        wid = response.json()["id"]
    with TestClient(create_app()):
        pass
    failed = client.get("/v3/studio/works/" + wid, headers=A).json()
    assert failed["status"] == "failed" and failed["error"] == "interrupted"
    retry = client.post(f"/v3/studio/works/{wid}/render", headers=A, json={"base_rev": failed["rev"]})
    assert retry.status_code == 202
    ready = client.get("/v3/studio/works/" + wid, headers=A).json()
    assert ready["status"] == "ready"
    assert client.delete("/v3/studio/artifacts/" + wid, headers=A).status_code == 204


def _deck_work(illegal=False):
    bullets = [f"唯一要点 {i}" for i in range(8)]
    layouts = list(studio_options.VISUAL_LAYOUTS)
    slides = [dict(id=f"s{i}", title=f"标题 {i}", bullets=list(bullets), layout=layout,
                   speaker_note="备注\ufffe\uffff\x01" if illegal else "备注")
              for i, layout in enumerate(layouts)]
    content = studio_gen.slides_from_outline({"subtitle": "副标题", "slides": slides})
    return {"title": "七版式", "config_json": {"visual_mode": "editorial"}, "content": content}


def test_pptx_seven_layouts_keep_eight_bullets_and_crop_images():
    image = BytesIO()
    Image.new("RGB", (160, 90), "red").save(image, "PNG")
    work = _deck_work()
    payload = studio_pptx.build(work, {"asset": image.getvalue()})
    # Attach one real image to exercise srcRect geometry.
    work["content"]["slides"][0]["visual"] = {"kind": "image", "asset_id": "asset", "diagram": {}}
    payload = studio_pptx.build(work, {"asset": image.getvalue()})
    with zipfile.ZipFile(BytesIO(payload)) as archive:
        for index in range(1, 8):
            text = archive.read(f"ppt/slides/slide{index}.xml").decode()
            assert all(f"唯一要点 {i}" in text for i in range(8)), (index, text)
        root = ET.fromstring(archive.read("ppt/slides/slide1.xml"))
        rect = root.find(".//{http://schemas.openxmlformats.org/drawingml/2006/main}srcRect")
        assert rect is not None and rect.get("l") == rect.get("r") == "26657"


def test_pptx_filters_all_invalid_xml_codepoints():
    payload = studio_pptx.build(_deck_work(illegal=True), {})
    with zipfile.ZipFile(BytesIO(payload)) as archive:
        for name in archive.namelist():
            if name.endswith((".xml", ".rels")):
                ET.fromstring(archive.read(name))
        notes = archive.read("ppt/notesSlides/notesSlide1.xml").decode()
        assert "\ufffe" not in notes and "\uffff" not in notes and "\x01" not in notes


def test_local_estimates_are_zero(client):
    doc = note(client)
    for kind, options in (("report", {}), ("flashcards", {"include_images": True}),
                          ("comic", {"panels": 3})):
        response = client.post("/v3/studio/jobs", headers=A, json={
            "studio_kind": kind, "mode": "draft", "doc_ids": [doc], "options": options})
        assert response.status_code == 201 and response.json()["estimated_calls"] == 0
