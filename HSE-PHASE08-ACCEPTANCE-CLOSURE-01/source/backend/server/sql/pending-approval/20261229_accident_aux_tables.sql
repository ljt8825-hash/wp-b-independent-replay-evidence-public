-- ============================================================
-- 待审批候选迁移（PENDING APPROVAL）— Sprint-11 WP-A 事故附属表结构补齐
-- 任务：HSE-SPRINT11-WP-A-ACCIDENT-VIOLATION / A1
--
-- 背景：事故业务接口（services/accidentService.js）在 PostgreSQL 模式下要求
--   accidents + accident_attachments + accident_versions + accident_rectifications
--   四张核心表齐全；缺表时 GET /api/accidents 等接口返回 503 SCHEMA_NOT_READY，
--   不静默降级。既有候选 20261201_accident_closure_schema.sql 只补 accidents /
--   accident_rectifications 的新列与索引，假定三张附属台账表已存在；本迁移补齐
--   该前置条件所引用的附属表本身（附件 / 版本履历 / 调查台账）。
--
-- 状态：EXTERNAL_APPROVAL_REQUIRED。本文件在隔离库 test_hse_sprint11_e2e 验证 apply→
--   rollback→apply；生产执行须走独立审批 + 留痕 + 验收，AI 不在生产运行。
-- 幂等：CREATE TABLE IF NOT EXISTS / ADD COLUMN IF NOT EXISTS / CREATE INDEX IF NOT EXISTS，
--   可重复执行；不修改历史列类型/语义、不删除、不回填业务数据。
-- 事务：单事务内完成；任何结构缺失即整体回滚，不产生半套结构。
-- ============================================================

BEGIN;

-- 1) accident_attachments：事故附件元数据（附件对象由对象存储/本地文件承载，
--    本表只存元数据与业务关联；与 services/accidentService.js 的 INSERT/SELECT 列对齐）。
CREATE TABLE IF NOT EXISTS accident_attachments (
  id              BIGSERIAL PRIMARY KEY,
  accident_id     BIGINT NOT NULL,
  filename        VARCHAR(255) NOT NULL,
  original_name   VARCHAR(255) NOT NULL,
  file_type       VARCHAR(64)  NOT NULL DEFAULT 'document',
  file_size       BIGINT       NOT NULL DEFAULT 0,
  file_url        VARCHAR(512) NOT NULL,
  version         VARCHAR(32)  NOT NULL DEFAULT '1.0',
  uploaded_by     VARCHAR(64),
  is_latest       BOOLEAN      NOT NULL DEFAULT TRUE,
  is_deleted      BOOLEAN      NOT NULL DEFAULT FALSE,
  created_at      TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  updated_at      TIMESTAMPTZ  NOT NULL DEFAULT NOW()
);

-- 2) accident_versions：事故版本履历（创建/更新/状态流转的快照与审计回读）。
CREATE TABLE IF NOT EXISTS accident_versions (
  id              BIGSERIAL PRIMARY KEY,
  accident_id     BIGINT NOT NULL,
  version         VARCHAR(32) NOT NULL,
  change_type     VARCHAR(32) NOT NULL DEFAULT 'update',
  change_summary  TEXT,
  changed_by      VARCHAR(64),
  snapshot        JSONB,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 3) accident_rectifications：事故整改措施（若 20261201 候选已建则本段不生效，
--    仅继续补列；结构对齐 accidentService 整改-验证闭环读写列）。
CREATE TABLE IF NOT EXISTS accident_rectifications (
  id                  BIGSERIAL PRIMARY KEY,
  accident_id         BIGINT NOT NULL,
  measure             TEXT NOT NULL,
  responsible_team    VARCHAR(255),
  responsible_person  VARCHAR(128),
  deadline            DATE,
  status              VARCHAR(32) NOT NULL DEFAULT '待整改',
  remark              TEXT,
  verify_result       TEXT,
  is_deleted          BOOLEAN NOT NULL DEFAULT FALSE,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at          TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 4) accident_investigations：事故结构化调查台账（可选证据链；缺失时读路径按既有
--    降级返回空列表，不阻断主流程；存在时以其为结案完整性判定的权威证据）。
CREATE TABLE IF NOT EXISTS accident_investigations (
  id              BIGSERIAL PRIMARY KEY,
  accident_id     BIGINT NOT NULL,
  investigator    VARCHAR(255) NOT NULL,
  investigate_date DATE NOT NULL,
  process_detail  TEXT,
  findings       TEXT,
  conclusion     TEXT,
  remark         TEXT,
  is_deleted     BOOLEAN NOT NULL DEFAULT FALSE,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at     TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 5) accidents 调查摘要列 / 6) accident_rectifications 整改-验证闭环列
--    （与 20261201 候选一致；IF NOT EXISTS 保证重复执行安全；主表缺失时跳过，不报错）。
DO $$
BEGIN
  IF to_regclass('accidents') IS NOT NULL THEN
    ALTER TABLE accidents ADD COLUMN IF NOT EXISTS investigator VARCHAR(64);
    ALTER TABLE accidents ADD COLUMN IF NOT EXISTS investigation_process TEXT;
  END IF;
  IF to_regclass('accident_rectifications') IS NOT NULL THEN
    ALTER TABLE accident_rectifications ADD COLUMN IF NOT EXISTS implement_note TEXT;
    ALTER TABLE accident_rectifications ADD COLUMN IF NOT EXISTS submitted_at TIMESTAMPTZ;
    ALTER TABLE accident_rectifications ADD COLUMN IF NOT EXISTS verified_by VARCHAR(64);
    ALTER TABLE accident_rectifications ADD COLUMN IF NOT EXISTS verify_note TEXT;
    ALTER TABLE accident_rectifications ADD COLUMN IF NOT EXISTS verified_at TIMESTAMPTZ;
  END IF;
END $$;

-- 7) 索引（性能项，不改变接口契约）。用 to_regclass 保护，避免表尚未存在时直接报错。
DO $$
BEGIN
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
  IF to_regclass('accident_rectifications') IS NOT NULL THEN
    CREATE INDEX IF NOT EXISTS idx_accident_rectifications_accident
      ON accident_rectifications(accident_id) WHERE is_deleted = FALSE;
  END IF;
  IF to_regclass('accident_investigations') IS NOT NULL THEN
    CREATE INDEX IF NOT EXISTS idx_accident_investigations_accident
      ON accident_investigations(accident_id);
  END IF;
END $$;

COMMIT;
