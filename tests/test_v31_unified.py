"""Consistency across the library, graph, AI citations and running focus sessions."""

from conftest import A, B
from scripts.verify_v3_w2 import VTT, YT
from test_v3_w3_entitlements import get
from test_v3_w3_supervision import request, rev

DOCS = "/v3/documents"


def note(client, title, body, headers=A):
    return client.post(DOCS, json=dict(kind="note", title=title, markdown=body, tags=["信号"]),
                       headers=headers).raise_for_status().json()["id"]


def graph(client, headers=A):
    return client.get("/v3/graph", headers=headers).raise_for_status().json()


def ask(client, query="增益", scope="document", headers=A):
    data = client.post("/v3/search/ask", headers=headers, json=dict(
        query=query, scope=scope)).raise_for_status().json()
    assert data["mode"] == "local"
    return data["citations"]


def test_rename_preserves_graph_link_and_citation_offset(client):
    doc = note(client, "放大", "💡 增益")
    ref = note(client, "实验", "参见 [[放大]]")
    client.patch(f"{DOCS}/{doc}", headers=A, json=dict(base_rev=1, title="放大器")).raise_for_status()
    snap = graph(client)
    assert snap["edges"] == [dict(type="wikilink", source=ref, target=doc)]
    citation, = ask(client)
    assert citation["target"] == dict(doc_id=doc, offset=3)
    assert citation["title"] == next(n["title"] for n in snap["nodes"] if n["id"] == doc) == "放大器"
    assert "放大器" in ask(client, "实验")[0]["snippet"]


def test_delete_removes_citation_graph_edge_and_tag_membership(client):
    doc = note(client, "原理", "增益")
    ref = note(client, "笔记", "[[原理]]")
    assert ask(client) and graph(client)["edges"]
    client.delete(f"{DOCS}/{doc}?base_rev=1", headers=A).raise_for_status()
    snap = graph(client)
    assert not snap["edges"] and not ask(client)
    assert next(n["document_ids"] for n in snap["nodes"] if n["type"] == "tag") == [ref]


def test_identical_titles_and_tags_resolve_within_the_active_library(client):
    for who, value in [(A, "10"), (B, "20")]:
        note(client, "电路", f"增益为 {value}", who)
        note(client, "测量", "[[电路]]", who)
    ids = set()
    for who, value in [(B, "20"), (A, "10")]:
        citation, = ask(client, headers=who)
        doc = citation["target"]["doc_id"]
        assert value in citation["snippet"]
        assert doc not in ids
        ids.add(doc)
        snap = graph(client, who)
        assert snap["edges"][0]["target"] == doc
        assert doc in next(n["document_ids"] for n in snap["nodes"] if n["type"] == "tag")


def test_subtitle_excerpt_graph_replay_and_ai_reference_share_anchor(client):
    src = client.post("/v3/sources", headers=A, json=dict(kind="video", url=YT, text=VTT)).raise_for_status().json()
    sid = src["source_id"]
    unit = client.get(f"/v3/sources/{sid}/units", headers=A).json()["items"][0]
    anchor = dict(v=1, snapshot_hash=src["snapshot_hash"], type="video",
                  start_ms=1241, end_ms=3905, cue_index=1, clock="cue")
    ann = client.post("/v3/annotations", headers=A, json=dict(source_id=sid, node_id=unit["node_id"],
                      client_id="cite", anchor=anchor, quote="Refraction")).raise_for_status().json()
    doc = note(client, "光学", ann["markdown"])
    ref, = ask(client, "Refraction", "annotation")
    edges = graph(client)["edges"]
    edge, = (e for e in edges if e["type"] == "citation")
    assert [e for e in edges if e["type"] != "citation"] == [
        dict(type="belongs", source=sid, target=unit["node_id"])]
    aid = ref["target"]["annotation_id"]
    assert edge == dict(type="citation", source=doc, target=sid, annotation_ids=[aid])
    replay = client.get(f"/v3/annotations/{aid}", headers=A).raise_for_status().json()
    assert replay["anchor"]["start_ms"] == ask(client, "Refraction", "source")[0]["target"]["locator"]["start_ms"] == 1241


def test_graph_and_local_synthesis_preserve_running_timer_revision(client, clock):
    note(client, "测量", "增益")
    before = get(client)
    running = request(client, "focus", rev(request(client, "today"), action="start"))
    clock.advance(seconds=12)
    assert graph(client)["nodes"] and ask(client)
    clock.advance(seconds=6)
    stopped = request(client, "focus", rev(running, action="stop"))
    assert not stopped["running"] and stopped["focus_sec"] == 18
    after = get(client)
    assert before["ai_used"] == after["ai_used"] == 0
    assert before["storage_bytes"] == after["storage_bytes"]
