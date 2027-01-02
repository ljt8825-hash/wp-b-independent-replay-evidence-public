-- R04 双数据底座：历史 H5/飞书数据迁移账本（可重复执行、断点续跑、失败记录与对账基础）
-- 本迁移只建立迁移控制面，不创建/修改正式业务表；真实业务映射由迁移工具按显式规则写入。

CREATE TABLE IF NOT EXISTS public.legacy_migration_batches (
  batch_id         varchar(64) PRIMARY KEY,
  source_file      text NOT NULL,
  source_sha256    char(64) NOT NULL,
  dry_run          boolean NOT NULL DEFAULT false,
  status           varchar(16) NOT NULL DEFAULT 'running'
                   CHECK (status IN ('running', 'completed', 'failed')),
  total_lines      integer NOT NULL DEFAULT 0,
  processed_lines  integer NOT NULL DEFAULT 0,
  staged_count     integer NOT NULL DEFAULT 0,
  orphan_count     integer NOT NULL DEFAULT 0,
  failed_count     integer NOT NULL DEFAULT 0,
  checkpoint_line  integer NOT NULL DEFAULT 0,
  last_error       text,
  started_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  completed_at     timestamptz
);

CREATE TABLE IF NOT EXISTS public.legacy_migration_records (
  id                bigserial PRIMARY KEY,
  batch_id          varchar(64) NOT NULL REFERENCES public.legacy_migration_batches(batch_id),
  source            varchar(32) NOT NULL,
  entity            varchar(32) NOT NULL,
  legacy_id         varchar(128) NOT NULL,
  legacy_parent_id  varchar(128),
  normalized        jsonb NOT NULL,
  payload_sha256    char(64) NOT NULL,
  target_table      varchar(64),
  target_pg_id      bigint,
  status            varchar(16) NOT NULL DEFAULT 'staged'
                    CHECK (status IN ('staged', 'mapped', 'orphan')),
  first_seen_line   integer NOT NULL,
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT uq_legacy_migration_source_entity_id UNIQUE (source, entity, legacy_id)
);
CREATE INDEX IF NOT EXISTS idx_legacy_migration_records_batch ON public.legacy_migration_records (batch_id);
CREATE INDEX IF NOT EXISTS idx_legacy_migration_records_entity_status ON public.legacy_migration_records (source, entity, status);
CREATE INDEX IF NOT EXISTS idx_legacy_migration_records_parent ON public.legacy_migration_records (source, legacy_parent_id) WHERE legacy_parent_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS public.legacy_migration_failures (
  id            bigserial PRIMARY KEY,
  batch_id      varchar(64) NOT NULL REFERENCES public.legacy_migration_batches(batch_id),
  line_no       integer NOT NULL,
  entity        varchar(32),
  legacy_id     varchar(128),
  error_code    varchar(64) NOT NULL,
  error_message text NOT NULL,
  raw_sha256    char(64),
  created_at    timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT uq_legacy_migration_failure_batch_line UNIQUE (batch_id, line_no)
);
CREATE INDEX IF NOT EXISTS idx_legacy_migration_failures_code ON public.legacy_migration_failures (error_code);