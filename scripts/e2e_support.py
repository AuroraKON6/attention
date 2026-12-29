"""Shared HTTP, socket and assertion helpers for isolated live verification."""

import json
import os
import socket
import time
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime
from pathlib import Path

import httpx

ROOT = Path(__file__).resolve().parents[1]
LOG_DIR = Path(os.getenv("LUMINA_PROOF_LOGS", ROOT / ".orch/runs/run-lumina-v3-w1/logs")) / ("pg" if os.getenv("LUMINA_E2E_PG_URL") else "sqlite")
PROOF_PATH = LOG_DIR / "e2e-live-proof.txt"
SERVER_LOG = LOG_DIR / "e2e-live-server.log"
ADAPTER_ENV = (
    "LUMINA_JWT_SECRET",
    "OPENAI_EMBEDDING_MODEL", "LUMINA_BILIBILI_PUBLIC_META", "LUMINA_DATABASE_URL",
    "OPENAI_BASE_URL", "OPENAI_API_KEY", "OPENAI_MODEL", "LUMINA_SUBTITLE_ENDPOINT",
    "LIVEKIT_URL", "LIVEKIT_API_KEY", "LIVEKIT_API_SECRET",
)

COURSE_URL = "https://courses.example.com/math/limits?lesson=1#part"
COURSE_TEXT = (
    "[0-30] 极限：函数趋近的值。asymptote 局部\n"
    "[30-60] 导数：变化率。derivative 瞬时\n"
    "[60-90] 积分：面积累积。integral 累加"
)
COURSE_INPUT = {
    "kind": "course",
    "title": "公开课：极限与导数",
    "url": COURSE_URL,
    "text": COURSE_TEXT,
    "requires": {"1": ["极限", "概率论"]},
    "vod_manifest_url": "https://vod.example.com/manifests/limits.m3u8",
}
PRIVATE_INPUT = {
    "kind": "markdown",
    "title": "私人讲义 sigil",
    "text": "我的私人笔记：极限的直觉。局部近似与切线。\n\n第二段：导数就是瞬时变化率。",
}
AVATAR = {"vrm_url": "https://cdn.example.com/vrm/lumi.vrm", "voice_id": "voice-lumi-02",
          "persona": {"name": "Lumi", "style": "活泼、直接、先给结论"}}
EDITED_BODY = "极限：函数趋近的值。局部近似与切线 vermillion"
ANNOTATION = {"quote": "asymptote 局部", "text": "旁注：渐近线靠近但不相交"}
SELECTION = "切线是局部最好的线性近似"
APLUS = {"X-User-Id": "A"}
BPLUS = {"X-User-Id": "B"}


class E2EFailure(AssertionError):
    pass


class Proof:
    def __init__(self) -> None:
        self.lines: list[str] = []
        self.assertions = 0
        self.failures = 0
        self.completed: set[int] = set()

    def line(self, text: str = "") -> None:
        if not text:
            return
        self.lines.append(text)
        print(text)

    def step(self, text: str) -> None:
        self.line("")
        self.line(f"  -- {text}")

    def check(self, label: str, condition: bool, expected=None, actual=None) -> None:
        detail = ""
        if expected is not None:
            detail = f" | expected={compact(expected)} actual={compact(actual)}"
        if condition:
            self.assertions += 1
            self.line(f"  [PASS] {label}{detail}")
            return
        self.failures += 1
        self.line(f"  [FAIL] {label}{detail}")
        raise E2EFailure(label)

    def finish(self, ok: bool) -> None:
        self.line("")
        if ok:
            self.line(f"RESULT: PASS  closures={len(self.completed)}/6  assertions={self.assertions}  failures=0")
        else:
            self.line(f"RESULT: FAIL  closures={len(self.completed)}/6  assertions={self.assertions}  failures={self.failures}")
        LOG_DIR.mkdir(parents=True, exist_ok=True)
        PROOF_PATH.write_text("\n".join(self.lines) + "\n", encoding="utf-8")


def compact(value) -> str:
    text = (json.dumps(value, ensure_ascii=False, default=str)
            if not isinstance(value, str) else value)
    return text if len(text) <= 240 else text[:237] + "..."


def free_port() -> int:
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        return sock.getsockname()[1]


def parse_time(value: str) -> datetime:
    return datetime.strptime(value, "%Y-%m-%dT%H:%M:%S.%fZ")


class Api:
    def __init__(self, proof: Proof, base_url: str) -> None:
        self.proof = proof
        self.client = httpx.Client(base_url=base_url, timeout=15, trust_env=False)

    def call(self, method: str, path: str, headers: dict, body=None, expected: int = 200):
        response = self.client.request(method, path, headers=headers, json=body)
        request_body = f" body={compact(body)}" if body is not None else ""
        self.proof.line(f"  HTTP {method} {path}{request_body} -> {response.status_code}")
        if response.status_code != expected:
            self.proof.line(f"  response={compact(response.text)}")
        self.proof.check(f"{method} {path} status", response.status_code == expected,
                         expected, response.status_code)
        return response.json() if response.content else None


def ws_send(ws, session: str, turn: str, event: str, payload: dict, seq: list[int]) -> None:
    seq[0] += 1
    ws.send(json.dumps({"v": 1, "session_id": session, "turn_id": turn, "seq": seq[0],
                        "ts_ms": int(time.time() * 1000), "type": event, "payload": payload},
                       ensure_ascii=False))


def ws_recv(ws, proof: Proof) -> dict:
    message = json.loads(ws.recv(timeout=5))
    proof.line(f"  WS <- {message['type']} turn={message['turn_id']} "
               f"payload={compact(message['payload'])}")
    return message


def ws_until(ws, proof: Proof, predicate, label: str) -> dict:
    for _ in range(400):
        message = ws_recv(ws, proof)
        if predicate(message):
            return message
    raise E2EFailure(f"ws_event_missing:{label}")


CONCURRENT_WORKERS = 24
CONCURRENT_REQUESTS = 120


def run_concurrent_burst(api: Api, proof: Proof) -> None:
    """Real HTTP burst: sync dependencies must survive cross-thread SQLite use."""
    proof.line("")
    proof.line("[*] CONCURRENT DATABASE STRESS (REAL HTTP)")
    proof.step(f"{CONCURRENT_REQUESTS} 次真实请求，{CONCURRENT_WORKERS} 并发打向 /reviews/due 与 /me")

    def hit(index: int) -> int:
        path = "/reviews/due" if index % 2 == 0 else "/me"
        return api.client.get(path, headers=APLUS).status_code

    started = time.monotonic()
    with ThreadPoolExecutor(max_workers=CONCURRENT_WORKERS) as pool:
        codes = list(pool.map(hit, range(CONCURRENT_REQUESTS)))
    elapsed = time.monotonic() - started
    proof.check("concurrent burst all 200", codes.count(200) == CONCURRENT_REQUESTS,
                CONCURRENT_REQUESTS, codes.count(200))
    proof.check("concurrent burst zero 5xx", not any(500 <= code < 600 for code in codes),
                0, sum(1 for code in codes if 500 <= code < 600))
    proof.line(f"  elapsed={elapsed:.3f}s statuses={compact(sorted(set(codes)))}")
    time.sleep(0.5)  # let uvicorn flush request teardown tracebacks, if any
    log_text = SERVER_LOG.read_text(encoding="utf-8", errors="replace")
    programming_errors = log_text.count("ProgrammingError")
    cross_thread = log_text.count("SQLite objects created in a thread")
    five_hundreds = log_text.count(' 500 ')
    proof.check("server log ProgrammingError count is 0", programming_errors == 0,
                0, programming_errors)
    proof.check("server log cross-thread sqlite count is 0", cross_thread == 0, 0, cross_thread)
    proof.check("server log zero HTTP 500 responses", five_hundreds == 0, 0, five_hundreds)
