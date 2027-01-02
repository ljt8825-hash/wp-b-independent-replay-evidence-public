-- ============================================================================
-- HSE-CORE-FIVE-ACCEPTANCE-GAPS-CLOSURE-01 / A 线
-- 应急管理组织归属字段（EXTERNAL_APPROVAL_REQUIRED）
--
-- 背景：
--   emergency_plans / emergency_drills / emergency_events / emergency_materials /
--   emergency_teams 均无可信组织归属列，仅有 responsible_dept / township /
--   department / organizer 等自由文本。按名称推断组织违反项目红线，故当前对受限角色
--   （production）采用 fail-closed（见 middleware/orgScope.js emergencyOrgScopeGuard）。
--
-- 本文件仅作为结构迁移草案提交，**不得在本轮执行**。
-- 执行前置：用户/决策人显式授权（独立生产操作、留痕、验收、回滚方案确认）。
--
-- 回滚方案（执行后如需回滚）：
--   ALTER TABLE emergency_plans DROP COLUMN IF EXISTS org_unit_id;
--   ... 其余四表同理；索引随列删除自动移除（DROP INDEX 亦可显式执行）。
-- ============================================================================

-- 1) 预案
ALTER TABLE emergency_plans ADD COLUMN IF NOT EXISTS org_unit_id BIGINT;
CREATE INDEX IF NOT EXISTS idx_emergency_plans_org_unit ON emergency_plans(org_unit_id);

-- 2) 演练
ALTER TABLE emergency_drills ADD COLUMN IF NOT EXISTS org_unit_id BIGINT;
CREATE INDEX IF NOT EXISTS idx_emergency_drills_org_unit ON emergency_drills(org_unit_id);

-- 3) 应急事件
ALTER TABLE emergency_events ADD COLUMN IF NOT EXISTS org_unit_id BIGINT;
CREATE INDEX IF NOT EXISTS idx_emergency_events_org_unit ON emergency_events(org_unit_id);

-- 4) 应急物资
ALTER TABLE emergency_materials ADD COLUMN IF NOT EXISTS org_unit_id BIGINT;
CREATE INDEX IF NOT EXISTS idx_emergency_materials_org_unit ON emergency_materials(org_unit_id);

-- 5) 应急队伍
ALTER TABLE emergency_teams ADD COLUMN IF NOT EXISTS org_unit_id BIGINT;
CREATE INDEX IF NOT EXISTS idx_emergency_teams_org_unit ON emergency_teams(org_unit_id);

-- 说明：列可为 NULL；历史数据不回填（生产历史回填需 PRODUCTION_AUTHORIZATION_REQUIRED）。
--       NULL 归属对受限角色视为不可见（fail-closed），与 hazardScope 口径一致。
