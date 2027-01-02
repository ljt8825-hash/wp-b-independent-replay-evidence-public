-- ============================================================================
-- W4 迁移：检查隐患（hazard_record）与统一隐患（hazards）稳定关联
--
-- 状态：EXTERNAL_APPROVAL_REQUIRED —— 本文件未执行，禁止由 AI 直接在生产执行。
-- 目标：
--   1. hazards 增加 hazard_record_id / inspection_record_id 两列与外键索引；
--   2. 从历史 hazard_source = 'inspection_record:<id>' 标记回填 inspection_record_id；
--   3. 唯一部分索引防止同一检查隐患重复生成正式隐患。
--
-- 回填仅使用既有列，不猜测、不伪造数据；无法解析的历史行保持 NULL。
-- ============================================================================

BEGIN;

ALTER TABLE public.hazards
  ADD COLUMN IF NOT EXISTS hazard_record_id BIGINT,
  ADD COLUMN IF NOT EXISTS inspection_record_id BIGINT;

COMMENT ON COLUMN public.hazards.hazard_record_id IS 'W4：来源检查隐患 hazard_record.id（正式隐患溯源）';
COMMENT ON COLUMN public.hazards.inspection_record_id IS 'W4：来源检查记录 inspection_record.id';

CREATE INDEX IF NOT EXISTS idx_hazards_hazard_record_id
  ON public.hazards (hazard_record_id)
  WHERE hazard_record_id IS NOT NULL AND is_deleted = false;

CREATE INDEX IF NOT EXISTS idx_hazards_inspection_record_id
  ON public.hazards (inspection_record_id)
  WHERE inspection_record_id IS NOT NULL AND is_deleted = false;

-- 同一检查隐患只能关联一条未删除的正式隐患（并发重复创建兜底）
CREATE UNIQUE INDEX IF NOT EXISTS uq_hazards_hazard_record_alive
  ON public.hazards (hazard_record_id)
  WHERE hazard_record_id IS NOT NULL AND is_deleted = false;

-- 历史标记回填：hazard_source 形如 inspection_record:123
UPDATE public.hazards
   SET inspection_record_id = NULLIF(regexp_replace(hazard_source, '^inspection_record:', ''), '')::BIGINT
 WHERE inspection_record_id IS NULL
   AND hazard_source ~ '^inspection_record:[0-9]+$';

COMMIT;

-- ============================================================================
-- 回滚（需单独审批执行）：
--   DROP INDEX IF EXISTS public.uq_hazards_hazard_record_alive;
--   DROP INDEX IF EXISTS public.idx_hazards_inspection_record_id;
--   DROP INDEX IF EXISTS public.idx_hazards_hazard_record_id;
--   ALTER TABLE public.hazards DROP COLUMN IF EXISTS inspection_record_id;
--   ALTER TABLE public.hazards DROP COLUMN IF EXISTS hazard_record_id;
-- 说明：回滚不删除 hazard_source 标记，保证未迁移环境下关联仍可追溯。
-- ============================================================================
