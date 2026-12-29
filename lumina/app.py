"""Lumina Study entrypoint: health, subscription context and router mounting."""

from __future__ import annotations

import asyncio
import hmac
import json
import os
import re
from contextlib import asynccontextmanager, closing
from pathlib import Path, PurePosixPath
from time import monotonic

from fastapi import Depends, FastAPI, WebSocket, HTTPException
from fastapi.exception_handlers import request_validation_exception_handler
from fastapi.exceptions import RequestValidationError
from fastapi.responses import FileResponse, JSONResponse
from fastapi.staticfiles import StaticFiles
from starlette.requests import HTTPConnection
from starlette._utils import get_route_path
from starlette.datastructures import MutableHeaders, QueryParams

from . import agent, ai_access, auth_server, adapters, annotations, courses, db, documents, explore, graph_insight, library, mindmap, notes, reviews, sources_v3, study_context, tutor
from . import bailian_ai, checkpoint, concepts, entitlements, icap, knowledge_graph, learning_profile, paper_matrix, studio, studio_works, study_days, vibe_learn
from .models import MePatch
from . import agent_files, agent_runtime, auth_season, backup_api, card_drafts, image_pdf, learning_export, obsidian_zip
from . import origin, outbound
from .studio_store import RevisionConflict
from .tokens import verify_hs256, verify_scoped

_DIST = Path(os.getenv("LUMINA_STATIC_DIR") or (Path(__file__).resolve().parent.parent / "web" / "dist"))
_LICENSE_FILES = (
    "LICENSE_PDFJS.txt", "LICENSE_LIBERATION.txt", "LICENSE_FOXIT.txt",
    "LICENSE_ADOBE_CMAP.txt", "LICENSE_WASM.txt", "LICENSE_WEB_RUNTIME.txt",
)
_PUBLIC = {
    "/health", "/", "/assets", "/favicon.svg", "/favicon.ico", "/manifest.webmanifest", "/sw.js",
    "/THIRD_PARTY_NOTICES.txt", *(f"/licenses/{name}" for name in _LICENSE_FILES),
}
_NO_CENTER_REFRESH = {"/v3/documents/paper-matrix", "/v3/settings/learning-profile"}
_AGENT_SCOPED = re.compile(r"^/v3/agent/(?:grants(?:/|$)|runs/[0-9A-Za-z-]{1,64}/(?:anthropic/v1/messages|files/read)$)")
_AGENT_SCOPES = ("agent_run", "agent_control")


def _central_auth_enabled(secret: str) -> bool:
    if os.getenv("ATTENTION_AUTH_DB", "").strip():
        return True
    auth_secret = os.getenv("ATTENTION_AUTH_SECRET", "")
    return bool(secret and auth_secret and hmac.compare_digest(auth_secret, secret))


def _require_jwt(app, secret: str):
    async def gate(scope, receive, send):
        if scope["type"] not in ("http", "websocket"):
            return await app(scope, receive, send)
        ws = scope["type"] == "websocket"
        path = get_route_path(scope)
        if not ws and (path in _PUBLIC or path.startswith("/assets/")):
            return await app(scope, receive, send)
        headers = MutableHeaders(scope=scope)
        credentials = headers.getlist("authorization")
        if ws:
            credentials.extend("Bearer " + t for t in QueryParams(scope["query_string"]).getlist("token"))
            scope["query_string"] = b""  # keep WS tickets out of Uvicorn's handshake log
        scheme, _, token = credentials[0].partition(" ") if len(credentials) == 1 else ("", "", "")
        bearer = scheme.lower() == "bearer" and bool(token)
        central = _central_auth_enabled(secret)
        verify_secret = os.getenv("ATTENTION_AUTH_SECRET", "").strip() or (secret or None)
        agent_scoped = bool(bearer and _AGENT_SCOPED.match(path))
        user = None
        subject = None
        if bearer:
            if central:
                user = auth_server.verify_bearer(token, secret=verify_secret)
                if user is not None:
                    subject = user["user_id"]
                elif agent_scoped and secret:
                    claims = verify_scoped(token, secret, None)
                    if claims and claims.get("scope") in _AGENT_SCOPES:
                        subject = claims["sub"]
            elif agent_scoped:
                claims = verify_scoped(token, secret, None)
                if claims and ("scope" not in claims or claims.get("scope") in _AGENT_SCOPES):
                    subject = claims["sub"]
            else:
                subject = verify_hs256(token, secret)
        if subject is None:
            if ws:
                socket = WebSocket(scope, receive, send)
                await socket.accept()  # pre-upgrade close would produce HTTP 403
                return await socket.close(1008)
            response = JSONResponse({"detail": "Unauthorized"}, 401, {"WWW-Authenticate": "Bearer"})
            return await response(scope, receive, send)
        headers["x-user-id"] = subject  # replace every client value before dependencies run
        outbound.switch_user(subject)  # an account switch empties the outbound audit trail at once
        center = os.getenv("ATTENTION_AUTH_CENTER_URL", "").strip().rstrip("/")
        authority = ai_access.RequestAuthority(subject, token, center) if bearer else None
        authority_ctx = ai_access.bind_request_authority(authority) if authority is not None else None
        read_only_local = (not ws and scope.get("method") == "GET" and path in _NO_CENTER_REFRESH)
        refresh_center = (authority is not None and ai_access.trusted_center(authority)
                          and not ws and not read_only_local)
        live_ctx = ctx = None
        live_user = user
        live_rejected = False
        if user is not None:
            ai_access.clear_rejected(subject)
            ai_access.update_display(subject, user)
        elif refresh_center:
            live_user, live_rejected = await asyncio.to_thread(
                ai_access.live_for_request, subject, authority)
        if user is not None:
            ctx = ai_access.bind_central_user(subject, bool(user.get("ai_unlimited")),
                                              user.get("plan"), user.get("plan_until"))
            live_ctx = ai_access.bind_request_live(ai_access.RequestLive(subject, user, False))
        elif refresh_center:
            if live_rejected:
                ctx = ai_access.bind_central_user(subject, False, "free", None)
            elif live_user is not None:
                ctx = ai_access.bind_central_user(subject, bool(live_user.get("ai_unlimited")),
                                                  live_user.get("plan"), live_user.get("plan_until"))
            else:
                ctx = ai_access.bind_central_user(subject, False, "free", None)
            live_ctx = ai_access.bind_request_live(
                ai_access.RequestLive(subject, live_user if not live_rejected else None, live_rejected))
        try:
            await app(scope, receive, send)
        finally:
            if live_ctx is not None:
                ai_access.reset_request_live(live_ctx)
            if authority_ctx is not None:
                ai_access.reset_request_authority(authority_ctx)
            if ctx is not None:
                ai_access.reset_central_user(ctx)
    return gate


async def _query_fields(request: HTTPConnection):
    if request.url.path.startswith("/v3/"):
        fields = request.scope["route"].dependant.query_params
        if set(request.query_params).difference(field.alias for field in fields):
            raise HTTPException(422, "unknown_field")


def _private(app):
    async def gate(scope, receive, send):
        async def respond(message):
            if message["type"] == "http.response.start":
                MutableHeaders(scope=message)["Cache-Control"] = "private, no-store"
            await send(message)
        path = get_route_path(scope) if scope["type"] == "http" else "/"
        await app(scope, receive, send if path in _PUBLIC or path.startswith("/assets/") else respond)
    return gate


@asynccontextmanager
async def lifespan(app: FastAPI):
    with closing(db.connect()) as conn:
        app.state.schema_tables = db.init_db(conn)
        app.state.db_backend = "postgres" if isinstance(conn, db.Postgres) else "sqlite"
        studio_works.store.recover_interrupted(conn)
    try:
        yield
    finally:
        await agent_runtime.cancel_all_runs()
        agent_files.cleanup_all_uploads()


def create_app() -> FastAPI:
    ai_access.reset_display_cache()
    app = FastAPI(title="Lumina Study", version="1.0", lifespan=lifespan)
    started = monotonic()
    raw_secret = os.getenv("LUMINA_JWT_SECRET")
    secret = raw_secret or ""
    secured = raw_secret is not None or bool(os.getenv("ATTENTION_AUTH_DB", "").strip())
    if secured:
        app.add_middleware(_require_jwt, secret=secret)
    app.add_middleware(_private)
    for module in (courses, notes, reviews, explore, tutor, learning_profile, paper_matrix, documents, library, sources_v3, annotations, study_context,
                   study_days, checkpoint, entitlements, bailian_ai, concepts, knowledge_graph, icap, studio, vibe_learn,
                   mindmap, graph_insight, agent, studio_works, backup_api, obsidian_zip, origin, outbound,
                   card_drafts, learning_export, image_pdf, auth_season):
        app.include_router(module.router, dependencies=[Depends(_query_fields)])
    app.include_router(auth_season.learning, dependencies=[Depends(_query_fields)])

    @app.exception_handler(RequestValidationError)
    async def invalid(request, exc):
        if request.url.path.startswith("/v3/"):
            return JSONResponse({"detail": "invalid_request"}, 422)
        return await request_validation_exception_handler(request, exc)

    @app.exception_handler(adapters.UrlRejected)
    async def _url_rejected(request, exc):
        return JSONResponse(status_code=422, content={"detail": str(exc)})

    @app.exception_handler(adapters.AdapterError)
    async def _adapter_failed(request, exc):
        return JSONResponse(status_code=502, content={"detail": "upstream_failed"})

    @app.exception_handler(RevisionConflict)
    async def _revision_conflict(request, exc):
        return JSONResponse(status_code=409, content={"detail": "revision_conflict",
                                                      "current_rev": exc.current_rev})

    @app.get("/health")
    async def health() -> dict:
        return {"ok": True, "db_backend": app.state.db_backend, "schema_tables": app.state.schema_tables,
                "auth_mode": "jwt" if secured else "header-dev",
                "active_ws_connections": tutor.active_connections(), "uptime_sec": int(monotonic() - started)}

    def _me_view(user, unavailable=False) -> dict:
        return {**db.user_view(user), **entitlements.benefits(
            user, db.now(), display=True, unavailable=unavailable),
            "learning_profile": learning_profile.of_user(user)}

    @app.get("/me")
    def me(ctx=Depends(db.session_ctx)) -> dict:
        conn, user = ctx
        unavailable = ai_access.refresh_display(user["id"])
        return _me_view(entitlements.account(conn, user["id"]), unavailable)

    @app.patch("/me")
    def patch_me(payload: MePatch, ctx=Depends(db.session_ctx)) -> dict:
        conn, user = ctx
        avatar = payload.avatar.model_dump()
        with db.tx(conn, user["id"]):
            conn.execute(
                "UPDATE users SET avatar_json=? WHERE id=?",
                (json.dumps(avatar, ensure_ascii=False), user["id"]),
            )
            row = conn.execute("SELECT * FROM users WHERE id=?", (user["id"],)).fetchone()
            return _me_view(row)

    worker = _DIST / "sw.js"
    if not worker.is_file():
        worker = _DIST.parent / "public/sw.js"
    if worker.is_file():
        @app.get("/sw.js", include_in_schema=False)
        def notifications() -> FileResponse:
            return FileResponse(worker, media_type="text/javascript")

    def public_file(relative_name: str) -> Path:
        rel = PurePosixPath(relative_name)
        if rel.is_absolute() or not rel.parts or any(part in ("", ".", "..") for part in rel.parts):
            raise HTTPException(status_code=404)
        for root in (_DIST, _DIST.parent / "public"):
            try:
                static_root = root.resolve(strict=True)
            except (OSError, RuntimeError):
                continue
            probe = root
            linked = False
            for part in rel.parts:
                probe = probe / part
                if probe.is_symlink():
                    linked = True
                    break
            if linked or not probe.exists():
                continue
            try:
                resolved = probe.resolve(strict=True)
            except (OSError, RuntimeError):
                continue
            if resolved.is_relative_to(static_root) and resolved.is_file():
                return resolved
        raise HTTPException(status_code=404)

    @app.get("/THIRD_PARTY_NOTICES.txt", include_in_schema=False)
    def third_party_notices() -> FileResponse:
        return FileResponse(public_file("THIRD_PARTY_NOTICES.txt"), media_type="text/plain; charset=utf-8")

    @app.get("/licenses/{name}", include_in_schema=False)
    def license_notice(name: str) -> FileResponse:
        if name not in _LICENSE_FILES:
            raise HTTPException(status_code=404)
        return FileResponse(public_file("licenses/" + name), media_type="text/plain; charset=utf-8")

    if (_DIST / "index.html").is_file():
        if (_DIST / "assets").is_dir():
            app.mount("/assets", StaticFiles(directory=_DIST / "assets"), name="assets")

        @app.get("/", include_in_schema=False)
        def index() -> FileResponse:
            return FileResponse(_DIST / "index.html")

        if (_DIST / "favicon.svg").is_file():
            @app.get("/favicon.ico", include_in_schema=False)
            @app.get("/favicon.svg", include_in_schema=False)
            def favicon() -> FileResponse:
                return FileResponse(_DIST / "favicon.svg")

        if (_DIST / "manifest.webmanifest").is_file():
            @app.get("/manifest.webmanifest", include_in_schema=False)
            def manifest() -> FileResponse:
                return FileResponse(_DIST / "manifest.webmanifest", media_type="application/manifest+json")

    return app


app = create_app()
