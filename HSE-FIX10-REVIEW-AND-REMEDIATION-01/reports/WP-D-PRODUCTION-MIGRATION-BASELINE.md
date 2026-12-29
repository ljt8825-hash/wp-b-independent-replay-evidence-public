# WP-D：生产数据库迁移基线治理准备

> 状态：**BLOCKED / NOT_READY**。未连接生产数据库，未执行任何生产迁移，未覆盖或替换生产迁移文件。以下为只读盘点后的治理方案与候选 DDL（DRAFT，不构成正式迁移）。

## 1. 现有迁移资产盘点

| 资产 | 现状 | 判断 |
|---|---|---|
| `server/db/migrations/001_r03_core_tables.sql` | 唯一正式编号迁移，创建 6 表：`training_activity_records`、`employee_induction_records`、`wechat_user_bindings`、`biz_attachments`、`pg_sync_outbox`、`external_record_map` 及相关索引 | 作为 R03 正式基线，但不覆盖员工主数据、用户、组织、附件元数据以外的历史业务表 |
| `server/db/migrations/schema-contract.json` | 记录 version、baseCommit、engine、ledger 表、migrationFileSha256、6 张表契约 | 仅覆盖 001 的 6 表，不是全库 Schema 契约 |
| `server/db/migrations/run-migrations.cjs` | 创建/使用 `public.schema_migrations`（version PK, name, sha256, execution_ms, applied_at），带 SHA256 校验、咨询锁、`--dry-run`、`--down <version>` | **仅测试环境执行器**：强制库名 `^test_.*` 或 `.*_test$` 且不等于 `safety_dashboard`，不得用于生产；生产需要单独的受控执行器与审批流程 |
| `server/r04-modules/repository/sql-drafts/035~038_*.sql` | R04 入职、网格检查、隐患状态审计、三违记录 DRAFT SQL | 仅为测试夹具；FIX10 实际仅用于隔离测试库建测试表，**不得当生产迁移** |
| `sql/unified_schema.sql` | 历史全量 Schema 文件；定义 `sys_operation_log`（648-658）及 `import_logs`（690 起）；674-680 对 `file_records` 仅做 `ALTER TABLE ... ADD COLUMN IF NOT EXISTS`，同文件未见 `CREATE TABLE file_records` | 历史文件不自洽：直接对空库执行会因 `file_records` 不存在失败；且与当前运行时字段存在差异，不能直接作为生产迁移源 |
| 本机隔离测试库 | `test_hse_fix10_r03` / `test_hse_fix10_r04_wp*` / `test_hse_fix10_worker` 由 `bootstrap-test-schema.cjs` 建测试基线，仅验证 18 表/15 列/4 索引契约 | 测试基线不代表生产正式 Schema |

**迁移账本结论：** 正式迁移文件仅 001；没有生产已应用版本的只读记录，没有生产迁移执行授权，没有生产回滚演练记录；生产账本实际状态 **NOT_VERIFIED / BLOCKED**。

## 2. 关键表依赖关系矩阵（运行时引用计数来自源码静态搜索）

| 关键表/对象 | 主要依赖/被依赖 | 运行时引用概况 | 与正式迁移/历史 Schema 的关系 |
|---|---|---|---|
| `public.employee`（员工主数据） | 被 `users.employee_id`、`training_activity_records.submitter_employee_id/subject_employee_id`、`employee_induction_records`、`biz_attachments` 授权、权威组织映射 JOIN 依赖 | 广泛（员工、权限、附件、活动、隐患等） | 不在 001 创建；依赖历史生产库；是 WP-E 映射表的被引用主表 |
| `public.users`（用户） | 员工关联、角色、部门、`wechat_user_bindings.user_id`、附件上传者、Outbox 审计 | 广泛 | 不在 001 创建；历史基线 |
| `training_activity_records` | 001 创建；被附件 `biz_type='training_activity'`、Outbox（aggregate_type='activity'）、`external_record_map` 依赖 | 活动提交/幂等/B2/评分数据源 | 001 正式覆盖 |
| `employee_induction_records` | 001 创建；被入职附件、活动快照（`source_activity_id`）、r04 t4 关联 | 入职培训业务 | 001 正式覆盖；R04 表为独立 DRAFT |
| `wechat_user_bindings` | 001 创建；依赖 `users`、`employee` | 微信绑定/解绑/审计 | 001 正式覆盖 |
| `biz_attachments` | 001 创建；依赖 `users`（uploader）、业务记录（无 FK 的多态 biz_id） | 附件上传/绑定/下载/授权/孤儿扫描 | 001 正式覆盖；B4 授权依赖 `employee` 与权威映射 |
| `pg_sync_outbox` | 001 创建；依赖业务表聚合 ID（多态 aggregate_type/id） | Worker 同步、重试、死信、租约 | 001 正式覆盖 |
| `external_record_map` | 001 创建；依赖 Outbox/业务记录及飞书记录 ID | Worker 幂等映射 | 001 正式覆盖 |
| `file_records` | 历史导入/文件记录；代码仍有 63 处引用 | 导入任务、文件管理、人员行为导入 | **无正式 CREATE 迁移**；`unified_schema.sql` 仅 ALTER 增量列（module_type、data_period、file_hash、status、import_job_id、metadata） |
| `sys_operation_log` | 审计日志写入（隐患流转、告警、导入等）；代码 95 处引用 | 多模块审计 | `unified_schema.sql` 仅定义旧字段（module/action/target_id/target_type/operator/ip/detail/created_at）；与当前运行时写入字段可能不一致（需授权导出生产表结构核对，不能凭猜测迁移） |
| `violation_records` / `hse_assessment_rule` | 公司查处评分（WP-C）数据源；`VIOLATION003` 规则行 | 评分适配器、报表 | 由历史库承载；生产 `scope_config` 未授权只读核验；评分裁决未定 |
| `r04_induction_records`、`r04_grid_inspection_records`、`r04_hazard_transition_audit`、`r04_three_violation_records` | R04 模块代码引用，仅 DRAFT SQL 定义 | 46/30/11/18 处引用 | **禁止作为生产正式 Schema**；正式化需另立编号迁移、数据回填与审批 |
| 权威组织映射表（尚不存在正式表） | B4 附件授权、培训活动提交、移动业务数据权限依赖 | `orgMapping.js` 支持 `R04_ORG_MAPPING_TABLE` 指定表名，测试用 `test_org_mapping` | WP-E 需新建正式表并通过正式迁移发布；缺失表时严格解析 fail-closed |

## 3. 历史 Schema 与当前运行时代码的字段差异（已确认，不靠猜测）

1. **`file_records` 缺 CREATE 基线**：`sql/unified_schema.sql` 674-680 只追加 6 列并建 5 个索引，没有建表语句；空库执行失败。当前生产若已有该表，其完整基础列无法从本仓库确认，必须经授权只读导出 `information_schema.columns` 和索引后固化基线。
2. **`sys_operation_log` 仅旧定义**：`unified_schema.sql:648-658` 定义 `module/action/target_id/target_type/operator/ip/detail/created_at`；当前多模块运行时代码写入字段以实际源码和授权生产结构核对为准，未经核对不得把旧定义当正式结构。
3. **员工主数据/用户/组织表无正式迁移基线**：001 未创建 `employee`、`users`、组织/乡镇/项目表；B4/WP-E 依赖这些表存在且字段一致（如 `employee.is_deleted`、`users.employee_id`、`users.role`、`users.department`、`users.is_active`）。生产结构需只读核对。
4. **R04 DRAFT 与正式表边界**：4 个 R04 表仅 DRAFT 夹具，未进入 `schema_migrations`；不得将测试 DDL 或测试视图（`test_org_mapping`）当生产 Schema/映射。

## 4. 正式迁移顺序建议（待审批，不执行）

1. **前置只读核验（生产授权只读窗口）**：导出 `schema_migrations` 已应用清单与 SHA256、`information_schema.columns`（employee/users/file_records/sys_operation_log/violation_records/hse_assessment_rule 等）、索引、外键、行数基线与孤儿数据统计；保存只读回执。未完成前禁止任何 DDL/DML。
2. **建立生产受控迁移执行器**：与测试 runner 分离；强制环境/库名/端点白名单、连接后身份核验、双人复核/审批 token、迁移前备份或快照点、咨询锁、SHA256 校验、事务内 DDL（或明确可回滚步骤）、逐条日志与执行后校验；禁止读取 `.env` 默认生产连接。**不得直接使用当前只认 `test_*` 的 `run-migrations.cjs` 作为生产发布工具。**
3. **迁移 0001 基线对齐**：把已核对的生产现有结构登记为基线版本（不盲目重跑 `unified_schema.sql`），修正 `file_records` 缺失 CREATE 基线、`sys_operation_log` 字段契约；生成可审查 SQL 和校验查询。
4. **迁移 0002 核心业务表**：在已确认 001 未应用的差异部分安全应用 001（`IF NOT EXISTS` 只读预检后）；回填/建立索引需评估锁表时长。
5. **迁移 0003 权威组织映射表**：应用 WP-E 候选 DDL，建立表/约束/索引；初始化数据由业务提供并校验审批后再导入，**不把测试镇/虚构员工/测试视图带入生产**。
6. **迁移 0004 R04 正式表（若业务批准）**：由 DRAFT 转为正式编号 SQL，逐表审查 FK/索引/唯一约束和历史数据回填；未批准前不创建。
7. **迁移后校验与回滚点**：跑只读完整性校验（表/列/索引/约束存在、关键行数、无孤儿映射）；记录回滚脚本或向前修复方案；生产发布需独立审批。

## 5. 回滚策略与数据兼容策略

- **DDL 回滚**：每迁移提供对应 `down`（仅删除新增对象，不在故障时盲目删列/删表）；破坏性变更先双写/兼容列再切换。生产回滚必须基于审批后的备份/快照点和校验通过，不做未经审批的 `DROP`。
- **数据兼容**：先加列可空/默认值 → 回填 → 应用读取新列 → 再收紧 NOT NULL；旧接口过渡期读取兼容，禁止新旧双主写；`schema_migrations` 记录版本+名称+SHA256+执行耗时；失败事务化回滚并保留原始错误日志。
- **组织映射兼容**：上线初期缺少映射的访问一律 fail-closed 拒绝（预期阵痛），由业务按核对清单补齐审批映射后放行；禁止用 `employee.department` 文本或测试视图兜底。
- **评分规则兼容**：等待 WP-C 业务裁决后再固化 `scope_config` 目标值及历史重算策略。

## 6. 风险清单与优先级

### 必须先解决的结构性阻断（上线前）
1. 无生产只读 Schema/账本核验回执，生产基线未知。
2. `file_records` 缺 CREATE 基线、`unified_schema.sql` 与运行时可能字段不一致。
3. `sys_operation_log` 字段契约未经生产只读核对。
4. 无生产受控迁移执行器与回滚/备份审批流程；测试 runner 不能用于生产。
5. 权威组织映射表不存在、生产映射数据未初始化（WP-E）。
6. R04 DRAFT 表未正式化且未获业务批准。

### 可在上线后完善的技术债
1. 历史迁移文件命名/文档统一、注释修正（如 `run-migrations.cjs:12` 的 5432 示例）。
2. 历史 `sql/unified_schema.sql` 拆分归档，避免误用。
3. 迁移 dry-run 自动化与只读巡检脚本常态化。
4. 非关键索引性能优化与日志归档策略。

## 7. 候选 DDL 清单

- `deliverables/candidate_ddl/WP-D-001-ledger-and-preflight.DRAFT.sql`：迁移账本 DDL 参考与只读 preflight 查询；**DRAFT，禁止直接执行**。
- `deliverables/candidate_ddl/WP-E-001-org-employee-township-mapping.DRAFT.sql`：权威组织映射表候选 DDL；**DRAFT，需 WP-E 数据与独立审查后另行正式编号发布**。

**生产迁移基线状态：`BLOCKED`（未独立审查、未正式授权、未执行）。**