-- ============================================================================
-- DRAFT ONLY — 生产候选 DDL，未获审批，禁止直接对生产执行
-- WP-E：生产权威组织映射表（employee -> 主所属乡镇）
-- 目标：为 B4 附件授权、培训活动提交、移动数据权限提供唯一、可审计的权威乡镇来源
-- 依赖：public.employee(id) 已存在（当前正式迁移 001 未创建 employee，需生产只读核验）
-- ============================================================================

CREATE TABLE IF NOT EXISTS public.org_employee_township_mapping (
  id                BIGSERIAL    PRIMARY KEY,
  employee_id       BIGINT       NOT NULL REFERENCES public.employee(id) ON DELETE RESTRICT,
  township_code     VARCHAR(64)  NOT NULL,
  project_code      VARCHAR(64),
  grid_code         VARCHAR(64),
  org_unit_id       BIGINT,
  valid_from        DATE         NOT NULL,
  valid_to          DATE,
  employment_status VARCHAR(16)  NOT NULL DEFAULT 'active',
  review_status     VARCHAR(16)  NOT NULL DEFAULT 'pending',
  record_status     VARCHAR(16)  NOT NULL DEFAULT 'active',
  source            VARCHAR(64)  NOT NULL DEFAULT 'business_confirmed',
  created_by        VARCHAR(64)  NOT NULL,
  approved_by       VARCHAR(64),
  approved_at       TIMESTAMPTZ,
  created_at        TIMESTAMPTZ  NOT NULL DEFAULT now(),
  updated_at        TIMESTAMPTZ  NOT NULL DEFAULT now(),
  remark            VARCHAR(500),
  CONSTRAINT ck_oetm_township_nonempty CHECK (length(btrim(township_code)) > 0 AND length(township_code) <= 64),
  CONSTRAINT ck_oetm_valid_period CHECK (valid_to IS NULL OR valid_to > valid_from),
  CONSTRAINT ck_oetm_employment_status CHECK (employment_status IN ('active', 'transferred', 'left')),
  CONSTRAINT ck_oetm_review_status CHECK (review_status IN ('pending', 'approved', 'rejected')),
  CONSTRAINT ck_oetm_record_status CHECK (record_status IN ('active', 'archived')),
  CONSTRAINT ck_oetm_approved_fields CHECK (
    review_status <> 'approved' OR (approved_by IS NOT NULL AND approved_at IS NOT NULL)
  )
);

COMMENT ON TABLE public.org_employee_township_mapping IS
  '员工权威乡镇组织映射；同一员工任一时刻最多一条 active 记录，历史记录归档保留';

-- 唯一 active 归属：同一员工仅允许一条 record_status=active 的映射。
-- 主数据约束：不接受“同一员工同时挂两个乡镇”；调岗须先关闭旧记录（valid_to + archived）再新增。
CREATE UNIQUE INDEX IF NOT EXISTS ux_oetm_employee_active
  ON public.org_employee_township_mapping (employee_id)
  WHERE record_status = 'active';

-- 运行时严格解析（orgMapping.js）查询路径：employee_id + 有效期 + 状态
CREATE INDEX IF NOT EXISTS idx_oetm_employee_effective
  ON public.org_employee_township_mapping (employee_id, valid_from, valid_to)
  WHERE record_status = 'active' AND review_status = 'approved' AND employment_status = 'active';

CREATE INDEX IF NOT EXISTS idx_oetm_township_active
  ON public.org_employee_township_mapping (township_code, employee_id)
  WHERE record_status = 'active' AND review_status = 'approved' AND employment_status = 'active';

-- ============================================================================
-- 初始化/变更时必须由应用事务或受控迁移保障：
--   1) 仅 review_status='approved' 且 approved_by/approved_at 非空、record_status='active' 的记录可被运行时采用；
--   2) 员工调岗：同一事务关闭旧记录（valid_to=生效日, record_status='archived', employment_status='transferred'）
--      并插入新记录，禁止旧记录与新记录同时 active；
--   3) 离职：关闭 active 记录（valid_to=离职生效日, record_status='archived', employment_status='left'）；
--   4) 禁止删除历史记录；更正走新增记录并保留审计轨迹；
--   5) 严禁写入测试镇、虚构员工、测试视图数据；数据由业务负责人提供并核对签字。
-- ============================================================================