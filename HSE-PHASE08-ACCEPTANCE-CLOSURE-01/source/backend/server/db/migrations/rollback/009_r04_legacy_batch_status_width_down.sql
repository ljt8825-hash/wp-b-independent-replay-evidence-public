-- 回滚 009：仅当不存在 completed_with_errors 行时可缩回 varchar(16)
ALTER TABLE public.legacy_migration_batches
  ALTER COLUMN status TYPE character varying(16) USING status::character varying(16);