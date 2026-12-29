"""Private streams, exclusive local writes and bounded multipart staging."""

import hashlib
import json
import os
import re
import shutil
from contextlib import asynccontextmanager, contextmanager
from pathlib import Path
from uuid import uuid4

from fastapi import HTTPException
from starlette.datastructures import UploadFile
from starlette.formparsers import MultiPartException, MultiPartParser

_MIB = 1024**2


def _path(key):
    if not re.fullmatch(r"[a-f0-9]{64}/[a-f0-9]{32}/[a-f0-9]{64}\.(pdf|jpeg|png|webp|wav|mp3|bin)", key):
        raise HTTPException(404, "file_not_found")
    return Path(os.getenv("LUMINA_LIBRARY_DIR", "/data/library")) / key


def put(key, stream):
    path = _path(key)
    path.parent.mkdir(parents=True, mode=0o700, exist_ok=True)
    dest = path.open("xb")
    try:
        with dest:
            shutil.copyfileobj(stream, dest)
    except BaseException:
        delete(key)
        raise


def delete(key):
    _path(key).unlink(missing_ok=True)


def read(key, interval=None):
    path = _path(key)
    if not path.is_file():
        raise HTTPException(404, "file_not_found")
    start, stop = interval or (0, path.stat().st_size)

    def blocks():
        with path.open("rb") as stream:
            stream.seek(start)
            while stream.tell() < stop and (data := stream.read(min(65536, stop - stream.tell()))):
                yield data

    return blocks()


@contextmanager
def _stage(uid, stream=None, ext=None):
    """Only the operation that created an object can roll it back."""
    if stream is None:
        yield None, 0, None
        return
    stream.seek(0)
    digest = hashlib.file_digest(stream, "sha256").hexdigest()
    size = stream.seek(0, 2)
    key = f"{hashlib.sha256(uid.encode()).hexdigest()}/{uuid4().hex}/{digest}.{ext}"
    stream.seek(0)
    try:
        put(key, stream)
    except OSError:
        raise HTTPException(502, "storage_failed") from None
    try:
        yield key, size, digest
    except BaseException:
        delete(key)
        raise


class _BoundedParser(MultiPartParser):
    complete = False

    def on_end(self):
        self.complete = True

    def on_part_begin(self):
        self.count = 0
        super().on_part_begin()

    def on_part_data(self, data, start, end):
        self.count += end - start
        if self.count > (self.file_limit if self._current_part.file else 8 * _MIB):
            raise HTTPException(413, "part_too_large")
        super().on_part_data(data, start, end)


@asynccontextmanager
async def _upload(request, field, limit, request_limit=60):
    async def chunks():
        total = 0
        async for data in request.stream():
            total += len(data)
            if total > request_limit * _MIB:
                raise HTTPException(413, "request_too_large")
            yield data

    form = None
    try:
        mime = request.headers.get("content-type", "").split(";")[0].strip().lower()
        if mime == "application/json":
            yield json.loads(b"".join([chunk async for chunk in chunks()])), None
        elif mime == "multipart/form-data":
            parser = _BoundedParser(request.headers, chunks(), max_files=1, max_fields=3, max_part_size=8 * _MIB)
            parser.file_limit = limit * _MIB
            form = await parser.parse()
            if not parser.complete:
                for pending in parser._files_to_close_on_error:
                    pending.close()
                raise HTTPException(422, "invalid_multipart")
            fields = dict(form)
            file = fields.pop(field, None)
            if len(form) != len(form.multi_items()) or not isinstance(file, UploadFile):
                raise HTTPException(422, "invalid_multipart")
            yield fields, file
        else:
            raise HTTPException(415, "unsupported_type")
    except (MultiPartException, ValueError, RecursionError):
        raise HTTPException(422, "invalid_request") from None
    finally:
        if form is not None:
            await form.close()
