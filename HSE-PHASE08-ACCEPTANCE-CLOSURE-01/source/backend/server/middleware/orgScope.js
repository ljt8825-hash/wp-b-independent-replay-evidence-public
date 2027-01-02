/**
 * 组织数据范围中间件（HSE-CORE-FIVE-ACCEPTANCE-GAPS-CLOSURE-01 / A 线）
 *
 * 复用 services/hazardScope.js 的唯一可信身份链：
 *   req.user.id → users.employee_id → employee_assignment(is_current=TRUE,status=active)
 *   → employee_assignment.org_unit_id → hse_org_unit 子树（parent_id 递归）
 *
 * 口径：
 *   - 只有受限角色 production 收敛到本单位组织子树；公司级角色（admin/hse_manager 等）
 *     保持整合前行为（restricted=false），不追加任何条件。
 *   - 受限角色未解析出范围（未绑定员工 / 无在职归属 / DB 异常）一律 403 fail-closed。
 *
 * 本模块只做「解析 + 挂载」，不改变任何业务数据。
 */
const { resolveDataScope } = require('../services/hazardScope');
const { error } = require('./response');

const DEFAULT_DENY_MESSAGE = '当前账号组织归属无法确认，已拒绝访问（fail-closed）';

/**
 * 解析并挂载 req.orgScope。
 * 受限角色解析失败时直接 403，不进入业务 handler。
 */
async function attachOrgScope(req, res, next) {
  try {
    const scope = await resolveDataScope(req.user);
    if (scope.restricted === true && scope.allowed !== true) {
      return res.status(403).json(error(403, scope.reason || DEFAULT_DENY_MESSAGE));
    }
    req.orgScope = scope;
    return next();
  } catch (err) {
    return res.status(500).json(error(500, '解析组织数据范围失败'));
  }
}

/** 是否受限角色（production） */
function isRestricted(scope) {
  return Boolean(scope && scope.restricted === true);
}

/** 受限角色是否已解析出可用范围 */
function isScopeAllowed(scope) {
  return Boolean(scope && scope.restricted === true && scope.allowed === true && Array.isArray(scope.orgUnitIds));
}

/**
 * 单值组织归属判定（详情 / 关联行）。
 * 非受限角色始终允许；受限角色空值或范围外返回 false（不泄露存在性）。
 */
function valueInScope(scope, rawValue) {
  if (!isRestricted(scope)) return true;
  if (!isScopeAllowed(scope)) return false;
  if (rawValue === null || rawValue === undefined || rawValue === '') return false;
  const n = Number(rawValue);
  return Number.isFinite(n) && scope.orgUnitIds.includes(n);
}

/**
 * 生成 SQL 范围条件；非受限角色返回 null（不追加条件）。
 * @param {object} scope req.orgScope
 * @param {string} column 归属列（不含别名）
 * @param {number} paramIndex 占位符序号
 * @param {string} [alias] 表别名
 * @returns {{sql: string|null, params: any[]}}
 */
function scopeSql(scope, column, paramIndex, alias = '') {
  if (!isRestricted(scope)) return { sql: null, params: [] };
  if (!isScopeAllowed(scope)) return { sql: '1 = 0', params: [] };
  return { sql: `${alias}${column} = ANY($${paramIndex}::bigint[])`, params: [scope.orgUnitIds] };
}

/** 受限角色无法在本模块确认组织归属时的统一 403 描述符（供 service 层使用） */
function scopeForbidden(message) {
  return { code: 403, message: message || DEFAULT_DENY_MESSAGE };
}

/**
 * 应急模块组织范围守卫（A 线）。
 *
 * 现状：emergency_plans / drills / events / materials / teams 均无 org_unit_id，
 * 仅有不可信的自由文本（responsible_dept / township / department / organizer），
 * 按名称推断组织属于项目红线明确禁止的行为。
 * 因此对受限角色 production 采用 fail-closed：拒绝访问并说明结构未就绪，
 * 公司级角色（admin/hse_manager 等）保持原有行为不变。
 *
 * 结构迁移见 server/sql/2026-12-05_emergency_org_scope_EXTERNAL_APPROVAL_REQUIRED.sql
 */
function emergencyOrgScopeGuard(req, res, next) {
  if (!req.user || req.user.role !== 'production') return next();
  return res.status(403).json(error(
    403,
    '应急管理模块缺少可信组织归属字段（org_unit_id），受限角色访问已拒绝（fail-closed，EXTERNAL_APPROVAL_REQUIRED）'
  ));
}

module.exports = {
  attachOrgScope,
  emergencyOrgScopeGuard,
  isRestricted,
  isScopeAllowed,
  valueInScope,
  scopeSql,
  scopeForbidden,
  DEFAULT_DENY_MESSAGE,
};
