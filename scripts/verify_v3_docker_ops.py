#!/usr/bin/env python3
"""Real production image + Caddy TLS/WSS + SQLite and PG15. No host ports or live data."""

import hashlib
import json
import os
import re
import secrets
import ssl
import subprocess
import sys
import time
from contextlib import ExitStack, closing
from datetime import datetime, timezone
from pathlib import Path

import httpx
from websockets.exceptions import ConnectionClosed
from websockets.sync.client import connect

ROOT = Path(__file__).resolve().parents[1]
if __name__ == "__main__":
    sys.path.insert(0, str(ROOT))

from lumina import db, tokens, usage

PG = "postgres:15-alpine"
CADDY = "caddy:2-alpine"
SCRIPTS = ("migrate_sqlite_to_pg", "reconcile_library_blobs", "backup_restore_v3", "verify_v3_docker_ops")
DOCS = "/v3/documents"
BODY = "跨端核验 📝"


def require(condition, description):
    if not condition:
        raise RuntimeError(description)


def ready(client, backend):
    for _ in range(60):
        try:
            response = client.get("/health")
            if response.status_code == 200:
                info = response.json()
                require(info["ok"] is True and info["schema_tables"] == 8
                        and info["auth_mode"] == "jwt" and info["db_backend"] == backend,
                        "wrong schema, backend or authentication mode")
                return
        except httpx.TransportError:
            pass
        time.sleep(0.5)
    raise RuntimeError("HTTPS health timeout")


def check_static(client):
    index = client.get("/")
    require(index.status_code == 200 and 'id="root"' in index.text, "missing index")
    assets = re.findall(r'(?:src|href)="(/assets/[^"]+\.(?:css|js))"', index.text)
    for suffix in (".js", ".css"):
        require(any(name.endswith(suffix) for name in assets), f"missing bundled {suffix}")
    for path in [*assets, "/manifest.webmanifest", "/favicon.svg"]:
        response = client.get(path)
        require(response.status_code == 200 and response.content == (ROOT / "web/dist" / path[1:]).read_bytes(),
                "static response does not match production build")
    sw = client.get("/sw.js")
    script = ROOT / "web/dist/sw.js"
    if script.exists():
        require(sw.status_code == 200 and sw.content == script.read_bytes(), "wrong service worker")
    else:
        require(sw.status_code == 404, "Wave 1 must not serve a fallback page as sw.js")
    return len(assets), sw.status_code


def check_documents(client, tickets):
    def call(method, path=DOCS, *, ticket="alice", status=200, body=None):
        headers = {"X-User-Id": "alice" if ticket == "bob" else "bob"}
        if ticket:
            headers["Authorization"] = "Bearer " + tickets[ticket]
        response = client.request(method, path, headers=headers, json=body)
        require(response.status_code == status, f"{method} expected {status}, got {response.status_code}")
        require(response.headers.get("Cache-Control") == "private, no-store", "private cache policy")
        return response.json()

    for ticket in (None, "invalid", "expired", "future"):
        call("GET", ticket=ticket, status=401)
    auth = [("Authorization", "Bearer " + tickets[uid]) for uid in ("alice", "bob")]
    require(client.get(DOCS, headers=auth).status_code == 401, "duplicate bearer tokens accepted")
    require(client.get("/me", headers=[auth[0], ("X-User-Id", "bob")]).json()["user_id"] == "alice",
            "forged tenant header overrode subject")
    note = call("POST", status=201, body={"kind": "note", "title": "Docker", "markdown": "first"})
    path = DOCS + "/" + note["id"]
    require(note["rev"] == 1 and call("GET")["items"][0]["id"] == note["id"], "create/list")
    changed = call("PATCH", path, body={"base_rev": 1, "markdown": BODY})
    require(changed["rev"] == 2 and call("GET", path)["markdown"] == BODY, "document readback")
    call("GET", path, ticket="bob", status=404)
    require(call("GET", ticket="bob")["items"] == [], "forged tenant header accepted")
    require(client.get("/ws/tutor?token=" + tickets["alice"]).status_code == 401, "HTTP ticket forwarded")


def check_ws(client, host, tls, tickets):
    url = "wss://" + host + "/ws/tutor?token=" + tickets["alice"]
    with connect(url, ssl=tls, proxy=None, open_timeout=5) as ws:
        require(ws.ping().wait(3), "missing WSS pong")
        require(client.get("/health").json()["active_ws_connections"] == 1, "WSS not authenticated")
    with connect(url + "&token=" + tickets["bob"], ssl=tls, proxy=None, open_timeout=5) as ws:
        try:
            ws.recv(timeout=5)
        except ConnectionClosed as exc:
            require(exc.rcvd is not None and exc.rcvd.code == 1008, "wrong WSS close code")
        else:
            raise RuntimeError("duplicate WSS credentials accepted")


def seed_objects():
    """W1 has no upload API. Seed opaque storage fixtures only in the disposable DB."""
    tenant = hashlib.sha256(b"alice").hexdigest()

    def put(ext):
        content = secrets.token_bytes(128)
        digest = hashlib.sha256(content).hexdigest()
        key = f"{tenant}/{secrets.token_hex(12)}/{digest}.{ext}"
        path = Path("/data/library") / key
        path.parent.mkdir(parents=True)
        path.write_bytes(content)
        return key, digest

    pdf, snapshot = put("pdf")
    image, _ = put("png")
    with closing(db.connect()) as conn, db.tx(conn, "alice"):
        conn.execute("INSERT INTO sources (id,kind,title,origin,atoms_json,owner_id,snapshot_hash,"
                     "blob_key,blob_bytes) VALUES ('s','pdf','fixture','upload','[]','alice',?,?,128)",
                     (snapshot, pdf))
        conn.execute("INSERT INTO nodes (id,user_id,source_id,ordinal,concept_key,body,next_review_at)"
                     " VALUES ('n','alice','s',0,'fixture','','2026-01-01')")
        conn.execute("INSERT INTO annotations (id,user_id,node_id,anchor_json,image_key,image_bytes,"
                     "client_id,created_at) VALUES ('a','alice','n','{}',?,128,'c','2026-01-01')", (image,))
        usage.adjust(conn, "alice", 256)
    return tenant


def probe():
    """Invoked via docker exec inside the isolated network, trusting only its temporary CA."""
    settings = json.load(sys.stdin)
    tls = ssl.create_default_context(cadata=settings["ca"])
    host, tickets = settings["host"], settings["tickets"]
    with httpx.Client(base_url="https://" + host, verify=tls, trust_env=False) as client:
        ready(client, settings["backend"])
        assets, sw = check_static(client)
        check_documents(client, tickets)
        check_ws(client, host, tls, tickets)
    print(json.dumps({"assets": assets, "sw": sw, "tenant": seed_objects()}))


def docker(*args, env=None, data=None, timeout=120, raw=False):
    result = subprocess.run(["docker", *args], cwd=ROOT, input=data, text=True, capture_output=True,
                            timeout=timeout, env={**os.environ, **(env or {})})
    if result.returncode:
        if args[0] == "exec":
            # Don't forward remote traceback, arguments, query strings or environment.
            last = result.stderr.strip().splitlines()[-1:] or [""]
            reason = last[0] if last[0].startswith("RuntimeError: ") else "container command failed"
            raise RuntimeError(reason)
        raise RuntimeError(f"docker {args[0]}: " + result.stderr[-1200:])
    if raw:
        return result.stdout
    return (result.stdout + (result.stderr if args[0] == "logs" else "")).strip()


def start(stack, network, image, *options, env=None):
    variables = [arg for key in (env or {}) for arg in ("-e", key)]
    container = docker("run", "-d", "--network", network, *options, *variables, image, env=env)
    stack.callback(docker, "rm", "-fv", container)
    return container


def wait_exec(container, *command):
    for _ in range(60):
        try:
            return docker("exec", container, *command)
        except RuntimeError:
            time.sleep(0.5)
    raise RuntimeError(f"readiness timeout for {command[0]}")


def run_tools(app, backend):
    def run(name, *args):
        result = json.loads(docker("exec", app, "python", f"scripts/{name}.py", *args))
        require(result["ok"] is True, f"{name} reported drift")
        return result

    report = run("reconcile_library_blobs")
    totals = report["totals"]
    require(totals["files"] == 2 and totals["volume_bytes"] == 256 and len(report["users"]) == 2
            and totals["storage_bytes"] == 256 + usage.size(BODY), "object/tenant accounting")
    if backend == "sqlite":
        backup = run("backup_restore_v3", "backup", "--output", "/data/backup")
        digest = backup["manifest_sha256"]
        require(backup["files"] == 2 and len(backup["tables"]) == 8
                and backup["tables"]["documents"] == 1, "incomplete SQLite backup")
        require(run("backup_restore_v3", "verify", "/data/backup", "--sha256", digest) == backup,
                "independent restore verification failed")
        restored = run("backup_restore_v3", "restore", "/data/backup", "--target", "/data/restore",
                       "--sha256", digest)
        require(restored == backup, "restore readback")
        require(run("reconcile_library_blobs", "--db", "/data/restore/lumina.sqlite3",
                    "--library", "/data/restore/library") == report, "restored reconciliation changed")
        print(f"  SQLite backup -> temporary verify -> restore -> reconcile, rows {backup['tables']}")
    return totals


def check_logs(containers, forbidden):
    app, proxy, pg = (docker("logs", container) for container in containers)
    require(DOCS in app and "/ws/tutor" in app and "Traceback" not in app, "missing/broken application logs")
    require(DOCS in proxy and "/ws/tutor" in proxy and '"status":101' in proxy, "missing proxy access logs")
    require("ready to accept connections" in pg, "missing PG logs")
    for log in (app, proxy, pg):
        require(not any(value in log for value in forbidden), "secret, object key or ticket in Docker logs")


def exercise(image, network, pg, password, backend):
    secret = secrets.token_urlsafe(36)
    expiry = int(time.time()) + 180
    tickets = {uid: tokens.sign_hs256({"sub": uid, "exp": expiry}, secret) for uid in ("alice", "bob")}
    tickets["expired"] = tokens.sign_hs256({"sub": "alice", "exp": 1}, secret)
    tickets["future"] = tokens.sign_hs256({"sub": "alice", "nbf": expiry, "exp": expiry + 60}, secret)
    tickets["invalid"] = tokens.sign_hs256({"sub": "alice", "exp": expiry}, secret + "wrong")
    env = {"LUMINA_JWT_SECRET": secret}
    if backend == "postgres":
        env["LUMINA_DATABASE_URL"] = f"postgresql://postgres:{password}@pg:5432/lumina"
    mounts = [arg for script in SCRIPTS for arg in ("-v", f"{ROOT}/scripts/{script}.py:/app/scripts/{script}.py:ro")]
    host = "study.internal"
    with ExitStack() as stack:
        app = start(stack, network, image, "--network-alias", "app", "--read-only", "--tmpfs", "/tmp",
                    "--cap-drop", "ALL", "--security-opt", "no-new-privileges", "-v", "/data", *mounts, env=env)
        proxy = start(stack, network, CADDY, "--network-alias", host,
                      "-v", f"{ROOT}/deploy/Caddyfile:/etc/caddy/Caddyfile:ro",
                      env={"LUMINA_HOST": host, "LUMINA_UPSTREAM": "app:8000"})
        ca = wait_exec(proxy, "cat", "/data/caddy/pki/authorities/local/root.crt")
        print("Caddy", docker("exec", proxy, "caddy", "version").split()[0], host, flush=True)
        if docker("exec", app, "sh", "-c", "test ! -f web/dist/sw.js || echo present"):
            script = docker("exec", app, "cat", "web/dist/sw.js", raw=True)
            docker("exec", "-i", proxy, "sh", "-c", "mkdir -p /srv/lumina && cat >/srv/lumina/sw.js",
                   data=script)
        settings = {"backend": backend, "ca": ca, "tickets": tickets, "host": host}
        result = json.loads(docker("exec", "-i", app, "python", "-c",
                                   "from scripts.verify_v3_docker_ops import probe; probe()",
                                   data=json.dumps(settings)))
        print(f"{backend}: HTTPS /health 8 jwt, documents 401/201/200/404, private no-store,"
              f" WSS 101/1008, assets {result['assets']}, sw.js {result['sw']}", flush=True)
        totals = run_tools(app, backend)
        check_logs((app, proxy, pg), [secret, password, "token=", *tickets.values(), result["tenant"]])
        print(f"  reconcile {totals}, app/proxy/PG logs clean", flush=True)


def main():
    print(datetime.now(timezone.utc).isoformat(), "Docker", docker("version", "--format", "{{.Server.Version}}"),
          "building deploy/Dockerfile", flush=True)
    image = docker("build", "-q", "-f", "deploy/Dockerfile", ".", timeout=900)
    print(image, flush=True)
    with ExitStack() as stack:
        network = docker("network", "create", "--internal", "lumina-ops-" + secrets.token_hex(6))
        stack.callback(docker, "network", "rm", network)
        password = secrets.token_urlsafe(30)
        pg = start(stack, network, PG, "--network-alias", "pg",
                   "-v", f"{ROOT}/deploy/postgres_init.sql:/docker-entrypoint-initdb.d/10-lumina.sql:ro",
                   env={"POSTGRES_PASSWORD": password, "POSTGRES_DB": "lumina"})
        wait_exec(pg, "pg_isready", "-h", "127.0.0.1", "-U", "postgres", "-d", "lumina")
        version = docker("exec", pg, "psql", "-U", "postgres", "-d", "lumina", "-Atc",
                         "SHOW server_version; SELECT count(*) FROM pg_tables WHERE schemaname='public'")
        require(version.startswith("15.") and version.endswith("\n8"), "expected fresh PostgreSQL 15, 8 tables")
        print("PostgreSQL", version.splitlines()[0], "8 initial tables", flush=True)
        for backend in ("sqlite", "postgres"):
            exercise(image, network, pg, password, backend)
    print("PASS, temporary containers, anonymous volumes and network removed")


if __name__ == "__main__":
    main()
