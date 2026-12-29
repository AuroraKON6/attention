"""Wave 1B V14-25 attempt-first tutoring/degradation and V14-26 permanent offline exports."""

from contextlib import closing
import html
import json
import re

import pytest

from conftest import A
from lumina import db, prompts, studio_enroll, study_context


def _note(client, markdown="# 笔记\n\n导数刻画瞬时变化率。切线斜率等于导数。", title="导数笔记"):
    res = client.post("/v3/documents", headers=A, json={"kind": "note", "title": title, "markdown": markdown})
    assert res.status_code == 201, res.text
    return res.json()["id"]


def _prepared(client, doc_id, **payload):
    with closing(db.connect()) as conn:
        user = db.ensure_user(conn, "A")
        return study_context.prepare((conn, user), "study_ask",
                                     {"input": "text", "text": "请解释导数", "doc_id": doc_id, **payload})


def _data(message):
    content = message["content"]
    assert content.startswith("<study_data>\n") and content.endswith("\n</study_data>")
    return json.loads(content[len("<study_data>\n"):-len("\n</study_data>")])


def test_attempt_first_message_segments_and_validation(client):
    body = "导数刻画瞬时变化率。切线斜率等于导数。"
    doc = _note(client, body)
    with closing(db.connect()) as conn:
        user = db.ensure_user(conn, "A")
        attempt = "导数就是变化率。切线斜率表示瞬时变化。它描述局部线性近似。"
        seconds, (context, messages, local, config) = study_context.prepare(
            (conn, user), "study_ask", {"input": "text", "text": "请解释导数", "doc_id": doc, "attempt": attempt})
        assert seconds is None and config is None and context == {"doc_id": doc}
        assert len(messages) == 3 and messages[0]["role"] == "system"
        system = messages[0]["content"]
        assert prompts.ATTEMPT_REVIEW in system and "反例" in system and "误解" in system
        assert body not in system and attempt not in system
        original = _data(messages[1])
        learner = _data(messages[2])
        assert original["original"] == body and "attempt" not in original
        assert learner["attempt"] == attempt and "original" not in learner
        assert body not in str(learner) and attempt not in str(original)
        assert local and "导数" in local
        for bad in ("只写了两句。第二句。", "一。二。三。四。", "x" * 3001):
            with pytest.raises(ValueError):
                study_context.prepare((conn, user), "study_ask",
                                      {"input": "text", "text": "请解释", "doc_id": doc, "attempt": bad})
        # The direct explanation path stays available and sends one combined segment.
        _, (_, direct, direct_local, direct_config) = study_context.prepare(
            (conn, user), "study_ask", {"input": "text", "text": "请解释导数", "doc_id": doc})
        assert len(direct) == 2 and prompts.ATTEMPT_REVIEW not in direct[0]["content"]
        assert "请解释导数" in direct[1]["content"] and body in direct[1]["content"]
        assert direct_config is None and direct_local


def test_explicit_follow_up_degrade_is_shared_by_both_tutor_paths(client):
    body = "导数刻画瞬时变化率。切线斜率等于导数。"
    doc = _note(client, body)
    _, (_, baseline, _, _) = _prepared(client, doc)
    _, (_, once, _, _) = _prepared(client, doc, follow_ups=1)
    _, (_, twice, _, _) = _prepared(client, doc, follow_ups=2)
    _, (_, explicit, _, _) = _prepared(client, doc, next_step_only=True)
    _, (_, combined, _, _) = _prepared(client, doc, attempt="一。二。三。", next_step_only=True)
    assert prompts.STEP_ONLY not in baseline[0]["content"]
    assert prompts.STEP_ONLY not in once[0]["content"]
    assert prompts.STEP_ONLY in twice[0]["content"] and "只输出当前最小的一步" in twice[0]["content"]
    assert prompts.STEP_ONLY in explicit[0]["content"]
    assert prompts.ATTEMPT_REVIEW in combined[0]["content"] and prompts.STEP_ONLY in combined[0]["content"]

    node = {"concept_key": "导数", "body": body, "start_sec": 59}
    history = [{"role": "user", "content": "上次的问题"}, {"role": "assistant", "content": "上次的回答"}]
    normal = prompts.build_tutor_messages("白羽", "继续讲", node, history=history)
    step = prompts.build_tutor_messages("白羽", "继续讲", node, history=history, step_only=True)
    assert "三段短文" in normal[0]["content"] and prompts.STEP_ONLY not in normal[0]["content"]
    assert prompts.STEP_ONLY in step[0]["content"] and "三段短文" not in step[0]["content"]
    assert "[t=00:59]" in step[0]["content"] and "继续讲" in _data(step[-1])["question"]
    assert [m["content"] for m in step[1:-1]] == ["上次的问题", "上次的回答"]
    assert prompts.degrade(consecutive=2) is True and prompts.degrade(consecutive=1) is False
    assert prompts.degrade(consecutive=True) is False and prompts.degrade(next_step_only=True) is True


def _draft_and_confirm(client, doc, cards, origin_excerpt="导数刻画瞬时变化率。"):
    draft = client.post("/v3/studio/card-drafts", headers=A, json={
        "title": "导出卡片", "origin": {"doc_id": doc, "locator": {"type": "article"}, "rev": 1,
                                        "excerpt": origin_excerpt}, "cards": cards})
    assert draft.status_code == 201, draft.text
    wid = draft.json()["id"]
    confirmed = client.post(f"/v3/studio/artifacts/{wid}/enroll-fsrs", headers=A, json={"indices": [0]})
    assert confirmed.status_code == 201, confirmed.text
    return wid


def test_offline_html_and_tsv_exports_share_confirmed_cards_without_quota_or_membership(client):
    doc = _note(client)
    front = "<b>甲\t乙</b> 是什么？"
    back = "第一行\n第二行 & 符号"
    wid = _draft_and_confirm(client, doc, [{"front": front, "back": back}])
    before = client.get("/me", headers=A).json()

    page = client.get(f"/v3/studio/works/{wid}/export-selftest.html", headers=A)
    assert page.status_code == 200, page.text
    assert page.headers["content-type"].startswith("text/html")
    csp = page.headers["content-security-policy"]
    for part in ("default-src 'none'", "script-src 'unsafe-inline'", "style-src 'unsafe-inline'", "img-src data:"):
        assert part in csp
    body = page.text
    assert "<meta http-equiv=\"Content-Security-Policy\"" in body
    for forbidden in ("http://", "https://", "<link", "<iframe", "<object", "<form", "<embed", "fetch(", "XMLHttpRequest"):
        assert forbidden not in body
    assert "<b>甲" not in body  # front is escaped inside the embedded JSON deck
    assert "闭卷自测" in body and "共 1 题" in body and "笔记" in body
    assert "filename*=UTF-8''" in page.headers["content-disposition"]
    deck_match = re.search(r'<script id="deck" type="application/json">(.*?)</script>', body, re.S)
    deck = json.loads(deck_match.group(1))
    assert deck == [{"front": front, "back": back, "source": "笔记"}]

    tsv = client.get(f"/v3/studio/works/{wid}/export-anki.tsv", headers=A)
    assert tsv.status_code == 200 and tsv.headers["content-type"].startswith("text/tab-separated-values")
    lines = tsv.text.splitlines()
    assert lines[:2] == ["#separator:tab", "#html:true"]
    assert lines[2].startswith("#deck:") and len(lines) == 4
    fields = lines[3].split("\t")
    assert len(fields) == 3
    assert fields == ["&lt;b&gt;甲 乙&lt;/b&gt; 是什么？", "第一行<br>第二行 &amp; 符号", "笔记"]
    assert html.unescape(fields[0]) == "<b>甲 乙</b> 是什么？"
    assert "filename*=UTF-8''" in tsv.headers["content-disposition"]
    after = client.get("/me", headers=A).json()
    for key in ("ai_used", "voice_used_sec", "storage_bytes", "storage_limit_bytes", "plan"):
        assert after[key] == before[key], key

    # An unconfirmed draft is not exportable, and a missing artifact stays 404.
    fresh = client.post("/v3/studio/card-drafts", headers=A, json={
        "cards": [{"front": "尚未确认", "back": "答案"}]}).json()
    assert client.get(f"/v3/studio/works/{fresh['id']}/export-selftest.html", headers=A).status_code == 409
    assert client.get(f"/v3/studio/works/{fresh['id']}/export-anki.tsv", headers=A).status_code == 409
    assert client.get("/v3/studio/works/stu_missing/export-selftest.html", headers=A).status_code == 404


def test_offline_exports_cover_quiz_works_and_use_same_answers(client):
    doc = _note(client, "导数刻画瞬时变化率。\n\n切线斜率等于导数。\n\n极限是导数的前提。")
    created = client.post("/v3/studio/artifacts", headers=A, json={
        "studio_kind": "quiz", "source_refs": ["doc:" + doc], "title": "自测卷"})
    assert created.status_code == 201, created.text
    work = created.json()
    content = work["content"]
    questions = content["questions"]
    assert len(questions) >= 2
    enrolled = client.post(f"/v3/studio/artifacts/{work['id']}/enroll-fsrs", headers=A, json={})
    assert enrolled.status_code == 201, enrolled.text
    pairs = studio_enroll.pairs("quiz", content)
    page = client.get(f"/v3/studio/works/{work['id']}/export-selftest.html", headers=A)
    assert page.status_code == 200
    deck = json.loads(re.search(r'<script id="deck" type="application/json">(.*?)</script>',
                                page.text, re.S).group(1))
    assert [(row["front"], row["back"]) for row in deck] == pairs
    assert all(row["source"] == "笔记" for row in deck)
    tsv = client.get(f"/v3/studio/works/{work['id']}/export-anki.tsv", headers=A)
    assert tsv.status_code == 200
    rows = tsv.text.splitlines()[3:]
    assert len(rows) == len(pairs)
    for row, (front, back) in zip(rows, pairs):
        cells = row.split("\t")
        assert len(cells) == 3 and cells[2] == "笔记"
        assert html.unescape(cells[0]) == front.replace("\t", " ")
        assert html.unescape(cells[1]) == back.replace("\t", " ")
