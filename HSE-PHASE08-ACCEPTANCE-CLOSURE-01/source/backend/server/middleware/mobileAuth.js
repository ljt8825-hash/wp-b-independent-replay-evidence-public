/**
 * 手机端（小程序）统一业务身份守卫。
 * 运行在全局 authMiddleware（JWT + 黑名单 + users.is_active）之后：
 *   1. 复用 resolveAuthenticatedEmployee：req.user.id → users.employee_id → employee.id
 *      （实时查库、严禁姓名推断，拒绝停用账号/已软删员工）。
 *   2. 账号锁定实时检查：近 15 分钟失败次数达到上限 → 423 ACCOUNT_LOCKED。
 *   3. 微信绑定强制闭环：必须存在当前 AppID 的 active 绑定（未绑定一律拒绝），
 *      绑定员工快照须与 users.employee_id 实时一致，且 access token iat 不早于当前
 *      active 绑定的 bound_at（解绑后重绑刷新 bound_at，重绑前旧 token 持续失效；
 *      /login 仅更新 last_login_at/updated_at，不影响 bound_at，不误杀既有有效会话）。
 */
'use strict';

const jwt = require('jsonwebtoken');
const { pool } = require('../config/db');
const { error } = require('./response');
const { resolveAuthenticatedEmployee } = require('../services/authenticatedEmployeeResolver');
const {
  LOCKOUT_MINUTES,
  MAX_FAILED_ATTEMPTS,
  countRecentFailedAttempts,
  findActiveBindingByUserId,
} = require('../services/wechatBindingService');
const { WECHAT_APPID, ERRORS } = require('../constants/r03Contracts');

const WECHAT_BINDING_REQUIRED = 'WECHAT_BINDING_REQUIRED';
const WECHAT_TOKEN_BEFORE_BINDING = 'WECHAT_TOKEN_BEFORE_BINDING';

function getAccessTokenIat(req) {
  const authHeader = (req.headers && req.headers.authorization) || '';
  const rawToken = authHeader.startsWith('Bearer ') ? authHeader.substring(7).trim() : '';
  if (!rawToken) return null;
  const decoded = jwt.decode(rawToken);
  return decoded && typeof decoded.iat === 'number' ? decoded.iat : null;
}

function isTokenBeforeBoundAt(iat, boundAtRaw) {
  if (iat == null || boundAtRaw == null || boundAtRaw === '') return true;
  const boundAtMs = new Date(boundAtRaw).getTime();
  if (!Number.isFinite(boundAtMs)) return true;
  return iat < Math.floor(boundAtMs / 1000);
}

function createMobileAuthGuard({ db = pool, appid = WECHAT_APPID } = {}) {
  return async function mobileAuthGuard(req, res, next) {
    if (!req.user || !req.user.id) {
      return res.status(401).json(error(401, '未登录或令牌无效'));
    }
    try {
      const identity = await resolveAuthenticatedEmployee(req.user.id, { client: db });
      if (!identity.ok) {
        return res.status(identity.httpStatus || 403).json({
          ...error(identity.httpStatus || 403, identity.message),
          errorCode: identity.code,
        });
      }

      let username = req.user.username || null;
      if (!username) {
        const usernameResult = await db.query(
          'SELECT username FROM public.users WHERE id = $1',
          [identity.userId]
        );
        username = (usernameResult.rows[0] && usernameResult.rows[0].username) || null;
      }
      if (username) {
        const failedCount = await countRecentFailedAttempts(db, username);
        if (failedCount >= MAX_FAILED_ATTEMPTS) {
          return res.status(423).json({
            ...error(423, `登录失败次数过多，账户已锁定，请 ${LOCKOUT_MINUTES} 分钟后重试`),
            errorCode: ERRORS.ACCOUNT_LOCKED,
          });
        }
      }

      // 注意：本 SQL 保持不 SELECT bound_at，以兼容既有内存 fake DB 的列投影分支；
      // bound_at 由下方 findActiveBindingByUserId 在确认 active 后精确读取。
      const bindingResult = await db.query(
        `SELECT id, user_id, employee_id, bind_status
           FROM public.wechat_user_bindings
          WHERE appid = $1 AND user_id = $2
          ORDER BY updated_at DESC, id DESC
          LIMIT 1`,
        [appid, identity.userId]
      );
      const binding = bindingResult.rows[0] || null;
      if (!binding) {
        return res.status(401).json({
          ...error(401, '当前账号未绑定微信，请先完成微信绑定后再访问'),
          errorCode: WECHAT_BINDING_REQUIRED,
        });
      }
      if (binding.bind_status !== 'active') {
        return res.status(401).json({
          ...error(401, '微信绑定已解绑或失效，请重新登录绑定'),
          errorCode: ERRORS.WECHAT_BINDING_REVOKED,
        });
      }

      const activeBinding = await findActiveBindingByUserId(db, appid, identity.userId);
      if (!activeBinding) {
        return res.status(401).json({
          ...error(401, '微信绑定已解绑或失效，请重新登录绑定'),
          errorCode: ERRORS.WECHAT_BINDING_REVOKED,
        });
      }

      if (
        Number(binding.employee_id) !== Number(identity.employeeId) ||
        Number(activeBinding.employee_id) !== Number(identity.employeeId)
      ) {
        return res.status(409).json({
          ...error(409, '微信绑定员工与当前账号员工不一致，请联系管理员核对后重新绑定'),
          errorCode: ERRORS.EMPLOYEE_MISMATCH,
        });
      }

      const tokenIat = getAccessTokenIat(req);
      if (isTokenBeforeBoundAt(tokenIat, activeBinding.bound_at)) {
        return res.status(401).json({
          ...error(401, '登录令牌签发于当前微信绑定之前，请重新登录'),
          errorCode: WECHAT_TOKEN_BEFORE_BINDING,
        });
      }

      req.employeeIdentity = identity;
      req.actor = {
        userId: identity.userId,
        employeeId: identity.employeeId,
        employeeCode: identity.employeeCode,
        employeeName: identity.employeeName,
        role: req.user.role,
        username: username || req.user.username,
      };
      return next();
    } catch (err) {
      if (req.logger && req.logger.error) req.logger.error('mobileAuthGuard failed', { error: err.message });
      return res.status(503).json(error(503, '身份校验服务暂不可用'));
    }
  };
}

module.exports = { createMobileAuthGuard, mobileAuthGuard: createMobileAuthGuard() };
