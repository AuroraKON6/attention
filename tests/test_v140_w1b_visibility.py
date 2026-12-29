"""Wave 1B V14-22 AI-invisible lock: parent-chain inheritance, selection guards and queued tasks."""

from contextlib import closing
from datetime import timedelta
from io import BytesIO
import json
import zipfile

from fastapi import HTTPException
import pytest

from conftest import A, B
from lumina import adapters, ai_visibility, db, graph_insight, outbound, study_context, tutor, vibe_learn, vibe_suggestions


def _doc(client, title="笔记", markdown="# 笔记\n\n锁词与秘密内容。", parent=None, headers=A):
    res = client.post("/v3/documents", headers=headers, json={
        "kind": "note", "title": title, "markdown": markdown, "parent_id": parent})
    assert res.status_code == 201, res.text
    return res.json()


def _folder(client, title="文件夹", parent=None, headers=A):
    res = client.post("/v3/documents", headers=headers, json={
        "kind": "folder", "title": title, "parent_id": parent})
    assert res.status_code == 201, res.text
    return res.json()


def _lock(client, row, value=1, headers=A):
    current = client.get(f"/v3/documents/{row['id']}", headers=headers).json()
    res = client.patch(f"/v3/documents/{row['id']}", headers=headers,
                       json={"base_rev": current["rev"], "ai_excluded": value})
    assert res.status_code == 200, res.text
    return res.json()


def _ask(client, query, **extra):
    return client.post("/v3/search/ask", headers=A, json={"query": query, **extra})


def test_document_ai_excluded_inherits_chain_preserves_listing_and_still_allows_local_read(client):
    folder = _folder(client, "私密夹")
    sub = _folder(client, "子夹", folder["id"])
    child = _doc(client, "子笔记", "# 子\n\n锁词专有内容。", sub["id"])
    grand = _doc(client, "孙笔记", "孙笔记锁词内容。", sub["id"])
    assert child["ai_excluded"] == 0 and child["effective_ai_excluded"] == 0
    locked_folder = _lock(client, folder, 1)
    assert locked_folder["ai_excluded"] == 1 and locked_folder["effective_ai_excluded"] == 1
    grand_read = client.get(f"/v3/documents/{grand['id']}", headers=A).json()
    assert grand_read["ai_excluded"] == 0 and grand_read["effective_ai_excluded"] == 1
    assert grand_read["markdown"] == "孙笔记锁词内容。"
    assert client.get(f"/v3/documents/{child['id']}", headers=A).json()["effective_ai_excluded"] == 1
    listing = client.get("/v3/documents", headers=A).json()["items"]
    for row in listing:
        assert set(row) == {"id", "title", "kind", "tags", "updated_at", "rev", "parent_id",
                            "ai_excluded", "effective_ai_excluded"}
        assert row["effective_ai_excluded"] == 1
    assert next(row for row in listing if row["id"] == folder["id"])["ai_excluded"] == 1
    # The owner's local read, edit and Markdown export are never blocked and need no PIN.
    assert client.get(f"/v3/documents/{child['id']}/markdown", headers=A).text == "# 子\n\n锁词专有内容。"
    edited = client.patch(f"/v3/documents/{grand['id']}", headers=A,
                          json={"base_rev": grand["rev"], "markdown": "孙笔记锁词内容。补充一句。"})
    assert edited.status_code == 200 and edited.json()["effective_ai_excluded"] == 1
    # Local keyword search may show own locked material; AI context treats it as absent.
    hits = client.get("/v3/search", headers=A, params={"q": "锁词"}).json()["hits"]
    assert hits and any(h.get("target", {}).get("doc_id") in {child["id"], grand["id"]} for h in hits)
    answer = _ask(client, "锁词").json()
    assert answer["mode"] == "local" and answer["citations"] == []
    pv = client.post("/v3/ai/outbound-preview", headers=A,
                     json={"purpose": "search_answer", "query": "锁词"}).json()
    assert pv["chars"] == 0
    # A revoked ancestor unlocks descendants; moving a note under a locked folder locks it too.
    unlocked = _lock(client, folder, 0)
    assert unlocked["effective_ai_excluded"] == 0
    assert client.get(f"/v3/documents/{grand['id']}", headers=A).json()["effective_ai_excluded"] == 0
    assert all(set(row) == {"id", "title", "kind", "tags", "updated_at", "rev", "parent_id"}
               for row in client.get("/v3/documents", headers=A).json()["items"])
    locked_sub = _lock(client, sub, 1)
    moved = client.patch(f"/v3/documents/{grand['id']}", headers=A,
                         json={"base_rev": edited.json()["rev"], "parent_id": None})
    assert moved.json()["effective_ai_excluded"] == 0
    back = client.patch(f"/v3/documents/{grand['id']}", headers=A,
                        json={"base_rev": moved.json()["rev"], "parent_id": sub["id"]})
    assert back.json()["effective_ai_excluded"] == 1
    assert locked_sub["ai_excluded"] == 1
    # Validation is strict integer 0|1; patch cannot erase its stored value with null.
    for bad in ({"ai_excluded": 2}, {"ai_excluded": "1"}, {"ai_excluded": True}, {"ai_excluded": None}):
        res = client.patch(f"/v3/documents/{child['id']}", headers=A,
                           json={"base_rev": client.get(f"/v3/documents/{child['id']}", headers=A).json()["rev"], **bad})
        assert res.status_code == 422, (bad, res.text)
    assert client.post("/v3/documents", headers=A, json={
        "kind": "note", "title": "bad", "ai_excluded": 3}).status_code == 422


def test_locked_document_derivatives_attachments_and_queued_work_fail_closed(client):
    home = _folder(client, "资料夹")
    attachment = _doc(client, "附件笔记", "# 附件\n\n折射锁词实验记录。", home["id"])
    derived = client.post(f"/v3/documents/{attachment['id']}/recall-enroll", headers=A,
                          json={"topic": "折射", "summary": "折射锁词实验记录"})
    assert derived.status_code == 200
    derived_sid = derived.json()["source_id"]
    derived_node = client.get(f"/v3/sources/{derived_sid}/units", headers=A).json()["items"][0]["node_id"]
    # Before lock the derived source resolves both through assert_ai_allowed and Studio preview.
    with closing(db.connect()) as conn:
        assert ai_visibility.assert_ai_allowed(conn, "A", source_ids=[derived_sid], node_ids=[derived_node]) is True
    _lock(client, home, 1)  # parent lock propagates to the attachment note and its derivative
    with closing(db.connect()) as conn:
        assert attachment["id"] in ai_visibility.locked_documents(conn, "A")
        assert derived_sid in ai_visibility.locked_sources(conn, "A")
        for args in ({"doc_ids": [attachment["id"]]}, {"source_ids": [derived_sid]}, {"node_ids": [derived_node]}):
            with pytest.raises(HTTPException) as caught:
                ai_visibility.assert_ai_allowed(conn, "A", **args)
            assert caught.value.status_code == 404 and caught.value.detail == "not found"
    assert _ask(client, "折射锁词").json()["citations"] == []
    assert client.get("/v3/studio/sources", headers=A).json()["items"] == []
    for ref in ("doc:" + attachment["id"], "src:" + derived_sid):
        pv = client.post("/v3/ai/outbound-preview", headers=A, json={"purpose": "studio", "source_refs": [ref]})
        assert pv.status_code == 404 and pv.json() == {"detail": "source_not_found"}
    chat_doc = client.post("/v3/studio/chat", headers=A, json={
        "source_refs": ["doc:" + attachment["id"]],
        "messages": [{"role": "user", "content": "解释折射"}], "stream": False})
    assert chat_doc.status_code == 404 and chat_doc.json() == {"detail": "source_not_found"}
    chat_src = client.post("/v3/studio/chat", headers=A, json={
        "source_refs": ["src:" + derived_sid],
        "messages": [{"role": "user", "content": "解释折射"}], "stream": False})
    assert chat_src.status_code == 404 and chat_src.json() == {"detail": "source_not_found"}
    diff = client.post(f"/nodes/{derived_node}/diff", headers=A, json={"selection": "折射"})
    assert diff.status_code == 404 and diff.json() == {"detail": "node_not_found"}
    # Studio preview and queued jobs re-read the lock before any model send.
    job_doc = _doc(client, "任务笔记", "任务原文内容。")
    created = client.post("/v3/studio/jobs", headers=A, json={
        "studio_kind": "flashcards", "mode": "draft", "source_refs": ["doc:" + job_doc["id"]]})
    assert created.status_code in (200, 201, 202), created.text
    work = created.json()
    _lock(client, job_doc, 1)
    render = client.post(f"/v3/studio/works/{work['id']}/render", headers=A, json={"base_rev": work["rev"]})
    assert render.status_code == 404 and render.json() == {"detail": "source_not_found"}
    saved = client.get(f"/v3/studio/works/{work['id']}", headers=A).json()
    assert saved["status"] == "draft" and saved["rev"] == work["rev"]
    # Moving the attachment out of the locked folder makes its derivative visible again.
    attachment_now = client.get(f"/v3/documents/{attachment['id']}", headers=A).json()
    client.patch(f"/v3/documents/{attachment['id']}", headers=A,
                 json={"base_rev": attachment_now["rev"], "parent_id": None}).raise_for_status()
    with closing(db.connect()) as conn:
        assert derived_sid not in ai_visibility.locked_sources(conn, "A")
    assert client.post("/v3/ai/outbound-preview", headers=A, json={
        "purpose": "studio", "source_refs": ["src:" + derived_sid]}).status_code == 200


def test_gloss_recall_concepts_and_graph_insight_apply_the_same_guard(client):
    body = "导数刻画瞬时变化率。切线斜率等于导数。"
    doc = _doc(client, "导数", body)
    _lock(client, doc, 1)
    for path, payload, detail in (
        (f"/v3/documents/{doc['id']}/recall-check",
         {"topic": "导数", "section_text": body, "answer": body}, "note_not_found"),
        (f"/v3/documents/{doc['id']}/recall-enroll", {"topic": "导数", "summary": body}, "note_not_found"),
        (f"/v3/documents/{doc['id']}/gloss",
         {"selection": "导数", "passage": body, "mode": "explain"}, "note_not_found"),
        ("/v3/ai/extract-concepts", {"doc_id": doc["id"]}, "note_not_found"),
        ("/v3/graph/insight", {"view": "note", "doc_id": doc["id"], "node_ids": ["n0"]}, "document_not_found"),
        ("/v3/graph/insight", {"view": "library", "node_ids": [doc["id"]]}, "node_not_found"),
    ):
        res = client.post(path, headers=A, json=payload)
        assert res.status_code == 404 and res.json() == {"detail": detail}, (path, res.text)
    assert _ask(client, "导数").json()["citations"] == []
    # Foreign and missing ids keep ordinary 404 without revealing a locked object's body.
    missing = client.post("/v3/graph/insight", headers=A,
                          json={"view": "note", "doc_id": "missing", "node_ids": ["n0"]})
    assert missing.status_code == 404 and missing.json() == {"detail": "document_not_found"}
    foreign = client.post("/v3/ai/extract-concepts", headers=B, json={"doc_id": doc["id"]})
    assert foreign.status_code == 404 and foreign.json() == {"detail": "note_not_found"}


def test_tutor_vibe_and_outbound_resolution_treat_locked_material_as_absent(client):
    body = "折射锁词实验：光从空气进入水时改变方向。"
    doc = _doc(client, "光学锁词", body)
    derived = client.post(f"/v3/documents/{doc['id']}/recall-enroll", headers=A,
                          json={"topic": "折射", "summary": "折射锁词摘要"})
    derived_sid = derived.json()["source_id"]
    derived_node = client.get(f"/v3/sources/{derived_sid}/units", headers=A).json()["items"][0]["node_id"]
    _lock(client, doc, 1)
    with closing(db.connect()) as conn:
        user = db.ensure_user(conn, "A")
        with pytest.raises(HTTPException) as caught:
            study_context.prepare((conn, user), "study_ask",
                                  {"input": "text", "text": "解释", "doc_id": doc["id"]})
        assert caught.value.status_code == 404 and caught.value.detail == "note_not_found"
        assert tutor._active_note(conn, "A", doc["id"]) is None
        assert tutor._active_source(conn, "A", derived_sid) is None
        conn.execute("UPDATE nodes SET start_sec=0 WHERE id=?", (derived_node,))
        assert tutor._node_at(conn, "A", derived_sid, 0) is None
        basis = vibe_suggestions._collect(conn, "A")
        assert basis["notes"] == [] and basis["sources"] == [] and basis["note_count"] == 0
        locked_topic = {"qas": [{"citations": [{"target": {"doc_id": doc["id"]}}]}]}
        with pytest.raises(HTTPException) as caught:
            vibe_learn._topic_allowed(conn, "A", locked_topic)
        assert caught.value.status_code == 404 and caught.value.detail == "not found"
        unlocked = _doc(client, "公开光学", "白光的色散现象。")
        vibe_learn._topic_allowed(conn, "A", {"qas": [{"citations": [{"target": {"doc_id": unlocked["id"]}}]}]})
        with pytest.raises(HTTPException) as caught:
            outbound.resolve_refs(conn, "A", ["doc:" + doc["id"]])
        assert caught.value.status_code == 404 and caught.value.detail == "source_not_found"
        with pytest.raises(HTTPException) as caught:
            outbound.resolve_refs(conn, "A", ["src:" + derived_sid])
        assert caught.value.status_code == 404 and caught.value.detail == "source_not_found"
        assert outbound.resolve_refs(conn, "A", ["doc:" + unlocked["id"]]) == f"doc_rev:{unlocked['rev']}"
    for bad, code in (("doc:missing", 404), ("bogus", 422), ("doc:", 422)):
        with closing(db.connect()) as conn:
            with pytest.raises(HTTPException) as caught:
                outbound.resolve_refs(conn, "A", [bad])
            assert caught.value.status_code == code
    # Graph insight tag aggregation must not leak a locked note's title or body.
    tagged = _doc(client, "锁词标签笔记", "标签内容锁词正文。")
    client.patch(f"/v3/documents/{tagged['id']}", headers=A, json={"base_rev": 1, "tags": ["光学"]}).raise_for_status()
    open_tagged = _doc(client, "公开标签笔记", "公开正文。")
    client.patch(f"/v3/documents/{open_tagged['id']}", headers=A,
                 json={"base_rev": 1, "tags": ["光学"]}).raise_for_status()
    _lock(client, tagged, 1)
    with closing(db.connect()) as conn:
        targets, cites, _snapshot, _meta = graph_insight._library_targets(conn, "A", ["tag:光学"])
        assert any("公开标签笔记" in item["summary"] for item in targets)
        assert all("锁词标签笔记" not in item["summary"] and "标签内容锁词正文" not in item["summary"]
                   for item in targets)
        assert any(item["label"] == "公开标签笔记" for item in cites)
        assert all("锁词标签笔记" not in item["label"] for item in cites)
    res = client.post("/v3/graph/insight", headers=A, json={"view": "library", "node_ids": ["tag:光学"]})
    assert res.status_code in (200, 201, 403, 404, 503)
    assert "锁词标签笔记" not in res.text and "标签内容锁词正文" not in res.text


def test_search_rerank_and_rerank_preview_exclude_locked_secret(client, monkeypatch):
    locked = _doc(client, "私密检索", "量子隧穿 ALPHA999 独特秘文。")
    opened = _doc(client, "公开检索", "量子隧穿公开说明。")
    _lock(client, locked, 1)
    with closing(db.connect()) as conn, db.tx(conn, "A"):
        db.ensure_user(conn, "A")
        conn.execute("UPDATE users SET plan='pro_month',plan_until=? WHERE id='A'",
                     (db.fmt(db.now() + timedelta(days=1)),))
    seen = []

    def fake_embedding(query, snippets):
        seen.append((query, list(snippets)))
        return []

    monkeypatch.setattr(adapters, "embedding_similarities", fake_embedding)
    # Local keyword search still shows the owner's locked note, but it never enters reranking.
    secret_hits = client.get("/v3/search", headers=A, params={"q": "ALPHA999"}).json()["hits"]
    assert any(h["channel"] == "document" and "ALPHA999" in h["snippet"] for h in secret_hits)
    assert seen == []
    mixed = client.get("/v3/search", headers=A, params={"q": "量子"}).json()["hits"]
    assert any(h.get("target", {}).get("doc_id") == locked["id"] for h in mixed)
    assert any(h.get("target", {}).get("doc_id") == opened["id"] for h in mixed)
    assert seen, "unlocked hits still use the reranking path"
    for query_arg, snippets in seen:
        assert "ALPHA999" not in query_arg
        assert all("ALPHA999" not in snippet for snippet in snippets)
    preview = client.post("/v3/ai/outbound-preview", headers=A,
                          json={"purpose": "rerank", "query": "ALPHA999"})
    assert preview.status_code == 200
    assert preview.json()["chars"] == 0 and "ALPHA999" not in preview.text


def test_strict_challenge_checkin_block_locked_derivative_and_audit_outbound(client, monkeypatch):
    secret = "BETA888"
    parent = _doc(client, "严格题来源", f"# 物理\n\n{secret} 受热膨胀实验。")
    derived = client.post(f"/v3/documents/{parent['id']}/recall-enroll", headers=A,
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
    calls = []
    monkeypatch.setattr(adapters, "llm_config", lambda: ("url", "key", "model"))
    monkeypatch.setattr(adapters, "chat_text",
                        lambda messages, **kw: calls.append(messages) or
                        '{"rating":3,"quality":0.8,"missed":[],"feedback":"解释准确"}')
    _lock(client, parent, 1)
    before = len(outbound.history("A"))
    blocked_challenge = client.post("/v3/study/challenge", headers=A,
                                    json={"local_day": day["local_day"], "base_rev": ticket["rev"]})
    assert blocked_challenge.status_code == 404 and secret not in blocked_challenge.text
    payload = {"local_day": day["local_day"], "base_rev": ticket["rev"],
               "challenge_id": ticket["challenge_id"], "input": "text", "answer": "受热后体积膨胀。"}
    blocked_checkin = client.post("/v3/study/checkin", headers=A, json=payload)
    assert blocked_checkin.status_code == 404 and secret not in blocked_checkin.text
    assert calls == [] and len(outbound.history("A")) == before
    _lock(client, parent, 0)
    finished = client.post("/v3/study/checkin", headers=A, json=payload)
    assert finished.status_code == 200, finished.text
    history = outbound.history("A")
    assert calls and len(history) == before + 1 and history[-1]["purpose"] == "grade"
    assert history[-1]["chars"] > 0
    assert secret not in json.dumps(history, ensure_ascii=False)


def test_obsidian_attachment_parent_lock_and_empty_node_ids_guard(client, tmp_path, monkeypatch):
    monkeypatch.setenv("LUMINA_LIBRARY_DIR", str(tmp_path / "objects"))
    archive = BytesIO()
    with zipfile.ZipFile(archive, "w") as zf:
        zf.writestr("folder/notes.md", "# 笔记\n\n内容。")
        zf.writestr("folder/pic.png", b"png-bytes")
    imported = client.post("/v3/notes/obsidian/import-zip", headers=A, params={"dry_run": 0},
                           files={"file": ("vault.zip", archive.getvalue(), "application/zip")})
    assert imported.status_code == 200, imported.text
    listing = client.get("/v3/documents", headers=A).json()["items"]
    folder = next(row for row in listing if row["kind"] == "folder" and row["title"] == "folder")
    with closing(db.connect()) as conn:
        att = conn.execute("SELECT id,atoms_json FROM sources WHERE owner_id='A' AND kind='note_attachment'"
                           " AND blob_key IS NOT NULL").fetchone()
        assert att is not None and json.loads(att["atoms_json"])[0]["parent_id"] == folder["id"]
        assert ai_visibility.assert_ai_allowed(conn, "A", node_ids=[]) is True
        assert ai_visibility.assert_ai_allowed(conn, "A", node_ids=["", None, 3]) is True
    _lock(client, folder, 1)
    with closing(db.connect()) as conn:
        assert att["id"] in ai_visibility.locked_sources(conn, "A")
        with pytest.raises(HTTPException) as caught:
            ai_visibility.assert_ai_allowed(conn, "A", source_ids=[att["id"]])
        assert caught.value.status_code == 404 and caught.value.detail == "not found"
    ref = "src:" + att["id"]
    assert client.post("/v3/ai/outbound-preview", headers=A, json={
        "purpose": "studio", "source_refs": [ref]}).status_code == 404
    chat = client.post("/v3/studio/chat", headers=A, json={
        "source_refs": [ref], "messages": [{"role": "user", "content": "解释图片"}], "stream": False})
    assert chat.status_code == 404 and chat.json() == {"detail": "source_not_found"}


def test_locked_ai_targets_answer_exactly_like_missing(client):
    body = "导数刻画瞬时变化率。"
    doc = _doc(client, "隐藏导数", body)
    _lock(client, doc, 1)
    pairs = [
        (("/v3/ai/extract-concepts", {"doc_id": doc["id"]}),
         ("/v3/ai/extract-concepts", {"doc_id": "missing_doc"})),
        ((f"/v3/documents/{doc['id']}/gloss", {"selection": "导数", "passage": body, "mode": "explain"}),
         ("/v3/documents/missing_doc/gloss", {"selection": "导数", "passage": body, "mode": "explain"})),
        (("/v3/graph/insight", {"view": "note", "doc_id": doc["id"], "node_ids": ["n0"]}),
         ("/v3/graph/insight", {"view": "note", "doc_id": "missing_doc", "node_ids": ["n0"]})),
        (("/v3/graph/insight", {"view": "library", "node_ids": [doc["id"]]}),
         ("/v3/graph/insight", {"view": "library", "node_ids": ["missing_doc"]})),
    ]
    for (locked_path, locked_body), (missing_path, missing_body) in pairs:
        locked_res = client.post(locked_path, headers=A, json=locked_body)
        missing_res = client.post(missing_path, headers=A, json=missing_body)
        assert locked_res.status_code == missing_res.status_code == 404, (locked_path, locked_res.text, missing_res.text)
        assert locked_res.json() == missing_res.json(), (locked_path, locked_res.text, missing_res.text)
        assert "ai_excluded" not in locked_res.text
