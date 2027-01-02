-- ============================================================
-- 待审批候选迁移（PENDING APPROVAL）— FIX01 WP-B 事件补偿领取与并发安全
-- 任务：HSE-SPRINT13-FIX01-WP-B-ASSESSMENT
--
-- 归属与边界：
--   * 本文件由 WP-B（补偿与一致性工作线）提出，结构归属 WP-B / 权威迁移复核，
--     需并入 WP-B 有序候选链后方可在生产执行。
--   * 依赖顺序：必须晚于
--       20261229_sprint12_schema_drift.sql（hse_assessment_event_log 建表）
--       20261229_sprint13_assessment_deduction_dedup.sql（retry_count/next_retry_at/last_retry_at）
--     应用；本文件只在 event_log 上补「领取时间戳 claimed_at」，不改业务扣分/分数。
--   * 不创建/修改 BASE 身份表 public.users / public.employee 的主键、唯一约束、权限或 RLS；
--     不回填任何业务扣分 / 分数；不删历史数据。
--
-- 背景：
--   Sprint-13 WP-C 的补偿重放是「先 SELECT 再逐条处理」，领取与分发不在同一事务/行锁内，
--   多 Worker 并发时可能重复消费同一 pending/failed 事件；同时领取后进程中断，
--   事件停留在处理中状态、无时间戳可判断残留。FIX01 在事件服务层引入 transient
--   `processing` 状态，并以 claimed_at 记录领取时间，供 stale 窗口重新收敛。
--   （状态列为 VARCHAR(20)，无 CHECK 约束，新增 processing 取值无需改列类型。）
--
-- 幂等：ADD COLUMN IF NOT EXISTS / CREATE INDEX IF NOT EXISTS / 存在性 DO 块；可重复执行。
-- 事务：单事务；预检发现结构缺失即整体 RAISE，回滚，不产生半套结构。
-- 状态：EXTERNAL_APPROVAL_REQUIRED。隔离库 test_hse_fix01_assess 已实测。
-- ============================================================

BEGIN;

DO $$
BEGIN
  IF to_regclass('public.hse_assessment_event_log') IS NULL THEN
    RAISE EXCEPTION 'FIX01: hse_assessment_event_log 不存在，须先应用 sprint12_schema_drift 迁移';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_name = 'hse_assessment_event_log' AND column_name = 'claimed_at'
  ) THEN
    ALTER TABLE hse_assessment_event_log
      ADD COLUMN claimed_at TIMESTAMPTZ;
  END IF;
END $$;

-- 补偿领取查询：status + claimed_at（processing 残留按 claimed_at 过期）
CREATE INDEX IF NOT EXISTS idx_assessment_event_claim
  ON hse_assessment_event_log (status, claimed_at);

COMMENT ON COLUMN hse_assessment_event_log.claimed_at IS
  'FIX01 WP-B：事件被 Worker 原子领取（置 processing）的时间；processing 残留据此 stale 收敛。';

COMMIT;
