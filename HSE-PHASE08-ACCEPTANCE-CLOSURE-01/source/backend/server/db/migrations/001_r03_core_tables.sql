-- R03 WP1: 六张规划核心表（PostgreSQL 13+，gen_random_uuid() 内置）
-- 说明：本文件不含 BEGIN/COMMIT，由 run-migrations.cjs 在单事务内执行并写入 schema_migrations 账本。
-- 前置依赖：public.users(id integer)、public.employee(id bigint) 已存在（BASE 既有表，本脚本不创建/修改生产基础表）。

-- 1. training_activity_records（统一活动批次主表）
CREATE TABLE IF NOT EXISTS public.training_activity_records (
  id                      bigserial PRIMARY KEY,
  biz_uuid                uuid NOT NULL DEFAULT gen_random_uuid() UNIQUE,
  record_no               varchar(24) NOT NULL UNIQUE,
  batch_no                varchar(32) NOT NULL,
  activity_kind           varchar(32) NOT NULL
                          CHECK (activity_kind IN ('daily_training', 'monthly_training', 'weekly_meeting', 'driver_three_check', 'onboarding')),
  training_category       varchar(32),
  state_code              varchar(24) NOT NULL
                          CHECK (state_code IN ('uploaded', 'not_held')),
  no_reason               varchar(100)
                          CHECK (
                            (state_code = 'not_held' AND no_reason IS NOT NULL AND char_length(btrim(no_reason)) BETWEEN 1 AND 100)
                            OR (state_code <> 'not_held')
                          ),
  submitter_user_id       integer REFERENCES public.users(id),
  submitter_employee_id   bigint NOT NULL REFERENCES public.employee(id),
  submitter_name          varchar(100),
  submitter_dept          varchar(100) NOT NULL,
  submitter_role_label    varchar(32),
  town                    varchar(64) NOT NULL,
  month                   char(7) NOT NULL CHECK (month ~ '^\d{4}-(0[1-9]|1[0-2])$'),
  train_date              date,
  week_start              date,
  week_end                date
                          CHECK (
                            (week_start IS NULL AND week_end IS NULL)
                            OR (week_start IS NOT NULL AND week_end IS NOT NULL AND week_end - week_start = 6)
                          ),
  subject_employee_id     bigint REFERENCES public.employee(id),
  subject_code_snapshot   varchar(50),
  subject_name_snapshot   varchar(100),
  hire_date_snapshot      date,
  review_status           varchar(20) NOT NULL DEFAULT 'pending'
                          CHECK (review_status IN ('pending', 'approved', 'rejected')),
  record_status           varchar(16) NOT NULL DEFAULT 'active'
                          CHECK (record_status IN ('active', 'voided')),
  version                 integer NOT NULL DEFAULT 1 CHECK (version >= 1),
  origin_activity_id      bigint REFERENCES public.training_activity_records(id),
  reviewer_employee_id    bigint REFERENCES public.employee(id),
  reviewer_name           varchar(100),
  reviewed_at             timestamptz,
  reject_reason           varchar(200),
  review_note             varchar(200),
  client_request_id       varchar(64) NOT NULL UNIQUE,
  remark                  varchar(200),
  sync_revision           bigint NOT NULL DEFAULT 1 CHECK (sync_revision >= 1),
  migration_batch_id      varchar(40),
  created_at              timestamptz NOT NULL DEFAULT now(),
  updated_at              timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_tar_kind_month ON public.training_activity_records (activity_kind, month);
CREATE INDEX IF NOT EXISTS idx_tar_town_month ON public.training_activity_records (town, month);
CREATE INDEX IF NOT EXISTS idx_tar_review_status ON public.training_activity_records (review_status, record_status);
CREATE INDEX IF NOT EXISTS idx_tar_submitter ON public.training_activity_records (submitter_employee_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_tar_batch_no ON public.training_activity_records (batch_no);

-- 2. employee_induction_records（三级教育完成状态，一人一行；工号快照为字符串，防丢前导零）
CREATE TABLE IF NOT EXISTS public.employee_induction_records (
  employee_id              bigint PRIMARY KEY REFERENCES public.employee(id),
  employee_code_snapshot   varchar(50),
  employee_name_snapshot   varchar(100),
  dept_snapshot            varchar(100),
  town                     varchar(100),
  team_snapshot            varchar(100),
  job_snapshot             varchar(100),
  completion_state         varchar(20) NOT NULL DEFAULT 'completed'
                           CHECK (completion_state = 'completed'),
  completion_method        varchar(32) NOT NULL
                           CHECK (completion_method IN ('review_approved', 'manual', 'migrated')),
  completion_method_label  varchar(50),
  completed_date           date NOT NULL,
  source_activity_id       bigint REFERENCES public.training_activity_records(id),
  manual_operator_user_id  integer REFERENCES public.users(id),
  manual_operator_name     varchar(100),
  manual_at                timestamptz,
  remark                   varchar(200),
  record_status            varchar(16) NOT NULL DEFAULT 'active'
                           CHECK (record_status IN ('active', 'voided')),
  sync_revision            bigint NOT NULL DEFAULT 1 CHECK (sync_revision >= 1),
  migration_batch_id       varchar(40),
  created_at               timestamptz NOT NULL DEFAULT now(),
  updated_at               timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_eir_town ON public.employee_induction_records (town);
CREATE INDEX IF NOT EXISTS idx_eir_source_activity ON public.employee_induction_records (source_activity_id);

-- 3. wechat_user_bindings（OpenID 与 HSE 账号唯一绑定；解绑保留审计行）
CREATE TABLE IF NOT EXISTS public.wechat_user_bindings (
  id                        bigserial PRIMARY KEY,
  appid                     varchar(32) NOT NULL,
  openid                    varchar(64) NOT NULL,
  unionid                   varchar(64),
  user_id                   integer NOT NULL REFERENCES public.users(id),
  employee_id               bigint NOT NULL REFERENCES public.employee(id),
  bind_status               varchar(20) NOT NULL DEFAULT 'active'
                            CHECK (bind_status IN ('active', 'unbound')),
  bind_method               varchar(24) NOT NULL DEFAULT 'password'
                            CHECK (bind_method IN ('password', 'phone_verify', 'admin_manual')),
  bound_at                  timestamptz NOT NULL DEFAULT now(),
  unbound_at                timestamptz,
  unbound_by                integer REFERENCES public.users(id),
  unbind_reason             text,
  session_invalid_before    timestamptz,
  last_login_at             timestamptz,
  created_at                timestamptz NOT NULL DEFAULT now(),
  updated_at                timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT uq_wx_binding_app_openid UNIQUE (appid, openid)
);
CREATE UNIQUE INDEX IF NOT EXISTS ux_wx_binding_app_user_active
  ON public.wechat_user_bindings (appid, user_id) WHERE bind_status = 'active';
CREATE INDEX IF NOT EXISTS idx_wx_binding_employee ON public.wechat_user_bindings (employee_id);

-- 4. biz_attachments（统一附件元数据；私有 COS object_key，绝不存公开 URL 为正式定位）
CREATE TABLE IF NOT EXISTS public.biz_attachments (
  id                        bigserial PRIMARY KEY,
  biz_type                  varchar(32)
                            CHECK (biz_type IS NULL OR biz_type IN ('patrol', 'hazard', 'training_activity', 'employee_induction')),
  biz_id                    bigint,
  slot                      varchar(32),
  sort_no                   int NOT NULL DEFAULT 0,
  storage_provider          varchar(16) NOT NULL DEFAULT 'cos',
  bucket                    varchar(64) NOT NULL,
  object_key                varchar(255) NOT NULL UNIQUE,
  original_name             varchar(255),
  mime_type                 varchar(64) NOT NULL CHECK (mime_type IN ('image/jpeg', 'image/png')),
  size_bytes                bigint NOT NULL CHECK (size_bytes > 0),
  sha256                    char(64) NOT NULL,
  width                     integer,
  height                    integer,
  status                    varchar(16) NOT NULL DEFAULT 'staging'
                            CHECK (status IN ('staging', 'bound', 'orphan', 'deleted')),
  uploader_user_id          integer NOT NULL REFERENCES public.users(id),
  uploader_employee_id      bigint,
  legacy_feishu_file_token   varchar(64),
  legacy_source_base        varchar(32),
  migration_batch_id        varchar(40),
  bound_at                  timestamptz,
  created_at                timestamptz NOT NULL DEFAULT now(),
  updated_at                timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS ux_biz_attachments_object_key ON public.biz_attachments (object_key);
CREATE INDEX IF NOT EXISTS idx_biz_attachments_biz ON public.biz_attachments (biz_type, biz_id) WHERE status = 'bound';
CREATE INDEX IF NOT EXISTS idx_biz_attachments_uploader ON public.biz_attachments (uploader_user_id, status);
CREATE INDEX IF NOT EXISTS idx_biz_attachments_orphan_scan ON public.biz_attachments (status, created_at) WHERE status = 'staging';

-- 5. pg_sync_outbox（Outbox 可靠同步队列）
CREATE TABLE IF NOT EXISTS public.pg_sync_outbox (
  id              bigserial PRIMARY KEY,
  aggregate_type  varchar(32) NOT NULL CHECK (aggregate_type IN ('patrol', 'activity', 'hazard', 'induction_ledger')),
  aggregate_id    bigint NOT NULL,
  sync_revision   bigint NOT NULL CHECK (sync_revision >= 1),
  event_type      varchar(16) NOT NULL DEFAULT 'upsert' CHECK (event_type IN ('upsert', 'void')),
  status          varchar(20) NOT NULL DEFAULT 'pending'
                  CHECK (status IN ('pending', 'processing', 'retry_wait', 'done', 'dead')),
  attempts        integer NOT NULL DEFAULT 0,
  reclaim_count   integer NOT NULL DEFAULT 0,
  next_retry_at   timestamptz NOT NULL DEFAULT now(),
  locked_at       timestamptz,
  locked_by       varchar(64),
  payload         jsonb NOT NULL DEFAULT '{}'::jsonb,
  last_error      text,
  created_at      timestamptz NOT NULL DEFAULT now(),
  processed_at    timestamptz
);
CREATE UNIQUE INDEX IF NOT EXISTS ux_pg_sync_outbox_active_dedup
  ON public.pg_sync_outbox (aggregate_type, aggregate_id, sync_revision, event_type)
  WHERE status IN ('pending', 'processing', 'retry_wait');
CREATE INDEX IF NOT EXISTS idx_pg_sync_outbox_status_retry ON public.pg_sync_outbox (status, next_retry_at);
CREATE INDEX IF NOT EXISTS idx_pg_sync_outbox_agg_rev ON public.pg_sync_outbox (aggregate_type, aggregate_id, sync_revision DESC);
CREATE INDEX IF NOT EXISTS idx_pg_sync_outbox_lease ON public.pg_sync_outbox (status, locked_at) WHERE status = 'processing';

-- 6. external_record_map（PG ↔ 飞书 映射与同步状态）
CREATE TABLE IF NOT EXISTS public.external_record_map (
  id                          bigserial PRIMARY KEY,
  biz_type                    varchar(32) NOT NULL CHECK (biz_type IN ('patrol', 'activity', 'hazard', 'induction_ledger')),
  pg_table                    varchar(64) NOT NULL CHECK (pg_table IN ('grid_inspection_records', 'training_activity_records', 'hazards', 'employee_induction_records')),
  pg_id                       bigint NOT NULL,
  feishu_app_token            varchar(32) NOT NULL,
  feishu_table_id             varchar(32) NOT NULL,
  feishu_record_id            varchar(32),
  last_synced_sync_revision   bigint NOT NULL DEFAULT 0,
  sync_hash                   varchar(64),
  sync_status                 varchar(20) NOT NULL DEFAULT 'pending'
                              CHECK (sync_status IN ('synced', 'pending', 'error', 'manual_review')),
  attachment_sync_state       jsonb NOT NULL DEFAULT '{}'::jsonb,
  migration_batch_id          varchar(40),
  last_error                  text,
  created_at                  timestamptz NOT NULL DEFAULT now(),
  updated_at                  timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT uq_external_map_pg_target UNIQUE (biz_type, pg_table, pg_id, feishu_app_token, feishu_table_id)
);
CREATE UNIQUE INDEX IF NOT EXISTS ux_external_record_map_feishu_rec
  ON public.external_record_map (biz_type, feishu_app_token, feishu_table_id, feishu_record_id)
  WHERE feishu_record_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_external_record_map_batch ON public.external_record_map (migration_batch_id);
CREATE INDEX IF NOT EXISTS idx_external_record_map_pg ON public.external_record_map (pg_table, pg_id);
