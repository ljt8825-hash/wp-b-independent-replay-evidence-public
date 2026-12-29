# WP-F：Docker Compose 与 Worker 剩余风险准备

> 状态：**EXTERNAL_APPROVAL_REQUIRED / NOT_TESTED（容器动态项）**。本轮未安装 Docker，未执行 `docker compose` 发布或构建。Mock E2E 8/8 仅代表本机隔离 PostgreSQL + Mock 飞书，不代表真实外部联调通过。

## 1. 现有资产逐项盘点

| 资产 | 现状 | 问题 |
|---|---|---|
| `docker-compose.yml` | `version: '3.8'`；服务 `postgres`（postgres:15-alpine、healthcheck、命名卷 postgres_data、挂载 `./sql:/docker-entrypoint-initdb.d`、映射 `${POSTGRES_PORT:-5432}:5432`）、`backend`（Dockerfile.backend、NODE_ENV=production、依赖 postgres healthy、挂载 `./server/uploads`）、`frontend`（Dockerfile.frontend.vben、`${APP_PORT:-8080}:8080`） | 无独立 worker；backend/frontend 无 healthcheck；无 networks/资源限制/日志轮转；弱默认数据库密码与 JWT 密钥；postgres 端口对所有接口暴露；PostgreSQL 15 与本机验证 17.10 不一致；初始化挂载全部 `sql/`（含历史 `unified_schema.sql`，对空库会因 `file_records` 不存在失败） |
| `Dockerfile.backend` | `FROM node:20-alpine`；`COPY package*.json ./`；`RUN npm ci --only=production --no-optional || npm install ...`；`COPY . .`；`CMD ["node","server/app.js"]` | **构建未使用 server 锁文件**：复制的是根 `package*.json`，根 `package.json` 无 `dependencies`，而 `server` 有 20 个依赖；构建产物缺 server 依赖。无 HEALTHCHECK；`npm ci || npm install` 兜底掩盖锁文件错误；未锁定 digest；root 运行风险 |
| `Dockerfile` | node:20-bookworm-slim + Python venv；复制 `server/package.json`、`server/package-lock.json`、`tsconfig.json`；`RUN cd server && npm install`，再动态 `npm install` 多个 OTel/winston 包，`npx tsc` | 有 server 锁文件但未用 `npm ci`（锁文件漂移）；动态追加依赖绕过锁文件；构建期安装 devDependencies 增加攻击面；镜像 tag 未锁定 digest |
| `Dockerfile.frontend.vben` | pnpm install `--frozen-lockfile` | 静态脚本未发现明显锁文件问题，但未实际构建验证 |
| `docker-compose.production.yml`、`docker-compose.vben.yml`、`deploy/docker-compose.production.yml`、`deploy/Dockerfile.*` | 存在其他生产/前端 Compose 与 Dockerfile 资产 | 与根 `docker-compose.yml` 需统一基线，实际部署采用哪套未裁决；本轮未逐一发布验证 |

**静态验收脚本实测结果：** `deliverables/verify-compose-readiness.ps1` 输出 23 项：`PASS=5`、`PASS_WITH_GAPS=2`、`FAIL=11`、`NOT_TESTED=5`（日志 `logs/wp-f-compose-readiness.log`）。

## 2. 目标服务架构（建议基线，待实施与审批）

| 服务 | 镜像/构建 | 职责与依赖 | 健康检查 | 持久化/网络 |
|---|---|---|---|---|
| `postgres` | 固定 PostgreSQL 17.x（与本机验证 17.10 对齐，使用 digest 锁定） | 仅 backend/worker 通过内部网络访问；不映射宿主端口（或仅 127.0.0.1 运维窗口） | `pg_isready -U ... -d ...` | 命名卷；初始化脚本必须改为正式迁移基线，禁止挂载全部 `sql/` |
| `backend`（HSE Express） | 基于 `server/package.json` + `server/package-lock.json`，`npm ci --omit=dev` 多阶段构建，非 root 用户 | 依赖 postgres healthy；暴露 3000 仅内部网络给 frontend/反向代理 | HTTP `/health`（需确认实际健康端点） | 附件对象存 COS、PG 存元数据；如保留本地 uploads 必须持久化卷并备份 |
| `frontend`（Vben web-naive/dist） | 基于 `安全看板vben` pnpm `--frozen-lockfile` 多阶段构建，静态产物由 nginx 提供 | 依赖 backend healthy（或通过反向代理到 backend） | HTTP 静态首页/健康端点 | 仅暴露反向代理端口；只读根文件系统可选 |
| `worker`（独立飞书 Outbox Worker） | 与 backend 同代码镜像、不同启动命令 `node server/workers/feishuOutboxWorker.js`，独立进程/容器 | 依赖 postgres healthy；不对外暴露端口；环境变量与 backend 同源但最小权限 | 进程存活 + Outbox 指标/心跳（建议落库心跳或只读健康脚本） | 独立网络可达 postgres；日志轮转；不得与 backend 同进程 |

**关键要求：**
- **健康检查与启动依赖**：postgres/backend/frontend/worker 均需 healthcheck；backend/worker `depends_on: postgres: condition: service_healthy`；frontend `depends_on: backend: condition: service_healthy`；worker 不依赖 frontend。
- **网络隔离**：定义 `hse-internal`（postgres/backend/worker）与 `hse-edge`（frontend/反代/backend），postgres 不加入 edge；数据库端口不发布到宿主所有接口。
- **资源限制**：为每服务设 `deploy.resources.limits`（CPU/内存）或 Compose `mem_limit/cpus`，并设 `pids_limit`。
- **日志轮转**：每服务 `logging: driver: json-file, options: max-size: "20m", max-file: "5"`（或集中日志驱动）。
- **持久化卷**：postgres 命名卷、可选附件/日志卷；部署前定义备份策略与恢复演练。
- **密码管理**：禁止默认弱密码与硬编码 JWT；使用外部密钥管理/受控 `.env`（仅部署主机受限权限、不进 Git），启动时校验非空且长度/强度合格；数据库使用最小权限应用账号，不用 postgres 超级用户跑业务。
- **版本锁定**：镜像使用明确版本+digest；Node/PG 与验证环境对齐；`package-lock.json`/`pnpm-lock.yaml` 冻结安装（`npm ci`/`pnpm --frozen-lockfile`）；不使用 `npm ci || npm install` 兜底。
- **后端锁文件**：必须复制 `server/package.json`、`server/package-lock.json` 并在 `server` 目录执行 `npm ci --omit=dev`；当前 `Dockerfile.backend` 不满足，列为上线阻断。

## 3. Compose 逐项验收矩阵

| ID | 验收项 | 当前状态 | 依据/备注 |
|---|---|---|---|
| F-01 | Compose/Dockerfile 资产存在 | PASS | 根 compose 与 Dockerfile 存在 |
| F-02~F-04 | postgres/backend/frontend 服务定义 | PASS | 当前 compose 有定义 |
| F-05 | 独立 Worker 服务 | FAIL | 当前无 worker |
| F-06~F-07 | backend/frontend healthcheck | FAIL | 当前仅 postgres 有 |
| F-08 | 启动依赖条件 | PASS_WITH_GAPS | backend 等 postgres healthy；frontend 仅普通 depends_on |
| F-09 | 网络隔离 | FAIL | 无 networks；postgres 端口 expose 所有接口 |
| F-10 | 资源限制 | FAIL | 无限制 |
| F-11 | 日志轮转 | FAIL | 无 logging 配置 |
| F-12 | 持久化卷 | PASS_WITH_GAPS | PG 有命名卷；uploads 宿主绑定；无 COS 生产配置证据 |
| F-13 | 弱默认密码/JWT | FAIL | 存在默认弱密码/默认 JWT |
| F-14 | 镜像版本/digest 锁定 | FAIL | 可变 tag，PG15 与本机 17.10 不一致 |
| F-15 | Dockerfile.backend 使用 server 锁文件 | FAIL | 当前复制根 package*.json，根无 deps，server 20 依赖缺失 |
| F-16 | Dockerfile 主构建使用 npm ci | FAIL | 复制 server lock 但 `npm install` + 动态追加包 |
| F-17 | Dockerfile.backend HEALTHCHECK | FAIL | 无 |
| F-18 | server 锁文件存在 | PASS | `server/package-lock.json` 存在 |
| F-19 | Compose config 解析 | NOT_TESTED | 未执行 docker compose config |
| F-20 | 镜像构建 | NOT_TESTED | 未执行 docker build |
| F-21 | 容器启动/健康检查 | NOT_TESTED | 未执行 compose up |
| F-22 | Worker 容器运行与真实飞书联调 | NOT_TESTED | Mock 不等于真实联调 |
| F-23 | PG 容器卷/初始化 | NOT_TESTED | 未启动；`./sql` 全量挂载有初始化失败风险 |

## 4. Worker 剩余风险监控与处置方案

| 风险 | 现状/机制 | 监控指标/告警 | 处置策略 |
|---|---|---|---|
| Search-Before-Create 失败/重试 | Worker 建记录前先按业务键搜索；Mock E2E C-03 通过 | 统计 `search` 调用失败率、重试次数、`last_error` 中搜索失败占比 | 搜索失败走可重试退避而非直接 create；达到阈值告警；禁止跳过搜索直接 create |
| 飞书搜索最终一致性 | 外部 API 搜索索引可能滞后，刚创建记录短时间搜不到 | 观察“搜索为空后 create 返回重复/冲突”的计数与 `external_record_map` 重复率 | create 前使用业务幂等键/唯一字段；冲突时回查并收敛到同一 record_id；对账任务修复重复映射 |
| 429 Retry-After | 需按响应 Retry-After 设定 `next_retry_at`，不得忙等 | 429 次数、Retry-After 分布、重试队列积压 | 尊重 `Retry-After`（含上限/下限保护）；指数退避+抖动；持续 429 告警并降并发 |
| 缺少目标映射长期 `retry_wait` | 缺 `FEISHU_TARGET_NOT_CONFIGURED` 时进入待配置重试而非死信（r03-pg Mock 已验证） | 按 aggregate_type 统计长期 `retry_wait` 数量与最老等待时长；>阈值告警 | 运维补齐受控目标表映射后自动恢复；超过业务 SLA 升级工单；不得静默 dead 或无限刷日志 |
| 目标表切换遗留记录 | 切换 target table 后旧表可能残留 `external_record_map`/未完成 outbox | 切换前后按表/映射版本核对 outbox pending、external_record_map 数量；双表对账 | 切换前 drain/暂停 Worker；保留旧映射只读；切换后重放未完成事件并核对；禁止直接删映射造成重复建档 |
| 租约/死信/版本倒退 | E2E C-05~C-08 已覆盖租约过期、maxAttempts、低版本不覆盖、锁释放 | `processing` 残留数、锁超时数、dead 数、版本回退拒绝数、`last_synced_sync_revision` 监控 | 定期巡检 processing 残留；死信人工重放；版本防倒退逻辑保持；告警接入值班 |
| Mock 与真实飞书差异 | 当前仅 Mock E2E 8/8；真实字段名、权限、限流、搜索一致性未验证 | 真实联调日志、API 错误码、响应耗时、字段校验失败计数 | 申请测试飞书应用/表，在隔离环境做真实联调专项；联调前不得宣称 Worker 生产就绪 |

## 5. Docker 环境所需外部批准（不自行安装）

1. 批准在工作站/构建机安装或使用现有 Docker/Compose（本轮明确不安装）。
2. 批准构建镜像与拉取基础镜像（含网络访问、镜像仓库凭据）。
3. 批准 Compose 配置中的生产密钥注入方式、数据库账号/密码轮换、JWT 密钥管理方案。
4. 批准真实飞书测试应用/测试表/凭据用于联调（不得使用生产凭据，不得写生产表）。
5. 批准容器运行窗口、端口暴露/反向代理调整、持久化卷与备份策略。
6. 批准以 PAUSE/受限窗口验证健康检查、资源限制、日志轮转与回滚。

**结论：Compose 动态验收 `NOT_TESTED`；静态整改未完成前生产准入继续 `BLOCKED`。**