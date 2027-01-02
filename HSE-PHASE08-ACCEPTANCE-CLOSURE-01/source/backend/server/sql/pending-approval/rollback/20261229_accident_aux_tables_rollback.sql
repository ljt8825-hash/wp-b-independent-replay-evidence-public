-- ============================================================
-- 回滚候选：20261229_accident_aux_tables.sql（Sprint-11 WP-A 事故附属表）
-- 任务：HSE-SPRINT11-WP-A-ACCIDENT-VIOLATION / A1
--
-- 适用范围：仅隔离库 test_hse_sprint11_e2e 验证用。生产回滚须由 DBA 按工单执行，
--   先确认事故附件/版本/调查台账无在途业务数据，再由人工授权运行。
--
-- 可逆性说明：
--   - 本回滚删除本迁移新建的附属台账表 accident_attachments / accident_versions /
--     accident_investigations 及其索引；
--   - accident_rectifications 属事故业务台账，回滚不删除（避免丢失整改记录），
--     仅保留其新增列；accidents.investigator / investigation_process 为可空摘要列，
--     回滚亦不删除（避免破坏历史行读取）。如需彻底清理这两类列，须单独评估后执行。
--   - 回滚前请先备份 accident_attachments / accident_versions / accident_investigations。
-- 幂等：DROP IF EXISTS 可重复执行；不触碰 accidents 主表与既有业务数据。
-- ============================================================

BEGIN;

-- 1) 索引（先于表删除，避免孤儿索引）。
DROP INDEX IF EXISTS idx_accident_investigations_accident;
DROP INDEX IF EXISTS idx_accident_rectifications_accident;
DROP INDEX IF EXISTS idx_accident_versions_accident;
DROP INDEX IF EXISTS idx_accident_attachments_latest;
DROP INDEX IF EXISTS idx_accident_attachments_accident;

-- 2) 附属台账表（仅在无业务数据或已备份的前提下由授权执行）。
DROP TABLE IF EXISTS accident_investigations;
DROP TABLE IF EXISTS accident_versions;
DROP TABLE IF EXISTS accident_attachments;

COMMIT;
