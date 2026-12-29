"""Due review queues report their true total beyond the page limit."""

from contextlib import closing

from conftest import A
from lumina import db


def test_due_reports_total_beyond_page_limit(client):
    with closing(db.connect()) as conn:
        db.ensure_user(conn, "A")
        conn.execute(
            "INSERT INTO sources(id,kind,title,origin,atoms_json,owner_id) VALUES (?,?,?,?,?,?)",
            ("src_due", "article", "资料", "provided", "[]", "A"),
        )
        with db.tx(conn, "A"):
            moment = db.fmt(db.now())
            for i in range(101):
                conn.execute(
                    "INSERT INTO nodes(id,user_id,source_id,ordinal,concept_key,body,next_review_at,review_enabled)"
                    " VALUES (?,?,?,?,?,?,?,?)",
                    (f"n{i}", "A", "src_due", i, f"概念{i}", f"正文{i}", moment, 1),
                )
    cap = client.patch("/v3/study/settings", headers=A, json={"base_rev": 0, "daily_new_limit": 500})
    assert cap.status_code == 200, cap.text
    page = client.get("/reviews/due", headers=A, params={"limit": 100}).raise_for_status().json()
    assert len(page["items"]) == 100
    assert page["total"] == 101
    small = client.get("/reviews/due", headers=A, params={"limit": 20}).raise_for_status().json()
    assert len(small["items"]) == 20 and small["total"] == 101
    assert client.get("/reviews/due", headers={"X-User-Id": "B"}).json() == {"items": [], "total": 0}
