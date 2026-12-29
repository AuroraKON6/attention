"""Optional external adapters (subtitles, LLM, LiveKit) plus SSRF host guards."""

from __future__ import annotations

import ipaddress
import json
import os
import re
import socket
import time
from urllib.parse import SplitResult, urljoin, urlsplit

import httpx

from .tokens import sign_hs256


class AdapterError(RuntimeError):
    """An enabled external service failed; surfaced as 502 or a terminal WS error."""

    def __init__(self, message: str = "", *, unsent: bool = False):
        super().__init__(message)
        self.unsent = unsent


class ConfigError(AdapterError):
    """Only part of an adapter's environment was configured; nothing was sent."""

    def __init__(self, message: str = "", *, unsent: bool = True):
        super().__init__(message, unsent=unsent)


def unsent_failure(exc: BaseException) -> bool:
    """True only when the connection never opened, so the request provably never left."""
    return isinstance(exc, (httpx.ConnectTimeout, httpx.ConnectError))


class UrlRejected(ValueError):
    """Import URL is not a public HTTP(S) target."""


def _env(name: str) -> str | None:
    return os.environ.get(name) or None


def _complete(names: tuple[str, ...]) -> tuple[str, ...] | None:
    values = tuple(_env(name) for name in names)
    if not any(values):
        return None
    if not all(values):
        raise ConfigError("incomplete_adapter_config:" + ",".join(names))
    return values  # type: ignore[return-value]


def _public_ip(addr) -> bool:
    addr = getattr(addr, "ipv4_mapped", None) or addr
    return addr.is_global and not (addr.is_multicast or addr.is_reserved or getattr(addr, "is_site_local", False))


def validate_public_url(url: str) -> tuple[SplitResult, str]:
    try:
        parts = urlsplit(url.strip())
        host = (parts.hostname or "").encode("idna").decode().lower().rstrip(".")
        port = parts.port
    except ValueError as exc:
        raise UrlRejected("invalid_url") from exc
    if parts.scheme not in ("http", "https") or not host or port == 0 or parts.username is not None:
        raise UrlRejected("invalid_url")
    if host == "localhost" or host.endswith(".localhost") or "%" in host:
        raise UrlRejected("private_host")
    try:
        addr = ipaddress.ip_address(host)
    except ValueError:
        if not re.fullmatch(r"[a-z0-9.-]+", host) or all(re.fullmatch(r"0x[0-9a-f]+|\d+", p) for p in host.split(".")):
            raise UrlRejected("invalid_host")
        return parts, host
    if not _public_ip(addr):
        raise UrlRejected("private_ip")
    return parts, str(addr)


def guard_public_url(url: str, resolve: bool = False) -> None:
    parts, host = validate_public_url(url)
    if resolve:
        try:
            infos = socket.getaddrinfo(host, parts.port or (443 if parts.scheme == "https" else 80), proto=socket.IPPROTO_TCP)
        except socket.gaierror as exc:
            raise UrlRejected("unresolvable_host") from exc
        if any(not _public_ip(ipaddress.ip_address(info[4][0])) for info in infos):
            raise UrlRejected("private_ip")


def subtitle_enabled() -> bool:
    return _env("LUMINA_SUBTITLE_ENDPOINT") is not None


def fetch_subtitles(url: str) -> dict:
    target = _env("LUMINA_SUBTITLE_ENDPOINT")
    if target is None:
        raise ConfigError("subtitle_adapter_disabled")
    guard_public_url(target)
    guard_public_url(url, resolve=True)  # resolve the imported host before extraction
    try:
        with httpx.Client(timeout=10, follow_redirects=False) as client:
            for _ in range(4):
                guard_public_url(target, resolve=True)
                response = client.post(target, json={"url": url})
                if response.status_code in (301, 302, 303, 307, 308):
                    location = response.headers.get("location")
                    if not location:
                        raise AdapterError("subtitle_redirect_without_location")
                    target = urljoin(target, location)
                    continue
                if response.status_code != 200:
                    raise AdapterError(f"subtitle_status_{response.status_code}")
                data = response.json()
                text = data.get("text")
                if not isinstance(text, str) or not text.strip():
                    raise AdapterError("subtitle_empty")
                requires = data.get("requires")
                return {"text": text, "requires": requires if isinstance(requires, dict) else None}
    except (httpx.HTTPError, ValueError) as exc:
        raise AdapterError("subtitle_upstream_failed") from exc
    raise AdapterError("subtitle_too_many_redirects")


def embedding_similarities(query: str, snippets: list[str]) -> list[float]:
    """Opt-in embedding of the bounded, tenant-filtered lexical shortlist."""
    import math
    from .bailian_ai import settings
    cfg = settings()
    if not snippets or not cfg.embedding:
        return []
    if not cfg.key:
        raise ConfigError("incomplete_embedding_config")
    sent = False
    try:
        data = []
        inputs = [query, *snippets]
        size = 10 if cfg.provider == "bailian" else len(inputs)
        for start in range(0, len(inputs), size):
            batch = inputs[start:start + size]
            response = httpx.post(
                cfg.base + "/embeddings", headers={"Authorization": f"Bearer {cfg.key}"},
                json={"model": cfg.embedding, "input": batch}, timeout=5)
            sent = True
            response.raise_for_status()
            items = sorted(response.json()["data"], key=lambda item: item["index"])
            if [item["index"] for item in items] != list(range(len(batch))):
                raise ValueError("incomplete batch")
            data.extend(items)
        vectors = []
        for item in data:
            vector = item["embedding"]
            norm = math.hypot(*vector)
            if not norm or not math.isfinite(norm):
                raise ValueError("invalid embedding")
            vectors.append([v / norm for v in vector])
        return [math.sumprod(vectors[0], v) for v in vectors[1:]]
    except (httpx.HTTPError, KeyError, TypeError, ValueError, OverflowError) as exc:
        raise AdapterError("embeddings_upstream_failed",
                           unsent=not sent and unsent_failure(exc)) from exc


def bili_enabled() -> bool:
    return _env("LUMINA_BILIBILI_PUBLIC_META") == "1"


def bili_redirect(code: str) -> str:
    try:
        response = httpx.head(f"https://b23.tv/{code}", timeout=5, follow_redirects=False)
        if response.is_redirect:
            return response.headers["location"]
    except (httpx.HTTPError, KeyError) as exc:
        raise AdapterError("bilibili_redirect_failed") from exc
    raise AdapterError("bilibili_redirect_failed")


def bili_metadata(bvid: str, page: int) -> tuple[str, str, str, int]:
    """Request only public JSON metadata. A part is a separate timeline."""
    def fetch(path, **params):
        response = httpx.get("https://api.bilibili.com/x/" + path, params=params, timeout=6,
                             headers={"Accept": "application/json", "Referer": f"https://www.bilibili.com/video/{bvid}"},
                             follow_redirects=False)
        response.raise_for_status()
        result = response.json()
        if result["code"] != 0:
            raise AdapterError(f"bilibili_code_{result['code']}")
        return result["data"]

    try:
        data = fetch("web-interface/view", bvid=bvid)
        parts = data["pages"]
        part = next((p for p in parts if p["page"] == page), None)
        if not part:
            raise UrlRejected("bilibili_part_not_found")
        title = f"{data['title']} · P{page} {part['part']}"
        points = part.get("view_points") or (data.get("view_points") if len(parts) == 1 else None)
        if not points and part.get("cid"):
            points = fetch("player/wbi/v2", bvid=bvid, cid=part["cid"]).get("view_points")
        chapters = "\n".join(f"[{p['from']}-{p['to']}] {' '.join(p['content'].split())}"
                             for p in points or [] if 0 <= p["from"] < p["to"] <= part["duration"])
        return title, chapters, data.get("desc", "") if len(parts) == 1 else "", part["duration"]
    except UrlRejected:
        raise
    except (httpx.HTTPError, ValueError, KeyError, TypeError, AttributeError) as exc:
        raise AdapterError("bilibili_metadata_failed") from exc


def llm_config(*, local_without_key: bool = False) -> tuple[str, str, str] | None:
    from .bailian_ai import settings
    cfg = settings()
    if cfg.key and cfg.chat:
        return cfg.base, cfg.key, cfg.chat
    if local_without_key and not cfg.key:
        return None
    if os.getenv("OPENAI_EMBEDDING_MODEL", "").strip() and not _env("OPENAI_MODEL"):
        return None
    values = _complete(("OPENAI_BASE_URL", "OPENAI_API_KEY", "OPENAI_MODEL"))
    return None if values is None else (values[0], values[1], values[2])


def vision_config():
    from .bailian_ai import settings
    cfg = settings()
    if cfg.key and cfg.vision:
        return cfg.base, cfg.key, cfg.vision
    if _env("OPENAI_VISION_MODEL"):
        return _complete(("OPENAI_BASE_URL", "OPENAI_API_KEY", "OPENAI_VISION_MODEL"))


def attach_image(messages, content, mime):
    from base64 import b64encode
    data = "data:" + mime + ";base64," + b64encode(content).decode()
    messages[-1]["content"] = [{"type": "text", "text": messages[-1]["content"]},
                               {"type": "image_url", "image_url": {"url": data}}]


def _chat_request(config, prompt: str | list[dict], stream: bool) -> dict:
    base, key, model = config
    messages = [{"role": "user", "content": prompt}] if isinstance(prompt, str) else prompt
    body = {"model": model, "temperature": 0, "stream": stream, "messages": messages}
    if model.lower().startswith(("qwen3.7", "qwen3.8", "qwen4")) and \
            os.getenv("BAILIAN_ENABLE_THINKING", "").strip() != "1":
        body["enable_thinking"] = False
    return dict(url=base.rstrip("/") + "/chat/completions", headers={"Authorization": f"Bearer {key}"},
                json=body)


def _message(response: httpx.Response) -> str:
    response.raise_for_status()
    message = response.json()["choices"][0]["message"]["content"]
    if not isinstance(message, str) or not message.strip():
        raise AdapterError("llm_empty")
    return message.strip()


_CHAT_ERRORS = (httpx.HTTPError, httpx.InvalidURL, KeyError, IndexError, TypeError, ValueError, AttributeError)


def chat_text(prompt: str | list[dict], *, json_object: bool = False, model: str | None = None) -> str | None:
    if not (config := llm_config()):
        return None
    sent = False
    try:
        base, key, default_model = config
        request = _chat_request((base, key, model or default_model), prompt, False)
        if json_object:
            request["json"]["response_format"] = {"type": "json_object"}
        response = httpx.post(**request, timeout=45)
        sent = True
        return _message(response)
    except _CHAT_ERRORS as exc:
        raise AdapterError("llm_upstream_failed",
                           unsent=not sent and unsent_failure(exc)) from exc


async def stream_chat_text(prompt: str | list[dict], config: tuple[str, str, str]):
    """Own the HTTP stream in the calling task so cancellation closes the socket."""
    try:
        async with httpx.AsyncClient(timeout=45) as client, client.stream(
                "POST", **_chat_request(config, prompt, True)) as response:
            response.raise_for_status()
            if "json" in response.headers.get("content-type", "").lower():
                await response.aread()
                yield _message(response)
                return
            seen = finished = False
            async for line in response.aiter_lines():
                if not line.startswith("data:") or not (data := line[5:].strip()):
                    continue
                if data == "[DONE]":
                    finished = True
                    break
                event = json.loads(data)
                if "error" in event:
                    raise AdapterError("llm_stream_error")
                if (choices := event["choices"]) == []:  # usage
                    continue
                piece = choices[0]["delta"].get("content")
                finished = bool(choices[0].get("finish_reason"))
                if piece is not None and not isinstance(piece, str):
                    raise AdapterError("llm_invalid_delta")
                if piece:
                    seen |= bool(piece.strip())
                    yield piece
            if not (seen and finished):
                raise AdapterError("llm_incomplete")
    except _CHAT_ERRORS as exc:
        raise AdapterError("llm_upstream_failed", unsent=unsent_failure(exc)) from exc


def l3_append(selection: str, messages: list[dict]) -> str:
    suggestion = chat_text(messages)
    if suggestion is None:
        return "\n补充：" + selection.strip()
    if len(suggestion) > 120 or len(suggestion.splitlines()) > 3:
        raise AdapterError("llm_invalid_note_diff")
    return "\n" + suggestion


def livekit_token(room: str, identity: str) -> tuple[str | None, str | None]:
    config = _complete(("LIVEKIT_URL", "LIVEKIT_API_KEY", "LIVEKIT_API_SECRET"))
    if config is None:
        return None, None
    url, key, secret = config
    issued = int(time.time())
    claims = {"iss": key, "sub": identity, "nbf": issued, "exp": issued + 3600,
              "video": {"room": room, "roomJoin": True}}
    return url, sign_hs256(claims, secret)
