# Attention v1.4.2 功能地图

在根目录执行 `uv sync --extra pg` 和 `(cd web && npm ci && npm run build)`，再启动同源应用。

```sh
LUMINA_LIBRARY_DIR="$HOME/.attention/library" uv run uvicorn lumina.app:app --host 127.0.0.1 --port 8000
```

浏览器打开 `http://127.0.0.1:8000/#/learn`。本地开发可使用 `?user=demo#/learn`，接口使用 `X-User-Id: demo`。
部署时配置 `LUMINA_JWT_SECRET` 并使用签名令牌（登录后可切换到 `Bearer`）。测试与临时演练使用独立的 `LUMINA_DB`、`LUMINA_LIBRARY_DIR` 与 `ATTENTION_AUTH_DB`。
通知与第三方许可索引可通过 `/THIRD_PARTY_NOTICES.txt` 和 `/licenses/<name>` 查看。

| 页面 | 入口和关键元素 | 数据 |
| --- | --- | --- |
| `#/learn` | `LearnView` → `.cm-content`、`.reader`、`.citation-card`、`.ask-panel`；PDF 阅读、公式与图表引用跳转 | `/v3/documents`、`/v3/sources`、`/v3/annotations`、`/ws/tutor` |
| 笔记与阅读器 | 划词讲解、AI 助手、提炼知识点 → `.selection-ai`、`.concept-card`；Markdown 笔记、wikilink、KaTeX 与 `attention-flow` 预览 | `study_ask`、`/v3/ai/extract-concepts`、`/v3/ai/concepts/review`、`/v3/ai/tts` |
| `#/studio` | Studio 10 项工具、图文幻灯片与导图、`PPTX` 导出 | `/v3/studio/*` |
| `#/index` | 全库 AI 检索、引用回答、Vibe Learning 图解与复述 → `.index-ai`、`.hit-main`、`.vibe-*` | `/v3/search`、`/v3/search/ask`、`/v3/ai/capabilities`、`/v3/ai/tts` |
| `#/graph` | 知识图谱、标签与一跳关系 → `.graph-canvas`、`.kg-panel` | `/v3/graph` |
| `#/today` | 今日计划、跨页番茄钟、专注热力图与反思卡片 → `.study-focus`、`.pomo-dial`、`.study-quota` | `/v3/study/*`、`/v3/entitlements`、`/sw.js` |
| `#/review` | `ReviewView` → `.rv-anchor`、`.rv-reveal`、`.rv-rates` | `/reviews/due`、`/v3/recalls`、`/v3/reviews/enroll` |
| 论文证据矩阵 | 笔记对比、证据核验与 `.md` 导出 | `/v3/documents/paper-matrix` |
| `#/settings` | 外观、背景皮肤、账号、会员、BYOK 与中转配置 | `/v3/settings/*`、`/auth/*` |
| 桌面应用 | Electron 外壳、离线会话、自动更新与独立 `attention-agent`（Read/Glob/Grep） | 本地 sidecar、更新清单与签名 |

全库 AI 先显示检索结果；点击「让 AI 综合回答」后才生成回答。未配置模型时使用本地提炼，未配置语音合成时尝试浏览器朗读。服务端可通过 `OPENAI_*` 或 `DASHSCOPE_*` 环境变量启用外部模型；请勿在前端配置密钥。BYOK 与中转设置支持访问口令和自有 AI 端点。

「添加资料 → 资料文本」将 Markdown 或纯文本保存为私有文章。划词可摘录、插入带出处的笔记或请求讲解。笔记页的「AI 助手」支持总结、提问和自测。仅在主动点击后插入答案或大纲，单次插入可一次撤销。知识点预览不会更改图谱或复习队列，勾选后按「加入复习」会建立一份独立复习资料。

「Vibe Learning」将学习主题拆解为图解、步骤、对比与复述检查；图画使用白名单 SVG 清洗后展示。

## 开发与验证

- 后端测试：`uv run pytest -W error -q`；架构核验：`python3 deploy/verify_pg_sql.py`。
- 前端检查：`cd web && npm run typecheck && npm run build`。
- 桌面端：`cd desktop && npm ci && npm run build && npm test && npm run test:agent`。
- 统一门禁：`./verify v3-unified --base v1.4.2-clean.0`，启动随机端口的临时服务，需要 uv、npm、Docker、Chrome 和 HTTPS。
- 许可与第三方声明见 `LICENSE`、`THIRD_PARTY_NOTICES.md` 与 `web/public/licenses/`。
- 数据库与文件联合备份、恢复和 Caddy 部署见 [运维手册](docs/V3_CLOUD_OPS_RUNBOOK.md)。
- 社区参与与安全问题报告见 `CONTRIBUTING.md` 与 `SECURITY.md`。
