-- ============================================================
-- 待审批迁移（PENDING APPROVAL）— 事故管理业务闭环结构前置条件
-- 任务：HSE-DESKTOP-PARALLEL-BUSINESS-CLOSURE-02-FIX-01 / A-FIX-01
-- 补强：W5（W5-ACCIDENT-EMERGENCY-ARCHIVE-01，2026-12-04）
--
-- EXTERNAL_APPROVAL_REQUIRED
-- 状态：未执行。AI 不自动运行本文件，生产执行须走独立审批 + 留痕 + 验收。
-- 本文件只做幂等结构补齐：CREATE TABLE/ADD COLUMN/INDEX 均为 IF NOT EXISTS，
-- 可重复执行；不修改历史列类型/语义、不删除、不回填数据。
-- 验证顺序：隔离库验证 → 非生产环境 → 生产单独授权。
-- ============================================================

BEGIN;

-- 0) accident_rectifications：当前实测缺失，按业务接口实际读写列幂等建表。
--    若目标库已存在该表，则本段不生效，仅继续补列。
CREATE TABLE IF NOT EXISTS accident_rectifications (
  id                BIGSERIAL PRIMARY KEY,
  accident_id       BIGINT NOT NULL,
  measure           TEXT NOT NULL,
  responsible_team  VARCHAR(255),
  responsible_person VARCHAR(128),
  deadline          DATE,
  status            VARCHAR(32) NOT NULL DEFAULT '待整改',
  remark            TEXT,
  verify_result     TEXT,
  is_deleted        BOOLEAN NOT NULL DEFAULT FALSE,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 1) accidents：A02 调查信息字段
ALTER TABLE accidents ADD COLUMN IF NOT EXISTS investigator VARCHAR(64);
ALTER TABLE accidents ADD COLUMN IF NOT EXISTS investigation_process TEXT;

-- 2) accident_rectifications：A03/A04 整改-验证闭环字段
ALTER TABLE accident_rectifications ADD COLUMN IF NOT EXISTS implement_note TEXT;
ALTER TABLE accident_rectifications ADD COLUMN IF NOT EXISTS submitted_at TIMESTAMPTZ;
ALTER TABLE accident_rectifications ADD COLUMN IF NOT EXISTS verified_by VARCHAR(64);
ALTER TABLE accident_rectifications ADD COLUMN IF NOT EXISTS verify_note TEXT;
ALTER TABLE accident_rectifications ADD COLUMN IF NOT EXISTS verified_at TIMESTAMPTZ;

-- 3) 索引（缺失不影响接口正确性，仅影响性能；业务接口只校验表/列）
--    用 to_regclass 保护，避免依赖表尚未存在的环境直接报错。
DO $$
BEGIN
  IF to_regclass('accident_rectifications') IS NOT NULL THEN
    CREATE INDEX IF NOT EXISTS idx_accident_rectifications_accident
      ON accident_rectifications(accident_id) WHERE is_deleted = FALSE;
  END IF;
  IF to_regclass('accident_attachments') IS NOT NULL THEN
    CREATE INDEX IF NOT EXISTS idx_accident_attachments_accident
      ON accident_attachments(accident_id);
    CREATE INDEX IF NOT EXISTS idx_accident_attachments_latest
      ON accident_attachments(accident_id, is_latest) WHERE is_deleted = FALSE;
  END IF;
  IF to_regclass('accident_versions') IS NOT NULL THEN
    CREATE INDEX IF NOT EXISTS idx_accident_versions_accident
      ON accident_versions(accident_id);
  END IF;
END $$;

COMMIT;

-- 回滚建议（仅评估用，需审批后执行）：
--   DROP INDEX IF EXISTS idx_accident_versions_accident;
--   DROP INDEX IF EXISTS idx_accident_attachments_latest;
--   DROP INDEX IF EXISTS idx_accident_attachments_accident;
--   DROP INDEX IF EXISTS idx_accident_rectifications_accident;
--   ALTER TABLE accidents DROP COLUMN IF EXISTS investigation_process;
--   ALTER TABLE accidents DROP COLUMN IF EXISTS investigator;
--   ALTER TABLE accident_rectifications DROP COLUMN IF EXISTS verified_at;
--   ALTER TABLE accident_rectifications DROP COLUMN IF EXISTS verify_note;
--   ALTER TABLE accident_rectifications DROP COLUMN IF EXISTS verified_by;
--   ALTER TABLE accident_rectifications DROP COLUMN IF EXISTS submitted_at;
--   ALTER TABLE accident_rectifications DROP COLUMN IF EXISTS implement_note;
--   注意：若 accident_rectifications 由本迁移新建且无历史数据，可在确认后
--   DROP TABLE IF EXISTS accident_rectifications;（含业务数据时禁止执行）。
