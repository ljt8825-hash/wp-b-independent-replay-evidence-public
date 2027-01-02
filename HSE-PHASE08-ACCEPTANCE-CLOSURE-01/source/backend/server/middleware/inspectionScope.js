/**
 * 检查中心（inspection_task / inspection_record）生产执行行级范围中间件
 *
 * 背景：C 线已允许 production 岗位进入 /inspection/tasks 页面，后端需按「本人任务」收敛：
 *   - 身份链：req.user.id → users.employee_id → employee.id → inspection_task.assignee_id
 *   - 无 employee_id 的生产账号 fail-closed（403 + 中文说明），不得查看/操作任何任务。
 *   - 非 production 角色（admin / hse_manager）行为保持不变，不额外查询/过滤。
 * 不改变检查任务状态机与数据归属规则。
 */
const { pool } = require('../config/db');

const UNBOUND_MESSAGE = '当前账号未绑定员工身份（users.employee_id 为空），无法执行检查任务，请联系管理员完成身份绑定';
const NOT_OWNER_MESSAGE = '无权操作他人的检查任务';
const IDENTITY_MISMATCH_MESSAGE = '无权以他人身份录入检查记录';

function isProduction(req) {
  return Boolean(req.user && req.user.role === 'production');
}

async function resolveEmployeeId(userId) {
  const r = await pool.query('SELECT employee_id FROM users WHERE id = $1', [userId]);
  if (r.rows.length === 0 || r.rows[0].employee_id === null || r.rows[0].employee_id === undefined) return null;
  return Number(r.rows[0].employee_id);
}

function deny(res, message) {
  return res.status(403).json({ success: false, code: 403, message });
}

/**
 * production 身份绑定与范围上下文；其他角色直接放行。
 * 通过后 req.inspectionScope = { employeeId }
 */
async function applyProductionScope(req, res, next) {
  if (!isProduction(req)) return next();
  try {
    const employeeId = await resolveEmployeeId(req.user.id);
    if (!employeeId) return deny(res, UNBOUND_MESSAGE);
    req.inspectionScope = { employeeId };
    return next();
  } catch (err) {
    return res.status(500).json({ success: false, code: 500, message: '解析员工身份失败' });
  }
}

/**
 * production 目标任务的 assignee 必须为本人；不存在或非本人统一 403（不泄露任务存在性）。
 * @param {(req) => any} getTaskId 从 req 中取任务 id（params 或 body）
 */
function requireOwnInspectionTask(getTaskId) {
  return async (req, res, next) => {
    if (!isProduction(req)) return next();
    const employeeId = req.inspectionScope && req.inspectionScope.employeeId;
    if (!employeeId) return deny(res, UNBOUND_MESSAGE);
    try {
      const taskId = getTaskId(req);
      if (taskId === undefined || taskId === null || taskId === '') return deny(res, NOT_OWNER_MESSAGE);
      const r = await pool.query('SELECT assignee_id FROM inspection_task WHERE id = $1 AND is_deleted = false', [taskId]);
      if (r.rows.length === 0) return deny(res, NOT_OWNER_MESSAGE);
      if (Number(r.rows[0].assignee_id) !== Number(employeeId)) return deny(res, NOT_OWNER_MESSAGE);
      return next();
    } catch (err) {
      return res.status(500).json({ success: false, code: 500, message: '校验检查任务归属失败' });
    }
  };
}

/**
 * production 录入检查记录时，employee_id 强制为本人（禁止以他人身份录入）。
 */
function bindRecordEmployee(req, res, next) {
  if (!isProduction(req)) return next();
  const employeeId = req.inspectionScope && req.inspectionScope.employeeId;
  if (!employeeId) return deny(res, UNBOUND_MESSAGE);
  const body = req.body || {};
  if (body.employee_id !== undefined && Number(body.employee_id) !== Number(employeeId)) {
    return deny(res, IDENTITY_MISMATCH_MESSAGE);
  }
  body.employee_id = employeeId;
  return next();
}

/**
 * production 提交整改时，隐患整改责任人必须为本人。
 * 仅用于 inspection-center 的 hazard_record 整改提交端点（不改变检查任务状态机）。
 */
function requireOwnRectificationHazard(getHazardId) {
  return async (req, res, next) => {
    if (!isProduction(req)) return next();
    const employeeId = req.inspectionScope && req.inspectionScope.employeeId;
    if (!employeeId) return deny(res, UNBOUND_MESSAGE);
    try {
      const hazardId = getHazardId(req);
      if (hazardId === undefined || hazardId === null || hazardId === '') return deny(res, NOT_OWNER_MESSAGE);
      const r = await pool.query(
        'SELECT responsible_id FROM hazard_record WHERE id = $1 AND is_deleted = false', [hazardId]);
      if (r.rows.length === 0) return deny(res, '隐患不存在或无权操作');
      if (Number(r.rows[0].responsible_id) !== Number(employeeId)) {
        return deny(res, '无权整改非本人负责的隐患');
      }
      return next();
    } catch (err) {
      return res.status(500).json({ success: false, code: 500, message: '校验隐患整改责任失败' });
    }
  };
}

module.exports = {
  applyProductionScope,
  requireOwnInspectionTask,
  requireOwnRectificationHazard,
  bindRecordEmployee,
  UNBOUND_MESSAGE,
  NOT_OWNER_MESSAGE,
  IDENTITY_MISMATCH_MESSAGE,
};
