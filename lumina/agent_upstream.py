"""Restricted calls to the centre Relay using only the verified user JWT."""

from __future__ import annotations

import hashlib
import json
import time
import asyncio
from contextlib import asynccontextmanager

import httpx
from fastapi import HTTPException

CHAT_PATH = "/relay/compatible-mode/v1/chat/completions"
CAP_PATH = "/relay/capabilities"
MAX_RESPONSE = 24 << 20
_MODEL_CACHE: dict[str, tuple[float, str]] = {}
_MODEL_TTL = 60.0


class UpstreamError(Exception):
    def __init__(self, status: int, detail: str):
        super().__init__(detail)
        self.status = status
        self.detail = detail


def _clean_detail(raw: bytes, fallback: str) -> str:
    try:
        data = json.loads(raw[:65536].decode("utf-8", "replace"))
    except ValueError:
        return fallback
    if isinstance(data, dict):
        detail = data.get("detail")
        code = data.get("code")
        if isinstance(detail, str) and detail.strip():
            return detail.strip()[:200]
        if isinstance(code, str) and code.strip():
            return code.strip()[:200]
    return fallback


def _status_error(status: int, detail: str) -> UpstreamError:
    if status in (401, 402, 413, 422, 429, 502):
        return UpstreamError(status, detail)
    return UpstreamError(502, "upstream_failed")


def reset_model_cache() -> None:
    _MODEL_CACHE.clear()


async def resolve_model(origin: str, token: str, requested: str | None = None, cancel_event=None) -> str:
    """Pick a requested model only when the centre advertises it; otherwise use its default."""
    key = hashlib.sha256((origin + "\0" + token + "\0" + (requested or "")).encode()).hexdigest()
    cached = _MODEL_CACHE.get(key)
    now = time.time()
    if cached and cached[0] > now:
        return cached[1]
    try:
        async with httpx.AsyncClient(timeout=8, follow_redirects=False, trust_env=False) as client:
            response = await _cancellable(client.get(origin.rstrip("/") + CAP_PATH,
                                          headers={"Authorization": "Bearer " + token}), cancel_event)
    except UpstreamError as exc:
        raise HTTPException(exc.status, exc.detail) from None
    except (httpx.HTTPError, ValueError, OSError):
        raise HTTPException(502, "upstream_failed") from None
    if response.status_code != 200:
        raise HTTPException(502, "upstream_failed")
    try:
        data = response.json()
    except ValueError:
        raise HTTPException(502, "upstream_failed") from None
    allowed = []
    if isinstance(data, dict):
        for item in data.get("chat_models") or []:
            if isinstance(item, dict) and isinstance(item.get("id"), str) and item["id"]:
                allowed.append(item["id"])
        for item in data.get("models") or []:
            if isinstance(item, str) and item:
                allowed.append(item)
        if isinstance(data.get("chat_model"), str) and data["chat_model"]:
            allowed.append(data["chat_model"])
    allowed = list(dict.fromkeys(allowed))
    if not allowed:
        raise HTTPException(502, "upstream_failed")
    model = requested if requested in allowed else allowed[0]
    _MODEL_CACHE[key] = (now + _MODEL_TTL, model)
    return model


def _headers(token: str) -> dict[str, str]:
    return {"Authorization": "Bearer " + token, "Content-Type": "application/json", "Accept": "text/event-stream"}


def _client(timeout: float) -> httpx.AsyncClient:
    return httpx.AsyncClient(timeout=httpx.Timeout(timeout, connect=10), follow_redirects=False, trust_env=False)


async def _cancellable(awaitable, cancel_event):
    if cancel_event is None:
        return await awaitable
    operation = asyncio.create_task(awaitable)
    cancellation = asyncio.create_task(cancel_event.wait())
    try:
        done, _ = await asyncio.wait((operation, cancellation), return_when=asyncio.FIRST_COMPLETED)
        if operation in done:
            return operation.result()
        operation.cancel()
        try:
            await operation
        except asyncio.CancelledError:
            pass
        raise UpstreamError(409, "interrupted")
    finally:
        cancellation.cancel()



async def post_chat(body: dict, origin: str, token: str, *, timeout: float = 60, cancel_event=None) -> dict:
    try:
        async with _client(timeout) as client:
            response = await _cancellable(
                client.post(origin.rstrip("/") + CHAT_PATH, headers=_headers(token), json=body), cancel_event)
            if response.status_code != 200:
                detail = _clean_detail(response.content, f"upstream_status_{response.status_code}")
                raise _status_error(response.status_code, detail)
            if len(response.content) > MAX_RESPONSE:
                raise UpstreamError(502, "upstream_failed")
            data = response.json()
    except UpstreamError:
        raise
    except (httpx.HTTPError, ValueError, OSError, RecursionError):
        raise UpstreamError(502, "upstream_failed") from None
    if not isinstance(data, dict) or data.get("error"):
        raise UpstreamError(502, "upstream_failed")
    return data


@asynccontextmanager
async def stream_chat(body: dict, origin: str, token: str, *, timeout: float = 120, cancel_event=None):
    """Open the centre SSE stream; closing the context cancels the upstream request."""
    client = _client(timeout)
    try:
        request = client.build_request("POST", origin.rstrip("/") + CHAT_PATH, headers=_headers(token), json=body)
        try:
            response = await _cancellable(client.send(request, stream=True), cancel_event)
        except (httpx.HTTPError, OSError, ValueError):
            raise UpstreamError(502, "upstream_failed") from None
        try:
            if response.status_code != 200:
                try:
                    raw = await response.aread()
                except (httpx.HTTPError, OSError):
                    raw = b""
                detail = _clean_detail(raw, f"upstream_status_{response.status_code}")
                raise _status_error(response.status_code, detail)
            if "json" in response.headers.get("content-type", "").lower():
                try:
                    raw = await response.aread()
                    if len(raw) > MAX_RESPONSE:
                        raise UpstreamError(502, "upstream_failed")
                    data = json.loads(raw)
                except UpstreamError:
                    raise
                except (httpx.HTTPError, ValueError, OSError):
                    raise UpstreamError(502, "upstream_failed") from None
                if not isinstance(data, dict):
                    raise UpstreamError(502, "upstream_failed")

                async def single():
                    for frame in _nonstream_frames(data):
                        yield ("data: " + json.dumps(frame, ensure_ascii=False) + "\n\n").encode()
                    yield b"data: [DONE]\n\n"

                yield _ResponseView(single(), data)
                return
            yield _ResponseView(response.aiter_raw(), None)
        finally:
            await response.aclose()
    finally:
        await client.aclose()


def _nonstream_frames(data: dict) -> list[dict]:
    """Project a non-stream OpenAI JSON response onto the SSE delta/finish frame model."""
    if data.get("error"):
        return [{"error": data.get("error")}]
    choices = data.get("choices")
    if not isinstance(choices, list) or not choices or not isinstance(choices[0], dict):
        return [{"error": "upstream_failed"}]
    choice = choices[0]
    message = choice.get("message") if isinstance(choice.get("message"), dict) else {}
    delta: dict = {}
    content = message.get("content")
    if isinstance(content, str) and content:
        delta["content"] = content
    calls = message.get("tool_calls")
    if isinstance(calls, list) and calls:
        tool_calls = []
        for index, call in enumerate(calls):
            if not isinstance(call, dict):
                continue
            fn = call.get("function") if isinstance(call.get("function"), dict) else {}
            args = fn.get("arguments", "")
            if not isinstance(args, str):
                args = json.dumps(args, ensure_ascii=False, separators=(",", ":"))
            tool_calls.append({
                "index": index,
                "id": call.get("id") if isinstance(call.get("id"), str) else "",
                "type": "function",
                "function": {"name": fn.get("name") if isinstance(fn.get("name"), str) else "",
                             "arguments": args},
            })
        if tool_calls:
            delta["tool_calls"] = tool_calls
    frames = []
    if delta:
        frames.append({"choices": [{"delta": delta}]})
    frames.append({"choices": [{"delta": {}, "finish_reason": choice.get("finish_reason") or "stop"}],
                   "usage": data.get("usage") if isinstance(data.get("usage"), dict) else {}})
    return frames


class _ResponseView:
    def __init__(self, chunks, data):
        self._chunks = chunks
        self.data = data

    def aiter_chunks(self):
        return self._chunks

    async def aiter_raw(self):
        async for chunk in self._chunks:
            yield chunk
