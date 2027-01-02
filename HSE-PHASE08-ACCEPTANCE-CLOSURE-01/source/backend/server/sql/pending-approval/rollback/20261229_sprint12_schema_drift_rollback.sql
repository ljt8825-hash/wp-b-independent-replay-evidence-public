-- ============================================================
-- 回滚候选：01 段 20261229_sprint12_schema_drift.sql（Sprint-12 WP-B）
-- 任务：HSE-SPRINT12-WP-B-MIGRATION
--
-- 回滚顺序：先 down 02（..._02_assessment_tables_rollback.sql），再 down 01（本文件）。
-- 适用范围：仅隔离库 test_hse_sprint12_mig_v2 验证 apply→rollback→apply 使用。
--   生产回滚须由 DBA 按工单执行，先备份相关表，再由人工授权运行。
--
-- 可逆性与数据影响说明：
--   1. hse_assessment_event_log：触发器、表与其函数一并删除；表内事件幂等记录随之丢失。
--   2. hse_assessment_score.metric_id：恢复 NOT NULL 约束。若现存行存在 metric_id IS NULL
--      （AUTO_TOTAL_SNAPSHOT 聚合快照行），该 ALTER 将失败回滚；须先人工归档/清除 NULL 行
--      后方可恢复约束。
--   3. hse_assessment_category_limit：删除复合唯一索引
--      hse_assessment_category_limit_cat_role_key，恢复单列 uq_category_limit，
--      并删除 target_role 列（目标岗位套信息随之丢失）。02 段补的运行期列由 down 02 处理。
--   4. employee.employment_relation / leave_date：删除列，列内数据丢失。
--   5. menus.is_deleted：删除列，软删除标志信息丢失。
--   以上 4/5 为不可逆结构回退；隔离验证无业务数据，生产环境禁止在未备份前执行。
-- 幂等：DROP IF EXISTS / 存在性判断，可重复执行；不触碰 BASE 身份表主键/权限/RLS。
-- ============================================================

BEGIN;

-- 1) hse_assessment_event_log：先删触发器，再删表，最后删函数。
DROP TRIGGER IF EXISTS trg_prevent_event_delete ON hse_assessment_event_log;
DROP TABLE IF EXISTS hse_assessment_event_log;
DROP FUNCTION IF EXISTS prevent_assessment_event_delete();

-- 2) hse_assessment_score.metric_id 恢复 NOT NULL（存在 NULL 行时本语句失败，整体回滚）。
DO $$
BEGIN
  IF to_regclass('public.hse_assessment_score') IS NOT NULL THEN
    ALTER TABLE hse_assessment_score ALTER COLUMN metric_id SET NOT NULL;
  END IF;
END $$;

-- 3) hse_assessment_category_limit：删除复合唯一索引，恢复单列唯一约束，删除 target_role 列。
DO $$
BEGIN
  IF to_regclass('public.hse_assessment_category_limit') IS NOT NULL THEN
    DROP INDEX IF EXISTS hse_assessment_category_limit_cat_role_key;

    IF NOT EXISTS (
      SELECT 1 FROM pg_constraint
      WHERE conrelid = 'hse_assessment_category_limit'::regclass
        AND conname = 'uq_category_limit'
    ) THEN
      ALTER TABLE hse_assessment_category_limit
        ADD CONSTRAINT uq_category_limit UNIQUE (category);
    END IF;

    IF EXISTS (
      SELECT 1 FROM information_schema.columns
      WHERE table_name = 'hse_assessment_category_limit'
        AND column_name = 'target_role'
    ) THEN
      ALTER TABLE hse_assessment_category_limit DROP COLUMN target_role;
    END IF;
  END IF;
END $$;

-- 4) employee：删除用工关系 / 离职日期列。
DO $$
BEGIN
  IF to_regclass('public.employee') IS NOT NULL THEN
    ALTER TABLE employee DROP COLUMN IF EXISTS employment_relation;
    ALTER TABLE employee DROP COLUMN IF EXISTS leave_date;
  END IF;
END $$;

-- 5) menus：删除软删除标志列。
DO $$
BEGIN
  IF to_regclass('public.menus') IS NOT NULL THEN
    ALTER TABLE menus DROP COLUMN IF EXISTS is_deleted;
  END IF;
END $$;

COMMIT;
