-- ============================================================
-- 待审批候选迁移（PENDING APPROVAL）— Sprint-13 WP-C「三违自动考核数据一致性」
-- 任务：HSE-SPRINT13-WP-C-ASSESSMENT
--
-- 归属与边界：
--   * 本文件由 WP-C（考核一致性工作线）提出，结构归属 WP-B / 权威迁移复核，
--     需并入 WP-B 有序候选链后方可在生产执行；本线不改动 WP-B 已归属的
--     20261229_sprint12_schema_drift.sql / 20261229_sprint12_schema_drift_02_assessment_tables.sql。
--   * 不创建/修改 BASE 身份表 public.users / public.employee 的主键、唯一约束、权限或 RLS；
--     不回填任何业务扣分 / 分数；不删历史数据。
--
-- 背景（Sprint-12 WP-C 报告 §8 / D7，实测只读）：
--   hse_assessment_deduction 上只有主键与普通索引，没有针对业务幂等键的 DB 唯一约束；
--   防重复扣分此前依赖引擎「存在性预检 + 事件日志唯一键」。两个并发消费同一新事件时，
--   预检与 INSERT 之间存在竞态窗口，缺 DB 唯一兜底（纵深防御缺口）。
--
-- 业务幂等键（与 ruleEngine/deductionWriter.js 查找口径一一对应）：
--   事件模式（source_id 非空，一条源记录 = 一条扣分）：
--     (cycle_id, target_id, deduction_source, source_table, source_id, source_detail->>'kind')
--   月度模式（source_id 为空，deductKey 落在 source_detail）：
--     (cycle_id, target_id, deduction_source, source_table,
--      source_detail->>'kind', source_detail->>'deductKey')
--   两段均为部分唯一索引，仅约束 is_deleted=FALSE 的生效行；软删历史行可被复活（UPDATE 复用原行），
--   不会与新 INSERT 冲突。
--
-- 可观测性列（hse_assessment_event_log）：
--   retry_count  失败/重试次数；next_retry_at 下次可补偿时间；last_retry_at 最近一次重试时间。
--   事件状态机：pending（处理中）/ applied（成功）/ failed（失败，待补偿）。
--
-- 幂等：CREATE INDEX IF NOT EXISTS / ADD COLUMN IF NOT EXISTS / 存在性 DO 块；可重复执行。
-- 事务：单事务；预检发现既有重复生效行即整体 RAISE，回滚，不产生半套结构。
-- 状态：EXTERNAL_APPROVAL_REQUIRED。隔离库 test_hse_sprint13_assess 已实测建约束通过。
-- ============================================================

BEGIN;

-- ------------------------------------------------------------
-- 1. 事件日志可观测性列（补重试/补偿字段；status 列沿用既有 VARCHAR(20)）
-- ------------------------------------------------------------
DO $$
BEGIN
  IF to_regclass('public.hse_assessment_event_log') IS NOT NULL THEN
    IF NOT EXISTS (
      SELECT 1 FROM information_schema.columns
      WHERE table_name = 'hse_assessment_event_log' AND column_name = 'retry_count'
    ) THEN
      ALTER TABLE hse_assessment_event_log
        ADD COLUMN retry_count INTEGER NOT NULL DEFAULT 0;
    END IF;
    IF NOT EXISTS (
      SELECT 1 FROM information_schema.columns
      WHERE table_name = 'hse_assessment_event_log' AND column_name = 'next_retry_at'
    ) THEN
      ALTER TABLE hse_assessment_event_log
        ADD COLUMN next_retry_at TIMESTAMPTZ;
    END IF;
    IF NOT EXISTS (
      SELECT 1 FROM information_schema.columns
      WHERE table_name = 'hse_assessment_event_log' AND column_name = 'last_retry_at'
    ) THEN
      ALTER TABLE hse_assessment_event_log
        ADD COLUMN last_retry_at TIMESTAMPTZ;
    END IF;
  END IF;
END $$;

-- ------------------------------------------------------------
-- 2. 预检：既有重复生效行（fail-closed）。
--    若下列任一业务键在生效行中出现 >1 条，说明历史数据已存在重复扣分，
--    必须先去重 / 归档后再建唯一索引；此处直接 RAISE，避免索引创建中途失败留下半套结构。
-- ------------------------------------------------------------
DO $$
DECLARE
  dup_event BIGINT;
  dup_monthly BIGINT;
BEGIN
  IF to_regclass('public.hse_assessment_deduction') IS NOT NULL THEN
    SELECT count(*) INTO dup_event FROM (
      SELECT cycle_id, target_id, deduction_source, source_table, source_id,
             source_detail->>'kind' AS kind
        FROM hse_assessment_deduction
       WHERE is_deleted = FALSE AND source_id IS NOT NULL
       GROUP BY 1,2,3,4,5,6
      HAVING count(*) > 1
    ) d;
    IF dup_event > 0 THEN
      RAISE EXCEPTION 'Sprint13 dedup: 事件模式存在 % 组重复生效扣分行，去重后再建唯一索引', dup_event;
    END IF;

    SELECT count(*) INTO dup_monthly FROM (
      SELECT cycle_id, target_id, deduction_source, source_table,
             source_detail->>'kind' AS kind,
             source_detail->>'deductKey' AS deduct_key
        FROM hse_assessment_deduction
       WHERE is_deleted = FALSE AND source_id IS NULL
       GROUP BY 1,2,3,4,5,6
      HAVING count(*) > 1
    ) d;
    IF dup_monthly > 0 THEN
      RAISE EXCEPTION 'Sprint13 dedup: 月度模式存在 % 组重复生效扣分行，去重后再建唯一索引', dup_monthly;
    END IF;
  END IF;
END $$;

-- ------------------------------------------------------------
-- 3. 事件模式业务唯一索引（source_id 非空）
-- ------------------------------------------------------------
CREATE UNIQUE INDEX IF NOT EXISTS uq_deduction_event_bizkey
  ON hse_assessment_deduction
  (cycle_id, target_id, deduction_source, source_table, source_id,
   (source_detail->>'kind'))
  WHERE is_deleted = FALSE AND source_id IS NOT NULL;

-- ------------------------------------------------------------
-- 4. 月度模式业务唯一索引（source_id 为空，deductKey 入键）
-- ------------------------------------------------------------
CREATE UNIQUE INDEX IF NOT EXISTS uq_deduction_monthly_bizkey
  ON hse_assessment_deduction
  (cycle_id, target_id, deduction_source, source_table,
   (source_detail->>'kind'), (source_detail->>'deductKey'))
  WHERE is_deleted = FALSE AND source_id IS NULL;

COMMENT ON INDEX uq_deduction_event_bizkey
  IS '事件模式扣分业务唯一兜底：同周期/对象/来源表/源记录/类型仅一条生效扣分（WP-C Sprint-13）';
COMMENT ON INDEX uq_deduction_monthly_bizkey
  IS '月度模式扣分业务唯一兜底：同周期/对象/来源表/类型/deductKey 仅一条生效扣分（WP-C Sprint-13）';

COMMIT;
