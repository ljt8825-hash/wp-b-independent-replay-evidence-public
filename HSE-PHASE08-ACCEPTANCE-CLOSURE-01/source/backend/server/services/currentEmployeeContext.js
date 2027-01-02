/**
 * 当前登录员工上下文（Sprint-WPS-02 · 目标 A）
 *
 * 职责：把「当前登录用户」（JWT req.user）解析为「当前员工身份」及其当前业务快照，
 * 供网格长巡查业务与 GET /api/current-employee 确定当前员工身份。
 *
 * 设计约束（FROZEN 身份链硬约束）：
 *   - 登录与 JWT 一律不改；本模块只“读” req.user，不触碰 auth。
 *   - 明确禁止 users.id === employee.id；employeeId 必须来自 users.employee_id 权威绑定。
 *   - 唯一权威身份链：req.user.id → public.users.employee_id → public.employee.id
 *     （复用 authenticatedEmployeeResolver.resolveAuthenticatedEmployee）。
 *   - 严禁姓名兜底：user.realName / 入参 name 绝不参与身份解析与 SQL 查询。
 *   - Fail-Closed：无法确认权威绑定 employee_id，或员工无当前有效任职，一律返回失败，
 *     上层禁止继续创建巡查记录。
 *
 * 外部响应只返回安全中文提示（safeMessage），不得暴露 SQL / 内部路径 / 技术细节。
 */
const { pool } = require('../config/db');
const { resolveAuthenticatedEmployee } = require('./authenticatedEmployeeResolver');

const MESSAGES = {
  not_authenticated: '当前登录用户未绑定有效员工档案，请联系管理员处理。',
  missing_employee_id: '当前登录用户未绑定有效员工档案，请联系管理员处理。',
  employee_not_found: '当前登录用户未绑定有效员工档案，请联系管理员处理。',
  employee_multiple_candidates: '当前登录用户名下匹配到多名员工，无法确定唯一身份，请联系管理员处理。',
  no_current_assignment: '当前员工没有有效任职关系，暂不能提交网格长巡查记录。',
  lookup_failed: '身份解析服务暂不可用，请稍后重试。',
};

/** 把内部 reason 映射为安全、稳定的中文提示（未知 reason 一律按“未绑定”处理） */
function safeMessage(reason) {
  return MESSAGES[reason] || MESSAGES.employee_not_found;
}

function mapAuthFailureReason(code) {
  if (code === 'AUTH_USER_REQUIRED' || code === 'AUTH_USER_NOT_FOUND') return 'not_authenticated';
  if (code === 'IDENTITY_LOOKUP_FAILED') return 'lookup_failed';
  return 'employee_not_found';
}

/**
 * 解析当前登录用户 → 当前员工上下文（仅走 users.employee_id 权威绑定）。
 *
 * @param {object} user  JWT req.user（仅需 id；realName/name 被忽略，绝不作为身份依据）
 * @param {{ db?: object, logger?: object, authResolver?: Function }} [opts]
 *   db：注入的数据库 client/pool（便于事务测试与单测）
 *   authResolver：默认 resolveAuthenticatedEmployee，可注入 stub
 * @returns {Promise<{ok:boolean, context?:object, reason?:string, code?:string, message?:string}>}
 */
async function resolveCurrentEmployee(user, { db = pool, logger = console, authResolver = resolveAuthenticatedEmployee } = {}) {
  if (!user || user.id == null || String(user.id).trim() === '') {
    return { ok: false, reason: 'not_authenticated', code: 'AUTH_USER_REQUIRED', message: safeMessage('not_authenticated') };
  }

  let authRes;
  try {
    authRes = await authResolver(user.id, { client: db, logger });
  } catch (e) {
    if (logger && typeof logger.error === 'function') {
      logger.error('[currentEmployeeContext] 权威身份解析异常:', e && e.message);
    }
    return { ok: false, reason: 'lookup_failed', code: 'IDENTITY_LOOKUP_FAILED', message: safeMessage('lookup_failed') };
  }

  if (!authRes || !authRes.ok || authRes.employeeId == null) {
    const reason = mapAuthFailureReason(authRes && authRes.code);
    return {
      ok: false,
      reason,
      code: (authRes && authRes.code) || 'EMPLOYEE_NOT_BOUND',
      message: safeMessage(reason),
    };
  }

  const employeeId = Number(authRes.employeeId);
  let snap;
  try {
    snap = await db.query(
      `SELECT employee_id, employee_code, name, assignment_id, org_name, unit_name, position_name, assignment_status
         FROM v_employee_current
        WHERE employee_id = $1 AND employee_deleted = false`,
      [employeeId],
    );
  } catch (e) {
    if (logger && typeof logger.error === 'function') {
      logger.error('[currentEmployeeContext] 员工快照查询失败:', e && e.message);
    }
    return { ok: false, reason: 'lookup_failed', code: 'IDENTITY_LOOKUP_FAILED', message: safeMessage('lookup_failed') };
  }

  const rows = (snap && snap.rows) || [];
  if (rows.length > 1) {
    return { ok: false, reason: 'lookup_failed', code: 'IDENTITY_LOOKUP_FAILED', message: safeMessage('lookup_failed') };
  }

  if (rows.length === 0) {
    // 区分“员工存在但无当前有效任职”与“员工不存在”；绝不按姓名回退
    try {
      const empCheck = await db.query(
        'SELECT id FROM public.employee WHERE id = $1 AND is_deleted = false',
        [employeeId],
      );
      if (empCheck.rows.length > 0) {
        return { ok: false, reason: 'no_current_assignment', code: 'NO_CURRENT_ASSIGNMENT', message: safeMessage('no_current_assignment') };
      }
    } catch (e) {
      if (logger && typeof logger.error === 'function') {
        logger.error('[currentEmployeeContext] 员工存在性核验失败:', e && e.message);
      }
      return { ok: false, reason: 'lookup_failed', code: 'IDENTITY_LOOKUP_FAILED', message: safeMessage('lookup_failed') };
    }
    return { ok: false, reason: 'employee_not_found', code: 'EMPLOYEE_NOT_FOUND', message: safeMessage('employee_not_found') };
  }

  const row = rows[0];
  if (Number(row.employee_id) !== employeeId) {
    return { ok: false, reason: 'lookup_failed', code: 'IDENTITY_LOOKUP_FAILED', message: safeMessage('lookup_failed') };
  }
  if (row.assignment_id == null) {
    return { ok: false, reason: 'no_current_assignment', code: 'NO_CURRENT_ASSIGNMENT', message: safeMessage('no_current_assignment') };
  }

  return {
    ok: true,
    context: {
      userId: Number(user.id) || authRes.userId,
      employeeId,
      employeeCode: row.employee_code || authRes.employeeCode || '',
      employeeName: row.name || authRes.employeeName || '',
      organization: row.org_name || '',
      operationUnit: row.unit_name || '',
      position: row.position_name || '',
      gridLevel: null,
      assignmentStatus: row.assignment_status || '',
    },
  };
}

module.exports = { resolveCurrentEmployee, safeMessage };
