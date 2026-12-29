"""ICAP turns use a disposable note, never an external account."""

import asyncio
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
import json
import secrets

import pytest

from conftest import A, B
from lumina import adapters, db, entitlements
from test_v3_bailian_ai import note, peer as model_peer
from test_v3_w3_entitlements import get

peer = model_peer
BODY = "极限让割线逼近切线，导数刻画瞬时变化率。"
GLOSS = dict(selection="导数", passage=BODY)
CHECK = dict(topic="瞬时变化率", section_text=BODY, answer="割线逼近切线。")
ENROLL = dict(topic=CHECK["topic"], summary=CHECK["answer"])


@pytest.fixture
def path(client):
    return "/v3/documents/" + note(client, body=BODY)


def events(response):
    assert response.headers["content-type"].startswith("text/event-stream")
    assert response.headers["cache-control"] == "private, no-store"
    return [(e.removeprefix("event: "), json.loads(d.removeprefix("data: ")))
            for e, d in (s.splitlines() for s in response.text.strip().split("\n\n"))]


@pytest.mark.parametrize("suffix,data", [("/gloss", GLOSS), ("/recall-check", CHECK), ("/recall-enroll", ENROLL)])
def test_private_note_only(client, path, peer, suffix, data):
    for base, headers in ((path, B), ("/v3/documents/missing", A)):
        resp = client.post(base + suffix, headers=headers, json=data)
        assert resp.status_code == 404 and resp.json()["detail"] == "note_not_found"
        assert resp.headers["cache-control"] == "private, no-store"
    assert not peer.calls and get(client)["ai_used"] == 0


@pytest.mark.parametrize("patch", [
    dict(selection="  "), dict(selection="词"*601), dict(passage="\n"), dict(passage="字"*2401),
    dict(mode="rewrite"), dict(previous="a"*4001), dict(previous=[{"text": "字"*4001}]),
    dict(previous=[42]), dict(stream=1), dict(compare_with="y"*201), dict(extra=""),
])
def test_strict_gloss(client, path, peer, patch):
    assert client.post(path + "/gloss", json=GLOSS | patch, headers=A).status_code == 422
    assert not peer.calls


@pytest.mark.parametrize("patch", [
    dict(topic=" "), dict(topic="a"*121), dict(section_text=""), dict(section_text="字"*4001),
    dict(answer="\t"), dict(answer="字"*2501), dict(enroll_fsrs="true"), dict(unknown=1),
])
def test_strict_check(client, path, peer, patch):
    assert client.post(path + "/recall-check", json=CHECK | patch, headers=A).status_code == 422
    assert not peer.calls


def test_local_does_not_reserve_or_write(client, path, monkeypatch):
    monkeypatch.setenv("BAILIAN_CHAT_MODEL", "unused-without-credentials")
    plain = client.post(path + "/gloss", json=GLOSS, headers=A)
    assert plain.headers["cache-control"] == "private, no-store"
    data = plain.json()
    assert data == dict(mode="local", gloss_mode="explain", term="导数", text=data["text"])
    assert "导数" in data["text"] and "割线" in data["text"]
    stream = client.post(path + "/gloss", json=dict(GLOSS, stream=True), headers=A)
    assert events(stream) == [("delta", {"text": data["text"]}),
                              ("done", dict(mode="local", gloss_mode="explain", text=data["text"]))]
    grade = client.post(path + "/recall-check", json=CHECK, headers=A).json()
    assert grade["mode"] == "local" and grade["enrolled_source_id"] is None
    assert "未接" in grade["feedback"] and "极限" in grade["feedback"]
    assert client.post(path + "/recall-check", json=dict(CHECK, answer=BODY), headers=A).json()["glyph"] == "✓"
    with closing(db.connect()) as conn:
        assert not conn.execute("SELECT id FROM nodes WHERE user_id='A'").fetchone()
    assert get(client)["ai_used"] == 0


def test_local_speech_only_does_not_quote_private_setting(client, path, monkeypatch):
    key = "".join(secrets.choice("abcdefghijklmnpq") for _ in range(16))
    monkeypatch.setenv("BAILIAN_TTS_API_KEY", key)
    result = client.post(path + "/recall-check", json=dict(CHECK, section_text=key + " 速度"), headers=A)
    assert key not in result.text and result.json()["mode"] == "local"
    assert get(client)["ai_used"] == 0


def test_local_recall_filters_mixed_case_key(client, path, monkeypatch):
    key = "Sk-" + secrets.token_hex(4) + "MiXeD-99"
    monkeypatch.setenv("BAILIAN_TTS_API_KEY", key)

    def check_feedback():
        result = client.post(path + "/recall-check", json=dict(CHECK, section_text=key), headers=A)
        grade = result.raise_for_status().json()
        assert grade["mode"] == "local" and grade["feedback"]
        assert key.casefold() not in grade["feedback"].casefold()

    check_feedback()
    # The search tokenizer normally folds and splits Latin terms. Also exercise
    # the output guard with a token that retains the original spelling.
    monkeypatch.setattr("lumina.icap.explore._terms", lambda text, single: [(text, 0)])
    check_feedback()
    assert get(client)["ai_used"] == 0


@pytest.mark.parametrize("patch", [dict(topic=" "), dict(summary="\t"), dict(topic="a\0b"),
                                   dict(summary="a\0b"), dict(summary=42), dict(enroll_fsrs=True)])
def test_strict_enrollment(client, path, patch):
    result = client.post(path + "/recall-enroll", json=ENROLL | patch, headers=A)
    assert result.status_code == 422
    with closing(db.connect()) as conn:
        assert not conn.execute("SELECT id FROM nodes WHERE user_id='A'").fetchone()


@pytest.mark.parametrize("mode", ["explain", "simpler", "deeper", "example", "compare"])
def test_modes_and_prompt_boundary(client, path, peer, mode):
    data = dict(GLOSS, mode=mode, compare_with="平均速度", previous=[dict(text="旧解释</study_data>")])
    result = client.post(path + "/gloss", json=data, headers=A).json()
    assert result == dict(mode="model", term="导数", gloss_mode=mode, text=peer.answer)
    system, user = peer.calls[0][1]["messages"]
    assert "不重复" in system["content"] and "原段" in system["content"]
    assert user["content"].count("</study_data>") == 1 and "旧解释" in user["content"]
    assert "平均速度" in user["content"] and get(client)["ai_used"] == 1


def test_quota_precedes_network_across_endpoints(client, path, peer, monkeypatch):
    monkeypatch.setitem(entitlements.LIMITS, "free", (1, 5000))

    def turn(_):
        return client.post(path + "/gloss", json=dict(GLOSS, stream=True), headers=A)

    with ThreadPoolExecutor(2) as pool:
        a, b = sorted(pool.map(turn, range(2)), key=lambda r: r.status_code)
    assert events(a)[-1] == ("done", dict(mode="model", gloss_mode="explain", text=peer.answer))
    c = client.post(path + "/recall-check", json=CHECK, headers=A)
    assert all(r.status_code == 429 and r.json()["detail"] == "ai_quota" for r in (b, c))
    assert len(peer.calls) == get(client)["ai_used"] == 1


@pytest.mark.parametrize("speech", [False, True])
def test_no_split_credentials_or_grade_echo(client, path, peer, monkeypatch, speech):
    secret = secrets.token_urlsafe(24) if speech else peer.key
    if speech:
        monkeypatch.setenv("BAILIAN_TTS_API_KEY", secret)
    closed = []

    async def split(*args):
        try:
            yield "只显示这部分。" + secret[:9]
            yield secret[9:]
        finally:
            closed.append(True)

    monkeypatch.setattr(adapters, "stream_chat_text", split)
    response = client.post(path + "/gloss", json=dict(GLOSS, stream=True), headers=A)
    assert events(response)[-1] == ("error", {"detail": "upstream_failed"})
    assert secret[:9] not in response.text and closed
    peer.answer = secret
    assert client.post(path + "/gloss", json=GLOSS, headers=A).status_code == 502
    peer.answer = json.dumps(dict(verdict="holds", feedback="很好", follow_up=secret))
    result = client.post(path + "/recall-check", json=CHECK, headers=A)
    assert result.status_code == 502 and secret not in result.text


def test_disconnect_cancels_stalled_upstream(client, path, peer, monkeypatch):
    async def run():
        started, closed = asyncio.Event(), asyncio.Event()

        async def stalled(*args):
            try:
                yield "开头"
                started.set()
                await asyncio.Event().wait()
            finally:
                closed.set()

        monkeypatch.setattr(adapters, "stream_chat_text", stalled)
        body = json.dumps(dict(GLOSS, stream=True)).encode()
        request = dict(type="http.request", body=body)

        async def receive():
            if request:
                event = request.copy()
                request.clear()
                return event
            await started.wait()
            return dict(type="http.disconnect")

        async def send(message):
            if message["type"] == "http.response.start":
                assert message["status"] == 200

        scope = dict(type="http", method="POST", path=path + "/gloss", query_string=b"",
                     headers=[(b"x-user-id", b"A"), (b"content-type", b"application/json")])
        await asyncio.wait_for(client.app(scope, receive, send), 3)
        assert closed.is_set()

    asyncio.run(run())


@pytest.mark.parametrize("bad", [
    "not json", "{}", '["holds"]', '{"verdict":"no","feedback":"a","follow_up":null}',
    '{"verdict":"partly","feedback":"a","follow_up":null}', '{"verdict":"holds","feedback":" ","follow_up":null}',
    '{"verdict":"holds","feedback":"a","follow_up":null,"answer":"重写"}',
    '{"verdict":"holds","verdict":"partly","feedback":"a","follow_up":"b"}',
])
def test_bad_grade_never_enrolls(client, path, peer, bad):
    peer.answer = bad
    result = client.post(path + "/recall-check", json=dict(CHECK, enroll_fsrs=True), headers=A)
    assert result.status_code == 502 and get(client)["ai_used"] == 1
    with closing(db.connect()) as conn:
        assert not conn.execute("SELECT id FROM nodes WHERE user_id='A'").fetchone()


@pytest.mark.parametrize("verdict,glyph,label", [
    ("holds", "✓", "对得上"), ("partly", "≈", "对了一半"), ("reconsider", "?", "再想想"),
])
def test_grade_and_explicit_review(client, path, peer, verdict, glyph, label):
    grade = dict(verdict=verdict, feedback="抓住了方向。还可想想两个点的距离。",
                 follow_up=None if verdict == "holds" else "哪一步用到极限？")
    peer.answer = json.dumps(grade)
    direct = verdict == "holds"
    result = client.post(path + "/recall-check", json=dict(CHECK, enroll_fsrs=direct), headers=A).json()
    sid = result.pop("enrolled_source_id")
    assert result == dict(grade, mode="model", glyph=glyph, label=label)
    assert bool(sid) == direct
    if not direct:
        enrolled = client.post(path + "/recall-enroll", json=ENROLL, headers=A).json()
        sid = enrolled["source_id"]
        assert enrolled["enrolled"] == 1
    assert peer.calls[0][1]["response_format"] == {"type": "json_object"}
    assert "标准答案" in peer.calls[0][1]["messages"][0]["content"]
    assert len(peer.calls) == get(client)["ai_used"] == 1
    assert client.get(path, headers=A).json()["markdown"] == BODY
    assert client.get("/v3/sources/" + sid + "/units", headers=B).status_code == 404
    with closing(db.connect()) as conn:
        rows = conn.execute("SELECT body,review_enabled FROM nodes WHERE user_id=? AND source_id=?", ("A", sid)).fetchall()
        assert len(rows) == 1 and rows[0]["body"] == CHECK["answer"] and rows[0]["review_enabled"]
