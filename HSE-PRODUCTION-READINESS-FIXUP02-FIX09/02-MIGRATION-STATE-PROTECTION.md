# 02 历史迁移作废状态保护修复（WP-B，P0）

## 1. 根因与影响

FIX08 `r04-legacy-migration.cjs` 的 `applyFormalActivity` 将缺失状态字段的旧记录默认解析为 `active`，随后 `INSERT ... ON CONFLICT (client_request_id) DO UPDATE SET record_status = EXCLUDED.record_status, ...`：

1. 正式 PG 已为 `voided` 的业务记录，重复迁移/重放一条“缺失状态”的旧数据会被静默复活为 `active`；
2. 同一迁移重复执行会用旧来源字段无条件覆盖正式表所有业务字段（状态、月份、乡镇、提交人等），丢失上线后的业务修改与审计依据；
3. `active -> voided` 状态变更没有 `sync_revision`、Outbox 和审计记录，展示副本可能停留在旧状态。

这是 **P0 正式业务数据状态错误风险**，上线前必须关闭。

## 2. 修复后的状态语义与更新策略

| 历史来源状态 | 正式 PG 不存在 | 正式 PG 已 `voided` | 正式 PG 已 `active` |
| --- | --- | --- | --- |
| 明确有效（`active/valid/有效`） | 首次导入 `active` | **保持 `voided`，禁止静默复活**；写一次 `preserved_voided_on_explicit_active` 审计 | 不覆盖业务字段，`unchanged` |
| 明确作废（`voided/已作废`） | 首次导入 `voided` | `unchanged_voided`，幂等 | **单向作废**：`active -> voided`，`sync_revision+1`，同事务写 1 条 `void` Outbox，写 1 条审计；重复/新批次重放不再变化 |
| 来源缺失状态字段 | 首次导入默认 `active`（仅新行） | **保持 `voided`**；写一次 `preserved_voided_on_missing_status` 审计 | 不覆盖业务字段，`unchanged` |
| 未知/非法状态 | **fail-closed**，不写业务行，进入失败隔离（`INVALID_RECORD_STATUS`） | 同左，原状态不变 | 同左，原状态不变 |

补充规则：

- 对已存在正式记录，迁移**不再无条件覆盖任何业务字段**（`batch_no`、`activity_kind`、`state_code`、提交人、乡镇、月份、备注、首次 `migration_batch_id` 全部保持正式表当前值）；唯一允许的业务变更是有明确作废来源时的单向 `active -> voided`。
- 同一业务主键并发迁移：在事务内对 `legacy:<source>:<entity>:<legacyId>` 执行 `pg_advisory_xact_lock(hashtextextended(...))`，再加 `SELECT ... FOR UPDATE`，串行化同键迁移；插入使用 `ON CONFLICT (client_request_id) DO NOTHING`，异常并发返回 `MIGRATION_CONCURRENT_CONFLICT` 而不是重复建行。
- 审计写入 `public.sys_operation_log`（`module='legacy_migration'`），按 `legacyKey + event` 去重；重复迁移、同一批次重跑、新批次重放都不产生重复审计。
- Outbox 仅在 `active -> voided` 真实状态变更时插入 1 次；事务内 `sync_revision` 递增与业务行更新、Outbox、审计同提交。
- 迁移账本 `legacy_migration_records` 在已存在记录路径同样回写 `mapped` 与 `target_pg_id`，保证重复迁移后对账仍成立。

修改文件：`server/scripts/r04-legacy-migration.cjs`；同步更新 `server/__tests__/fix08-wp-g-fixes.unit.test.js`。未新增依赖、未改变迁移 CLI 参数契约。

## 3. 真实 PostgreSQL 测试（非 Mock）

测试脚本：`tools/fixup02-wp-b-migration-state-pg.cjs`；数据库：`127.0.0.1:5433/hse_fixup02_test`；仅合成数据；原始日志与查询快照在 `evidence/wp-b/`。

### 结果：7/7 PASS

1. **PG 已有 `voided` + 来源缺失状态字段 + 重复迁移/新批次重放**：仍为 `voided`，`sync_revision=1`，Outbox=0，保留审计事件各仅 1 条，账本 `mapped` 且 `target_pg_id` 指向原记录。
2. **PG 已有 `voided` + 来源显式 `active`**：仍为 `voided`（不复活），`sync_revision=1`，Outbox=0；`preserved_voided_on_explicit_active` 审计跨两次新批次仅 1 条。
3. **PG 已有 `active` + 来源显式 `voided`**：`active -> voided`，`sync_revision 1 -> 2`，Outbox 仅 1 条 `void`（`sync_revision=2`、payload `recordStatus=voided`），`active_to_voided` 审计 1 条；同批次重跑 `alreadyCompleted=true`，新批次重放后仍仅 1 条 Outbox、1 条审计。
4. **未知状态 `archived`**：批次 `completed_with_errors`、`reconciled=true`；正式业务表无该行、Outbox=0、审计=0，失败隔离记录 `INVALID_RECORD_STATUS`，账本保持 `staged`、`target_pg_id=NULL`。
5. **中断恢复**：`--fail-after 2` exit 1，批次 `failed`、`checkpoint_line=2`、仅 2 条业务行；`--resume` exit 0，4 条合成记录状态分别为 `active/voided/active/active`，全部 `mapped`，审计 4 条、Outbox 0。
6. **同一任务重复执行 + 新批次重放**：同批次重跑 `alreadyCompleted=true`；新批次重放后状态与 `sync_revision` 指纹完全一致，业务 4 行、审计仍 4 条、Outbox 0，无重复。
7. **同一业务主键并发迁移**：两个独立 Node 进程、不同批次同时迁移同一新记录；exit 均为 0；正式业务表仅 1 行、审计仅 1 条 `imported_active`、Outbox=0、账本仅 1 行。

### 关键修复前后真实 PG 查询对照

以场景 1/2/3 为例（完整前后 JSON 见 `evidence/wp-b/wp-b-migration-state-protection-pg.json` 与 `wp-b-final-pg-query-results.json`）：

| 场景 | 修复前预期行为 | 修复后实测（真实 PG 查询） |
| --- | --- | --- |
| `voided` + 缺失状态重复迁移 | `record_status` 被覆盖为 `active` | `record_status=voided`，`sync_revision=1`，Outbox=0，审计 `preserved_voided_on_missing_status` ×1 |
| `voided` + 显式 `active` | 被覆盖为 `active` | `record_status=voided`，`sync_revision=1`，Outbox=0，审计 `preserved_voided_on_explicit_active` ×1 |
| `active` + 显式 `voided` | 状态变 `voided` 但无 Outbox/审计/版本递增 | `record_status=voided`，`sync_revision=2`，Outbox `void` ×1，审计 `active_to_voided` ×1 |

最终真实 PG 快照（脚本退出时直接查询 `hse_fixup02_test`）：`training_activity_records` 中合成迁移记录 10 行（含 3 条作废）、迁移生命周期审计 16 条、状态变更 Outbox 1 条；无重复或错误状态事件。

## 4. 回归与失败日志保留

- 专项 Jest：`fix08-wp-g-fixes.unit.test.js` + `r04-legacy-feishu-write-guard.unit.test.js`，**2 suites / 9 tests PASS**（`evidence/wp-b/jest-wp-b-targeted.json`）。
- 首次运行失败日志保留：`evidence/wp-b-run1-failed/`（SQL 参数 `$1` 类型推断错误）；`evidence/wp-b-run2-failed/`（仅测试断言字符串/数字类型比较，非代码缺陷）。修复后正式结果在 `evidence/wp-b/`。
