"""Read-only paper matrix: gating, frontmatter, citations and snapshot isolation."""

import json
import time
from contextlib import closing

import pytest
from fastapi.testclient import TestClient

from conftest import A
from deploy import verify_pg_sql
from lumina import adapters, db, learning_profile, paper_matrix
from lumina.app import create_app
from lumina.tokens import sign_hs256

URL = "/v3/documents/paper-matrix"
STAMP = "2026-01-10T09:00:00.000000Z"
CELL_KEYS = ("question", "method", "finding", "limitation", "source")


def seed_user(uid="A", enabled=True, settings=None, **columns):
    profile = {"learning_stage": "undergrad" if enabled else "general", "paper_suite_enabled": enabled}
    data = {"learning_profile": profile, **(settings or {})}
    with closing(db.connect()) as conn:
        db.ensure_user(conn, uid)
        fields = {"settings_json": json.dumps(data, ensure_ascii=False), **columns}
        sql = "UPDATE users SET " + ",".join(f"{key}=?" for key in fields) + " WHERE id=?"
        conn.execute(sql, (*fields.values(), uid))


def add_doc(uid, did, title, markdown="", kind="note", parent=None, name_key=None, rev=1, updated_at=STAMP):
    with closing(db.connect()) as conn:
        conn.execute(
            "INSERT INTO documents(id,user_id,parent_id,kind,title,name_key,markdown,rev,updated_at)"
            " VALUES (?,?,?,?,?,?,?,?,?)",
            (did, uid, parent, kind, title, title if name_key is None else name_key, markdown, rev, updated_at))


def add_source(uid, sid, kind="pdf", title="资料", owner="__self__", atoms=None):
    owner_id = uid if owner == "__self__" else owner
    with closing(db.connect()) as conn:
        conn.execute("INSERT INTO sources(id,kind,title,origin,atoms_json,owner_id) VALUES (?,?,?,'provided',?,?)",
                     (sid, kind, title, json.dumps(atoms or [], ensure_ascii=False), owner_id))


def add_node(uid, nid, sid, ordinal=0):
    with closing(db.connect()) as conn:
        conn.execute(
            "INSERT INTO nodes(id,user_id,source_id,ordinal,concept_key,body,next_review_at)"
            " VALUES (?,?,?,?,'k','body',?)", (nid, uid, sid, ordinal, STAMP))


def add_annotation(uid, aid, nid, anchor, quote="quote-secret", comment="comment-secret"):
    with closing(db.connect()) as conn:
        conn.execute(
            "INSERT INTO annotations(id,user_id,node_id,anchor_json,quote,comment_text,client_id,created_at)"
            " VALUES (?,?,?,?,?,?,?,?)",
            (aid, uid, nid, json.dumps(anchor), quote, comment, "client-" + aid, STAMP))


def fm(cells, read_pass="1"):
    lines = ["---"]
    if read_pass is not None:
        lines.append(f"read_pass: {read_pass}")
    lines.extend(f"{key}: {value}" for key, value in cells.items())
    lines.append("---")
    return "\n".join(lines) + "\n"


def get(client, query="", headers=A):
    path = URL + (f"?{query}" if query else "")
    return client.get(path, headers=headers)


def one_doc(client, query=""):
    res = get(client, query)
    assert res.status_code == 200, res.text
    return res.json()["docs"][0]


def test_closed_403_before_directory_probe_and_corrupt_profiles(client):
    assert get(client, headers=A).status_code == 403
    assert get(client, headers=A).json() == {"detail": "paper_suite_disabled"}
    seed_user("A", enabled=False)
    seed_user("B", enabled=True)
    add_doc("A", "folder_a", "夹", kind="folder")
    add_doc("B", "folder_b", "他夹", kind="folder")
    add_doc("B", "note_b", "他笔记", parent="folder_b")
    assert get(client, headers=A, query="parent_id=folder_a").json() == {"detail": "paper_suite_disabled"}
    assert get(client, headers=A, query="parent_id=folder_b").json() == {"detail": "paper_suite_disabled"}
    assert get(client, headers=A, query="parent_id=missing").status_code == 403
    corrupt = [
        "broken", "null", "[]",
        json.dumps({"learning_profile": {"learning_stage": "undergrad", "paper_suite_enabled": "true"}}),
        json.dumps({"learning_profile": {"learning_stage": "general", "paper_suite_enabled": True}}),
        json.dumps({"learning_profile": {"learning_stage": "undergrad", "paper_suite_enabled": True, "x": 1}}),
    ]
    for raw in corrupt:
        with closing(db.connect()) as conn:
            conn.execute("UPDATE users SET settings_json=? WHERE id='A'", (raw,))
        res = get(client, headers=A)
        assert res.status_code == 403, raw
        assert res.json() == {"detail": "paper_suite_disabled"}


def test_folder_404_hides_existence_and_filters_direct_notes(client):
    seed_user("A")
    seed_user("B")
    add_doc("A", "folder_a", "A夹", kind="folder")
    add_doc("A", "sub_a", "A子夹", kind="folder", parent="folder_a")
    add_doc("A", "root_note", "根笔记", markdown="root")
    add_doc("A", "child_note", "子笔记", parent="folder_a", markdown="child")
    add_doc("A", "nested_note", "孙笔记", parent="sub_a", markdown="nested")
    add_doc("B", "folder_b", "B夹", kind="folder")
    for bad in ("missing", "root_note", "folder_b"):
        res = get(client, query=f"parent_id={bad}")
        assert res.status_code == 404 and res.json() == {"detail": "document_not_found"}
    assert [doc["id"] for doc in get(client, query="parent_id=sub_a").json()["docs"]] == ["nested_note"]
    folder = get(client, query="parent_id=folder_a").json()
    assert folder["parent_id"] == "folder_a"
    assert [doc["id"] for doc in folder["docs"]] == ["child_note"]
    root = get(client).json()
    assert root["parent_id"] is None and [doc["id"] for doc in root["docs"]] == ["root_note"]
    empty = get(client, query="parent_id=").json()
    assert empty["parent_id"] is None and [doc["id"] for doc in empty["docs"]] == ["root_note"]


def test_root_and_folder_order_title_clip_and_response_shape(client):
    seed_user("A")
    add_doc("A", "folder", "夹", kind="folder")
    add_doc("A", "n_b", "B", markdown="b", name_key="b", rev=4, updated_at="2025-01-02T03:04:05.000000Z")
    add_doc("A", "n_a2", "A2", markdown="a2", name_key="a2")
    add_doc("A", "n_a1", "A1", markdown="a1", name_key="a1")
    long_title = "长" * 250
    add_doc("A", "n_long", long_title, markdown="z", name_key="z")
    add_doc("A", "f_b", "FB", parent="folder", name_key="b", markdown="fb")
    add_doc("A", "f_a", "FA", parent="folder", name_key="a", markdown="fa")
    res = get(client)
    assert res.headers["content-type"].startswith("application/json")
    body = res.json()
    assert set(body) == {"parent_id", "limit", "scanned_count", "over_limit", "docs"}
    assert (body["parent_id"], body["limit"], body["scanned_count"], body["over_limit"]) == (None, 30, 4, False)
    assert [doc["id"] for doc in body["docs"]] == ["n_a1", "n_a2", "n_b", "n_long"]
    assert body["docs"][2]["rev"] == 4 and body["docs"][2]["updated_at"] == "2025-01-02T03:04:05.000000Z"
    assert body["docs"][3]["title"] == "长" * 200
    for doc in body["docs"]:
        assert set(doc) == {"id", "title", "rev", "updated_at", "parse_status", "parse_reason", "read_pass", "cells"}
        assert tuple(doc["cells"]) == CELL_KEYS
        for cell in doc["cells"].values():
            assert set(cell) == {"text", "citations", "has_verified_evidence"}
    folder = get(client, query="parent_id=folder").json()
    assert [doc["id"] for doc in folder["docs"]] == ["f_a", "f_b"]


def test_over_limit_for_root_and_folder_exposes_exact_31st(client):
    seed_user("A")
    for i in range(30):
        add_doc("A", f"r{i:02d}", f"R{i:02d}", name_key=f"{i:02d}")
    body = get(client).json()
    assert body["over_limit"] is False and body["scanned_count"] == 30 and len(body["docs"]) == 30
    add_doc("A", "r30", "R30", name_key="30")
    body = get(client).json()
    assert body["over_limit"] is True and body["limit"] == 30 and body["scanned_count"] == 30
    assert len(body["docs"]) == 30 and "r30" not in {doc["id"] for doc in body["docs"]}
    add_doc("A", "folder", "夹", kind="folder")
    for i in range(31):
        add_doc("A", f"f{i:02d}", f"F{i:02d}", parent="folder", name_key=f"{i:02d}")
    folder = get(client, query="parent_id=folder").json()
    assert folder["over_limit"] is True and folder["scanned_count"] == 30 and len(folder["docs"]) == 30


def test_frontmatter_valid_bom_crlf_ignored_keys_and_empty(client):
    seed_user("A")
    full = fm({"question": "研究问题", "method": "方法", "finding": "结论", "limitation": "局限",
               "source": "来源"}, read_pass="2")
    add_doc("A", "full", "满", markdown=full + "正文里的 question: 不应解析\n")
    bom = "﻿---\r\nread_pass: 0\r\nquestion: 带BOM\r\n---\r\nbody"
    add_doc("A", "bom", "BOM", markdown=bom)
    spaced = "---   \nquestion: 空格\n---  \nbody"
    add_doc("A", "spaced", "空格", markdown=spaced)
    empty = "---\n---\nbody"
    add_doc("A", "empty", "空", markdown=empty)
    ignored = ("---\ntags:\n  - a\n  - b\nother: |\n  multi\nanchor: &x 1\nafter: *x\n"
               "question: 保留\n---\n")
    add_doc("A", "ignored", "忽略", markdown=ignored)
    boundary = "---\nquestion: " + "é" * 256 + "\n---\n"
    add_doc("A", "boundary", "边界", markdown=boundary)
    docs = {doc["id"]: doc for doc in get(client).json()["docs"]}
    assert docs["full"]["parse_status"] == "ok" and docs["full"]["parse_reason"] is None
    assert docs["full"]["read_pass"] == "2"
    assert {key: docs["full"]["cells"][key]["text"] for key in CELL_KEYS} == {
        "question": "研究问题", "method": "方法", "finding": "结论", "limitation": "局限", "source": "来源"}
    assert docs["bom"]["parse_status"] == "ok" and docs["bom"]["read_pass"] == "0"
    assert docs["bom"]["cells"]["question"]["text"] == "带BOM"
    assert docs["spaced"]["cells"]["question"]["text"] == "空格"
    assert docs["empty"]["parse_status"] == "ok" and docs["empty"]["read_pass"] is None
    assert all(cell["text"] is None for cell in docs["empty"]["cells"].values())
    assert docs["ignored"]["parse_status"] == "ok"
    assert docs["ignored"]["cells"]["question"]["text"] == "保留"
    assert docs["ignored"]["cells"]["method"]["text"] is None
    assert docs["boundary"]["parse_status"] == "ok"
    assert docs["boundary"]["cells"]["question"]["text"] == "é" * 256


@pytest.mark.parametrize("markdown", [
    "plain markdown", "", "\n---\nquestion: x\n---\n", "----\nquestion: x\n----\n",
    "--- text\nquestion: x\n---\n", "﻿plain",
])
def test_no_frontmatter_shapes(client, markdown):
    seed_user("A")
    add_doc("A", "n", "无", markdown=markdown)
    doc = one_doc(client)
    assert doc["parse_status"] == "no_frontmatter" and doc["parse_reason"] is None
    assert doc["read_pass"] is None
    for cell in doc["cells"].values():
        assert cell == {"text": None, "citations": [], "has_verified_evidence": False}


@pytest.mark.parametrize("markdown,reason", [
    ("---\nquestion: hi\n", "unclosed_frontmatter"),
    ("---\n" + "".join(f"other{i}: " + "x" * 500 + "\n" for i in range(10)) + "---\n", "frontmatter_too_long"),
    ("---\nquestion: " + "字" * 1400 + "\n---\n", "frontmatter_too_long"),
    ("---\nquestion: a\nquestion: b\n---\n", "duplicate_key"),
    ("---\nread_pass: 1\nread_pass: 2\n---\n", "duplicate_key"),
    ("---\nquestion: a\n  continuation: b\n---\n", "nested_or_block"),
    ("---\nmethod: |\n  line\n---\n", "nested_or_block"),
    ("---\nfinding: >\n  folded\n---\n", "nested_or_block"),
    ("---\nlimitation:\n  - item\n---\n", "nested_or_block"),
    ("---\nlimitation:\n  nested: x\n---\n", "nested_or_block"),
    ("---\n  stray: x\n---\n", "nested_or_block"),
    ("---\n- item\n---\n", "nested_or_block"),
    ("---\nquestion: &anchor text\n---\n", "anchor_or_alias"),
    ("---\nquestion: *alias\n---\n", "anchor_or_alias"),
    ("---\nquestion: {a: b}\n---\n", "flow_collection"),
    ("---\nmethod: [a, b]\n---\n", "flow_collection"),
    ("---\nquestion: !tag text\n---\n", "tag"),
    ("---\nquestion: bad\x07value\n---\n", "control_char"),
    ("---\nquestion: bad\tvalue\n---\n", "control_char"),
    ("---\nquestion: bad\x7fvalue\n---\n", "control_char"),
    ("---\nquestion: " + "a" * 513 + "\n---\n", "field_too_long"),
    ("---\nquestion: " + "é" * 257 + "\n---\n", "field_too_long"),
    ("---\nread_pass: 4\n---\n", "invalid_read_pass"),
    ("---\nread_pass: 01\n---\n", "invalid_read_pass"),
    ("---\nread_pass: one\n---\n", "invalid_read_pass"),
    ("---\nread_pass:\n---\n", "invalid_read_pass"),
    ("---\nread_pass: \"1\"\n---\n", "invalid_read_pass"),
    ("---\nquestion: hi\n---\nextra", "ok"),
])
def test_invalid_frontmatter_reports_reason_and_blanks_cells(client, markdown, reason):
    seed_user("A")
    add_doc("A", "n", "坏", markdown=markdown)
    doc = one_doc(client)
    if reason == "ok":
        assert doc["parse_status"] == "ok" and doc["parse_reason"] is None
        assert doc["cells"]["question"]["text"] == "hi"
        return
    assert doc["parse_status"] == "invalid_frontmatter" and doc["parse_reason"] == reason
    assert doc["read_pass"] is None
    for cell in doc["cells"].values():
        assert cell == {"text": None, "citations": [], "has_verified_evidence": False}


def test_citations_verify_same_tenant_and_never_leak_foreign_metadata(client):
    seed_user("A")
    seed_user("B")
    long_title = "长" * 250
    add_source("A", "s_pdf", "pdf", long_title, atoms=[{"body": "ATOM_SECRET"}])
    add_node("A", "n_pdf", "s_pdf")
    add_annotation("A", "ann_pdf", "n_pdf", {"type": "pdf", "page": 4})
    add_source("A", "s_art", "article", "共享文章", owner=None)
    add_node("A", "n_art", "s_art")
    add_annotation("A", "ann_art", "n_art", {"type": "article", "block_id": "7-abc"})
    add_annotation("A", "ann_art_page", "n_art", {"type": "article", "block_id": "2-x", "page": 9})
    add_source("A", "s_vid", "course", "视频")
    add_node("A", "n_vid", "s_vid")
    add_annotation("A", "ann_vid", "n_vid", {"type": "video", "start_ms": 65000})
    add_annotation("A", "ann_vid_ms", "n_vid", {"type": "video", "start_ms": 6543})

    add_source("B", "s_private", "pdf", "B绝密标题")
    add_node("B", "n_b", "s_private")
    add_annotation("B", "ann_b", "n_b", {"type": "pdf", "page": 1})
    add_node("A", "n_forged", "s_private")
    add_annotation("A", "ann_forged", "n_forged", {"type": "pdf", "page": 2})
    add_source("B", "s_pub_b", "article", "B可读来源", owner=None)
    add_node("B", "n_pub_b", "s_pub_b")
    add_annotation("B", "ann_pub_b", "n_pub_b", {"type": "article", "block_id": "1-z"})

    cells = {
        "question": "Q lumina://annotation/ann_pdf lumina://annotation/ann_pdf lumina://annotation/ann_art",
        "method": "M lumina://annotation/ann_b lumina://annotation/ann_forged lumina://annotation/ann_missing",
        "finding": "F lumina://annotation/ann_vid lumina://annotation/ann_vid_ms",
        "limitation": "L lumina://annotation/ann_pub_b",
        "source": "S lumina://annotation/ann_art_page",
    }
    add_doc("A", "n", "引用", markdown=fm(cells))
    res = get(client)
    assert res.status_code == 200
    raw = res.text
    doc = res.json()["docs"][0]
    q = doc["cells"]["question"]
    assert [c["id"] for c in q["citations"]] == ["ann_pdf", "ann_art"]
    first = q["citations"][0]
    assert set(first) == {"id", "verified", "source_id", "source_title", "source_kind", "page", "label"}
    assert first["verified"] is True and first["source_id"] == "s_pdf"
    assert first["source_title"] == "长" * 200 and first["source_kind"] == "pdf"
    assert first["page"] == 4 and first["label"] == "第 4 页"
    assert q["has_verified_evidence"] is True
    art = q["citations"][1]
    assert (art["source_kind"], art["page"], art["label"]) == ("article", None, "第 7 段")
    method = doc["cells"]["method"]
    assert method["citations"] == [
        {"id": "ann_b", "verified": False}, {"id": "ann_forged", "verified": False},
        {"id": "ann_missing", "verified": False}]
    assert method["has_verified_evidence"] is False
    finding = doc["cells"]["finding"]
    assert [(c["label"], c["source_kind"], c["page"]) for c in finding["citations"]] == [
        ("01:05", "course", None), ("00:06.543", "course", None)]
    assert finding["has_verified_evidence"] is True
    assert doc["cells"]["limitation"]["citations"] == [{"id": "ann_pub_b", "verified": False}]
    assert doc["cells"]["limitation"]["has_verified_evidence"] is False
    source = doc["cells"]["source"]["citations"][0]
    assert (source["page"], source["label"]) == (9, "第 9 页")
    for secret in ("B绝密标题", "B可读来源", "ATOM_SECRET", "quote-secret", "comment-secret"):
        assert secret not in raw


def test_citation_dedup_order_and_eight_per_cell_cap(client):
    seed_user("A")
    add_source("A", "s", "pdf", "来源")
    add_node("A", "n", "s")
    ids = [f"ann_{i:02d}" for i in range(10)]
    for i, aid in enumerate(ids):
        add_annotation("A", aid, "n", {"type": "pdf", "page": i + 1})
    text = " ".join(f"lumina://annotation/{aid}" for aid in [ids[0], ids[0], *ids[1:]])
    add_doc("A", "n", "上限", markdown=fm({"question": text}))
    cell = one_doc(client)["cells"]["question"]
    assert [c["id"] for c in cell["citations"]] == ids[:8]
    assert all(c["verified"] for c in cell["citations"]) and cell["has_verified_evidence"] is True


def test_citation_lookup_batches_over_400_bound_parameters(client):
    seed_user("A")
    add_source("A", "s", "pdf", "批量来源")
    add_node("A", "n", "s")
    ids = [f"ann_{i:03d}" for i in range(405)]
    with closing(db.connect()) as conn:
        conn.executemany(
            "INSERT INTO annotations(id,user_id,node_id,anchor_json,quote,comment_text,client_id,created_at)"
            " VALUES (?,'A','n','{\"type\":\"pdf\",\"page\":1}','','',?,?)",
            [(aid, "client-" + aid, STAMP) for aid in ids])
    slots = [ids[i:i + 8] for i in range(0, len(ids), 8)]
    for d in range(11):
        chunk = slots[d * 5:(d + 1) * 5]
        cells = {CELL_KEYS[i]: " ".join(f"lumina://annotation/{aid}" for aid in slot)
                 for i, slot in enumerate(chunk)}
        add_doc("A", f"b{d:02d}", f"B{d:02d}", markdown=fm(cells), name_key=f"{d:02d}")
    res = get(client)
    assert res.status_code == 200, res.text
    seen = []
    for doc in res.json()["docs"]:
        for cell in doc["cells"].values():
            assert cell["has_verified_evidence"] is bool(cell["citations"])
            for citation in cell["citations"]:
                assert citation["verified"] is True
                seen.append(citation["id"])
    assert sorted(seen) == ids and len(seen) == 405


def test_response_too_large_returns_413(client):
    seed_user("A")
    add_source("A", "s_big", "pdf", "巨" * 200)
    add_node("A", "n_big", "s_big")
    links = []
    for i in range(8):
        aid = f"ann_big_{i}"
        add_annotation("A", aid, "n_big", {"type": "pdf", "page": i + 1})
        links.append(f"lumina://annotation/{aid}")
    text = " ".join(links)
    cells = {key: text for key in CELL_KEYS}
    for i in range(30):
        add_doc("A", f"big_{i:02d}", f"大{i:02d}", markdown=fm(cells), name_key=f"{i:02d}")
    res = get(client)
    assert res.status_code == 413 and res.json() == {"detail": "paper_matrix_too_large"}


def snapshot():
    with closing(db.connect()) as conn:
        result = {}
        for table in ("users", "sources", "nodes", "edges", "review_logs", "documents", "annotations", "study_days"):
            rows = [dict(row) for row in conn.execute(f"SELECT * FROM {table}")]
            result[table] = sorted(rows, key=lambda row: json.dumps(row, sort_keys=True, ensure_ascii=False))
        return result


def test_single_read_only_snapshot_never_writes_or_rewrites_notes(client, monkeypatch):
    seed_user("A", quota_month="2019-12", voice_used_sec=77, ai_day="2019-12-01", ai_used=3,
              storage_bytes=11, settings_rev=2)
    add_source("A", "s", "pdf", "来源")
    add_node("A", "n", "s")
    add_annotation("A", "ann", "n", {"type": "pdf", "page": 2})
    add_doc("A", "folder", "夹", kind="folder")
    good = fm({"question": "Q lumina://annotation/ann"})
    bad = "---\nquestion: a\nquestion: b\n---\nbody"
    add_doc("A", "root_bad", "坏根", markdown=bad)
    with closing(db.connect()) as conn:
        conn.execute("INSERT INTO documents(id,user_id,parent_id,kind,title,name_key,markdown,tags_json,"
                     "links_json,rev,updated_at) VALUES ('in_folder','A','folder','note','夹笔记','夹笔记',?,?,?,6,?)",
                     (good, '["tag"]', '[{"x":1}]', STAMP))
        conn.execute("INSERT INTO study_days(user_id,local_day,tz,mode,items_json,rev)"
                     " VALUES ('A','2026-01-10','Asia/Shanghai','strict','[]',4)")
    before = snapshot()
    original = [row for row in before["documents"] if row["id"] in ("root_bad", "in_folder")]
    assert {row["markdown"] for row in original} == {bad, good}

    def forbidden(*args, **kwargs):
        raise AssertionError("write APIs must not be called")

    calls = []
    original_read = db.read_tx

    def spy(conn):
        calls.append(1)
        return original_read(conn)

    monkeypatch.setattr(db, "tx", forbidden)
    monkeypatch.setattr(db, "ensure_user", forbidden)
    monkeypatch.setattr(db, "charge_voice", forbidden)
    monkeypatch.setattr(adapters, "chat_text", forbidden)
    monkeypatch.setattr(db, "read_tx", spy)
    for query in ("", "?parent_id=folder"):
        res = client.get(URL + query, headers=A)
        assert res.status_code == 200, res.text
    assert len(calls) == 2
    assert snapshot() == before
    after = snapshot()
    assert [row for row in after["documents"] if row["id"] in ("root_bad", "in_folder")] == original
    user = after["users"][0]
    assert user["quota_month"] == "2019-12" and user["voice_used_sec"] == 77
    assert user["ai_used"] == 3 and user["storage_bytes"] == 11 and user["settings_rev"] == 2


def test_unknown_query_field_rejected(client):
    seed_user("A")
    res = client.get(URL + "?unknown=1", headers=A)
    assert res.status_code == 422 and res.json() == {"detail": "unknown_field"}
    res = client.get(URL + "?parent_id=&extra=2", headers=A)
    assert res.status_code == 422 and res.json() == {"detail": "unknown_field"}


def test_paper_matrix_jwt_gate_and_tenant_header_override(tmp_path, monkeypatch):
    monkeypatch.setenv("LUMINA_DB", str(tmp_path / "matrix-jwt.sqlite3"))
    secret = "v142-matrix-secret"
    monkeypatch.setenv("LUMINA_JWT_SECRET", secret)
    token = sign_hs256({"sub": "A", "exp": time.time() + 3600}, secret)
    auth = {"Authorization": f"Bearer {token}", "X-User-Id": "B"}
    with TestClient(create_app()) as client:
        seed_user("A")
        seed_user("B", enabled=False)
        add_doc("A", "a_note", "A笔记")
        add_doc("B", "b_folder", "B夹", kind="folder")
        assert get(client, headers=A).status_code == 401
        assert get(client, headers={"Authorization": "Bearer bad", "X-User-Id": "A"}).status_code == 401
        res = get(client, headers=auth)
        assert res.status_code == 200 and [d["id"] for d in res.json()["docs"]] == ["a_note"]
        assert get(client, query="parent_id=b_folder", headers=auth).status_code == 404
        seed_user("C", enabled=False)
        c_token = sign_hs256({"sub": "C", "exp": time.time() + 3600}, secret)
        assert get(client, headers={"Authorization": f"Bearer {c_token}"}).json() == {
            "detail": "paper_suite_disabled"}



def test_bom_counts_three_bytes_and_control_chars_precede_strip(client):
    seed_user("A")

    def doc(total, crlf=False):
        nl = "\r\n" if crlf else "\n"
        head = "\ufeff---" + nl + "question: ok" + nl
        tail = nl + "---" + nl
        fixed = len((head + tail + "pad: ").encode("utf-8"))
        markdown = head + "pad: " + "x" * (total - fixed) + tail
        assert len(markdown.encode("utf-8")) == total
        return markdown

    add_doc("A", "b4096", "B4096", markdown=doc(4096), name_key="a")
    add_doc("A", "b4097", "B4097", markdown=doc(4097), name_key="b")
    add_doc("A", "b4098", "B4098", markdown=doc(4098), name_key="c")
    add_doc("A", "crlf4096", "CRLF", markdown=doc(4096, crlf=True), name_key="d")
    add_doc("A", "nel_key", "NEL键", markdown="---\nquestion\x85: x\n---\n", name_key="e")
    add_doc("A", "nel_tail", "NEL值", markdown="---\nquestion: x\x85\n---\n", name_key="f")
    docs = {item["id"]: item for item in get(client).json()["docs"]}
    for key in ("b4096", "crlf4096"):
        assert docs[key]["parse_status"] == "ok", (key, docs[key])
        assert docs[key]["cells"]["question"]["text"] == "ok"
    for key in ("b4097", "b4098"):
        assert docs[key]["parse_status"] == "invalid_frontmatter"
        assert docs[key]["parse_reason"] == "frontmatter_too_long"
    for key in ("nel_key", "nel_tail"):
        assert docs[key]["parse_status"] == "invalid_frontmatter"
        assert docs[key]["parse_reason"] == "control_char"


def test_readonly_matrix_and_profile_routes_skip_auth_center_refresh(tmp_path, monkeypatch):
    import threading
    from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
    hits = []

    class Stub(BaseHTTPRequestHandler):
        def do_GET(self):
            hits.append((self.path, self.headers.get("Authorization")))
            body = json.dumps({"user": {"user_id": "A", "plan": "free", "ai_unlimited": False}}).encode()
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def log_message(self, *args):
            pass

    center = ThreadingHTTPServer(("127.0.0.1", 0), Stub)
    thread = threading.Thread(target=center.serve_forever, daemon=True)
    thread.start()
    try:
        monkeypatch.setenv("LUMINA_DB", str(tmp_path / "center-readonly.sqlite3"))
        secret = "v142-center-secret"
        monkeypatch.setenv("LUMINA_JWT_SECRET", secret)
        for name in ("ATTENTION_AUTH_DB", "ATTENTION_AUTH_SECRET", "ATTENTION_AGENT_UPSTREAM_URL",
                     "ATTENTION_AGENT_UPSTREAM_TOKEN", "LUMINA_AUTH_USER_ID", "LUMINA_AI_UNLIMITED"):
            monkeypatch.delenv(name, raising=False)
        monkeypatch.setenv("ATTENTION_AUTH_CENTER_URL", f"http://127.0.0.1:{center.server_address[1]}")
        monkeypatch.setenv("ATTENTION_AUTH_CENTER_TOKEN", "center-jwt")
        token = sign_hs256({"sub": "A", "exp": time.time() + 3600}, secret)
        with TestClient(create_app()) as client:
            seed_user("A")
            add_doc("A", "note", "只读")
            assert get(client, headers=A).status_code == 401
            assert get(client, headers={"Authorization": "Bearer bad", "X-User-Id": "A"}).status_code == 401
            headers = {"Authorization": f"Bearer {token}", "X-User-Id": "B"}
            res = get(client, headers=headers)
            assert res.status_code == 200 and [d["id"] for d in res.json()["docs"]] == ["note"]
            profile = client.get("/v3/settings/learning-profile", headers=headers)
            assert profile.status_code == 200 and profile.json()["paper_suite_enabled"] is True
            assert hits == [], f"read-only routes must not contact center: {hits}"
            me = client.get("/me", headers=headers)
            assert me.status_code == 200 and any(path == "/auth/me" for path, _ in hits)
    finally:
        center.shutdown()
        center.server_close()

def test_sqlite_postgres_sql_compatibility():
    verify_pg_sql.verify((verify_pg_sql.HERE / "postgres_init.sql").read_text())
    queries = [paper_matrix.PROFILE_SQL, paper_matrix.FOLDER_SQL, paper_matrix.NOTES_ROOT_SQL,
               paper_matrix.NOTES_FOLDER_SQL, paper_matrix.CITATIONS_SQL.format(",?,?")]
    queries.append("SELECT settings_json FROM users WHERE id=?")
    for sql in queries:
        translated = db.pg_sql(sql)
        assert "?" not in translated and "%s" in translated
    assert paper_matrix.parse_frontmatter("---\nquestion: ok\n---\n")["fields"]["question"] == "ok"
    assert learning_profile.of_user({"settings_json": "{}"}) == {
        "learning_stage": "general", "paper_suite_enabled": False}
