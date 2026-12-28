# 03 · WP-C：生产 PG Schema 只读核验准备

**工作线状态：`EXTERNAL_BLOCKED`（无生产只读账号，未连接生产库） / 生产 Schema 核验结果 `NOT_VERIFIED`；只读 SQL 包与使用说明已交付，静态安全审计 8/8 通过 + 隔离库 dry-run exit 0**

## 1. 交付物

| 交付物 | 位置（仓库/证据） | 说明 |
| --- | --- | --- |
| 生产只读核验 SQL | `server/db/audit/sprint07-prod-schema-readonly-check.sql`；证据副本 `evidence/wp-c/sprint07-prod-schema-readonly-check.sql` | 366 行；仅 `BEGIN TRANSACTION READ ONLY;` + `SELECT/WITH` + `ROLLBACK;`；含 0-10/12 段与默认注释的可选块 O1-O3 |
| 使用说明/分类口径 | `server/db/audit/sprint07-prod-schema-readonly-check.README.md`；证据副本 `evidence/wp-c/...README.md` | 含执行命令、权限前提、各段检查内容、五类分类处置、已知差异、解除条件 |
| 静态安全审计 | `evidence/wp-c/readonly-sql-static-check.json` / `.log` | 8/8 PASS |
| 隔离库 dry-run 日志 | `evidence/wp-c/readonly-sql-dryrun-isolated-db.log` | 在 F 盘隔离 PG 17（127.0.0.1:5433，库 `test_sprint07_wpc_01`，先应用 001-010）运行，exit=0，588 行输出 |
| Sprint-06 表列盘点参考 | `evidence/wp-c/code-table-inventory-sprint06-reference.json` | Sprint-06 静态盘点（hazards 41 列/22 文件/101 引用；gir 33 列/24 文件/78 引用；旧库缺列清单）供生产差异解读 |

## 2. SQL 检查范围（对应任务书 WP-C）

| SQL 段 | 覆盖内容 |
| --- | --- |
| 0 | `current_database/current_user/version/transaction_read_only/now` 会话确认（`transaction_read_only` 必须为 `on`） |
| 1 | 001-010 涉及 14 张表存在性（training_activity_records、employee_induction_records、wechat_user_bindings、biz_attachments、pg_sync_outbox、external_record_map、sys_operation_log、attachment_storage_gc_tasks、legacy_migration_batches/records/failures、hazards、grid_inspection_records、mobile_dispatch_tasks），分类 `COMPATIBLE`/`NEEDS_MIGRATION` |
| 2 | `public` 全部表列：`data_type`、`character_maximum_length`、`numeric_precision`、`is_nullable`、`column_default`、`ordinal_position` |
| 3 | `pg_constraint`：主键/外键/唯一/CHECK 约束及 `validated` 状态 |
| 4 | `pg_indexes`：全部普通/唯一/部分索引定义（含 WHERE 谓词） |
| 5 | 010 期望 31 列逐列比对（期望类型/长度/可空性 vs 实际），输出 `COMPATIBLE`/`NEEDS_MIGRATION`/`BUSINESS_CONFIRMATION_REQUIRED` |
| 6 | 010 期望 11 个索引存在性及归属表校验 |
| 7 | 关键字段核验：`hazards.township`、`hazards.location`、`hazards.review_result`、`hazards.category`、`hazards.status`、`hazards.is_deleted`、`hazards.deleted_at`、`hazards.client_request_id`、`grid_inspection_records.town/client_request_id/submitter_employee_id`、`mobile_dispatch_tasks.record_type/status`、`employee.id/name/employee_code`、`training_activity_records.town`、`wechat_user_bindings.employee_id`、`biz_attachments.biz_type`、`pg_sync_outbox.status`、`sys_operation_log.action`、`schema_migrations.version` |
| 8 | `hazardService.ensureTables()` 与正式迁移差异：14 个运行期新增列（`related_risk_id`、`risk_level`、`finder_id`、`responsible_id`、`corrector_id`、`hazard_type`、`location`、`grid_id`、`rectification`、`reviewer_id`、`rectify_date`、`review_date`、`review_result`、`deadline_days`）与两张运行期建表（`hazard_attachments`、`hazard_versions`）逐项分类 |
| 9 | `schema_migrations` 存在性与列结构（仅系统目录查询；不直接 SELECT 缺失表导致事务报错） |
| 10 | 010 来源账本 `migration_010_created_objects` 存在性（Sprint-07 WP-A 新增；旧版 010 已执行库无此表 → 提示需业务确认） |
| 12 | 生产只读核验状态占位（固定输出 `NOT_VERIFIED`） |
| O1-O3（默认逐行注释） | 账本版本行（`SELECT version,name,applied_at FROM public.schema_migrations`）、hazards 关键列空值计数、010 来源账本对象清单——确认表存在并获授权后单独取消注释执行 |

## 3. 安全要求核对

| 安全要求 | 核对结果 | 证据 |
| --- | --- | --- |
| 只读 | 文件显式 `BEGIN TRANSACTION READ ONLY`，仅 `SELECT/WITH`，末尾 `ROLLBACK` | `readonly-sql-static-check.json` C01/C03/C04 |
| 不包含 DDL | 非注释/字符串去噪后无 `CREATE/ALTER/DROP/TRUNCATE` 等 | C02 |
| 不包含 DML | 无 `INSERT/UPDATE/DELETE/MERGE` | C02 |
| 不修改数据库配置 | 无 `SET/RESET/ALTER SYSTEM` 等 | C02 |
| 不执行迁移 | 无 `DO/CALL/COPY/EXECUTE` 等 | C02 |
| 不写入临时业务表 | 无 `CREATE TEMP/TEMPORARY`、无 `SELECT ... INTO` | C05/C06 |
| 覆盖要求范围 | 001-010 表、hazards/gird/mobile_dispatch_tasks/员工/培训/微信绑定/附件/Outbox/审计、township/location/review_result、类型/长度/默认值/可空、约束/索引、账本、ensureTables 差异 | C07/C08 与 SQL 段落 |
| 输出五类差异分类 | `COMPATIBLE` / `NEEDS_MIGRATION` / `BUSINESS_CONFIRMATION_REQUIRED` / `BLOCKED` / `NOT_VERIFIED` | C08；`BLOCKED` 置于关键字段说明（旧 hazards 缺 township 阻断 010）与 README 处置口径 |
| 无生产只读账号时只交付脚本和说明 | 未连接生产、未尝试生产写操作；生产状态 `EXTERNAL_BLOCKED` / `NOT_VERIFIED` | 全程无生产连接；`code-table-inventory` 仅为 Sprint-06 静态参考 |

## 4. 隔离库 dry-run 结果说明（非生产）

- 环境：`F:\hse-sprint07\pgdata`（PostgreSQL 17，`127.0.0.1:5433`，trust 认证）；测试库 `test_sprint07_wpc_01` 由 stub `users`/`employee` + `runner.applyUp` 001、005、006、007、008、009、010 建立。
- 运行命令：`psql -X -h 127.0.0.1 -p 5433 -U postgres -d test_sprint07_wpc_01 -v ON_ERROR_STOP=1 -P pager=off -f server/db/audit/sprint07-prod-schema-readonly-check.sql`，exit=0，588 行输出。
- 结果要点（说明 SQL 可执行且能输出差异分类）：010 期望 31 列与 11 索引在干净迁移库上为 `COMPATIBLE`；`ensureTables()` 运行期列在仅应用 001-010 的库上为 `NEEDS_MIGRATION`（除 `location`/`review_result` 因长度定义不同标 `BUSINESS_CONFIRMATION_REQUIRED`）；`migration_010_created_objects` 在该 dry-run 库不存在（该库应用的是 Sprint-06 旧版 010，尚未含 WP-A 账本）→ 输出 `NOT_VERIFIED`，符合预期。
- 该 dry-run 使用的是 Sprint-06 旧版 010 迁移文件（WP-C 工作线独立于 WP-A 基线）；在最终候选合并 WP-A 后，新库应用 010 将创建来源账本表，生产库是否存在该表需由第 10 段实测判定。

## 5. 关键已知差异与生产核验解读（待实测回填）

1. `hazards.location`：010 为 `varchar(128)`，`hazardService.ensureTables()` 运行期 `ADD COLUMN IF NOT EXISTS location VARCHAR(255)`；生产实际 128→`COMPATIBLE`，255 或其它→`BUSINESS_CONFIRMATION_REQUIRED`，缺失→`NEEDS_MIGRATION`。
2. `hazards.review_result`：010 为 `varchar(24)`，`ensureTables()` 为 `varchar(32)`；同上。
3. 旧 `hazards` 无 `township`：第 7 段说明标注 `BLOCKED`（010 的 `idx_hazards_township` 依赖），需先补齐历史结构或走业务确认，不得直接执行 010。
4. `ensureTables()` 运行期新增但 001-010 未定义：`related_risk_id`、`risk_level`、`finder_id`、`responsible_id`、`corrector_id`、`hazard_type`、`grid_id`、`rectification`、`reviewer_id`、`rectify_date`、`review_date`、`deadline_days` 以及表 `hazard_attachments`、`hazard_versions`；生产缺失分类 `NEEDS_MIGRATION`；存在分类 `BUSINESS_CONFIRMATION_REQUIRED`（未纳入正式迁移定义）。
5. 旧 `sql/unified_schema.sql` 口径：`hazards.township 32 / category 32 / status 16` 与 010 的 `64 / 64 / 24` 不同；实际生产按第 2/5/7 段实测，不一致记 `BUSINESS_CONFIRMATION_REQUIRED`。
6. 旧版 010 已执行但无来源账本：第 10 段 `provenance_table_exists=false` 且 `schema_migrations` 含 010 → `BUSINESS_CONFIRMATION_REQUIRED`；此时不得用 WP-A 回滚脚本回滚（脚本 fail-closed 拒绝）。

## 6. 状态与解除条件

- 本轮无生产只读账号 → 生产只读核验 `EXTERNAL_BLOCKED`，生产 Schema 结果 `NOT_VERIFIED`；未尝试任何生产写操作。
- 解除条件：运维创建仅 `SELECT` 权限的生产只读账号并授权后，按 README 第 2 节命令在只读会话执行 SQL，回传完整结果日志并按第 3 节分类处置；任何 `NEEDS_MIGRATION`/`BLOCKED` 需单独迁移方案与审批（`EXTERNAL_APPROVAL_REQUIRED`），本轮不执行。