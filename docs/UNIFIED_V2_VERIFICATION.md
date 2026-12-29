# Lumina Study v2.1 统一验证

2026-12-13，`lumina-v2-unified`。**Wave 6 的 11 组验收全部通过，零跳过。** pytest 874 项零警告，Chrome 17 项零错误。SQLite 和额外启动的 PostgreSQL 15.19 各自通过 6 条 HTTP / WebSocket 闭环、143 条断言。

受测代码为 `fdd039238f6907e2b9890353549a428d1f05587d`，截图为 `ce7b9bf`。本报告与证据另行提交。基线 `39b63ab` 保留本地标签 `v2.0-double-pass`。未修改 `main`。

[复现命令、退出码和运行记录](../.orch/runs/run-lumina-v2-unified/evidence.md) · [18 张截图](../.orch/runs/run-lumina-v2-unified/screenshots/e2e/) · [反向传播](../.orch/runs/run-lumina-v2-unified/screenshots/e2e/backprop-lab.jpg) · [3D 晶核](../.orch/runs/run-lumina-v2-unified/screenshots/e2e/stage-3d.jpg) · [浅色课堂](../.orch/runs/run-lumina-v2-unified/screenshots/e2e/classroom-light.jpg) · [深色课堂](../.orch/runs/run-lumina-v2-unified/screenshots/e2e/classroom-dark.jpg)

## 统一版验收

环境为 macOS 27.0.1 arm64、Python 3.14.7、SQLite 3.53.1、uv 0.13.5、Node 24.22.1、TypeScript 7.0.2、Chrome 159.0.8154.59。下表按任务编号列出结果。各脚本的重复场景不累加计数。

| 组 | 检查 | 本轮结果 |
|---:|---|---|
| 1 | Ruff、规模和架构 | 指定 7 组规则通过。95 个代码文件共 16,250 行，最长 `scripts/verify_e2e_live.py` 554 行，均 ≤ 580。核心 2,108 行，相对基线增加 279 行。199 个跟踪路径中禁用名称 0 个 |
| 2 | `pytest -W error -q` | **874 passed**，14.57 秒。失败、警告、跳过均为 0 |
| 3 | TypeScript、生产构建、交互数学 | `tsc --noEmit`、`tsc -b` 和 Vite 构建通过。**11/11**，120 次中心差分最大绝对误差 6.03 × 10⁻¹¹ 以内 |
| 4 | SQLite 实时闭环 | **6/6，143/143**。24 并发 120 次均为 200，用时 60 ms。打断往返 0.256 ms，确认后旧片 0 |
| 5 | 鉴权、隔离、健康、Docker | 20 次导入及 1,280 次语音请求共 **1,300/1,300 返回 401**。另测 7 类无效凭证，21 次 HTTP 401、14 次 WS 1008。两条有效 WS 分别使连接数 0 → 1 → 0。Docker 29.9.2 实际构建并启动容器，静态资源、健康与身份检查通过 |
| 6 | 教学与字幕 | **30/30**。导师 6、口述 8、B 站 JSON 4、YouTube JSON3 4、L3 笔记 5、关闭模型 3。与 pytest 共用案例 |
| 7 | 流式导师 | 打断轮发送 1/8 片，回执往返 0.467 ms，对端收到断连 0.228 ms。完整轮首片 8.933 ms，8 个增量、5 种口型、残片 0。独立核对 LiveKit 签名 |
| 8 | SQLite 单进程混合压测 | **峰值 64，960/960 为 2xx**，5xx、数据库异常、Traceback 均为 0，fd 11 → 11。1,717.90 请求/秒，HTTP P50/P95/P99 为 38.10/51.88/61.40 ms。20 路 WS 的 60 次打断都在混合负载期，P95 为 1.90 ms |
| 9 | 离线检索、学习模拟、PG | 50 题 BM25+ Recall@1、Recall@3 均 **100%**，MRR@5 1.0000、P95 1.627 ms。3 个模拟画像均无核心误跳。DDL 5 表、37 基础列、4 外键。额外在隔离 PG 运行 **6/6，143/143**，并发 120/120 为 200，用时 164 ms |
| 10 | 真实 Chrome、故障注入 | **17/17**。控制台、WebGL、页面、WS、HTTP 4xx/5xx 各 0 错误。另用 Playwright 1.58.0 通过导入重试、迟到通知和 0/50/51/101 条队列共 **6/6**。另验 JWT 跨账号流程 |
| 11 | 提交与分支 | 三个输入提交都在统一分支历史内。截图提交后工作区干净，代码与 `fdd0392` 一致，`git diff --check 39b63ab` 通过。报告提交后可用证据第 11 组命令复核 |

## 三路合并与回归

| 输入提交 | 合并提交 | 核查结果 |
|---|---|---|
| [鉴权与运行观测](SAAS_AUTH_REPORT.md) `93602a1` | `ad50e68` | 入口中间件为 HTTP 与两个导师 WS 入口验签并覆盖租户头，`tutor.py` 在连接和退出时加锁更新计数。未设置密钥时保留开发模式 |
| [教学与字幕](PEDAGOGY_EVAL_REPORT.md) `b1582c9` | `131acf9` | 保留结构化流式和非流式消息、三人格、L3 和口述评分。两个分支都增加的 `POST /courses/import` 仅注册一次，与 `POST /sources` 共用处理器 |
| [反向传播与 3D](BACKPROP_LAB_AND_3D.md) `69b1e37` | `2eef6c7` | 梯度下降、Softmax、FSRS 和反向传播按概念加载。晶核和合成 VRM 都完成 WebGL 上下文丢失与恢复，前后 GL 错误码均为 0 |

**联合实测。** 用临时随机密钥开启 JWT，Alice 导入一段 B 站格式字幕。真实 Chrome 以 `?user=victim` 打开，使用浏览器存储的 Alice 令牌。选中 07:00 并暂停提问，在 3D 舞台执行一步反向传播。损失从 0.72 降到 0.32422。受控对端收到两条结构化消息，系统消息含可信时间锚点，用户消息含字幕和新损失。页面收到五种口型和无错误终片。换 Bob 令牌重新载入，图谱和课堂为空，伪造身份没有建立本地课程索引。Alice 计量 51 秒，Bob 0 秒。另有自动回归用两个身份直接访问同一个来源，只有所有者的提示词包含私有例题和时间。

**测试隔离。** 合并后用临时配置复现两个问题。外部 `LUMINA_DATABASE_URL` 曾令鉴权测试写入指定的探针库，宿主机 `LUMINA_JWT_SECRET` 曾使开发模式浏览器用例访问 `/graph` 得到 401。统一清理测试环境后，带干扰配置的 52 项回归均通过，探针库未创建。保留宿主机测试占位值再次运行 Chrome，17 项全部通过。认证开启的联合实测单独运行。

**架构边界。** 实际查询 SQLite 和 PostgreSQL 均只有 `users`、`sources`、`nodes`、`edges`、`review_logs`。与 `39b63ab` 逐字比较了 `db.py`、字幕开关、抓取和公网校验函数、导师 `_handle`、前端示例和学习页。字幕开关只指示是否配置，提取前拒绝 localhost、私网及 IPv4/IPv6 回环。默认 `full` 和 `https://www.bilibili.com/video/BV16x411V7Qg` 不变。WS 历史保留最近 256 个已计费轮次，直接换轮时旧轮先发 `interrupted` 终片。

## 结果的适用范围

- 教学评测走真实本机 HTTP/WS，使用合成字幕和受控模型对端。流式脚本的 SSE 对端拒绝 4 次非流式评分请求，返回 400 后应用走本地回落。合法、截断和越界评分另由教学脚本覆盖。本地算法仍可能给逐字复读 4 分。未测外部模型的教学质量、实际抗注入率或付费向量服务。
- 6 门课、63 条共享内容和 2 条私人笔记上的固定 50 题，原检索基准 Recall@1 为 90%，P95 为 1.621 ms。新算法在这批题上排序改善，延迟近似。12,600 秒课程模拟中，新手、转行者、二刷者热身覆盖 9/12、2/2、1/1。每次复习按 20 秒估算，预测效率比分别为 1.408、2.503、5.344 倍。改为 60 秒时降至 1.199、2.111、4.367 倍。时间和作答受控，未测真人学习收益。
- 17 项常规 Chrome 用例使用开发模式和本机服务。另一次 UI 审计主动注入 503 与过时 WS 通知。移动端为 390 × 844 视口模拟。没有连接真实麦克风、外站视频、实时字幕提供方或 LiveKit 媒体房间。
- 压测只覆盖本机一次短时负载。连接数和待确认缓存只在单进程内有效。额外 PG 验证使用新建临时数据库，未重跑旧版迁移对账、生产多实例或 pgvector HNSW。旧版数据保留在[历史原始记录](../.orch/runs/run-lumina-v2-unified/evidence.md#历史记录)中，旧报告可用 `git show v2.0-double-pass:docs/UNIFIED_V2_VERIFICATION.md` 查阅。
