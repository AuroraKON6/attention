# Lumina v3 单机上线与恢复

适用范围为八表 v3、单进程应用和私有文件卷。对账支持 SQLite 与 PostgreSQL。备份脚本只处理 SQLite。五表旧库先按[契约 §2.2](V3_BLUEPRINT_CONTRACT.md#22-迁移与回退)在副本演练升级，保留原库和原卷。

## 先验收，再接流量

在发布仓库根目录运行。最后一条命令会实际构建 `deploy/Dockerfile`，创建内部网络、临时 PostgreSQL 15、应用和 Caddy 容器。无需生产凭证，不发布端口，不挂载线上数据。失败返回非零。

```sh
uv run pytest -W error -q tests/test_v3_ops_tools.py
uvx ruff check --select E9,F63,F7,F82,F401,F811,F841 scripts/reconcile_library_blobs.py scripts/backup_restore_v3.py scripts/verify_v3_docker_ops.py tests/test_v3_ops_tools.py
uv run python scripts/verify_v3_docker_ops.py
```

1. 记下原镜像 ID、数据库、卷和版本。停写并等上传结束，先做下文的一致性备份和独立恢复演练。原应用启动时会升级库并回算空间，禁止把未经验证的旧库直接接入新版本。
2. 从密钥管理环境注入非空随机 `LUMINA_JWT_SECRET`。使用 PG 时另注入 `LUMINA_DATABASE_URL`，先在干净目标应用 `deploy/postgres_init.sql`。不要把 DSN 或票据写入命令行和日志。当前 Compose 的 PG 健康检查仍查两个旧专用索引，不能用它判断八表就绪。
3. 下面是 Linux 新实例示例。先准备 UID/GID 10001 可读写的专用数据卷，私有目录权限 0700。宿主机只让 Caddy 对外监听 80/443。运维命令使用同版本仓库与相同数据路径，也可像验证器一样把所需脚本只读挂到 `/app/scripts`。

```sh
set -eu
: "${LUMINA_JWT_SECRET:?missing signing secret}"
export LUMINA_JWT_SECRET
image=$(docker build -q -f deploy/Dockerfile .)
docker run -d --name lumina-v3 --restart unless-stopped --read-only --tmpfs /tmp \
  --cap-drop ALL --security-opt no-new-privileges -p 127.0.0.1:8000:8000 \
  -v lumina-data:/data -e LUMINA_JWT_SECRET -e LUMINA_DATABASE_URL "$image"
docker exec lumina-v3 mkdir -p /data/library
curl -fsS http://127.0.0.1:8000/health
```

4. 检查 `ok=true`、`schema_tables=8`、`auth_mode=jwt`、`db_backend` 与所选库一致。把 [Caddyfile](../deploy/Caddyfile) 安装到宿主机 Caddy，服务环境设 `LUMINA_HOST` 为已解析的真实域名，默认上游为 `127.0.0.1:8000`。先运行 `caddy validate --config /etc/caddy/Caddyfile` 再重载。生产使用有效公网证书。版本带通知脚本时，只读挂载该构建的 `sw.js` 到 `/srv/lumina/sw.js`。不要暴露整个私有卷。
5. 经 HTTPS 验证首页与静态包、匿名读文档 401、签名用户写入和读回、另一用户读同一 ID 404、私有响应 `Cache-Control: private, no-store`。通过后再放流量。[Caddy 的日志过滤](https://caddyserver.com/docs/caddyfile/directives/log#filter)清除查询串和请求、响应头，[反向代理](https://caddyserver.com/docs/caddyfile/directives/reverse_proxy)保留 WSS 握手票据供应用验签。勿在上层负载均衡、APM 或调试日志记录原始 URI。

## 对账与故障判断

在受限运维环境内运行，以下路径须映射到目标实例。前述 Docker 示例的 `/data` 在命名卷 `lumina-data` 内，不能直接使用宿主机同名路径。对账只读，禁止根据单次结果自动删除文件。按所选库运行下面一条对账命令。

```sh
umask 077
uv run --frozen python scripts/reconcile_library_blobs.py --db /data/lumina.sqlite3 --library /data/library
# PG 使用已注入的 LUMINA_DATABASE_URL
: "${LUMINA_DATABASE_URL:?missing PG connection}"
uv run --frozen --extra pg python scripts/reconcile_library_blobs.py --library /data/library
```

退出码 0 表示一致，1 表示发现偏差，2 表示未能完成扫描。JSON 内 `key_sha256` 是相对对象键的 SHA-256，可在私有环境按同一算法匹配。不要把原键放入工单。保管好包含用户 ID 的报告。

| 信号 | 操作 |
|---|---|
| `orphans`、`missing`、`invalid_references` | 核实挂载和目标库，停写后复扫。按表名、行 ID 和键摘要定位。保留孤儿，缺失文件从同一快照找回。 |
| `size_drift`、`sha256_drift` | 隔离异常副本。PDF 同时核对文件名摘要和 `snapshot_hash`，图片核对文件名摘要。只从可信备份恢复。 |
| `storage_drift` | 按用户比较账面 `storage_bytes`、按元数据回算的 `metadata_bytes` 与按实测长度替换后的 `actual_bytes`。差额为实测减账面。缺失对象按零字节计，孤儿只计入卷。总差额为零仍须检查每个用户。 |
| 401 异常、WS 1008、日志发现票据 | 停止放量，排查重复凭证、过期、时钟与密钥注入。封存泄漏日志，停用原票据并轮换受影响的密钥，再验签与复测日志。 |

## SQLite 备份与独立恢复

SQLite 在线备份包含已提交的 WAL 页。文件与数据库没有共同事务，切换前须暂停写入。工具对归档时读取的字节计算摘要，发现缺失、孤儿、摘要或计量偏差时拒绝发布。选择卷外受限备份盘和足够还原整份数据的临时目录，预先建好父目录。

```sh
bundle="/backup/v3-$(date -u +%Y%m%dT%H%M%SZ)"
uv run --frozen python scripts/backup_restore_v3.py backup \
  --db /data/lumina.sqlite3 --library /data/library --output "$bundle"
# 将成功输出中的 manifest_sha256 独立保管，核验时从可信记录注入 EXPECTED_SHA256
uv run --frozen python scripts/backup_restore_v3.py verify "$bundle" --sha256 "${EXPECTED_SHA256:?}"
uv run --frozen python scripts/backup_restore_v3.py restore "$bundle" \
  --sha256 "$EXPECTED_SHA256" --target /recovery/new-v3
uv run --frozen python scripts/reconcile_library_blobs.py \
  --db /recovery/new-v3/lumina.sqlite3 --library /recovery/new-v3/library
```

备份含 `lumina.sqlite3`、`library.zip`、`manifest.json` 与 `manifest.sha256`，按私有原文保护并加密异地保存。随包校验值可查传输损坏。防止整包被替换需核对独立保存的摘要。`verify` 在临时目录完整恢复并清理，`restore` 仅发布到新目录。两者逐一核对文件摘要、八表按主键排序的全列摘要与行数、完整性、外键和逐用户用量。任一失败停止切换，保留失败包排查。

PG 部署停写后用原生备份或托管快照与私有卷成对保存。先恢复到独立 PG 与新卷，再核对八表、约束、行数与摘要，运行 PG 对账和用户读回。这里未实测 PG 灾备恢复。

**回退**　尚无新写入时，撤流量并切回原镜像和同一时点的原库、原卷。已有新写入时，先停写并保留增量和现状快照，只关闭新入口。先在独立环境恢复、补齐增量并完成上述复验，禁止用旧快照覆盖线上数据。

## 本分支实测

2026-12-12 20:58:50 UTC，基线 `ae477f629e7f1b76d4359ab4bfbd6f33759231b5`，Docker 29.9.2，Caddy 2.11.9，PostgreSQL 15.19。生产镜像 ID 为 `sha256:adb12841c81788f09fd33d16446a0ed390451726161ea8b2174484802a6203c3`。以上三项验收命令退出码均为 0。

- pytest 27 passed，Ruff 通过。含并发 WAL 读回、同长度篡改、跨租户差额相消、清单损坏、重算外层校验值后的表漂移和坏外键。
- SQLite 和 PG 均经容器内部 CA 验证 HTTPS，8 表 JWT 就绪。文档 401/201/200/404，私有缓存头正确，WSS 101，重复票据 1008。同源 JS、CSS 与构建逐字节相同。应用、代理及 PG 日志未命中本轮密钥、票据或对象键。未验证公网 DNS 与证书签发。
- 两库各 2 个用户、2 个对象共 256 字节，含文档合计 273 字节，偏差 0。SQLite 临时恢复、新目录恢复和复扫全部通过。八表行数为 users 2、sources 1、nodes 1、edges 0、review_logs 0、documents 1、annotations 1、study_days 0。
- Wave 1 尚无上传 API，二进制对象通过隔离库夹具写入，仅验证存储工具。该版未提供通知脚本，固定 `/sw.js` 返回 404。另用独立 Caddy 容器挂入仅含注释的路由夹具，实测 `/sw.js` 200 且 `no-cache`，同目录其他文件未被公开。上游离线时 WS 请求返回 502，访问和错误日志均未出现查询票据。未验通知投递。
- `check_worker.py --base lumina-v3-w1-backend --tier R2` 通过，六个新增文件全部在允许范围内。
