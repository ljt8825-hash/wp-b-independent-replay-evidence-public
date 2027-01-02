-- 回滚 008：恢复旧状态约束（若存在 completed_with_errors 行必须先处理，否则回滚会失败，避免静默丢状态）
ALTER TABLE public.legacy_migration_batches
  DROP CONSTRAINT IF EXISTS legacy_migration_batches_status_check;
ALTER TABLE public.legacy_migration_batches
  ADD CONSTRAINT legacy_migration_batches_status_check
  CHECK (status IN ('running', 'completed', 'failed'));