# 03 · WP-C Docker 预生产构建与运行

**最终状态：`EXTERNAL_BLOCKED`**（本机无任何容器运行时：docker / podman / nerdctl / buildah / docker-compose / podman-compose 均 NOT FOUND，无容器服务；未安装任何组件，未修改主机/生产配置）
**分支**：`sprint06/wp-c`（HEAD=`3ba1763`，无代码改动）

## 1. 环境探测

`evidence/wp-c/docker-runtime-probe.json`：记录各 CLI `command not found`、服务不存在、OS/主机信息。因此**未构建镜像、未启动容器、未做运行时健康/重启/资源验证**，WP-C 为 `EXTERNAL_BLOCKED`，以下运行项全部 `NOT_VERIFIED`。

## 2. 静态审查发现（`evidence/wp-c/docker-build-run-commands.md` 完整版）

1. **`deploy/Dockerfile.backend` HEALTHCHECK 依赖 curl 而 `node:24-slim` 默认不含 curl** → 镜像内 `HEALTHCHECK CMD curl -f http://localhost:3000/api/health` 恒失败 → 容器 `unhealthy`；`deploy/docker-compose.production.yml` 中 `hse-frontend depends_on hse-backend: condition: service_healthy` 将**阻塞前台启动**。高风险静态缺陷，必须改为 Node 内置 `fetch` 探活或构建阶段安装 curl，并在容器环境复验。
2. **`deploy/docker-compose.production.yml` 无 Outbox Worker 服务**：仅 hse-frontend/hse-backend/hse-db/backup；Worker 需独立进程（`node scripts/run-outbox-worker.cjs`，env 需 `FEISHU_SYNC_ENABLED=true`、`FEISHU_SYNC_ALLOWED_TARGETS`、`FEISHU_OUTBOX_TARGET_MAP`、`FEISHU_CLIENT_MODULE`），建议同后端镜像 `command: ["node","scripts/run-outbox-worker.cjs"]`、单副本、不暴露端口。
3. **弱默认口令**：`POSTGRES_PASSWORD:-hse_prod_password_2024` 回退默认值，生产编排须移除（`${POSTGRES_PASSWORD:?required}`）。
4. **两套生产编排并存**：`deploy/docker-compose.production.yml` 与根 `docker-compose.production.yml`（nginx/frontend/app/postgres），需确认唯一权威编排，避免漂移。
5. **根 `Dockerfile.backend`**（node:24-alpine、`npm ci ... || npm install` 不可复现回退、root 运行、无 HEALTHCHECK）不宜作生产后端镜像；`deploy/Dockerfile.backend` 已非 root（nodejs uid 1001）且 `npm ci --production`。
6. `hse-db` 绑 127.0.0.1:5432、hse-backend 绑 127.0.0.1:3000；`uploads_data` 卷挂 `/app/uploads` 为本地附件回退，切 COS 后应只读/闲置。
7. Worker 租约：静态见 Outbox 表租约 `locked_at/locked_by` + reclaim_count + `FOR UPDATE SKIP LOCKED`（迁移 001 索引）；隔离库 `r04-t0b-pkg2-outbox-runtime` 13/13 已覆盖租约过期/接管/重放（**非容器多副本验证**，多副本容器并发需运行时复验）。

## 3. 可复现命令

见 `evidence/wp-c/docker-build-run-commands.md` §3（构建后端/前端镜像、隔离预生产栈启动、healthcheck、容器内 PG 连接与迁移 `--status`、Worker `--once`/常驻、restart/SIGKILL 恢复、`docker stats`/`docker system df`/StartedAt 启动耗时）。在具备 Docker Engine 24+ / Compose v2 的独立预生产主机执行，使用独立 `.env.preprod`（绝不指向生产库/生产飞书）。

## 4. 解除条件

提供带容器运行时的独立预生产环境 → 先修复 HEALTHCHECK（或确认镜像内有 curl）、补 Worker 服务与移除弱默认口令 → 执行上述命令并记录镜像体积/启动耗时/内存/磁盘、健康检查、PG 连接、Worker 消费与租约、停止/重启/异常退出恢复、非 root 用户运行、日志无密钥 → 更新状态；当前保持 `EXTERNAL_BLOCKED`。

## 5. 证据

`evidence/wp-c/docker-runtime-probe.json`、`evidence/wp-c/docker-build-run-commands.md`。