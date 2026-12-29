"""Atomic Obsidian vault ZIP import/export with safe POSIX paths."""

from __future__ import annotations

import hashlib
import json
import posixpath
import re
import stat
import unicodedata
import uuid
from io import BytesIO
from pathlib import Path, PurePosixPath
from zipfile import BadZipFile, ZipFile

from fastapi import APIRouter, Depends, HTTPException, Query, Request, Response
from fastapi.concurrency import run_in_threadpool

from . import db, library, links, storage, usage
from .subtitles import normalize_key

router = APIRouter(prefix="/v3/notes/obsidian")
MIB = 1024**2
MAX_ENTRIES = 10000
MAX_NOTES = 5000
MAX_EXPANDED = 2 * 1024**3
MARKDOWN = {".md", ".markdown"}
MANIFEST = ".attention/obsidian-roundtrip.json"
_HEADER = re.compile(r"\ufeff?---[ \t]*\r?\n(.*?)^---[ \t]*\r?\n?", re.M | re.S)
_EMBED = re.compile(r"!\[\[([^\]\x00|#:]+)(?:[|#][^\]\x00]*)?\]\]|\]\(([^)\s#]+)\)")


def _tag_header(tags) -> str:
    """The YAML frontmatter added to export copies; strings are JSON double-quoted."""
    return "---\ntags: " + json.dumps(list(tags), ensure_ascii=False) + "\n---\n"


def _tags(text: str, manifest) -> list:
    """Independent tags from an export manifest win; otherwise tags come from the frontmatter."""
    if manifest is not None:
        return list(manifest)
    return library.frontmatter(text)


def _same_note(markdown: str, tags_json: str, text: str, manifest) -> bool:
    """Identical means same body and same effective tags; an injected export header is transparent."""
    if _tags(markdown, json.loads(tags_json)) != _tags(text, manifest):
        return False
    header = _tag_header(_tags(text, manifest))
    return text == markdown or (bool(_tags(text, manifest)) and text.startswith(header)
                                and text[len(header):] == markdown)


def _note_embeds(notes: dict):
    """(note, resolved target, is_wiki, raw target) for every attachment-like embed, in note order."""
    for path, row in notes.items():
        for wiki, link in _EMBED.findall(row["markdown"]):
            target = wiki or link
            if (target.startswith(("http://", "https://", "data:", "#")) or not wiki and "://" in target
                    or PurePosixPath(target).suffix.lower() in MARKDOWN | {""}):
                continue  # web links and note embeds are not attachments
            resolved = target if wiki else posixpath.normpath(
                str(PurePosixPath(_parent_path(path), target)))
            yield path, resolved, bool(wiki), target


def _missing_attachments(notes: dict, attachments: dict) -> list:
    """Embeds whose file is not in the vault library, listed so everything else can still export."""
    names = {PurePosixPath(path).name for path in attachments}
    missing, seen = [], set()
    for path, resolved, wiki, target in _note_embeds(notes):
        if resolved in attachments or (wiki and target in names) or resolved in seen:
            continue
        seen.add(resolved)
        missing.append(dict(target=resolved, note=path, reason="not_in_library"))
    return missing


def _blob_missing(notes: dict, failed: dict) -> list:
    """Library attachments whose physical blob is gone, attributed to an embedding note when possible."""
    by_name = {PurePosixPath(path).name: path for path in failed}
    entries, seen = [], set()
    for note, resolved, wiki, target in _note_embeds(notes):
        path = resolved if resolved in failed else by_name.get(target) if wiki else None
        if path is not None and path not in seen:
            seen.add(path)
            entries.append(dict(target=path, note=note, reason=failed[path]))
    for path, reason in failed.items():
        if path not in seen:
            entries.append(dict(target=path, note=None, reason=reason))
    return entries


def _export_note(doc_id: str, path: str, row) -> tuple[bytes, dict | None]:
    """Export bytes, plus a manifest entry when the YAML is complex or tags disagree with it."""
    markdown, tags = row["markdown"], json.loads(row["tags_json"])
    header = _HEADER.match(markdown)
    if header is None:  # no frontmatter: inject tags into the copy, or export the plain body unchanged
        return ((_tag_header(tags) + markdown) if tags else markdown).encode("utf-8"), None
    if header is not None and library.frontmatter(markdown) == tags:
        return markdown.encode("utf-8"), None  # same tags already in the frontmatter: original bytes
    front = markdown[:header.end()] if header else ""
    return markdown.encode("utf-8"), dict(doc_id=doc_id, path=path, tags=tags,
                                         frontmatter_sha256=hashlib.sha256(front.encode("utf-8")).hexdigest())


def _manifest_tags(entries: list[dict], manifest) -> dict:
    docs = (manifest or {}).get("documents")
    rows = docs if isinstance(docs, list) else []
    return {d["path"]: d["tags"] for d in rows if isinstance(d, dict)
            and isinstance(d.get("path"), str) and isinstance(d.get("tags"), list)}


def _safe_path(raw: str, directory: bool) -> str:
    name = raw[:-1] if directory and raw.endswith("/") else raw
    path = PurePosixPath(name)
    if (not name or "\\" in name or "\0" in name or path.is_absolute()
            or any(part in ("", ".", "..") for part in path.parts)
            or path.as_posix() != name or any(ord(char) < 32 or ord(char) == 127 for char in name)):
        raise HTTPException(422, "unsafe_archive_path")
    return name


def _stage(request_file, root: Path) -> str:
    stream = request_file.file
    stream.seek(0)
    digest = hashlib.sha256()
    size = 0
    with (root / "upload.zip").open("xb") as output:
        while chunk := stream.read(MIB):
            size += len(chunk)
            if size > 512 * MIB:
                raise HTTPException(413, "archive_too_large")
            digest.update(chunk)
            output.write(chunk)
    return digest.hexdigest()


def _read_archive(root: Path) -> tuple[list[dict], dict | None]:
    entries = []
    seen = set()
    try:
        with ZipFile(root / "upload.zip") as archive:
            members = archive.infolist()
            if len(members) > MAX_ENTRIES:
                raise HTTPException(413, "too_many_entries")
            if sum(item.file_size for item in members) > MAX_EXPANDED:
                raise HTTPException(413, "expanded_archive_too_large")
            for item in members:
                directory = item.is_dir()
                name = _safe_path(item.filename, directory)
                normalized = unicodedata.normalize("NFC", name)
                if normalized in seen:
                    raise HTTPException(422, "duplicate_archive_path")
                seen.add(normalized)
                mode = item.external_attr >> 16
                if (item.flag_bits & 1 or stat.S_ISLNK(mode)
                        or (not directory and stat.S_IFMT(mode) not in (0, stat.S_IFREG))):
                    raise HTTPException(422, "unsafe_archive_entry")
                suffix = PurePosixPath(name).suffix.lower()
                kind = "folder" if directory else "note" if suffix in MARKDOWN else "attachment"
                if kind == "note" and item.file_size > 8 * MIB:
                    raise HTTPException(413, "note_too_large")
                entry = {"path": name, "kind": kind, "sha256": None, "text": None, "file": None}
                if not directory:
                    target = root / "objects" / (str(len(entries)) + ".bin")
                    target.parent.mkdir(exist_ok=True)
                    digest = hashlib.sha256()
                    with archive.open(item) as source, target.open("xb") as output:
                        while chunk := source.read(MIB):
                            digest.update(chunk)
                            output.write(chunk)
                    entry["sha256"] = digest.hexdigest()
                    if kind == "note":
                        try:
                            text = target.read_bytes().decode("utf-8")
                        except UnicodeError:
                            raise HTTPException(422, "invalid_markdown_encoding") from None
                        if "\0" in text:
                            raise HTTPException(422, "invalid_markdown")
                        entry["text"] = text
                    else:
                        entry["file"] = target
                entries.append(entry)
    except (BadZipFile, NotImplementedError, RuntimeError):
        raise HTTPException(422, "invalid_zip") from None
    if sum(item["kind"] == "note" for item in entries) > MAX_NOTES:
        raise HTTPException(413, "too_many_notes")
    # The export manifest is metadata: read it and drop it before any folder is derived from its path.
    manifest = next((item for item in entries if item["path"] == MANIFEST), None)
    if manifest is not None:
        entries.remove(manifest)
    folders = {item["path"] for item in entries if item["kind"] == "folder"}
    for item in entries:
        parts = PurePosixPath(item["path"]).parent.parts
        for index in range(1, len(parts) + 1):
            path = str(PurePosixPath(*parts[:index]))
            if path not in folders:
                folders.add(path)
                entries.append({"path": path, "kind": "folder", "sha256": None, "text": None, "file": None})
    for folder in folders:
        if any(item["kind"] != "folder" and item["path"] == folder for item in entries):
            raise HTTPException(422, "duplicate_archive_path")
    return entries, _parse_manifest(manifest)


def _parse_manifest(entry):
    """A manifest that is missing or not ours is simply ignored; it is never imported as a note."""
    if entry is None or entry["file"] is None:
        return None
    try:
        data = json.loads(entry["file"].read_bytes()[:2 * MIB])
    except (ValueError, RecursionError, OSError):
        return None
    return data if isinstance(data, dict) and data.get("v") == 1 else None



def _paths(rows: dict, note_meta: dict) -> tuple[dict, dict]:
    folders, notes = {}, {}

    def path(doc_id: str) -> str:
        row = rows[doc_id]
        parent = row["parent_id"]
        base = f"{path(parent)}/{row['title']}" if parent else row["title"]
        if row["kind"] == "folder":
            return base
        suffix = PurePosixPath(note_meta.get(doc_id, "")).suffix
        return base + (suffix if suffix.lower() in MARKDOWN else ".md")

    for doc_id, row in rows.items():
        (folders if row["kind"] == "folder" else notes)[path(doc_id)] = row
    return folders, notes


def _source_metadata(conn, uid: str) -> tuple[dict, dict]:
    notes, attachments = {}, {}
    rows = conn.execute("SELECT * FROM sources WHERE owner_id=? AND kind='note_attachment' AND origin='obsidian'",
                        (uid,))
    for row in rows:
        try:
            atom = json.loads(row["atoms_json"])[0]
            path, parent = atom["path"], atom.get("parent_id")
        except (ValueError, IndexError, KeyError, TypeError):
            continue
        if row["blob_key"]:
            attachments[path] = row
        elif isinstance(parent, str):
            notes[parent] = path
    return notes, attachments


def _parent_path(path: str) -> str:
    parent = PurePosixPath(path).parent
    return "" if str(parent) == "." else str(parent)


def _plan(conn, uid: str, entries: list[dict], manifest_tags=None) -> tuple[list[dict], dict]:
    manifest_tags = manifest_tags or {}
    rows = {row["id"]: row for row in conn.execute("SELECT * FROM documents WHERE user_id=?", (uid,))}
    note_meta, attachments = _source_metadata(conn, uid)
    folders, notes = _paths(rows, note_meta)
    planned = []
    folder_ids = {path: row["id"] for path, row in folders.items()}
    taken = {}
    for path, row in folders.items():
        taken[(_parent_path(path), normalize_key(row["title"]))] = ("folder", path)
    for path, row in notes.items():
        taken[(_parent_path(path), normalize_key(row["title"]))] = ("note", path)
    for entry in sorted(entries, key=lambda item: (item["kind"] != "folder", item["path"].count("/"), item["path"])):
        path, kind = entry["path"], entry["kind"]
        parent = _parent_path(path)
        name = PurePosixPath(path).name
        key_name = normalize_key(name)
        if kind == "note":
            suffix = PurePosixPath(name).suffix
            key_name = normalize_key(name[:-len(suffix)] if suffix.lower() in MARKDOWN else name)
        namespace_key = (parent, key_name) if kind in ("folder", "note") else None
        action, reason, doc_id = "create", None, None
        if parent and parent not in folder_ids:
            action, reason = "conflict", "parent_conflict"
        elif kind == "folder" and path in folders:
            action, reason, doc_id = "skip", "identical", folders[path]["id"]
        elif kind == "folder" and path in notes:
            action, reason = "conflict", "name_conflict"
        elif kind == "folder" and namespace_key in taken:
            action, reason = "conflict", "name_conflict"
        elif kind == "note" and path in notes:
            row = notes[path]
            if _same_note(row["markdown"], row["tags_json"], entry["text"], manifest_tags.get(path)):
                action, reason, doc_id = "skip", "identical", row["id"]
            else:
                action, reason, doc_id = "conflict", "name_conflict", row["id"]
        elif kind == "note" and (path in folders or namespace_key in taken):
            action, reason = "conflict", "name_conflict"
        elif kind == "attachment" and path in attachments:
            row = attachments[path]
            atom = json.loads(row["atoms_json"])[0]
            if atom.get("sha256") == entry["sha256"] and row["snapshot_hash"] == entry["sha256"]:
                action, reason = "skip", "identical"
            else:
                action, reason = "conflict", "name_conflict"
        elif kind == "attachment" and (path in folders or path in notes):
            action, reason = "conflict", "name_conflict"
        item = {**entry, "action": action, "reason": reason, "doc_id": doc_id, "parent": parent or None}
        planned.append(item)
        if action == "create" and kind == "folder":
            folder_ids[path] = "pending:" + path
        if action == "create" and namespace_key is not None:
            taken[namespace_key] = (kind, path)
    return planned, {"folders": folders, "notes": notes, "attachments": attachments}


def _insert_document(conn, uid: str, entry: dict, parent_id: str | None, doc_id: str, tags=None) -> None:
    title = PurePosixPath(entry["path"]).name
    if entry["kind"] == "note":
        title = title[:-(len(PurePosixPath(title).suffix))]
    markdown = entry["text"] if entry["kind"] == "note" else ""
    tags = _tags(markdown, tags) if markdown else []
    conn.execute("INSERT INTO documents (title,name_key,parent_id,markdown,tags_json,links_json,"
                 "rev,updated_at,user_id,id,kind) VALUES (?,?,?,?,?,?,1,?,?,?,?)",
                 (title, normalize_key(title), parent_id, markdown, json.dumps(tags, ensure_ascii=False),
                  links.project(markdown), db.fmt(db.now()), uid, doc_id, entry["kind"]))


def _source_row(conn, uid: str, entry: dict, parent_id: str | None, key: str | None, size: int) -> None:
    atom = {"body": "", "parent_id": parent_id, "path": entry["path"], "sha256": entry["sha256"]}
    conn.execute("INSERT INTO sources (id,kind,title,origin,atoms_json,owner_id,snapshot_hash,blob_key,blob_bytes)"
                 " VALUES (?,?,?,?,?,?,?,?,?)",
                 (db.new_id("src_"), "note_attachment", entry["path"], "obsidian",
                  json.dumps([atom], ensure_ascii=False), uid, entry["sha256"], key, size))


def _apply(ctx, root: Path, entries: list[dict], dry_run: bool, archive_sha256: str, manifest=None) -> dict:
    conn, user = ctx
    uid = user["id"]
    manifest_tags = _manifest_tags(entries, manifest)
    planned, existing = _plan(conn, uid, entries, manifest_tags)
    created_ids = []
    if not dry_run:
        staged = []
        unused = []
        try:
            for entry in planned:
                if entry["kind"] == "attachment" and entry["action"] == "create":
                    digest = entry["sha256"]
                    key = f"{hashlib.sha256(uid.encode()).hexdigest()}/{uuid.uuid4().hex}/{digest}.bin"
                    with entry["file"].open("rb") as stream:
                        storage.put(key, stream)
                    entry["blob_key"] = key
                    staged.append(key)
            with db.tx(conn, uid):
                folder_ids = {path: row["id"] for path, row in existing["folders"].items()}
                attachments = _source_metadata(conn, uid)[1]
                delta = 0
                for entry in planned:
                    if entry["action"] != "create":
                        continue
                    if entry["parent"] and entry["parent"] not in folder_ids:
                        entry["action"], entry["reason"] = "conflict", "parent_conflict"
                        continue
                    parent_id = folder_ids.get(entry["parent"]) if entry["parent"] else None
                    if entry["kind"] in ("folder", "note"):
                        name = PurePosixPath(entry["path"]).name
                        title = name[:-len(PurePosixPath(name).suffix)] if entry["kind"] == "note" else name
                        row = conn.execute("SELECT id,kind,markdown,tags_json FROM documents WHERE user_id=? "
                                           "AND COALESCE(parent_id,'')=? AND name_key=?",
                                           (uid, parent_id or "", normalize_key(title))).fetchone()
                        if row is not None:
                            identical = (entry["kind"] == "folder" and row["kind"] == "folder") or (
                                entry["kind"] == "note" and row["kind"] == "note" and _same_note(
                                    row["markdown"], row["tags_json"], entry["text"], manifest_tags.get(entry["path"])))
                            entry["action"], entry["reason"] = ("skip", "identical") if identical else ("conflict", "name_conflict")
                            entry["doc_id"] = row["id"] if identical else None
                            if identical and entry["kind"] == "folder":
                                folder_ids[entry["path"]] = row["id"]
                            continue
                        doc_id = db.new_id("doc_")
                        _insert_document(conn, uid, entry, parent_id, doc_id, manifest_tags.get(entry["path"]))
                        entry["doc_id"] = doc_id
                        created_ids.append(doc_id)
                        if entry["kind"] == "folder":
                            folder_ids[entry["path"]] = doc_id
                        else:
                            delta += usage.size(entry["text"])
                            _source_row(conn, uid, entry, doc_id, None, 0)
                    else:
                        current = attachments.get(entry["path"])
                        if current is not None:
                            atom = json.loads(current["atoms_json"])[0]
                            if atom.get("sha256") == entry["sha256"] and current["snapshot_hash"] == entry["sha256"]:
                                entry["action"], entry["reason"] = "skip", "identical"
                            else:
                                entry["action"], entry["reason"] = "conflict", "name_conflict"
                            entry["doc_id"] = None
                            unused.append(entry["blob_key"])
                            continue
                        size = entry["file"].stat().st_size
                        _source_row(conn, uid, entry, parent_id, entry["blob_key"], size)
                        attachments[entry["path"]] = {
                            "atoms_json": json.dumps([{"path": entry["path"], "sha256": entry["sha256"],
                                                       "parent_id": parent_id}], ensure_ascii=False),
                            "snapshot_hash": entry["sha256"],
                        }
                        delta += size
                usage.adjust(conn, uid, delta)
            for key in unused:
                try:
                    storage.delete(key)
                except OSError:
                    pass
        except BaseException:
            for key in staged:
                try:
                    storage.delete(key)
                except OSError:
                    pass
            raise
    response_entries = [{"path": item["path"], "kind": item["kind"], "action": item["action"],
                         "reason": item["reason"], "doc_id": item["doc_id"]} for item in planned]
    counts = {action: sum(item["action"] == action for item in planned) for action in ("create", "skip", "conflict")}
    counts.update(folders=sum(item["kind"] == "folder" for item in planned),
                  attachments=sum(item["kind"] == "attachment" for item in planned))
    result = {"dry_run": dry_run, "archive_sha256": archive_sha256, "counts": counts, "entries": response_entries}
    if not dry_run:
        result["created_doc_ids"] = created_ids
    return result


@router.post("/import-zip")
async def import_zip(request: Request, dry_run: int = Query(1, ge=0, le=1), ctx=Depends(db.session_ctx)) -> dict:
    import tempfile
    async with storage._upload(request, "file", 512, 512) as (fields, file):
        if fields or file is None:
            raise HTTPException(422, "invalid_multipart")
        with tempfile.TemporaryDirectory(prefix="obsidian-import-") as temp:
            root = Path(temp)
            archive_sha256 = await run_in_threadpool(_stage, file, root)
            entries, manifest = await run_in_threadpool(_read_archive, root)
            return await run_in_threadpool(_apply, ctx, root, entries, bool(dry_run), archive_sha256, manifest)


def _export(ctx) -> tuple[bytes, str]:
    conn, uid = ctx[0], ctx[1]["id"]
    rows = {row["id"]: row for row in conn.execute("SELECT * FROM documents WHERE user_id=?", (uid,))}
    note_meta, attachments = _source_metadata(conn, uid)
    folders, notes = _paths(rows, note_meta)
    output, manifest = BytesIO(), {"v": 1, "documents": [], "missing_attachments": []}
    with ZipFile(output, "w") as archive:
        for path in sorted(folders):
            archive.writestr(path.rstrip("/") + "/", b"")
        for path, row in sorted(notes.items()):
            data, entry = _export_note(row["id"], path, row)
            archive.writestr(path, data)
            if entry is not None:
                manifest["documents"].append(entry)
        failed = {}
        for path, row in sorted(attachments.items()):
            # A missing or unreadable blob degrades to a manifest entry; the rest of the vault still exports.
            try:
                data = b"".join(storage.read(row["blob_key"]))
            except HTTPException as exc:
                if exc.status_code != 404:
                    raise
                failed[path] = "blob_missing"
                continue
            except FileNotFoundError:
                failed[path] = "blob_missing"
                continue
            except OSError:
                failed[path] = "blob_unreadable"
                continue
            archive.writestr(path, data)
        manifest["missing_attachments"] = _missing_attachments(notes, attachments) + _blob_missing(notes, failed)
        if manifest["documents"] or manifest["missing_attachments"]:
            archive.writestr(MANIFEST, json.dumps(manifest, ensure_ascii=False, sort_keys=True) + "\n")
    raw = output.getvalue()
    return raw, hashlib.sha256(raw).hexdigest()


@router.get("/export-zip")
def export_zip(ctx=Depends(db.session_ctx)) -> Response:
    raw, digest = _export(ctx)
    return Response(raw, media_type="application/zip", headers={
        "Content-Disposition": 'attachment; filename="attention-obsidian.zip"', "X-Archive-SHA256": digest})
