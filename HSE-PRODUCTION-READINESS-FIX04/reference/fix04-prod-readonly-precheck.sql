-- HSE-PRODUCTION-FIX04 WP-D2: 生产 PG 只读预检补丁（010 默认 opclass / 来源账本定义指纹）
-- 严格只读：仅 BEGIN TRANSACTION READ ONLY + SELECT/WITH + ROLLBACK；不得在生产执行任何 DDL/DML。
-- 使用：psql "host=... port=5432 dbname=... user=<readonly> sslmode=require" -X -v ON_ERROR_STOP=1 -P pager=off -f fix04-prod-readonly-precheck.sql
BEGIN TRANSACTION READ ONLY;

-- 0. 会话确认（transaction_read_only 必须为 on；不得连接/修改生产）
SELECT current_user AS db_user,
       current_database() AS db_name,
       version() AS pg_version,
       current_setting('transaction_read_only') AS transaction_read_only,
       current_setting('server_version_num') AS server_version_num,
       now() AS checked_at;

-- 1. 迁移账本与 FIX04 来源账本结构（只读目录查询，不读取业务数据）
SELECT to_regclass('public.schema_migrations') IS NOT NULL AS schema_migrations_exists;
SELECT to_regclass('public.migration_010_created_objects') IS NOT NULL AS provenance_table_exists;
SELECT CASE WHEN to_regclass('public.migration_010_created_objects') IS NULL THEN false
            ELSE EXISTS (
              SELECT 1 FROM pg_attribute
               WHERE attrelid = to_regclass('public.migration_010_created_objects')
                 AND attname = 'definition_fingerprint' AND NOT attisdropped
            ) END AS definition_fingerprint_column_exists;
SELECT table_schema, table_name, column_name, data_type, is_nullable
  FROM information_schema.columns
 WHERE table_schema = 'public'
   AND table_name IN ('schema_migrations', 'migration_010_created_objects')
 ORDER BY table_name, ordinal_position;

-- 2. 010 期望的 11 个索引：存在性、归属表、完整系统目录属性（不读取表数据）
WITH expected(idx_name, tbl) AS (
  VALUES ('ux_hazards_client_request_id','hazards'),
         ('idx_hazards_township','hazards'),
         ('idx_hazards_submitter','hazards'),
         ('idx_hazards_assignee','hazards'),
         ('ux_gir_client_request_id','grid_inspection_records'),
         ('idx_gir_submitter','grid_inspection_records'),
         ('idx_gir_town','grid_inspection_records'),
         ('ux_mobile_dispatch_client_request_id','mobile_dispatch_tasks'),
         ('idx_mobile_dispatch_assignee','mobile_dispatch_tasks'),
         ('idx_mobile_dispatch_assigner','mobile_dispatch_tasks'),
         ('idx_mobile_dispatch_record','mobile_dispatch_tasks')
)
SELECT e.idx_name, e.tbl AS expected_table,
       to_regclass(format('public.%I', e.idx_name)) IS NOT NULL AS exists_in_public,
       ic.relname AS found_index_name,
       tn.nspname AS found_schema,
       tc.relname AS found_table,
       i.indisunique, i.indisvalid, i.indisready, i.indislive,
       am.amname AS access_method,
       (SELECT array_agg(oc.opcname ORDER BY k.ord)
          FROM unnest(i.indclass::oid[]) WITH ORDINALITY AS k(oid, ord)
          JOIN pg_opclass oc ON oc.oid = k.oid) AS opclasses,
       (SELECT array_agg(ocn.nspname ORDER BY k.ord)
          FROM unnest(i.indclass::oid[]) WITH ORDINALITY AS k(oid, ord)
          JOIN pg_opclass oc ON oc.oid = k.oid
          JOIN pg_namespace ocn ON ocn.oid = oc.opcnamespace) AS opclass_schemas,
       i.indoption
  FROM expected e
  LEFT JOIN pg_class ic ON ic.relname = e.idx_name
  LEFT JOIN pg_namespace n ON n.oid = ic.relnamespace AND n.nspname = 'public'
  LEFT JOIN pg_index i ON i.indexrelid = ic.oid AND n.nspname = 'public'
  LEFT JOIN pg_class tc ON tc.oid = i.indrelid
  LEFT JOIN pg_namespace tn ON tn.oid = tc.relnamespace
  LEFT JOIN pg_am am ON am.oid = ic.relam
 WHERE ic.oid IS NULL OR n.nspname = 'public'
 ORDER BY e.idx_name;

-- 3. 同名索引存在于其它 schema 的冲突探测
SELECT n.nspname AS other_schema, ic.relname AS index_name, tc.relname AS table_name
  FROM pg_class ic
  JOIN pg_namespace n ON n.oid = ic.relnamespace
  JOIN pg_index i ON i.indexrelid = ic.oid
  JOIN pg_class tc ON tc.oid = i.indrelid
 WHERE ic.relname IN (
   'ux_hazards_client_request_id','idx_hazards_township','idx_hazards_submitter','idx_hazards_assignee',
   'ux_gir_client_request_id','idx_gir_submitter','idx_gir_town','ux_mobile_dispatch_client_request_id',
   'idx_mobile_dispatch_assignee','idx_mobile_dispatch_assigner','idx_mobile_dispatch_record'
 )
   AND n.nspname <> 'public'
 ORDER BY n.nspname, ic.relname;

-- 4. 010 目标表/关键列/domain 基础类型与默认 opclass 解析风险预检（仅目录）
SELECT a.attrelid::regclass AS table_name, a.attname, a.attnum,
       format_type(a.atttypid, a.atttypmod) AS column_type,
       t.typtype, t.typcategory, t.typbasetype::regtype AS base_type,
       t.typbasetype <> 0 AS is_domain,
       co.collname AS column_collation,
       a.attnotnull
  FROM pg_attribute a
  JOIN pg_type t ON t.oid = a.atttypid
  LEFT JOIN pg_collation co ON co.oid = a.attcollation
 WHERE a.attrelid IN (
   to_regclass('public.hazards'),
   to_regclass('public.grid_inspection_records'),
   to_regclass('public.mobile_dispatch_tasks')
 )
   AND a.attnum > 0 AND NOT a.attisdropped
   AND a.attname IN (
     'client_request_id','township','submitter_employee_id','assigned_to_employee_id',
     'record_type','record_id','assignee_employee_id','assigner_employee_id','status',
     'review_result','location','category'
   )
 ORDER BY 1, a.attnum;

-- 5. 非默认/多默认 btree opclass 风险（用于确认 010 默认 opclass 解析是否会歧义）
SELECT o.opcname, n.nspname AS opcnamespace, o.opcdefault, o.opcintype::regtype AS opcintype,
       am.amname
  FROM pg_opclass o
  JOIN pg_am am ON am.oid = o.opcmethod
  JOIN pg_namespace n ON n.oid = o.opcnamespace
 WHERE am.amname = 'btree'
   AND n.nspname = 'pg_catalog'
   AND o.opcname IN ('text_ops','bpchar_ops','varchar_ops','int8_ops','inet_ops','text_pattern_ops')
 ORDER BY o.opcname;

-- 6. 迁移/约束摘要（只读，不修改）
SELECT conrelid::regclass AS table_name, contype, conname, convalidated
  FROM pg_constraint
 WHERE connamespace = 'public'::regnamespace
   AND conrelid IN (
     to_regclass('public.hazards'),
     to_regclass('public.grid_inspection_records'),
     to_regclass('public.mobile_dispatch_tasks')
   )
 ORDER BY 1, 2, 3;

-- 7. 供人工回填结论的固定占位行（只读查询输出）
SELECT 'NOT_VERIFIED'::text AS prod_schema_verification_status,
       '需生产只读账号与授权窗口后执行并回填；本查询本身不修改任何对象'::text AS note;

ROLLBACK;