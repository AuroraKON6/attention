"""Isolated PG schemas, SQLite files and real JWT Uvicorn processes for Wave 1."""

from concurrent.futures import ThreadPoolExecutor
from contextlib import closing, contextmanager
from datetime import timedelta
import hashlib
import io
import json
import os
from pathlib import Path
import secrets
import subprocess
import sys
import tempfile
import time
from urllib.parse import urlsplit

import httpx
import psycopg

from e2e_support import ADAPTER_ENV, ROOT, free_port
from verify_saas_auth import issue

sys.path.insert(0, str(ROOT))
from lumina import db, schema_upgrade, usage
from scripts import migrate_sqlite_to_pg as migration

LOG = Path(os.getenv("LUMINA_PROOF_LOGS", ROOT / ".orch/runs/run-lumina-v3-w1/logs"))
LEGACY = (ROOT / "tests/legacy.sql").read_text()
STAMP = "2026-02-03T04:05:06.000000Z"
TABLES = migration.TABLES


def pg_schema():
    base = os.environ["LUMINA_E2E_PG_URL"]
    assert urlsplit(base).hostname == "127.0.0.1" and not urlsplit(base).query
    name = "w1_" + secrets.token_hex(8)
    with closing(db.connect(base)) as conn:
        conn.execute(f"CREATE SCHEMA {name}")
    return base + "?options=-csearch_path%3D" + name


def seed(conn):
    for statement in LEGACY.split(";")[:-1]:
        conn.execute(statement)
    atom = dict(ordinal=0, concept_key="极限", body="共享原文 sharedatom", requires=["未解先修"],
                start_sec=0, end_sec=30)
    conn.execute("INSERT INTO sources (id,kind,title,url,url_hash,origin,atoms_json)"
                 " VALUES ('s','course','中文课','https://www.bilibili.com/video/BV123?p=2','cache','provided',?)",
                 (json.dumps([atom], ensure_ascii=False),))
    for who in ("A", "B"):
        conn.execute("INSERT INTO users (id,plan,quota_month,voice_limit_sec,voice_used_sec,avatar_json)"
                     " VALUES (?,'free',?,600,9,'{}')", (who, db.now().strftime("%Y-%m")))
        l1 = json.dumps([dict(id="l1", quote="原", text=who + " 旁注")], ensure_ascii=False)
        conn.execute("INSERT INTO nodes (id,user_id,source_id,ordinal,concept_key,body,annotations_json,"
                     "start_sec,end_sec,next_review_at) VALUES (?,?,'s',0,'极限',?,?,0,30,?)",
                     ("n" + who, who, "手改 " + who + " 📝", l1, STAMP))
        conn.execute("INSERT INTO review_logs (id,user_id,node_id,mode,rating,reviewed_at)"
                     " VALUES (?,?,?,'note',3,?)", ("log" + who, who, "n" + who, STAMP))
        conn.execute("INSERT INTO edges (user_id,to_id,prereq_key) VALUES (?,?,'未解先修')", (who, "n" + who))


def readback(conn, schema=migration.COLUMNS):
    collation = "C" if isinstance(conn, db.Postgres) else "BINARY"
    result = {}
    for table, columns in schema.items():
        rows = conn.execute(migration.select(table, collation, schema))
        result[table] = migration.digest(table, (tuple(r[k] for k in columns) for r in rows), schema=schema)
    return result


def upgrade(path, label):
    with closing(db.connect(path)) as conn:
        seed(conn)
        before = readback(conn, migration.LEGACY)
        assert len(before) == 5 and sum(len(v["columns"]) for v in before.values()) == 37
        for step in (1, 2):
            assert db.init_db(conn) == 8
            actual = {t: schema_upgrade.columns(conn, t) for t in TABLES}
            assert actual == schema_upgrade.EXPECTED and sum(map(len, actual.values())) == 84
            fks = schema_upgrade.foreign_keys(conn)
            assert fks == schema_upgrade.FOREIGN_KEYS and len(fks) == 11
            assert before == readback(conn, migration.LEGACY)
            for user in conn.execute("SELECT * FROM users"):
                assert (user["storage_bytes"], user["voice_used_sec"]) == (len("手改 A 📝原A 旁注".encode()), 9)
                assert (user["settings_json"], user["settings_rev"], user["ai_day"], user["ai_used"],
                        user["plan_until"]) == ("{}", 0, "", 0, None)
            for n in conn.execute("SELECT * FROM nodes"):
                assert (n["reader_json"], n["reader_rev"], n["review_enabled"]) == ("{}", 0, 1)
            state = readback(conn)
            if isinstance(conn, db.Postgres):
                version = [tuple(row.values()) for row in conn.execute(
                    "SELECT id,xmin::text FROM users UNION ALL SELECT relname,xmin::text FROM pg_class"
                    " WHERE relnamespace=current_schema()::regnamespace ORDER BY 1")]
            else:
                version = conn.total_changes, conn.execute("PRAGMA schema_version").fetchone()[0]
            if step == 1:
                original, revision = state, version
            else:
                assert original == state and revision == version
        print(label, "5/37 -> 8/84/11 twice, second changes=0, old SHA-256/defaults/bytes preserved")
        return state


def mismatch(path, label):
    with closing(db.connect(path)) as conn:
        seed(conn)
        conn.execute("ALTER TABLE nodes ADD COLUMN reader_json INTEGER")
        before = readback(conn, migration.LEGACY)
        try:
            db.init_db(conn)
        except ValueError as exc:
            assert "nodes: incompatible columns" in str(exc)
        else:
            raise AssertionError("schema drift accepted")
        assert len(schema_upgrade.columns(conn, "users")) == 6
        assert len(schema_upgrade.columns(conn, "sources")) == 8
        assert not schema_upgrade.columns(conn, "documents")
        assert before == readback(conn, migration.LEGACY)
        print(label, "incompatible node column rejected, all earlier ALTERs rolled back")


def pg_drift(path):
    """An empty violating table cannot hide drift behind a successful row digest."""
    with closing(db.connect(path)) as src, migration.prepared(src) as ready:
        dump = io.StringIO()
        manifest = migration.snapshot(ready, dump)
        with closing(db.connect(pg_schema())) as ref:
            db.init_db(ref)
            checks = ref.execute("SELECT conrelid::regclass::text AS tbl, conname FROM pg_constraint"
                                 " WHERE connamespace=current_schema()::regnamespace AND contype='c'").fetchall()
        assert len(checks) == 8
        cases = [(r["tbl"], f"ALTER TABLE {r['tbl']} DROP CONSTRAINT {r['conname']}") for r in checks]
        cases += [
            ("weaker check", "ALTER TABLE study_days DROP CONSTRAINT study_days_check,"
             " ADD CHECK (focus_sec>=0 OR checked_at IS NULL OR mode<>'free')"),
            ("unvalidated check", "ALTER TABLE nodes DROP CONSTRAINT nodes_review_enabled_check,"
             " ADD CHECK (review_enabled IN (0,1)) NOT VALID"),
            ("foreign key", "ALTER TABLE annotations DROP CONSTRAINT annotations_user_id_fkey,"
             " ADD FOREIGN KEY(user_id) REFERENCES sources(id)"),
            ("composite FK", "ALTER TABLE study_days DROP CONSTRAINT study_days_user_id_quiz_node_id_fkey,"
             " ADD FOREIGN KEY(user_id,quiz_node_id) REFERENCES documents(user_id,id)"),
            ("missing unique", "DROP INDEX documents_name"),
            ("wrong expression", "DROP INDEX documents_name; CREATE UNIQUE INDEX documents_name"
             " ON documents(user_id,COALESCE(parent_id,' '),name_key)"),
            ("missing key", "ALTER TABLE annotations DROP CONSTRAINT annotations_user_id_client_id_key"),
            ("extra table", "CREATE TABLE unwanted (id text)"),
            ("missing table", "DROP TABLE annotations"),
            ("extra column", "ALTER TABLE study_days ADD COLUMN unwanted text"),
        ]
        for label, drift in cases:
            with closing(db.connect(pg_schema())) as pg:
                db.init_db(pg)
                pg.execute(drift)
                first = next(iter(ready.execute(migration.select("users"))))
                pg.execute(migration.insert("users", ", ".join(map(migration.literal, first))))
                # Verify catalog identity as well as data, including any index recreated by IF NOT EXISTS.
                def snapshot():
                    return (pg.execute("SELECT oid, xmin::text FROM pg_class"
                                       " WHERE relnamespace=current_schema()::regnamespace ORDER BY oid").fetchall(),
                            pg.execute("SELECT oid, xmin::text FROM pg_constraint"
                                       " WHERE connamespace=current_schema()::regnamespace ORDER BY oid").fetchall(),
                            [pg.execute(f"SELECT * FROM {table}").fetchall() for table in TABLES
                             if schema_upgrade.columns(pg, table)])

                before = snapshot()
                if label in {*TABLES, "weaker check", "unvalidated check"}:
                    try:
                        db.init_db(pg)
                    except ValueError as exc:
                        assert "CHECK" in str(exc)
                    else:
                        raise AssertionError(f"upgrade accepted {drift}")
                    assert snapshot() == before
                try:
                    migration.migrate(ready, pg, manifest)
                except (ValueError, psycopg.errors.RaiseException) as exc:
                    assert "incompatible" in str(exc)
                else:
                    raise AssertionError(f"direct migration accepted {drift}")
                assert snapshot() == before
                try:
                    pg.raw.execute(dump.getvalue())
                except psycopg.errors.RaiseException as exc:
                    assert "incompatible target schema" in str(exc)
                    pg.execute("ROLLBACK")
                else:
                    raise AssertionError(f"dump replay accepted {drift}")
                assert snapshot() == before
                print("PG drift rejected, unchanged", label)
        print(f"PASS PG 8 missing + 2 wrong CHECKs, {len(cases)} direct and replay target rejections each")


def migrate(path, label):
    dump = path.with_suffix(".sql")
    command = [sys.executable, "scripts/migrate_sqlite_to_pg.py", str(path)]
    dry = json.loads(subprocess.check_output([*command, "--dry-run"]))
    manifest = json.loads(subprocess.check_output([*command, "--dump-sql", str(dump)]))
    target = pg_schema()
    direct = json.loads(subprocess.check_output([*command, "--pg-url", target]))
    assert dry == manifest == direct == json.loads(Path(str(dump) + ".manifest.json").read_text())
    for url in (pg_schema(), target):
        with closing(db.connect(url)) as conn:
            if url != target:
                for _ in range(2):
                    conn.raw.execute(dump.read_text())
            assert readback(conn) == dry
            assert schema_upgrade.foreign_keys(conn) == schema_upgrade.FOREIGN_KEYS
    with closing(db.connect(target)) as conn:
        conn.execute("UPDATE nodes SET body='divergent' WHERE id='nA'")
        conn.execute("DELETE FROM review_logs")
        expected = readback(conn)
        with closing(db.connect(path)) as src, migration.prepared(src) as ready:
            try:
                migration.migrate(ready, conn, dry)
            except ValueError as exc:
                assert "checksum mismatch" in str(exc)
            else:
                raise AssertionError("divergent PG accepted")
        assert readback(conn) == expected
        try:
            conn.raw.execute(dump.read_text())
        except psycopg.errors.RaiseException as exc:
            assert "checksum mismatch" in str(exc)
            conn.execute("ROLLBACK")
        else:
            raise AssertionError("divergent replay committed")
        assert readback(conn) == expected
    with closing(db.connect(pg_schema())) as conn:
        for sql in db.DDL:
            conn.execute(sql)
        conn.execute("ALTER TABLE users ALTER COLUMN storage_bytes TYPE INTEGER")
        try:
            conn.raw.execute(dump.read_text())
        except psycopg.errors.RaiseException as exc:
            assert "incompatible target schema" in str(exc)
            conn.execute("ROLLBACK")
        else:
            raise AssertionError("wrong type in empty target accepted")
        assert all(t["rows"] == 0 for t in readback(conn).values())
    print(label, "dry-run == dump replay x2 == direct, both mismatches rolled back, manifest sha256",
          hashlib.sha256(json.dumps(dry, sort_keys=True).encode()).hexdigest(), {k: v["rows"] for k, v in dry.items()})
    return dry


@contextmanager
def live(path, backend):
    port, secret = free_port(), secrets.token_urlsafe(32)
    env = {k: v for k, v in os.environ.items() if k not in ADAPTER_ENV and k != "LUMINA_E2E_PG_URL"}
    env.update(LUMINA_DATABASE_URL=str(path), LUMINA_JWT_SECRET=secret)
    command = [sys.executable, "-m", "uvicorn", "lumina.app:app", "--host", "127.0.0.1", "--port", str(port)]
    folder = LOG / backend
    folder.mkdir(parents=True, exist_ok=True)
    logfile = folder / "wave1-uvicorn.log"
    with logfile.open("w") as out, httpx.Client(base_url=f"http://127.0.0.1:{port}", trust_env=False) as client:
        server = subprocess.Popen(command, cwd=ROOT, env=env, stdout=out, stderr=subprocess.STDOUT)
        try:
            for _ in range(120):
                if server.poll() is not None:
                    raise RuntimeError(logfile.read_text()[-1200:])
                try:
                    health = client.get("/health").raise_for_status().json()
                    break
                except httpx.TransportError:
                    time.sleep(.1)
            else:
                raise TimeoutError("uvicorn")
            assert health["db_backend"] == backend and health["schema_tables"] == 8 and health["auth_mode"] == "jwt"
            print(backend, server.pid, *command, health)
            yield client, secret
        finally:
            server.terminate()
            server.wait(timeout=10)
    assert "Traceback" not in logfile.read_text()


def exercise(client, secret):
    def request(method, path, code=200, data=None, who="A"):
        headers = {"Authorization": "Bearer " + issue(secret, who), "X-User-Id": "B" if who == "A" else "A"}
        response = client.request(method, path, headers=headers, json=data)
        print(who, method, path, "expected", code, "actual", response.status_code)
        assert response.status_code == code, response.text
        assert response.headers["cache-control"] == "private, no-store"
        if response.headers.get("content-type", "").startswith("text/markdown"):
            assert "utf-8" in response.headers["content-type"] and "filename*" in response.headers["content-disposition"]
            return response.content.decode()
        return response.json() if response.content else None

    docs = "/v3/documents"

    def create(title, parent=None, kind="note", markdown=""):
        return request("POST", docs, 201, dict(title=title, parent_id=parent, kind=kind, markdown=markdown))

    def get(path):
        return request("GET", path)

    assert client.get(docs, headers={"X-User-Id": "A"}).status_code == 401
    assert get("/me")["user_id"] == "A"
    assert get("/v3/sources")["items"][0]["kind"] == "video"
    shared = get("/v3/sources/s")
    assert shared["part"] == 2 and shared["provider"] == "bilibili" and shared["has_timeline"]
    assert not set(shared).intersection(("owner_id", "blob_key", "atoms_json"))
    private = request("POST", "/sources", 201, {"kind": "markdown", "text": "privateatom"})
    request("GET", "/v3/sources/" + private["source_id"], 404, who="B")
    rated = request("POST", "/reviews/nA/rate", data={"rating": 3})["node"]
    assert db.parse(rated["next_review_at"]) - db.parse(rated["last_review_at"]) == timedelta(days=2)
    graph, plan = get("/graph"), get("/sources/s/plan")
    assert plan["playback_mode"] == "full" and graph["edges"][0]["prereq_key"] == "未解先修"
    root = create("学科", kind="folder")["id"]
    sub = create("高数", root, "folder")["id"]
    target = create("极限", sub)["id"]
    target_url = docs + "/" + target
    assert [r["id"] for r in get(target_url)["breadcrumbs"]] == [root, sub]
    raw = "---\nextra: keep\ntags: [微积分, Math, math]\n---\n\n# 标题\n📝 公式 $[[极限]]$\n```py\n[[极限]]\n```\n\n"
    raw += "私有词 emeraldneedle [[极限|别名]] 见 [[学科/高数/极限]]\n"
    payload = dict(filename="复习.md", text=raw)
    imported = request("POST", docs + "/import", 201, payload)
    assert imported["tags"] == ["微积分", "Math"]
    src = docs + "/" + imported["id"]
    request("POST", docs + "/import", 409, payload)
    assert get(src + "/markdown") == raw
    assert [l["target_id"] for l in get(src + "/links")["items"]] == [target, target]
    assert len(get(target_url + "/backlinks")["items"]) == 2
    create("极限")
    assert get(src)["rev"] == 2 and "[[学科/高数/极限|别名]]" in get(src)["markdown"]
    request("PATCH", target_url, data={"base_rev": 1, "title": "函数极限"})
    request("PATCH", docs + "/" + sub, data={"base_rev": 1, "parent_id": None})
    note = get(src)
    assert note["rev"] == 4 and "[[高数/函数极限|别名]] 见 [[高数/函数极限]]" in note["markdown"]
    assert note["markdown"].startswith(raw.split("私有词")[0])
    assert get(target_url + "/backlinks")["items"][0]["offset"] == len(raw[:raw.index("[[极限|")].encode("utf-16-le")) // 2
    exported = get(src + "/markdown")
    copied = request("POST", docs + "/import", 201, dict(filename="副本.md", text=exported))
    assert copied["markdown"] == exported == note["markdown"]
    assert len(get("/v3/tags")["items"]) == 2
    assert len(get(docs + "?tag=Math")["items"]) == 2
    assert get(docs + "/suggest?q=函数")["items"][0]["id"] == target
    hits = get("/v3/search?q=emeraldneedle&scope=document")["hits"]
    assert len(hits) == 2
    assert {h["target"]["doc_id"] for h in hits} == {imported["id"], copied["id"]}
    assert all(h["target"]["offset"] == len(raw[:raw.index("emeraldneedle")].encode("utf-16-le")) // 2 for h in hits)
    for suffix in ("", "/links", "/backlinks", "/markdown"):
        request("GET", src + suffix, 404, who="B")
    request("GET", docs + "?parent_id=" + root, 404, who="B")
    request("POST", docs, 404, dict(parent_id=root, title="冒领", kind="note"), "B")
    request("PATCH", src, 404, dict(base_rev=4, markdown="hack"), "B")
    request("DELETE", src + "?base_rev=4", 404, who="B")
    request("POST", docs + "/import", 404, dict(payload, parent_id=root), "B")
    assert request("GET", docs + "/suggest?q=函数", who="B")["items"] == []
    b = request("POST", docs, 201, dict(kind="note", title="伪造", markdown="[[高数/函数极限]]"), "B")
    b_url = docs + "/" + b["id"]
    assert request("GET", b_url + "/links", who="B")["items"][0]["status"] == "unresolved"
    request("PATCH", b_url, 404, dict(base_rev=1, parent_id=root), "B")
    assert request("GET", "/v3/search?q=emeraldneedle", who="B") == {"hits": []}
    assert request("GET", "/v3/tags", who="B")["items"] == []
    request("POST", docs, 422, dict(kind="note", title="拒绝", user_id="B"))
    request("DELETE", docs + "/" + sub + "?base_rev=2", 409)
    request("PATCH", src, 409, dict(base_rev=1, markdown="stale"))
    assert get(src)["markdown"] == note["markdown"]

    def race(text):
        return client.patch(src, headers={"Authorization": "Bearer " + issue(secret, "A")},
                            json={"base_rev": 4, "markdown": text})

    with ThreadPoolExecutor(2) as pool:
        good, stale = sorted(pool.map(race, ("左", "右")), key=lambda r: r.status_code)
    assert (good.status_code, stale.status_code) == (200, 409)
    assert stale.json()["rev"] == good.json()["rev"] == 5 and good.json() == get(src)
    print("CAS two clients at rev 4 ->", good.status_code, stale.status_code, "current rev=5")
    request("DELETE", src + "?base_rev=5", 204)
    request("GET", src, 404)
    after = get("/graph")
    for item in (graph, after):
        for node in item["nodes"]:
            node.pop("retrievability")
    assert graph == after and plan == get("/sources/s/plan")
    assert get("/nodes/nA")["next_review_at"] == rated["next_review_at"]


def main():
    if not __debug__:
        raise RuntimeError("assertions required")
    with tempfile.TemporaryDirectory(prefix="wave1-") as folder:
        old = Path(folder) / "legacy.sqlite3"
        with closing(db.connect(old)) as conn:
            seed(conn)
        pg_drift(old)
        initial = migrate(old, "legacy")
        sqlite = Path(folder) / "full.sqlite3"
        pg = pg_schema()
        for label, path, bad in [("sqlite", sqlite, ":memory:"), ("postgres", pg, pg_schema())]:
            mismatch(bad, label)
            assert upgrade(path, label) == initial
            with live(path, label) as (client, secret):
                exercise(client, secret)
            with closing(db.connect(path)) as conn:
                for r in conn.execute("SELECT id,storage_bytes FROM users"):
                    assert usage.recount(conn, r["id"]) == r["storage_bytes"]
        with closing(db.connect(sqlite)) as conn:
            conn.execute("INSERT INTO annotations (id,user_id,node_id,anchor_json,client_id,created_at)"
                         " VALUES ('ann','A','nA','{}','clip',?)", (STAMP,))
            for day in ("2026-03-02", "2026-03-01"):
                conn.execute("INSERT INTO study_days (user_id,local_day,tz,mode) VALUES ('A',?,'UTC','gentle')", (day,))
        assert all(t["rows"] for t in migrate(sqlite, "full").values())
    print("PASS Wave 1 dual-database upgrades, migration, real HTTP, isolation, CAS and old anchors")


if __name__ == "__main__":
    main()
