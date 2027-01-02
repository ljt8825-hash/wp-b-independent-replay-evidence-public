-- ============================================================
-- 回滚：FIX01 WP-B 事件补偿领取与并发安全
-- 配对文件：20261230_fix01_assessment_event_compensation.sql
-- 逆序：先删索引，再删 claimed_at 列。回滚前请确认无业务代码仍依赖 claimed_at。
-- 状态：EXTERNAL_APPROVAL_REQUIRED；隔离库 test_hse_fix01_assess 已实测往返。
-- ============================================================

BEGIN;

DROP INDEX IF EXISTS idx_assessment_event_claim;

DO $$
BEGIN
  IF to_regclass('public.hse_assessment_event_log') IS NOT NULL THEN
    IF EXISTS (
      SELECT 1 FROM information_schema.columns
      WHERE table_name = 'hse_assessment_event_log' AND column_name = 'claimed_at'
    ) THEN
      ALTER TABLE hse_assessment_event_log DROP COLUMN claimed_at;
    END IF;
  END IF;
END $$;

COMMIT;
