# 02 · WP-B：Docker 配置缺陷修复

**工作线状态：`PASS_WITH_GAPS` —— 静态配置缺陷全部修复并通过 32/32 静态校验；无 Docker 运行环境，真实镜像构建与容器运行 `EXTERNAL_BLOCKED`（未用静态审查冒充真实容器运行通过）**

## 1. 修复前缺陷（Sprint-06 基线 `f3582167`）

| 缺陷 | 修复前事实 |
| --- | --- |
| HEALTHCHECK 依赖 curl | `deploy/Dockerfile.backend` 基于 `node:24-slim`（不保证包含 curl），`HEALTHCHECK ... CMD curl -f http://localhost:3000/api/health` 可能恒失败使容器 unhealthy 并阻塞 `hse-frontend` 的 `depends_on: service_healthy`；compose 中 `hse-backend` healthcheck 同样用 curl |
| 缺少独立 Outbox Worker | `deploy/docker-compose.production.yml` 仅有 hse-frontend / hse-backend / hse-db / backup，无独立 Outbox Worker 服务 |
| PostgreSQL 弱默认密码 | `POSTGRES_PASSWORD=${POSTGRES_PASSWORD:-hse_prod_password_2024}`，缺失时静默使用弱口令；backup 使用 `${DB_PASSWORD}` 无强制校验 |
| 两套生产编排冲突 | 根 `docker-compose.production.yml`（nginx/frontend/app/postgres，使用另一套 Dockerfile/变量名 `DB_PASSWORD`）与 `deploy/docker-compose.production.yml` 并存，缺乏唯一权威入口 |
| API/Worker 配置一致性 | 无 Worker 服务，无法保证 API 与 Worker 共享同一数据库配置来源 |

## 2. 修复内容（最终候选 `a4504c6`）

| 文件 | 变更 |
| --- | --- |
| `deploy/Dockerfile.backend` | HEALTHCHECK 改为 `["node","-e","fetch('http://127.0.0.1:3000/api/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"]`，仅使用 `node:24-slim` 必然存在的 Node.js 内置 fetch；start-period 20s |
| `deploy/docker-compose.production.yml` | ① 声明**唯一权威生产编排入口**；② 用 YAML anchor `x-backend-build` / `x-backend-env` / `x-backend-logging` 统一 API 与 Worker 构建与数据库配置（`DB_HOST=hse-db`、`DB_PORT=5432`、`DB_NAME=${DB_NAME:-safety_dashboard}`、`DB_USER=${DB_USER:-hse_app}`、`DB_PASSWORD=${DB_PASSWORD:?...}`）；③ 新增独立 `hse-outbox-worker`：同镜像、`command: ["node","scripts/run-outbox-worker.cjs"]`、同 `env_file: ../.env.production`、`depends_on hse-db: service_healthy`、`restart: unless-stopped`、`stop_grace_period: 60s`、无对外端口、`read_only: true` + `tmpfs: /tmp`、`cap_drop: ALL`、`no-new-privileges:true`、`replicas: 1`、资源限制 `0.5 CPU / 256M`、json-file 日志轮转 50m×5；④ `hse-db` `POSTGRES_PASSWORD=${POSTGRES_PASSWORD:?...}` 移除弱默认；backup `PGPASSWORD=${DB_PASSWORD:?...}`；⑤ 后端 compose healthcheck 改 `node -e fetch(...)`，前端改 `wget -q -O /dev/null http://127.0.0.1/`（nginx:alpine busybox 内置）；⑥ API/前端/Worker `cap_drop: ALL` + `no-new-privileges`，API 仅 `127.0.0.1:3000`、DB 仅 `127.0.0.1:5432`；⑦ API `stop_grace_period: 30s`；健康依赖 `hse-db healthy → hse-backend healthy → hse-frontend healthy`，`hse-db healthy → hse-outbox-worker` |
| 根 `docker-compose.production.yml` | 明确 `DEPRECATED` 改为不可运行服务的指引桩（仅保留一个 `profiles: ["deprecated"]` 提示服务，无 nginx/frontend/app/postgres 定义）；头部给出迁移策略：统一改用 `deploy/docker-compose.production.yml --env-file .env.production`，兼容窗口后可删除 |
| `deploy/.env.production.example` | 新增生产环境变量模板（全部为占位符，无真实密钥）；强制项说明 `POSTGRES_PASSWORD`/`DB_PASSWORD`/`JWT_SECRET`/`JWT_REFRESH_SECRET`，Worker fail-closed 项 `FEISHU_SYNC_ENABLED=false`/白名单/映射，COS/微信项留空 |
| `.gitignore` | 仅允许 `.env.production.example` 模板入库（真实 `.env.production` 仍忽略） |

修复前后 diff 原始记录：`evidence/wp-b/docker-config-before-after.diff`、`docker-config-before-after.stat.txt`。

## 3. 静态校验（32/32 通过，最终候选复跑）

工具：`evidence/scripts/wp-b-docker-config-check.cjs`（依赖 `js-yaml` 与 Node 内置 `fetch`/`child_process` 探测；不修改/不部署任何容器）。输出：`evidence/wp-b/docker-config-check-final-candidate.json` / `.log`。

| 编号组 | 校验点 | 结果 |
| --- | --- | --- |
| B01-B02 | Dockerfile.backend 非注释指令无 curl；HEALTHCHECK 使用 node fetch | PASS |
| B03 | `deploy/docker-compose.production.yml` YAML 可解析 | PASS |
| B04-B13 | 独立 Worker 存在；命令 `node scripts/run-outbox-worker.cjs`；与 API 同 build/镜像/`environment`/`env_file`；DB_HOST/DB_PORT 一致；无端口；restart/资源/只读/cap_drop/no-new-privileges；依赖 hse-db healthy；stop_grace_period | PASS |
| B14-B17 | API compose healthcheck 使用 node fetch 无 curl；前端 wget 无 curl；前端依赖 API/DB healthy；API 依赖 DB healthy | PASS |
| B18-B22 | 无 `hse_prod_password_2024` 与 `POSTGRES_PASSWORD:-`；`POSTGRES_PASSWORD`/`DB_PASSWORD` 使用 `${VAR:?}`；空环境插值模拟产生 ≥2 个必需变量错误（拒绝启动）；合法环境插值 0 错误且渲染后 YAML 仍可解析、字段生效 | PASS |
| B23-B25 | 根 compose 明确 DEPRECATED 指引进而无可运行生产服务；权威 compose 头部声明唯一入口 | PASS |
| B26-B31 | API `cap_drop: ALL` + no-new-privileges；API/DB 端口仅绑定 `127.0.0.1`；4 个常驻服务均有日志轮转与内存限制、`restart: unless-stopped`；敏感配置不硬编码、`env_file: ../.env.production` | PASS |

**测试要求核对**：
- Compose 配置静态校验：通过（YAML 解析 + 规则 + 变量插值模拟）；
- 缺少数据库密码时启动失败：通过静态插值模拟证明（`${VAR:?}` 导致 compose 配置解析失败）；真实 `docker compose config` 未执行（无 Docker CLI/daemon）；
- 配置合法时通过配置检查：通过静态插值后 YAML 解析与规则校验；真实 Docker 检查未执行；
- API 与 Worker 使用相同数据库配置：通过（共享 anchor，environment 完全一致）；
- Worker 单独启动和停止：代码级由 `server/scripts/run-outbox-worker.cjs` 独立入口 + 隔离库 Outbox Runtime 测试子进程 `--once` 验证（见 WP-F 13/13）；真实容器启停未执行；
- Worker 重启后的租约接管：隔离库 Outbox Runtime 测试覆盖（租约/重领/幂等/重试/死信；见 WP-F `pg-outbox-runtime.json` 13/13）；真实容器重启未执行；
- Docker 环境可用时执行真实镜像构建和容器运行：环境探测 `docker version` 不可用 → **`EXTERNAL_BLOCKED`**（`dockerRuntime.available=false`，见校验 JSON）。

## 4. Worker 运行契约与安全检查（静态/代码级）

- Worker 入口 `server/scripts/run-outbox-worker.cjs`：fail-closed 校验 `FEISHU_SYNC_ENABLED=true`、`DB_NAME`、`FEISHU_SYNC_ALLOWED_TARGETS`、`FEISHU_OUTBOX_TARGET_MAP`、`FEISHU_CLIENT_MODULE`，缺失任一拒绝启动退出码 1；仅创建并关闭本进程自有 pg Pool；`SIGTERM/SIGINT` 走 `runtime.stop`（中断退避 sleep、等待在途、超时兜底、归还租约）后关闭自有 Pool 以 0 退出，第二次信号立即退出；`--once` 用于验证/运维。
- 租约/重复执行/失败重试/死信：由 Outbox Runtime 隔离库测试覆盖 13/13（含租约过期接管、重试退避、死信、独立子进程加载独立 `.env` 等）。
- 敏感配置：`deploy/.env.production.example` 仅占位符；真实 `.env.production` 被 `.gitignore` 忽略不入库；compose 中无真实密钥；Worker `read_only` 根文件系统 + tmpfs；API/Worker/前端 `cap_drop: ALL` + `no-new-privileges`；`hse-db` 仅本地回环映射端口。

## 5. 结论与解除条件

- **代码/配置层面缺陷全部修复**：curl 依赖、独立 Worker 缺失、弱默认口令、双生产编排冲突四项已解决并通过 32/32 静态校验。
- **外部阻断**：无 Docker 运行环境 → 真实 `docker build` / `docker compose config` / 容器运行、容器健康检查、Worker 容器启停与重启租约接管均标 `EXTERNAL_BLOCKED`，不得视为已通过。
- 解除条件：在具备 Docker Engine + Compose v2 的环境执行 `deploy/docker-compose.production.yml` 的配置/构建/启动/健康检查/Worker 重启演练并留存原始日志；需生产部署授权（`EXTERNAL_APPROVAL_REQUIRED`）。