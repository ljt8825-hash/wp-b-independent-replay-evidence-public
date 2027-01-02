/**
 * 旧隐患域（/api/hazards）production 岗位行级数据范围
 *
 * 背景（HSE-DESKTOP-OVERALL-BLOCKER-CLOSURE-01 / WP-03）：
 *   旧隐患查询此前只按查询参数过滤，production 账号可通过自行传入 department_id /
 *   responsible_dept 等参数读取其他单位数据。本模块把数据范围收敛到「认证用户真实组织归属」，
 *   范围只由服务端身份链决定，前端参数不参与授权判定。
 *
 * 唯一可信身份/组织链（禁止姓名、昵称、前端 department_id、历史测试数据推断）：
 *   req.user.id → users.employee_id → employee_assignment(is_current=TRUE, status=active)
 *   → employee_assignment.org_unit_id → hse_org_unit 子树（parent_id 递归）
 *
 * 隐患归属字段：
 *   hazards.responsible_dept_id（BIGINT，指向 hse_org_unit.id）。
 *   该字段为空的历史隐患视为「组织归属无法可靠确认」→ 对 production 一律不可见/不可操作
 *   （fail-closed），不得以兼容为由放开全量访问。
 *
 * 非 production 角色不进入本模块的范围收敛（行为与整合前一致）。
 * 本模块只读组织数据，不修改任何业务数据。
 */
const { pool } = require('../config/db');

const PRODUCTION_ROLE = 'production';

const MESSAGES = {
  UNBOUND: '当前账号未绑定员工身份（users.employee_id 为空），无法确认组织归属，已拒绝访问本单位隐患数据',
  NO_ASSIGNMENT: '当前账号无有效在职组织归属（employee_assignment），无法确认数据范围，已拒绝访问隐患数据',
  RESOLVE_FAILED: '解析组织数据范围失败，已拒绝访问隐患数据（fail-closed）',
  DEGRADED: '数据库未连接，无法确认组织数据范围，已拒绝访问隐患数据（fail-closed）',
  AMBIGUOUS_ORG: '当前账号存在多个在职组织，无法确定隐患归属单位，已拒绝创建（fail-closed）',
  FORBIDDEN: '无权访问或操作其他单位的隐患数据',
};

function isProduction(user) {
  return Boolean(user && user.role === PRODUCTION_ROLE);
}

function denied(reason) {
  return {
    restricted: true,
    allowed: false,
    orgUnitIds: null,
    baseOrgUnitIds: [],
    employeeId: null,
    reason,
  };
}

/**
 * 解析当前登录用户的隐患数据范围。
 *
 * @param {{ id?: number|string, role?: string }|null|undefined} user
 * @returns {Promise<{
 *   restricted: boolean,
 *   allowed: boolean,
 *   orgUnitIds: number[]|null,
 *   baseOrgUnitIds: number[],
 *   employeeId: number|null,
 *   reason: string|null
 * }>}
 *   - restricted=false：非 production，不追加任何范围条件；
 *   - restricted=true & allowed=true：orgUnitIds 为允许的 hse_org_unit 子树 id；
 *   - restricted=true & allowed=false：reason 为拒绝原因（调用方应返回 403）。
 */
async function resolveHazardScope(user) {
  if (!isProduction(user)) {
    return { restricted: false, allowed: true, orgUnitIds: null, baseOrgUnitIds: [], employeeId: null, reason: null };
  }
  return resolveIdentityOrgScope(user);
}

/**
 * 复用的「身份 → 组织子树」解析（不含角色判定）。
 *
 * OVERALL-RUNNABLE-01-FIX-ACCEPTANCE-02 / B 线：告警中心、考试结果、培训记录等域此前
 * 完全没有行级范围，各写一套身份链会再次分叉，故把唯一可信身份链抽到这里，
 * 由各域用同一口径调用（角色判定仍由各域显式决定，避免悄悄改变已验收行为）。
 *
 * @param {{ id?: number|string }|null|undefined} user
 * @returns {Promise<{restricted: boolean, allowed: boolean, orgUnitIds: number[]|null,
 *   baseOrgUnitIds: number[], employeeId: number|null, reason: string|null}>}
 */
async function resolveIdentityOrgScope(user) {
  if (!user || user.id === undefined || user.id === null || user.id === '') {
    return denied(MESSAGES.UNBOUND);
  }

  try {
    const userRow = await pool.query('SELECT employee_id, is_active FROM public.users WHERE id = $1', [user.id]);
    if (userRow.rows.length === 0 || userRow.rows[0].is_active !== true) {
      return denied(MESSAGES.UNBOUND);
    }
    const employeeId = userRow.rows[0].employee_id;
    if (employeeId === null || employeeId === undefined) {
      return denied(MESSAGES.UNBOUND);
    }

    // 仅接受「当前在职」的直接组织归属；status 为空的历史行不视为可靠归属（fail-closed）。
    const base = await pool.query(
      `SELECT DISTINCT org_unit_id
       FROM employee_assignment
       WHERE employee_id = $1
         AND is_current = TRUE
         AND COALESCE(is_deleted, false) = FALSE
         AND status = 'active'
         AND org_unit_id IS NOT NULL`,
      [Number(employeeId)]
    );
    if (base.rows.length === 0) {
      return denied(MESSAGES.NO_ASSIGNMENT);
    }
    const baseOrgUnitIds = base.rows.map((r) => Number(r.org_unit_id));

    // 组织子树（按 parent_id 递归，不依赖 org_path 文本，避免路径变更导致范围漂移）
    const sub = await pool.query(
      `WITH RECURSIVE sub AS (
         SELECT id FROM hse_org_unit WHERE id = ANY($1::bigint[]) AND is_deleted IS NOT TRUE
         UNION
         SELECT o.id FROM hse_org_unit o JOIN sub s ON o.parent_id = s.id WHERE o.is_deleted IS NOT TRUE
       )
       SELECT id FROM sub`,
      [baseOrgUnitIds]
    );
    const orgUnitIds = sub.rows.map((r) => Number(r.id));
    if (orgUnitIds.length === 0) {
      return denied(MESSAGES.NO_ASSIGNMENT);
    }

    return {
      restricted: true,
      allowed: true,
      orgUnitIds,
      baseOrgUnitIds,
      employeeId: Number(employeeId),
      reason: null,
    };
  } catch (err) {
    console.warn('[HazardScope] 组织数据范围解析失败:', err && err.message);
    return denied(MESSAGES.RESOLVE_FAILED);
  }
}

/**
 * 其它业务域（告警 / 考试结果 / 培训记录）的数据范围入口。
 *
 * 口径与旧隐患域完全一致：只有 production 角色收敛到本单位组织子树，
 * 其余角色保持整合前行为（是否对更多角色收敛属业务口径决策，见交付报告 D-1）。
 * 这样既补齐了「原本完全没有范围控制」的漏洞，又不改变已验收的隐患域读写行为。
 */
const resolveDataScope = resolveHazardScope;

/**
 * 单条隐患是否在范围内。
 * - 非 production：始终允许（保持既有行为）；
 * - production 且未解析出范围：拒绝；
 * - production：隐患 responsible_dept_id 必须落在 orgUnitIds 内，空值视为不可归属 → 拒绝。
 */
function canAccessHazard(scope, hazardRow) {
  if (!scope || scope.restricted !== true) return true;
  if (!scope.allowed) return false;
  const raw = hazardRow ? hazardRow.responsible_dept_id : null;
  if (raw === null || raw === undefined || raw === '') return false;
  const deptId = Number(raw);
  if (!Number.isFinite(deptId)) return false;
  return Array.isArray(scope.orgUnitIds) && scope.orgUnitIds.includes(deptId);
}

/**
 * 生成 SQL 范围条件（列名限定别名，避免多表查询歧义）。
 * @param {{restricted:boolean, allowed:boolean, orgUnitIds:number[]|null}} scope
 * @param {number} paramIndex 该条件所用占位符序号（$paramIndex）
 * @param {string} [alias] 表别名，如 'h.'
 * @returns {{ sql: string|null, params: any[] }}
 */
function scopeClause(scope, paramIndex, alias = '') {
  return scopeClauseFor(scope, 'responsible_dept_id', paramIndex, alias);
}

/**
 * 生成任意组织归属列的范围条件（同一 scope，不同归属列）。
 * 供告警（hazards.responsible_dept_id）、考试结果与培训记录（dept_id）复用。
 *
 * @param {{restricted:boolean, allowed:boolean, orgUnitIds:number[]|null}} scope
 * @param {string} column 归属列名（不含别名）
 * @param {number} paramIndex 占位符序号
 * @param {string} [alias] 表别名，如 'h.'
 */
function scopeClauseFor(scope, column, paramIndex, alias = '') {
  if (!scope || scope.restricted !== true) return { sql: null, params: [] };
  if (!scope.allowed) return { sql: '1 = 0', params: [] };
  return { sql: `${alias}${column} = ANY($${paramIndex}::bigint[])`, params: [scope.orgUnitIds] };
}

/**
 * 解析指定员工的「当前在职组织归属」（与 resolveIdentityOrgScope 同一条 assignment 口径）。
 *
 * FIX-ACCEPTANCE-03 / A 线：培训记录创建/编辑必须服务端验证「员工 → 组织」绑定，
 * 不得信任客户端提交的 dept_id / employee_id。本助手供各写入路径复用。
 *
 * @param {number|string|null} employeeId
 * @returns {Promise<{ok: boolean, orgUnitIds: number[]|null, reason: string|null}>}
 *   ok=false：参数无效 / 员工无在职组织归属 / 查询异常（调用方按 fail-closed 处理）。
 */
async function resolveEmployeeOrgUnitIds(employeeId) {
  const n = Number(employeeId);
  if (employeeId === null || employeeId === undefined || employeeId === '' || !Number.isFinite(n)) {
    return { ok: false, orgUnitIds: null, reason: 'EMPLOYEE_ID_INVALID' };
  }
  try {
    const r = await pool.query(
      `SELECT DISTINCT org_unit_id
       FROM employee_assignment
       WHERE employee_id = $1
         AND is_current = TRUE
         AND COALESCE(is_deleted, false) = FALSE
         AND status = 'active'
         AND org_unit_id IS NOT NULL`,
      [n],
    );
    if (r.rows.length === 0) {
      return { ok: false, orgUnitIds: null, reason: 'EMPLOYEE_NO_ACTIVE_ASSIGNMENT' };
    }
    return { ok: true, orgUnitIds: r.rows.map((x) => Number(x.org_unit_id)), reason: null };
  } catch (err) {
    console.warn('[HazardScope] 员工组织归属解析失败:', err && err.message);
    return { ok: false, orgUnitIds: null, reason: 'RESOLVE_FAILED' };
  }
}

// ============================================================
// FIX-ACCEPTANCE-04 / A 线：培训域共享范围助手
//
// 这几个助手此前是 trainingRecordService.js 的模块私有函数。培训子路由工厂
// createTrainingSubRoute() 位于 trainingShared.js，而 trainingRecordService 顶层
// require trainingShared —— 若子路由反向 require trainingRecordService 会形成循环依赖。
// 因此把它们上移到本「统一组织身份范围模块」，两个消费方引用同一份实现：
//   - 不新建第二套角色/组织映射；
//   - FIX-03 已验收的 /records 六类接口逻辑逐字不变（仅改为引用）；
//   - 归属判定口径统一：dept_id 为空 / 范围外 = 不可见（fail-closed）。
// ============================================================

/** 受限角色但范围解析失败 → 拒绝（403 描述符由调用方解释） */
function scopeDenied(scope) {
  return Boolean(scope && scope.restricted && !scope.allowed);
}

function scopeErrorObj(scope) {
  return { code: 403, message: (scope && scope.reason) || MESSAGES.RESOLVE_FAILED };
}

/**
 * 单条记录的 dept_id 归属判定（详情/更新/删除共用）。
 * 非受限角色保持既有行为；受限角色：dept_id 为空或范围外 → false（不泄露存在性）。
 */
function rowInScope(scope, row) {
  if (!scope || scope.restricted !== true) return true;
  if (!scope.allowed) return false;
  const raw = row ? row.dept_id : null;
  if (raw === null || raw === undefined || raw === '') return false;
  const deptId = Number(raw);
  return Number.isFinite(deptId) && Array.isArray(scope.orgUnitIds) && scope.orgUnitIds.includes(deptId);
}

/**
 * 服务端归属派生：dept_id 一律由「员工当前在职组织」或「创建人本级组织」得出，
 * 不信任客户端提交的 dept_id / 部门名称 / employee_id 作为授权依据。
 *
 * 与 FIX-ACCEPTANCE-03 / A 线 trainingRecordService.deriveRecordDeptId 逐字同源。
 * @returns {Promise<{deptId: number|null, error: object|null}>}
 */
async function deriveRecordDeptId(resolvedEmployeeId, scope) {
  if (resolvedEmployeeId != null) {
    const empOrg = await resolveEmployeeOrgUnitIds(resolvedEmployeeId);
    if (!empOrg.ok) {
      if (scope && scope.restricted) {
        return { deptId: null, error: { code: 403, message: '员工组织归属无法确认，已拒绝创建培训记录（fail-closed）' } };
      }
      // 非受限角色：保留 NULL 归属（对受限角色不可见，维持既有行为）
      return { deptId: null, error: null };
    }
    if (scope && scope.restricted && !empOrg.orgUnitIds.every((id) => scope.orgUnitIds.includes(id))) {
      return { deptId: null, error: { code: 403, message: '无权为其他单位员工创建培训记录（fail-closed）' } };
    }
    if (empOrg.orgUnitIds.length === 1) return { deptId: empOrg.orgUnitIds[0], error: null };
    if (scope && scope.restricted && Array.isArray(scope.baseOrgUnitIds) && scope.baseOrgUnitIds.length === 1) {
      return { deptId: scope.baseOrgUnitIds[0], error: null };
    }
    return { deptId: null, error: null };
  }
  if (scope && scope.restricted) {
    if (!Array.isArray(scope.baseOrgUnitIds) || scope.baseOrgUnitIds.length !== 1) {
      return { deptId: null, error: { code: 403, message: '当前账号存在多个在职组织，无法确定培训记录归属单位，已拒绝创建（fail-closed）' } };
    }
    return { deptId: scope.baseOrgUnitIds[0], error: null };
  }
  return { deptId: null, error: null };
}

module.exports = {
  PRODUCTION_ROLE,
  MESSAGES,
  isProduction,
  resolveHazardScope,
  resolveIdentityOrgScope,
  resolveDataScope,
  canAccessHazard,
  scopeClause,
  scopeClauseFor,
  resolveEmployeeOrgUnitIds,
  // FIX-ACCEPTANCE-04：培训域共享范围助手（唯一实现）
  scopeDenied,
  scopeErrorObj,
  rowInScope,
  deriveRecordDeptId,
};
