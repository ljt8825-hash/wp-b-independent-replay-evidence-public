-- R03 WP1 rollback for 001_r03_core_tables.sql
-- 逆外键依赖顺序 DROP；不动 users / employee 等 BASE 既有表。
DROP TABLE IF EXISTS public.external_record_map;
DROP TABLE IF EXISTS public.pg_sync_outbox;
DROP TABLE IF EXISTS public.biz_attachments;
DROP TABLE IF EXISTS public.wechat_user_bindings;
DROP TABLE IF EXISTS public.employee_induction_records;
DROP TABLE IF EXISTS public.training_activity_records;
