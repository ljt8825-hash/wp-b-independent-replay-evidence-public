-- ============================================================
-- 回滚候选：02 段 20261229_sprint12_schema_drift_02_assessment_tables.sql（Sprint-12 WP-B）
-- 任务：HSE-SPRINT12-WP-B-MIGRATION
--
-- 回滚顺序：本文件为 down 02，必须先于 down 01 执行。
-- 对应 02 段对象（逆序删除）：
--   1) hse_assessment_category_limit 运行期列 deduct_target / sort_order / rule_count /
--      rule_names / rule_items（target_role 由 down 01 处理）；
--   2) hse_sanwei_score_monthly 表（月度台账脚手架，空表起步，删除不影响权威扣分明细）；
--   3) hse_assessment_metric_rule 表（规则层脚手架，触发器/索引随表删除）。
--
-- 数据影响：
--   * 两张脚手架表在隔离/候选阶段为空表；生产若已写入规则/月度台账记录，删表前必须备份。
--   * category_limit 运行期缓存列删除后，规则联动展示/排序回到缺省口径。
--   * set_updated_at() 为共享触发器函数，本回滚不删除。
-- 幂等：DROP IF EXISTS / 存在性判断，可重复执行；不触碰 BASE 身份表主键/权限/RLS。
-- ============================================================

BEGIN;

-- 1) category_limit 运行期列（不含 target_role）。
DO $$
BEGIN
  IF to_regclass('public.hse_assessment_category_limit') IS NOT NULL THEN
    ALTER TABLE hse_assessment_category_limit DROP COLUMN IF EXISTS deduct_target;
    ALTER TABLE hse_assessment_category_limit DROP COLUMN IF EXISTS sort_order;
    ALTER TABLE hse_assessment_category_limit DROP COLUMN IF EXISTS rule_count;
    ALTER TABLE hse_assessment_category_limit DROP COLUMN IF EXISTS rule_names;
    ALTER TABLE hse_assessment_category_limit DROP COLUMN IF EXISTS rule_items;
  END IF;
END $$;

-- 2) 月度三违分数台账脚手架表。
DROP TABLE IF EXISTS hse_sanwei_score_monthly;

-- 3) 规则层权重/豁免脚手架表（触发器 trg_metric_rule_updated_at 与 4 个索引随表删除）。
DROP TRIGGER IF EXISTS trg_metric_rule_updated_at ON hse_assessment_metric_rule;
DROP TABLE IF EXISTS hse_assessment_metric_rule;

COMMIT;
