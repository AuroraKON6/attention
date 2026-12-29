#!/usr/bin/env python3
"""Offline paired retrieval benchmark. No Git history, persistent DB or API key required."""

from __future__ import annotations

import json
import math
import os
import sys
import unicodedata
from contextlib import closing
from pathlib import Path
from time import perf_counter_ns

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from lumina import courses, db, explore

# Stable labels identify the target lesson, never part of the indexed text.
# (label, timed transcript, optional rewritten note, optional L1 margin)
COURSES = {
    "深度学习 · Transformer 推理": [
        ("kv", "KV Cache：解码时复用历史 token 的键和值，避免反复计算。长序列推理要留意显存。", "自回归生成的键值缓存，空间随上下文长度增长。", "用旧账本记住前文，别把它当成 CPU 缓存。"),
        ("scale", "缩放点积注意力：将 QKᵀ 除以 √d_k 来稳定方差，否则打分过大。", "Attention 里的根号来自独立分量相加后的方差。"),
        ("sat", "Softmax 饱和：当一个 logit 远高于其他项，输出接近独热，梯度变小。", "分类输出太尖，试试温度缩放。"),
        ("mask", "Causal mask：未来位置填负无穷，禁止解码器向前偷看。"),
        ("heads", "多头注意力：每个头的维度是 d_k，拼接后再投影。"),
        ("flash", "FlashAttention：按块计算 softmax，减少对显存的读写。"),
        ("pos", "旋转位置编码：RoPE 把相对距离写进向量内积。"),
        ("sampling", "温度参数：采样前把 logits 除以 T，调整输出多样性。"),
        ("greedy", "贪心解码：每一步只挑概率最高的 token。"),
    ],
    "神经网络训练": [
        ("back", "反向传播：从损失出发，沿计算图反向累积局部导数的乘积。共享参数的梯度需要相加。", "把误差信号一层层往输入送，这就是 backpropagation。"),
        ("vanish", "Vanishing gradients：长序列中反复乘小于一的因子，远端梯度消失。"),
        ("clip", "Gradient clipping：当梯度范数超过阈值，按比例缩小以缓解梯度爆炸。"),
        ("drop", "Dropout：训练时随机屏蔽神经元，减少过拟合。", "随机失活有正则化作用，推理时要关掉。"),
        ("norm", "Batch normalization：利用一个小批量的均值和方差对激活做标准化。"),
        ("adam", "Adam 优化器：分别跟踪梯度的一阶矩和二阶矩估计。", "动量配上逐参数自适应步长。", "开头几步别忘了偏差修正。"),
        ("sgd", "Stochastic gradient descent uses noisy updates from small batches."),
        ("ce", "交叉熵：分类任务可将 log-softmax 与负对数似然结合。"),
        ("res", "Residual connections allow gradients to flow through an identity shortcut."),
        ("relu", "ReLU：负半轴输出零，可能导致部分神经元一直不更新。"),
    ],
    "概率论与数理统计": [
        ("bayes", "贝叶斯公式：P(A|B) = P(B|A)P(A)/P(B)，从似然和先验得到后验概率。", "已知检测阳性，反推患病的概率。", "低基率下要警惕假阳性。"),
        ("cond", "条件概率：事件 B 已发生，缩小样本空间，再算事件 A 所占的比例。"),
        ("ind", "独立事件：P(A∩B) = P(A)P(B)，知道一个事件不会改变另一个的概率。"),
        ("mean", "数学期望：给随机变量的取值按概率加权，写成 E[X]。"),
        ("variance", "方差：Var(X) = E[X²] − E[X]²，衡量相对均值的离散程度。"),
        ("normal", "Normal distribution：钟形曲线由均值 μ 与标准差 σ 决定。"),
        ("clt", "中心极限定理：独立同分布且方差有限时，标准化的样本和趋于正态分布。", "很多小扰动相加会逐渐呈现钟形。"),
        ("lln", "大数定律：样本均值逐渐逼近期望，别和极限分布混淆。"),
        ("markov", "Markov chains：给定当前状态，下一步的条件分布与过去无关。"),
        ("pois", "Poisson process：不相交时段内的计数相互独立，强度用 λ 表示。"),
        ("mle", "最大似然估计：固定观测数据，选择让似然最大的参数。"),
    ],
    "微积分与多元函数": [
        ("chain", "链式法则：复合函数求导，先对外层函数求导再乘以内层导数，别漏掉最后一项。", "从外往里剥洋葱，每一层都要乘。"),
        ("partial", "偏导数：∂f/∂x 表示固定其余变量，只沿 x 轴变化的速率。"),
        ("grad", "梯度向量：∇f 指向函数值局部上升最快的方向，各分量是偏导数。"),
        ("integral", "定积分：∫₀¹ x² dx 可以用原函数在两端之差来计算。"),
        ("parts", "分部积分：∫ u dv = uv − ∫ v du，来自乘积求导公式。"),
        ("limit", "极限定义：任给 ε > 0，找到足够小的 δ 来控制函数值与目标的误差。"),
        ("tay", "Taylor series approximate a smooth function locally by matching successive derivatives.", "泰勒展开在中心附近用多项式逼近函数。"),
        ("lh", "洛必达法则：零比零型极限在满足条件时可以转化为导数之比。"),
        ("prod", "乘积法则：两个函数相乘，分别求导再相加。"),
        ("direction", "方向导数：将梯度投影到给定的单位向量。"),
        ("sum", "无穷级数：几何级数 ∑ rⁿ 在绝对值小于一时收敛。"),
    ],
    "操作系统 · 进程与内存": [
        ("dead", "死锁：四个必要条件是互斥、占有且等待、不可抢占和循环等待。", "大家手里都捏着资源，又在等别人松手。", "哲学家晚餐里按序拿筷子可以打破环路。"),
        ("page", "Page fault：访问的虚拟页未映射时触发缺页异常，可能需要从磁盘调页。"),
        ("sched", "Round-robin scheduling：就绪队列轮流分配时间片，时间片到期后进队尾。"),
        ("ctx", "Context switch：切换进程要保存寄存器和程序计数器，再恢复下一个进程的现场。"),
        ("cow", "Copy-on-write：fork 后父子进程先共享物理页，写入时才复制。"),
        ("mutex", "Mutex：保护临界区，避免多个线程同时修改共享数据。"),
        ("sem", "Semaphores count available resources and coordinate producers with consumers."),
        ("tlb", "TLB：缓存虚拟页到物理页的地址翻译，减少访问页表的次数。"),
        ("lru", "LRU 页面置换：缓存满了淘汰最近最少使用的页。"),
        ("cache", "CPU cache：通过时间和空间局部性减少访问主存的等待。"),
        ("priority", "优先级反转：高优先级线程被拿着互斥锁的低优先级线程阻塞。"),
        ("fifo", "FIFO：按进入内存的顺序淘汰页面，可能出现 Belady 异常。"),
    ],
    "学习算法与系统专题": [
        ("fsrs", "FSRS-6：用稳定性与难度刻画记忆，并根据目标保持率计算下一次复习间隔。", "记忆调度器按每次评分调整排期。", "考前想起蓝鲸曲线就去看可提取性。"),
        ("old", "FSRS-5：旧版调度器同样使用稳定性估计。"),
        ("eb", "遗忘曲线：记忆保持量随时间下降，早期遗忘更快。"),
        ("redis", "键值数据库：Redis 以 KV 形式存储数据，也可以充当应用缓存。"),
        ("proxy", "Web caching avoids repeated transfers of the same response."),
        ("http", "HTTP Cache-Control 设置资源的新鲜期，并指示缓存如何重新验证。"),
        ("dim", "线性映射：输入维度 d_k 不必等于输出维度 d_v。"),
        ("search", "倒排索引：将词映射到包含它的文档列表，便于快速查找。"),
        ("rrf", "Reciprocal rank fusion combines rankings from multiple retrievers."),
        ("graph", "有向无环图：沿反向边能找到某个节点的全部先修概念。"),
    ],
}

# Each of the 50 questions has one intended anchor. The last two exercise
# private data; reverse-user denials are checked separately, never scored as hits.
QUESTIONS = [
    ("KV Cache", "kv"),
    ("kv-cache 如何避免重复计算", "kv"),
    ("√d_k", "scale"),
    (r"为什么要除以 \sqrt{d_k}？", "scale"),
    ("Softmax饱和", "sat"),
    ("怎么屏蔽未来位置", "mask"),
    ("ＲｏＰＥ 相对距离", "pos"),
    ("键值缓存是怎么随上下文增长的", "kv"),
    ("旧账本", "kv"),
    ("反向传播", "back"),
    ("back-propagation", "back"),
    ("gradient vanishes", "vanish"),
    ("clipping gradients", "clip"),
    ("随机失活", "drop"),
    ("BATCH-NORMALIZATION", "norm"),
    ("偏差修正", "adam"),
    ("residual connection", "res"),
    ("P(A|B)", "bayes"),
    ("假阳性和基率有啥关系", "bayes"),
    ("已知 B 发生怎么求 A 的概率", "cond"),
    ("P(A∩B)", "ind"),
    ("Var(X)", "variance"),
    ("normal distributions", "normal"),
    ("独立同分布的和为什么趋于正态", "clt"),
    ("Markov chain", "markov"),
    ("Poisson processes", "pois"),
    ("链式法则", "chain"),
    ("剥洋葱求导", "chain"),
    ("∂f/∂x", "partial"),
    ("∇f", "grad"),
    ("∫₀¹ x² dx", "integral"),
    ("分部积分公式怎么来的", "parts"),
    ("epsilon δ 极限", "limit"),
    ("Taylor derivative", "tay"),
    ("零比零怎么办", "lh"),
    ("∑ rⁿ", "sum"),
    ("死锁四个条件", "dead"),
    ("按序拿筷子", "dead"),
    ("page faults", "page"),
    ("round robin scheduler", "sched"),
    ("context switches", "ctx"),
    ("copy on write", "cow"),
    ("semaphore", "sem"),
    ("线程优先级反转 priority inversoin", "priority"),
    ("FSRS6", "fsrs"),
    ("fsrs-6 复习间隔", "fsrs"),
    ("蓝鲸曲线", "fsrs"),
    ("reciprocal rankings", "rrf"),
    ("Amberfolio", "private-a"),
    ("Violetfolio", "private-b"),
]


def seed(conn):
    db.init_db(conn)
    for uid in ("A", "B"):
        db.ensure_user(conn, uid)
    for number, (title, lessons) in enumerate(COURSES.items()):
        text = "\n".join(f"[{30*i}-{30*i+30}] {lesson[1]}" for i, lesson in enumerate(lessons))
        atoms = courses.compile_atoms(text)
        source_id = f"course-{number}"
        conn.execute("INSERT INTO sources(id,kind,title,origin,atoms_json) VALUES (?,?,?,?,?)",
                     (source_id, "course", title, "provided", json.dumps(atoms, ensure_ascii=False)))
        for (label, _, *edits), atom in zip(lessons, atoms, strict=True):
            for uid in ("A", "B"):
                body = edits[0] if uid == "A" and edits else atom["body"]
                margin = edits[1] if uid == "A" and len(edits) > 1 else ""
                annotations = [{"id": "l1", "quote": body[:3], "text": margin}] if margin else []
                conn.execute(
                    "INSERT INTO nodes(id,user_id,source_id,ordinal,concept_key,body,start_sec,end_sec,"
                    "annotations_json,next_review_at) VALUES (?,?,?,?,?,?,?,?,?,?)",
                    (label if uid == "A" else "B-" + label, uid, source_id, atom["ordinal"],
                     atom["concept_key"], body, atom["start_sec"], atom["end_sec"],
                     json.dumps(annotations, ensure_ascii=False), db.fmt(db.now())))
    for uid, word in (("A", "Amberfolio"), ("B", "Violetfolio")):
        label = "private-" + uid.lower()
        body = f"{word} 我的期末考错题本"
        conn.execute("INSERT INTO sources(id,kind,title,origin,atoms_json) VALUES (?,?,?,?,?)",
                     (label, "markdown", "复习提纲", "provided", json.dumps(courses.compile_atoms(body))))
        conn.execute("INSERT INTO nodes(id,user_id,source_id,ordinal,concept_key,body,next_review_at)"
                     " VALUES (?,?,?,0,?,?,?)", (label, uid, label, body.casefold(), body, db.fmt(db.now())))


# Frozen lumina/explore.py at 88d01bf, search renamed to baseline.
def tokens(text: str) -> list[str]:
    normalized = unicodedata.normalize("NFKC", text or "").casefold()
    result: list[str] = []
    buffer: list[str] = []
    for char in normalized:
        if "一" <= char <= "鿿" or "㐀" <= char <= "䶿":
            if buffer:
                result.append("".join(buffer))
                buffer = []
            result.append(char)
        elif char.isalnum():
            buffer.append(char)
        elif buffer:
            result.append("".join(buffer))
            buffer = []
    if buffer:
        result.append("".join(buffer))
    return result


def _phrase(text: str) -> str:
    return unicodedata.normalize("NFKC", text or "").casefold().strip()


def _build_index(conn, user_id: str):
    rows = conn.execute(
        "SELECT n.*, s.title AS source_title, s.atoms_json AS source_atoms"
        " FROM nodes n JOIN sources s ON s.id=n.source_id WHERE n.user_id=?",
        (user_id,),
    ).fetchall()
    by_id: dict[str, object] = {}
    postings: dict[str, list[tuple[str, str, int]]] = {}
    norms: dict[tuple[str, str], float] = {}
    texts: dict[tuple[str, str], str] = {}
    for row in rows:
        by_id[row["id"]] = row
        atoms = {atom["ordinal"]: atom for atom in json.loads(row["source_atoms"])}
        atom = atoms.get(row["ordinal"])
        source_text = f"{row['source_title']}\n{atom['body']}" if atom else row["source_title"]
        annotations = "\n".join(item.get("text", "") for item in json.loads(row["annotations_json"]))
        for channel, text in (("source", source_text), ("node", f"{row['body']}\n{annotations}")):
            counts: dict[str, int] = {}
            for token in tokens(text):
                counts[token] = counts.get(token, 0) + 1
            norms[(row["id"], channel)] = math.sqrt(sum(c * c for c in counts.values())) or 1.0
            texts[(row["id"], channel)] = text
            for token, count in counts.items():
                postings.setdefault(token, []).append((row["id"], channel, count))
    return by_id, postings, norms, texts


def _snippet(text: str, query: str) -> str:
    low = text.casefold()
    index = low.find(query.casefold())
    if index < 0:
        for token in sorted(set(tokens(query)), key=len, reverse=True):
            index = low.find(token)
            if index >= 0:
                break
    if index < 0:
        return text.strip()[:80]
    return text[max(0, index - 24): index + len(query) + 48].strip()


def baseline(conn, user_id: str, query: str, limit: int) -> list[dict]:
    query = query.strip()
    query_tokens = tokens(query)
    if not query_tokens:
        return []
    term_set = set(query_tokens)
    by_id, postings, norms, texts = _build_index(conn, user_id)
    scores: dict[tuple[str, str], float] = {}
    for term in term_set:
        for node_id, channel, count in postings.get(term, []):
            scores[(node_id, channel)] = scores.get((node_id, channel), 0.0) + count
    phrase = _phrase(query)
    best: dict[str, dict] = {}
    for (node_id, channel), dot in scores.items():
        text = texts[(node_id, channel)]
        cosine = dot / (math.sqrt(len(term_set)) * norms[(node_id, channel)])
        hit = 1.0 if phrase in _phrase(text) else 0.0
        score = round(0.6 * hit + 0.4 * cosine, 6)
        current = best.get(node_id)
        if current is None or score > current["score"] or (
            score == current["score"] and channel == "node" and current["channel"] != "node"
        ):
            best[node_id] = {"channel": channel, "score": score, "snippet": _snippet(text, query)}
    hits = []
    for node_id, found in best.items():
        row = by_id[node_id]
        hits.append({
            "source_id": row["source_id"],
            "node_id": node_id,
            "start_sec": row["start_sec"],
            "channel": found["channel"],
            "score": found["score"],
            "snippet": found["snippet"],
        })
    hits.sort(key=lambda hit: (-hit["score"], hit["node_id"]))
    return hits[:limit]


def evaluate(conn, search):
    anchors = {r["id"]: (r["user_id"], r["source_id"], r["start_sec"])
               for r in conn.execute("SELECT id,user_id,source_id,start_sec FROM nodes")}
    assert len(QUESTIONS) == len(dict(QUESTIONS)) == 50
    for uid, keyword in (("A", "Violetfolio"), ("B", "Amberfolio"), ("B", "backpropagation")):
        assert search(conn, uid, keyword, 100) == [], (uid, keyword)
    for keyword in ("旧账本", "随机失活", "蓝鲸曲线"):
        # Common characters can retrieve unrelated text. No private phrase may appear.
        foreign = search(conn, "B", keyword, 100)
        assert all(anchors[h["node_id"]][0] == "B" and keyword not in h["snippet"] for h in foreign)
    for keyword, channel in (("KV Cache", "source"), ("√d_k", "source"), ("偏差修正", "node"),
                             ("旧账本", "node"), ("随机失活", "node"), ("蓝鲸曲线", "node")):
        hit = search(conn, "A", keyword, 1)[0]
        assert hit["node_id"] == dict(QUESTIONS)[keyword] and hit["channel"] == channel, keyword
    samples, results = [], []
    for trial in range(6):  # one warm-up pass, five measured passes
        measured = []
        for query, target in QUESTIONS:
            uid = anchors[target][0]
            start = perf_counter_ns()
            hits = search(conn, uid, query, 20)
            elapsed = (perf_counter_ns() - start) / 1e6
            if trial:
                samples.append(elapsed)
            for h in hits:
                assert anchors[h["node_id"]] == (uid, h["source_id"], h["start_sec"])
            top = [h["node_id"] for h in hits[:5]]
            rank = top.index(target) + 1 if target in top else 0
            measured.append((rank, hits[0]["node_id"] if hits else "—"))
        assert not trial or measured == results, "ranking varied between passes"
        results = measured
    ranks = [r for r, _ in results]
    metrics = (ranks.count(1) / len(ranks), sum(0 < r <= 3 for r in ranks) / len(ranks),
               sum(1 / r for r in ranks if r) / len(ranks), sorted(samples)[math.ceil(.95 * len(samples)) - 1])
    return results, metrics


def main():
    os.environ.pop("OPENAI_EMBEDDING_MODEL", None)
    with closing(db.connect(":memory:")) as conn:
        seed(conn)
        print(f"{len(COURSES)} courses, {sum(map(len, COURSES.values()))} shared atoms, 2 private notes")
        old, before = evaluate(conn, baseline)
        new, after = evaluate(conn, explore.search)
    print("| # | Query | Target | Old rank | New rank | Old top | New top |")
    print("|--:|---|---|--:|--:|---|---|")
    for i, ((query, target), a, b) in enumerate(zip(QUESTIONS, old, new, strict=True), 1):
        query = query.replace("|", r"\|")
        print(f"| {i} | {query} | {target} | {a[0] or '—'} | {b[0] or '—'} | {a[1]} | {b[1]} |")
    print("Engine     Recall@1  Recall@3  MRR@5   P95(ms)")
    for name, (r1, r3, mrr, p95) in (("baseline", before), ("BM25+", after)):
        print(f"{name:10} {r1:.2%}    {r3:.2%}    {mrr:.4f}  {p95:.3f}")
    if after[1] - before[1] < .05 or after[2] - before[2] < .05 or after[3] >= 15:
        raise SystemExit("FAIL: require +0.05 Recall@3 and MRR@5, P95 < 15 ms")
    print("PASS: ranking, anchors, tenant isolation and offline latency")


if __name__ == "__main__":
    main()
