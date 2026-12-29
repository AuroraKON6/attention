# 五表迁移与 Wave 1 回归报告

2026-12-13 在本机从 `lumina-web-v1@88d01bf` 验证。**89 项 pytest 全部通过，SQLite 与 PostgreSQL 各通过六组真实 HTTP / WS 流程的 143 条断言。** 迁移演练使用合成数据和独立的 PG 16.15 临时库，未接触生产数据。核心包从 1,451 行增至 1,483 行，Git 统计增加 132 行、删除 100 行。五表 DDL 和 `lumina/adapters.py` 均未改动。

## 复现与修复

先在基线上跑新增回归，首批 13 个参数化用例全部失败。修复后另加流式重放及超额拒绝重试用例。详见 [test_audit_fixes.py](../tests/test_audit_fixes.py)。

| 场景 | 修复前观察 | 修复后断言 |
| --- | --- | --- |
| A　A 先导入，B 用等价 URL 提交另一 VOD | A 的计划出现 B 的地址，原值为 NULL 和非空均可复现，链接补字幕也会覆盖 | 首次写入的地址和标题固定。B 的响应以库内值为准，A 的计划逐字段相等。链接升级只更新原子与来源类型，个人节点独立 |
| 并发首导 | 两个请求同时读到未命中，后写入方撞唯一键 | 按 URL 哈希处理冲突，在事务中读回胜者。SQLite 同用户和跨用户各得到一次 201、一次 200。真实 PG 上 8 请求、2 用户同时导入得到 1 次 201、7 次 200、1 个来源、2 个独立节点 |
| B　同连接重复投递 3 秒问题 | 相同信封发两次共扣 6 秒 | 成功扣量即记录 `turn_id`。同序号、改序号和改秒数重发总计仍为 3 秒，模型只调用一次。已完成轮返回 `duplicate_turn`，播报中或已打断轮忽略重放。额度拒绝后可以纠正秒数重试 |
| C　t1 完成，t2 首片后收到针对 t1 的打断 | 已收到 t1 确认，等 2 秒仍无 t2 终片 | 仅目标匹配时撤销任务。迟到确认保留 t2 的终片和前端播报状态。省略或清空目标可打断当前轮，匹配打断后无旧片 |
| 跨月和末秒 | 一月用满后，原连接二月请求仍超额 | REST 和 WS 共用条件更新，按 UTC 月判断当次可用额度。二月新轮扣 3 秒。PG 实测 8 路争最后 1 秒，只有一次成功，最终 600/600 |

**范围。** v1 带 URL 的课程仍共享首次编译原文、依赖及 VOD 元数据。私人内容使用无 URL 导入。没有重写历史混合来源，也没有引入鉴权、跨连接去重或持久计费账本。WS 重连后是新的幂等范围。

## 数据库与迁移

未配置时使用标准库 SQLite 和 `LUMINA_DB`，默认文件为 `lumina.sqlite3`。设置 `LUMINA_DATABASE_URL` 后优先使用该地址，支持 `sqlite:///tmp/lumina.sqlite3`、`sqlite:///:memory:` 或 `postgresql://…`。内存库仅适合单连接测试。PG 通过可选依赖 `pg` 惰性加载 psycopg，返回字典行。只转换 SQL 绑定符，跳过引号及注释，参数单独交给驱动。共享建表语句，PG 跳过 PRAGMA。SQLite 使用 `BEGIN IMMEDIATE`，PG 写事务先锁定该用户行，串行化同一用户的读改写。

从仓库根目录执行以下命令。首个参数为源文件，可省略并沿用 `LUMINA_DB`。清单输出到标准输出，导出另写相邻的 `out.sql.manifest.json`。导出拒绝覆盖已有文件。SQL 包含原文，请保存在受控目录。目标 URL 不含密码，凭据可由本机 PG 密码文件提供。

```sh
uv run python scripts/migrate_sqlite_to_pg.py ./lumina.sqlite3 --dry-run
uv run python scripts/migrate_sqlite_to_pg.py ./lumina.sqlite3 --dump-sql ./out.sql
export PG_URL='postgresql://lumina_owner@127.0.0.1:5432/lumina'
# 直接迁移，或使用下一行的 SQL 回放路径
uv run --extra pg python scripts/migrate_sqlite_to_pg.py ./lumina.sqlite3 --pg-url "$PG_URL"
psql -X -v ON_ERROR_STOP=1 "$PG_URL" -f ./out.sql
# 核验通过才切换应用
LUMINA_DATABASE_URL="$PG_URL" uv run --extra pg uvicorn lumina.app:app --host 127.0.0.1 --port 8000
```

1. **正式切换先停写并排空请求。** 保留可恢复备份。工具以只读事务查看同一 SQLite 快照，包含已提交的 WAL 页面。测试在预检后另开连接删除日志，清单仍与删除前一致。快照建立后的写入不会自动追平。最终迁移必须重新读取停写后的快照。`--dry-run` 即使同时传入 PG 地址也不会连接目标。
2. 使用 UTF8 的空目标或与源匹配的专用库。预检完整性、外键及列定义，遇到 NULL 主键、文本 NUL、类型不符、非有限浮点数、超出 int4 范围的整数会中止。不会修改源库、纠正异常值或隐式转换 JSON。
3. 两条路径都按下表顺序显式写列，在同一个 PG 事务内建表、锁表、插入、对账。冲突跳过写入，已有不同值或多余行会触发整笔回滚。直连路径用参数批量插入并以服务端游标逐表回读，SQL 文件用 PG 内置函数重算同一摘要。SQL 回放的聚合内存随行数增加，大库优先用直连路径。
4. 切换前核对所有清单并做业务抽验。失败时保留 SQLite 为写主库，排查目标差异。成功后只保留一个写端。PG 接受新写入后，回退前需先停写并对账反向增量。本工具只做单次全量迁移。

## 逐表对账

[迁移测试](../tests/test_pg_migration.py) 的固定样本含两个租户、共享及私人来源、复合外键、空串与 NULL、单引号、反斜杠、换行、中文、表情、原样 JSON 和双精度数。可在空目录中指定新的样本路径复现。

```sh
PYTHONPATH=tests uv run python -c 'from test_pg_migration import seed; seed("seed.sqlite3")'
uv run python scripts/migrate_sqlite_to_pg.py seed.sqlite3 --dry-run --dump-sql seed.sql
```

| 表 | 列数 | 行数 | 源与两种 PG 路径一致的 SHA-256 |
| --- | ---: | ---: | --- |
| users | 6 | 2 | `6ed73a1e3b3cfc07ca16516e5ade1b9b2378f48e08ccb307fd826a00910b1d4a` |
| sources | 8 | 2 | `7d8ea6ca907fd0e9e206a5deb47b6671fb102265f7e5dc7d5c255339517998bf` |
| nodes | 14 | 3 | `6b162190d51f3b6e55e02a5a8c8ec08447e93f6d6bd3cce0904fd12c1b7889cc` |
| edges | 3 | 3 | `dbc997db62a529f14f91742b40986d05276bfd58afc4ea94a4956a5383a05655` |
| review_logs | 6 | 1 | `09eb8a42b556e51cc9f59f05cd708c18ed34ee82706a087ce727fc7da54f94e0` |

按主键的字节序排列，边按 `user_id,to_id,prereq_key` 排列。文本取 UTF-8 十六进制，浮点取大端 IEEE 754 十六进制，整数取十进制，NULL 取单个减号。按 DDL 列序用竖线连接，逐行计算 SHA-256，再对拼接后的二进制行摘要计算 SHA-256。

- 直连和 SQL 文件分别向独立 PG 库重复执行两次。五表 37 列、11 行共 85 个值逐项相等。另对 Wave 1 的 `deploy/postgres_init.sql` 预建库演练，37 个基础列全部一致，3 个节点的可选向量均为 NULL。
- 将目标节点 n2 改为 `tampered` 并删除日志，两条路径均报告 nodes 校验失败。回读仍为 `tampered` 和 0 条日志，证实新插入的日志已回滚。另测 5,000 行长文本，逐行拼接曾触发 PG 栈深限制，改为 UTF-8 十六进制单表达式后长度为预期的 15,000。
- 未测生产库容量、持续写入追平、供应商收费或跨实例会话接续。上线前应另做真实数据规模下的恢复及切换演练。

## 运行证据与局部修复

| 检查 | 本机结果 |
| --- | --- |
| `uv run pytest -q` | 89/89，原 62 项加审计 14 项、迁移 13 项，默认无需 PG、Docker 或外网。仅有 Starlette 对 TestClient 使用 httpx 的弃用提示 |
| `uv run python scripts/verify_e2e_live.py` | 临时 SQLite，6/6、143/143，24 并发 120 次 HTTP 全部 200，打断往返 0.223 ms |
| 独立 PG 16.15 + psycopg 3.3.10 | 临时 uvicorn 指向空库，复用同一 `verify_e2e_live.run` 和健康检查，6/6、143/143，120 次 HTTP 全部 200，打断往返 0.162 ms。以上时延均为单次本机回环 |
| `cd web && npm ci && npm run build` | TypeScript 与生产构建通过 |
| `uv run --with playwright==1.58.0 python scripts/verify_audit_ui.py` | 已安装 Chromium 的本机通过。导入和保存请求故意延迟并返回 503，可重试。真实连接验证后另用受控 WS 帧复测迟到确认和重放。其余队列评分使用本地 HTTP |

体检 07 修复了切课恢复 full 和来源、模式不匹配时沿用旧计划的问题。08 在每批结束后重取队列，0、50、51、101 张均通过，51 张覆盖下一批读取失败后重试。09 将三节点同源检索从三次解析降为一次，三条边的图谱仅需两条 SQL，沿用原健康度、检索率和 ID 排序。10 修复加载态被覆盖，导入双击及保存快捷键连按各仅发一次请求。另修复生产构建中页面带 `?user=` 时 WS 路径拼接错误。跨设备来源恢复、大图布局和多实例身份体系留在后续工作范围。
