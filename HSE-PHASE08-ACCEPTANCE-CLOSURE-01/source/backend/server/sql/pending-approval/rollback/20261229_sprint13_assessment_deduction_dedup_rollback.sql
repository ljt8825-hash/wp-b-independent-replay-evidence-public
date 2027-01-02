-- ============================================================
-- 回滚候选：20261229_sprint13_assessment_deduction_dedup.sql（Sprint-13 WP-C）
-- 任务：HSE-SPRINT13-WP-C-ASSESSMENT
--
-- 逆序删除本文件上回段新增对象：
--   1) 月度模式 / 事件模式业务唯一索引；
--   2) 事件日志重试/补偿可观测性列。
--
-- 数据影响：
--   * 仅移除 DB 唯一兜底与重试字段；既有扣分行/事件行不删除、不改分值。
--   * 回滚后并发去重回到引擎预检 + 事件日志唯一键口径（Sprint-12 现状）。
-- 幂等：DROP IF EXISTS / 存在性判断，可重复执行；不触碰 BASE 身份表主键/权限/RLS。
-- ============================================================

BEGIN;

DROP INDEX IF EXISTS uq_deduction_monthly_bizkey;
DROP INDEX IF EXISTS uq_deduction_event_bizkey;

DO $$
BEGIN
  IF to_regclass('public.hse_assessment_event_log') IS NOT NULL THEN
    ALTER TABLE hse_assessment_event_log DROP COLUMN IF EXISTS retry_count;
    ALTER TABLE hse_assessment_event_log DROP COLUMN IF EXISTS next_retry_at;
    ALTER TABLE hse_assessment_event_log DROP COLUMN IF EXISTS last_retry_at;
  END IF;
END $$;

COMMIT;
