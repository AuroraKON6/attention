"""AI-invisible lock: the parent chain's strictest value wins and no AI path may send a locked object.

There is no PIN. Reading, editing, moving and the owner's own exports are never blocked;
`assert_ai_allowed` is the single server-side guard used at selection and again right before sending.
"""

import json

from fastapi import HTTPException

_LOCKED = "ai_excluded"
_MISSING = "not found"


def _rows(conn, uid):
    return conn.execute("SELECT id,parent_id,ai_excluded FROM documents WHERE user_id=?", (uid,)).fetchall()


def locked_documents(conn, uid) -> set[str]:
    """Every document whose effective lock is 1 (its own flag or any ancestor's)."""
    own, parents = {}, {}
    for row in _rows(conn, uid):
        own[row["id"]] = row[_LOCKED] == 1
        parents[row["id"]] = row["parent_id"]
    locked = {doc for doc, flag in own.items() if flag}
    changed = True
    while changed:  # folders are shallow; propagate until no child gains a locked ancestor
        changed = False
        for doc, parent in parents.items():
            if doc not in locked and parent in locked:
                locked.add(doc)
                changed = True
    return locked


def effective(conn, uid, doc) -> bool:
    own = {row["id"]: row for row in _rows(conn, uid)}
    node = own.get(doc)
    while node is not None:
        if node[_LOCKED] == 1:
            return True
        node = own.get(node["parent_id"])
    return False


def _atom_links(raw):
    """Every (doc_id, source_id) named by an atom's stored origin; malformed data proves nothing."""
    try:
        atoms = json.loads(raw) if isinstance(raw, str) else (raw or [])
    except (ValueError, TypeError):
        return set(), set()
    docs, sources = set(), set()
    for atom in atoms if isinstance(atoms, list) else ():
        if not isinstance(atom, dict):
            continue
        parent = atom.get("parent_id")
        if isinstance(parent, str) and parent:
            docs.add(parent)
        origin = atom.get("origin")
        if not isinstance(origin, dict):
            continue
        if isinstance(origin.get("doc_id"), str) and origin["doc_id"]:
            docs.add(origin["doc_id"])
        if isinstance(origin.get("source_id"), str) and origin["source_id"]:
            sources.add(origin["source_id"])
    return docs, sources


def locked_sources(conn, uid, locked: set[str] | None = None) -> set[str]:
    """Derived sources whose atoms were born from a locked document or another locked source.

    Reads each owned source's canonical origin links once and closes over parent sources, so
    attachments (documents with a parent) and multi-step derivatives are both caught.
    """
    locked = locked_documents(conn, uid) if locked is None else locked
    rows = conn.execute("SELECT id,atoms_json FROM sources WHERE owner_id=?", (uid,)).fetchall()
    doc_links, source_links = {}, {}
    for row in rows:
        doc_links[row["id"]], source_links[row["id"]] = _atom_links(row["atoms_json"])
    found = {sid for sid, docs in doc_links.items() if docs & locked}
    changed = True
    while changed:
        changed = False
        for sid, parents in source_links.items():
            if sid not in found and parents & found:
                found.add(sid)
                changed = True
    return found


def _ids(values):
    return [v for v in values if isinstance(v, str) and v]


def assert_ai_allowed(conn, uid, *, doc_ids=(), source_ids=(), node_ids=(), detail=_MISSING):
    """404 when any named object is locked, directly or through its parent chain.

    Locked objects answer exactly like missing ones (`detail` defaults to a generic message and
    callers may pass the endpoint's own missing-object detail): never an oracle.
    """
    locked = locked_documents(conn, uid)
    if set(_ids(doc_ids)) & locked:
        raise HTTPException(404, detail)
    sources = set(_ids(source_ids))
    nids = _ids(node_ids)
    if nids:
        marks = ",".join("?" * len(nids))
        rows = conn.execute(f"SELECT source_id FROM nodes WHERE user_id=? AND id IN ({marks})",
                            (uid, *nids)).fetchall()
        sources.update(row["source_id"] for row in rows)
    if sources & locked_sources(conn, uid, locked):
        raise HTTPException(404, detail)
    return True


def hidden(conn, uid) -> tuple[set[str], set[str]]:
    """What an AI context must treat as nonexistent: locked documents and their derived sources."""
    locked = locked_documents(conn, uid)
    return locked, locked_sources(conn, uid, locked)
