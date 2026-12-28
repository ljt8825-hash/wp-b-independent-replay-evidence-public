# 01 · WP-A 生产 PostgreSQL Schema 只读兼容性（含 migration 010 回滚/补偿）

**最终状态：`EXTERNAL_BLOCKED`（生产只读连接缺失）+ 本地隔离库验证 `PASS_WITH_GAPS`**
- 无生产 PG 只读连接/授权，**未确认生产 Schema 兼容性**，不声称生产兼容通过。
- 本地隔离库（PostgreSQL 17.10 @127.0.0.1，`test_sprint06_mig_01/02`，stub 库）完成了 010 的幂等性、脏数据 fail-closed、回滚/重放与 legacy 模拟验证。
- 未执行任何生产 DDL/DML；未执行生产 migration；未修改、清空、重置或覆盖任何生产数据库。

## 1. 迁移 001–010 及执行顺序审查

执行顺序由 `server/db/migrations/run-migrations.cjs` 驱动，仅执行存在文件的版本并记入 `schema_migrations` 账本（`--status` 查看）。隔离库实跑 001 → 005 → 006 → 007 → 008 → 009 → 010 全部 applied（`evidence/wp-a/run-mig-up-1.log`），二次 `--up` 返回 `[]`（幂等，`run-mig-up-2-idempotent.log`），`--status` ledgerCount=7（`run-mig-status.log`）。

| 版本 | 文件 | 创建/变更对象 | 说明 |
|---|---|---|---|
| 001 | `001_r03_core_tables.sql` | `training_activity_records`、`employee_induction_records`、`wechat_user_bindings`、`biz_attachments`、`pg_sync_outbox`、`external_record_map` + 索引 | R03 核心 6 表，含 `pg_sync_outbox` 租约索引 |
| 005 | `005_r04_t0b_pkg4_attachment_gc.sql` | `attachment_storage_gc_tasks` | 附件孤儿补偿任务表（唯一部分索引 + 租约） |
| 006 | `006_r04_dual_deploy_audit_table.sql` | `sys_operation_log` | 双底座部署审计表 |
| 007 | `007_r04_legacy_migration_ledger.sql` | `legacy_migration_batches`、`legacy_migration_records`、`legacy_migration_failures` | 历史数据迁移账本 |
| 008 | `008_r04_legacy_batch_partial_status.sql` | 扩 `legacy_migration_batches.status` 宽度以支持部分态 | 前置：已有 007 表 |
| 009 | `009_r04_legacy_batch_status_width_down.sql` | 状态列宽度调整 | 前置：008 |
| 010 | `010_r04_mobile_v1_operations.sql` | **`hazards`**（IF NOT EXISTS；ADD 20 列：`client_request_id/source/submitter_*/assigned_*/assign_note/assigned_at/rectify_note/rectify_photos/rectified_at/review_note/review_result/reviewer_employee_id/reviewed_at/patrol_record_id/ai_fill/deleted_at`；4 索引含 `ux_hazards_client_request_id` 唯一部分索引、`idx_hazards_township`）、**`grid_inspection_records`**（IF NOT EXISTS；ADD 11 列；3 索引）、**`mobile_dispatch_tasks`**（新建 18 列；4 索引含 `ux_mobile_dispatch_client_request_id`） | 单文件内顺序 DDL；本地实测为单事务原子（失败时无部分 DDL、账本无 010） |

回滚脚本：仓库已有 007/008/009 的前序回滚脚本位于 `server/db/migrations/rollback/`；本轮新增 **010 回滚/补偿脚本 `server/db/migrations/rollback/010_r04_mobile_v1_operations_down.sql`**（171 行，提交 `1064083`，合入最终候选）。

## 2. migration 010 专项风险审查

| 维度 | 审查结论 |
|---|---|
| 幂等性 | 所有建表/加列/索引均 `IF NOT EXISTS`；隔离库二次 `--up` 返回 `[]` 且快照一致（`schema-after-010.json` vs `schema-after-reup.json` 均 2647 bytes 同结构） |
| 依赖表及字段 | 010 依赖既有 `hazards.township` 以建 `idx_hazards_township`；若生产旧 `hazards` **没有 `township` 列**，010 会在该 CREATE INDEX 处失败（本地已实测 exit=1），但**整个 010 单事务原子回滚**（无部分 DDL、账本无 010）→ 属"失败即无副作用"，但会阻断迁移推进，**必须在正式迁移前用只读检查确认旧 hazards 有 township 列（或先补充 010 前置补齐）** |
| 索引与约束 | 4+3+4 个索引；唯一部分索引 `ux_hazards_client_request_id`、`ux_gir_client_request_id`、`ux_mobile_dispatch_client_request_id` 仅对非 NULL 生效，兼容旧行（旧行 NULL 不冲突）；`mobile_dispatch_tasks.record_type/status` CHECK 约束 |
| 外键关系 | 010 **未声明 FOREIGN KEY**（仅逻辑关联：`hazards.patrol_record_id`、`grid_inspection_records.hazard_id`、`mobile_dispatch_tasks.record_id`）；无级联删除风险，但引用完整性由应用层保证 |
| 事务边界 | 本地隔离库实测：010 失败时无残留部分对象（单事务）；回滚脚本自带 `BEGIN … COMMIT`，且在任何 DROP 前做数据检测与 `RAISE EXCEPTION` 整体中止 |
| 失败后恢复能力 | 失败自动整事务回滚；账本不记录 010，可重跑（需先解决 township 等前置）。010 已成功但需撤回时使用新回滚脚本；回滚后 `schema_migrations` 账本移除 010，可再次 `--up` 重放（隔离库 `run-mig-reup-after-down.log` 验证成功） |
| 数据删除/覆盖风险 | 010 不改写旧列类型、不做 UPDATE/DELETE；仅 `ADD COLUMN IF NOT EXISTS` 与建索引/建新表。遗留风险：若旧 `hazards` 已存在但列类型不同（如旧 `location`、`review_result` 宽度小于 010 预期），`IF NOT EXISTS` 不会改正旧列定义 → 应用写入可能失败/截断，属**潜在生产 Schema 差异，需只读检查确认** |

## 3. 回滚/补偿方案（`010_r04_mobile_v1_operations_down.sql`，fail-closed）

原则：**永不 DROP `hazards` / `grid_inspection_records` 表本体**；只撤 010 新增对象；发现任何可能丢数据的条件立即 `RAISE EXCEPTION` 并整体中止。

1. 数据检测（任一命中即中止，结构/数据/账本全部保留）：
   - `hazards` 010 新增列（`client_request_id/source/submitter_*/assigned_*/rectify_*/review_*/patrol_record_id/ai_fill/deleted_at` 等，jsonb 列判非空且非 `'[]'/'{}'`）中任一行有值；
   - `grid_inspection_records` 010 新增列中任一行有值；
   - `mobile_dispatch_tasks` 表存在且行数 > 0；
   - 目标对象不存在时按幂等跳过（`IF EXISTS`）。
2. 仅当检测全过（010 新增对象均为空壳）才执行：DROP 010 新增的 7 个索引（`ux_hazards_client_request_id`、`idx_hazards_township`、`idx_hazards_submitter`、`idx_hazards_assignee`、`ux_gir_client_request_id`、`idx_gir_submitter`、`idx_gir_town`）、DROP 010 对 `hazards` 新增的 20 列与对 `grid_inspection_records` 新增的 11 列（`DROP COLUMN IF EXISTS`，仅对空壳）、`DROP TABLE IF EXISTS public.mobile_dispatch_tasks`（其 4 个索引随表删除）；最后从 `schema_migrations` 删除 010 账本行。检测不通过时账本保留、不删除任何对象。
3. **补偿模式（检测不通过时的首选）**：脚本 `RAISE EXCEPTION` 提示改用「**保表保列补偿模式**」——回退应用代码 + 保留已加的增量 Schema（010 未改动旧列/旧数据，旧代码忽略新增可空列即可继续运行）；或经人工评审与备份后再处理。不存在"自动把已有数据回滚掉"的能力。
4. **不可逆操作与恢复办法**（如实说明，不伪造"可回滚"）：
   - 一旦 010 新增列/新表已有业务数据或 010 后旧列被新写入，**本脚本按设计拒绝回滚**（`RAISE EXCEPTION`）。此时不存在脚本级自动回滚，恢复只能：**优先前向修复**；确需撤回须由 DBA 先做全库逻辑备份（pg_dump / 快照），按业务确认后人工迁移数据再执行受控 SQL。这是明确的数据保留优先设计，不是自动回滚能力。
   - 010 本身对旧数据不改写，故"回滚 010"的逻辑代价仅限于 010 新增列/表内数据；旧数据本身不因 010 被覆盖。

隔离库验证证据（`evidence/wp-a/`）：
- 空壳：`run-mig-down-010-clean.log` → `rolled_back`；`run-mig-reup-after-down.log` 再 `--up` 成功；`schema-after-010-down.json` / `schema-after-reup.json`。
- 脏数据（`hazards.client_request_id` 有值）：`run-mig-down-010-dirty-hazards.log` → exit 1，结构/数据/账本保留。
- 脏数据（`mobile_dispatch_tasks` 有行）：`run-mig-down-010-dirty-dispatch.log` → exit 1，保留。
- legacy 模拟（旧 `hazards` 含旧列+数据行、旧 `grid_inspection_records`）：`legacy-sim-setup.sql` → `run-mig-up-legacy-sim.log`（up 成功）→ `legacy-sim-after-010.json` → down（`run-mig-down-010-legacy-sim.log`）→ `legacy-sim-after-010-down.json`、`legacy-sim-probe-after-up/down.sql`（原列恢复、旧数据行与主键保留）。
- 注：本地曾以缺 `township` 列的 legacy hazards 复现 010 失败（exit=1、原子回滚），其后以合法 legacy-sim（含 township）覆盖为成功版证据；缺列失败结论作为前置检查依据记录于此报告与检查清单。

## 4. 代码实际访问表 vs 迁移预期 Schema（静态盘点，`code-table-inventory.json`）

扫描方法：`F:\hse-sprint06\tools\wp-a-inventory.cjs`（只读扫描 `server/db/migrations`、`server/**` 运行时代码 543 文件、旧 H5 `grid-mobile-cloudflare` 176 文件）。14 张迁移表：001(6)+005(1)+006(1)+007(3)+010(3)。

| 迁移表 | 定义列数 | 引用文件/次数 | 代码引用但迁移未定义列（列级缺口，需生产只读核验或补迁移） |
|---|---|---|---|
| `training_activity_records` | 37 | 3 / 22 | 见 JSON（`codeReferencedColumnsNotDefinedInMigrations`） |
| `employee_induction_records` | 21 | 1 / 5 | 同上 |
| `wechat_user_bindings` | 16 | 4 / 11 | 同上 |
| `biz_attachments` | 23 | 3 / 13 | 同上 |
| `pg_sync_outbox` | 15 | 4 / 28 | 同上 |
| `external_record_map` | 15 | 5 / 21 | 同上 |
| `attachment_storage_gc_tasks` | 14 | 1 / 8 | 同上 |
| `sys_operation_log` | 11 | 9 / 20 | 同上 |
| `legacy_migration_batches/records/failures` | 15/14/9 | 0 / 0 | 无运行时代码引用（迁移工具/脚本使用） |
| `hazards` | 41 | 22 / 101 | **缺：** `checker_id, corrector_id, deadline_days, dept, discovered_by, finder_id, fixer_id, grid_id, hazard_record_id, hazard_source, hazard_title, hazard_type, inspection_record_id, is_demo, related_risk_id, responsible_dept_id, responsible_id, risk_level` |
| `grid_inspection_records` | 33 | 24 / 78 | **缺：** `attribution_status, grid_id, gridid, inspector_employee_id, serial_no` |
| `mobile_dispatch_tasks` | 18 | 1 / 10 | `area_team, violation_behavior`（疑似别名/列名碰撞误报，需人工复核） |

关键静态发现（需在生产只读核验时重点比对）：
1. **`hazardService.ensureTables()` 运行期 DDL**：代码在运行期对 `hazards` 执行 `ALTER TABLE hazards ADD COLUMN IF NOT EXISTS ...`（`related_risk_id/risk_level/finder_id/responsible_id/corrector_id/hazard_type/location VARCHAR(255)/grid_id/rectification/reviewer_id/rectify_date/review_date/review_result VARCHAR(32)/deadline_days` 等）。与 010 的 `location varchar(128)`、`review_result varchar(24)` 存在**类型/宽度口径差异**：若 010 先建 `location varchar(128)/review_result varchar(24)`，运行期 `ADD COLUMN IF NOT EXISTS` 不会再改宽度 → 长值可能被拒/截断；若旧库先有 `location varchar(255)`，010 的 `ADD COLUMN IF NOT EXISTS` 也不改它 → 双底座下应用行为可能不一致。**必须列为正式迁移前置核验项**（读生产 `information_schema.columns` 比对）。
2. `sql/unified_schema.sql` 旧 `hazards` 为 `township varchar(32)`/`category varchar(32)`/`status varchar(16)`，010 建表基为 64/64/24；`IF NOT EXISTS`/`ADD COLUMN IF NOT EXISTS` 不改正既有列宽 → 旧库上线后若 township/category 超过旧宽度会写入失败。需只读核验生产实际列宽。
3. `schema-contract.json`（version R03-WP1-1.0.0）只声明 6 张 R03 表，未覆盖 006–010 对象；无测试消费该文件 → 不构成阻断，但记录为契约覆盖缺口。
4. 未迁移到 PG 的旧业务字段（上表列级缺口）要么由 `ensureTables()` 运行期补齐、要么仅存于旧 JSON/旧表 → 若生产切换后代码路径会访问这些列，需保证运行期补齐已执行或有对应迁移。

## 5. 旧 H5 依赖检查（`legacyH5` 段）

- 旧 H5 目录 `grid-mobile-cloudflare/` 共 176 文件，引用 **31 个 `/api/mobile/*` 路径**（`/api/mobile/auth/login|logout|password`、`/api/mobile/me`、`/api/mobile/hazard/*`、`/api/mobile/assign*`、`/api/mobile/dispatched`、`/api/mobile/inbox`、`/api/mobile/org/subordinates` 等，完整列表见 JSON）；`directPgRefs` 为空（无直连 PG）；37 个文件引用飞书（旧 Cloudflare Worker 侧，见 WP-F）；对 PG 表名的直接引用为 0。
- 结论：旧 H5 依赖的是**旧 Cloudflare Worker 接口契约**而非 PG 表本身；切换到新双底座后，旧 H5 若不切到新前端，需要旧 Worker 继续提供兼容接口（或切换窗口同步下线旧 H5，见 WP-F 收口计划）。此风险需在切换窗口确认，**本轮不改旧 H5、不动 Cloudflare**。

## 6. 正式迁移前置检查清单（生产只读执行，全部满足才可申请迁移窗口）

- [ ] 已获生产只读连接（只读账号/只读事务）与工单授权；仅执行 `SELECT`（见下），不执行任何 DDL/DML。
- [ ] 确认生产 `current_database()` 与目标库一致；PostgreSQL 大版本与本地 17 是否兼容（至少 ≥ 13）。
- [ ] 读取 `schema_migrations`（若存在）账本：确认 001–009 已应用状态与候选迁移工具期望一致；无重复/手工改过的版本记录。
- [ ] 读取以下表是否存在及列定义（`information_schema.columns` / `pg_indexes` / `pg_constraint`）：`hazards`、`grid_inspection_records`、`mobile_dispatch_tasks`、`training_activity_records`、`employee_induction_records`、`wechat_user_bindings`、`biz_attachments`、`pg_sync_outbox`、`external_record_map`、`attachment_storage_gc_tasks`、`sys_operation_log`、`legacy_migration_*`。
- [ ] 重点确认旧 `hazards` 是否存在 **`township`** 列（否则 010 在 `idx_hazards_township` 处失败）、`location`/`review_result`/`category`/`status` 的实际类型与宽度（对比 010 与 `ensureTables()` 预期）。
- [ ] 确认 010 新增对象（列/索引/表）在生产均**不存在**或为空壳（存在同名但不同定义的列/索引需先对齐，不能依赖 `IF NOT EXISTS`）。
- [ ] 只读统计（`pg_stat_user_tables.n_live_tup` / 精确 `COUNT(*)` 视窗口）：确认将要 ADD COLUMN 的表规模，评估锁表时长（`ADD COLUMN ... DEFAULT '[]'` 常量默认 PG11+ 为元数据操作，但仍需评估 `CREATE INDEX` 非 CONCURRENTLY 的写阻塞窗口；大表需在低峰窗口执行或改为 CONCURRENTLY 方案——按生产规模决策）。
- [ ] 确认备份：迁移窗口前已完成全库逻辑备份 + 快照，备份可恢复演练有记录（恢复办法见 §3 不可逆说明）。
- [ ] 确认回滚决策树：空壳可跑 010 down 脚本；已有数据/写入则不允许 down，走前向修复或备份恢复。
- [ ] 确认回滚脚本已随候选在目标主机就位（`server/db/migrations/rollback/010_r04_mobile_v1_operations_down.sql`）。
- [ ] 确认应用侧 `ensureTables()` 运行期 DDL 是否会在切换后立即执行，及其与 010 的列宽差异已消除（或确认生产列宽 ≥ 应用最长值）。
- [ ] 确认切换时旧 H5/旧 Worker 的兼容方案（见 WP-F 收口计划）。
- [ ] 迁移后确认：`--status` 账本含 010、新索引/列存在、`--up` 二次幂等、`--down` 仅空壳可回滚，均有原始日志。

只读 SQL 草案可参考仓库既有 `server/db/audit/` 或迁移工具只读模式（不在本轮执行生产）。

## 7. 状态与缺口

- **生产 Schema 兼容性：`EXTERNAL_BLOCKED`**（缺生产只读连接）。
- 本地隔离库：`PASS_WITH_GAPS`（010 幂等/回滚/脏数据/legacy 模拟通过；`township` 缺列失败已作为前置项；列宽差异未在生产确认）。
- 遗留代码缺口（未改，因无生产只读证据支撑且超出本轮边界）：迁移未覆盖的运行期列/`ensureTables()` 与 010 列宽口径差异；`schema-contract.json` 未覆盖 006–010。
- 证据：`evidence/wp-a/`、`evidence/git/candidate-diff-stat.txt`（新增回滚脚本 + 快照重生成）。