"""Wave 1A V14-09 (index preview / copy / explicit replace) and V14-10 (masked recall enrollment)."""
import json

from test_v3_graph import create, totals, upload
from test_v3_icap import BODY, CHECK

ENDPOINT = "/v3/graph/index-note"


def _state(client):
    return [totals(), client.get("/v3/documents", headers={"X-User-Id": "A"}).json()]


def test_index_preview_is_read_only_and_reports_the_current_revision(client):
    create(client, "基础", tags=["阅读"], markdown="[[独立]]")
    create(client, "独立")
    upload(client, "微积分", "偏导数：固定其他自变量。")
    before = _state(client)
    preview = client.post(ENDPOINT, headers={"X-User-Id": "A"}, json={"mode": "preview"})
    assert preview.status_code == 200
    body = preview.json()
    assert body["mode"] == "preview" and body["created"] is True and body["base_rev"] == 0
    assert body["title"] == "知识库索引" and body["linked_notes"] == 2 and body["sources"] == 1 and body["concepts"] == 1
    assert body["markdown"].startswith("# 知识库索引\n") and "## 核心概念" in body["markdown"]
    assert body["doc_id"].startswith("doc_") and _state(client) == before  # zero writes, zero quota change
    assert client.get("/v3/documents/" + body["doc_id"], headers={"X-User-Id": "A"}).status_code == 404


def test_index_copy_creates_a_second_root_note_and_leaves_the_old_index_alone(client):
    first = client.post(ENDPOINT, headers={"X-User-Id": "A"}).json()
    old = client.get("/v3/documents/" + first["doc_id"], headers={"X-User-Id": "A"}).json()
    preview = client.post(ENDPOINT, headers={"X-User-Id": "A"}, json={"mode": "preview"}).json()
    assert preview["base_rev"] == 1 and preview["created"] is False and preview["doc_id"] == first["doc_id"]
    copied = client.post(ENDPOINT, headers={"X-User-Id": "A"}, json={"mode": "copy"})
    assert copied.status_code == 201
    body = copied.json()
    assert body["mode"] == "copy" and body["created"] is True and body["base_rev"] == 1
    assert body["doc_id"] != first["doc_id"] and body["title"] == "知识库索引 2"
    fresh = client.get("/v3/documents/" + body["doc_id"], headers={"X-User-Id": "A"}).json()
    assert fresh["parent_id"] is None and fresh["rev"] == 1 and fresh["markdown"] == body["markdown"]
    assert client.get("/v3/documents/" + first["doc_id"], headers={"X-User-Id": "A"}).json()["rev"] == old["rev"]
    again = client.post(ENDPOINT, headers={"X-User-Id": "A"}, json={"mode": "copy"}).json()
    assert again["title"] == "知识库索引 3"  # a unique title for every copy
    assert client.post(ENDPOINT, headers={"X-User-Id": "B"}, json={"mode": "copy"}).status_code == 201


def test_index_replace_requires_the_revision_the_user_saw(client):
    create(client, "新笔记")
    created = client.post(ENDPOINT, headers={"X-User-Id": "A"}).json()
    path = "/v3/documents/" + created["doc_id"]
    create(client, "另一篇")  # the graph changed after the index was written
    preview = client.post(ENDPOINT, headers={"X-User-Id": "A"}, json={"mode": "preview"}).json()
    stale = client.post(ENDPOINT, headers={"X-User-Id": "A"}, json={"mode": "replace", "base_rev": 5})
    assert stale.status_code == 409 and stale.json() == {"detail": "revision_conflict", "rev": preview["base_rev"]}
    assert client.get(path, headers={"X-User-Id": "A"}).json()["rev"] == 1
    replaced = client.post(ENDPOINT, headers={"X-User-Id": "A"},
                           json={"mode": "replace", "base_rev": preview["base_rev"]})
    assert replaced.status_code == 200
    body = replaced.json()
    assert body["mode"] == "replace" and body["created"] is False and body["doc_id"] == created["doc_id"]
    assert body["base_rev"] == preview["base_rev"] + 1 and body["markdown"] == preview["markdown"]
    current = client.get(path, headers={"X-User-Id": "A"}).json()
    assert current["rev"] == 2 and current["markdown"] == preview["markdown"]
    assert current["title"] == "知识库索引"
    assert client.post(ENDPOINT, headers={"X-User-Id": "B"}, json={"mode": "replace", "base_rev": 1}).status_code == 409


def test_index_modes_reject_unknown_fields_and_legacy_calls_keep_the_old_shape(client):
    create(client, "基础")
    legacy = client.post(ENDPOINT, headers={"X-User-Id": "A"})
    assert legacy.status_code == 201 and legacy.json() == {
        "doc_id": legacy.json()["doc_id"], "title": "知识库索引", "created": True, "linked_notes": 1,
        "sources": 0, "concepts": 0}
    empty = client.post(ENDPOINT, headers={"X-User-Id": "A"}, json={})
    assert empty.status_code == 200 and "mode" not in empty.json() and empty.json()["created"] is False
    for body in ({"mode": "merge"}, {"mode": "preview", "base_rev": 0}, {"mode": "preview", "base_rev": 1.0},
                 {"mode": "copy", "extra": 1}, {"mode": "preview", "title": "x"}):
        assert client.post(ENDPOINT, headers={"X-User-Id": "A"}, json=body).status_code == 422, body
    # A replace without the revision the user saw is a conflict, never an implicit overwrite.
    missing = client.post(ENDPOINT, headers={"X-User-Id": "A"}, json={"mode": "replace"})
    assert missing.status_code == 409 and missing.json()["detail"] == "revision_conflict"
    totals()


def test_masked_recall_enrolls_only_when_the_retelling_holds(client, monkeypatch):
    from lumina import adapters

    path = "/v3/documents/" + create(client, "讲义", BODY)
    held = client.post(path + "/recall-check", headers={"X-User-Id": "A"},
                       json=dict(CHECK, answer=BODY, enroll_fsrs=True)).json()
    assert held["enrolled_source_id"] and held["enrolled_source_id"].startswith("src_")
    for answer in ("今天天气很好，适合散步。", "割线逼近切线。"):  # unrelated, or only partly covered
        weak = client.post(path + "/recall-check", headers={"X-User-Id": "A"},
                           json=dict(CHECK, answer=answer, enroll_fsrs=True)).json()
        assert weak["verdict"] in ("partly", "reconsider") and weak["enrolled_source_id"] is None
    plain = client.post(path + "/recall-check", headers={"X-User-Id": "A"}, json=CHECK).json()
    assert plain["enrolled_source_id"] is None

    from types import SimpleNamespace

    from lumina import icap
    monkeypatch.setattr(icap.bailian_ai, "settings", lambda: SimpleNamespace(key="k", chat="m", speech_key=None))
    monkeypatch.setattr(adapters, "llm_config", lambda: ("url", "key", "model"))
    monkeypatch.setattr(adapters, "chat_text", lambda *a, **k: json.dumps(
        {"verdict": "partly", "feedback": "抓住了方向", "follow_up": "条件是什么？"}))
    graded = client.post(path + "/recall-check", headers={"X-User-Id": "A"},
                         json=dict(CHECK, answer=CHECK["answer"], enroll_fsrs=True)).json()
    assert graded["mode"] == "model" and graded["verdict"] == "partly" and graded["enrolled_source_id"] is None
    monkeypatch.setattr(adapters, "chat_text", lambda *a, **k: json.dumps(
        {"verdict": "holds", "feedback": "对得上", "follow_up": None}))
    strong = client.post(path + "/recall-check", headers={"X-User-Id": "A"},
                         json=dict(CHECK, answer=CHECK["answer"], enroll_fsrs=True)).json()
    assert strong["enrolled_source_id"].startswith("src_")
    explicit = client.post(path + "/recall-enroll", headers={"X-User-Id": "A"},
                           json=dict(topic=CHECK["topic"], summary=CHECK["answer"])).json()
    assert explicit["enrolled"] == 1 and explicit["source_id"].startswith("src_")  # explicit enrollment is unchanged
