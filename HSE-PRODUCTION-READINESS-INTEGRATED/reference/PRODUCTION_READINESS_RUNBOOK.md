# 生产发布与回滚 Runbook（R04 生产冲刺）

> 适用版本：Level1 集成基线 `dd672bbc8a49e5e1535c67da76e07339793b8ee1` 之上的生产候选分支。
> 本文件仅定义发布前置、步骤、检查与回滚；**不授权**直接部署、迁移生产库或修改生产飞书/Cloudflare/Nginx。

## 1. 构建与 Node 版本

- 生产镜像与本地验证统一使用 **Node.js 24**（`Dockerfile`、`Dockerfile.backend`、`Dockerfile.frontend.vben`、`deploy/Dockerfile.*` 已对齐 `node:24-*`）。
- 本地无 Node24 时可用 `npx -y node@24 <script>` 执行，不修改项目依赖与锁文件。
- 后端最小构建检查：`node --check server/app.js`（Node24 执行）。
- 前端生产构建：`pnpm --dir 安全看板vben/apps/web-naive run build`（Node24 执行，产物 `安全看板vben/apps/web-naive/dist`）。
- 构建前后核对 `git status --short`，确认未修改 `pnpm-lock.yaml` / `package-lock.json`。

## 2. 生产环境必填变量

除现有 `.env.example` 外，生产发布至少要确认：

| 变量 | 要求 |
| --- | --- |
| `NODE_ENV` | `production`（关闭内存降级，DB 故障必须显式失败） |
| `DB_HOST/DB_PORT/DB_NAME/DB_USER/DB_PASSWORD` | 指向生产 PG；发布前备份并核对连接 |
| `JWT_SECRET` / `JWT_REFRESH_SECRET` | 独立随机值，≥32 字节，不得为模板值 |
| `DATA_ENCRYPTION_KEY` | 生产必须设置，用于敏感字段与身份证哈希 |
| `ALLOW_INTEGRATION_TESTS` | 生产必须未设置或非 `true` |
| `FEISHU_SYNC_ENABLED` | 仅在飞书单向同步验收后开启；不得授予飞书反向写 PG 权限 |
| `OUTBOX_IN_PROCESS_WORKER_ENABLED` | 默认关闭；独立 Worker 运行时才开启单实例开关 |
| `FEISHU_OUTBOX_TARGET_MAP` | 仅含受控展示表；测试表/生产表白名单互斥 |
| `TRUST_PROXY` | 反向代理层数（Nginx=1） |
| `PYTHON_PATH` | 智能 Excel 解析所需 Python 解释器绝对路径 |

## 3. 发布前检查（只读）

1. 确认候选分支 HEAD/Tree 与验收记录一致，工作树干净，未改 main / PR #7。
2. 备份生产数据库（`deploy/backup-db.sh`），记录表行数与关键聚合作为对账基线。
3. 检查待执行 SQL 仅新增、不删列；结构迁移先于应用启动，迁移脚本不可重复执行前先确认幂等性。
4. 确认生产库不存在未授权测试表；隔离测试库名必须匹配 `test_*`，不得指向 `safety_dashboard`。
5. 确认 Outbox 目标表白名单、飞书应用凭证与权限已按最小权限审批；未审批时保持 `FEISHU_SYNC_ENABLED=false`，业务仍写 PG。

## 4. 发布步骤

1. 部署新镜像/进程前记录旧版本镜像标签或 Git SHA。
2. 执行已审批的增量 SQL 迁移（如有），记录执行日志与耗时。
3. 启动后端，确认 `/api/health` 返回成功且日志无 DB 降级告警。
4. 若启用 Outbox Worker：先 dry-run/观测积压，再启动单实例 Worker；确认无重复 `processing`、无死信突增。
5. 构建并发布前端静态资源；清点小程序发版版本。**小程序旧 `/api/mobile/*` 页面尚未全部迁移到 `/api/mobile/v1/*` 前，不得关闭旧 Worker 或旧域名入口。**
6. 冒烟：PC 登录、关键列表/详情、人员保险导入冲突更新、三违创建身份校验、移动端 `/api/mobile/v1/me` 与附件上传。

## 5. 发布后数据核对

- 对比发布前后关键表行数：`employee`、`personnel_insurance`、`violation_records`、`hse_target_contracts`、`grid_areas`、`pg_sync_outbox`。
- 检查 `pg_sync_outbox`：`pending`/`retry_wait` 积压不持续增长，`dead` 有审计与可重放记录，`outbox_record_map` 无同一业务键重复映射。
- 抽查飞书展示副本仅作为只读/展示副本：PG 正式数据未因飞书回写而变化；飞书失败时 PG 事务仍成功。
- 若核对不一致：停止继续写入与 Worker，保留日志，进入回滚评估。

## 6. 回滚条件与步骤

回滚触发条件（任一）：
- `/api/health` 持续失败或 DB 连接失败导致核心业务不可写；
- 发布后 15 分钟内出现新增 P0 错误（越权、按姓名推断身份、重复保单、跨员工数据串入）；
- Outbox 死信/重复同步异常增长且无法在 10 分钟内定位；
- 数据对账发现行数或关键字段不一致。

步骤：
1. 停止新流量入口与 Worker，保留数据库与日志现场。
2. 代码/镜像回滚至发布前版本：`./deploy/rollback.sh --version=<previous>`（或手工切回旧镜像标签）。
3. 数据库仅回滚未提交事务；**已提交的增量迁移不自动 DROP**，按迁移脚本的逆向 SQL 经人工审批后执行。
4. 恢复旧版本后核对 `/api/health`、关键表行数与旧 Worker 状态（若本轮未迁移完成的旧接口仍为线上入口，必须恢复）。
5. 记录回滚原因、时间线、数据影响与后续修复项，不删除原始日志。

## 7. 当前发布阻断（必须清零才可进入生产审核）

- 小程序旧 `/api/mobile/*` 页面调用未完成迁移，Express `/api/mobile/v1/*` 仅覆盖 me/menus/activities/attachments。
- 历史 H5/飞书业务数据向 PG 的迁移与对账尚未完成端到端验证。
- 真实飞书/微信/COS/Cloudflare 联调未获授权，仅有 Mock/契约与隔离 PG 验证。