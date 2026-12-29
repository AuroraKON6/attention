# Wave 5C 鉴权与部署实测

2026-12-13，基线 `39b63ab`，本机独立 Uvicorn 进程与临时容器。

**启用 JWT 后，20 个伪造身份发出的 1,300 次请求全部返回 401。** 用户 B 原有的笔记预览可以确认，语音复习会话可以正常评分。关闭 JWT 时仍允许使用开发身份，切勿把开发模式直接开放到公网。

## 验证结果

| 检查 | 实测结果 |
|---|---|
| 业务路由 | 单测遍历 OpenAPI 中的 19 个业务方法，未携带令牌均返回 401 与 `WWW-Authenticate: Bearer`。无效 JSON 也先做鉴权。首页、静态资源、图标、清单和健康检查可匿名读取 |
| 真实 HTTP | 使用调试工具签发的 Alice 令牌，附加 `X-User-Id: victim`。读取 `/me` 为 Alice，`POST /courses/import` 返回 201，`GET /export/markdown` 含私有标记。B 的导出无该标记，访问 Alice 节点返回 404 |
| 真实 WS | `/ws/tutor?token=…` 和 `/ws/tutor/s` 的 Bearer 头各验证一次。伪造头和 `user_id=victim` 未改变租户。两次都能定位 Alice 的节点，累计扣 Alice 4 秒、B 0 秒。两次计数均为 0 → 1 → 0，单测另外验证双连接及 1001 断开 |
| 负例 | 缺失、错签、过期、`alg=none`、空 `sub`、篡改载荷、标为 RS256 且附有效 HMAC。每种请求上述三个 HTTP 接口及两种 WS 入口，共 21 次 401、14 次 1008。五张表均为空，单测还验证拒绝路径没有打开数据库或写入缓存 |
| 缓存 | 预先建立 B 的两类待处理项，再尝试 20 次资料导入和 20 × 64 次语音会话创建，超过全局上限 1,024。全部被拒。单测逐项比对两个缓存的内容与过期时间，真实进程用原 ID 完成两次消费。最终数据库仅有 Alice、B |
| 本地模式 | 原六组闭环 6/6、143 条断言通过。24 并发下 120 次 HTTP 均为 200，服务端跨线程 SQLite 异常与 HTTP 500 均为零 |
| Docker | Docker 29.9.2 用原 `deploy/Dockerfile` 真实构建并在环回随机端口启动。镜像 `sha256:021ebdadb8aa803642f05724517c53fe545d33fedcbcf406c293dd2206bc5436` 通过静态资源、JWT 健康信息、伪造头 401 和有效令牌读取身份检查 |

额外实测使用同一镜像和独立的临时 PostgreSQL 16 容器，禁用外网，数据目录使用内存盘。应用 UID 为 10001，健康检查报告 `postgres`，SQL 回读 public 下五张表和唯一用户 `pg-test`。此项与下面的浏览器检查独立于默认验证脚本。

Chromium 实测在同一页面环境中依次设置 Alice 和 Bob 的令牌并重新加载，地址保留 `?user=victim`。检查实际 `/me` 请求头、WS 查询参数、导师文本回复、扣量、资料导入及各自的浏览器索引，全部通过。原有 `verify_audit_ui.py` 的导入、重试、迟到消息和四种复习队列用例也通过。

## 接入和配置

服务在创建应用时读取 `LUMINA_JWT_SECRET`，修改或轮换后需重启。Compose 从宿主环境透传。未设置时 `auth_mode=header-dev`，HTTP 缺少 `X-User-Id` 仍返回 422，WS 依次取该头、`user_id` 和 `u-default`。显式配置空串或全空白时拒绝全部业务请求。上线前应同时核对健康信息和一次有效的 `/me` 请求。

生产采用独立的高熵随机密钥，至少 256 位，并与 LiveKit 密钥隔离，参见 [RFC 7518 §3.2](https://www.rfc-editor.org/rfc/rfc7518.html#section-3.2)。程序不衡量密钥强度。以下命令仅用于本地调试，密钥和令牌保留在当前 shell 中。

```sh
export LUMINA_JWT_SECRET="$(uv run python -c 'import secrets; print(secrets.token_urlsafe(32))')"
TOKEN="$(uv run python scripts/mint_dev_token.py demo --ttl 600)"
uv run uvicorn lumina.app:app --host 127.0.0.1 --port 8000
```

调试工具默认有效 900 秒，允许 1–3,600 秒。HTTP 使用 `Authorization: Bearer <JWT>`。WS 选用相同请求头或 `?token=<JWT>`，多份凭证将被拒。原 `POST /sources` 和 `/ws/tutor/{session_id}` 保留，新增的 `/courses/import` 共用导入处理器，`/ws/tutor` 从首条有效信封绑定会话。拒绝 WS 时先完成协议升级，随即发送 1008 关闭帧，避免客户端仅收到 HTTP 403。

前端可把短期令牌本身放入同源 `localStorage` 的 `lumina_bearer_token` 并刷新。清除或换令牌后同样要刷新。签名密钥只放在服务端。浏览器脚本可以读取存储值，WS 查询参数也可能进入代理日志。生产入口须使用 HTTPS/WSS，关闭敏感查询串日志。实测 Uvicorn 的握手日志无 `token=` 和明文测试令牌。

## 实现边界

- [令牌模块](../lumina/tokens.py) 从 [LiveKit 适配器](../lumina/adapters.py) 提取标准库签名逻辑。验签只用 HS256，对规范的 Base64URL 签名做 `hmac.compare_digest` 比较。拒绝重复 JSON 成员、未知关键扩展、非对象载荷和错误算法。必需有限数值 `exp`，可选 `nbf`，按 [RFC 7519 §4.1.4–5](https://www.rfc-editor.org/rfc/rfc7519.html#section-4.1.4) 判断有效区间。JWT 用户 ID 使用 `[A-Za-z0-9_][A-Za-z0-9_.@:-]{0,127}` 全串匹配，本地模式沿用原规则。
- [应用入口](../lumina/app.py) 在解析业务请求体前验证凭证并用已验签的 `sub` 覆盖所有同名租户头。WS 在握手时校验，已建立的连接不会因令牌到期自动断开。本轮未加用户登录、发行方和受众校验、撤销或跨进程缓存。多个持有合法令牌的不同租户仍共享原有全局容量。
- `/health` 保留 `ok`。启动时记录实际连接类型，`schema_tables=5` 表示应用定义的表数，`uptime_sec` 取单调时钟差值，`active_ws_connections` 受进程内锁保护，在 `finally` 中归还。健康请求不访问数据库，无法用于检测启动后的数据库断线。
- 后端共 1,942 行，较基线 1,829 行净增 113 行。`tokens.py` 63 行，签发工具 30 行。89 个 Python、TS、TSX 和 MJS 源文件最长 554 行。五表 DDL 和字幕公网校验未变。

## 测试卫生与复现

基线为 745 项通过、1 条 `StarletteDeprecationWarning`。FastAPI 0.168.0 导入 Starlette 1.10.0 的 TestClient 时，缺少 `httpx2` 触发兼容回退。仅将 `httpx2` 加入开发组，锁定 2.18.1，原 745 项立即零警告。未设置警告过滤器，生产镜像仍用 `--no-dev`。加上 45 项新测试后共 **790 项通过，0 警告**。

```sh
uvx --offline ruff check --select E9,F63,F7,F82,F401,F811,F841 lumina tests scripts deploy
uv run pytest -q
uv run pytest -q -W error
uv run python scripts/verify_saas_auth.py
uv run python scripts/verify_e2e_live.py
uv run python scripts/verify_streaming_tutor.py
npm --prefix web ci --no-fund --no-audit
npm --prefix web run build
```

上述检查均通过。鉴权脚本使用随机密钥、临时 SQLite 及本机独立进程，Docker 可用时执行真实构建和容器验证，退出时回收容器。流式脚本使用本地 SSE 对端并独立验算 LiveKit 签名，未连接外部付费模型或媒体房间。
