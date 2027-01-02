-- ============================================================
-- 待审批候选迁移（PENDING APPROVAL）— Sprint-12 WP-B 迁移链 01 / 02（第 02 段）
-- 任务：HSE-SPRINT12-WP-B-MIGRATION
-- 前置：必须先按顺序应用 01（20261229_sprint12_schema_drift.sql）。
--
-- 本段并入自 WP-C 候选 b2da76c 的结构（结构定义均来自仓库既有脚本，未自创）：
--   * hse_assessment_metric_rule 规则层权重/豁免表
--     DDL 来源：server/sql/_132_hse_assessment_metric_rule.sql
--   * hse_sanwei_score_monthly 月度三违考核分数台账（空表脚手架，扣分行仍以
--     hse_assessment_deduction 为唯一权威，引擎事件驱动产生）
--     DDL 来源：server/migrate-sanwei-analysis.js
--   * hse_assessment_category_limit 其余运行期列（deduct_target / sort_order /
--     rule_count / rule_names / rule_items）；target_role 已在 01 补齐，本段不重复。
--
-- 分类：
--   C 历史迁移缺失（仓库已有定义/脚本但未随正式账本应用）：metric_rule、sanwei_monthly
--   B 代码/SQL 漂移：category_limit 运行期列（路由 ensureSchema / 既有 migrate-* 脚本口径）
--
-- 本迁移不回填任何业务考核结果/扣分/分数；不创建 BASE 身份表；不改动 01 已建对象。
-- 幂等：IF NOT EXISTS / 存在性判断；可重复执行，无副作用。
-- 事务：单事务完成；任何结构缺失即整体回滚。
-- ============================================================

BEGIN;

-- ------------------------------------------------------------
-- 0. 前置触发器函数 set_updated_at()（仓库 _132 / sprint10d2 依赖；基线库已存在，
--    此处仅在缺失时补建，不覆盖既有定义）。
-- ------------------------------------------------------------
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public' AND p.proname = 'set_updated_at'
  ) THEN
    CREATE FUNCTION set_updated_at()
    RETURNS TRIGGER AS $fn$
    BEGIN
        NEW.updated_at = NOW();
        RETURN NEW;
    END;
    $fn$ LANGUAGE plpgsql;
  END IF;
END $$;

-- ------------------------------------------------------------
-- 1. hse_assessment_metric_rule（DDL 来源：_132_hse_assessment_metric_rule.sql）
--    规则层：某事件 × 某对象 × 某时期的批量权重调整/豁免；与明细层 deduction 互补。
-- ------------------------------------------------------------
CREATE TABLE IF NOT EXISTS hse_assessment_metric_rule (
    id              BIGSERIAL     PRIMARY KEY,
    rule_name       VARCHAR(100)  NOT NULL,
    metric_code     VARCHAR(50)   NOT NULL,
    object_type     VARCHAR(20)   NOT NULL DEFAULT 'all',
    object_value    VARCHAR(100),
    valid_from      DATE          NOT NULL DEFAULT CURRENT_DATE,
    valid_to        DATE,
    scale_factor    NUMERIC(4,2)  NOT NULL DEFAULT 1.00,
    priority        INT           NOT NULL DEFAULT 0,
    active          BOOLEAN       NOT NULL DEFAULT TRUE,
    remark          TEXT,
    created_by      BIGINT,
    created_by_name VARCHAR(50),
    updated_by      BIGINT,
    updated_by_name VARCHAR(50),
    is_deleted      BOOLEAN       DEFAULT FALSE,
    created_at      TIMESTAMPTZ   NOT NULL DEFAULT NOW(),
    updated_at      TIMESTAMPTZ   NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_rule_metric_active
  ON hse_assessment_metric_rule (metric_code, active) WHERE is_deleted = FALSE;
CREATE INDEX IF NOT EXISTS idx_rule_object_type
  ON hse_assessment_metric_rule (object_type, object_value) WHERE is_deleted = FALSE;
-- 注：基线库既有表 hse_assessment_rule 已占用索引名 idx_rule_valid_time（PG 索引名
-- schema 内全局唯一），此处改为不冲突的 idx_metric_rule_valid_time，列与口径同 _132。
CREATE INDEX IF NOT EXISTS idx_metric_rule_valid_time
  ON hse_assessment_metric_rule (valid_from, valid_to) WHERE is_deleted = FALSE;
CREATE INDEX IF NOT EXISTS idx_rule_priority
  ON hse_assessment_metric_rule (priority DESC);

DROP TRIGGER IF EXISTS trg_metric_rule_updated_at ON hse_assessment_metric_rule;
CREATE TRIGGER trg_metric_rule_updated_at
    BEFORE UPDATE ON hse_assessment_metric_rule
    FOR EACH ROW
    EXECUTE FUNCTION set_updated_at();

COMMENT ON TABLE hse_assessment_metric_rule IS '月度考核扣分规则表（规则层：批量权重/豁免）';
COMMENT ON COLUMN hse_assessment_metric_rule.object_type IS '对象维度：all/employee/grid_level/township/department';
COMMENT ON COLUMN hse_assessment_metric_rule.scale_factor IS '扣分力度：0=豁免 / <1 减轻 / 1 默认 / >1 加重';
COMMENT ON COLUMN hse_assessment_metric_rule.priority IS '同对象维度内优先级，值大者优先（只取最高一条生效）';
COMMENT ON COLUMN hse_assessment_metric_rule.active IS '结构性开关：FALSE 即停用保留记录';

-- ------------------------------------------------------------
-- 2. hse_sanwei_score_monthly（DDL 来源：migrate-sanwei-analysis.js）
--    月度三违考核分数台账；仅建空表，不回填数据。
-- ------------------------------------------------------------
CREATE TABLE IF NOT EXISTS hse_sanwei_score_monthly (
  id            SERIAL        PRIMARY KEY,
  month         VARCHAR(7)    NOT NULL,             -- 'YYYY-MM'
  town          VARCHAR(100)  NOT NULL,             -- 乡镇名
  manager_name  VARCHAR(64)                NULL,
  employee_id   INT                        NULL,
  defect_count  INT           NOT NULL DEFAULT 0,
  photo_defect  INT           NOT NULL DEFAULT 0,
  info_defect   INT           NOT NULL DEFAULT 0,
  score         NUMERIC(8,2)  NOT NULL DEFAULT 0,
  not_assessed  BOOLEAN       NOT NULL DEFAULT FALSE,
  is_deleted    BOOLEAN       NOT NULL DEFAULT FALSE,
  created_at    TIMESTAMP     DEFAULT NOW(),
  CONSTRAINT uq_sanwei_monthly_month_town UNIQUE (month, town)
);

ALTER TABLE hse_sanwei_score_monthly
  ADD COLUMN IF NOT EXISTS photo_defect INT NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS info_defect  INT NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS not_assessed BOOLEAN NOT NULL DEFAULT FALSE;

-- ------------------------------------------------------------
-- 3. hse_assessment_category_limit 运行期列（target_role 已在 01，本段不重复补）
--    deduct_target：扣分对象（self=本人 等）；其余为规则联动展示/排序缓存列。
-- ------------------------------------------------------------
DO $$
BEGIN
  IF to_regclass('public.hse_assessment_category_limit') IS NOT NULL THEN
    ALTER TABLE hse_assessment_category_limit
      ADD COLUMN IF NOT EXISTS deduct_target VARCHAR(64) DEFAULT 'self',
      ADD COLUMN IF NOT EXISTS sort_order    INT,
      ADD COLUMN IF NOT EXISTS rule_count    INT,
      ADD COLUMN IF NOT EXISTS rule_names    VARCHAR(500),
      ADD COLUMN IF NOT EXISTS rule_items    JSONB;
  END IF;
END $$;

COMMIT;
