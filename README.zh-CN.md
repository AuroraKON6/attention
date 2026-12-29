<p align="center">
  <img src="docs/assets/logo-peak.svg" width="116" alt="Attention 01-Peak 标志" />
</p>

<h1 align="center">Attention</h1>

<p align="center"><strong><em>attention is all we need</em></strong></p>

<p align="center">
  本地优先的学习工作台：把深读、笔记与复习连成一条可追溯的闭环。论文、PDF、视频与你写下的每个字都留在自己的设备上，AI 只是一个需要你明确授权、全程可审计的助手。
</p>

<p align="center">
  <a href="https://github.com/AuroraKON6/attention"><img alt="Source v1.4.2" src="https://img.shields.io/badge/source-v1.4.2-c96442?style=flat-square" /></a>
  <a href="LICENSE"><img alt="License MIT" src="https://img.shields.io/badge/license-MIT-217058?style=flat-square" /></a>
  <img alt="Platforms" src="https://img.shields.io/badge/platform-macOS%20arm64%20%C2%B7%20Windows%20x64-574e46?style=flat-square" />
  <img alt="Stack" src="https://img.shields.io/badge/stack-Python%203.12%20%C2%B7%20React%2019%20%C2%B7%20Electron-535c98?style=flat-square" />
  <img alt="Tests" src="https://img.shields.io/badge/tests-2%2C096%2B-736960?style=flat-square" />
</p>

<p align="center">
  <a href="README.md">English</a> · <strong>简体中文</strong>
</p>

<p align="center">
  <a href="#为什么是-attention">核心理念</a> ·
  <a href="#功能巡礼">功能巡礼</a> ·
  <a href="#安装与构建-v142">安装与构建</a> ·
  <a href="#架构总览">架构</a> ·
  <a href="#本地开发">本地开发</a> ·
  <a href="#自托管">自托管</a> ·
  <a href="#许可与致谢">许可致谢</a>
</p>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/01-today-dark.png" />
    <source media="(prefers-color-scheme: light)" srcset="docs/assets/01-today-light.png" />
    <img src="docs/assets/01-today-light.png" width="100%" alt="Attention 今日页浅色与深色主题：智能侧栏、今日主线 Hero、番茄钟、今日状态反思与年度学习热力图" />
  </picture>
</p>

## 为什么是 Attention

- **从结构上就是本地优先。** 笔记、资料、复习记录与学习日全部存放在 8 张表的 SQLite 数据库和私有资料目录里，不依赖任何云端账号或托管后端。桌面端运行只监听回环地址的 Sidecar（`127.0.0.1`、随机端口、每次启动独立 JWT 密钥），所有文件都在你的用户数据目录下。
- **深读与写作永远排在第一位。** 默认的阅读、写笔记不会启动陪学、WebSocket 或重型动画；伴学模式、3D 光球与 AI 都需要你主动开启。
- **AI 是显式、可审计、可选的。** 没有任何模型密钥时也能用本地抽取式检索与问答。调用云端模型前，同源外发预览会先展示元数据摘要（用途、目标服务/模型、版本、字符与图片/语音数量、`context_hash`）供你确认，而不是全文 diff；确认后的调用记录在脱敏审计环里，并且永不包含标记为「AI 不可见」的笔记。
- **一切结论都能回到原文。** PDF 框选、网页/视频摘录以及论文证据矩阵都保留可以跳回精确页面、矩形区域、时间点或段落的引用链接；`attention-flow` 流程图是嵌在笔记里的行内可视化块。
- **隐私有真正的物理开关。** 单篇笔记的 `ai_excluded` 锁会沿目录树向下继承，并传递到由它派生的资料。被锁定的对象对搜索重排、Studio、Vibe、知识点提炼、划词解释、图谱洞察、严格验真、Agent 以及外发预览全部隐身，且与不存在的对象返回同样的 404。
- **以工程纪律防“屎山”。** 固定 8 张表、84 列、11 个外键、8 个索引的结构在 SQLite 与 PostgreSQL 上双库核验；文本文件单文件不超过 600 行；冷启动 gzip 预算由测试强制守住；2,096 个后端测试、193 个桌面测试、15 个 Agent 测试与一整套真实 Chrome 端到端用例常驻回归。

## 功能巡礼

### 1 · 三合一阅读器：读什么都能标出处

<table>
<tr>
<td width="58%"><img src="docs/assets/02-reader-pdf-citation-light.png" alt="工作台左右分栏：PDF 第 2 页框选公式高亮，旁边是带 KaTeX、双链与可回跳引用卡的 Markdown 笔记" /></td>
<td width="42%">

- **一个工作台，三种阅读器：** 支持最多 1,000 页的 PDF.js 阅读器、带 SSRF 防护抓取的纯净网页阅读器，以及 Bilibili / YouTube 官方嵌入播放器（带时间戳字幕轴）。
- **框选 PDF 上的公式与图表**即可裁剪为带归一化矩形坐标的引用卡；点击引用卡会跳回原页并高亮精确的方框。
- **CodeMirror 6 + Markdown 实时预览：** KaTeX 数学公式、`[[双向链接]]`、行内引用卡、画笔墨迹与本地草稿。
- **`attention-flow` 流程图：** 嵌在笔记里的行内可视化块——以经过校验的 JSON 代码块保存，默认渲染纯 SVG 预览，可一键进入全屏 React Flow 编辑器（自动排版、撤销/重做、导出 SVG/PNG）。

</td>
</tr>
</table>

<p align="center">
  <img src="docs/assets/03-notes-flowchart-dark.png" width="100%" alt="深色主题下的 attention-flow 全屏编辑器：紧凑的 7 节点 Transformer 前向流程图、清晰边标签与导出 SVG/PNG 按钮" />
</p>

### 2 · 今日：节奏、反思与复习

上方浅/深色对照大图即为今日页仪表盘。

- **今日主线 Hero** 自动挑选下一步：先清到期复习、接着读取当前计划，或续上最近一篇笔记。
- **番茄钟 + Electron 悬浮迷你计时窗：** 25/5、45/10、50/10 三档预设与环境混音；独立无边框 **280×112** 置顶迷你窗口，跨路由同步倒计时。
- **每日状态与一句话复盘：** 5 种状态（很棒 / 平稳 / 平静 / 疲惫 / 压力）与 280 字以内的一句话，配有只读复盘日历与乐观并发保护。反思不会改变打卡或热力图等级。
- **年度学习热力图：** 聚合专注时长、复习次数、笔记与标注，展示活跃天数与连续天数。
- **三档监督模式：** 自由、温和（完成即自动打卡）、严格（完成计划后须通过两分钟随机验真才可打卡）。
- **FSRS-6 遗忘曲线：** 21 个固定权重、90% 目标留存、1–4 评分、间隔预览与复习日历。

### 3 · 全库 AI 与 Vibe 交互式图解

<table>
<tr>
<td width="42%">

- **`#/index` 同时检索四个通道：** 笔记、资料、课程节点与摘录；BM25+ 混合排序，可选向量重排（搜索基准 50/50 命中第一）。
- **带引用的综合回答：** 四档思考深度，可选云端模型或本地提炼，支持朗读与语音口述。
- **Vibe 交互式图解学习：** 以结构化块流式输出——可交互的净化 SVG 图解、分步讲解、对比表、公式拆解、树/时间线/流程/层级等 13 种视图。
- **复述与改模型：** 用自己的话讲一遍，Vibe 并排画出「你讲的模型」与「改好的模型」，保留学习地图，并可把整段学习存为笔记。

</td>
<td width="58%"><img src="docs/assets/06-vibe-diagram-dark.png" alt="深色主题 Vibe 交互式图解：缩放点积注意力架构 SVG、分步切换、笔记库出处引用与追问入口" /></td>
</tr>
</table>

### 4 · Studio：十合一创作台与原生可编辑 `.pptx`

<table>
<tr>
<td width="58%"><img src="docs/assets/04-studio-mindmap-light.png" alt="浅色主题 Studio：可折叠 Transformer 思维导图、节点详情、导出 SVG/PNG 控件，背后可见十项创作工具与作品列表" /></td>
<td width="42%">

- **十种 Studio 格式：** 音频概览、演示文稿、视频概览、思维导图、学习报告、闪卡、测验、信息图、互动网站与漫画。
- **可折叠思维导图：** 支持平移缩放、节点详情、就节点追问，并导出 SVG / PNG。
- **16:9 图文或绘本幻灯片：** 可编辑大纲、演讲备注，并导出**原生可编辑 `.pptx`**——真正的 OOXML 形状与文本（不是整页截图），内置 7 种版式与 4 组配色。
- **永久免费的离线导出：** 闪卡与测验可导出单文件离线自测 HTML 与 Anki TSV；确认后的卡片还能加入 FSRS-6 复习。

</td>
</tr>
</table>

### 5 · v1.4.2 论文套件：阶段门控、三遍研读与证据对比矩阵

<table>
<tr>
<td width="42%">

- **学习阶段门控：** 五档阶段（通识与考证、中学阶段、自律备考、大学本科、研究生与科研）。只有 `undergrad` 与 `grad_research` 可开启论文套件，其他组合一律返回 `422 invalid_learning_profile`。
- **论文三遍研读模板：** 快速分诊 → 方法与证据批判 → 复现与综合；从笔记工具栏一键插入，支持单次撤销并保护已有 frontmatter 不被覆盖。
- **只读论文证据对比矩阵：** 单目录最多 30 篇、每格最多 8 条引用、响应不超过 512 KiB；基于只读快照，绝不改写原笔记。已核验 PDF 出处可直接跳到标注，跨账号或缺失的引用标为未验证；导出的 Markdown 逐字节可复现。

</td>
<td width="58%"><img src="docs/assets/05-paper-matrix-light.png" alt="浅色主题只读论文证据对比矩阵：3 篇合成论文、自记轮次徽章、已核验 PDF 引用跳转、未验证出处与导出 .md 按钮" /></td>
</tr>
</table>

### 6 · 11 套原创主题背景、洁净登录与无账号先体验

- **11 套内置皮肤：** 静谧原纸 + 10 套原创程序化动态背景——MatrixCascade、SignalGrid、OrbitalDots、ContourLines、AuroraVeil、SilkFibers、PrismWaves、HarmonicGrid、LightSlats、StarfieldText；均支持浅/深配色、页面作用域（`index`、`learn`、`graph`、`today`、`review`）、蒙层透明度与模糊调节。
- **本地自定义背景：** 支持 PNG/JPEG/WebP（≤30 MB），自动缩放到 1920 px 并压缩为 1.8 MB 以内的 JPEG data URL，按账号保存在本机。
- **洁净的 MIT 登录页：** 分栏认证入口，使用原创纯 SVG/CSS 的 01-Peak 品牌视觉（五棱柱、彩虹折光与轨道环），零视频、零远程素材。
- **无需账号先体验：** 访客练习模式在本地完成确定性的完形填空、翻卡与导出，零学习接口调用、零 WebSocket。

<p align="center">
  <img src="docs/assets/07-auth-brand-light.png" width="100%" alt="Attention 浅色登录页：原创 01-Peak SVG 品牌视觉、验证码/密码/注册标签、先体验入口与连接状态" />
</p>

## 安装与构建 v1.4.2

本仓库是 Attention **v1.4.2 功能基线**的**洁净 MIT 源码**，包含构建并运行 Web 端、本地后端与 Electron 桌面外壳所需的全部代码。此前发布在 `AuroraKON6/attention-releases` 上的旧版 `v1.4.2` 预编译安装包早于本次开源洁净重写，由早期私有仓库（`78b379e`）构建，并非洁净 MIT 构建，不建议使用。洁净的 **Ed25519 签名**安装包将随首个洁净发布标签（`v1.4.3` 及之后）发布到 `AuroraKON6/attention-releases`。

### 从源码构建（推荐）

- **Web + 本地后端：** 按[本地开发](#本地开发)执行 `uv sync`，用 Vite 构建 `web/`，再运行 `uv run uvicorn lumina.app:app`。阅读、笔记与复习无需账号或任何外部模型即可使用。
- **桌面端（macOS arm64 / Windows x64）：** 使用 `desktop/scripts/build_mac.sh` 或 `desktop/scripts/build_windows.ps1` 构建 Sidecar、Agent 与 Electron 外壳（见[桌面端](#桌面端)）。产物位于 `desktop/dist/`：`Attention-1.4.2-arm64.dmg`、`Attention-1.4.2-arm64-mac.zip`、`Attention-Setup-1.4.2-x64.exe`、`Attention-1.4.2-x64-win.zip`。

### 更新签名机制

内置更新器保留面向未来洁净版本的 **Ed25519** 信任链：`latest.json` 使用分离式 Ed25519 签名（`latest.json.sig` 为 64 字节签名的 Base64）。公钥在构建时固化于桌面端主进程 `desktop/src/updatePublicKey.ts`（`UPDATE_PUBLIC_KEY_SPKI_B64`，Ed25519 SPKI DER，Base64），运行期不可覆盖。更新器会先验签清单再读取，然后逐包校验 SHA-256 与大小；即使更新源不可用，也会继续遵守已持久化的 `mandatory` / `min_version` 下限。默认更新源仍为
`https://github.com/AuroraKON6/attention-releases/releases/latest/download/latest.json`。

> **平台提示。** macOS 版本仅做 **ad-hoc 签名且未公证**（`identity: "-"`），首次打开请在访达中右键「打开」或到「系统设置 → 隐私与安全性」选择仍要打开。Windows 版本**未购买商业代码签名证书**，SmartScreen 可能提示“未知发布者”。源码构建面向 macOS arm64 与 Windows x64。

**离线与 PWA 说明。** 真正的离线模式在桌面端：成功在线登录后，会保存一份与认证源绑定的加密身份快照，在断网/超时/5xx 时可显式选择「离线进入本机数据」。此时笔记、PDF 与复习仍可用，AI 关闭。Web 端带有可安装的 PWA 清单，`web/public/sw.js` 仅处理通知点击，并不是离线应用外壳缓存。

## 架构总览

```mermaid
flowchart LR
  subgraph Device["你的设备（桌面端）"]
    Electron["Electron 45 外壳<br/>迷你番茄钟 · 更新器 · safeStorage"]
    UI["React 19 + Vite 前端<br/>CodeMirror 6 · PDF.js · Studio · Vibe"]
    Sidecar["FastAPI Sidecar（PyInstaller）<br/>127.0.0.1 随机端口 · 每次启动 JWT"]
    DB[("SQLite —— 8 张表<br/>notes · sources · reviews · study_days")]
    Blobs[("私有资料目录<br/>PDF · 裁图 · 音频")]
    Electron --> UI
    Electron -->|"拉起 + IPC"| Sidecar
    UI -->|"同源 / JWT"| Sidecar
    Sidecar --> DB
    Sidecar --> Blobs
  end
  subgraph SelfHost["可选自托管"]
    App["lumina.app:app<br/>FastAPI + 静态 web/dist"]
    PG[("PostgreSQL 15<br/>或 SQLite")]
    Relay["lumina.relay:app<br/>认证 · OpenAI 兼容代理 · 限流"]
    App --> PG
    UI -.->|"仅在明确外发时"| Relay
    Relay -.->|"Bearer 中转口令"| Provider["你的模型服务商"]
  end
  Electron -.->|"Ed25519 签名的 latest.json"| Feed["AuroraKON6/attention-releases"]
```

- **单进程、双数据库。** `lumina.app:app` 同时提供 API 与构建好的 `web/dist`；默认 SQLite，可通过 `LUMINA_DATABASE_URL` 切换到 PostgreSQL 15。写入遵循 `db.tx` 锁约定（SQLite `BEGIN IMMEDIATE`，PostgreSQL 用户行 `FOR UPDATE`），只读快照使用 `db.read_tx`。
- **八表核心：** `users`、`sources`、`nodes`、`edges`、`review_logs`、`documents`、`annotations`、`study_days`——**8 张表、84 列、11 个外键、8 个索引**，由 `deploy/verify_pg_sql.py` 核验。
- **可选中转与认证：** `lumina.relay:app` 是单进程网关，提供集中认证（`/auth/*`，密码登录 + 可选邮件/短信验证码、邀请制、自助注册开关、90 天考季、BYOK 解锁码，认证库独立）与 OpenAI 兼容代理（`/relay/*`，每令牌 120 次/分钟、并发 8、密钥脱敏）。它是可选的：桌面端也可以只用本地 AI 或 BYOK。
- **Agent：** `attention-agent` v1.1.0 是原创的独立无头代理（Bun 1.3.5，Read / Glob / Grep 工具 + 内置 ripgrep，仅 MIT 依赖），用于中转模式下的文件/文件夹代理；BYOK 模式不提供 Agent。

```text
.
├── lumina/        Python 3.12 FastAPI 后端 —— 八表数据库、阅读器、检索、FSRS-6、Studio、Vibe、论文套件、中转/认证
├── web/           React 19 + TypeScript + Vite 8 前端 —— CodeMirror 6 编辑器、PDF.js、Studio、Vibe、11 套动态背景
├── desktop/       Electron 45 外壳 —— Sidecar 控制、迷你番茄钟、Ed25519 更新器、备份恢复、Agent 构建
├── deploy/        Dockerfile、docker-compose.yml、Caddyfile、PostgreSQL DDL 与校验脚本
├── docs/          架构契约、云端运维手册、基准报告与 README 截图（docs/assets/）
├── tests/         2,096 个 pytest 测试（SQLite + PostgreSQL、Schema、认证、论文套件、Studio、Vibe）
├── web/scripts/   Chrome 端到端套件、单元检查与确定性 README 截图脚本
├── scripts/       发布签名、备份恢复、账号管理与校验脚本
└── verify         统一门禁：sync → ci → ruff → tsc → vite build → lab/coords/live/pytest → Chrome E2E
```

## 本地开发

环境要求：**Python 3.12+** 与 [uv](https://docs.astral.sh/uv/)、**Node.js 24+** / npm、Docker（可选，用于 PostgreSQL 与实机检查）、Google Chrome（浏览器 E2E），以及用于构建桌面 Agent 的 Bun 1.3.5。

### 同源启动后端 + 前端

```sh
uv sync
(cd web && npm ci && npm run build)
LUMINA_LIBRARY_DIR="$HOME/.attention/library" \
LUMINA_JWT_SECRET="$(openssl rand -base64 32)" \
  uv run uvicorn lumina.app:app --host 127.0.0.1 --port 8000
```

打开 `http://127.0.0.1:8000/#/learn`。无账号演示或访客练习可打开 `http://127.0.0.1:8000/?api=mock#/learn`（Mock API + 访客练习）。真实本地开发可不设置 `LUMINA_JWT_SECRET`，改用请求头 `X-User-Id: demo`（前端可访问 `#/learn?user=demo`），或运行下文所述的可选 `lumina.relay:app` 认证/中转服务。使用 PostgreSQL 时加 `--extra pg` 并设置
`LUMINA_DATABASE_URL=postgresql://lumina:password@127.0.0.1:5432/lumina`，然后核验 Schema：

```sh
python3 deploy/verify_pg_sql.py   # PASS: 8 tables, 84 columns, 11 FKs, 8 indexes
curl -s http://127.0.0.1:8000/health
```

### 前端

```sh
cd web
npm ci
npm run dev            # Vite 5173，/api 代理到 LUMINA_BACKEND（默认 http://127.0.0.1:8000）
npm run typecheck      # tsc -b
npm run build          # tsc -b && vite build → web/dist
```

### 桌面端

```sh
(cd web && npm ci && npm run build)
uv run --frozen --python 3.13 --with pyinstaller==6.22.3 python -m PyInstaller --noconfirm --clean desktop/attention-backend.spec
node desktop/scripts/build_agent.mjs --platform darwin-arm64   # 或 win32-x64，构建原创 attention-agent
(cd desktop && npm ci && npm run build && npm test && npm run test:agent)
bash desktop/scripts/build_mac.sh                              # macOS arm64：DMG + ZIP
./desktop/scripts/build_windows.ps1                            # Windows x64：NSIS + ZIP（PowerShell）
```

`desktop/scripts/build_mac.sh` 与 `build_windows.ps1` 会依次执行前端构建、PyInstaller Sidecar、Agent 构建、桌面测试与 electron-builder；产物位于 `desktop/dist/`（`Attention-1.4.2-arm64.dmg`、`Attention-1.4.2-arm64-mac.zip`、`Attention-Setup-1.4.2-x64.exe`、`Attention-1.4.2-x64-win.zip`）。

### 测试与验证

```sh
uv run pytest -W error -q -k "not gpg and not passphrase_file and not renamed_revoked_exp"   # 无 gpg 时：2,093 通过，3 项 host-gpg 测试被该显式过滤排除；已安装 gpg 时直接 `uv run pytest -W error -q` 运行全部 2,096 项
uv run --with ruff ruff check --select E9,F63,F7,F82,F401,F811,F841 lumina tests
python3 deploy/verify_pg_sql.py
(cd web && node scripts/test_vibe_parser.mjs && node scripts/test_rich_text.mjs)
(cd web && node scripts/e2e_v142_paper_matrix.mjs --real-server)
(cd web && node scripts/e2e_v142_readme_assets.mjs)   # 确定性重拍 docs/assets 全部截图
./verify v3-unified --base v1.4.2-clean.0             # 全量门禁；需要 uv、npm、Docker、Chrome 与公网 HTTPS
```

`./verify v3-unified` 依次执行 `uv sync --frozen --extra pg`、`npm ci`、ruff、`tsc -b`、Vite 构建、互动实验与阅读坐标校验、完整 pytest、DDL 核验、SQLite/PostgreSQL 实机闭环、教学/搜索/流式基准、混沌与 Docker 运维检查，以及 Chrome 套件（`e2e_v3_unified`、`e2e_v31_unified`），并强制检查被修改文本文件不超过 600 行。

README 中的全部截图由 `web/scripts/e2e_v142_readme_assets.mjs` 生成：脚本会启动真实本地 Uvicorn 与临时 SQLite，使用仅回环的本地模型桩，灌入纯合成的 Transformer / 注意力教学数据（不含任何真实姓名、手机号或私有域名），以 2× 密度拍摄 8 张视图，用 Pillow 压缩并把单图控制在 650 KB 以内，结束后自动清理临时目录。

## 自托管

`deploy/` 中的 Docker Compose 栈定义三个服务——`lumina-app`、`postgres` 与 `livekit-server`，分别提供应用、PostgreSQL 与可选的 LiveKit 语音服务；默认所有端口只绑定回环地址，生产环境请在前面放 TLS 反向代理（见 `deploy/Caddyfile`）。

```sh
export LIVEKIT_API_KEY="$(openssl rand -hex 16)"
export LIVEKIT_API_SECRET="$(openssl rand -hex 32)"
export POSTGRES_PASSWORD="$(openssl rand -hex 24)"
export LUMINA_JWT_SECRET="$(openssl rand -base64 32)"
docker compose -f deploy/docker-compose.yml up --build
```

容器以只读根文件系统、非 root UID 10001 运行，丢弃全部 capabilities，并把数据保存在 `/data` 卷。不使用 Docker 时：

```sh
uv sync --extra pg
LUMINA_LIBRARY_DIR=/var/lib/attention/library LUMINA_JWT_SECRET=... \
LUMINA_DATABASE_URL=postgresql://lumina:password@db.example.com:5432/lumina \
  uv run --extra pg uvicorn lumina.app:app --host 127.0.0.1 --port 8000
```

### 可选的中转与认证服务

```sh
export ATTENTION_RELAY_HOST=127.0.0.1 ATTENTION_RELAY_PORT=8814
export ATTENTION_RELAY_TOKEN="$(openssl rand -base64 32)"
export DASHSCOPE_API_KEY="sk-placeholder"        # 或 OPENAI_BASE_URL / OPENAI_API_KEY / OPENAI_MODEL
export ATTENTION_AUTH_DB="$HOME/.attention-relay/auth.sqlite3"
export ATTENTION_AUTH_SECRET="$(openssl rand -base64 32)"
uv run uvicorn lumina.relay:app --host 127.0.0.1 --port 8814 --no-access-log --no-proxy-headers
curl -s http://127.0.0.1:8814/relay/health
```

认证身份保存在独立的 SQLite 数据库中，与学习数据的八表结构互不干扰。账号管理可使用 `scripts/manage_accounts.py` / `lumina/auth_accounts_cli.py`。**测试账号种子默认关闭**，仅在隔离的开发或端到端测试环境中显式设置 `ATTENTION_AUTH_SEED_TEST_ACCOUNTS=true`。桌面端在运行期读取 `ATTENTION_DEFAULT_AUTH_SERVER`；该变量默认未设置，因此应用会提示你配置服务器地址，不内置任何个人主机。

### 环境变量

复制 [`.env.example`](.env.example) 并把所有占位符替换成自己的值。核心变量：

| 变量 | 作用 | 安全示例 |
| --- | --- | --- |
| `ATTENTION_DEFAULT_AUTH_SERVER` | 桌面端运行期读取的默认认证源；留空时要求用户手动配置 | `https://auth.example.com` |
| `LUMINA_DB` / `LUMINA_DATABASE_URL` | SQLite 文件路径，或 PostgreSQL 15 连接串（优先于 `LUMINA_DB`） | `/data/lumina.sqlite3` / `postgresql://lumina:CHANGE_ME@db.example.com:5432/lumina` |
| `LUMINA_LIBRARY_DIR` | 私有资料与二进制目录 | `/data/library` |
| `LUMINA_STATIC_DIR` | FastAPI 提供的已构建 `web/dist` | `/app/web/dist` |
| `LUMINA_JWT_SECRET` | HS256 签名密钥；非空即启用 JWT 模式 | `openssl rand -base64 32` |
| `OPENAI_BASE_URL` · `OPENAI_API_KEY` · `OPENAI_MODEL` | OpenAI 兼容模型服务（可选；未配置时使用本地兜底） | `https://api.example.com/v1` · `sk-placeholder` · `model-id` |
| `DASHSCOPE_API_KEY` · `DASHSCOPE_BASE_URL` · `BAILIAN_CHAT_MODEL` | 阿里云百炼 / DashScope 兼容服务（可选） | `sk-placeholder` · `https://dashscope.aliyuncs.com/compatible-mode/v1` · `qwen3.8-flash` |
| `OPENAI_EMBEDDING_MODEL` · `OPENAI_VISION_MODEL` | 可选向量重排 / 视觉 OCR 模型 | `embedding-model-id` · `vision-model-id` |
| `LUMINA_AI_MODE` | Sidecar AI 模式：`local`、`relay` 或 `custom` | `local` |
| `LUMINA_BILIBILI_PUBLIC_META` | `1` 启用公开的 B 站元数据（默认关闭） | `0` |
| `LIVEKIT_URL` · `LIVEKIT_API_KEY` · `LIVEKIT_API_SECRET` | LiveKit 语音复习令牌（三项需同时配置） | `wss://livekit.example.com` · `lk-key` · `str` |
| `LUMINA_SUBTITLE_ENDPOINT` | 可选的带 SSRF 防护的字幕提取回调 | `https://subtitle.example.com/extract` |
| `ATTENTION_RELAY_URL` · `ATTENTION_RELAY_TOKEN` | 桌面端中转服务地址与静态口令 | `https://relay.example.com` · `CHANGE_ME` |
| `ATTENTION_AUTH_DB` · `ATTENTION_AUTH_SECRET` | 集中认证数据库与共享 ≥32 字节密钥 | `/data/auth.sqlite3` · `openssl rand -base64 32` |
| `ATTENTION_AUTH_DEV_OTP` · `ATTENTION_AUTH_SEED_TEST_ACCOUNTS` | 开发验证码 / 测试账号种子，生产务必关闭 | `0` |
| `ATTENTION_AUTH_ALLOW_SELF_REGISTER` · `ATTENTION_AUTH_OTP_LOGIN` | 自助注册与验证码登录开关 | `0` · `1` |
| `ATTENTION_AUTH_CORS_ORIGINS` | 允许访问 `/auth/*` 的浏览器来源 | `https://study.example.com` |
| `ATTENTION_SMTP_HOST` · `ATTENTION_SMTP_FROM` | 邮件验证码发送 | `smtp.example.com` · `attention@example.com` |
| `ATTENTION_SMS_WEBHOOK_URL` | 短信验证码发送回调 | `https://sms.example.com/webhook` |

完整注释列表见 [`.env.example`](.env.example)；Caddy 反向代理、备份核验与 PostgreSQL 迁移步骤见 [`docs/V3_CLOUD_OPS_RUNBOOK.md`](docs/V3_CLOUD_OPS_RUNBOOK.md)。请勿把任何 API 密钥写入前端构建变量。

### 隐私与 BYOK 边界

- **BYOK（自带密钥）：** `custom` 模式下可自选百炼或 OpenAI 兼容端点、模型与密钥。密钥经 Electron `safeStorage`（操作系统钥匙串）加密保存，绝不以明文落盘，也不会传给 Agent。BYOK 仅限文本直连：文件/文件夹 Agent 不可用，且不附带 Pro 会员、云额度或中转权限；一次性 BYOK 解锁码不会改变免费套餐与 10 次/天的 AI 上限。
- **免费版与 Pro：** 免费版包含无限本地笔记与双链、资料导入、全库关键词检索、2D/3D 知识图谱、番茄钟、热力图、基础 FSRS-6 复习与离线自测导出。云端 AI 免费 10 次/天、Pro 200 次/天；空间 100 MiB 与 5 GiB；语音免费 600 秒/月。Pro 解锁云端模型、Vibe 图解、Studio 全部工具、6 万字笔记 AI 助手、知识点提炼与语音伴学。90 天考季为绝对期限，不会叠加顺延。
- **备份与恢复：** `GET /v3/backup/export` 在本机生成包含 WAL 安全 SQLite 快照、资料压缩包、`manifest.json` 与 `manifest.sha256` 的 ZIP；恢复会先暂存校验 8 张表与摘要，桌面端还需二次确认后才应用，Web / PostgreSQL 环境会以 fail-closed 方式隐藏该入口。
- **Obsidian 往返：** 导入/导出 ZIP 保留目录、frontmatter、标签、双链、附件与往返清单，限额 10,000 条目 / 5,000 篇笔记 / 解压 2 GiB。

## 开源治理

| 文档 | 内容 |
| --- | --- |
| [`LICENSE`](LICENSE) | MIT 许可证 —— Copyright (c) 2026 Attention contributors |
| [`CONTRIBUTING.md`](CONTRIBUTING.md) | 开发环境、提交前检查清单与编码约定 |
| [`SECURITY.md`](SECURITY.md) | 漏洞私下报告流程与部署加固要求 |
| [`THIRD_PARTY_NOTICES.md`](THIRD_PARTY_NOTICES.md) | 完整的第三方依赖与许可证说明 |
| [`FEATURE_MAP.md`](FEATURE_MAP.md) | 按页面整理的路由、接口与关键选择器 |
| [`docs/V3_BLUEPRINT_CONTRACT.md`](docs/V3_BLUEPRINT_CONTRACT.md) | 八表存储与接口契约 |
| [`docs/V3_CLOUD_OPS_RUNBOOK.md`](docs/V3_CLOUD_OPS_RUNBOOK.md) | Docker / Caddy 部署与备份运维手册 |
| [`web/public/THIRD_PARTY_NOTICES.txt`](web/public/THIRD_PARTY_NOTICES.txt) | 运行时第三方声明，可通过 `/THIRD_PARTY_NOTICES.txt` 访问 |

### 许可与致谢

Attention 以 [MIT License](LICENSE) 开源。前端组件均为原创 MIT 实现，源码树中不包含任何受限许可的第三方代码，也不包含捆绑的视频素材。

- **Vibe Learning** 改编自 [`Tasihi89/vibe-learning`](https://github.com/Tasihi89/vibe-learning)（MIT，Copyright (c) 2026 Tasihi89），署名见 `lumina/vibe_prompts.py`、`web/src/views/vibe/{VibeViews.tsx,parser.ts,sanitizeSvg.ts}` 与 `THIRD_PARTY_NOTICES.md`。
- **主要开源依赖：** React 19、CodeMirror 6、React Flow（`@xyflow/react`）、Dagre、`pdfjs-dist`（Apache-2.0，附字体/CMap/wasm 声明）、KaTeX（MIT）、three.js 与 `@pixiv/three-vrm`（MIT）、`lucide-react`（ISC）、`ogl`（Unlicense）；FastAPI、Uvicorn、Pydantic、httpx、pypdf、trafilatura、Pillow、markdown-it-py；Electron 45、electron-builder、yauzl、yazl；以及由 `@anthropic-ai/sdk`、`zod`、`picomatch` 与 `@vscode/ripgrep` 构成的 `attention-agent`。

### 已知平台说明

- macOS 版本仅 ad-hoc 签名，Windows 版本未做商业代码签名，首次启动时系统可能出现一次安全提示。
- 3D 伴学舞台（`three`、`three-vrm`）以及 Studio 媒体、Agent 能力依赖可选服务；未配置模型密钥时会使用确定性的本地学习辅助内容。
- 浏览器端支持可安装的 PWA 元数据，但不提供离线应用外壳缓存；需要离线请使用桌面端。
- 论文证据矩阵按设计是只读快照：绝不修改笔记，没有已核验出处的单元格会如实标注「无出处」。
