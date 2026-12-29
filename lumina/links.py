"""Wiki link projections. Resolve names only against a single tenant's current tree."""

import json
import re
from collections import defaultdict

from fastapi import HTTPException

from . import db, usage
from .subtitles import normalize_key

_TOKEN = re.compile(
    r"^(?P<quote>(?: {0,3}>)*+) {0,3}(?P<fence>(?P<mark>[\x60~])(?P=mark){2,}+)[^\n]*\n"
    r".*?(?:^(?P=quote) {0,3}(?P=fence)(?P=mark)*[ \t]*\r?$|^(?!(?P=quote))|\Z)"
    r"|(?:\A|^[ \t]*\r?\n)(?:^(?: {4}| {0,3}\t)[^\n]*(?:\n|\Z))+"
    r"|\\.|(?<!\x60)(?P<ticks>\x60+)(?!\x60).*?(?<!\x60)(?P=ticks)(?!\x60)"
    r"|\$\$.*?(?<!\\)\$\$|(?<!\$)\$(?=\S)(?:\\.|[^$\r\n\\])+(?<=\S)\$(?![$\d])"
    r"|!\[\[[^\[\]\r\n]*\]\]|\[\[(?P<token>[^|\[\]\r\n]+)(?:\|(?P<alias>[^\[\]\r\n]*))?\]\]"
    r"|[^\x60\\$!\[\n]+", re.M | re.S)  # Consume ordinary prose in runs, stopping before each new line.


def utf16(text):
    return len(text.encode("utf-16-le")) // 2


def project(text):
    result, last, offset = [], 0, 0
    for match in _TOKEN.finditer(text):
        if match["token"] is not None:
            offset += utf16(text[last:match.start()])
            last = match.start()
            result.append(dict(token=match["token"], alias=match["alias"], offset=offset))
    return json.dumps(result, ensure_ascii=False)


class Tree:
    def __init__(self, rows):
        self.rows = {r["id"]: r for r in rows}
        self.names = defaultdict(list)
        self.paths, self.targets = {}, {}
        for row in self.rows.values():
            if row["kind"] == "note":
                doc = row["id"]
                path = "/".join([p["title"] for p in self.ancestors(row["parent_id"])] + [row["title"]])
                self.names[row["name_key"]].append(doc)
                self.paths[doc] = path
                self.targets[normalize_key(path)] = doc

    def get(self, doc):
        if doc not in self.rows:
            raise HTTPException(404, "document_not_found")
        return self.rows[doc]

    def ancestors(self, parent, child=None):
        result = []
        while parent is not None:
            row = self.get(parent)
            if parent == child:
                raise HTTPException(409, "folder_cycle")
            if row["kind"] != "folder":
                raise HTTPException(422, "parent_not_folder")
            result.append(dict(id=parent, title=row["title"]))
            parent = row["parent_id"]
        return result[::-1]

    def resolve(self, token):
        key = normalize_key(token)
        if "/" in key:
            target = self.targets.get(key.removeprefix("/"))
        else:
            matches = self.names.get(key, [])
            if len(matches) > 1:
                return None, "ambiguous"
            target = matches[0] if matches else None
        return target, "resolved" if target else "unresolved"

    def path(self, target):
        path = self.paths[target]
        return "/" + path if "/" not in path and len(self.names[normalize_key(path)]) > 1 else path

    def links(self, conn, uid, doc, inbound):
        self.get(doc)
        sql = "SELECT id,title,links_json FROM documents WHERE user_id=? AND links_json<>'[]'"
        rows = conn.execute(sql, (uid,)) if inbound else conn.execute(sql + " AND id=?", (uid, doc))
        for row in rows:
            content = None
            for link in json.loads(row["links_json"]):
                target, status = self.resolve(link["token"])
                if not inbound:
                    yield dict(link, target_id=target, status=status, path=self.path(target) if target else None)
                elif target == doc:
                    if content is None:
                        content = body(conn, uid, row["id"]).encode("utf-16-le")
                    pos = link["offset"] * 2
                    snippet = content[max(0, pos - 64):pos + 128].decode("utf-16-le", "ignore")
                    yield dict(doc_id=row["id"], title=row["title"], offset=link["offset"], snippet=snippet)


def body(conn, uid, doc):
    return conn.execute("SELECT markdown FROM documents WHERE user_id=? AND id=?", (uid, doc)).fetchone()["markdown"]


def rewrite(conn, uid, old, new, edited):
    delta = 0
    rows = conn.execute("SELECT id,links_json FROM documents WHERE user_id=? AND id<>? AND links_json<>'[]'",
                        (uid, edited)).fetchall()
    for row in rows:
        edits = []
        for link in json.loads(row["links_json"]):
            token = link["token"]
            target, _ = old.resolve(token)
            if target and (old.paths[target] != new.paths[target] or new.resolve(token)[0] != target):
                start = (link["offset"] + 2) * 2
                edits.append((start, start + 2 * utf16(token), new.path(target).encode("utf-16-le")))
        if edits:
            original = body(conn, uid, row["id"])
            text = bytearray(original, "utf-16-le")
            for start, end, path in reversed(edits):
                text[start:end] = path
            updated = text.decode("utf-16-le")
            conn.execute("UPDATE documents SET markdown=?,links_json=?,rev=rev+1,updated_at=? WHERE user_id=? AND id=?",
                         (updated, project(updated), db.fmt(db.now()), uid, row["id"]))
            delta += usage.size(updated) - usage.size(original)
    return delta
