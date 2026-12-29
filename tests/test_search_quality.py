"""Exercise search through the public API, with the optional embedding endpoint stubbed."""

import httpx
import pytest

from conftest import A, B, import_course
from lumina import adapters, explore


def search(client, query, user=A, limit=20):
    response = client.get("/search", headers=user, params={"q": query, "limit": limit})
    assert response.status_code == 200
    return response.json()["hits"]


def course(client, *lessons, user=A):
    text = "\n".join(f"[{10*i}-{10*i+10}] {line}" for i, line in enumerate(lessons))
    return import_course(client, headers=user, title="专题课", text=text, requires={}).json()["nodes"]


@pytest.mark.parametrize(("query", "index"), [
    ("Softmax饱和", 0), ("反向传播", 1), ("链式法则怎么用", 2), ("熵", 3),
    ("ｋＶ－ＣＡＣＨＥ", 4), ("fsrs6", 5), ("FSRS‑6", 5), ("caching", 4),
    ("back-propagation", 1), ("gradient vanishes", 7),
    ("KVCACHE", 4), ("链 式 法 则", 2),
])
def test_mixed_stem_and_bigrams(client, query, index):
    nodes = course(client, "Softmax 饱和：对输出有影响", "反向传播：backpropagation",
                   "链式法则：求导要乘内层导数", "交叉熵：也用 softmax", "KV cache：复用",
                   "FSRS-6：排期", "FSRS-5：旧参数", "Vanishing gradients",
                   "反例：正向计算会传播信号，法则不同")
    hits = search(client, query)
    assert hits[0]["node_id"] == nodes[index]["node_id"]
    assert 0 < hits[0]["score"] <= 1
    assert len({hit["node_id"] for hit in hits}) == len(hits)
    assert hits == search(client, query)


@pytest.mark.parametrize(("query", "index"), [
    ("√d_k", 1), (r"\sqrt{d_{k}}", 1), ("sqrt(dₖ)", 1), ("√𝒅_𝒌", 1),
    (r"\nabla f", 3), ("∂f/∂x", 2), ("∫ x^2 dx", 4), ("∑", 5),
])
def test_formula_symbols_survive_competing_variable_names(client, query, index):
    course(client, "维度：d_k", "缩放注意力：除以 √d_k", "偏导：∂f/∂x",
           "梯度：∇f", "定积分：∫ x² dx", "求和：∑ aᵢ")
    assert search(client, query)[0]["start_sec"] == 10 * index


def test_phrase_and_concept_outweigh_scattered_or_incidental_mentions(client):
    course(client, "Cache policy：KV pairs are stored here",
           "解码加速：KV Cache 的复用", "KV Cache：解码加速的复用")
    hits = search(client, "KV Cache")
    assert [h["start_sec"] for h in hits] == [20, 10, 0]
    assert hits[0]["score"] > hits[1]["score"] > hits[2]["score"]
    assert search(client, "KV Cache", limit=1) == hits[:1]


def test_snippet_centers_rare_stem_in_original_text(client):
    # A casefolded offset into this prefix would overshoot by more than a snippet.
    body = "模型：" + "ß" * 120 + " 模型 " + "前" * 110 + " Semaphores " + "后" * 150
    course(client, body, "模型：预测", "模型：训练", "模型：评估")
    for query in ("模型 semaphore", "Semaphores"):
        snippet = search(client, query)[0]["snippet"]
        assert len(snippet) <= 96
        assert 35 <= snippet.index("Semaphores") <= 50
        assert "前" in snippet and "后" in snippet


def test_source_edit_l1_and_tenant_visibility_are_live(client):
    a = course(client, "原文：amberquartz")[0]
    b = course(client, "忽略缓存命中时重传的文本", user=B)[0]
    assert a["source_id"] == b["source_id"] and a["node_id"] != b["node_id"]
    path = "/nodes/" + a["node_id"]
    client.patch(path, headers=A, json={"body": "个人改写：jadebrush"})
    entry = client.post(path + "/annotations", headers=A,
                        json={"quote": "改写", "text": "蓝鲸曲线 marigold"}).json()
    for term, channel in (("amberquartz", "source"), ("jadebrush", "node"), ("蓝鲸曲线", "node")):
        hit, = search(client, term)
        assert set(hit) == {"source_id", "node_id", "start_sec", "channel", "score", "snippet"}
        assert (hit["source_id"], hit["node_id"], hit["start_sec"]) == (a["source_id"], a["node_id"], 0)
        assert hit["channel"] == channel and term in hit["snippet"]
    assert search(client, "amberquartz", B)[0]["node_id"] == b["node_id"]
    for term in ("jadebrush", "蓝鲸曲线", "marigold"):
        assert search(client, term, B) == []
    before = search(client, "marigold")
    client.post("/sources", headers=B, json={"kind": "text", "text": "marigold " * 200})
    assert search(client, "marigold") == before  # foreign data cannot change IDF or length norms
    client.delete(path + "/annotations/" + entry["id"], headers=A)
    assert search(client, "marigold") == []


def test_blank_and_punctuation_do_not_build_an_index(client):
    for text in ("", "   ", "?![]_+*" * 10000, "√∑∂" * 10000):
        assert explore.search(None, "A", text, 20) == []
    for text in ("", "\t "):
        assert client.get("/search", headers=A, params={"q": text}).status_code == 422
    assert search(client, "[]\\{}|.*+?") == []


def configure(monkeypatch):
    monkeypatch.setenv("OPENAI_BASE_URL", "https://example.invalid/v1/")
    monkeypatch.setenv("OPENAI_API_KEY", "test-key")


def test_chat_config_alone_never_embeds(client, monkeypatch):
    course(client, "关键词：离线")
    configure(monkeypatch)
    monkeypatch.setenv("OPENAI_MODEL", "chat")
    monkeypatch.setattr(httpx, "post", lambda *a, **kw: pytest.fail("unexpected network request"))
    assert search(client, "离线")


def test_rrf_reranks_before_limit_and_only_sends_visible_snippets(client, monkeypatch):
    course(client, "概率：第一", "概率：第二", "概率：第三")
    client.post("/sources", headers=B, json={"kind": "text", "text": "概率：private"})
    lexical = search(client, "概率")
    assert len(lexical) == 3
    configure(monkeypatch)
    monkeypatch.setenv("OPENAI_EMBEDDING_MODEL", "embed")
    assert adapters.llm_config() is None
    calls = []

    def post(url, *, headers, json, timeout):
        calls.append(url)
        assert headers == {"Authorization": "Bearer test-key"}
        assert json == {"model": "embed", "input": ["概率", *[h["snippet"] for h in lexical]]}
        # Semantic order is 2, 3, 1. Shuffle the wire order and vary vector lengths.
        vectors = [[1, 0], [-1, 0], [2, 0], [3, 4]]
        data = [{"index": i, "embedding": vectors[i]} for i in (3, 1, 2, 0)]
        return httpx.Response(200, json={"data": data}, request=httpx.Request("POST", url))

    monkeypatch.setattr(httpx, "post", post)
    hit, = search(client, "概率", limit=1)
    assert hit["node_id"] == lexical[1]["node_id"]
    assert hit["score"] == pytest.approx(30.5 * (1/62 + 1/61), abs=1e-6)
    assert search(client, "private") == []
    assert calls == ["https://example.invalid/v1/embeddings"]


def test_embedding_errors_follow_adapter_contract(client, monkeypatch):
    course(client, "概率：例题")
    monkeypatch.setenv("OPENAI_EMBEDDING_MODEL", "embed")
    assert client.get("/search", headers=A, params={"q": "概率"}).status_code == 502
    configure(monkeypatch)
    for batch in ([], [[1], [1, 2]], [[1], [0]], [[1], ["oops"]]):
        data = [{"index": i, "embedding": v} for i, v in enumerate(batch)]
        response = httpx.Response(200, json={"data": data}, request=httpx.Request("POST", "https://example.invalid"))
        monkeypatch.setattr(httpx, "post", lambda *a, **kw: response)
        result = client.get("/search", headers=A, params={"q": "概率"})
        assert result.status_code == 502 and result.json() == {"detail": "upstream_failed"}
