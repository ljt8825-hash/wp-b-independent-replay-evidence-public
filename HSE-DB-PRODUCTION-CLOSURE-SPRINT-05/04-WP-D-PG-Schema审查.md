# WP-D：生产 PostgreSQL Schema 只读兼容性审查

- 状态：`NOT_VERIFIED`（生产实际 Schema 兼容性）
- 审查方式：严格静态代码/迁移盘点 + 隔离测试库只读查询；**未连接生产库，未执行任何生产 DDL/DML/migration/备份恢复**。
- 阻断原因：当前环境无生产只读数据库连接/凭据（环境变量中无 PG/DB/DATABASE/TENCENT 生产配置；仅本机隔离 PostgreSQL 17）。

## 已静态盘点

### 迁移与账本

- 版本化迁移目录：`server/db/migrations/`
  - `001_r03_core_tables.sql`
  - `005_r04_t0b_pkg4_attachment_gc.sql`
  - `006_r04_dual_deploy_audit_table.sql`
  - `007_r04_legacy_migration_ledger.sql`
  - `008_r04_legacy_batch_partial_status.sql`
  - `009_r04_legacy_batch_status_width.sql`
  - `010_r04_mobile_v1_operations.sql`
- 执行器：`server/db/migrations/run-migrations.cjs`
  - 强制目标库名匹配 `^test_.*` 或 `.*_test$` 且不得为 `safety_dashboard`，连接后二次核对 `current_database()`；按版本 SHA256 核对已应用迁移，单迁移事务+advisory lock，支持 `--dry-run`、`--down <ver>`、`--status`。
  - **fail-closed 结论：该执行器不能直接用于生产库**；生产若要执行 DDL 需另行走经审批的受控流程，本轮无权也不应执行。
- 回滚脚本：`001/005/006/007/008/009` 存在 `_down.sql`；**010 没有回滚脚本**（`rollback/` 目录无 `010_*_down.sql`），若 010 已执行需人工评审补偿回滚，不能用 `--down 010`。

### migration 010 内容与风险

`010_r04_mobile_v1_operations.sql`（114 行）：
- `CREATE TABLE IF NOT EXISTS public.hazards`（完整基础列）并 `ADD COLUMN IF NOT EXISTS` 21 个移动端字段；创建唯一部分索引 `ux_hazards_client_request_id` 及 `township/submitter/assignee` 索引。
- `CREATE TABLE IF NOT EXISTS public.grid_inspection_records`（完整基础列）并 `ADD COLUMN IF NOT EXISTS` 10 个移动端字段；创建 `ux_gir_client_request_id`、`submitter/town` 索引。
- `CREATE TABLE IF NOT EXISTS public.mobile_dispatch_tasks`（含 `record_type`、`status` CHECK 约束）及 4 个索引。
- 幂等性：表/列/索引均使用 `IF NOT EXISTS`，重复执行不会删除或覆盖数据；**未出现 DROP/TRUNCATE/DELETE/UPDATE/重命名**，不存在脚本直接误删、覆盖或重置正式数据的语句。
- 但存在兼容性未验证点：
  1. 若生产已存在同名 `hazards` / `grid_inspection_records`，010 只补列不改已有列类型/约束/默认值；无法静态证明生产现有列与代码期望类型完全一致（特别是 status/review 字段、jsonb 列、bigint 外键引用）。
  2. `mobile_dispatch_tasks` 的 `CHECK` 约束若生产已有同名表且定义不同，`CREATE TABLE IF NOT EXISTS` 不会修正差异。
  3. 010 **未创建训练业务表**（`training_activity_records`、`employee_induction_records`）和核心附件/Outbox 表（`biz_attachments`、`pg_sync_outbox`、`external_record_map`、`wechat_user_bindings`、`employee`、`users`）。这些依赖生产既有基础 Schema；`schema-contract.json` 版本 `R03-WP1-1.0.0`、`baseCommit=33c820a2ccca0a1d738546cfc0ade9da475c7cf3` 早于 Sprint-05，不能证明当前生产满足全部列要求。
  4. 010 未在 `schema-contract.json` 中声明 hazards/grid_inspection_records/mobile_dispatch_tasks 契约，需要补齐生产差异比对后再定论。
- 隔离测试库 `test_sprint05_outbox_01` 账本查询（`evidence/wp-d/wp-d-local-ledger-status.txt`）：已记录 `001/005/006/007/008`；010 未出现在该测试库 `schema_migrations` 账本中（测试夹具层另行执行；提示测试库初始化与正式迁移账本并非完全同源）。隔离库 8 个核心表存在计数=8（`wp-d-local-core-table-count.txt`），仅说明测试夹具可用，不代表生产。

### 旧 H5 影响分析

- 010 为新增/补列，不删除列、不修改已有列、不重命名表；静态上对旧 H5 读取旧字段无直接破坏。
- 风险在于旧 H5 若与小程序并发写同一 `hazards`/`grid_inspection_records`，010 新加的部分唯一索引/CHECK/默认值可能暴露旧数据冲突；需在生产只读元数据与历史数据抽样后确认。

## 交付结论

- 静态审查：完成（无破坏性 DDL 语句；010 幂等；缺 010 回滚脚本；训练/核心表依赖生产既有结构需核对）。
- 生产 Schema 实际兼容性：`NOT_VERIFIED`。
- 解除条件：提供生产只读账号（仅 SELECT 元数据/只读视图）或由有权限方导出 `information_schema`/`pg_indexes`/约束定义，执行只读差异比对；补齐 010 回滚方案与训练表基线确认后再评估迁移执行。

## 证据

- `evidence/wp-d/wp-d-local-ledger-status.txt`
- `evidence/wp-d/wp-d-local-core-table-count.txt`
- 代码位置：`server/db/migrations/010_r04_mobile_v1_operations.sql`、`run-migrations.cjs`、`schema-contract.json`