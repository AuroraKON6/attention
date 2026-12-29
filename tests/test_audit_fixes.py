"""Wave 1 regressions. All WS waits are bounded, including a missing final frame."""

import json
import threading
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing

import pytest

from conftest import A, B, COURSE, PausedSSE, import_course, upstream
from lumina import courses, db, explore, tutor

URL = "HTTPS://Courses.Example.com:443/math/limits?lesson=1#another"
OTHER = "https://vod.example.org/other.m3u8"


@pytest.mark.parametrize("initial", [None, COURSE["vod_manifest_url"]])
@pytest.mark.parametrize("link", [False, True])
def test_shared_manifest_is_immutable_even_on_upgrade(client, initial, link):
    first = import_course(client, text=None if link else COURSE["text"], vod_manifest_url=initial).json()
    plan = f"/sources/{first['source_id']}/plan"
    before = client.get(plan, headers=A).json()
    second = import_course(client, B, url=URL, title="B", vod_manifest_url=OTHER).json()
    assert client.get(plan, headers=A).json() == before
    assert second["source_id"] == first["source_id"]
    assert second["vod_manifest_url"] == client.get(plan, headers=B).json()["vod_manifest_url"] == initial
    assert second["compiled"] and second["cache_hit"] is not link
    assert {n["node_id"] for n in second["nodes"]}.isdisjoint(n["node_id"] for n in first["nodes"])
    with closing(db.connect()) as conn:
        assert conn.execute("SELECT title FROM sources").fetchone()["title"] == COURSE["title"]


@pytest.mark.parametrize("peer", [A, B])
def test_first_import_race_reuses_winner(client, monkeypatch, peer):
    both_read = threading.Barrier(2, timeout=5)
    resolve = courses._resolve_atoms

    def overlap(*args):
        result = resolve(*args)
        both_read.wait()
        return result

    monkeypatch.setattr(courses, "_resolve_atoms", overlap)
    with ThreadPoolExecutor(2) as pool:
        a = pool.submit(import_course, client)
        b = pool.submit(import_course, client, peer, url=URL, text="different", vod_manifest_url=OTHER)
        winner, loser = sorted([a.result(), b.result()], key=lambda r: -r.status_code)
    assert (winner.status_code, loser.status_code) == (201, 200)
    first, second = winner.json(), loser.json()
    assert second["cache_hit"]
    for field in ("source_id", "origin", "vod_manifest_url"):
        assert first[field] == second[field]
    for x, y in zip(first["nodes"], second["nodes"], strict=True):
        assert x["body"] == y["body"]
        assert (x["node_id"] == y["node_id"]) == (peer == A)


def frame(turn, kind="user_utterance", seq=1, **payload):
    event = dict(v=1, session_id="audit", seq=seq, ts_ms=1, type=kind,
                 payload={"text": "重放", "seconds": 3, **payload} if kind == "user_utterance" else {})
    if turn is not None:
        event["turn_id"] = turn
    return event


def wait(ws, turn, kind="tutor_reply", final=True):
    for _ in range(512):  # each voiced character now emits a viseme
        event = ws.receive_json()
        if event["turn_id"] == turn and event["type"] == kind and (
            kind != "tutor_reply" or event["payload"]["final"] == final
        ):
            return event["payload"]
    raise AssertionError(f"missing {kind} for {turn}")


def test_ws_replay_is_not_charged_or_regenerated(client, monkeypatch):
    calls = upstream(monkeypatch, "好")
    with ThreadPoolExecutor(1) as pool, client.websocket_connect("/ws/tutor/audit", headers=A) as ws:
        ws.send_json(frame("t1"))
        pool.submit(wait, ws, "t1").result(timeout=2)
        for event in (frame("t1"), frame("t1", seq=22, seconds=30)):
            ws.send_json(event)
            reply = pool.submit(wait, ws, "t1").result(timeout=2)
            assert client.get("/me", headers=A).json()["voice_used_sec"] == 3
            assert reply["error"] == "duplicate_turn"
    assert len(calls) == 1


def test_late_barge_does_not_kill_new_turn(client):
    with ThreadPoolExecutor(1) as pool, client.websocket_connect("/ws/tutor/audit", headers=A) as ws:
        ws.send_json(frame("t1"))
        pool.submit(wait, ws, "t1").result(timeout=2)
        ws.send_json(frame("t2", seq=2))
        pool.submit(wait, ws, "t2", "tutor_reply", False).result(timeout=2)
        ws.send_json(frame("t1", "barge_in", seq=3))
        pool.submit(wait, ws, "t1", "interrupted").result(timeout=2)
        assert "error" not in pool.submit(wait, ws, "t2").result(timeout=2)


def test_replay_during_stream_keeps_output_and_rejected_id_can_retry(client, monkeypatch):
    stream = PausedSSE("语音回复")
    calls = upstream(monkeypatch, stream)
    with ThreadPoolExecutor(1) as pool, client.websocket_connect("/ws/tutor/audit", headers=A) as ws:
        ws.send_json(frame("t1", seconds=10**30))
        assert pool.submit(wait, ws, "t1").result(timeout=2)["error"] == "invalid_seconds"
        ws.send_json(frame("t1", seconds=10**12))
        assert pool.submit(wait, ws, "t1").result(timeout=2)["error"] == "quota_exceeded"
        ws.send_json(frame("t1", seq=2))
        pool.submit(wait, ws, "t1", "tutor_reply", False).result(timeout=2)
        ws.send_json(frame("t1", seq=2))
        ws.send_json(frame("older", "barge_in", seq=3))
        pool.submit(wait, ws, "older", "interrupted").result(timeout=2)
        assert stream.waiting.wait(1) and not stream.closed.is_set()
        client.portal.call(stream.resume.set)
        assert "error" not in pool.submit(wait, ws, "t1").result(timeout=2)
        assert client.get("/me", headers=A).json()["voice_used_sec"] == 3
        assert len(calls) == 1


@pytest.mark.parametrize("turn", [None, "", "t1"])
def test_untargeted_or_matching_barge_stops_current_only(client, turn):
    with ThreadPoolExecutor(1) as pool, client.websocket_connect("/ws/tutor/audit", headers=A) as ws:
        ws.send_json(frame("t1"))
        pool.submit(wait, ws, "t1", "tutor_reply", False).result(timeout=2)
        ws.send_json(frame(turn, "barge_in", seq=2))
        pool.submit(wait, ws, "t1", "interrupted").result(timeout=2)
        ws.send_json(frame("t1", seq=3))
        ws.send_json(frame("t2", seq=4))
        assert "error" not in pool.submit(wait, ws, "t2").result(timeout=2)
        assert client.get("/me", headers=A).json()["voice_used_sec"] == 6


def test_open_ws_rechecks_month(client, clock, monkeypatch):
    monkeypatch.setattr(tutor, "_CHUNK_DELAY", 0)
    with ThreadPoolExecutor(1) as pool, client.websocket_connect("/ws/tutor/audit", headers=A) as ws:
        ws.send_json(frame("jan", seconds=600))
        pool.submit(wait, ws, "jan").result(timeout=2)
        clock.advance(days=22)
        ws.send_json(frame("feb", seq=2))
        assert "error" not in pool.submit(wait, ws, "feb").result(timeout=2)
        assert client.get("/me", headers=A).json()["voice_used_sec"] == 3


def test_search_decodes_once_per_source_and_graph_avoids_per_edge_sql(client, monkeypatch):
    course = import_course(client, requires={"1": ["极限", "缺失"], "2": ["导数"]}).json()
    loads = json.loads
    decoded = []

    def count_atoms(value):
        if '"ordinal"' in value:
            decoded.append(value)
        return loads(value)

    with closing(db.connect()) as conn:
        monkeypatch.setattr(explore.json, "loads", count_atoms)
        assert explore.search(conn, "A", "asymptote", 1)[0]["node_id"] == course["nodes"][0]["node_id"]
        assert len(decoded) == 1
        queries = []
        conn.set_trace_callback(queries.append)
        graph = explore.graph((conn, {"id": "A"}))
        assert len(queries) == 2
        assert {e["prereq_key"]: e["from_id"] for e in graph["edges"]} == {
            "极限": course["nodes"][0]["node_id"], "导数": course["nodes"][1]["node_id"], "缺失": None}
