-- ============================================================================
-- HSE-CORE-FIVE-ACCEPTANCE-GAPS-CLOSURE-01 / A 线
-- 安全档案组织归属字段（EXTERNAL_APPROVAL_REQUIRED）
--
-- 背景：
--   document_files 无组织字段。当前实现的安全规则为：
--     1) 有业务来源（source_type + source_id）的文件 → 校验来源记录的组织归属
--        （sourceOrgAllowed，见 services/documentService.js）；
--     2) 无业务来源的文件 → 仅上传者本人与公司级角色可访问（明确所有权规则）；
--     3) 已移除 metadata.ownerUsername/owner 作为授权依据（前端可伪造）。
--   上述规则无法表达「同组织其他成员可见」，需组织字段支撑。
--
-- 本文件仅作为结构迁移草案提交，**不得在本轮执行**。
-- 执行前置：用户/决策人显式授权（独立生产操作、留痕、验收、回滚方案确认）。
--
-- 回滚方案：
--   ALTER TABLE document_files DROP COLUMN IF EXISTS org_unit_id;
-- ============================================================================

ALTER TABLE document_files ADD COLUMN IF NOT EXISTS org_unit_id BIGINT;
CREATE INDEX IF NOT EXISTS idx_document_files_org_unit ON document_files(org_unit_id);

-- 历史数据不回填（生产历史回填需 PRODUCTION_AUTHORIZATION_REQUIRED）。
