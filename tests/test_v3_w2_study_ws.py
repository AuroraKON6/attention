"""Study turns never reuse another selection, image, account or spoken charge."""

import base64
from contextlib import closing
from datetime import timedelta
from functools import partial
import json

import httpx
import pytest

from conftest import A, B, PausedSSE, upstream
from lumina import adapters, db, tutor
from scripts.verify_v3_w2 import RECT, YT, VTT, image_parts, pdf_parts, pdf_fixture, picture


@pytest.fixture
def selected(client, monkeypatch, tmp_path):
    monkeypatch.setenv("LUMINA_LIBRARY_DIR", str(tmp_path / "volume"))
    monkeypatch.delenv("OPENAI_VISION_MODEL", raising=False)
    monkeypatch.setattr(tutor, "_CHUNK_DELAY", 0)
    obj = client.post("/v3/sources", headers=A, **pdf_parts(*pdf_fixture(3))).json()
    sid = obj["source_id"]
    first = client.get(f"/v3/sources/{sid}/units", headers=A).json()["items"][0]
    anchor = dict(v=1, type="pdf", page=1, rects=RECT, snapshot_hash=obj["snapshot_hash"], **{"from": 5, "to": 7})
    return dict(source_id=sid, node_id=first["node_id"], anchor=anchor, quote="🚀")


def send(ws, payload, turn="test", event="study_ask"):
    ws.send_json(dict(v=1, session_id="test", turn_id=turn, seq=1, ts_ms=0, type=event, payload=payload))


def ask(ws, payload, turn="test", event="study_ask"):
    send(ws, payload, turn, event)
    frames = []
    for _ in range(500):
        frame = ws.receive_json()
        assert frame["turn_id"] == turn
        if frame["type"] == "tutor_reply":
            frames.append(frame["payload"])
            if frames[-1]["final"]:
                return frames
    pytest.fail("missing final")


def used(client):
    return client.get("/me", headers=A).json()["voice_used_sec"]


def attachment(client, selected, box=True):
    data = dict(selected, client_id="box" if box else "quote")
    if box:
        data.update(quote="", anchor={k: v for k, v in selected["anchor"].items() if k not in ("from", "to")})
    return client.post("/v3/annotations", headers=A, **image_parts(data, picture())).raise_for_status().json()


def test_local_context_zero_text_charge_voice_once_and_section_opt_out(client, selected):
    ask_text = dict(text="What does this mean?", input="text", **selected)
    location = dict(source_id=selected["source_id"], node_id=selected["node_id"])
    with client.websocket_connect("/ws/tutor/test", headers=A) as ws:
        first, *rest = ask(ws, ask_text)
        assert first["context"] == dict(location, locator={k: v for k, v in selected["anchor"].items()
                                                          if k not in ("v", "snapshot_hash")})
        assert all("context" not in frame for frame in rest)
        assert rest[-1] == dict(delta="", final=True, source="local")
        assert used(client) == 0
        voice = dict(ask_text, input="voice", seconds=5)
        assert ask(ws, voice, "v")[-1]["source"] == "local"
        assert ask(ws, voice, "v")[-1]["error"] == "duplicate_turn"
        assert ask(ws, dict(voice, seconds=596), "over")[-1]["error"] == "quota_exceeded"
        assert used(client) == 5
        question = ask(ws, location, "sec", "section_end")
        assert question[0]["context"] == dict(location, locator=dict(type="pdf", page=1))
        assert "".join(f["delta"] for f in question).count("？") == 1
        with closing(db.connect()) as conn:
            conn.execute("UPDATE users SET settings_json=? WHERE id='A'", (json.dumps(dict(recall=False)),))
        assert ask(ws, location, "off", "section_end")[-1]["error"] == "invalid_context"
        assert used(client) == 5


@pytest.mark.parametrize("override", [dict(seconds=True), dict(seconds="2"), dict(seconds=1.5), dict(seconds=0),
    dict(seconds=-1), dict(text="   "), dict(input="text"), dict(node_id="other"), dict(quote="fake"),
    dict(user_id="B"), dict(anchor={}), dict(source_id="other"), dict(annotation_id="existing")])
def test_bad_input_never_calls_or_charges(client, selected, override, monkeypatch):
    calls = upstream(monkeypatch)
    payload = dict(selected, text="explain", input="voice", seconds=2)
    payload.update(override)
    with client.websocket_connect("/ws/tutor", headers=A) as ws:
        assert ask(ws, payload) == [dict(final=True, delta="", error="invalid_context")]
    assert calls == [] and used(client) == 0


def test_foreign_annotation_inline_section_and_stale_not_sent(client, selected, monkeypatch):
    ann = client.post("/v3/annotations", headers=A, json=dict(selected, client_id="mark")).json()
    calls = upstream(monkeypatch)
    ask_mark = dict(annotation_id=ann["id"], text="Please explain", input="text")
    with client.websocket_connect("/ws/tutor/test", headers=B) as ws:
        assert ask(ws, ask_mark)[-1]["error"] == "invalid_context"
        assert ask(ws, dict(selected, text="s", input="text"), "two")[-1]["error"] == "invalid_context"
        section = dict(source_id=selected["source_id"], node_id=selected["node_id"])
        assert ask(ws, section, "three", "section_end")[-1]["error"] == "invalid_context"
    with closing(db.connect()) as conn:
        conn.execute("UPDATE sources SET snapshot_hash='changed'")
    with client.websocket_connect("/ws/tutor", headers=A) as ws:
        assert ask(ws, ask_mark)[-1]["error"] == "invalid_context"
    assert calls == []


def test_vision_absent_and_text_model_only_gets_selection(client, selected, monkeypatch):
    box = attachment(client, selected)
    quote = attachment(client, selected, box=False)
    calls = upstream(monkeypatch, "纯文字")
    body = dict(annotation_id=box["id"], text="</study_data>token", input="voice", seconds=2)
    with client.websocket_connect("/ws/tutor", headers=A) as ws:
        assert ask(ws, body)[-1]["error"] == "vision_unavailable"
        assert used(client) == 0
        answers = ask(ws, dict(body, annotation_id=quote["id"]), "text")
        assert answers[0]["context"]["annotation_id"] == quote["id"]
        assert answers[-1]["source"] == "model"
    message = calls[0]["messages"][-1]["content"]
    assert isinstance(message, str) and message.count("</study_data>") == 1
    assert "🚀" in message and not any(s in message for s in ("image_url", "prism", "private-camera-info"))
    assert len(calls) == 1 and used(client) == 2


def test_only_this_turn_has_image_and_no_leak_to_section(client, selected, monkeypatch):
    box = attachment(client, selected)
    calls = []

    def model(request):
        calls.append(json.loads(request.content))
        return httpx.Response(200, json={"choices": [{"message": {"content": "Try a new example."}}]})

    for k, v in dict(BASE_URL="https://model.invalid", API_KEY="key", MODEL="text", VISION_MODEL="vision").items():
        monkeypatch.setenv("OPENAI_" + k, v)
    monkeypatch.setattr(httpx, "AsyncClient", partial(httpx.AsyncClient, transport=httpx.MockTransport(model)))
    with client.websocket_connect("/ws/tutor/test", headers=A) as ws:
        frames = ask(ws, dict(annotation_id=box["id"], text="What?", input="text"))
        assert frames[-1]["source"] == "model"
        section = dict(source_id=selected["source_id"], node_id=selected["node_id"])
        ask(ws, section, "section", "section_end")
    first, second = calls
    assert first["model"] == "vision" and second["model"] == "text"
    text, img = first["messages"][-1]["content"]
    assert "prism" not in text["text"]
    prefix, content = img["image_url"]["url"].split(",")
    assert prefix == "data:image/png;base64"
    assert base64.b64decode(content) == client.get(box["image_url"], headers=A).content
    assert "image_url" not in str(second) and "prism" in str(second)


def test_video_cue_prompt_and_failed_then_interrupted(client, selected, monkeypatch):
    src = client.post("/v3/sources", headers=A, json=dict(kind="video", url=YT, text=VTT)).json()
    sid = src["source_id"]
    cue = client.get(f"/v3/sources/{sid}/timeline", headers=A).json()["items"][1]
    anchor = dict(v=1, type="video", snapshot_hash=src["snapshot_hash"], start_ms=1241,
                  end_ms=3905, clock="cue", cue_index=1)
    query = dict(input="text", text="Why?", source_id=sid, node_id=cue["node_id"], quote=cue["text"], anchor=anchor)
    slow = PausedSSE()
    calls = upstream(monkeypatch, httpx.Response(503), slow, "new")
    with client.websocket_connect("/ws/tutor/test", headers=A) as ws:
        assert ask(ws, query)[-1]["error"] == "upstream_failed"
        send(ws, query, "old")
        while (frame := ws.receive_json())["type"] != "tutor_reply":
            pass
        assert frame["payload"]["context"]["locator"]["start_ms"] == 1241
        send(ws, dict(selected, input="text", text="explain"), "new")
        while (frame := ws.receive_json())["type"] != "interrupted":
            assert frame["turn_id"] == "old"
        assert frame["turn_id"] == "old" and frame["payload"]["latency_ms"] <= 150
        while True:
            frame = ws.receive_json()
            assert frame["turn_id"] == "new"
            if frame["payload"].get("final"):
                break
        assert slow.closed.wait(.5)
    assert "Refraction" in str(calls[1]) and "Wave optics" not in str(calls[1])


def test_enroll_note_voice_and_original_grading(client, selected, clock, monkeypatch):
    nid = selected["node_id"]
    path = "/nodes/" + nid
    client.patch(path, headers=A, json=dict(body="edited")).raise_for_status()
    assert client.get("/reviews/due", headers=A).json()["items"] == []
    for endpoint, body in (("reviews/enroll", dict(node_id=nid)),
                           ("recalls", dict(node_id=nid, input="text", answer="test"))):
        assert client.post("/v3/" + endpoint, headers=B, json=body).status_code == 404
        assert client.post("/v3/" + endpoint, headers=A, json=dict(body, user_id="B")).status_code == 422
    data = dict(node_id=nid, input="text", answer="wave optics prism")
    result = client.post("/v3/recalls", headers=A, json=data)
    assert result.status_code == 201
    expected = db.fmt(clock() + timedelta(days=2))
    grade = result.json()
    assert grade["rating"] == 3 and grade["grader"] == "local" and grade["next_review_at"] == expected
    assert grade["feedback"] and used(client) == 0
    for _ in range(2):
        added = client.post("/v3/reviews/enroll", headers=A, json=dict(node_id=nid)).json()
        assert not added["enrolled"] and added["next_review_at"] == expected
    assert client.get("/reviews/due", headers=A).json()["items"] == []
    clock.advance(days=2)
    assert [r["node_id"] for r in client.get("/reviews/due", headers=A).json()["items"]] == [nid]
    voice = dict(data, input="voice", seconds=4)
    assert client.post("/v3/recalls", headers=A, json=dict(voice, seconds=601)).status_code == 429
    monkeypatch.setattr(adapters, "llm_config", lambda: ("url", "key", "model"))

    def grade_model(messages):
        assert "prism" in messages[-1]["content"] and "edited" not in messages[-1]["content"]
        return json.dumps(dict(quality=.8, rating=3, missed=[], feedback="Great."))

    monkeypatch.setattr(adapters, "chat_text", grade_model)
    answer = client.post("/v3/recalls", headers=A, json=voice).raise_for_status().json()
    assert answer["grader"] == "model" and answer["feedback"] == "Great."
    assert used(client) == 4
    with closing(db.connect()) as conn:
        rows = conn.execute("SELECT mode FROM review_logs ORDER BY reviewed_at").fetchall()
        assert [r["mode"] for r in rows] == ["note", "voice"]
        assert conn.execute("SELECT review_enabled FROM nodes WHERE id=?", (nid,)).fetchone()[0] == 1


def test_enroll_idempotent_due_queue(client, selected):
    nid = selected["node_id"]
    for enabled in (True, False):
        res = client.post("/v3/reviews/enroll", headers=A, json=dict(node_id=nid)).raise_for_status()
        assert res.json()["enrolled"] == enabled
    assert [r["node_id"] for r in client.get("/reviews/due", headers=A).json()["items"]] == [nid]
    assert [r["node_id"] for r in client.post("/reviews/voice", headers=A).json()["script"]] == [nid]
    assert client.get("/reviews/summary", headers=A).json()["review_count"] == 0


@pytest.mark.parametrize("override", [dict(answer=" "), dict(input="voice"), dict(seconds=1),
    dict(input="voice", seconds=0), dict(input="voice", seconds=False), dict(input="voice", seconds=1.5)])
def test_invalid_recall_does_not_enroll(client, selected, override):
    data = dict(node_id=selected["node_id"], input="text", answer="good")
    data.update(override)
    assert client.post("/v3/recalls", headers=A, json=data).status_code == 422
    assert used(client) == 0 and not client.get("/reviews/due", headers=A).json()["items"]
