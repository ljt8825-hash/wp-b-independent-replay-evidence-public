-- R04 双数据底座预部署：补齐核心业务事务内审计表前提（幂等，不修改既有基础表 users/employee）。
-- 说明：001_r03_core_tables.sql 的 activity/training/outbox 事务会在同一事务写 public.sys_operation_log；
-- 生产基础库通常已存在，本迁移用于预生产/新集群可重复部署，不删除、不覆盖既有列与数据。

CREATE TABLE IF NOT EXISTS public.sys_operation_log (
  id            SERIAL PRIMARY KEY,
  user_id       INTEGER NOT NULL,
  username      VARCHAR(100) NOT NULL DEFAULT '',
  action        VARCHAR(50) NOT NULL DEFAULT '',
  module        VARCHAR(100) NOT NULL DEFAULT 'system',
  description   TEXT,
  ip_address    VARCHAR(50),
  user_agent    VARCHAR(500),
  status_code   INTEGER DEFAULT 200,
  detail        JSONB,
  created_at    TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_operation_log_user_id ON public.sys_operation_log(user_id);
CREATE INDEX IF NOT EXISTS idx_operation_log_module ON public.sys_operation_log(module);
CREATE INDEX IF NOT EXISTS idx_operation_log_action ON public.sys_operation_log(action);
CREATE INDEX IF NOT EXISTS idx_operation_log_created_at ON public.sys_operation_log(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_operation_log_user_action ON public.sys_operation_log(user_id, action);