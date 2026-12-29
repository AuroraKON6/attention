import sqlite3
import threading
from contextlib import closing
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime

from conftest import A, B, COURSE, import_course, private_note

from lumina import db, evidence, library, reviews


def parse_time(value):
    return datetime.strptime(value, "%Y-%m-%dT%H:%M:%S.%fZ")


def test_health_and_default_user(client):
    health = client.get("/health").raise_for_status().json()
    assert health.pop("uptime_sec") >= 0
    assert health == {"ok": True, "db_backend": "sqlite", "schema_tables": 8,
                      "auth_mode": "header-dev", "active_ws_connections": 0}
    assert client.get("/me").status_code == 422
    me = client.get("/me", headers=A).json()
    assert me["user_id"] == "A"
    assert me["plan"] == "free"
    assert me["voice_limit_sec"] == 600
    assert me["voice_used_sec"] == 0
    assert me["quota_month"] == "2026-01"
    assert me["avatar"]["persona"]["name"] == "Lumina"


def test_avatar_switch(client):
    avatar = {"vrm_url": "https://cdn.example/vrm/lumi.vrm", "voice_id": "voice-lumi",
              "persona": {"name": "Lumi", "style": "活泼、直接"}}
    response = client.patch("/me", headers=A, json={"avatar": avatar})
    assert response.status_code == 200
    assert response.json()["avatar"] == avatar
    assert client.get("/me", headers=A).json()["avatar"] == avatar
    assert client.patch("/me", headers=A, json={"avatar": {"vrm_url": "x"}}).status_code == 422


def test_private_markdown_import(client):
    response = private_note(client)
    assert response.status_code == 201
    body = response.json()
    assert body["origin"] == "provided"
    assert body["compiled"] is True
    assert body["cache_hit"] is False
    assert [node["ordinal"] for node in body["nodes"]] == [0, 1]
    assert all(node["start_sec"] is None for node in body["nodes"])
    assert all(node["health"] == "blindspot" for node in body["nodes"])


def test_source_needs_url_or_text_and_rejects_ssrf(client):
    assert client.post("/sources", headers=A, json={"kind": "text"}).status_code == 422
    assert client.post("/sources", headers=A,
                       json={"kind": "course", "url": "http://127.0.0.1/lesson"}).status_code == 422
    assert client.post("/sources", headers=A,
                       json={"kind": "course", "url": "file:///etc/passwd"}).status_code == 422
    assert client.post("/sources", headers=A,
                       json={"kind": "course", "url": "https://example.com/a",
                             "text": "极限：x"}).status_code == 201


def test_course_cache_sharing_and_isolated_nodes(client):
    first = import_course(client)
    assert first.status_code == 201
    body = first.json()
    assert body["origin"] == "provided"
    assert body["compiled"] is True and body["cache_hit"] is False
    assert [node["ordinal"] for node in body["nodes"]] == [0, 1, 2]
    assert body["vod_manifest_url"] == COURSE["vod_manifest_url"]

    again = import_course(client, url="HTTPS://Courses.Example.com:443/math/limits?lesson=1")
    assert again.status_code == 200
    assert again.json()["cache_hit"] is True
    assert again.json()["source_id"] == body["source_id"]
    assert [node["node_id"] for node in again.json()["nodes"]] == [
        node["node_id"] for node in body["nodes"]]

    other = import_course(client, headers=B, url="https://courses.example.com/math/limits?lesson=1",
                          text=None)
    assert other.status_code == 200
    shared = other.json()
    assert shared["cache_hit"] is True and shared["source_id"] == body["source_id"]
    assert {node["node_id"] for node in shared["nodes"]}.isdisjoint(
        {node["node_id"] for node in body["nodes"]})
    assert client.get(f"/nodes/{body['nodes'][0]['node_id']}", headers=B).status_code == 404


def test_private_sources_do_not_share_cache(client):
    one = private_note(client).json()
    two = private_note(client).json()
    assert one["source_id"] != two["source_id"]
    assert one["cache_hit"] is False and two["cache_hit"] is False


def test_link_note_then_upgrade(client):
    link = client.post("/sources", headers=A, json={
        "kind": "course", "url": "https://example.org/courses/linear-algebra"})
    assert link.status_code == 201
    body = link.json()
    assert body["compiled"] is False and body["origin"] == "link"
    assert [node["ordinal"] for node in body["nodes"]] == [-1]
    assert body["nodes"][0]["start_sec"] is None
    source_id = body["source_id"]
    assert client.get(f"/sources/{source_id}/plan", headers=A).json()["items"] == []

    upgraded = client.post("/sources", headers=A, json={
        "kind": "course", "url": "https://example.org/courses/linear-algebra",
        "text": "向量：有方向的量。\n\n矩阵：线性变换。"})
    assert upgraded.status_code == 200
    assert upgraded.json()["compiled"] is True and upgraded.json()["origin"] == "provided"
    assert [node["ordinal"] for node in upgraded.json()["nodes"]] == [-1, 0, 1]
    plan = client.get(f"/sources/{source_id}/plan", headers=A).json()
    assert [item["start_sec"] for item in plan["items"]] == [None, None]


def test_preflight_missing_weak_and_60_second_warmup(client):
    body = import_course(client).json()
    preflight = client.get(f"/sources/{body['source_id']}/preflight", headers=A).json()
    reasons = {gap["reason"] for gap in preflight["gaps"]}
    assert reasons == {"missing", "weak"}
    assert len(preflight["warmup"]) == 2
    assert sum(item["seconds"] for item in preflight["warmup"]) == 60
    assert preflight["warmup"][0]["concept_key"] == "概率论"
    assert preflight["warmup"][0]["hint"].startswith("先回忆")
    assert preflight["warmup"][1]["concept_key"] == "极限"
    assert "极限" in preflight["warmup"][1]["hint"]
    assert client.get("/sources/nope/preflight", headers=A).status_code == 404


def test_playback_modes(client):
    body = import_course(client).json()
    source_id = body["source_id"]
    default = client.get(f"/sources/{source_id}/plan", headers=A).json()
    explicit = client.get(f"/sources/{source_id}/plan", headers=A,
                          params={"playback_mode": "full"}).json()
    assert default == explicit
    assert default["playback_mode"] == "full"
    assert default["skip_ranges"] == []
    assert [item["start_sec"] for item in default["items"]] == [0, 30, 60]
    assert all(item["summary"] for item in default["items"])

    smart = client.get(f"/sources/{source_id}/plan", headers=A,
                       params={"playback_mode": "smart_skip"}).json()
    assert smart["skip_ranges"] == []
    assert len(smart["items"]) == 3

    digest = client.get(f"/sources/{source_id}/plan", headers=A,
                        params={"playback_mode": "digest"}).json()
    assert len(digest["items"]) == 3 and digest["skip_ranges"] == []
    assert client.get(f"/sources/{source_id}/plan", headers=A,
                      params={"playback_mode": "bogus"}).status_code == 422


def test_digest_dedupes_by_concept(client):
    body = client.post("/sources", headers=A, json={
        "kind": "text", "text": "极限：a。\n\n极限：b。\n\n导数：c。"}).json()
    digest = client.get(f"/sources/{body['source_id']}/plan", headers=A,
                        params={"playback_mode": "digest"}).json()
    assert [item["summary"] for item in digest["items"]] == ["极限：a。", "导数：c。"]


def test_live_note_l1_and_l3(client):
    body = import_course(client).json()
    node_id = body["nodes"][0]["node_id"]
    patched = client.patch(f"/nodes/{node_id}", headers=A, json={"body": "极限：改写的正文。vermillion"})
    assert patched.json()["body"] == "极限：改写的正文。vermillion"

    created = client.post(f"/nodes/{node_id}/annotations", headers=A,
                          json={"quote": "asymptote 局部", "text": "旁注：渐近线"})
    assert created.status_code == 201
    annotation = created.json()
    assert set(annotation) == {"id", "quote", "text"}
    assert client.get(f"/nodes/{node_id}", headers=A).json()["annotations"] == [annotation]
    assert client.delete(f"/nodes/{node_id}/annotations/{annotation['id']}",
                         headers=A).status_code == 204
    assert client.get(f"/nodes/{node_id}", headers=A).json()["annotations"] == []
    assert client.delete(f"/nodes/{node_id}/annotations/{annotation['id']}",
                         headers=A).status_code == 404

    before = client.get(f"/nodes/{node_id}", headers=A).json()["body"]
    preview = client.post(f"/nodes/{node_id}/diff", headers=A,
                          json={"selection": "切线是线性近似"}).json()
    assert preview["node_id"] == node_id and preview["append"].startswith("\n")
    assert client.get(f"/nodes/{node_id}", headers=A).json()["body"] == before
    accepted = client.post(f"/nodes/{node_id}/diff/accept", headers=A,
                           json={"preview_id": preview["preview_id"]}).json()
    assert accepted["body"] == before + preview["append"]
    assert client.post(f"/nodes/{node_id}/diff/accept", headers=A,
                       json={"preview_id": preview["preview_id"]}).status_code == 404
    assert client.get(f"/nodes/{node_id}", headers=A).json()["body"] == accepted["body"]
    assert client.get(f"/nodes/{node_id}", headers=B).status_code == 404


def test_graph_edges_health_and_isolation(client):
    body = import_course(client).json()
    atom0, atom1 = body["nodes"][0]["node_id"], body["nodes"][1]["node_id"]
    graph = client.get("/graph", headers=A).json()
    assert len(graph["nodes"]) == 3
    assert all(node["health"] == "blindspot" for node in graph["nodes"])
    edges = {(edge["to_id"], edge["prereq_key"]): edge["from_id"] for edge in graph["edges"]}
    assert edges[(atom1, "极限")] == atom0
    assert edges[(atom1, "概率论")] is None

    other = import_course(client, headers=B, url="https://courses.example.com/math/limits?lesson=1",
                          text=None).json()
    other_graph = client.get("/graph", headers=B).json()
    assert {edge["prereq_key"] for edge in other_graph["edges"]} == {"极限", "概率论"}
    assert other["nodes"][0]["body"] == body["nodes"][0]["body"]


def test_note_rating_schedule_preflight_and_smart_skip(client):
    body = import_course(client).json()
    atom0 = body["nodes"][0]["node_id"]
    due = client.get("/reviews/due", headers=A).json()["items"]
    assert any(item["node_id"] == atom0 and item["start_sec"] == 0 for item in due)

    rated = client.post(f"/reviews/{atom0}/rate", headers=A, json={"rating": 3}).json()
    assert rated["mode"] == "note" and rated["quality"] is None and rated["rating"] == 3
    node = rated["node"]
    assert node["health"] == "solid" and node["retrievability"] == 1.0
    assert (parse_time(node["next_review_at"]) - parse_time(node["last_review_at"])).days == 2
    assert node["stability"] == 2.3065

    due_after = client.get("/reviews/due", headers=A).json()["items"]
    assert all(item["node_id"] != atom0 for item in due_after)

    preflight = client.get(f"/sources/{body['source_id']}/preflight", headers=A).json()
    assert [gap["reason"] for gap in preflight["gaps"]] == ["missing"]
    assert len(preflight["warmup"]) == 1 and preflight["warmup"][0]["seconds"] == 60

    smart = client.get(f"/sources/{body['source_id']}/plan", headers=A,
                       params={"playback_mode": "smart_skip"}).json()
    # A self-rating alone is not proof: only an independent objective pass on the same material skips.
    assert smart["skip_ranges"] == [] and atom0 in {item["node_id"] for item in smart["items"]}
    plan = f"/sources/{body['source_id']}/plan"
    with closing(db.connect()) as conn, db.tx(conn, "A"):
        node = conn.execute("SELECT * FROM nodes WHERE id=?", (atom0,)).fetchone()
        source = conn.execute("SELECT * FROM sources WHERE id=?", (node["source_id"],)).fetchone()
        conn.execute("INSERT INTO review_logs (id,user_id,node_id,mode,rating,reviewed_at,evidence_json)"
                     " VALUES (?,?,?,?,?,?,?)", ("rl_proof", "A", atom0, "note", 3, db.fmt(db.now()),
                     evidence.build("strict_quiz", attempt_id="att_proof0001", request_sha256="0" * 64,
                                    raw_rating=3, sched_rating=3, assisted=False, hint_used=False,
                                    objective_pass=True, item_rev=library.snapshot(source))))
    smart = client.get(plan, headers=A, params={"playback_mode": "smart_skip"}).json()
    assert len(smart["skip_ranges"]) == 1
    skipped = smart["skip_ranges"][0]
    assert skipped["node_id"] == atom0 and skipped["start_sec"] == 0 and skipped["end_sec"] == 30
    assert skipped["matched_node_id"] == atom0 and skipped["reason"]
    assert atom0 not in {item["node_id"] for item in smart["items"]}

    other = import_course(client, headers=B, url="https://courses.example.com/math/limits?lesson=1",
                          text=None).json()
    other_smart = client.get(f"/sources/{other['source_id']}/plan", headers=B,
                             params={"playback_mode": "smart_skip"}).json()
    assert other_smart["skip_ranges"] == []


def test_voice_rating_quality_quota_and_summary(client):
    body = import_course(client).json()
    atom0 = body["nodes"][0]["node_id"]
    client.post(f"/reviews/{atom0}/rate", headers=A, json={"rating": 3})
    session = client.post("/reviews/voice", headers=A, json={"limit": 20})
    assert session.status_code == 201
    payload = session.json()
    assert payload["livekit_url"] is None and payload["livekit_token"] is None
    assert len(payload["script"]) == 2
    assert all({"source_id", "node_id", "start_sec", "prompt", "explanation"} <= set(item)
               for item in payload["script"])
    target = payload["script"][0]
    assert target["prompt"].startswith("请解释")
    note = client.get(f"/nodes/{target['node_id']}", headers=A).json()

    answered = client.post(f"/reviews/{target['node_id']}/rate", headers=A, json={
        "session_id": payload["session_id"], "transcript": note["body"], "seconds": 30})
    assert answered.status_code == 200
    result = answered.json()
    assert result["mode"] == "voice" and result["rating"] == 4 and result["quality"] == 1.0
    assert (parse_time(result["node"]["next_review_at"])
            - parse_time(result["node"]["last_review_at"])).days == 8
    assert client.get("/me", headers=A).json()["voice_used_sec"] == 30

    pending = payload["script"][1]
    before = client.get(f"/nodes/{pending['node_id']}", headers=A).json()["next_review_at"]
    overflow = client.post(f"/reviews/{pending['node_id']}/rate", headers=A, json={
        "session_id": payload["session_id"], "transcript": "不知道", "seconds": 600})
    assert overflow.status_code == 429
    after = client.get(f"/nodes/{pending['node_id']}", headers=A).json()["next_review_at"]
    assert after == before
    assert client.get("/me", headers=A).json()["voice_used_sec"] == 30

    summary = client.get("/reviews/summary", headers=A, params={"days": 7}).json()
    assert summary == {"days": 7, "review_count": 2, "distinct_nodes": 2,
                       "again_count": 0, "voice_count": 1}
    assert client.get("/reviews/summary", headers=B).json()["review_count"] == 0


def test_voice_rate_requires_pending_session(client):
    body = private_note(client).json()
    node_id = body["nodes"][0]["node_id"]
    session = client.post("/reviews/voice", headers=A).json()
    assert client.post(f"/reviews/{node_id}/rate", headers=A, json={
        "session_id": "missing", "transcript": "x", "seconds": 5}).status_code == 404
    assert client.post(f"/reviews/{node_id}/rate", headers=A, json={
        "session_id": session["session_id"], "transcript": "x", "seconds": 0}).status_code == 422
    assert client.post(f"/reviews/{node_id}/rate", headers=A,
                       json={"rating": 2, "transcript": "x"}).status_code == 422


def test_concurrent_voice_submission_charges_once(client):
    """Two real HTTP requests race: dependency setup, endpoint and teardown all run."""
    import_course(client)
    session = client.post("/reviews/voice", headers=A, json={"limit": 20}).json()
    target = session["script"][0]
    note = client.get(f"/nodes/{target['node_id']}", headers=A).json()
    body = {"session_id": session["session_id"], "transcript": note["body"], "seconds": 10}
    barrier = threading.Barrier(2)

    def submit():
        barrier.wait()
        return client.post(f"/reviews/{target['node_id']}/rate", headers=A, json=body)

    with ThreadPoolExecutor(max_workers=2) as pool:
        responses = [future.result() for future in [pool.submit(submit), pool.submit(submit)]]
    successes = [item for item in responses if item.status_code == 200]
    failures = [item for item in responses if item.status_code != 200]
    assert len(successes) == 1 and len(failures) == 1
    assert failures[0].status_code == 404 and failures[0].json()["detail"] == "session_not_found"
    assert (successes[0].json()["mode"], successes[0].json()["rating"]) == ("voice", 4)
    assert client.get("/me", headers=A).json()["voice_used_sec"] == 10
    summary = client.get("/reviews/summary", headers=A).json()
    assert (summary["review_count"], summary["voice_count"]) == (1, 1)
    stored = client.get(f"/nodes/{target['node_id']}", headers=A).json()
    assert stored["last_review_at"] == successes[0].json()["node"]["last_review_at"]
    assert stored["next_review_at"] == successes[0].json()["node"]["next_review_at"]


def _is_closed(conn) -> bool:
    try:
        conn.execute("SELECT 1")
    except sqlite3.ProgrammingError:
        return True
    return False


def test_high_concurrency_reads_are_200_and_close_every_connection(client, monkeypatch):
    """Cross-thread SQLite guard: 96 real HTTP reads, zero 500s, zero leaked conns."""
    import_course(client)
    created = []
    real_connect = db.connect

    def tracking_connect(path=None):
        conn = real_connect(path)
        created.append(conn)
        return conn

    monkeypatch.setattr(db, "connect", tracking_connect)

    def hit(index):
        path = "/reviews/due" if index % 2 == 0 else "/me"
        return client.get(path, headers=A).status_code

    with ThreadPoolExecutor(max_workers=16) as pool:
        codes = list(pool.map(hit, range(96)))
    assert codes == [200] * 96
    assert len(created) == 96
    assert all(_is_closed(conn) for conn in created)


def test_voice_overflow_keeps_pending_for_retry(client):
    import_course(client)
    session = client.post("/reviews/voice", headers=A, json={"limit": 20}).json()
    first, second = session["script"][0], session["script"][1]
    first_note = client.get(f"/nodes/{first['node_id']}", headers=A).json()
    first_rate = client.post(f"/reviews/{first['node_id']}/rate", headers=A, json={
        "session_id": session["session_id"], "transcript": first_note["body"], "seconds": 30})
    assert first_rate.status_code == 200

    before = client.get(f"/nodes/{second['node_id']}", headers=A).json()["next_review_at"]
    overflow = client.post(f"/reviews/{second['node_id']}/rate", headers=A, json={
        "session_id": session["session_id"], "transcript": "不知道", "seconds": 600})
    assert overflow.status_code == 429
    assert client.get(f"/nodes/{second['node_id']}", headers=A).json()["next_review_at"] == before
    assert client.get("/me", headers=A).json()["voice_used_sec"] == 30

    retry = client.post(f"/reviews/{second['node_id']}/rate", headers=A, json={
        "session_id": session["session_id"], "transcript": "不知道", "seconds": 10})
    assert retry.status_code == 200
    assert (retry.json()["mode"], retry.json()["rating"]) == ("voice", 1)
    assert client.get("/me", headers=A).json()["voice_used_sec"] == 40
    assert client.get("/reviews/summary", headers=A).json()["review_count"] == 2


def test_voice_session_is_dropped_after_every_pending_node_is_rated(client):
    import_course(client)
    session = client.post("/reviews/voice", headers=A, json={"limit": 20}).json()
    session_id = session["session_id"]
    assert session_id in reviews._SESSIONS
    for item in session["script"]:
        note = client.get(f"/nodes/{item['node_id']}", headers=A).json()
        answered = client.post(f"/reviews/{item['node_id']}/rate", headers=A, json={
            "session_id": session_id, "transcript": note["body"], "seconds": 1})
        assert answered.status_code == 200
    assert session_id not in reviews._SESSIONS


def test_month_switch_resets_voice_usage(client, clock):
    assert import_course(client).status_code == 201
    session = client.post("/reviews/voice", headers=A).json()
    target = session["script"][0]
    note = client.get(f"/nodes/{target['node_id']}", headers=A).json()
    client.post(f"/reviews/{target['node_id']}/rate", headers=A, json={
        "session_id": session["session_id"], "transcript": note["body"], "seconds": 20})
    assert client.get("/me", headers=A).json()["voice_used_sec"] == 20

    clock.advance(days=22)
    me = client.get("/me", headers=A).json()
    assert me["quota_month"] == "2026-02"
    assert me["voice_used_sec"] == 0


def test_search_channels_anchors_and_private_isolation(client):
    private = private_note(client).json()
    course = import_course(client).json()
    atom0 = course["nodes"][0]["node_id"]
    client.patch(f"/nodes/{atom0}", headers=A,
                 json={"body": "极限：改写的正文。vermillion"})

    original = client.get("/search", headers=A, params={"q": "asymptote"}).json()["hits"]
    assert original and original[0]["channel"] == "source"
    assert original[0]["node_id"] == atom0
    assert original[0]["start_sec"] == 0
    assert original[0]["source_id"] == course["source_id"]
    assert "asymptote" in original[0]["snippet"]

    added = client.get("/search", headers=A, params={"q": "vermillion"}).json()["hits"]
    assert added and added[0]["channel"] == "node" and added[0]["node_id"] == atom0
    assert added[0]["start_sec"] == 0

    private_hits = client.get("/search", headers=A, params={"q": "sigil"}).json()["hits"]
    assert private_hits
    assert all(hit["source_id"] == private["source_id"] and hit["start_sec"] is None
               and hit["channel"] == "source" for hit in private_hits)
    assert client.get("/search", headers=B, params={"q": "sigil"}).json()["hits"] == []
    assert client.get("/search", headers=B, params={"q": "vermillion"}).json()["hits"] == []

    assert client.get("/search", headers=A, params={"q": ""}).status_code == 422
    assert client.get("/search", headers=A, params={"q": "   "}).status_code == 422


def test_annotation_search_uses_node_channel(client):
    course = import_course(client).json()
    atom0 = course["nodes"][0]["node_id"]
    client.post(f"/nodes/{atom0}/annotations", headers=A,
                json={"quote": "局部", "text": "旁注 zephyr 独有词"})
    hits = client.get("/search", headers=A, params={"q": "zephyr"}).json()["hits"]
    assert hits and hits[0]["channel"] == "node" and hits[0]["node_id"] == atom0


def test_unknown_resources_are_404(client):
    assert client.get("/nodes/missing", headers=A).status_code == 404
    assert client.patch("/nodes/missing", headers=A, json={"body": "x"}).status_code == 404
    assert client.post("/nodes/missing/annotations", headers=A,
                       json={"quote": "q", "text": "t"}).status_code == 404
    assert client.post("/reviews/missing/rate", headers=A, json={"rating": 3}).status_code == 404
    assert client.get("/sources/missing/plan", headers=A).status_code == 404
