# Sprint-07 WP-D：飞书单向同步与旧写入口收口方案

状态：`EXTERNAL_BLOCKED`（无飞书测试租户应用凭据；未修改生产飞书权限、未触碰生产 Cloudflare Worker、未修改线上 H5、未对生产飞书写入任何数据）

> 依据：`server/scripts/audit-feishu-write-paths.cjs` 实时审计（Sprint-07 复核结果见 `evidence/wp-d/audit-feishu-write-paths.json`）、`server/config/legacyToV1MigrationMatrix.json`（24 条旧→v1 迁移矩阵）、Sprint-06 复核结论、`server/__tests__/wps-reverse-write-hard-ban.unit.test.js`（反向写硬封禁矩阵单测）。

## 1. 唯一正式写入路径复核

- 正式写入路径（唯一允许）：**业务 PG 事务内同事务写 `pg_sync_outbox` → 独立 Outbox Worker（`server/scripts/run-outbox-worker.cjs` + `outboxWorkerRuntime`）→ `server/services/feishuSyncClient.js` → `server/services/feishuBitableClient.js` → 飞书多维表格（Bitable）**。
- 审计结论（Sprint-07 复核，共 33 条 finding，未分类运行时 0）：
  - `allowed_production_outbox_writer`: 1 —— `server/services/feishuBitableClient.js`（唯一允许的生产写入客户端；仅被 `feishuSyncClient.js` 引用）
  - `legacy_runtime_direct_writer`: 1 —— `grid-mobile-cloudflare/worker/storage/feishuAdapter.js`（仍具备直写能力，但有写入守卫）
  - `legacy_worker_other`: 3 —— 旧 CF Worker 探针/辅助脚本（`_feishu_probe/functions/fsprobe.js`、`worker/_probe-accts.mjs`、`worker/_probe-ledger.mjs`，仅字段/记录读取探针，随旧 Worker 下线处理）
  - `development_tool_only`: 13；`test_only`: 15 —— 不部署、不参与生产运行
  - `legacy_write_guard_present`: true；`legacy_write_default_state`: `DISABLED_FAIL_CLOSED_UNLESS_ENV_EXPLICIT_TRUE`（仅当 `LEGACY_FEISHU_WRITE_ENABLED === 'true'` 时才写）
  - `production_ready`: false；cutover blockers 2 条（旧 CF Worker 未下线/隔离；真实飞书测试租户未授权，限流/超时/权限失效联调未执行）
- 反向写入核查：`wps-reverse-write-hard-ban.unit.test.js` 对 `REVERSE_WRITE_ENABLED × WPS_GRID_DATA_SOURCE` 20 组合矩阵、wpsClient / gridDataSource / gridInspectionRepository / wpsDbsheetAdapter / gridInspectionService / siteMgmtService / wpsGridSyncService 全写入口做 0 出站拒绝测试，并静态断言源码不再读取 `process.env.REVERSE_WRITE_ENABLED`；**不存在飞书/WPS 数据反向写入 PG 的运行路径**（飞书为只读展示副本）。

## 2. 飞书全部写入调用位置清单

| 位置 | 分类 | 写入能力 | 生产切换处置 |
| --- | --- | --- | --- |
| `server/services/feishuBitableClient.js` | 正式写入入口（唯一允许） | `records/batch_create` 等 Bitable OpenAPI，经 feishuSyncClient/Outbox Worker 调用 | 保留，唯一生产写入者 |
| `server/services/feishuSyncClient.js` | 正式写入入口（调用方） | 封装 feishuBitableClient、token 刷新、错误分类 | 保留 |
| `server/scripts/run-outbox-worker.cjs` + `server/workers/outboxWorkerRuntime.js` + `server/services/outboxWorker.js` | 正式写入入口（Worker 进程） | 领取 Outbox 租约并调用 feishuSyncClient | 保留；生产由 `hse-outbox-worker` 独立容器单副本运行（见 WP-B） |
| `grid-mobile-cloudflare/worker/storage/feishuAdapter.js` | 历史兼容入口（旧 CF 直写） | `batch_create`/records 更新/删除/字段/表 API（9 处命中） | **待生产切换关闭**：确认 `LEGACY_FEISHU_WRITE_ENABLED` 非 true 或下线旧 Worker；移除 `FEISHU_APP_SECRET` 绑定；切换后 404/只读 |
| `grid-mobile-cloudflare/_feishu_probe/functions/fsprobe.js` | 已废弃入口（旧探针） | 字段/表读取探针 | 随旧 Worker 下线，禁止部署 |
| `grid-mobile-cloudflare/worker/_probe-accts.mjs`、`_probe-ledger.mjs` | 已废弃入口（旧本地探针） | 记录/表读取探针 | 不部署 |
| 旧 H5 `/api/mobile/*`（非 v1）旧写代理路径 | 待生产切换关闭入口 | 旧 CF Worker 侧移动端代理；24 条旧→v1 迁移矩阵见 `server/config/legacyToV1MigrationMatrix.json` | 切换窗口由 Nginx/网关收口：仅放行 `/api/mobile/v1/*` 与 `/api/mobile/auth/*`（登录）和 `/api/wechat-auth/*`，旧 `/api/mobile/*` 其余路径 404；旧 H5 域名/静态资源下线 |
| 浏览器/H5 直调飞书 OpenAPI | 核查结论：不存在（旧 H5 37 文件引用飞书均在旧 CF Worker 侧，未发现浏览器直调 `open.feishu.cn` 的 app_secret） | — | 切换前抓包复核一次（确认无 `open.feishu.cn` 浏览器直调） |
| dev 13 处 / test 15 处 | 开发/测试专用 | 本地脚本/测试 | 保留在仓库，禁止进入生产镜像运行路径；生产镜像按 deploy/Dockerfile.backend 仅拷贝运行所需文件 |

> 说明：Sprint-07 未修改旧 Cloudflare Worker 代码/配置，也未改动线上 H5；以上均为静态复核与切换方案。

## 3. 旧入口四类分类（正式 / 历史兼容 / 已废弃 / 待生产切换关闭）

| 类别 | 入口 |
| --- | --- |
| **正式写入入口** | `server/services/feishuBitableClient.js` ← `feishuSyncClient.js` ← Outbox Worker（`run-outbox-worker.cjs` / `outboxWorkerRuntime.js` / `outboxWorker.js`）← PG 事务内 `pg_sync_outbox`；移动端正式入口：`/api/mobile/v1/*`、`/api/mobile/auth/*`、`/api/wechat-auth/*` |
| **历史兼容入口** | `grid-mobile-cloudflare/worker/storage/feishuAdapter.js`（带 `LEGACY_FEISHU_WRITE_ENABLED` 守卫，默认 fail-closed）；旧 Vben/H5 登录 `/api/mobile/auth/login`（手机号+密码，供旧端兼容） |
| **已废弃入口** | 旧 CF 探针 `_feishu_probe/functions/fsprobe.js`、`worker/_probe-accts.mjs`、`worker/_probe-ledger.mjs`；`legacyToV1MigrationMatrix.json` 中标记已迁移完成的旧 `/api/mobile/*` 路由；`sql/unified_schema.sql` 仅历史参考 |
| **待生产切换关闭入口** | 旧 CF Worker 全部生产路由（含 `feishuAdapter.js` 写入能力）；H5 旧 `/api/mobile/*`（非 v1/auth/wechat-auth）；旧 H5 域名/静态站点；旧 CF 环境 `FEISHU_APP_SECRET` 绑定 |

## 4. 生产切换窗口关闭顺序（仅在获得生产变更授权后执行，本轮未执行）

1. **T-30min 预检**：重跑 `node server/scripts/audit-feishu-write-paths.cjs`，确认 `allowed_production_writers` 唯一、`legacy_write_guard_present=true`、`unclassified_runtime_count=0`；导出归档。
2. **T-20min 备份与基线**：对生产 PG 做 `pg_dump` 备份；导出飞书生产多维表格当前记录快照/计数（只读）作为对账基线；记录各表行数与 `pg_sync_outbox` 待处理数量。
3. **T-10min 冻结旧写入**：确认旧 CF Worker `LEGACY_FEISHU_WRITE_ENABLED` 非 `true`（或临时关闭旧 Worker 写路由/整体停用旧 Worker 路由转发）；移除旧 CF 的 `FEISHU_APP_SECRET` 环境变量绑定。
4. **T-0 先切后端**：部署/启动唯一权威编排 `deploy/docker-compose.production.yml`（含 `hse-backend` + `hse-outbox-worker` 单副本），确认 API `/api/health` healthy、Worker 正常轮询领取 Outbox；`FEISHU_SYNC_ENABLED=true` 且白名单/目标映射仅指向生产表。
5. **T+0~T+10 切换读流量**：Nginx 仅放行 `/api/mobile/v1/*`、`/api/mobile/auth/*`、`/api/wechat-auth/*` 及新版前端；旧 `/api/mobile/*` 其余路径返回 404；旧 H5 域名下线/跳转。
6. **T+10min 对账与验证**（见第 5 节）；通过后进入观察期（至少 30min）：监控 Worker 日志、Outbox 积压/死信、飞书写失败指标。
7. **T+观察期结束**：确认无死信积压、对账一致，关闭旧 CF Worker（或保持只读/404 并回收路由）；归档切换证据。

> 原则：先切读（新前端/小程序 v1），后关旧写；任何时刻飞书都不作为权威源，不在切换中做飞书→PG 回写。

## 5. 切换前对账、切换后验证与回退条件

### 5.1 切换前数据对账（只读）
- PG 业务表行数与关键字段汇总（`hazards` / `grid_inspection_records` / `mobile_dispatch_tasks` 计数、按乡镇/状态分布），只读方式导出；
- `pg_sync_outbox`：`status` 分布（pending/processing/done/dead）、最早/最晚 `created_at`、死信数量；要求切换前 `dead=0` 且无 >15min 的 `processing` 悬挂；
- 飞书生产表：通过只读 API/导出获取记录条数与关键业务键集合，与 `external_record_map` / Outbox 已同步 `remote_record_id` 做差集统计；
- 差集分类：`PG 有而飞书无`（待补同步）、`飞书有而 PG 无`（历史遗留/手工数据，需业务确认保留或归档）、字段不一致（记录清单）。

### 5.2 切换后验证（观察期内）
- `pg_sync_outbox`：新增业务写入后 60s 内出现 `done`，`dead=0`，`processing` 无长期悬挂；
- 抽样 N 条（至少覆盖新增/更新/派发/巡查/培训/附件各 1 条）：PG 记录 ↔ 飞书记录字段一致，`remote_record_id` 回填正确；
- 幂等验证：同一业务键重复提交不产生飞书重复记录；
- 旧写入验证：旧 `/api/mobile/*` 非白名单路径返回 404；旧 CF Worker 无新的写入日志/无飞书写入调用；
- 日志不含 token/secret（抽检 Worker/API 日志）；
- 飞书侧只读展示：在飞书手工修改一条测试记录，确认 PG 无任何变化（不存在反向写）。

### 5.3 回退条件与回退动作
触发任一条件即在 10min 内回退并保留现场：
- Outbox `dead` 持续增长且 15min 内无法定位；
- 切换后 API `/api/health` 不健康或新前端关键接口错误率 > 5%；
- 出现飞书写入导致 PG 数据被修改（反向写）迹象；
- 对账差异超过约定阈值（如关键表差集 > 0.5% 或存在无法解释的数据错误）。

回退动作（不涉及飞书反向写，不删除 PG 业务数据）：
1. Nginx 恢复旧只读流量入口（仅回退读，不恢复旧写入）；2. 如 Worker 异常，停 `hse-outbox-worker` 容器即可，PG 业务写入继续进入 Outbox 队列不丢失；3. 修复后使用 Outbox 重放/重试机制补同步（不手工直写飞书）；4. 回退窗口内不修改生产数据库结构。

## 6. 飞书测试租户验证矩阵与执行材料

凭据（受控注入，不入库）：`FEISHU_TEST_APP_ID`、`FEISHU_TEST_APP_SECRET`、`FEISHU_TEST_APP_TOKEN`（测试多维表格）、`FEISHU_TEST_TABLE_ID`、`ALLOW_REAL_FEISHU_TEST=1`。测试脚本：`scripts/verify-feishu-test-tenant.cjs`（Sprint-07 新增，默认无凭据即 `EXTERNAL_BLOCKED` 安全退出，拒绝生产 app_token）。

| # | 场景 | 期望契约 | Sprint-07 现有自动证据 | 测试租户实测状态 |
| --- | --- | --- | --- | --- |
| 1 | 正常同步（PG 保存→Outbox→飞书新增/更新） | 同事务入队；Worker 成功置 done；回填 remote_record_id | 隔离 PG Outbox 链路/运行时测试 + Mock 单测 | `NOT_VERIFIED`（无凭据） |
| 2 | 重复事件幂等 | `event_key`/`sync_revision` 幂等，不重复建记录 | 单测 + 隔离 PG 测试 | `NOT_VERIFIED` |
| 3 | 飞书限流（429/频控） | 退避重试 `next_retry_at`，`attempts++`，不丢事件 | Mock 注入单测 | `EXTERNAL_BLOCKED`（真实频控阈值待测） |
| 4 | 网络超时 | 超时归类可重试，保持 pending/retry | Mock 注入单测 | `EXTERNAL_BLOCKED` |
| 5 | 权限失效（403/无表权限） | 不可重试/或 retry→dead，`[OUTBOX_CRITICAL]` 告警，不静默成功 | 单测 | `EXTERNAL_BLOCKED` |
| 6 | Token 过期 | 刷新 token 重试一次成功；刷新失败按认证错误处理 | 单测 | `EXTERNAL_BLOCKED`（真实 tenant_access_token 过期周期） |
| 7 | Worker 中断 | 租约过期可被 reclaim，`reclaim_count++`，无重复消费 | 隔离 PG 运行时测试 | `NOT_VERIFIED`（真实租户） |
| 8 | Worker 恢复 | 恢复后接管租约并完成同步，Outbox 最终 done | 隔离 PG 运行时测试 | `NOT_VERIFIED` |
| 9 | 重试 | 失败事件按退避重试直至成功或达上限 | 单测 + 隔离 PG | `NOT_VERIFIED` |
| 10 | 死信 | 超限进入 dead 并保留错误摘要，不阻塞后续事件 | 单测 + 隔离 PG | `NOT_VERIFIED` |
| 11 | 对账 | `check-outbox-reconciliation.cjs` 可核对 PG 与飞书差集，输出一致/差异清单 | 脚本存在（只读）；租户实测未执行 | `EXTERNAL_BLOCKED` |

执行方式（凭据就绪后）：
```bash
# 1) 测试租户连通性与最小读写预检（拒绝生产 app_token；脚本自带清理探针记录）
ALLOW_REAL_FEISHU_TEST=1 FEISHU_TEST_APP_ID=<test_app_id> FEISHU_TEST_APP_SECRET=<test_secret> \
FEISHU_TEST_APP_TOKEN=<test_bitable_app_token> FEISHU_TEST_TABLE_ID=<test_table_id> \
node scripts/verify-feishu-test-tenant.cjs --out evidence/wp-d/feishu-test-tenant-live.json

# 2) 隔离 PG 上跑 Outbox 全链路/运行时（Mock 或测试租户 client）
# 详见 WP-F 最终集成报告的 PG 隔离库测试命令；任何情况下不得指向生产库或生产飞书表。
```

## 7. 解除条件

- 提供飞书**测试租户**自建应用凭据 + 测试多维表格 → 执行矩阵并留存原始日志/测试表导出 → 对应场景由 `EXTERNAL_BLOCKED`/`NOT_VERIFIED` 升级为 `PASS`；
- 生产切换需另行获得生产飞书权限/Cloudflare Worker/Nginx 变更授权（`EXTERNAL_APPROVAL_REQUIRED`），本轮不执行。
