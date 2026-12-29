"""Normalized vector ink persistence, concurrency, limits and storage accounting."""

from __future__ import annotations

from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
import json

import pytest

from conftest import A, B
from lumina import db, entitlements, usage
from scripts.verify_v3_w2 import pdf_fixture, pdf_parts, picture


@pytest.fixture(autouse=True)
def volume(tmp_path, monkeypatch):
    path = tmp_path / "library"
    monkeypatch.setenv("LUMINA_LIBRARY_DIR", str(path))
    return path


def pdf_source(client, pages=3):
    binary, index = pdf_fixture(pages)
    source = client.post("/v3/sources", headers=A, **pdf_parts(binary, index)).raise_for_status().json()
    return source, index


def stroke(ident="s1", tool="pen", color="#C96442", width=0.004, points=None):
    return {"id": ident, "tool": tool, "color": color, "width": width,
            "points": points if points is not None else [0.1, 0.2, 0.4, 0.5]}


def put(client, sid, page, base_rev, client_id, strokes, headers=A):
    return client.put(f"/v3/sources/{sid}/ink/{page}", headers=headers,
                      json={"base_rev": base_rev, "client_id": client_id, "strokes": strokes})


def test_put_get_roundtrip_and_first_node_only(client):
    source, _ = pdf_source(client)
    sid = source["source_id"]
    with closing(db.connect()) as conn:
        baseline = conn.execute("SELECT storage_bytes FROM users WHERE id='A'").fetchone()[0]
        assert usage.recount(conn, "A") == baseline
    empty = client.get(f"/v3/sources/{sid}/ink/1", headers=A)
    assert empty.status_code == 200 and empty.json() == {
        "reader_rev": 0, "page": 1, "client_id": None, "strokes": []}
    strokes = [stroke(), stroke("s2", "highlighter", "#FFD43B", 0.02, [0.0, 0.0, 0.5, 1.0, 1.0, 1.0])]
    saved = put(client, sid, 1, 0, "client-a", strokes)
    assert saved.status_code == 200, saved.text
    assert saved.json() == {"reader_rev": 1, "page": 1, "client_id": "client-a", "strokes": strokes}
    fetched = client.get(f"/v3/sources/{sid}/ink/1", headers=A).json()
    assert fetched == saved.json()
    with closing(db.connect()) as conn:
        rows = conn.execute("SELECT * FROM nodes WHERE user_id='A' AND source_id=? ORDER BY ordinal", (sid,)).fetchall()
        assert rows[0]["reader_rev"] == 1 and all(row["reader_rev"] == 0 for row in rows[1:])
        state = json.loads(rows[0]["reader_json"])
        assert state["ink"]["pages"]["1"] == {"client_id": "client-a", "strokes": strokes}
        assert all(row["reader_json"] == "{}" for row in rows[1:])
        stored = conn.execute("SELECT storage_bytes FROM users WHERE id='A'").fetchone()[0]
        assert stored - baseline == usage.ink_bytes(rows[0]["reader_json"])


def test_idempotent_client_id_and_revision_conflict(client):
    source, _ = pdf_source(client)
    sid = source["source_id"]
    first = put(client, sid, 1, 0, "same-client", [stroke("a")])
    assert first.status_code == 200 and first.json()["reader_rev"] == 1
    replay = put(client, sid, 1, 0, "same-client", [stroke("different")])
    assert replay.status_code == 200
    assert replay.json()["reader_rev"] == 1 and replay.json()["strokes"] == [stroke("a")]
    stale = put(client, sid, 1, 0, "other-client", [stroke("b")])
    assert stale.status_code == 409
    assert stale.json()["rev"] == stale.json()["reader_rev"] == 1
    assert client.get(f"/v3/sources/{sid}/ink/1", headers=A).json()["strokes"] == [stroke("a")]
    second = put(client, sid, 1, 1, "other-client", [stroke("b")])
    assert second.status_code == 200 and second.json()["reader_rev"] == 2
    assert client.get(f"/v3/sources/{sid}/ink/1", headers=A).json()["strokes"] == [stroke("b")]


def test_concurrent_writes_one_wins_and_others_conflict(client):
    source, _ = pdf_source(client)
    sid = source["source_id"]
    with ThreadPoolExecutor(4) as pool:
        results = list(pool.map(lambda i: put(client, sid, 1, 0, f"c{i}", [stroke(f"s{i}")]), range(4)))
    codes = sorted(r.status_code for r in results)
    assert codes == [200, 409, 409, 409]
    winner = next(r for r in results if r.status_code == 200)
    current = client.get(f"/v3/sources/{sid}/ink/1", headers=A).json()
    assert current["reader_rev"] == 1 and current["strokes"] == winner.json()["strokes"]
    assert current["client_id"] == winner.json()["client_id"]


def test_cross_page_isolation_and_page_bounds(client):
    source, _ = pdf_source(client, 3)
    sid = source["source_id"]
    assert put(client, sid, 1, 0, "p1", [stroke("one")]).json()["reader_rev"] == 1
    assert put(client, sid, 2, 1, "p2", [stroke("two")]).json()["reader_rev"] == 2
    assert client.get(f"/v3/sources/{sid}/ink/1", headers=A).json()["strokes"] == [stroke("one")]
    assert client.get(f"/v3/sources/{sid}/ink/2", headers=A).json()["strokes"] == [stroke("two")]
    assert client.get(f"/v3/sources/{sid}/ink/3", headers=A).json()["strokes"] == []
    for page in (0, 4, 999):
        assert client.get(f"/v3/sources/{sid}/ink/{page}", headers=A).status_code == 422
        assert put(client, sid, page, 2, "bad", []).status_code == 422
    assert put(client, sid, 1, 2, "p1-again", [stroke("new")]).status_code == 200
    assert client.get(f"/v3/sources/{sid}/ink/2", headers=A).json()["strokes"] == [stroke("two")]


def test_docx_pptx_and_image_page_mapping(client):
    from test_v3_office_import import make_docx, make_pptx, para, title_shape

    docx = make_docx(para("第一页") + para("第二页", page_break=True))
    docx_source = client.post("/v3/sources", headers=A, data={"kind": "docx"},
                              files={"file": ("a.docx", docx, "")}).raise_for_status().json()
    assert put(client, docx_source["source_id"], 2, 0, "docx", [stroke("d2")]).status_code == 200
    assert put(client, docx_source["source_id"], 3, 1, "docx-bad", []).status_code == 422

    pptx = make_pptx([title_shape("一"), title_shape("二")])
    pptx_source = client.post("/v3/sources", headers=A, data={"kind": "pptx"},
                              files={"file": ("a.pptx", pptx, "")}).raise_for_status().json()
    assert put(client, pptx_source["source_id"], 2, 0, "pptx", [stroke("s2")]).status_code == 200
    assert put(client, pptx_source["source_id"], 3, 1, "pptx-bad", []).status_code == 422

    image = client.post("/v3/sources", headers=A, data={"kind": "image"},
                        files={"file": ("p.png", picture("PNG"), "image/png")}).raise_for_status().json()
    assert put(client, image["source_id"], 1, 0, "img", [stroke("i1")]).status_code == 200
    assert put(client, image["source_id"], 2, 1, "img-bad", []).status_code == 422


def test_video_source_is_unsupported_and_tenant_isolated(client):
    video = client.post("/v3/sources", headers=A, json={
        "kind": "video", "url": "https://www.bilibili.com/video/BV16x411V7Qg",
        "text": "[0-30] 极限：函数趋近的值。"}).raise_for_status().json()
    assert client.get(f"/v3/sources/{video['source_id']}/ink/1", headers=A).status_code == 422
    assert put(client, video["source_id"], 1, 0, "v", []).status_code == 422
    source, _ = pdf_source(client)
    sid = source["source_id"]
    assert client.get(f"/v3/sources/{sid}/ink/1", headers=B).status_code == 404
    assert put(client, sid, 1, 0, "b", [], headers=B).status_code == 404
    assert client.get("/v3/sources/src_missing/ink/1", headers=A).status_code == 404


@pytest.mark.parametrize("change", [
    {"id": ""}, {"id": "x" * 65}, {"id": "bad\x01"}, {"tool": "marker"}, {"color": "red"},
    {"color": "#12345"}, {"color": "#GGGGGG"}, {"width": 0}, {"width": -0.1}, {"width": 1.1},
    {"width": "0.1"}, {"width": True}, {"points": []}, {"points": [0.5]}, {"points": [0.1, 0.2, 0.3]},
    {"points": [-0.1, 0.2]}, {"points": [0.1, 1.1]}, {"points": ["0.1", 0.2]}, {"points": [0.1, True]},
    {"points": [0.1, 0.2] * 2049}, {"extra": 1},
])
def test_stroke_validation(client, change):
    source, _ = pdf_source(client, 1)
    sid = source["source_id"]
    bad = dict(stroke(), **change)
    assert put(client, sid, 1, 0, "c", [bad]).status_code == 422
    assert client.get(f"/v3/sources/{sid}/ink/1", headers=A).json()["strokes"] == []


@pytest.mark.parametrize("payload", [
    {"base_rev": -1, "client_id": "c", "strokes": []},
    {"base_rev": True, "client_id": "c", "strokes": []},
    {"base_rev": "0", "client_id": "c", "strokes": []},
    {"base_rev": 0, "client_id": "", "strokes": []},
    {"base_rev": 0, "client_id": "x" * 129, "strokes": []},
    {"base_rev": 0, "client_id": "bad\nid", "strokes": []},
    {"base_rev": 0, "client_id": "c", "strokes": [stroke()] * 201},
    {"base_rev": 0, "client_id": "c", "strokes": [], "extra": 1},
])
def test_payload_validation(client, payload):
    source, _ = pdf_source(client, 1)
    result = client.put(f"/v3/sources/{source['source_id']}/ink/1", headers=A, json=payload)
    assert result.status_code == 422


def _big_strokes(target):
    points = []
    value = 0.1234567890123456
    for i in range(2048):
        points.extend([round(value, 16), round(1 - value, 16)])
        value = (value + 0.0001) % 0.9
    strokes = []
    index = 0
    size = 0
    while size <= target and len(strokes) < 200:
        item = stroke(f"big-{index}", points=points)
        strokes.append(item)
        size = len(json.dumps(strokes, separators=(",", ":")).encode())
        index += 1
    return strokes, size


def test_page_and_source_byte_limits(client):
    source, _ = pdf_source(client, 10)
    sid = source["source_id"]
    page_strokes, size = _big_strokes(256 * 1024)
    assert size > 256 * 1024 and len(page_strokes) <= 200
    too_big = put(client, sid, 1, 0, "big-page", page_strokes)
    assert too_big.status_code == 413 and too_big.json() == {"detail": "ink_too_large"}
    assert client.get(f"/v3/sources/{sid}/ink/1", headers=A).json()["strokes"] == []

    page_strokes, _ = _big_strokes(200 * 1024)
    assert len(json.dumps(page_strokes, separators=(",", ":")).encode()) <= 256 * 1024
    rev = 0
    for page in range(1, 11):
        response = put(client, sid, page, rev, f"page-{page}", page_strokes)
        if response.status_code == 413:
            assert response.json() == {"detail": "ink_too_large"}
            assert page >= 9
            break
        assert response.status_code == 200
        rev = response.json()["reader_rev"]
    else:
        pytest.fail("total source ink limit was not enforced")
    assert client.get(f"/v3/sources/{sid}/ink/1", headers=A).json()["strokes"] == page_strokes
    assert client.get(f"/v3/sources/{sid}/ink/{page}", headers=A).json()["strokes"] == []
    assert client.get(f"/v3/sources/{sid}", headers=A).json()["reader_rev"] == rev


def test_storage_quota_and_delta_after_ink_writes(client, monkeypatch):
    source, _ = pdf_source(client, 2)
    sid = source["source_id"]
    monkeypatch.setitem(entitlements.LIMITS, "free", (10, 100 * 1024**2))
    with closing(db.connect()) as conn:
        initial = conn.execute("SELECT storage_bytes FROM users WHERE id='A'").fetchone()[0]
        assert initial == usage.recount(conn, "A")
    assert put(client, sid, 1, 0, "q", [stroke()]).status_code == 200
    with closing(db.connect()) as conn:
        before = conn.execute("SELECT storage_bytes FROM users WHERE id='A'").fetchone()[0]
        assert before > initial
    assert put(client, sid, 1, 1, "q2", []).status_code == 200
    with closing(db.connect()) as conn:
        after = conn.execute("SELECT storage_bytes FROM users WHERE id='A'").fetchone()[0]
        assert initial <= after < before
    monkeypatch.setitem(entitlements.LIMITS, "free", (10, after + 100))
    oversized = put(client, sid, 1, 2, "q3", _big_strokes(2 * 1024)[0])
    assert oversized.status_code == 429 and oversized.json() == {"detail": "storage_quota"}
    assert client.get(f"/v3/sources/{sid}/ink/1", headers=A).json()["reader_rev"] == 2


def test_resume_and_ink_share_revision_and_preserve_state(client):
    source, _ = pdf_source(client, 2)
    sid = source["source_id"]
    units = client.get(f"/v3/sources/{sid}/units", headers=A).json()["items"]
    resume = dict(base_rev=0, node_id=units[0]["node_id"], locator=units[0]["locator"])
    assert client.patch(f"/v3/sources/{sid}/resume", headers=A, json=resume).status_code == 200
    assert put(client, sid, 1, 0, "stale", [stroke()]).status_code == 409
    assert put(client, sid, 1, 1, "fresh", [stroke()]).status_code == 200
    detail = client.get(f"/v3/sources/{sid}", headers=A).json()
    assert detail["reader_rev"] == 2 and detail["resume"]["node_id"] == units[0]["node_id"]
    assert client.get(f"/v3/sources/{sid}/ink/1", headers=A).json()["reader_rev"] == 2
    assert client.patch(f"/v3/sources/{sid}/resume", headers=A,
                        json=dict(resume, base_rev=2)).status_code == 200
    assert client.get(f"/v3/sources/{sid}/ink/1", headers=A).json()["strokes"] == [stroke()]
