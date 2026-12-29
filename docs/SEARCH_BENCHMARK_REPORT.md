# 全局 AI 索引窗 · 中英 STEM 检索评测

2026-12-13 在本机离线运行。**首位命中从 45/50 提升到 50/50，前 3 位命中从 46/50 提升到 50/50**。改进集中在英文词形、复合词与版本号。这个小型题库用于开发和回归验证，题目和材料均为人工编写，未使用线上搜索日志，满分不代表新课程上的准确率。

| 检索引擎 | Recall@1 | Recall@3 | MRR@5 | P95（ms） |
|---|---:|---:|---:|---:|
| `88d01bf` 连续短语 + 词频余弦 | 90.00% | 92.00% | 0.9067 | 1.471 |
| BM25+、中文二元组、概念和短语加权 | 100.00% | 100.00% | 1.0000 | 1.186 |
| 变化 | +10 个百分点 | +8 个百分点 | +0.0933 | −0.285 |

另用相同数据和题目在临时文件库启动独立 uvicorn 进程，`httpx` 通过 `127.0.0.1` 串行请求 `GET /search`。六轮首位节点及来源、时间锚点均正确，去掉预热轮后 250 次请求的 **HTTP P95 为 3.435 ms**，含响应 JSON 解码。这次补充实测独立于上表的引擎计时。

## 复现与计分

在项目根目录运行以下命令。实测环境为 Apple M6、macOS 27.0.1 arm64、Python 3.14.7、SQLite 3.53.1。

```bash
uv run pytest -q
uv run python scripts/verify_e2e_live.py
uv run python scripts/bench_search_quality.py
```

- [评测脚本](../scripts/bench_search_quality.py) 内置 `88d01bf` 的原检索函数，入口改名为 `baseline`。本次另从 Git 读取该提交，逐题核对了前 20 条完整结果，50 题均一致。脚本本身无需 Git 历史，启动时关闭嵌入开关。
- 六门课覆盖 Transformer、神经网络训练、概率统计、微积分、操作系统和学习算法。`courses.compile_atoms` 编译 63 个有时间的原始字幕片段。A 和 B 共享原文，各有独立节点和一份无时间的私人资料。A 另有 12 处正文改写、5 条 L1。每人可检索 64 个节点、128 路文本。干扰项包括 CPU 与 Web 缓存、FSRS-5、不同位置的 `d_k` 及多种梯度算法。
- 50 个唯一查询各指定一个目标节点。前 49 题由 A 查询，第 50 题由 B 查询。Recall@k 取目标出现在前 k 位的题数除以 50。MRR@5 对前五名内的目标取排名倒数，其余记 0，再对 50 题取均值。逐条核验用户、`source_id` 和 `start_sec`，另查 6 个指定通道和 6 个跨用户反查，反查不计入召回率。
- 两种算法顺序读取同一个内存 SQLite 库，`limit=20`。每种算法预热 50 题一轮，再测五轮，核对每轮首位节点和目标名次一致。`perf_counter_ns` 包含 SQL、分词、建索引、排序、摘录，排除建库、校验、HTTP 和向量服务。P95 取 250 次升序用时的第 238 个值。脚本要求 Recall@3 和 MRR@5 各提升至少 0.05，且新引擎 P95 低于 15 ms。延迟受设备和负载影响。
- 89 项 pytest 通过，其中 62 项原有测试、27 项[新增检索测试](../tests/test_search_quality.py)。实机 E2E 六组闭环通过，143 项断言零失败。数据库仍为原五表，`lumina/explore.py` 从 146 行增至 166 行，`lumina/*.py` 共 1,500 行。字幕地址校验保持原样。

## 为什么名次改变

| 查询 | 旧结果及原因 | 新结果及原因 |
|---|---|---|
| `back-propagation` | 改写笔记写作 `backpropagation`，拆开的两个词都没命中 | 连字符相邻词同时生成合写形式，命中 `node` 第 1 位 |
| `gradient vanishes` | 只匹配 `gradient`，随机梯度下降排首位，目标未进前五 | `vanishes / vanishing` 和 `gradient / gradients` 分别归一，梯度消失排首位 |
| `clipping gradients` | 残差连接中的复数 `gradients` 干扰，梯度裁剪排第 3 | 词形归一、低频词和概念权重共同让梯度裁剪排第 1 |
| `semaphore` | 字幕中只有复数 `Semaphores`，无匹配 | 单复数归一后排第 1 |
| `FSRS6` | 旧分词把字母和数字连成一个词，未匹配字幕中的 `FSRS-6` | 版本号与字母拆开，区分 `FSRS-5`，命中 `source` 第 1 位 |

中文和公式题大多在基线中已有正确首位。额外测试用 `√𝒅_𝒌`、`\sqrt{d_{k}}` 和 `sqrt(dₖ)` 对照仅有 `d_k` 的干扰项，用 `链 式 法 则`、`KVCACHE` 对照常规写法。开发中第 20 题曾把独立事件排在条件概率前面，原因是公式中 A、B 重复出现。将标题加权应用到每个匹配的概念词后，长问句中的“概率”也能获得加权。

## 评分、摘录与外部数据边界

[检索实现](../lumina/explore.py) 先用 `user_id` 筛选节点，再按来源读取原子，每个来源每次请求解码一次。`source` 对应标题和原始字幕，`node` 对应现有正文和 L1 文本。查询期间仅保留相关词的词频及原文偏移。口述评分仍沿用逐字分词。检索对连续汉字取相邻二元组，单字查询可匹配词中单字。英文做兼容字符归一、大小写折叠和轻量词干处理，数学符号如 `√`、`∂`、`∇` 映射到对应名称。

每路视为一份文档。令 N 为当前用户的文档数，df 为命中文档数，tf 为文档内词频，L 为文档词数，avgL 为平均词数。只对实际出现的查询词求和。

```text
IDF = ln((N + 1) / (df + 0.5))
K = 1.2 × (0.25 + 0.75 × L / avgL)
词贡献 = IDF × (0.5 + 2.2 × tf / (tf + K)) × 概念系数
原分 = Σ词贡献 × 短语系数
score = 原分 / (原分 + 语料中出现的不同查询词的 IDF 之和)
```

概念键包含该词时系数为 1.6，规范化文本包含连续查询短语时系数为 2.5，其他情况系数为 1。按节点保留高分通道，同分取 `node`，节点间同分按 ID 升序。摘录优先居中显示原文短语，否则围绕贡献最高的词，至多 96 个原文字符。响应保留 `source_id`、`node_id`、`start_sec`、`channel`、`score`、`snippet`。

[嵌入适配器](../lumina/adapters.py) 默认关闭。只有显式设置 `OPENAI_EMBEDDING_MODEL` 才会复用 `OPENAI_BASE_URL`、`OPENAI_API_KEY`，无需配置聊天模型。**启用会向配置的服务发送查询和当前用户的候选摘录，可能包含私人笔记和批注**。有候选时一次 POST 到基址下的 `/embeddings`，候选数上限为 `max(20, limit)`。按查询和摘录向量的余弦相似度排名，用等权 RRF 合并两路名次，`score = 30.5 × (1/(60 + 词法名次) + 1/(60 + 向量名次))`，再取请求条数。配置不完整或上游返回异常按适配器契约返回 502。除离线测试外，本次还用本机 HTTP 模拟服务验证了乱序向量响应和重排，未使用真实外部模型，表中成绩全部来自本地检索。

**已知限制**　每次请求会扫描当前用户的可见文本，不能把上述 P95 外推到大规模课程库或并发环境。题外试搜中，单独输入拼错的 `gradent` 无命中，“梯度截断”将梯度向量排在梯度裁剪之前。第 44 题能借助中文命中，不表示支持任意英文纠错。向量重排只能在词法候选中调整名次。

## 50 题逐项对照

目标列用脚本中的稳定节点标签，标签不参与索引。“—”表示目标未进前五，旧首位一列的“—”表示没有任何返回。新首位均为目标节点。

| 序号 | 查询 | 目标 | 旧名次 | 新名次 | 旧首位 |
|---:|---|---|---:|---:|---|
| 1 | `KV Cache` | kv | 1 | 1 | kv |
| 2 | `kv-cache 如何避免重复计算` | kv | 1 | 1 | kv |
| 3 | `√d_k` | scale | 1 | 1 | scale |
| 4 | `为什么要除以 \sqrt{d_k}？` | scale | 1 | 1 | scale |
| 5 | `Softmax饱和` | sat | 1 | 1 | sat |
| 6 | `怎么屏蔽未来位置` | mask | 1 | 1 | mask |
| 7 | `ＲｏＰＥ 相对距离` | pos | 1 | 1 | pos |
| 8 | `键值缓存是怎么随上下文增长的` | kv | 1 | 1 | kv |
| 9 | `旧账本` | kv | 1 | 1 | kv |
| 10 | `反向传播` | back | 1 | 1 | back |
| 11 | `back-propagation` | back | — | 1 | — |
| 12 | `gradient vanishes` | vanish | — | 1 | sgd |
| 13 | `clipping gradients` | clip | 3 | 1 | res |
| 14 | `随机失活` | drop | 1 | 1 | drop |
| 15 | `BATCH-NORMALIZATION` | norm | 1 | 1 | norm |
| 16 | `偏差修正` | adam | 1 | 1 | adam |
| 17 | `residual connection` | res | 1 | 1 | res |
| 18 | `P(A\|B)` | bayes | 1 | 1 | bayes |
| 19 | `假阳性和基率有啥关系` | bayes | 1 | 1 | bayes |
| 20 | `已知 B 发生怎么求 A 的概率` | cond | 1 | 1 | cond |
| 21 | `P(A∩B)` | ind | 1 | 1 | ind |
| 22 | `Var(X)` | variance | 1 | 1 | variance |
| 23 | `normal distributions` | normal | 1 | 1 | normal |
| 24 | `独立同分布的和为什么趋于正态` | clt | 1 | 1 | clt |
| 25 | `Markov chain` | markov | 1 | 1 | markov |
| 26 | `Poisson processes` | pois | 1 | 1 | pois |
| 27 | `链式法则` | chain | 1 | 1 | chain |
| 28 | `剥洋葱求导` | chain | 1 | 1 | chain |
| 29 | `∂f/∂x` | partial | 1 | 1 | partial |
| 30 | `∇f` | grad | 1 | 1 | grad |
| 31 | `∫₀¹ x² dx` | integral | 1 | 1 | integral |
| 32 | `分部积分公式怎么来的` | parts | 1 | 1 | parts |
| 33 | `epsilon δ 极限` | limit | 1 | 1 | limit |
| 34 | `Taylor derivative` | tay | 1 | 1 | tay |
| 35 | `零比零怎么办` | lh | 1 | 1 | lh |
| 36 | `∑ rⁿ` | sum | 1 | 1 | sum |
| 37 | `死锁四个条件` | dead | 1 | 1 | dead |
| 38 | `按序拿筷子` | dead | 1 | 1 | dead |
| 39 | `page faults` | page | 1 | 1 | page |
| 40 | `round robin scheduler` | sched | 1 | 1 | sched |
| 41 | `context switches` | ctx | 1 | 1 | ctx |
| 42 | `copy on write` | cow | 1 | 1 | cow |
| 43 | `semaphore` | sem | — | 1 | — |
| 44 | `线程优先级反转 priority inversoin` | priority | 1 | 1 | priority |
| 45 | `FSRS6` | fsrs | — | 1 | — |
| 46 | `fsrs-6 复习间隔` | fsrs | 1 | 1 | fsrs |
| 47 | `蓝鲸曲线` | fsrs | 1 | 1 | fsrs |
| 48 | `reciprocal rankings` | rrf | 1 | 1 | rrf |
| 49 | `Amberfolio` | private-a | 1 | 1 | private-a |
| 50 | `Violetfolio` | private-b | 1 | 1 | private-b |
