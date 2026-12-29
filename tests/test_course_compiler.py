"""Course imports through the compiler, the public cache and per-user plans."""

import httpx
import pytest

from conftest import A, B
from lumina import courses

BV = "BV16x411V7Qg"
VIDEO = f"https://www.bilibili.com/video/{BV}"


@pytest.fixture(autouse=True)
def offline(monkeypatch):
    monkeypatch.delenv("LUMINA_BILIBILI_PUBLIC_META", raising=False)


def submit(client, text=None, user=A, **extra):
    response = client.post("/sources", headers=user, json={"kind": "course", "text": text, **extra})
    response.raise_for_status()
    return response.json()


def test_srt_bom_multiline_fractional_boundary():
    text = ("\ufeff1\r\n00:01:12,000 --> 00:02:05,500\r\n梯度：方向\r\n和大小。\r\n\r\n"
            "2\r\n00:02:05,500 --> 00:03:00,100\r\n偏导：固定其余变量。")
    atoms = courses.compile_atoms(text)
    assert [(a["concept_key"], a["start_sec"], a["end_sec"]) for a in atoms] == [
        ("梯度", 72, 125), ("偏导", 125, 181)]
    assert "和大小。" in atoms[0]["body"]


def test_vtt_cue_settings_identifier_and_comments():
    text = ("WEBVTT 中文\n\nNOTE ignore\n非字幕\n\nintro\n01:12.000 --> 02:05.500 align:start\n"
            "<b>梯度</b>：变化率。\n\n00:02:09.000 --> 00:03:00.000\n链式法则：复合求导。")
    a, b = courses.compile_atoms(text)
    assert (a["start_sec"], a["end_sec"], a["body"]) == (72, 126, "梯度：变化率。")
    assert b["concept_key"] == "链式法则"
    assert (b["start_sec"], b["end_sec"]) == (129, 180)


def test_one_hour_cues_merge_without_loss():
    def stamp(s):
        return f"{s//3600:02}:{s//60%60:02}:{s%60:02},000"

    text = "\n\n".join(f"{i+1}\n{stamp(i*3)} --> {stamp(i*3+3)}\n第{i}句。" for i in range(1200))
    atoms = courses.compile_atoms(text)
    assert len(atoms) == 80
    assert atoms[0]["start_sec"] == 0 and atoms[-1]["end_sec"] == 3600
    assert "".join("".join(a["body"].split()) for a in atoms) == "".join(f"第{i}句。" for i in range(1200))
    assert all(a["end_sec"] == b["start_sec"] for a, b in zip(atoms, atoms[1:]))


def test_cue_windows_stop_at_topic_changes_silence_and_chatter():
    text = ("WEBVTT\n\n00:00.000 --> 00:02.000\n大家好！\n\n"
            "00:02.000 --> 00:05.000\n梯度：上升最快的方向。\n\n"
            "00:05.000 --> 00:07.000\n它由偏导组成。\n\n"
            "00:07.000 --> 00:09.000\n导数：局部变化率。\n\n"
            "00:20.000 --> 00:23.000\n继续看例题。")
    atoms = courses.compile_atoms(text)
    assert [(a["start_sec"], a["end_sec"]) for a in atoms] == [(0, 2), (2, 7), (7, 9), (20, 23)]
    assert atoms[0]["is_filler"] and not atoms[1]["is_filler"]
    assert "偏导" in atoms[1]["body"]


def test_chapter_anchors_keep_unknown_tail_in_plan(client):
    body = submit(client, "00:00 开场白\n04:12 Q/K/V 直觉\n1:12:40 KV Cache 显存优化")
    assert [(n["concept_key"], n["start_sec"], n["end_sec"]) for n in body["nodes"]] == [
        ("开场白", 0, 252), ("q/k/v 直觉", 252, 4360), ("kv cache 显存优化", 4360, None)]
    tail = body["nodes"][-1]["node_id"]
    client.post(f"/reviews/{tail}/rate", headers=A, json={"rating": 4}).raise_for_status()
    plan = client.get(f"/sources/{body['source_id']}/plan?playback_mode=smart_skip", headers=A).json()
    assert plan["items"][-1]["node_id"] == tail


def test_markdown_and_explicit_prerequisite_priority():
    text = ("## 梯度\n\n由偏导组成。\n\n方向为最陡上升。\n## 链式法则\n复合函数求导。"
            "\n### 反向传播\n基于前面讲的梯度/链式法则，逐层回传。\n"
            "## 历史\n提到梯度和链式法则。\n## 算法\n基于梯度下降，讨论步长。")
    atoms = courses.compile_atoms(text)
    assert [a["concept_key"] for a in atoms] == ["梯度", "链式法则", "反向传播", "历史", "算法"]
    assert "最陡上升" in atoms[0]["body"]
    assert atoms[2]["requires"] == ["梯度", "链式法则"]
    assert atoms[3]["requires"] == atoms[4]["requires"] == []
    assert courses.compile_atoms(text, {"2": [" 手工 "]})[2]["requires"] == ["手工"]
    assert courses.compile_atoms(text, {"2": []})[2]["requires"] == []


def test_cross_course_inference_stays_private_on_cache_hit(client):
    submit(client, "梯度：偏导组成的向量。")
    submit(client, "[0-12] 反向传播：基于前面讲的梯度，逐层回传。", url=VIDEO)
    assert submit(client, user=B, url=VIDEO)["cache_hit"]
    assert [e["prereq_key"] for e in client.get("/graph", headers=A).json()["edges"]] == ["梯度"]
    assert not client.get("/graph", headers=B).json()["edges"]
    submit(client, "算法：基于梯度，更新参数。", requires={"0": []})
    assert len(client.get("/graph", headers=A).json()["edges"]) == 1


def test_filler_only_optional_and_never_mixed_or_untimed(client):
    body = submit(client, "[0-20] 开场白：大家好，欢迎来到本课程！\n"
                  "[20-40] 大家好，今天用矩阵推导注意力。\n"
                  "[40-60] 记得点赞投币收藏，一键三连！\n\n谢谢大家。")
    path = f"/sources/{body['source_id']}/plan"
    full = client.get(path, headers=A).json()
    assert full["playback_mode"] == "full" and not full["skip_ranges"]
    assert [i["is_filler"] for i in full["items"]] == [True, False, True, True]
    smart = client.get(path + "?playback_mode=smart_skip", headers=A).json()
    assert [r["start_sec"] for r in smart["skip_ranges"]] == [0, 40]
    assert all("闲聊/过渡段" in r["reason"] for r in smart["skip_ranges"])
    assert [i["start_sec"] for i in smart["items"]] == [20, None]


def test_bili_aliases_remove_tracking_and_keep_parts(client, monkeypatch):
    monkeypatch.setattr(httpx, "get", lambda *a, **k: pytest.fail("metadata disabled"))
    aliases = [VIDEO, f"http://m.bilibili.com/video/{BV}/?p=1&spm_id_from=a#frag",
               f"bilibili.com/video/{BV}?vd_source=abc&from_spmid=x&t=7"]
    assert len({courses.normalize_url(url) for url in aliases}) == 1
    first = submit(client, "[0-10] 第一期", url=aliases[1])
    second = submit(client, "[0-10] 第二期", url=VIDEO + "?p=2&vd_source=y")
    assert second["source_id"] != first["source_id"]
    cached = submit(client, user=B, url=VIDEO + "/?spm_id_from=x&p=02")
    assert cached["cache_hit"] and cached["nodes"][0]["body"] == "第二期"
    other = f"https://notbilibili.com/video/{BV}?vd_source=y"
    assert courses.normalize_url(other)[0] == other
    assert not submit(client, url=VIDEO + "?p=3")["compiled"]


def test_bili_public_meta_short_link_and_selected_chapters(client, monkeypatch):
    monkeypatch.setenv("LUMINA_BILIBILI_PUBLIC_META", "1")
    calls = []

    def get(url, *, params, **kwargs):
        calls.append((url, params))
        assert not kwargs.get("follow_redirects")
        if url == "https://api.bilibili.com/x/web-interface/view":
            assert params == {"bvid": BV}
            data = {"title": "深度学习", "pages": [
                {"cid": 10, "page": 1, "part": "导论", "duration": 50},
                {"cid": 20, "page": 2, "part": "注意力", "duration": 70}]}
        else:
            assert url == "https://api.bilibili.com/x/player/wbi/v2" and params["cid"] == 20
            data = {"view_points": [{"from": 0, "to": 30, "content": "点积"},
                                    {"from": 30, "to": 70, "content": "归一化"}]}
        return httpx.Response(200, json={"code": 0, "data": data}, request=httpx.Request("GET", url))

    monkeypatch.setattr(httpx, "get", get)
    monkeypatch.setattr(httpx, "head", lambda *a, **k: httpx.Response(302, headers={
        "location": VIDEO + "/?p=2&vd_source=x"}))
    src = submit(client, url="https://b23.tv/abc123")
    assert src["url"] == VIDEO + "?p=2"
    assert "深度学习" in src["title"] and "注意力" in src["title"]
    assert [(n["body"], n["start_sec"], n["end_sec"]) for n in src["nodes"]] == [
        ("点积", 0, 30), ("归一化", 30, 70)]
    assert submit(client, url=VIDEO + "?p=2")["cache_hit"] and len(calls) == 2


def test_bili_short_link_rejects_untrusted_destination(client, monkeypatch):
    monkeypatch.setenv("LUMINA_BILIBILI_PUBLIC_META", "1")
    monkeypatch.setattr(httpx, "head", lambda *a, **k: httpx.Response(302, headers={
        "location": "https://www.bilibili.com.evil.org/video/" + BV}))
    monkeypatch.setattr(httpx, "get", lambda *a, **k: pytest.fail("unexpected follow"))
    r = client.post("/sources", headers=A, json={"kind": "course", "url": "https://b23.tv/abc"})
    assert r.status_code == 422


def test_public_metadata_without_chapters_does_not_invent_subtitles(client, monkeypatch):
    monkeypatch.setenv("LUMINA_BILIBILI_PUBLIC_META", "1")
    data = {"title": "课程标题", "pages": [{"page": 1, "part": "第一讲", "duration": 50}]}
    monkeypatch.setattr(httpx, "get", lambda url, **k: httpx.Response(
        200, json={"code": 0, "data": data}, request=httpx.Request("GET", url)))
    src = submit(client, url=VIDEO)
    assert not src["compiled"] and "课程标题" in src["nodes"][0]["body"]
    assert client.post("/sources", headers=A, json={"kind": "course", "url": VIDEO + "?p=2"}).status_code == 422


def test_preserve_math_and_macro_section_order():
    text = "## 不等式\n\n定义：取 x<y 且 y>0。\n\n00:01.000 --> 00:04.000\n若 x<y 且 y>0。"
    first, second = courses.compile_atoms(text)
    assert first["concept_key"] == "不等式" and "定义" in first["body"]
    assert second["body"] == "若 x<y 且 y>0。"


def test_inference_scoped_to_positive_references():
    text = "[0-30] 梯度：向量。\n[30-60] 搜索：不依赖梯度。\n[60-90] 优化：基于前面讲过的梯度进行更新。"
    _, direct, inferred = courses.compile_atoms(text)
    assert not direct["requires"]
    assert inferred["requires"] == ["梯度"]


def test_user_override_wins_on_repeated_shared_cache_hits(client):
    src = submit(client, "[0-30] 梯度：向量。\n[30-60] 优化：基于梯度，进行更新。", url=VIDEO)
    assert submit(client, user=B, url=VIDEO, requires={"1": ["偏导数"]})["cache_hit"]
    path = f"/sources/{src['source_id']}/preflight"
    assert [e["concept_key"] for e in client.get(path, headers=B).json()["gaps"]] == ["偏导数"]
    submit(client, user=B, url=VIDEO, requires={"1": []})
    submit(client, user=B, url=VIDEO)
    assert not client.get(path, headers=B).json()["gaps"]
    assert [e["concept_key"] for e in client.get(path, headers=A).json()["gaps"]] == ["梯度"]


@pytest.mark.parametrize("query", ["p=0", "p=-2", "p=2&p=1", "p=abc", "p="])
def test_invalid_bili_parts_are_never_treated_as_p1(client, query):
    response = client.post("/sources", headers=A, json={"kind": "course", "url": VIDEO + "?" + query})
    assert response.status_code == 422


def test_webvtt_header_only_is_an_input_error(client):
    response = client.post("/sources", headers=A, json={"kind": "course", "text": "WEBVTT\n\nNOTE 无字幕"})
    assert response.status_code == 422


def test_public_api_refusal_returns_502_with_no_poisoned_cache(client, monkeypatch):
    monkeypatch.setenv("LUMINA_BILIBILI_PUBLIC_META", "1")
    monkeypatch.setattr(httpx, "get", lambda url, **k: httpx.Response(
        412, json={"code": -412, "message": "request was banned"}, request=httpx.Request("GET", url)))
    response = client.post("/sources", headers=A, json={"kind": "course", "url": VIDEO})
    assert response.status_code == 502 and response.json() == {"detail": "upstream_failed"}
    assert not client.get("/graph", headers=A).json()["nodes"]
    assert submit(client, "[0-45] 梯度：向量。", url=VIDEO)["origin"] == "provided"


def test_single_part_description_timeline_uses_only_valid_chapters(client, monkeypatch):
    monkeypatch.setenv("LUMINA_BILIBILI_PUBLIC_META", "1")
    data = {"title": "演算", "pages": [{"page": 1, "part": "向量", "duration": 80}],
            "desc": "课程简介\n00:00 点积\n00:35 余弦\n欢迎交流！\n02:10 无效"}
    monkeypatch.setattr(httpx, "get", lambda url, **k: httpx.Response(
        200, json={"code": 0, "data": data}, request=httpx.Request("GET", url)))
    result = submit(client, url=VIDEO)
    assert [(n["body"], n["start_sec"], n["end_sec"]) for n in result["nodes"]] == [
        ("点积", 0, 35), ("余弦", 35, 80)]


def test_rated_filler_cannot_suppress_mixed_content(client):
    chatter = submit(client, "[0-10] 开场白：大家好！")["nodes"][0]
    client.post(f"/reviews/{chatter['node_id']}/rate", headers=A, json={"rating": 4}).raise_for_status()
    mixed = submit(client, "[0-60] 开场白：通过点积计算余弦相似度。")
    path = f"/sources/{mixed['source_id']}/plan?playback_mode=smart_skip"
    assert not client.get(path, headers=A).json()["skip_ranges"]


def test_b23_explicit_part_wins_and_only_heads_short_host(monkeypatch):
    def head(url, *, timeout, follow_redirects):
        assert url == "https://b23.tv/abc" and not follow_redirects
        return httpx.Response(302, headers={"Location": VIDEO + "?spm_id_from=abc"})

    monkeypatch.setenv("LUMINA_BILIBILI_PUBLIC_META", "1")
    monkeypatch.setattr(httpx, "head", head)
    assert courses.normalize_url("b23.tv/abc?p=2") == courses.normalize_url(VIDEO + "?p=2")


def test_warmup_uses_definition_from_markdown_not_heading(client):
    submit(client, "## 梯度\n\n偏导排成的向量。下一句。")
    source = submit(client, "[0-60] 优化：基于梯度，更新参数。")
    preflight = client.get(f"/sources/{source['source_id']}/preflight", headers=A).json()
    assert preflight["warmup"] == [{"concept_key": "梯度", "seconds": 60, "hint": "偏导排成的向量。"}]


def test_repeated_short_cue_label_keeps_one_window():
    cues = ("00:00.000 --> 00:02.000\n函数：输入。\n\n"
            "00:02.000 --> 00:04.000\n函数：输出。")
    atom, = courses.compile_atoms(cues)
    assert atom["end_sec"] == 4 and "输入" in atom["body"] and "输出" in atom["body"]
