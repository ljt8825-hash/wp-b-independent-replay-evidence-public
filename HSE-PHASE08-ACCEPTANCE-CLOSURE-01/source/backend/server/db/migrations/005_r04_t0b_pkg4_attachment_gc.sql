-- R04 T0B PKG-4：私有附件存储补偿任务表（纯技术基础设施，不含业务策略默认值）
-- 用途：
--   1) 上传对象 put 成功后 DB 落库失败且即时 COS 删除补偿失败时，持久化记录待删除对象；
--   2) 两阶段孤儿清理中已认领（staging -> orphan）但 COS delete 失败/超时的对象重试。
-- 说明：不修改 biz_attachments 的 status CHECK 枚举与业务列。

CREATE TABLE IF NOT EXISTS public.attachment_storage_gc_tasks (
  id              bigserial PRIMARY KEY,
  task_type       varchar(32) NOT NULL DEFAULT 'compensate_delete'
                  CHECK (task_type IN ('compensate_upload', 'compensate_delete', 'gc_delete_failed')),
  bucket          varchar(64) NOT NULL,
  object_key      varchar(255) NOT NULL,
  attachment_id   bigint REFERENCES public.biz_attachments(id) ON DELETE SET NULL,
  reason          varchar(64) NOT NULL DEFAULT 'unknown',
  status          varchar(20) NOT NULL DEFAULT 'pending'
                  CHECK (status IN ('pending', 'processing', 'done', 'dead')),
  attempts        integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  next_retry_at   timestamptz NOT NULL DEFAULT now(),
  locked_at       timestamptz,
  locked_by       varchar(64),
  last_error      text,
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now()
);

-- 同一 (bucket, object_key) 在活跃队列中最多一条任务（幂等去重；done/dead 保留审计历史）
CREATE UNIQUE INDEX IF NOT EXISTS ux_attachment_storage_gc_tasks_active_object
  ON public.attachment_storage_gc_tasks (bucket, object_key)
  WHERE status IN ('pending', 'processing');

CREATE INDEX IF NOT EXISTS idx_attachment_storage_gc_tasks_due
  ON public.attachment_storage_gc_tasks (status, next_retry_at, id);

CREATE INDEX IF NOT EXISTS idx_attachment_storage_gc_tasks_lease
  ON public.attachment_storage_gc_tasks (status, locked_at)
  WHERE status = 'processing';

CREATE INDEX IF NOT EXISTS idx_attachment_storage_gc_tasks_attachment_id
  ON public.attachment_storage_gc_tasks (attachment_id)
  WHERE attachment_id IS NOT NULL;

CREATE OR REPLACE FUNCTION public.tg_attachment_storage_gc_tasks_updated_at()
RETURNS trigger AS $$
BEGIN
  NEW.updated_at = now();
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_attachment_storage_gc_tasks_updated_at ON public.attachment_storage_gc_tasks;
CREATE TRIGGER trg_attachment_storage_gc_tasks_updated_at
  BEFORE UPDATE ON public.attachment_storage_gc_tasks
  FOR EACH ROW EXECUTE FUNCTION public.tg_attachment_storage_gc_tasks_updated_at();
