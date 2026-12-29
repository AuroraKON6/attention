import time

from conftest import A, B, PausedSSE, import_course, upstream

from lumina import adapters, tutor

SESSION = "s1"


def send(ws, turn, event, payload, counter):
    counter[0] += 1
    ws.send_json({"v": 1, "session_id": SESSION, "turn_id": turn, "seq": counter[0],
                  "ts_ms": int(time.time() * 1000), "type": event, "payload": payload})


def receive_until(ws, predicate, limit=300):
    for _ in range(limit):
        message = ws.receive_json()
        if predicate(message):
            return message
    raise AssertionError("event not received")


def test_turn_history_is_bounded_and_only_charged_ids_are_retained(client, monkeypatch):
    states = []

    class ObservedState(tutor._State):
        def __init__(self, *args):
            super().__init__(*args)
            states.append(self)

    monkeypatch.setattr(tutor, "_State", ObservedState)
    with client.websocket_connect(f"/ws/tutor/{SESSION}", headers=A) as ws:
        counter = [0]
        for i in range(2048):
            turn = f"bad-{i}"
            send(ws, turn, "user_utterance", {"text": "问", "seconds": 0}, counter)
            send(ws, turn, "barge_in", {}, counter)
            error, ack = ws.receive_json(), ws.receive_json()
            assert error["turn_id"] == turn and error["payload"]["error"] == "invalid_seconds"
            assert ack["turn_id"] == turn and ack["type"] == "interrupted"
        state, = states
        assert client.get("/me", headers=A).json()["voice_used_sec"] == 0
        assert not state.settled and not state.tasks
        assert state.turn_id is None

        # Reuse a rejected ID, then overflow the history with real interrupted turns.
        ids = ["bad-0", *(f"paid-{i}" for i in range(299))]
        for turn in ids:
            send(ws, turn, "user_utterance", {"text": "问", "seconds": 1}, counter)
            send(ws, turn, "barge_in", {}, counter)
            ack = receive_until(ws, lambda m: m["type"] == "interrupted")
            assert ack["turn_id"] == turn
            assert len(state.settled) <= 256
        assert list(state.settled) == ids[-256:]
        send(ws, ids[-256], "user_utterance", {"text": "重复", "seconds": 10}, counter)
        send(ws, "next", "user_utterance", {"text": "继续", "seconds": 1}, counter)
        assert ws.receive_json()["turn_id"] == "next"
        send(ws, ids[-1], "barge_in", {}, counter)
        assert receive_until(ws, lambda m: m["type"] == "interrupted")["turn_id"] == ids[-1]
        final = receive_until(ws, lambda m: m["type"] == "tutor_reply" and m["payload"]["final"])
        assert final["turn_id"] == "next" and "error" not in final["payload"]
        assert client.get("/me", headers=A).json()["voice_used_sec"] == 301


def test_new_utterance_interrupts_old_stream_before_new_output(client, monkeypatch):
    stream = PausedSSE("第一问")
    calls = upstream(monkeypatch, stream, "第二问的回答")
    with client.websocket_connect(f"/ws/tutor/{SESSION}", headers=A) as ws:
        counter = [0]
        send(ws, "old", "user_utterance", {"text": "第一问", "seconds": 1}, counter)
        first = receive_until(ws, lambda m: m["type"] == "tutor_reply")
        assert first["turn_id"] == "old" and not first["payload"]["final"] and stream.waiting.wait(1)
        send(ws, "new", "user_utterance", {"text": "第二问", "seconds": 2}, counter)
        ack = receive_until(ws, lambda m: m["type"] == "interrupted" or m["turn_id"] != "old")
        assert (ack["type"], ack["turn_id"]) == ("interrupted", "old")
        assert ack["final"] is ack["payload"]["final"] is True and ack["payload"]["latency_ms"] >= 0
        assert stream.closed.is_set()
        pieces = []
        while True:
            message = ws.receive_json()
            assert message["turn_id"] == "new"
            if message["type"] == "tutor_reply":
                if message["payload"]["final"]:
                    assert "error" not in message["payload"]
                    break
                pieces.append(message["payload"]["delta"])
        assert "".join(pieces) == "第二问的回答" and len(calls) == 2
    assert client.get("/me", headers=A).json()["voice_used_sec"] == 3


def test_rejected_turn_cannot_replace_or_cancel_a_live_stream(client, monkeypatch):
    stream = PausedSSE("好")
    calls = upstream(monkeypatch, stream)
    with client.websocket_connect(f"/ws/tutor/{SESSION}", headers=A) as ws:
        counter = [0]
        send(ws, "live", "user_utterance", {"text": "请继续", "seconds": 1}, counter)
        assert stream.waiting.wait(1)
        receive_until(ws, lambda m: m["type"] == "avatar_viseme")
        for seconds, error in [(0, "invalid_seconds"), (600, "quota_exceeded")]:
            send(ws, "bad", "user_utterance", {"text": "无效", "seconds": seconds}, counter)
            assert ws.receive_json()["payload"]["error"] == error
            send(ws, "bad", "barge_in", {}, counter)
            ack = ws.receive_json()
            assert (ack["turn_id"], ack["type"]) == ("bad", "interrupted")
            assert not stream.closed.is_set()
        client.portal.call(stream.resume.set)
        final = ws.receive_json()
        assert final["turn_id"] == "live" and final["payload"] == {"delta": "", "final": True}
    assert len(calls) == 1 and client.get("/me", headers=A).json()["voice_used_sec"] == 1


def test_duplex_events_barge_in_and_stale_output(client):
    body = import_course(client).json()
    source_id = body["source_id"]
    atom1 = body["nodes"][1]["node_id"]
    seen_types = set()
    with client.websocket_connect(f"/ws/tutor/{SESSION}", headers=A) as ws:
        counter = [0]
        send(ws, "t-tick", "player_tick", {"source_id": source_id, "position_sec": 12}, counter)
        send(ws, "t-pause", "player_paused", {"source_id": source_id, "position_sec": 42}, counter)
        send(ws, "t-sel", "text_selected", {"node_id": atom1, "selection": "变化率"}, counter)
        preview = ws.receive_json()
        assert preview["type"] == "note_diff_preview" and preview["turn_id"] == "t-sel"
        assert preview["payload"]["node_id"] == atom1
        assert preview["payload"]["append"].startswith("\n")
        seen_types.add(preview["type"])

        accepted = client.post(f"/nodes/{atom1}/diff/accept", headers=A,
                               json={"preview_id": preview["payload"]["preview_id"]})
        assert accepted.status_code == 200

        send(ws, "t-seek", "user_utterance",
             {"text": "请解释导数", "seconds": 5, "seek_node_id": atom1}, counter)
        seek = receive_until(ws, lambda m: m["type"] == "player_seek")
        assert seek["payload"] == {"source_id": source_id, "node_id": atom1, "start_sec": 30}
        seen_types.add(seek["type"])
        while True:
            message = ws.receive_json()
            seen_types.add(message["type"])
            if message["type"] == "tutor_reply" and message["payload"].get("final"):
                assert message["turn_id"] == "t-seek"
                assert "error" not in message["payload"]
                break

        send(ws, "t-barge", "user_utterance", {"text": "再深入讲一遍", "seconds": 3}, counter)
        receive_until(ws, lambda m: m["type"] == "tutor_reply" and m["turn_id"] == "t-barge"
                      and not m["payload"].get("final"))
        started = time.monotonic()
        send(ws, "t-barge", "barge_in", {}, counter)
        interrupted = receive_until(ws, lambda m: m["type"] == "interrupted")
        round_trip_ms = (time.monotonic() - started) * 1000
        assert interrupted["turn_id"] == "t-barge"
        assert interrupted["payload"]["latency_ms"] <= 150
        assert round_trip_ms <= 150
        seen_types.add(interrupted["type"])

        send(ws, "t-new", "user_utterance", {"text": "继续", "seconds": 2}, counter)
        stale = []
        while True:
            message = ws.receive_json()
            seen_types.add(message["type"])
            if message["turn_id"] == "t-barge":
                stale.append(message)
            if message["type"] == "tutor_reply" and message["payload"].get("final") \
                    and message["turn_id"] == "t-new":
                assert "error" not in message["payload"]
                break
        assert stale == []

    assert {"avatar_emotion", "avatar_viseme", "player_seek", "note_diff_preview",
            "tutor_reply", "interrupted"} <= seen_types
    assert client.get("/me", headers=A).json()["voice_used_sec"] == 10


def test_barge_in_interrupts_slow_llm_without_stale_chunks(client, monkeypatch):
    import_course(client)
    stream = PausedSSE(first=None)
    upstream(monkeypatch, stream, "继续")
    with client.websocket_connect(f"/ws/tutor/{SESSION}", headers=A) as ws:
        counter = [0]
        send(ws, "t-slow", "user_utterance", {"text": "请解释导数", "seconds": 1}, counter)
        assert stream.waiting.wait(1)
        started = time.monotonic()
        send(ws, "t-slow", "barge_in", {}, counter)
        interrupted = receive_until(ws, lambda m: m["type"] == "interrupted")
        round_trip_ms = (time.monotonic() - started) * 1000
        assert interrupted["turn_id"] == "t-slow"
        assert interrupted["payload"]["latency_ms"] <= 150
        assert round_trip_ms <= 150

        assert stream.closed.is_set()
        send(ws, "t-next", "user_utterance", {"text": "继续", "seconds": 1}, counter)
        stale = []
        while True:
            message = ws.receive_json()
            if message["turn_id"] == "t-slow":
                stale.append(message)
            if message["type"] == "tutor_reply" and message["payload"].get("final") \
                    and message["turn_id"] == "t-next":
                assert "error" not in message["payload"]
                break
        assert stale == []
    assert client.get("/me", headers=A).json()["voice_used_sec"] == 2


def test_partial_llm_config_keeps_ws_alive(client, monkeypatch):
    import_course(client)
    monkeypatch.setenv("OPENAI_BASE_URL", "https://llm.example.com/v1")
    with client.websocket_connect(f"/ws/tutor/{SESSION}", headers=A) as ws:
        counter = [0]
        send(ws, "t-bad", "user_utterance", {"text": "你好", "seconds": 1}, counter)
        failed = receive_until(ws, lambda m: m["type"] == "tutor_reply"
                               and m["payload"].get("final"))
        assert failed["turn_id"] == "t-bad"
        assert failed["payload"] == {"delta": "", "final": True, "error": "upstream_failed"}

        monkeypatch.delenv("OPENAI_BASE_URL")
        send(ws, "t-ok", "user_utterance", {"text": "再来一次", "seconds": 1}, counter)
        while True:
            message = ws.receive_json()
            if message["type"] == "tutor_reply" and message["payload"].get("final") \
                    and message["turn_id"] == "t-ok":
                assert "error" not in message["payload"]
                break
    assert client.get("/me", headers=A).json()["voice_used_sec"] == 2


def test_slow_text_selected_does_not_block_barge_in(client, monkeypatch):
    body = import_course(client).json()
    atom1 = body["nodes"][1]["node_id"]

    def slow_append(_selection, _body):
        time.sleep(1.2)
        return "\n补充：慢速模型的预览"

    monkeypatch.setattr(adapters, "l3_append", slow_append)
    with client.websocket_connect(f"/ws/tutor/{SESSION}", headers=A) as ws:
        counter = [0]
        send(ws, "t-sel", "text_selected", {"node_id": atom1, "selection": "变化率"}, counter)
        time.sleep(0.1)  # preview work is off the event loop; receive loop stays free
        started = time.monotonic()
        send(ws, "t-barge", "barge_in", {}, counter)
        interrupted = receive_until(ws, lambda m: m["type"] == "interrupted")
        round_trip_ms = (time.monotonic() - started) * 1000
        assert interrupted["turn_id"] == "t-barge"
        assert interrupted["payload"]["latency_ms"] <= 150
        assert round_trip_ms <= 150
        preview = receive_until(ws, lambda m: m["type"] == "note_diff_preview")
        assert preview["turn_id"] == "t-sel" and preview["payload"]["node_id"] == atom1


def test_text_selected_adapter_error_keeps_ws_alive(client, monkeypatch):
    body = import_course(client).json()
    atom1 = body["nodes"][1]["node_id"]

    def broken_append(_selection, _body):
        raise adapters.AdapterError("llm_upstream_failed")

    monkeypatch.setattr(adapters, "l3_append", broken_append)
    with client.websocket_connect(f"/ws/tutor/{SESSION}", headers=A) as ws:
        counter = [0]
        send(ws, "t-sel", "text_selected", {"node_id": atom1, "selection": "变化率"}, counter)
        failed = receive_until(ws, lambda m: m["type"] == "tutor_reply"
                               and m["payload"].get("final"))
        assert failed["turn_id"] == "t-sel"
        assert failed["payload"] == {"delta": "", "final": True, "error": "upstream_failed"}

        send(ws, "t-after", "user_utterance", {"text": "继续", "seconds": 1}, counter)
        while True:
            message = ws.receive_json()
            if message["type"] == "tutor_reply" and message["payload"].get("final") \
                    and message["turn_id"] == "t-after":
                assert "error" not in message["payload"]
                break
    assert client.get("/me", headers=A).json()["voice_used_sec"] == 1


def test_user_utterance_rejects_missing_or_invalid_seconds(client, monkeypatch):
    body = import_course(client).json()
    atom1 = body["nodes"][1]["node_id"]
    calls = upstream(monkeypatch, "正常")
    bad_payloads = [
        {"text": "缺少秒数"},
        {"text": "零秒", "seconds": 0},
        {"text": "负数", "seconds": -3},
        {"text": "布尔", "seconds": True},
        {"text": "字符串", "seconds": "5"},
        {"text": "浮点", "seconds": 1.5},
    ]
    with client.websocket_connect(f"/ws/tutor/{SESSION}", headers=A) as ws:
        counter = [0]
        for index, payload in enumerate(bad_payloads):
            send(ws, f"t-bad-{index}", "user_utterance", {**payload, "seek_node_id": atom1},
                 counter)
            failed = receive_until(ws, lambda m: m["type"] == "tutor_reply"
                                   and m["payload"].get("final"))
            assert failed["turn_id"] == f"t-bad-{index}"
            assert failed["payload"] == {"delta": "", "final": True, "error": "invalid_seconds"}
        assert calls == []

        send(ws, "t-good", "user_utterance", {"text": "请解释导数", "seconds": 1}, counter)
        while True:
            message = ws.receive_json()
            if message["type"] == "tutor_reply" and message["payload"].get("final") \
                    and message["turn_id"] == "t-good":
                assert "error" not in message["payload"]
                break
    assert len(calls) == 1
    assert client.get("/me", headers=A).json()["voice_used_sec"] == 1


def test_websocket_query_param_user_isolated_from_header_user(client):
    body = import_course(client).json()
    atom1 = body["nodes"][1]["node_id"]
    with client.websocket_connect(f"/ws/tutor/{SESSION}?user_id=B") as ws:
        counter = [0]
        send(ws, "t-foreign", "text_selected", {"node_id": atom1, "selection": "变化率"}, counter)
        send(ws, "t-utt", "user_utterance", {"text": "请解释导数", "seconds": 2}, counter)
        turns = []
        while True:
            message = ws.receive_json()
            turns.append(message["turn_id"])
            if message["type"] == "tutor_reply" and message["payload"].get("final") \
                    and message["turn_id"] == "t-utt":
                assert "error" not in message["payload"]
                break
    # B does not own A's node, so the selection preview is silently skipped.
    assert "t-foreign" not in turns
    assert client.get("/me", headers=B).json()["voice_used_sec"] == 2
    assert client.get("/me", headers=A).json()["voice_used_sec"] == 0


def test_websocket_defaults_to_shared_dev_user(client):
    import_course(client)  # owned by A; the default user must not see it
    with client.websocket_connect(f"/ws/tutor/{SESSION}") as ws:
        counter = [0]
        send(ws, "t-default", "user_utterance", {"text": "你好", "seconds": 1}, counter)
        while True:
            message = ws.receive_json()
            if message["type"] == "tutor_reply" and message["payload"].get("final") \
                    and message["turn_id"] == "t-default":
                assert "error" not in message["payload"]
                break
    assert client.get("/me", headers={"X-User-Id": "u-default"}).json()["voice_used_sec"] == 1
    assert client.get("/me", headers=A).json()["voice_used_sec"] == 0


def test_tutor_can_explain_the_final_open_ended_chapter(client):
    source = import_course(client, text="00:00 开场\n00:10 终章", requires={}).json()
    counter = [0]
    with client.websocket_connect(f"/ws/tutor/{SESSION}", headers=A) as ws:
        send(ws, "pos", "player_paused", {"source_id": source["source_id"], "position_sec": 99}, counter)
        send(ws, "ask", "user_utterance", {"text": "什么？", "seconds": 1}, counter)
        pieces = []
        while True:
            frame = receive_until(ws, lambda event: event["type"] == "tutor_reply")
            if frame["payload"]["final"]:
                break
            pieces.append(frame["payload"]["delta"])
        assert "你暂停在「终章」" in "".join(pieces)
