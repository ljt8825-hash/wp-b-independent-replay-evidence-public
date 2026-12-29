# WP-D：Docker API 与 Worker 真实运行验证报告

## 1. 环境只读检查

- 本机 Windows `DESKTOP-FOO62V3`：`docker` / `podman` / `nerdctl` 均为 NOT_FOUND，WSL 无发行版；`DB_HOST / DB_PASSWORD / PGPASSWORD / PROD_PG_URL / COS_* / TENCENT_* / WECHAT_*` 环境变量均不存在；证据 `evidence/local-runtime-check.log`。
- 腾讯云只读检查 `VM-0-17-ubuntu`：docker/podman/nerdctl/psql/postgres/pg_dump/pg_restore 全部 NOT_FOUND；`service_docker=inactive`、`service_containerd=inactive`；`h5-mobile`、`hse-readonly-api` active；`prod_readonly_env_present=0`；证据 `evidence/tencent-readonly-check.log`。
- 结论：无 Docker Engine 或 Compose 环境，无法执行真实容器启动、重启、健康检查、Outbox 重试/死信和日志观测。真实容器验证：**`EXTERNAL_BLOCKED`**。

## 2. 静态检查（不计为真实容器 PASS）

依据候选代码 `deploy/docker-compose.production.yml`、`deploy/Dockerfile.backend`、`server/utils/productionEnvGuard.js`，`reference/tools-fix06/docker-static-check.ps1` 输出 `evidence/wp-d/docker-static-check.json`：

- API 服务 `hse-backend` 与 Worker 服务 `hse-outbox-worker` 均存在，共享同一镜像 `hse-backend:prod`；根目录旧 compose 为 DEPRECATED 存根。
- Worker 独立命令 `node scripts/run-outbox-worker.cjs`，单副本 `replicas: 1`，只读根文件系统；Worker 不监听 HTTP，禁用 API HTTP healthcheck，避免伪造 healthy，健康应通过进程状态、重启次数、日志与 Outbox 积压 SQL 观测。
- API 仅绑定 `127.0.0.1:3000:3000`，healthcheck 使用 Node 内置 fetch 访问 `/api/health`；Dockerfile 基础镜像 `node:24-slim`，非 root 用户 `nodejs`，默认命令 `node app.js`，带 HTTP healthcheck。
- API 与 Worker 均 `depends_on hse-db: condition: service_healthy`；API/Worker 通过 `env_file: ../.env.production` 与同一 `x-backend-env` 共享 DB_HOST/DB_PORT/DB_NAME/DB_USER/DB_PASSWORD，DB_PASSWORD 与 POSTGRES_PASSWORD 统一来源。
- 生产 compose 通过 `${POSTGRES_PASSWORD:?...}` fail-closed；`productionEnvGuard.js` 要求 `JWT_SECRET`、`JWT_REFRESH_SECRET`、`DB_PASSWORD` 非缺失、非空、非 `__REQUIRED_` 占位符，且 POSTGRES_PASSWORD 与 DB_PASSWORD 不一致时拒绝启动。
- 针对性单测（静态/进程内，无 Docker）：`evidence/wp-d/static-related-jest.log`，3 suites / 35 tests 通过，覆盖 production-env-guard、outbox-worker、旧飞书直写 guard（代码级默认禁用）；退出码 0。
- 默认密码/开发密钥：`productionEnvGuard.js` 拦截缺失/空值/占位符/密码不一致；`validateEnv.js` 对弱默认值发出警告/校验。是否真实阻止容器启动需在 Docker 测试机执行负向用例确认。

## 3. 仍需在外部 Docker 测试机执行

1. 用参考 `.env.production` 与真实/测试 PG 启动 compose，分别确认 API 与 Worker 独立容器运行及健康状态。
2. 停止/重启/杀死 Worker 与数据库，观察退出码、重启次数、租约归还、Outbox 重试/死信数量。
3. 缺失 `POSTGRES_PASSWORD`、`JWT_SECRET`、`JWT_REFRESH_SECRET`，使用 `__REQUIRED_`、弱默认密码、DB/POSTGRES 密码不一致等负向用例，确认 fail-closed。
4. 检查容器日志、API `/api/health`、DB 连接池、pg_sync_outbox 积压/租约；验证 API/Worker 不重复消费或重复写入。
5. 详细脚本与步骤沿用 `reference/WP-D-DOCKER-VALIDATION.sh`、`WP-D-DOCKER-VALIDATION.README.md`，在具备 Docker 的测试环境执行并保存原始日志与退出码。

## 4. 状态

- 静态配置/代码检查：完成（PASS 仅限静态范围）
- 真实 API/Worker 容器验证：`EXTERNAL_BLOCKED`
- Worker 重启/恢复、Outbox 失败重试与死信实容器验证：`EXTERNAL_BLOCKED`
- 环境变量缺失/占位符/弱默认密码实容器 fail-closed 验证：`EXTERNAL_BLOCKED`（代码静态校验 PASS）
