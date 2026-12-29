import asyncio
import json
import threading
from datetime import datetime, timedelta
from functools import partial

import httpx
import pytest
from fastapi.testclient import TestClient

from lumina import db, notes, reviews
from lumina.app import create_app

ADAPTER_ENV = (
    "LUMINA_DATABASE_URL", "LUMINA_JWT_SECRET",
    "OPENAI_EMBEDDING_MODEL", "OPENAI_VISION_MODEL", "LUMINA_BILIBILI_PUBLIC_META",
    "DASHSCOPE_API_KEY", "DASHSCOPE_BASE_URL", "BAILIAN_API_KEY", "BAILIAN_CHAT_MODEL",
    "BAILIAN_TTS_URL", "BAILIAN_TTS_MODEL", "BAILIAN_TTS_API_KEY", "BAILIAN_VISION_MODEL",
    "BAILIAN_EMBEDDING_MODEL",
    "OPENAI_BASE_URL", "OPENAI_API_KEY", "OPENAI_MODEL", "LUMINA_SUBTITLE_ENDPOINT",
    "LIVEKIT_URL", "LIVEKIT_API_KEY", "LIVEKIT_API_SECRET",
)
A = {"X-User-Id": "A"}
B = {"X-User-Id": "B"}


class PausedSSE(httpx.AsyncByteStream):
    """Hold an HTTP response open before or after its first token."""
    def __init__(self, first="好"):
        self.first = first
        self.waiting, self.closed = threading.Event(), threading.Event()
        self.resume = asyncio.Event()

    async def __aiter__(self):
        if self.first:
            data = json.dumps({"choices": [{"delta": {"content": self.first}}]})
            yield f"data: {data}\n\n".encode()
        self.waiting.set()
        await asyncio.wait_for(self.resume.wait(), 3)
        yield b"data: [DONE]\n\n"

    async def aclose(self):
        self.closed.set()


def upstream(monkeypatch, *responses):
    """Exercise the configured streaming adapter, replacing only the HTTP transport."""
    for name, value in zip(("BASE_URL", "API_KEY", "MODEL"), ("https://llm.invalid/v1/", "key", "m")):
        monkeypatch.setenv("OPENAI_" + name, value)
    replies, calls = iter(responses), []

    def handle(request):
        assert request.method == "POST" and request.url.path == "/v1/chat/completions"
        assert request.headers["Authorization"] == "Bearer key"
        body = json.loads(request.content)
        assert body["model"] == "m" and body["stream"] is True
        assert [m["role"] for m in body["messages"]] in (["user"], ["system", "user"])
        calls.append(body)
        response = next(replies)
        if isinstance(response, str):
            return httpx.Response(200, json={"choices": [{"message": {"content": response}}]})
        if isinstance(response, PausedSSE):
            return httpx.Response(200, headers={"Content-Type": "text/event-stream"}, stream=response)
        return response

    monkeypatch.setattr(httpx, "AsyncClient", partial(httpx.AsyncClient, transport=httpx.MockTransport(handle)))
    return calls


class Clock:
    def __init__(self) -> None:
        self.moment = datetime(2026, 1, 10, 9, 0, 0)

    def __call__(self) -> datetime:
        return self.moment

    def advance(self, days: int = 0, seconds: int = 0) -> None:
        self.moment += timedelta(days=days, seconds=seconds)


@pytest.fixture
def clock(monkeypatch):
    fixed = Clock()
    monkeypatch.setattr(db, "now", fixed)
    return fixed


@pytest.fixture(autouse=True)
def _clean_process_state(monkeypatch):
    for name in ADAPTER_ENV:
        monkeypatch.delenv(name, raising=False)
    for name in ("NO_PROXY", "no_proxy"):
        monkeypatch.setenv(name, "127.0.0.1,localhost")
    notes._PREVIEWS.clear()
    reviews._SESSIONS.clear()
    yield
    notes._PREVIEWS.clear()
    reviews._SESSIONS.clear()


@pytest.fixture
def client(tmp_path, monkeypatch, clock):
    monkeypatch.setenv("LUMINA_DB", str(tmp_path / "lumina.sqlite3"))
    with TestClient(create_app()) as test_client:
        yield test_client


COURSE = {
    "kind": "course",
    "title": "公开课：极限与导数",
    "url": "https://courses.example.com/math/limits?lesson=1#part",
    "text": (
        "[0-30] 极限：函数趋近的值。asymptote 局部\n"
        "[30-60] 导数：变化率。derivative 瞬时\n"
        "[60-90] 积分：面积累积。integral 累加"
    ),
    "requires": {"1": ["极限", "概率论"]},
    "vod_manifest_url": "https://vod.example.com/manifests/limits.m3u8",
}


def import_course(client, headers=A, **overrides):
    payload = {**COURSE, **overrides}
    return client.post("/sources", headers=headers, json=payload)


def private_note(client, headers=A, title="私人讲义 sigil"):
    return client.post("/sources", headers=headers, json={
        "kind": "markdown",
        "title": title,
        "text": "我的私人笔记：极限的直觉。局部近似与切线。\n\n第二段：导数就是瞬时变化率。",
    })
