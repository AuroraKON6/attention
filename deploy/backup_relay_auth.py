#!/usr/bin/env python3
"""Encrypted relay auth database backups using only Python stdlib and GnuPG."""

from __future__ import annotations

import argparse
import base64
import hashlib
import hmac
import json
import os
import secrets
import shutil
import sqlite3
import stat
import subprocess
import sys
import tempfile
from contextlib import closing, contextmanager
from datetime import datetime, timedelta, timezone
from pathlib import Path
from zipfile import BadZipFile, ZipFile

DB = "auth.sqlite3"
SECRET = "signing.secret"
MANIFEST = "manifest.json"
ARCHIVE = "payload.zip"
MAX_SECRET = 4096
MAX_ARCHIVE = 2 * 1024**3
STATE = ".backup-relay-auth-state.json"


class BackupError(ValueError):
    pass


def _gpg():
    executable = shutil.which("gpg")
    if not executable:
        raise BackupError("gpg is unavailable")
    result = subprocess.run([executable, "--batch", "--no-tty", "--version"],
                            capture_output=True, timeout=10, check=False)
    if result.returncode:
        raise BackupError("gpg preflight failed")
    return executable


def _passphrase(path: Path) -> bytes:
    try:
        info = path.lstat()
        if not stat.S_ISREG(info.st_mode) or stat.S_ISLNK(info.st_mode) or info.st_mode & 0o077:
            raise BackupError("passphrase file must be regular and mode 0600")
        raw = path.read_bytes()
    except OSError:
        raise BackupError("passphrase file is unreadable") from None
    raw = raw.rstrip(b"\r\n")
    if not 1 <= len(raw) <= 4096 or b"\0" in raw:
        raise BackupError("passphrase file is invalid")
    return raw


@contextmanager
def _pass_fd(raw: bytes):
    read, write = os.pipe()
    try:
        os.set_inheritable(read, True)
        os.write(write, raw)
        os.close(write)
        write = -1
        yield read
    finally:
        for fd in (read, write):
            if fd >= 0:
                try:
                    os.close(fd)
                except OSError:
                    pass


def _run_gpg(args: list[str], passphrase: bytes) -> None:
    with _pass_fd(passphrase) as fd:
        command = [_gpg(), "--batch", "--no-tty", "--yes", "--pinentry-mode", "loopback",
                   "--passphrase-fd", str(fd), *args]
        try:
            result = subprocess.run(command, pass_fds=(fd,), capture_output=True, timeout=300, check=False)
        except (OSError, subprocess.TimeoutExpired):
            raise BackupError("gpg operation failed") from None
    if result.returncode:
        raise BackupError("gpg operation failed")


def _digest(path: Path) -> str:
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


AUTH_COLUMNS = {
    "auth_accounts": {
        "user_id": 1, "email": 0, "phone": 0, "display_name": 0, "role": 0, "is_test": 0,
        "disabled": 0, "created_at": 0, "plan": 0, "plan_until": 0, "username": 0,
        "password_hash": 0, "ai_unlimited": 0, "token_version": 0,
    },
    "auth_otps": {
        "id": 1, "channel": 0, "identifier": 0, "purpose": 0, "code_hash": 0, "salt": 0,
        "attempts": 0, "expires_at": 0, "consumed_at": 0, "created_at": 0,
    },
    "auth_revoked": {"jti": 1, "exp": 0},
}


def _check_auth_schema(conn: sqlite3.Connection) -> None:
    for table, required in AUTH_COLUMNS.items():
        info = {row[1]: row for row in conn.execute(f"PRAGMA table_info({table})")}
        if not info:
            raise BackupError("auth schema is incompatible")
        for name, primary in required.items():
            row = info.get(name)
            if row is None or (row[5] != 0) != bool(primary):
                raise BackupError("auth schema is incompatible")
    unique = set()
    for index in conn.execute("PRAGMA index_list(auth_accounts)").fetchall():
        if index[2]:
            columns = [row[2] for row in conn.execute(f"PRAGMA index_info({index[1]!r})")]
            if len(columns) == 1:
                unique.add(columns[0])
    if not {"email", "phone"}.issubset(unique):
        raise BackupError("auth schema is incompatible")


def _account_snapshot(conn: sqlite3.Connection) -> dict:
    _check_auth_schema(conn)
    columns = [row[1] for row in conn.execute("PRAGMA table_info(auth_accounts)")]
    required = {"user_id", "email", "display_name", "role", "disabled", "password_hash", "token_version"}
    if not required.issubset(columns):
        raise BackupError("auth schema is incompatible")
    rows = [dict(zip(columns, row)) for row in conn.execute("SELECT * FROM auth_accounts ORDER BY user_id")]
    canonical = json.dumps(rows, ensure_ascii=False, sort_keys=True, separators=(",", ":")).encode()
    return {"rows": len(rows), "sha256": hashlib.sha256(canonical).hexdigest()}


def _check_db(path: Path) -> dict:
    try:
        with closing(sqlite3.connect(path.as_uri() + "?mode=ro", uri=True)) as conn:
            integrity = conn.execute("PRAGMA integrity_check").fetchone()
            if not integrity or integrity[0] != "ok" or conn.execute("PRAGMA foreign_key_check").fetchall():
                raise BackupError("auth database integrity check failed")
            return _account_snapshot(conn)
    except sqlite3.Error:
        raise BackupError("auth database validation failed") from None


def _b64(raw: bytes) -> str:
    return base64.urlsafe_b64encode(raw).rstrip(b"=").decode("ascii")


def _canary(secret: bytes) -> None:
    try:
        key = secret.decode("utf-8")
        head = _b64(b'{"alg":"HS256","typ":"JWT"}')
        body = _b64(b'{"sub":"backup-canary","exp":2000000000}')
        signed = f"{head}.{body}"
        signature = _b64(hmac.digest(key.encode(), signed.encode("ascii"), "sha256"))
        token = f"{signed}.{signature}"
        head, body, supplied = token.split(".")
        expected = _b64(hmac.digest(key.encode(), f"{head}.{body}".encode("ascii"), "sha256"))
        if not hmac.compare_digest(supplied, expected):
            raise BackupError("signing canary failed")
    except (UnicodeError, ValueError):
        raise BackupError("signing canary failed") from None


def _atomic(path: Path, data: bytes) -> None:
    temporary = path.with_name(path.name + ".tmp-" + secrets.token_hex(8))
    try:
        with temporary.open("xb") as stream:
            os.chmod(stream.fileno(), 0o600)
            stream.write(data)
            stream.flush()
            os.fsync(stream.fileno())
        os.rename(temporary, path)
    finally:
        temporary.unlink(missing_ok=True)


def _state(archive: Path, action: str) -> None:
    path = archive.parent / STATE
    try:
        current = json.loads(path.read_text(encoding="utf-8")) if path.is_file() else {}
    except (OSError, ValueError):
        current = {}
    current[action] = datetime.now(timezone.utc).isoformat().replace("+00:00", "Z")
    _atomic(path, json.dumps(current, sort_keys=True).encode())


def _retain(output: Path, days: int) -> None:
    cutoff = datetime.now(timezone.utc) - timedelta(days=days)
    archives = []
    for path in output.glob("relay-auth-*.gpg"):
        if path.is_file() and not path.is_symlink():
            archives.append(path)
    archives.sort(key=lambda path: path.stat().st_mtime_ns, reverse=True)
    for index, path in enumerate(archives):
        modified = datetime.fromtimestamp(path.stat().st_mtime, timezone.utc)
        if index >= 30 or modified < cutoff:
            path.unlink(missing_ok=True)


def backup(auth_db: Path, secret_file: Path, output: Path, passphrase_file: Path, retain_days: int = 30) -> dict:
    passphrase = _passphrase(passphrase_file)
    if not auth_db.is_file() or auth_db.is_symlink():
        raise BackupError("auth database is unavailable")
    try:
        secret = secret_file.read_bytes()
    except OSError:
        raise BackupError("signing secret is unavailable") from None
    if not 32 <= len(secret) <= MAX_SECRET:
        raise BackupError("signing secret length is invalid")
    output.mkdir(mode=0o700, parents=True, exist_ok=True)
    archive = output / ("relay-auth-" + datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%SZ")
                        + "-" + secrets.token_hex(4) + ".gpg")
    with tempfile.TemporaryDirectory(prefix=".relay-auth-", dir=output) as temp:
        root = Path(temp)
        os.chmod(root, 0o700)
        with closing(sqlite3.connect(auth_db)) as source, closing(sqlite3.connect(root / DB)) as copy:
            source.backup(copy, pages=256)
        (root / SECRET).write_bytes(secret)
        os.chmod(root / SECRET, 0o600)
        accounts = _check_db(root / DB)
        manifest = {"version": 1, "accounts": accounts, "secret_bytes": len(secret),
                    "sha256": {DB: _digest(root / DB), SECRET: _digest(root / SECRET)}}
        (root / MANIFEST).write_text(json.dumps(manifest, sort_keys=True), encoding="utf-8")
        with ZipFile(root / ARCHIVE, "x") as bundle:
            for name in (DB, SECRET, MANIFEST):
                bundle.write(root / name, name)
        temporary = output / ("." + archive.name + ".tmp")
        try:
            _run_gpg(["--symmetric", "--cipher-algo", "AES256", "--output", str(temporary), str(root / ARCHIVE)], passphrase)
            os.chmod(temporary, 0o600)
            os.rename(temporary, archive)
        finally:
            temporary.unlink(missing_ok=True)
    _retain(output, retain_days)
    _state(archive, "last_backup_at")
    return {"ok": True, "archive": archive.name, "accounts": accounts["rows"]}


def _decrypt(archive: Path, root: Path, passphrase: bytes) -> None:
    if not archive.is_file() or archive.is_symlink() or archive.stat().st_size > MAX_ARCHIVE:
        raise BackupError("encrypted archive is invalid")
    os.chmod(root, 0o700)
    _run_gpg(["--decrypt", "--output", str(root / ARCHIVE), str(archive)], passphrase)


def _validated_payload(root: Path) -> tuple[Path, dict]:
    payload = root / "payload"
    payload.mkdir(mode=0o700)
    try:
        with ZipFile(root / ARCHIVE) as bundle:
            members = bundle.infolist()
            if {item.filename for item in members} != {DB, SECRET, MANIFEST} or len(members) != 3:
                raise BackupError("archive inventory is invalid")
            if sum(item.file_size for item in members) > MAX_ARCHIVE:
                raise BackupError("decrypted archive is too large")
            for item in members:
                if (item.is_dir() or item.flag_bits & 1 or stat.S_ISLNK(item.external_attr >> 16)
                        or item.file_size > MAX_ARCHIVE or item.filename == SECRET and item.file_size > MAX_SECRET
                        or item.filename == MANIFEST and item.file_size > 1024**2):
                    raise BackupError("archive member is unsafe")
                with bundle.open(item) as source, (payload / item.filename).open("xb") as target:
                    shutil.copyfileobj(source, target, 1024 * 1024)
    except (BadZipFile, NotImplementedError, RuntimeError):
        raise BackupError("decrypted archive is invalid") from None
    try:
        manifest = json.loads((payload / MANIFEST).read_text(encoding="utf-8"))
        if manifest.get("version") != 1 or set(manifest.get("sha256", {})) != {DB, SECRET}:
            raise BackupError("archive manifest is invalid")
        for name in (DB, SECRET):
            if _digest(payload / name) != manifest["sha256"][name]:
                raise BackupError("archive checksum mismatch")
        secret = (payload / SECRET).read_bytes()
        if len(secret) != manifest.get("secret_bytes") or not 32 <= len(secret) <= MAX_SECRET:
            raise BackupError("archive secret length mismatch")
        if _check_db(payload / DB) != manifest.get("accounts"):
            raise BackupError("account digest mismatch")
        _canary(secret)
    except (OSError, KeyError, TypeError, ValueError, json.JSONDecodeError) as error:
        if isinstance(error, BackupError):
            raise
        raise BackupError("archive validation failed") from None
    os.chmod(payload / SECRET, 0o600)
    return payload, manifest


def verify(archive: Path, passphrase_file: Path) -> dict:
    passphrase = _passphrase(passphrase_file)
    with tempfile.TemporaryDirectory(prefix="relay-auth-verify-") as temp:
        root = Path(temp)
        _decrypt(archive, root, passphrase)
        _, manifest = _validated_payload(root)
    _state(archive, "last_verify_at")
    return {"ok": True, "accounts": manifest["accounts"]["rows"]}


def restore(archive: Path, target: Path, passphrase_file: Path) -> dict:
    passphrase = _passphrase(passphrase_file)
    if target.exists() or target.is_symlink():
        raise BackupError("restore target already exists")
    target.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    staging = Path(tempfile.mkdtemp(prefix=".relay-auth-restore-", dir=target.parent))
    try:
        _decrypt(archive, staging, passphrase)
        payload, manifest = _validated_payload(staging)
        if target.exists() or target.is_symlink():
            raise BackupError("restore target already exists")
        os.rename(payload, target)
        os.chmod(target, 0o700)
    finally:
        shutil.rmtree(staging, ignore_errors=True)
    _state(archive, "last_restore_at")
    return {"ok": True, "accounts": manifest["accounts"]["rows"]}


def main(argv=None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    actions = parser.add_subparsers(dest="action", required=True)
    create = actions.add_parser("backup")
    create.add_argument("--auth-db", type=Path, required=True)
    create.add_argument("--secret-file", type=Path, required=True)
    create.add_argument("--output-dir", type=Path, required=True)
    create.add_argument("--passphrase-file", type=Path, required=True)
    create.add_argument("--retain-days", type=int, default=30)
    check = actions.add_parser("verify")
    check.add_argument("--archive", type=Path, required=True)
    check.add_argument("--passphrase-file", type=Path, required=True)
    recover = actions.add_parser("restore")
    recover.add_argument("--archive", type=Path, required=True)
    recover.add_argument("--target", type=Path, required=True)
    recover.add_argument("--passphrase-file", type=Path, required=True)
    args = parser.parse_args(argv)
    try:
        if args.action == "backup":
            if not 1 <= args.retain_days <= 3650:
                raise BackupError("retention is invalid")
            result = backup(args.auth_db, args.secret_file, args.output_dir, args.passphrase_file, args.retain_days)
        elif args.action == "verify":
            result = verify(args.archive, args.passphrase_file)
        else:
            result = restore(args.archive, args.target, args.passphrase_file)
    except Exception as error:
        print(json.dumps({"ok": False, "error": str(error) if isinstance(error, BackupError) else type(error).__name__}))
        return 2
    print(json.dumps(result, sort_keys=True))
    return 0


if __name__ == "__main__":
    sys.exit(main())
