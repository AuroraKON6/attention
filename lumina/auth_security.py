"""Private headers and per-IP request ceiling for the public /auth/* surface."""

from __future__ import annotations

from collections import deque
from threading import Lock
import time

from fastapi.responses import JSONResponse
from starlette._utils import get_route_path
from starlette.datastructures import MutableHeaders

IP_WINDOW, IP_LIMIT = 60.0, 300
PRIVATE = {"Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff"}
_ip_lock = Lock()
_ip_hits: dict[str, deque] = {}


def reset_ip_limits() -> None:
    with _ip_lock:
        _ip_hits.clear()


def allow_ip(ip: str, now: float) -> bool:
    with _ip_lock:
        hits = _ip_hits.get(ip)
        if hits is None:
            if len(_ip_hits) > 1024:
                for key in [k for k, v in _ip_hits.items() if not v or v[-1] <= now - IP_WINDOW][:256]:
                    _ip_hits.pop(key, None)
            hits = _ip_hits[ip] = deque()
        while hits and hits[0] <= now - IP_WINDOW:
            hits.popleft()
        if len(hits) >= IP_LIMIT:
            return False
        hits.append(now)
        return True


class SecurityMiddleware:
    """Auth headers plus per-IP ceiling; uses scope client IP only, never X-Forwarded-For."""

    def __init__(self, app):
        self.app = app

    async def __call__(self, scope, receive, send):
        path = get_route_path(scope) if scope["type"] == "http" else ""
        if not (path == "/auth" or path.startswith("/auth/")):
            return await self.app(scope, receive, send)
        client = scope.get("client")  # direct peer IP only; never parse proxy headers here
        if not allow_ip(str(client[0]) if client else "unknown", time.monotonic()):
            response = JSONResponse({"detail": "rate_limited", "code": "ip_rate_limited"}, 429,
                                    {**PRIVATE, "Retry-After": "60"})
            return await response(scope, receive, send)

        async def respond(message):
            if message["type"] == "http.response.start":
                headers = MutableHeaders(scope=message)
                headers["Cache-Control"], headers["X-Content-Type-Options"] = "private, no-store", "nosniff"
            await send(message)

        await self.app(scope, receive, respond)
