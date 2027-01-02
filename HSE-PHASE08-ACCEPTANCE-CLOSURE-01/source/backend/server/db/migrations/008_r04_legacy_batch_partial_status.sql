-- 008: 历史迁移批次支持“完成但存在异常记录”状态，避免部分失败被标记为完全成功
ALTER TABLE public.legacy_migration_batches
  DROP CONSTRAINT IF EXISTS legacy_migration_batches_status_check;
ALTER TABLE public.legacy_migration_batches
  ADD CONSTRAINT legacy_migration_batches_status_check
  CHECK (status IN ('running', 'completed', 'completed_with_errors', 'failed'));