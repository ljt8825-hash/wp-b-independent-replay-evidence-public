# WP-F Docker Compose 验收方案准备报告

结论：**EXTERNAL_APPROVAL_REQUIRED / 未验收**。本轮不安装 Docker、不安装 WSL、不清理 C 盘、不改现有 PostgreSQL 服务；仅完成技术盘点与验收矩阵。原生进程测试不得替代 Docker Compose 验收。

## 1. 现有资产盘点
仓库存在：根 `Dockerfile`、`Dockerfile.backend`、`Dockerfile.frontend.vben`、`docker-compose.yml`、`docker-compose.production.yml`、`docker-compose.vben.yml`、`deploy/docker-compose.production.yml`、`deploy/Dockerfile.*`、`.dockerignore`、`docker-entrypoint.sh`。

### `docker-compose.yml` 结构（当前勘察）
- 服务：`postgres`（`postgres:15-alpine`，healthcheck，命名卷 `postgres_data`，挂载 `./sql:/docker-entrypoint-initdb.d`）、`backend`（`Dockerfile.backend`，`NODE_ENV=production`，端口 3000 未对外映射，依赖 postgres healthy，挂载 `./server/uploads`）、`frontend`（`Dockerfile.frontend.vben`，映射 `${APP_PORT:-8080}:8080`，依赖 backend）。
- **缺失**：无独立 `worker` 服务（`server/workers/feishuOutboxWorker.js` 未编排）；无 backend healthcheck；无 frontend healthcheck；无网络分段/隔离定义（仅默认网络）；无资源限制（mem/cpu）；无日志轮转配置；使用弱默认密码/JWT 默认值；`postgres:15-alpine` 与本机验证的 PG17.10 版本不一致；`./sql` 整目录 initdb 可能受历史冲突 `unified_schema.sql` 影响。

### `Dockerfile.backend`
- `node:20-alpine`，在根目录 `COPY package*.json` 后 `npm ci --only=production`/`npm install --no-optional --production`，再 `COPY . .` 运行 `node server/app.js`。
- 风险：未使用 `server/package-lock.json` 对应目录执行 `npm ci`（依赖锁一致性存疑）；未声明 worker 进程；无 HEALTHCHECK；无 Python 依赖（若运行时依赖 Python 解析脚本需确认）。

### `Dockerfile`
- `node:20-bookworm-slim` + Python3 + venv + postgresql-client；`cd server && npm install`、追加 `npm install` OpenTelemetry/winston（非锁文件驱动、构建期联网）；`npx tsc`；ENV 默认 `DB_USER=postgres/DB_PASSWORD=postgres`；HEALTHCHECK `/api/health`；入口 `docker-entrypoint.sh`。

## 2. 依赖盘点
- 必需：Express 后端（`server/app.js`）、Worker（`server/workers/feishuOutboxWorker.js`，真实入口已确认）、PostgreSQL 17（本机验证版本，Compose 需统一/验证版本兼容）、前端静态构建（Vben）。
- 外部/可选：飞书同步客户端（生产外部 API；本轮/Mock 禁止真实凭据）、对象存储 COS（附件；生产替代本地 uploads 需评估）、WPS/其他外部同步默认应关闭（`SCHEDULER_ENABLED=false`、`WPS_GRID_SYNC=false` 测试配置）。
- 未发现必须依赖 Redis 的当前测试路径；若生产代码有相关可选模块需在容器验收前补充确认。

## 3. 容器验收矩阵（原始要求保留，未执行项不得标通过）
| # | 验收项 | 当前状态 | 待验证要点 |
|---|---|---|---|
| 1 | 镜像构建 | Docker 环境待验证 | backend/frontend/postgres 镜像构建、锁文件一致、可离线/缓存策略、多阶段最小化 |
| 2 | 环境变量 | Docker 环境待验证 | 禁止弱默认密码/JWT；test/prod 模式互斥；`FEISHU_SYNC_ALLOWED_TARGETS` 白名单；`TZ`/Node 版本；不落地真实 `.env` |
| 3 | 数据卷 | Docker 环境待验证 | PG 数据持久化卷、上传卷/COS 选择、重启后数据保留、权限 |
| 4 | 网络隔离 | Docker 环境待验证 | 仅 frontend/backend 对外；postgres 仅内部网络；worker 不出网/仅必要出网；测试/生产目标隔离 |
| 5 | 健康检查 | Docker 环境待验证 | postgres 已有；backend/frontend/worker 健康/就绪检查 |
| 6 | Worker 启停 | Docker 环境待验证 | 独立 worker 服务、优雅停止、单/多副本与 `SKIP LOCKED` 并发 |
| 7 | 自动重启 | Docker 环境待验证 | `restart` 策略、崩溃恢复、租约过期重领、重启后 processing 清理 |
| 8 | 数据持久化 | Docker 环境待验证 | PG/附件卷持久化；worker 重启不丢 outbox；备份恢复 |
| 9 | 资源限制 | Docker 环境待验证 | mem/cpu/pids 限制、Node/PG OOM 行为 |
| 10 | 日志 | Docker 环境待验证 | stdout/stderr 结构化、日志轮转、敏感字段脱敏（密码/Token/连接串） |
| 11 | 故障恢复 | Docker 环境待验证 | PG 重启、网络中断、飞书 429/超时、远端成功本地提交失败、整机重启后一致性 |

## 4. 原生 Linux 进程 vs Docker Compose 差异
- 原生验证覆盖：应用代码启动、隔离 PG 连接、Worker E2E 逻辑、Schema/迁移（进程级）；不能覆盖：镜像可复现构建、容器网络/卷、Compose 编排依赖/健康检查、容器重启策略、资源限制、容器化环境变量注入、容器日志驱动、跨容器 DNS/隔离、镜像内 Node/PG 版本差异。
- 因此：**Docker Compose 原始验收项全部保持未验收**，不得以原生预演替代。
- 若业务决定采用 Linux 原生部署正式替代 Compose，需单独提交 ADR，逐项列明被替代验收项与仍需验证项，经业务/架构负责人批准后方可变更验收边界。

## 5. 建议（不实施）
后续在获准并具备 Docker 的独立环境补 `worker` 服务、健康检查、网络隔离、资源限制、日志、锁文件构建、强随机环境变量与独立卷；在完成前生产准入保持阻断。