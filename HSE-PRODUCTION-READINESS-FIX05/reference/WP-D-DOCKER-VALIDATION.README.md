# WP-D Docker 隔离验证说明与报告模板（FIX05）

## 当前真实状态
- 本地 Windows：`docker` / `podman` / `nerdctl` 均 `NOT_FOUND`，WSL 无发行版（`evidence/wp-d/local-runtime-check.log`）。
- 腾讯云 `82.156.23.157`：`docker/podman/nerdctl/psql/postgres` 均 `NOT_FOUND`，`docker/containerd` 服务 inactive；`h5-mobile`、`hse-readonly-api` active（`evidence/wp-d/tencent-readonly-check.log`）。
- 结论：Docker 真实运行 = **`EXTERNAL_BLOCKED`**（本机与腾讯云均无 Docker Engine），静态脚本与文档仅为可执行验证包，不能冒充真实运行 PASS。

## 执行前准备（交给具备隔离 Docker 环境的人员）
1. 隔离主机（建议独立测试 VM/云主机，非生产宿主机），已安装 Docker Engine 24+、Docker Compose v2。
2. 候选代码检出至 `repo_root`（FIX05 最终候选分支干净检出）。
3. 独立测试 env 文件 `fix05-docker.env`（仅测试密钥；不得使用生产凭据，不提交 Git）：
   - `POSTGRES_PASSWORD=<随机强密码>`
   - `JWT_SECRET=<>=32字节随机>`, `JWT_REFRESH_SECRET=<>=32字节随机>`
   - `DB_NAME=fix05_docker_test`, `DB_USER=hse_app`
   - 真实测试飞书租户配置：`FEISHU_SYNC_ENABLED=true`、`FEISHU_SYNC_ALLOWED_TARGETS`、`FEISHU_OUTBOX_TARGET_MAP`、`FEISHU_CLIENT_MODULE`（若需真实 Worker 处理出站；无测试租户时只能做 fail-closed 启动验证，不能标 Worker 任务 P0/P1 通过）。
4. 执行：`bash WP-D-DOCKER-VALIDATION.sh <repo_root> <fix05-docker.env> ./docker-evidence`
5. 端口注意：`deploy/docker-compose.production.yml` 映射宿主机 80/tcp 与 127.0.0.1:3000，隔离宿主机必须无冲突（否则用独立 Docker 主机/调整隔离 override，不改仓库生产编排）。

## 脚本覆盖范围
- Phase 1：缺 `POSTGRES_PASSWORD/JWT_SECRET/JWT_REFRESH_SECRET` 时 `docker compose config` 必须失败（fail-closed）。
- Phase 2：`hse-backend` 镜像构建（API 与 Worker 共享 `deploy/Dockerfile.backend`）；`hse-outbox-worker` 容器内 `require('./workers/outboxWorkerRuntime')` 导入检查。
- Phase 3：启动 `hse-db`、`hse-backend`、`hse-outbox-worker`。
- Phase 4：等待 `hse-backend` healthy 并请求 `/api/health`。
- Phase 5：比较 API 与 Worker 容器 `DB_HOST/DB_PORT/DB_NAME/DB_USER/DB_PASSWORD` 的 SHA256 哈希一致（不打印密钥）。
- Phase 6：重启 API/Worker 并记录恢复状态。
- Phase 7：输出 Worker 租约/重试/失败任务验证指引（需第 5 节人工/脚本继续执行）。

## 第 5 节：Worker 租约恢复、任务重试、失败任务处理（真实 PG 容器）
在隔离 Docker 环境完成以下步骤，将原始输出保存为 `docker-evidence/worker-lease-retry.log`；缺任一证据不得标 PASS。
1. **任务领取**：通过测试 API 或测试数据脚本写入一条受控测试业务数据，触发 PG 事务写入 `pg_sync_outbox`（`status='pending'`）。验证 Worker 启动后该行进入 `processing`/`done`（按出站配置到达真实测试飞书租户后为 `done`），记录 SQL 前后状态与时间。
2. **租约恢复**：在 Worker 处理前/中人为停止 Worker 或模拟租约超时（修改测试库租约列仅在隔离测试库，禁止生产）；重启 Worker，验证到期租约可被重新领取、无丢失、无重复业务副作用（幂等键/记录映射唯一）。
3. **失败重试**：对测试飞书目标制造可恢复失败（测试租户临时撤权/断网）；验证 outbox 进入 `retry_wait`/重试计数增加而非直接丢失；恢复后重试成功转 `done`。
4. **失败任务处理**：制造不可恢复错误（测试租户无效 target），验证经过最大重试进入 `dead`/失败态并保留错误摘要（不得包含密钥/敏感原图），人工重放路径有记录。
5. **重启恢复**：`docker compose restart hse-outbox-worker` 后确认进程正常、租约可续、积压收敛；记录容器日志（脱敏）与 SQL 截图/输出。

## 报告模板（`WP-D-Docker-Report.md`）
| 检查项 | 命令/证据文件 | 结果（PASS/PASS_WITH_GAPS/NOT_VERIFIED/EXTERNAL_BLOCKED） | 备注 |
| --- | --- | --- | --- |
| Docker Engine 可用 | docker info 输出 |  |  |
| Compose 缺密钥 fail-closed | phase1 日志 |  |  |
| API 镜像构建 | phase2 日志 + image ID |  |  |
| Worker 镜像/运行时导入 | phase2 日志 |  |  |
| API 启动 + /api/health | phase4 日志 |  |  |
| Worker 启动 | phase3 日志 + ps |  |  |
| API/Worker DB 配置一致 | phase5 哈希比较 |  |  |
| 容器重启恢复 | phase6 日志 |  |  |
| Worker 租约恢复 | worker-lease-retry.log 第 2 节 |  |  |
| Worker 任务重试 | worker-lease-retry.log 第 3 节 |  |  |
| Worker 失败任务处理 | worker-lease-retry.log 第 4 节 |  |  |
| 真实测试飞书出站 | 测试租户审计记录 |  |  |

> 无真实测试飞书租户时，第 5 节 1/3/4 中涉及真实出站的部分只能标 `EXTERNAL_BLOCKED`，不得用 Mock 结果填写 PASS。
