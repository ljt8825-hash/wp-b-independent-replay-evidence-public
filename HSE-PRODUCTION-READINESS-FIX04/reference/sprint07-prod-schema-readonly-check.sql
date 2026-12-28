-- =====================================================================
-- Sprint-07 WP-C：生产 PostgreSQL Schema 只读核验 SQL（READ ONLY / 零 DDL / 零 DML）
-- 文件：server/db/audit/sprint07-prod-schema-readonly-check.sql
--
-- 使用前提（必须由具备授权的运维在生产只读账号/只读会话中执行）：
--   1) 账号仅需 SELECT 权限（系统目录 + 业务表只读）；本文件不执行任何迁移、不修改配置；
--   2) 仅通过 psql 只读会话执行，例如：
--        psql "host=<PROD_HOST> port=5432 dbname=<PROD_DB> user=<READONLY_USER> sslmode=require" \
--             -v ON_ERROR_STOP=1 -f sprint07-prod-schema-readonly-check.sql
--   3) 事务显式 BEGIN TRANSACTION READ ONLY，末尾 ROLLBACK，任何写操作都会被服务端拒绝；
--   4) 文件仅含 BEGIN/ROLLBACK 与只读 SELECT（含 VALUES / 系统目录），无 DDL、无 DML、
--      无 SET/CREATE TEMP/DO 块/函数调用副作用；
--   5) 本文件不连接任何数据库执行；SPRINT-07 本地执行结果为 NOT_VERIFIED / EXTERNAL_BLOCKED
--      （无生产只读账号）。
--
-- 输出差异分类枚举：
--   COMPATIBLE                     对象/列/类型/可空性与正式迁移 SQL 一致
--   NEEDS_MIGRATION                正式迁移定义存在但库中缺失（需走审批后迁移）
--   BUSINESS_CONFIRMATION_REQUIRED 与迁移定义不一致（历史结构/运行期 ensureTables 漂移/需业务确认）
--   BLOCKED                        会阻断迁移 010 或回滚安全（如旧 hazards 缺 township）
--   NOT_VERIFIED                   当前无生产只读账号，尚未在生产库实测
-- =====================================================================

BEGIN TRANSACTION READ ONLY;

-- ---------------------------------------------------------------------
-- 0. 会话与只读状态确认（不访问业务表）
-- ---------------------------------------------------------------------
SELECT
  current_database()            AS database_name,
  current_user                  AS current_user_name,
  version()                     AS server_version,
  current_setting('transaction_read_only') AS transaction_read_only,
  now()                         AS checked_at;

-- ---------------------------------------------------------------------
-- 1. 001-010 迁移涉及的表清单（按正式迁移 SQL 汇总的期望存在性）
-- ---------------------------------------------------------------------
WITH expected_tables(table_name, first_migration) AS (
  VALUES
    ('training_activity_records',   '001'),
    ('employee_induction_records',  '001'),
    ('wechat_user_bindings',        '001'),
    ('biz_attachments',             '001'),
    ('pg_sync_outbox',              '001'),
    ('external_record_map',         '001'),
    ('sys_operation_log',           '001'),
    ('attachment_storage_gc_tasks', '005'),
    ('legacy_migration_batches',    '007'),
    ('legacy_migration_records',    '007'),
    ('legacy_migration_failures',   '007'),
    ('hazards',                     '010'),
    ('grid_inspection_records',     '010'),
    ('mobile_dispatch_tasks',       '010')
)
SELECT
  e.table_name,
  e.first_migration,
  (t.oid IS NOT NULL) AS table_exists,
  CASE WHEN t.oid IS NOT NULL THEN 'COMPATIBLE' ELSE 'NEEDS_MIGRATION' END AS classification
FROM expected_tables e
LEFT JOIN pg_catalog.pg_class t
  ON t.relname = e.table_name
 AND t.relkind IN ('r', 'p')
 AND t.relnamespace = 'public'::regnamespace
ORDER BY e.first_migration, e.table_name;

-- ---------------------------------------------------------------------
-- 2. public 下全部表与列清单（实际库全量；供 001-010 对象覆盖与人工比对）
-- ---------------------------------------------------------------------
SELECT
  c.table_name,
  c.column_name,
  c.ordinal_position,
  c.data_type,
  c.character_maximum_length,
  c.numeric_precision,
  c.is_nullable,
  c.column_default
FROM information_schema.columns c
WHERE c.table_schema = 'public'
ORDER BY c.table_name, c.ordinal_position;

-- ---------------------------------------------------------------------
-- 3. 主键 / 外键 / 唯一约束 / CHECK 约束（全部 public 表）
-- ---------------------------------------------------------------------
SELECT
  con.conname                                   AS constraint_name,
  con.conrelid::regclass::text                  AS table_name,
  con.contype                                   AS constraint_type,
  pg_get_constraintdef(con.oid)                 AS definition,
  con.convalidated                              AS validated
FROM pg_catalog.pg_constraint con
WHERE con.connamespace = 'public'::regnamespace
ORDER BY con.conrelid::regclass::text, con.contype, con.conname;

-- ---------------------------------------------------------------------
-- 4. 全部普通索引 / 唯一索引（含部分索引 WHERE 谓词）
-- ---------------------------------------------------------------------
SELECT
  schemaname,
  tablename,
  indexname,
  indexdef
FROM pg_catalog.pg_indexes
WHERE schemaname = 'public'
ORDER BY tablename, indexname;

-- ---------------------------------------------------------------------
-- 5. 迁移 010 期望列（31 列）与实际结构逐列比对
--    期望来源：server/db/migrations/010_r04_mobile_v1_operations.sql（Sprint-07 来源登记版）
-- ---------------------------------------------------------------------
WITH expected_columns(table_name, column_name, data_type, character_maximum_length, is_nullable) AS (
  VALUES
    ('hazards','client_request_id','character varying',64,'YES'),
    ('hazards','source','character varying',24,'YES'),
    ('hazards','submitter_user_id','integer',NULL::int,'YES'),
    ('hazards','submitter_employee_id','bigint',NULL::int,'YES'),
    ('hazards','submitter_name','character varying',100,'YES'),
    ('hazards','submitter_dept','character varying',100,'YES'),
    ('hazards','assigned_to_employee_id','bigint',NULL::int,'YES'),
    ('hazards','assigned_by_employee_id','bigint',NULL::int,'YES'),
    ('hazards','assign_note','character varying',500,'YES'),
    ('hazards','assigned_at','timestamp with time zone',NULL::int,'YES'),
    ('hazards','rectify_note','text',NULL::int,'YES'),
    ('hazards','rectify_photos','jsonb',NULL::int,'NO'),
    ('hazards','rectified_at','timestamp with time zone',NULL::int,'YES'),
    ('hazards','review_note','character varying',500,'YES'),
    ('hazards','review_result','character varying',24,'YES'),
    ('hazards','reviewer_employee_id','bigint',NULL::int,'YES'),
    ('hazards','reviewed_at','timestamp with time zone',NULL::int,'YES'),
    ('hazards','patrol_record_id','bigint',NULL::int,'YES'),
    ('hazards','ai_fill','jsonb',NULL::int,'NO'),
    ('hazards','deleted_at','timestamp with time zone',NULL::int,'YES'),
    ('grid_inspection_records','client_request_id','character varying',64,'YES'),
    ('grid_inspection_records','submitter_user_id','integer',NULL::int,'YES'),
    ('grid_inspection_records','submitter_employee_id','bigint',NULL::int,'YES'),
    ('grid_inspection_records','submitter_name','character varying',100,'YES'),
    ('grid_inspection_records','town','character varying',64,'YES'),
    ('grid_inspection_records','department','character varying',100,'YES'),
    ('grid_inspection_records','status','character varying',24,'NO'),
    ('grid_inspection_records','hazard_id','bigint',NULL::int,'YES'),
    ('grid_inspection_records','photos','jsonb',NULL::int,'NO'),
    ('grid_inspection_records','payload','jsonb',NULL::int,'NO'),
    ('grid_inspection_records','deleted_at','timestamp with time zone',NULL::int,'YES')
)
SELECT
  e.table_name,
  e.column_name,
  e.data_type            AS expected_data_type,
  e.character_maximum_length AS expected_max_length,
  e.is_nullable          AS expected_nullable,
  (c.column_name IS NOT NULL) AS column_exists,
  c.data_type            AS actual_data_type,
  c.character_maximum_length AS actual_max_length,
  c.is_nullable          AS actual_nullable,
  c.column_default       AS actual_default,
  CASE
    WHEN c.column_name IS NULL THEN 'NEEDS_MIGRATION'
    WHEN c.data_type <> e.data_type THEN 'BUSINESS_CONFIRMATION_REQUIRED'
    WHEN COALESCE(c.character_maximum_length, -1) <> COALESCE(e.character_maximum_length, -1) THEN 'BUSINESS_CONFIRMATION_REQUIRED'
    WHEN c.is_nullable <> e.is_nullable THEN 'BUSINESS_CONFIRMATION_REQUIRED'
    ELSE 'COMPATIBLE'
  END AS classification
FROM expected_columns e
LEFT JOIN information_schema.columns c
  ON c.table_schema = 'public'
 AND c.table_name = e.table_name
 AND c.column_name = e.column_name
ORDER BY e.table_name, e.column_name;

-- ---------------------------------------------------------------------
-- 6. 迁移 010 期望索引（11 个）存在性核验
-- ---------------------------------------------------------------------
WITH expected_indexes(index_name, table_name) AS (
  VALUES
    ('ux_hazards_client_request_id',        'hazards'),
    ('idx_hazards_township',                'hazards'),
    ('idx_hazards_submitter',               'hazards'),
    ('idx_hazards_assignee',                'hazards'),
    ('ux_gir_client_request_id',            'grid_inspection_records'),
    ('idx_gir_submitter',                   'grid_inspection_records'),
    ('idx_gir_town',                        'grid_inspection_records'),
    ('ux_mobile_dispatch_client_request_id','mobile_dispatch_tasks'),
    ('idx_mobile_dispatch_assignee',        'mobile_dispatch_tasks'),
    ('idx_mobile_dispatch_assigner',        'mobile_dispatch_tasks'),
    ('idx_mobile_dispatch_record',          'mobile_dispatch_tasks')
)
SELECT
  e.index_name,
  e.table_name AS expected_table,
  i.tablename   AS actual_table,
  i.indexdef,
  CASE
    WHEN i.indexname IS NULL THEN 'NEEDS_MIGRATION'
    WHEN i.tablename <> e.table_name THEN 'BUSINESS_CONFIRMATION_REQUIRED'
    ELSE 'COMPATIBLE'
  END AS classification
FROM expected_indexes e
LEFT JOIN pg_catalog.pg_indexes i
  ON i.schemaname = 'public'
 AND i.indexname = e.index_name
ORDER BY e.table_name, e.index_name;

-- ---------------------------------------------------------------------
-- 7. 关键字段核验：township / location / review_result / 员工与审计链路
--    （列存在性、类型、长度、可空性、默认值）
-- ---------------------------------------------------------------------
WITH key_columns(table_name, column_name, note) AS (
  VALUES
    ('hazards','township',        '010 索引 idx_hazards_township 依赖；旧 hazards 缺列将导致 010 失败（BLOCKED）'),
    ('hazards','location',        '010 期望 varchar(128)；hazardService.ensureTables 运行期 ALTER 为 varchar(255)'),
    ('hazards','review_result',   '010 期望 varchar(24)；hazardService.ensureTables 运行期 ALTER 为 varchar(32)'),
    ('hazards','category',        '010 期望 varchar(64)；旧 unified_schema 为 varchar(32)'),
    ('hazards','status',          '010 期望 varchar(24)；旧 unified_schema 为 varchar(16)'),
    ('hazards','is_deleted',      '010 期望 boolean NOT NULL DEFAULT false'),
    ('hazards','deleted_at',      '010 新增软删除时间'),
    ('hazards','client_request_id','010 新增幂等键（唯一部分索引）'),
    ('grid_inspection_records','town','010 新增乡镇字段'),
    ('grid_inspection_records','client_request_id','010 新增幂等键（唯一部分索引）'),
    ('grid_inspection_records','submitter_employee_id','010 新增提交人'),
    ('mobile_dispatch_tasks','record_type','010 新表枚举 patrol/hazard'),
    ('mobile_dispatch_tasks','status','010 新表枚举 pending/done'),
    ('employee','id','员工主键（微信绑定/派单归属）'),
    ('employee','name','员工姓名'),
    ('employee','employee_code','工号'),
    ('training_activity_records','town','培训活动乡镇'),
    ('wechat_user_bindings','employee_id','微信身份与 HSE 员工绑定'),
    ('biz_attachments','biz_type','附件业务归属'),
    ('pg_sync_outbox','status','Outbox 状态机'),
    ('sys_operation_log','action','审计操作类型'),
    ('schema_migrations','version','迁移账本版本（若表存在）')
)
SELECT
  k.table_name,
  k.column_name,
  k.note,
  c.data_type,
  c.character_maximum_length,
  c.is_nullable,
  c.column_default
FROM key_columns k
LEFT JOIN information_schema.columns c
  ON c.table_schema = 'public'
 AND c.table_name = k.table_name
 AND c.column_name = k.column_name
ORDER BY k.table_name, k.column_name;

-- ---------------------------------------------------------------------
-- 8. hazardService.ensureTables() 与正式迁移 SQL 的定义差异核验
--    ensureTables() 运行期会 CREATE TABLE IF NOT EXISTS hazard_attachments/hazard_versions
--    并对 hazards 执行 ADD COLUMN IF NOT EXISTS（不在 001-010 正式迁移中）
-- ---------------------------------------------------------------------
WITH runtime_only(expected_table, expected_column, ensure_tables_type, note) AS (
  VALUES
    ('hazards','related_risk_id',   'bigint',        'ensureTables 新增；不在 001-010 正式迁移'),
    ('hazards','risk_level',        'varchar(32)',   'ensureTables 新增；不在 001-010 正式迁移'),
    ('hazards','finder_id',         'bigint',        'ensureTables 新增；不在 001-010 正式迁移'),
    ('hazards','responsible_id',    'bigint',        'ensureTables 新增；不在 001-010 正式迁移'),
    ('hazards','corrector_id',      'bigint',        'ensureTables 新增；不在 001-010 正式迁移'),
    ('hazards','hazard_type',       'varchar(64)',   'ensureTables 新增；不在 001-010 正式迁移'),
    ('hazards','location',          'varchar(255)',  'ensureTables 为 varchar(255)，010 为 varchar(128)：长度不一致'),
    ('hazards','grid_id',           'bigint',        'ensureTables 新增；不在 001-010 正式迁移'),
    ('hazards','rectification',     'text',          'ensureTables 新增；不在 001-010 正式迁移'),
    ('hazards','reviewer_id',       'bigint',        'ensureTables 新增；不在 001-010 正式迁移'),
    ('hazards','rectify_date',      'date',          'ensureTables 新增；不在 001-010 正式迁移'),
    ('hazards','review_date',       'date',          'ensureTables 新增；不在 001-010 正式迁移'),
    ('hazards','review_result',     'varchar(32)',   'ensureTables 为 varchar(32)，010 为 varchar(24)：长度不一致'),
    ('hazards','deadline_days',     'int',           'ensureTables 新增；不在 001-010 正式迁移')
)
SELECT
  r.expected_table AS table_name,
  r.expected_column AS column_name,
  r.ensure_tables_type,
  r.note,
  (c.column_name IS NOT NULL) AS column_exists,
  c.data_type,
  c.character_maximum_length,
  c.is_nullable,
  c.column_default,
  CASE
    WHEN c.column_name IS NULL THEN 'NEEDS_MIGRATION'
    WHEN r.expected_column IN ('location','review_result') THEN 'BUSINESS_CONFIRMATION_REQUIRED'
    ELSE 'BUSINESS_CONFIRMATION_REQUIRED'
  END AS classification
FROM runtime_only r
LEFT JOIN information_schema.columns c
  ON c.table_schema = 'public'
 AND c.table_name = r.expected_table
 AND c.column_name = r.expected_column
ORDER BY r.expected_table, r.expected_column;

-- 8b. ensureTables() 运行期建表（hazard_attachments / hazard_versions）是否存在于正式迁移覆盖范围
SELECT
  t.table_name,
  (pgc.oid IS NOT NULL) AS table_exists,
  'NOT_IN_FORMAL_MIGRATIONS_001_010' AS migration_coverage,
  'BUSINESS_CONFIRMATION_REQUIRED' AS classification
FROM (VALUES ('hazard_attachments'), ('hazard_versions')) AS t(table_name)
LEFT JOIN pg_catalog.pg_class pgc
  ON pgc.relname = t.table_name
 AND pgc.relkind IN ('r','p')
 AND pgc.relnamespace = 'public'::regnamespace
ORDER BY t.table_name;

-- ---------------------------------------------------------------------
-- 9. 迁移账本 schema_migrations 目录存在性与列结构（不直接 SELECT 表，避免表缺失报错）
-- ---------------------------------------------------------------------
SELECT
  (s.oid IS NOT NULL) AS schema_migrations_exists,
  CASE WHEN s.oid IS NULL THEN 'NOT_VERIFIED' ELSE 'COMPATIBLE' END AS classification,
  c.column_name,
  c.data_type,
  c.character_maximum_length,
  c.is_nullable,
  c.column_default
FROM (SELECT to_regclass('public.schema_migrations') AS oid) s
LEFT JOIN information_schema.columns c
  ON c.table_schema = 'public'
 AND c.table_name = 'schema_migrations'
ORDER BY c.ordinal_position;

-- ---------------------------------------------------------------------
-- 10. 010 来源账本表 migration_010_created_objects 存在性（Sprint-07 WP-A 新增）
--     - 表不存在：010 尚未在本库执行（或为旧版 010 已执行库，需 BUSINESS_CONFIRMATION_REQUIRED）
--     - 表存在：查看登记对象数量（不判断业务数据内容，仅聚合计数）
-- ---------------------------------------------------------------------
SELECT
  (p.oid IS NOT NULL) AS provenance_table_exists,
  CASE WHEN p.oid IS NOT NULL THEN 'COMPATIBLE' ELSE 'NOT_VERIFIED' END AS classification
FROM (SELECT to_regclass('public.migration_010_created_objects') AS oid) p;

-- ---------------------------------------------------------------------
-- 11. 关键表行数概览（仅聚合 COUNT，不读取业务明细；表缺失时返回 NULL 不报错）
--     使用静态 catalog 查询 + 动态安全统计需业务表存在，故行数统计仅对已确认存在的表执行：
--     见下方可选区块 O1-O3（默认注释）。生产只读核验时先执行 1-10 段并保存结果。
-- ---------------------------------------------------------------------

-- ---------------------------------------------------------------------
-- 12. 总体核验状态占位（无生产只读账号时固定输出 NOT_VERIFIED）
-- ---------------------------------------------------------------------
SELECT
  'NOT_VERIFIED' AS production_readonly_verification_status,
  '无生产只读账号/未连接生产库；本文件仅为可执行只读核验脚本，需授权后在只读会话执行' AS note;

ROLLBACK;

-- =====================================================================
-- 可选区块（默认全部注释；仅在 1-10 段确认对应表与列存在、且获得授权后取消注释单独执行）
-- 注意：这些查询同样只读，执行前需重新 BEGIN TRANSACTION READ ONLY; ... ROLLBACK;
-- =====================================================================

-- [可选 O1] 迁移账本已执行版本（需先确认 schema_migrations 存在且含 version 列）
-- SELECT version, name, applied_at FROM public.schema_migrations ORDER BY version;

-- [可选 O2] hazards 关键列数据分布（需先确认对应列存在）
-- SELECT COUNT(*) AS total_rows,
--        COUNT(township) AS township_non_null,
--        COUNT(location) AS location_non_null,
--        COUNT(review_result) AS review_result_non_null
-- FROM public.hazards;

-- [可选 O3] 迁移 010 来源账本登记对象清单（需先确认 migration_010_created_objects 存在）
-- SELECT object_type, object_name, created_at
-- FROM public.migration_010_created_objects
-- ORDER BY object_type, object_name;