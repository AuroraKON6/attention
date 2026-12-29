"""OpenAI wire formats, turn cancellation, mouth timing, grading and LiveKit identity."""

import asyncio
import base64
import hashlib
import hmac
import json
import time

import httpx
import pytest

from conftest import PausedSSE, upstream
from lumina import adapters, reviews, tutor


def sse(*events):
    body = ": ping\r\n\r\n" + "".join(f"data: {event}\r\n\r\n" for event in events)
    return httpx.Response(200, headers={"Content-Type": "text/event-stream; charset=utf-8"}, text=body)


def delta(content):
    return json.dumps({"choices": [{"delta": {"content": content}}]}, ensure_ascii=False)


def test_role_usage_space_and_done(monkeypatch):
    upstream(monkeypatch, sse("", '{"choices":[{"delta":{"role":"assistant"}}]}', delta(None),
                              delta("你"), delta(" "), delta("好"), '{"choices":[]}', "[DONE]", "ignored"))

    async def read():
        return [text async for text in adapters.stream_chat_text("问", adapters.llm_config())]

    assert asyncio.run(read()) == ["你", " ", "好"]


@pytest.mark.parametrize("failure", [
    httpx.Response(429), httpx.Response(200, json={"choices": []}),
    sse("[DONE]"), sse(delta(" "), "[DONE]"), sse(delta(42)), sse("not JSON"),
    sse(delta("首片"), '{"choices":[],"error":{"message":"failed"}}', "[DONE]"),
    sse('{"error":{"message":"failed"}}'), sse(delta("首片")), sse(delta("首片"), "bad"),
])
def test_bad_upstream_is_terminal_and_next_json_reply_works(client, monkeypatch, failure):
    text = "导数" * 100
    upstream(monkeypatch, failure, httpx.Response(200, json={"choices": [{"message": {"content": text}}]}))
    with client.websocket_connect("/ws/tutor/ws") as ws:
        for seq, turn in enumerate(("bad", "ok"), 1):
            ws.send_json({"session_id": "ws", "turn_id": turn, "seq": seq, "ts_ms": 1,
                          "type": "user_utterance", "payload": {"text": "解释导数", "seconds": 1}})
            pieces = []
            while True:
                frame = ws.receive_json()
                assert frame["turn_id"] == turn
                if frame["type"] == "tutor_reply":
                    payload = frame["payload"]
                    if payload["final"]:
                        break
                    pieces.append(payload["delta"])
            if turn == "bad":
                assert payload == {"final": True, "delta": "", "error": "upstream_failed"}
            else:
                assert payload == {"final": True, "delta": ""}
                assert len(pieces) > 1 and "".join(pieces) == text


def test_cancelling_while_writing_closes_suspended_generator(monkeypatch):
    async def run():
        sending = asyncio.Event()
        stream = PausedSSE()
        upstream(monkeypatch, stream)

        class Socket:
            async def send_json(self, frame):
                if frame["type"] == "avatar_viseme":
                    sending.set()
                    await asyncio.Future()

        state = tutor._State(Socket(), "user", "ws")
        state.turn_id = "turn"
        state.settled["turn"] = False
        user = {"avatar_json": '{"persona":{"style":"warm","name":"Ada"}}'}
        task = state.task = asyncio.create_task(tutor._produce(state, "turn", user, "问", None, False, adapters.llm_config()))
        await asyncio.wait_for(sending.wait(), 1)
        await asyncio.wait_for(state.interrupt("turn", time.monotonic()), 1)
        assert task.cancelled() and stream.closed.is_set()
        assert not stream.waiting.is_set()  # downstream blocked before reading the next token

    asyncio.run(run())


def test_visemes_cjk_latin_pause_and_chunk_independence():
    async def collect(pieces):
        frames = []

        class Socket:
            async def send_json(self, frame):
                if frame["type"] == "avatar_viseme":
                    frames.append(frame["payload"])

        state = tutor._State(Socket(), "u", "s")
        offset = 0
        for piece in pieces:
            offset = await tutor._speak(state, "t", piece, offset)
        return frames

    text = "阿衣乌鹅哦。A I U E O!"
    frames = asyncio.run(collect([text]))
    assert frames == asyncio.run(collect(list(text)))
    assert [f["viseme"] for f in frames] == ["aa", "ih", "ou", "ee", "oh"] * 2
    assert frames[0]["offset_ms"] == 0
    assert all(70 <= f["duration_ms"] <= 200 for f in frames)
    gaps = [b["offset_ms"] - a["offset_ms"] - a["duration_ms"] for a, b in zip(frames, frames[1:])]
    assert min(gaps) >= 0 and gaps[4] >= 200


@pytest.mark.parametrize("reference,spoken", [
    ("导数是变化率", "导数不是变化率"),
    ("注意力需要除以 √d_k", "注意力不需要除以 √d_k"),
    ("注意力需要除以 √d_k", "注意力无需除以 √d_k"),
    ("导数能反映变化率", "导数不能反映变化率"),
    ("函数会收敛", "函数不会收敛"),
    ("函数会收敛", "相反，函数会收敛"),
    ("分母不能为零", "分母能为零"),
    ("甲不能积分，乙能求导", "甲能积分，乙不能求导"),
    ("X is positive", "X is not positive"),
])
def test_polarity_reversals_never_count_as_mastered(reference, spoken):
    assert reviews.band(reviews.quality(reference, spoken)) <= 2
    assert reviews.quality(reference, reference) == 1


def test_concept_weights_and_irrelevant_negation():
    assert reviews.quality("导数：变化", "导数") > reviews.quality("导数：变化", "变化")
    assert reviews.quality("除以 √d_k", "d_k") > reviews.quality("除以 √d_k", "除以")
    assert reviews.quality("导数是变化率", "我不会背，导数是变化率") == 1
    assert reviews.quality("导数是变化率", "完全无关") == 0
    assert reviews.quality("导数是变化率", "") == 0


def test_voice_livekit_user_grant_and_signature(client, monkeypatch):
    monkeypatch.setenv("LIVEKIT_URL", "wss://rtc.invalid")
    monkeypatch.setenv("LIVEKIT_API_KEY", "offline-key")
    secret = "offline-testing-secret-0123456789"
    monkeypatch.setenv("LIVEKIT_API_SECRET", secret)
    start = int(time.time())
    response = client.post("/reviews/voice", headers={"X-User-Id": "student"})
    assert response.status_code == 201
    voice = response.json()
    assert voice["livekit_url"] == "wss://rtc.invalid"
    token = voice["livekit_token"]
    assert "=" not in token
    header, payload, signature = token.split(".")
    signed = (header + "." + payload).encode()
    expected = hmac.new(secret.encode(), signed, hashlib.sha256).digest()
    assert hmac.compare_digest(expected, base64.urlsafe_b64decode(signature + "=="))
    assert json.loads(base64.urlsafe_b64decode(header + "==")) == {"alg": "HS256", "typ": "JWT"}
    claims = json.loads(base64.urlsafe_b64decode(payload + "=="))
    assert claims["iss"] == "offline-key" and claims["sub"] == "student"
    assert claims["video"] == {"room": "lumina-student", "roomJoin": True}
    assert start <= claims["nbf"] <= int(time.time()) < claims["exp"] == claims["nbf"] + 3600
