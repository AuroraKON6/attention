"""Live mixed load on a disposable single-worker uvicorn. Run with uv run python scripts/stress_benchmark.py."""

import asyncio
import json
import math
import os
import subprocess
import sys
import tempfile
import time
from collections import Counter
from contextlib import AsyncExitStack
from pathlib import Path
from time import perf_counter

import httpx
from websockets.asyncio.client import connect

from e2e_support import ADAPTER_ENV, ROOT, free_port

HTTP, WS, USERS, ROUNDS, INTERRUPTS = 64, 20, 8, 2, 3
HOT = {"kind": "course", "url": "https://bench.example.com", "text": "[0-10] 极限：asymptote"}
OPS = ("cache", "private", "patch", "annotation", "rate", "graph", "search")


def headers(uid):
    return {"X-User-Id": f"student-{uid}"}


def fd_count(pid):
    proc = Path(f"/proc/{pid}/fd")
    if proc.is_dir():
        return len(list(proc.iterdir()))
    output = subprocess.check_output(["lsof", "-nP", "-a", "-p", str(pid), "-Ff"], text=True)
    count = sum(line.startswith("f") and line[1:].isdigit() for line in output.splitlines())
    assert count >= 3, output
    return count


def settled_fds(pid):
    # All clients closed. Require stable observations, never subtract an allowance.
    recent = []
    for _ in range(25):
        time.sleep(0.1)
        recent.append(fd_count(pid))
        if len(recent) >= 3 and len(set(recent[-3:])) == 1:
            return recent[-1]
    raise RuntimeError(f"fd count did not settle: {recent}")


def prepare(base, server):
    with httpx.Client(base_url=base, trust_env=False) as client:
        for _ in range(150):
            if server.poll() is not None:
                raise RuntimeError("uvicorn exited before startup")
            try:
                if client.get("/health").raise_for_status().json().get("ok") is True:
                    break
            except httpx.ConnectError:
                time.sleep(0.1)
        else:
            raise TimeoutError("uvicorn startup")
        seeds = [client.post("/sources", headers=headers(i), json=HOT).raise_for_status().json()
                 for i in range(USERS)]
    assert len({item["source_id"] for item in seeds}) == 1
    ids = [item["nodes"][0]["node_id"] for item in seeds]
    assert len(set(ids)) == USERS
    return seeds[0]["source_id"], ids


async def dialog(base, index, gate):
    sid = f"stress-{index}"
    url = f"{base.replace('http:', 'ws:')}/ws/tutor/{sid}?user_id=student-{index % USERS}"
    async with connect(url, proxy=None) as ws:
        async def send(seq, turn, event, payload):
            await ws.send(json.dumps({"v": 1, "session_id": sid, "turn_id": turn, "seq": seq,
                                      "ts_ms": time.time_ns() // 1_000_000, "type": event, "payload": payload}))

        async def until(turn, event):
            while True:
                msg = json.loads(await ws.recv())
                assert msg["session_id"] == sid and msg["turn_id"] == turn, msg
                payload = msg["payload"]
                assert "error" not in payload, msg
                if msg["type"] == event and (turn != "next" or payload.get("final")):
                    return payload

        await gate.wait()  # all 20 sockets are open when mixed HTTP traffic starts
        timings = []
        for i in range(INTERRUPTS):
            await asyncio.sleep(0.04)
            turn = f"play-{i}"
            await send(2 * i + 1, turn, "user_utterance", {"text": "解释极限", "seconds": 1})
            first = await until(turn, "tutor_reply")
            assert first["delta"] and not first["final"]
            started = perf_counter()
            await send(2 * i + 2, turn, "barge_in", {})
            ack = await until(turn, "interrupted")
            received = perf_counter()
            timings.append(((received - started) * 1000, ack["latency_ms"], received))
        await send(2 * INTERRUPTS + 1, "next", "user_utterance", {"text": "继续", "seconds": 1})
        await until("next", "tutor_reply")  # rejects stale chunks from the interrupted turn
        return timings


def request(op, node, tag, rating):
    match op:
        case "cold":
            return "POST", "/sources", {"kind": "course", "url": HOT["url"] + "/cold", "text": tag}
        case "cache":
            return "POST", "/sources", {"kind": "course", "url": "HTTPS://BENCH.EXAMPLE.COM:443/#hit"}
        case "private":
            return "POST", "/sources", {"kind": "markdown", "text": tag}
        case "patch":
            return "PATCH", f"/nodes/{node}", {"body": tag}
        case "annotation":
            return "POST", f"/nodes/{node}/annotations", {"quote": "极限", "text": tag}
        case "rate":
            return "POST", f"/reviews/{node}/rate", {"rating": rating}
        case "graph":
            return "GET", "/graph", None
        case "search":
            return "GET", "/search?q=asymptote", None


async def load(base, source, nodes):
    samples, failures, cold, private = [], [], [], set()
    active = peak = 0

    async def hit(worker, op, cycle):
        nonlocal active, peak
        uid = worker % USERS
        node, tag = nodes[uid], f"item-{worker // USERS}-{uid}-{cycle}"
        method, path, data = request(op, node, tag, 1 + (worker // USERS + cycle) % 4)
        active += 1
        peak = max(active, peak)
        start = perf_counter()
        try:
            response = await clients[worker].request(method, path, headers=headers(uid), json=data)
        except httpx.HTTPError as exc:
            failures.append(f"{op}: {exc!r}")
            samples.append((op, 0, (perf_counter() - start) * 1000))
            return
        finally:
            active -= 1
        samples.append((op, response.status_code, (perf_counter() - start) * 1000))
        try:
            response.raise_for_status()
            body = response.json()
            if op == "cold":
                cold.append((response.status_code, body["cache_hit"], body["source_id"], body["nodes"][0]["body"]))
            elif op == "cache":
                assert response.status_code == 200 and body["cache_hit"] and body["source_id"] == source
                assert [n["node_id"] for n in body["nodes"]] == [node]
            elif op == "private":
                assert response.status_code == 201 and not body["cache_hit"] and body["nodes"][0]["body"] == tag
                private.add(body["source_id"])
            elif op == "patch":
                assert body["node_id"] == node and body["body"] == tag
            elif op == "annotation":
                assert response.status_code == 201 and body["text"] == tag
            elif op == "rate":
                assert body["node"]["node_id"] == node and body["node"]["last_rating"] == data["rating"]
            elif op == "graph":
                assert node in {n["node_id"] for n in body["nodes"]}
            elif op == "search":
                assert [hit["node_id"] for hit in body["hits"]] == [node]
        except (AssertionError, httpx.HTTPError, ValueError, KeyError, IndexError) as exc:
            failures.append(f"{op}: {exc!r} {response.text[:120]}")

    async def mixed(worker):
        for cycle in range(ROUNDS):
            for offset in range(len(OPS)):
                await hit(worker, OPS[(worker + offset) % len(OPS)], cycle)

    async with AsyncExitStack() as stack:
        # Independent keep-alive clients avoid a shared connection pool dominating the measurement.
        clients = [await stack.enter_async_context(httpx.AsyncClient(base_url=base, trust_env=False, timeout=15))
                   for _ in range(HTTP)]
        start = perf_counter()
        await asyncio.gather(*(hit(i, "cold", 0) for i in range(HTTP)))
        elapsed = perf_counter() - start
        gate = asyncio.Barrier(WS + 1)
        sockets = [asyncio.create_task(dialog(base, i, gate)) for i in range(WS)]
        await asyncio.wait_for(gate.wait(), 15)
        start = perf_counter()
        await asyncio.gather(*(mixed(i) for i in range(HTTP)))
        mixed_end = perf_counter()
        elapsed += mixed_end - start
        timings = await asyncio.wait_for(asyncio.gather(*sockets), 15)
        overlap = [sum(start <= end <= mixed_end for _, _, end in stream) for stream in timings]
        # Untimed readback detects silent losses that HTTP status alone cannot.
        per_user = ROUNDS * HTTP // USERS
        for uid, node in enumerate(nodes):
            client = clients[uid]
            user = headers(uid)
            graph = (await client.get("/graph", headers=user)).raise_for_status().json()
            summary = (await client.get("/reviews/summary", headers=user)).raise_for_status().json()
            me = (await client.get("/me", headers=user)).raise_for_status().json()
            own = next(n for n in graph["nodes"] if n["node_id"] == node)
            if (len(graph["nodes"]) != per_user + 2 or summary["review_count"] != per_user
                    or me["voice_used_sec"] != len(range(uid, WS, USERS)) * (1 + INTERRUPTS)
                    or len({a["text"] for a in own["annotations"]}) != per_user):
                failures.append(f"readback mismatch for user {uid}")
    if (Counter((code, hit) for code, hit, _, _ in cold) != {(201, False): 1, (200, True): HTTP - 1}
            or len({(source_id, text) for _, _, source_id, text in cold}) != 1):
        failures.append("cold cache did not converge")
    if len(private) != ROUNDS * HTTP:
        failures.append("private sources not unique")
    return samples, elapsed, peak, timings, overlap, failures


def percentile(values, p):
    return sorted(values)[math.ceil(len(values) * p / 100) - 1]


def report(result, log, before, after):
    samples, elapsed, peak, timings, overlap, failures = result
    codes = Counter(code for _, code, _ in samples)
    total = len(samples)
    ok = sum(200 <= code < 300 for _, code, _ in samples)
    five_xx = sum(n for c, n in codes.items() if 500 <= c < 600)
    markers = ("OperationalError", "database is locked", "ProgrammingError", "IntegrityError", "Traceback")
    errors = {key: log.count(key) for key in markers}
    rtt, server, _ = zip(*(sample for stream in timings for sample in stream))
    print(f"HTTP {total} peak={peak} 2xx={ok}/{total} ({ok / total:.2%}) 5xx={five_xx}"
          f" codes={dict(codes)} elapsed={elapsed:.3f}s QPS={total / elapsed:.2f}")
    print(f"uvicorn log: {errors}\noperation       n     P50 ms     P95 ms     P99 ms")
    for name in ("total", "cold", *OPS):
        times = [ms for op, _, ms in samples if name == "total" or op == name]
        quantiles = [percentile(times, p) for p in (50, 95, 99)]
        print(f"{name:12} {len(times):4d}" + "".join(f"{ms:11.2f}" for ms in quantiles))
        assert 0 < quantiles[0] <= quantiles[1] <= quantiles[2] < 15_000
    print(f"WS {len(timings)} barge_in n={len(rtt)} during_mixed={sum(overlap)}"
          f" P95 RTT={percentile(rtt, 95):.2f} ms max={max(rtt):.2f} ms"
          f" server P95={percentile(server, 95)} ms")
    print(f"uvicorn fd before={before} after={after} delta={after - before:+d}")
    if failures:
        print(f"failures={len(failures)}", Counter(f.split(':')[0] for f in failures), *failures[:3], sep="\n")
    assert peak == HTTP and total == HTTP * (1 + ROUNDS * len(OPS)) >= 500
    assert total == ok and five_xx == 0 and not failures and not any(errors.values()), "HTTP, data or server errors"
    assert math.isfinite(total / elapsed) and total / elapsed > 0
    assert len(timings) == WS and len(rtt) == WS * INTERRUPTS and min(overlap) > 0
    assert max(server) <= 150 and percentile(rtt, 95) <= 150 and max(rtt) <= 150
    assert after == before, "server fd count changed"


def main():
    port = free_port()
    base = f"http://127.0.0.1:{port}"
    command = [sys.executable, "-m", "uvicorn", "lumina.app:app", "--host", "127.0.0.1",
               "--port", str(port), "--workers", "1", "--no-access-log"]
    with tempfile.TemporaryDirectory(prefix="lumina-stress-") as tmp:
        log = Path(tmp) / "uvicorn.log"
        env = {k: v for k, v in os.environ.items() if k not in ADAPTER_ENV}
        env["LUMINA_DB"] = str(Path(tmp) / "stress.sqlite3")
        with log.open("w") as out:
            server = subprocess.Popen(command, cwd=ROOT, env=env, stdout=out, stderr=subprocess.STDOUT)
            print(f"pid={server.pid}", *command, flush=True)
            try:
                source, nodes = prepare(base, server)
                before = settled_fds(server.pid)
                result = asyncio.run(load(base, source, nodes))
                after = settled_fds(server.pid)
            finally:
                server.terminate()
                try:
                    server.wait(timeout=5)
                except subprocess.TimeoutExpired:
                    server.kill()
                    server.wait()
                output = log.read_text(errors="replace")
                if sys.exception():
                    print(output[-1600:])
                if "ERROR" in output:
                    print(Counter(line for line in output.splitlines() if line.startswith("sqlite3.")))
        report(result, output, before, after)
        print("PASS")


if __name__ == "__main__":
    main()
