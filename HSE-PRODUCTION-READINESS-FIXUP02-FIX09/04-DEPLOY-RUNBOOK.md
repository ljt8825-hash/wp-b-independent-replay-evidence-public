# 04 生产部署手册（WP-E，仅准备，不执行生产部署）

> 本手册不是生产配置已验证的证明，也不授权在生产服务器执行任何命令。腾讯云正式服务器不是测试服务器；禁止在正式服务器直接运行测试迁移或测试脚本。生产配置、正式迁移、切流和发布必须取得用户另行明确授权。

## 1. 版本与兼容性核对

| 项目 | 候选仓库要求/事实 | 本机验证 | 腾讯云现网 |
| --- | --- | --- | --- |
| Node.js | `Dockerfile` / `deploy/Dockerfile.backend` / `Dockerfile.frontend.vben` 为 `node:24-*`；`ecosystem.config.js` 注释要求 `>=22.0.0` | **v22.23.2** 下 `node --check`、Jest、真实 Express/PG 测试通过 | **NOT_VERIFIED**：未连接生产服务器，未核对 `node -v` / 容器镜像标签 |
| 启动命令 | `server/package.json`：`node app.js`；PM2：`ecosystem.config.js`，生产 `instances=2` cluster | 本机 `NODE_ENV=development` 真实启动 3102 完成测试并关闭 | 未执行 |
| 健康检查 | `GET /api/health`（DB 断开时返回 503/degraded） | 真实探测成功 | 未执行 |
| PostgreSQL | 支持 PG 17（本机 17.10 实跑迁移 001–010） | `127.0.0.1:5433/hse_fixup02_test` 实跑通过 | 正式版本、扩展与连接数 **NOT_VERIFIED** |
| 数据库连接池 | `server/config/db.js`：`max=30`，`idleTimeoutMillis=30000`，`connectionTimeoutMillis=5000` | 实际连接并执行事务成功 | 需按生产 `max_connections` 与实例数（2 个 API + 1 个 Worker）核算总连接预算 |
| 构建 | 后端 `node --check server/app.js`；前端 `pnpm --dir 安全看板vben/apps/web-naive run build`（需 Node24 环境） | 后端语法检查通过；本轮未构建前端（未改前端） | 未执行 |

**兼容性结论**：生产如使用 Node 24 容器镜像与候选 Dockerfile 一致，则与仓库声明一致；如现网为 Node 22 或裸机 PM2，需要在上线审批前实测 `node -v`、原生依赖、构建与单轮冒烟，**当前状态 NOT_VERIFIED / EXTERNAL_APPROVAL_REQUIRED**。

## 2. 进程与启动/关闭

- API：`node server/app.js`（PM2：`pm2 start ecosystem.config.js --env production`，`PM2 cluster=2`）；工作目录为项目根目录，`NODE_ENV=production`。
- 禁止 API 多实例启用进程内 Worker；独立 Worker 使用 `node server/scripts/run-outbox-worker.cjs`，只允许 **单实例**，先 `--once` 观测再常驻。`FEISHU_SYNC_ENABLED` 非 `true` 时 Worker fail-closed 拒绝启动。
- 健康检查：`GET /api/health`；API 返回 200 且 `data.database.status=connected`、`data.status=ok` 才视为健康；503/degraded 禁止放量。
- 关闭：先停入口流量/Nginx upstream 摘除 → `pm2 stop hse-backend`（或 `SIGTERM`）→ 确认连接池释放与日志落盘 → 再按需停 Worker；不要直接杀库。
- 进程管理异常监控：`pm2 list`、`pm2 logs`、进程重启计数（`max_restarts=10`，`min_uptime=10s`，`max_memory_restart=512M`）。

## 3. 生产环境变量清单（缺失即视为阻断）

依据 `deploy/.env.production.example` 与 `deploy/PRODUCTION_READINESS_RUNBOOK.md`：

| 分组 | 变量 | 要求 |
| --- | --- | --- |
| 运行 | `NODE_ENV`、`PORT`、`CORS_ORIGINS`、`TRUST_PROXY` | `production`；`TRUST_PROXY=1`（Nginx 一层）；CORS 只允许正式域名；关闭内存降级 |
| 数据库 | `POSTGRES_PASSWORD`（compose）或 `DB_HOST/DB_PORT/DB_NAME/DB_USER/DB_PASSWORD` | 正式 PG 专用最小权限账号；密码仅由密钥管理注入；禁止复用模板值 |
| 认证 | `JWT_SECRET`、`JWT_REFRESH_SECRET` | 各自独立随机值 ≥32 字节；不得为示例占位；轮换需评估会话失效 |
| 加密 | `DATA_ENCRYPTION_KEY` | 生产必填，用于敏感字段与身份证哈希 |
| 飞书 | `FEISHU_SYNC_ENABLED`、`FEISHU_SYNC_ALLOWED_TARGETS`、`FEISHU_OUTBOX_TARGET_MAP`、`FEISHU_APP_ID`、`FEISHU_APP_SECRET`、`FEISHU_BITABLE_APP_TOKEN` | 仅在真实飞书测试租户验收和审批后开启；白名单只含受控展示表；禁止飞书反向写 PG 权限 |
| Worker | `OUTBOX_IN_PROCESS_WORKER_ENABLED` | 默认关闭；只有单实例部署时才可作为受控选项 |
| 附件 | `ATTACHMENT_STORAGE_DRIVER`、`COS_SECRET_ID`、`COS_SECRET_KEY`、`COS_BUCKET`、`COS_REGION` | 生产禁止 mock；未获 COS 独立测试与审批时保持附件旁路，不得假称 COS 已通过 |
| 微信 | `WX_MINIPROGRAM_APPID`、`WX_MINIPROGRAM_SECRET`、`WX_MINIPROGRAM_APPSECRET` | 使用正式 AppID 仅在发布经批准后由密钥管理注入；缺失时登录/绑定 fail-closed 503 |
| 安全开关 | `ALLOW_INTEGRATION_TESTS` | 生产必须未设置或非 `true` |
| 其他 | `PYTHON_PATH`、日志级别/目录 | 按现网实际路径配置并核对可执行 |

完整模板见 `reference/deploy-env.production.example.redacted.md`（仅字段说明，不含任何真实密钥）。生产环境变量最终值必须在生产审批时由运维逐项勾稽，**本轮未读取、未验证生产现网配置**。

## 4. 数据库迁移顺序（仅审批后执行）

1. 先做发布前备份与校验（见 05 文档），记录关键表行数与聚合基线。
2. 核对候选提交、迁移文件 SHA256、待执行迁移清单；确认只做审批过的增量变更。
3. 先结构迁移（按 `server/db/migrations` 编号顺序，记录每一迁移开始/结束时间与 exit code），再历史数据迁移脚本（`--dry-run` 只读报告 → 小批合成/灰度校验 → `--formal` 正式批次）。
4. 历史迁移只允许对已存在记录做单向 `active -> voided`，禁止复活 `voided`、禁止覆盖业务字段；未知状态 fail-closed 进入失败隔离，人工复核后单独处理，不得跳过对账。
5. 迁移后核对：批次 `reconciled=true`、`failed_count` 逐条有处置、`pg_sync_outbox` 状态变更事件无重复、`sys_operation_log` 生命周期审计无重复。
6. 结构迁移一旦提交不自动 DROP；回退应用版本不回退已提交增量，除非按审批的逆向 SQL 处理。

## 5. 业务冻结、切换与一致性检查

- 上线窗口经批准后：公告业务冻结 → 记录冻结开始时间 → 停止旧入口业务写入（旧 Worker 是否可停须以小程序旧接口切换核验通过为前提，未批准不得停）→ 记录各关键表行数/最大 ID/聚合快照 → 执行备份 → 执行迁移 → 启动 API/Worker → 冒烟 → 开放流量。
- 冻结期间旧系统如仍产生合法数据，必须增量对账或重新迁移；不得在未确认冻结生效时切换。
- 数据一致性对账至少覆盖：正式表行数、作废数、重复 `client_request_id`、Outbox 与业务状态对应、迁移账本 mapped/orphan/failed 总数与源输入一致。

## 6. 日志脱敏与审计保留

- 应用日志、PM2 日志、迁移日志不得落盘数据库口令、JWT/刷新令牌、微信 AppSecret、COS 密钥、完整身份证号；错误信息不得回显连接串或凭据。
- `sys_operation_log`、`pg_sync_outbox`、`legacy_migration_*` 与操作日志保留周期由合规确认；迁移/上线日志至少保留至独立验收和观察期结束；回滚/故障日志不得删除。
- 生产上传证据前必须做密钥与个人信息扫描，原始数据库备份不得上传公开证据仓库。

## 7. 监控与告警（准备项）

| 类别 | 指标/查询 | 建议告警 |
| --- | --- | --- |
| API 可用性 | `/api/health` 200/503；5xx 率；登录 401/423/5xx | 连续 3 次 health 失败；5xx 比例异常升高 |
| 权限异常 | 403 次数按路由/账号突变；`WECHAT_BINDING_REQUIRED`/`EMPLOYEE_NOT_BOUND` 突增 | 超基线阈值人工核查 |
| Outbox 积压 | `pg_sync_outbox` 按 `status` 分组：`pending`/`retry_wait`/`processing`/`dead` | 积压持续增长；`processing` 超租约；`dead` 非零立即告警 |
| Worker | 最近成功 `processed_at`、连续失败次数、死信率 | 超过一个轮询周期无成功记录；失败率升高 |
| 数据库 | 连接池等待/连接数、慢查询、磁盘占用 | 连接数接近预算；磁盘剩余低于阈值 |
| 主机 | CPU、内存、磁盘剩余、进程重启次数 | 磁盘快速下降/重启计数增加 |
| 业务审计 | 关键业务写入量、培训活动作废数、迁移失败数 | 非预期归零或异常激增 |

监控环境变量中的敏感值只能从密钥管理读取；监控系统不得存储真实生产数据明细。