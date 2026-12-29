"""Frontend contract regression for concept extraction query parameters."""

import json

import pytest

from conftest import A
from test_v3_bailian_ai import EXTRACT, note, peer  # noqa: F401 - pytest fixture


@pytest.fixture(autouse=True)
def _loopback(monkeypatch):
    for name in ("NO_PROXY", "no_proxy"):
        monkeypatch.setenv(name, "127.0.0.1")


def test_extract_frontend_limit_query_local(client, monkeypatch):
    # The reader sends POST /v3/ai/extract-concepts?limit=N (see web/src/api/v3_ai.ts).
    for name in ("DASHSCOPE_API_KEY", "BAILIAN_API_KEY", "OPENAI_API_KEY", "ATTENTION_RELAY_TOKEN"):
        monkeypatch.delenv(name, raising=False)
    doc = note(client, "长讲义", "\n\n".join(f"## 概念{i:02d}\n\n要点说明" for i in range(30)))
    local = client.post(EXTRACT + "?limit=20", headers=A, json=dict(doc_id=doc))
    assert local.status_code == 200, local.text
    assert local.json()["mode"] == "local" and len(local.json()["concepts"]) == 20
    assert len(client.post(EXTRACT + "?limit=3", headers=A, json=dict(doc_id=doc)).json()["concepts"]) == 3
    assert client.post(EXTRACT + "?limit=0", headers=A, json=dict(doc_id=doc)).status_code == 422
    assert client.post(EXTRACT + "?limit=201", headers=A, json=dict(doc_id=doc)).status_code == 422
    assert client.post(EXTRACT + "?unknown=1", headers=A, json=dict(doc_id=doc)).status_code == 422


def test_extract_frontend_limit_query_model(client, peer, monkeypatch):  # noqa: F811
    doc = note(client, "长讲义", "\n\n".join(f"## 概念{i:02d}\n\n要点说明" for i in range(30)))
    cards = [dict(title=f"要点{i:02d}", summary="可迁移的概念说明", tags=["主题"]) for i in range(10)]
    peer.answer = json.dumps(dict(concepts=cards))
    model = client.post(EXTRACT + "?limit=20", headers=A, json=dict(doc_id=doc))
    assert model.status_code == 200, model.text
    assert model.json()["mode"] == "model" and model.json()["concepts"] == cards
    sliced = client.post(EXTRACT + "?limit=4", headers=A, json=dict(doc_id=doc))
    assert sliced.status_code == 200 and sliced.json()["concepts"] == cards[:4]
    assert client.post(EXTRACT + "?limit=201", headers=A, json=dict(doc_id=doc)).status_code == 422
    assert client.post(EXTRACT + "?unknown=1", headers=A, json=dict(doc_id=doc)).status_code == 422
