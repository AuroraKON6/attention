# Lumina Web 浏览器回归报告

2026-12-13，macOS arm64，分支 `codex-web-polish-e2e`，对比基线 `88d01bf`。**12/12 条浏览器场景通过，62/62 条 pytest 通过。** 最后一次运行记录到 0 条 console error、0 条 pageerror、0 条 WebSocket 错误、0 个 HTTP 4xx / 5xx 响应。pytest 有一条 Starlette 关于 TestClient 使用 httpx 的弃用警告。

## 复现

首次在 `web/` 运行 `npm ci`。本机使用 Node 24.22.1、uv 0.13.5、Python 3.14.7、Playwright Core 1.65.1 和无头 Chrome 159.0.8154.59。前端依赖清单与锁文件未变。之后从仓库根目录执行以下命令即可复跑。

```sh
(cd web && node scripts/e2e_browser.mjs)
```

[脚本](../web/scripts/e2e_browser.mjs) 会构建生产包，在回环地址用系统分配的空闲端口启动 `uv run --frozen uvicorn lumina.app:app`，以临时 SQLite 承载独立用户。浏览器使用生产静态资源、同源 HTTP 和 WebSocket，所有业务写入都由界面操作触发。断言同时检查 UI、真实响应、WS 帧、只读接口回查和 Canvas 像素。通过后更新截图，退出时关闭浏览器和服务并删除临时库。最后一次运行使用端口 56586，退出后已复查无监听和临时目录。

统一分支通过 `npm ci` 安装本项目的开发依赖 `playwright-core`，也支持外部 `PLAYWRIGHT_CORE_PATH`。可用 `CHROME_PATH` 指定浏览器，否则优先匹配 Playwright 的 Chromium，再用系统 Chrome。VRM 验证需要 WebGL 2 与 `WEBGL_lose_context`。下文数据属于专项分支，统一分支的运行结果见[统一验证](UNIFIED_V2_VERIFICATION.md)。

本次验收额外单独构建一次。Python 环境和缓存保持在可写范围内。

```sh
(cd web && npm run build && node scripts/e2e_browser.mjs)
export UV_PROJECT_ENVIRONMENT="$PWD/web/node_modules/.venv"
export PYTHONDONTWRITEBYTECODE=1 PYTEST_ADDOPTS="-p no:cacheprovider"
uv run pytest -q
```

## 逐项实测

样例导入时，服务端为同批知识点分配随机 ID。相同到期时间下的首张卡、评分日期、消耗秒数和打断耗时会随运行变化。以下为本次快照，断言根据当次响应核验。

| # | 结果 | 浏览器操作与证据 |
|---|---|---|
| 1 | 通过 | [首开课堂](../.orch/runs/run-lumina-v2-fe/screenshots/e2e/classroom-light.jpg)从 0 节点点击示例，提交的链接与刷新后的本地来源均为 `https://www.bilibili.com/video/BV16x411V7Qg`。课程 8 个定时节点、速记 4 个节点，整页刷新后 12 个 ID 一致。 |
| 2 | 通过 | 展开前置补漏，热身共 60 秒。启动后点击“偏导数”，跨来源打开微积分速记，检查目标来源、节点 ID、标题与高亮。 |
| 3 | 通过 | 返回课程，计划返回 `full`，无跳过段。空格播放和暂停，右箭头增进 5 秒，点击“暂停问这一秒”。`player_paused` 中来源和秒数与进度条一致，后续回复包含暂停处的“神经网络”。输入框内的空格正常录入。 |
| 4 | 通过 | 保存加粗、代码和公式后重新编辑，原始正文一致。跨格式选择后新增、擦除 L1 并回读。两次 [L3 预览](../.orch/runs/run-lumina-v2-fe/screenshots/e2e/notes-preview.jpg)均未写正文，首次按 Esc 收起，第二次采纳同一预览 ID，回读结果严格等于原文加返回的补充内容。 |
| 5 | 通过 | 界面从林溪切换为白羽，等待 `PATCH /me` 成功。整页刷新后舞台、账户和下一轮 WS 回复均显示白羽。 |
| 6 | 通过 | 收到非最终回复分片和口型帧后点击[随时打断](../.orch/runs/run-lumina-v2-fe/screenshots/e2e/interrupted.jpg)。`barge_in` 与 `interrupted` 轮次一致，未收到该轮最终片。UI 显示“已打断”和服务端上报的 0 ms，计时范围为服务端收到请求到确认打断，未包含网络往返。 |
| 7 | 通过 | [笔记复习](../.orch/runs/run-lumina-v2-fe/screenshots/e2e/review.jpg)用空格揭示“反向传播”、按 3 记牢。S 从空值更新至 2.3065 天，界面展示 2.31 天，下次为 12 月 15 日（北京时间）。近 7 日总结从 0 增至 1。 |
| 8 | 通过 | [老师带复习](../.orch/runs/run-lumina-v2-fe/screenshots/e2e/teacher.jpg)开始和停止口述，填入与“梯度下降”笔记一致的转写，提交时无手工评分。服务端覆盖率 100%、评分 4，配额从 5 增至 16 / 600 秒，条宽与 `/me` 一致。近 7 日共 2 次，其中口述 1 次。 |
| 9 | 通过 | 在课堂切换 [智能跳播](../.orch/runs/run-lumina-v2-fe/screenshots/e2e/smart-skip.jpg)。`smart_skip` 返回梯度下降、反向传播两段。逐段悬停核对服务端理由，均为已掌握且 R=1.000。 |
| 10 | 通过 | [星图](../.orch/runs/run-lumina-v2-fe/screenshots/e2e/graph.jpg)显示 2 个已掌握、1 个缺失前置。核对链式法则的缺失边，读取真实画布的绿色实心像素与虚线环像素，点击绿色节点后从详情返回同一条高亮笔记。 |
| 11 | 通过 | ⌘K 跨页打开 [AI 索引](../.orch/runs/run-lumina-v2-fe/screenshots/e2e/index.jpg)，Ctrl+K 在页内重新聚焦。检索“梯度”，点击命中返回对应节点，路由与进度条均为 180 秒，笔记高亮。 |
| 12 | 通过 | 切换[深色主题](../.orch/runs/run-lumina-v2-fe/screenshots/e2e/classroom-dark.jpg)，在 390 × 844 视口逐页检查。[课堂](../.orch/runs/run-lumina-v2-fe/screenshots/e2e/mobile-learn.jpg)、[索引](../.orch/runs/run-lumina-v2-fe/screenshots/e2e/mobile-index.jpg)、[星图](../.orch/runs/run-lumina-v2-fe/screenshots/e2e/mobile-graph.jpg)、[复习](../.orch/runs/run-lumina-v2-fe/screenshots/e2e/mobile-review.jpg)均为 390 / 390 px，主要滚动容器均无横向溢出。另检查画布边缘留白、复习状态单行和全程错误计数。 |

**[15 张原始截图](../.orch/runs/run-lumina-v2-fe/screenshots/e2e/)** 位于 `.orch/runs/run-lumina-v2-fe/screenshots/e2e/`。桌面视口 1440 × 900，输出 2880 × 1800。移动视口 390 × 844，输出 780 × 1688。移动覆盖使用 Chromium 调整视口，未使用物理手机。

## 舞台、导入与验证边界

- 指定本地目录仅找到 `09-数字人AI老师与实时音视频交互/yakami129__VirtualWife/domain-chatvrm/public/g1.vrm`。已核对项目根目录与 `domain-chatvrm/` 的 LICENSE 原文，分别为 yakami 与 pixiv Inc. 的 MIT 软件许可。文件为 0 字节，无可核验的模型内容或模型授权元数据。仓库未引入该文件、Live2D 样例或其他外部模型。
- [测试骨架](../web/scripts/vrm_fixture.mjs)在内存生成 VRM 1.0 人形骨架和单个三角形。拖放时验证高亮，扩展名错误和文件头损坏均回退光球。有效文件经真实加载器绘制，触发 WebGL 上下文丢失并恢复后，再次读取到非透明网格像素。该骨架不含成品角色的脸部与口型形变，未对真人设模型做表情观感验收。
- [导入弹窗](../.orch/runs/run-lumina-v2-fe/screenshots/e2e/import.jpg)对两条 SRT 提示 2 个节点。另一隔离用户通过真实表单提交 `00:00`、`01:30`、`03:00` 三章，预览和服务端均为 3 个节点，区间为 0–90、90–180、180–240 秒。只有起点时末章暂估 60 秒，界面明确提示，最终以服务端为准。自动化直接填入测试文本，未读取系统剪贴板。
- 使用服务端内置回复、补充及覆盖率评分，子进程不继承外部模型、字幕与 LiveKit 配置。未调用外部 AI、麦克风或语音识别服务。课堂验证 B 站链接与应用时间轴，未加载第三方视频流。
- 回归曾复现带 `?api=live&user=…` 的页面把查询串拼入 WS 地址导致握手 403。已改为以同源地址构建 WS 路径，保留带查询参数的场景。截图复核还发现窄屏星图早期布局裁切和“新卡片”折行，修复后加入独立断言。

## 构建体积

Vite 8.4.2 在相同依赖下的普通生产构建输出，单位为十进制 kB。主包 gzip 增加 2.73 kB，约 2.5%。Three.js 与 VRM 加载器仍按需加载。E2E 额外固定空 API 前缀，实测其入口为 343.70 kB，gzip 111.83 kB。

| 产物 | 基线 | 本次 | 基线 gzip | 本次 gzip | gzip 变化 |
|---|---:|---:|---:|---:|---:|
| 入口 JS | 337.51 | 343.68 | 109.09 | 111.82 | +2.73 |
| 样式 | 52.57 | 54.71 | 10.74 | 11.16 | +0.42 |
| 按需 VRM JS | 766.00 | 767.99 | 189.16 | 190.32 | +1.16 |

## 快捷键

[左下角快捷键浮层](../.orch/runs/run-lumina-v2-fe/screenshots/e2e/shortcuts.jpg)可从桌面导航栏打开。输入框、可编辑区域和输入法组合期间保留正常输入，评分只对已揭示且可提交的笔记生效。

| 按键 | 操作 |
|---|---|
| ⌘K / Ctrl+K | 打开 AI 索引并聚焦，已在索引时选中查询 |
| / | 索引页聚焦搜索 |
| Space | 课堂播放或暂停，笔记复习揭示答案 |
| 1 / 2 / 3 / 4 | 忘了 / 模糊 / 记牢 / 简单 |
| Esc | 关闭最上层弹窗、菜单、详情、批注、编辑或 L3 预览 |
| ⌘Enter / Ctrl+Enter | 保存当前活笔记 |
| ? | 展开或收起快捷键浮层 |
