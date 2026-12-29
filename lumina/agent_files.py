"""Directory grants, upload staging and guarded extraction for the agent engine."""

from __future__ import annotations

import io
import os
import re
import shutil
import stat
import tempfile
import threading
import time
from pathlib import Path

from fastapi import HTTPException
from PIL import Image
from pypdf import PdfReader

from . import import_images, office_import

GRANT_TTL = 4 * 3600
UPLOAD_TTL = 30 * 60
MAX_UPLOAD = 25 * 1024**2
MAX_TEXT = 512 * 1024
MAX_PDF_PAGES = 64
MAX_FILE_BYTES = 25 * 1024**2
_DEVICE = re.compile(r"^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)", re.IGNORECASE)
_SHORT = re.compile(r"~[0-9]{1,6}(?:\.[A-Za-z0-9]{0,8})?$")
_SAFE_NAME = re.compile(r"^[^\x00-\x1f\x7f/\\:*?\"<>|]{1,180}$")
_EXCLUDED_DIRS = {".git", ".ssh", "node_modules", ".attention-relay", ".svn", ".hg", "__pycache__"}
_EXCLUDED_FILES = re.compile(
    r"^(?:\.env.*|\.npmrc$|\.netrc$|preferences\.json$|\.auth-secret$|(?:lumina|auth|r3-cache)\.sqlite3(?:-.*)?$"
    r"|credentials.*|secrets?.*|id_rsa.*|id_dsa.*|id_ecdsa.*|id_ed25519.*"
    r"|.*\.(?:pem|key|p12|pfx|kdbx|crt|jks))$", re.IGNORECASE)
TEXT_EXT = {".txt", ".md", ".markdown", ".csv", ".json", ".yaml", ".yml", ".log", ".rst", ".tsv"}
ALLOWED_UPLOAD_EXT = TEXT_EXT | {".pdf", ".docx", ".pptx", ".png", ".jpg", ".jpeg", ".webp"}
IMAGE_EXT = {".png", ".jpg", ".jpeg", ".webp"}

_grants: dict[str, dict] = {}
_uploads: dict[str, dict] = {}
_lock = threading.RLock()


def _now() -> float:
    return time.time()


def _fail(status: int, detail: str):
    raise HTTPException(status, detail)


def _bad_segment(segment: str, *, windows: bool) -> bool:
    if not segment or segment in (".", "..") or len(segment) > 255:
        return True
    if any(ord(ch) < 32 or ch == "\x7f" for ch in segment):
        return True
    if segment != segment.rstrip(" ."):
        return True
    if any(ch in segment for ch in '<>"|?*'):
        return True
    if ":" in segment:
        return True
    if _SHORT.search(segment) or _DEVICE.match(segment):
        return True
    return False


def check_relative(raw) -> list[str]:
    """Reject traversal, absolute/UNC/device paths, ADS, 8.3 names and excluded files."""
    if not isinstance(raw, str) or not raw or len(raw) > 1024 or "\x00" in raw or "\\" in raw:
        _fail(422, "invalid_path")
    if raw.startswith("/") or re.match(r"^[A-Za-z]:", raw):
        _fail(422, "invalid_path")
    parts = raw.split("/")
    folded_dirs = []
    for segment in parts:
        if _bad_segment(segment, windows=True):
            _fail(422, "invalid_path")
        folded = segment.casefold()
        if folded in _EXCLUDED_DIRS or _EXCLUDED_FILES.match(folded):
            _fail(403, "path_forbidden")
        folded_dirs.append(folded)
    return parts


def _is_reparse(st: os.stat_result) -> bool:
    attrs = getattr(st, "st_file_attributes", 0)
    return bool(attrs & 0x400)


def _check_root_text(raw: str):
    if not isinstance(raw, str) or not raw or len(raw) > 4096 or "\x00" in raw:
        _fail(422, "invalid_root")
    if raw.startswith("\\\\") or raw.startswith("//") or raw.startswith("\\\\.\\") or raw.startswith("\\\\?\\"):
        _fail(422, "invalid_root")
    if re.search(r"[\r\n]", raw) or raw != raw.rstrip(" ."):
        _fail(422, "invalid_root")
    drive = ""
    rest = raw
    if re.match(r"^[A-Za-z]:", raw):
        drive, rest = raw[:2], raw[2:]
        if rest.startswith(("\\", "/")):
            rest = rest[1:]
    for segment in re.split(r"[\\/]", rest):
        if not segment:
            continue
        if _bad_segment(segment, windows=True):
            _fail(422, "invalid_root")
    if drive and ":" in rest:
        _fail(422, "invalid_root")


def canonical_root(raw) -> Path:
    _check_root_text(raw)
    try:
        candidate = Path(raw).expanduser()
        if not candidate.is_absolute():
            _fail(422, "invalid_root")
        resolved = candidate.resolve(strict=True)
        st = os.lstat(resolved)
    except HTTPException:
        raise
    except (OSError, ValueError, RuntimeError):
        _fail(422, "invalid_root")
    if not stat.S_ISDIR(st.st_mode) or _is_reparse(st) or resolved.parent == resolved:
        _fail(422, "invalid_root")
    try:
        home = Path.home().resolve(strict=True)
    except (OSError, RuntimeError):
        home = None
    if home is not None and resolved == home:
        _fail(422, "invalid_root")
    return resolved


def _sweep(now: float | None = None):
    moment = _now() if now is None else now
    with _lock:
        for gid in [k for k, v in _grants.items() if v["expires"] <= moment]:
            del _grants[gid]
        expired = [k for k, v in _uploads.items() if v["expires"] <= moment]
        for uid in expired:
            entry = _uploads.pop(uid)
            shutil.rmtree(entry["dir"], ignore_errors=True)


def register_grant(uid: str, raw_path) -> dict:
    root = canonical_root(raw_path)
    label = root.name or "文件夹"
    label = "".join(ch for ch in label if ch.isprintable() and ch not in "/\\\x00")[:80] or "文件夹"
    gid = "grant_" + os.urandom(12).hex()
    with _lock:
        _sweep()
        _grants[gid] = {"id": gid, "uid": uid, "root": root, "label": label,
                        "created": _now(), "expires": _now() + GRANT_TTL}
    return {"grant_id": gid, "label": label}


def revoke_grants(uid: str) -> int:
    with _lock:
        keep, removed = {}, 0
        for gid, entry in _grants.items():
            if entry["uid"] == uid:
                removed += 1
            else:
                keep[gid] = entry
        _grants.clear()
        _grants.update(keep)
        uploads = [entry for key, entry in _uploads.items() if entry["uid"] == uid]
        for key in [key for key, entry in _uploads.items() if entry["uid"] == uid]:
            del _uploads[key]
    for entry in uploads:
        shutil.rmtree(entry["dir"], ignore_errors=True)
    return removed


def cleanup_all_uploads() -> None:
    with _lock:
        entries = list(_uploads.values())
        _uploads.clear()
    for entry in entries:
        shutil.rmtree(entry["dir"], ignore_errors=True)


def resolve_grants(uid: str, ids) -> list[dict]:
    if not isinstance(ids, list) or len(ids) > 8 or any(not isinstance(x, str) for x in ids):
        _fail(422, "invalid_grant")
    moment = _now()
    out = []
    with _lock:
        _sweep(moment)
        for gid in ids:
            entry = _grants.get(gid)
            if not entry or entry["uid"] != uid or entry["expires"] <= moment:
                _fail(422, "invalid_grant")
            out.append(dict(entry))
    return out


def _classify_upload(name: str, ext: str, data: bytes) -> str:
    if ext == ".pdf":
        if not data.startswith(b"%PDF-"):
            _fail(415, "invalid_upload_type")
        return "pdf"
    if ext in (".docx", ".pptx"):
        if not data.startswith(b"PK\x03\x04"):
            _fail(415, "invalid_upload_type")
        try:
            kind = office_import.classify(data)
        except Exception:
            kind = None
        if kind != ext[1:]:
            _fail(415, "invalid_upload_type")
        return kind
    if ext in IMAGE_EXT:
        detected = import_images.sniff(data)
        expected = {"png": "PNG", "jpg": "JPEG", "jpeg": "JPEG", "webp": "WEBP"}[ext[1:]]
        if not detected or detected[0] != expected:
            _fail(415, "invalid_upload_type")
        try:
            import_images.normalize(data)
        except HTTPException as exc:
            _fail(413 if exc.status_code == 413 else 415, "invalid_upload_type")
        return "image"
    if b"\x00" in data:
        _fail(415, "invalid_upload_type")
    try:
        data.decode("utf-8-sig")
    except UnicodeDecodeError:
        _fail(415, "invalid_upload_type")
    return "text"


def save_upload(uid: str, filename: str, data: bytes) -> dict:
    if (not isinstance(filename, str) or not _SAFE_NAME.fullmatch(filename)
            or _bad_segment(filename, windows=True)):
        _fail(422, "invalid_filename")
    if filename != filename.strip() or filename.startswith((".", "~")):
        _fail(422, "invalid_filename")
    ext = os.path.splitext(filename.lower())[1]
    if ext not in ALLOWED_UPLOAD_EXT:
        _fail(415, "invalid_upload_type")
    if not data or len(data) > MAX_UPLOAD:
        _fail(413, "upload_too_large")
    kind = _classify_upload(filename, ext, data)
    directory = Path(tempfile.mkdtemp(prefix="attention-upload-"))
    try:
        os.chmod(directory, 0o700)
        target = directory / filename
        fd = os.open(target, os.O_WRONLY | os.O_CREAT | os.O_EXCL | getattr(os, "O_NOFOLLOW", 0), 0o600)
        with os.fdopen(fd, "wb") as fh:
            fh.write(data)
    except OSError:
        shutil.rmtree(directory, ignore_errors=True)
        _fail(500, "upload_failed")
    upload_id = "upl_" + os.urandom(12).hex()
    with _lock:
        _sweep()
        _uploads[upload_id] = {"id": upload_id, "uid": uid, "dir": str(directory), "name": filename,
                               "size": len(data), "kind": kind, "created": _now(),
                               "expires": _now() + UPLOAD_TTL}
    return {"upload_id": upload_id, "name": filename, "size": len(data), "kind": kind}


def resolve_uploads(uid: str, ids) -> list[dict]:
    if not isinstance(ids, list) or len(ids) > 8 or any(not isinstance(x, str) for x in ids):
        _fail(422, "invalid_upload")
    moment = _now()
    out = []
    with _lock:
        _sweep(moment)
        for upload_id in ids:
            entry = _uploads.get(upload_id)
            if not entry or entry["uid"] != uid or entry["expires"] <= moment:
                _fail(422, "invalid_upload")
            out.append(dict(entry))
    return out


def cleanup_uploads(ids) -> None:
    with _lock:
        entries = [_uploads.pop(uid, None) for uid in (ids or ())]
    for entry in entries:
        if entry:
            shutil.rmtree(entry["dir"], ignore_errors=True)


def sweep_uploads() -> int:
    _sweep()
    return len(_uploads)


def _within(root: Path, target: Path) -> bool:
    try:
        rel = os.path.relpath(str(target), str(root))
    except ValueError:
        return False
    return rel != ".." and not rel.startswith(".." + os.sep) and not os.path.isabs(rel)


def resolve_in_root(root: Path, raw_rel: str, *, allow_dir: bool = False) -> tuple[Path, os.stat_result]:
    parts = check_relative(raw_rel)
    current = Path(root)
    st = None
    for index, segment in enumerate(parts):
        current = current / segment
        try:
            st = os.lstat(current)
        except OSError:
            _fail(404, "file_not_found")
        if stat.S_ISLNK(st.st_mode) or _is_reparse(st):
            _fail(403, "path_forbidden")
        last = index == len(parts) - 1
        if last:
            break
        if not stat.S_ISDIR(st.st_mode):
            _fail(404, "file_not_found")
    if st is None or not (stat.S_ISREG(st.st_mode) or (allow_dir and stat.S_ISDIR(st.st_mode))):
        _fail(403, "path_forbidden")
    try:
        canonical = current.resolve(strict=True)
        after = os.lstat(canonical)
    except (OSError, RuntimeError):
        _fail(404, "file_not_found")
    if stat.S_ISLNK(after.st_mode) or _is_reparse(after) or not _within(root.resolve(strict=True), canonical):
        _fail(403, "path_forbidden")
    if not (stat.S_ISREG(after.st_mode) or (allow_dir and stat.S_ISDIR(after.st_mode))):
        _fail(403, "path_forbidden")
    return canonical, after


def _extract_pdf(data: bytes) -> str:
    try:
        reader = PdfReader(io.BytesIO(data), strict=True)
        if reader.is_encrypted:
            _fail(422, "encrypted_pdf")
        if len(reader.pages) > MAX_PDF_PAGES:
            _fail(413, "pdf_too_long")
        parts = []
        total = 0
        for page in reader.pages:
            text = page.extract_text() or ""
            text = text.replace("\r\n", "\n").replace("\r", "\n").replace("\x00", "")
            chunk = f"\n[第 {len(parts) + 1} 页]\n{text}"
            if total + len(chunk.encode()) > MAX_TEXT:
                remaining = MAX_TEXT - total
                if remaining > 0:
                    parts.append(chunk.encode()[:remaining].decode("utf-8", "ignore"))
                break
            parts.append(chunk)
            total += len(chunk.encode())
        return "".join(parts).strip()
    except HTTPException:
        raise
    except Exception:
        _fail(422, "invalid_pdf")


def _extract_office(data: bytes, ext: str) -> str:
    kind = ext[1:]
    detected = office_import.classify(data)
    if detected != kind:
        _fail(422, "invalid_office")
    try:
        blocks, _ = office_import.parse(data, kind)
    except HTTPException:
        raise
    except Exception:
        _fail(422, "invalid_office")
    lines = []
    for block in blocks:
        if not office_import.visible(block) or block.get("formula_status") == "unverified":
            continue  # speaker notes and unverified formulas are not sent to the agent by default
        if block.get("kind") == "image":
            lines.append(f"[图片] {block.get('alt', '')}")
        else:
            text = block.get("text", "")
            if text:
                lines.append(text)
    joined = "\n".join(lines)
    return joined.encode()[:MAX_TEXT].decode("utf-8", "ignore")


def _extract_image(data: bytes) -> str:
    clean, ext, mime = import_images.normalize(data)
    try:
        with Image.open(io.BytesIO(clean), formats=({"png": "PNG", "jpeg": "JPEG", "webp": "WEBP"}[ext],)) as pic:
            width, height = pic.width, pic.height
    except Exception:
        width = height = 0
    return f"[图片文件] 类型 {mime}，尺寸 {width}x{height}"


def extract_in_root(root: Path, raw_rel: str) -> dict:
    path, st = resolve_in_root(root, raw_rel)
    if st.st_size > MAX_FILE_BYTES:
        _fail(413, "file_too_large")
    try:
        fd = os.open(path, os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0))
    except OSError:
        _fail(404, "file_not_found")
    try:
        opened = os.fstat(fd)
        if not stat.S_ISREG(opened.st_mode) or (opened.st_dev, opened.st_ino) != (st.st_dev, st.st_ino):
            _fail(403, "path_forbidden")
        with os.fdopen(fd, "rb") as fh:
            fd = -1
            data = fh.read(MAX_FILE_BYTES + 1)
        if len(data) > MAX_FILE_BYTES:
            _fail(413, "file_too_large")
        try:
            canonical = path.resolve(strict=True)
            after = os.lstat(canonical)
        except (OSError, RuntimeError):
            _fail(404, "file_not_found")
        if (after.st_ino, after.st_dev) != (opened.st_ino, opened.st_dev) or not _within(root.resolve(strict=True), canonical):
            _fail(403, "path_forbidden")
    finally:
        if fd >= 0:
            os.close(fd)
    name = path.name
    ext = os.path.splitext(name.lower())[1]
    if data.startswith(b"%PDF-") or ext == ".pdf":
        text, kind = _extract_pdf(data), "pdf"
    elif ext in (".docx", ".pptx"):
        text, kind = _extract_office(data, ext), ext[1:]
    elif ext in IMAGE_EXT or import_images.sniff(data):
        text, kind = _extract_image(data), "image"
    else:
        if b"\x00" in data:
            _fail(415, "invalid_text")
        try:
            text = data.decode("utf-8-sig")
        except UnicodeDecodeError:
            _fail(415, "invalid_text")
        kind = "text"
    text = text.replace("\x00", "")
    if len(text.encode()) > MAX_TEXT:
        text = text.encode()[:MAX_TEXT].decode("utf-8", "ignore")
    return {"text": text, "kind": kind, "name": name}
