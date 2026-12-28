# WP-B（Sprint-07-FIX01）· Outbox Worker 健康检查修复与监控替代

**工作线状态：`PASS_WITH_GAPS`（静态配置/文档校验通过；真实 Docker 镜像构建、容器运行、重启与租约接管演练因无 Docker 运行环境为 `EXTERNAL_BLOCKED`）**

## 1. 基线问题

- 基线 `a4504c6` 中 `hse-outbox-worker` 与 API 共用 `deploy/Dockerfile.backend` 镜像 `hse-backend:prod`。
- `Dockerfile.backend` 中保留面向 API 3000 端口的：
  ```dockerfile
  HEALTHCHECK --interval=15s --timeout=5s --retries=3 --start-period=20s \
    CMD ["node","-e","fetch('http://127.0.0.1:3000/api/health')..."]
  ```
- Worker 仅运行 `node scripts/run-outbox-worker.cjs`，不提供 HTTP 服务。复用镜像时会继承该 HEALTHCHECK，Docker 会周期性探测容器 3000 端口并可能将 Worker 标为 `unhealthy`（无意义探测/错误健康状态）。

## 2. 修复内容（修复前后对照见 `evidence/wp-b/before-after.diff` / `.stat.txt`）

### 2.1 Worker 禁用继承的 HTTP HEALTHCHECK

`deploy/docker-compose.production.yml` 的 `hse-outbox-worker` 服务新增：

```yaml
healthcheck:
  disable: true
```

- 这是 Compose 规范中显式关闭服务健康检查的方式：Docker 不再对 Worker 执行从镜像继承的 HTTP 探测，Worker 不会因为不监听 3000 端口而被标记 `unhealthy`，也不会向 3000 端口发起探测。
- **不伪造健康**：没有添加 `test: ["CMD", "true"]` / 固定成功脚本等假健康检查；Docker 只是不再声称 Worker 的 `healthy` 状态，避免虚假通过。

### 2.2 API 健康检查保持不变

- `deploy/Dockerfile.backend` 的默认 HEALTHCHECK 仍为 Node 内置 `fetch('http://127.0.0.1:3000/api/health')`（不依赖 curl）；
- `deploy/docker-compose.production.yml` 的 `hse-backend.healthcheck` 仍启用同一 HTTP `/api/health` 探活（interval 15s / timeout 5s / retries 3 / start_period 20s），`hse-frontend` 仍依赖 `hse-backend: service_healthy` 与 `hse-db: service_healthy`；
- `hse-db` 仍通过 `pg_isready` 健康检查，Worker/API 依赖 `hse-db: service_healthy` 启动。

### 2.3 监控替代机制（文档 + 只读 SQL）

新增 `docs/HSE-SPRINT07-FIX01-WP-B-WORKER-HEALTHCHECK.md`（同时随证据包 `evidence/wp-b/` 提供副本），明确：

1. **进程退出 / 异常退出**：Worker 主进程以退出码 1 退出（启动/运行失败、优雅停机超时强退、未捕获异常）时由 `restart: unless-stopped` 重启；通过 `docker inspect` 的 `State.Status / ExitCode / RestartCount / OOMKilled / StartedAt`、`docker events --filter container=hse-outbox-worker --filter event=die|restart|start` 及应用日志 `[run-outbox-worker]` / `[OutboxWorkerRuntime]` 监控；
2. **租约超时**：`pg_sync_outbox` 的 `status='processing'` 且 `locked_at` 超过 `OUTBOX_LEASE_MS`（默认 300000ms，可配置心跳续租）即为过期租约；文档给出只读计数 SQL；SIGTERM/SIGINT 时 `runtime.stop` 调用 `releaseUnprocessed` 归还租约；
3. **Outbox 积压/重试/死信**：文档给出按 `pending/processing/retry_wait/dead` 分组计数、最早创建时间、最大 attempts 的只读 SQL 及告警阈值建议（dead>0、过期 processing>0、pending/retry_wait 超时）；失败原因在 `last_error`；
4. **Worker 异常停止后的重启与租约恢复**：租约/幂等/回收由 PG Outbox 表持久化状态保证，不依赖进程内状态；重启后新进程可回收过期 processing、继续消费 pending/retry_wait，不重复写飞书。隔离库 Outbox Runtime 回归 13/13 覆盖租约接管/释放/幂等/死信。

## 3. 验证结果

脚本：`evidence/scripts/wp-b-docker-check.cjs`（静态 YAML 解析 + 规则校验 + 纯函数校验；在最终候选 clean-checkout 上执行）。
证据：`evidence/wp-b/docker-worker-healthcheck-check.json`、`.log`；Sprint-07 基线静态结果副本 `sprint07-before-reference-docker-config-check.json`。

| 检查 | 结果 | 说明 |
| --- | --- | --- |
| Dockerfile API HEALTHCHECK 保留且不依赖 curl、使用 node fetch `/api/health` | PASS | 静态 |
| API compose healthcheck 仍为 HTTP `/api/health` 且启用（未 disable） | PASS | 静态 |
| Worker `healthcheck.disable: true` 显式禁用继承检查 | PASS | Compose 解析结果 `{"disable":true}` |
| Worker 无 `healthcheck.test`/port/start_period/retries 等探测执行项 | PASS | 静态 |
| Worker `command` 仅 `["node","scripts/run-outbox-worker.cjs"]`，不含 3000、`/api/health`、curl/wget、HTTP 服务器 | PASS | 静态 |
| Worker 无 ports 暴露 | PASS | 静态 |
| Worker 未用固定成功 healthcheck 伪造 healthy | PASS | 仅 `disable: true` |
| Worker 与 API 同构建/同镜像/同 environment/同 env_file，DB_HOST=hse-db、DB_PORT=5432 | PASS | 静态（同时满足 WP-D 的 API/Worker 环境配置一致性检查） |
| Worker restart=unless-stopped、stop_grace_period、read_only、cap_drop ALL、no-new-privileges、资源限制、日志轮转 | PASS | 静态 |
| 监控替代文档覆盖进程/异常退出、RestartCount/docker events、租约超时、Outbox 积压/死信、不伪造健康 | PASS | 文档检查 |
| 根 `docker-compose.production.yml` 仍为 DEPRECATED 指引桩 | PASS | 唯一权威入口不变 |
| **Docker 静态检查合计** | **38/38 PASS**（含 WP-C 密钥检查 18 项，见 03 报告） | 静态与纯函数，不等于容器运行通过 |
| **真实镜像构建 / 容器启动 / 容器健康状态 / Worker 容器重启与租约接管** | **`EXTERNAL_BLOCKED`** | 宿主无 Docker Engine/Compose；未执行，不得以静态检查冒充真实运行通过 |

配套验证：最终候选全量 Jest 通过（含 Worker/Runtime 单元套件）；PG 隔离库 Outbox Runtime 13/13、Outbox 链路 3/3、附件 GC 6/6 通过（详见 04 报告）。

## 4. 结论

- Worker 不再继承 API 3000 端口 HTTP HEALTHCHECK，不会因缺少 HTTP 服务被错误标记 `unhealthy`；API `/api/health` 检查保持正常；监控替代机制与只读监控 SQL 已落文档。
- 真实 Docker 构建/运行/重启/健康状态与容器租约接管演练仍是外部阻断项，待具备 Docker Engine + Compose v2 的环境执行后方可关闭。