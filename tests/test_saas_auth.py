"""The production gate precedes body parsing, DB connections and pending stores."""

import base64
import copy
import hmac
import json
import os
import subprocess
import sys
import time
from contextlib import closing
from urllib.parse import urlencode

import pytest
from fastapi.testclient import TestClient
from starlette.websockets import WebSocketDisconnect

from conftest import COURSE, upstream
from lumina import app, db, notes, reviews, tokens

SECRET = "local-only-0123456789abcdef-0123456789abcdef"
SPOOF = {"X-User-Id": "victim"}


def issue(sub="alice", **claims):
    return tokens.sign_hs256({"sub": sub, "exp": time.time() + 300, **claims}, SECRET)


def auth(sub="alice"):
    return {"Authorization": f"Bearer {issue(sub)}"}


def raw_token(header, payload):
    """Use an independent encoder to exercise *correctly signed* malformed JWTs."""
    def encode(raw):
        return base64.urlsafe_b64encode(raw).rstrip(b"=")

    data = encode(header) + b"." + encode(payload)
    return (data + b"." + encode(hmac.digest(SECRET.encode(), data, "sha256"))).decode()


@pytest.fixture
def secured(monkeypatch, tmp_path):
    monkeypatch.setenv("LUMINA_JWT_SECRET", SECRET)
    monkeypatch.setenv("LUMINA_DB", str(tmp_path / "auth.sqlite3"))
    dist = tmp_path / "dist"
    (dist / "assets").mkdir(parents=True)
    for name in ("index.html", "assets/index.js", "manifest.webmanifest", "favicon.svg"):
        (dist / name).write_text("fixture")
    monkeypatch.setattr(app, "_DIST", dist)
    with TestClient(app.create_app()) as client:
        yield client


@pytest.mark.parametrize("sub", [None, 123, [], {}, "", " ", "a\n", "a b", "a/b", "a\0b", "x" * 129])
def test_subject_boundary(sub):
    assert tokens.verify_hs256(issue(sub), SECRET) is None


@pytest.mark.parametrize("exp", [None, False, "4102444800", [], {}, 0, -1, float("inf"), float("nan"), 10**310])
def test_expiration_boundary(exp):
    payload = json.dumps({"sub": "alice", "exp": exp}).encode()
    assert tokens.verify_hs256(raw_token(b'{"alg":"HS256"}', payload), SECRET) is None


def test_validity_interval_and_distinct_signing_keys(monkeypatch):
    monkeypatch.setattr(tokens.time, "time", lambda: 100)
    sub = "x" * 128
    token = issue(sub, exp=100.25, nbf=100)
    assert tokens.verify_hs256(token, SECRET) == sub
    assert tokens.verify_hs256(token, "wrong") is None
    assert tokens.verify_hs256(issue(exp=100), SECRET) is None
    assert tokens.verify_hs256(issue(nbf=101), SECRET) is None


@pytest.mark.parametrize("header", [
    b'{"alg":"none"}', b'{"alg":"RS256"}', b'{"alg":"HS384"}', b'{"alg":"hs256"}',
    b'{"alg":"none","alg":"HS256"}', b'{"alg":"HS256","crit":["custom"]}', b"[]", b"\xff",
])
def test_algorithm_pinned_even_with_matching_mac(header):
    token = raw_token(header, b'{"sub":"alice","exp":4102444800}')
    assert tokens.verify_hs256(token, SECRET) is None


@pytest.mark.parametrize("payload", [
    b'{"sub":"alice"}', b'{"exp":4102444800}', b'[]', b'{', b'\xff',
    b'{"sub":"a","sub":"b","exp":4102444800}', b"[" * 2000 + b"]" * 2000,
])
def test_malformed_signed_payload(payload):
    assert tokens.verify_hs256(raw_token(b'{"alg":"HS256"}', payload), SECRET) is None


def test_only_static_resources_and_health_are_public(secured):
    for path in ("/", "/manifest.webmanifest", "/favicon.svg", "/favicon.ico", "/assets/index.js"):
        assert secured.get(path).raise_for_status().text == "fixture"
    assert secured.get("/health").json()["auth_mode"] == "jwt"
    for path, operations in secured.app.openapi()["paths"].items():
        if path != "/health":
            for method in operations:
                response = secured.request(method, path, headers=SPOOF)
                assert response.status_code == 401, (method, path)
                assert response.headers["WWW-Authenticate"] == "Bearer"
    for path in ("/assets-private", "/healthz", "/openapi.json", f"/me?token={issue()}"):
        assert secured.get(path).status_code == 401
    assert secured.post("/sources", content=b"{", headers={"Content-Type": "application/json"}).status_code == 401


def test_invalid_credentials_never_open_database(secured, monkeypatch):
    monkeypatch.setattr(db, "connect", lambda: pytest.fail("unauthenticated DB connection"))
    good = issue()
    head, payload, signature = good.split(".")
    tampered = f"{head}.{issue('victim').split('.')[1]}.{signature}"
    for token in (None, "", "a.b", "a.b.c.d", f"{head}.{payload}.", good + "=", tampered, issue(""), issue(exp=1),
                  raw_token(b'{"alg":"none"}', b'{"sub":"a","exp":4102444800}')):
        headers = SPOOF if token is None else {**SPOOF, "Authorization": f"Bearer {token}"}
        assert secured.get("/me", headers=headers).status_code == 401
        query = {"user_id": "victim"}
        if token is not None:
            query["token"] = token
        with secured.websocket_connect("/ws/tutor?" + urlencode(query), headers=SPOOF.copy()) as ws:
            with pytest.raises(WebSocketDisconnect) as err:
                ws.receive_json()
            assert err.value.code == 1008
    assert not reviews._SESSIONS and not notes._PREVIEWS
    assert secured.get("/health").json()["active_ws_connections"] == 0


def test_ambiguous_credentials_rejected(secured):
    headers = [*auth().items(), *auth("bob").items()]
    assert secured.get("/me", headers=headers).status_code == 401
    assert secured.get("/me", headers={"Authorization": f"Basic {issue()}"}).status_code == 401
    for url, headers in [(f"/ws/tutor?token={issue()}", auth("bob")),
                         (f"/ws/tutor/x?token={issue()}&token={issue('bob')}", {})]:
        with secured.websocket_connect(url, headers=headers) as ws:
            assert ws.receive()["code"] == 1008


def test_subject_overrides_every_spoof_and_counts_each_socket(secured):
    assert secured.get("/me", headers=auth()).json()["user_id"] == "alice"
    headers = [*auth().items(), *SPOOF.items(), ("X-User-Id", "bob")]
    assert secured.get("/me", headers=headers).json()["user_id"] == "alice"
    source = secured.post("/courses/import", json=COURSE, headers=headers).raise_for_status().json()
    node = source["nodes"][0]["node_id"]
    assert "asymptote" in secured.get("/export/markdown", headers=headers).text
    assert secured.get(f"/nodes/{node}", headers=auth("bob")).status_code == 404

    def active():
        return secured.get("/health").json()["active_ws_connections"]

    with secured.websocket_connect(f"/ws/tutor?token={issue()}&user_id=victim", headers=SPOOF.copy()) as ws:
        assert active() == 1
        with secured.websocket_connect("/ws/tutor/x?user_id=victim", headers={**auth(), **SPOOF}):
            assert active() == 2
        assert active() == 1
        ws.send_json({"session_id": "s", "turn_id": "t", "seq": 1, "ts_ms": 1, "type": "text_selected",
                      "payload": {"node_id": node, "selection": "asymptote"}})
        assert ws.receive_json()["payload"]["node_id"] == node
    assert active() == 0
    with closing(db.connect()) as conn:
        assert {r["id"] for r in conn.execute("SELECT id FROM users")} == {"alice", "bob"}


def test_signed_subject_scopes_native_subtitles_in_tutor_prompt(secured, monkeypatch):
    text = json.dumps({"body": [{"from": 420, "to": 560, "content": "反向传播：私有例题"}]})
    source = secured.post("/courses/import", headers={**auth(), **SPOOF},
                          json={"kind": "course", "text": text}).raise_for_status().json()
    calls = upstream(monkeypatch, "好", "好")
    for subject in ("alice", "bob"):
        with secured.websocket_connect(f"/ws/tutor?token={issue(subject)}&user_id=alice") as ws:
            frame = {"session_id": "s", "turn_id": "t", "ts_ms": 1}
            ws.send_json({**frame, "seq": 1, "type": "player_paused",
                          "payload": {"source_id": source["source_id"], "position_sec": 425}})
            ws.send_json({**frame, "seq": 2, "type": "user_utterance",
                          "payload": {"text": "链式法则怎么用？", "seconds": 1}})
            while not (payload := ws.receive_json()["payload"]).get("final"):
                pass
            assert "error" not in payload
        system, user = calls[-1]["messages"]
        assert ("[t=07:00]" in system["content"]) == (subject == "alice")
        assert ("私有例题" in user["content"]) == (subject == "alice")
        assert secured.get("/me", headers=auth(subject)).json()["voice_used_sec"] == 1


def test_health_is_database_free_even_during_disconnect(secured, monkeypatch):
    with secured.websocket_connect("/ws/tutor/s", headers=auth()) as ws:
        monkeypatch.setattr(db, "connect", lambda: pytest.fail("health opened the database"))
        assert secured.get("/health").json()["active_ws_connections"] == 1
        ws.close(code=1001)
    assert secured.get("/health").json()["active_ws_connections"] == 0


def test_spoofs_preserve_both_pending_stores(secured):
    headers = auth("B")
    source = secured.post("/sources", headers=headers, json=COURSE).json()
    node = source["nodes"][0]["node_id"]
    assert secured.post(f"/nodes/{node}/diff", headers=headers, json={"selection": "value"}).is_success
    assert secured.post("/reviews/voice", headers=headers).status_code == 201
    stores = (notes._PREVIEWS, reviews._SESSIONS)
    before = copy.deepcopy(stores)
    assert all(len(store) == 1 for store in before)
    for i in range(20):
        spoof = {"X-User-Id": f"fake-{i}"}
        assert secured.post("/reviews/voice", headers=spoof).status_code == 401
        assert secured.post(f"/nodes/{node}/diff", json={"selection": "x"}, headers=spoof).status_code == 401
    assert stores == before


def test_blank_config_cannot_enable_header_fallback(secured, monkeypatch):
    monkeypatch.setenv("LUMINA_JWT_SECRET", "")
    with TestClient(app.create_app()) as client:
        assert client.get("/me", headers=SPOOF).status_code == 401
        assert client.get("/health").json()["auth_mode"] == "jwt"


def test_dev_minter():
    command = [sys.executable, "scripts/mint_dev_token.py", "alice"]
    env = {**os.environ, "LUMINA_JWT_SECRET": SECRET}
    result = subprocess.run(command, env=env, capture_output=True, text=True, check=True)
    assert SECRET not in result.stdout and not result.stderr
    assert tokens.verify_hs256(result.stdout.strip(), SECRET) == "alice"
    for secret, args in [("", []), (SECRET, ["--ttl", "0"]), (SECRET, ["--ttl", "3601"])]:
        bad = subprocess.run(command + args, env={**env, "LUMINA_JWT_SECRET": secret}, capture_output=True)
        assert bad.returncode and not bad.stdout and SECRET.encode() not in bad.stderr
