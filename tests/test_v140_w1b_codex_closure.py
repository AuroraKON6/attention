"""Codex final-review boundary regressions: lock TOCTOU before send, preview 404 parity, due estimate."""

from contextlib import closing
from datetime import timedelta
import json
from threading import Event, Thread
from types import SimpleNamespace

from fastapi import HTTPException
from fastapi.testclient import TestClient
import httpx

from conftest import A
from lumina import adapters, bailian_ai, db, outbound
from lumina.app import create_app


def _doc(client, title, markdown, *, parent=None, headers=A):
    res = client.post("/v3/documents", headers=headers, json={
        "kind": "note", "title": title, "markdown": markdown, "parent_id": parent})
    assert res.status_code == 201, res.text
    return res.json()


def _folder(client, title, *, headers=A):
    res = client.post("/v3/documents", headers=headers, json={
        "kind": "folder", "title": title, "parent_id": None})
    assert res.status_code == 201, res.text
    return res.json()


def _lock_documents(ids):
    with closing(db.connect()) as conn, db.tx(conn, "A"):
        for ident in ids:
            conn.execute("UPDATE documents SET ai_excluded=1, rev=rev+1 WHERE id=?", (ident,))


def test_embedding_batches_and_chat_recheck_locks_mid_flight(client, monkeypatch):
    with closing(db.connect()) as conn:
        db.ensure_user(conn, "A")
        with db.tx(conn, "A"):
            conn.execute("UPDATE users SET plan='pro_month', plan_until=? WHERE id='A'",
                         (db.fmt(db.now() + timedelta(days=1)),))
    monkeypatch.setenv("DASHSCOPE_API_KEY", "sk-test-lock-key")
    monkeypatch.setenv("DASHSCOPE_BASE_URL", "https://example.invalid/v1")
    monkeypatch.setenv("BAILIAN_EMBEDDING_MODEL", "text-embedding-v3")

    docs = []
    for i in range(12):
        folder = _folder(client, f"私密夹{i}")
        marker = f"LOCKMARK{i:02d}"
        note = _doc(client, f"笔记{i} 共同检索词",
                    f"{marker} 共同检索词 半导体公开说明 {i}。", parent=folder["id"])
        docs.append((marker, note["id"], folder["id"]))

    embedding_calls, chat_calls, locked = [], [], {}

    def fake_post(url, *, headers, json, timeout):
        assert url == "https://example.invalid/v1/embeddings"
        inputs = list(json["input"])
        embedding_calls.append(inputs)
        if len(embedding_calls) == 1:
            marker, doc_id, folder_id = next(
                item for item in docs if not any(item[0] in text for text in inputs))
            locked["marker"] = marker
            _lock_documents([folder_id])
        data = [{"index": i, "embedding": [1.0, float((i % 4) + 1)]} for i in range(len(inputs))]
        return httpx.Response(200, json={"data": data}, request=httpx.Request("POST", url))

    def fake_chat_text(messages, **kwargs):
        chat_calls.append(json.dumps(messages, ensure_ascii=False))
        return "答案要点 [1]"

    monkeypatch.setattr(httpx, "post", fake_post)
    monkeypatch.setattr(adapters, "chat_text", fake_chat_text)

    res = client.post("/v3/search/ask", headers=A, json={"query": "共同检索词"})
    assert res.status_code == 200, res.text
    marker = locked["marker"]
    assert len(embedding_calls) >= 2
    assert len(embedding_calls[0]) == 10  # query + 9 snippets on the first Bailian batch
    assert all(marker not in text for text in embedding_calls[1])
    assert len(chat_calls) == 1 and marker not in chat_calls[0]
    assert marker not in json.dumps(res.json()["citations"], ensure_ascii=False)


def test_search_ask_context_hash_rechecks_lock_and_refunds_before_chat(client, monkeypatch):
    doc = _doc(client, "导数笔记", "导数刻画瞬时变化率。")
    monkeypatch.setenv("DASHSCOPE_API_KEY", "sk-test-lock-key")
    monkeypatch.setenv("DASHSCOPE_BASE_URL", "https://example.invalid/v1")
    preview = client.post("/v3/ai/outbound-preview", headers=A, json={
        "purpose": "search_answer", "query": "导数"})
    assert preview.status_code == 200 and preview.json()["chars"] > 0
    before = client.get("/v3/entitlements", headers=A).json()["ai_used"]
    chat_calls, locked = [], {"done": False}
    real_build = outbound.build_outbound

    def locked_build(**kwargs):
        material = real_build(**kwargs)
        if not locked["done"]:
            locked["done"] = True
            _lock_documents([doc["id"]])
        return material

    monkeypatch.setattr(outbound, "build_outbound", locked_build)
    monkeypatch.setattr(adapters, "chat_text",
                        lambda *args, **kwargs: chat_calls.append(args) or "不应调用 [1]")
    res = client.post("/v3/search/ask", headers=A, json={
        "query": "导数", "context_hash": preview.json()["context_hash"]})
    assert res.status_code == 404 and res.json() == {"detail": "source_not_found"}
    assert chat_calls == []
    assert client.get("/v3/entitlements", headers=A).json()["ai_used"] == before


def test_checkin_rechecks_lock_before_grading_refunds_and_ends_grading(client, monkeypatch):
    secret = "GAMMA777"
    parent = _folder(client, "严格题私密夹")
    note = _doc(client, "严格题来源", f"# 物理\n\n{secret} 受热膨胀实验。", parent=parent["id"])
    derived = client.post(f"/v3/documents/{note['id']}/recall-enroll", headers=A,
                          json={"topic": "受热膨胀", "summary": f"{secret} 受热膨胀摘要。"})
    assert derived.status_code == 200, derived.text
    sid = derived.json()["source_id"]
    settings = client.patch("/v3/study/settings", headers=A,
                            json={"base_rev": 0, "mode": "strict", "source_ids": [sid]})
    assert settings.status_code == 200, settings.text
    day = client.post("/v3/study/today", headers=A, json={}).json()
    item = day["items"][0]
    day = client.post("/v3/study/progress", headers=A, json={
        "local_day": day["local_day"], "base_rev": day["rev"],
        "item_id": item["item_id"], "through": item["to"]}).json()
    ticket = client.post("/v3/study/challenge", headers=A,
                         json={"local_day": day["local_day"], "base_rev": day["rev"]})
    assert ticket.status_code == 200, ticket.text
    ticket = ticket.json()
    calls, locked = [], {"done": False}
    monkeypatch.setattr(adapters, "llm_config", lambda: ("url", "key", "model"))
    monkeypatch.setattr(adapters, "chat_text",
                        lambda messages, **kwargs: calls.append(messages) or
                        '{"rating":3,"quality":0.8,"missed":[],"feedback":"解释准确"}')
    real_describe = outbound.describe

    def describe_then_lock(*args, **kwargs):
        material = real_describe(*args, **kwargs)
        if not locked["done"]:
            locked["done"] = True
            _lock_documents([parent["id"]])
        return material

    monkeypatch.setattr(outbound, "describe", describe_then_lock)
    from lumina import entitlements
    refunds = []
    real_refund = entitlements.refund_model_locked

    def count_refund(conn, uid, billing_day):
        refunds.append((uid, billing_day))
        return real_refund(conn, uid, billing_day)

    monkeypatch.setattr(entitlements, "refund_model_locked", count_refund)
    before = client.get("/v3/entitlements", headers=A).json()["ai_used"]
    payload = {"local_day": day["local_day"], "base_rev": ticket["rev"],
               "challenge_id": ticket["challenge_id"], "input": "text", "answer": "受热后体积膨胀。"}
    res = client.post("/v3/study/checkin", headers=A, json=payload)
    assert res.status_code == 404 and res.json() == {"detail": "source_not_found"}
    assert secret not in res.text and calls == []
    assert len(refunds) == 1 and refunds[0] == ("A", db.now().date().isoformat())
    assert client.get("/v3/entitlements", headers=A).json()["ai_used"] == before
    with closing(db.connect()) as conn:
        row = conn.execute("SELECT quiz_json FROM study_days WHERE user_id='A'"
                           " ORDER BY local_day DESC LIMIT 1").fetchone()
        quiz = json.loads(row["quiz_json"])
        assert quiz.get("state") == "failed" and quiz.get("state") != "grading"
    today = client.post("/v3/study/today", headers=A, json={}).json()
    assert today["quiz_state"] != "grading"


def test_vision_preview_locked_text_annotation_matches_missing_404(client):
    folder = _folder(client, "批注私密夹")
    doc = _doc(client, "父笔记", "折射锁词内容。", parent=folder["id"])
    derived = client.post(f"/v3/documents/{doc['id']}/recall-enroll", headers=A,
                          json={"topic": "折射", "summary": "折射锁词摘要。"})
    assert derived.status_code == 200, derived.text
    sid = derived.json()["source_id"]
    unit = client.get(f"/v3/sources/{sid}/units", headers=A).json()["items"][0]
    with closing(db.connect()) as conn:
        snapshot = conn.execute("SELECT snapshot_hash FROM sources WHERE id=?", (sid,)).fetchone()["snapshot_hash"]
    quote = unit["body"][:2]
    anchor = {"v": 1, "snapshot_hash": snapshot, **unit["locator"], "from": 0, "to": len(quote)}
    ann = client.post("/v3/annotations", headers=A, json={
        "source_id": sid, "node_id": unit["node_id"], "anchor": anchor,
        "quote": quote, "comment": "纯文字批注", "client_id": "codex-text-1"})
    assert ann.status_code == 201, ann.text
    assert "image_url" not in ann.json()
    _lock_documents([folder["id"]])
    body = {"purpose": "vision", "query": "解释批注"}
    locked_res = client.post("/v3/ai/outbound-preview", headers=A,
                             json=dict(body, annotation_id=ann.json()["id"]))
    missing_res = client.post("/v3/ai/outbound-preview", headers=A,
                              json=dict(body, annotation_id="ann_missing"))
    assert locked_res.status_code == missing_res.status_code == 404
    assert locked_res.json() == missing_res.json() == {"detail": "annotation_not_found"}
    assert locked_res.json() != {"detail": "vision_unavailable"}


def test_due_estimated_minutes_counts_old_cards_due_today_with_zero_new_limit(client):
    settings = client.patch("/v3/study/settings", headers=A,
                            json={"base_rev": 0, "daily_new_limit": 0, "review_seconds_estimate": 45})
    assert settings.status_code == 200, settings.text
    with closing(db.connect()) as conn, db.tx(conn, "A"):
        conn.execute("INSERT INTO sources(id,kind,title,origin,atoms_json,owner_id) VALUES (?,?,?,?,?,?)",
                     ("src_today_due", "article", "当天到期", "provided", "[]", "A"))
        now = db.now()
        due_today = db.fmt(now - timedelta(minutes=5))
        reviewed = db.fmt(now - timedelta(days=1))
        for i in range(4):
            conn.execute(
                "INSERT INTO nodes(id,user_id,source_id,ordinal,concept_key,body,next_review_at,"
                "last_review_at,stability,difficulty,review_enabled) VALUES (?,?,?,?,?,?,?,?,?,?,1)",
                (f"today{i}", "A", "src_today_due", i, f"旧卡{i}", f"旧正文{i}",
                 due_today, reviewed, 5.0, 5.0))
    one = client.get("/reviews/due", headers=A, params={"limit": 1}).json()
    full = client.get("/reviews/due", headers=A, params={"limit": 100}).json()
    assert full["total"] == 4 and full["overdue_total"] == 0
    assert full["daily_new_remaining"] == 0
    assert one["estimated_minutes"] == full["estimated_minutes"] == 3
    assert len(one["items"]) == 1 and len(full["items"]) == 4


def test_checkin_rechecks_original_node_when_replan_clears_quiz_node_id(client, monkeypatch):
    secret = "GAMMA888"
    parent = _folder(client, "重排私密夹")
    note = _doc(client, "重排来源", f"# 物理\n\n{secret} 受热膨胀实验。", parent=parent["id"])
    derived = client.post(f"/v3/documents/{note['id']}/recall-enroll", headers=A,
                          json={"topic": "受热膨胀", "summary": f"{secret} 受热膨胀摘要。"})
    assert derived.status_code == 200, derived.text
    sid = derived.json()["source_id"]
    settings = client.patch("/v3/study/settings", headers=A,
                            json={"base_rev": 0, "mode": "strict", "source_ids": [sid]})
    assert settings.status_code == 200, settings.text
    settings_rev = settings.json()["rev"]
    day = client.post("/v3/study/today", headers=A, json={}).json()
    item = day["items"][0]
    day = client.post("/v3/study/progress", headers=A, json={
        "local_day": day["local_day"], "base_rev": day["rev"],
        "item_id": item["item_id"], "through": item["to"]}).json()
    ticket = client.post("/v3/study/challenge", headers=A,
                         json={"local_day": day["local_day"], "base_rev": day["rev"]})
    assert ticket.status_code == 200, ticket.text
    ticket = ticket.json()
    calls, state = [], {}

    def fake_chat(messages, **kwargs):
        calls.append(messages)
        return '{"rating":3,"quality":0.8,"missed":[],"feedback":"解释准确"}'

    monkeypatch.setattr(adapters, "llm_config", lambda: ("url", "key", "model"))
    monkeypatch.setattr(adapters, "chat_text", fake_chat)
    real_describe = outbound.describe

    def describe_lock_and_replan(*args, **kwargs):
        material = real_describe(*args, **kwargs)
        if not state.get("done"):
            state["done"] = True
            _lock_documents([parent["id"]])
            # Real PATCH re-plans the strict day with 50 minutes, clearing quiz_node_id.
            with TestClient(create_app()) as other:
                patched = other.patch("/v3/study/settings", headers=A,
                                      json={"base_rev": settings_rev, "minutes": 50})
            state["patch_status"] = patched.status_code
        return material

    monkeypatch.setattr(outbound, "describe", describe_lock_and_replan)
    before = client.get("/v3/entitlements", headers=A).json()["ai_used"]
    payload = {"local_day": day["local_day"], "base_rev": ticket["rev"],
               "challenge_id": ticket["challenge_id"], "input": "text", "answer": "受热后体积膨胀。"}
    res = client.post("/v3/study/checkin", headers=A, json=payload)
    assert state.get("patch_status") == 200
    assert res.status_code == 404 and res.json() == {"detail": "source_not_found"}
    assert secret not in res.text and calls == []
    assert client.get("/v3/entitlements", headers=A).json()["ai_used"] == before
    with closing(db.connect()) as conn:
        row = conn.execute("SELECT quiz_node_id, quiz_json FROM study_days WHERE user_id='A'"
                           " ORDER BY local_day DESC LIMIT 1").fetchone()
        assert row["quiz_node_id"] is None
        assert json.loads(row["quiz_json"]).get("state") != "grading"


def test_concurrent_context_free_asks_each_refund_when_parent_locks(client, monkeypatch):
    with closing(db.connect()) as conn:
        db.ensure_user(conn, "A")
        with db.tx(conn, "A"):
            conn.execute("UPDATE users SET plan='pro_month', plan_until=? WHERE id='A'",
                         (db.fmt(db.now() + timedelta(days=1)),))
    monkeypatch.setenv("DASHSCOPE_API_KEY", "sk-test-lock-key")
    monkeypatch.setenv("DASHSCOPE_BASE_URL", "https://example.invalid/v1")
    monkeypatch.setenv("BAILIAN_EMBEDDING_MODEL", "text-embedding-v3")
    folder = _folder(client, "并发检索私密夹")
    _doc(client, "并发检索笔记", "共同检索词 并发退款说明。", parent=folder["id"])
    arrived1, arrived2 = Event(), Event()
    release1, release2 = Event(), Event()
    embedding_calls, chat_calls = [], []

    def fake_post(url, *, headers, json, timeout):
        assert url == "https://example.invalid/v1/embeddings"
        inputs = list(json["input"])
        embedding_calls.append(inputs)
        index = len(embedding_calls) - 1
        if index == 0:
            arrived1.set()
            assert release1.wait(5)
        else:
            arrived2.set()
            assert release2.wait(5)
        data = [{"index": i, "embedding": [1.0, float((i % 3) + 1)]} for i in range(len(inputs))]
        return httpx.Response(200, json={"data": data}, request=httpx.Request("POST", url))

    monkeypatch.setattr(httpx, "post", fake_post)
    monkeypatch.setattr(adapters, "chat_text",
                        lambda *args, **kwargs: chat_calls.append(args) or "不应调用 [1]")
    outcomes = []

    def run(index, done):
        with closing(db.connect()) as conn:
            user = db.ensure_user(conn, "A")
            request = SimpleNamespace(headers=SimpleNamespace(getlist=lambda name: []))
            try:
                bailian_ai.ask(bailian_ai.Ask(query="共同检索词"), request, (conn, user))
                outcomes.append((index, 200, None))
            except HTTPException as exc:
                outcomes.append((index, exc.status_code, exc.detail))
        done.set()

    done1, done2 = Event(), Event()
    first = Thread(target=run, args=(0, done1))
    first.start()
    assert arrived1.wait(5)
    second = Thread(target=run, args=(1, done2))
    second.start()
    assert arrived2.wait(5)
    _lock_documents([folder["id"]])
    release1.set()
    assert done1.wait(5)
    release2.set()
    assert done2.wait(5)
    first.join()
    second.join()
    assert sorted(outcomes) == [(0, 404, "source_not_found"), (1, 404, "source_not_found")]
    assert len(embedding_calls) == 2 and chat_calls == []
    assert client.get("/v3/entitlements", headers=A).json()["ai_used"] == 0
