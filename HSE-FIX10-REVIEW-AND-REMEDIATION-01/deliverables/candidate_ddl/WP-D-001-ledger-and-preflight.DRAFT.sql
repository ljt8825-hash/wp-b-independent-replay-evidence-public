-- ============================================================================
-- DRAFT ONLY — WP-D 迁移账本与生产只读 preflight 参考，禁止直接对生产执行
-- 说明：当前 server/db/migrations/run-migrations.cjs 仅允许 test_* 库，不能用于生产。
-- 本文件不修改、不替代生产账本；仅给出经审批后新生产执行器所需的最小账本结构与预检查询。
-- ============================================================================

-- 1) 迁移账本参考结构（若生产不存在，才由受控迁移创建；若已存在，先只读核对列与约束）
CREATE TABLE IF NOT EXISTS public.schema_migrations (
  version      VARCHAR(64) PRIMARY KEY,
  name         VARCHAR(255) NOT NULL,
  sha256       CHAR(64) NOT NULL,
  execution_ms INTEGER NOT NULL DEFAULT 0,
  applied_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);

COMMENT ON TABLE public.schema_migrations IS '生产迁移账本：版本、名称、SQL SHA256、耗时、应用时间；由双人审批的受控执行器写入';

-- 2) 只读 preflight（仅 SELECT；在生产授权只读窗口由 DBA 执行并留证）
-- SELECT version, name, sha256, execution_ms, applied_at FROM public.schema_migrations ORDER BY version;
-- SELECT table_name FROM information_schema.tables WHERE table_schema='public' AND table_name IN
--   ('employee','users','file_records','sys_operation_log','training_activity_records','employee_induction_records','biz_attachments','pg_sync_outbox','external_record_map','violation_records','hse_assessment_rule') ORDER BY table_name;
-- SELECT table_name, column_name, data_type, is_nullable, column_default
--   FROM information_schema.columns WHERE table_schema='public' AND table_name IN
--   ('employee','users','file_records','sys_operation_log','violation_records','hse_assessment_rule')
--   ORDER BY table_name, ordinal_position;
-- SELECT indexname, indexdef FROM pg_indexes WHERE schemaname='public' AND tablename IN
--   ('file_records','sys_operation_log','employee','users','biz_attachments') ORDER BY tablename, indexname;
-- SELECT COUNT(*) AS file_records_rows FROM public.file_records;
-- SELECT COUNT(*) AS employee_rows FROM public.employee;
-- SELECT COUNT(*) AS users_rows FROM public.users;
-- SELECT rule_code, scope_config FROM public.hse_assessment_rule WHERE rule_code='VIOLATION003' AND is_deleted=false;