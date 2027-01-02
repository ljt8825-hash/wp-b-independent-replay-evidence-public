/**
 * 专项检查统计服务（G 线 · SPECIAL-INSPECTION）
 *
 * ⭐业务边界：专项检查不是独立系统，而是 inspection_plan.plan_type = 'special'
 *   的检查计划及其派生任务/记录。本服务只做【只读统计聚合】，
 *   全部写操作复用既有 inspectionCenterService 契约（/api/hse/employee/inspection-*），
 *   不另造通用检查状态机、不另造隐患整改状态机、不绕过隐患治理流程。
 *
 * 数据契约（真实表结构为准）：
 *   inspection_plan(plan_type='special') / inspection_task / inspection_record / hazard_record
 */
const { pool, isConnected } = require('../config/db');
const { MESSAGES: SCOPE_MESSAGES, resolveIdentityOrgScope } = require('./hazardScope');

// 公司级角色：专项检查计划/详情保持全量（与既有路由 requireRole('admin','hse_manager') 一致）。
// 其余角色若未来被放行到本服务，一律按统一身份链收敛，禁止靠猜 id 读取其他组织计划。
const COMPANY_LEVEL_ROLES = ['system_admin', 'admin', 'hse_manager', 'township_manager'];

/**
 * FIX-07 来源登记（如实、不改口径）：
 * 专项统计唯一来源 = inspection_plan.plan_type='special' 及其派生任务/记录；
 * 只按真实契约的 plan_type 过滤，不按创建线/创建人区分。
 * B 线并行写入的 B-E2E-UIPLAN* 测试计划只要 plan_type='special' 即按同一契约计入，
 * 其来源在此登记并在报告中如实披露（跨线数据清理红线：本线不清理 B 线数据）。
 */
const SPECIAL_STATISTICS_SOURCE = Object.freeze({
  table: 'inspection_plan',
  predicate: "plan_type = 'special'",
  creatorLineFilter: false,
  registeredParallelSources: Object.freeze(['B-E2E-UIPLAN*（B 线并行测试计划，plan_type=special，按真实契约计入）']),
});

// 统一数字归一化：PG BIGINT/COUNT 返回字符串（红线：bigint 须 Number()）
function toNum(v) {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
}

/**
 * 专项检查总览统计（全部限定 plan_type = 'special'，软删过滤）
 * 返回：{ plans, tasks, records, hazards, byDepartment, byCategory, byMonth }
 */
async function getSpecialOverview() {
  if (!isConnected()) {
    return {
      plans: { total: 0, active: 0 },
      tasks: { total: 0, pending: 0, in_progress: 0, completed: 0, overdue: 0 },
      records: { total: 0, passed: 0, failed: 0, hazardsDetected: 0 },
      hazards: { linked: 0, total: 0, byStatus: {}, rectifying: 0, rectified: 0, rejected: 0, unclassified: 0 },
      byDepartment: [],
      byCategory: [],
      byMonth: [],
    };
  }

  const [plansRes, tasksRes, recordsRes, deptRes, catRes, monthRes, hazardStatusRes] = await Promise.all([
    // 一、专项计划数量
    pool.query(
      `SELECT COUNT(*) AS total,
              COUNT(*) FILTER (WHERE is_active = true) AS active
         FROM inspection_plan
        WHERE is_deleted = false AND plan_type = 'special'`),
    // 二、专项任务完成情况（经 plan 关联限定专项）
    pool.query(
      `SELECT COUNT(*) AS total,
              COUNT(*) FILTER (WHERE it.status = 'pending') AS pending,
              COUNT(*) FILTER (WHERE it.status = 'in_progress') AS in_progress,
              COUNT(*) FILTER (WHERE it.status = 'completed') AS completed,
              COUNT(*) FILTER (WHERE it.status = 'overdue') AS overdue
         FROM inspection_task it
         JOIN inspection_plan ip ON it.plan_id = ip.id
        WHERE it.is_deleted = false AND ip.is_deleted = false AND ip.plan_type = 'special'`),
    // 三、专项检查记录与结果（经 plan 关联限定专项）
    pool.query(
      `SELECT COUNT(*) AS total,
              COUNT(*) FILTER (WHERE ir.result = 'pass') AS passed,
              COUNT(*) FILTER (WHERE ir.result = 'fail') AS failed,
              COUNT(*) FILTER (WHERE ir.is_hazard_detected = true) AS hazards_detected
         FROM inspection_record ir
         JOIN inspection_plan ip ON ir.plan_id = ip.id
        WHERE ir.is_deleted = false AND ip.is_deleted = false AND ip.plan_type = 'special'`),
    // 四、单位（部门）分布
    pool.query(
      `SELECT COALESCE(d.name, '未指定') AS department_name, COUNT(*) AS plan_count
         FROM inspection_plan ip
         LEFT JOIN department d ON ip.department_id = d.id
        WHERE ip.is_deleted = false AND ip.plan_type = 'special'
        GROUP BY d.name ORDER BY plan_count DESC`),
    // 五、检查类别分布（plan_category）
    pool.query(
      `SELECT plan_category, COUNT(*) AS count
         FROM inspection_plan
        WHERE is_deleted = false AND plan_type = 'special' AND plan_category IS NOT NULL
        GROUP BY plan_category ORDER BY count DESC`),
    // 六、近 6 个月专项计划趋势（DATE 用 to_char，禁 Date 对象）
    pool.query(
      `SELECT to_char(date_trunc('month', created_at), 'YYYY-MM') AS month, COUNT(*) AS count
         FROM inspection_plan
        WHERE is_deleted = false AND plan_type = 'special'
          AND created_at >= date_trunc('month', NOW()) - INTERVAL '5 months'
        GROUP BY 1 ORDER BY 1`),
    // 七、专项关联隐患整改状态（D-FIX-01：先在 SQL 层统一隐患实体粒度，再按状态分类）
    //   1) DISTINCT hazard_record_id：同一隐患被多条专项检查记录引用时只计 1 个实体；
    //   2) JOIN hazard_record 且 hr.is_deleted = false：软删除隐患从总数与分类同时排除；
    //   3) plan_type='special'：普通检查/日常巡查关联的隐患不进入专项统计；
    //   4) 未知状态保留在结果中，由 buildHazardStatusSummary 计入 unclassified（不静默丢弃）。
    pool.query(
      `SELECT hr.status, COUNT(*) AS count
         FROM (
           SELECT DISTINCT ir.hazard_record_id AS hazard_id
             FROM inspection_record ir
             JOIN inspection_plan ip ON ir.plan_id = ip.id
            WHERE ir.is_deleted = false AND ip.is_deleted = false
              AND ip.plan_type = 'special' AND ir.hazard_record_id IS NOT NULL
         ) linked
         JOIN hazard_record hr ON hr.id = linked.hazard_id
        WHERE hr.is_deleted = false
        GROUP BY hr.status`),
  ]);

  const plans = plansRes.rows[0] || {};
  const tasks = tasksRes.rows[0] || {};
  const records = recordsRes.rows[0] || {};
  // D-FIX-02：总数与分类来自同一批隐患实体（同一 SQL 结果），保证
  // 关联隐患总数 = 整改中 + 已整改 + 已驳回 + 未分类。
  const hazardSummary = buildHazardStatusSummary(hazardStatusRes.rows);
  const hazardLinked = Object.values(hazardSummary.byStatus).reduce((a, b) => a + b, 0);

  return {
    plans: { total: toNum(plans.total), active: toNum(plans.active) },
    tasks: {
      total: toNum(tasks.total),
      pending: toNum(tasks.pending),
      in_progress: toNum(tasks.in_progress),
      completed: toNum(tasks.completed),
      overdue: toNum(tasks.overdue),
    },
    records: {
      total: toNum(records.total),
      passed: toNum(records.passed),
      failed: toNum(records.failed),
      hazardsDetected: toNum(records.hazards_detected),
    },
    hazards: {
      linked: hazardLinked,
      total: hazardLinked,
      ...hazardSummary,
    },
    byDepartment: deptRes.rows.map((r) => ({ departmentName: r.department_name || '未指定', planCount: toNum(r.plan_count) })),
    byCategory: catRes.rows.map((r) => ({ category: r.plan_category, count: toNum(r.count) })),
    byMonth: monthRes.rows.map((r) => ({ month: r.month, count: toNum(r.count) })),
  };
}

/**
 * 专项计划详情聚合：计划 + 任务列表 + 检查记录 + 关联隐患（单 plan 只读聚合）
 * 只允许查看 plan_type = 'special' 的计划（边界硬约束）。
 *
 * 数据范围（W3）：路由当前仅 admin/hse_manager 可进入；为防止未来放宽路由后通过
 * 猜 id 枚举其他组织计划，本函数接受可选 user，非公司级角色按统一身份链
 * （users.employee_id → employee_assignment → hse_org_unit 子树）收敛：
 *   - 身份解析失败 / 无在职组织 → 403 fail-closed；
 *   - 计划责任人的在职组织不在授权子树 → 按「计划不存在」返回，不泄露存在性。
 * 公司级角色（或不传 user 的既有调用）行为完全不变。
 *
 * @param {number} planId
 * @param {{ id?: number|string, role?: string }|null} [user]
 */
async function getSpecialPlanDetail(planId, user = null) {
  if (!isConnected()) return { error: -2, message: '数据库未连接' };

  let scope = null;
  if (user && user.role && !COMPANY_LEVEL_ROLES.includes(user.role)) {
    scope = await resolveIdentityOrgScope(user);
    if (!scope || !scope.allowed) {
      return { error: 403, message: (scope && scope.reason) || SCOPE_MESSAGES.RESOLVE_FAILED };
    }
  }

  // FIX-07 加固：SQL 层即限定 plan_type='special'（防御纵深，避免仅靠 JS 判断）；
  // 下方 JS 判断保留为第二道闸门，用于兜住 mock/异常数据源返回的越界行。
  const planParams = [planId];
  let planScopeSql = '';
  if (scope && scope.restricted === true) {
    // 计划责任人 → 在职组织必须在授权子树内（只读，不新建组织映射表）
    planScopeSql = ` AND ip.responsible_id IN (
        SELECT ea.employee_id FROM employee_assignment ea
         WHERE ea.org_unit_id = ANY($2::bigint[])
           AND ea.is_current = TRUE
           AND COALESCE(ea.is_deleted, false) = FALSE
           AND ea.status = 'active')`;
    planParams.push(scope.orgUnitIds);
  }
  const planRes = await pool.query(
    `SELECT ip.*, d.name AS department_name, e.name AS responsible_name
       FROM inspection_plan ip
       LEFT JOIN department d ON ip.department_id = d.id
       LEFT JOIN employee e ON ip.responsible_id = e.id
      WHERE ip.id = $1 AND ip.is_deleted = false AND ip.plan_type = 'special'${planScopeSql}`, planParams);
  if (planRes.rows.length === 0) {
    // 受限角色不执行全局存在性探针（避免通过错误码差异泄露其他组织计划存在性）。
    if (scope && scope.restricted === true) return { error: -2, message: '检查计划不存在' };
    // 区分「计划不存在 -2」与「计划存在但非专项 -3」，保持 G 线原有错误码契约
    const probe = await pool.query(
      `SELECT plan_type FROM inspection_plan WHERE id = $1 AND is_deleted = false`, [planId]);
    if (probe.rows.length > 0) return { error: -3, message: '该计划不是专项检查类型' };
    return { error: -2, message: '检查计划不存在' };
  }
  const plan = planRes.rows[0];
  // 边界硬约束：非专项计划一律拒绝（专项视图只服务 plan_type='special'）
  if (plan.plan_type !== 'special') return { error: -3, message: '该计划不是专项检查类型' };

  const [tasksRes, recordsRes] = await Promise.all([
    pool.query(
      `SELECT it.*, e.name AS assignee_name
         FROM inspection_task it
         LEFT JOIN employee e ON it.assignee_id = e.id
        WHERE it.plan_id = $1 AND it.is_deleted = false
        ORDER BY it.scheduled_date DESC, it.id DESC`, [planId]),
    pool.query(
      `SELECT ir.*, hr.hazard_code AS linked_hazard_code, hr.status AS linked_hazard_status
         FROM inspection_record ir
         LEFT JOIN hazard_record hr ON ir.hazard_record_id = hr.id
        WHERE ir.plan_id = $1 AND ir.is_deleted = false
        ORDER BY ir.inspection_time DESC, ir.id DESC`, [planId]),
  ]);

  return {
    plan,
    tasks: tasksRes.rows,
    records: recordsRes.rows,
  };
}

/**
 * D04 专项关联隐患整改情况汇总（互斥分类，总数守恒）：
 * 整改中 = open / in_progress / pending_review；已整改 = closed；已驳回 = rejected。
 * 未知状态计入 unclassified 并单独披露，避免静默丢失。
 */
function buildHazardStatusSummary(rows) {
  const byStatus = {};
  (rows || []).forEach((r) => { byStatus[r.status || 'unknown'] = toNum(r.count); });
  const sum = (...keys) => keys.reduce((acc, k) => acc + (byStatus[k] || 0), 0);
  const rectifying = sum('open', 'in_progress', 'pending_review');
  const rectified = sum('closed');
  const rejected = sum('rejected');
  const total = Object.values(byStatus).reduce((a, b) => a + b, 0);
  return {
    byStatus,
    rectifying,
    rectified,
    rejected,
    unclassified: Math.max(total - rectifying - rectified - rejected, 0),
  };
}

module.exports = { getSpecialOverview, getSpecialPlanDetail, toNum, buildHazardStatusSummary, SPECIAL_STATISTICS_SOURCE };
