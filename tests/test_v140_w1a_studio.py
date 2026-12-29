"""Wave 1A V14-13 (delta enrollment, item fidelity) and V14-14 (stop loss, seeded options, channel accounting)."""
from contextlib import closing
import json
from types import SimpleNamespace

from conftest import A
from lumina import db, studio_budget, studio_store as store
from test_v12_studio_jobs import cloud, job, work  # noqa: F401 - the cloud fixture is used below
from test_v3_bailian_ai import note as plain_note

TEXT = "光从空气进入水中会改变方向。折射率是光速之比。入射角与折射角满足折射定律。"
ART = "/v3/studio/artifacts"
ONE_LINE = "🚀 变化率反映瞬时变化。"
CARD_KEYS = {"type", "question", "options", "answer_index", "answer_indices", "accepted_answers", "rubric", "explanation"}


def _units(client, source_id):
    return client.get(f"/v3/sources/{source_id}/units", headers=A).json()["items"]


def _note(client, title, body):
    return plain_note(client, title + db.new_id("n"), body)


def _local_work(client, kind, **options):
    doc = _note(client, "光学", TEXT)
    res = job(client, doc, kind, **options)
    assert res.status_code == 202, res.text
    wid = res.json()["id"]
    data = work(client, wid)
    assert data["status"] == "ready", data
    return wid, data


def test_only_the_uncovered_delta_builds_a_source_and_a_full_replay_is_a_no_op(client):
    wid, data = _local_work(client, "quiz", count="less", question_types=["single", "multiple", "fill", "short"])
    url = f"{ART}/{wid}/enroll-fsrs"
    assert data["content"]["questions"][1]["type"] == "multiple"
    first = client.post(url, headers=A, json={"indices": [1, 3]})
    assert first.status_code == 201 and first.json()["enrolled"] == 2 and first.json()["already_enrolled"] is False
    partial = client.post(url, headers=A, json={"indices": [0, 1, 2, 3, 4]})
    assert partial.status_code == 201
    body = partial.json()
    assert body["already_enrolled"] is False and body["source_id"] != first.json()["source_id"]
    assert body["enrolled"] == 5  # every requested item is now in FSRS
    units = _units(client, body["source_id"])
    assert [u["item_index"] for u in units] == [0, 2, 4]  # only the delta was built
    mappings = work(client, wid)["enrollments"]
    assert sorted(m["indices"] for m in mappings) == [[0, 2, 4], [1, 3]]
    assert {m["content_rev"] for m in mappings} == {1} and len(_units(client, first.json()["source_id"])) == 2

    replay = client.post(url, headers=A, json={"indices": [4, 3, 2, 1, 0]})
    assert replay.status_code == 200 and replay.json() == dict(
        source_id=body["source_id"], enrolled=5, already_enrolled=True, rev=work(client, wid)["rev"])
    assert len(work(client, wid)["enrollments"]) == 2  # nothing new was written
    # A replay covered by the union of two mappings returns an existing source and never duplicates.
    assert client.post(url, headers=A, json={"indices": [2]}).status_code == 200
    assert client.post(url, headers=A, json={"indices": [3, 2]}).json()["already_enrolled"] is True
    assert len(work(client, wid)["enrollments"]) == 2


def test_enrolled_items_keep_their_structured_card_and_render_the_full_stem(client):
    wid, data = _local_work(client, "quiz", count="less", question_types=["single", "multiple"])
    question = data["content"]["questions"][1]
    res = client.post(f"{ART}/{wid}/enroll-fsrs", headers=A, json={"indices": [1]})
    unit, = _units(client, res.json()["source_id"])
    assert set(unit["card"]) == CARD_KEYS
    assert unit["card"]["options"] == question["options"] and unit["card"]["type"] == "multiple"
    assert unit["card"]["answer_indices"] == question["answer_indices"] and unit["card"]["explanation"] == question["explanation"]
    assert unit["card"]["question"] == question["question"] and unit["item_index"] == 1 and unit["content_rev"] == 1
    assert unit["concept_key"].startswith(question["question"])  # the stem and every option render the key
    assert all(option in unit["concept_key"] for option in question["options"])
    picked = "、".join(question["options"][i] for i in question["answer_indices"])
    assert unit["body"] == f"{picked}。{question['explanation']}"  # the body holds only the answer and explanation
    assert question["question"] not in unit["body"]


def test_multiple_choice_answers_are_seeded_not_fixed_and_stable_across_processes(client):
    wid, data = _local_work(client, "quiz", count="less", question_types=["multiple"])
    questions = data["content"]["questions"]
    assert len({tuple(q["answer_indices"]) for q in questions}) > 1  # no longer always [0, 1]
    for question in questions:
        indices = question["answer_indices"]
        assert len(indices) == 2 and len(set(indices)) == 2 and max(indices) < len(question["options"])
        assert {"与原文相反的说法", "资料未提及的概念"} <= set(question["options"])
    again, _ = _local_work(client, "quiz", count="less", question_types=["multiple"])
    assert again != wid
    seed = studio_budget.shuffle_seed(wid, 1, questions[0]["id"])
    options, answers = studio_budget.shuffled(["a", "b", "c", "d"], [0, 1], seed)
    assert sorted(options) == ["a", "b", "c", "d"] and len(set(answers)) == 2 and set(answers) <= {0, 1, 2, 3}
    assert {options[i] for i in answers} == {"a", "b"}  # the correct options moved with their indices
    assert studio_budget.shuffled(["a", "b", "c", "d"], [0, 1], seed) == (options, answers)
    assert len({studio_budget.shuffle_seed(w, 1, questions[0]["id"]) for w in (wid, again, "another_work")}) == 3


def test_flashcards_enrollment_keeps_card_bodies_as_answers(client):
    wid, data = _local_work(client, "flashcards", count="less")
    card = data["content"]["cards"][2]
    res = client.post(f"{ART}/{wid}/enroll-fsrs", headers=A, json={"indices": [2]})
    unit, = _units(client, res.json()["source_id"])
    assert unit["concept_key"] == card["front"] and unit["body"] == card["back"]
    assert unit["card"]["type"] == "flashcard" and unit["card"]["question"] == card["front"]
    assert unit["card"]["explanation"] == card["back"] and unit["card"]["options"] == []


def test_sync_generation_stops_before_any_model_call_on_thin_material(client, cloud):  # noqa: F811
    doc = _note(client, "导数", ONE_LINE)
    before = client.get("/me", headers=A).json()["ai_used"]
    for kind in ("flashcards", "quiz"):
        res = client.post(ART, headers=A, json={"source_refs": ["doc:" + doc], "studio_kind": kind})
        assert res.status_code == 422 and res.json() == {"detail": "insufficient_material"}, res.text
    assert cloud.chats == [] and client.get("/me", headers=A).json()["ai_used"] == before
    blank = client.post("/v3/documents", headers=A, json={"kind": "note", "title": "空", "markdown": "  "}).json()["id"]
    assert client.post(ART, headers=A, json={"source_refs": ["doc:" + blank], "studio_kind": "report"}).status_code == 422
    rich = _note(client, "导数", TEXT)
    cloud.answers.append(json.dumps({"cards": [dict(front=f"卡{n}", back="光速之比", tag="光学") for n in range(6)]}))
    ok = client.post(ART, headers=A, json={"source_refs": ["doc:" + rich], "studio_kind": "flashcards"})
    assert ok.status_code == 201 and len(cloud.chats) == 1  # enough facts: the model is called once


def test_background_stop_loss_fails_the_work_but_keeps_its_configuration_for_a_retry(client, cloud):  # noqa: F811
    thin = _note(client, "导数", ONE_LINE)
    res = job(client, thin, "flashcards", count="less")
    wid = res.json()["id"]
    failed = work(client, wid)
    assert failed["status"] == "failed" and failed["error"] == "insufficient_material"
    assert cloud.chats == [] and failed["actual_calls"] == 0
    assert failed["config_json"]["count"] == "less" and failed["source_refs"] == ["doc:" + thin]
    assert failed["usage_json"]["text"] == {"estimated": 1, "reserved": 0, "sent": 0, "failed": 0, "refunded": 1}
    assert failed["actual_calls_by_channel"] == {"text": 0, "image": 0, "speech": 0}
    assert failed["mode_by_channel"] == {"text": "model", "image": "none", "speech": "none"}  # no images, no speech
    before = client.get("/me", headers=A).json()["ai_used"]

    # A failed work cannot be re-configured; the user enriches the note and retries with the existing render.
    cloud.answers.append(json.dumps({"cards": [dict(front=f"卡{n}", back="光速之比", tag="光学") for n in range(6)]}))
    edited = client.patch("/v3/documents/" + thin, headers=A,
                          json={"base_rev": 1, "markdown": ONE_LINE + "折射率是光速之比。"})
    assert edited.status_code == 200, edited.text
    retried = client.post(f"/v3/studio/works/{wid}/render", headers=A, json={"base_rev": failed["rev"]})
    assert retried.status_code == 202, retried.text
    ready = work(client, wid)
    assert ready["status"] == "ready" and ready["error"] is None and len(ready["content"]["cards"]) == 6
    assert ready["actual_calls"] == 1 and ready["usage_json"]["text"]["sent"] == 1
    assert ready["actual_calls_by_channel"] == {"text": 1, "image": 0, "speech": 0}
    assert ready["mode_by_channel"] == {"text": "model", "image": "none", "speech": "none"}  # images switched off
    assert client.get("/me", headers=A).json()["ai_used"] == before + 1  # the refunded reservation is not rebilled


def test_budget_accounts_each_channel_and_reports_a_mixed_mode(client, monkeypatch):
    from lumina import studio_media

    with closing(db.connect()) as conn:
        db.ensure_user(conn, "A")
        cfg = SimpleNamespace(key=None, chat=None, speech_key=None, image_enabled=True)
        budget = studio_budget.Budget(conn, "A", cfg, estimates={"text": 1, "image": 2, "speech": 0})
        assert budget.text([{"role": "user", "content": "x"}]) is None  # text is produced locally
        monkeypatch.setattr(studio_media, "generate_image", lambda *a, **k: b"webp")
        assert budget.image("a diagram", "1x1") == b"webp"
        monkeypatch.setattr(studio_media, "generate_image", lambda *a, **k: (_ for _ in ()).throw(studio_media.PROVIDER_ERRORS[0]))
        assert budget.image("another", "1x1") is None  # a provider failure blocks further image calls
        assert budget.calls == 2 and budget.mode == "mixed"
        assert budget.by_channel == {"text": 0, "image": 2, "speech": 0}
        assert budget.usage["image"] == {"estimated": 2, "reserved": 2, "sent": 2, "failed": 1, "refunded": 0}
        assert budget.usage["text"] == {"estimated": 1, "reserved": 0, "sent": 0, "failed": 0, "refunded": 0}
        local = studio_budget.Budget(conn, "A", cfg)
        assert local.mode == "local" and local.mode_by_channel == {"text": "local", "image": "model", "speech": "none"}
        merged = studio_budget.merge_usage(budget.usage, local.usage)
        assert merged["image"]["sent"] == 2 and merged["speech"] == {"estimated": 0, "reserved": 0, "sent": 0,
                                                                    "failed": 0, "refunded": 0}


def test_upstream_failure_keeps_outline_and_config(client, cloud):  # noqa: F811
    doc = _note(client, "光学", TEXT)
    cloud.answers.append(json.dumps({"subtitle": "折射", "slides": [
        dict(id=f"s{n}", title=f"第{n}页", bullets=["折射定律"], layout="text_image") for n in range(1, 5)]}))
    outline = job(client, doc, "slides", mode="outline", page_count=4)
    assert outline.status_code == 202, outline.text
    wid = outline.json()["id"]
    ready = work(client, wid)
    assert ready["status"] == "outline_ready" and ready["outline_json"]["slides"]
    res = client.post(f"/v3/studio/works/{wid}/render", headers=A, json={"base_rev": ready["rev"]})
    assert res.status_code == 202, res.text
    failed = work(client, wid)
    assert failed["status"] == "failed"
    assert failed["outline_json"] == ready["outline_json"]  # _fail never clears the outline or the config
    assert failed["config_json"] == ready["config_json"] and failed["source_refs"] == ready["source_refs"]
    assert failed["usage_json"]["text"]["sent"] >= 1 and failed["mode_by_channel"]["text"] == "model"
    assert store.normalize(failed)["config_json"] == ready["config_json"]


def test_fact_extraction_never_invents_placeholder_material():
    from lumina.studio_local_practice import facts

    assert facts({"[1] 空": "  \n\n "}) == [] and facts({}) == []
    assert facts({"[1] 光学": "折射率是光速之比。"}) == [("[1] 光学", "折射率是光速之比。")]
    assert studio_budget.merge_usage(None, None)["text"] == {
        "estimated": 0, "reserved": 0, "sent": 0, "failed": 0, "refunded": 0}


def _model_quiz(qtype="multiple", v2=True):
    questions = []
    for n in range(1, 6):
        q = dict(id=f"q{n}", type=qtype, question=f"第{n}题题干", options=[f"甲{n}", f"乙{n}", f"丙{n}", f"丁{n}"],
                 explanation=f"解析{n}", trap_tag="辨析")
        if v2:
            q.update(answer_index=0 if qtype == "single" else None,
                     answer_indices=[0, 1] if qtype == "multiple" else None,
                     accepted_answers=None, rubric=None)
        else:
            q["answer_index"] = 0
        questions.append(q)
    return json.dumps({"questions": questions})


def test_background_model_quiz_options_are_seeded_and_answers_move_with_them(client, cloud):  # noqa: F811
    doc = _note(client, "光学", TEXT)
    for qtype in ("multiple", "single"):
        cloud.answers.append(_model_quiz(qtype))
        wid = job(client, doc, "quiz", count="less", question_types=[qtype]).json()["id"]
        data = work(client, wid)
        assert data["status"] == "ready" and data["mode"] == "model", data
        questions = data["content"]["questions"]
        assert len(questions) == 5
        key = "answer_indices" if qtype == "multiple" else "answer_index"
        assert len({tuple(q[key]) if qtype == "multiple" else q[key] for q in questions}) > 1
        for n, q in enumerate(questions, 1):
            original = [f"甲{n}", f"乙{n}", f"丙{n}", f"丁{n}"]
            answers = [0, 1] if qtype == "multiple" else [0]
            options, moved = studio_budget.shuffled(original, answers, studio_budget.shuffle_seed(wid, 1, q["id"]))
            assert q["options"] == options and q[key] == (moved if qtype == "multiple" else moved[0])
            picked = {q["options"][i] for i in (q[key] if qtype == "multiple" else [q[key]])}
            assert picked == ({f"甲{n}", f"乙{n}"} if qtype == "multiple" else {f"甲{n}"})
        assert len({studio_budget.shuffle_seed(w, 1, "q1") for w in (wid, "another_work")}) == 2


def test_sync_model_quiz_options_are_seeded_and_answers_move_with_them(client, cloud):  # noqa: F811
    doc = _note(client, "光学", TEXT)
    cloud.answers.append(_model_quiz("single", v2=False))
    res = client.post(ART, headers=A, json={"source_refs": ["doc:" + doc], "studio_kind": "quiz"})
    assert res.status_code == 201, res.text
    body = res.json()
    assert body["mode"] == "model" and len(cloud.chats) == 1
    questions = body["content"]["questions"]
    assert len(questions) == 5 and len({q["answer_index"] for q in questions}) > 1  # no longer pinned to 0
    for n, q in enumerate(questions, 1):
        options, (idx,) = studio_budget.shuffled([f"甲{n}", f"乙{n}", f"丙{n}", f"丁{n}"], [0],
                                                 studio_budget.shuffle_seed(body["id"], 0, q["id"]))
        assert q["options"] == options and q["answer_index"] == idx
        assert q["options"][q["answer_index"]] == f"甲{n}"


def test_outline_phase_stops_before_any_paid_call_on_empty_or_thin_material(client, cloud):  # noqa: F811
    blank = client.post("/v3/documents", headers=A, json={"kind": "note", "title": "空", "markdown": "  "}).json()["id"]
    thin = _note(client, "导数", ONE_LINE)
    for ref in (blank, thin):
        res = job(client, ref, "slides", mode="outline", page_count=4)
        assert res.status_code == 202, res.text
        failed = work(client, res.json()["id"])
        assert failed["status"] == "failed" and failed["error"] == "insufficient_material"
        assert failed["actual_calls"] == 0 and failed["usage_json"]["text"]["refunded"] == 1
    assert cloud.chats == []


def test_unsent_prepaid_refund_is_recorded_in_usage_json(client):
    from lumina import entitlements, studio_options as opt, studio_render

    doc = _note(client, "光学", TEXT)
    with closing(db.connect()) as conn:
        user = db.ensure_user(conn, "A")
        billing_day = entitlements.reserve_model_local(conn, "A")
        assert client.get("/me", headers=A).json()["ai_used"] == 1
        wid, now = db.new_id("stu_"), db.fmt(db.now())
        store.insert((conn, user), {
            "schema_version": 2, "id": wid, "studio_kind": "slides", "title": "光学",
            "mode": "local", "status": "running", "rev": 1,
            "source_refs": ["doc:" + doc], "source_count": 1,
            "created_at": now, "updated_at": now, "summary": "",
            "config_json": opt.parse_options("slides").model_dump(),
            "outline_json": None, "content": None, "estimated_calls": 0, "actual_calls": 0, "error": None,
        })
        # The reservation was paid but the local outline never sends it: the refund must land in usage_json.
        studio_render.execute(conn, wid, "A", 1, "outline", 1, None, billing_day)
        saved = store.load(conn, "A", wid)
    assert saved["status"] == "outline_ready" and saved["error"] is None
    assert saved["actual_calls"] == 0 and saved["mode"] == "local"
    assert saved["usage_json"]["text"]["refunded"] == 1
    assert client.get("/me", headers=A).json()["ai_used"] == 0
