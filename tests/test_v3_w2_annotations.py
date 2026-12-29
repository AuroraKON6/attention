"""Exact native anchors, idempotent private images and annotated search."""

from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
import io

from PIL import Image
import pytest

from conftest import A, B
from lumina import article, db, usage
from scripts.verify_v3_w2 import BILI, RECT, VTT, image_parts, pdf_fixture, pdf_parts, picture

PATH = "/v3/annotations"


@pytest.fixture(autouse=True)
def private(tmp_path, monkeypatch):
    path = tmp_path / "objects"
    monkeypatch.setenv("LUMINA_LIBRARY_DIR", str(path))
    return path


@pytest.fixture
def selection(client):
    binary, pages = pdf_fixture(3)
    pages[0]["text"] = " \r\n🚀 **[wave](https://example.org)**\rline"
    source = client.post("/v3/sources", headers=A, **pdf_parts(binary, pages)).raise_for_status().json()
    sid = source["source_id"]
    units = client.get(f"/v3/sources/{sid}/units", headers=A).json()["items"]
    assert units[0]["body"] == " \n🚀 **[wave](https://example.org)**\nline"
    anchor = dict(v=1, type="pdf", snapshot_hash=source["snapshot_hash"], page=1, rects=RECT,
                  **{"from": 2, "to": 4})
    return dict(client_id="stable", source_id=sid, node_id=units[0]["node_id"], quote="🚀", anchor=anchor,
                comment="annotationtopic")


def test_exact_excerpt_link_markdown_search_and_replay(client, selection):
    created = client.post(PATH, headers=A, json=selection)
    assert created.status_code == 201
    item = created.json()
    assert set(item) == {"id", "source_id", "node_id", "anchor", "quote", "comment", "markdown"}
    aid, sid, nid = item["id"], item["source_id"], item["node_id"]
    assert f"[出处 · 第 1 页](lumina://annotation/{aid})" in item["markdown"] and "> 🚀" in item["markdown"]
    assert client.get(PATH + "/" + aid, headers=A).json() == item
    repeat = client.post(PATH, headers=A, json=selection)
    assert repeat.status_code == 200 and repeat.json() == item
    for k in ("comment", "node_id", "quote", "source_id"):
        assert client.post(PATH, headers=A, json=dict(selection, **{k: "changed"})).status_code == 409
    assert client.post(PATH, headers=B, json=selection).status_code == 404
    assert client.post(PATH, headers=A, json=dict(selection, user_id="B")).status_code == 422
    assert client.get(f"{PATH}/{aid}/image", headers=A).status_code == 404
    for suffix in ("/" + aid, f"/{aid}/image", f"?source_id={sid}", f"?source_id={sid}&node_id={nid}"):
        assert client.get(PATH + suffix, headers=B).status_code == 404
    assert client.get(PATH, params=dict(source_id=sid, node_id="missing"), headers=A).status_code == 404
    assert client.get("/nodes/" + nid, headers=A).json()["annotations"] == []
    for scope in ("all", "annotation"):
        path = "/v3/search?q=annotationtopic&scope=" + scope
        hit, = client.get(path, headers=A).json()["hits"]
        assert hit["channel"] == "annotation"
        assert hit["target"] == dict(annotation_id=aid, source_id=sid, node_id=nid)
        assert client.get(path, headers=B).json()["hits"] == []
    assert client.get("/search?q=annotationtopic", headers=A).json()["hits"] == []
    quote = "**[wave](https://example.org)**"
    loc = dict(selection["anchor"], **{"from": 5, "to": 5 + len(quote)})
    data = dict(selection, quote=quote, anchor=loc, client_id="escape", comment="[[Injected]]\n![img](x) <tag>")
    other = client.post(PATH, headers=A, json=data).raise_for_status().json()
    assert r"\*\*\[wave\]" in other["markdown"]
    assert all(bad not in other["markdown"] for bad in ("![img]", "[[Injected]]", "<tag>", "https://"))
    path = PATH + f"?source_id={sid}&node_id={nid}&limit=1"
    first = client.get(path, headers=A).json()
    second = client.get(path + "&cursor=" + first["next_cursor"], headers=A).json()
    assert first["items"] + second["items"] == sorted([item, other], key=lambda a: a["id"])
    with closing(db.connect()) as conn:
        conn.execute("UPDATE sources SET snapshot_hash='different' WHERE id=?", (sid,))
    stale = client.get(PATH + "/" + aid, headers=A)
    assert stale.status_code == 409 and stale.json()["detail"] == "stale_anchor"


@pytest.mark.parametrize("change", [{"from": 3}, {"to": 3}, {"from": 0}, {"from": -1}, {"to": 100},
    {"from": False}, {"to": 4.0}, {"page": 2}, {"page": True}, {"v": 2}, {"type": "article"},
    {"unexpected": 1}, {"rects": []}, {"rects": [[0, 0, 0, 1]]}, {"rects": [[0, 0, .8, 1.2]]},
    {"rects": [[.2, .2, .3]]}, {"rects": [[0, -.1, .3, .4]]}, {"rects": [[.8, .1, .3, .2]]},
    {"rects": [[.1, .8, .2, .3]]}, {"rects": [[False, 0, 1, 1]]}, {"rects": "rects"}])
def test_reject_wrong_or_split_utf16_and_rectangles(client, selection, change):
    selection["anchor"].update(change)
    assert client.post(PATH, headers=A, json=selection).status_code == 422


def test_stale_vs_unknown_anchor(client, selection):
    selection["anchor"]["snapshot_hash"] = "0" * 64
    stale = client.post(PATH, headers=A, json=selection)
    assert stale.status_code == 409 and stale.json() == {"detail": "stale_anchor"}
    assert client.post(PATH, headers=B, json=selection).status_code == 404
    assert client.post(PATH, headers=A, json=dict(selection, source_id="different")).status_code == 404


@pytest.fixture
def box(selection):
    for key in ("from", "to"):
        del selection["anchor"][key]
    selection["quote"] = ""
    return selection


@pytest.mark.parametrize("fmt", ["PNG", "JPEG", "WEBP"])
def test_box_requires_image_reencode_and_concurrent_retries(client, private, box, fmt):
    mime = "image/" + fmt.lower()
    original = picture(fmt)
    assert b"private-camera-info" in original
    assert client.post(PATH, headers=A, json=box).status_code == 422

    def submit(image):
        return client.post(PATH, headers=A, **image_parts(box, image, mime))

    with ThreadPoolExecutor(4) as pool:
        results = list(pool.map(submit, [original] * 4))
    assert sorted(r.status_code for r in results) == [200, 200, 200, 201]
    item = results[0].json()
    assert all(r.json() == item for r in results)
    assert "_upload" not in str(item) and "image_key" not in str(item)
    assert f"![截帧](lumina://annotation/{item['id']}/image)" in item["markdown"]
    assert submit(picture(fmt, "green")).status_code == 409
    response = client.get(item["image_url"], headers=A)
    assert response.headers["cache-control"] == "private, no-store"
    assert response.headers["content-type"] == mime and b"private-camera-info" not in response.content
    assert client.get(item["image_url"], headers=B).status_code == 404
    with Image.open(io.BytesIO(response.content)) as image:
        assert image.format == fmt and not image.getexif() and image.size == (80, 40)
    with closing(db.connect()) as conn:
        row, = conn.execute("SELECT * FROM annotations").fetchall()
        assert row["image_bytes"] == len(response.content)
        assert list(private.rglob("*." + fmt.lower())) == [private / row["image_key"]]
        assert usage.recount(conn, "A") == conn.execute("SELECT storage_bytes FROM users WHERE id='A'").fetchone()[0]


@pytest.mark.parametrize("mime,data,code", [
    ("image/svg+xml", b"<svg/>", 415), ("image/png", b"<svg/>", 415),
    ("image/jpeg", picture("PNG"), 415), ("image/webp", picture("PNG"), 415),
    ("image/png", picture("JPEG"), 415), ("image/png", b"bad", 415)])
def test_mime_verification(client, box, private, mime, data, code):
    assert client.post(PATH, headers=A, **image_parts(box, data, mime)).status_code == code
    assert not list(private.rglob("*.png"))


def test_byte_and_pixel_cap_and_rollback(client, private, box, monkeypatch):
    for data in (b"A" * (3 * 1024**2 + 1), picture(size=(4001, 2000))):
        assert client.post(PATH, headers=A, **image_parts(box, data)).status_code == 413

    def fail(*args):
        raise RuntimeError("rollback after put")

    monkeypatch.setattr(usage, "adjust", fail)
    with pytest.raises(RuntimeError, match="rollback"):
        client.post(PATH, headers=A, **image_parts(box, picture()))
    assert not list(private.rglob("*.png"))
    assert not client.get(PATH, headers=A, params={"source_id": box["source_id"]}).json()["items"]


def test_article_identical_paragraphs_are_distinct_and_quote_exact(client, monkeypatch):
    async def fetch(url):
        return url, ("<html><article><h1>Optics</h1><p>🚀 Lens optics and principles of refraction.</p>"
                     "<p>In particular, angles determine the final outcome.</p>"
                     "<p>🚀 Lens optics and principles of refraction.</p></article></html>").encode()

    monkeypatch.setattr(article, "fetch", fetch)
    src = client.post("/v3/sources", headers=A, json=dict(kind="article", url="https://news.example")).json()
    sid = src["source_id"]
    units = client.get(f"/v3/sources/{sid}/units", headers=A).json()["items"]
    a, b = [r for r in units if "🚀" in r["body"]]
    assert a["locator"] != b["locator"]
    loc = dict(a["locator"], v=1, snapshot_hash=src["snapshot_hash"], **{"from": 3, "to": 7})
    data = dict(client_id="art", source_id=sid, node_id=a["node_id"], anchor=loc, quote="Lens")
    for override in ({"node_id": b["node_id"]}, {"quote": "lens"}, {"quote": ""}):
        assert client.post(PATH, headers=A, json=dict(data, **override)).status_code == 422
    response = client.post(PATH, headers=A, json=data)
    assert response.status_code == 201 and "第 2 段" in response.json()["markdown"]
    assert client.patch(f"/v3/sources/{sid}/resume", headers=A,
                        json=dict(base_rev=0, node_id=a["node_id"], locator=a["locator"])).status_code == 200


def test_cue_bounds_wrong_node_and_gap(client):
    src = client.post("/v3/sources", headers=A, json=dict(kind="video", url=BILI,
                      text=VTT + "\n\n00:10.010 --> 00:15.000\nNext")).json()
    sid = src["source_id"]
    path = "/v3/sources/" + sid
    cues = client.get(path + "/timeline", headers=A).json()["items"]
    info = client.get(path, headers=A).json()
    first, other = cues[0]["node_id"], cues[2]["node_id"]
    loc = dict(type="video", v=1, snapshot_hash=src["snapshot_hash"], start_ms=1241, end_ms=3905,
               cue_index=1, clock="cue")
    data = dict(client_id="clip", source_id=sid, node_id=first, quote="Refraction", anchor=loc)
    for change in (dict(cue_index=0), dict(start_ms=1240), dict(end_ms=3906), dict(end_ms=1241),
                   dict(end_ms=-1), dict(clock="auto"), dict(start_ms=1.241), dict(cue_index=True)):
        assert client.post(PATH, headers=A, json=dict(data, anchor=dict(loc, **change))).status_code == 422
    for change in (dict(quote="Different"), dict(node_id=other)):
        assert client.post(PATH, headers=A, json=dict(data, **change)).status_code == 422
    assert "00:01.241" in client.post(PATH, headers=A, json=data).json()["markdown"]
    manual = dict(type="video", v=1, snapshot_hash=info["video_hash"], start_ms=9999, clock="manual")
    gap = dict(data, client_id="gap", quote="", anchor=manual)
    assert client.post(PATH, headers=A, json=dict(gap, node_id=other)).status_code == 422
    assert client.post(PATH, headers=A, json=gap).status_code == 201
    resume = dict(base_rev=0, node_id=first, locator={"type": "video", "start_ms": 9999})
    assert client.patch(path + "/resume", headers=A, json=resume).status_code == 200
    assert client.patch(path + "/resume", headers=A, json=dict(resume, node_id=other)).status_code == 422


def test_link_zero_time_survives_public_upgrade(client):
    link = client.post("/v3/sources", headers=A, json=dict(kind="video", url=BILI)).json()
    sid = link["source_id"]
    path = f"/v3/sources/{sid}/units"
    unit, = client.get(path, headers=A).json()["items"]
    assert unit["ordinal"] == -1
    loc = dict(type="video", v=1, snapshot_hash=link["snapshot_hash"], start_ms=0, clock="player")
    data = dict(client_id="link", source_id=sid, node_id=unit["node_id"], quote="", anchor=loc)
    mark = client.post(PATH, headers=A, json=data).json()
    assert mark["markdown"] == f"[出处 · 00:00](lumina://annotation/{mark['id']})"
    upgraded = client.post("/sources", headers=A, json=dict(kind="course", url=BILI, text=VTT)).json()
    assert upgraded["source_id"] == sid
    assert client.get(PATH + "/" + mark["id"], headers=A).json() == mark
    assert client.get(path + "?around=" + unit["node_id"], headers=A).json()["items"][0]["ordinal"] == -1
