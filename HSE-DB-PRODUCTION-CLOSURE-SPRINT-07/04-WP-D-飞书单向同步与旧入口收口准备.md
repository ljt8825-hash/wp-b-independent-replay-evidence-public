# 04 · WP-D：飞书单向同步与旧入口收口准备

**工作线状态：`EXTERNAL_BLOCKED`（无飞书测试租户凭据，限流/超时/权限失效/Token 过期等真实租户联调未执行）；生产切换 `EXTERNAL_APPROVAL_REQUIRED`（未修改生产飞书权限、未修改生产 Cloudflare Worker、未修改线上 H5）**

## 1. 交付物

| 交付物 | 位置 | 说明 |
| --- | --- | --- |
| 收口方案文档 | `docs/HSE-SPRINT07-WP-D-FEISHU-CUTOVER.md`；证据副本 `evidence/wp-d/` | 唯一写入路径复核、全部飞书写入调用位置、旧入口四类分类、生产切换关闭顺序、切换前对账/切换后验证/回退条件、测试租户验证矩阵 |
| 飞书写入路径静态审计（Sprint-07 复核） | `evidence/wp-d/audit-feishu-write-paths.json` | 由 `server/scripts/audit-feishu-write-paths.cjs` 在 WP-D 工作树实时运行（33 findings） |
| 测试租户验证脚本 | `scripts/verify-feishu-test-tenant.cjs`（仓库根 `scripts/`；已从 `server/scripts/` 移出避免被治理测试判为运行时写入者） | 默认 fail-closed；带 `ALLOW_REAL_FEISHU_TEST=1` 且凭据齐全才访问测试租户；拒绝与生产 `FEISHU_BITABLE_APP_TOKEN` 相同的目标；可选探针字段写入后立即删除 |
| 脚本无凭据预检证据 | `evidence/wp-d/feishu-test-tenant-preflight.json`、`feishu-test-tenant-preflight-allow-no-creds.json` | 两种模式均输出 `EXTERNAL_BLOCKED`，退出码 0，网络调用 0 |

## 2. 唯一正式写入路径与写入调用位置复核

- 正式路径（唯一允许）：**业务 PG 事务内同事务写 `pg_sync_outbox` → 独立 Outbox Worker（`server/scripts/run-outbox-worker.cjs` + `server/workers/outboxWorkerRuntime.js` + `server/services/outboxWorker.js`）→ `server/services/feishuSyncClient.js` → `server/services/feishuBitableClient.js` → 飞书 Bitable 只读展示副本**。
- 审计结论（`audit-feishu-write-paths.json`）：
  - `allowed_production_writers = ["server/services/feishuBitableClient.js"]`（唯一生产写入客户端）；
  - 分类计数：`allowed_production_outbox_writer` 1、`legacy_runtime_direct_writer` 1、`legacy_worker_other` 3、`development_tool_only` 13、`test_only` 15，共 33 findings，**未分类运行时 0**；
  - `legacy_runtime_direct_writer = grid-mobile-cloudflare/worker/storage/feishuAdapter.js`（9 处命中，仍具备直写能力）；`legacy_write_guard_present=true`，默认 `DISABLED_FAIL_CLOSED_UNLESS_ENV_EXPLICIT_TRUE`（仅 `LEGACY_FEISHU_WRITE_ENABLED==='true'` 才写）；
  - `production_ready=false`；cutover blockers：① 旧 Cloudflare Worker 未下线/隔离前 `feishuAdapter.js` 仍具备直写能力；② 真实飞书测试应用未授权，限流/超时/权限失效联调未执行。
- 反向写入核查：`server/__tests__/wps-reverse-write-hard-ban.unit.test.js` 覆盖 `REVERSE_WRITE_ENABLED × WPS_GRID_DATA_SOURCE` 20 组合矩阵及 wpsClient / gridDataSource / gridInspectionRepository / wpsDbsheetAdapter / gridInspectionService / siteMgmtService / wpsGridSyncService 全部写入口 0 出站拒绝，并静态断言源码不再读取 `process.env.REVERSE_WRITE_ENABLED`；**不存在飞书/WPS 反向写入 PG 的运行路径**。该套件在最终候选全量 Jest 中通过。

### 全部飞书写入/调用位置

| 位置 | 分类 | 处置 |
| --- | --- | --- |
| `server/services/feishuBitableClient.js` | 正式写入入口（唯一允许） | 保留 |
| `server/services/feishuSyncClient.js` | 正式写入入口调用方 | 保留 |
| `server/scripts/run-outbox-worker.cjs`、`server/workers/outboxWorkerRuntime.js`、`server/services/outboxWorker.js` | 正式写入入口（Worker 进程） | 保留；由 WP-B `hse-outbox-worker` 单副本运行 |
| `grid-mobile-cloudflare/worker/storage/feishuAdapter.js` | 历史兼容入口（旧 CF 直写，带 env 守卫） | **待生产切换关闭**：确认 `LEGACY_FEISHU_WRITE_ENABLED` 非 true 或下线旧 Worker 路由，移除 CF `FEISHU_APP_SECRET` 绑定 |
| `grid-mobile-cloudflare/_feishu_probe/functions/fsprobe.js`、`worker/_probe-accts.mjs`、`worker/_probe-ledger.mjs` | 已废弃入口（旧探针，读取类） | 随旧 Worker 下线，禁止部署 |
| 旧 H5 `/api/mobile/*`（非 v1/auth/wechat-auth） | 待生产切换关闭入口 | Nginx/网关仅放行 `/api/mobile/v1/*`、`/api/mobile/auth/*`、`/api/wechat-auth/*`；其余旧 `/api/mobile/*` 404；旧 H5 域名下线 |
| 浏览器/H5 直调飞书 OpenAPI | 核查结论：不存在（旧 H5 37 个引用飞书的文件均位于旧 CF Worker 侧；未发现浏览器直调 `open.feishu.cn` 的 app_secret） | 切换前抓包复核一次 |
| dev 13 / test 15 | 开发/测试专用 | 保留仓库，禁止进入生产镜像/运行路径 |

## 3. 旧入口四类分类

- **正式写入入口**：`server/services/feishuBitableClient.js` ← `feishuSyncClient.js` ← Outbox Worker ← PG `pg_sync_outbox`；移动端正式入口 `/api/mobile/v1/*`、`/api/mobile/auth/*`、`/api/wechat-auth/*`。
- **历史兼容入口**：`grid-mobile-cloudflare/worker/storage/feishuAdapter.js`（默认 fail-closed 守卫）；`/api/mobile/auth/login`（旧 Vben/H5 手机号+密码兼容登录）。
- **已废弃入口**：旧 CF 探针 `_feishu_probe/functions/fsprobe.js`、`worker/_probe-accts.mjs`、`worker/_probe-ledger.mjs`；已迁移完成的旧 `/api/mobile/*`（`server/config/legacyToV1MigrationMatrix.json` 24 条矩阵中已迁移项）；`sql/unified_schema.sql`（仅历史参考）。
- **待生产切换关闭入口**：旧 CF Worker 全部生产路由（含 `feishuAdapter.js` 写入能力）；旧 H5 `/api/mobile/*` 非 v1/auth/wechat-auth 路径；旧 H5 域名/静态站点；旧 CF `FEISHU_APP_SECRET` 绑定。

## 4. 生产切换窗口关闭顺序（仅计划，本轮未执行）

1. **T-30min 预检**：重跑 `node server/scripts/audit-feishu-write-paths.cjs` 确认 `allowed_production_writers` 唯一、旧入口守卫存在、`unclassified_runtime_count=0`，归档。
2. **T-20min 备份与基线**：生产 PG `pg_dump` 备份；只读导出飞书生产表记录快照/计数；记录 PG 关键表行数与 `pg_sync_outbox` 各状态数量。
3. **T-10min 冻结旧写入**：确认旧 CF `LEGACY_FEISHU_WRITE_ENABLED` 非 `true`（或停用旧 Worker 写路由），移除旧 CF `FEISHU_APP_SECRET` 绑定。
4. **T-0 启动唯一正式写入链路**：按 `deploy/docker-compose.production.yml` 启动 `hse-backend` + `hse-outbox-worker`（单副本），确认 API healthy、Worker 正常领取 Outbox；`FEISHU_SYNC_ENABLED=true` 且允许目标/映射仅指向生产表。
5. **T+0~T+10 切换读流量**：Nginx 仅放行 `/api/mobile/v1/*`、`/api/mobile/auth/*`、`/api/wechat-auth/*` 及新版前端；旧 `/api/mobile/*` 其余路径 404；旧 H5 下线/跳转。
6. **T+10min 对账与验证**（见第 5 节），通过后观察至少 30min，监控 Worker 日志、Outbox 积压/死信、飞书失败指标。
7. **观察期结束**：无死信积压、对账一致后关闭旧 CF Worker（或保持只读 404 并回收路由），归档切换证据。

原则：先切读后关旧写；任何时刻飞书都不作为权威源，不做飞书→PG 回写。

## 5. 切换前对账、切换后验证与回退条件

**切换前只读对账**：PG 关键表行数/乡镇/状态分布；`pg_sync_outbox` status 分布（要求 `dead=0`、无 >15min 悬挂 `processing`）；飞书生产表只读记录条数与业务键集合，与 `external_record_map`/Outbox `remote_record_id` 差集统计（分类：PG 有飞书无、飞书有 PG 无（历史遗留需业务确认）、字段不一致清单）。

**切换后验证（观察期）**：新增业务写入后 60s 内 Outbox 出现 `done`、`dead=0`、无长期悬挂 `processing`；抽样至少覆盖新增/更新/派发/巡查/培训/附件各 1 条，PG↔飞书字段一致且 `remote_record_id` 回填正确；同一业务键重复提交不产生飞书重复记录；旧 `/api/mobile/*` 非白名单返回 404；旧 CF 无新写入日志/调用；日志不含 token/secret；飞书侧手工修改一条测试记录确认 PG 无变化（无反向写）。

**回退条件（任一触发 10min 内回退并保留现场）**：Outbox `dead` 持续增长且 15min 无法定位；API `/api/health` 不健康或新前端关键接口错误率 >5%；出现飞书写入导致 PG 被修改迹象；关键表对账差集超过约定阈值（如 >0.5%）或存在无法解释的数据错误。

**回退动作（不反向写飞书、不删 PG 数据）**：Nginx 恢复旧只读流量入口（仅读，不恢复旧写入）；Worker 异常则停 `hse-outbox-worker` 容器（PG 业务写入继续进入 Outbox 不丢）；修复后用 Outbox 重试/重放补同步（不手工直写飞书）；回退窗口不改生产数据库结构。

## 6. 飞书测试租户验证矩阵与执行材料

凭据（受控注入，不入库）：`FEISHU_TEST_APP_ID`、`FEISHU_TEST_APP_SECRET`、`FEISHU_TEST_APP_TOKEN`、`FEISHU_TEST_TABLE_ID`、`ALLOW_REAL_FEISHU_TEST=1`；脚本：`scripts/verify-feishu-test-tenant.cjs`。

| # | 场景 | 期望契约 | Sprint-07 现有证据（非真实租户） | 真实测试租户状态 |
| --- | --- | --- | --- | --- |
| 1 | 正常同步 | 同事务入队；Worker 成功置 done 回填 remote_record_id | 隔离 PG Outbox chain 3/3 + runtime 13/13（Mock 飞书） | `EXTERNAL_BLOCKED` |
| 2 | 重复事件幂等 | 幂等键/同步修订幂等，不重复建记录 | 单测 + 隔离 PG runtime | `NOT_VERIFIED`（真实租户） |
| 3 | 飞书限流 | 退避重试，不丢事件 | Mock 注入单测 | `EXTERNAL_BLOCKED`（真实频控阈值未验证） |
| 4 | 网络超时 | 归类可重试，保持重试状态 | Mock 注入单测 | `EXTERNAL_BLOCKED` |
| 5 | 权限失效 | 失败归类/重试→dead 并 `[OUTBOX_CRITICAL]` 告警，不静默成功 | 单测 | `EXTERNAL_BLOCKED` |
| 6 | Token 过期 | 刷新 token 重试一次；刷新失败按认证错误处理 | 单测 | `EXTERNAL_BLOCKED` |
| 7 | Worker 中断 | 租约过期可 reclaim，`reclaim_count++`，无重复消费 | 隔离 PG runtime 测试 | `NOT_VERIFIED`（真实租户） |
| 8 | Worker 恢复 | 恢复后接管租约完成同步 | 隔离 PG runtime 测试 | `NOT_VERIFIED` |
| 9 | 重试 | 按退避重试直至成功或达上限 | 单测 + 隔离 PG | `NOT_VERIFIED` |
| 10 | 死信 | 超限进入 dead 并保留错误摘要，不阻塞后续事件 | 单测 + 隔离 PG | `NOT_VERIFIED` |
| 11 | 对账 | `check-outbox-reconciliation.cjs` 可核对 PG 与飞书差集 | 脚本存在（只读）；真实租户未执行 | `EXTERNAL_BLOCKED` |

脚本预检结果：`feishu-test-tenant-preflight.json` 与 `feishu-test-tenant-preflight-allow-no-creds.json` 均为 `EXTERNAL_BLOCKED`（缺少 4 个测试凭据环境变量；网络调用 0）；未发起任何飞书真实请求，未触碰生产飞书权限或生产 Cloudflare Worker。

## 7. 解除条件

- 测试租户：提供飞书**测试租户**自建应用凭据 + 测试多维表格 → 运行脚本与隔离 PG Outbox 测试租户联调，留存原始日志/测试表导出 → 场景升级 `PASS`；当前保持 `EXTERNAL_BLOCKED`。
- 生产切换：需另行获得生产飞书权限/Cloudflare Worker/Nginx/部署变更授权（`EXTERNAL_APPROVAL_REQUIRED`）；本方案不自动执行任何生产变更。