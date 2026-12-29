# Lumina Study v3 蓝图与改造契约

**冻结基线**　`lumina-v2-unified@v1.4.2-clean.0`，2026-12-13。本文规定 Phase 1 的实现与验收，现有代码仍为 v2.1。新增接口以本文为准，旧行为以该提交及其回归测试为准。

学习者在安卓平板左侧框选 PDF 的公式，右侧笔记光标处出现带页码的摘录。换到电脑，搜笔记里的英文术语，点出处回到同一矩形。只有点“讲一下”才展开导师。读完一节可以复述，几天后从复习页取回。视频和网页沿用同一条路径。

**Phase 1** 包含文字 PDF、网页正文、B 站和 YouTube、Markdown 笔记库、按需 AI、三档监督与云端权益。**Phase 2** 再做 EPUB/MOBI、扫描 PDF OCR、大视频上传托管、安卓手写笔自由涂鸦。通用读写不依赖课程、摄像头、麦克风、付费模型或 3D。

## 第 1 章　现版 v2.1 代码资产盘点

下表为基线 Git 跟踪文件的物理行数，含空行和注释。`lumina/` 共 14 个 Python 文件、2,108 行，`web/src/` 共 60 个文件、11,001 行（含 CSS）。[v1 契约](BACKEND_CONTRACT.md)（203 行）保留旧协议背景。[v2.1 实证](UNIFIED_V2_VERIFICATION.md)（46 行）记录 874 项 pytest、双库各 6 组闭环、Chrome 17 项。这是历史结果，外站视频、真实麦克风和安卓实机仍要另验。

### 1.1 后端与部署

| 相对 `lumina/` 的文件及行数 | 已有事实与改造边界 |
|---|---|
| `__init__.py` 0、`fsrs.py` 72、`tokens.py` 63 | 原样复用空包、FSRS-6 纯函数和 HS256 验签。保留首次 Good 间隔 2 天。 |
| `app.py` 122、`db.py` 206、`models.py` 86 | 保留中间件（app 25–49）、同源静态服务、`session_ctx`、双驱动、事务（db 149–160）、月语音条件扣量与旧模型。挂新 router，健康检查的常量 5 改为已验证的实际表数，新请求另建模型。 |
| `adapters.py` 273、`subtitles.py` 176 | 不改字幕开关、取回及公网限制（48–112）。复用 B 站公开元数据、LLM 流、LiveKit、SRT/VTT、B 站 JSON、YouTube JSON3。现编译向外取整秒并合并短句（53–169），新时间轴另保留原 cue 毫秒。 |
| `courses.py` 311 | 69–154 处理共享缓存与用户节点，182 为两个 POST 共用入口，208–241 导出 YAML、时间与 L1。245–311 的补漏与三种播放计划保留，默认 `full`。私有材料另走入口。 |
| `notes.py` 132、`explore.py` 167 | 保留节点编辑、L1、L3 预览确认、先修图。62–134 实际是中英 STEM BM25+ 和可选向量 RRF。扩展检索候选，文档链接单独解析。 |
| `reviews.py` 172、`prompts.py` 86、`tutor.py` 242 | 保留口述评分、结构化教学、打断、流式终片。`_model_grade` 可回落，`_apply` 会扣秒、改排期、写日志。严格档只复用评分与入账步骤。`_node_at` 只懂视频秒，需加选区上下文。 |
| `../deploy/postgres_init.sql` 107、`verify_pg_sql.py` 85、`Dockerfile` 31、`docker-compose.yml` 87 | 现 SQL 额外建向量列、扩展、索引及可选级联。统一默认 DDL，保留同源构建、单进程与可写卷 `/data`。`saas_cost.py` 104 只算成本。 |

### 1.2 Web 与验证资产

下表路径默认相对 `web/src/`。`web/package.json` 29 行，React 19、Vite 8、TypeScript 7、three、three-vrm、Lucide，现无 Markdown 编辑器、KaTeX 或 PDF.js。`web/vite.config.ts` 17 行，开发代理剥离 `/api`，生产直连同源。`web/public/manifest.webmanifest` 13 行提供 standalone 外壳，尚无通知用 Service Worker。

| 文件及行数 | 处置 |
|---|---|
| `App.tsx` 27、`main.tsx` 20、`components/Shell.tsx` 122、`lib/hooks.ts` 82、`state/app.tsx` 142 | 重组四空间，保留 hash 路由、主题。移除空注册表通过 `/graph` 猜课程标题与种类的流程。 |
| `api/client.ts` 150、`api/types.ts` 198、`api/index.ts` 40、`api/sources.ts` 47、`api/tutor.ts` 224 | 复用 Bearer、WS、错误映射。拆 multipart、Range、v3 类型。`localStorage` 仅作身份隔离的缓存。`api/mock.ts` 483 与 `api/sample.ts` 43 移到显式示例，保留 B 站示例地址。 |
| `views/learn/LearnView.tsx` 413、`LiveNotes.tsx` 406、`NoteText.tsx` 44 | 主路径重做。现页载入全图、预检、播放计划并挂导师，逐节点 textarea 和行内高亮只保留旧笔记适配。移除 `LiveNotes → LabBlock` 自动匹配。 |
| 同目录 `Player.tsx` 309、`ImportDialog.tsx` 188、`transcript.ts` 39、`Preflight.tsx` 94、`lib/embed.ts` 46 | 复用官方 iframe 与分 P，拆出时间轴、截帧、三类导入。导入估时与本地 250 ms 时钟不能证明观看。预检、智能跳播、精华速览放二级菜单。 |
| `views/companion/Companion.tsx` 386、`useTutor.ts` 174、`personas.ts` 66、`OrbStage.tsx` 190、`VrmStage.tsx` 248、`crystal.ts` 180 | 现已有 VRM 懒加载，Orb 静态引入，非手机默认开侧栏。拆出文字与语音，连线改按需，整套舞台默认不挂载。 |
| `views/learn/labs/LabBlock.tsx` 31、`registry.ts` 45、`BackpropChainRuleLab.tsx` 174、`GradientDescentLab.tsx` 169、`SoftmaxScalingLab.tsx` 73、`FsrsDecayLab.tsx` 98 | 四个组件连同专用数学函数、控件与样式仅进可选示例。主屏不按关键词猜学科。 |
| `views/IndexView.tsx` 208、`GraphView.tsx` 513、`GraphDetail.tsx` 101、`graphModel.ts` 71、`ReviewView.tsx` 475 | 复用检索框、先修图和两种复习。去单科搜索建议，按结果种类跳转。另建反链面板、今日页，不往图谱和复习页加大段逻辑。 |
| `components/ui.tsx` 171、`lib/format.ts` 58、`lib/fsrs.ts` 71、`lib/shortcuts.ts` 51、`lib/speech.ts` 116 | 沿用基础控件、格式、排期预览、输入法快捷键保护和可选语音识别。 |
| `styles/learn.css` **1,041**、`companion.css` 481、`shell.css` 218、`tokens.css` 142 | 旧学习样式已超限。首次触及时按布局、播放器、旧节点模块拆至每份 ≤600 行。复用色彩与字号，陪学样式随组件加载。 |

`scripts/` 保留 `verify_e2e_live.py` 554 与 `e2e_support.py` 177、`verify_saas_auth.py` 199、`mint_dev_token.py` 30、`verify_streaming_tutor.py` 234、`stress_benchmark.py` 282、`eval_pedagogy.py` 356、`bench_search_quality.py` 345、`bench_cognitive_diff.py` 306。迁移工具 `migrate_sqlite_to_pg.py` 183 要升级。`verify_audit_ui.py` 139 与 `web/scripts/e2e_browser.mjs` 371、`e2e_cases.mjs` 492 拆场景，`test_labs_math.mjs` 211、`vrm_fixture.mjs` 43 随可选路径回归。现根目录没有 `verify`。

## 第 2 章　八表双库契约

**一份原文、一份笔记、一个可重放的出处。** 原文快照归 `sources`，学习原子与个人复习状态归 `nodes`，独立 Markdown 正文归 `documents`。一条 `annotations` 可被多篇笔记引用。`study_days` 每人每天一行，保存当天任务与打卡事实。文件夹、标签、反链、附件、计时和会员均不再增表。

### 2.1 可执行增量

以 `v1.4.2-clean.0:lumina/db.py` 中 `DDL` 的 5 表 37 列和全部约束、索引为起点。下列为在该结构上**首次执行**的共用 SQL。SQLite 与 PostgreSQL 用相同列序、类型、默认值、索引和外键，均为默认 NO ACTION。迁移后 8 表、82 列、11 个外键（复合键计一个）。`edges(user_id,to_id,prereq_key)` 与 `review_logs` 原样保留。新时间沿用定长 UTC 微秒 Z，日历日为 `YYYY-MM-DD`，JSON 用 UTF-8 TEXT，金额不入库。

```sql
ALTER TABLE users ADD COLUMN settings_json TEXT NOT NULL DEFAULT '{}';
ALTER TABLE users ADD COLUMN settings_rev INTEGER NOT NULL DEFAULT 0;
ALTER TABLE users ADD COLUMN ai_day TEXT NOT NULL DEFAULT '';
ALTER TABLE users ADD COLUMN ai_used INTEGER NOT NULL DEFAULT 0;
ALTER TABLE users ADD COLUMN storage_bytes BIGINT NOT NULL DEFAULT 0;
ALTER TABLE users ADD COLUMN plan_until TEXT;
ALTER TABLE sources ADD COLUMN owner_id TEXT REFERENCES users(id);
ALTER TABLE sources ADD COLUMN snapshot_hash TEXT;
ALTER TABLE sources ADD COLUMN blob_key TEXT;
ALTER TABLE sources ADD COLUMN blob_bytes INTEGER NOT NULL DEFAULT 0;
ALTER TABLE nodes ADD COLUMN reader_json TEXT NOT NULL DEFAULT '{}';
ALTER TABLE nodes ADD COLUMN reader_rev INTEGER NOT NULL DEFAULT 0;
ALTER TABLE nodes ADD COLUMN review_enabled INTEGER NOT NULL DEFAULT 1
  CHECK (review_enabled IN (0,1));
CREATE INDEX IF NOT EXISTS sources_owner ON sources(owner_id,id);

CREATE TABLE IF NOT EXISTS documents (
  id TEXT NOT NULL PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id),
  parent_id TEXT, kind TEXT NOT NULL CHECK (kind IN ('folder','note')),
  title TEXT NOT NULL, name_key TEXT NOT NULL,
  markdown TEXT NOT NULL DEFAULT '', tags_json TEXT NOT NULL DEFAULT '[]',
  links_json TEXT NOT NULL DEFAULT '[]', rev INTEGER NOT NULL DEFAULT 1,
  updated_at TEXT NOT NULL, UNIQUE(user_id,id),
  FOREIGN KEY(user_id,parent_id) REFERENCES documents(user_id,id),
  CHECK (id<>'' AND (parent_id IS NULL OR parent_id<>id)),
  CHECK (kind='note' OR (markdown='' AND tags_json='[]' AND links_json='[]'))
);
CREATE UNIQUE INDEX IF NOT EXISTS documents_name
  ON documents(user_id,COALESCE(parent_id,''),name_key);
CREATE INDEX IF NOT EXISTS documents_tree ON documents(user_id,parent_id,name_key,id);

CREATE TABLE IF NOT EXISTS annotations (
  id TEXT NOT NULL PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id),
  node_id TEXT NOT NULL, anchor_json TEXT NOT NULL, quote TEXT NOT NULL DEFAULT '',
  comment_text TEXT NOT NULL DEFAULT '', image_key TEXT, image_bytes INTEGER NOT NULL DEFAULT 0,
  client_id TEXT NOT NULL, created_at TEXT NOT NULL, UNIQUE(user_id,client_id),
  FOREIGN KEY(user_id,node_id) REFERENCES nodes(user_id,id),
  CHECK ((image_key IS NULL AND image_bytes=0) OR (image_key IS NOT NULL AND image_bytes>0))
);
CREATE INDEX IF NOT EXISTS annotations_node ON annotations(user_id,node_id,created_at,id);

CREATE TABLE IF NOT EXISTS study_days (
  user_id TEXT NOT NULL REFERENCES users(id), local_day TEXT NOT NULL, tz TEXT NOT NULL,
  mode TEXT NOT NULL CHECK (mode IN ('free','gentle','strict')),
  items_json TEXT NOT NULL DEFAULT '[]', focus_sec INTEGER NOT NULL DEFAULT 0,
  focus_started_at TEXT, quiz_node_id TEXT, quiz_json TEXT NOT NULL DEFAULT '{}',
  checked_at TEXT, rev INTEGER NOT NULL DEFAULT 1, PRIMARY KEY(user_id,local_day),
  FOREIGN KEY(user_id,quiz_node_id) REFERENCES nodes(user_id,id),
  CHECK (focus_sec>=0 AND (checked_at IS NULL OR mode<>'free'))
);
```

- `users.settings_json` 只含 §3.5 的偏好、已加入计划的有序 source ID，`{}` 按默认值读。`plan` 管订阅，`mode` 管监督。`reader_json` 每来源只写**该用户 ordinal 最小的节点**，保存最后阅读坐标及独立计划游标，`reader_rev` 做阅读位置条件写。更新计划游标和位置均锁内读取最新 JSON，仅合并对应字段。链接升级保留 −1 节点，避免游标迁移。
- `sources_url(url_hash)` 唯一索引继续服务旧公共课。所有新私有快照 `owner_id=uid,url_hash=NULL`，即使保留原 URL 也不进入共享查找。旧 `owner_id IS NULL` 不授予读取权。先查 `nodes WHERE user_id=? AND source_id=?`，再读对应来源，私有新行还须 owner 一致。旧无哈希数据不推断为共享，不批量改 owner。只允许公共导入逻辑创建跨用户同源节点。新私有来源和该用户节点在同一事务创建，拒绝单独传入 source ID 认领。
- `annotations.node_id` 唯一确定来源，`source_id` 由同租户 JOIN 派生。目录父子、批注与测验由复合外键隔离。JSON 内的任务、引用、计划及跳转 ID 无数据库外键，写入及解引用均须在本用户集合重查，禁止凭存储键、URL、文档内链接直接读文件。
- `nodes.annotations_json` 继续只承载旧 L1。新摘录不双写。新 PDF 和文章原子初始 `review_enabled=0`，普通到期查询及口述队列同筛，主动加入复习或首次有效评分再启用，旧节点默认 1。文件夹和独立长文不进 FSRS。

### 2.2 迁移与回退

1. 离线副本先核对五表结构、主键非空、引用、UTF-8/NUL、int4/int8 范围、计数与 SHA-256。部署前保存数据库与私有文件的一致快照。现 `deploy/postgres_init.sql` 的 PG 专用扩展、embedding、额外索引、级联策略退出 v3 默认初始化路径。发现已有专用对象或非默认级联时保留原库，投影基础列到干净的八表目标对账，禁止在线删除或重写外键。
2. 新库以同一份 `db.DDL` 八表最终 CREATE 语句初始化，`deploy/postgres_init.sql` 逐语句对齐。旧库在执行新索引前由单一迁移入口比较 `PRAGMA table_info` 或 `information_schema.columns`，只执行缺失列的 ALTER，已存在但不匹配则中止。停写，SQLite 开外键后 `BEGIN IMMEDIATE`，PG 单事务锁定目标表，失败整体回滚。重复执行应为零变更，不引进版本表。
3. 旧 `atoms_json`、节点 ID、手改正文、L1、先修、历史评分和语音月账逐字保留。按 §3.6 回算占用，首读可推导旧来源摘要。旧资料从服务器直接列出，不批量复制成新文档。按原列投影再验五表摘要、新默认值、两库外键、配额、读回与隔离。上线前回退可切回旧服务，保留增量。上线有新写入后先停写留存增量，仅关新入口，禁止以旧快照覆盖新数据。
4. `deploy/verify_pg_sql.py` 改比完整八表 token、列序、索引与约束，取消 PG 特例。迁移脚本识别五表旧快照与完整八表，旧快照先升级副本。增补 BIGINT 编解码、目录按父先子后写入（或整体单语句）、日表按复合键排序，摘要仍按稳定主键排序。SQL dump 和直接导入都验回读，私有对象另核大小与摘要。
5. `tests/test_api.py:18`、`scripts/verify_saas_auth.py:48` 的表数断言随版本改为 8。`tests/test_pg_migration.py:17–38,159` 的裸 VALUES、5 表 37 列与 dump 断言保留在旧库夹具，另加八表断言和显式列名。禁止跳测、伪报 5 或放宽为“至少 5”。

### 2.3 模块与新增行数上限

按基线至各 Wave 累计 `git diff --numstat v1.4.2-clean.0 -- lumina/` 新增列计，含替换行、注释、SQL、空行。预算为上限，单文件 ≤600 行优先。脚本、测试、CSS、文档另计且同守 600，生成的依赖锁文件不手改。

| Wave | `lumina/` 新文件的行数预算 | 既有文件新增合计 | 小计 |
|---|---|---:|---:|
| 1 | `schema_upgrade.py` 130、`documents.py` 240、`links.py` 150、`library.py` 120、`usage.py` 120 | 180（db、app、explore、notes、courses、reviews） | 940 |
| 2 | `sources_v3.py` 230、`article.py` 180、`storage.py` 160、`annotations.py` 200、`anchors.py` 140、`study_context.py` 150 | 160（路由、字幕时间保真、检索与 WS） | 1,220 |
| 3 | `schedule.py` 170、`study_days.py` 210、`checkpoint.py` 160、`entitlements.py` 100 | 160（评分、限额、事件与静态通知脚本入口） | 800 |

合计新增 ≤2,960 行，核心总长 ≤5,068 行。请求模型跟随所属模块，独立纯函数承载坐标、拆分及评分。既有大文件只做调用接线，超预算先拆职责、删重复实现。

## 第 3 章　核心 API 与状态转移

新 REST 路径统一加 `/v3`（下表省略此前缀，明确写“旧”的除外）。旧 `/sources`、`/courses/import`、`/nodes/*`、`/export/markdown`、`/graph`、`/search`、`/reviews/*`、`/me` 原路径与成功响应兼容。浏览器生产端同源，不加 `/api`。云端必须开启 `LUMINA_JWT_SECRET`，身份只取验签后的 `sub`。开发模式保留 `X-User-Id`。请求体无 `user_id`，模型拒绝未知写字段。

- 列表 `?cursor&limit=50`，上限 100，按指定排序键和 ID 游标返回 `{items,next_cursor}`。时间、ID、修订号均由服务端产生。创建 201，读和更新 200，无体删除 204。修改带 `base_rev` 的对象在 `db.tx(conn,uid)` 内先验身份与版本，写入成功 `rev+1`。SQLite 单写，PG 沿用用户行锁。网络请求与大文件操作在写锁外。
- 错误 `{"detail":"code"}`。401 缺失或无效身份，403 权益不足，404 未知或越租户，409 版本冲突、重复名或状态不符，413 超限，415 类型不符，416 Range 非法，422 内容或坐标无效，429 超配额，502 上游失败。冲突返回当前 `rev`，客户端保留草稿，允许比较、另存或重新加载，禁止覆盖式重试。

### 3.1 统一资料入口

| 方法与路径 | 请求与响应 |
|---|---|
| `POST /sources` | 按 Content-Type 分派。JSON 支持 `{kind:"article",url,title?}`、`{kind:"article",text,title?}` 或 `{kind:"video",url,title?,text?}`。PDF 用 multipart 的 `kind=pdf,file,title?,pages`。统一返回 `{source_id,kind,title,url,origin,compiled,snapshot_hash,unit_count,capabilities}`，客户端 video 对应库内 `course`。链接复用 200，`capabilities={text_layer,timeline,seek,attach_image}` 为布尔值，浏览器再判断本机截帧能力。 |
| `GET /sources`、`GET /sources/{sid}` | 以本用户节点去重，按 source ID 分页，含旧 text/markdown、链接、原始 URL、标题与 `resume,reader_rev`。详情追加 `provider,part,has_timeline`。不暴露内部路径、owner 或其他用户的学习状态。 |
| `GET /sources/{sid}/units` | 按 `ordinal,id` 分页，支持 `?around={node_id}`。每项 `{node_id,ordinal,body,locator,cues?}` 来自不可变 atom，旧节点手改正文仍走旧 `/nodes/{id}`。 |
| `GET /sources/{sid}/file` | 仅该租户的 PDF。支持单段 `Range: bytes=…`，200 或 206，`Accept-Ranges,Content-Range,Content-Length,ETag` 按实际区间返回，私有缓存策略见 §5。 |
| `PATCH /sources/{sid}/resume` | `{base_rev,node_id,locator}` 只写最后位置并返回 `{reader_rev,resume}`。停滚、暂停或切走时合并发送，页内进度和打卡进度分开。 |
| `GET /sources/{sid}/timeline?q=…` | 仅视频，按 `start_ms,cue_index` 排序。`{node_id,cue_index,start_ms,end_ms,text,precision}`，原字幕全文可搜。无字幕明示空与“补交字幕”，不给链接编造时长。 |

**文字 PDF**。浏览器用同版 PDF.js Worker 先检查可打开且有文本层，逐页抽 `pages=[{page:1,text:"…"}]`。按 `getTextContent` 的 item 顺序拼 `str`，`hasEOL` 加 LF，不 trim。文字与二进制一并上传，页码连续，允许夹有图页。服务器验 §5 限制、文件格式与页数，文字视为用户提交的私有索引，不能据此宣称验证过原件。按页建 atom 和 node，`ordinal=page-1`，保留空页，快照为文件 SHA-256。三类原子都保留旧 `ordinal,concept_key,body,start_sec,end_sec,requires`，额外放各自的 `locator` 和可选 `cues`。新节点正文初始为原文，用户改写不改变快照。纯扫描、加密或损坏返回明确 422。大文件可本地先读，上传失败保留重试入口，无已同步标记。

**网页**。只处理静态公开 HTML。新 `article.py` 是网页取文唯一联网入口，按 §5 每跳校验。把受限字节交给 [Trafilatura 正文提取](https://trafilatura.readthedocs.io/en/latest/corefunctions.html)，关闭评论与图片，去掉广告、导航、脚本及表单，保留标题、段、列表、代码等文本结构。结果为有序 `{block_id,kind,text}`，按序建 atom，`block_id=序号+规范段文本哈希`。摘要覆盖有序块，保存最终公开地址。无正文、登录墙或需脚本时提示粘贴私有文本。阅读与高亮总回已存快照，“打开原站”另列。刷新网址新建版本，旧引用不随网站变动漂移。

**视频**。沿用 `normalize_url`、B 站 BV 和分 P 规则、YouTube 视频 ID 与官方播放器。仅链接的公共课调用原 `import_source`，顺序为已编译缓存、显式内容、已启用字幕端点、已启用的 B 站公开元数据、链接占位。`LUMINA_SUBTITLE_ENDPOINT` 的开关、请求、错误、重定向及 URL 守卫全部保持原策略。新入口中手动提交的字幕随 URL 走私有快照分支，`url_hash=NULL`，不写入公共缓存。旧接口 URL + text 仍按既有公共语义，UI 不向其发私有字幕。

- 手动导入的私有字幕支持 B 站 JSON、YouTube JSON3、SRT/VTT 和章节文本。保留原始有效 cue 与合并 atom 的对应关系到 `atoms_json`，附毫秒区间及 `cue_index`。`nodes.start_sec/end_sec`、旧计划和导出继续用整数秒。旧库存仅秒级时按秒乘 1,000，标记 `precision=second`。仅链接时保留 −1，补交私人字幕生成独立来源，原链接笔记不动。共享链接升级后仍能定位旧 −1 的手工时间点。
- YouTube 取 [IFrame API](https://developers.google.com/youtube/iframe_api_reference) 的播放位置并 `seekTo(ms/1000,true)`。B 站带原 BV、`page` 与 `t=floor(ms/1000)` 重载。无可靠时钟用选中字幕的起点或用户确认的时间，标清“字幕时间/手动”。跳转显示目标秒，实播受平台关键帧与嵌入限制，失败给原站带时链接和可复制时间。不得拿前端定时器作实测。
- 依[同源限制](https://developer.mozilla.org/en-US/docs/Web/Security/Defenses/Same-origin_policy)，不读跨域 iframe 像素。点“截帧”在支持的 HTTPS 环境调用 [getDisplayMedia](https://developer.mozilla.org/en-US/docs/Web/API/MediaDevices/getDisplayMedia)，仅在用户本次授权且能确认本标签页与画面区域时采一帧，按视频可见区裁切，立即停全轨。上传前本地预览确认，拒绝、黑屏、来源不符或不支持则仅插时间点，可附用户自行裁好的图片。不传整屏、不录音、不后台捕获、不下载或代理视频。

**存储**。`storage.py` 仅提供 `put(key,stream)、read(key,range)、delete(key)`。本地私有卷 `/data/library` 默认，云端同语义对接私有对象桶。服务器生成 `租户ID摘要/随机资源ID/文件SHA256.ext`，写 PDF 到 `sources.blob_key`、裁图到 `annotations.image_key`，记录实际字节。上传先验限、暂存、写入独占键，再短事务核额并保存元数据。失败只清理本次新对象，进程中断遗留以只读清单对账。资源经 API 鉴权流回，浏览器以 Bearer fetch 加短期 Blob URL 展示，卸载即回收。

### 3.2 摘录、回跳和插入协议

`POST /annotations` 接受 `{client_id,source_id,node_id,anchor,quote,comment?}`，带截图使用 multipart `meta`（同一 JSON）与 `image`。`client_id` 为一次用户动作生成的随机 ID，同租户重试相同内容返回原结果 200，参数或图摘要不同则 409。返回 `{id,source_id,node_id,anchor,quote,comment,image_url?,markdown}`，其中 `image_url` 固定为鉴权资源路由。`GET /annotations?source_id=…&node_id=…` 按创建时间和 ID 列出，`GET /annotations/{aid}` 解析出处，`GET /annotations/{aid}/image` 读取裁图。摘录快照不可变，后续解释写入笔记。旧 L1 增删 API 不变。

一次时间点插入示例。已验证的 `a1` 只存一次。光标位于“先看”之后，保存成功后，另一设备读文档即能解析同一出处。

```jsonl
{"method":"POST","path":"/v3/annotations","body":{"client_id":"c17","source_id":"s1","node_id":"n7","anchor":{"v":1,"type":"video","snapshot_hash":"a32bf78d51a7559300fa9ea1c70db13b1f491ae3a07361181c7a58f7dc349eef","start_ms":420000,"clock":"player"},"quote":""}}
{"method":"PATCH","path":"/v3/documents/d2","body":{"base_rev":4,"markdown":"先看[出处 · 07:00](lumina://annotation/a1)"}}
```

`anchor={v:1,snapshot_hash,...locator}`。UTF-16 code unit 的偏移均为左闭右开，统一 LF，不切断代理对。Python 按 UTF-16LE 转换边界，禁用检索分词后的偏移。逐项校验用户、来源、节点、类型、版本、区间和非空选文原样匹配。

| locator 例 | 恢复规则 |
|---|---|
| `{"type":"pdf","page":7,"rects":[[0.12,0.31,0.48,0.06]],"from":12,"to":19}` | 页从 1 起。矩形为未旋转裁切页左上原点 `x,y,w,h`，各在 [0,1]，宽高正且不越界。高亮保存逐行矩形和页内偏移，纯框选仅矩形与裁图。跨页按页拆分。 |
| `{"type":"article","block_id":"12-a7c9","from":3,"to":15}` | 在该快照的段内定位，跨段按块拆分。块序号消除相同段落歧义，不存 CSS 选择器。 |
| `{"type":"video","start_ms":420250,"end_ms":423000,"cue_index":37}` | 整数毫秒，区间非负且结束大于开始。单点只给开始，可为 0。字幕须属于该节点，手动点可落在空隙，绑定同源最近前一节点或首节点，`clock=player/cue/manual` 记录时间来源。 |

阅读进度只需页、块或单点。旧无摘要来源只读时按现有原文计算。手工视频点与无字幕链接用规范视频 ID 和分 P 的 SHA-256，后续增加字幕仍可跳转。绑定 cue 时改用原字幕快照摘要。快照不匹配返回 `409 stale_anchor`，仅展示原摘录并给重新选择入口，禁止默默跳到相似段落。

1. 工具条保留当前 `doc_id`、插入点和选择。未打开笔记时让用户选已有或新建。只划重点可单独存摘录。点“插入”时批量按阅读顺序得到各条 `markdown`，内容使用转义的引用文本、可读页码/段号/时间及 `[出处 · 07:00](lumina://annotation/a1)`，图可用 `![截帧](lumina://annotation/a1/image)`。无内嵌二进制、令牌或临时地址。
2. 编辑器把等待期间的光标通过变更映射到新位置，同一笔记一次 transaction 插入，可一次撤销，再走 §3.3 普通保存。切换笔记则保留待插条目，禁止写错目标。重试仅重发同一版本正文，不能再执行插入命令。撤销不删原摘录。AI 答案由用户选“插入讲解”，附同一出处并标明 AI，禁止自动改正文。
3. 点击先按 `aid` 查权限和定位，再导航 `#/learn?source=…&node=…&annotation=…&doc=…`，待页或播放器就绪滚动、点亮或 seek。保留旧 `&t=` 秒链接。无权或缺图时保留可读引用，绝不向第三方解析内部 URI。

### 3.3 笔记库、双链与全库检索

| 方法与路径 | 契约 |
|---|---|
| `GET /documents?parent_id=…&tag=…` | 省略父级列根，传父 ID 列直属子项，tag 可全库过滤。返回 `{id,parent_id,kind,title,tags,rev,updated_at}`，按规范名和 ID 排。`GET /tags` 返回本用户标签与文档计数。 |
| `POST /documents` | `{kind:"folder"或"note",title,parent_id?,markdown?,tags?}`。根的 parent 为 null，文件夹无正文和标签。 |
| `GET /documents/{id}`、`PATCH /documents/{id}` | 读回元数据、正文和面包屑。写 `{base_rev,title?,parent_id?,markdown?,tags?}`，仅更新出现字段，响应完整新版本。移动、改名和所影响的反链更新同事务。 |
| `DELETE /documents/{id}?base_rev=…` | 仅用户明确删除且通过版本校验。非空文件夹 409，拒绝级联。入链保留为未解析，删除笔记不删来源、摘录或复习。实际物理删除实现按 R3。 |
| `GET /documents/{id}/links`、`GET /documents/{id}/backlinks` | 出链 `{token,target_id,status,path?,alias?}`，入链 `{doc_id,title,offset,snippet}`。按文档 ID、正文偏移排序。`GET /documents/suggest?q=…` 返回本用户候选路径，静态路由先注册。 |
| `POST /documents/import`、`GET /documents/{id}/markdown` | 单文件 `{parent_id?,filename,text}`，冲突 409。导出 UTF-8 `text/markdown`，文件名安全，纯文本可直接在 Obsidian 打开。 |
| `GET /search?q=…&scope=all` | `scope=all/source/node/document/annotation`，单页 `limit=1..100`。`{hits:[{channel,score,snippet,target}]}`，target 按类型为 `{doc_id,offset}`、`{annotation_id,source_id,node_id}` 或旧锚点加 `locator?`。 |

- `name_key` 复用 `normalize_key`，名称禁空、路径分隔、`.`、`..` 及链接保留符，规范键 ≤255 UTF-8 字节。父项必须为本用户文件夹，沿祖先拒绝环。标签去重保留显示名。重命名和移动在用户写锁下先检查旧树和新树。
- 正文唯一真本是 `documents.markdown`。服务端解析 `[[标题]]`、`[[目录/标题|别名]]`，跳过转义、图片、代码与公式，`links_json` 只存可重建的目标词、别名、偏移。以库根路径或唯一短名解析，多个重名返回 `ambiguous`，缺失返回 `unresolved`，不自动建表或建文。读入链只扫本用户的投影。改名、移动或新增同名时，保持原本已解析的其他文档引用，按旧解析结果从后向前改写为新路径，保留别名，相关文档重建投影并增加 rev。打开中的旧稿按 409 处理。
- 旧 Markdown 资料仍经 `POST /sources kind=markdown` 建节点，显式 `requires` 优先于推断，`edges` 仅管先修。旧节点可直接访问、编辑、评分或显式复制成文档，复制后两者独立。文档链接从不改变掌握度或跳播。旧导出保持 YAML、先修、L1、时间链接。新文档往返保留标题层级、公式、代码、双链、未知 frontmatter 与正文空行，识别受限 tags 列表，拒绝执行 YAML 对象。未修改内容不重排。导出引用保留可读摘录与内部链接，跨账号仅可读文本，附件按权限另存。
- 全库查询复用 `explore._terms`、BM25+、概念加权与可选向量 RRF。先按用户过滤，再一起算文档频率，旧 source/node 按节点去重，文档与摘录按各自类型和 ID 去重，用稳定复合键打破平分。原文命中给页、段或秒，文档按 UTF-16 偏移回光标。文档及批注不得伪装成 node。旧 `/search` 的通道、排序与 50 题基准单独验。

**私有文章与知识点**

- 上传本地文本时只交正文，最大 8 MiB。服务端用 CommonMark 解析标题、段落、列表、代码和引用，保存为当前用户的私有文章，`url_hash=NULL`。单元保留 `kind`、`locator.block_id`、正文和可选的 `level,number,language`。新文章默认不参加复习。
- `POST /ai/extract-concepts` 指定 `doc_id` 或 `source_id` 之一。模型模式预扣一次日配额，最多取 24,000 字并覆盖长文首尾，返回 `{mode:"model",concepts:[{title,summary,tags}]}`，共 3 至 8 项。未配置模型时 `mode="local"`，仅取真实一至三级标题，允许为空。预览不写入资料库。
- `POST /ai/concepts/review` 接受相同目标和 1 至 8 个用户选中的 `concepts`，每次新建一份独立私有复习资料并返回 `{source_id,enrolled}`。原始笔记、文章及复习状态保持不变。插入笔记大纲走已有文档保存队列。
- `POST /search/ask` 的模型回答按全文验证编号，任何越界编号都拒绝。全文无编号时仅对能在命中片段中逐字找到的要点补注，最终至少需要一个有效来源。

### 3.4 按需导师、复述与复习

沿用 `/ws/tutor` 与 `/ws/tutor/{session_id}`、旧 v1 信封 `{v,session_id,turn_id,seq,ts_ms,type,payload}` 及终片。浏览器可用 `?token=`，入口清除查询串，代理也须脱敏。`player_tick/player_paused` 只更新上下文，`text_selected` 保持旧 L3，`user_utterance` 保持原语音秒数规则。新增两种上行，扩充 `Envelope.type` 与 TS 联合类型。

| 事件 | 行为 |
|---|---|
| `study_ask` | `{text,input:"text"或"voice",seconds?,annotation_id?}`。也可用 `{source_id,node_id,anchor,quote}` 代替已存摘录。服务器取已授权快照、验证范围，才调用模型。纯文字不扣语音秒，语音须正整数秒。 |
| 笔记 `study_ask` | `{text,input,seconds?,doc_id,selection?}`。只读当前用户已保存的 note。检查选文属于该笔记，未划词时取正文前 6,000 字。首片携带 `context={doc_id}`。使用外部模型前预扣一次日配额，本地提示免费。 |
| `section_end` | `{source_id,node_id}`，仅在主动结束小节且允许复述时生成一道迁移问题，沿用 `tutor_reply` 流。自由档需手动“考考我”。拒绝、收起或离开均不阻断下一节。 |
| 下行 | 沿用 `tutor_reply{delta,final,error?}` 和 `interrupted`。首片可带已验 `context={source_id,node_id,annotation_id?,locator}`，终片区分 `model/local`。`invalid_context`、`vision_unavailable`、`quota_exceeded`、`upstream_failed` 均终止该轮，保留可读资料与草稿。 |

1. 划词、框图或划字幕后主动提问。已裁图仅经用户本次选择发送至已配置的视觉模型，按带图消息传受限图字节。仅文字模型先用选文或请补描述，不声称读到了图。使用 `prompts._messages` 的不可信资料边界。出处由服务器构造，模型无权限写笔记、发跳转或签发分数。
2. 结束小节的微追问放在侧栏，可用文字或语音复述。`POST /recalls {node_id,input,answer,seconds?}` 对当前原子评分，返回 `{rating,feedback,grader,next_review_at}`。有效回答按原子走原 FSRS 事务一次，文字记 note，口述记 voice。普通回落注明 `local`，不授严格徽记。`POST /reviews/enroll {node_id}` 可显式加入旧到期队列，重复加入不改已有排期。
3. 复习页沿用旧 `/reviews/due`、`/reviews/voice`、`/reviews/{node_id}/rate` 和 `/reviews/summary`。读写中不自动抢焦点或播放。旧 L3 只在用户确认后追加到旧节点，新文档走 §3.2。严格档同一回答只走下节专用入口，禁止再发普通评分。

### 3.5 用户自选监督

`settings={mode:"gentle",minutes:45,tz:"Asia/Shanghai",source_ids:[],reminder:null,recall:true}` 为缺省读值。`minutes` 整数 30–60，时区取有效 IANA 名称，提醒为本地 `HH:mm` 或 null。用户在资料上选“加入计划”，之后自动拆分。没有资料时展示真实空状态。监督模式与订阅档位独立，`mode=free` 代表自主学习，`plan=free` 代表免费权益。

| 方法与路径 | 请求、结果与前置 |
|---|---|
| `GET /study/settings`、`PATCH /study/settings` | `{settings,rev}`。写 `{base_rev,...改动项}`。校验拥有的来源与权益。当日未结算切档保留阅读、计时，清除待答凭证，重算剩余工作。已结算的日期保留当时模式，温和打卡不可变为严格验真。自由档立刻停催，时区调整下一学习日生效。 |
| `POST /study/today` | 按服务器当前时间创建或对齐唯一日行，重入不重复排。返回 `{local_day,tz,mode,rev,items,focus_sec,running,quiz_state,checked_at}`。`GET /study/days?from=…&to=…` 只读已发生的日期。 |
| `POST /study/focus` | `{local_day,base_rev,action:"start"或"stop"}`。按服务器时间从 `focus_started_at` 计算差值，不能上报秒数。并发起停仅一次成功，换日先在旧日边界停止。`free` 可用 `POST /study/records {local_day,base_rev,text}` 自主记录，无徽记。 |
| `POST /study/progress` | `{local_day,base_rev,item_id,through}`，through 是该项内单调递增的页内偏移、段内偏移或毫秒。返回新日行。只推进当前项，服务端比对范围、顺序和末端，禁止指定 done 或分数、修改非当日任务。 |
| `POST /study/challenge` | `{local_day,base_rev}`。仅严格档当日全部任务完成后，服务器从本日内容选一段，生成 1–2 分钟可答的题，返回 `{challenge_id,question,expires_at,rev}`。有顺延的待验内容时优先考该段，允许仅有待验内容的学习日取题。 |
| `POST /study/checkin` | `{local_day,base_rev,challenge_id,input,answer,seconds?}`。返回 `{passed,rating,feedback,checked_at,rev}`。仅服务器可点亮，失败可重新取题。普通复习成绩、客户端计时或手动评分均不能替代。 |

**拆分与顺延**。`items_json` 存当天有序 `[{item_id,source_id,node_id,from,to,unit,budget_sec,through}]`。自由记录为独立 `{kind:"record",text,at}`，不参与完成计算。按加入顺序从各来源计划游标出发，PDF 按页、文章按块，按每分钟 400 个非空白字符估时（每单元至少 15 秒），视频按实际时间跨度，重叠 cue 不重计。超过日预算则切到字符边界或毫秒点，尾项允许不足 30 分钟。整页无字但有图时用页完成标记 `unit=page,from=0,to=1`。无时间线的链接提示补交，不填假任务。

- 日界由服务器按已保存时区计算，禁止客户端补签。`db.tx` 内以 `user_id,local_day` 唯一建日，任务 ID 取用户内来源、节点和区间的稳定摘要。重复开页同日同计划。时区变更把生效 UTC 边界和待用时区存 settings，已生成日不可重复领任务。跨端旧版本或旧日写 409。
- 转天只从累计确认的 `through` 继续，把漏学余段放最前，再填新内容。跳过多日也只生成当天，不补亮漏掉的日期。例，45 分钟视频计划当天只到 18:00，次日从 18:00 开始，到 63:00 或片尾。修改最后阅读位置、拖动播放条或后台时钟都不推进任务。
- `free` 无自动计划与催促。`gentle` 非空任务全完成即写当日 `checked_at`。`strict` 全完成只进入待验。读完未通过的日子保留学习进度与未打卡事实，次日把未通过的参考范围随 `quiz_json` 顺延并补新任务，无新材料时仅重考。跨日复用参考内容，不复用题票或补发昨日打卡。平台无可信播放进度时只记用户确认过的学习区间，明确标注自报，不能宣称已核验真实在屏时长。
- 题目与标准答案不由客户端指定。严格题以不可变原始 atom 为参考，`quiz_node_id` 加 `quiz_json={challenge_id,question,range,expires_at,state,result?}` 绑定本人、日期、任务和修订号。题票最晚当日结束或发题后 120 秒失效。先短事务将 pending 改 grading，锁外调用苏格拉底提示与口述评分，提交时重验日期、模式、修订、票、内容与权限。超时可重开，迟到结果作废。
- 使用 `parse_oral_grade` 并保留否定、逐字复读限制。有效模型 `rating>=3` 才通过。缺模型、超额、无效 JSON 或超时不授章，显示原因，可重试。有效评分不论通过与否，同事务消费票、扣应扣的语音秒、更新被考节点 FSRS、写一条 review_log，仅通过才填 `checked_at`。重放已消费的同票返回已有结果或 409，绝不重复调用、扣秒或记日志。

### 3.6 云端权益与提醒

- `GET /entitlements` 返回 `{plan,plan_until,storage_bytes,storage_limit_bytes,ai_day,ai_used,ai_limit,features}`，月语音继承旧 `/me`。首发分档采用下列工程默认值，统一在服务端配置，`free` 保留基础读写、导出、计时、单来源温和计划与每日少量 AI，`pro_month/pro_year` 增加空间、深度模型及多来源计划。三档均可选择，免费严格验真受每日 AI 余量约束，取题前提示，额度不足不虚发。月年只区分有效期。过期按免费权益，保留已有数据和读、导出能力。
- `users.plan/plan_until` 仅可信订阅系统同步，用户 API 不接受升档。未知旧套餐在迁移前核对映射，保留原始值。按 UTC 日期原子重置 AI 次数，独立于学习日和既有 UTC 月语音额度。对外定价、实际额度与支付渠道是上线配置项，本契约不接真实扣款。验收用低额度夹具验证两端最后一次并发争用。
- 外部生成或评分每次接纳前，按用户条件更新 `ai_day,ai_used`，有 turn 或题票时先拦重放，已发上游的失败占本次调用，未发不计。旧接口的模型路径、WS、L3 与严格问答同口径，免费检索只走本地 BM25+，本地模板不算模型。语音仍按旧入口规则或新语音输入计一次，纯文字新路径扣零秒。超额只关对应能力。
- 空间按私有原文、本人 node 正文/L1、文档正文、摘录文字的 UTF-8 字节与 PDF/图二进制实际长度计算，共享原文不重复计。旧无哈希来源按有节点的用户各计一次。写入锁内按新旧差额条件更新 BIGINT 计数，重放不增，减少占用始终允许。身份切换清空内存、草稿视图、对象 URL、WS 与计时状态，重新取 `/me` 后按用户恢复。
- 提醒默认仅应用内今日列表。用户主动开启后，HTTPS 桌面用 Notification，移动端用 [ServiceWorkerRegistration.showNotification](https://developer.mozilla.org/en-US/docs/Web/API/Notifications_API/Using_the_Notifications_API)。新增同源静态 `/sw.js` 只处理通知与点击，不缓存私有请求。前台运行或恢复时检查到期，读写播放期间静默，按用户、本地日、设备去重。拒权或不支持退回应用内，应用完全关闭不承诺定时送达。不接微信、短信。

## 第 4 章　前端架构与关键选型

### 4.1 唯一编辑器为 CodeMirror 6 Live Preview

**决定依据**是用户日后能用任意纯文本工具继续编辑同一份笔记，以及移动选区和光标能在插入出处后稳定恢复。接受当前语法片段在编辑时露出 Markdown 标记，其余区域即时排版，全程一块编辑面。下表比较同一功能范围的依赖组成与实现成本，未安装三套库跑包体基准。

| 候选 | 所见即所得、包体构成 | 公式、代码、双链和出处 | 安卓触控与代价 |
|---|---|---|---|
| **[CodeMirror 6](https://github.com/codemirror/view/blob/main/src/decoration.ts)** | 文本为真本，按需装 state/view/commands/lang-markdown 与解析器。用装饰隐藏非活动标记，需自建块样式 | KaTeX 替换装饰，围栏按语言加载，双链补全与引用 widget 保持源码偏移 | 原生选区配合组合输入保护。需专项验证跨装饰拖动、软键盘和长文虚拟渲染 |
| [Milkdown](https://github.com/Milkdown/milkdown) | ProseMirror、remark、预设与插件，块级富文本交互完整 | 数学与围栏走插件，双链与卡片须补 schema 及双向转换 | 富文本节点便于触控工具条，需解决节点选区、中文输入与原文往返格式变化 |
| [Tiptap](https://tiptap.dev/docs/editor/markdown) | ProseMirror、扩展、Markdown 转换层，React NodeView 灵活 | 数学、代码可扩展，链接和出处需 tokenizer、节点与序列化对应 | 卡片按钮易做，需维护富文本位置与源码偏移的转换及键盘焦点 |

只引入第一行。`web/src/editor/` 下 `NoteEditor.tsx` 管实例生命周期，`preview.ts` 管装饰，`wiki.ts` 管补全和反链，`citation.ts` 管引用映射，`outline.ts` 管标题树，`save.ts` 管串行保存。活动笔记复用同一 EditorView，切换时保存编辑状态并释放旧视图，不随 React 输入重新建树。

- 语法树覆盖标题、引用、任务列表、粗斜体、链接和围栏。可见区增量装饰，影响块高的替换走 StateField。`$…$` 与 `$$…$$` 延迟加载 [KaTeX](https://katex.org/docs/options.html)，`trust:false`，错误保留可编辑源码。代码可复制、语言高亮按需加载。大纲点击定位，双链键入第二个 `[` 即补全。出处卡片含引文、来源、页码或时间和可点缩略图。
- `Mod+B/I`、`Mod+S`、`Mod+K`、撤销重做、Esc 分别对应排版、立即保存、全库搜索、编辑历史和关闭最上层。编辑器焦点下禁播放空格与复习数字键。IME 组合期间不替换所在行、不拦按键、不提交半个拼音。选区跨装饰时还原原文，长按拖柄优先。
- 停笔 600 ms 合并保存，切页前 flush，单文档仅一请求在途。响应只推进对应 rev，期间新编辑继续排队。断网显示“本地草稿”，按已验身份和文档 ID 恢复。跨端以服务器为准，重新聚焦刷新目录、笔记修订、位置及今日任务。旧响应不得回写新账号。无实时多人协作。

### 4.2 唯一 PDF 路线为 pdfjs-dist

`web/src/reader/pdf/` 中 `PdfReader.tsx` 管文档和虚拟页，`PdfPage.tsx` 用 [同一 viewport 渲染 Canvas](https://mozilla.github.io/pdf.js/examples/) 与 [TextLayer](https://github.com/mozilla/pdf.js/blob/master/src/display/text_layer.js)，`coordinates.ts` 管坐标逆变换，`clip.ts` 只裁当前页。应用与 worker 锁同一版本，使用 Vite 本地资源 URL，`getDocument` 携同源鉴权头和 Range。禁加载用户指定的 worker 或远端脚本。

- 只渲染视口内页及前后各一页。滚出取消 renderTask，释放画布、文本层和对象 URL，保留高度占位。缩放中暂用 CSS 预览，结束按目标比例重绘。并行 render 至多 2，单画布最多 800 万像素，限制 DPR 保住平板内存。
- 文字取 DOM Range 的行框，框选模式由 Pointer Events 画矩形。扣页容器偏移并消除 CSS 缩放，四角经 [PageViewport](https://github.com/mozilla/pdf.js/blob/master/src/display/page_viewport.js) 转 PDF 坐标，再映到 rotation=0 的裁切页归一化。回跳反向计算。截图按实际 backing store 与显示尺寸比裁 Canvas，不把工具条、图层或整页送上云。文字层与旧抽取偏移不一致时保留原引文且按矩形回放。
- `reader/article/` 用结构化块渲染正文、字距和行宽，`reader/video/` 包含官方播放器、字幕查找、时间点与授权截帧。三者共享 `selection → annotation → insert/ask` 和 `openLocator` 四个小函数，禁止另造通用渲染引擎。

### 4.3 三端布局与加载门禁

| CSS 视口 | 默认阅读与写作 | 手势及可达性 |
|---|---|---|
| >1280 px 桌面 | 左 240 px 资料与目录树，中间阅读，右侧当前笔记和可折叠大纲。分隔线可拖。无来源时笔记铺满 | 全库搜索、反链、今日与复习可独立进入。导师从选区展开，关闭还原光标 |
| 768–1280 px 安卓平板优先 | 横屏 55/45，竖屏 50/50，均保持左读右写。目录改抽屉，两侧独立滚动，最小各 320 px，可收起一侧 | 触点 ≥44 CSS px，原生长按选字、拖柄、两指缩放。显式框选才拦单指滚动。旋转和软键盘出现保留页锚、草稿与分栏比例 |
| <768 px 手机 | 阅读、当前笔记、今日、复习单栏切换，突出到期卡与打卡。选区底部工具条一键插入并可返回原位 | 避开安全区与软键盘，无 hover 依赖。口述不可用时可键入。阅读中无催促弹窗 |

- `#/learn` 进入工作台，`#/index` 全库，`#/review` 复习，新增 `#/today`，`#/graph` 先修图退到工具。首屏空库只给“新建笔记 / 添加资料”。每页提供加载、空、无权限、失败重试、超额或离线状态，读写不受 AI 报错遮盖。示例入口、学科实验、预检、跳播、速览全部显式选择。
- `AskPanel` 默认收起，点选区才挂 `useTutor`。`Companion`、Orb、VRM、VisionOS 晶核、three 与专属 CSS 只在用户开启“陪学模式”后动态 import，关闭释放 RAF、GL、音频与监听器。`labs/registry` 仅从示例动态进入。主包不得静态引入演示数据或实验关键词。
- 以下均为**待测预算**。生产冷启动空库首屏 JS+CSS gzip ≤250 KiB，首次编辑增量 ≤220 KiB，公式首次加载另计 ≤150 KiB JS+CSS，字体单列。打开 PDF 才取主库与 worker，两者 gzip 合计 ≤900 KiB，CMap/字体按需单列。用 Vite 产物压缩统计及浏览器禁缓存瀑布共同验。默认读写阶段 3D、实验、专属样式、模型资源请求数和舞台 RAF 均为 0，非 PDF 路径 PDF 资源 0。

## 第 5 章　防御白名单与复杂度限制

只保留下列有明确故障对象的边界。**白名单外额外防御 = 0**。

| 边界 | 实施与负例 |
|---|---|
| 租户与权限 | 云端 HS256、过期/未生效/重复凭证拒绝、HTTP 401、WS 1008、验签覆盖伪造租户头。SQL 绑定参数。目录、搜索、下载、导出、WS 上下文、预览、测验均先限定用户。文件、私有响应 `private,no-store`，对象键与票据不进日志。静态资源白名单仅新增固定 `/sw.js`。 |
| 网页 [SSRF](https://cheatsheetseries.owasp.org/cheatsheets/Server_Side_Request_Forgery_Prevention_Cheat_Sheet.html) | 仅 HTTP:80 与 HTTPS:443。复用 `validate_public_url`、`_public_ip` 的值域，禁凭证、混淆主机、控制符与反斜杠。每跳解析全部 A/AAAA（含映射 IPv4），空结果或任一非公网即拒，覆盖本机、内网、链路本地与云元数据地址。仅连本跳已核准 IP，核对 peer，Host/SNI 与 TLS 证书按原主机，禁止校验后交普通客户端二次 DNS。 |
| 取文限制 | 固定 GET，无系统代理、Cookie、Authorization 或自带请求头转发。手动合并相对 Location，最多 3 跳，每跳重做完整校验。连接 ≤3 秒，含 DNS/跳转/读在内总计 ≤10 秒，解压后流式上限 5 MiB，仅 `text/html`。禁止二次抓图片或脚本。不得复用或重配字幕端点。 |
| [上传与文件](https://cheatsheetseries.owasp.org/cheatsheets/File_Upload_Cheat_Sheet.html) | multipart 解析前限制实际流量（整请求 ≤60 MiB），文件独立计数。PDF ≤50 MiB、≤1,000 页、索引 ≤8 MiB，校验 MIME、签名与有界解析，拒绝加密/损坏。截图只接 PNG/JPEG/WebP ≤3 MiB、≤800 万像素，解码核型并重编码去元信息。拒绝 SVG、伪 MIME、任意路径与超限分片。服务端自造键，卷在静态目录外。 |
| 内容与模型 | 文章、笔记、字幕、模型输出按不可信文本渲染。禁原始 HTML、可执行 URL、自动外图和 PDF 脚本。外链只允许 http(s)，内部 URI 专用解析。模型只见本次选择和必要上下文，点击确认才写入。播放器消息核对目标 origin 与 iframe Window。 |
| 有界并发与一致性 | WS 入帧 ≤15 KiB，仅笔记 `study_ask` 放宽至 48 KiB 以容纳 6,000 字选文和 3,000 字问题。`_TURN_LIMIT=256` 的已接纳轮次 FIFO，预览预留说话槽，换轮先发旧轮 interrupted 终片。复用 `db.pending` TTL 3600 秒、全局 1024、每用户 64。复用用户事务、CAS、日主键、单次票与条件扣量。旧轮重放保护范围仅限单连接窗口。 |

禁止为 Phase 1 引入微服务、Redis、Celery、Kafka、ES、强制向量库、独立图数据库、CRDT、双编辑器、通用插件市场、常驻无头浏览器、后台轮询调度集群或自建支付账本。目录、标签和链接先走用户内索引与小投影，日计划按需生成。没有压测证据不另起缓存、分库、事件总线或通用仓储层。

## 第 6 章　三次独立交付与验收门禁

每个 Wave 从上一个已验收提交切出，能从空库启动，也能用独立旧库副本升级。每次都交可用界面、服务、数据读回和证据，不需等待下一 Wave 才能跑。下列路径权限只对未来对应实现生效，本次只交蓝图和证据包。

### 6.1 共用 verify 约定

Wave 1 新建根 `verify` 可执行入口，后续沿用。下列是实现目标，当前分支没有新增脚本。`./verify waveN --base <上次验收提交>` 在仓库根目录运行，任一项失败返回非零，重跑先前 Wave，用 `git diff --check`、`check_worker.py --base`、逐文件统计（含 CSS）和 §2.3 预算守范围。`check_worker.py` 由外层调用，`--test-cmd` 指向 verify，防止互相递归。

共同允许 `verify`、`tests/`、`scripts/`、`web/scripts/`、本轮 `.orch/runs/run-lumina-v3-wN/`。前端共同允许 `web/src/{App.tsx,main.tsx,api/,components/,state/,lib/,styles/}`，后端共同允许 `lumina/app.py` 路由接线。其余仅限下节各自列出的文件及 §2.3 对应新模块。提交锁文件仅随实际依赖变化。禁止改旧证据、外部真实库、在线账号、主分支与字幕端点策略。

实现时将以下**已有命令**编入 verify。`LUMINA_E2E_PG_URL` 必须指向该轮新建空 PG，脚本隔离宿主配置，SQLite/PG 日志分别归档。`scripts/e2e_support.py` 与 `web/scripts/e2e_browser.mjs` 当前写 v2 证据路径，先改为本轮输出目录。禁止用 mock 页面、TestClient、已有报告或跳过项替代真进程结果。

```sh
set -eu
uv sync --frozen --extra pg
(cd web && npm ci && npm run typecheck && npm run build && node scripts/test_labs_math.mjs)
uvx ruff check --select E9,F63,F7,F82,F401,F811,F841 lumina tests scripts deploy
uv run pytest -W error -q
uv run python deploy/verify_pg_sql.py
env -u LUMINA_E2E_PG_URL uv run python scripts/verify_e2e_live.py
LUMINA_E2E_PG_URL="${LUMINA_E2E_PG_URL:?dedicated temporary PG required}" uv run --extra pg python scripts/verify_e2e_live.py
uv run python scripts/verify_saas_auth.py
uv run python scripts/verify_streaming_tutor.py
uv run python scripts/eval_pedagogy.py
uv run python scripts/bench_search_quality.py
uv run python scripts/bench_cognitive_diff.py
uv run python scripts/stress_benchmark.py
(cd web && node scripts/e2e_browser.mjs)
uv run --with playwright==1.58.0 python scripts/verify_audit_ui.py
```

- 每轮另实现 `scripts/verify_v3_wN.py` 与 `web/scripts/e2e_v3_wN.mjs`，由 verify 依次在隔离数据库、真实 Uvicorn HTTP/WS 与生产构建 Chromium 执行。安装所需 Chrome、Playwright Chromium 和 Docker。旧 17 项 Chrome 的意图逐项迁移，改为从新入口显式进入可选功能，保留故障注入、语音额度、示例数学与 WebGL 恢复测试。
- 保存命令、完整 SHA、退出码、UTC 时间、端口、环境版本、设备/视口、请求和预期与实得值、脱敏截图与瀑布。硬门禁包括两库各 6 组旧闭环、外键与迁移对账、JWT 双用户隔离、稳定 50 题原锚点、SQLite 混合压测无 5xx/锁错、打断 ≤150 ms 且旧残片 0。对比基线记录测试增删原因，拒绝靠删断言达标。
- 真机或外站不可用则标“未验”，与本地自动化分列，缺该项不得宣称该能力通过。R2 前端由未参与设计编码的一方合审截图与 diff。涉及私有访问、权限、真实删除或计费的集成提交按 R3，由两个不同且未参与设计编码的模型家族盲审同份证据与 diff，双 PASS 才交付。门禁发现敏感路径自动升 R3。

### 6.2 Wave 1　先让一篇笔记跨端可写、可找、可带走

**依赖与命令**　基线 `v1.4.2-clean.0`，安装 CodeMirror 6、Markdown 支持和 KaTeX，保留现有后端驱动。`./verify wave1 --base v1.4.2-clean.0`。交互原型 R2，含私有文档、删除及八表迁移的合并包 R3。

**额外允许**　`lumina/{db,explore,notes,courses,reviews}.py`、`deploy/{postgres_init.sql,verify_pg_sql.py}`、`web/package{,-lock}.json`、`web/src/{editor/,library/,views/}`。建完整八表和旧库迁移，先开放文档树、导入导出、搜索、旧视频与节点兼容、按需舞台。暂不开放尚未实现的资料种类或打卡操作。

**过关实证**

1. 旧五表含共享课、双用户手改、L1、日志及未解先修。两库连续升级两次，8 表、82 列、11 个外键一致。SQLite → PG 的 dry-run、dump 重放与真实迁移摘要相同。回放一份不匹配的目标，失败且无部分提交。
2. A 在安卓平板用中文输入法写含公式、代码、别名、同名文档与中文路径的笔记，电脑重新登录搜到，移动父目录回查反链，导出再导入文本可比。两端同 rev 并写只成功一次。B 伪造父级、链接、查询、导出均读不到 A。旧图谱、排期和 `full` 播放不随文档编辑改变。
3. 记录安卓设备型号、浏览器与横竖屏，10 万字符稿中连续输入 100 次，按键到可见更新 P95 ≤100 ms，无丢字和错选。核验首屏成本、无默认 WS/3D/实验请求，显式启用后可关闭并释放。无网、超额、空库与冲突各留图。

### 6.3 Wave 2　把阅读、出处与按需讲解连起来

**依赖与命令**　基于 Wave 1 验收 SHA，锁定 `pdfjs-dist`、`python-multipart`、pypdf（仅核页数与加密状态）、Trafilatura 与 Pillow。`./verify wave2 --base "$W1_SHA"`。阅读控件 R2，含联网抓取、防 SSRF、私有对象读写和 WS 租户上下文的集成 R3。

**额外允许**　`pyproject.toml`、`uv.lock`、`lumina/{courses,subtitles,models,explore,tutor,prompts,reviews,adapters,library,usage}.py`、`deploy/docker-compose.yml`（仅私有存储配置）、`web/package{,-lock}.json`、`web/src/{reader/,editor/,library/,views/learn/,views/companion/,views/IndexView.tsx}`。`adapters.py` 只加视觉消息支持。逐字比较基线字幕开关、提取与地址守卫。

**过关实证**

1. 用真实 100 页文字 PDF、可授权访问的公开文章、两平台各一条可嵌入视频，走上传/抓取/导入 → 划选或截图 → 插文 → 另端点击还原。验证文章清洗、重复段、首页与末页、跨页、emoji、90° 旋转、双倍缩放、B 站分 P、0 秒与毫秒字幕。PDF 四角回放误差 ≤2 CSS px，文章字符区间完全一致，视频记录请求秒与实播秒，偏差超过 2 秒或无法读数须标降级并验证手动定位。时间点与实际授权截图分别验。
2. 桌面 1440×900、安卓真机横竖及 768/1280 边界、手机 390×844。连续翻页 30 次，已预取页切换到清晰可选文本 P95 ≤300 ms，实测 Canvas 数有界。检查选区、软键盘、截图取消、禁嵌与权限拒绝。两种存储验证 Range、错误类型、大小超限、失败清理与 B 无权读图。模拟视口不能抵真机。
3. 受控 DNS/网络夹具覆盖混合地址、重绑定、违规重定向和超限解压，确认无未核准连接。真实公网正例单列。真实 WS 对选文、裁图、字幕、复述、打断及跨用户上下文断言。受控模型仅验证协议，获准的实模型另验解释与视觉能力。用首次 Good 读回两天后排期。

### 6.4 Wave 3　形成可选择的每日计划、验真与权益闭环

**依赖与命令**　基于 Wave 2 验收 SHA、受控评分端、HTTPS 通知环境与测试权益。`./verify wave3 --base "$W2_SHA"`。UI R2，计量、权限、静态资源放行与验真集成 R3。

**额外允许**　`lumina/{db,models,usage,reviews,notes,courses,tutor,prompts,study_context,sources_v3,annotations,explore,documents}.py`、`web/public/{sw.js,manifest.webmanifest}`、`web/src/{study/,reader/,views/ReviewView.tsx,views/companion/}`。保留旧复习页入口，今日与权益组件另建。

**过关实证**

1. 同一账号跨设备验证默认 gentle、切 free 零提醒、计时双开只记一次、三种资料 30/45/60 分钟和尾项、漏两天只排一次、跨午夜与夏令时。固定时钟覆盖边界，真进程另验当天写入与重启读回。
2. strict 依次尝试未读完、低分、复读、错误 JSON、过期、跨用户票、换档和并发双提交。只有完成且有效高分才亮，日志、排期、计量逐项对账。重启后已验记录仍在。拒绝通知和关闭 3D 后完整学习路径仍可走通。
3. 分别用免费、月、年和过期测试权益，双端争抢最后一次 AI、最后一秒语音和剩余空间，不能超扣。验证拒权与移动端通知点击回今日、桌面安装壳、切号清理。无实际付费行为。上线前由业务确定额度、定价与可信订阅来源。
