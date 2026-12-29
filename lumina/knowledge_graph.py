"""Tenant-scoped graph projection and its explicitly requested Markdown index."""

import json
import re
from collections import Counter, defaultdict, deque
from typing import Literal
from urllib.parse import quote

from fastapi import APIRouter, Depends, Response
from fastapi.responses import JSONResponse
from pydantic import BaseModel, Field

from . import courses, db, documents, fsrs, links, usage
from .subtitles import normalize_key

router = APIRouter()
Kind = Literal["all", "document", "source", "concept"]
_URI = re.compile(r"(?<![\w/])lumina://annotation/([a-zA-Z0-9_-]+)(?:/image)?(?=$|[\s)>\]。，、])")
_MARKDOWN = re.compile(r"lumina://annotation/[\w/-]+|\]\([^)\n]*\)|[\[\]#>*_~\x60]")
_WORD = re.compile(r"[\u3400-\u9fff]|[^\W_\u3400-\u9fff]+")
_INDEX = "知识库索引"
_NOISE = re.compile(
    r"^(?:请先读|工作目录|操作步骤|第[一二三四五六七八九十\d]+步|目录$)"
    r"|[a-z]:\\|(?:^|[\s:=（(])(?:~/[^\s/]+|/[^\s/]+/[^\s/]+)"
)
_STEP = re.compile(r"^[一二三四五六七八九十\d]+[、.]\s*")


def _fragment(row):
    if row["kind"] not in ("text", "markdown") or row["title"].startswith(("复习 · ", "复述 · ")):
        return False
    key = normalize_key(row["concept_key"])
    body = row["snippet"].lstrip()
    if _NOISE.search(key) or re.match(r"^[A-Za-z]:\\", body):
        return True
    if _STEP.match(key) and (len(body) >= 24 or re.search(r"[。；…]", key)):
        return True
    # subtitles._concept used 24 characters, some imported libraries used 25.
    return any(len(body) > n and key == normalize_key(body[:n]) for n in (24, 25))


def _summary(body):
    return " ".join(_MARKDOWN.sub("", body[:512]).split())[:160]


def _citations(body):
    if "lumina://annotation/" not in body:
        return
    # Share the wiki projection's Markdown lexer so example code is never evidence.
    for part in links._TOKEN.finditer(body):
        if part["fence"] or part["ticks"] or part[0].startswith(("$", "\\", "    ", "\t", "\n")):
            continue
        for match in _URI.finditer(part[0]):
            yield match[1]


def _sources(conn, uid, concepts, samples=None):
    sources, views = {}, []
    now = db.now()
    # Never fetch large atom JSON, PDF bytes, URLs, or another reader's FSRS state.
    rows = conn.execute(
        "SELECT s.id AS source_id,s.title,s.kind,n.id,n.ordinal,n.concept_key,substr(n.body,1,512) AS snippet,"
        " n.review_enabled,n.next_review_at,n.last_review_at,n.stability,n.last_rating"
        " FROM nodes n JOIN sources s ON s.id=n.source_id"
        " WHERE n.user_id=? AND (s.owner_id IS NULL OR s.owner_id=n.user_id)"
        " ORDER BY s.id,n.ordinal,n.id", (uid,))
    for row in rows:
        sid = row["source_id"]
        if sid not in sources:
            kind = "video" if row["kind"] == "course" else row["kind"]
            sources[sid] = dict(type="source", id=sid, kind=kind, title=row["title"],
                                summary=_summary(row["snippet"]), annotation_count=0)
        if samples is not None and len(samples.get(sid, "")) < 8192:
            samples[sid] = (samples.get(sid, "") + "\n" + row["snippet"])[:8192]
        if concepts and row["review_enabled"] and not _fragment(row):
            r = fsrs.retrievability(row["stability"], db.parse(row["last_review_at"]), now)
            views.append(dict(node_id=row["id"], source_id=sid, concept_key=row["concept_key"],
                              summary=_summary(row["snippet"]), retrievability=r,
                              health=fsrs.health(row["last_rating"], r), next_review_at=row["next_review_at"],
                              due=row["next_review_at"] <= db.fmt(now)))
    annotations = {}
    for row in conn.execute(
        "SELECT a.id,n.source_id FROM annotations a JOIN nodes n ON n.id=a.node_id AND n.user_id=a.user_id"
        " WHERE a.user_id=?", (uid,)):
        sid = row["source_id"]
        if sid in sources:
            annotations[row["id"]] = sid
            sources[sid]["annotation_count"] += 1
    return sources, views, annotations


def _concepts(conn, uid, views, nodes, edges):
    best = courses.best_by_concept(views)
    for v in views:
        nodes[v["node_id"]] = dict(type="concept", id=v["node_id"], source_id=v["source_id"],
                                   title=v["concept_key"], summary=v["summary"], mastery=v["retrievability"],
                                   health=v["health"], due=v["due"], next_review_at=v["next_review_at"])
        if v["source_id"] in nodes:
            edges.append(dict(type="belongs", source=v["source_id"], target=v["node_id"]))
    for row in conn.execute("SELECT to_id,prereq_key FROM edges WHERE user_id=? ORDER BY to_id,prereq_key", (uid,)):
        match = best.get(row["prereq_key"])
        if match and row["to_id"] in nodes:
            edges.append(dict(type="prereq", source=match["node_id"], target=row["to_id"]))


def _documents(conn, uid, kind, tag, folder_id, annotations, samples):
    tree = documents.tree(conn, uid)
    tree.ancestors(folder_id)
    folders, tags, members = [], {}, defaultdict(list)
    nodes, edges, cited = {}, [], set()
    key = normalize_key(tag or "")
    for doc, row in sorted(tree.rows.items()):
        if row["kind"] == "folder":
            path = "/".join(f["title"] for f in tree.ancestors(doc))
            folders.append(dict(id=doc, title=row["title"], path=path))
            continue
        labels = json.loads(row["tags_json"])
        keys = [normalize_key(t) for t in labels]
        for k, label in zip(keys, labels):
            tags.setdefault(k, label)
        if kind == "concept" or (key and key not in keys):
            continue
        parents = [f["id"] for f in tree.ancestors(row["parent_id"])]
        if folder_id is not None and folder_id not in parents:
            continue
        for k in keys:
            members[k].append(doc)
        nodes[doc] = dict(type="document", id=doc, title=row["title"], folder_ids=parents,
                          folder_path=tree.paths[doc].rpartition("/")[0], tags=labels)

    if kind != "concept" and (kind != "source" or tag or folder_id):
        for row in conn.execute("SELECT id,markdown,links_json FROM documents WHERE user_id=? AND kind='note'"
                                " ORDER BY id", (uid,)):
            doc, body = row["id"], row["markdown"]
            if doc not in nodes:
                continue
            if kind != "source":
                samples[doc] = body[:8192]
                nodes[doc].update(summary=_summary(body), word_count=sum(1 for _ in _WORD.finditer(_MARKDOWN.sub("", body))))
                targets = dict.fromkeys(tree.resolve(link["token"])[0] for link in json.loads(row["links_json"]))
                edges.extend(dict(type="wikilink", source=doc, target=t) for t in targets if t in nodes)
            groups = defaultdict(list)
            for aid in dict.fromkeys(_citations(body)):
                if aid in annotations:
                    groups[annotations[aid]].append(aid)
            cited.update(groups)
            if kind == "all":
                edges.extend(dict(type="citation", source=doc, target=sid, annotation_ids=aids)
                             for sid, aids in groups.items())
    if kind == "source":
        nodes.clear()
        members.clear()
    if kind == "all":
        # The client materializes tag spokes only while tag clustering is enabled.
        for k, ids in members.items():
            tid = "tag:" + k
            nodes[tid] = dict(type="tag", id=tid, title=tags[k], document_ids=ids)
    folders.sort(key=lambda f: normalize_key(f["path"]))
    return nodes, edges, cited, folders, [tags[k] for k in sorted(tags)], len(members)


@router.get("/v3/graph")
def graph(kind: Kind = "all", tag: str | None = None, folder_id: str | None = None,
          ctx=Depends(documents.snapshot)) -> dict:
    """Folder and tag filters keep matching notes and their cited material, including subfolders."""
    conn, user = ctx
    uid = user["id"]
    tag = (tag or "").strip()
    scoped = bool(tag or folder_id)
    concepts = kind in ("concept", "all") and not scoped
    samples = {}
    sources, views, annotations = _sources(conn, uid, concepts, samples) if kind != "document" else ({}, [], {})
    nodes, edges, cited, folders, tags, count = _documents(conn, uid, kind, tag, folder_id, annotations, samples)
    if kind in ("source", "all"):
        nodes.update((sid, node) for sid, node in sources.items() if not scoped or sid in cited)
    if concepts:
        _concepts(conn, uid, views, nodes, edges)
    _related(nodes, edges, samples)
    incoming = Counter(e["target"] for e in edges)
    outgoing = Counter(e["source"] for e in edges)
    for id_, node in nodes.items():
        node.update(in_degree=incoming[id_], out_degree=outgoing[id_], degree=incoming[id_] + outgoing[id_])
    totals = Counter(n["type"] for n in nodes.values())
    stats = dict(documents=totals["document"], sources=totals["source"], concepts=totals["concept"],
                 tags=count, links=len(edges))
    return dict(nodes=list(nodes.values()), edges=edges, stats=stats, folders=folders, tags=tags)


def _terms(text):
    latin = re.findall(r"[a-z0-9]{2,}", text)
    return set(latin + re.findall(r"(?=([\u3400-\u9fff]{2}))", text))


class _Prefix:
    __slots__ = ("children", "fail", "name", "suffix")

    def __init__(self):
        self.children = {}
        self.fail = self.name = self.suffix = None


def _trie(names):
    """Build one Aho–Corasick trie per snapshot, including links to shorter matching suffixes."""
    root = _Prefix()
    for name in names:
        node = root
        for char in name:
            if char not in node.children:
                node.children[char] = _Prefix()
            node = node.children[char]
        node.name = name
    queue = deque([root])
    while queue:
        node = queue.popleft()
        for char, child in node.children.items():
            fallback = node.fail
            while fallback is not None and char not in fallback.children:
                fallback = fallback.fail
            child.fail = root if fallback is None else fallback.children[char]
            child.suffix = child.fail if child.fail.name else child.fail.suffix
            queue.append(child)
    return root


def _matches(text, root):
    """Scan once, counting overlaps while excluding 'loss' inside 'lossless'."""
    hits = Counter()
    node = root
    for end, char in enumerate(text, 1):
        while node is not root and char not in node.children:
            node = node.fail
        node = node.children.get(char, root)
        match = node if node.name else node.suffix
        while match is not None:
            name = match.name
            start = end - len(name)
            left = start and name[0].isascii() and text[start - 1].isascii() and text[start - 1].isalnum()
            right = end < len(text) and char.isascii() and text[end].isascii() and text[end].isalnum()
            if not left and not right:
                hits[name] += 1
            match = match.suffix
    return hits


def _related(nodes, edges, samples):
    strong = {tuple(sorted((e["source"], e["target"]))) for e in edges}
    candidates = {}

    def offer(a, b, weight, reason):
        pair = tuple(sorted((a, b)))
        if pair not in strong and weight > candidates.get(pair, (0,))[0]:
            candidates[pair] = (weight, a, b, reason)

    tags, sources, terms, concepts = (defaultdict(list) for _ in range(4))
    titles = {i: normalize_key(n["title"]) for i, n in nodes.items()}
    for i, node in nodes.items():
        title = titles[i]
        if node["type"] == "concept" and len(title) >= 2:
            concepts[title].append(i)
        elif node["type"] == "source":
            sources[title].append(i)
            for token in _terms(title[:160]):
                terms[token].append(i)
        elif node["type"] == "document":
            for label in node["tags"]:
                tags[normalize_key(label)].append(i)

    prefixes = _trie(concepts)
    for tag, group in tags.items():
        # A large shared tag should never allocate a complete N² clique.
        for pos, a in enumerate(group):
            for b in group[pos + 1:pos + 9]:
                offer(a, b, .8, "共同标签 #" + tag[:24])
    for i, node in nodes.items():
        if node["type"] not in ("document", "source"):
            continue
        title = titles[i]
        if node["type"] == "document":
            for sid in sources.get(title, ())[:8]:
                offer(i, sid, 1, "笔记与资料同名")
            tokens = _terms(title[:160])
            overlap = Counter(sid for t in tokens for sid in terms.get(t, ())[:64])
            for sid, count in overlap.most_common(12):
                if count >= 2 and count >= .65 * max(len(tokens), len(_terms(titles[sid][:160]))):
                    offer(i, sid, .85, "标题关键词重合")
        if not concepts:
            continue
        named = _matches(title, prefixes)
        mentioned = _matches(normalize_key(samples.get(i, "")), prefixes)
        for name in named.keys() | mentioned.keys():
            if name not in named and mentioned[name] < 2:
                continue
            for target in concepts[name][:8]:
                if name in named:
                    offer(i, target, .95, "标题含概念「" + name[:24] + "」")
                else:
                    offer(i, target, min(.79, .6 + .03 * mentioned[name]), "正文多次提及「" + name[:24] + "」")

    # Count both ends together, even for asymmetric note → concept matches.
    degree = Counter()
    for weight, a, b, reason in sorted(candidates.values(), reverse=True):
        if degree[a] < 3 and degree[b] < 3:
            degree.update([a, b])
            edges.append(dict(type="related", source=a, target=b, weight=round(weight, 2), reason=reason))


def _plain(value):
    return re.sub(r"([\\\x60\[\]<>*$])", r"\\\1", " ".join(value.split()))


def _index(tree, sources, views, doc):
    lines = ["# " + _INDEX, "", "## 笔记", ""]
    notes = sorted((i for i in tree.paths if i != doc), key=lambda i: normalize_key(tree.paths[i]))
    for i in notes:
        row = tree.rows[i]
        # A new root index can make a previously unique short name ambiguous.
        token = row["title"]
        if len(tree.names[row["name_key"]]) > 1 or row["name_key"] == _INDEX:
            token = tree.path(i)
        labels = " ".join("#" + _plain(label) for label in json.loads(row["tags_json"]))
        lines.append(f"- [[{token}]]" + (f" · {labels}" if labels else ""))
    lines.extend(["", "## 原始资料", ""])
    kinds = {"text": "文本", "markdown": "Markdown", "article": "文章", "video": "视频", "pdf": "PDF"}
    ordered = sorted(sources, key=lambda s: normalize_key(sources[s]["title"]))
    for sid in ordered:
        src = sources[sid]
        lines.append(f"- {kinds.get(src['kind'], src['kind'])} · [{_plain(src['title'])}](#/learn?source={quote(sid)})")
    lines.extend(["", "## 核心概念"])
    grouped = defaultdict(list)
    for v in views:
        grouped[v["source_id"]].append(v)
    for sid in ordered:
        if sid not in grouped:
            continue
        lines.extend(["", "### " + _plain(sources[sid]["title"]), ""])
        for v in grouped[sid]:
            lines.append(f"- [{_plain(v['concept_key'])}](#/learn?source={quote(sid)}&node={quote(v['node_id'])})")
    return "\n".join(lines) + "\n", len(notes)


class IndexRequest(BaseModel, extra="forbid"):
    mode: Literal["preview", "copy", "replace"] | None = None
    base_rev: int | None = Field(None, ge=1, strict=True)


def _root_index(tree):
    return next((r for r in tree.rows.values() if r["parent_id"] is None and r["name_key"] == _INDEX), None)


def _projection(conn, uid, tree, doc):
    sources, views, _ = _sources(conn, uid, True)
    body, count = _index(tree, sources, views, doc)
    return body, count, len(sources), len(views)


@router.post("/v3/graph/index-note")
def index_note(response: Response, payload: IndexRequest = IndexRequest(), ctx=Depends(db.session_ctx)):
    conn, user = ctx
    uid = user["id"]
    mode = payload.mode
    if mode == "preview":
        with db.tx(conn, uid):
            tree = documents.tree(conn, uid)
            old = _root_index(tree)
            doc = old["id"] if old else db.new_id("doc_")
            body, count, n_sources, n_concepts = _projection(conn, uid, tree, doc)
        return dict(mode="preview", doc_id=doc, title=_INDEX, created=old is None, linked_notes=count,
                    sources=n_sources, concepts=n_concepts, markdown=body, base_rev=old["rev"] if old else 0)
    if mode == "copy":
        with db.tx(conn, uid):
            tree = documents.tree(conn, uid)
            taken = {r["name_key"] for r in tree.rows.values() if r["parent_id"] is None}
            title, n = _INDEX, 1
            while normalize_key(title) in taken:
                n += 1
                title = f"{_INDEX} {n}"
            doc = db.new_id("doc_")
            body, count, n_sources, n_concepts = _projection(conn, uid, tree, doc)
            conn.execute("INSERT INTO documents(markdown,links_json,updated_at,user_id,id,kind,title,name_key)"
                         " VALUES(?,?,?,?,?,'note',?,?)",
                         (body, links.project(body), db.fmt(db.now()), uid, doc, title, normalize_key(title)))
            delta = usage.size(body) + links.rewrite(conn, uid, tree, documents.tree(conn, uid), doc)
            usage.adjust(conn, uid, delta)
            response.status_code = 201
        return dict(mode="copy", doc_id=doc, title=title, created=True, linked_notes=count,
                    sources=n_sources, concepts=n_concepts, markdown=body, base_rev=1)
    if mode == "replace":
        with db.tx(conn, uid):
            tree = documents.tree(conn, uid)
            old = _root_index(tree)
            if old is None or old["kind"] != "note" or payload.base_rev != old["rev"]:
                return JSONResponse({"detail": "revision_conflict", "rev": old["rev"] if old else 0}, status_code=409)
            doc = old["id"]
            body, count, n_sources, n_concepts = _projection(conn, uid, tree, doc)
            delta = usage.size(body) - usage.size(links.body(conn, uid, doc))
            conn.execute("UPDATE documents SET markdown=?,links_json=?,updated_at=?,rev=rev+1 WHERE user_id=? AND id=?",
                         (body, links.project(body), db.fmt(db.now()), uid, doc))
            usage.adjust(conn, uid, delta)
        return dict(mode="replace", doc_id=doc, title=_INDEX, created=False, linked_notes=count,
                    sources=n_sources, concepts=n_concepts, markdown=body, base_rev=old["rev"] + 1)
    with db.tx(conn, uid):
        tree = documents.tree(conn, uid)
        old = _root_index(tree)
        if old and old["kind"] != "note":
            return documents.conflict(old, "duplicate_name")
        doc = old["id"] if old else db.new_id("doc_")
        sources, views, _ = _sources(conn, uid, True)
        body, count = _index(tree, sources, views, doc)
        # As in documents.save, replace the body and its entire projection atomically.
        # Only creation can change how other notes resolve a name and require links.rewrite.
        values = (body, links.project(body), db.fmt(db.now()), uid, doc)
        delta = usage.size(body)
        if old:
            delta -= usage.size(links.body(conn, uid, doc))
            conn.execute("UPDATE documents SET markdown=?,links_json=?,updated_at=?,rev=rev+1 WHERE user_id=? AND id=?",
                         values)
        else:
            conn.execute("INSERT INTO documents(markdown,links_json,updated_at,user_id,id,kind,title,name_key)"
                         " VALUES(?,?,?,?,?,'note',?,?)", (*values, _INDEX, _INDEX))
            delta += links.rewrite(conn, uid, tree, documents.tree(conn, uid), doc)
            response.status_code = 201
        usage.adjust(conn, uid, delta)
    return dict(doc_id=doc, title=_INDEX, created=not old, linked_notes=count, sources=len(sources), concepts=len(views))
