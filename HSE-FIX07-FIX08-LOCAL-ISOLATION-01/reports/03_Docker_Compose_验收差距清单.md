# 03 Docker Compose 验收差距清单

- 日期：2026-12-29
- 口径：以 FIX08 原始隔离集成验收要求（Express + Worker + 独立 PostgreSQL + Docker Compose）为基准，不用原生预演结果替代容器验收。
- 结论：**Docker Compose 未验收；原生预演通过仅覆盖进程级隔离，容器化差异全部待补。**

## 1. 逐项差距清单

| 编号 | 验收项 | 状态 | 说明 |
|---|---|---|---|
| C-01 | 独立 PostgreSQL 数据目录、非默认端口、不复用 5432 | 原生预演通过 | F:\hse-fix08-preview\pgdata、55432，已启停验证 |
| C-02 | Express 独立测试配置、独立启停 | 原生预演通过 | 15666，/api/health 200，停止/重启通过 |
| C-03 | Worker 真实入口确认与独立启停 | 原生预演通过 | `server/workers/feishuOutboxWorker.js` 独立 CLI，领取/重试/重启通过 |
| C-04 | Worker 进入 Compose 编排 | **代码或架构缺失** | `docker-compose.yml`、`docker-compose.production.yml`、`docker-compose.vben.yml` 均只有 postgres/backend(app)/frontend(/nginx)，**无 worker 服务** |
| C-05 | 专用隔离测试 Compose（test override） | **代码或架构缺失** | 仓库无 `docker-compose.test.yml`；默认库名为 `safety_dashboard`、端口 5432，直接 up 存在误用默认库风险 |
| C-06 | Worker 运行配置与凭据注入方式 | **代码或架构缺失 / 外部授权阻断** | Worker 强制 `FEISHU_CLIENT_MODULE` 外部模块与目标白名单；Compose 未定义对应环境变量/挂载；真实飞书凭据禁止读取与使用 |
| C-07 | Docker 环境可用（Docker Desktop/Engine/Compose、WSL2） | **Docker 环境待验证（当前缺失）** | 本机无 docker CLI、无 Docker Desktop、无 WSL 发行版；C 盘仅 0.55GB 余量，安装需先释放空间并获用户确认 |
| C-08 | 镜像构建（node:24 后端、前端、Worker 镜像） | **Docker 环境待验证** | 本机无法执行 `docker build`；另发现 `安全看板vben/scripts/deploy/Dockerfile` 实际为 `node:22-slim`，与证据清单 inventory 的 node:24 记录不一致，需后续核对 |
| C-09 | `docker compose config` 与 `up -d/down` 启停恢复 | **Docker 环境待验证** | 原生启停不能替代容器编排启停、依赖顺序与 healthcheck 验证 |
| C-10 | 容器网络隔离与端口不冲突 | **Docker 环境待验证** | 原生使用 127.0.0.1:55432/15666；容器 bridge 网络、仅暴露必要端口未验证 |
| C-11 | 卷持久化与重建后数据保留 | **Docker 环境待验证** | pgdata 命名卷、uploads 卷、重建容器数据保持未验证 |
| C-12 | 容器重启策略/异常退出恢复 | **Docker 环境待验证** | 原生仅用强制终止后人工重启；`restart: always/unless-stopped` 未验证 |
| C-13 | 资源限制、日志、健康检查 | **Docker 环境待验证** | compose 中 cpu/memory limits、app/postgres healthcheck 未实际运行验证 |
| C-14 | 重复任务/多 Worker 并发一致性 | **代码或架构缺失（测试覆盖缺口）** | 源码有 `FOR UPDATE SKIP LOCKED` + `locked_by` 租约守卫，但未做双 Worker 并发竞态实测 |
| C-15 | 完整基线 schema 初始化 | **代码或架构缺失** | 仓库无完整基线 schema 独立初始化脚本；`unified_schema.sql` 缺 `file_records` 失败；r03-pg 真实 DB 套件 46/46 schema 前置失败 |
| C-16 | 真实 PG 集成回归套件 | **Docker 环境待验证 / 前置缺口** | 本轮在 55432 隔离库执行失败于 schema；需补齐基线 schema 后在隔离库重跑 |
| C-17 | FIX07 独立验收 | **外部授权阻断** | FIX07 状态仍为 `COMPLETED — WAITING FOR CHATGPT INDEPENDENT ACCEPTANCE`，生产 BLK-01/02/03 未关闭，不得进入 FIX08 正式验收 |
| C-18 | 生产准入 | **外部授权阻断** | 未部署、未发布；HSE 仍 `NOT_READY` |

## 2. 原生进程测试与 Docker 容器测试未覆盖差异

| 差异维度 | 原生预演已覆盖 | Docker 容器验收尚未覆盖 |
|---|---|---|
| 隔离边界 | 独立数据目录 + 独立进程 + 独立端口 | 容器 namespace（PID/网络/文件系统/卷）隔离 |
| 服务编排 | 手工按序启动 PG→Express→Worker | Compose 依赖顺序、healthcheck `condition: service_healthy`、一键 up/down |
| 网络 | 127.0.0.1 宿主机端口 | bridge 网络、服务名 DNS、端口映射、仅内部暴露 |
| 存储 | 主机目录 `F:\...\pgdata` | 命名卷 `pgdata`、`uploads` 及持久化/重建验证 |
| 运行时 | 系统 Node 24.18.0 + 本机 PG 17.10 | 镜像内 Node 版本/依赖、镜像可复现构建、镜像漏洞与体积 |
| 环境变量 | PowerShell 会话变量 | `.env`/compose environment 注入、默认值风险（默认 5432/safety_dashboard） |
| 进程生命周期 | Windows 强制终止 + 人工重启 | 容器 stop/kill/restart 策略、SIGTERM 优雅退出、重启恢复 |
| 资源与健康 | 无资源限额 | CPU/内存 limits、容器 healthcheck、日志驱动 |
| 外部依赖 | 本地飞书客户端桩 | 真实客户端模块挂载/授权（本轮明确禁止） |
| 验收效力 | 仅证明原生隔离可行性 | 必须另行执行并通过 Docker Compose 全套验收，不得以原生结果抵扣 |

## 3. 后续最小准备（等待用户确认，本轮未执行）

1. 释放 C 盘 ≥15GB（需用户授权清理范围）。
2. 安装 WSL2 + Docker Desktop，数据目录指向 F 盘（需用户确认安装）。
3. 为 FIX08 补齐专用测试 compose（独立 PG 端口、Worker 服务、test_ 库名、mock/隔离客户端注入、无生产默认值）——需新增代码任务授权，本轮未改代码。
4. 补齐完整基线 schema dump 后重跑真实 DB 套件。