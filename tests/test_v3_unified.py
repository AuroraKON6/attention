"""Cross-wave billing through real API routes and user transactions."""

from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
from threading import Barrier

import pytest

from conftest import A, B, import_course, upstream
from lumina import adapters, db, entitlements, usage
from scripts.verify_v3_w2 import RECT, YT, image_parts, pdf_fixture, pdf_parts, picture
from test_v3_w2_study_ws import ask, send
from test_v3_w3_entitlements import get, grant
from test_v3_w3_supervision import GOOD, patch, ready, request, ticket


def quota(response, resource="storage"):
    assert response.status_code == 429
    assert response.json() == {"detail": resource + "_quota"}


def account(client, total):
    assert get(client)["storage_bytes"] == total
    with closing(db.connect()) as conn:
        assert usage.recount(conn, "A") == total


@pytest.mark.parametrize("plan", ["free", "pro_month", "pro_year"])
def test_shared_bytes_and_object_cleanup(client, monkeypatch, tmp_path, plan):
    root = tmp_path / "objects"
    monkeypatch.setenv("LUMINA_LIBRARY_DIR", str(root))
    grant(plan, 60)
    binary, pages = pdf_fixture(1)
    total = len(binary) + 2 * usage.size(pages[0]["text"])

    def cap(n):
        monkeypatch.setitem(entitlements.LIMITS, "free" if plan == "free" else "pro", (10, n))

    cap(total - 1)
    quota(client.post("/v3/sources", headers=A, **pdf_parts(binary, pages)))
    assert not any(p.is_file() for p in root.rglob("*"))
    assert client.get("/v3/sources", headers=A).json()["items"] == []
    account(client, 0)
    cap(total)
    pdf = client.post("/v3/sources", headers=A, **pdf_parts(binary, pages)).raise_for_status().json()
    account(client, total)
    sid = pdf["source_id"]
    unit = client.get(f"/v3/sources/{sid}/units", headers=A).json()["items"][0]
    nid = unit["node_id"]
    meta = dict(client_id="crop", source_id=sid, node_id=nid, quote="", comment="光",
                anchor=dict(v=1, snapshot_hash=pdf["snapshot_hash"], type="pdf", rects=RECT, page=1))

    def crop():
        return client.post("/v3/annotations", headers=A, **image_parts(meta, picture()))

    quota(crop())
    assert len([p for p in root.rglob("*") if p.is_file()]) == 1
    quota(client.patch(f"/nodes/{nid}", headers=A, json={"body": unit["body"] + "x"}))
    quota(client.post(f"/nodes/{nid}/annotations", headers=A, json={"text": "x", "quote": "x"}))
    quota(client.post("/v3/documents", headers=A, json=dict(kind="note", title="note", markdown="x")))
    account(client, total)
    cap(total + 1024)
    saved = crop().raise_for_status().json()
    total += 3 + len(client.get(saved["image_url"], headers=A).content)
    cap(total)
    assert crop().status_code == 200
    account(client, total)
    with closing(db.connect()) as conn:
        cap(1)
        db.init_db(conn)
    account(client, total)
    assert client.get(f"/v3/sources/{sid}/file", headers=A).content == binary
    assert client.patch(f"/nodes/{nid}", headers=A, json={"body": ""}).status_code == 200
    account(client, total - usage.size(unit["body"]))


def test_renames_charge_net_delta_and_rollback_links(client, monkeypatch):
    docs = "/v3/documents"
    note = client.post(docs, headers=A, json=dict(kind="note", title="longname")).json()
    ref = client.post(docs, headers=A, json=dict(kind="note", title="ref", markdown="[[longname]]")).json()
    monkeypatch.setitem(entitlements.LIMITS, "free", (1, 12))
    path = docs + "/" + note["id"]
    data = client.patch(path, headers=A, json=dict(base_rev=1, title="b", markdown="123")).raise_for_status().json()
    assert data["rev"] == 2
    ref_path = docs + "/" + ref["id"]
    after = client.get(ref_path, headers=A).json()
    assert "longname" not in after["markdown"]
    total = usage.size(after["markdown"], "123")
    account(client, total)
    quota(client.patch(path, headers=A, json=dict(base_rev=2, title="muchlonger")))
    assert client.get(ref_path, headers=A).json() == after
    assert client.get(path, headers=A).json()["rev"] == 2
    account(client, total)


@pytest.mark.parametrize("plan", ["free", "pro_month", "pro_year"])
def test_last_byte_and_model_call_race_via_routes(client, plan, monkeypatch):
    grant(plan, 60)
    nid = import_course(client).json()["nodes"][0]["node_id"]
    original = get(client)["storage_bytes"]
    monkeypatch.setitem(entitlements.LIMITS, "free" if plan == "free" else "pro", (1, original + 1))
    barrier = Barrier(2)
    sent = []
    monkeypatch.setattr(adapters, "llm_config", lambda: ("url", "key", "model"))
    monkeypatch.setattr(adapters, "chat_text", lambda m: sent.append(m) or "ok")

    def upload(i):
        barrier.wait(5)
        return client.post("/v3/documents", headers=A, json=dict(kind="note", title=str(i), markdown="x")).status_code

    def preview(i):
        barrier.wait(5)
        return client.post(f"/nodes/{nid}/diff", headers=A, json={"selection": str(i)}).status_code

    with ThreadPoolExecutor(2) as pool:
        assert sorted(pool.map(upload, range(2))) == [201, 429]
        assert sorted(pool.map(preview, range(2))) == [200, 429]
    assert len(sent) == get(client)["ai_used"] == 1
    account(client, original + 1)


def test_all_generation_and_grading_paths_share_one_daily_counter(client, monkeypatch):
    monkeypatch.setitem(entitlements.LIMITS, "free", (8, 10_000))
    quiz = ticket(client, ready(client))
    course = import_course(client).json()
    first, second, third = [n["node_id"] for n in course["nodes"]]
    voice = client.post("/reviews/voice", headers=A, json={}).json()
    session = dict(session_id=voice["session_id"], transcript="解释变化率", seconds=2)
    calls = upstream(monkeypatch, "解释", "选文", "迁移")
    sync = []

    def model(messages):
        sync.append(messages)
        return GOOD if "reference" in messages[-1]["content"] else "请注意适用条件。"

    monkeypatch.setattr(adapters, "chat_text", model)
    selection = dict(node_id=first, selection="极限")
    section = dict(source_id=course["source_id"], node_id=first)
    sid = course["source_id"]
    detail = client.get(f"/v3/sources/{sid}", headers=A).json()
    ask_data = dict(section, text="解释", input="text", quote="", anchor=dict(
        v=1, type="video", start_ms=0, clock="manual", snapshot_hash=detail["video_hash"]))
    with client.websocket_connect("/ws/tutor/test", headers=A) as ws:
        old = dict(text="导数是什么", seconds=1)
        assert "error" not in ask(ws, old, "old", "user_utterance")[-1]
        assert ask(ws, ask_data, "ask")[-1]["source"] == "model"
        assert ask(ws, section, "end", "section_end")[-1]["source"] == "model"
        send(ws, selection, "l3", "text_selected")
        assert ws.receive_json()["type"] == "note_diff_preview"
        assert ask(ws, selection, "l3", "text_selected")[-1]["error"] == "duplicate_turn"
        assert get(client)["ai_used"] == 4
        diff = f"/nodes/{first}/diff"
        assert client.post(diff, headers=A, json={"selection": "极限"}).status_code == 200
        recall = dict(node_id=second, input="text", answer="直观的变化率")
        assert client.post("/v3/recalls", headers=A, json=recall).json()["grader"] == "model"
        assert client.post(f"/reviews/{third}/rate", headers=A, json=session).status_code == 200
        assert request(client, "checkin", quiz)["passed"]
        assert len(sync) + len(calls) == get(client)["ai_used"] == 8
        for turn, event, data in [("v", "user_utterance", old), ("s", "section_end", section),
                                  ("q", "study_ask", dict(ask_data, input="voice", seconds=3)),
                                  ("l", "text_selected", selection)]:
            assert ask(ws, data, turn, event)[-1]["error"] == "ai_quota"
    quota(client.post(f"/reviews/{first}/rate", headers=A, json=session), "ai")
    quota(client.post("/v3/recalls", headers=A, json=recall), "ai")
    quota(client.post(diff, headers=A, json={"selection": "极限"}), "ai")
    assert client.get("/me", headers=A).json()["voice_used_sec"] == 3
    assert len(sync) + len(calls) == get(client)["ai_used"] == 8
    assert client.get("/v3/entitlements", headers=B).json()["ai_used"] == 0
    assert client.get("/v3/search?q=导数", headers=A).json()["hits"]
    assert client.post(f"/reviews/{first}/rate", headers=A, json={"rating": 3}).status_code == 200
    assert get(client)["ai_used"] == 8


def test_local_generation_and_bm25_remain_available_at_zero(client, monkeypatch):
    monkeypatch.setitem(entitlements.LIMITS, "free", (0, 10_000))
    data = import_course(client).json()
    nid = data["nodes"][0]["node_id"]
    grant("pro_month", -1)
    monkeypatch.setattr(adapters, "embedding_similarities", lambda *_: pytest.fail("free search left the device"))
    assert client.get("/v3/search?q=极限", headers=A).json()["hits"]
    assert client.post(f"/nodes/{nid}/diff", headers=A, json={"selection": "极限"}).status_code == 200
    with client.websocket_connect("/ws/tutor/test", headers=A) as ws:
        assert ask(ws, dict(source_id=data["source_id"], node_id=nid), "q", "section_end")[-1]["source"] == "local"
    recall = dict(node_id=nid, answer="举例", input="text")
    assert client.post("/v3/recalls", headers=A, json=recall).json()["grader"] == "local"
    assert get(client)["ai_used"] == 0


def test_open_ended_last_chapter_no_fake_duration(client):
    video = client.post("/v3/sources", headers=A, json=dict(
        kind="video", url=YT, text="00:00 序言\n00:05 正文")).raise_for_status().json()
    patch(client, mode="strict", source_ids=[video["source_id"]])
    item, = request(client, "today")["items"]
    assert item["from"] == 0 and item["to"] == 5000
