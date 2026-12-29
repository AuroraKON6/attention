"""Isolated loopback HTTP/WS proof, followed by a Docker smoke test when available."""

import base64
import hmac
import json
import os
import secrets
import shutil
import sqlite3
import subprocess
import sys
import tempfile
import time
from contextlib import closing
from pathlib import Path
from urllib.parse import urlencode

import httpx
from websockets.exceptions import ConnectionClosed
from websockets.sync.client import connect

from e2e_support import ADAPTER_ENV, ROOT, free_port, ws_send

SPOOF = {"X-User-Id": "victim"}
COURSE = {"kind": "course", "text": "[0-30] 租户专属：private-marker"}


def issue(secret, sub="Alice", alg="HS256", ttl=300):
    """Independent reference MAC, including disallowed alg labels with a valid MAC."""
    def b64(data):
        return base64.urlsafe_b64encode(data).rstrip(b"=").decode()

    head = b64(json.dumps({"alg": alg}).encode())
    body = b64(json.dumps({"sub": sub, "exp": int(time.time()) + ttl}).encode())
    signature = b64(hmac.digest(secret.encode(), f"{head}.{body}".encode(), "sha256"))
    return f"{head}.{body}." + ("" if alg == "none" else signature)


def bearer(token):
    return {**SPOOF, "Authorization": f"Bearer {token}"} if token else SPOOF


def ready(client):
    for _ in range(100):
        try:
            health = client.get("/health").raise_for_status().json()
            assert health["ok"] is True and health["auth_mode"] == "jwt"
            assert health["schema_tables"] == 8 and health["db_backend"] == "sqlite"
            assert health["active_ws_connections"] == 0 and health["uptime_sec"] >= 0
            return health
        except httpx.TransportError:
            time.sleep(0.1)
    raise RuntimeError("server did not become ready")


def rejected(client, ws_base, secret):
    head, _, signature = issue(secret).split(".")
    other = issue(secret, "victim").split(".")[1]
    cases = {
        "missing": None, "wrong signature": issue("wrong"), "expired": issue(secret, ttl=-1),
        "none": issue(secret, alg="none"), "empty sub": issue(secret, ""),
        "tampered": f"{head}.{other}.{signature}", "wrong alg with valid MAC": issue(secret, alg="RS256"),
    }
    for label, token in cases.items():
        headers = bearer(token)
        assert client.get("/me", headers=headers).status_code == 401, label
        assert client.post("/courses/import", json=COURSE, headers=headers).status_code == 401, label
        assert client.get("/export/markdown", headers=headers).status_code == 401, label
        query = urlencode({"token": token}) if token else ""
        for path, auth in [(f"/ws/tutor?user_id=victim&{query}", SPOOF), ("/ws/tutor/s", headers)]:
            with connect(ws_base + path, additional_headers=auth, proxy=None) as ws:
                try:
                    ws.recv(timeout=3)
                except ConnectionClosed as exc:
                    assert exc.rcvd is not None and exc.rcvd.code == 1008, label
                else:
                    raise AssertionError(f"{label} received business data")
        print(f"  {label}: HTTP 401 x3, WS 1008 x2")


def valid(client, ws_base, token, secret):
    headers, bob = bearer(token), bearer(issue(secret, "B"))
    assert client.get("/me", headers=headers).raise_for_status().json()["user_id"] == "Alice"
    imported = client.post("/courses/import", json=COURSE, headers=headers)
    assert imported.status_code == 201
    node = imported.json()["nodes"][0]["node_id"]
    assert "private-marker" in client.get("/export/markdown", headers=headers).raise_for_status().text
    assert "private-marker" not in client.get("/export/markdown", headers=bob).raise_for_status().text
    assert client.get(f"/nodes/{node}", headers=bob).status_code == 404

    def active():
        return client.get("/health").raise_for_status().json()["active_ws_connections"]

    for path, auth in [(f"/ws/tutor?token={token}&user_id=victim", SPOOF), ("/ws/tutor/s?user_id=victim", headers)]:
        assert active() == 0
        with connect(ws_base + path, additional_headers=auth, proxy=None) as ws:
            ws_send(ws, "s", "ask", "user_utterance", {"text": "test", "seconds": 2, "seek_node_id": node}, [0])
            seek = json.loads(ws.recv(timeout=5))
            assert seek["type"] == "player_seek" and seek["payload"]["node_id"] == node
            assert active() == 1
        for _ in range(100):
            if active() == 0:
                break
            time.sleep(0.01)
        assert active() == 0
    assert client.get("/me", headers=headers).json()["voice_used_sec"] == 4
    assert client.get("/me", headers=bob).json()["voice_used_sec"] == 0
    print("  Alice owns import, export, WS seek and 4 billed seconds. B isolated. WS 0 -> 1 -> 0 twice.")


def pending_stores(client, secret):
    bob = bearer(issue(secret, "B"))
    source = client.post("/sources", headers=bob, json={"kind": "text", "text": "Bob-only"}).raise_for_status()
    node = source.json()["nodes"][0]["node_id"]
    preview = client.post(f"/nodes/{node}/diff", headers=bob, json={"selection": "retained"}).raise_for_status().json()
    voice = client.post("/reviews/voice", headers=bob).raise_for_status().json()
    assert voice["script"][0]["node_id"] == node
    # Each synthetic user would need a due node before voice sessions can enter the store.
    for i in range(20):
        spoof = {"X-User-Id": f"untrusted-{i}"}
        assert client.post("/sources", json=COURSE, headers=spoof).status_code == 401
        for _ in range(64):
            assert client.post("/reviews/voice", headers=spoof).status_code == 401
    accepted = client.post(f"/nodes/{node}/diff/accept", headers=bob, json={"preview_id": preview["preview_id"]})
    assert "retained" in accepted.raise_for_status().json()["body"]
    answer = {"session_id": voice["session_id"], "transcript": "Bob-only", "seconds": 1}
    assert client.post(f"/reviews/{node}/rate", headers=bob, json=answer).raise_for_status().json()["mode"] == "voice"
    print("  20 imports + 20 x 64 voice requests all 401. B's original preview and voice session both usable.")


def live(env):
    port = free_port()
    secret = env["LUMINA_JWT_SECRET"]
    token = subprocess.check_output([sys.executable, "scripts/mint_dev_token.py", "Alice"],
                                    cwd=ROOT, env=env, text=True).strip()
    with tempfile.TemporaryDirectory(prefix="lumina-jwt-") as folder:
        db_path = str(Path(folder) / "proof.sqlite3")
        log_path = Path(folder) / "uvicorn.log"
        command = [sys.executable, "-m", "uvicorn", "lumina.app:app", "--host", "127.0.0.1", "--port", str(port)]
        with log_path.open("w") as log, httpx.Client(base_url=f"http://127.0.0.1:{port}", trust_env=False) as client:
            server = subprocess.Popen(command, env={**env, "LUMINA_DB": db_path}, cwd=ROOT,
                                      stdout=log, stderr=subprocess.STDOUT)
            try:
                ws_base = f"ws://127.0.0.1:{port}"
                print(f"Uvicorn PID {server.pid}, port {port}", ready(client))
                rejected(client, ws_base, secret)
                with closing(sqlite3.connect(db_path)) as conn:
                    for table in ("users", "sources", "nodes", "edges", "review_logs", "documents", "annotations", "study_days"):
                        assert conn.execute(f"SELECT COUNT(*) FROM {table}").fetchone() == (0,)
                    valid(client, ws_base, token, secret)
                    pending_stores(client, secret)
                    assert conn.execute("SELECT id FROM users ORDER BY id").fetchall() == [("Alice",), ("B",)]
            finally:
                server.terminate()
                try:
                    server.wait(timeout=5)
                except subprocess.TimeoutExpired:
                    server.kill()
                    server.wait()
        logs = log_path.read_text()
        assert token not in logs and "token=" not in logs and "Traceback" not in logs
        print("  SQLite empty after denials, only Alice and B at exit. No WS ticket or traceback in Uvicorn log.")


def docker_smoke(secret):
    if not shutil.which("docker"):
        print("Docker SKIP: CLI missing")
        return
    probe = subprocess.run(["docker", "info", "--format", "{{.ServerVersion}}"], capture_output=True, text=True)
    if probe.returncode:
        print("Docker SKIP: daemon unavailable", probe.stderr.strip())
        return
    print(f"Docker {probe.stdout.strip()} building deploy/Dockerfile", flush=True)
    image = subprocess.check_output(["docker", "build", "--quiet", "-f", "deploy/Dockerfile", "."],
                                    cwd=ROOT, text=True).strip()
    container = subprocess.check_output(
        ["docker", "run", "-d", "--rm", "-e", "LUMINA_JWT_SECRET", "-p", "127.0.0.1::8000", image],
        env={**os.environ, "LUMINA_JWT_SECRET": secret}, text=True).strip()
    try:
        host = subprocess.check_output(["docker", "port", container, "8000/tcp"], text=True).strip()
        with httpx.Client(base_url=f"http://{host}", trust_env=False) as client:
            ready(client)
            for path in ("/", "/favicon.ico", "/manifest.webmanifest"):
                assert client.get(path).status_code == 200
            assert client.get("/me", headers=SPOOF).status_code == 401
            assert client.get("/me", headers=bearer(issue(secret))).json()["user_id"] == "Alice"
        print(f"  {image} static files, health, spoof rejection and JWT /me passed")
    finally:
        subprocess.run(["docker", "rm", "-f", container], check=True, stdout=subprocess.DEVNULL)


if __name__ == "__main__":
    if not __debug__:
        raise SystemExit("Assertions must be enabled")
    env = {k: v for k, v in os.environ.items() if k not in ADAPTER_ENV}
    env["LUMINA_JWT_SECRET"] = secrets.token_urlsafe(32)
    live(env)
    docker_smoke(env["LUMINA_JWT_SECRET"])
    print("RESULT: PASS")
