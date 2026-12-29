"""Boundary, concurrency and lifetime regressions against the v1 API."""

import hashlib
import json
import socket
import threading
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager

import pytest
from conftest import A, B, COURSE, import_course

from lumina import adapters, courses, db, notes, reviews


@pytest.mark.parametrize("url", [
    "http://[::1]", "https://[0:0:0:0:0:0:0:1]:443", "http://[::ffff:127.0.0.1]",
    "http://[::ffff:7f00:1]", "http://[::ffff:10.1.2.3]", "http://[fe80::1%25en0]",
    "http://[::]", "http://[ff02::1]", "http://[fec0::1]", "https://100.64.0.1", "http://sub.LOCALHOST.",
    "http://127.1", "http://2130706433", "http://0x7f000001", "http://0177.0.0.1",
    "http://0x7f.0.0.1", "http://127.000.000.001.", "http://１２７。０。０。１",
    "http://%31%32%37.0.0.1", "http://[::1", "https://example.com:65536",
    "http://example.com:bad", "http://example.com:0", "https://bad host/",
    "https://user@example.com/path",
    "http://", "file:///tmp/course", "ftp://example.com/x", "javascript:void(0)", "data:,hello",
])
def test_bad_public_urls_fail_before_cache(client, url):
    response = client.post("/sources", headers=A, json={"kind": "course", "url": url})
    assert response.status_code == 422 and response.json()["detail"]
    with pytest.raises(adapters.UrlRejected):
        adapters.validate_public_url(url)
    with pytest.raises(adapters.UrlRejected):
        adapters.guard_public_url(url)
    with pytest.raises(adapters.UrlRejected):
        courses.normalize_url(url)


@pytest.mark.parametrize("url,canonical", [
    ("  HTTPS://EXAMPLE.COM.:443#ignored ", "https://example.com/"),
    ("http://ExAmPle.Com:80?Q=Z#t=2", "http://example.com/?Q=Z"),
    ("HTTP://example.com:8080/课程?a=1", "http://example.com:8080/课程?a=1"),
    ("https://[2001:4860:4860:0:0:0:0:8888]:443", "https://[2001:4860:4860::8888]/"),
    ("https://[::ffff:808:808]:443", "https://[::ffff:8.8.8.8]/"),
    ("http://Example.COM:443", "http://example.com:443/"),
])
def test_normalization_deduplicates_exactly(client, url, canonical):
    assert courses.normalize_url(url) == (canonical, hashlib.sha256(canonical.encode()).hexdigest())
    assert courses.normalize_url(canonical + "X")[1] != courses.normalize_url(url)[1]
    first = import_course(client, url=url).json()
    second = import_course(client, headers=B, url=canonical, text=None).json()
    assert second["cache_hit"] and first["source_id"] == second["source_id"]
    assert first["nodes"][0]["node_id"] != second["nodes"][0]["node_id"]


def test_resolution_checks_every_result(monkeypatch):
    results = [(None, None, None, "", (ip, 443)) for ip in ("8.8.8.8", "::ffff:127.0.0.1")]
    monkeypatch.setattr(socket, "getaddrinfo", lambda *a, **kw: results)
    with pytest.raises(adapters.UrlRejected):
        adapters.guard_public_url(COURSE["url"], resolve=True)


@pytest.mark.parametrize("upgrade", [False, True])
def test_concurrent_public_compilation_first_result_wins(client, monkeypatch, upgrade):
    if upgrade:
        assert not import_course(client, text=None).json()["compiled"]
    barrier = threading.Barrier(2, timeout=5)
    original = courses.compile_atoms

    def racing_compile(*args):
        atoms = original(*args)
        barrier.wait()  # both requests observed an uncompiled or absent source
        return atoms

    monkeypatch.setattr(courses, "compile_atoms", racing_compile)
    with ThreadPoolExecutor(2) as pool:
        futures = [pool.submit(import_course, client, user, text=text, requires={"0": [text]})
                   for user, text in ((A, "alpha"), (B, "beta"))]
        responses = [future.result() for future in futures]
    assert sorted(r.status_code for r in responses) == ([200, 200] if upgrade else [200, 201])
    bodies = [r.json() for r in responses]
    assert bodies[0]["source_id"] == bodies[1]["source_id"]
    assert sum(body["cache_hit"] for body in bodies) == 1
    winner = next(body for body in bodies if not body["cache_hit"])["nodes"][-1]["body"]
    for user, body in zip((A, B), bodies):
        assert body["nodes"][-1]["body"] == winner
        assert client.get("/graph", headers=user).json()["edges"][0]["prereq_key"] == winner


@pytest.mark.parametrize("kind", ["text", "markdown"])
def test_private_text_cannot_populate_public_cache(client, kind):
    assert import_course(client, kind=kind, text="personal").status_code == 422
    link = import_course(client, headers=B, text=None).json()
    assert not link["compiled"] and "personal" not in str(link)


def test_cache_hit_cannot_replace_another_users_manifest(client):
    sid = import_course(client).json()["source_id"]
    hit = import_course(client, headers=B, vod_manifest_url="https://other.example.com/alt").json()
    plan = client.get(f"/sources/{sid}/plan", headers=A).json()
    assert plan["vod_manifest_url"] == hit["vod_manifest_url"] == COURSE["vod_manifest_url"]


def private(client, user, word):
    response = client.post("/sources", headers=user, json={"kind": "text", "text": f"[0-8] {word}"})
    assert response.status_code == 201
    return response.json()["nodes"][0]


@pytest.mark.parametrize("owner,other", [(A, B), (B, A)])
def test_private_ids_are_tenant_scoped(client, owner, other):
    own = private(client, owner, "saffron")
    foreign = private(client, other, "celadon")
    node, source = own["node_id"], own["source_id"]
    path, peer = f"/nodes/{node}", f"/nodes/{foreign['node_id']}"
    entry = {"quote": "quote", "text": "annotatedword"}
    annotation = client.post(path + "/annotations", headers=owner, json=entry).json()
    preview = client.post(path + "/diff", headers=owner, json={"selection": "private"}).json()
    accept = {"preview_id": preview["preview_id"]}
    session = client.post("/reviews/voice", headers=owner).json()
    rate = {"session_id": session["session_id"], "transcript": "saffron", "seconds": 2}
    before = client.get(path, headers=owner).json()
    for method, endpoint, data in [
        ("GET", path, None), ("PATCH", path, {"body": "wrong"}),
        ("POST", path + "/annotations", entry),
        ("DELETE", path + "/annotations/" + annotation["id"], None),
        ("DELETE", peer + "/annotations/" + annotation["id"], None),
        ("POST", path + "/diff", {"selection": "wrong"}),
        ("POST", path + "/diff/accept", accept), ("POST", peer + "/diff/accept", accept),
        ("POST", f"/reviews/{node}/rate", {"rating": 4}),
        ("POST", f"/reviews/{node}/rate", rate),
        ("POST", f"/reviews/{foreign['node_id']}/rate", rate),
        ("GET", f"/sources/{source}/preflight", None), ("GET", f"/sources/{source}/plan", None),
    ]:
        response = client.request(method, endpoint, headers=other, json=data)
        assert response.status_code == 404 and response.json()["detail"], endpoint
    for term in ("saffron", "annotatedword"):
        assert client.get("/search", headers=other, params={"q": term}).json()["hits"] == []
        assert client.get("/search", headers=owner, params={"q": term}).json()["hits"][0]["node_id"] == node
    assert client.get(path, headers=owner).json() == before
    assert client.get(peer, headers=other).json() == foreign
    for user in (owner, other):
        assert client.get("/me", headers=user).json()["voice_used_sec"] == 0
        assert client.get("/reviews/summary", headers=user).json()["review_count"] == 0
    # Failed foreign attempts cannot consume the owner's pending work.
    assert client.post(path + "/diff/accept", headers=owner, json=accept).json()["body"].endswith(preview["append"])
    assert client.post(f"/reviews/{node}/rate", headers=owner, json=rate).status_code == 200


def test_unicode_and_special_characters_round_trip(client):
    value = "O'Reilly \"quoted\" %_\\ <tag>&\x00 café e\u0301 你好 👩🏽‍💻 📚" + "长" * 65536
    node = private(client, A, value)
    assert node["body"] == value
    path = "/nodes/" + node["node_id"]
    assert client.patch(path, headers=A, json={"body": value + "!"}).json()["body"] == value + "!"
    entry = {"quote": value[:20], "text": value}
    assert client.post(path + "/annotations", headers=A, json=entry).status_code == 201
    assert client.get(path, headers=A).json()["annotations"][0]["text"] == value
    hits = client.get("/search", headers=A, params={"q": "é 你好 👩🏽‍💻"}).json()["hits"]
    assert [h["node_id"] for h in hits] == [node["node_id"]]


@pytest.mark.parametrize("text", [
    "[-1-3] 负开始", "[0--2] 负结束", "[2-1] 倒序", "[3-3] 空区间",
    "[0-3] 甲\n[2-4] 乙", "[3-4] 甲\n\n正文\n\n[0-2] 乙", "[0-1.5] 小数",
    f"[0-{2**63}] 溢出", "[0-" + "9" * 5000 + "] 过长",
], ids=["negative-start", "negative-end", "reversed", "empty", "overlap", "order", "fraction", "overflow", "long"])
def test_invalid_subtitle_ranges_are_atomic(client, text):
    response = import_course(client, text=text)
    assert response.status_code == 422 and response.json()["detail"]
    assert client.get("/graph", headers=A).json() == {"nodes": [], "edges": []}
    assert import_course(client).status_code == 201


def test_invalid_inputs_do_not_silently_change_state(client):
    node = private(client, A, "test")
    for query in ("", "   ", "\n\t", "\u3000"):
        assert client.get("/search", headers=A, params={"q": query}).status_code == 422
    assert client.get("/search", headers=A).status_code == 422
    for start, end in ((-1, 1), (4, 1)):
        anchors = {"start_sec": start, "end_sec": end}
        assert import_course(client, **anchors).status_code == 422
        assert client.patch("/nodes/" + node["node_id"], headers=A, json={"body": "new", **anchors}).status_code == 422
    sid = client.post("/reviews/voice", headers=A).json()["session_id"]
    rate = {"session_id": sid, "transcript": "test", "seconds": 2**63}
    assert client.post(f"/reviews/{node['node_id']}/rate", headers=A, json=rate).status_code == 422
    assert client.get("/nodes/" + node["node_id"], headers=A).json() == node


def frame(sid, seq, event, **payload):
    return {"v": 1, "session_id": sid, "turn_id": str(seq), "seq": seq, "ts_ms": 1,
            "type": event, "payload": payload}


def test_ws_query_user_cannot_read_other_context_or_preview(client):
    a = private(client, A, "saffron")
    b = private(client, B, "celadon")
    sid = client.post("/reviews/voice", headers=A).json()["session_id"]
    # A tutor sid is a client-chosen correlation ID, never a grant to read A's material.
    with client.websocket_connect(f"/ws/tutor/{sid}?user_id=B") as ws:
        ws.send_json(frame(sid, 1, "player_paused", position_sec=1, source_id=a["source_id"]))
        ws.send_json(frame(sid, 2, "text_selected", node_id=a["node_id"], selection="other"))
        ws.send_json(frame(sid, 3, "user_utterance", text="继续", seconds=1, seek_node_id=a["node_id"]))
        deltas = []
        while True:
            msg = ws.receive_json()
            assert msg["turn_id"] == "3" and msg["type"] not in {"player_seek", "note_diff_preview"}
            if msg["type"] == "tutor_reply":
                deltas.append(msg["payload"]["delta"])
                if msg["payload"]["final"]:
                    break
        assert "saffron" not in "".join(deltas) and "继续" in "".join(deltas)
        ws.send_json(frame(sid, 4, "text_selected", node_id=b["node_id"], selection="own"))
        preview = ws.receive_json()
        assert preview["type"] == "note_diff_preview" and preview["payload"]["node_id"] == b["node_id"]
    assert ("B", a["node_id"]) not in notes._PREVIEWS
    assert client.get("/me", headers=A).json()["voice_used_sec"] == 0
    assert client.get("/me", headers=B).json()["voice_used_sec"] == 1


def test_ws_malformed_frames_and_overflow_do_not_close_or_charge(client):
    own = private(client, A, "anchor")
    with client.websocket_connect("/ws/tutor/s?user_id=A") as ws:
        for raw in ("{", "[]", "null", "", '{"v":1}', "x" * 15361):
            ws.send_text(raw)
        ws.send_bytes(b"invalid binary frame")
        ws.send_json(frame("other", 1, "user_utterance", text="wrong sid", seconds=3))
        ws.send_json(frame("s", 2, "user_utterance", text="  ", seconds=3))
        for seq, value in enumerate((2**63, float("inf"), float("nan"), -1), 3):
            ws.send_text(json.dumps(frame("s", seq, "player_tick", position_sec=value, source_id=own["source_id"])))
        ws.send_json(frame("s", 7, "user_utterance", text="过长", seconds=2**63))
        invalid = ws.receive_json()
        assert invalid["turn_id"] == "7" and invalid["payload"]["error"] == "invalid_seconds"
        ws.send_json(frame("s", 8, "user_utterance", text="你好🌱", seconds=1))
        first = ws.receive_json()
        assert first["turn_id"] == "8" and first["type"] == "avatar_emotion"
    assert client.get("/me", headers=A).json()["voice_used_sec"] == 1


@pytest.mark.parametrize("operation", ["patch", "rate"])
def test_concurrent_writers_receive_their_own_result(client, monkeypatch, operation):
    node = private(client, A, "initial")["node_id"]
    original = db.tx
    committed = threading.Barrier(2, timeout=5)

    @contextmanager
    def interleaved(conn, uid):
        with original(conn, uid):
            yield conn
        committed.wait()  # both transactions committed before either handler can return

    monkeypatch.setattr(db, "tx", interleaved)

    def write(value):
        if operation == "patch":
            result = client.patch(f"/nodes/{node}", headers=A, json={"body": str(value)}).json()
            return int(result["body"])
        result = client.post(f"/reviews/{node}/rate", headers=A, json={"rating": value}).json()
        return result["node"]["last_rating"]

    with ThreadPoolExecutor(2) as pool:
        assert list(pool.map(write, [1, 4])) == [1, 4]


def pending_pair(client, node, headers=A):
    sid = client.post("/reviews/voice", headers=headers).json()["session_id"]
    diff = client.post(f"/nodes/{node}/diff", headers=headers, json={"selection": "pending"}).json()
    return sid, diff["preview_id"]


def consume_pair(client, node, pair, expected, headers=A):
    sid, pid = pair
    rate = {"session_id": sid, "transcript": "test", "seconds": 1}
    assert client.post(f"/reviews/{node}/rate", headers=headers, json=rate).status_code == expected
    assert client.post(f"/nodes/{node}/diff/accept", headers=headers, json={"preview_id": pid}).status_code == expected


@pytest.mark.parametrize("capacity", [1024, 65])
def test_user_capacity_evicts_own_oldest_before_global_limit(client, monkeypatch, capacity):
    # Also exercise both limits at once, with B as the global eviction candidate.
    assert db.PENDING_LIMIT == 1024
    monkeypatch.setattr(db, "PENDING_LIMIT", capacity)
    b = private(client, B, "keep")["node_id"]
    active = pending_pair(client, b, B)
    nodes = client.post("/sources", headers=A, json={
        "kind": "text", "text": "\n\n".join(f"node {i}" for i in range(100)),
    }).json()["nodes"]
    assert len(nodes) == 100
    pairs = [(n["node_id"], pending_pair(client, n["node_id"])) for n in nodes]
    assert list(reviews._SESSIONS) == [active[0], *(sid for _, (sid, _) in pairs[-64:])]
    assert list(notes._PREVIEWS) == [("B", b), *(("A", node) for node, _ in pairs[-64:])]
    consume_pair(client, b, active, 200, B)
    consume_pair(client, *pairs[0], 404)


def test_abandoned_items_expire_on_lookup_and_on_insert(client, monkeypatch):
    node = private(client, A, "test")["node_id"]
    tick = 0
    monkeypatch.setattr(db, "monotonic", lambda: tick)
    old = pending_pair(client, node)
    tick += db.PENDING_TTL
    consume_pair(client, node, old, 404)
    assert not reviews._SESSIONS and not notes._PREVIEWS
    other = private(client, A, "other")["node_id"]
    abandoned = pending_pair(client, other)
    tick += db.PENDING_TTL
    fresh = pending_pair(client, node)
    assert abandoned[0] not in reviews._SESSIONS and ("A", other) not in notes._PREVIEWS
    tick += db.PENDING_TTL - 1
    consume_pair(client, node, fresh, 200)
    consume_pair(client, node, fresh, 404)
    assert client.get("/me", headers=A).json()["voice_used_sec"] == 1


def test_capacity_evicts_oldest_and_replacing_preview_refreshes_it(client, monkeypatch):
    monkeypatch.setattr(db, "PENDING_LIMIT", 2)
    a, b, c = (private(client, A, word)["node_id"] for word in ("alpha", "beta", "gamma"))
    first = pending_pair(client, a)
    second = pending_pair(client, b)
    updated = pending_pair(client, a)
    newest = pending_pair(client, c)
    assert list(reviews._SESSIONS) == [updated[0], newest[0]]
    assert list(notes._PREVIEWS) == [("A", a), ("A", c)]
    consume_pair(client, a, first, 404)
    consume_pair(client, b, second, 404)
    consume_pair(client, a, updated, 200)
    consume_pair(client, c, newest, 200)


def test_busy_voice_meter_does_not_block_another_socket(client, monkeypatch):
    started, release = threading.Event(), threading.Event()
    original = db.connect

    def trace(sql):
        if sql.startswith("UPDATE users SET voice_used_sec"):
            started.set()
            release.wait(3)

    def traced_connect():
        conn = original()
        conn.set_trace_callback(trace)
        return conn

    monkeypatch.setattr(db, "connect", traced_connect)
    with client.websocket_connect("/ws/tutor/a?user_id=A") as a, client.websocket_connect("/ws/tutor/b?user_id=B") as b:
        def interrupt():
            a.send_json(frame("a", 1, "barge_in"))
            return a.receive_json()

        with ThreadPoolExecutor(2) as pool:
            try:
                pool.submit(b.send_json, frame("b", 1, "user_utterance", text="hi", seconds=1))
                assert started.wait(2)
                assert pool.submit(interrupt).result(timeout=1)["type"] == "interrupted"
            finally:
                release.set()
        assert b.receive_json()["type"] == "avatar_emotion"


@pytest.mark.parametrize("endpoint", ["http://127.0.0.1:8001", "http://10.1.2.3", "http://[::1]", "http://localhost"])
def test_subtitle_endpoint_must_remain_public(client, monkeypatch, endpoint):
    monkeypatch.setenv("LUMINA_SUBTITLE_ENDPOINT", endpoint)
    monkeypatch.setattr(socket, "getaddrinfo", lambda *a, **k: pytest.fail("reject before DNS or I/O"))
    assert import_course(client, text=None).status_code == 422
    assert client.get("/graph", headers=A).json() == {"nodes": [], "edges": []}
