"""Wave 1 loopback benchmark. Run from the repository root with uv run python scripts/bench_v3_w1_stress.py."""

from collections import Counter
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing, contextmanager
import json
from math import ceil
import os
from pathlib import Path
import re
import secrets
import sqlite3
import subprocess
import sys
import tempfile
from threading import Barrier
import time

import httpx

if __name__ == "__main__":
    sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from lumina.tokens import sign_hs256
from scripts.e2e_support import COURSE_INPUT, ROOT

DOCS = "/v3/documents"


def percentiles(samples):
    ordered = sorted(samples)
    return {f"p{p}": round(ordered[ceil(len(samples) * p / 100) - 1], 2) for p in (50, 95, 99)}


def sqlite_handles(pid, path):
    # Check while uvicorn is still running, after request dependencies have closed.
    proc = Path(f"/proc/{pid}/fd")
    if proc.exists():
        names = [str(fd.resolve()) for fd in proc.iterdir()]
    else:
        names = subprocess.check_output(["lsof", "-nP", "-p", str(pid), "-Fn"], text=True).splitlines()
    return sum(str(path.resolve()) in name for name in names)


@contextmanager
def live(folder):
    path, log = folder / "bench.sqlite3", folder / "server.log"
    env = {k: v for k, v in os.environ.items() if not k.startswith(("LUMINA_", "OPENAI_", "LIVEKIT_"))}
    secret = secrets.token_urlsafe(32)
    env.update(LUMINA_DB=str(path), LUMINA_JWT_SECRET=secret, PYTHONWARNINGS="default::ResourceWarning")
    cmd = [sys.executable, "-m", "uvicorn", "lumina.app:app", "--host", "127.0.0.1",
           "--port", "0", "--no-access-log", "--no-use-colors"]
    with log.open("w") as stream:
        server = subprocess.Popen(cmd, cwd=ROOT, env=env, stdout=stream, stderr=subprocess.STDOUT)
        try:
            for _ in range(200):
                match = re.search(r"running on (http://127\.0\.0\.1:\d+)", log.read_text())
                if match:
                    break
                if server.poll() is not None:
                    raise RuntimeError(log.read_text())
                time.sleep(.05)
            else:
                raise TimeoutError("uvicorn startup")
            with httpx.Client(base_url=match[1], timeout=30, trust_env=False) as client:
                health = client.get("/health").raise_for_status().json()
                assert (health["auth_mode"], health["db_backend"], health["schema_tables"]) == ("jwt", "sqlite", 8)
                print("uvicorn", server.pid, match[1], health, flush=True)
                yield client, secret, server.pid, path
        finally:
            server.terminate()
            server.wait(timeout=10)
            errors = re.findall(r".*(?:Traceback|database (?:table )?is locked|too many open files|"
                                r"ResourceWarning|ERROR:).*", log.read_text(), re.I)
            if errors:
                raise AssertionError(errors[:5])
    print("server log errors=0")


def mixed(client, headers, rounds=8, groups=8):
    """Each group has its own subtree and CAS pair. All groups share one writer and one backlink note."""
    def create(title, parent=None, kind="note", markdown=""):
        data = dict(kind=kind, title=title, parent_id=parent, markdown=markdown)
        return client.post(DOCS, headers=headers, json=data).raise_for_status().json()["id"]

    def title(i, rev):
        return f"目标{i}" + "🚀改" * (rev - 1)

    def body(rev):
        return "\n".join(f"🌈 [[目录{i}/{title(i, rev)}|别名{i}]]" for i in range(groups))

    def get(doc, suffix=""):
        return client.get(f"{DOCS}/{doc}{suffix}", headers=headers).raise_for_status().json()

    lanes = []
    for i in range(groups):
        root = create(f"目录{i}", kind="folder")
        sub = create("子目录", root, "folder")
        lanes.append((root, sub, create(title(i, 1), root), create("两端", sub)))
    ref = create("引用", markdown=body(1))
    samples, codes = [], Counter()
    concurrency = groups * 8
    barrier = Barrier(concurrency, timeout=30)

    def race(job):
        verb, url, data = job
        barrier.wait()
        start = time.perf_counter()
        response = client.request(verb, url, headers=headers, json=data)
        return response, (time.perf_counter() - start) * 1000

    started = time.perf_counter()
    with ThreadPoolExecutor(concurrency) as pool:
        for rev in range(1, rounds + 1):
            jobs = []
            for i, (root, sub, target, cas) in enumerate(lanes):
                duplicate = ("POST", DOCS, dict(kind="note", title=f"同名{rev}", parent_id=root))
                jobs.extend([
                    duplicate, duplicate,
                    ("PATCH", f"{DOCS}/{target}", dict(base_rev=rev, title=title(i, rev + 1))),
                    ("PATCH", f"{DOCS}/{root}", dict(base_rev=1, parent_id=sub)),
                    ("DELETE", f"{DOCS}/{sub}?base_rev=1", None),
                    ("POST", DOCS, dict(kind="note", parent_id=sub, title=f"写入{rev}", markdown="正文🧪")),
                    *[("PATCH", f"{DOCS}/{cas}", dict(base_rev=rev, markdown=f"{side}-{rev}"))
                      for side in ("左", "右端🚀")],
                ])
            responses = []
            for response, ms in pool.map(race, jobs):
                codes[response.status_code] += 1
                samples.append(ms)
                assert response.status_code in (200, 201, 409), response.text
                responses.append(response)
            for i, (_, _, target, cas) in enumerate(lanes):
                items = responses[8*i:8*i+8]
                assert sorted(r.status_code for r in items[:2]) == [201, 409]
                assert [r.status_code for r in items[2:6]] == [200, 409, 409, 201]
                assert {r.json()["detail"] for r in items if r.status_code == 409} == {
                    "duplicate_name", "folder_cycle", "folder_not_empty", "revision_conflict"}
                winner, stale = sorted(items[-2:], key=lambda r: r.status_code)
                assert (winner.status_code, stale.status_code) == (200, 409)
                assert winner.json()["rev"] == stale.json()["rev"] == rev + 1
                assert get(cas) == winner.json()
            note = get(ref)
            assert note["markdown"] == body(rev + 1) and note["rev"] == 1 + groups * rev
    targets = [r["target_id"] for r in get(ref, "/links")["items"]]
    assert targets == [lane[2] for lane in lanes]
    for target in targets:
        assert [r["doc_id"] for r in get(target, "/backlinks")["items"]] == [ref]
    print("mixed", concurrency, "x", rounds, dict(codes), "ms", percentiles(samples),
          "wall_s", round(time.perf_counter() - started, 2), flush=True)


def reconcile(path):
    # This corpus uses simple unescaped wiki links, no private sources or annotations.
    # Avoid production projection and recount functions so a shared error cannot cancel out.
    with closing(sqlite3.connect(path)) as conn:
        conn.row_factory = sqlite3.Row
        assert not conn.execute("PRAGMA foreign_key_check").fetchall()
        assert conn.execute("PRAGMA integrity_check").fetchone()[0] == "ok"
        for uid, counter in conn.execute("SELECT id,storage_bytes FROM users ORDER BY id"):
            rows = {r["id"]: r for r in conn.execute("SELECT * FROM documents WHERE user_id=?", (uid,))}
            actual = sum(len(body.encode()) for body, in conn.execute("SELECT body FROM nodes WHERE user_id=?", (uid,)))
            for doc, row in rows.items():
                seen = {doc}
                parent = row["parent_id"]
                while parent is not None:
                    assert parent not in seen and rows[parent]["kind"] == "folder"
                    seen.add(parent)
                    parent = rows[parent]["parent_id"]
                text = row["markdown"]
                actual += len(text.encode())
                expected = [dict(token=m[1], alias=m[2], offset=len(text[:m.start()].encode("utf-16-le")) // 2)
                            for m in re.finditer(r"\[\[([^|\]]+)(?:\|([^\]]*))?\]\]", text)]
                assert json.loads(row["links_json"]) == expected
            assert actual == counter, (uid, actual, counter)
            print("reconciled", uid, len(rows), "documents", actual, "bytes")


def search(client, headers, other):
    course = client.post("/sources", headers=headers, json=COURSE_INPUT).raise_for_status().json()
    nodes = [node["node_id"] for node in course["nodes"]]
    notes = []
    cases = [
        ("极值定理", "连续函数在紧集上必然达到最值 极值定理", "定理", "实分析"),
        ("singularities", "trace a singularity in the complex plane", "复变", "复数"),
        ("nabla", r"向量场 $\nabla f$ 与 ∇", "梯度", "算子"),
        ("∫", "微元 ∫ f(x) dx", "求积", "分析"),
        ("x_7", "变量 $x_{7}$", "索引", "代数"),
        ("黎曼曲面", "映射", "黎曼曲面", "复几何"),
        ("Capacitors", "电势差", "Capacitor", "电学"),
        ("谱聚类", "图分割", "无监督学习", "谱聚类"),
        ("quaternion", "旋转", "三维空间", "quaternion"),
    ]
    topics = [
        ("线性映射", "linear maps and vector spaces", "矩阵"),
        ("梯度下降", "steepest descent and learning rate", "优化"),
        ("中心极限定理", "independent random variables", "统计"),
        ("极值问题", "local minima and saddle points", "微积分"),
        ("曲面积分", "surface flux and orientation", "几何"),
        ("黎曼和", "limits of partitions", "分析"),
        ("聚类算法", "clustering by distance", "机器学习"),
        ("电路分析", "charge and potential difference", "电学"),
        ("特征分解", "eigenvalues and eigenvectors", "谱分析"),
        ("角速度", "rotation and angular momentum", "运动学"),
        ("奇异值", "singular value decomposition", "降维"),
    ]
    for i in range(500):
        topic, english, category = topics[i % len(topics)]
        related = topics[(i // len(topics)) % len(topics)][0]
        _, extra, title, tag = cases[i] if i < len(cases) else ("", "", topic, category)
        body = (f"🚀 第 {i} 课。{topic}，{english}.\n对照{related}，记录实验结果。"
                f"Example {i}: compare the two models for $n={i+1}$. {extra}")
        data = dict(kind="note", title=f"{title} {i}", markdown=body, tags=[tag])
        notes.append(client.post(DOCS, headers=headers, json=data).raise_for_status().json()["id"])
    foreign = dict(kind="note", title="黎曼曲面", tags=["谱聚类"], markdown="quaternion 秘密信标")
    client.post(DOCS, headers=other, json=foreign).raise_for_status()
    queries = [(case[0], notes[i]) for i, case in enumerate(cases)] + [("asymptote", nodes[0])]
    allowed = set(notes + nodes)

    def fetch(q, who=headers):
        resp = client.get("/v3/search", params={"q": q, "limit": 10}, headers=who)
        return resp.raise_for_status().json()["hits"]

    assert not fetch("秘密信标") and not fetch("极值定理", other)
    assert fetch("秘密信标", other)
    for q, _ in queries:
        fetch(q)
    samples, rank1, top10 = [], Counter(), Counter()
    for _ in range(10):
        for q, expected in queries:
            start = time.perf_counter()
            hits = fetch(q)
            samples.append((time.perf_counter() - start) * 1000)
            ids = [hit["target"].get("doc_id") or hit["target"].get("node_id") for hit in hits]
            assert set(ids) <= allowed and len(set(ids)) == len(ids)
            rank1[q] += ids[:1] == [expected]
            top10[q] += expected in ids
    print("search 500 notes +", len(nodes), "nodes", len(samples), "HTTP ms", percentiles(samples),
          "rank1", dict(rank1), "top10", sum(top10.values()), flush=True)
    assert sum(rank1.values()) == len(samples)


def main():
    if not __debug__:
        raise RuntimeError("assertions required")
    with tempfile.TemporaryDirectory(prefix="w1-stress-") as folder:
        with live(Path(folder)) as (client, secret, pid, path):
            def auth(uid):
                token = sign_hs256(dict(sub=uid, exp=int(time.time()) + 900), secret)
                return {"Authorization": "Bearer " + token, "X-User-Id": "spoof"}

            def check_handles():
                for _ in range(5):
                    count = sqlite_handles(pid, path)
                    if not count:
                        break
                    time.sleep(.1)
                assert count == 0, count
                print("open SQLite handles", count)

            with closing(sqlite3.connect(path)) as probe:
                probe.execute("SELECT count(*) FROM documents").fetchone()
                assert sqlite_handles(os.getpid(), path) > 0, "SQLite handle probe failed"
            check_handles()
            mixed(client, auth("stress"))
            reconcile(path)
            check_handles()
            search(client, auth("reader"), auth("other"))
            reconcile(path)
            check_handles()


if __name__ == "__main__":
    main()
