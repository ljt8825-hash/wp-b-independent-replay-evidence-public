-- FIX07 WP-E 迁移前后记录数核对（只读；仅在隔离测试库演练或获批的生产只读窗口执行）
-- 用法：psql "host=... port=... user=<readonly> dbname=<db>" -v ON_ERROR_STOP=1 -f wp-e-pre-post-count.sql
-- 说明：输出包含数据库名、事务只读状态、采样时间、16 张核心/控制面表的精确行数；
--       迁移前与迁移后各执行一次，保存原始 stdout 作为对账证据。
BEGIN TRANSACTION READ ONLY;
SELECT current_database() AS database_name,
       current_setting('transaction_read_only') AS read_only,
       now() AS sampled_at,
       current_user AS sampled_by;

SELECT 'attachment_storage_gc_tasks'::text AS table_name, count(*)::bigint AS row_count FROM public.attachment_storage_gc_tasks
UNION ALL SELECT 'biz_attachments', count(*) FROM public.biz_attachments
UNION ALL SELECT 'employee', count(*) FROM public.employee
UNION ALL SELECT 'employee_induction_records', count(*) FROM public.employee_induction_records
UNION ALL SELECT 'external_record_map', count(*) FROM public.external_record_map
UNION ALL SELECT 'grid_inspection_records', count(*) FROM public.grid_inspection_records
UNION ALL SELECT 'hazards', count(*) FROM public.hazards
UNION ALL SELECT 'legacy_migration_batches', count(*) FROM public.legacy_migration_batches
UNION ALL SELECT 'legacy_migration_failures', count(*) FROM public.legacy_migration_failures
UNION ALL SELECT 'legacy_migration_records', count(*) FROM public.legacy_migration_records
UNION ALL SELECT 'pg_sync_outbox', count(*) FROM public.pg_sync_outbox
UNION ALL SELECT 'schema_migrations', count(*) FROM public.schema_migrations
UNION ALL SELECT 'sys_operation_log', count(*) FROM public.sys_operation_log
UNION ALL SELECT 'training_activity_records', count(*) FROM public.training_activity_records
UNION ALL SELECT 'users', count(*) FROM public.users
UNION ALL SELECT 'wechat_user_bindings', count(*) FROM public.wechat_user_bindings
ORDER BY table_name;

-- 历史迁移账本状态分布（用于定位未映射/孤儿/失败）
SELECT status, count(*)::bigint AS row_count FROM public.legacy_migration_records GROUP BY status ORDER BY status;
SELECT entity, status, count(*)::bigint AS row_count FROM public.legacy_migration_records GROUP BY entity, status ORDER BY entity, status;
SELECT batch_id, status, total_lines, processed_lines, staged_count, orphan_count, failed_count, checkpoint_line
FROM public.legacy_migration_batches ORDER BY started_at DESC;

ROLLBACK;