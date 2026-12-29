-- HSE-PRODUCTION-FIX06 WP-B 生产 PostgreSQL 严格只读预检（严禁 DDL/DML/临时对象）
-- 用法示例（只读账号，psql 不落地任何写操作）：
--   PGPASSWORD=... psql "host=<生产只读地址> port=5432 dbname=<生产库> user=<只读账号> sslmode=require" \
--     -v ON_ERROR_STOP=1 -P pager=off -f WP-B-PRODUCTION-PG-READONLY-PRECHECK.sql > prod-readonly-precheck.out
-- 安全声明：本文件只有 SET/SHOW/SELECT；不创建临时表、函数、视图，不执行 DDL/DML。
\set ON_ERROR_STOP on
SET default_transaction_read_only = on;
SET statement_timeout = '60s';
SET lock_timeout = '5s';
SET idle_in_transaction_session_timeout = '120s';
BEGIN TRANSACTION READ ONLY;

SELECT '00_environment' AS section, current_database() AS database, current_user AS current_user_name,
       session_user AS session_user_name, inet_server_addr() AS server_addr, inet_server_port() AS server_port,
       current_setting('server_version') AS server_version, current_setting('server_version_num') AS server_version_num,
       current_setting('transaction_read_only') AS transaction_read_only, now() AS checked_at;

SELECT '01_settings' AS section, name, setting, unit, source FROM pg_settings
WHERE name IN ('data_directory','config_file','hba_file','listen_addresses','port','max_connections','shared_buffers',
               'work_mem','maintenance_work_mem','wal_level','archive_mode','archive_command','log_timezone','TimeZone',
               'default_transaction_read_only','password_encryption','ssl','max_wal_size','checkpoint_timeout','statement_timeout')
ORDER BY name;

SELECT '02_roles_privileges' AS section, current_user AS role,
       has_database_privilege(current_database(), 'CONNECT') AS db_connect,
       has_schema_privilege('public','USAGE') AS public_usage,
       has_schema_privilege('public','CREATE') AS public_create,
       has_database_privilege(current_database(), 'CREATE') AS db_create,
       has_database_privilege(current_database(), 'TEMP') AS db_temp,
       current_setting('is_superuser') AS is_superuser;

SELECT '03_extensions' AS section, extname, extversion, n.nspname AS schema_name
FROM pg_extension e JOIN pg_namespace n ON n.oid=e.extnamespace ORDER BY extname;

SELECT '04_schemas' AS section, nspname, pg_get_userbyid(nspowner) AS owner
FROM pg_namespace WHERE nspname NOT LIKE 'pg_%' AND nspname <> 'information_schema' ORDER BY nspname;

SELECT '05_tables' AS section, n.nspname AS schema_name, c.relname AS table_name, c.relkind,
       pg_get_userbyid(c.relowner) AS owner, c.reltuples::bigint AS approx_rows, pg_size_pretty(pg_total_relation_size(c.oid)) AS total_size
FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
WHERE c.relkind IN ('r','p') AND n.nspname NOT IN ('pg_catalog','information_schema','pg_toast') ORDER BY 1,2,3;

SELECT '06_columns' AS section, n.nspname AS schema_name, c.relname AS table_name, a.attnum, a.attname,
       format_type(a.atttypid, a.atttypmod) AS data_type, a.attnotnull, pg_get_expr(ad.adbin, ad.adrelid) AS default_expr,
       co.collname AS collation
FROM pg_attribute a JOIN pg_class c ON c.oid=a.attrelid JOIN pg_namespace n ON n.oid=c.relnamespace
LEFT JOIN pg_attrdef ad ON ad.adrelid=a.attrelid AND ad.adnum=a.attnum
LEFT JOIN pg_collation co ON co.oid=a.attcollation
WHERE c.relkind IN ('r','p') AND a.attnum > 0 AND NOT a.attisdropped
  AND n.nspname NOT IN ('pg_catalog','information_schema','pg_toast') ORDER BY 2,3,4;

SELECT '07_indexes' AS section, n.nspname AS schema_name, c.relname AS table_name, ic.relname AS index_name,
       am.amname AS access_method, i.indisunique, i.indisprimary, i.indisexclusion, i.indisvalid, i.indisready, i.indislive,
       pg_get_indexdef(i.indexrelid) AS index_def, pg_get_expr(i.indpred, i.indrelid) AS predicate,
       (SELECT string_agg(pg_get_indexdef(i.indexrelid, k, true), ',' ORDER BY k) FROM generate_series(1, i.indnkeyatts) k) AS key_exprs,
       (SELECT string_agg(a.attname, ',' ORDER BY ord) FROM unnest(i.indkey::int2[]) WITH ORDINALITY u(attnum, ord) LEFT JOIN pg_attribute a ON a.attrelid=i.indrelid AND a.attnum=u.attnum WHERE u.ord > i.indnkeyatts) AS include_columns,
       c.reloptions AS reloptions
FROM pg_index i JOIN pg_class c ON c.oid=i.indrelid JOIN pg_class ic ON ic.oid=i.indexrelid JOIN pg_namespace n ON n.oid=c.relnamespace JOIN pg_am am ON am.oid=ic.relam
WHERE n.nspname NOT IN ('pg_catalog','information_schema','pg_toast') ORDER BY 2,3,4;

SELECT '08_constraints' AS section, n.nspname AS schema_name, c.relname AS table_name, con.conname, con.contype,
       pg_get_constraintdef(con.oid) AS constraint_def
FROM pg_constraint con JOIN pg_class c ON c.oid=con.conrelid JOIN pg_namespace n ON n.oid=c.relnamespace
WHERE n.nspname NOT IN ('pg_catalog','information_schema','pg_toast') ORDER BY 2,3,4;

SELECT '09_triggers' AS section, n.nspname AS schema_name, c.relname AS table_name, t.tgname, pg_get_triggerdef(t.oid) AS trigger_def, t.tgenabled
FROM pg_trigger t JOIN pg_class c ON c.oid=t.tgrelid JOIN pg_namespace n ON n.oid=c.relnamespace
WHERE NOT t.tgisinternal AND n.nspname NOT IN ('pg_catalog','information_schema','pg_toast') ORDER BY 2,3,4;

SELECT '10_migration_history_objects' AS section, n.nspname AS schema_name, c.relname, c.relkind
FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
WHERE (c.relname ILIKE '%migration%' OR c.relname ILIKE '%schema_migration%' OR c.relname ILIKE '%010_r04%') ORDER BY 2,3;

-- 010 迁移预期对象存在性（仅目录读取，不访问/修改业务表）
WITH expected_indexes(name) AS (VALUES
 ('ux_hazards_client_request_id'),('idx_hazards_township'),('idx_hazards_submitter'),('idx_hazards_assignee'),
 ('ux_gir_client_request_id'),('idx_gir_submitter'),('idx_gir_town'),
 ('ux_mobile_dispatch_client_request_id'),('idx_mobile_dispatch_assignee'),('idx_mobile_dispatch_assigner'),('idx_mobile_dispatch_record')
)
SELECT '11_expected_010_indexes' AS section, e.name AS expected_index, ic.relname AS found_index,
       n.nspname AS schema_name, c.relname AS table_name, pg_get_indexdef(i.indexrelid) AS actual_def
FROM expected_indexes e
LEFT JOIN pg_class ic ON ic.relname=e.name AND ic.relkind='i'
LEFT JOIN pg_namespace n ON n.oid=ic.relnamespace
LEFT JOIN pg_index i ON i.indexrelid=ic.oid
LEFT JOIN pg_class c ON c.oid=i.indrelid
ORDER BY e.name;

SELECT '12_named_index_conflicts' AS section, ic.relname AS index_name, count(*) OVER (PARTITION BY ic.relname) AS name_count,
       n.nspname AS schema_name, c.relname AS table_name, pg_get_indexdef(i.indexrelid) AS index_def
FROM pg_class ic JOIN pg_namespace n ON n.oid=ic.relnamespace JOIN pg_index i ON i.indexrelid=ic.oid JOIN pg_class c ON c.oid=i.indrelid
WHERE ic.relkind='i' AND ic.relname IN ('ux_hazards_client_request_id','idx_hazards_township','idx_hazards_submitter','idx_hazards_assignee',
 'ux_gir_client_request_id','idx_gir_submitter','idx_gir_town',
 'ux_mobile_dispatch_client_request_id','idx_mobile_dispatch_assignee','idx_mobile_dispatch_assigner','idx_mobile_dispatch_record')
ORDER BY 1,2,3;

WITH expected_cols(table_name, column_name) AS (VALUES
 ('hazards','township'),('hazards','category'),('hazards','status'),('hazards','assigned_to_employee_id'),('hazards','created_at'),
 ('hazards','client_request_id'),('hazards','source'),('hazards','submitter_user_id'),('hazards','submitter_employee_id'),
 ('hazards','submitter_name'),('hazards','submitter_dept'),('hazards','assigned_by_employee_id'),('hazards','assign_note'),
 ('hazards','assigned_at'),('hazards','rectify_note'),('hazards','rectify_photos'),('hazards','rectified_at'),('hazards','review_note'),
 ('hazards','review_result'),('hazards','reviewer_employee_id'),('hazards','reviewed_at'),('hazards','patrol_record_id'),
 ('hazards','ai_fill'),('hazards','deleted_at'),
 ('mobile_dispatch_tasks','client_request_id'),('mobile_dispatch_tasks','assigner_employee_id'),('mobile_dispatch_tasks','assignee_employee_id'),
 ('mobile_dispatch_tasks','record_type'),('mobile_dispatch_tasks','record_id'),('mobile_dispatch_tasks','status'),('mobile_dispatch_tasks','created_at'),
 ('grid_inspection_records','submitter_employee_id'),('grid_inspection_records','created_at'),('grid_inspection_records','client_request_id'),
 ('grid_inspection_records','submitter_user_id'),('grid_inspection_records','submitter_name'),('grid_inspection_records','town'),
 ('grid_inspection_records','department'),('grid_inspection_records','status'),('grid_inspection_records','hazard_id'),
 ('grid_inspection_records','photos'),('grid_inspection_records','payload'),('grid_inspection_records','deleted_at'),
 ('training_activity_records','submitter_employee_id'),('training_activity_records','review_status'),
 ('training_activity_records','month'),('training_activity_records','record_status')
)
SELECT '13_expected_010_columns' AS section, ec.table_name, ec.column_name,
       a.attname IS NOT NULL AS column_exists, format_type(a.atttypid, a.atttypmod) AS data_type
FROM expected_cols ec
LEFT JOIN pg_class c ON c.relname=ec.table_name AND c.relkind IN ('r','p')
LEFT JOIN pg_namespace n ON n.oid=c.relnamespace AND n.nspname='public'
LEFT JOIN pg_attribute a ON a.attrelid=c.oid AND a.attname=ec.column_name AND a.attnum > 0 AND NOT a.attisdropped
ORDER BY ec.table_name, ec.column_name;

SELECT '14_table_privileges_for_current_role' AS section, n.nspname AS schema_name, c.relname AS table_name,
       has_table_privilege(c.oid,'SELECT') AS can_select, has_table_privilege(c.oid,'INSERT') AS can_insert,
       has_table_privilege(c.oid,'UPDATE') AS can_update, has_table_privilege(c.oid,'DELETE') AS can_delete,
       has_table_privilege(c.oid,'TRUNCATE') AS can_truncate, has_table_privilege(c.oid,'REFERENCES') AS can_references,
       has_table_privilege(c.oid,'TRIGGER') AS can_trigger
FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
WHERE c.relkind IN ('r','p','v','m') AND n.nspname NOT IN ('pg_catalog','information_schema','pg_toast') ORDER BY 2,3;

SELECT '15_sequences' AS section, n.nspname AS schema_name, c.relname AS sequence_name, pg_get_userbyid(c.relowner) AS owner
FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE c.relkind='S' ORDER BY 2,3;

SELECT '16_functions_triggers_required' AS section, n.nspname AS schema_name, p.proname, pg_get_function_identity_arguments(p.oid) AS args
FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
WHERE n.nspname='public' AND (p.proname ILIKE '%migration%' OR p.proname ILIKE '%fingerprint%' OR p.proname ILIKE '%opclass%') ORDER BY 2,3;

ROLLBACK;
SELECT '17_readonly_session_end' AS section, current_setting('transaction_read_only') AS transaction_read_only_after_rollback;


