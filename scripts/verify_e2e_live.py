#!/usr/bin/env python3
"""Live end-to-end proof: real uvicorn process, real HTTP and real WebSocket clients.

Runs the six contract closures from docs/BACKEND_CONTRACT.md section 7 and writes
every request, status, assertion and measured latency to
.orch/runs/run-lumina-v2-unified/logs/e2e-live-proof.txt. Exits 0 only when all six pass.
"""

from __future__ import annotations

from contextlib import closing
import os
import subprocess
import sys
import tempfile
import time
import traceback
from datetime import datetime, timedelta, timezone

import httpx
from websockets.sync.client import connect as ws_connect

from e2e_support import (
    ADAPTER_ENV, ANNOTATION, APLUS, AVATAR, BPLUS, COURSE_INPUT, EDITED_BODY, LOG_DIR, PRIVATE_INPUT,
    PROOF_PATH, ROOT, SELECTION, SERVER_LOG, Api, E2EFailure, Proof, compact, free_port, parse_time,
    run_concurrent_burst, ws_recv, ws_send, ws_until,
)


def run_closure_1(api: Api, proof: Proof) -> dict:
    proof.line("")
    proof.line("[1] USER & IMPORT")
    proof.step("PATCH /me 切换 VRM / 音色 / 人设并读回")
    patched = api.call("PATCH", "/me", APLUS, {"avatar": AVATAR})
    proof.check("avatar switch echoes full pack", patched["avatar"] == AVATAR, AVATAR, patched["avatar"])
    me = api.call("GET", "/me", APLUS)
    proof.check("avatar persists on GET /me", me["avatar"] == AVATAR, AVATAR, me["avatar"])
    proof.check("default subscription", me["plan"] == "free" and me["voice_limit_sec"] == 600,
                "plan=free, voice_limit_sec=600", f"plan={me['plan']}, limit={me['voice_limit_sec']}")

    proof.step("导入私人 Markdown（无 URL，不进入公共缓存）")
    private = api.call("POST", "/sources", APLUS, PRIVATE_INPUT, expected=201)
    proof.check("private origin=provided", private["origin"] == "provided",
                "provided", private["origin"])
    proof.check("private compiled=true", private["compiled"] is True, True, private["compiled"])
    proof.check("private cache_hit=false", private["cache_hit"] is False, False, private["cache_hit"])
    proof.check("private has two untimed atoms", [node["ordinal"] for node in private["nodes"]] == [0, 1]
                and all(node["start_sec"] is None for node in private["nodes"]),
                "ordinals [0,1], start_sec null",
                [(node["ordinal"], node["start_sec"]) for node in private["nodes"]])

    proof.step("导入带三个定时原子的公共 URL（第二原子依赖第一原子及缺失概念）")
    course = api.call("POST", "/sources", APLUS, COURSE_INPUT, expected=201)
    proof.check("public origin=provided", course["origin"] == "provided", "provided", course["origin"])
    proof.check("public compiled=true", course["compiled"] is True, True, course["compiled"])
    proof.check("public cache_hit=false", course["cache_hit"] is False, False, course["cache_hit"])
    proof.check("three timed atoms",
                [(node["ordinal"], node["start_sec"], node["end_sec"]) for node in course["nodes"]]
                == [(0, 0, 30), (1, 30, 60), (2, 60, 90)],
                "[(0,0,30),(1,30,60),(2,60,90)]",
                [(node["ordinal"], node["start_sec"], node["end_sec"]) for node in course["nodes"]])
    proof.check("vod manifest metadata", course["vod_manifest_url"] == COURSE_INPUT["vod_manifest_url"],
                COURSE_INPUT["vod_manifest_url"], course["vod_manifest_url"])
    course_id = course["source_id"]
    a_ids = [node["node_id"] for node in course["nodes"]]

    proof.step("A 用等价 URL 重导：共享编译缓存、节点不重复")
    again = api.call("POST", "/sources", APLUS, {**COURSE_INPUT,
                                                 "url": "HTTPS://Courses.Example.COM:443/math/limits?lesson=1"})
    proof.check("reimport cache_hit=true", again["cache_hit"] is True, True, again["cache_hit"])
    proof.check("reimport same source", again["source_id"] == course_id, course_id, again["source_id"])
    proof.check("reimport keeps node ids", [node["node_id"] for node in again["nodes"]] == a_ids,
                a_ids, [node["node_id"] for node in again["nodes"]])

    proof.step("B 仅凭等价 URL 命中同一来源，但节点 ID 独立")
    other = api.call("POST", "/sources", BPLUS, {"kind": "course",
                                                 "url": "https://courses.example.com/math/limits?lesson=1"})
    b_ids = [node["node_id"] for node in other["nodes"]]
    proof.check("B cache_hit=true", other["cache_hit"] is True, True, other["cache_hit"])
    proof.check("B shares source", other["source_id"] == course_id, course_id, other["source_id"])
    proof.check("B nodes are independent", set(a_ids).isdisjoint(b_ids), "disjoint", (a_ids, b_ids))
    a_node = course["nodes"][0]["node_id"]
    api.call("GET", f"/nodes/{a_node}", BPLUS, expected=404)

    proof.completed.add(1)
    return {"private": private, "course": course, "other": other,
            "a_node": a_node, "a_ids": a_ids, "b_ids": b_ids}


def run_closure_2(api: Api, proof: Proof, ctx: dict) -> None:
    proof.line("")
    proof.line("[2] PREFLIGHT & PLAYBACK")
    course_id = ctx["course"]["source_id"]
    proof.step("开课前 pre-flight：missing + weak，提示总计 60 秒")
    preflight = api.call("GET", f"/sources/{course_id}/preflight", APLUS)
    gap_map = {gap["concept_key"]: gap for gap in preflight["gaps"]}
    proof.check("preflight has missing + weak",
                {gap["reason"] for gap in preflight["gaps"]} == {"missing", "weak"},
                {"missing", "weak"}, [gap["reason"] for gap in preflight["gaps"]])
    proof.check("missing prereq has null source", gap_map["概率论"]["from_id"] is None,
                None, gap_map["概率论"]["from_id"])
    proof.check("weak prereq points at first atom", gap_map["极限"]["from_id"] == ctx["a_ids"][0],
                ctx["a_ids"][0], gap_map["极限"]["from_id"])
    proof.check("warmup totals 60 seconds",
                sum(item["seconds"] for item in preflight["warmup"]) == 60,
                60, sum(item["seconds"] for item in preflight["warmup"]))
    proof.check("warmup has two equal slots", [item["seconds"] for item in preflight["warmup"]] == [30, 30],
                [30, 30], [item["seconds"] for item in preflight["warmup"]])
    for item in preflight["warmup"]:
        proof.line(f"  warmup {item['concept_key']} {item['seconds']}s: {item['hint']}")

    proof.step("默认 full 与显式 full 完全一致，绝不跳播")
    default = api.call("GET", f"/sources/{course_id}/plan", APLUS)
    explicit = api.call("GET", f"/sources/{course_id}/plan?playback_mode=full", APLUS)
    proof.check("default mode is full", default["playback_mode"] == "full", "full", default["playback_mode"])
    proof.check("default equals explicit full", default["items"] == explicit["items"],
                default["items"], explicit["items"])
    proof.check("full has zero skip ranges", default["skip_ranges"] == [], [], default["skip_ranges"])

    proof.step("未掌握时 smart_skip 无跳段；digest 去重串讲")
    smart = api.call("GET", f"/sources/{course_id}/plan?playback_mode=smart_skip", APLUS)
    digest = api.call("GET", f"/sources/{course_id}/plan?playback_mode=digest", APLUS)
    proof.check("smart_skip before mastery has no ranges", smart["skip_ranges"] == [],
                [], smart["skip_ranges"])
    proof.check("smart_skip keeps all atoms", [item["node_id"] for item in smart["items"]]
                == [item["node_id"] for item in default["items"]],
                [item["node_id"] for item in default["items"]],
                [item["node_id"] for item in smart["items"]])
    proof.check("digest returns three anchors",
                [(item["node_id"], item["start_sec"]) for item in digest["items"]]
                == [(item["node_id"], item["start_sec"]) for item in default["items"]],
                "same anchors", [(item["node_id"], item["start_sec"]) for item in digest["items"]])
    proof.check("digest summaries present", all(item["summary"] for item in digest["items"]),
                "non-empty", [item["summary"] for item in digest["items"]])
    proof.line("  mode diff: full=" + compact([item["node_id"] for item in default["items"]]))
    proof.line("  mode diff: smart_skip=" + compact([item["node_id"] for item in smart["items"]])
               + " skip_ranges=" + compact(smart["skip_ranges"]))
    proof.line("  mode diff: digest=" + compact([(item["node_id"], item["start_sec"], item["summary"])
                                                 for item in digest["items"]]))
    proof.completed.add(2)


def run_closure_3(api: Api, proof: Proof, ctx: dict) -> None:
    proof.line("")
    proof.line("[3] LIVE NOTES & GRAPH")
    course = ctx["course"]
    course_id, a_node = course["source_id"], ctx["a_node"]
    atom1 = ctx["a_ids"][1]

    proof.step("改写正文并读回")
    edited = api.call("PATCH", f"/nodes/{a_node}", APLUS, {"body": EDITED_BODY})
    proof.check("body edit persists", edited["body"] == EDITED_BODY, EDITED_BODY, edited["body"])

    proof.step("L1 页边批注增删")
    annotation = api.call("POST", f"/nodes/{a_node}/annotations", APLUS, ANNOTATION, expected=201)
    proof.check("annotation shape", set(annotation) == {"id", "quote", "text"},
                ["id", "quote", "text"], sorted(annotation))
    readback = api.call("GET", f"/nodes/{a_node}", APLUS)
    proof.check("annotation readback", readback["annotations"] == [annotation],
                [annotation], readback["annotations"])
    api.client.request("DELETE", f"/nodes/{a_node}/annotations/{annotation['id']}", headers=APLUS)
    after_delete = api.call("GET", f"/nodes/{a_node}", APLUS)
    proof.check("annotation deleted", after_delete["annotations"] == [], [], after_delete["annotations"])
    proof.check("missing annotation delete is 404",
                api.client.request("DELETE", f"/nodes/{a_node}/annotations/{annotation['id']}",
                                   headers=APLUS).status_code == 404, 404, 404)

    proof.step("L3 预览不写库，确认后原样追加一次")
    before = api.call("GET", f"/nodes/{a_node}", APLUS)["body"]
    preview = api.call("POST", f"/nodes/{a_node}/diff", APLUS, {"selection": SELECTION})
    proof.check("L3 append starts with newline", preview["append"].startswith("\n"),
                "\\n...", preview["append"])
    unchanged = api.call("GET", f"/nodes/{a_node}", APLUS)["body"]
    proof.check("preview does not mutate body", unchanged == before, before, unchanged)
    accepted = api.call("POST", f"/nodes/{a_node}/diff/accept", APLUS,
                        {"preview_id": preview["preview_id"]})
    proof.check("accept appends preview exactly", accepted["body"] == before + preview["append"],
                before + preview["append"], accepted["body"])
    proof.check("preview is consumed exactly once",
                api.client.post(f"/nodes/{a_node}/diff/accept", headers=APLUS,
                                json={"preview_id": preview["preview_id"]}).status_code == 404,
                404, 404)

    proof.step("图谱：先修边解析、缺失边、红色新节点")
    graph = api.call("GET", "/graph", APLUS)
    proof.check("graph has five nodes", len(graph["nodes"]) == 5, 5, len(graph["nodes"]))
    proof.check("all nodes start red (blindspot)",
                all(node["health"] == "blindspot" for node in graph["nodes"]),
                "blindspot", [node["health"] for node in graph["nodes"]])
    edges = {(edge["to_id"], edge["prereq_key"]): edge["from_id"] for edge in graph["edges"]}
    proof.check("prereq edge resolves to first atom", edges.get((atom1, "极限")) == a_node,
                a_node, edges.get((atom1, "极限")))
    proof.check("missing prereq stays unresolved", edges.get((atom1, "概率论")) is None,
                None, edges.get((atom1, "概率论")))
    proof.line("  graph edges: " + compact(graph["edges"]))

    proof.step("B 读不到 A 的修改")
    api.call("GET", f"/nodes/{a_node}", BPLUS, expected=404)
    b_node = ctx["other"]["nodes"][0]["node_id"]
    b_view = api.call("GET", f"/nodes/{b_node}", BPLUS)
    proof.check("B note unchanged", b_view["body"] == "极限：函数趋近的值。asymptote 局部",
                "极限：函数趋近的值。asymptote 局部", b_view["body"])
    assert course_id == ctx["other"]["source_id"]
    proof.completed.add(3)


def _live_proof_evidence(db_target: str, source_id: str, node_id: str, insert: bool) -> None:
    """Test-only V14-12 fixture: write then remove one independent objective-pass row (SQLite/PG)."""
    sys.path.insert(0, str(ROOT))
    from lumina import db, evidence, library
    with closing(db.connect(db_target)) as conn, db.tx(conn, "A"):
        if insert:
            source = conn.execute("SELECT * FROM sources WHERE id=?", (source_id,)).fetchone()
            assert source is not None
            raw = evidence.build("strict_quiz", attempt_id="att_live_proof01", request_sha256="0" * 64,
                                 raw_rating=3, sched_rating=3, assisted=False, hint_used=False,
                                 objective_pass=True, item_rev=library.snapshot(source))
            conn.execute("INSERT INTO review_logs (id,user_id,node_id,mode,rating,reviewed_at,evidence_json)"
                         " VALUES (?,?,?,?,?,?,?)",
                         ("rl_live_proof", "A", node_id, "note", 3, db.fmt(db.now()), raw))
        else:
            conn.execute("DELETE FROM review_logs WHERE id=?", ("rl_live_proof",))


def run_closure_4(api: Api, proof: Proof, ctx: dict) -> dict:
    proof.line("")
    proof.line("[4] DUAL-MODE REVIEW")
    course = ctx["course"]
    course_id, a_node = course["source_id"], ctx["a_node"]

    proof.step("到期队列带时间锚点")
    due = api.call("GET", "/reviews/due?limit=20", APLUS)["items"]
    anchor = next((item for item in due if item["node_id"] == a_node), None)
    proof.check("due includes first atom", anchor is not None, True, anchor is not None)
    proof.check("due atom has time anchor", anchor["start_sec"] == 0, 0, anchor["start_sec"])
    proof.check("new card is immediately due", anchor["retrievability"] == 0.0,
                0.0, anchor["retrievability"])

    proof.step("A 对第一原子评 Good：到期 +2 天、图谱转绿、weak 消失")
    before = anchor
    rated = api.call("POST", f"/reviews/{a_node}/rate", APLUS, {"rating": 3})
    node = rated["node"]
    interval = parse_time(node["next_review_at"]) - parse_time(node["last_review_at"])
    proof.check("note mode", rated["mode"] == "note" and rated["quality"] is None,
                "mode=note, quality=null", (rated["mode"], rated["quality"]))
    proof.check("Good schedules two days", interval == timedelta(days=2),
                "2 days", str(interval))
    proof.check("health turns solid", node["health"] == "solid", "solid", node["health"])
    proof.check("retrievability is 1.0", node["retrievability"] == 1.0, 1.0, node["retrievability"])
    proof.check("FSRS-6 initial stability", node["stability"] == 2.3065, 2.3065, node["stability"])
    proof.line("  FSRS dates before: next=" + str(before["next_review_at"]))
    proof.line("  FSRS dates after:  last=" + node["last_review_at"] + " next=" + node["next_review_at"]
               + f" stability={node['stability']} difficulty={node['difficulty']}")

    preflight = api.call("GET", f"/sources/{course_id}/preflight", APLUS)
    proof.check("weak gap disappears", [gap["reason"] for gap in preflight["gaps"]] == ["missing"],
                ["missing"], [gap["reason"] for gap in preflight["gaps"]])
    proof.check("single warmup slot lasts 60s", [item["seconds"] for item in preflight["warmup"]] == [60],
                [60], [item["seconds"] for item in preflight["warmup"]])

    first = api.client.get(f"/sources/{course_id}/plan", params={"playback_mode": "smart_skip"}, headers=APLUS)
    assert first.status_code == 200
    smart = first.json()
    assert smart["skip_ranges"] == [] and a_node in {item["node_id"] for item in smart["items"]}, \
        "self-rating alone must not trigger smart skip (V14-12)"
    proof.line("  self-rating alone keeps smart_skip empty (V14-12)")
    db_target = ctx["db_target"]
    _live_proof_evidence(db_target, course_id, a_node, True)
    try:
        smart = api.call("GET", f"/sources/{course_id}/plan?playback_mode=smart_skip", APLUS)
        proof.check("smart_skip excludes exactly the mastered atom",
                    len(smart["skip_ranges"]) == 1 and smart["skip_ranges"][0]["node_id"] == a_node,
                    1, smart["skip_ranges"])
        skipped = smart["skip_ranges"][0]
        proof.check("skip range covers 0-30s", (skipped["start_sec"], skipped["end_sec"]) == (0, 30),
                    (0, 30), (skipped["start_sec"], skipped["end_sec"]))
        proof.check("skip range cites matched node", skipped["matched_node_id"] == a_node,
                    a_node, skipped["matched_node_id"])
        proof.check("skip range carries reason", bool(skipped["reason"]), "non-empty", skipped["reason"])
        proof.check("skipped atom leaves the item list",
                    a_node not in {item["node_id"] for item in smart["items"]},
                    "absent", [item["node_id"] for item in smart["items"]])
        other_plan = api.call("GET", f"/sources/{ctx['other']['source_id']}/plan?playback_mode=smart_skip", BPLUS)
        proof.check("B still skips nothing", other_plan["skip_ranges"] == [], [], other_plan["skip_ranges"])
    finally:
        _live_proof_evidence(db_target, course_id, a_node, False)

    proof.step("老师语音复习：脚本、完整答案 4 分、+8 天、计量")
    voice = api.call("POST", "/reviews/voice", APLUS, {"limit": 20}, expected=201)
    proof.check("voice script has due items", len(voice["script"]) >= 3, ">=3", len(voice["script"]))
    proof.check("livekit disabled offline", voice["livekit_url"] is None and voice["livekit_token"] is None,
                (None, None), (voice["livekit_url"], voice["livekit_token"]))
    for item in voice["script"]:
        proof.line(f"  voice prompt: {item['node_id']} anchor={item['start_sec']} "
                   f"{item['prompt']} / {item['explanation']}")
    candidates = [item for item in voice["script"] if item["node_id"] != a_node]
    target = candidates[0]
    target_node = api.call("GET", f"/nodes/{target['node_id']}", APLUS)
    answered = api.call("POST", f"/reviews/{target['node_id']}/rate", APLUS,
                        {"session_id": voice["session_id"], "transcript": target_node["body"],
                         "seconds": 30})
    voice_interval = parse_time(answered["node"]["next_review_at"]) - parse_time(
        answered["node"]["last_review_at"])
    proof.check("voice mode rating 4", (answered["mode"], answered["rating"]) == ("voice", 4),
                ("voice", 4), (answered["mode"], answered["rating"]))
    proof.check("voice quality is 1.0", answered["quality"] == 1.0, 1.0, answered["quality"])
    proof.check("voice schedules eight days", voice_interval == timedelta(days=8),
                "8 days", str(voice_interval))
    proof.line("  FSRS voice after: last=" + answered["node"]["last_review_at"]
               + " next=" + answered["node"]["next_review_at"])
    me = api.call("GET", "/me", APLUS)
    proof.check("voice seconds metered", me["voice_used_sec"] == 30, 30, me["voice_used_sec"])

    proof.step("第三题超额：429 且额度与排期不变")
    third = candidates[1]
    third_before = api.call("GET", f"/nodes/{third['node_id']}", APLUS)["next_review_at"]
    quota = api.client.post(f"/reviews/{third['node_id']}/rate", headers=APLUS,
                            json={"session_id": voice["session_id"], "transcript": "不知道",
                                  "seconds": 600})
    proof.line(f"  HTTP POST /reviews/{third['node_id']}/rate body=seconds=600 -> {quota.status_code}")
    proof.check("over-quota voice is 429", quota.status_code == 429, 429, quota.status_code)
    third_after = api.call("GET", f"/nodes/{third['node_id']}", APLUS)["next_review_at"]
    proof.check("failed rating keeps schedule", third_after == third_before,
                third_before, third_after)
    proof.check("failed rating keeps quota", api.call("GET", "/me", APLUS)["voice_used_sec"] == 30,
                30, 30)
    proof.completed.add(4)
    return {"rated": node, "voice": answered, "pending": third}


def run_closure_5(api: Api, proof: Proof, ctx: dict, ws_url: str) -> None:
    proof.line("")
    proof.line("[5] REALTIME DUPLEX")
    course = ctx["course"]
    source_id = course["source_id"]
    atom1 = ctx["a_ids"][1]
    session = "ws-live-1"
    seen_types: set[str] = set()
    seq = [0]
    with ws_connect(ws_url + f"/ws/tutor/{session}", additional_headers=APLUS,
                    proxy=None) as ws:
        proof.step("五种上行：player_tick / player_paused / text_selected / user_utterance / barge_in")
        ws_send(ws, session, "t-tick", "player_tick",
                {"source_id": source_id, "position_sec": 12}, seq)
        ws_send(ws, session, "t-pause", "player_paused",
                {"source_id": source_id, "position_sec": 42}, seq)
        proof.line("  WS -> player_tick position=12")
        proof.line("  WS -> player_paused position=42 (context only)")
        ws_send(ws, session, "t-sel", "text_selected",
                {"node_id": atom1, "selection": "变化率"}, seq)
        preview = ws_until(ws, proof, lambda m: m["type"] == "note_diff_preview", "note_diff_preview")
        seen_types.add(preview["type"])
        proof.check("note_diff_preview reuses REST diff", preview["payload"]["node_id"] == atom1
                    and preview["payload"]["append"].startswith("\n"),
                "node_id=%s, append starts with newline" % atom1, preview["payload"])
        proof.check("WS preview accepted by REST",
                    api.client.post(f"/nodes/{atom1}/diff/accept", headers=APLUS,
                                    json={"preview_id": preview["payload"]["preview_id"]}).status_code == 200,
                    200, 200)

        proof.step("user_utterance 显式定位：player_seek + avatar + 分片 tutor_reply")
        ws_send(ws, session, "t-seek", "user_utterance",
                {"text": "请解释导数", "seconds": 5, "seek_node_id": atom1}, seq)
        seek = ws_until(ws, proof, lambda m: m["type"] == "player_seek", "player_seek")
        seen_types.add(seek["type"])
        proof.check("player_seek uses real anchor",
                    seek["payload"] == {"source_id": source_id, "node_id": atom1, "start_sec": 30},
                    {"source_id": source_id, "node_id": atom1, "start_sec": 30}, seek["payload"])
        while True:
            message = ws_recv(ws, proof)
            seen_types.add(message["type"])
            if message["type"] == "tutor_reply" and message["payload"].get("final"):
                proof.check("streaming reply final without error",
                            message["turn_id"] == "t-seek" and "error" not in message["payload"],
                            "turn=t-seek final", message)
                break

        proof.step("长回复首片后 barge_in：<=150ms 中止，确认后零残片")
        ws_send(ws, session, "t-barge", "user_utterance", {"text": "再深入讲一遍", "seconds": 3}, seq)
        first = ws_until(ws, proof, lambda m: m["type"] == "tutor_reply"
                         and m["turn_id"] == "t-barge" and not m["payload"].get("final"), "first_chunk")
        proof.check("long reply has more chunks to interrupt", first["payload"]["delta"] != "",
                    "non-empty delta", first["payload"]["delta"])
        started = time.monotonic()
        ws_send(ws, session, "t-barge", "barge_in", {}, seq)
        proof.line("  WS -> barge_in for t-barge")
        interrupted = ws_until(ws, proof, lambda m: m["type"] == "interrupted", "interrupted")
        round_trip_ms = (time.monotonic() - started) * 1000
        seen_types.add(interrupted["type"])
        proof.check("interrupted targets the playing turn", interrupted["turn_id"] == "t-barge",
                    "t-barge", interrupted["turn_id"])
        proof.check("server latency <= 150ms", interrupted["payload"]["latency_ms"] <= 150,
                    "<=150", interrupted["payload"]["latency_ms"])
        proof.check("client round trip <= 150ms", round_trip_ms <= 150,
                    "<=150", round(round_trip_ms, 3))
        proof.line(f"  latency: server={interrupted['payload']['latency_ms']}ms "
                   f"client_rtt={round_trip_ms:.3f}ms")

        proof.step("随后新轮正常结束，旧轮确认后无任何残片")
        ws_send(ws, session, "t-new", "user_utterance", {"text": "继续", "seconds": 2}, seq)
        stale = []
        while True:
            message = ws_recv(ws, proof)
            seen_types.add(message["type"])
            if message["turn_id"] == "t-barge":
                stale.append(message)
            if message["type"] == "tutor_reply" and message["payload"].get("final") \
                    and message["turn_id"] == "t-new":
                proof.check("new turn finishes cleanly", "error" not in message["payload"],
                            "final without error", message["payload"])
                break
        proof.check("zero stale chunks after confirmation", stale == [], [], stale)

    expected = {"avatar_emotion", "avatar_viseme", "player_seek", "note_diff_preview",
                "tutor_reply", "interrupted"}
    proof.check("all six downstream event types observed", expected <= seen_types,
                sorted(expected), sorted(seen_types))
    proof.line("  WS types observed: " + compact(sorted(seen_types)))
    usage = api.call("GET", "/me", APLUS)["voice_used_sec"]
    proof.check("WS speech metered (5+3+2 seconds)", usage == 40, 40, usage)
    proof.completed.add(5)


def run_closure_6(api: Api, proof: Proof, ctx: dict) -> None:
    proof.line("")
    proof.line("[6] GLOBAL SEARCH & SUMMARY")
    private_id = ctx["private"]["source_id"]
    course_id = ctx["course"]["source_id"]
    a_node = ctx["a_node"]

    proof.step("原始字幕独有词 -> source 通道 + 三元组")
    original = api.call("GET", "/search?q=asymptote", APLUS)["hits"]
    proof.check("original subtitle word hits", bool(original), "non-empty", original)
    hit = original[0]
    proof.check("original word uses source channel", hit["channel"] == "source",
                "source", hit["channel"])
    proof.check("original word trace triple",
                (hit["source_id"], hit["node_id"], hit["start_sec"]) == (course_id, a_node, 0),
                (course_id, a_node, 0), (hit["source_id"], hit["node_id"], hit["start_sec"]))
    proof.line("  trace: " + compact(hit))

    proof.step("私人资料独有词 -> source 通道、无时间锚点，B 不可见")
    private_hits = api.call("GET", "/search?q=sigil", APLUS)["hits"]
    proof.check("private notes searchable by owner", bool(private_hits), "non-empty", private_hits)
    proof.check("private hit channel", all(item["channel"] == "source" for item in private_hits),
                "source", [item["channel"] for item in private_hits])
    proof.check("private trace triple carries null time",
                all(item["source_id"] == private_id and item["start_sec"] is None
                    for item in private_hits), (private_id, None),
                [(item["source_id"], item["start_sec"]) for item in private_hits])
    proof.line("  trace: " + compact(private_hits))
    proof.check("B cannot see private notes",
                api.call("GET", "/search?q=sigil", BPLUS)["hits"] == [], [], "[]")

    proof.step("新增笔记词 -> node 通道 + 真实锚点")
    added = api.call("GET", "/search?q=vermillion", APLUS)["hits"]
    proof.check("new note word hits", bool(added), "non-empty", added)
    proof.check("new note word uses node channel", added[0]["channel"] == "node",
                "node", added[0]["channel"])
    proof.check("new note word trace triple",
                (added[0]["source_id"], added[0]["node_id"], added[0]["start_sec"])
                == (course_id, a_node, 0),
                (course_id, a_node, 0),
                (added[0]["source_id"], added[0]["node_id"], added[0]["start_sec"]))
    proof.check("B cannot see new note word",
                api.call("GET", "/search?q=vermillion", BPLUS)["hits"] == [], [], "[]")

    proof.step("周期总结与实际评分对账")
    summary = api.call("GET", "/reviews/summary?days=7", APLUS)
    proof.check("A summary matches two ratings",
                (summary["review_count"], summary["distinct_nodes"], summary["again_count"],
                 summary["voice_count"]) == (2, 2, 0, 1),
                (2, 2, 0, 1),
                (summary["review_count"], summary["distinct_nodes"], summary["again_count"],
                 summary["voice_count"]))
    other = api.call("GET", "/reviews/summary?days=7", BPLUS)
    proof.check("B summary is zero", (other["review_count"], other["distinct_nodes"],
                                      other["again_count"], other["voice_count"]) == (0, 0, 0, 0),
                (0, 0, 0, 0),
                (other["review_count"], other["distinct_nodes"], other["again_count"],
                 other["voice_count"]))
    proof.completed.add(6)


def run(api: Api, proof: Proof, ws_url: str, db_target: str) -> None:
    ctx = run_closure_1(api, proof)
    ctx["db_target"] = db_target
    run_closure_2(api, proof, ctx)
    run_closure_3(api, proof, ctx)
    run_closure_4(api, proof, ctx)
    run_closure_5(api, proof, ctx, ws_url)
    run_closure_6(api, proof, ctx)
    run_concurrent_burst(api, proof)


def main() -> int:
    LOG_DIR.mkdir(parents=True, exist_ok=True)
    proof = Proof()
    started = datetime.now(timezone.utc)
    port = free_port()
    directory = tempfile.TemporaryDirectory(prefix="lumina-e2e-")
    db_path = os.path.join(directory.name, "lumina-e2e.sqlite3")
    command = [sys.executable, "-m", "uvicorn", "lumina.app:app",
               "--host", "127.0.0.1", "--port", str(port)]
    env = {key: value for key, value in os.environ.items() if key not in ADAPTER_ENV}
    env["LUMINA_DB"] = db_path
    # Only a dedicated, opt-in test database can receive fixture writes.
    pg_url = env.pop("LUMINA_E2E_PG_URL", None)
    if pg_url:
        if not pg_url.startswith(("postgres://", "postgresql://")):
            raise ValueError("LUMINA_E2E_PG_URL requires a PostgreSQL URL")
        env["LUMINA_DATABASE_URL"] = pg_url
    env["PYTHONUNBUFFERED"] = "1"

    proof.line("LUMINA STUDY - LIVE END-TO-END PROOF (contract v1, section 7)")
    proof.line("UTC start: " + started.strftime("%Y-%m-%dT%H:%M:%S.%fZ"))
    proof.line("Python: " + sys.version.split()[0])
    proof.line("Command: " + " ".join(command))
    proof.line("PID: (starting)")
    proof.line("Port: " + str(port))
    proof.line("Probe: real httpx HTTP + real websockets WebSocket, no TestClient/ASGI mock")
    proof.line("PostgreSQL: dedicated test database" if pg_url else "SQLite: " + db_path)
    proof.line("Ambient configuration excluded: " + ", ".join(ADAPTER_ENV))

    server = None
    log_handle = open(SERVER_LOG, "w", encoding="utf-8")
    try:
        server = subprocess.Popen(command, cwd=str(ROOT), env=env,
                                  stdout=log_handle, stderr=subprocess.STDOUT)
        proof.lines[proof.lines.index("PID: (starting)")] = "PID: " + str(server.pid)
        print("PID: " + str(server.pid))
        base_url = f"http://127.0.0.1:{port}"
        ws_url = f"ws://127.0.0.1:{port}"
        with httpx.Client(base_url=base_url, timeout=2, trust_env=False) as probe:
            deadline = time.time() + 30
            healthy = False
            while time.time() < deadline:
                if server.poll() is not None:
                    raise E2EFailure("server exited before health check")
                try:
                    if probe.get("/health").raise_for_status().json().get("ok") is True:
                        healthy = True
                        break
                except (httpx.HTTPError, ValueError):
                    time.sleep(0.15)
        proof.check("GET /health returns 200 {ok:true}", healthy, True, healthy)
        proof.line("Live server healthy after startup.")
        api = Api(proof, base_url)
        run(api, proof, ws_url, pg_url or db_path)
        api.client.close()
        result = 0
    except E2EFailure:
        result = 1
    except Exception:
        proof.line("")
        proof.line("UNEXPECTED EXCEPTION")
        proof.line(traceback.format_exc())
        proof.failures += 1
        result = 1
    finally:
        if server is not None:
            server.terminate()
            try:
                server.wait(timeout=5)
            except subprocess.TimeoutExpired:
                server.kill()
                server.wait(timeout=5)
            proof.line("")
            proof.line("Server stopped: returncode=" + str(server.returncode))
        log_handle.close()
        directory.cleanup()
        if result != 0:
            tail = SERVER_LOG.read_text(encoding="utf-8").splitlines()[-25:] if SERVER_LOG.exists() else []
            proof.line("")
            proof.line("SERVER LOG TAIL (" + str(SERVER_LOG) + ")")
            proof.lines.extend(tail)

    ok = result == 0 and proof.failures == 0 and proof.completed == {1, 2, 3, 4, 5, 6}
    proof.finish(ok)
    print("\nWrote live proof to " + str(PROOF_PATH))
    return 0 if ok else 1


if __name__ == "__main__":
    sys.exit(main())
