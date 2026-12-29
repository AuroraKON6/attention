"""Wave 1B V14-18 native origin/jump verification and V14-19 selection intents, drafts and CardLint."""

from contextlib import closing
import json

import pytest

from conftest import A, B
from lumina import card_lint, db, origin


def _note(client, title="笔记", markdown="# 笔记\n\n导数刻画瞬时变化率。切线斜率就是导数。", headers=A):
    res = client.post("/v3/documents", headers=headers, json=dict(kind="note", title=title, markdown=markdown))
    assert res.status_code == 201, res.text
    return res.json()


def _source(client, text="导数刻画瞬时变化率。切线斜率等于瞬时变化率。", title="资料", headers=A):
    res = client.post("/v3/sources", headers=headers, json={"kind": "article", "title": title, "text": text})
    assert res.status_code == 201, res.text
    return res.json()


def _unit(client, sid, contains="导数"):
    items = client.get(f"/v3/sources/{sid}/units", headers=A).json()["items"]
    return next(item for item in items if contains in item["body"])


def test_origin_builder_utf16_offsets_and_strict_stale_reasons(client):
    doc = _note(client, markdown="开头🚀导数刻画瞬时变化率。")
    excerpt = "导数刻画瞬时变化率。"
    start = origin.utf16(doc["markdown"][:doc["markdown"].index(excerpt)])
    end = start + origin.utf16(excerpt)
    with closing(db.connect()) as conn:
        built = origin.build(conn, "A", doc_id=doc["id"], locator={"type": "article"}, page=2,
                             utf16_start=start, utf16_end=end, excerpt=excerpt)
        assert built["v"] == 1 and built["doc_id"] == doc["id"] and built["source_id"] is None
        assert built["rev"] == "1" and built["page"] == 2
        assert (built["utf16_start"], built["utf16_end"]) == (start, end)
        assert origin.verify(conn, "A", built) is True
        with pytest.raises(origin.StaleOrigin, match="rev"):
            origin.verify(conn, "A", {**built, "rev": "2"})
        with pytest.raises(origin.StaleOrigin, match="out_of_range"):
            origin.verify(conn, "A", {**built, "utf16_end": origin.utf16(doc["markdown"]) + 1})
        with pytest.raises(origin.StaleOrigin, match="excerpt"):
            origin.verify(conn, "A", {**built, "excerpt": "不存在的句子"})
        with pytest.raises(origin.StaleOrigin, match="locator"):
            origin.verify(conn, "A", {**built, "locator": {"type": ""}})
        with pytest.raises(origin.StaleOrigin, match="locator"):
            origin.build(conn, "A", doc_id=doc["id"], locator={"type": "article", "rev": "1"})
        with pytest.raises(origin.StaleOrigin, match="excerpt"):
            origin.build(conn, "A", doc_id=doc["id"], locator={"type": "article"}, excerpt="不存在")
        with pytest.raises(origin.StaleOrigin, match="target"):
            origin.build(conn, "A", source_id="src_x", doc_id=doc["id"], locator={"type": "article"})
        with pytest.raises(origin.StaleOrigin, match="missing"):
            origin.build(conn, "A", doc_id="missing", locator={"type": "article"})
        # Excerpt-only origins recompute exact coordinates and are verified verbatim.
        loose = origin.build(conn, "A", doc_id=doc["id"], locator={"type": "article"}, excerpt=excerpt)
        assert (loose["utf16_start"], loose["utf16_end"]) == (start, end)
        assert origin.verify(conn, "A", loose) is True
    client.patch(f"/v3/documents/{doc['id']}", headers=A,
                 json={"base_rev": 1, "markdown": doc["markdown"] + "\n新增一句。"}).raise_for_status()
    stale = client.post("/v3/origin/check", headers=A, json={"origin": built})
    assert stale.status_code == 409
    assert stale.json()["detail"] == "stale_origin" and stale.json()["reason"] == "rev"
    assert client.post("/v3/origin/check", headers=A, json={"origin": {**built, "rev": 2}}).json() == {"ok": True}


def test_old_nodes_have_no_origin_and_derived_enrollments_carry_verified_origin(client):
    source = _source(client)
    unit = _unit(client, source["source_id"])
    plain = client.get(f"/nodes/{unit['node_id']}", headers=A).json()
    assert "origin" not in plain  # legacy direct atoms keep the old response shape

    doc = _note(client, markdown="# 复习\n\n导数刻画瞬时变化率。切线斜率等于瞬时变化率。")
    enrolled = client.post(f"/v3/documents/{doc['id']}/recall-enroll", headers=A,
                           json={"topic": "导数", "summary": "导数刻画瞬时变化率"})
    assert enrolled.status_code == 200
    sid = enrolled.json()["source_id"]
    with closing(db.connect()) as conn:
        row = conn.execute("SELECT atoms_json FROM sources WHERE id=?", (sid,)).fetchone()
        atom = json.loads(row["atoms_json"])[0]
        value = atom["origin"]
        assert value["v"] == 1 and value["doc_id"] == doc["id"] and value["source_id"] is None
        assert value["rev"] == "1" and value["locator"]["type"] == "article"
        assert origin.verify(conn, "A", value) is True
    derived_unit = client.get(f"/v3/sources/{sid}/units", headers=A).json()["items"][0]
    node = client.get(f"/nodes/{derived_unit['node_id']}", headers=A).json()
    assert node["origin"] == value
    client.patch(f"/v3/documents/{doc['id']}", headers=A,
                 json={"base_rev": 1, "markdown": doc["markdown"] + "\n改动。"}).raise_for_status()
    stale = origin.verify
    with closing(db.connect()) as conn:
        with pytest.raises(origin.StaleOrigin, match="rev"):
            stale(conn, "A", node["origin"])


def test_recall_enroll_only_on_holds_and_keeps_explicit_contract(client):
    body = "导数刻画瞬时变化率，切线斜率等于导数。"
    doc = _note(client, markdown=body)
    enrolled = client.post(f"/v3/documents/{doc['id']}/recall-check", headers=A, json={
        "topic": "导数", "section_text": body, "answer": body, "enroll_fsrs": True})
    assert enrolled.status_code == 200
    data = enrolled.json()
    assert data["verdict"] == "holds" and data["enrolled_source_id"]
    partial = client.post(f"/v3/documents/{doc['id']}/recall-check", headers=A, json={
        "topic": "导数", "section_text": body, "answer": "完全无关", "enroll_fsrs": True})
    assert partial.json()["enrolled_source_id"] is None
    explicit = client.post(f"/v3/documents/{doc['id']}/recall-enroll", headers=A,
                           json={"topic": "导数", "summary": "导数刻画瞬时变化率"})
    assert set(explicit.json()) == {"source_id", "enrolled"}


def test_studio_and_concepts_enrollment_stamp_origin(client):
    doc = _note(client, markdown="# 光学\n\n折射定律描述入射角与折射角的关系。\n\n发生全反射需要衍射极限条件。")
    created = client.post("/v3/studio/artifacts", headers=A, json={
        "studio_kind": "flashcards", "source_refs": ["doc:" + doc["id"]], "title": "光学卡片"})
    assert created.status_code == 201, created.text
    work = created.json()
    assert work["content"]["cards"]
    enrolled = client.post(f"/v3/studio/artifacts/{work['id']}/enroll-fsrs", headers=A, json={"indices": [0]})
    assert enrolled.status_code == 201, enrolled.text
    assert set(enrolled.json()) == {"source_id", "enrolled", "already_enrolled", "rev"}
    sid = enrolled.json()["source_id"]
    with closing(db.connect()) as conn:
        atoms = json.loads(conn.execute("SELECT atoms_json FROM sources WHERE id=?", (sid,)).fetchone()["atoms_json"])
        assert atoms[0]["origin"]["doc_id"] == doc["id"] and atoms[0]["origin"]["v"] == 1
        assert origin.verify(conn, "A", atoms[0]["origin"]) is True

    concepts = client.post("/v3/ai/concepts/review", headers=A, json={
        "doc_id": doc["id"], "concepts": [{"title": "折射", "summary": "入射角与折射角", "tags": ["光学"]}]})
    assert concepts.status_code == 201
    csid = concepts.json()["source_id"]
    with closing(db.connect()) as conn:
        atom = json.loads(conn.execute("SELECT atoms_json FROM sources WHERE id=?", (csid,)).fetchone()["atoms_json"])[0]
        assert atom["origin"]["doc_id"] == doc["id"] and origin.verify(conn, "A", atom["origin"]) is True


def test_annotation_intents_are_canonical_and_legacy_records_stay_plain(client):
    source = _source(client)
    unit = _unit(client, source["source_id"])
    anchor = {"v": 1, "type": "article", "block_id": unit["locator"]["block_id"],
              "from": 0, "to": 4, "snapshot_hash": source["snapshot_hash"]}
    legacy = client.post("/v3/annotations", headers=A, json={
        "source_id": source["source_id"], "node_id": unit["node_id"], "anchor": anchor,
        "quote": "导数刻画", "comment": "旧式批注", "client_id": "legacy-1"})
    assert legacy.status_code == 201
    assert set(legacy.json()) == {"id", "source_id", "node_id", "anchor", "quote", "comment", "markdown"}
    assert "intent" not in legacy.json()
    with closing(db.connect()) as conn:
        raw = conn.execute("SELECT comment_text FROM annotations WHERE client_id='legacy-1'").fetchone()[0]
        assert raw == "旧式批注"

    for intent in ("highlight", "card", "ask", "insert"):
        res = client.post("/v3/annotations", headers=A, json={
            "source_id": source["source_id"], "node_id": unit["node_id"], "anchor": anchor,
            "quote": "导数刻画", "comment": f"批注-{intent}", "intent": intent, "client_id": f"new-{intent}"})
        assert res.status_code == 201, res.text
        body = res.json()
        assert body["comment"] == f"批注-{intent}" and body["intent"] == intent
        assert set(body) == {"id", "source_id", "node_id", "anchor", "quote", "comment", "markdown", "intent"}
        replay = client.post("/v3/annotations", headers=A, json={
            "source_id": source["source_id"], "node_id": unit["node_id"], "anchor": anchor,
            "quote": "导数刻画", "comment": f"批注-{intent}", "intent": intent, "client_id": f"new-{intent}"})
        assert replay.status_code == 200 and replay.json() == body
    with closing(db.connect()) as conn:
        raw = conn.execute("SELECT comment_text FROM annotations WHERE client_id='new-card'").fetchone()[0]
        assert raw == '{"comment":"批注-card","intent":"card","v":1}'
    assert client.post("/v3/annotations", headers=A, json={
        "source_id": source["source_id"], "node_id": unit["node_id"], "anchor": anchor,
        "quote": "导数刻画", "comment": "x", "intent": "bogus", "client_id": "bogus"}).status_code == 422
    # anchor_json has no intent keys added by the new metadata.
    with closing(db.connect()) as conn:
        anchor_raw = conn.execute("SELECT anchor_json FROM annotations WHERE client_id='new-card'").fetchone()[0]
        assert "intent" not in anchor_raw


def test_card_lint_five_local_checks_and_blocking_only_missing_origin():
    good = {"v": 1, "doc_id": "doc_x", "locator": {"type": "article"}, "rev": "1"}
    issues = card_lint.lint([
        {"front": "什么是导数？导数刻画瞬时变化率。", "back": "导数刻画瞬时变化率。", "type": "flashcard"},
        {"front": "长" * 501, "back": "短", "type": "flashcard"},
        {"front": "{{c1::甲}}{{c2::乙}}", "back": "甲和乙", "type": "cloze"},
        {"front": " 什么是导数？导数刻画瞬时变化率。 ", "back": "另一个答案", "type": "flashcard"},
        {"front": "问", "back": "答", "type": "flashcard"},
    ], [good, good, good, good, None])
    kinds = [(i["card"], i["kind"]) for i in issues]
    assert (0, "answer_leak") in kinds
    assert (1, "too_long") in kinds and (2, "multiple_blanks") in kinds
    assert (3, "duplicate") in kinds and (4, "missing_origin") in kinds
    assert (0, "missing_origin") not in kinds
    assert {i["card"] for i in card_lint.blocking(issues)} == {4}
    assert card_lint.blanks("{{c1::x}}") == 1 and card_lint.blanks("___") == 1
    clean = card_lint.lint([{"front": "什么是导数？", "back": "变化率", "type": "flashcard"}], [good])
    assert clean == [] and card_lint.blocking(clean) == []


def test_card_draft_bounded_lifecycle_lint_and_confirm_origin(client):
    doc = _note(client, markdown="# 笔记\n\n导数刻画瞬时变化率。切线斜率等于导数。")
    payload = {
        "title": "选区草稿",
        "origin": {"doc_id": doc["id"], "locator": {"type": "article"}, "rev": 1,
                   "excerpt": "导数刻画瞬时变化率。"},
        "cards": [{"front": "专属草稿词是什么？", "back": "瞬时变化率。"}],
    }
    draft = client.post("/v3/studio/card-drafts", headers=A, json=payload)
    assert draft.status_code == 201, draft.text
    work = draft.json()
    wid = work["id"]
    assert work["status"] == "draft" and work["confirmable"] is True and work["lint"] == []
    assert work["card_draft"]["origin"]["utf16_start"] is not None
    with closing(db.connect()) as conn:
        assert conn.execute("SELECT COUNT(*) FROM nodes WHERE source_id=?", (wid,)).fetchone()[0] == 0
        src = conn.execute("SELECT origin,kind FROM sources WHERE id=?", (wid,)).fetchone()
        assert src["kind"] == "studio" and src["origin"] == "studio"
    assert client.get("/v3/search", headers=A, params={"q": "专属草稿词"}).json()["hits"] == []
    assert client.get("/reviews/due", headers=A).json()["items"] == []

    edited = client.patch(f"/v3/studio/card-drafts/{wid}", headers=A, json={
        "base_rev": 1, "cards": [{"front": "导数是什么？", "back": "瞬时变化率。"}]})
    assert edited.status_code == 200 and edited.json()["rev"] == 2
    assert client.patch(f"/v3/studio/card-drafts/{wid}", headers=A, json={
        "base_rev": 1, "cards": [{"front": "x", "back": "y"}]}).status_code == 409
    lint = client.get(f"/v3/studio/card-drafts/{wid}/lint", headers=A).json()
    assert lint == {"lint": [], "confirmable": True}

    confirmed = client.post(f"/v3/studio/artifacts/{wid}/enroll-fsrs", headers=A, json={"indices": [0]})
    assert confirmed.status_code == 201, confirmed.text
    result = confirmed.json()
    assert set(result) == {"source_id", "enrolled", "already_enrolled", "rev"}
    sid = result["source_id"]
    with closing(db.connect()) as conn:
        atoms = json.loads(conn.execute("SELECT atoms_json FROM sources WHERE id=?", (sid,)).fetchone()["atoms_json"])
        assert atoms[0]["origin"]["doc_id"] == doc["id"]
        assert atoms[0]["origin"]["excerpt"] == "导数刻画瞬时变化率。"
        assert conn.execute("SELECT COUNT(*) FROM nodes WHERE source_id=?", (wid,)).fetchone()[0] == 0
    saved = client.get(f"/v3/studio/artifacts/{wid}", headers=A).json()
    assert saved["status"] == "ready" and "card_draft" not in saved
    node_id = client.get(f"/v3/sources/{sid}/units", headers=A).json()["items"][0]["node_id"]
    assert client.get(f"/nodes/{node_id}", headers=A).json()["origin"]["doc_id"] == doc["id"]


def test_card_draft_missing_origin_blocks_and_stale_origin_rolls_back(client):
    doc = _note(client)
    missing = client.post("/v3/studio/card-drafts", headers=A, json={
        "cards": [{"front": "无出处", "back": "答案"}]})
    assert missing.status_code == 201
    mid = missing.json()["id"]
    assert missing.json()["confirmable"] is False
    assert {i["kind"] for i in missing.json()["lint"]} == {"missing_origin"}
    blocked = client.post(f"/v3/studio/artifacts/{mid}/enroll-fsrs", headers=A, json={"indices": [0]})
    assert blocked.status_code == 422
    assert blocked.json()["detail"]["detail"] == "card_lint"
    assert client.delete(f"/v3/studio/artifacts/{mid}", headers=A).status_code == 204

    stale = client.post("/v3/studio/card-drafts", headers=A, json={
        "origin": {"doc_id": doc["id"], "locator": {"type": "article"}, "rev": 1,
                   "excerpt": "导数刻画瞬时变化率。"},
        "cards": [{"front": "问", "back": "答"}]}).json()
    client.patch(f"/v3/documents/{doc['id']}", headers=A,
                 json={"base_rev": 1, "markdown": doc["markdown"] + "\n新句。"}).raise_for_status()
    conflict = client.post(f"/v3/studio/artifacts/{stale['id']}/enroll-fsrs", headers=A, json={"indices": [0]})
    assert conflict.status_code == 409 and conflict.json() == {"detail": "stale_origin"}
    still = client.get(f"/v3/studio/artifacts/{stale['id']}", headers=A).json()
    assert still["status"] == "draft" and still.get("card_draft")
    assert client.post(f"/v3/studio/artifacts/{stale['id']}/enroll-fsrs", headers=A,
                       json={"indices": [0]}).status_code == 409
    assert client.get(f"/v3/studio/card-drafts/{stale['id']}/lint", headers=A).json()["confirmable"] is True
    assert client.delete(f"/v3/studio/artifacts/{stale['id']}", headers=A).status_code == 204
    # Foreign users cannot see or confirm a draft.
    foreign = client.post("/v3/studio/card-drafts", headers=B, json={
        "origin": {"doc_id": doc["id"], "locator": {"type": "article"}, "rev": 2,
                   "excerpt": "导数刻画瞬时变化率。"},
        "cards": [{"front": "问", "back": "答"}]})
    assert foreign.status_code == 201
    assert client.get(f"/v3/studio/card-drafts/{foreign.json()['id']}/lint", headers=A).status_code == 404
