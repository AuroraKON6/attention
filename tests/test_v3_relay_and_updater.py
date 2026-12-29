"""Desktop loopback, relay and publishing contracts. No real provider credentials or calls."""
import asyncio
from base64 import b64encode
from hashlib import sha256
from io import BytesIO
import json
import os
from pathlib import Path
import secrets
import socket
import subprocess
import sys
import time
from urllib.parse import urlsplit

from fastapi.testclient import TestClient
import httpx
from PIL import Image
import pytest

from lumina import adapters, bailian_ai, studio_media

ROOT = Path(__file__).resolve().parents[1]
CHAT = "/relay/compatible-mode/v1/chat/completions"
EMBED = "/relay/compatible-mode/v1/embeddings"
TTS = "/relay" + bailian_ai._SPEECH_SYNTH
IMAGE = "/relay" + bailian_ai._NATIVE
CAPS = "/relay/capabilities"
MODEL = "qwen3.8-flash"
TOKEN, KEY, SPEECH_KEY = (secrets.token_urlsafe(28) for _ in range(3))
AUTH = {"Authorization": "Bearer " + TOKEN}
BODY = dict(model=MODEL, messages=[dict(role="user", content="问")])
VOICE = dict(model="qwen-audio-3.0-tts-plus", input=dict(text="读", voice="longanlingxin"))
PAINT = dict(model="qwen-image-3.0-pro", input=dict(messages=[dict(role="user", content=[dict(text="画")])]))
GATEWAY = "https://token-plan.gateway.invalid"
OSS = "http://fixture.oss-cn-beijing.aliyuncs.com/file?signature=private"


@pytest.fixture(autouse=True)
def clean(monkeypatch):
    for key in os.environ:
        if key.startswith(("ATTENTION_", "BAILIAN_", "DASHSCOPE_", "OPENAI_")):
            monkeypatch.delenv(key)


def test_client_gateway_and_legacy(monkeypatch):
    monkeypatch.setenv("DASHSCOPE_API_KEY", KEY)
    monkeypatch.setenv("ATTENTION_RELAY_TOKEN", TOKEN)
    monkeypatch.setenv("BAILIAN_CHAT_MODELS", TOKEN + ",qwen-max")
    assert TOKEN not in str(bailian_ai.capabilities())
    for bad in ("file:///tmp", "https://", "http://foo:bad", "http://user:pass@host", "https://host?url=x",
                "https://%00/", "http://server\\@host", "https://my host"):
        monkeypatch.setenv("ATTENTION_RELAY_URL", bad)
        assert bailian_ai.settings().key == KEY
    monkeypatch.delenv("BAILIAN_CHAT_MODELS")
    monkeypatch.setenv("BAILIAN_TTS_API_KEY", SPEECH_KEY)
    monkeypatch.setenv("BAILIAN_TTS_URL", "https://else.invalid")
    monkeypatch.setenv("ATTENTION_RELAY_URL", "http://localhost:8814///")
    cfg = bailian_ai.settings()
    assert cfg.provider == "bailian" and cfg.key == cfg.speech_key == TOKEN
    assert cfg.speech_url == "http://localhost:8814" + TTS and cfg.speech_model == VOICE["model"]
    assert cfg.image_model == PAINT["model"]
    assert cfg.base == "http://localhost:8814/relay/compatible-mode/v1"
    assert adapters.llm_config() == adapters.vision_config() == (cfg.base, TOKEN, MODEL)
    assert [x["id"] for x in cfg.chat_models] == [m for m, _ in bailian_ai._PLAN]
    assert TOKEN not in str(bailian_ai.capabilities())
    assert bailian_ai.settings(relay=False).key == KEY


@pytest.fixture
def gateway(monkeypatch, tmp_path):
    from lumina import relay
    monkeypatch.setenv("ATTENTION_UPDATES_DIR", str(tmp_path / "updates"))
    monkeypatch.setenv("ATTENTION_RELAY_TOKEN", TOKEN)
    monkeypatch.setenv("ATTENTION_RELAY_URL", "http://testserver")
    monkeypatch.setenv("DASHSCOPE_API_KEY", KEY)
    monkeypatch.setenv("DASHSCOPE_BASE_URL", GATEWAY + "/compatible-mode/v1")
    monkeypatch.setenv("BAILIAN_TTS_API_KEY", SPEECH_KEY)
    monkeypatch.setenv("BAILIAN_EMBEDDING_MODEL", "embed")
    relay._window.clear()
    queue, calls = [], []

    def upstream(req):
        calls.append(req)
        assert queue, f"Unexpected request to {req.url.host}"
        if req.method == "GET":
            assert "authorization" not in req.headers
        else:
            assert str(req.url).startswith(GATEWAY + "/")
            expected = os.environ.get(
                "BAILIAN_TTS_API_KEY" if req.url.path == bailian_ai._SPEECH_SYNTH else "DASHSCOPE_API_KEY")
            assert req.headers["authorization"] == "Bearer " + expected
        return queue.pop(0)

    client = httpx.AsyncClient
    monkeypatch.setattr(relay, "_client", lambda: client(transport=httpx.MockTransport(upstream)))
    with TestClient(relay.app) as api:
        yield api, queue, calls


def test_auth_health_and_unconfigured(gateway, monkeypatch):
    api, _, _ = gateway
    health = "/relay/health"
    body = api.get(health).json()
    assert {k: body[k] for k in ("ok", "service", "configured", "provider")} == dict(ok=True, service="attention-relay", configured=True, provider="bailian") and body["limits"] == {"concurrent": 8, "rate_per_minute": 120}
    assert set(body) == {"ok", "service", "configured", "provider", "active", "rejected", "upstream_latency_ms", "limits"} and all(isinstance(body["rejected"][k], int) for k in ("concurrency", "rate"))
    for path in (CHAT, EMBED, TTS, IMAGE, CAPS, "/relay/unknown", "/relay/temp-image/id"):
        assert api.post(path).status_code == 401
        assert api.get(path).status_code == 401
        assert api.get(path, headers={"Authorization": "Bearer wrong"}).status_code == 401
    assert api.get(CAPS, headers=[*AUTH.items(), *AUTH.items()]).status_code == 401
    caps = api.get(CAPS, headers=AUTH).raise_for_status()
    assert len(caps.json()["models"]) == 8 and caps.json()["image_enabled"] and caps.json()["tts_enabled"]
    assert all(secret not in caps.text for secret in (TOKEN, KEY, SPEECH_KEY))
    monkeypatch.setenv("ATTENTION_RELAY_TOKEN", "   ")
    assert not api.get(health).json()["configured"]
    res = api.post(CHAT, headers=AUTH, json=BODY)
    assert res.status_code == 503 and res.json()["detail"] == "relay_unconfigured"


@pytest.mark.parametrize(("path", "limit"), [(CHAT, 2048), (EMBED, 2048), (TTS, 32), (IMAGE, 64)])
def test_body_and_models(gateway, path, limit):
    api, _, calls = gateway
    for model in ("wrong", None, []):
        res = api.post(path, headers=AUTH, json={"model": model})
        assert res.status_code == 422 and res.json() == {"detail": "invalid_model"}
    assert api.post(path, headers=AUTH, content=b"x" * (limit * 1024 + 1)).status_code == 413
    headers = {**AUTH, "Content-Length": str(limit * 1024 + 1)}
    assert api.post(path, headers=headers, content=b"{}").status_code == 413
    chunks = iter([b"x" * (limit * 1024), b"x"])
    assert api.post(path, headers=AUTH, content=chunks).status_code == 413
    assert not calls


def test_vision_and_no_client_upstream(gateway):
    api, queue, calls = gateway
    for key in ("url", "base_url", "upstream", "api_key", "proxy"):
        assert api.post(CHAT, headers=AUTH, json={**BODY, key: "http://localhost/"}).status_code == 422
    vision = dict(model=MODEL, messages=[dict(role="user", content="看")])
    adapters.attach_image(vision["messages"], b"png", "image/png")
    assert api.post(CHAT, headers=AUTH, json={**vision, "model": "auto"}).status_code == 422
    queue.append(httpx.Response(200, json={"choices": []}))
    assert api.post(CHAT, headers=AUTH, json=vision).status_code == 200
    vision["messages"][0]["content"][1]["image_url"]["url"] = "http://localhost/"
    assert api.post(CHAT, headers=AUTH, json=vision).status_code == 422
    assert len(calls) == 1


def test_json_embeddings_and_redaction(gateway):
    api, queue, calls = gateway
    queue.extend([httpx.Response(200, json={"choices": [{"message": {"content": "ok " + KEY + SPEECH_KEY}}]}),
                  httpx.Response(200, json={"data": [{"embedding": [1.5]}]}),
                  httpx.Response(401, json={"error": KEY})])
    res = api.post(CHAT, headers=AUTH, json=BODY).raise_for_status()
    assert "ok " in res.text and KEY not in res.text and SPEECH_KEY not in res.text
    assert json.loads(calls[0].content) == BODY
    res = api.post(EMBED, headers=AUTH, json={"model": "embed", "input": ["some text"]})
    assert res.json()["data"][0]["embedding"] == [1.5]
    assert calls[-1].url.path == EMBED.removeprefix("/relay")
    res = api.post(CHAT, headers=AUTH, json=BODY)
    assert res.status_code == 502 and KEY not in res.text


def event(content):
    data = {"choices": [{"delta": {"content": content}}]}
    return ("data: " + json.dumps(data) + "\n\n").encode()


class Pieces(httpx.AsyncByteStream):
    def __init__(self, stall=False):
        self.closed = False
        self.stall = stall

    async def __aiter__(self):
        yield event("first!")
        if self.stall:
            await asyncio.Event().wait()
        yield event(KEY[:9])
        yield event(KEY[9:] + SPEECH_KEY)[:22]
        yield event(KEY[9:] + SPEECH_KEY)[22:]
        yield b"data: [DONE]\n\n"

    async def aclose(self):
        self.closed = True


def test_stream_to_vibe_and_studio_adapter(gateway, monkeypatch):
    from lumina import relay
    _, queue, calls = gateway
    chunks = Pieces()
    queue.append(httpx.Response(200, stream=chunks, headers={"Content-Type": "text/event-stream"}))
    client = httpx.AsyncClient
    monkeypatch.setattr(httpx, "AsyncClient", lambda **kw: client(transport=httpx.ASGITransport(app=relay.app)))

    async def consume():
        return "".join([part async for part in adapters.stream_chat_text("问", adapters.llm_config())])

    result = asyncio.run(consume())
    assert chunks.closed and json.loads(calls[0].content)["stream"]
    assert "first!" in result and KEY not in result and SPEECH_KEY not in result and KEY[:9] not in result


def test_case_insensitive_redaction_json_sse_and_media(gateway):
    from lumina import relay
    api, queue, _ = gateway
    mixed = KEY.swapcase() + " " + SPEECH_KEY.upper() + " " + TOKEN.upper()
    queue.append(httpx.Response(200, json={"choices": [{"message": {"content": mixed}}]}))
    res = api.post(CHAT, headers=AUTH, json=BODY).raise_for_status()
    assert "[redacted]" in res.text and all(k.lower() not in res.text.lower()
                                            for k in (KEY, SPEECH_KEY, TOKEN))

    class Mixed(httpx.AsyncByteStream):
        async def __aiter__(self):
            yield event("start " + KEY.upper()[:9])
            yield event(KEY.upper()[9:].swapcase() + " mid " + SPEECH_KEY.swapcase())
            yield event(TOKEN.swapcase() + " end")
            yield b"data: [DONE]\n\n"

    queue.append(httpx.Response(200, stream=Mixed(), headers={"Content-Type": "text/event-stream"}))
    out = api.post(CHAT, headers=AUTH, json={**BODY, "stream": True}).raise_for_status().text
    text = sse_text(out)
    assert "start" in text and "end" in text
    assert all(k.lower() not in out.lower() for k in (KEY, SPEECH_KEY, TOKEN, KEY[:9]))

    secret = "sk-sp-0123456789abcdef"
    for link in ("https://x.invalid/f?k=" + secret.upper(), "https://x.invalid/f?k=Sk-Sp-0123456789ABCDEF"):
        with pytest.raises(ValueError):
            asyncio.run(relay._download(None, "https://x.invalid/v1", link, {secret}))
    for data in (b"x" + secret.upper().encode(), b"x" + secret.swapcase().encode(), b"x.ALIYUNCS.COM/"):
        with pytest.raises(ValueError):
            relay._media(data, {secret}, False)


class Lines(httpx.AsyncByteStream):
    def __init__(self, lines):
        self.lines = list(lines)

    async def aiter_lines(self):
        for line in self.lines:
            yield line


def relay_stream(lines, keys):
    from lumina import relay

    async def collect():
        return [chunk async for chunk in relay._events(Lines(lines), keys)]

    return "".join(c if isinstance(c, str) else c.decode() for c in asyncio.run(collect()))


def sse_text(body):
    parts = []
    for line in body.splitlines():
        if line.startswith("data: ") and line != "data: [DONE]":
            for choice in json.loads(line[6:]).get("choices", []):
                parts.append((choice.get("delta") or {}).get("content") or "")
    return "".join(parts)


def line(payload):
    return "data: " + (payload if isinstance(payload, str) else json.dumps(payload))


def test_stream_flush_blocks_uppercase_key_prefixes():
    secret = "sk-sp-0123456789abcdef"
    keys = {secret}
    prefix = [line({"choices": [{"delta": {"content": "hello " + secret[:8].upper()}}]})]
    finish = line({"choices": [{"index": 0, "delta": {}, "finish_reason": "stop"}]})
    for body in (relay_stream(prefix + [finish], keys),
                 relay_stream(prefix + ["[DONE]"], keys),
                 relay_stream(prefix, keys)):
        assert "hello " in sse_text(body) and "[redacted]" in sse_text(body)
        assert "sk-sp-01" not in body.lower() and "sk-" not in body.lower()
    split = relay_stream([
        line({"choices": [{"delta": {"content": secret[:10].upper()}}]}),
        line({"choices": [{"delta": {"content": secret[10:].swapcase() + "!"}}]}),
        "[DONE]",
    ], keys)
    assert sse_text(split) == "[redacted]!" and "sk-sp" not in split.lower()
    single = relay_stream([
        line({"choices": [{"delta": {"content": "x " + secret.upper() + " " + secret.swapcase() + " y"}}]}),
        "[DONE]",
    ], keys)
    assert sse_text(single) == "x [redacted] [redacted] y" and "sk-sp" not in single.lower()


def test_stream_flush_preserves_normal_tail_and_missing_delta():
    keys = {"sk-sp-0123456789abcdef"}
    finish = line({"choices": [{"index": 0, "finish_reason": "stop"}]})
    thanks = line({"choices": [{"delta": {"content": "thanks"}}]})
    for lines in ([thanks, finish], [thanks]):
        body = relay_stream(lines, keys)
        assert sse_text(body) == "thanks" and "sk-" not in body.lower()
    body = relay_stream([line({"choices": [{"delta": {"content": "thank"}}]}),
                         line({"choices": [{"delta": {"content": "s"}}]}), finish], keys)
    assert sse_text(body) == "thanks"


def test_stream_finish_frame_tail_redaction_and_null_delta():
    keys = {"sk-sp-0123456789abcdef"}
    cases = [("hello sk-", "hello [redacted]"),
             ("hello SK-SP-01", "hello [redacted]"),
             ("key: sk-sp-0123456789abcde", "key: [redacted]")]
    for value, expected in cases:
        for reason in ("stop", "length"):
            body = relay_stream([line({"choices": [{"index": 0, "delta": {"content": value},
                                                     "finish_reason": reason}]})], keys)
            assert sse_text(body) == expected and "sk-" not in body.lower()
    null_finish = line({"choices": [{"index": 0, "delta": None, "finish_reason": "stop"}]})
    for prefix, expected in (("thanks", "thanks"), ("sk-sp-01", "[redacted]")):
        body = relay_stream([line({"choices": [{"delta": {"content": prefix}}]}), null_finish], keys)
        assert sse_text(body) == expected and "sk-" not in body.lower()
    spill = relay_stream([line({"choices": [{"delta": {"content": "sk-sp-01"}}]}),
                          line({"choices": [{"delta": {"content": " world"}, "finish_reason": "stop"}]})], keys)
    assert sse_text(spill) == "[redacted] world" and "sk-sp-01" not in spill.lower()


def test_disconnect_while_stalled(gateway):
    from lumina import relay
    _, queue, _ = gateway
    chunks = Pieces(stall=True)
    queue.append(httpx.Response(200, stream=chunks, headers={"Content-Type": "text/event-stream"}))

    async def simulate():
        first = asyncio.Event()
        body = json.dumps({**BODY, "stream": True}).encode()
        sent = False

        async def receive():
            nonlocal sent
            if not sent:
                sent = True
                return dict(type="http.request", body=body)
            await first.wait()
            return dict(type="http.disconnect")

        async def send(msg):
            if b"first!" in msg.get("body", b""):
                first.set()

        scope = dict(type="http", path=CHAT, method="POST", query_string=b"", scheme="http",
                     headers=[(b"authorization", ("Bearer " + TOKEN).encode())], asgi={"spec_version": "2.4"})
        await asyncio.wait_for(relay.app(scope, receive, send), 2)
        assert first.is_set() and chunks.closed

    asyncio.run(simulate())


def test_sliding_window_and_concurrency(gateway, monkeypatch):
    from lumina import relay
    api, queue, calls = gateway
    monkeypatch.setattr(relay, "RATE", 1)
    monkeypatch.setattr(relay, "CONCURRENT", 0)
    assert api.post(CHAT, headers=AUTH, json=BODY).status_code == 429
    monkeypatch.setattr(relay, "CONCURRENT", 1)
    now = [1000]
    monkeypatch.setattr(relay, "monotonic", lambda: now[0])
    for tick, status in ((1000, 200), (1059, 429), (1061, 200)):
        now[0] = tick
        queue.append(httpx.Response(200, json={}))
        assert api.post(CHAT, headers=AUTH, json=BODY).status_code == status
    assert len(calls) == 2
    monkeypatch.setenv("ATTENTION_RELAY_TOKEN", "rotated")
    assert api.get(CAPS, headers=AUTH).status_code == 401
    assert api.get(CAPS, headers={"Authorization": "Bearer rotated"}).status_code == 200
    monkeypatch.setenv("ATTENTION_RELAY_TOKEN", TOKEN)
    assert api.get(CAPS, headers=AUTH).status_code == 429


def test_tts_native_audio_and_oss(gateway):
    api, queue, calls = gateway
    wav = studio_media._wav(1, 2, 24000, [bytes(128)])
    queue.extend([httpx.Response(200, json={"output": {"audio": {"data": b64encode(wav).decode()}}}),
                  httpx.Response(200, json={"output": {"audio": {"url": OSS}}}),
                  httpx.Response(200, content=wav), httpx.Response(200, content=b"\xff\xfb\x90\x00" + bytes(413)),
                  httpx.Response(200, content=b"ID3sample"),
                  httpx.Response(200, content=b"ID3" + KEY.encode()), httpx.Response(200, content=b"invalid")])
    cfg = bailian_ai.settings()
    assert bailian_ai._synthesize(api, cfg, "读", cfg.speech_voice, False) == (wav, "audio/wav")
    res = api.post(TTS, headers=AUTH, json=VOICE)
    assert res.content == wav and calls[-1].url.scheme == "https"
    assert api.post(TTS, headers=AUTH, json=VOICE).headers["content-type"] == "audio/mpeg"
    for _ in range(3):
        assert api.post(TTS, headers=AUTH, json=VOICE).status_code == 502


def picture(url=OSS):
    return httpx.Response(200, json={"output": {"choices": [{"message": {"content": [{"image": url}]}}]}})


@pytest.mark.parametrize("link", ["file:///etc/hosts", "http://127.0.0.1/x", "https://evil.invalid/x",
                                  "https://user@foo.oss-cn-beijing.aliyuncs.com/x"])
def test_disallow_untrusted_media(gateway, link):
    api, queue, calls = gateway
    queue.extend([picture(link), httpx.Response(200, json={"output": {"audio": {"url": link}}})])
    assert api.post(IMAGE, headers=AUTH, json=PAINT).status_code == 502
    assert api.post(TTS, headers=AUTH, json=VOICE).status_code == 502
    assert len(calls) == 2


def test_studio_image_one_use_limit_expiry(gateway, monkeypatch):
    from lumina import relay
    api, queue, _ = gateway
    buf = BytesIO()
    Image.new("RGB", (8, 8)).save(buf, format="PNG")
    raw = buf.getvalue()
    now = [1000]
    monkeypatch.setattr(relay, "monotonic", lambda: now[0])
    monkeypatch.setattr(relay, "MAX_IMAGES", 1)

    def generate():
        queue.extend([picture(), httpx.Response(200, content=raw)])
        res = api.post(IMAGE, headers=AUTH, json=PAINT).raise_for_status()
        assert "signature" not in res.text and "aliyuncs" not in res.text
        link = res.json()["output"]["choices"][0]["message"]["content"][0]["image"]
        assert link.startswith("http://testserver/relay/temp-image/")
        return link

    link = generate()
    assert api.get(urlsplit(link).path).status_code == 401
    assert api.get(link, headers={"Authorization": "Bearer wrong"}).status_code == 401
    assert api.get(link + "x").status_code in (401, 404)
    assert api.get(link).content == raw
    assert api.get(link).status_code == 404
    old, current = generate(), generate()
    assert api.get(old).status_code == 404
    now[0] += 60
    assert api.get(current).status_code == 404
    queue.extend([picture(), httpx.Response(200, content=raw)])
    assert studio_media._illustrate(api, bailian_ai.settings(), ["角色"], {"scene_desc": "山"}).startswith(b"RIFF")
    for content in (b"bad image", raw + bytes(16 << 20)):
        queue.extend([picture(), httpx.Response(200, content=content)])
        assert api.post(IMAGE, headers=AUTH, json=PAINT).status_code == 502


def test_updates_and_publish(gateway, tmp_path):
    api, _, _ = gateway
    latest = "/updates/latest.json"
    assert api.get(latest).status_code == 404
    dist = tmp_path / "dist"
    dist.mkdir()
    env = {**os.environ, "ATTENTION_UPDATES_DIR": str(tmp_path / "updates")}

    def publish(version):
        subprocess.run([sys.executable, ROOT / "scripts/publish_release.py", "--version", version,
                        "--dist", dist, "--notes", "发布"], env=env, check=True, cwd=tmp_path)
        res = api.get(latest).raise_for_status()
        assert res.headers["cache-control"] == "no-store"
        assert res.json()["version"] == version and res.json()["notes"] == "发布"
        return res.json()["platforms"]

    win = dist / "Attention-Setup-1.0.1-x64.exe"
    portable = dist / "attention-1.0.1-win32-x64.zip"
    win.write_bytes(b"setup")
    portable.write_bytes(b"portable")
    first = publish("1.0.1")
    assert first["win32-x64"]["kind"] == "nsis" and first["win32-x64-zip"]["kind"] == "zip"
    win.unlink()
    portable.unlink()
    (dist / "attention-1.0.2-darwin-arm64.zip").write_bytes(b"mac")
    (dist / "Attention-1.0.2-x64-mac.zip").write_bytes(b"x64")
    current = publish("1.0.2")
    assert first.items() <= current.items()
    assert set(current) == {"win32-x64", "win32-x64-zip", "darwin-arm64", "darwin-x64"}
    for entry in current.values():
        res = api.get("/updates/" + entry["url"]).raise_for_status()
        assert res.headers["x-content-type-options"] == "nosniff"
        assert sha256(res.content).hexdigest() == entry["sha256"] and len(res.content) == entry["size"]
    root = tmp_path / "updates"
    (root / "files/bad").symlink_to(root / "latest.json")
    for path in ("bad", "%2e%2e", "%2e%2e%2Flatest.json", "x%5cfile", "x%00", "x%20z"):
        assert api.get("/updates/files/" + path).status_code in (400, 404)
    (root / "files").rename(root / "moved")
    (root / "files").symlink_to(root / "moved", target_is_directory=True)
    assert api.get("/updates/files/" + first["win32-x64"]["url"].split("/")[-1]).status_code == 404


def test_publish_mandatory_fields_and_min_version_validation(tmp_path):
    from scripts.publish_release import publish
    dist = tmp_path / "dist"
    dist.mkdir()
    (dist / "attention-1.0.5-darwin-arm64.zip").write_bytes(b"mac")
    out = tmp_path / "updates"
    latest = publish(dist, out, "1.0.5", "强制更新", min_version="1.0.5", mandatory=True, mandatory_reason="安全修复")
    manifest = json.loads(latest.read_text(encoding="utf-8"))
    assert manifest["min_version"] == "1.0.5" and manifest["mandatory"] is True
    assert manifest["mandatory_reason"] == "安全修复"
    plain = json.loads(publish(dist, out, "1.0.5", "向后兼容").read_text(encoding="utf-8"))
    assert plain["mandatory"] is False and "min_version" not in plain and "mandatory_reason" not in plain
    with pytest.raises(ValueError, match="min_version"):
        publish(dist, out, "1.0.5", "bad", min_version="v1.0.5")
    bad = subprocess.run([sys.executable, ROOT / "scripts/publish_release.py", "--version", "1.0.5",
                          "--dist", dist, "--updates-dir", out, "--min-version", "1.0"], capture_output=True)
    assert bad.returncode != 0
    workflow = (ROOT / ".github/workflows/release-desktop.yml").read_text(encoding="utf-8")
    for token in ("min_version:", "mandatory:", "mandatory_reason:", "--min-version", "--mandatory-reason", "--mandatory"):
        assert token in workflow


def test_publish_failure_preserves_last_release(tmp_path, monkeypatch):
    from scripts.publish_release import publish
    out = tmp_path / "updates"
    source = tmp_path / "attention-1.0.0-darwin-arm64.zip"
    source.write_bytes(b"before")
    latest = publish(tmp_path, out, "1.0.0", "original")
    saved = latest.read_bytes()
    target = out / "files" / source.name
    source.write_bytes(b"after")
    with pytest.raises(ValueError):
        publish(tmp_path, out, "1.0.0", "should fail")
    assert target.read_bytes() == b"before" and latest.read_bytes() == saved
    newer = tmp_path / "attention-1.0.1-darwin-arm64.zip"
    newer.symlink_to(source)
    with pytest.raises(ValueError):
        publish(tmp_path, out, "1.0.1", "symlink")
    newer.unlink()
    newer.write_bytes(b"next")
    replace = os.replace

    def interrupted(src, dst):
        if dst == latest:
            raise OSError("interrupted")
        return replace(src, dst)

    monkeypatch.setattr(os, "replace", interrupted)
    with pytest.raises(OSError):
        publish(tmp_path, out, "1.0.1", "should fail")
    assert latest.read_bytes() == saved and target.read_bytes() == b"before"
    assert not list(out.glob("tmp*"))


@pytest.fixture
def loopback_relay():
    from http.server import BaseHTTPRequestHandler, HTTPServer
    from threading import Thread

    class Relay(BaseHTTPRequestHandler):
        def do_POST(self):
            assert self.path == CHAT and self.headers["Authorization"] == AUTH["Authorization"]
            assert json.loads(self.rfile.read(int(self.headers["Content-Length"])))["stream"]
            content = json.dumps({"t": "text", "md": "loopback answer"})
            delta = json.dumps({"choices": [{"delta": {"content": content}}]})
            self.send_response(200)
            self.send_header("Content-Type", "text/event-stream")
            self.end_headers()
            self.wfile.write(f"data: {delta}\n\ndata: [DONE]\n\n".encode())

    with HTTPServer(("127.0.0.1", 0), Relay) as server:
        thread = Thread(target=server.serve_forever, args=(.05,))
        thread.start()
        try:
            yield f"http://127.0.0.1:{server.server_port}"
        finally:
            server.shutdown()
            thread.join()


def test_sidecar_subprocess(tmp_path, loopback_relay):
    data, static = tmp_path / "local data", tmp_path / "web dist"
    static.mkdir()
    (static / "index.html").write_text("desktop")
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        port = sock.getsockname()[1]
    cmd = [sys.executable, ROOT / "desktop/backend_entry.py", "--host", "127.0.0.1", "--port", str(port),
           "--data-dir", data, "--static-dir", static]
    env = {**os.environ, "LUMINA_DATABASE_URL": "postgresql://invalid.invalid/db"}
    env["ATTENTION_PARENT_PIPE"] = "1"
    env.update(ATTENTION_RELAY_URL=loopback_relay, ATTENTION_RELAY_TOKEN=TOKEN,
               HTTP_PROXY="http://127.0.0.1:1", http_proxy="http://127.0.0.1:1",
               NO_PROXY="example.org", no_proxy="example.org")
    proc = subprocess.Popen(cmd, env=env, cwd=tmp_path, stdin=subprocess.PIPE)
    try:
        with httpx.Client(base_url=f"http://127.0.0.1:{port}", trust_env=False) as client:
            for _ in range(150):
                assert proc.poll() is None
                try:
                    health = client.get("/health").raise_for_status().json()
                    break
                except httpx.ConnectError:
                    time.sleep(.1)
            else:
                pytest.fail("sidecar timed out")
            assert health["ok"] and health["db_backend"] == "sqlite"
            assert client.get("/").text == "desktop"
            assert (data / "lumina.sqlite3").is_file() and (data / "library").is_dir()
            client.headers["X-User-Id"] = "desktop"
            question = {"question": "loopback test"}
            topics = "/v3/vibe/topics"
            topic = client.post(topics, json=question).raise_for_status().json()["topic"]
            result = client.post(f"{topics}/{topic['id']}/ask", json=question).raise_for_status()
            assert "event: done" in result.text and "loopback answer" in result.text
            proc.stdin.close()
            assert proc.wait(timeout=4) == 0
    finally:
        proc.stdin.close()
        if proc.poll() is None:
            proc.terminate()
        proc.wait(timeout=10)
