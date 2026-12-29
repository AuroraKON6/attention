"""Wave 1 regressions. W1_POSTGRES=1 needs --extra pg and Docker. W1_WEB=1 needs the production build."""

from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
import hashlib
import json
import os
from pathlib import Path
import runpy
import subprocess
import time

import pytest
from fastapi.testclient import TestClient

from conftest import A, B, import_course, private_note
from lumina import db, library, links, schema_upgrade, tokens
from lumina.app import create_app
from scripts import bench_v3_w1_stress as bench, migrate_sqlite_to_pg as migration
from test_v3_documents import DOCS, create, listing, patch, url


def test_mixed_writers(client):
    bench.mixed(client, A, rounds=3)
    bench.reconcile(Path(os.environ["LUMINA_DB"]))


def test_delete_empty_folder_racing_first_child(client):
    def insert(parent):
        return client.post(DOCS, headers=A, json=dict(kind="note", title="首篇", parent_id=parent, markdown="🚀"))

    with ThreadPoolExecutor(2) as pool:
        for i in range(10):
            root = create(client, str(i), kind="folder")
            child = pool.submit(insert, root["id"])
            deleted = pool.submit(client.delete, url(root) + "?base_rev=1", headers=A)
            outcome = child.result().status_code, deleted.result().status_code
            assert outcome in ((201, 409), (404, 204))
            if outcome[0] == 201:
                assert listing(client, parent_id=root["id"])[0]["id"] == child.result().json()["id"]
            else:
                assert client.get(url(root), headers=A).status_code == 404
    bench.reconcile(Path(os.environ["LUMINA_DB"]))


HEADERS = [
    ("", []),
    ("---\ntags: [数学, ＫＶ, kv]\nunknown: {version: 3}\n---\n", ["数学", "ＫＶ"]),
    ("\ufeff--- \r\ntags:\r\n  - 中文\r\n  - 'A B'\r\n---\r\n", ["中文", "A B"]),
    ('---\ntags: ["🧩", "A,B", 42, null]\n---\n', ["🧩", "A,B"]),
    ("---\nunknown: |\n  tags: [nested]\n  第二行\n---\n", []),
    ("---\ntags: !!python/object/apply:os.system [false]\n---\n", []),
    ("---\ntags: [*ref, &alias]\n---\n", []),
    ("---\ntags: []\nextra: 'O''Brien'\n---\n", []),
    ("---\ntags: scalar\ncreated: 2001-03-02\n---\n", []),
    ("---\ntags: [未闭合]\n...\n", []),
    ("""---\ntags: [数学, 'alpha,beta', "A,B", 'O''Brien']\n---\n""", ["数学", "alpha,beta", "A,B", "O'Brien"]),
]
IGNORED = [
    r"\[[略]] ![[略|图]]",
    "\x60[[略]]\x60 和 \x60\x60a\x60[[略]]\x60\x60",
    "$x+[[略]]$ 和 $$\n[[略]]\n$$",
    "\x60\x60\x60python\nprint('[[略]]')\n\x60\x60\x60\x60",
    "   ~~~~md\r\n~~~\r\n[[略]]\r\n~~~~",
    "~~~\n[[略]]\n~~~\n![[图片]]",
]


def project_under_budget(text):
    start = time.perf_counter()
    library.frontmatter(text)
    projection = links.project(text)
    ms = (time.perf_counter() - start) * 1000
    assert ms < 50, ms
    return json.loads(projection), ms


@pytest.mark.parametrize(("front", "tags"), HEADERS)
@pytest.mark.parametrize("ignored", IGNORED)
def test_lossless_markdown(client, front, tags, ignored):
    prefix = front + "\n# 标题\n\n## 子节\n\n" + ignored + "\n\n🍁 "
    text = prefix + "[[目录/标题|名]]\n\n"
    expected = dict(token="目录/标题", alias="名", offset=len(prefix.encode("utf-16-le")) // 2)
    projected, _ = project_under_budget(text)
    assert projected == [expected]
    doc = client.post(DOCS + "/import", headers=A, json=dict(filename="笔记 🗒.Md", text=text)).raise_for_status().json()
    assert doc["markdown"] == text and doc["tags"] == tags
    assert client.get(url(doc) + "/markdown", headers=A).content == text.encode()
    assert listing(client, url(doc) + "/links") == [dict(expected, target_id=None, status="unresolved", path=None)]


@pytest.mark.parametrize(("name", "code"), [
    ("a" * 255, 201), ("a" * 256, 422), ("文" * 85, 201), ("文" * 85 + "a", 422),
    ("🪷" * 63 + "汉", 201), ("🪷" * 64, 422), ("Ａ" * 255, 201),
    ("a/文", 422), ("a／b", 422), ("a\\b", 422), ("", 422), (" \t ", 422),
    (".", 422), ("..", 422), ("a|b", 422), ("#", 422), ("^", 422),
    ("a[b", 422), ("x]", 422), ("a\x7fb", 422), ("a\0b", 422), ('a:*?"<>', 201),
])
def test_filename_boundaries(client, name, code):
    payload = dict(filename=name + ".md", text="Emoji 😀\n")
    response = client.post(DOCS + "/import", headers=A, json=payload)
    assert response.status_code == code
    if code == 201:
        exported = client.get(url(response.json()) + "/markdown", headers=A)
        assert exported.content == payload["text"].encode()
        if ":" in name:
            assert exported.headers["content-disposition"].endswith("a______.md")


@pytest.mark.parametrize("prefix", [
    "    [[甲]]\n\n", "\t[[甲]]\n\n",
    "> ~~~py\n> [[甲]]\n> ~~~\n", "~~~\n~~~\x60\n[[甲]]\n~~~\n",
    "\x60\x60\x60\n\x60\x60\x60~\n[[甲]]\n\x60\x60\x60\n",
    "[[甲\r乙]]\n", "价格 $5 和 $10。\n", r"\[[甲]] \\",
])
def test_only_visible_tokens_rewritten(client, prefix):
    target = create(client, "甲")
    ref = create(client, "乙", markdown=prefix + "[[甲|A]]")
    patch(client, target, title="新名")
    assert client.get(url(ref), headers=A).json()["markdown"] == prefix + "[[新名|A]]"
    assert [hit["offset"] for hit in listing(client, url(ref) + "/links")] == [len(prefix)]


@pytest.mark.parametrize("suffix", ["$10", "$x$"])
def test_currency_does_not_hide_link(client, suffix):
    doc = create(client, "价格", markdown="$5 和 [[价格表]] " + suffix)
    assert [hit["token"] for hit in listing(client, url(doc) + "/links")] == ["价格表"]


def test_incomplete_images_linear_scan():
    incomplete = "![[x" * 3000
    projected, ms = project_under_budget(incomplete)
    assert projected == []
    projected, _ = project_under_budget(incomplete + " [[正文]]")
    assert projected == [dict(token="正文", alias=None, offset=12001)]
    print("incomplete images 3000 ms", ms)


def large_text(target):
    pieces, projection, offset = [], [], 0
    for i in range(200):
        prefix = f"🧪 {i} 中英 STEM \x60[[旧]]\x60 " + "a" * 2470
        alias = f"别名🧩{i}"
        tail = f"[[{target}|{alias}]]\r\n"
        pieces.extend([prefix, tail])
        offset += len(prefix.encode("utf-16-le")) // 2
        projection.append(dict(token=target, alias=alias, offset=offset))
        offset += len(tail.encode("utf-16-le")) // 2
    return "".join(pieces), projection


def test_500_kib_rewrite(client):
    def all_pages(endpoint):
        result, cursor = [], None
        while True:
            params = {"limit": 73}
            if cursor:
                params["cursor"] = cursor
            page = client.get(endpoint, headers=A, params=params).raise_for_status().json()
            result.extend(page["items"])
            cursor = page["next_cursor"]
            if not cursor:
                return result

    target = create(client, "旧")
    original, before = large_text("旧")
    padding = "." * (512000 - len(original.encode()))
    original += padding
    assert len(original.encode()) == 512000
    projected, first = project_under_budget(original)
    assert projected == before
    doc = client.post(DOCS + "/import", headers=A, json=dict(filename="大稿.md", text=original)).raise_for_status().json()
    assert client.get(url(doc) + "/markdown", headers=A).content == original.encode()
    title = "新目标🎯"
    patch(client, target, title=title)
    expected, after = large_text(title)
    expected += padding
    projected, second = project_under_budget(expected)
    assert projected == after
    print("500 KiB before/after rewrite, frontmatter + wiki ms", first, second)
    assert client.get(url(doc) + "/markdown", headers=A).content == expected.encode()
    assert all_pages(url(doc) + "/links") == [
        dict(link, status="resolved", path=title, target_id=target["id"]) for link in after]
    incoming = all_pages(url(target) + "/backlinks")
    assert [(r["doc_id"], r["offset"]) for r in incoming] == [(doc["id"], link["offset"]) for link in after]
    with closing(db.connect()) as conn:
        row = conn.execute("SELECT * FROM documents WHERE id=?", (doc["id"],)).fetchone()
        assert row["rev"] == 2 and json.loads(row["links_json"]) == after
        assert conn.execute("SELECT storage_bytes FROM users WHERE id='A'").fetchone()[0] == len(expected.encode())


def test_tag_only_search_edit_and_delete(client):
    doc = create(client, "札记", tags=["谱聚类", "Quaternions"], markdown="🌎 正文")
    create(client, "隔离", tags=["谱聚类"], who=B)
    for q in ("谱聚类", "quaternion"):
        hits = client.get("/v3/search", params={"q": q}, headers=A).json()["hits"]
        assert [h["target"] for h in hits] == [dict(doc_id=doc["id"], offset=0)]
    updated = patch(client, doc, tags=["点积"])
    assert not client.get("/v3/search?q=谱聚类", headers=A).json()["hits"]
    assert client.get("/v3/search?q=点积", headers=A).json()["hits"]
    assert client.delete(url(updated) + "?base_rev=2", headers=A).status_code == 204
    assert not client.get("/v3/search?q=点积", headers=A).json()["hits"]


def test_source_detail_nonvideo_page_parameter(client):
    source = import_course(client, url="https://www.bilibili.com/read/cv123?p=article").raise_for_status().json()
    response = client.get("/v3/sources/" + source["source_id"], headers=A)
    assert response.status_code == 200 and response.json()["part"] is None


def test_jwt_matrix(tmp_path, monkeypatch):
    secret = "test-only-hs256-secret"
    monkeypatch.setenv("LUMINA_JWT_SECRET", secret)
    monkeypatch.setenv("LUMINA_DB", str(tmp_path / "secure.db"))

    def auth(uid, key=secret, **claims):
        token = tokens.sign_hs256(dict({"sub": uid, "exp": time.time() + 300}, **claims), key)
        return {"Authorization": "Bearer " + token, "X-User-Id": "A"}

    a, b = auth("A"), auth("B")
    with TestClient(create_app()) as client:
        assert client.get("/health").json()["auth_mode"] == "jwt"
        folder = create(client, "私密", kind="folder", who=a)["id"]
        note = create(client, "仅甲", folder, who=a, markdown="blackquartz", tags=["机密"])
        source = private_note(client, headers=a).raise_for_status().json()["source_id"]
        ref = create(client, "乙文", who=b, markdown="[[私密/仅甲]]")
        path = url(note)
        routes = [
            ("GET", path + suffix, None) for suffix in ("", "/markdown", "/links", "/backlinks")
        ] + [
            ("GET", DOCS + "?parent_id=" + folder, None),
            ("GET", "/v3/sources/" + source, None),
            ("POST", DOCS, dict(parent_id=folder, kind="note", title="占用")),
            ("POST", DOCS + "/import", dict(filename="入侵.md", text="x", parent_id=folder)),
            ("PATCH", path, dict(base_rev=1, title="越权")),
            ("PATCH", url(ref), dict(base_rev=1, parent_id=folder)),
            ("DELETE", path + "?base_rev=1", None),
        ]
        empty = [DOCS + "?tag=机密", DOCS + "/suggest?q=仅甲", "/v3/sources", "/v3/tags",
                 "/v3/search?q=blackquartz", "/v3/search?q=sigil", "/v3/search?q=机密"]
        legacy = "/export/markdown?source_id=" + source
        bad = [A, auth("A", "wrong"), auth("A", exp=0), auth("A", nbf=time.time() + 600),
               {"Authorization": "Bearer bad.jwt"}, [("Authorization", h["Authorization"]) for h in (a, b)]]
        for method, route, data in routes + [("GET", p, None) for p in [DOCS, *empty, legacy]]:
            for headers in bad:
                res = client.request(method, route, json=data, headers=headers)
                assert res.status_code == 401 and res.headers["www-authenticate"] == "Bearer"
            res = client.request(method, route, json=data, headers=b)
            assert res.headers["cache-control"] == "private, no-store"
            if route == legacy:
                assert res.content == client.get("/export/markdown", headers=b).content
            elif route in empty:
                assert res.status_code == 200 and (res.json().get("hits", res.json().get("items")) == [])
            elif route == DOCS and method == "GET":
                assert [row["id"] for row in res.json()["items"]] == [ref["id"]]
            else:
                assert res.status_code == 404
        assert listing(client, url(ref) + "/links", b)[0]["status"] == "unresolved"
        assert listing(client, path + "/backlinks", a) == []
        assert client.get(path, headers=a).json() == note
        assert "sigil" in client.get(legacy, headers=a).text or "极限" in client.get(legacy, headers=a).text


STAMP = "2026-01-01T00:00:00.000000Z"


def legacy(conn):
    for sql in Path(__file__).with_name("legacy.sql").read_text().split(";")[:-1]:
        conn.execute(sql)
    atoms = [dict(ordinal=i, concept_key="定理", body=f"第{i}课 λ 🧪", start_sec=i*10, end_sec=i*10+10)
             for i in range(3)]
    conn.execute("INSERT INTO sources VALUES ('s','course','混合课','https://example.org/lesson',"
                 "'shared',NULL,'provided',?)", (json.dumps(atoms, ensure_ascii=False),))
    for uid in ("A", "B"):
        conn.execute("INSERT INTO users VALUES (?,'free','2026-01',600,19,'{}')", (uid,))
        for i in range(3):
            node = "n" + uid + (str(i) if i else "")
            l1 = json.dumps([dict(quote="O'Reilly", text="📖 L1")], ensure_ascii=False)
            conn.execute("INSERT INTO nodes VALUES (?,?,'s',?,'定理',?,?,?,?,1.125,2.375,3,?,?)",
                         (node, uid, i, f"{uid} 手改{i} 🧪\r\nEnglish %s ?", i*10, i*10+10, l1, STAMP, STAMP))
            conn.execute("INSERT INTO edges VALUES (?,?,'未解先修')", (uid, node))
            conn.execute("INSERT INTO review_logs (id,user_id,node_id,mode,rating,reviewed_at)"
                         " VALUES (?,?,?,'voice',3,?)", ("log"+node, uid, node, STAMP))


def deep_tree(conn):
    for uid in ("A", "B"):
        parent = None
        for depth in range(8):
            doc = uid + str(9 - depth)  # sort children before parents in the manifest
            conn.execute("INSERT INTO documents(id,user_id,parent_id,kind,title,name_key,updated_at)"
                         " VALUES (?,?,?,'folder','资料','资料',?)", (doc, uid, parent, STAMP))
            parent = doc
        text = f"{uid} 学习笔记 🐋\r\n[[例题|exercise]]，$x^2$"
        for doc, title, body in [(uid+"0", "笔记", text), (uid+"1", "例题", "∑ n")]:
            conn.execute("INSERT INTO documents VALUES (?,?,?,'note',?,?,?,?,?,2,?,0)",
                         (doc, uid, parent, title, title, body, '["线性代数","STEM","📚"]', links.project(body), STAMP))
        conn.execute("INSERT INTO annotations(id,user_id,node_id,anchor_json,quote,comment_text,client_id,created_at)"
                     " VALUES (?,?,?,'{}','λ','批注✨','client',?)", (uid, uid, "n"+uid, STAMP))
        for day in ("2026-01-02", "2026-01-01"):
            conn.execute("INSERT INTO study_days(user_id,local_day,tz,mode) VALUES (?,?,'UTC','gentle')", (uid, day))
        conn.execute("UPDATE users SET storage_bytes=storage_bytes+? WHERE id=?",
                     (len((text+"∑ nλ批注✨").encode()), uid))


def digest(conn, schema=migration.COLUMNS):
    collation = "C" if isinstance(conn, db.Postgres) else "BINARY"
    result = {}
    for name, columns in schema.items():
        rows = conn.execute(migration.select(name, collation, schema))
        result[name] = migration.digest(name, (tuple(r[c] for c in columns) for r in rows), schema=schema)
    return result


def check_upgrade(path):
    def version():
        if isinstance(conn, db.Postgres):
            return list(conn.execute("SELECT id,xmin::text FROM users UNION ALL SELECT relname,xmin::text"
                                     " FROM pg_class WHERE relnamespace=current_schema()::regnamespace ORDER BY 1,2"))
        return conn.total_changes, conn.execute("PRAGMA schema_version").fetchone()[0]

    with closing(db.connect(path)) as conn:
        legacy(conn)
        original = digest(conn, migration.LEGACY)
        assert sum(len(t["columns"]) for t in original.values()) == 37
        for step in range(2):
            assert db.init_db(conn) == 8
            if step == 0:
                first = digest(conn), version()
            else:
                assert (digest(conn), version()) == first
            assert original == digest(conn, migration.LEGACY)
            columns = {t: schema_upgrade.columns(conn, t) for t in migration.TABLES}
            assert columns == schema_upgrade.EXPECTED and sum(map(len, columns.values())) == 84
            assert schema_upgrade.foreign_keys(conn) == schema_upgrade.FOREIGN_KEYS
            assert len(schema_upgrade.FOREIGN_KEYS) == 11
        for r in conn.execute("SELECT id,storage_bytes FROM users"):
            size = sum(len((f"{r['id']} 手改{i} 🧪\r\nEnglish %s ?"+"O'Reilly📖 L1").encode()) for i in range(3))
            assert r["storage_bytes"] == size
        deep_tree(conn)
        before = digest(conn), version()
        for _ in range(2):
            assert db.init_db(conn) == 8
            assert (digest(conn), version()) == before
        assert original == digest(conn, migration.LEGACY)
        assert all(t["rows"] for t in before[0].values())
        return original, first[0], before[0]


def schema_rollback(path):
    with closing(db.connect(path)) as conn:
        legacy(conn)
        conn.execute("ALTER TABLE nodes ADD COLUMN reader_json INTEGER")
        original = digest(conn, migration.LEGACY)
        with pytest.raises(ValueError, match="nodes: incompatible columns"):
            db.init_db(conn)
        assert original == digest(conn, migration.LEGACY)
        assert len(schema_upgrade.columns(conn, "users")) == 6
        assert len(schema_upgrade.columns(conn, "sources")) == 8
        assert not schema_upgrade.columns(conn, "documents")


def checksum(manifest):
    return hashlib.sha256(json.dumps(manifest, sort_keys=True).encode()).hexdigest()


def test_sqlite_upgrade_and_deep_tree(tmp_path):
    schema_rollback(":memory:")
    path = tmp_path / "tree.db"
    original, upgraded, full = check_upgrade(path)
    with closing(db.connect(path)) as conn:
        assert migration.snapshot(conn) == full
    print("SQLite 5/37 -> 8/84/11 -> 8-level tree", *map(checksum, (original, upgraded, full)))


if os.getenv("W1_POSTGRES") == "1":
    def test_isolated_postgres15(tmp_path, monkeypatch):
        """Reuse Wave 1's local, ephemeral PG and two independent import paths."""
        monkeypatch.syspath_prepend(str(bench.ROOT / "scripts"))
        import verify_v3_w1 as live

        with runpy.run_path(str(bench.ROOT / "verify"))["postgres"]() as env:
            for key, value in env.items():
                monkeypatch.setenv(key, value)
            schema_rollback(live.pg_schema())
            path = tmp_path / "tree.db"
            states = check_upgrade(path)
            assert check_upgrade(live.pg_schema()) == states
            print("SQLite == PG", *map(checksum, states))
            old = tmp_path / "legacy.db"
            with closing(db.connect(old)) as conn:
                legacy(conn)
            assert live.migrate(old, "legacy") == states[1]
            assert live.migrate(path, "tree") == states[2]
            monkeypatch.setattr(live, "LOG", tmp_path)
            target = live.pg_schema()
            with live.live(target, "postgres") as (client, secret):
                bench.mixed(client, {"Authorization": "Bearer " + live.issue(secret, "stress")})
            with closing(db.connect(target)) as conn:
                row = conn.execute("SELECT storage_bytes, (SELECT sum(octet_length(markdown))"
                                   " FROM documents WHERE user_id=users.id) AS actual FROM users").fetchone()
                assert row["actual"] == row["storage_bytes"]
                print("PG mixed UTF-8 bytes", row)


if os.getenv("W1_WEB") == "1":
    def test_code_preview_in_production_chrome(tmp_path):
        with bench.live(tmp_path) as (client, secret, _, _):
            jwt = tokens.sign_hs256(dict(sub="web", exp=time.time()+120), secret)
            text = ("开始\n\n    [[缩进]]\n\n~~~~md\n~~~\n$$\nx\n$$\n~~~~\n\n"
                    "公式 $a+[[算式]]$ 和 [[真实]]\n\n$$\ny\n$$\n")
            note = create(client, "预览", who={"Authorization": "Bearer " + jwt}, markdown=text)
            command = """
                import assert from 'node:assert/strict'
                import { readFileSync } from 'node:fs'
                import { startBrowser } from './scripts/e2e_host.mjs'
                const [url, token] = JSON.parse(readFileSync(0, 'utf8'))
                const browser = await startBrowser()
                try {
                  const page = await browser.newPage({viewport: {width: 1440, height: 1100}})
                  const errors = []
                  page.on('pageerror', error => errors.push(error.message))
                  await page.addInitScript(jwt => localStorage.setItem('lumina_bearer_token', jwt), token)
                  await page.goto(url)
                  await page.waitForSelector('.cm-content [data-wiki]', {timeout: 8000})
                  await page.waitForLoadState('networkidle')
                  const tokens = await page.locator('.cm-content [data-wiki]').evaluateAll(
                    elements => elements.map(e => e.dataset.wiki))
                  const blocks = await page.locator('.cm-content .cm-math-block annotation').allTextContents()
                  console.log('Chrome', browser.version(), {tokens, blocks, errors})
                  assert.deepEqual({tokens, blocks, errors}, {tokens: ['真实'], blocks: ['y'], errors: []})
                } finally { await browser.close() }
            """
            route = str(client.base_url).rstrip("/") + "/#/learn?doc=" + note["id"]
            subprocess.run(["node", "--input-type=module", "-e", command], cwd=bench.ROOT / "web",
                           input=json.dumps([route, jwt]), text=True, timeout=60, check=True)
