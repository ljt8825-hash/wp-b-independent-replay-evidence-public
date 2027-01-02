-- 【SQL 草案：仅供用户审阅，未经用户显式授权绝不执行；本轮未连接生产库】
-- =====================================================================
-- T3 数据结构兼容性 · 生产只读核查 SQL 草案（DRAFT ONLY — 默认严禁执行）
-- 安全约束：
--   1. 本轮编写过程未连接任何生产库，未执行本文件任何语句；
--   2. 默认生效（未加 -- 注释）的语句只有 BEGIN TRANSACTION READ ONLY、
--      对 pg_catalog / information_schema 系统目录的 SELECT、以及 ROLLBACK；
--   3. 即使生产库尚未创建 R03 / 005 迁移表，系统目录 SELECT 也会正常返回 0 行而不报错；
--   4. 文件下半部分所有业务表行内容查询均为逐行 `--` 注释的可选区块，
--      必须确认对应表与列存在并由用户单独审阅授权后，方可单独取消注释执行。
-- =====================================================================

BEGIN TRANSACTION READ ONLY;

-- 0. 会话与只读状态确认（仅读取会话内置函数/设置，不访问任何业务表）
SELECT
  current_database() AS database_name,
  current_user AS current_user_name,
  current_setting('transaction_read_only') AS transaction_read_only;

-- 1. 四张目标表的实际列清单（表不存在时返回 0 行）
SELECT
  c.table_name,
  c.column_name,
  c.data_type,
  c.is_nullable
FROM information_schema.columns AS c
WHERE c.table_schema = 'public'
  AND c.table_name IN ('employee', 'users', 'employee_assignment', 'hse_org_unit')
ORDER BY c.table_name, c.ordinal_position;

-- 2. 目标表、R03 六表、005 附件补偿表、迁移账本表与 hazards 存在性（pg_catalog 目录查询，不依赖业务表存在）
SELECT
  n.nspname AS schema_name,
  t.relname AS table_name,
  t.relkind AS table_kind
FROM pg_catalog.pg_class AS t
JOIN pg_catalog.pg_namespace AS n ON n.oid = t.relnamespace
WHERE n.nspname = 'public'
  AND t.relkind IN ('r', 'p')
  AND t.relname IN (
    'employee',
    'users',
    'employee_assignment',
    'hse_org_unit',
    'training_activity_records',
    'employee_induction_records',
    'wechat_user_bindings',
    'biz_attachments',
    'pg_sync_outbox',
    'external_record_map',
    'attachment_storage_gc_tasks',
    'schema_migrations',
    'hazards'
  )
ORDER BY t.relname;

-- 3. R03 / 005 / 迁移账本表在库中的实际列清单（不存在则返回 0 行，便于随后安全审阅可选区块）
SELECT
  c.table_name,
  c.column_name,
  c.data_type,
  c.is_nullable
FROM information_schema.columns AS c
WHERE c.table_schema = 'public'
  AND c.table_name IN (
    'training_activity_records',
    'employee_induction_records',
    'wechat_user_bindings',
    'biz_attachments',
    'pg_sync_outbox',
    'external_record_map',
    'attachment_storage_gc_tasks',
    'schema_migrations',
    'hazards'
  )
ORDER BY c.table_name, c.ordinal_position;

-- 4. employee / users 目标列存在性汇总（information_schema.columns + CASE WHEN EXISTS，不访问业务表）
SELECT
  v.table_name,
  v.column_name,
  CASE WHEN EXISTS (
    SELECT 1
    FROM information_schema.tables AS t
    WHERE t.table_schema = 'public'
      AND t.table_name = v.table_name
  ) THEN true ELSE false END AS table_exists,
  CASE WHEN EXISTS (
    SELECT 1
    FROM information_schema.columns AS col
    WHERE col.table_schema = 'public'
      AND col.table_name = v.table_name
      AND col.column_name = v.column_name
  ) THEN true ELSE false END AS column_exists
FROM (
  VALUES
    ('employee', 'department'),
    ('employee', 'id'),
    ('employee', 'employee_code'),
    ('employee', 'name'),
    ('employee', 'is_deleted'),
    ('employee', 'hire_date'),
    ('employee', 'entry_date'),
    ('employee', 'onboard_date'),
    ('employee', 'work_start_date'),
    ('employee', 'recruitment_date'),
    ('employee', 'hire_date_snapshot'),
    ('users', 'department'),
    ('users', 'id'),
    ('users', 'employee_id')
) AS v(table_name, column_name)
ORDER BY v.table_name, v.column_name;

ROLLBACK;

-- =====================================================================
-- 以下为可选业务表行内容查询区块（默认全部逐行注释，本轮绝不执行）
-- 通用前提：确认对应表存在并由用户单独审阅后再取消注释执行；
--           且仅取消对应那一行 SELECT 的注释（其他注释行保持注释状态）。
-- =====================================================================

-- [可选 O1] schema_migrations 迁移账本行数与版本记录
-- 确认对应表存在并由用户单独审阅后再取消注释执行（需先确认 schema_migrations 含 version / name 列）：
-- SELECT COUNT(*) AS migration_row_count FROM public.schema_migrations;
-- SELECT version, name, applied_at FROM public.schema_migrations ORDER BY version;

-- [可选 O2] hazards.level 值分布
-- 确认对应表存在并由用户单独审阅后再取消注释执行（需先确认 hazards 表含 level 列）：
-- SELECT level, COUNT(*) AS hazard_count FROM public.hazards GROUP BY level ORDER BY level;

-- [可选 O3] users.department 取值分布（评估乡镇归属口径影响面，不修改任何数据）
-- 确认对应表存在并由用户单独审阅后再取消注释执行（需先确认 users 表含 department 列）：
-- SELECT department, COUNT(*) AS user_count FROM public.users GROUP BY department ORDER BY user_count DESC, department;

-- [可选 O4] employee.department 取值分布（仅在上方第 4 段确认 employee.department 存在后才可审阅）
-- 确认对应表存在并由用户单独审阅后再取消注释执行（需先确认 employee 表含 department 列）：
-- SELECT department, COUNT(*) AS employee_count FROM public.employee GROUP BY department ORDER BY employee_count DESC, department;

-- [可选 O5] employee 入职日期候选列空值统计
-- 重要：hire_date / entry_date / onboard_date / work_start_date / recruitment_date 是互斥候选列！
-- 确认对应表存在并由用户单独审阅后再取消注释执行：只取消已在第 4 段确认 column_exists=true 的那一行 SELECT：
-- SELECT COUNT(*) AS total_rows, COUNT(hire_date) AS non_null_count FROM public.employee;
-- SELECT COUNT(*) AS total_rows, COUNT(entry_date) AS non_null_count FROM public.employee;
-- SELECT COUNT(*) AS total_rows, COUNT(onboard_date) AS non_null_count FROM public.employee;
-- SELECT COUNT(*) AS total_rows, COUNT(work_start_date) AS non_null_count FROM public.employee;
-- SELECT COUNT(*) AS total_rows, COUNT(recruitment_date) AS non_null_count FROM public.employee;

-- [可选 O6] training_activity_records 入职日期快照列空值统计（区分快照列 hire_date_snapshot 与候选 recruitment_date）
-- 确认对应表存在并由用户单独审阅后再取消注释执行：只取消已确认存在的快照列那一行 SELECT：
-- SELECT COUNT(*) AS total_rows, COUNT(hire_date_snapshot) AS non_null_hire_date_snapshot FROM public.training_activity_records;
-- SELECT COUNT(*) AS total_rows, COUNT(recruitment_date) AS non_null_recruitment_date FROM public.training_activity_records;
