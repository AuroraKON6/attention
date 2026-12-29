import json
from contextlib import closing

import yaml

from conftest import A, B, import_course, private_note
from lumina import db


def test_wikilinks_resolve_and_respect_explicit_overrides(client):
    response = client.post("/sources", headers=A, json={
        "kind": "markdown",
        "text": ("# 极限\n函数趋近的值。\n\n# 导数\n取 [[极限|极限值]]，另见 [[ ＦＳＲＳ  Intro ]] 和 [[极限]]。"
                 "\n\n覆盖：[[忽略]]\n\n清空：[[也忽略]]"),
        "requires": {"2": ["显式"], "3": []},
    })
    assert response.status_code == 201
    ids = [node["node_id"] for node in response.json()["nodes"]]
    graph = client.get("/graph", headers=A).json()
    assert {(edge["to_id"], edge["prereq_key"], edge["from_id"]) for edge in graph["edges"]} == {
        (ids[1], "极限", ids[0]), (ids[1], "fsrs intro", None), (ids[2], "显式", None),
    }
    assert client.get("/graph", headers=B).json()["edges"] == []
    body = client.get("/export/markdown", headers=A).text
    assert "[[极限|极限值]]" in body and "[[fsrs intro]]" in body and "[[显式]]" in body


def test_shared_source_keeps_inferred_edges_and_live_edits_private(client):
    course = import_course(client, text="[0-30] 导数：根据 [[极限|原理]]", requires={}).json()
    source = course["source_id"]
    node = course["nodes"][0]["node_id"]
    with closing(db.connect()) as conn:
        cached = conn.execute("SELECT atoms_json FROM sources WHERE id=?", (source,)).fetchone()
        assert json.loads(cached["atoms_json"])[0]["requires"] == []
    assert import_course(client, headers=B, text=None, requires={}).json()["cache_hit"]
    assert client.get("/graph", headers=B).json()["edges"] == []
    client.patch(f"/nodes/{node}", headers=A, json={"body": "仅 A 的修订"})
    client.post(f"/nodes/{node}/annotations", headers=A, json={"quote": "修订", "text": "仅 A 的页边批注"})
    other = client.get("/export/markdown", headers=B, params={"source_id": source}).text
    assert "根据 [[极限|原理]]" in other and "仅 A" not in other and "[[极限]]" not in other
    own = client.get("/export/markdown", headers=A, params={"source_id": source}).text
    assert "仅 A 的修订" in own and "仅 A 的页边批注" in own and "[[极限]]" in own
    assert "根据" not in own


def test_export_current_review_metadata_timestamp_and_l1(client):
    private_note(client)
    source = import_course(client, text='[0-65] # "概念"：原文', requires={"0": ["导数"]}).json()
    node = source["nodes"][0]["node_id"]
    client.patch(f"/nodes/{node}", headers=A, json={"body": "更新后的 **活笔记**"})
    for quote, text in [("活笔记", "第一行\n第二行"), ("更新后", "另一条批注")]:
        client.post(f"/nodes/{node}/annotations", headers=A, json={"quote": quote, "text": text})
    reviewed = client.post(f"/reviews/{node}/rate", headers=A, json={"rating": 3}).json()["node"]
    response = client.get("/export/markdown", headers=A, params={"source_id": source["source_id"]})
    assert response.status_code == 200 and response.headers["content-type"].startswith("text/markdown")
    assert ".md" in response.headers["content-disposition"]
    start, frontmatter, markdown = response.text.split("---\n", 2)
    assert not start
    assert yaml.safe_load(frontmatter) == {
        "concept": reviewed["concept_key"], "health": reviewed["health"],
        "stability": reviewed["stability"], "next_review_at": reviewed["next_review_at"],
    }
    assert "更新后的 **活笔记**" in markdown and "原文" not in markdown and "私人笔记" not in markdown
    assert "00:00" in markdown and "01:05" in markdown and "limits?lesson=1&t=0" in markdown
    assert "[[导数]]" in markdown and "> 活笔记" in markdown and "第一行\n> 第二行" in markdown
    assert "> 更新后" in markdown and "另一条批注" in markdown


def test_export_anchors_replace_stale_offsets_and_support_private_video(client):
    text = "[3650-3690] 复合函数：逐层求导。"
    import_course(client, text=text, url="https://courses.example.com/watch?v=2&t=9")
    import_course(client, text=text, url=None, vod_manifest_url="https://vod.example.com/lecture.mp4")
    body = client.get("/export/markdown", headers=A).text
    assert "1:00:50–1:01:30" in body
    assert "https://courses.example.com/watch?v=2&t=3650" in body and "t=9" not in body
    assert "https://vod.example.com/lecture.mp4#t=3650,3690" in body
    assert "https://vod.example.com/lecture.mp4" not in client.get("/export/markdown", headers=B).text


def test_export_private_and_unknown_sources_are_indistinguishable(client):
    source = private_note(client).json()["source_id"]
    assert client.get("/export/markdown").status_code == 422
    empty = client.get("/export/markdown", headers=B)
    assert empty.status_code == 200 and "私人笔记" not in empty.text
    for target in (source, "unknown"):
        other = client.get("/export/markdown", headers=B, params={"source_id": target})
        assert other.status_code == 200 and other.text == empty.text
    response = client.get("/export/markdown", headers=A)
    _, frontmatter, markdown = response.text.split("---\n", 2)
    assert yaml.safe_load(frontmatter)["concept"] == ["我的私人笔记", "第二段"]
    assert "私人笔记" in markdown and "瞬时变化率" in markdown


def test_open_ended_chapter_exports_one_anchor(client):
    source = import_course(client, text="00:00 开始\n00:12 最后一章", requires={}).json()
    result = client.get("/export/markdown", headers=A, params={"source_id": source["source_id"]})
    assert "[00:12](<https://courses.example.com/math/limits?lesson=1&t=12>)" in result.text
