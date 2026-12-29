#!/usr/bin/env python3
"""Loopback proof with an independent uvicorn and a slow, disconnect-aware SSE peer."""

import base64
import hmac
import json
import os
import select
import subprocess
import sys
import tempfile
import threading
import time
from contextlib import contextmanager
from dataclasses import dataclass, field
from datetime import UTC, datetime
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from time import monotonic

import httpx
from websockets.sync.client import connect

from e2e_support import ADAPTER_ENV, ROOT, free_port, ws_send

STUDENT = "stream-student"
SESSION = "stream-proof"
TOKENS = ("你", "好，", "我", "们", "来", "学", "导", "数。")
FIRST_GAP = 0.35
LIVEKIT = {"LIVEKIT_URL": "wss://rtc.invalid", "LIVEKIT_API_KEY": "offline-key",
           "LIVEKIT_API_SECRET": "local-proof-only-secret-0123456789"}


@dataclass
class Generation:
    sent: list[float] = field(default_factory=list)
    closed: threading.Event = field(default_factory=threading.Event)
    eof: float | None = None
    done: float | None = None


class SlowOpenAI(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def do_POST(self):
        request = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        if (self.path != "/v1/chat/completions" or request.get("stream") is not True
                or request["model"] != "slow" or self.headers["Authorization"] != "Bearer local"):
            self.send_error(400)
            return
        run = Generation()
        self.server.runs.append(run)
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream; charset=utf-8")
        self.send_header("Connection", "close")
        self.end_headers()
        self.wfile.write(b': ready\r\n\r\ndata: {"choices":[{"delta":{"role":"assistant"}}]}\r\n\r\n')
        for index, token in enumerate(TOKENS):
            if index:
                # Read the peer's FIN while generation is idle, before creating the next token.
                ready, _, _ = select.select([self.connection], [], [], FIRST_GAP if index == 1 else 0.06)
                if ready:
                    try:
                        assert self.connection.recv(1) == b""
                    except ConnectionResetError:
                        pass
                    run.eof = monotonic()
                    run.closed.set()
                    return
            event = json.dumps({"choices": [{"delta": {"content": token}}]}, ensure_ascii=False)
            run.sent.append(monotonic())
            self.wfile.write(f"data: {event}\r\n\r\n".encode())
        run.done = monotonic()
        self.wfile.write(b'data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n')


@contextmanager
def backend(upstream_port):
    port = free_port()
    env = {key: value for key, value in os.environ.items() if key not in ADAPTER_ENV}
    with tempfile.TemporaryDirectory(prefix="lumina-stream-") as directory:
        env.update(LIVEKIT, LUMINA_DB=str(Path(directory) / "proof.sqlite3"),
                   OPENAI_BASE_URL=f"http://127.0.0.1:{upstream_port}/v1",
                   OPENAI_MODEL="slow", OPENAI_API_KEY="local", NO_PROXY="127.0.0.1", no_proxy="127.0.0.1")
        command = [sys.executable, "-m", "uvicorn", "lumina.app:app", "--host", "127.0.0.1",
                   "--port", str(port), "--log-level", "warning"]
        server = subprocess.Popen(command, env=env, cwd=ROOT)
        try:
            print(f"{datetime.now(UTC).isoformat()} Python={sys.version.split()[0]} "
                  f"uvicorn_pid={server.pid} port={port} upstream_port={upstream_port}")
            with httpx.Client(base_url=f"http://127.0.0.1:{port}", trust_env=False, timeout=3,
                              headers={"X-User-Id": STUDENT}) as api:
                deadline = monotonic() + 15
                while monotonic() < deadline and server.poll() is None:
                    try:
                        if api.get("/health").raise_for_status().json().get("ok") is True:
                            break
                    except httpx.HTTPError:
                        time.sleep(0.05)
                else:
                    raise RuntimeError("uvicorn failed to start")
                yield api, f"ws://127.0.0.1:{port}/ws/tutor/{SESSION}?user_id={STUDENT}"
        finally:
            server.terminate()
            try:
                server.wait(timeout=5)
            except subprocess.TimeoutExpired:
                server.kill()
                server.wait(timeout=5)


def check_stream(url, runs):
    seq, received = [0], 0
    with connect(url, proxy=None) as ws:
        def recv(turn):
            nonlocal received
            raw = ws.recv(timeout=3)
            event = json.loads(raw)
            received += 1
            assert len(raw.encode()) <= 15 * 1024 and event["v"] == 1
            assert event["seq"] == received and event["session_id"] == SESSION
            assert event["turn_id"] == turn, f"stale or misrouted frame {event}"
            return event["type"], event["payload"]

        def start(turn):
            started = monotonic()
            ws_send(ws, SESSION, turn, "user_utterance", {"text": "讲讲导数", "seconds": 1}, seq)
            assert recv(turn)[0] == "avatar_emotion"
            assert recv(turn) == ("tutor_reply", {"delta": TOKENS[0], "final": False})
            first = monotonic()
            run = runs[-1]
            assert len(run.sent) == 1 and run.done is None and run.eof is None
            return started, first, run

        started, first, interrupted = start("cut")
        cut = monotonic()
        ws_send(ws, SESSION, "cut", "barge_in", {}, seq)
        while True:
            kind, data = recv("cut")
            if kind == "interrupted":
                break
            assert kind == "avatar_viseme"
        rtt = (monotonic() - cut) * 1000
        assert 0 <= data["latency_ms"] <= 150 and rtt <= 150, (data, rtt)
        assert interrupted.closed.wait(FIRST_GAP), "upstream never received a peer disconnect"
        abort = (interrupted.eof - cut) * 1000
        assert 0 <= abort <= 150 and len(interrupted.sent) == 1 and interrupted.done is None
        print(f"cut TTFT={(first - started)*1000:.3f} ms, ack={data['latency_ms']} ms, "
              f"client RTT={rtt:.3f} ms, peer EOF/reset={abort:.3f} ms, emitted=1/{len(TOKENS)}")

        started, first, full = start("full")
        pieces, mouths = [TOKENS[0]], []
        while True:
            kind, data = recv("full")
            if kind == "avatar_viseme":
                mouths.append(data)
                continue
            assert kind == "tutor_reply" and "error" not in data
            if data["final"]:
                assert data["delta"] == ""
                break
            pieces.append(data["delta"])
        assert len(runs) == 2 and full.eof is None and tuple(pieces) == TOKENS
        assert full.sent[0] <= first < full.sent[1] <= full.done
        shapes = {m["viseme"] for m in mouths}
        assert len(shapes) >= 4 and shapes <= {"aa", "ih", "ou", "ee", "oh"}
        assert mouths[0]["offset_ms"] == 0 and all(m["duration_ms"] > 0 for m in mouths)
        assert all(a["offset_ms"] + a["duration_ms"] <= b["offset_ms"] for a, b in zip(mouths, mouths[1:]))
        try:
            extra = ws.recv(timeout=0.1)
        except TimeoutError:
            pass
        else:
            raise AssertionError(f"unexpected trailing frame {extra}")
        print(f"full TTFT={(first - started)*1000:.3f} ms, first SSE to WS={(first - full.sent[0])*1000:.3f} ms, "
              f"generation complete={(full.done - started)*1000:.3f} ms, stale=0")
        print(f"reply={''.join(pieces)} deltas={len(pieces)} visemes={','.join(m['viseme'] for m in mouths)} "
              f"unique={len(shapes)}")


def check_voice(api):
    cases = [
        ("导数是变化率", "导数不是变化率", 2),
        ("注意力需要除以 √d_k", "注意力不需要除以 √d_k", 2),
        ("导数是变化率", "导数是变化率", 4),
        ("分母不能为零", "分母不能为零", 4),
        ("极限是趋近的值", "", 1),
    ]
    response = api.post("/sources", json={"kind": "text", "text": "\n\n".join(c[0] for c in cases)})
    nodes = response.raise_for_status().json()["nodes"]
    assert len(nodes) == len(cases)
    start = int(time.time())
    result = api.post("/reviews/voice")
    assert result.status_code == 201
    voice = result.json()
    assert voice["livekit_url"] == LIVEKIT["LIVEKIT_URL"]
    header, payload, signature = voice["livekit_token"].split(".")
    digest = hmac.digest(LIVEKIT["LIVEKIT_API_SECRET"].encode(), f"{header}.{payload}".encode(), "sha256")
    assert hmac.compare_digest(base64.urlsafe_b64encode(digest).rstrip(b"="), signature.encode())
    assert json.loads(base64.urlsafe_b64decode(header + "==")) == {"alg": "HS256", "typ": "JWT"}
    claims = json.loads(base64.urlsafe_b64decode(payload + "=="))
    assert claims["iss"] == LIVEKIT["LIVEKIT_API_KEY"] and claims["sub"] == STUDENT
    assert claims["video"] == {"roomJoin": True, "room": f"lumina-{STUDENT}"}
    assert start <= claims["nbf"] <= int(time.time()) < claims["exp"] == claims["nbf"] + 3600
    print(f"POST /reviews/voice 201 HS256 verified, sub={claims['sub']}, room={claims['video']['room']}, ttl=3600s")
    for node, (body, spoken, grade) in zip(nodes, cases, strict=True):
        assert node["body"] == body
        answer = api.post(f"/reviews/{node['node_id']}/rate",
                          json={"session_id": voice["session_id"], "transcript": spoken, "seconds": 1})
        rated = answer.raise_for_status().json()
        assert rated["mode"] == "voice" and rated["rating"] == rated["node"]["last_rating"] == grade
        assert rated["node"]["health"] != "solid" or grade == 4
        print(f"reference={body!r} answer={spoken!r} quality={rated['quality']} rating={grade}")


def main():
    if not __debug__:
        raise RuntimeError("assertions must be enabled")
    with ThreadingHTTPServer(("127.0.0.1", 0), SlowOpenAI) as upstream:
        upstream.runs = []
        thread = threading.Thread(target=upstream.serve_forever, daemon=True)
        thread.start()
        try:
            with backend(upstream.server_port) as (api, url):
                check_stream(url, upstream.runs)
                check_voice(api)
        finally:
            upstream.shutdown()
            thread.join()
    print("RESULT: PASS")


if __name__ == "__main__":
    main()
