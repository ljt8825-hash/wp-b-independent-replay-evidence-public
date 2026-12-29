-- FIX07 WP-E 监控查询基线（只读；用于接入 Prometheus/Postgres Exporter 或运维定时巡检）
-- 所有查询均在 READ ONLY 事务中执行；阈值在告警规则中配置，本文件只固定指标口径。
BEGIN TRANSACTION READ ONLY;

-- M1 Outbox 积压：按状态统计数量与最老记录等待秒数（阈值建议 pending+retry_wait>100 或 oldest>300s 告警）
SELECT status, count(*)::bigint AS rows,
       COALESCE(max(extract(epoch FROM (now() - created_at)))::bigint, 0) AS oldest_age_seconds
FROM public.pg_sync_outbox
GROUP BY status ORDER BY status;

-- M2 Outbox 可重试到期积压 / 处理中租约超时（建议到期>50 或 processing 超过 10 分钟告警）
SELECT count(*) FILTER (WHERE status IN ('pending','retry_wait') AND next_retry_at <= now())::bigint AS due_now,
       count(*) FILTER (WHERE status = 'processing' AND locked_at < now() - interval '10 minutes')::bigint AS stale_processing,
       count(*) FILTER (WHERE status = 'dead')::bigint AS dead_letters,
       COALESCE(max(attempts), 0)::int AS max_attempts
FROM public.pg_sync_outbox;

-- M3 飞书同步失败：Outbox 最近错误与 external_record_map 同步异常
SELECT aggregate_type, status, count(*)::bigint AS rows
FROM public.pg_sync_outbox WHERE last_error IS NOT NULL GROUP BY aggregate_type, status ORDER BY 1,2;
SELECT biz_type, sync_status, count(*)::bigint AS rows
FROM public.external_record_map WHERE sync_status <> 'synced' GROUP BY biz_type, sync_status ORDER BY 1,2;

-- M4 Worker 心跳：以最近 done/processed_at 与最新租约作为活性代理指标（Worker 进程健康另由 Docker restart/日志观测）
SELECT COALESCE(max(processed_at), to_timestamp(0)) AS last_processed_at,
       extract(epoch FROM (now() - COALESCE(max(processed_at), now())))::bigint AS seconds_since_last_done
FROM public.pg_sync_outbox WHERE status = 'done';
SELECT count(*)::bigint AS active_processing_leases, COALESCE(max(locked_at), to_timestamp(0)) AS newest_lease_at
FROM public.pg_sync_outbox WHERE status = 'processing';

-- M5 PG 连接池：按应用/状态统计连接数（阈值按 DB max_connections 与连接池上限配置）
SELECT COALESCE(application_name,'(empty)') AS application_name, state, count(*)::bigint AS connections
FROM pg_stat_activity WHERE datname = current_database() GROUP BY 1,2 ORDER BY 1,2;
SELECT count(*)::bigint AS total_connections,
       (SELECT setting::int FROM pg_settings WHERE name='max_connections') AS max_connections
FROM pg_stat_activity WHERE datname = current_database();

-- M6 附件失败与 GC 积压
SELECT status, count(*)::bigint AS rows, COALESCE(max(extract(epoch FROM (now() - created_at)))::bigint,0) AS oldest_age_seconds
FROM public.attachment_storage_gc_tasks GROUP BY status ORDER BY status;
SELECT biz_type, count(*)::bigint AS rows FROM public.biz_attachments
WHERE status IN ('error','failed') OR bucket IS NULL OR bucket='' OR object_key IS NULL OR object_key='' OR sha256 IS NULL OR sha256=''
GROUP BY biz_type ORDER BY 1;

-- M7 权限异常：active 微信绑定指向缺失/已删除员工；active 用户未绑定员工；敏感失败登录/锁定（若存在审计表）
SELECT count(*)::bigint AS active_bindings_to_missing_or_deleted_employee
FROM public.wechat_user_bindings b LEFT JOIN public.employee e ON e.id=b.employee_id
WHERE b.bind_status='active' AND (e.id IS NULL OR e.is_deleted = true);
SELECT count(*)::bigint AS active_users_without_employee
FROM public.users WHERE is_active = true AND (employee_id IS NULL OR employee_id = 0);

-- M8 历史迁移失败/孤儿
SELECT count(*)::bigint AS unmapped_legacy_records FROM public.legacy_migration_records WHERE status <> 'mapped';
SELECT count(*)::bigint AS orphan_legacy_records FROM public.legacy_migration_records WHERE status = 'orphan';
SELECT count(*)::bigint AS migration_failures FROM public.legacy_migration_failures;

ROLLBACK;