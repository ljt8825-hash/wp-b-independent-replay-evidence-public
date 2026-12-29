# WP-B 专项报告：旧 H5 / Worker 飞书直写架构收口

## 1. 结论

- 已在独立代码副本/独立分支完成**旧写入入口可控关闭机制**：旧 H5 Worker 的 5 个飞书写适配器函数默认 fail-closed；所有旧 `/api/mobile/*`、`/wps/*` 非白名单写请求在 Worker `fetch` 入口直接返回 HTTP 410 `LEGACY_FEISHU_WRITE_DISABLED`，不会发飞书请求，也不静默丢弃；只读请求保持可用。
- 改造提交：`303d093678f5050c57b8aa302f26f9f037a65560`（后续仅快照/行号测试同步提交 `ba711fd0...`），未推送、未部署、未修改腾讯云线上旧 Worker、Nginx、systemd 或飞书权限。
- 新架构链路 `HSE Express → PG（业务表 + pg_sync_outbox 同事务）→ Worker 异步幂等 → 飞书` 的既有单测/契约在本轮回归通过（4 suites / 62 tests）；真实飞书测试租户联调因无测试租户为 **EXTERNAL_BLOCKED**。
- 腾讯云线上旧路径现状未变：`/opt/h5-mobile/worker/storage/feishuAdapter.js`（SHA256 `11b9a734b457079b388ab6fb2361b9040d0c002684d43283bbc85dbb301f8e78`，17,390 bytes，mtime `2026-12-23 08:59:34 +0800`）仍含 9 处飞书写请求且 `LEGACY_FEISHU_WRITE_ENABLED` 命中 0；线上旧直写风险须在获批变更窗口处理，本轮不触碰线上。

## 2. 只读盘点：旧 H5 / Worker 飞书写入完整清单

### 2.1 线上只读证据（FIX06 采集，FIX07 引用未改动）

- `/opt/h5-mobile/worker/storage/feishuAdapter.js` 全文件 17390 bytes；`open.feishu.cn` 命中 1；`bitable/v1` 命中 9；`createRecord` 命中 3；`append`/`updateRecord`/`batchDelete`/`ensureField`/`uploadMedia` 等写函数均在。
- `/opt/h5-mobile/worker/index.js` 有若干 `createRecords/updateRecord/batchDelete/uploadMedia/ensureField` 调用点；`/opt/h5-mobile/worker/training.js` 亦存在多业务写调用。
- 证据文件（随交付复制）：`reference/tools-fix06/tencent-readonly-check.sh`、`evidence/wp-b/tencent-feishuAdapter-write-paths.log`、`evidence/wp-b/tencent-worker-feishu-write-refs.log`。
- 本轮无授权变更腾讯云任何配置，故线上清单以只读日志为准，未执行线上修改或停用。

### 2.2 旧 `feishuAdapter.js` 写/副作用调用清单（线上行号）

| 行号 | 调用/端点 | 写入目标 | 旧业务入口/说明 |
| --- | --- | --- | --- |
| 14 | `FS_BASE = https://open.feishu.cn/open-apis` | 飞书开放平台基址 | 所有直写共享 |
| 154–157 | `createRecords` → `POST .../records/batch_create` | 多维表格 `appToken/tableId` 新增记录 | 旧巡检/隐患/培训/账号等业务直写 |
| 186–189 | `updateRecord` → `PUT .../records/{recordId}` | 修改指定飞书记录 | 缴费/任务字段/状态更新、培训作废、巡查元数据 |
| 214–217 | `batchDelete` → `POST .../records/batch_delete` | 物理删除飞书记录 | 培训撤销/重复清理 |
| 246–268 | `ensureField` → `GET/POST .../fields` | 建列/改表结构（副作用写） | 巡查元数据、待办、隐患字段自动建列 |
| 297 | `listTables` → `GET .../tables`（只读） | 无写入 | 读取表清单 |
| 321+ | `uploadMedia` → 飞书素材上传（写副作用） | 飞书云空间素材 | 照片/附件上传 |
| 6–7/387 | 默认导出 `createRecords/updateRecord/batchDelete/uploadMedia/ensureField` 等 | — | 旧 `storage/index.js` 单例适配器 |

### 2.3 旧 Worker 业务调用链（源码盘点）

| 业务入口/调用点（旧代码） | 调用适配器 | 写入飞书目标 | 数据来源 | 是否绕过 PG |
| --- | --- | --- | --- | --- |
| `worker/training.js:894` 活动提交批新增 | `createRecords` | 灰度/活动台账表 | 请求体活动数据 | 是，旧 Worker 直写飞书 |
| `worker/training.js:901` 撤销/清理 | `batchDelete` | 活动记录表 | 旧记录 ID | 是 |
| `worker/training.js:909` 作废原记录 | `updateRecord` | 原记录「已作废」 | 查重命中旧记录 | 是 |
| `worker/training.js:1057–1058` 活动新建/更新 | `updateRecord/createRecords` | 培训台账表 | 请求体 | 是 |
| `worker/training.js:1273/1280` 入职培训提交/作废 | `createRecords/updateRecord` | 入职培训表 | 请求体/旧记录 | 是 |
| `worker/training.js:1347` 培训审核更新 | `updateRecord` | 培训记录表 | 审核请求 | 是 |
| `worker/index.js`（旧 fetch 路由，约 4759–4801）巡检提交/整改/隐患提交/分派/整改/审核/附件/照片/密码/微信绑定等 | `handle*` → `storage/index.js` → `feishuAdapter` | 巡查台账、H5 隐患排查台账、身份/账号表、照片素材 | 旧 H5/小程序请求体、旧飞书会话 | 是；无 PG 事务、无 Outbox |
| `worker/storage/index.js:16–18,49,199` | 导出 `feishuAdapter` 默认单例；`listTables` 读取 | 飞书表清单/存量记录 | 飞书 API | 是 |
| `worker/tools/reset-password.mjs:97/115`、`backfill-patrol-meta.mjs:77/113`、`worker/deploy.js` 等工具/构建文件 | `ensureField/updateRecord/createRecords` | 账号表、台账表 | 手工运维 | 是（开发/运维工具，不在 Worker 在线路由） |

### 2.4 候选仓库飞书写路径审计（FIX07 实测）

执行：`node server/scripts/audit-feishu-write-paths.cjs --root <worktree> --out evidence/wp-b/wp-b-feishu-write-audit.json`，结果：

- `legacy_write_guard_present = true`
- `legacy_write_default_state = DISABLED_FAIL_CLOSED_UNLESS_ENV_EXPLICIT_TRUE`
- `unclassified_runtime_count = 0`
- `finding_count = 34`：`legacy_runtime_direct_writer` 1（即 `grid-mobile-cloudflare/worker/storage/feishuAdapter.js`，9 处飞书写请求）；`legacy_worker_other` 3（`_feishu_probe/functions/fsprobe.js`、`_probe-accts.mjs`、`_probe-ledger.mjs`）；`development_tool_only` 14（`worker/_scratch/*`、`worker/tools/*`、`scripts/verify-feishu-test-tenant.cjs`）；`test_only` 15；`allowed_production_outbox_writer` 1（`server/services/feishuBitableClient.js`，仅 Outbox Worker 允许的生产写客户端）。
- 完整逐条文件/行号/命中文本见 `evidence/wp-b/wp-b-feishu-write-audit.json`。

### 2.5 绕过 PG 的旧写入路径识别

1. 旧 H5/Worker 直接 `fetch(open.feishu.cn/.../bitable/v1/...)`，写入飞书多维表格后即以响应作为业务成功依据，没有 PG `BEGIN/COMMIT` 事务、没有 `pg_sync_outbox` 持久化、没有业务主键/历史 ID 映射；一旦飞书失败或超时，旧记录可能丢失或处于半写状态；飞书成功而后续流程失败则产生不可追踪脏记录。
2. 旧 `/api/mobile/*`（含 `POST /api/mobile/auth/login` 的密码/微信登录、`/api/mobile/wx/bind`、`/api/mobile/hazard/*`、`/api/mobile/patrol/*`、`/api/mobile/upload` 等）仍由旧 Worker 路由进入飞书适配器；旧 Worker 没有 PG Outbox。
3. 旧 H5 直接使用飞书表作为“数据库”，没有 `external_record_map` 双向映射与 `legacy_migration_*` 迁移账本；新旧双写会导致**同一业务记录重复、互相覆盖、数据分叉**。
4. 旧 D 盘小程序调用 `/api/mobile/*`（见 WP-C），若同时切换新 Express 而旧 Worker 仍可写，会形成同一业务由两套入口写飞书的分叉风险。

## 3. 旧写入入口安全收口实现（独立副本；未部署）

提交：`303d093678f5050c57b8aa302f26f9f037a65560`（`fix(fix07): harden legacy cloudflare worker feishu write shutdown guard`），4 files changed / 166 insertions：

1. `grid-mobile-cloudflare/worker/storage/feishuAdapter.js`：原有 `createRecords/updateRecord/batchDelete` 已调用 `assertLegacyFeishuWriteEnabled(env)`；本轮为 `ensureField`、`uploadMedia` 补齐同一守卫，使 5 个写函数默认全部 fail-closed（仅 `env.LEGACY_FEISHU_WRITE_ENABLED === 'true'` 显式放行）。
2. 新增 `grid-mobile-cloudflare/worker/legacy-write-guard.js`：
   - `LEGACY_PREFIXES = ['/api/mobile/', '/wps/']`；
   - `isLegacyWriteRequest(method, pathname)`：非 GET/HEAD/OPTIONS 且命中旧前缀即判写；仅 20 个明确只读 POST 路由白名单放行（auth/login、logout、me、org/*、roster、geo/regeo、patrol/meta、patrol/records、hazard/list、detail、assignable、todos、ai-fill、inbox、photo、dispatched、summary、wx/status）；
   - `legacyWriteDisabledResponse`：HTTP **410** JSON `{success:false, code:'LEGACY_FEISHU_WRITE_DISABLED', errorCode:'LEGACY_FEISHU_WRITE_DISABLED', message:'旧 H5 Worker 直接写飞书入口已停用，拒绝旧写入；请统一走 HSE Express -> PG -> Outbox -> Worker', path}`，明确拒绝而非静默丢弃。
3. `grid-mobile-cloudflare/worker/index.js`：在 `default.fetch` 开头、密码门禁前插入守卫判断；命中旧写请求且未显式启用时直接 410，不进入业务 handler，不产生飞书写请求。按仓库部署脚本 `_scratch/mkdeploy.py` 生成 `worker/deploy.js`（257,107 bytes，纯 LF，前 4816 行与 index.js 一致；`deploy.js` 被 git 忽略，不在提交中，部署前由构建脚本重新生成）。
4. 新增 `server/__tests__/fix07-legacy-write-guard.unit.test.js`：spawn Node ESM 验证 5 个适配器写函数默认拒绝且 `fetchCalls=0`；验证 11 个旧写路由返回 410 与拒绝 body；验证只读路由不返回 410、只读 POST 白名单不误判、显式 `LEGACY_FEISHU_WRITE_ENABLED=true` 放行。

### 3.1 测试结果

| 测试 | 证据 | 结果 |
| --- | --- | --- |
| 新守卫测试 + 历史 `r04-legacy-feishu-write-guard.unit.test.js` | `evidence/wp-b/wp-b-guard-jest.log` | 2 suites / 5 tests PASS，exit=0 |
| Outbox 同步/Worker/事务/微信认证回归 4 suites | `evidence/wp-b/wp-b-outbox-jest.log` | 4 suites / 62 tests PASS，exit=0 |
| 飞书写路径审计 | `evidence/wp-b/wp-b-feishu-write-audit.json` | exit=0；unclassified=0；guard=true |
| 全量 Jest（最终） | `evidence/wp-f/full-jest.run2.log/.json/.exit.txt` | 159 suites / 2720 tests PASS，exit=0（含本守卫及全仓回归；`full-jest.run1-failed.*` 保留首次失败原始记录） |

> 上述为隔离 Mock/单元测试，不是线上真实飞书联调；真实飞书租户测试 **EXTERNAL_BLOCKED**。

## 4. 新旧架构映射表（旧入口 → HSE Express 新 API）

来源：`server/config/legacyToV1MigrationMatrix.json`（24 条；完整字段含 method、namespace、v1Evidence、mappingStatus、业务决策引用与说明）。基础账号/微信绑定/登录映射来自 `server/config/legacyToV1MigrationMatrix.json` 与 WP-C 契约审计。

| # | 旧入口（method path） | 新 API（HSE Express，全部经 HTTPS API） | 备注 |
| --- | --- | --- | --- |
| 1 | POST `/api/mobile/training/submit` | POST `/api/mobile/v1/training/submit` | 活动提交（日常/月度） |
| 2 | POST `/api/mobile/training/onboard/submit` | POST `/api/mobile/v1/training/onboard/submit` | 新员工三级教育 |
| 3 | POST `/api/mobile/training/review` | POST `/api/mobile/v1/training/review` | 培训审核（角色权限校验） |
| 4 | POST `/api/mobile/training/submit`（作废） | POST `/api/mobile/v1/activities/:id/void`（建议目标；矩阵标记 `V1_MISSING` / `LEGACY_UNMOUNTED_V1_MISSING`） | **缺口**：作废语义需产品确认后在候选补充/对齐，不在本轮虚报通过 |
| 5 | POST `/api/mobile/patrol/submit` | POST `/api/mobile/v1/patrol/submit` | 巡查提交 |
| 6 | GET `/api/mobile/patrol/records` | GET `/api/mobile/v1/patrol/records` | 巡查记录查询 |
| 7 | POST `/api/mobile/assign/complete` | POST `/api/mobile/v1/assign/complete` | 整改待办完成 |
| 8 | POST `/api/mobile/patrol/attach` | POST `/api/mobile/v1/patrol/attach` | 巡查自查附件 |
| 9 | POST `/api/mobile/hazard/submit` | POST `/api/mobile/v1/hazard/submit` | 隐患登记 |
| 10 | POST `/api/mobile/hazard/assign` | POST `/api/mobile/v1/hazard/assign` | 隐患分派 |
| 11 | POST `/api/mobile/hazard/rectify` | POST `/api/mobile/v1/hazard/rectify` | 隐患整改 |
| 12 | POST `/api/mobile/hazard/review` | POST `/api/mobile/v1/hazard/review` | 隐患审核 |
| 13 | POST `/api/mobile/training/list` | POST `/api/mobile/v1/training/list` | 培训列表 |
| 14 | POST `/api/mobile/training/detail` | POST `/api/mobile/v1/training/detail` | 培训详情 |
| 15 | POST `/api/mobile/training/summary` | POST `/api/mobile/v1/training/summary` | 培训汇总 |
| 16 | POST `/api/mobile/training/todos` | POST `/api/mobile/v1/training/todos` | 培训待办 |
| 17 | POST `/api/mobile/upload` | POST `/api/mobile/v1/attachments` | 附件上传（仅 Express HTTPS） |
| 18 | GET `/api/mobile/photo` | GET `/api/mobile/v1/attachments/:id/url` | 附件短时授权下载 |
| 19 | POST `/api/mobile/auth/password` | POST `/api/mobile/v1/account/password` | 改密 |
| 20 | POST `/api/mobile/auth/login`（密码） | POST `/api/mobile/auth/login` | 账号密码登录（HTTPS） |
| 21 | POST `/api/mobile/auth/login`（微信登录） | POST `/api/wechat-auth/login` | 微信 OpenID 登录，不直授业务身份 |
| 22 | POST `/api/mobile/wx/bind` | POST `/api/wechat-auth/bind` | 微信绑定员工（需员工账密校验 + bindTicket） |
| 23 | POST `/api/mobile/auth/login`（刷新） | POST `/api/wechat-auth/refresh` | 刷新会话 |
| 24 | POST `/api/mobile/wx/bind`（解绑） | POST `/api/wechat-auth/unbind` | 解绑（需密码校验/权限） |

补充：旧业务端还有只读/辅助入口（`org/towns`、`org/teams`、`org/subordinates`、`roster`、`geo/regeo`、`patrol/meta`、`hazard/list`、`hazard/detail`、`hazard/assignable`、`hazard/todos`、`hazard/ai-fill`、`inbox`、`dispatched`、`summary`、`wx/status`、`me`、`menus`）；新 Express 对应 `/api/mobile/v1/*`（契约审计确认 35 条已挂载 v1 路由）或 `/api/wechat-auth/*`，具体页面调用以 WP-C 契约审计 JSON 为准。旧 Worker 守卫对这 20 个只读 POST 路由白名单放行（仍然读旧飞书，迁移流量应逐步切到新 API；真到旧写入关闭窗口时可进一步停用旧只读入口）。

## 5. 新架构写入 PG、Outbox 异步同步与失败隔离

- 正式路径：`小程序/PC → HSE Express（HTTPS，鉴权+角色权限+项目/乡镇数据权限）→ PG 业务表与 pg_sync_outbox 在同一事务写入 → Worker 异步领取 Outbox → 幂等调用飞书 Bitable → 更新 external_record_map/sync_status`。
- 候选代码中允许的生产飞书写客户端仅 `server/services/feishuBitableClient.js`（审计分类 `allowed_production_outbox_writer`），只由 Outbox Worker 消费路径调用；旧 `feishuAdapter.js` 已默认关闭。
- 既有回归测试（`evidence/wp-b/wp-b-outbox-jest.log`，62 tests PASS）覆盖：Outbox 同步与幂等、Worker 消费、Outbox 同事务写入、微信认证与权限；`server/services/outboxReconciliationService.js` 与只读对账 CLI `server/scripts/check-outbox-reconciliation.cjs` 用于对账。
- **飞书失败不影响 PG 正式业务保存**的设计约束：PG 业务表与 Outbox 行同事务提交，飞书调用发生在事务提交后的异步 Worker 内；飞书异常只记录 `pg_sync_outbox.last_error`、`attempts`、`retry_wait/dead`，不反向回滚 PG 业务记录，也不允许反向覆盖 PG。该行为由 Outbox 单测/Mock 覆盖；真实飞书故障注入与测试租户联调须在具备测试租户后执行（**EXTERNAL_BLOCKED**）。
- 重复消息/重试：Outbox 唯一索引 `ux_pg_sync_outbox_active_dedup (aggregate_type, aggregate_id, sync_revision, event_type) WHERE status IN ('pending','processing','retry_wait')` + `external_record_map` 唯一键 `(biz_type, pg_table, pg_id, feishu_app_token, feishu_table_id)` 与飞书 record 唯一索引 + Worker 幂等消费，重试使用 `attempts/next_retry_at/locked_at/locked_by`。
- 死信与人工补偿：达到最大重试进入 `dead`，保留错误摘要；由 WP-E runbook 规定只读对账 → 人工审核 → 受控重放入队（仅测试库演练/获批生产窗口），不自动删除业务数据；禁止直接改飞书反向覆盖 PG。
- 对账：`check-outbox-reconciliation.cjs` 对 `training_activity_records/employee_induction_records/grid_inspection_records/hazards` 与 Outbox/`external_record_map` 做只读差异扫描（仅 `test_*` 库）；WP-E 的 `wp-e-reconcile-fix07.cjs` 补充 legacy 映射、附件、权限、死信异常报告。

## 6. 灰度切换与回滚方案（只形成方案，不执行生产）

### 6.1 前置准入（任一不满足不得切流）

1. 独立 reviewer 获取并复现候选提交（见 WP-A）；代码验收通过。
2. 测试环境飞书测试租户/测试多维表格、测试账号与单向同步验收通过（当前 **EXTERNAL_BLOCKED**）。
3. 隔离 PG 迁移/备份恢复/回滚演练通过，生产 PG 只读预检与备份完成（生产侧 **EXTERNAL_APPROVAL_REQUIRED / EXTERNAL_BLOCKED**）。
4. 旧 H5 线上 Worker 写入口按变更审批关闭（本轮仅候选代码默认关闭，线上仍开；需单独授权发布与配置 `LEGACY_FEISHU_WRITE_ENABLED` 不再为 true）。
5. 监控（Outbox 积压/死信/Worker 租约/PG 连接/附件错误/权限异常）与值守到位。

### 6.2 灰度步骤（拟）

1. 先关闭旧 H5 写入口（部署含 FIX07 守卫的 Worker 版本，确保环境变量未显式设 `LEGACY_FEISHU_WRITE_ENABLED=true`；验证旧写返回 410，旧只读不意外中断）。
2. 新 Express 先接入测试白名单账号/单乡镇只读验证，再开启少量写业务（例如隐患登记/巡查提交）走 PG+Outbox；每步核对 PG 记录数、Outbox `done`、飞书目标记录与对账脚本。
3. 按业务域逐批扩大（先隐患、再巡查、再培训/附件），每批观察 24h 无重复/无死信增长后再扩下一批。
4. 全量切换后旧 H5 只保留只读或下线（需另行审批）；不允许旧 Worker 与新 Express 双写。

### 6.3 回滚（拟）

- 新 Express 异常时：停止新流量入口（不影响既有 PG 已提交数据）；旧 H5 是否重新开启写入口必须由业务/安全审批，且只可在确认旧写入不会与新 PG 已迁移数据冲突后、按 WP-E 对账结果处理；**默认不自动恢复旧飞书直写**，避免数据分叉。
- PG 迁移回滚：使用 FIX06/FIX07 隔离演练验证的 `run-migrations.cjs` down 与备份恢复流程；生产回滚前先只读备份、保留 Outbox/迁移账本、禁止删除失败记录。
- 飞书同步失败：不回滚 PG；修复测试租户/凭据后由 Worker 重试或按 runbook 人工重放，核对 `external_record_map`。

## 7. 状态清单

| 检查项 | 状态 |
| --- | --- |
| 旧 H5/Worker 飞书写入调用清单（只读盘点） | PASS |
| 新旧架构映射表 | PASS（含 1 项作废路由缺口，业务规则未擅自修改） |
| 旧写入入口安全收口实现（独立副本）及单测 | PASS（Mock/单测，非线上） |
| 真实飞书测试租户联调（单向同步/重复/失败/对账） | EXTERNAL_BLOCKED |
| 腾讯云线上旧 Worker 实际关闭/部署/配置修改 | EXTERNAL_APPROVAL_REQUIRED（本轮未做，严格遵守边界） |
| 线上旧 Worker 修改/停用生产状态 | NOT_VERIFIED（线上只读检查显示旧直写仍在，生产 NOT_READY） |

