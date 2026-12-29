#!/usr/bin/env python3
"""Paired simulation over live Lumina HTTP endpoints. Run with uv run python scripts/bench_cognitive_diff.py."""

from __future__ import annotations

import os
import socket
import sys
import tempfile
import threading
import time
from collections import Counter
from contextlib import contextmanager
from dataclasses import dataclass
from datetime import datetime, timedelta
from pathlib import Path
from statistics import mean
from unittest.mock import patch

import httpx
import uvicorn

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from lumina import db
from lumina.app import create_app


# Inputs and human-assigned labels. A blank key denotes purely social content.
# Each long subtitle cue summarizes a section; these are constructed lessons, not scraped transcripts.
@dataclass(frozen=True)
class Section:
    seconds: int
    key: str
    body: str
    needs: tuple[str, ...] = ()
    implicit: bool = False


COURSES = [
    ("线性代数与矩阵", "text", [
        Section(40, "", "开场白：大家好，欢迎来到本课程！"),
        Section(400, "向量", "把速度写成坐标列，对应分量相加得到合速度。", ("实数运算",)),
        Section(460, "点积", "对应分量乘积求和，除以两向量长度的乘积得到夹角余弦。", ("平方根",)),
        Section(560, "矩阵乘法", "先做 B 再做 A，复合变换的第 j 列是 A 作用在 B 的第 j 列上。", ("函数复合",)),
        Section(20, "", "过渡：休息一下。"),
        Section(370, "转置", "交换行列。乘积的转置要颠倒因子的顺序。"),
        Section(510, "正交投影", "最小二乘解的残差与列空间正交，据此建立正规方程。", ("线性方程组",)),
        Section(540, "特征向量", "寻找只被缩放的非零方向，将问题化成齐次方程。", ("线性方程组",)),
        Section(660, "奇异值分解", "从转置矩阵与自身的乘积求主方向，保留最大奇异值构造低秩近似。"),
        Section(40, "", "谢谢大家，记得一键三连！"),
    ]),
    ("概率论与信息熵", "srt", [
        Section(50, "", "各位同学好，欢迎回来！"),
        Section(260, "点积", "复习两列数逐项相乘再求和，给加权平均做准备。"),
        Section(430, "概率分布", "把样本空间分割为互斥事件，各块概率之和为一。", ("集合运算",)),
        Section(470, "条件概率", "已知 B 发生，将交集的概率除以 B 的正概率。", ("集合运算",)),
        Section(480, "贝叶斯公式", "用似然乘先验，再按全概率归一化计算后验。"),
        Section(30, "", "过渡段：休息一下。"),
        Section(460, "期望", "基于前面讲的点积，将取值与概率分别排成向量，计算加权平均。", ("点积",), True),
        Section(440, "方差", "基于向量，把离均差平方的加权和写成加权范数的平方。", ("向量",), True),
        Section(610, "信息熵", "一次事件的信息量是其概率的负对数，取期望得到熵。", ("对数",)),
        Section(620, "交叉熵", "用真实分布加权模型给出的负对数概率，比较两个预测器。", ("对数",)),
        Section(50, "", "感谢观看，点赞投币收藏！"),
    ]),
    ("深度学习与 Transformer", "vtt", [
        Section(45, "", "大家好，欢迎收看本期视频！"),
        Section(315, "矩阵乘法", "重温批量样本右乘权重矩阵的维度约束。"),
        Section(430, "梯度", "大家好，今天把每个参数的偏导排成向量，用负梯度方向更新。", ("偏导数",)),
        Section(440, "链式法则", "复合函数沿路径逐段求导相乘，分叉处累加。", ("函数复合",)),
        Section(510, "反向传播", "基于前面讲的转置，把输出端的梯度乘上权重矩阵的转置传回输入端。", ("转置",), True),
        Section(30, "", "休息一下。"),
        Section(400, "softmax", "先减去最大分量再指数归一化，可防止溢出。", ("概率分布",)),
        Section(300, "交叉熵", "重温真实分布下的平均负对数概率。"),
        Section(630, "自注意力", "将查询与键的点积除以键维度的平方根，归一化后加权求和值向量。", ("点积", "转置")),
        Section(535, "多头注意力", "基于矩阵乘法，将各头输出拼接后再投影。", ("矩阵乘法",), True),
        Section(470, "位置编码", "用不同频率的正弦和余弦区分词序。", ("三角函数",)),
        Section(380, "层归一化", "基于方差，在每个词的特征维上中心化并调整尺度。", ("方差",), True),
        Section(570, "kv cache", "自回归推理保留历史键和值，逐层计算随序列长度增加的显存占用。"),
        Section(45, "", "谢谢大家，下节课见！"),
    ]),
]

MATH = set("实数运算 平方根 函数复合 线性方程组 集合运算 对数 偏导数 三角函数 向量 点积 矩阵乘法 转置 正交投影 特征向量 概率分布 条件概率 期望 方差 链式法则".split())
PROFILES = {
    "零基础新手": (set(), set()),
    "数学转行者": (MATH - {"线性方程组", "三角函数"}, {"线性方程组", "三角函数", "信息熵"}),
    "二刷冲刺者": ((MATH | set("贝叶斯公式 信息熵 交叉熵 梯度 反向传播 softmax 自注意力".split())) - {"方差"}, {"多头注意力"}),
}
HARD = {"点积", "奇异值分解", "信息熵", "交叉熵", "方差", "多头注意力", "位置编码"}
LAPSES = {"奇异值分解", "交叉熵", "多头注意力"}
TOTAL = sum(s.seconds for _, _, course in COURSES for s in course)
TARGETS = {s.key for _, _, course in COURSES for s in course if s.key}
EPOCH = datetime(2026, 1, 15, 9)
FIRST_SECONDS, REVIEW_SECONDS = 10, 20


class Clock:
    day = 0

    def __call__(self):
        return EPOCH + timedelta(days=self.day)


def payload(index, title, fmt, sections):
    def stamp(t):
        sep = "," if fmt == "srt" else "."
        return f"{t//3600:02}:{t//60%60:02}:{t%60:02}{sep}000"

    blocks, manual, start = [], {}, 0
    for i, s in enumerate(sections):
        end = start + s.seconds
        body = f"{s.key}：{s.body}" if s.key else s.body
        if fmt == "text":
            blocks.append(f"[{start}-{end}] {body}")
        else:
            number = f"{i+1}\n" if fmt == "srt" else ""
            blocks.append(f"{number}{stamp(start)} --> {stamp(end)}\n{body}")
        if s.needs and not s.implicit:
            manual[str(i)] = list(s.needs)
        start = end
    text = ("WEBVTT\n\n" if fmt == "vtt" else "") + "\n\n".join(blocks)
    return dict(kind="course", title=title, text=text, requires=manual, url=f"https://courses.example.org/{index}")


@contextmanager
def service():
    """Only the UTC clock and adapter configuration are controlled. No route or FSRS mocks."""
    with (tempfile.TemporaryDirectory() as tmp, patch.dict(os.environ, LUMINA_DB=f"{tmp}/bench.sqlite3"),
          socket.socket() as sock):
        for key in ("LUMINA_SUBTITLE_ENDPOINT", "LUMINA_BILIBILI_PUBLIC_META", "LUMINA_DATABASE_URL", "LUMINA_JWT_SECRET"):
            os.environ.pop(key, None)
        sock.bind(("127.0.0.1", 0))
        server = uvicorn.Server(uvicorn.Config(create_app(), log_level="error", ws="none"))
        thread = threading.Thread(target=server.run, kwargs={"sockets": [sock]}, daemon=True)
        thread.start()
        try:
            until = time.monotonic() + 10
            while not server.started:
                if not thread.is_alive() or time.monotonic() > until:
                    raise RuntimeError("benchmark server unavailable")
                time.sleep(.01)
            with httpx.Client(base_url=f"http://127.0.0.1:{sock.getsockname()[1]}", trust_env=False) as client:
                assert client.get("/health").raise_for_status().json().get("ok") is True
                yield client
        finally:
            server.should_exit = True
            thread.join(timeout=10)
            assert not thread.is_alive()


def simulate(client, clock, profile, uid, smart, review, cold_cache=False):
    def api(path, body=None):
        response = client.get(path) if body is None else client.post(path, json=body)
        response.raise_for_status()
        return response.json()

    def rate(node_id, rating):
        result = api(f"/reviews/{node_id}/rate", {"rating": rating})
        assert result["rating"] == rating
        return result["node"]

    def snapshot():
        graph = api("/graph")
        values = {n["node_id"]: n["retrievability"] for n in graph["nodes"]}
        return mean(values[nid] for nid in cards)

    client.headers["X-User-Id"] = uid
    solid, stale = PROFILES[profile]
    assert not solid & stale
    mastered, cards, metrics = solid.copy(), {}, Counter()
    # Historical ratings constitute the profile and are outside the measured cycle.
    for keys, age, score in ((stale, 10, 3), (solid, 1, 4)):
        if keys:
            clock.day = -age
            notes = "\n\n".join(f"## {key}\n已学过的概念。" for key in sorted(keys))
            prior = api("/sources", {"kind": "markdown", "text": notes})
            assert {n["concept_key"] for n in prior["nodes"]} == keys
            for node in prior["nodes"]:
                rate(node["node_id"], score)
    clock.day = 0
    for index, (title, fmt, sections) in enumerate(COURSES):
        src = api("/sources", payload(index, title, fmt, sections))
        assert src["compiled"] and src["cache_hit"] == (not cold_cache)
        prefix = "/sources/" + src["source_id"]
        nodes = src["nodes"]
        assert len(nodes) == len(sections)
        if cold_cache:
            example = nodes[(3, 6, 4)[index]]
            print(title, fmt, len(nodes), nodes[-1]["end_sec"], "s",
                  example["start_sec"], example["end_sec"], example["body"])

        # Gold sets derive only from the lesson labels, profile and submitted day-zero grades.
        truth = {k for s in sections for k in s.needs} - mastered
        check = api(prefix + "/preflight")
        gaps = {g["concept_key"] for g in check["gaps"]}
        warm = {w["concept_key"] for w in check["warmup"]}
        seconds = sum(w["seconds"] for w in check["warmup"])
        assert gaps == truth and warm <= truth and len(warm) == min(3, len(truth))
        assert seconds == (60 if truth else 0)
        assert all(w["seconds"] == 60 // len(warm) and w["hint"] for w in check["warmup"])
        if not smart and not review:
            print("  ", title, "warmup", sorted(warm), "uncovered", sorted(truth - warm))
        metrics.update(gaps=len(truth), hits=len(warm), warmup=seconds)
        graph = api("/graph")
        destinations = {n["node_id"]: n["ordinal"] for n in nodes}
        edges = {(destinations[e["to_id"]], e["prereq_key"]) for e in graph["edges"] if e["to_id"] in destinations}
        assert edges == {(i, k) for i, s in enumerate(sections) for k in s.needs}
        if cold_cache:
            ids = {n["node_id"]: n["source_id"] for n in graph["nodes"]}
            cross = [e for e in graph["edges"] if e["from_id"] and ids[e["from_id"]] != ids[e["to_id"]]]
            assert len(cross) == (0, 2, 8)[index]
            print("  prerequisites", sorted(edges), "cross-course resolved so far", len(cross))

        full = api(prefix + "/plan")
        assert full["playback_mode"] == "full" and not full["skip_ranges"]
        assert full == api(prefix + "/plan?playback_mode=full")
        assert [i["node_id"] for i in full["items"]] == list(destinations)
        optional = api(prefix + "/plan?playback_mode=smart_skip")
        skips = {r["node_id"]: r for r in optional["skip_ranges"]}
        assert len(skips) == len(optional["skip_ranges"])
        assert [i["node_id"] for i in optional["items"]] == [nid for nid in destinations if nid not in skips]
        start = 0
        for node, item, s in zip(nodes, full["items"], sections, strict=True):
            nid, end = node["node_id"], start + s.seconds
            assert (item["start_sec"], item["end_sec"]) == (start, end)
            assert item["is_filler"] == (not s.key) and (not s.key or s.key == node["concept_key"])
            redundant = not s.key or s.key in mastered
            if nid in skips:
                skip = skips[nid]
                assert (skip["start_sec"], skip["end_sec"]) == (start, end)
                assert redundant, ("core content skipped", title, s.key)
                assert ("闲聊/过渡段" in skip["reason"]) == (not s.key)
                if s.key:
                    match = next(n for n in graph["nodes"] if n["node_id"] == skip["matched_node_id"])
                    assert match["concept_key"] == s.key and match["health"] == "solid"
                metrics.update(skips=1, correct=int(redundant), saved=end-start, chatter=(end-start) if not s.key else 0)
            assert (nid in skips) == redundant
            if not smart or nid not in skips:
                metrics["watch"] += end - start
            start = end
        # One initial self-test per distinct new concept. Repeated coverage gives no free rating.
        for node, s in zip(nodes, sections):
            if s.key and s.key not in solid and s.key not in cards.values():
                assert node["node_id"] not in skips
                grade = 2 if s.key in HARD else 3
                rate(node["node_id"], grade)
                cards[node["node_id"]] = s.key
                if grade == 3:
                    mastered.add(s.key)
    assert set(cards.values()) == TARGETS - solid
    assert metrics["watch"] == TOTAL - (metrics["saved"] if smart else 0)
    metrics["cards"] = len(cards)
    baseline = api("/reviews/summary?days=60")["review_count"]
    assert baseline == len(solid) + len(stale) + len(cards)
    repetitions = Counter()
    for today in range(1, 31):
        clock.day = today
        if today in (1, 3, 7, 14, 21, 30):
            metrics[f"R{today}"] = snapshot()  # before any same-day reviews
        if review and today < 30:
            due = api("/reviews/due?limit=100")["items"]
            assert len(due) < 100
            for node in due:
                nid = node["node_id"]
                if nid in cards:
                    lapse = cards[nid] in LAPSES and not repetitions[nid]
                    rate(nid, 1 if lapse else 3)
                    repetitions[nid] += 1
    metrics["reviews"] = repetitions.total()
    if review:
        assert set(repetitions) == set(cards)
    assert api("/reviews/summary?days=60")["review_count"] == baseline + metrics["reviews"]
    metrics["seconds"] = metrics["watch"] + metrics["warmup"] + len(cards)*FIRST_SECONDS + metrics["reviews"]*REVIEW_SECONDS
    return metrics


def main():
    assert TOTAL == 12600
    clock = Clock()
    with service() as client, patch.object(db, "now", clock):
        for i, name in enumerate(PROFILES):
            print("\n", name)
            base = simulate(client, clock, name, f"full-{i}", False, False, cold_cache=i == 0)
            full = simulate(client, clock, name, f"full-fsrs-{i}", False, True)
            smart = simulate(client, clock, name, f"smart-fsrs-{i}", True, True)
            for key in ("saved", "skips", "gaps", "hits", "cards", "warmup"):
                assert base[key] == smart[key] == full[key]
            assert base["watch"] == full["watch"] == TOTAL
            assert full["reviews"] == smart["reviews"] > 0
            for d in (7, 30):
                assert full[f"R{d}"] == smart[f"R{d}"] > base[f"R{d}"]
            for label, m in (("full/no review", base), ("full/FSRS", full), ("smart/FSRS", smart)):
                curve = " ".join(f"D{d}={m[f'R{d}']:.2%}" for d in (1, 3, 7, 14, 21, 30))
                gain = m["R30"] / base["R30"] * base["seconds"] / m["seconds"]
                print(f"  {label:16} {curve} | {m['reviews']} reviews, {m['seconds']}s, {gain:.3f}x")
            print(f"  {smart['cards']} new, preflight {smart['hits']}/{smart['gaps']}"
                  f" ({smart['hits']/smart['gaps']:.2%}) in {smart['warmup']}s,"
                  f" watch {smart['watch']}s, saved {smart['saved']}s ({smart['saved']/TOTAL:.2%}),"
                  f" chatter {smart['chatter']}s, precision {smart['correct']}/{smart['skips']}, core skipped 0")
            slower = smart["seconds"] + (60 - REVIEW_SECONDS) * smart["reviews"]
            print(f"  smart/FSRS with 60s per review: {smart['R30']/base['R30']*base['seconds']/slower:.3f}x")
    print("\nPASS | live HTTP, simulated clock and ratings, predicted retention only")


if __name__ == "__main__":
    main()
