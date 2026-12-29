"""Single-process gateway. Run uvicorn lumina.relay:app --port 8814 --no-access-log --no-proxy-headers.
`python -m lumina.relay` defaults to proxy_headers=False; trust XFF only with ATTENTION_TRUST_PROXY_HEADERS=true."""
import asyncio
from base64 import b64decode
import hmac
import json
import os
from pathlib import Path
import re
import secrets
from threading import Lock
from time import monotonic
import wave

from fastapi import FastAPI, HTTPException, Request, Response
from fastapi.responses import FileResponse, JSONResponse, StreamingResponse
import httpx
from starlette._utils import get_route_path

from . import auth_season, auth_server, bailian_ai as ai, relay_runtime as runtime

app = FastAPI(docs_url=None, redoc_url=None, openapi_url=None, redirect_slashes=False)
CHAT = "/relay/compatible-mode/v1/chat/completions"
EMBED = "/relay/compatible-mode/v1/embeddings"
TTS = "/relay" + ai._SPEECH_SYNTH
IMAGE = "/relay" + ai._NATIVE
LIMIT = {CHAT: 2 << 20, EMBED: 2 << 20, TTS: 32 << 10, IMAGE: 64 << 10}
RATE, CONCURRENT, MAX_IMAGES = runtime.RATE, runtime.CONCURRENT, 16
_DEFAULT_RATE, _DEFAULT_CONCURRENT = RATE, CONCURRENT
PRIVATE = {"Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff"}
_lock = Lock()
_window = runtime.state.window
_images = {}
_media = runtime.media


def proxy_headers_enabled() -> bool: return os.getenv("ATTENTION_TRUST_PROXY_HEADERS", "").strip().lower() == "true"


def uvicorn_options() -> dict: return {"host": os.getenv("ATTENTION_RELAY_HOST", "127.0.0.1"), "port": int(os.getenv("ATTENTION_RELAY_PORT", "8814")), "proxy_headers": proxy_headers_enabled(), "access_log": False}


def _token(): return os.getenv("ATTENTION_RELAY_TOKEN", "").strip()


def _runtime_limits():
    rate = RATE if RATE != _DEFAULT_RATE else runtime.RATE
    concurrent = CONCURRENT if CONCURRENT != _DEFAULT_CONCURRENT else runtime.CONCURRENT
    return rate, concurrent


app.add_middleware(runtime.RelayGuard, token=_token, limits=_runtime_limits,
                   clock=lambda: monotonic())
app.add_middleware(auth_server.SecurityMiddleware)
app.include_router(auth_server.router)
app.include_router(auth_season.router)
app.add_middleware(runtime.AuthCors)


@app.get("/relay/health")
def health():
    cfg = ai.settings(relay=False)
    ready = bool(_token() and cfg.key and cfg.chat)
    rate, concurrent = _runtime_limits()
    return dict(ok=True, service="attention-relay", configured=ready,
                provider="bailian" if ready else "local", **runtime.snapshot(rate, concurrent))


@app.get("/relay/capabilities")
def capabilities():
    cfg = ai.settings(relay=False)
    return dict(**health(), models=[x["id"] for x in cfg.chat_models], chat_models=cfg.chat_models,
                vision_enabled=bool(cfg.key and cfg.vision), tts_enabled=bool(cfg.speech_key),
                image_enabled=cfg.image_enabled, embedding_enabled=bool(cfg.key and cfg.embedding))


def _check(ok):
    if not ok:
        raise HTTPException(422, "invalid_request")


def _only(obj, keys):
    _check(isinstance(obj, dict) and obj.keys() <= set(keys.split()))


def _messages(messages, image=False):
    _check(isinstance(messages, list) and messages)
    vision = False
    for msg in messages:
        _only(msg, "role content name tool_calls tool_call_id")
        role = msg.get("role")
        _check(role in ("system", "user", "assistant", "developer", "tool"))
        if role == "tool":
            _check(isinstance(msg.get("tool_call_id"), str) and msg["tool_call_id"])
        calls = msg.get("tool_calls")
        if role == "assistant" and calls is not None:
            _check(isinstance(calls, list) and calls)
            for call in calls:
                _only(call, "id type function"); fn = call.get("function"); _only(fn, "name arguments")
                _check(call.get("type") == "function" and isinstance(call.get("id"), str) and call["id"]
                       and isinstance(fn.get("name"), str) and re.fullmatch(r"[A-Za-z0-9_-]{1,64}", fn["name"])
                       and isinstance(fn.get("arguments"), str))
        content = msg.get("content")
        if content is None and role == "assistant" and calls:
            continue
        if isinstance(content, str):
            continue
        _check(isinstance(content, list) and content)
        for part in content:
            if image:
                _only(part, "text")
            elif isinstance(part, dict) and part.get("type") == "image_url":
                _only(part, "type image_url"); source = part.get("image_url"); _only(source, "url detail")
                url = source.get("url")
                _check(isinstance(url, str) and re.fullmatch(r"data:image/(png|jpeg|webp|gif);base64,[\w+/=]+", url))
                vision = True; continue
            else:
                _only(part, "type text")
                _check(part.get("type") == "text")
            _check(isinstance(part.get("text"), str))
    return vision


def _tools(body):
    tools = body.get("tools")
    if tools is not None:
        _check(isinstance(tools, list) and 0 < len(tools) <= 32)
        for tool in tools:
            _only(tool, "type function"); fn = tool.get("function")
            _check(tool.get("type") == "function")
            _only(fn, "name description parameters")
            _check(isinstance(fn.get("name"), str) and re.fullmatch(r"[A-Za-z0-9_-]{1,64}", fn["name"])
                   and isinstance(fn.get("parameters"), dict) and isinstance(fn.get("description", ""), str)
                   and len(json.dumps(fn)) <= 65536)
    choice = body.get("tool_choice")
    if choice is not None:
        if isinstance(choice, str):
            _check(choice in ("auto", "none"))
        else:
            _only(choice, "type function"); _only(choice.get("function"), "name")
            _check(choice.get("type") == "function" and isinstance(choice["function"].get("name"), str))


def _route(path, body, cfg):
    model = body.get("model")
    allowed = {CHAT: [x["id"] for x in cfg.chat_models] + [cfg.vision], EMBED: [cfg.embedding],
               TTS: [cfg.speech_model], IMAGE: [cfg.image_model]}
    if not isinstance(model, str) or not model or model not in allowed[path]:
        raise HTTPException(422, "invalid_model")
    if path == CHAT:
        _only(body, "model messages temperature top_p stream stream_options enable_thinking "
                    "response_format max_tokens max_completion_tokens stop seed frequency_penalty presence_penalty "
                    "enable_search tools tool_choice")
        _check(isinstance(body.get("stream", False), bool))
        if "enable_search" in body: _check(isinstance(body["enable_search"], bool))
        _tools(body)
        _only(body.get("stream_options", {}), "include_usage"); _only(body.get("response_format", {}), "type json_schema")
        if _messages(body.get("messages")):
            if model != cfg.vision: raise HTTPException(422, "invalid_model")
        elif model not in {x["id"] for x in cfg.chat_models}: raise HTTPException(422, "invalid_model")
        return cfg.base + "/chat/completions", cfg.key
    if path == EMBED:
        _only(body, "model input encoding_format dimensions"); inputs = body.get("input")
        _check(isinstance(inputs, str) or isinstance(inputs, list) and all(isinstance(x, str) for x in inputs))
        return cfg.base + "/embeddings", cfg.key
    data = body.get("input")
    if path == TTS:
        _only(body, "model input"); _only(data, "text voice language_type")
        _check(all(isinstance(x, str) for x in data.values()) and data.get("text"))
        return cfg.speech_url, cfg.speech_key
    _only(body, "model input parameters")
    _only(data, "messages")
    _messages(data.get("messages"), image=True)
    params = body.get("parameters", {})
    _only(params, "size n watermark")
    _check(params.get("n", 1) == 1)
    return cfg.base.removesuffix("/compatible-mode/v1") + ai._NATIVE, cfg.key


def _mask(value, keys):
    ordered = sorted({k for k in keys if isinstance(k, str) and k}, key=len, reverse=True)
    if not ordered:
        return value
    pattern = re.compile("|".join(re.escape(key) for key in ordered), re.IGNORECASE)

    def walk(item):
        if isinstance(item, str):
            return pattern.sub("[redacted]", item)
        if isinstance(item, list):
            return [walk(v) for v in item]
        if isinstance(item, dict):
            return {walk(k) if isinstance(k, str) else k: walk(v) for k, v in item.items()}
        return item

    return walk(value)


def _dangerous(text, keys):
    folded = text.casefold()
    return any(key and len(text) >= min(3, len(key)) and key.casefold().startswith(folded) for key in keys)


def _flush_tail(pending, keys):
    text = _mask(pending, keys); keep = _holdback(text, keys)
    return text[:len(text) - keep] + "[redacted]" if keep and _dangerous(text[-keep:], keys) else text


def _holdback(text, keys):
    keep = 0
    for key in keys:
        if not key: continue
        for n in range(1, min(len(key), len(text)) + 1):
            if text[-n:].casefold() == key[:n].casefold(): keep = max(keep, n)
    return keep


def _chunk(index, field, text):
    data = {"choices": [{"index": index, "delta": {field: text}}]}
    return "data: " + json.dumps(data, ensure_ascii=False) + "\n\n"


async def _events(upstream, keys):
    # Reassemble HTTP splits, decode JSON escapes and withhold potential key prefixes across deltas.
    pending = {}
    async for line in upstream.aiter_lines():
        if not line.startswith("data:"):
            if line.startswith(":"):
                yield b":\n\n"
            continue
        raw = line[5:].strip()
        if raw == "[DONE]":
            for (index, field), tail in pending.items():
                flushed = _flush_tail(tail, keys)
                if flushed:
                    yield _chunk(index, field, flushed)
            pending.clear()
            yield "data: [DONE]\n\n"
            return
        event = json.loads(raw)
        for choice in event.get("choices", []):
            delta = choice.setdefault("delta", {})
            if not isinstance(delta, dict):
                delta = {}
                choice["delta"] = delta
            for field in ("content", "reasoning_content"):
                slot = choice.get("index", 0), field
                value = delta.get(field)
                if not isinstance(value, str) and not choice.get("finish_reason"):
                    continue
                tail = pending.pop(slot, "")
                text = _mask(tail + (value if isinstance(value, str) else ""), keys)
                if choice.get("finish_reason"):
                    if _dangerous(text, keys):
                        text = "[redacted]"
                    elif tail and _dangerous(_mask(tail, keys), keys) and text.casefold().startswith(tail.casefold()):
                        text = "[redacted]" + text[len(tail):]
                    text = _flush_tail(text, keys)
                    if text or isinstance(value, str):
                        delta[field] = text
                    continue
                keep = _holdback(text, keys)
                if keep:
                    pending[slot] = text[-keep:]
                delta[field] = text[:len(text) - keep]
        yield "data: " + json.dumps(_mask(event, keys), ensure_ascii=False) + "\n\n"
    for (index, field), tail in pending.items():
        flushed = _flush_tail(tail, keys)
        if flushed:
            yield _chunk(index, field, flushed)
    pending.clear()


async def _read(response, limit):
    response.raise_for_status()
    if int(response.headers.get("content-length", 0)) > limit:
        raise ValueError
    buf = bytearray()
    async for chunk in response.aiter_bytes():
        if len(buf) + len(chunk) > limit:
            raise ValueError
        buf.extend(chunk)
    return bytes(buf)


async def _download(client, endpoint, link, keys):
    if not isinstance(link, str) or "\\" in link:
        raise ValueError
    lowered = link.lower()
    if any(k.lower() in lowered for k in keys):
        raise ValueError
    url, source = httpx.URL(link), httpx.URL(endpoint)
    if url.scheme not in ("http", "https") or url.userinfo or not url.host:
        raise ValueError
    if re.fullmatch(r"[\w-]+\.oss-[\w-]+\.aliyuncs\.com", url.host) and not url.port:
        url = url.copy_with(scheme="https")
    elif (url.scheme, url.netloc) != (source.scheme, source.netloc):
        raise ValueError
    async with client.stream("GET", url) as response:
        return await _read(response, 16 << 20)


def _expire():
    now = monotonic()
    for ident in [key for key, entry in _images.items() if entry[0] <= now]: del _images[ident]


def _discard(ident):
    with _lock: _images.pop(ident, None)


def _store(request, data, mime):
    ident, token = secrets.token_urlsafe(18), secrets.token_urlsafe(32)
    with _lock:
        _expire()
        while len(_images) >= MAX_IMAGES:
            del _images[next(iter(_images))]
        _images[ident] = monotonic() + 60, token, data, mime
    asyncio.get_running_loop().call_later(60, _discard, ident)
    url = request.url_for("temp_image", image_id=ident).include_query_params(token=token)
    return JSONResponse({"output": {"choices": [{"message": {"role": "assistant",
                        "content": [{"image": str(url)}]}}]}}, headers=PRIVATE)


@app.get("/relay/temp-image/{image_id}")
async def temp_image(image_id: str, request: Request):
    token = request.query_params.get("token", "")
    with _lock:
        _expire()
        entry = _images.get(image_id)
        if not entry or not hmac.compare_digest(token.encode(), entry[1].encode()):
            raise HTTPException(404)
        _, _, data, mime = _images.pop(image_id)
    return Response(data, media_type=mime, headers=PRIVATE)


async def _result(request, path, client, response, url, keys):
    data = await _read(response, 24 << 20)
    if path == TTS:
        if data.lstrip().startswith(b"{"):
            audio = json.loads(data)["output"]["audio"]
            data = (b64decode(audio["data"], validate=True) if audio.get("data")
                    else await _download(client, url, audio["url"], keys))
        mime = await asyncio.to_thread(_media, data, keys, False)
        return Response(data, media_type=mime, headers=PRIVATE)
    result = json.loads(data)
    if path == IMAGE:
        parts = result["output"]["choices"][0]["message"]["content"]
        link = next((p["image"] for p in parts if p.get("image")), None)
        data = await _download(client, url, link, keys)
        mime = await asyncio.to_thread(_media, data, keys, True)
        return _store(request, data, mime)
    return JSONResponse(_mask(result, keys), headers=PRIVATE)


def _client(): return httpx.AsyncClient(timeout=75, follow_redirects=False, trust_env=False)


class _Forward(Response):
    """Race the entire upstream lifetime (including waiting for headers) against disconnect."""

    def __init__(self, request, path, url, key, body, keys):
        super().__init__()
        self.request, self.path, self.url = request, path, url
        self.headers_out = {"Authorization": "Bearer " + key}
        self.body_json, self.keys = body, keys

    async def _run(self, scope, receive, send):
        streaming = False
        started = monotonic()
        try:
            async with _client() as client, client.stream(
                    "POST", self.url, headers=self.headers_out, json=self.body_json) as response:
                response.raise_for_status()
                if self.body_json.get("stream") and "json" not in response.headers.get("content-type", ""):
                    streaming = True
                    stream = StreamingResponse(_events(response, self.keys), media_type="text/event-stream",
                                               headers={**PRIVATE, "X-Accel-Buffering": "no"})
                    await stream.stream_response(send)
                    return
                result = await _result(self.request, self.path, client, response, self.url, self.keys)
        except (httpx.HTTPError, httpx.InvalidURL, ValueError, LookupError, TypeError, AttributeError,
                OSError, EOFError, OverflowError, SyntaxError, RecursionError, wave.Error,
                RuntimeError):
            if streaming:
                await send({"type": "http.response.body", "body": b'data: {"error":"upstream_failed"}\n\n'})
                return
            result = JSONResponse({"detail": "upstream_failed"}, 502, headers=PRIVATE)
        finally:
            runtime.record_latency(max(0.0, monotonic() - started))
        await result(scope, receive, send)

    async def __call__(self, scope, receive, send):
        async def disconnected():
            while (await receive())["type"] != "http.disconnect": pass
        pump = asyncio.create_task(self._run(scope, receive, send)); watch = asyncio.create_task(disconnected())
        try:
            await asyncio.wait((pump, watch), return_when=asyncio.FIRST_COMPLETED)
            if pump.done(): await pump
        except OSError: pass
        finally:
            watch.cancel(); pump.cancel(); await asyncio.gather(watch, pump, return_exceptions=True)


@app.post(CHAT)
@app.post(EMBED)
@app.post(TTS)
@app.post(IMAGE)
async def forward(request: Request):
    path = get_route_path(request.scope); length = request.headers.get("content-length", "0")
    if not re.fullmatch("[0-9]+", length): raise HTTPException(400, "invalid_length")
    if len(length) > 20 or int(length) > LIMIT[path]: raise HTTPException(413, "body_too_large")
    buf = bytearray()
    async for chunk in request.stream():
        if len(buf) + len(chunk) > LIMIT[path]: raise HTTPException(413, "body_too_large")
        buf.extend(chunk)
    try: body = json.loads(buf)
    except (ValueError, RecursionError): raise HTTPException(422, "invalid_request") from None
    _check(isinstance(body, dict) and not request.query_params)
    cfg = ai.settings(relay=False); url, key = _route(path, body, cfg)
    if not key: raise HTTPException(503, "relay_unconfigured")
    keys = {s for s in (cfg.key, cfg.speech_key, _token()) if s}
    return _Forward(request, path, url, key, body, keys)


def _file(name, manifest=False):
    directory = os.getenv("ATTENTION_UPDATES_DIR", "").strip()
    if not directory or name in (".", "..") or not re.fullmatch(r"[A-Za-z0-9._-]+", name): raise HTTPException(404)
    try:
        root = Path(directory).expanduser().resolve(strict=True)
        folder = root if manifest else root / "files"; path = folder / name
        if (folder.resolve(strict=True) != folder or path.resolve(strict=True).parent != folder
                or path.is_symlink() or not path.is_file()): raise HTTPException(404)
    except (OSError, ValueError, RuntimeError): raise HTTPException(404) from None
    return FileResponse(path, media_type="application/json" if manifest else "application/octet-stream",
                        headers={"Cache-Control": "no-store", "X-Content-Type-Options": "nosniff"})


@app.get("/updates/latest.json")
def latest():
    return _file("latest.json", manifest=True)


@app.get("/updates/files/{filename}")
def download(filename: str):
    return _file(filename)


if __name__ == "__main__":
    import uvicorn
    uvicorn.run(app, **uvicorn_options())
