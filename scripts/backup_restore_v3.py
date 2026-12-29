#!/usr/bin/env python3
"""Snapshot a v3 SQLite database and private volume, verify or restore off-line."""

import argparse
import hashlib
import json
import os
import re
import shutil
import sqlite3
import stat
import sys
from datetime import datetime, timezone
from contextlib import closing, contextmanager
from pathlib import Path
from tempfile import TemporaryDirectory
from zipfile import ZipFile

if __name__ == "__main__":
    sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from scripts import migrate_sqlite_to_pg as migration
from scripts import reconcile_library_blobs as blobs

DB = "lumina.sqlite3"
ZIP = "library.zip"
MANIFEST = "manifest.json"
CHECKSUM = "manifest.sha256"
DB_FILES = (DB, DB + "-wal", DB + "-shm")
DEFAULT_UNPACK_BUDGET = 16 * 1024**3
MAX_UNPACKED = DEFAULT_UNPACK_BUDGET
MAX_EXPANDED = DEFAULT_UNPACK_BUDGET
UNPACK_LIMIT = DEFAULT_UNPACK_BUDGET
MAX_UNPACKED_BYTES = DEFAULT_UNPACK_BUDGET


def unpack_budget():
    """Resolve the cumulative uncompressed byte budget (tests may lower any alias)."""
    for name in ("MAX_UNPACKED", "MAX_EXPANDED", "UNPACK_LIMIT", "MAX_UNPACKED_BYTES"):
        value = globals().get(name)
        if type(value) is int and value != DEFAULT_UNPACK_BUDGET:
            return max(0, value)
    return DEFAULT_UNPACK_BUDGET


def _exists(path):
    return path.exists() or path.is_symlink()


class InvalidBackup(ValueError):
    """Messages here must be safe to print even for untrusted input."""


def sha256(path):
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


@contextmanager
def staging(destination):
    """Publish only a complete, checked directory. Never restore over live data."""
    if destination.exists() or destination.is_symlink():
        raise InvalidBackup("destination already exists")
    with TemporaryDirectory(dir=destination.parent) as temp:
        stage = Path(temp) / "data"
        stage.mkdir(mode=0o700)
        yield stage
        if destination.exists() or destination.is_symlink():
            raise InvalidBackup("destination already exists")
        stage.rename(destination)


def _schema(conn):
    counts = {t: len(conn.execute(f"PRAGMA table_info({t})").fetchall()) for t in migration.TABLES}
    if all(counts[t] == len(migration.V82[t]) for t in migration.TABLES):
        return migration.V82
    return migration.COLUMNS


def tables(conn):
    migration.check_source(conn)  # integrity, schema, indexes, FK definitions and rows
    if not conn.execute("PRAGMA table_info(documents)").fetchone():
        raise InvalidBackup("expected eight v3 tables")
    return migration.snapshot(conn, schema=_schema(conn))  # same ordered full-row digests as PG migration


def _verify_upgrade(path):
    """Upgrade an isolated copy of an old 82 package, never the restored or live file."""
    with closing(sqlite3.connect(":memory:")) as copy:
        with blobs.reader(path) as src:
            before = migration.snapshot(src, schema=migration.V82)
            src.backup(copy)
        migration.schema_upgrade.upgrade(copy)
        if migration.snapshot(copy, schema=migration.V82) != before:
            raise InvalidBackup("restored upgrade changed legacy content")
        if copy.execute("SELECT count(*) FROM review_logs WHERE evidence_json<>'{}'").fetchone()[0]:
            raise InvalidBackup("restored evidence_json default changed")
        if copy.execute("SELECT count(*) FROM documents WHERE ai_excluded<>0").fetchone()[0]:
            raise InvalidBackup("restored ai_excluded default changed")
        migration.check_source(copy)  # the upgraded copy must be a valid 84-column database


def objects(files):
    return {blobs.fingerprint(key): value for key, value in files.items()}


def summary(manifest, checksum):
    return {"ok": True, "manifest_sha256": checksum, "files": len(manifest["objects"]),
            "tables": {t: data["rows"] for t, data in manifest["tables"].items()}}


def backup(database, library, output):
    library, output = Path(library), Path(output)
    if str(database).startswith(("postgres://", "postgresql://")):
        raise InvalidBackup("SQLite backup only")
    if output.resolve().is_relative_to(library.resolve()):
        raise InvalidBackup("backup must be outside the private volume")
    with staging(output) as stage:
        with blobs.reader(database) as source:
            expected = tables(source)  # pin one snapshot, including committed WAL
            with closing(sqlite3.connect(stage / DB)) as copy:
                source.backup(copy, pages=256)
        # Files are immutable under their digest keys. A racing put/delete may
        # cause a mismatch, never publish it as a consistent snapshot.
        with ZipFile(stage / ZIP, "x") as archive:
            files = blobs.inventory(library, archive)
        with blobs.reader(stage / DB) as copy:
            if tables(copy) != expected:
                raise InvalidBackup("database copy does not match source")
            if not blobs.audit(copy, files)["ok"]:
                raise InvalidBackup("private volume or quota mismatch, reconcile before retrying")
        manifest = {"version": 1, "schema": "8x84", "tables": expected, "objects": objects(files),
                    "sha256": {name: sha256(stage / name) for name in (DB, ZIP)}}
        (stage / MANIFEST).write_text(json.dumps(manifest, sort_keys=True) + "\n", encoding="utf-8")
        checksum = sha256(stage / MANIFEST)
        (stage / CHECKSUM).write_text(checksum + "\n", encoding="ascii")
    return summary(manifest, checksum)


def unpack(archive, root, consumed=None):
    limit = unpack_budget()
    state = consumed if consumed is not None else {"used": 0, "limit": limit}
    if consumed is not None and state["limit"] != limit:
        state["limit"] = min(state["limit"], limit)
    root.mkdir(mode=0o700)
    with ZipFile(archive) as src:
        for member in src.infolist():
            name = member.filename
            path = Path(name)
            if (path.is_absolute() or ".." in path.parts or path.as_posix() != name
                    or "\\" in name or member.is_dir() or stat.S_ISLNK(member.external_attr >> 16)):
                raise InvalidBackup("unsafe archive member")
            if member.file_size > state["limit"] - state["used"]:
                raise InvalidBackup("unpacked size limit exceeded")
            output = root / path
            output.parent.mkdir(parents=True, exist_ok=True)
            with src.open(member) as data, output.open("xb") as dest:
                while chunk := data.read(1024 * 1024):
                    state["used"] += len(chunk)
                    if state["used"] > state["limit"]:
                        raise InvalidBackup("unpacked size limit exceeded")
                    dest.write(chunk)


def _copy_db(source, destination, state=None):
    with source.open("rb") as src, destination.open("xb") as dest:
        while chunk := src.read(1024 * 1024):
            if state is not None:
                state["used"] += len(chunk)
                if state["used"] > state["limit"]:
                    raise InvalidBackup("unpacked size limit exceeded")
            dest.write(chunk)


def _settle_database(path):
    if path.is_symlink() or not path.is_file():
        raise InvalidBackup("database is missing")
    try:
        with closing(sqlite3.connect(path)) as conn:
            check = [row[0] for row in conn.execute("PRAGMA integrity_check").fetchall()]
            if check != ["ok"]:
                raise InvalidBackup("database integrity check failed")
            mode = conn.execute("PRAGMA journal_mode").fetchone()
            if mode and str(mode[0]).lower() == "wal":
                conn.execute("PRAGMA wal_checkpoint(TRUNCATE)").fetchall()
        for suffix in ("-wal", "-shm"):
            side = Path(str(path) + suffix)
            if side.exists():
                if side.stat().st_size:
                    raise InvalidBackup("database WAL is still active")
                side.unlink(missing_ok=True)
    except sqlite3.Error:
        raise InvalidBackup("database integrity check failed") from None


@contextmanager
def _restored_reader(path):
    wal, shm = Path(str(path) + "-wal"), Path(str(path) + "-shm")
    if wal.exists() and not shm.exists():
        # A sealed live directory cannot create SHM; replay a private copy instead.
        with TemporaryDirectory() as temp:
            copied = Path(temp) / DB
            shutil.copyfile(path, copied)
            shutil.copyfile(wal, Path(str(copied) + "-wal"))
            with blobs.reader(copied) as conn:
                yield conn
        return
    with blobs.reader(path) as conn:
        yield conn


def _verify_restored(data):
    path = Path(data) / DB
    if path.is_symlink() or not path.is_file():
        raise InvalidBackup("restored database is missing")
    try:
        with _restored_reader(path) as conn:
            check = [row[0] for row in conn.execute("PRAGMA integrity_check").fetchall()]
            if check != ["ok"]:
                raise InvalidBackup("restored database integrity check failed")
            if conn.execute("PRAGMA foreign_key_check").fetchall():
                raise InvalidBackup("restored database foreign key check failed")
            if not conn.execute("PRAGMA table_info(documents)").fetchone():
                raise InvalidBackup("restored database schema is missing")
    except sqlite3.Error:
        raise InvalidBackup("restored database integrity check failed") from None


def restore(bundle, destination, expected_sha256=None, *, budget=None, count_outer_db=True):
    """Validate transport checksums, then remeasure the independent restored state."""
    bundle, destination = Path(bundle), Path(destination)
    if destination.resolve().is_relative_to(bundle.resolve()):
        raise InvalidBackup("restore outside the backup directory")
    raw = (bundle / MANIFEST).read_bytes()
    digest = hashlib.sha256(raw).hexdigest()
    if digest != (bundle / CHECKSUM).read_text(encoding="ascii").strip() or (
            expected_sha256 is not None and digest != expected_sha256):
        raise InvalidBackup("manifest checksum mismatch")
    manifest = json.loads(raw)
    schema_tag = manifest.get("schema", "8x82")
    if manifest["version"] != 1 or set(manifest["sha256"]) != {DB, ZIP} or schema_tag not in ("8x82", "8x84"):
        raise InvalidBackup("incompatible manifest")
    for name in (DB, ZIP):
        if sha256(bundle / name) != manifest["sha256"][name]:
            raise InvalidBackup(f"{name} checksum mismatch")
    limit = unpack_budget() if budget is None else min(budget, unpack_budget())
    consumed = {"used": 0, "limit": limit}
    with staging(destination) as stage:
        if count_outer_db:
            _copy_db(bundle / DB, stage / DB, consumed)
        else:
            shutil.copyfile(bundle / DB, stage / DB)
        unpack(bundle / ZIP, stage / "library", consumed)
        files = blobs.inventory(stage / "library")
        if objects(files) != manifest["objects"]:
            raise InvalidBackup("restored object checksum mismatch")
        with blobs.reader(stage / DB) as conn:
            if tables(conn) != manifest["tables"]:
                raise InvalidBackup("restored table counts or checksums differ")
            if not blobs.audit(conn, files)["ok"]:
                raise InvalidBackup("restored private volume or quota mismatch")
        if schema_tag == "8x82":
            _verify_upgrade(stage / DB)
    return summary(manifest, digest)


def verify(bundle, expected_sha256=None):
    with TemporaryDirectory() as temp:
        return restore(bundle, Path(temp) / "restore", expected_sha256)


def _candidate(data, candidate_id, check_expiry=True):
    if not re.fullmatch(r"restore_[0-9a-f]{48}", candidate_id):
        raise InvalidBackup("invalid candidate")
    data = Path(data).resolve(strict=True)
    root = (data / "restore-candidates").resolve(strict=True)
    candidate = (root / candidate_id).resolve(strict=True)
    if candidate.parent != root or candidate.is_symlink():
        raise InvalidBackup("invalid candidate")
    descriptor = json.loads((candidate / "candidate.json").read_text(encoding="utf-8"))
    expires = datetime.strptime(descriptor["expires_at"], "%Y-%m-%dT%H:%M:%S.%fZ").replace(tzinfo=timezone.utc)
    if check_expiry and expires <= datetime.now(timezone.utc):
        raise InvalidBackup("candidate expired")
    return data, candidate, descriptor


def _archive_live(data, rollback):
    for name in (DB, "library"):
        live = data / name
        if live.is_symlink() or not live.exists():
            raise InvalidBackup("live data is unsafe")
    for name in (DB + "-wal", DB + "-shm"):
        if (data / name).is_symlink():
            raise InvalidBackup("live data is unsafe")
    for name in (*DB_FILES, "library"):
        live = data / name
        if _exists(live):
            target = rollback / name
            if _exists(target):
                raise InvalidBackup("rollback target is not empty")
            os.rename(live, target)


def _rollback_paths(data, candidate):
    rollback = candidate / "rollback"
    archived_db = _exists(rollback / DB)
    archived_library = _exists(rollback / "library")
    if not archived_db and not archived_library:
        if not _exists(data / DB) or not _exists(data / "library"):
            raise InvalidBackup("rollback is incomplete: " + DB + ",library")
        return
    # An incomplete archive still has untouched live WAL/SHM files. Only a
    # complete archive followed by a candidate rename permits live cleanup.
    if archived_db and archived_library and (_exists(data / DB) or _exists(data / "library")):
        for name in DB_FILES:
            (data / name).unlink(missing_ok=True)
        live_library = data / "library"
        if live_library.is_symlink() or not live_library.is_dir():
            live_library.unlink(missing_ok=True)
        else:
            shutil.rmtree(live_library)
    for name in (*DB_FILES, "library"):
        original = rollback / name
        if _exists(original):
            if _exists(data / name):
                raise InvalidBackup("rollback target is not empty")
            os.replace(original, data / name)
    missing = [name for name in (DB, "library") if not _exists(data / name)]
    if missing:
        raise InvalidBackup("rollback is incomplete: " + ",".join(missing))


def _write_applied(candidate, digest):
    marker = candidate / "applied.json"
    payload = json.dumps({"manifest_sha256": digest})
    try:
        marker.write_text(payload, encoding="ascii")
    except BaseException:
        marker.unlink(missing_ok=True)
        raise


def apply_staged_backup(data, candidate_id, expected_uid=None):
    data, candidate, descriptor = _candidate(data, candidate_id)
    if expected_uid is not None and descriptor.get("user_id") != expected_uid:
        raise InvalidBackup("candidate belongs to another user")
    try:
        os.close(os.open(candidate / "apply.lock", os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600))
    except FileExistsError:
        raise InvalidBackup("candidate already consumed") from None
    digest = descriptor.get("manifest_sha256")
    if not isinstance(digest, str) or not re.fullmatch(r"[0-9a-f]{64}", digest):
        raise InvalidBackup("invalid candidate manifest")
    verify(candidate / "bundle", digest)
    switch = candidate / "switch"
    if switch.exists():
        raise InvalidBackup("candidate switch already exists")
    restore(candidate / "bundle", switch, digest)
    _settle_database(switch / DB)
    rollback = candidate / "rollback"
    if _exists(rollback):
        raise InvalidBackup("rollback state already exists")
    rollback.mkdir(mode=0o700)
    try:
        _archive_live(data, rollback)
        for name in (DB + "-wal", DB + "-shm"):
            if _exists(data / name):
                raise InvalidBackup("live database sidecar was not cleared")
        for name in (DB, "library"):
            target = data / name
            if _exists(target):
                raise InvalidBackup("live target was not cleared")
            os.rename(switch / name, target)
        _write_applied(candidate, digest)
    except BaseException:
        try:
            _rollback_paths(data, candidate)
            _verify_restored(data)
        except Exception as rollback_error:
            raise InvalidBackup("rollback failed: " + str(rollback_error)) from rollback_error
        raise
    return {"ok": True, "manifest_sha256": digest}


def verify_staged_backup(data, candidate_id):
    """Audit live eight tables and library without consuming the candidate."""
    data, candidate, descriptor = _candidate(data, candidate_id, check_expiry=False)
    raw = (candidate / "bundle" / MANIFEST).read_bytes()
    digest = hashlib.sha256(raw).hexdigest()
    if (digest != descriptor.get("manifest_sha256")
            or digest != (candidate / "bundle" / CHECKSUM).read_text(encoding="ascii").strip()):
        raise InvalidBackup("manifest checksum mismatch")
    _verify_restored(data)
    with _restored_reader(data / DB) as conn:
        tables(conn)
        if not blobs.audit(conn, blobs.inventory(data / "library"))["ok"]:
            raise InvalidBackup("restored live audit failed")
    return {"ok": True, "manifest_sha256": digest}


def finalize_staged_backup(data, candidate_id):
    data, candidate, descriptor = _candidate(data, candidate_id, check_expiry=False)
    applied_path = candidate / "applied.json"
    if not applied_path.is_file():
        raise InvalidBackup("candidate was not applied")
    applied = json.loads(applied_path.read_text(encoding="ascii"))
    if applied.get("manifest_sha256") != descriptor.get("manifest_sha256"):
        raise InvalidBackup("applied manifest mismatch")
    verify_staged_backup(data, candidate_id)
    shutil.rmtree(candidate)
    return {"ok": True, "manifest_sha256": descriptor["manifest_sha256"]}


def rollback_staged_backup(data, candidate_id):
    data, candidate, _ = _candidate(data, candidate_id, check_expiry=False)
    rollback = candidate / "rollback"
    if not rollback.is_dir() and not (candidate / "applied.json").is_file():
        raise InvalidBackup("candidate was not applied")
    _rollback_paths(data, candidate)
    _verify_restored(data)
    shutil.rmtree(candidate)
    return {"ok": True, "rolled_back": True}


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    actions = parser.add_subparsers(dest="action", required=True)
    create = actions.add_parser("backup", help="write a new private backup directory")
    create.add_argument("--db", help="SQLite path, defaults to LUMINA_DB")
    create.add_argument("--library", type=Path, default=blobs.LIBRARY)
    create.add_argument("--output", type=Path, required=True)
    for name in ("verify", "restore"):
        read = actions.add_parser(name)
        read.add_argument("bundle", type=Path)
        read.add_argument("--sha256", help="trusted manifest digest stored separately")
        if name == "restore":
            read.add_argument("--target", type=Path, required=True, help="new directory only")
    args = parser.parse_args(argv)
    try:
        if args.action == "backup":
            target = args.db or os.getenv("LUMINA_DATABASE_URL") or os.getenv("LUMINA_DB", blobs.SQLITE)
            result = backup(target, args.library, args.output)
        elif args.action == "verify":
            result = verify(args.bundle, args.sha256)
        else:
            result = restore(args.bundle, args.target, args.sha256)
    except Exception as exc:
        error = str(exc) if isinstance(exc, InvalidBackup) else type(exc).__name__
        print(json.dumps({"ok": False, "error": error}))
        return 2
    print(json.dumps(result, sort_keys=True))
    return 0


if __name__ == "__main__":
    sys.exit(main())
