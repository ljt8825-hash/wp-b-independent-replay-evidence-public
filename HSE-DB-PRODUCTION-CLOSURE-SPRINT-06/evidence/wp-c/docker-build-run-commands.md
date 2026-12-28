# WP-C · Docker 预生产构建与运行 · 静态审查与可复现命令（缺容器运行时）

状态：`EXTERNAL_BLOCKED`（本机 Windows 无 docker/podman/nerdctl/buildah/docker-compose 可执行文件，无容器服务；见 `evidence/wp-c/docker-runtime-probe.json`。未安装任何容器组件，未修改主机配置，未触碰生产主机。）

## 1. 仓库内 Docker 资产清单（静态）

| 文件 | 用途 | 静态结论 |
|---|---|---|
| `deploy/Dockerfile.backend` | 后端镜像（node:24-slim，非 root 用户 `nodejs` uid 1001，`npm ci --production`，HEALTHCHECK curl /api/health，CMD `node app.js`） | **高风险**：`node:24-slim` 官方镜像默认不含 `curl`，`HEALTHCHECK CMD curl -f ...` 在镜像内会因找不到 curl 恒失败 → `hse-backend` 永远 `unhealthy` → compose 中 `hse-frontend`（`depends_on: hse-backend: condition: service_healthy`）不会启动。需改为 Node 内置 fetch 探活或 `apt-get install -y --no-install-recommends curl`（构建阶段），需容器运行时复验。 |
| `deploy/Dockerfile.frontend` | 前端静态构建 + Nginx | 静态存在；本轮未构建 |
| `deploy/docker-compose.production.yml` | hse-frontend / hse-backend / hse-db / backup(profile) | 无 Outbox Worker 服务定义；`hse-db` 默认口令回退 `${POSTGRES_PASSWORD:-hse_prod_password_2024}`（弱默认值，须移除）；hse-db 绑定 127.0.0.1:5432；hse-backend 绑定 127.0.0.1:3000；卷 `uploads_data` 挂 `/app/uploads`（本地附件存储，切 COS 后应改为只读/闲置） |
| `docker-compose.production.yml`（根） | nginx/frontend/app/postgres | 另一套编排，与 deploy 版并存，须在预生产确认唯一权威编排文件（避免双编排漂移） |
| `Dockerfile.backend`（根） | node:24-alpine 单阶段，`npm ci --only=production --no-optional 2>/dev/null \|\| npm install`，root 运行，CMD `node server/app.js` | 非可复现构建回退（失败后退回 npm install）、root 运行、无 HEALTHCHECK —— 不建议作为生产后端镜像 |
| `docker-compose.yml` / `docker-compose.vben.yml` / `Dockerfile.frontend.vben` | 开发/管理端编排 | 非本轮生产后端候选 |
| `server/scripts/run-outbox-worker.cjs` | 独立 Outbox Worker 进程入口 | fail-closed：需 `FEISHU_SYNC_ENABLED=true`、`FEISHU_SYNC_ALLOWED_TARGETS` 非空、`FEISHU_OUTBOX_TARGET_MAP`（或 resolver 模块）、`FEISHU_CLIENT_MODULE`；支持 `--once`/`--timeout-ms`，SIGTERM/SIGINT 走 `runtime.stop` 归还租约 |

## 2. 静态缺口（须在具备 Docker 后修复/验证）

1. **后端 HEALTHCHECK 依赖 curl 而镜像无 curl**（见上）——阻断 compose 健康启动；建议 HEALTHCHECK 改为：
   `CMD ["node","-e","fetch('http://127.0.0.1:3000/api/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"]`
   （或镜像构建阶段安装 curl）。
2. **compose 缺少 Outbox Worker 服务**：需增加 `hse-outbox-worker`（同 `deploy/Dockerfile.backend` 镜像，`command: ["node","scripts/run-outbox-worker.cjs"]`，env_file 指向 Worker 专用 env，`restart: unless-stopped`，不暴露端口，单副本 `deploy.replicas: 1` 以避免多副本争抢；租约/`FOR UPDATE SKIP LOCKED` 防重复消费仍需运行时验证）。
3. **弱默认口令**：`POSTGRES_PASSWORD:-hse_prod_password_2024` 必须在生产编排移除默认值（改为 `${POSTGRES_PASSWORD:?required}`）。
4. **两套生产编排并存**：需明确以 `deploy/docker-compose.production.yml` 为准或合并，避免漂移。
5. **镜像非 root / 只读根文件系统 / capabilities**：`deploy/Dockerfile.backend` 已非 root；compose 未配置 `read_only`/`cap_drop`/`security_opt: no-new-privileges`（可选加固项）。
6. **Worker 重复消费/租约**：静态看 Outbox 使用 `locked_at/locked_by` 租约 + reclaim_count（迁移 001 索引 `idx_pg_sync_outbox_lease`），Sprint-05 已在隔离库跑通 Outbox runtime 13/13（含租约过期接管/重放）；容器多副本并发情形待运行时验证。

## 3. 可复现命令（在具备 Docker Engine 24+ / Compose v2 的独立预生产主机执行）

```bash
# 0) 预检
docker version && docker compose version
git -C <repo> checkout 48c0efd0678a43c75be77a9e864e6e472f38a331   # 仅只读检出候选，不推送
# 1) 构建后端 / 前端镜像（分别为 Express API 与 Worker 复用同一后端镜像）
docker build -f deploy/Dockerfile.backend  -t hse-backend:sprint06  .
docker build -f deploy/Dockerfile.frontend -t hse-frontend:sprint06 .
docker images --format '{{.Repository}}:{{.Tag}} {{.Size}}' | grep sprint06
# 2) 启动隔离预生产栈（独立 .env.preprod，绝不指向生产库/生产飞书）
cd deploy
docker compose -f docker-compose.production.yml --env-file ../.env.preprod up -d hse-db hse-backend
docker compose -f docker-compose.production.yml --env-file ../.env.preprod ps
docker compose -f docker-compose.production.yml --env-file ../.env.preprod logs --tail=200 hse-backend
# 3) 健康检查 & PG 连接 & 迁移状态
curl -fsS http://127.0.0.1:3000/api/health
docker compose -f docker-compose.production.yml exec hse-backend node -e "require('./config/db').pool.query('select 1').then(r=>{console.log('pg ok',r.rows);process.exit(0)}).catch(e=>{console.error(e);process.exit(1)})"
docker compose -f docker-compose.production.yml exec hse-backend node db/migrations/run-migrations.cjs --status
# 4) Worker 单轮 + 常驻（独立 env：FEISHU_SYNC_ENABLED=true，目标白名单=测试租户表）
docker compose -f docker-compose.production.yml --env-file ../.env.preprod run --rm --no-deps hse-backend node scripts/run-outbox-worker.cjs --once --timeout-ms 15000
docker compose -f docker-compose.production.yml --env-file ../.env.preprod run -d --no-deps --name hse-worker-preprod hse-backend node scripts/run-outbox-worker.cjs
# 5) 停止/重启/异常退出恢复
docker compose -f docker-compose.production.yml restart hse-backend && sleep 5 && curl -fsS http://127.0.0.1:3000/api/health
docker kill --signal=SIGKILL $(docker compose -f docker-compose.production.yml ps -q hse-backend)   # 验证 restart: unless-stopped 拉起 + 连接池恢复
docker stats --no-stream
docker system df
# 6) 资源/启动耗时
docker inspect --format '{{.State.StartedAt}} {{.State.FinishedAt}} {{.RestartCount}}' $(docker compose -f docker-compose.production.yml ps -q hse-backend)
```

## 4. 运行时验收项（Blocker 条件）

- [ ] `docker build` 两镜像成功；记录镜像体积
- [ ] hse-backend 健康（修复 curl 后）；启动耗时、内存、磁盘占用记录
- [ ] 容器内 PG 连接成功、`--status` 迁移账本可读
- [ ] Worker 容器 `--once` 与常驻运行，Outbox 消费 1 条并置 done；kill 后租约过期被下一轮回收
- [ ] 容器 `restart: unless-stopped` 在异常退出后自动恢复；SIGTERM 优雅退出
- [ ] 容器内无明文密钥（`docker inspect` 环境变量来自 env_file；日志无密钥）
- [ ] 非 root 用户运行（`docker compose exec hse-backend id` → uid=1001）

本轮无容器运行时，上述运行项全部 `NOT_VERIFIED`；WP-C 状态 `EXTERNAL_BLOCKED`。