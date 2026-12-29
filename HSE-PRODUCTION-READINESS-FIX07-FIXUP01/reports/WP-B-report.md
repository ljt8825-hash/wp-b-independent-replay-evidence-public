# WP-B 专项报告：培训作废接口缺口与契约审计门禁（FIXUP01）

## 1. 结论

- 旧系统作废语义核实：**已确认**（旧 `training.js` 在重传/替换旧记录时将原记录更新为“已作废”，是必须保留的业务能力；FIX07 映射矩阵 `activity-void` 为 `LEGACY_UNMOUNTED_V1_MISSING`）。
- 等价 Service 检查：**已有** `server/services/activityService.js` 的 `voidActivityWithOutbox` / `voidActivityInTx`（行锁 `FOR UPDATE`、`record_status='active'` 状态校验、`hse:mobile:activity:review` 权限、乡镇范围校验、同事务 `pg_sync_outbox` void + `sync_revision+1`、审计字段），但 FIX07 时无 HTTP 路由暴露。
- 候选代码实际修复：**PASS**（新增真实路由 `POST /api/mobile/v1/activities/:id/void`，复用既有 Service；不是空接口）。
- 契约审计 `cutover_ready`：**PASS**（修正为同时要求迁移矩阵无必需业务路由缺口，且 summary 计数与 routes 实际一致；缺口/不一致时 `cutover_ready=false`）。
- 未擅自改变业务规则：作废后的三级教育回滚/撤销策略、非全局角色 GBD-16 授权、旧“重传自动置旧记录作废”的后续联动策略仍保留业务裁决；新路由对非全局角色沿用既有 Service fail-closed（`BUSINESS_DECISION_REQUIRED`）。相关生产启用审批：**EXTERNAL_APPROVAL_REQUIRED / 业务裁决未完成**。

## 2. 代码修改

1. `server/routes/mobileV1Activities.js`
   - 新增 `POST /api/mobile/v1/activities/:id/void`：
     - 401：缺少 `req.user` / `req.actor`；
     - 403：角色权限不含 `hse:mobile:activity:review`（先于 DB 查询拒绝）；
     - 调用 `voidActivityWithOutbox({ dbPool, actor: {...req.actor, role, permissions}, activityId: req.params.id, voidReason: body.voidReason ?? body.reason })`；
     - 400 `INVALID_ACTIVITY_ID`、404 `ACTIVITY_NOT_FOUND`、409 `ACTIVITY_ALREADY_VOIDED` 等由既有 Service 校验映射返回；
     - 200 返回 `voided/activity/syncRevision/outbox`。
2. `server/config/legacyToV1MigrationMatrix.json`
   - `activity-void`：`v1Exists=true`、`targetRouteIsProposal=false`、`v1RouterFile=server/routes/mobileV1Activities.js`、`v1Evidence=...:48`、`mappingStatus=V1_AVAILABLE`；更新 notes 记录复用 Service 的安全边界及未决业务裁决。
   - summary：`v1Available=24`、`v1Missing=0`。
3. `server/scripts/audit-miniprogram-mobile-calls.cjs`
   - 新增 `collectMigrationMatrixGaps(rootDir)`：逐条核验迁移矩阵，`v1Exists!==true` 或 `targetRouteIsProposal!==false` 或 `mappingStatus!=='V1_AVAILABLE'` 即列为缺口；校验 summary.total/v1Available/v1Missing 与 routes 实际一致；矩阵 JSON 解析失败 fail-closed。
   - 审计报告 schema 升为 `hse.miniprogram-mobile-contract-audit.v4`，新增 `migration_matrix_found/total/v1_available/v1_missing/gaps/consistency_issues/ok`；`cutover_ready` 增加 `migrationMatrixOk` 条件。
   - 新增解包 `buildApiUrl(...)`（配合 WP-A）并识别 `voidActivityWithOutbox` 业务调用，避免新增包装/新路由导致调用计数漏报或误判无业务处理。
4. 测试同步：`r04-t1-legacy-v1-matrix-contract.unit.test.js` 更新 `activity-void` 期望为已挂载；`r04-t4-miniprogram-mock-wx.unit.test.js` 配合 WP-A；`t3-schema-compat-audit.json` 因新增 3 个单测 JS 文件 `scannedJsFiles 1091→1094` 同步快照。

## 3. 测试证据

| 证据 | 结果 |
| --- | --- |
| `evidence/fixup01-activity-void-route.unit.test.js`（含于 8-suite batch run2） | PASS（管理员成功作废 200 + FOR UPDATE + `record_status=voided` + `sync_revision+1` + Outbox void；401/403 且不连库；400/404/409；Outbox 写入失败整体 ROLLBACK、无 COMMIT） |
| `evidence/fixup01-activity-void-audit.unit.test.js` | PASS（矩阵缺口阻断；v1Exists=true 但提议/非 V1_AVAILABLE 仍阻断；summary 不一致阻断；真实仓库 24/24 可用、cutover_ready=true） |
| `evidence/wp-b/wp-b-contract-audit-worktree.json`（CLI 实跑） | exit=0；`cutover_ready=true`；Express v1 路由 36；v1 调用行 56；distinct paths 33；non_v1=0；unmatched=0；`migration_matrix_gaps=[]`；`migration_matrix_ok=true` |
| `evidence/fixup01-related-suite2-run1.log`（首次失败保留） | `wps-reverse-write-hard-ban` 快照 `scannedJsFiles` 1091 vs 1094 失败；同步快照后 run2 通过 |
| `evidence/fixup01-related-suite2-run2.log/.json` | 5 suites / 97 tests PASS，exit=0（含 T3 SQL 零漂移、r04-t0a、员工状态、幂等指纹、r03 活动闭环） |

## 4. 业务语义与未决事项

- 确认旧 `training.js` 的作废是“旧记录被替换后置为已作废”，对应新架构应写入 PG `training_activity_records.record_status='voided'` 并通过 Outbox 同步只读飞书副本；新路由复用既有 Service 即实现该数据状态与 Outbox 事件。
- 现有 v1 `submitTraining` 在重传携带 `originRecordId` 时仍只记录 `origin_activity_id` 关联，未自动调用作废；该“重传自动置旧记录作废”的联动是否放行、由谁授权、与三级教育回滚如何联动属于 GBD-06/15/16 业务裁决，本轮未擅自修改。
- 非全局审核角色（含乡镇范围）调用新路由会按既有 Service 策略返回 `BUSINESS_DECISION_REQUIRED`，需业务确认 `allowedTowns` 配置后再启用。
- 未在真实 PG 上执行新路由端到端写入（单元测试为 Mock PG）；FIX08 本机隔离 PG 联调时补测。