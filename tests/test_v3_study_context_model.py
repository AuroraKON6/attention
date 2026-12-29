"""Optional chat model selection on note and annotation study questions."""

from contextlib import closing

import pytest

from conftest import A
from lumina import adapters, db, study_context
from scripts.verify_v3_w2 import RECT, image_parts, pdf_fixture, pdf_parts, picture

BASE = "https://dashscope.aliyuncs.com/compatible-mode/v1"


@pytest.fixture
def selected(client):
    obj = client.post("/v3/sources", headers=A, json=dict(
        kind="article", title="模型资料", text="# 标题\n\n光合作用把光能转化为化学能。",
    )).raise_for_status().json()
    sid = obj["source_id"]
    unit = next(u for u in client.get(f"/v3/sources/{sid}/units", headers=A).json()["items"]
                if "光合作用" in u["body"])
    return dict(source_id=sid, node_id=unit["node_id"], quote="光合作用",
                anchor=dict(v=1, type="article", block_id=unit["locator"]["block_id"], **{"from": 0, "to": 4},
                            snapshot_hash=obj["snapshot_hash"]))


def configure(monkeypatch):
    monkeypatch.setenv("DASHSCOPE_API_KEY", "test-key")
    monkeypatch.setenv("DASHSCOPE_BASE_URL", BASE)


def note_doc(client):
    return client.post("/v3/documents", headers=A, json=dict(
        kind="note", title="模型笔记-" + db.new_id("n"), markdown="# 模型\n\n光合作用把光能转化为化学能。",
    )).raise_for_status().json()["id"]


def prepare_note(client, payload):
    doc = note_doc(client)
    with closing(db.connect()) as conn:
        user = db.ensure_user(conn, "A")
        return study_context.prepare((conn, user), "study_ask", dict(
            input="text", text="请解释", doc_id=doc, **payload,
        ))[1][3]


def prepare_annotation(client, ann_id, payload):
    with closing(db.connect()) as conn:
        user = db.ensure_user(conn, "A")
        return study_context.prepare((conn, user), "study_ask", dict(
            input="text", text="请解释", annotation_id=ann_id, **payload,
        ))[1][3]


def test_note_and_annotation_accept_and_apply_model(client, selected, monkeypatch):
    configure(monkeypatch)
    base, key, default = adapters.llm_config()
    assert default == "qwen-plus"
    assert prepare_note(client, dict(model="qwen-max")) == (base, key, "qwen-max")

    ann = client.post("/v3/annotations", headers=A, json=dict(selected, client_id="model-ann")).raise_for_status().json()
    assert prepare_annotation(client, ann["id"], dict(model="qwen-turbo")) == (base, key, "qwen-turbo")
    assert prepare_annotation(client, ann["id"], dict(model="deepseek-v3")) == (base, key, "deepseek-v3")
    assert prepare_note(client, {}) == (base, key, "qwen-plus")


def test_note_and_annotation_reject_unknown_model(client, selected, monkeypatch):
    configure(monkeypatch)
    with pytest.raises(ValueError, match="invalid_model"):
        prepare_note(client, dict(model="evil-model"))
    ann = client.post("/v3/annotations", headers=A, json=dict(selected, client_id="model-bad")).raise_for_status().json()
    with pytest.raises(ValueError, match="invalid_model"):
        prepare_annotation(client, ann["id"], dict(model="evil-model"))


def test_token_plan_auto_model_is_accepted(client, monkeypatch):
    token = "sk-sp-" + "k" * 24
    monkeypatch.setenv("DASHSCOPE_API_KEY", token)
    monkeypatch.setenv("DASHSCOPE_BASE_URL", BASE)
    base, key, default = adapters.llm_config()
    assert default == "qwen3.8-flash"
    assert prepare_note(client, dict(model="auto")) == (base, key, "auto")


def test_model_is_ignored_when_no_chat_config_exists(client):
    assert adapters.llm_config() is None
    assert prepare_note(client, dict(model="any-model")) is None


def image_annotation(client, monkeypatch, tmp_path):
    monkeypatch.setenv("LUMINA_LIBRARY_DIR", str(tmp_path / "objects"))
    binary, pages = pdf_fixture(1)
    pages[0]["text"] = "光合作用把光能转化为化学能"
    source = client.post("/v3/sources", headers=A, **pdf_parts(binary, pages)).raise_for_status().json()
    unit = client.get(f"/v3/sources/{source['source_id']}/units", headers=A).json()["items"][0]
    selection = dict(
        client_id="image-model", source_id=source["source_id"], node_id=unit["node_id"],
        anchor=dict(v=1, type="pdf", snapshot_hash=source["snapshot_hash"], page=1, rects=RECT,
                    **{"from": 0, "to": 4}),
        quote="光合作用", comment="带图选文",
    )
    return client.post("/v3/annotations", headers=A, **image_parts(selection, picture())).raise_for_status().json()


def test_image_annotation_without_vision_uses_requested_text_model(client, monkeypatch, tmp_path):
    monkeypatch.setenv("OPENAI_BASE_URL", "https://llm.example.invalid/v1")
    monkeypatch.setenv("OPENAI_API_KEY", "test-key")
    monkeypatch.setenv("OPENAI_MODEL", "qwen-plus")
    monkeypatch.setenv("BAILIAN_CHAT_MODELS", "qwen-max,qwen-turbo")
    assert adapters.vision_config() is None
    ann = image_annotation(client, monkeypatch, tmp_path)
    assert prepare_annotation(client, ann["id"], dict(model="qwen-max")) == (
        "https://llm.example.invalid/v1", "test-key", "qwen-max")
    with pytest.raises(ValueError, match="invalid_model"):
        prepare_annotation(client, ann["id"], dict(model="evil-model"))


def test_image_annotation_with_vision_keeps_vision_model(client, monkeypatch, tmp_path):
    configure(monkeypatch)
    vision = adapters.vision_config()
    assert vision is not None
    ann = image_annotation(client, monkeypatch, tmp_path)
    assert prepare_annotation(client, ann["id"], dict(model="qwen-max")) == vision
