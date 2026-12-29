"""Studio v2 work persistence inside existing sources rows with atomic revisions."""
from __future__ import annotations

import copy
from contextlib import ExitStack, closing
import ctypes
from hashlib import sha256
from io import BytesIO
import json
import os
import socket
import threading
import time

from fastapi import HTTPException

from . import db, storage, usage

LEGACY_CONFIG = {"report_style": "guide", "use_image_model": True}
LEASE_SECONDS = 90
LEASE_INTERVAL = 20
STILL_ACTIVE = 259
SYNCHRONIZE = 0x00100000
PROCESS_QUERY_LIMITED_INFORMATION = 0x1000
ERROR_ACCESS_DENIED = 5
INSTANCE_ID = f"{socket.gethostname()}:{os.getpid()}:{db.new_id('job_')}"
_KNOWN_JOBS = set()
_ACTIVE_JOBS = set()
_LEASES = {}


def schedule(wid, rev):
    _KNOWN_JOBS.add((wid, rev))


def renew_lease(wid, uid, rev):
    with closing(db.connect()) as conn:
        with db.tx(conn, uid):
            row = lookup(conn, uid, wid)
            work = normalize(decode(row))
            if (work.get("status") == "running" and work.get("rev") == rev
                    and work.get("job_owner") == INSTANCE_ID):
                work["job_lease_until"] = time.time() + LEASE_SECONDS
                _write(conn, uid, row, work)


def start(wid, uid, rev):
    key = (wid, rev)
    _KNOWN_JOBS.add(key)
    _ACTIVE_JOBS.add(key)
    stop = threading.Event()

    def heartbeat():
        while not stop.wait(LEASE_INTERVAL):
            try:
                renew_lease(wid, uid, rev)
            except Exception:
                return

    thread = threading.Thread(target=heartbeat, name=f"studio-lease-{wid}", daemon=True)
    _LEASES[key] = (stop, thread)
    thread.start()


def finish(wid, rev):
    key = (wid, rev)
    _ACTIVE_JOBS.discard(key)
    lease = _LEASES.pop(key, None)
    if lease:
        stop, thread = lease
        stop.set()
        thread.join(timeout=1)


def _kernel32():
    return ctypes.windll.kernel32


def _pid_alive(pid: int) -> bool:
    """Cross-platform process liveness. Windows never calls os.kill(pid, 0)."""
    if pid <= 0:
        return False
    if os.name == "nt":
        kernel32 = _kernel32()
        handle = kernel32.OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION | SYNCHRONIZE, False, pid)
        if not handle:
            return kernel32.GetLastError() == ERROR_ACCESS_DENIED
        try:
            code = ctypes.c_ulong(0)
            if not kernel32.GetExitCodeProcess(handle, ctypes.byref(code)):
                return True
            return code.value == STILL_ACTIVE
        finally:
            kernel32.CloseHandle(handle)
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return False
    except PermissionError:
        return True
    except OSError:
        return True
    return True


def _dead_local_owner(owner) -> bool:
    try:
        host, raw_pid, _instance = str(owner).rsplit(":", 2)
        pid = int(raw_pid)
    except (ValueError, TypeError):
        return False
    if host != socket.gethostname() or pid == os.getpid():
        return False
    return not _pid_alive(pid)


def _recovery_reason(work, now, stale_after):
    key = (work.get("id"), work.get("rev"))
    lease = float(work.get("job_lease_until") or 0)
    lost = key in _KNOWN_JOBS and key not in _ACTIVE_JOBS and work.get("job_owner") == INSTANCE_ID
    dead = _dead_local_owner(work.get("job_owner"))
    expired = bool(lease and now > lease)
    legacy = not lease and now - float(work.get("job_started_at") or 0) > stale_after
    return key, (lost or dead or expired or legacy)


def recover_interrupted(conn, stale_after=900):
    """Recover dead owners immediately and remote owners only after lease expiry."""
    rows = conn.execute("SELECT id,owner_id,atoms_json FROM sources WHERE kind='studio' AND origin='studio'").fetchall()
    for row in rows:
        try:
            work = normalize(decode(row))
        except (ValueError, TypeError, IndexError, HTTPException):
            continue
        if work.get("status") != "running":
            continue
        key, stale = _recovery_reason(work, time.time(), stale_after)
        if not stale:
            continue
        recovered = False
        with db.tx(conn, row["owner_id"]):
            current_row = lookup(conn, row["owner_id"], work["id"])
            current = normalize(decode(current_row))
            if current.get("status") == "running" and current.get("rev") == work.get("rev"):
                current_key, current_stale = _recovery_reason(current, time.time(), stale_after)
                if current_stale:
                    current.update(status="failed", error="interrupted", rev=current["rev"] + 1,
                                   updated_at=db.fmt(db.now()))
                    for field in ("job_owner", "job_lease_until", "job_started_at"):
                        current.pop(field, None)
                    _write(conn, row["owner_id"], current_row, current, allow_over_quota=True)
                    recovered = True
                    key = current_key
        if recovered:
            _ACTIVE_JOBS.discard(key)


class RevisionConflict(Exception):
    def __init__(self, current_rev: int):
        super().__init__(current_rev)
        self.current_rev = current_rev


class _Abort(Exception):
    pass


def encode(value) -> str:
    return json.dumps(value, ensure_ascii=False, separators=(",", ":"), allow_nan=False)


def raw_body(row) -> str:
    return json.loads(row["atoms_json"])[0]["body"]


def decode(row) -> dict:
    data = json.loads(raw_body(row))
    if not isinstance(data, dict):
        raise HTTPException(404, "artifact_not_found")
    return data


def normalize(artifact: dict) -> dict:
    out = dict(artifact)
    created = out.get("created_at") or db.fmt(db.now())
    out.setdefault("created_at", created)
    if "schema_version" not in out or "status" not in out or "rev" not in out:
        out["schema_version"] = 1
        out["status"] = "ready"
        out["rev"] = 0
        out["config_json"] = out.get("config_json") or dict(LEGACY_CONFIG)
        out["outline_json"] = out.get("outline_json")
        out.setdefault("updated_at", created)
        out.setdefault("estimated_calls", 0)
        out.setdefault("actual_calls", 0)
        out.setdefault("error", None)
        out.setdefault("summary", "")
    else:
        out.setdefault("schema_version", 2)
        out.setdefault("updated_at", created)
        out.setdefault("estimated_calls", 0)
        out.setdefault("actual_calls", 0)
        out.setdefault("error", None)
        out.setdefault("summary", "")
        out.setdefault("outline_json", None)
        out.setdefault("content", None)
        out.setdefault("source_refs", [])
        out.setdefault("source_count", len(out["source_refs"]))
    out.setdefault("content_rev", 1 if out.get("content") is not None else 0)
    out.setdefault("progress_json", {"quiz": None, "report": None})
    out.setdefault("enrollments", [])
    out.setdefault("note_save", None)
    return out


def prune_mappings(conn, uid: str, work: dict) -> dict:
    """Drop enrollments/note_save that point to sources/documents gone for this tenant."""
    mappings = work.get("enrollments")
    if isinstance(mappings, list):
        kept = []
        for item in mappings:
            sid = item.get("source_id") if isinstance(item, dict) else None
            if isinstance(sid, str) and conn.execute(
                    "SELECT 1 FROM sources WHERE owner_id=? AND id=?", (uid, sid)).fetchone():
                kept.append(item)
        work["enrollments"] = kept
    note = work.get("note_save")
    if note is not None:
        doc_id = note.get("doc_id") if isinstance(note, dict) else None
        if not isinstance(doc_id, str) or not conn.execute(
                "SELECT 1 FROM documents WHERE user_id=? AND id=? AND kind='note'", (uid, doc_id)).fetchone():
            work["note_save"] = None
    return work


def lookup(conn, uid: str, wid: str):
    if isinstance(wid, str) and "\0" not in wid:
        row = conn.execute(
            "SELECT id,title,atoms_json,blob_key,blob_bytes,snapshot_hash FROM sources "
            "WHERE owner_id=? AND id=? AND kind='studio' AND origin='studio'", (uid, wid)).fetchone()
        if row:
            return row
    raise HTTPException(404, "artifact_not_found")


def load(conn, uid: str, wid: str) -> dict:
    return prune_mappings(conn, uid, normalize(decode(lookup(conn, uid, wid))))


def _insert_row(conn, work: dict, uid: str):
    body = encode(work)
    atoms = encode([dict(ordinal=-1, body=body)])
    conn.execute(
        "INSERT INTO sources(id,kind,title,origin,atoms_json,owner_id,snapshot_hash,blob_key,blob_bytes)"
        " VALUES(?,?,?,?,?,?,?,?,?)",
        (work["id"], "studio", work["title"], "studio", atoms, uid,
         sha256(body.encode()).hexdigest(), None, 0))
    return usage.size(body)


def insert(ctx, work: dict):
    conn, user = ctx
    uid = user["id"]
    with db.tx(conn, uid):
        total = _insert_row(conn, work, uid)
        usage.adjust(conn, uid, total)


def discard(ctx, wid: str):
    conn, user = ctx
    uid = user["id"]
    key = None
    with db.tx(conn, uid):
        row = lookup(conn, uid, wid)
        total = (row["blob_bytes"] or 0) + usage.size(raw_body(row))
        conn.execute("DELETE FROM sources WHERE owner_id=? AND id=?", (uid, wid))
        usage.adjust(conn, uid, -total)
        key = row["blob_key"]
    if key:
        storage.delete(key)


def _apply_usage(conn, uid: str, delta: int, allow_over_quota: bool = False):
    if not delta:
        return
    if allow_over_quota:
        conn.execute("UPDATE users SET storage_bytes=storage_bytes+? WHERE id=?", (delta, uid))
    else:
        usage.adjust(conn, uid, delta)


def _write(conn, uid: str, row, work: dict, allow_over_quota: bool = False):
    old_body = raw_body(row)
    new_body = encode(work)
    delta = usage.size(new_body) - usage.size(old_body)
    _apply_usage(conn, uid, delta, allow_over_quota)
    atoms = encode([dict(ordinal=-1, body=new_body)])
    snapshot = row["snapshot_hash"] if row["blob_key"] else sha256(new_body.encode()).hexdigest()
    conn.execute(
        "UPDATE sources SET atoms_json=?, title=?, snapshot_hash=? "
        "WHERE owner_id=? AND id=? AND kind='studio' AND origin='studio'",
        (atoms, work["title"], snapshot, uid, work["id"]))


def mutate(conn, uid: str, wid: str, base_rev, allowed: set[str], fn):
    with db.tx(conn, uid):
        row = lookup(conn, uid, wid)
        prev = normalize(decode(row))
        if base_rev is not None and prev.get("rev", 0) != base_rev:
            raise RevisionConflict(prev.get("rev", 0))
        if prev.get("status") not in allowed:
            raise HTTPException(409, "invalid_state")
        work = copy.deepcopy(prev)
        result = fn(work)
        work["rev"] = int(prev.get("rev", 0)) + 1
        work["updated_at"] = db.fmt(db.now())
        _write(conn, uid, row, work)
        return normalize(work), result, prev


def restore(ctx, uid: str, wid: str, expected_rev: int, prev: dict):
    conn = ctx[0]
    with db.tx(conn, uid):
        row = lookup(conn, uid, wid)
        cur = normalize(decode(row))
        if cur.get("status") == "running" and cur.get("rev") == expected_rev:
            _write(conn, uid, row, prev)


def delete(ctx, aid: str):
    conn, user = ctx
    uid = user["id"]
    with db.tx(conn, uid):
        main = lookup(conn, uid, aid)
        work = normalize(decode(main))
        if work.get("status") == "running":
            raise HTTPException(409, "invalid_state")
        rows = [main]
        assets = conn.execute(
            "SELECT id,atoms_json,blob_key,blob_bytes FROM sources "
            "WHERE owner_id=? AND kind='studio_asset' AND origin='studio'", (uid,)).fetchall()
        for row in assets:
            try:
                payload = decode(row)
            except (ValueError, TypeError, IndexError, HTTPException):
                continue
            if payload.get("parent_id") == aid:
                rows.append(row)
        for row in rows:
            conn.execute("DELETE FROM sources WHERE owner_id=? AND id=?", (uid, row["id"]))
        usage.adjust(conn, uid, -sum((r["blob_bytes"] or 0) + usage.size(raw_body(r)) for r in rows))
    for row in rows:
        if row["blob_key"]:
            storage.delete(row["blob_key"])


def complete(conn, uid: str, wid: str, start_rev: int, updates: dict,
             images: dict | None = None, audio: bytes | None = None,
             refund_day: str | None = None, allow_over_quota: bool = False) -> bool:
    """Commit a background result only while the work is still running at start_rev."""
    images = images or {}
    try:
        with ExitStack() as stack:
            audio_row = None
            if audio:
                audio_row = stack.enter_context(storage._stage(uid, BytesIO(audio), "wav"))
            assets = []
            for aid, data in images.items():
                key, size, digest = stack.enter_context(storage._stage(uid, BytesIO(data), "webp"))
                parent_body = encode(dict(parent_id=wid))
                assets.append((aid, key, size, digest, parent_body))
            with db.tx(conn, uid):
                row = lookup(conn, uid, wid)
                work = normalize(decode(row))
                if work.get("status") != "running" or work.get("rev") != start_rev:
                    raise _Abort
                if refund_day:
                    marker = f"{refund_day}:{start_rev}"
                    if work.get("prepaid_refunded") != marker:
                        from . import entitlements
                        entitlements.refund_model_locked(conn, uid, refund_day)
                        work["prepaid_refunded"] = marker
                if updates.get("content") is not None:
                    updates["content_rev"] = int(work.get("content_rev", 0)) + 1
                work.update(updates)
                work["rev"] = start_rev + 1
                work["updated_at"] = db.fmt(db.now())
                body = encode(work)
                atoms = encode([dict(ordinal=-1, body=body)])
                old_total = (row["blob_bytes"] or 0) + usage.size(raw_body(row))
                new_total = usage.size(body)
                blob_key, blob_bytes = row["blob_key"], row["blob_bytes"] or 0
                if audio_row:
                    blob_key, blob_bytes, digest = audio_row
                    new_total += blob_bytes
                snap = (audio_row[2] if audio_row else sha256(body.encode()).hexdigest())
                conn.execute(
                    "UPDATE sources SET atoms_json=?, title=?, snapshot_hash=?, blob_key=?, blob_bytes=? "
                    "WHERE owner_id=? AND id=? AND kind='studio' AND origin='studio'",
                    (atoms, work["title"], snap, blob_key, blob_bytes, uid, wid))
                for aid, key, size, digest, parent_body in assets:
                    asset_atoms = encode([dict(ordinal=-1, body=parent_body)])
                    new_total += size + usage.size(parent_body)
                    conn.execute(
                        "INSERT INTO sources(id,kind,title,origin,atoms_json,owner_id,snapshot_hash,"
                        "blob_key,blob_bytes) VALUES(?,?,?,?,?,?,?,?,?)",
                        (aid, "studio_asset", work["title"][:120], "studio", asset_atoms, uid,
                         digest, key, size))
                _apply_usage(conn, uid, new_total - old_total, allow_over_quota)
            return True
    except _Abort:
        return False


def load_assets(conn, uid: str, wid: str) -> dict:
    result = {}
    rows = conn.execute(
        "SELECT id,atoms_json,blob_key,blob_bytes FROM sources "
        "WHERE owner_id=? AND kind='studio_asset' AND origin='studio'", (uid,)).fetchall()
    for row in rows:
        try:
            payload = decode(row)
        except (ValueError, TypeError, IndexError, HTTPException):
            continue
        if payload.get("parent_id") != wid or not row["blob_key"]:
            continue
        try:
            path = storage._path(row["blob_key"])
        except HTTPException:
            continue
        if path.is_file():
            result[row["id"]] = path.read_bytes()
    return result
