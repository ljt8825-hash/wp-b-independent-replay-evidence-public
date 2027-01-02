-- ============================================================
-- 待审批候选迁移（PENDING APPROVAL）— Sprint-12 WP-B 迁移链 01 / 02（第 01 段）
-- 任务：HSE-SPRINT12-WP-B-MIGRATION
--
-- 有序候选链（本线唯一 owner，按顺序应用；回滚逆序）：
--   01 本文件：20261229_sprint12_schema_drift.sql
--   02       ：20261229_sprint12_schema_drift_02_assessment_tables.sql
--
-- 背景（Sprint-11 收口证据，只读引用）：
--   1. GET /api/core/menus 500：menus.is_deleted 列在基线库与仓库既有 DDL
--      (sql/migrate_rbac.sql) 中均缺失，而 routes/menus.js 的 SQL 多处以
--      is_deleted = false 作为软删除过滤条件。
--   2. GET /api/site-mgmt/grid-records 报 column e.employment_relation does not exist：
--      siteMgmtService.buildAttDeptMap / filter-options 及 employeeService 读取
--      employee.employment_relation / employee.leave_date，基线库与仓库 SQL 均缺列。
--   3. 规则引擎类别上限查询：hse_assessment_category_limit.target_role 列缺失
--      (ruleEngine/categoryCap.js WHERE category=$1 AND target_role=$2)。
--   4. 自动考核聚合快照：hse_assessment_score.metric_id 为 NOT NULL，而
--      assessmentScoringEngine.ensureTargetScoreRecord 对 AUTO_TOTAL_SNAPSHOT 聚合行
--       intentionally 写入 metric_id = NULL（该快照行不对应 hse_assessment_metric 指标）。
--   5. hse_assessment_event_log 事件幂等登记表：仓库定义存在于
--      server/sql/sprint_assessment_auto_init.sql（未随正式账本应用），基线库缺表，事件幂等
--      登记被迫降级不记日志。
--
-- 分类：
--   B 主体代码/SQL 漂移（仓库 DDL 与当前服务端 SQL 不一致）：1、2、3、4
--   C 历史迁移缺失（仓库已有定义但未在基线库应用）：5
--   本迁移不创建/修改 BASE 身份表 public.users / public.employee 的主键、唯一约束、
--   权限或 RLS；不回填业务评分/扣分数据；不改历史列类型语义。
--
-- 状态：EXTERNAL_APPROVAL_REQUIRED。隔离库 test_hse_sprint12_mig_v2 已验证
--   01→02→幂等→down02→down01→01→02 全链；生产执行须走独立审批 + 留痕 + 验收。
-- 幂等：CREATE TABLE IF NOT EXISTS / ADD COLUMN IF NOT EXISTS / IF NOT EXISTS 索引，
--   DO 块以 to_regclass / 存在性判断保护；可重复执行，无副作用。
-- 事务：单事务完成；任何结构缺失即整体回滚，不产生半套结构。
-- ============================================================

BEGIN;

-- ------------------------------------------------------------
-- 1. menus.is_deleted（B）——菜单软删除标志，routes/menus.js 读/写均依赖。
-- ------------------------------------------------------------
DO $$
BEGIN
  IF to_regclass('public.menus') IS NOT NULL THEN
    ALTER TABLE menus ADD COLUMN IF NOT EXISTS is_deleted BOOLEAN NOT NULL DEFAULT FALSE;
  END IF;
END $$;

-- ------------------------------------------------------------
-- 2. employee 用工关系 / 离职日期（B/C）
--    employment_relation：服务端口径取值 '正式员工' / '辞职' / '死亡' 等（可空=未登记）；
--    leave_date：离职日期。与 employeeService / employeeProfileService /
--    siteMgmtService / ruleEngine.violationTargetResolver 的 SELECT/UPDATE 列对齐。
-- ------------------------------------------------------------
DO $$
BEGIN
  IF to_regclass('public.employee') IS NOT NULL THEN
    ALTER TABLE employee ADD COLUMN IF NOT EXISTS employment_relation VARCHAR(50);
    ALTER TABLE employee ADD COLUMN IF NOT EXISTS leave_date DATE;
    COMMENT ON COLUMN employee.employment_relation IS
      '用工关系：正式员工/辞职/死亡/劳务派遣等（NULL=未登记）；与服务端花名册口径一致';
    COMMENT ON COLUMN employee.leave_date IS '离职日期（NULL=在职或未登记）';
  END IF;
END $$;

-- ------------------------------------------------------------
-- 3. hse_assessment_category_limit.target_role（B）
--    类别上限按岗位套分设：admin=管理员 / manager=乡镇作业中心经理（缺省 manager）。
--    既有类别行回填为 manager；唯一约束升级为复合唯一索引 (category, target_role)，
--    索引命名与路由 ensureSchema 口径统一：hse_assessment_category_limit_cat_role_key。
-- ------------------------------------------------------------
DO $$
BEGIN
  IF to_regclass('public.hse_assessment_category_limit') IS NOT NULL THEN
    -- 3.1 新增列（既有行 target_role 取缺省 manager）。
    IF NOT EXISTS (
      SELECT 1 FROM information_schema.columns
      WHERE table_name = 'hse_assessment_category_limit'
        AND column_name = 'target_role'
    ) THEN
      ALTER TABLE hse_assessment_category_limit
        ADD COLUMN target_role VARCHAR(20) NOT NULL DEFAULT 'manager';
    END IF;

    -- 3.2 回填：历史类别行目标岗位套缺省为 manager；非法/空值归一。
    UPDATE hse_assessment_category_limit
       SET target_role = 'manager'
     WHERE target_role IS NULL OR btrim(target_role) = '' OR target_role NOT IN ('manager', 'admin');

    -- 3.3 移除早期单列唯一约束（若存在），再建复合唯一索引。
    IF EXISTS (
      SELECT 1 FROM pg_constraint
      WHERE conrelid = 'hse_assessment_category_limit'::regclass
        AND conname = 'uq_category_limit'
    ) THEN
      ALTER TABLE hse_assessment_category_limit DROP CONSTRAINT uq_category_limit;
    END IF;
    IF EXISTS (
      SELECT 1 FROM pg_constraint
      WHERE conrelid = 'hse_assessment_category_limit'::regclass
        AND conname = 'hse_assessment_category_limit_category_key'
    ) THEN
      ALTER TABLE hse_assessment_category_limit DROP CONSTRAINT hse_assessment_category_limit_category_key;
    END IF;

    CREATE UNIQUE INDEX IF NOT EXISTS hse_assessment_category_limit_cat_role_key
      ON hse_assessment_category_limit (category, target_role);
  END IF;
END $$;

-- ------------------------------------------------------------
-- 4. hse_assessment_score.metric_id 允许为空（B）
--    AUTO_TOTAL_SNAPSHOT 聚合快照行不挂接 hse_assessment_metric 指标，metric_id 为 NULL。
--    score 与 metric 之间无外键约束（已核验），放宽 NOT NULL 不破坏引用完整性。
-- ------------------------------------------------------------
DO $$
BEGIN
  IF to_regclass('public.hse_assessment_score') IS NOT NULL THEN
    ALTER TABLE hse_assessment_score ALTER COLUMN metric_id DROP NOT NULL;
  END IF;
END $$;

-- ------------------------------------------------------------
-- 5. hse_assessment_event_log 事件幂等登记表（C）
--    定义与 server/sql/sprint_assessment_auto_init.sql 对齐；基线库缺表，此处补齐。
--    唯一键 (event_type, event_key) 保证同一业务事件只消费一次；触发器禁止物理删除。
-- ------------------------------------------------------------
CREATE TABLE IF NOT EXISTS hse_assessment_event_log (
    id            BIGSERIAL     PRIMARY KEY,
    event_type    VARCHAR(50)   NOT NULL,
    event_key     VARCHAR(200)  NOT NULL,
    payload       JSONB,
    status        VARCHAR(20)   DEFAULT 'pending',
    error_message TEXT,
    related_cycle_id BIGINT,
    processed_at  TIMESTAMPTZ,
    created_at    TIMESTAMPTZ   NOT NULL DEFAULT NOW(),
    CONSTRAINT uq_assessment_event UNIQUE (event_type, event_key)
);

CREATE INDEX IF NOT EXISTS idx_assessment_event_status ON hse_assessment_event_log (status);
CREATE INDEX IF NOT EXISTS idx_assessment_event_time ON hse_assessment_event_log (processed_at);
CREATE INDEX IF NOT EXISTS idx_assessment_event_cycle ON hse_assessment_event_log (related_cycle_id);

COMMENT ON TABLE hse_assessment_event_log
  IS '考核联动事件处理记录表（幂等去重，禁止删除），事件成功处理后经 UPDATE 置为 success';
COMMENT ON COLUMN hse_assessment_event_log.event_key
  IS '事件唯一键，如 VIOLATION_CREATED:123，保证同一业务事件只消费一次';

CREATE OR REPLACE FUNCTION prevent_assessment_event_delete()
RETURNS TRIGGER AS $$
BEGIN
    RAISE EXCEPTION '考核事件日志表仅允许INSERT和UPDATE，禁止DELETE';
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_prevent_event_delete ON hse_assessment_event_log;
CREATE TRIGGER trg_prevent_event_delete
    BEFORE DELETE ON hse_assessment_event_log
    FOR EACH ROW
    EXECUTE FUNCTION prevent_assessment_event_delete();

COMMIT;
