"""Loopback desktop disaster backups and validated, one-time restore candidates."""

from __future__ import annotations

import ipaddress
import json
import os
import re
import secrets
import shutil
import stat
import tempfile
from datetime import datetime, timedelta, timezone
from pathlib import Path
from zipfile import BadZipFile, ZipFile

from fastapi import APIRouter, Depends, HTTPException, Request
from fastapi.concurrency import run_in_threadpool
from fastapi.responses import FileResponse
from starlette.background import BackgroundTask

from . import db, storage

router = APIRouter(prefix="/v3/backup")
CANDIDATE = re.compile(r"restore_[0-9a-f]{48}")
SHA256 = re.compile(r"[0-9a-f]{64}")
MAX_UPLOAD = 8 * 1024**3
MAX_UNPACKED = 16 * 1024**3
MAX_ENTRIES = 1024


def _loopback(request: Request) -> bool:
    try:
        return bool(request.client and ipaddress.ip_address(request.client.host).is_loopback)
    except ValueError:
        return False


def _capability(request: Request) -> tuple[bool, str]:
    if os.getenv("ATTENTION_PARENT_PIPE") != "1" or not _loopback(request):
        return False, "desktop_only"
    if getattr(request.app.state, "db_backend", "sqlite") != "sqlite":
        return False, "sqlite_only"
    target = os.getenv("LUMINA_DATABASE_URL", "")
    if target.startswith(("postgres://", "postgresql://")):
        return False, "sqlite_only"
    return True, "ok"


def _available(request: Request) -> None:
    if not _capability(request)[0]:
        raise HTTPException(403, "backup_unavailable")


def _paths() -> tuple[Path, Path, Path]:
    library = Path(os.getenv("LUMINA_LIBRARY_DIR", "/data/library"))
    database = Path(os.getenv("LUMINA_DB", str(library.parent / db.DEFAULT_DB)))
    return database, library, library.parent / "restore-candidates"


@router.get("/capabilities")
def capabilities(request: Request) -> dict:
    available, reason = _capability(request)
    return {"available": available, "reason": reason, "apply": "desktop_ipc"}


def _backup_module():
    # Desktop IPC owns backups; keep the helper import lazy so SaaS/Sidecar containers without scripts/ still boot.
    from scripts import backup_restore_v3 as backup
    return backup


def _export(database: Path, library: Path, destination: Path) -> tuple[Path, str]:
    backup = _backup_module()
    library.mkdir(mode=0o700, parents=True, exist_ok=True)
    bundle = destination / "bundle"
    result = backup.backup(database, library, bundle)
    archive = destination / "attention-v3-backup.zip"
    with ZipFile(archive, "x") as output:
        for name in (backup.DB, backup.ZIP, backup.MANIFEST, backup.CHECKSUM):
            output.write(bundle / name, name)
    return archive, result["manifest_sha256"]


@router.get("/export")
async def export(request: Request) -> FileResponse:
    _available(request)
    database, library, candidates = _paths()
    candidates.mkdir(mode=0o700, parents=True, exist_ok=True)
    temporary = Path(tempfile.mkdtemp(prefix="export-", dir=candidates))
    try:
        archive, digest = await run_in_threadpool(_export, database, library, temporary)
    except Exception:
        shutil.rmtree(temporary, ignore_errors=True)
        raise
    return FileResponse(
        archive, media_type="application/zip", filename="attention-v3-backup.zip",
        headers={"X-Manifest-SHA256": digest},
        background=BackgroundTask(shutil.rmtree, temporary, ignore_errors=True),
    )


def _unpack_budget() -> int:
    return min(MAX_UNPACKED, _backup_module().unpack_budget())


def _outer_unpack(archive: Path, destination: Path, budget: int) -> int:
    backup = _backup_module()
    destination.mkdir(mode=0o700)
    allowed = {backup.DB, backup.ZIP, backup.MANIFEST, backup.CHECKSUM}
    used = 0
    try:
        with ZipFile(archive) as source:
            members = source.infolist()
            if len(members) != 4 or len(members) > MAX_ENTRIES:
                raise backup.InvalidBackup("backup root must contain exactly four files")
            names = [item.filename for item in members]
            if set(names) != allowed or len(set(names)) != len(names):
                raise backup.InvalidBackup("unsafe or duplicate backup member")
            if sum(item.file_size for item in members) > budget:
                raise backup.InvalidBackup("unpacked size limit exceeded")
            for item in members:
                name = item.filename
                path = Path(name)
                mode = item.external_attr >> 16
                if (path.is_absolute() or ".." in path.parts or "\\" in name or item.is_dir()
                        or stat.S_ISLNK(mode) or item.flag_bits & 1 or item.file_size > budget - used):
                    raise backup.InvalidBackup("unsafe archive member")
                with source.open(item) as src, (destination / name).open("xb") as output:
                    while chunk := src.read(1024 * 1024):
                        used += len(chunk)
                        if used > budget:
                            raise backup.InvalidBackup("unpacked size limit exceeded")
                        output.write(chunk)
    except (BadZipFile, NotImplementedError, RuntimeError) as error:
        raise backup.InvalidBackup("invalid backup archive") from error
    return used


def _validate(candidate: Path, uid: str, expected: str | None) -> dict:
    backup = _backup_module()
    budget = _unpack_budget()
    bundle = candidate / "bundle"
    used = _outer_unpack(candidate / "upload.zip", bundle, budget)
    result = backup.restore(bundle, candidate / "validated", expected, budget=budget - used, count_outer_db=False)
    now = datetime.now(timezone.utc)
    expires = now + timedelta(minutes=30)
    descriptor = {
        "version": 1, "user_id": uid, "manifest_sha256": result["manifest_sha256"],
        "created_at": now.strftime(db.TIME_FMT), "expires_at": expires.strftime(db.TIME_FMT),
    }
    (candidate / "candidate.json").write_text(json.dumps(descriptor, sort_keys=True), encoding="utf-8")
    (candidate / "upload.zip").unlink()
    return {**result, "status": "validated", "expires_at": descriptor["expires_at"]}


@router.post("/restore")
async def restore(request: Request, expected_sha256: str | None = None, ctx=Depends(db.session_ctx)) -> dict:
    _available(request)
    backup = _backup_module()
    if expected_sha256 is not None and not SHA256.fullmatch(expected_sha256):
        raise HTTPException(422, "invalid_checksum")
    async with storage._upload(request, "file", MAX_UPLOAD // 1024**2, MAX_UPLOAD // 1024**2) as (fields, file):
        if fields or file is None:
            raise HTTPException(422, "invalid_multipart")
        _, _, root = _paths()
        root.mkdir(mode=0o700, parents=True, exist_ok=True)
        candidate = root / ("restore_" + secrets.token_hex(24))
        candidate.mkdir(mode=0o700)
        try:
            size = 0
            with (candidate / "upload.zip").open("xb") as output:
                while chunk := await file.read(1024 * 1024):
                    size += len(chunk)
                    if size > MAX_UPLOAD:
                        raise HTTPException(413, "backup_too_large")
                    output.write(chunk)
            result = await run_in_threadpool(_validate, candidate, ctx[1]["id"], expected_sha256)
            return {"ok": True, "candidate_id": candidate.name, **result}
        except HTTPException:
            shutil.rmtree(candidate, ignore_errors=True)
            raise
        except Exception as error:
            shutil.rmtree(candidate, ignore_errors=True)
            detail = str(error) if isinstance(error, backup.InvalidBackup) else "backup_validation_failed"
            raise HTTPException(422, detail) from None
