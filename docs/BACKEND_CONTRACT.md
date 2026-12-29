# Lumina Study 后端契约 v1

## 1. 单进程与行数预算

Python 3.12，由 `uv` 管理 FastAPI、uvicorn 和 websockets。根目录执行 `uv run uvicorn lumina.app:app --host 127.0.0.1 --port 8000`。单进程，标准库 `sqlite3`，启动时建表，默认文件 `lumina.sqlite3`。安装依赖后运行和测试无需 Docker、外网、GPU 或付费 Key。

| `lumina/` 下文件 | 职责 | 物理行上限预算 |
|---|---|---:|
| `__init__.py` | 空包标记 | 0 |
| `app.py` | 入口、用户与配额、健康检查、挂路由 | 120 |
| `db.py` | 连接、DDL、事务、按用户读写 | 165 |
| `models.py` | Pydantic 请求与事件边界 | 125 |
| `courses.py` | URL、原子编译、缓存、补漏、计划 | 230 |
| `notes.py` | 活笔记、L1、L3 | 105 |
| `fsrs.py` | 无 I/O 的状态转移、留存与健康度 | 85 |
| `reviews.py` | 到期、双模式评分、语音脚本、总结 | 150 |
| `explore.py` | 图谱、先修匹配、混合检索 | 135 |
| `tutor.py` | 双工事件、输出任务与打断 | 155 |
| `adapters.py` | 字幕、LLM、LiveKit 环境开关 | 120 |
| **合计** | **预留 110 行，可在文件间调剂** | **1,390** |

硬上限为 `lumina/` 全部核心源码 **1,500 行**，含内嵌 SQL、注释和空行。测试、文档和实证脚本单列，业务逻辑全部留在包内。

## 2. 数据模型

仅三张主表 `sources / nodes / edges` 和两张辅表 `users / review_logs`。ID 为字符串，时间为固定格式 UTC `YYYY-MM-DDTHH:MM:SS.ffffffZ`，JSON 用 TEXT 序列化。SQLite 每个连接开启 `PRAGMA foreign_keys=ON`，启动 DDL 可重复执行。

```sql
CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY, plan TEXT NOT NULL, quota_month TEXT NOT NULL,
  voice_limit_sec INTEGER NOT NULL, voice_used_sec INTEGER NOT NULL DEFAULT 0,
  avatar_json TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS sources (
  id TEXT PRIMARY KEY, kind TEXT NOT NULL, title TEXT NOT NULL,
  url TEXT, url_hash TEXT, vod_manifest_url TEXT,
  origin TEXT NOT NULL, atoms_json TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS sources_url ON sources(url_hash);
CREATE TABLE IF NOT EXISTS nodes (
  id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id),
  source_id TEXT NOT NULL REFERENCES sources(id), ordinal INTEGER NOT NULL,
  concept_key TEXT NOT NULL, body TEXT NOT NULL, start_sec INTEGER, end_sec INTEGER,
  annotations_json TEXT NOT NULL DEFAULT '[]',
  stability DOUBLE PRECISION, difficulty DOUBLE PRECISION, last_rating INTEGER,
  last_review_at TEXT, next_review_at TEXT NOT NULL,
  UNIQUE(user_id,source_id,ordinal), UNIQUE(user_id,id)
);
CREATE INDEX IF NOT EXISTS nodes_due ON nodes(user_id,next_review_at);
CREATE INDEX IF NOT EXISTS nodes_concept ON nodes(user_id,concept_key);
CREATE TABLE IF NOT EXISTS edges (
  user_id TEXT NOT NULL, to_id TEXT NOT NULL, prereq_key TEXT NOT NULL,
  PRIMARY KEY(user_id,to_id,prereq_key),
  FOREIGN KEY(user_id,to_id) REFERENCES nodes(user_id,id)
);
CREATE TABLE IF NOT EXISTS review_logs (
  id TEXT PRIMARY KEY, user_id TEXT NOT NULL, node_id TEXT NOT NULL,
  mode TEXT NOT NULL, rating INTEGER NOT NULL, reviewed_at TEXT NOT NULL,
  FOREIGN KEY(user_id,node_id) REFERENCES nodes(user_id,id)
);
CREATE INDEX IF NOT EXISTS logs_period ON review_logs(user_id,reviewed_at);
```

- `sources.atoms_json` 保存编译原文及依赖。每位用户导入后按序创建自己的 Node，正文可改，原子、锚点与其他人的状态不变。Node 同时是活笔记、图谱顶点、FSRS 状态和 L1 批注容器。所有个人查询以当前 `user_id` 限定，来源可见范围由该用户的 Node 关联确定。
- 边向为先修概念 → 目标节点。起点存概念键，读时按 `nodes_concept` 在本用户所有资料中匹配，优先 `solid`，再按 R 降序、id 升序取一条。缺失时 `from_id=null`，以后导入即可自动匹配，无占位节点。
- 检索用 §3 的轻量内存倒排索引。SQL 一律参数化，驱动占位符和建库逻辑集中在 `db.py`。迁移 PostgreSQL 时替换连接与参数绑定，向量召回可换 pgvector，保留五表关系及溯源字段。

## 3. 核心算法

### 编译、开课与播放

1. 仅公共课程带 `url`。规范化时将 scheme 和主机小写，去默认端口和 fragment，空路径补 `/`，保留路径及查询参数，UTF-8 取 SHA-256 十六进制。先按 `url_hash` 查共享编译结果，命中直接复用。无 URL 的私人文本、Markdown、字幕及自有或授权 VOD 的哈希为 NULL，`vod_manifest_url` 只作元数据。绝不下载、转存或代理视频。
2. 未命中依次取提交文本（`origin=provided`）、已启用的公开字幕/章节提取器（`extracted`）、离线链接标题（`link`）。仅复用已有编译结果时 `cache_hit=true`。仅有链接时用路径标题生成链接笔记（序号 −1，无时间），明确 `compiled=false`，不编造字幕或跳播段。后续补交字幕可升级同一来源，保留旧链接笔记，正式原子从 0 开始。链接笔记不进入课程计划。外部调用失败按 §6 报错。
3. 本地编译按非空段落、Markdown 标题或字幕条目顺序切分。接受 `[0-30] 极限：函数趋近的值` 形式的时间行，区间为顺序、不重叠的整数秒 `[start_sec,end_sec)`，无时间则两者均为 null。概念取标题或冒号前的短语，缺省取正文前 24 字，键按 NFKC、casefold 和合并空白规范化。每个 Atom 为 `{ordinal,concept_key,body,start_sec,end_sec,requires:[概念键]}`。依赖取导入的按序号映射或章节提供的先修列表，无声明为空。
4. 同一事务写来源、用户 Node 和先修边。URL 冲突复用已存来源，已编译的公共原子以首次结果为准。相同用户重复导入该 URL 只补缺失的序号，保留笔记、批注与排期。私人笔记内容不得写入公共缓存。
5. **开课前 60 秒**由客户端请求 pre-flight。扫描本课目标节点的所有边，按先修键去重。无起点报 `missing`，匹配但未掌握报 `weak`，附 R、目标节点及补课提示。按缺失优先、R 升序、键升序取前 3 项串成总计 60 秒的提示，等分时间，引用可见笔记首句或提示先回忆概念定义。完整盲区列表仍返回，无缺口则提示为空。
6. 每次未指定 `playback_mode` 均为 **`"full"`**，返回全部原子且 `skip_ranges=[]`，绝不自动 seek。`smart_skip` 按概念键求 `course_atoms − user_mastered_nodes`，掌握集取本用户跨来源的 `solid` 节点。保留差集和所有无时间原子，仅对已掌握且有时间的原子逐段给出起止、匹配节点和掌握理由。未标注的空隙照常播放。`digest` 按概念首次出现顺序返回去重的节点锚点和首句串讲，跳播段为空。所有计划只读。

### FSRS-6 与艾宾浩斯复习

采用 [FSRS-6 默认 21 参数](https://github.com/open-spaced-repetition/awesome-fsrs/wiki/The-Algorithm#fsrs-6)及 [py-fsrs 调度公式](https://github.com/open-spaced-repetition/py-fsrs/blob/main/fsrs/scheduler.py)。纯 Python 双精度，关闭随机扰动和额外学习步。一次操作只取一次 UTC 时间 `now`。G 分别为 1 Again、2 Hard、3 Good、4 Easy。

```text
w = [0.212,1.2931,2.3065,8.2956,6.4133,0.8334,3.0194,0.001,1.8722,
     0.1666,0.796,1.4835,0.0614,0.2629,1.6483,0.6014,1.8729,0.5425,0.0912,0.0658,0.1542]
d = -w[20]
F = 0.9**(1/d) - 1
D0(g) = w[4] + 1 - exp(w[5]*(g-1))
clip(x) = min(10,max(1,x))
t = max(0,(now-last_review_at).days)
R = (1 + F*t/S)**d

首次评分      S' = w[G-1]，D' = clip(D0(G))
后续评分      D' = clip(w[7]*D0(4) + (1-w[7])*(D-w[6]*(G-3)*(10-D)/9))
  t=0         k = exp(w[17]*(G-3+w[18])) * S**(-w[19])
              S' = S * (k if G==1 else max(1,k))
  t>=1,G=1    S' = min(w[11]*D**(-w[12])*((S+1)**w[13]-1)*exp(w[14]*(1-R)),
                       S/exp(w[17]*w[18]))
  t>=1,G>=2   b = {2:w[15],3:1,4:w[16]}[G]
              S' = S*(1 + exp(w[8])*(11-D)*S**(-w[9])*expm1(w[10]*(1-R))*b)

S' = max(0.001,S')
days = min(36500,max(1,round(S'/F * (0.9**(1/d)-1))))
next_review_at = now + timedelta(days=days)
```

- 新 Node 的 S、D、上次评分和时间均为 null，R=0，立即到期。后续均用更新前的 S、D、R 计算。按目标留存 0.90 排期，写回 `stability=S'`、`difficulty=D'`、评分、时间和下次日期，同事务追加一条日志。每次读取重新算 `retrievability=R`，不落库。未评、上次 Again 或 R<0.70 为红色 `blindspot`，上次 ≥3 且 R≥0.90 为绿色 `solid`，其余为黄色 `fading`。
- 首次 Good 得 S=2.3065、D≈2.118104、间隔 2 天。以此状态在第 2 天复习，R≈0.909493，Good 得 S≈10.964332、间隔 11 天，Again 得 S≈0.607580、间隔 1 天。同日改评 Easy 的独立分支得 S≈3.946054。
- 到期筛选 `next_review_at<=now`，按 R、到期时间、id 升序。语音老师按同一队列逐条生成“请解释〈概念〉”提示。用当前笔记正文的去重词集合 K 与口述转写词集 T 算 `q=|K∩T|/max(1,|K|)`。规范化同概念键，中文逐字、连续拉丁字母或数字按词、忽略标点。q 在 `[0,.25)、[.25,.5)、[.5,.85)、[.85,1]` 分别映射 1–4。口述和笔记调用同一评分函数，空回答为 1。

### 全局检索

左侧独立检索窗在当前用户可见的 `sources JOIN nodes` 上按请求构建轻量倒排索引。每个 Node 分 `source`（标题和对应原始 Atom）与 `node`（当前正文和 L1 文本）两路，按上述分词建立 `词 → [(node_id,通道,词频)]`。取查询词命中的候选，每路得分为 `0.6 × 连续短语命中值(0/1) + 0.4 × 词频向量余弦`。同节点取高分并保留命中通道和原文片段，按得分降序、id 升序。返回真实锚点，无时间返回 null。离线向量仅衡量文本重合。

## 4. REST 接口

除 `/health` 外均带 `X-User-Id`，首次使用创建默认用户。下表用 JSON 字段简写，`?` 为可省，`...` 为展开，GET 参数走 query，其余走 JSON。成功默认 200。错误用 `{"detail":...}`，参数或枚举错误 422，资源、当前预览或会话无匹配 404，语音超额 429，已启用的外部服务调用失败 502。

```text
Avatar = {vrm_url,voice_id,persona:{name,style}}
Me     = {user_id,plan,quota_month,voice_limit_sec,voice_used_sec,avatar:Avatar}
Anchor = {source_id,node_id,start_sec}
L1     = {id,quote,text}
Node   = {...Anchor,ordinal,concept_key,body,end_sec,annotations:[L1],stability,difficulty,
          last_rating,last_review_at,next_review_at,retrievability,health:solid|fading|blindspot}
Diff   = {preview_id,node_id,append}
Edge   = {from_id,to_id,prereq_key}
```

| 方法与路径 | 输入 | 成功响应 |
|---|---|---|
| `GET /health` | — | `{"ok":true}` |
| `GET /me` | — | `Me` |
| `PATCH /me` | `{avatar:Avatar}` 整包切换 | `Me` |
| `POST /sources` | `{kind:course/markdown/text,title?,url?,text?,requires?:{"1":["极限"]},vod_manifest_url?}`，至少 URL 或文本之一 | 新来源 201，复用或补全 200，`{source_id,origin,compiled,cache_hit,vod_manifest_url,nodes:[Node]}` |
| `GET /sources/{id}/preflight` | — | `{gaps:[{concept_key,reason,from_id,to_id,retrievability}],warmup:[{concept_key,seconds,hint}]}` |
| `GET /sources/{id}/plan` | `playback_mode=full`，另可选 `smart_skip`、`digest` | `{source_id,playback_mode,vod_manifest_url,items:[{...Anchor,end_sec,summary}],skip_ranges:[{node_id,start_sec,end_sec,matched_node_id,reason}]}` |
| `GET /nodes/{id}` | — | `Node` |
| `PATCH /nodes/{id}` | `{body}` | `Node` |
| `POST /nodes/{id}/annotations` | `{quote,text}` | 201 `L1` |
| `DELETE /nodes/{id}/annotations/{aid}` | — | 204 空响应 |
| `POST /nodes/{id}/diff` | `{selection}` | `Diff`，仅预览追加文本 |
| `POST /nodes/{id}/diff/accept` | `{preview_id}` | `Node`，原样追加该预览 |
| `GET /graph` | — | `{nodes:[Node],edges:[Edge]}`，含实时健康度与未解析先修 |
| `GET /reviews/due` | `limit=20` | `{items:[Node]}` |
| `POST /reviews/voice` | `{limit?:20}` | 201 `{session_id,script:[{...Anchor,prompt,explanation}],livekit_url,livekit_token}`，作答后串讲笔记首句 |
| `POST /reviews/{node_id}/rate` | 笔记 `{rating:1..4}` 或口述 `{session_id,transcript,seconds}` | `{mode:note/voice,rating,quality,node:Node}`，笔记 quality 为 null |
| `GET /reviews/summary` | `days=7` | `{days,review_count,distinct_nodes,again_count,voice_count}`，仅聚合本用户最近 days 天日志 |
| `GET /search` | `q` 非空，`limit=20` | `{hits:[{...Anchor,channel,score,snippet}]}` |

导入即建笔记。L1 只改批注数组。L3 本地用选文生成换行开头的补充说明，按用户和节点在进程内仅保留最近一次预览，确认后消费，丢弃预览无需请求。语音会话在进程内关联用户与到期脚本中的节点，回答后移出该题。重启后可重建会话和预览，已确认笔记及排期持久化。

## 5. 实时双工协议

`/ws/tutor/{session_id}` 使用同一用户 header。普通陪学由客户端生成会话 ID，老师复习可沿用 REST 会话 ID。每条 WS 文本帧与 LiveKit [可靠 DataChannel 包](https://docs.livekit.io/transport/data/packets/)共用同一 UTF-8 JSON，topic 为 `tutor`，单包不超过 15 KiB。两端各自从 1 递增 `seq`，`turn_id` 由客户端指定并贯穿整轮，`ts_ms` 为 Unix 毫秒。

```json
{"v":1,"session_id":"s1","turn_id":"t1","seq":1,"ts_ms":1800000000000,"type":"player_tick","payload":{"source_id":"c1","position_sec":12}}
```

| 方向与 type | payload 与语义 |
|---|---|
| ↑ `player_tick` / `player_paused` | `{source_id,position_sec}` 更新上下文，暂停时结合当前原子解释 |
| ↑ `text_selected` | `{node_id,selection}` 产生 L3 预览 |
| ↑ `user_utterance` | `{text,seconds,seek_node_id?}` 端侧转写，显式请求定位时才允许 seek |
| ↑ `barge_in` | `{}`，信封指向正在播报的轮次 |
| ↓ `avatar_emotion` / `avatar_viseme` | `{emotion}` / `{viseme,offset_ms,duration_ms}`，端侧驱动 VRM |
| ↓ `player_seek` | `Anchor`，仅用用户指定且有时间的节点 |
| ↓ `note_diff_preview` | `Diff`，复用 REST 确认路径 |
| ↓ `tutor_reply` | `{delta,final}`，分片追加，最后一片 final=true |
| ↓ `interrupted` | `{latency_ms}`，确认停止指定轮次 |

接收循环独立于可取消的异步输出任务，流式回复期间始终能读入新帧。收到打断即用单调时钟计时，撤销该轮输出、清空待发片段并优先发送确认，不等待外部模型结束。记录接收至发出确认的毫秒数。端侧发起打断即停音、停口型，确认后不得再收到旧轮输出。正常陪学只对话，复习作答直接提交 REST 评分，同一段口述只计一次。

## 6. 算力、配额与适配器

- `X-User-Id` 仅提供开发期租户上下文。默认 `free` 档每月 600 秒，档位和月限额由表提供，`PATCH /me` 仅能换皮套包。按 UTC 月 `YYYY-MM` 切换时清零已用秒数。口述按端侧上报的正整数秒计量，调用模型前用条件更新 `voice_used_sec + seconds <= voice_limit_sec`。评分、扣量与日志同事务，超额不变更。WS 超额或外部失败返回终片 `{delta:"",final:true,error:"quota_exceeded"/"upstream_failed"}`。渲染、录音转写和朗读在端侧完成。
- `LUMINA_DB` 选择 SQLite 文件。其余能力通过独立函数按下表启用，重启读取配置。缺省使用本地分支，配置不完整或外部失败须显式报错。无真实支付、鉴权中间件、`auth/`、`payments/`、队列或分布式服务。

| 环境变量 | 启用时 | 未配置时 |
|---|---|---|
| `OPENAI_BASE_URL`、`OPENAI_API_KEY`、`OPENAI_MODEL` | OpenAI 兼容对话流与 L3 建议 | 按当前原子、选文和人设套用确定性模板，异步分片 |
| `LUMINA_SUBTITLE_ENDPOINT` | POST `{url}`，读取 `{text,requires?}`，只取公开字幕/章节 | 按 §3 解析提交文本、复用缓存或保留链接 |
| `LIVEKIT_URL`、`LIVEKIT_API_KEY`、`LIVEKIT_API_SECRET` | 为当前用户和会话房间生成真实 Token | URL、Token 均为 null，直接使用 WS |

外部导入仅接受 HTTP(S)，拒绝 localhost、回环和私网地址。离线检查主机名和 IP 字面量，实际提取前检查 DNS 解析地址，提取器对跳转目标沿用相同限制。防御范围限于证据文件 §2 白名单。

## 7. 真机实证契约

`uv run pytest -q && uv run python scripts/verify_e2e_live.py`。单元测试固定时钟覆盖 §3 数值分支、口述四档、低留存、月切换及 URL 边界。核心测试和实证清除三组适配器环境变量。

脚本以临时空 SQLite 文件、回环空闲端口和 `subprocess.Popen([sys.executable,"-m","uvicorn","lumina.app:app",...])` 启动独立进程，记录命令、PID、端口和 UTC 时间，经真实 HTTP 等到 `/health` 返回 200。依序使用网络 HTTP 与 WS 客户端完成下列断言，禁用 TestClient、ASGI 内调、Mock 和直接改库。

| 闭环 | 必须记录并断言 |
|---|---|
| 1. 用户与导入 | A 切换 VRM/音色/人设并读回。导入私人 Markdown 和带三个定时原子的公共 URL，第二原子依赖第一原子及一个缺失概念。A 重导、B 仅凭等价 URL 命中同一来源，A 的节点不重复，B 的节点 ID 独立。 |
| 2. 补漏与播放 | 初始同时出现 missing、weak，补课总计 60 秒。默认 full 与显式 full 一致，未掌握时 smart_skip 无跳段。检查 digest 的串讲及锚点。 |
| 3. 活笔记与图谱 | 改正文、增删 L1 并读回。L3 预览前后正文相同，采纳后仅追加一次。图谱有对应先修边、缺失边和新节点红色状态，B 读不到 A 的修改。 |
| 4. 双模式复习 | 到期项带时间锚点。A 对第一原子评 Good 后到期推迟 2 天、图谱转绿、weak 消失，仅 smart_skip 精确排除第一段并给出依据，B 仍不跳。用语音脚本中另一到期节点的完整答案得 4、推迟 8 天并计量。对尚未回答的第三题超额尝试返回 429，额度与排期不变。 |
| 5. 实时双工 | 真实 WS 覆盖全部五种上行和六种下行。用长回复在首个非末片后发送 barge_in，记录事件顺序、服务端 latency_ms 和客户端单调时钟往返，两者均 ≤150 ms。随后新轮正常结束，确认后旧轮零残片。 |
| 6. 全局检索与总结 | 分别搜原始字幕独有词、私人资料和新增笔记词，逐项核对通道及 `source_id + node_id + start_sec`，B 无私人命中。与实际评分对账，A 总结为 2 次、2 节点、1 次口述、0 次 Again，B 为零。 |

全过程写入 `.orch/runs/run-lumina-v1/logs/e2e-live-proof.txt`，含可复现输入、每步 HTTP 状态码和响应摘录、三模式差集、评分前后日期、WS 事件与耗时、溯源三元组、各断言预期值和实测值。仅在六组全过且失败数为零时输出 PASS 并退出 0。失败保留现场日志和异常并非零退出，finally 终止并回收子进程。
