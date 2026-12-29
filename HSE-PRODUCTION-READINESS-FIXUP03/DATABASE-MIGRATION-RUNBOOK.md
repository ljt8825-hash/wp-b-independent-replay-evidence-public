# DATABASE-MIGRATION-RUNBOOK.md

> 仅生产迁移准备与命令清单；**不授权执行，未在生产执行任何 SQL**。生产迁移必须由用户另行授权，并由 DBA 按本手册在审批窗口执行。

## 1. 迁移文件与现状

候选代码 `server/db/migrations/` 当前包含：
- `001_r03_core_tables.sql`
- `005_r04_t0b_pkg4_attachment_gc.sql`
- `006_r04_dual_deploy_audit_table.sql`
- `007_r04_legacy_migration_ledger.sql`
- `008_r04_legacy_batch_partial_status.sql`
- `009_r04_legacy_batch_status_width.sql`
- `010_r04_mobile_v1_operations.sql`
- `run-migrations.cjs`、`schema-contract.json`

本机隔离库历史已应用 7 条：`001、005、006、007、008、009、010`（sha256 记录见 `evidence/wp-d/compare-migrations-source.txt`）。

### 关键推进约束（BLOCKER / DBA_DECISION_REQUIRED）

- `server/db/migrations/run-migrations.cjs` 明确 fail-closed：只允许 `test_*` 或 `*_test` 库，拒绝 `safety_dashboard` 等生产库名（见 `assertSafeTestDatabaseName`）。
- `server/scripts/r04-legacy-migration.cjs` 同样只允许 `test_*` / `*_test` 隔离库（见 `assertSafeDb`）。
- **禁止通过改生产库名、改库名前缀或绕过 guard 来执行这两个脚本。**
- 生产结构迁移可选路径（须 DBA/研发书面决策并演练）：
  A. 由 DBA 使用受控 `psql`，按已审批文件顺序逐文件在事务中执行 SQL，并同步写入 `public.schema_migrations`（version/name/sha256/execution_ms/applied_at），执行前在隔离恢复库预演并核对；或
  B. 新增经独立验收的生产迁移包装器/模式（不在本轮范围；若采用需进入下一轮代码与测试）。
- 首次生产上线若基础表不存在，可由 DBA 按 `001` 起逐文件人工受控执行；若生产已有历史 schema，必须先用只读盘点确认实际 `schema_migrations` 与表结构，严禁盲目重跑 `001` 或假设 clean install。

## 2. 迁移前检查清单

- [ ] 上线窗口、业务冻结、DBA/业务/用户批准已书面记录。
- [ ] WP-C 生产只读盘点完成（实际版本、部署目录、环境变量名称、schema 现状、连接数预算）。
- [ ] 生产全量备份完成：exit 0、大小/SHA256/TOC 已记录；见 `BACKUP-RESTORE-ROLLBACK.md`。
- [ ] 在隔离恢复实例完成生产备份恢复演练与对象/行数/账本/Outbox 核对。
- [ ] 确认待执行 migration 文件清单、每个文件 SHA256 与本候选一致；无未审批 SQL。
- [ ] 明确历史数据迁移范围、输入文件、批次 ID、员工编码映射规则、失败隔离处置人。
- [ ] 已停旧入口写入/冻结；旧 Worker 状态和停用条件已确认。
- [ ] 无生产凭据用于测试；所有命令日志脱敏，不打印密码/连接串/身份证号。

## 3. 生产结构迁移步骤（获授权后执行）

> 以下为受控人工流程；命令中的库名/连接参数由 DBA 从密钥管理注入，不写入命令行历史。禁止在生产数据库上运行任何 `--dry-run`/测试脚本试错。

1. **只读基线**：记录当前数据库版本、`schema_migrations` 列表、关键表行数与状态分布、Outbox 计数、迁移账本计数，保存到受控日志。
2. **备份与校验**：完成全量备份并通过隔离恢复实例验证。
3. **逐文件执行**（推荐每个文件显式事务 + 锁超时；由 DBA 审核每个 SQL 文件头尾是否有自带事务；若文件内含 `BEGIN/COMMIT`，不要在外层重复嵌套，按文件实际内容执行）：

```bash
# 示例模板；执行前由 DBA 审核 SQL 文件是否自带事务与幂等性
psql -X -v ON_ERROR_STOP=1 --echo-errors -d "$PROD_DB_NAME" \
  -c "SET lock_timeout='5s'; SET statement_timeout='300s';" \
  -f server/db/migrations/001_r03_core_tables.sql
```

4. **写入迁移账本**：按 `run-migrations.cjs` 约定在 `public.schema_migrations` 写入/核对 `version,name,sha256`（sha256 为对应 SQL 文件内容 SHA256）；不要伪造已执行记录，若某文件已执行但账本缺失，先核对对象是否存在并由 DBA 决定补记或停止。
5. **结构复核**：对照 `schema-contract.json` 与恢复库对比表/列/索引/约束/序列/外键，确认无缺失、无多对象、无错误默认值。
6. 每步记录开始/结束时间、exit code、日志摘要；任何失败立即停止并保留日志，不跳过。

## 4. 历史数据迁移步骤（获授权后执行）

当前历史迁移脚本硬性仅允许测试库，**生产需 DBA/研发按审批方案执行受控迁移流程或先完成生产迁移包装器**。业务规则不变：

1. 在隔离库用脱敏/合成或经批准样本 `--dry-run` 预演，核对输入总量、entity 分布、失败行、对账表。
2. 生产正式迁移前再次确认输入文件 SHA256 与行数；使用唯一 `batch-id`，开启断点记录；禁止边迁移边修改输入。
3. 规则：已存在 PG 记录只允许 `active -> voided` 单向状态补充；`voided` 绝不因历史 active/缺失状态复活；不覆盖业务字段；未知状态 fail-closed 进入失败隔离，人工逐条复核，不自动跳过。
4. 迁移只写 PG 与迁移账本/审计/Outbox；飞书仅作为异步展示副本，不得从飞书反向覆盖 PG。
5. 批次结束后执行对账：`mapped + orphan + failed` 与输入总量一致；`failed_count` 逐条有处置记录；`pg_sync_outbox` 无重复事件；`sys_operation_log` 无重复生命周期审计。
6. 对关键表做行数/状态分布/修订号对比，任何差异阻断放量。

## 5. 迁移后核验 SQL（只读）

```sql
-- 只读会话
BEGIN READ ONLY;
SELECT version, name, sha256, applied_at FROM public.schema_migrations ORDER BY version;
SELECT 'training_activity_records' AS t, record_status, count(*) FROM public.training_activity_records GROUP BY record_status ORDER BY 1,2;
SELECT status, event_type, count(*) FROM public.pg_sync_outbox GROUP BY 1,2 ORDER BY 1,2;
SELECT status, count(*) FROM public.legacy_migration_batches GROUP BY 1 ORDER BY 1;
SELECT count(*) AS records FROM public.legacy_migration_records;
SELECT count(*) AS failures FROM public.legacy_migration_failures;
SELECT column_name, data_type, is_nullable FROM information_schema.columns
 WHERE table_schema='public' AND table_name='training_activity_records' ORDER BY ordinal_position;
COMMIT;
```

## 6. 迁移失败与回滚路径

详见 `BACKUP-RESTORE-ROLLBACK.md` 第 5 节。核心原则：
- 失败立即停批、保留原始日志/账本/失败隔离，不删除证据、不跳过检查。
- 未提交事务回滚后可修复重跑；已提交结构增量不自动 DROP；优先按审批前向修复。
- 历史迁移部分错误优先停止 Worker → 定位批次 → 经审批补偿脚本/人工核对 → 对账修复展示副本；不得以简单反向 SQL 当可靠回滚。
- 整库恢复为最后手段，必须停 API/Worker、保留故障现场、按生产演练步骤恢复发布前备份并书面对账丢失数据，经 DBA+业务+用户批准。

## 7. 生产冒烟与放量前条件

- `/api/health` 返回 200 且 database connected；核心只读查询/登录/权限校验正常；员工身份绑定、作废入口（如首批启用）在隔离预演通过。
- 关键表行数、作废分布、迁移账本、Outbox 积压/死信与基线核对通过。
- 明确首批范围；未启用功能（真实飞书同步/COS 附件/微信正式 AppID/历史全量迁移）必须安全关闭或后置，不得假装可用。
- 放量后观察错误率、403/401、Outbox dead、连接池、磁盘；异常触发回滚决策树。

## 8. 当前状态

- 生产迁移：**NOT_EXECUTED / EXTERNAL_APPROVAL_REQUIRED**
- 生产迁移自动化入口：**BLOCKER / DBA_DECISION_REQUIRED**（脚本仅测试库 fail-closed；需 DBA 受控 SQL 方案或后续生产包装器）
- 历史迁移规则：本机合成真实 PG 7/7 通过；生产真实数据未验证。