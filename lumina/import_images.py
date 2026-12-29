"""Decode, sanitize and stage user or Office images in private storage."""

from __future__ import annotations

import hashlib
import io
import warnings
from contextlib import ExitStack, contextmanager

from fastapi import HTTPException
from PIL import Image

from . import storage

MAX_UPLOAD = 10 * 1024**2
MAX_OUTPUT = 10 * 1024**2
MAX_PIXELS = 12_000_000


def sniff(data):
    """Identify PNG/JPEG/WEBP from magic bytes, ignoring names and declared MIME."""
    if data.startswith(b"\x89PNG\r\n\x1a\n"):
        return "PNG", "png", "image/png"
    if data.startswith(b"\xff\xd8\xff"):
        return "JPEG", "jpeg", "image/jpeg"
    if len(data) >= 12 and data[:4] == b"RIFF" and data[8:12] == b"WEBP":
        return "WEBP", "webp", "image/webp"
    return None


def normalize(data, *, max_bytes=MAX_UPLOAD, max_pixels=MAX_PIXELS):
    """Decode, enforce pixel and byte caps, re-encode without EXIF or auxiliary metadata."""
    if not isinstance(data, (bytes, bytearray)) or len(data) > max_bytes:
        raise HTTPException(413, "image_too_large")
    detected = sniff(bytes(data))
    if detected is None:
        raise HTTPException(415, "invalid_image_type")
    fmt, ext, mime = detected
    try:
        with warnings.catch_warnings():
            warnings.simplefilter("error", Image.DecompressionBombWarning)
            image = Image.open(io.BytesIO(data), formats=[fmt])
            try:
                if image.width <= 0 or image.height <= 0:
                    raise HTTPException(415, "invalid_image_type")
                if image.width * image.height > max_pixels:
                    raise HTTPException(413, "image_too_large")
                image.load()
                clean = image.convert("RGB" if fmt == "JPEG" else "RGBA")
            finally:
                image.close()
        clean.info.clear()
        output = io.BytesIO()
        if fmt == "JPEG":
            clean.save(output, format="JPEG", quality=90)
        elif fmt == "WEBP":
            clean.save(output, format="WEBP", quality=90)
        else:
            clean.save(output, format="PNG")
        clean.close()
        result = output.getvalue()
        if len(result) > MAX_OUTPUT:
            raise HTTPException(413, "image_too_large")
        return result, ext, mime
    except HTTPException:
        raise
    except (Image.DecompressionBombError, Image.DecompressionBombWarning):
        raise HTTPException(413, "image_too_large") from None
    except (ValueError, OSError, SyntaxError, EOFError, RuntimeError):
        raise HTTPException(415, "invalid_image_type") from None


def image_id(clean):
    return "img_" + hashlib.sha256(clean).hexdigest()[:16]


def media_type(key):
    ext = key.rsplit(".", 1)[-1]
    return {"png": "image/png", "jpeg": "image/jpeg", "webp": "image/webp"}.get(ext, "application/octet-stream")


@contextmanager
def stage_payloads(uid, payloads):
    """Stage normalized images; rollback every staged object if the caller fails."""
    with ExitStack() as stack:
        items, seen = [], {}
        for raw in payloads:
            clean, ext, mime = normalize(raw)
            ident = image_id(clean)
            if ident in seen:
                items.append(seen[ident])
                continue
            key, size, _ = stack.enter_context(storage._stage(uid, io.BytesIO(clean), ext))
            entry = {"image_id": ident, "key": key, "size": size, "ext": ext, "mime": mime}
            seen[ident] = entry
            items.append(entry)
        yield items


def unique_bytes(items):
    return sum({item["key"]: item["size"] for item in items}.values())
