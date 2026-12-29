"""Single-process relay admission, rejection counters and upstream latency metrics."""

from __future__ import annotations

from collections import deque
from hashlib import sha256
from io import BytesIO
import hmac
import math
import os
import re
from threading import Lock
from urllib.parse import urlsplit

from fastapi import Request
from fastapi.responses import JSONResponse
from PIL import Image
from starlette._utils import get_route_path

from . import auth_server, studio_media

RATE, CONCURRENT = 120, 8
LATENCY_SAMPLES = 256
PRIVATE = {"Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff"}


class Admission:
    """Sliding one-minute window plus hard concurrency slots shared by all tokens."""

    def __init__(self):
        self.lock = Lock()
        self.window = deque()
        self.active = 0
        self.rejected = {"concurrency": 0, "rate": 0}
        self.latencies = deque(maxlen=LATENCY_SAMPLES)

    def admit(self, token: str, rate: int, concurrent: int, now: float) -> str | None:
        fingerprint = sha256(token.encode()).digest()
        with self.lock:
            while self.window and self.window[0][0] <= now - 60:
                self.window.popleft()
            if self.active >= concurrent:
                self.rejected["concurrency"] += 1
                return "concurrency"
            if sum(key == fingerprint for _, key in self.window) >= rate:
                self.rejected["rate"] += 1
                return "rate"
            self.window.append((now, fingerprint))
            self.active += 1
            return None

    def release(self) -> None:
        with self.lock:
            if self.active > 0:
                self.active -= 1

    def record_latency(self, seconds: float) -> None:
        if not math.isfinite(seconds) or seconds < 0:
            return
        with self.lock:
            self.latencies.append(float(seconds))

    def reset(self) -> None:
        with self.lock:
            self.window.clear()
            self.active = 0
            self.rejected = {"concurrency": 0, "rate": 0}
            self.latencies.clear()

    def snapshot(self, rate: int, concurrent: int) -> dict:
        with self.lock:
            active = self.active
            rejected = dict(self.rejected)
            samples = sorted(self.latencies)
        return {
            "active": active,
            "rejected": rejected,
            "upstream_latency_ms": {
                "p50": _nearest_rank(samples, 50),
                "p95": _nearest_rank(samples, 95),
                "samples": len(samples),
            },
            "limits": {"concurrent": concurrent, "rate_per_minute": rate},
        }


def _nearest_rank(ordered: list[float], percentile: int) -> float | None:
    if not ordered:
        return None
    rank = max(1, math.ceil(percentile / 100 * len(ordered)))
    return round(ordered[min(rank, len(ordered)) - 1] * 1000, 3)


state = Admission()


def admit(token: str, rate: int, concurrent: int, now: float) -> str | None:
    return state.admit(token, rate, concurrent, now)


def release() -> None:
    state.release()


def record_latency(seconds: float) -> None:
    state.record_latency(seconds)


def snapshot(rate: int, concurrent: int) -> dict:
    return state.snapshot(rate, concurrent)


def reset() -> None:
    state.reset()


class RelayGuard:
    """Authenticated relay gate: membership, concurrency and per-token rate admission."""

    def __init__(self, app, *, token, limits, clock):
        self.app, self.token, self.limits, self.clock = app, token, limits, clock

    async def __call__(self, scope, receive, send):
        path = get_route_path(scope) if scope["type"] == "http" else ""
        if not path.startswith("/relay/") or path == "/relay/health":
            return await self.app(scope, receive, send)
        request = Request(scope)
        token = self.token()
        headers = request.headers.getlist("authorization")
        scheme, _, key = headers[0].partition(" ") if len(headers) == 1 else ("", "", "")
        error = None
        admitted = False
        if not token:
            error = JSONResponse({"detail": "relay_unconfigured"}, 503)
        elif (not headers and request.method == "GET" and re.fullmatch(r"/relay/temp-image/[\w-]+", path)
              and request.query_params.get("token")):
            # Studio downloads without headers. The handler checks a separate single-use credential.
            return await self.app(scope, receive, send)
        elif scheme.lower() != "bearer" or not key:
            error = JSONResponse({"detail": "unauthorized"}, 401, {"WWW-Authenticate": "Bearer"})
        else:
            server_token = hmac.compare_digest(key.encode(), token.encode())
            user = None if server_token else auth_server.verify_bearer(key)
            if not server_token and user is None:
                error = JSONResponse({"detail": "unauthorized"}, 401, {"WWW-Authenticate": "Bearer"})
            elif (user is not None and not auth_server.has_pro_access(user)
                  and path not in ("/relay/health", "/relay/capabilities")):
                error = JSONResponse({"code": "membership_required",
                                      "detail": "AI 交互能力为会员专属，基础笔记与检索索引永久免费"}, 402, PRIVATE)
            else:
                rate, concurrent = self.limits()
                outcome = admit(key, rate, concurrent, self.clock())
                if outcome == "concurrency":
                    error = JSONResponse({"detail": "concurrency_limit"}, 429, {"Retry-After": "1"})
                elif outcome == "rate":
                    error = JSONResponse({"detail": "rate_limited"}, 429, {"Retry-After": "60"})
                else:
                    admitted = True
        if admitted:
            try:
                return await self.app(scope, receive, send)
            finally:
                release()
        await error(scope, receive, send)


def auth_cors_origin(scope):
    headers = scope.get("headers") or []
    origin = next((v.decode("latin-1").strip() for k, v in headers if k.lower() == b"origin"), "")
    if not origin or len(origin) > 512:
        return ""
    try:
        parts = urlsplit(origin)
    except ValueError:
        return ""
    if (parts.scheme not in ("http", "https") or not parts.hostname or parts.username is not None
            or parts.password is not None or parts.path not in ("", "/") or parts.query or parts.fragment):
        return ""
    allowed = [item.strip().rstrip("/") for item in os.getenv("ATTENTION_AUTH_CORS_ORIGINS", "").split(",")
               if item.strip()]
    if "*" in allowed or origin.rstrip("/") in allowed:
        return origin
    if parts.hostname in ("localhost", "127.0.0.1", "::1"):
        return origin
    host = next((v.decode("latin-1").strip() for k, v in headers if k.lower() == b"host"), "")
    return origin if host and parts.netloc == host else ""


class AuthCors:
    """Explicit-origin CORS for the browser-facing /auth/* endpoints (no cookies)."""

    def __init__(self, app):
        self.app = app

    async def __call__(self, scope, receive, send):
        path = get_route_path(scope) if scope["type"] == "http" else ""
        if scope["type"] != "http" or not (path == "/auth" or path.startswith("/auth/")):
            return await self.app(scope, receive, send)
        origin = auth_cors_origin(scope)
        if not origin:
            return await self.app(scope, receive, send)
        headers = [(b"access-control-allow-origin", origin.encode("latin-1")), (b"vary", b"Origin"),
                   (b"access-control-allow-methods", b"GET, POST, OPTIONS"),
                   (b"access-control-allow-headers", b"Authorization, Content-Type"),
                   (b"access-control-max-age", b"600")]
        if scope.get("method") == "OPTIONS":
            if any(k.lower() == b"access-control-request-private-network" and v.strip().lower() == b"true"
                   for k, v in scope.get("headers") or []):
                headers.append((b"access-control-allow-private-network", b"true"))
            await send({"type": "http.response.start", "status": 204,
                        "headers": [*headers, (b"cache-control", b"private, no-store")]})
            await send({"type": "http.response.body", "body": b""})
            return

        async def respond(message):
            if message["type"] == "http.response.start":
                message = {**message, "headers": [*message.get("headers", []), *headers]}
            await send(message)

        await self.app(scope, receive, respond)


def _mp3(data):
    # Skip an optional ID3v2 tag, then require a complete MPEG Layer III frame.
    start = 0
    if data.startswith(b"ID3"):
        if len(data) < 10 or any(b & 128 for b in data[6:10]):
            return False
        start = 10 + sum(b << shift for b, shift in zip(data[6:10], (21, 14, 7, 0)))
    if len(data) < start + 4:
        return False
    sync, fmt, info = data[start:start + 3]
    version, bitrate, sample = (fmt >> 3) & 3, info >> 4, (info >> 2) & 3
    if sync != 255 or fmt & 230 != 226 or version == 1 or bitrate in (0, 15) or sample == 3:
        return False
    rates = ((32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320) if version == 3
             else (8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160))
    hz = (44100, 48000, 32000)[sample] // {3: 1, 2: 2, 0: 4}[version]
    size = (144000 if version == 3 else 72000) * rates[bitrate - 1] // hz + ((info >> 1) & 1)
    return len(data) >= start + size


def media(data, keys, image):
    if not data:
        raise ValueError
    lowered = data.lower()
    if any(k.lower().encode() in lowered for k in keys) or b".aliyuncs.com/" in lowered:
        raise ValueError
    if image:
        with Image.open(BytesIO(data), formats=("PNG", "JPEG", "WEBP")) as pic:
            if pic.width * pic.height > 16_000_000:
                raise ValueError
            pic.load()
            return Image.MIME[pic.format]
    if data.startswith(b"RIFF") and data[8:12] == b"WAVE":
        studio_media._clip((data, "audio/wav"), "")
        return "audio/wav"
    if _mp3(data):
        return "audio/mpeg"
    raise ValueError
