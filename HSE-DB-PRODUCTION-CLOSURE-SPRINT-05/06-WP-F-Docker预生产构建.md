# WP-F：Docker 预生产构建与运行

- 状态：`EXTERNAL_BLOCKED`
- 结论：当前可见的两类执行环境均无容器运行时，无法执行镜像构建、容器启动、健康检查、PG/Outbox 连接、重启恢复、资源占用与启动顺序验证。**未用 Dockerfile 静态检查冒充容器验证。**

## 运行时探测结果

| 环境 | 检查 | 结果 |
|---|---|---|
| 本地 Windows（`DESKTOP-FOO62V3`） | `docker` / `podman` / `nerdctl` | 全部 MISSING |
| 本地 Windows | WSL | `wsl -l -v` exit -1，提示未安装可用 Linux 发行版 |
| 本地 Windows | Docker/Container 服务 | 未发现相关服务 |
| 云主机（`vm`，Ubuntu 22.04.5 LTS，6.6.95 内核） | `docker` / `podman` / `nerdctl` / `buildah`、`/var/run/docker.sock` | 全部 MISSING，无 socket |

探测记录：`evidence/wp-f/container-runtime-check.json`

## 静态检查（仅说明存在与配置概况，不代表构建通过）

仓库存在多套生产容器配置：
- `Dockerfile`（`FROM node:24-bookworm-slim`，注释声明 Node.js 24 + Python 3，安装 python3/postgresql-client 等）
- `Dockerfile.backend`（`FROM node:24-alpine AS production`，`npm ci --only=production`，CMD `node server/app.js`）
- `deploy/Dockerfile.backend`（`FROM node:24-slim`，非 root 用户 `nodejs`，TZ=Asia/Shanghai）
- `deploy/docker-compose.production.yml`、`docker-compose.production.yml`（含 nginx/backend 等服务编排；存在多套 Compose 文件，实际部署以哪套为准需预生产主机确认）
- 静态风险提示：多处 node:24 基础镜像变体（bookworm-slim/alpine/slim）并存，Node 依赖含原生模块时 alpine(musl) 与 slim(glibc) 行为可能不同；`Dockerfile.backend` 的 `npm ci --only=production --no-optional || npm install ...` 回退可能绕过锁文件；正式构建前需在容器环境确认唯一采用的 Dockerfile/compose 与锁文件安装结果、健康检查、启动顺序和 Worker 单实例约束。

## 未验证项 / 解除条件

- 未验证：镜像构建、Express/Worker 启动、健康检查、PG 连接与 Outbox 处理、优雅停止、容器重启恢复、环境变量/密钥/日志安全、内存磁盘占用、启动顺序与 Worker 重复运行。
- 解除条件：提供具备 Docker/Compose 的独立隔离主机（非生产主机，不挂载生产卷/不连生产库）及允许拉取 node:24 基础镜像的出网条件。

## 证据

- `evidence/wp-f/container-runtime-check.json`