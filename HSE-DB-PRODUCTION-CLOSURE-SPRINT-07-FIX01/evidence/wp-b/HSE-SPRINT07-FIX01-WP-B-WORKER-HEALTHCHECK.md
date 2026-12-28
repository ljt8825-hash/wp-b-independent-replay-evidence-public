# WP-B（Sprint-07-FIX01）· Outbox Worker 健康检查修复与监控替代机制

**状态：`PASS_WITH_GAPS`（静态配置修复完成并通过专项检查；真实 Docker 镜像构建/容器运行/重启演练因无 Docker 运行环境为 `EXTERNAL_BLOCKED`）**

## 1. 问题与修复

- 问题：`hse-outbox-worker` 复用 `deploy/Dockerfile.backend` 构建的 `hse-backend:prod` 镜像，继承了 Dockerfile 中面向 API 3000 端口的 `HEALTHCHECK ... http://127.0.0.1:3000/api/health`。Worker 不监听 HTTP，若不放宽会被 Docker 持续探测 3000 端口并可能一直标为 `unhealthy`。
- 修复（`deploy/docker-compose.production.yml` 的 `hse-outbox-worker` 服务）：
  ```yaml
  healthcheck:
    disable: true
  ```
  Compose 明确禁用该服务从镜像继承的 HTTP HEALTHCHECK，Worker 不再被探测 3000 端口，也不会因缺少 HTTP 服务被误判 `unhealthy`。
- API 仍保留 HTTP `/api/health` 健康检查（`hse-backend.healthcheck` 与 Dockerfile 默认 HEALTHCHECK 均为 Node 内置 `fetch`），`hse-frontend` 仍依赖 `hse-backend: service_healthy` 与 `hse-db: service_healthy`。
- **不伪造健康**：Worker 没有人为返回固定成功的替代 healthcheck；Docker 不再给出 Worker 的 `healthy` 声明，避免虚假健康状态。

## 2. 监控替代机制（Worker 可观测性）

Worker 为单副本常驻进程（`replicas: 1`、`restart: unless-stopped`、`stop_grace_period: 60s`），其健康由「进程存活 + 容器重启状态 + 日志 + 数据库 Outbox 积压/租约」组合判断：

1. **进程退出 / 异常退出**
   - 主进程退出（包括未捕获异常、启动失败 `exitFn(1)`、优雅停机超时强制退出码 1）由 Docker `restart: unless-stopped` 自动重启；
   - 用 `docker inspect --format '{{.State.Status}} restarts={{.RestartCount}} exit={{.State.ExitCode}} oom={{.State.OOMKilled}} started={{.State.StartedAt}}' hse-outbox-worker` 或 `docker events --filter container=hse-outbox-worker --filter event=die --filter event=restart --filter event=start` 监控退出与重启次数；
   - 应用日志：`docker logs --timestamps hse-outbox-worker`，关键前缀 `[run-outbox-worker]`（启动/优雅停机/启动或运行失败/关闭异常）与 `[OutboxWorkerRuntime]`（循环意外终止/错误退避）。日志经 `json-file` 轮转（`max-size: 50m`, `max-file: 5`）。
2. **租约超时（Worker 崩溃/被强杀后未正常归还）**
   - 领取租约写入 `pg_sync_outbox.status='processing', locked_at, locked_by`；运行时心跳续租，`OUTBOX_LEASE_MS`（默认 300000ms）、`OUTBOX_HEARTBEAT_INTERVAL_MS` 可配置；进程收到 SIGTERM/SIGINT 时 `runtime.stop` 调用 `releaseUnprocessed` 归还租约（隔离库 Runtime 回归 13/13 覆盖租约接管/释放/重试）。
   - 监控 SQL（只读）：
     ```sql
     SELECT count(*) AS processing_expired
       FROM public.pg_sync_outbox
      WHERE status = 'processing'
        AND locked_at < now() - (COALESCE(NULLIF(current_setting('hse.outbox_lease_ms', true), '')::bigint, 300000) * interval '1 millisecond');
     ```
     超过租约时间仍为 `processing` 的行数持续 > 0 表示 Worker 未续租/未回收，需要人工或重启 Worker 触发回收。
3. **Outbox 积压 / 重试 / 死信**
   - 监控 SQL（只读）：
     ```sql
     SELECT status, count(*) AS rows,
            min(created_at) AS oldest_created_at,
            max(attempts) AS max_attempts,
            count(*) FILTER (WHERE status = 'dead') AS dead_rows
       FROM public.pg_sync_outbox
      WHERE status IN ('pending', 'processing', 'retry_wait', 'dead')
      GROUP BY status
      ORDER BY status;
     ```
     告警建议：`pending`/`retry_wait` 最早记录超过阈值（如 10 分钟）、`processing` 超租约数 > 0、`dead` > 0 触发告警并人工介入；`last_error` 字段保留已脱敏的失败原因。
4. **重启后的租约恢复**
   - Worker 异常停止后，重启的新进程只能领取未到租约或已过租约的 `pending` 记录并回收过期 `processing` 记录，不依赖进程内状态；幂等由 `aggregate_type/aggregate_id/sync_revision/event_type` 与 `external_record_map` 保证，不会因为重启重复写飞书。

## 3. 本轮验证边界

| 项目 | 结果 | 说明 |
| --- | --- | --- |
| API `/api/health` 健康检查保留（Dockerfile + compose） | PASS（静态） | 均使用 Node 内置 fetch，不依赖 curl |
| Worker 不再继承/执行 HTTP 3000 健康检查 | PASS（静态） | `healthcheck.disable: true`，无 `test`/端口探测 |
| Worker 不暴露 3000/任何端口、不执行 HTTP 命令 | PASS（静态） | `command` 仅 `node scripts/run-outbox-worker.cjs`，无 `ports` |
| Worker 正常运行时不会被误标 unhealthy | PASS（配置语义） | Docker Compose `healthcheck.disable` 使容器无健康探测；真实容器状态需 Docker 环境验证（`EXTERNAL_BLOCKED`） |
| Worker 退出/异常退出可监控 | PASS（配置+文档） | `restart: unless-stopped` + 进程退出码/重启次数/`docker events`/日志；真实 Docker 演练 `EXTERNAL_BLOCKED` |
| Worker 异常停止/重启租约恢复 | 隔离库 Runtime 测试覆盖（见 06 报告） | 真实容器启停/重启演练因无 Docker `EXTERNAL_BLOCKED` |
| Outbox 积压/租约超时监控 | PASS（只读 SQL+文档） | 不连接生产；仅在文档中提供只读查询 |
| 真实镜像构建与容器运行 | `EXTERNAL_BLOCKED` | 宿主无 Docker Engine/Compose，不得以静态检查冒充运行通过 |