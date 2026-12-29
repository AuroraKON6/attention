"""Wave 1B V14-20 evidence windows/citations and V14-21 outbound preview/audit."""

from contextlib import closing
import json

from conftest import A
from lumina import agent, citations, db, evidence_window, explore, outbound


def _call_preview(client, **payload):
    return client.post("/v3/ai/outbound-preview", headers=A, json=payload)


def _text(segment):
    return segment["text"]


def test_evidence_window_keeps_noncontiguous_segments_and_reports_coverage():
    body = "导数刻画瞬时变化率。"
    margin = "边注补充条件。"
    row = {"id": "n1", "source_id": "src_p", "body": body, "locator": {"type": "pdf", "page": 1},
           "annotations_json": json.dumps([{"id": "m1", "quote": "导数", "text": margin}], ensure_ascii=False)}
    citation = {"index": 1, "channel": "node", "target": {"source_id": "src_p", "node_id": "n1", "start_sec": 0}}
    coverage = evidence_window.window([citation], [(row, "node", body)], budget=2048,
                                      page_totals={"src_p": {1, 2}})
    assert coverage == {"included_pages": [1], "uncovered_pages": [2], "truncated": False}
    assert [part["text"] for part in citation["segments"]] == [body, margin]
    assert citation["segments"][0]["target"]["source_id"] == "src_p"
    assert citation["segments"][1]["target"].get("margin_id") == "m1"
    assert citation["passage"] == body + "\n\n…\n\n" + margin
    assert body and margin and body not in citation["segments"][1]["text"]

    tight = {"index": 1, "channel": "node", "target": dict(citation["target"])}
    narrow = evidence_window.window([tight], [(row, "node", body)], budget=len(body),
                                    page_totals={"src_p": {1, 2}})
    assert narrow["truncated"] is True
    assert [part["text"] for part in tight["segments"]] == [body]
    assert narrow["included_pages"] == [1] and narrow["uncovered_pages"] == [2]

    empty = {"index": 1, "channel": "node", "target": dict(citation["target"])}
    tiny = evidence_window.window([empty], [(row, "node", body)], budget=3,
                                  page_totals={"src_p": {1, 2}})
    assert tiny["truncated"] is True and empty["segments"] == [] and empty["passage"] == ""
    assert tiny["included_pages"] == [] and tiny["uncovered_pages"] == [1, 2]

    # Hard ceiling clamps oversized budgets to 4096 characters.
    long_text = "字" * 5000
    long_citation = {"index": 1, "channel": "node", "target": {"source_id": "src_x", "node_id": "n"}}
    long_row = {"id": "n", "source_id": "src_x", "body": long_text, "locator": {}, "annotations_json": "[]"}
    capped = evidence_window.window([long_citation], [(long_row, "node", long_text)], budget=99999)
    assert capped["truncated"] is True and long_citation["segments"] == []


def test_sentence_support_requires_one_complete_segment_and_normalises_markdown():
    segments = [{"target": {"a": 1}, "start": 0, "end": 10, "text": "导数刻画瞬时变化率。"},
                {"target": {"a": 2}, "start": 0, "end": 10, "text": "切线斜率等于导数。"}]
    result = evidence_window.support(
        "**导数刻画瞬时变化率。** [1] 切线斜率等于导数。这句话横跨两个证据段。短。", segments)
    flags = [item["supported"] for item in result]
    assert flags == [True, True, False, False]
    split = evidence_window.support("导数刻画瞬时变化率。", [
        {"target": {"a": 1}, "start": 0, "end": 6, "text": "导数刻画瞬时"},
        {"target": {"a": 2}, "start": 6, "end": 13, "text": "变化率。"}])
    assert split[0]["supported"] is False  # never splice neighbouring segments into one quote
    assert evidence_window.support("太短了。", segments)[0]["supported"] is False
    assert evidence_window.plain("## 标题 `代码` [1] **加粗**\n  空白") == "标题 加粗 空白"


def test_search_context_passages_segments_and_budget_truncation(client):
    text = "导数刻画瞬时变化率。切线斜率等于导数。极限是导数的前提。"
    source = client.post("/v3/sources", headers=A, json={"kind": "article", "title": "微积分", "text": text}).json()
    with closing(db.connect()) as conn:
        hits, cites, coverage = explore.search_context(conn, "A", "导数", "all", configured=False)
        assert hits and cites
        c = cites[0]
        assert len(c["snippet"]) <= 96 and c["passage"] and c["segments"]
        assert all({"target", "start", "end", "text"} <= set(part) for part in c["segments"])
        assert coverage == {"included_pages": [], "uncovered_pages": [], "truncated": False}
        _, tiny, small_cov = explore.search_context(conn, "A", "导数", "all", configured=False, budget=4)
        assert tiny and small_cov["truncated"] is True
        assert all(part["text"] == "" or len(part["text"]) <= 4 for cit in tiny for part in cit["segments"])
    assert source["source_id"]


def test_search_answer_preview_hash_zero_cost_and_stale_material(client):
    doc = client.post("/v3/documents", headers=A, json={
        "kind": "note", "title": "导数笔记", "markdown": "导数刻画瞬时变化率。切线斜率等于导数。"}).json()
    before = client.get("/v3/entitlements", headers=A).json()["ai_used"]
    first = _call_preview(client, purpose="search_answer", query="导数")
    assert first.status_code == 200, first.text
    body = first.json()
    assert set(body) == {"context_hash", "chars", "images", "image_bytes", "speech_chars",
                         "service", "purpose", "version"}
    assert len(body["context_hash"]) == 64 and body["chars"] > 0 and body["images"] == 0
    assert body["image_bytes"] == 0 and body["speech_chars"] == 0
    assert body["service"] == "local" and body["purpose"] == "search_answer" and body["version"] == "live_index"
    again = _call_preview(client, purpose="search_answer", query="导数").json()
    assert again["context_hash"] == body["context_hash"]
    assert client.get("/v3/entitlements", headers=A).json()["ai_used"] == before

    asked = client.post("/v3/search/ask", headers=A, json={"query": "导数", "context_hash": body["context_hash"]})
    assert asked.status_code == 200, asked.text
    answer = asked.json()
    assert answer["mode"] == "local" and answer["citations"][0]["passage"]
    assert answer["citations"][0]["segments"] and answer["support"]
    assert client.get("/v3/entitlements", headers=A).json()["ai_used"] == before
    audit = answer["outbound"]
    assert audit["purpose"] == "search_answer" and audit["status"] == "local"
    assert "hash_prefix" in audit and "解释" not in str(audit)

    client.patch(f"/v3/documents/{doc['id']}", headers=A, json={
        "base_rev": 1, "markdown": doc["markdown"] + "\n新增结论改变了摘录材料。"}).raise_for_status()
    changed = _call_preview(client, purpose="search_answer", query="导数").json()
    assert changed["context_hash"] != body["context_hash"]
    stale = client.post("/v3/search/ask", headers=A, json={"query": "导数", "context_hash": body["context_hash"]})
    assert stale.status_code == 409 and stale.json() == {"detail": "outbound_preview_stale"}
    assert client.get("/v3/entitlements", headers=A).json()["ai_used"] == before
    # An old client without a hash keeps the old contract and old citation shape.
    legacy = client.post("/v3/search/ask", headers=A, json={"query": "导数"}).json()
    assert set(legacy["citations"][0]) == {"index", "title", "channel", "snippet", "target"}
    assert _call_preview(client, purpose="search_answer").status_code == 422


def test_studio_preview_matches_execution_and_detects_target_and_rev_change(client):
    doc = client.post("/v3/documents", headers=A, json={
        "kind": "note", "title": "光学", "markdown": "折射定律描述入射角与折射角的关系。"}).json()
    refs = ["doc:" + doc["id"]]
    preview = _call_preview(client, purpose="studio", source_refs=refs)
    assert preview.status_code == 200, preview.text
    pv = preview.json()
    assert pv["service"] == "local" and pv["version"] == "doc_rev:1" and pv["chars"] > 0
    chat = client.post("/v3/studio/chat", headers=A, json={
        "source_refs": refs, "messages": [{"role": "user", "content": "解释折射定律"}],
        "stream": False, "context_hash": pv["context_hash"]})
    assert chat.status_code == 200, chat.text
    assert chat.json()["mode"] == "local"
    audit = outbound.history("A")
    assert audit and audit[-1]["purpose"] == "studio" and audit[-1]["service"] == "local"
    assert "折射定律" not in str(audit[-1])

    other_target = _call_preview(client, purpose="studio", source_refs=refs, target="custom/model")
    assert other_target.status_code == 200
    assert other_target.json()["service"] == "custom/model"
    assert other_target.json()["context_hash"] != pv["context_hash"]
    mismatch = client.post("/v3/studio/chat", headers=A, json={
        "source_refs": refs, "messages": [{"role": "user", "content": "解释折射定律"}],
        "stream": False, "context_hash": other_target.json()["context_hash"]})
    assert mismatch.status_code == 409 and mismatch.json() == {"detail": "outbound_preview_stale"}

    client.patch(f"/v3/documents/{doc['id']}", headers=A, json={
        "base_rev": 1, "markdown": "折射定律更新后的正文。"}).raise_for_status()
    moved = _call_preview(client, purpose="studio", source_refs=refs).json()
    assert moved["version"] == "doc_rev:2" and moved["context_hash"] != pv["context_hash"]
    stale = client.post("/v3/studio/chat", headers=A, json={
        "source_refs": refs, "messages": [{"role": "user", "content": "解释折射定律"}],
        "stream": False, "context_hash": pv["context_hash"]})
    assert stale.status_code == 409 and stale.json() == {"detail": "outbound_preview_stale"}
    assert client.post("/v3/ai/outbound-preview", headers=A, json={
        "purpose": "studio", "source_refs": refs, "target": "https://evil.invalid/v1"}).status_code == 422


def test_tts_and_vision_preview_material_shapes(client, tmp_path, monkeypatch):
    from scripts.verify_v3_w2 import picture
    monkeypatch.setenv("LUMINA_LIBRARY_DIR", str(tmp_path / "objects"))
    tts = _call_preview(client, purpose="tts", text="请朗读这段")
    assert tts.status_code == 200, tts.text
    tts_body = tts.json()
    assert tts_body["speech_chars"] == 5 and tts_body["chars"] == 5 and tts_body["version"] == "inline"
    assert tts_body["service"] == "local" and tts_body["context_hash"] == _call_preview(
        client, purpose="tts", text="请朗读这段").json()["context_hash"]
    assert _call_preview(client, purpose="tts").status_code == 422

    created = client.post("/v3/sources", headers=A,
                          data={"kind": "image", "title": "光学图"},
                          files={"file": ("optics.png", picture(), "image/png")})
    assert created.status_code == 201, created.text
    sid = created.json()["source_id"]
    vision = _call_preview(client, purpose="vision", source_refs=["src:" + sid])
    assert vision.status_code == 200, vision.text
    vb = vision.json()
    assert vb["images"] == 1 and vb["image_bytes"] > 0 and vb["chars"] > 0
    assert vb["service"] == "local"
    assert _call_preview(client, purpose="vision", source_refs=["src:" + sid]).json() == vb
    assert _call_preview(client, purpose="unknown", text="x").status_code == 422
    assert _call_preview(client, purpose="studio").status_code == 422


def test_outbound_audit_ring_is_bounded_redacted_and_switches_accounts():
    outbound.clear()
    for i in range(25):
        sent = outbound.build_outbound(purpose="studio", target="bailian/qwen-max",
                                       texts=[f"正文{i}"], speech_chars=i, version="v")
        outbound.record("U1", sent, "sent" if i % 2 else "local")
    history = outbound.history("U1")
    assert len(history) == 20
    assert all(set(row) == {"time", "purpose", "service", "chars", "images", "speech_chars",
                            "hash_prefix", "status"} for row in history)
    assert all(len(row["hash_prefix"]) == 16 for row in history)
    assert all("正文" not in str(row) for row in history)
    assert history[-1]["speech_chars"] == 24
    outbound.switch_user("U1")
    outbound.switch_user("U2")
    assert outbound.history("U1") == []
    outbound.record("U2", outbound.build_outbound(purpose="vibe", texts=["x"]), "local")
    assert len(outbound.history("U2")) == 1
    outbound.clear("U2")
    assert outbound.history("U2") == []
    outbound.clear()


def test_outbound_chars_utf16_and_citation_stream_safety():
    sent = outbound.build_outbound(purpose="tts", target="p/m", texts=["🚀a"], images=[10, 20],
                                   speech_chars=4, version="v")
    assert sent["chars"] == 3 and sent["images"] == 2 and sent["image_bytes"] == 30
    assert len(sent["context_hash"]) == 64
    sample = [{"index": 1, "target": {"source_id": "s1"}}, {"index": 2, "target": {"source_id": "s2"}}]
    found = citations.mentioned("完整 [1] [22]，半个 [3，零 [0]，负 [-1]，字母 [x]")
    assert found == {1, 22}
    assert citations.pending("文本 [1") and citations.pending("文本 [") and not citations.pending("[1]")
    check = citations.validate("[1][2][9]", sample)
    assert check == {"valid": [1, 2], "unknown": [9], "count": 3}
    assert citations.target("r1", "r1", 1, sample) == sample[0]
    assert citations.target("r2", "r1", 1, sample) is None
    assert citations.target("r1", "r1", 1, sample, active=False) is None
    for bad in (0, -1, True, "1", 99):
        assert citations.target("r1", "r1", bad, sample) is None
    assert agent.citation_target("r1", "r1", 2, sample) == sample[1]
    assert agent.citation_target("old", "r1", 2, sample) is None


def test_tts_rerank_agent_and_concepts_preview_material_matches_execution(client, monkeypatch):
    from lumina import adapters, bailian_ai
    doc = client.post("/v3/documents", headers=A, json={
        "kind": "note", "title": "导数笔记", "markdown": "# 导数\n\n导数刻画瞬时变化率。"}).json()
    assert _call_preview(client, purpose="rerank", query="导数").status_code == 200
    agent_pv = _call_preview(client, purpose="agent", query="导数")
    assert agent_pv.status_code == 200 and agent_pv.json()["service"] == "bailian/attention-agent"
    assert agent_pv.json()["chars"] > 0 and agent_pv.json()["version"] == "live_index"

    monkeypatch.setenv("DASHSCOPE_API_KEY", "sk-test-preview-key")
    tts = _call_preview(client, purpose="tts", text="朗读测试")
    assert tts.status_code == 200, tts.text
    assert tts.json()["service"] == "bailian/qwen-tts" and tts.json()["speech_chars"] == 4
    monkeypatch.setattr(bailian_ai, "_synthesize",
                        lambda *args, **kwargs: (b"ID3fake", "audio/mpeg"))
    before = client.get("/v3/entitlements", headers=A).json()["ai_used"]
    stale = client.post("/v3/ai/tts", headers=A, json={"text": "朗读测试", "context_hash": "0" * 64})
    assert stale.status_code == 409 and stale.json() == {"detail": "outbound_preview_stale"}
    assert client.get("/v3/entitlements", headers=A).json()["ai_used"] == before
    spoken = client.post("/v3/ai/tts", headers=A,
                         json={"text": "朗读测试", "context_hash": tts.json()["context_hash"]})
    assert spoken.status_code == 200 and spoken.content == b"ID3fake"
    assert client.get("/v3/entitlements", headers=A).json()["ai_used"] == before + 1
    assert outbound.history("A")[-1]["purpose"] == "tts"

    preview = _call_preview(client, purpose="concepts", source_refs=["doc:" + doc["id"]])
    assert preview.status_code == 200, preview.text
    assert preview.json()["service"] == "bailian/qwen-plus" and preview.json()["version"] == "1"
    monkeypatch.setattr(adapters, "chat_text",
                        lambda *args, **kwargs: '{"concepts":[{"title":"导数","summary":"瞬时变化率","tags":[]}]}')
    used = client.get("/v3/entitlements", headers=A).json()["ai_used"]
    wrong = client.post("/v3/ai/extract-concepts", headers=A,
                        json={"doc_id": doc["id"], "context_hash": "0" * 64})
    assert wrong.status_code == 409 and wrong.json() == {"detail": "outbound_preview_stale"}
    assert client.get("/v3/entitlements", headers=A).json()["ai_used"] == used
    extracted = client.post("/v3/ai/extract-concepts", headers=A,
                            json={"doc_id": doc["id"], "context_hash": preview.json()["context_hash"]})
    assert extracted.status_code == 200, extracted.text
    assert extracted.json()["mode"] == "model" and extracted.json()["concepts"][0]["title"] == "导数"
    assert client.get("/v3/entitlements", headers=A).json()["ai_used"] == used + 1
    client.patch(f"/v3/documents/{doc['id']}", headers=A, json={
        "base_rev": 1, "markdown": "# 导数\n\n改写后的正文。"}).raise_for_status()
    moved = _call_preview(client, purpose="concepts", source_refs=["doc:" + doc["id"]])
    assert moved.json()["version"] == "2" and moved.json()["context_hash"] != preview.json()["context_hash"]

def test_vision_annotation_preview_and_agent_preview_options_match_execution(client, tmp_path, monkeypatch):
    from scripts.verify_v3_w2 import RECT, image_parts, pdf_fixture, pdf_parts, picture
    monkeypatch.setenv("LUMINA_LIBRARY_DIR", str(tmp_path / "objects"))
    binary, pages = pdf_fixture(1)
    pages[0]["text"] = "导数刻画瞬时变化率。"
    source = client.post("/v3/sources", headers=A, **pdf_parts(binary, pages)).raise_for_status().json()
    unit = client.get(f"/v3/sources/{source['source_id']}/units", headers=A).json()["items"][0]
    meta = dict(client_id="crop-vision", source_id=source["source_id"], node_id=unit["node_id"], quote="",
                comment="", intent="ask",
                anchor=dict(v=1, snapshot_hash=source["snapshot_hash"], type="pdf", page=1, rects=RECT))
    ann = client.post("/v3/annotations", headers=A, **image_parts(meta, picture())).raise_for_status().json()
    assert ann["intent"] == "ask" and ann["image_url"]
    preview = _call_preview(client, purpose="vision", annotation_id=ann["id"], query="请逐字转写图框中的文字")
    assert preview.status_code == 200, preview.text
    body = preview.json()
    assert body["purpose"] == "vision" and body["images"] == 1 and body["image_bytes"] > 0 and body["chars"] > 0
    assert body["service"] == "local"
    assert _call_preview(client, purpose="vision", annotation_id=ann["id"],
                         query="请逐字转写图框中的文字").json() == body
    assert _call_preview(client, purpose="vision", annotation_id=ann["id"]).status_code == 422
    assert _call_preview(client, purpose="search_answer", annotation_id=ann["id"], query="导数").status_code == 422
    assert _call_preview(client, purpose="vision", annotation_id="ann_missing", query="转写").status_code == 404

    client.post("/v3/documents", headers=A, json={
        "kind": "note", "title": "导数笔记", "markdown": "导数刻画瞬时变化率。"}).raise_for_status()
    agent = _call_preview(client, purpose="agent", query=" 导数 ", target="bailian/test-chat")
    assert agent.status_code == 200, agent.text
    assert agent.json()["service"] == "bailian/test-chat" and agent.json()["chars"] > 0
    assert agent.json()["context_hash"] == _call_preview(
        client, purpose="agent", query="导数", target="bailian/test-chat").json()["context_hash"]
    assert _call_preview(client, purpose="agent", query="导数", source="upload").status_code == 422
    assert _call_preview(client, purpose="agent", query="导数", source="library",
                         upload_ids=["u1"]).status_code == 422
    assert _call_preview(client, purpose="search_answer", source="library", query="导数").status_code == 422
    trimmed = _call_preview(client, purpose="search_answer", query=" 导数 ").json()
    assert trimmed["context_hash"] == _call_preview(
        client, purpose="search_answer", query="导数").json()["context_hash"]
