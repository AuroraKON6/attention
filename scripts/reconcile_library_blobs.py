#!/usr/bin/env python3
"""Read-only v3 private volume audit. Exit 0 clean, 1 drift, 2 unable to audit."""

import argparse
import hashlib
import json
import os
import re
import sqlite3
import stat
import sys
from collections import Counter
from contextlib import closing, contextmanager, nullcontext
from pathlib import Path, PurePosixPath

if __name__ == "__main__":
    sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from lumina import db, usage

LIBRARY = Path("/data/library")
SQLITE = "/data/lumina.sqlite3"


@contextmanager
def reader(target):
    """Never initialize or migrate. A live database needs its WAL and read lock."""
    target = os.fspath(target)
    if target.startswith(("postgresql://", "postgres://")):
        with closing(db.Postgres(target)) as conn:
            conn.execute("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY")
            yield conn
        return
    path = Path(target.removeprefix("sqlite://")).resolve(strict=True)
    # SQLite mode=ro alone creates -shm and -wal on a closed WAL database.
    # Use immutable only for that quiescent case and reject a concurrent reopen.
    before = path.stat()
    wal = Path(str(path) + "-wal")
    with path.open("rb") as src:
        closed = src.read(20)[18:] == b"\x02\x02" and not wal.exists()
    uri = path.as_uri() + "?mode=ro" + ("&immutable=1" if closed else "")
    with closing(sqlite3.connect(uri, uri=True)) as conn:
        conn.row_factory = sqlite3.Row
        conn.execute("PRAGMA query_only=ON")
        conn.execute("BEGIN")
        yield conn
    if closed and (wal.exists() or path.stat().st_mtime_ns != before.st_mtime_ns):
        raise RuntimeError("database reopened during read, retry")


def _raise(error):
    raise error


def _inside(root_real, path):
    real = os.path.realpath(path)
    try:
        relative = os.path.relpath(real, root_real)
    except ValueError:
        return None
    if relative == os.pardir or relative.startswith(os.pardir + os.sep) or os.path.isabs(relative):
        return None
    return real


def _reparse(info):
    attribute = getattr(stat, "FILE_ATTRIBUTE_REPARSE_POINT", 0)
    return bool(getattr(info, "st_file_attributes", 0) & attribute)


def _open_regular(path, root_real, flags):
    expected = os.lstat(path)
    if (not stat.S_ISREG(expected.st_mode) or stat.S_ISLNK(expected.st_mode)
            or _reparse(expected) or _inside(root_real, path) is None):
        raise ValueError("private object changed while reading")
    fd = os.open(path, flags)
    try:
        opened = os.fstat(fd)
        identities = (expected.st_dev, expected.st_ino, opened.st_dev, opened.st_ino)
        if (not stat.S_ISREG(opened.st_mode) or _reparse(opened)
                or (all(identities) and (opened.st_dev, opened.st_ino) != (expected.st_dev, expected.st_ino))):
            raise ValueError("private object changed while reading")
        return os.fdopen(fd, "rb")
    except BaseException:
        try:
            os.close(fd)
        except OSError:
            pass
        raise


def inventory(root, archive=None):
    """Only open real files from the volume walk, never a key supplied by SQL.

    Cross-platform secure walk (no os.fwalk): reject symlinks/junctions, verify every
    realpath stays under the volume root, and pin each regular file by fstat after open.
    During backup put the exact bytes being hashed into the ZIP in one pass.
    """
    root = Path(root)
    if root.is_symlink() or getattr(root, "is_junction", lambda: False)() or not root.is_dir():
        raise ValueError("private volume must be a directory")
    root_real = os.path.realpath(root)
    flags = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_BINARY", 0)
    files = {}
    stack = [root]
    while stack:
        folder = stack.pop()
        if _inside(root_real, folder) is None:
            raise ValueError("linked directory outside private volume")
        with os.scandir(folder) as entries:
            for entry in entries:
                path = Path(entry.path)
                info = entry.stat(follow_symlinks=False)
                if (entry.is_symlink() or stat.S_ISLNK(info.st_mode) or _reparse(info)
                        or getattr(entry, "is_junction", lambda: False)()):
                    raise ValueError("linked directory or object on private volume")
                if _inside(root_real, path) is None:
                    raise ValueError("linked path escapes private volume")
                if stat.S_ISDIR(info.st_mode):
                    stack.append(path)
                    continue
                if not stat.S_ISREG(info.st_mode):
                    raise ValueError("non-regular private object")
                key = path.relative_to(root).as_posix()
                output = archive.open(key, "w", force_zip64=True) if archive else nullcontext()
                digest, length = hashlib.sha256(), 0
                with output as dest, _open_regular(path, root_real, flags) as src:
                    while chunk := src.read(1024 * 1024):
                        length += len(chunk)
                        digest.update(chunk)
                        if dest is not None:
                            dest.write(chunk)
                files[key] = {"bytes": length, "sha256": digest.hexdigest()}
    return files


def fingerprint(key):
    # Reports go to stdout. Correlate with a local key without writing it to logs.
    return hashlib.sha256(os.fsencode(key)).hexdigest()


def owned_key(uid, key):
    if not isinstance(uid, str) or not isinstance(key, str) or not key or "\\" in key:
        return False
    path = PurePosixPath(key)
    return (path.as_posix() == key and not path.is_absolute() and ".." not in path.parts
            and len(path.parts) >= 2 and path.parts[0] == hashlib.sha256(uid.encode()).hexdigest())


def _image_keys(value, keys):
    """Collect every _image_key after full JSON decoding, including escaped field names."""
    if isinstance(value, dict):
        for name, item in value.items():
            if name == "_image_key" and isinstance(item, str):
                keys.append(item)
            else:
                _image_keys(item, keys)
    elif isinstance(value, list):
        for item in value:
            _image_keys(item, keys)


def object_references(conn):
    """Enumerate each source's owned objects once, including normalized atom images."""
    refs = []
    for row in conn.execute(
            "SELECT id,owner_id,atoms_json,blob_key,blob_bytes,snapshot_hash FROM sources ORDER BY id"):
        keys = [row["blob_key"]] if row["blob_key"] else []
        try:
            atoms = json.loads(row["atoms_json"] or "[]")
        except (ValueError, TypeError):
            atoms = []
        found = []
        _image_keys(atoms, found)
        keys.extend(found)
        keys = list(dict.fromkeys(keys))
        for key in keys:
            refs.append({"table": "sources", "id": row["id"], "uid": row["owner_id"], "key": key,
                         "owned": owned_key(row["owner_id"], key),
                         "declared": row["blob_bytes"], "expected": None, "digest": row["snapshot_hash"]
                         if key == row["blob_key"] else None, "group": True})
        if keys:
            refs[-len(keys)]["group"] = "total"
    for row in conn.execute("SELECT id,user_id,image_key,image_bytes FROM annotations "
                            "WHERE image_key IS NOT NULL OR image_bytes<>0 ORDER BY id"):
        refs.append({"table": "annotations", "id": row["id"], "uid": row["user_id"], "key": row["image_key"],
                     "owned": owned_key(row["user_id"], row["image_key"]),
                     "declared": row["image_bytes"], "expected": row["image_bytes"], "digest": None,
                     "group": "total"})
    return refs


def audit(conn, files):
    missing, invalid, sizes, hashes = [], [], [], []
    seen, declared, actual, measured = set(), Counter(), Counter(), Counter()
    accounts = {r["id"]: r["storage_bytes"] for r in conn.execute(
        "SELECT id,storage_bytes FROM users ORDER BY id")}
    for row in object_references(conn):
        uid, key = row["uid"], row["key"]
        ref = {"table": row["table"], "id": row["id"], "key_sha256": fingerprint(key or "")}
        if row["group"] == "total":
            declared[uid] += row["declared"]
        if not key or uid not in accounts or key in seen or row["declared"] <= 0 or not row["owned"]:
            invalid.append(ref)
        seen.add(key)
        found = files.get(key)
        if found is None:
            missing.append(ref)
            continue
        actual[uid] += found["bytes"]
        measured[(row["table"], row["id"])] += found["bytes"]
        if row["expected"] is not None and found["bytes"] != row["expected"]:
            sizes.append({**ref, "expected_bytes": row["expected"], "actual_bytes": found["bytes"]})
        stem = Path(key).stem
        if not re.fullmatch("[0-9a-fA-F]{64}", stem) or stem.lower() != found["sha256"]:
            hashes.append({**ref, "source": "object_name", "actual_sha256": found["sha256"]})
        if row["digest"] is not None and row["digest"] != found["sha256"]:
            hashes.append({**ref, "source": "snapshot_hash", "actual_sha256": found["sha256"]})
    for row in object_references(conn):
        if row["group"] != "total":
            continue
        key = (row["table"], row["id"])
        actual_size = measured[key]
        if actual_size != row["declared"]:
            ref = {"table": row["table"], "id": row["id"], "key_sha256": fingerprint(row["key"] or "")}
            sizes.append({**ref, "expected_bytes": row["declared"], "actual_bytes": actual_size})

    orphans = [{"key_sha256": fingerprint(k), **files[k]} for k in sorted(files.keys() - seen)]
    users, drift = [], []
    for uid, stored in accounts.items():
        counted = usage.recount(conn, uid)
        measured = counted - declared[uid] + actual[uid]
        users.append({"user_id": uid, "storage_bytes": stored, "metadata_bytes": counted,
                      "actual_bytes": measured, "delta_bytes": measured - stored,
                      "declared_object_bytes": declared[uid], "actual_object_bytes": actual[uid]})
        if stored != counted or stored != measured:
            drift.append(uid)
    totals = {name: sum(user[name] for user in users) for name in
              ("storage_bytes", "metadata_bytes", "actual_bytes", "delta_bytes")}
    totals.update(files=len(files), volume_bytes=sum(f["bytes"] for f in files.values()),
                  orphan_bytes=sum(f["bytes"] for f in orphans), declared_object_bytes=declared.total(),
                  actual_object_bytes=actual.total())
    return {"ok": not any((orphans, missing, invalid, sizes, hashes, drift)), "totals": totals,
            "orphans": orphans, "missing": missing, "invalid_references": invalid,
            "size_drift": sizes, "sha256_drift": hashes, "users": users, "storage_drift": drift}


def reconcile(target, library=LIBRARY):
    with reader(target) as conn:
        conn.execute("SELECT id FROM users LIMIT 1").fetchone()  # pin the read snapshot
        return audit(conn, inventory(library))


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--db", default=os.getenv("LUMINA_DATABASE_URL") or os.getenv("LUMINA_DB", SQLITE),
                        help="SQLite path or use LUMINA_DATABASE_URL for PostgreSQL")
    parser.add_argument("--library", type=Path, default=LIBRARY)
    args = parser.parse_args(argv)
    try:
        report = reconcile(args.db, args.library)
    except Exception as exc:
        # Driver/file exceptions can contain passwords, DSNs or private keys.
        print(json.dumps({"ok": False, "error": type(exc).__name__}))
        return 2
    print(json.dumps(report, ensure_ascii=False, sort_keys=True))
    return 0 if report["ok"] else 1


if __name__ == "__main__":
    sys.exit(main())
