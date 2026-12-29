"""Wave 1B final closure: expired tickets, invalid target ordering and unsent connect refunds."""

from contextlib import closing
from datetime import timedelta
import json

from fastapi import HTTPException
import httpx

from conftest import A
from lumina import db, entitlements, outbound

SECRET = "REFEUND993"
ANSWER = "受热后分子间距增大，体积膨胀。"
GOOD = '{"rating":3,"quality":0.8,"missed":[],"feedback":"解释准确"}'


def _folder(client, title):
    res = client.post("/v3/documents", headers=A, json={"kind": "folder", "title": title, "parent_id": None})
    assert res.status_code == 201, res.text
    return res.json()


def _doc(client, title, markdown, parent=None):
    res = client.post("/v3/documents", headers=A, json={
        "kind": "note", "title": title, "markdown": markdown, "parent_id": parent})
    assert res.status_code == 201, res.text
    return res.json()


def _model_env(monkeypatch, *, model="qwen-plus", embedding=False):
    monkeypatch.setenv("DASHSCOPE_API_KEY", "sk-test-refund-key")
    monkeypatch.setenv("DASHSCOPE_BASE_URL", "https://example.invalid/v1")
    monkeypatch.setenv("BAILIAN_CHAT_MODEL", model)
    if embedding:
        monkeypatch.setenv("BAILIAN_EMBEDDING_MODEL", "text-embedding-v3")


def _used(client):
    return client.get("/v3/entitlements", headers=A).json()["ai_used"]


def _count_refunds(monkeypatch):
    refunds = []
    real_refund = entitlements.refund_model_locked

    def counting(conn, uid, billing_day):
        refunds.append((uid, billing_day))
        return real_refund(conn, uid, billing_day)

    monkeypatch.setattr(entitlements, "refund_model_locked", counting)
    return refunds


def _quiz(client, topic="受热膨胀", secret=SECRET):
    parent = _folder(client, f"退款私密夹{secret}")
    note = _doc(client, "退款来源", f"# 物理\n\n{secret} {topic}实验。", parent=parent["id"])
    derived = client.post(f"/v3/documents/{note['id']}/recall-enroll", headers=A,
                          json={"topic": topic, "summary": f"{secret} {topic}摘要。"})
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
    return parent, day, ticket.json()


def _payload(day, ticket, answer=ANSWER):
    return {"local_day": day["local_day"], "base_rev": ticket["rev"],
            "challenge_id": ticket["challenge_id"], "input": "text", "answer": answer}


def _stored_quiz(client):
    with closing(db.connect()) as conn:
        row = conn.execute("SELECT quiz_json FROM study_days WHERE user_id='A'"
                           " ORDER BY local_day DESC LIMIT 1").fetchone()
        return json.loads(row["quiz_json"])


def _timeout_post(calls, exc):
    def fake_post(*args, **kwargs):
        url = args[0] if args else kwargs.get("url")
        calls.append(str(url))
        raise exc

    return fake_post


def _ok_post(calls, answer=GOOD):
    def fake_post(*args, **kwargs):
        url = args[0] if args else kwargs.get("url")
        calls.append(str(url))
        return httpx.Response(200, json={"choices": [{"message": {"content": answer}}]},
                              request=httpx.Request("POST", str(url)))

    return fake_post


def test_checkin_expired_ticket_after_reservation_refunds_once_zero_calls_and_clears_grading(
        client, monkeypatch, clock):
    _model_env(monkeypatch)
    _, day, ticket = _quiz(client)
    clock.advance(seconds=119)
    calls = []
    monkeypatch.setattr(httpx, "post", _timeout_post(calls, AssertionError("model must not be called")))
    refunds = _count_refunds(monkeypatch)
    real_describe = outbound.describe

    def describe_advance(*args, **kwargs):
        clock.advance(seconds=2)  # past the 120s ticket expiry, after reservation
        return real_describe(*args, **kwargs)

    monkeypatch.setattr(outbound, "describe", describe_advance)
    before = _used(client)
    res = client.post("/v3/study/checkin", headers=A, json=_payload(day, ticket))
    assert res.status_code == 409 and res.json()["detail"] == "invalid_ticket"
    assert calls == [] and _used(client) == before == 0
    assert len(refunds) == 1 and refunds[0] == ("A", db.now().date().isoformat())
    assert _stored_quiz(client).get("state") != "grading"
    today = client.post("/v3/study/today", headers=A, json={}).json()
    assert today["quiz_state"] != "grading"
    again = client.post("/v3/study/challenge", headers=A,
                        json={"local_day": today["local_day"], "base_rev": today["rev"]})
    assert again.status_code == 200, again.text


def test_invalid_target_zero_charge_zero_calls_and_no_grading_residue(client, monkeypatch):
    calls = []
    monkeypatch.setattr(httpx, "post", _timeout_post(calls, AssertionError("no outbound expected")))
    _model_env(monkeypatch, model="model@latest")
    _doc(client, "导数笔记", "导数刻画瞬时变化率。")
    ask = client.post("/v3/search/ask", headers=A, json={"query": "导数"})
    assert ask.status_code == 422 and ask.json() == {"detail": "invalid_target"}
    _, day, ticket = _quiz(client)
    res = client.post("/v3/study/checkin", headers=A, json=_payload(day, ticket))
    assert res.status_code == 422 and res.json() == {"detail": "invalid_target"}
    assert calls == [] and _used(client) == 0
    assert _stored_quiz(client).get("state") != "grading"
    today = client.post("/v3/study/today", headers=A, json={}).json()
    assert today["quiz_state"] == "pending"
    _model_env(monkeypatch, model="qwen-plus")
    again = client.post("/v3/study/challenge", headers=A,
                        json={"local_day": today["local_day"], "base_rev": today["rev"]})
    assert again.status_code == 200, again.text


def test_invalid_target_locked_quiz_answers_404_before_422(client, monkeypatch):
    monkeypatch.setattr(httpx, "post", _timeout_post([], AssertionError("no outbound expected")))
    _model_env(monkeypatch, model="model@latest")
    parent, day, ticket = _quiz(client)
    with closing(db.connect()) as conn, db.tx(conn, "A"):
        conn.execute("UPDATE documents SET ai_excluded=1, rev=rev+1 WHERE id=?", (parent["id"],))
    res = client.post("/v3/study/checkin", headers=A, json=_payload(day, ticket))
    assert res.status_code == 404 and res.json() == {"detail": "source_not_found"}
    assert _used(client) == 0


def test_ask_first_embedding_connect_timeout_refunds_once(client, monkeypatch):
    _model_env(monkeypatch, embedding=True)
    with closing(db.connect()) as conn:
        db.ensure_user(conn, "A")
        with db.tx(conn, "A"):
            conn.execute("UPDATE users SET plan='pro_month', plan_until=? WHERE id='A'",
                         (db.fmt(db.now() + timedelta(days=1)),))
    _doc(client, "受热笔记", "受热膨胀实验记录。")
    calls = []
    monkeypatch.setattr(httpx, "post", _timeout_post(calls, httpx.ConnectTimeout("connect timed out")))
    refunds = _count_refunds(monkeypatch)
    res = client.post("/v3/search/ask", headers=A, json={"query": "受热膨胀"})
    assert res.status_code == 502 and res.json() == {"detail": "upstream_failed"}
    assert calls and all("/embeddings" in url for url in calls)
    assert _used(client) == 0 and len(refunds) == 1


def test_ask_context_free_chat_connect_timeout_refunds_once(client, monkeypatch):
    _model_env(monkeypatch)
    _doc(client, "受热笔记", "受热膨胀实验记录。")
    calls = []
    monkeypatch.setattr(httpx, "post", _timeout_post(calls, httpx.ConnectTimeout("connect timed out")))
    refunds = _count_refunds(monkeypatch)
    res = client.post("/v3/search/ask", headers=A, json={"query": "受热膨胀"})
    assert res.status_code == 502 and res.json() == {"detail": "upstream_failed"}
    assert len(calls) == 1 and calls[0].endswith("/chat/completions")
    assert _used(client) == 0 and len(refunds) == 1


def test_ask_context_hash_chat_connect_timeout_refunds_once(client, monkeypatch):
    _model_env(monkeypatch)
    _doc(client, "受热笔记", "受热膨胀实验记录。")
    preview = client.post("/v3/ai/outbound-preview", headers=A,
                          json={"purpose": "search_answer", "query": "受热膨胀"})
    assert preview.status_code == 200 and preview.json()["chars"] > 0
    calls = []
    monkeypatch.setattr(httpx, "post", _timeout_post(calls, httpx.ConnectTimeout("connect timed out")))
    refunds = _count_refunds(monkeypatch)
    res = client.post("/v3/search/ask", headers=A, json={
        "query": "受热膨胀", "context_hash": preview.json()["context_hash"]})
    assert res.status_code == 502 and res.json() == {"detail": "upstream_failed"}
    assert len(calls) == 1 and calls[0].endswith("/chat/completions")
    assert _used(client) == 0 and len(refunds) == 1


def test_checkin_grade_connect_timeout_refunds_once_and_clears_grading(client, monkeypatch):
    _model_env(monkeypatch)
    _, day, ticket = _quiz(client)
    calls = []
    monkeypatch.setattr(httpx, "post", _timeout_post(calls, httpx.ConnectTimeout("connect timed out")))
    refunds = _count_refunds(monkeypatch)
    res = client.post("/v3/study/checkin", headers=A, json=_payload(day, ticket))
    assert res.status_code == 502
    assert len(calls) == 1 and calls[0].endswith("/chat/completions")
    assert _used(client) == 0 and len(refunds) == 1
    assert _stored_quiz(client).get("state") == "failed"
    today = client.post("/v3/study/today", headers=A, json={}).json()
    assert today["quiz_state"] != "grading"
    again = client.post("/v3/study/challenge", headers=A,
                        json={"local_day": today["local_day"], "base_rev": today["rev"]})
    assert again.status_code == 200, again.text


def test_ask_chat_read_timeout_stays_charged_once(client, monkeypatch):
    _model_env(monkeypatch)
    _doc(client, "受热笔记", "受热膨胀实验记录。")
    calls = []
    monkeypatch.setattr(httpx, "post", _timeout_post(calls, httpx.ReadTimeout("read timed out")))
    refunds = _count_refunds(monkeypatch)
    res = client.post("/v3/search/ask", headers=A, json={"query": "受热膨胀"})
    assert res.status_code == 502 and res.json() == {"detail": "upstream_failed"}
    assert len(calls) == 1 and calls[0].endswith("/chat/completions")
    assert _used(client) == 1 and refunds == []


def test_checkin_grade_read_timeout_stays_charged_once_and_clears_grading(client, monkeypatch):
    _model_env(monkeypatch)
    _, day, ticket = _quiz(client)
    calls = []
    monkeypatch.setattr(httpx, "post", _timeout_post(calls, httpx.ReadTimeout("read timed out")))
    refunds = _count_refunds(monkeypatch)
    res = client.post("/v3/study/checkin", headers=A, json=_payload(day, ticket))
    assert res.status_code == 502
    assert len(calls) == 1 and calls[0].endswith("/chat/completions")
    assert _used(client) == 1 and refunds == []
    assert _stored_quiz(client).get("state") == "failed"
    today = client.post("/v3/study/today", headers=A, json={}).json()
    assert today["quiz_state"] != "grading"


def test_checkin_guard_aborts_reservation_when_describe_raises(client, monkeypatch):
    _model_env(monkeypatch)
    _, day, ticket = _quiz(client)
    calls = []
    monkeypatch.setattr(httpx, "post", _ok_post(calls))
    refunds = _count_refunds(monkeypatch)

    def bad_describe(*args, **kwargs):
        raise HTTPException(422, "invalid_target")

    monkeypatch.setattr(outbound, "describe", bad_describe)
    res = client.post("/v3/study/checkin", headers=A, json=_payload(day, ticket))
    assert res.status_code == 422 and res.json() == {"detail": "invalid_target"}
    assert calls == [] and _used(client) == 0 and len(refunds) == 1
    assert _stored_quiz(client).get("state") != "grading"
