# DEPLOYMENT-RUNBOOK.md

> 仅生产部署准备与命令清单；**不授权部署，未在生产执行任何命令**。生产部署必须由用户另行明确授权，由运维/DBA 在审批窗口执行。腾讯云正式服务器不是测试服务器，禁止在正式服务器运行测试迁移、测试脚本或 Mock 流程。

## 1. 候选版本与兼容性

| 项目 | 候选要求/事实 | 本机验证 | 生产现状 |
| --- | --- | --- | --- |
| 候选坐标 | HEAD `f2d731e589a3f1e1308cb77c33c1532d370d4756`；Tree `a8e08ef13abae82dd69e551b54756551cf8e41ed`；Parent `33374a5dd0c768e60d17ece48b5f53a35556099a` | `worktrees/candidate` clean | 待发布 |
| Node.js | 候选 Dockerfile 使用 `node:24-*`；`ecosystem.config.js` 注释要求 `>=22.0.0` | 本机 `v22.23.2` 下 CLI/Jest/真实 Express+PG e2e 通过 | **NOT_VERIFIED**（未访问生产） |
| API 启动 | `server/package.json` `node app.js`；PM2 `ecosystem.config.js` 生产 2 实例 cluster（具体以运维实际为准） | 本机 `NODE_ENV=development` 启动 3103 完成 e2e 后关闭 | 未执行 |
| 健康检查 | `GET /api/health`，200 且 `data.database.status=connected`、`data.status=ok` 才可放量；503/degraded 阻断 | 本机健康探测通过 | 未执行 |
| PostgreSQL | 本机隔离 PG 17.10，迁移 001–010 的已应用集合 7 条通过 | 真实本机 PG 通过 | 版本/扩展/连接数 NOT_VERIFIED |
| 连接池预算 | `server/config/db.js` max=30；API 2 实例 + 单 Worker 最大约 90 连接（按实际代码参数复核） | — | 需与生产 `max_connections` 及预留连接核算 |

## 2. 首批上线范围建议（最小可上线）

- **必须启用**：Express API、PostgreSQL 正式存储、同事务 Outbox、员工身份绑定与后端权限、历史迁移状态保护（如启用历史迁移）、受控 PC 培训作废入口（CLI，若首批包含该业务操作）、健康检查与监控。
- **按范围决定**：真实飞书实时同步（未验证则 `FEISHU_SYNC_ENABLED=false` 安全关闭，Outbox 留待后续受控处理；需业务确认积压处置）、COS 附件（未验证不使用，首批不开放附件功能）、微信正式 AppID/真机（未验证不正式发布小程序）、历史数据全量迁移（先干跑再分批）。
- **必须安全关闭**：`OUTBOX_IN_PROCESS_WORKER_ENABLED` 默认关闭；`ALLOW_INTEGRATION_TESTS` 不设为 true；生产禁止 Mock 存储司机 `ATTACHMENT_STORAGE_DRIVER=mock` 对外提供服务。
- 不得以未验证功能假装可用；关闭方案和恢复启用条件由业务/运维确认。

## 3. 部署前准备（审批后）

1. 完成 WP-C 只读盘点并关闭环境阻断（Node 版本兼容、实际部署目录、Nginx/HTTPS、环境变量名称齐全且密钥来自密钥管理、PG 版本/连接预算、现网 schema 版本）。
2. 完成生产备份与隔离恢复演练（`BACKUP-RESTORE-ROLLBACK.md`）；保留基线快照。
3. 确认迁移执行方式（见 `DATABASE-MIGRATION-RUNBOOK.md` 的 DBA 决策约束），完成迁移预演。
4. 准备发布包/镜像：由候选提交构建，记录构建产物 artifact SHA256；禁止直接在服务器用未审批工作区代码。
5. 配置生产环境变量名称/来源清单（仅名称与来源，不落明文），生产必须项：`NODE_ENV=production`、`PORT`、`DB_HOST/DB_PORT/DB_NAME/DB_USER/DB_PASSWORD`（密钥注入）、`JWT_SECRET`、`JWT_REFRESH_SECRET`、`DATA_ENCRYPTION_KEY`、`CORS_ORIGINS`、`TRUST_PROXY=1`；可选开关按首批范围设置。模板说明见 `reference/deploy-env.production.example.redacted.md`（仅字段说明）。
6. 确认上线窗口、业务冻结、回滚授权人、沟通渠道与监控值守。

## 4. 建议部署步骤（仅在用户授权后执行）

1. **公告与冻结**：公告维护窗口；冻结旧入口业务写入；记录冻结开始 UTC/本地时间；记录关键表基线（行数、状态分布、Outbox、迁移账本）。
2. **备份**：按 `BACKUP-RESTORE-ROLLBACK.md` 完成生产全量备份 + SHA256 + TOC 校验 + 隔离恢复验证。
3. **数据库迁移**：按 `DATABASE-MIGRATION-RUNBOOK.md` 由 DBA 执行（结构迁移 + 如启用的历史迁移 + 对账）；任何失败按回滚决策树停止。
4. **部署应用**：
   - 将构建产物/镜像发布到新版本目录或新镜像标签（保留旧版本可回切）。
   - 更新环境配置（密钥管理注入，不输出值）。
   - 先启动 API（PM2 2 实例），检查 `/api/health`；再按首批范围决定是否启动单实例 Worker（`node server/scripts/run-outbox-worker.cjs --once` 观测后再常驻；`FEISHU_SYNC_ENABLED=true` 且真实飞书验证通过才允许）。
   - 若首批不使用 COS，确认附件功能关闭且 `ATTACHMENT_STORAGE_DRIVER` 未指向 mock 对外提供服务。
5. **冒烟测试**：执行第 5 节清单；检查 PM2/systemd/Nginx/磁盘/连接数/Outbox 状态。
6. **开放流量**：先小流量/内部验证再全量；观察 5xx、401/403、Outbox dead/积压、PG 连接数、磁盘。
7. **记录**：发布人员、时间线、候选 commit/tree、迁移文件 SHA256、备份 SHA256、冒烟结果、异常与处置、最终批准。

## 5. 冒烟测试清单（生产，只读/最小业务写入需审批）

| # | 检查 | 通过标准 |
| --- | --- | --- |
| 1 | Nginx/HTTPS 入口 | 正式域名证书有效；HTTP 跳转 HTTPS；无敏感头泄露 |
| 2 | `GET /api/health` | HTTP 200；`data.status=ok`；`database.status=connected` |
| 3 | 认证/登录 | 管理员可登录；错误密码失败；未登录访问受保护接口 401 |
| 4 | 员工身份绑定 | 未绑定员工账号访问业务接口被拒（403 `EMPLOYEE_NOT_BOUND`）；绑定有效账号可正常访问 |
| 5 | 角色权限 | 无权角色访问作废/管理接口 403；无越权响应字段 |
| 6 | 核心只读查询 | 关键列表/详情返回 200 且数据条数与基线合理一致 |
| 7 | 培训作废入口（若首批启用） | 仅按批准测试账号/测试记录执行；拒绝缺 env、非 loopback/local 误配、production 缺确认/未登记 host；成功后 PG `record_status=voided`、`sync_revision+1`、Outbox `void` 同事务；日志无密码/token |
| 8 | Outbox/Worker（若启用） | `--once` 退出码 0；无新增重复事件；dead=0；失败可重试且不影响 PG 业务保存 |
| 9 | 附件（若首批启用） | 未授权访问 401/403；只使用真实 COS 测试/受控对象验证（未验证则本项不启用，标 NOT_VERIFIED） |
| 10 | 监控与日志 | 错误日志脱敏、无密钥/身份证号；磁盘余量、连接数、进程重启计数正常 |
| 11 | 数据一致性对账 | 行数/作废分布/迁移账本/Outbox 与迁移后基线一致；无重复/复活 |

## 6. 回滚步骤（摘要）

详见 `BACKUP-RESTORE-ROLLBACK.md` 第 5 节。触发任一 P0/健康失败/数据不一致：摘流量 → 必要时停 Worker → 保留现场 → 判断仅应用回切或需数据库恢复 → 应用回切需确认旧版本兼容当前 schema → 数据库恢复必须经 DBA+业务+用户批准并按演练步骤执行 → 冒烟与对账后恢复流量 → 记录 RTO/RPO。

## 7. 当前状态

- 部署：**NOT_EXECUTED / EXTERNAL_APPROVAL_REQUIRED**
- 生产只读盘点：**NOT_EXECUTED / NOT_VERIFIED**
- 生产备份恢复演练：**NOT_VERIFIED**
- 生产准入：**NOT_READY**（详见 `PRODUCTION-READINESS-MATRIX.md`）