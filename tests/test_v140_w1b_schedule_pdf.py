"""Wave 1B V14-23 FSRS burden governance and V14-24 scanned image-page PDFs."""

from contextlib import closing
from datetime import timedelta
import hashlib

from conftest import A, import_course
from lumina import db, entitlements, evidence, reviews
from scripts.verify_v3_w2 import pdf_fixture, pdf_parts


def _due(client, limit=100, headers=A):
    res = client.get("/reviews/due", headers=headers, params={"limit": limit})
    assert res.status_code == 200, res.text
    return res.json()


def _rate(client, node_id, **body):
    return client.post(f"/reviews/{node_id}/rate", headers=A, json=body)


def _settings(client, **body):
    return client.patch("/v3/study/settings", headers=A, json=body)


def _logs(node_id):
    with closing(db.connect()) as conn:
        return conn.execute("SELECT id,evidence_json FROM review_logs WHERE user_id='A' AND node_id=?"
                            " ORDER BY reviewed_at,id", (node_id,)).fetchall()


def test_settings_whitelist_defaults_bounds_and_zero_value(client):
    assert entitlements.Settings().daily_new_limit == 20
    assert entitlements.Settings().review_seconds_estimate == 45
    for bad in ({"base_rev": 0, "daily_new_limit": 501}, {"base_rev": 0, "daily_new_limit": -1},
                {"base_rev": 0, "daily_new_limit": True}, {"base_rev": 0, "daily_new_limit": 20.0},
                {"base_rev": 0, "review_seconds_estimate": 9}, {"base_rev": 0, "review_seconds_estimate": 301},
                {"base_rev": 0, "weights": [0.2]}):
        assert _settings(client, **bad).status_code == 422, bad
    ok = _settings(client, base_rev=0, daily_new_limit=0, review_seconds_estimate=10)
    assert ok.status_code == 200, ok.text
    assert ok.json()["settings"]["daily_new_limit"] == 0
    assert ok.json()["settings"]["review_seconds_estimate"] == 10
    current = client.get("/v3/study/settings", headers=A).json()
    assert current["settings"]["daily_new_limit"] == 0 and current["rev"] == 1
    assert _settings(client, base_rev=0, daily_new_limit=1).status_code == 409


def test_due_puts_old_cards_first_caps_new_cards_and_never_reschedules(client, clock):
    imported = import_course(client).raise_for_status().json()
    first, second, third = [node["node_id"] for node in imported["nodes"]]
    started = _rate(client, first, rating=3, attempt_id="att_sched0001", expected_rev=0)
    assert started.status_code == 200
    old_state = started.json()["node"]
    clock.advance(days=30)
    before_due = {nid: client.get(f"/nodes/{nid}", headers=A).json() for nid in (first, second, third)}

    zero = _settings(client, base_rev=0, daily_new_limit=0, review_seconds_estimate=10)
    assert zero.status_code == 200
    page = _due(client, limit=100)
    assert [item["node_id"] for item in page["items"]] == [first]
    assert page["total"] == 3 and page["overdue_total"] == 1
    assert page["daily_new_remaining"] == 0 and page["estimated_minutes"] == 1
    assert page["items"][0]["node_id"] == first
    after_due = {nid: client.get(f"/nodes/{nid}", headers=A).json() for nid in (first, second, third)}
    assert after_due == before_due  # reading the queue never silently reschedules a card

    one = _settings(client, base_rev=1, daily_new_limit=1)
    assert one.status_code == 200
    page = _due(client, limit=100)
    assert len(page["items"]) == 2 and page["items"][0]["node_id"] == first
    assert page["items"][1]["node_id"] in {second, third}
    assert page["total"] == 3 and page["daily_new_remaining"] == 1 and page["estimated_minutes"] == 1
    new_id = page["items"][1]["node_id"]
    assert page["items"][1]["schedule_rev"] == 0 and page["items"][1]["preview_days"]

    answered = _rate(client, new_id, rating=3, attempt_id="att_new00001", expected_rev=0)
    assert answered.status_code == 200 and answered.json()["schedule_rev"] == 1
    record = evidence.load(_logs(new_id)[0]["evidence_json"])
    assert record["new_card"] is True and record["assisted"] is True
    with closing(db.connect()) as conn:
        assert reviews.new_used(conn, "A", db.now(), "Asia/Shanghai") == 1
    capped = _due(client, limit=100)
    assert capped["total"] == 2 and [item["node_id"] for item in capped["items"]] == [first]
    assert capped["daily_new_remaining"] == 0

    # Extra practice logs evidence without scheduling, without counting as a new card use.
    extra = _rate(client, new_id, rating=1, attempt_id="att_new00002", expected_rev=1,
                  intent="extra_practice", practice_kind="confusion")
    assert extra.status_code == 200 and extra.json()["sched_rating"] is None
    records = [evidence.load(row["evidence_json"]) for row in _logs(new_id)]
    extra_record = next(item for item in records if item["source"] == "extra_practice")
    assert extra_record["practice_kind"] == "confusion"
    assert extra_record["new_card"] is None
    with closing(db.connect()) as conn:
        assert reviews.new_used(conn, "A", db.now(), "Asia/Shanghai") == 1
        assert reviews.schedule_revs(conn, "A", [new_id]) == {new_id: 1}
    assert client.get(f"/nodes/{new_id}", headers=A).json() == answered.json()["node"]

    # The new-card counter resets at local midnight in the user's timezone (Asia/Shanghai).
    clock.advance(seconds=7 * 3600)  # 09:00Z -> 16:00Z = 00:00 next local day
    with closing(db.connect()) as conn:
        assert reviews.new_used(conn, "A", db.now(), "Asia/Shanghai") == 0
    next_day = _due(client, limit=100)
    assert any(item["node_id"] in {second, third} and item["schedule_rev"] == 0
               for item in next_day["items"])
    assert next_day["items"][0]["node_id"] == first
    assert old_state["next_review_at"] == before_due[first]["next_review_at"]


def test_new_user_defaults_and_default_daily_new_limit_queue(client):
    fresh = {"X-User-Id": "F"}
    prefs = client.get("/v3/study/settings", headers=fresh)
    assert prefs.status_code == 200, prefs.text
    body = prefs.json()
    assert body["rev"] == 0
    assert body["settings"]["daily_new_limit"] == 20
    assert body["settings"]["review_seconds_estimate"] == 45
    with closing(db.connect()) as conn:
        db.ensure_user(conn, "F")
        conn.execute("INSERT INTO sources(id,kind,title,origin,atoms_json,owner_id) VALUES (?,?,?,?,?,?)",
                     ("src_default", "article", "默认队列", "provided", "[]", "F"))
        moment = db.fmt(db.now())
        with db.tx(conn, "F"):
            for i in range(30):
                conn.execute(
                    "INSERT INTO nodes(id,user_id,source_id,ordinal,concept_key,body,next_review_at,"
                    "review_enabled) VALUES (?,?,?,?,?,?,?,1)",
                    (f"fresh{i}", "F", "src_default", i, f"新概念{i}", f"新正文{i}", moment))
    page = _due(client, limit=100, headers=fresh)
    assert len(page["items"]) == 20
    assert all(item["schedule_rev"] == 0 for item in page["items"])
    assert page["total"] == 30 and page["overdue_total"] == 0 and page["daily_new_remaining"] == 20
    assert page["estimated_minutes"] == 15

    first = page["items"][0]["node_id"]
    rated = client.post(f"/reviews/{first}/rate", headers=fresh,
                        json={"rating": 3, "attempt_id": "att_default01", "expected_rev": 0})
    assert rated.status_code == 200, rated.text
    with closing(db.connect()) as conn:
        logs = conn.execute("SELECT evidence_json FROM review_logs WHERE user_id='F' AND node_id=?",
                            (first,)).fetchall()
        assert len(logs) == 1 and evidence.load(logs[0]["evidence_json"])["new_card"] is True
    after = _due(client, limit=100, headers=fresh)
    assert len(after["items"]) == 19
    assert after["total"] == 29 and after["overdue_total"] == 0 and after["daily_new_remaining"] == 19


def test_zero_daily_new_limit_keeps_new_cards_out_but_returns_all_overdue_cards(client):
    user = {"X-User-Id": "Z"}
    with closing(db.connect()) as conn:
        db.ensure_user(conn, "Z")
        conn.execute("INSERT INTO sources(id,kind,title,origin,atoms_json,owner_id) VALUES (?,?,?,?,?,?)",
                     ("src_zero", "article", "零新卡", "provided", "[]", "Z"))
        now, old = db.fmt(db.now()), db.fmt(db.now() - timedelta(days=2))
        with db.tx(conn, "Z"):
            for i in range(2):
                conn.execute(
                    "INSERT INTO nodes(id,user_id,source_id,ordinal,concept_key,body,next_review_at,"
                    "last_review_at,stability,difficulty,review_enabled) VALUES (?,?,?,?,?,?,?,?,?,?,1)",
                    (f"overdue{i}", "Z", "src_zero", i, f"逾期{i}", f"逾期正文{i}", old, old, 5.0, 5.0))
            for i in range(3):
                conn.execute(
                    "INSERT INTO nodes(id,user_id,source_id,ordinal,concept_key,body,next_review_at,"
                    "review_enabled) VALUES (?,?,?,?,?,?,?,1)",
                    (f"newzero{i}", "Z", "src_zero", 10 + i, f"新卡{i}", f"新卡正文{i}", now))
    zero = client.patch("/v3/study/settings", headers=user, json={"base_rev": 0, "daily_new_limit": 0})
    assert zero.status_code == 200, zero.text
    assert zero.json()["rev"] == 1 and zero.json()["settings"]["daily_new_limit"] == 0
    page = _due(client, limit=100, headers=user)
    ids = [item["node_id"] for item in page["items"]]
    assert ids == ["overdue0", "overdue1"]
    assert page["total"] == 5 and page["overdue_total"] == 2 and page["daily_new_remaining"] == 0
    assert page["estimated_minutes"] == 2


def test_due_reports_true_daily_remaining_and_full_queue_estimate(client, clock):
    with closing(db.connect()) as conn:
        db.ensure_user(conn, "A")
        conn.execute("INSERT INTO sources(id,kind,title,origin,atoms_json,owner_id) VALUES (?,?,?,?,?,?)",
                     ("src_queue", "article", "队列", "provided", "[]", "A"))
        with db.tx(conn, "A"):
            now, old = db.fmt(db.now()), db.fmt(db.now() - timedelta(days=2))
            for i in range(60):
                conn.execute(
                    "INSERT INTO nodes(id,user_id,source_id,ordinal,concept_key,body,next_review_at,"
                    "last_review_at,stability,difficulty,review_enabled) VALUES (?,?,?,?,?,?,?,?,?,?,1)",
                    (f"old{i}", "A", "src_queue", i, f"旧{i}", f"正文{i}", old, old, 5.0, 5.0))
            for i in range(3):
                conn.execute(
                    "INSERT INTO nodes(id,user_id,source_id,ordinal,concept_key,body,next_review_at,"
                    "review_enabled) VALUES (?,?,?,?,?,?,?,1)",
                    (f"new{i}", "A", "src_queue", 60 + i, f"新{i}", f"新正文{i}", now))
    assert _settings(client, base_rev=0, daily_new_limit=5).status_code == 200
    pages = [_due(client, limit=limit) for limit in (1, 20, 100)]
    assert all(page["daily_new_remaining"] == 5 for page in pages)
    assert len({page["estimated_minutes"] for page in pages}) == 1
    assert pages[0]["estimated_minutes"] == 48
    assert [len(page["items"]) for page in pages] == [1, 20, 63]


def test_image_pdf_accepts_scan_without_text_layer_and_old_endpoint_still_rejects_it(client, tmp_path, monkeypatch):
    monkeypatch.setenv("LUMINA_LIBRARY_DIR", str(tmp_path / "objects"))
    binary, _pages = pdf_fixture(count=3, blank=True)
    old = client.post("/v3/sources", headers=A, **pdf_parts(binary, [
        {"page": 1, "text": ""}, {"page": 2, "text": ""}, {"page": 3, "text": ""}]))
    assert old.status_code == 422 and old.json() == {"detail": "scanned_pdf"}

    created = client.post("/v3/sources/image-pdf", headers=A,
                          data={"kind": "pdf", "title": "扫描讲义"},
                          files={"file": ("scan.pdf", binary, "application/pdf")})
    assert created.status_code == 201, created.text
    body = created.json()
    sid, digest = body["source_id"], hashlib.sha256(binary).hexdigest()
    assert body["origin"] == "image_pdf" and body["snapshot_hash"] == digest
    assert body["unit_count"] == 3 and body["compiled"] is True
    assert body["capabilities"]["image_mode"] is True and body["capabilities"]["text_layer"] is False
    detail = client.get(f"/v3/sources/{sid}", headers=A).json()
    assert detail["capabilities"]["image_mode"] is True and detail["capabilities"]["text_layer"] is False
    units = client.get(f"/v3/sources/{sid}/units", headers=A).json()["items"]
    assert [u["locator"] for u in units] == [{"type": "pdf", "page": i} for i in (1, 2, 3)]
    assert all(u["body"] == "" for u in units)
    with closing(db.connect()) as conn:
        rows = conn.execute("SELECT review_enabled FROM nodes WHERE source_id=?", (sid,)).fetchall()
        assert len(rows) == 3 and all(row["review_enabled"] == 0 for row in rows)
    assert _due(client) == {"items": [], "total": 0}
    download = client.get(f"/v3/sources/{sid}/file", headers=A)
    assert download.status_code == 200 and download.content == binary

    encrypted, _ = pdf_fixture(count=2, encrypted=True)
    enc = client.post("/v3/sources/image-pdf", headers=A,
                      files={"file": ("scan.pdf", encrypted, "application/pdf")})
    assert enc.status_code == 422 and enc.json() == {"detail": "encrypted_pdf"}
    damaged = client.post("/v3/sources/image-pdf", headers=A,
                          files={"file": ("scan.pdf", b"%PDF-1.4 broken", "application/pdf")})
    assert damaged.status_code == 422 and damaged.json() == {"detail": "damaged_pdf"}
    not_pdf = client.post("/v3/sources/image-pdf", headers=A,
                          files={"file": ("scan.pdf", b"not a pdf", "application/pdf")})
    assert not_pdf.status_code == 415 and not_pdf.json() == {"detail": "pdf_required"}
    extra = client.post("/v3/sources/image-pdf", headers=A, data={"kind": "docx"},
                        files={"file": ("scan.pdf", binary, "application/pdf")})
    assert extra.status_code == 422 and extra.json() == {"detail": "invalid_request"}

    transcribed = client.post(f"/v3/sources/{sid}/transcribe", headers=A,
                              json={"page": 2, "text": "第 2 页转写内容：折射定律。"})
    assert transcribed.status_code == 201, transcribed.text
    result = transcribed.json()
    assert result["saved_as"] == "transcribed" and result["review_required"] is True
    assert result["source_id"] == sid and result["page"] == 2 and result["derived_source_id"]
    derived = result["derived_source_id"]
    detail2 = client.get(f"/v3/sources/{derived}", headers=A).json()
    assert detail2["origin"] == "transcribed" and "AI 转写·待核对" in detail2["title"]
    derived_units = client.get(f"/v3/sources/{derived}/units", headers=A).json()["items"]
    assert len(derived_units) == 1 and derived_units[0]["body"] == "第 2 页转写内容：折射定律。"
    assert derived_units[0]["locator"] == {"type": "pdf", "page": 2}
    from lumina import origin
    with closing(db.connect()) as conn:
        atom = __import__("json").loads(conn.execute(
            "SELECT atoms_json FROM sources WHERE id=?", (derived,)).fetchone()["atoms_json"])[0]
        assert atom["origin"]["source_id"] == sid and atom["origin"]["page"] == 2
        assert origin.verify(conn, "A", atom["origin"]) is True
    after = client.get(f"/v3/sources/{sid}", headers=A).json()
    assert after["capabilities"] == detail["capabilities"]
    assert client.get(f"/v3/sources/{sid}/units", headers=A).json()["items"] == units
    assert client.post(f"/v3/sources/{sid}/transcribe", headers=A,
                       json={"page": 9, "text": "不存在"}).status_code == 422
    assert client.post(f"/v3/sources/{sid}/transcribe", headers=A,
                       json={"page": 2, "text": "x"}).status_code == 201
