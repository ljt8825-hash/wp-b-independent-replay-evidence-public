-- 009: completed_with_errors 超过原 status varchar(16) 长度，扩展为 varchar(24)
ALTER TABLE public.legacy_migration_batches
  ALTER COLUMN status TYPE character varying(24) USING status::character varying(24);