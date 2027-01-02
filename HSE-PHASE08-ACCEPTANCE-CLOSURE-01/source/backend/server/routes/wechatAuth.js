/**
 * R03 WP2：微信小程序认证与绑定路由（挂载于 /api/wechat-auth）。
 * 全局 app.use('/api', authMiddleware) 已生效：
 *   - 公开白名单（精确匹配）：POST /wechat-auth/login、/bind、/refresh
 *   - 其余（/unbind、/admin/unbind）强制 JWT；/admin/unbind 额外 requireRole('admin', 'system_admin')
 */
'use strict';

const express = require('express');
const jwt = require('jsonwebtoken');
const bcrypt = require('bcryptjs');
const { requireRole, JWT_REFRESH_SECRET } = require('../middleware/auth');
const { success, error } = require('../middleware/response');
const { resolveAuthenticatedEmployee } = require('../services/authenticatedEmployeeResolver');
const { WECHAT_APPID, ERRORS, ContractError } = require('../constants/r03Contracts');
const {
  LOCKOUT_MINUTES,
  MAX_FAILED_ATTEMPTS,
  ACCESS_TOKEN_EXPIRES_SECONDS,
  hashOpenid12,
  createDefaultWxCode2Session,
  signBindTicket,
  verifyBindTicket,
  issueTokenPair,
  buildLoginSuccessData,
  findActiveBindingByOpenid,
  findActiveBindingByUserId,
  countRecentFailedAttempts,
  recordLoginAttempt,
  writeAuditLog,
  blacklistJti,
  isJtiBlacklisted,
  lockBindingsForUpdate,
  insertBinding,
  reactivateBinding,
} = require('../services/wechatBindingService');

const USER_AUTH_COLUMNS = 'id, username, password_hash, real_name, role, department, is_active';

function sendError(res, status, message, errorCode) {
  return res.status(status).json({
    ...error(status, message),
    errorCode: errorCode || undefined,
  });
}

function sendIdentityFailure(res, identity) {
  const status = identity.httpStatus || 403;
  return res.status(status).json({
    ...error(status, identity.message || '身份校验失败'),
    errorCode: identity.code || undefined,
  });
}

function sendThrownError(res, err, fallbackMessage) {
  if (err instanceof ContractError || (err && typeof err.httpStatus === 'number')) {
    const status = err.httpStatus || 400;
    return sendError(res, status, err.message || fallbackMessage, err.errorCode);
  }
  console.error('[wechatAuth] 处理异常:', err && err.message);
  return sendError(res, 500, fallbackMessage || '服务器内部错误，请稍后重试');
}

function requireAuthenticatedUser(req, res, next) {
  if (!req.user || !req.user.id) {
    return sendError(res, 401, '请先登录');
  }
  return next();
}

function getClientMeta(req) {
  return {
    ip: req.ip || (req.socket && req.socket.remoteAddress) || null,
    userAgent: (req.headers && req.headers['user-agent']) || null,
  };
}

function mapUniqueViolation(err) {
  const constraint = String((err && err.constraint) || '');
  if (constraint.indexOf('openid') >= 0) {
    return { status: 409, errorCode: ERRORS.WECHAT_OPENID_ALREADY_BOUND, message: '该微信已绑定其他账号' };
  }
  return { status: 409, errorCode: ERRORS.WECHAT_USER_ALREADY_BOUND, message: '该账号已绑定其他微信' };
}

function createWechatAuthRouter(options = {}) {
  const appid = options.appid || WECHAT_APPID;
  const dbOption = options.db || null;
  const getDb = () => dbOption || require('../config/db').pool;
  const code2Session = options.wxCode2Session || createDefaultWxCode2Session(appid);

  const router = express.Router();

  async function exchangeCode(code) {
    try {
      return await code2Session(code);
    } catch (err) {
      if (err instanceof ContractError || (err && err.httpStatus)) throw err;
      throw new ContractError(502, ERRORS.WECHAT_UPSTREAM_ERROR, '微信登录服务暂不可用，请稍后重试');
    }
  }

  // POST /api/wechat-auth/login
  router.post('/login', async (req, res) => {
    try {
      const db = getDb();
      const { code } = req.body || {};
      if (typeof code !== 'string' || !code.trim() || code.trim().length > 128) {
        return sendError(res, 400, '请提供有效的微信登录凭证 code');
      }

      const wxSession = await exchangeCode(code.trim());
      const openid = wxSession.openid;
      const unionid = wxSession.unionid || null;
      const openidHash12 = hashOpenid12(openid);
      const meta = getClientMeta(req);

      const binding = await findActiveBindingByOpenid(db, appid, openid);
      if (!binding) {
        const bindTicket = signBindTicket({ appid, openid, unionid });
        return res.json(success({ bound: false, bindTicket, expiresIn: 300 }));
      }

      if (!binding.is_active) {
        return sendError(res, 403, '账户已被禁用，请联系管理员');
      }

      const loginFailedCount = await countRecentFailedAttempts(db, binding.username);
      if (loginFailedCount >= MAX_FAILED_ATTEMPTS) {
        return sendError(res, 423, `登录失败次数过多，账户已锁定，请 ${LOCKOUT_MINUTES} 分钟后重试`, ERRORS.ACCOUNT_LOCKED);
      }

      const identity = await resolveAuthenticatedEmployee(binding.user_id, { client: db });
      if (!identity.ok) return sendIdentityFailure(res, identity);

      if (Number(binding.employee_id) !== Number(identity.employeeId)) {
        return sendError(res, 409, '微信绑定员工与当前账号员工不一致，请联系管理员核对后重新绑定', ERRORS.EMPLOYEE_MISMATCH);
      }

      const userRow = {
        id: binding.user_id,
        username: binding.username,
        real_name: binding.real_name,
        role: binding.role,
        department: binding.department,
      };
      const { accessToken, refreshToken } = issueTokenPair(userRow);

      await db.query('UPDATE wechat_user_bindings SET last_login_at = NOW(), updated_at = NOW() WHERE id = $1', [binding.id]);
      await db.query('UPDATE users SET last_login_at = NOW() WHERE id = $1', [userRow.id]);
      await writeAuditLog(db, {
        userId: userRow.id,
        username: userRow.username,
        action: 'wechat_login',
        description: '微信小程序一键登录',
        ip: meta.ip,
        userAgent: meta.userAgent,
        statusCode: 200,
        detail: { bindingId: binding.id, openidHash12 },
      });

      return res.json(success(buildLoginSuccessData({ userRow, identity, accessToken, refreshToken }), '登录成功'));
    } catch (err) {
      return sendThrownError(res, err, '微信登录失败，请稍后重试');
    }
  });

  // POST /api/wechat-auth/bind
  router.post('/bind', async (req, res) => {
    const { bindTicket, username, password } = req.body || {};
    if (
      typeof bindTicket !== 'string' || !bindTicket ||
      typeof username !== 'string' || !username.trim() || username.length > 50 ||
      typeof password !== 'string' || password.length < 1 || password.length > 72
    ) {
      return sendError(res, 400, '绑定参数不合法');
    }

    const cleanUsername = username.trim();
    const meta = getClientMeta(req);
    let ticketPayload;
    try {
      ticketPayload = verifyBindTicket(bindTicket, appid);
    } catch (err) {
      return sendThrownError(res, err, '绑定凭证无效，请重新微信登录');
    }

    const db = getDb();
    let client = null;
    let committed = false;
    try {
      const failedCount = await countRecentFailedAttempts(db, cleanUsername);
      if (failedCount >= MAX_FAILED_ATTEMPTS) {
        return sendError(res, 423, `登录失败次数过多，账户已锁定，请 ${LOCKOUT_MINUTES} 分钟后重试`, ERRORS.ACCOUNT_LOCKED);
      }

      const resolvedUser = await resolveBindUserByIdentifier(db, cleanUsername);
      if (!resolvedUser.ok) {
        if (resolvedUser.reason === 'account_conflict' || resolvedUser.reason === 'employee_phone_conflict') return sendError(res, 409, '该手机号或账号匹配到重复账号/员工，请联系管理员核对绑定关系');
        await recordLoginAttempt(db, cleanUsername, meta.ip, false); return sendError(res, 401, '账号或密码错误', ERRORS.BAD_CREDENTIALS);
      }
      const user = resolvedUser.user;
      if (!user.is_active) {
        return sendError(res, 403, '账户已被禁用，请联系管理员');
      }

      const passwordOk = await bcrypt.compare(password, user.password_hash);
      if (!passwordOk) {
        await recordLoginAttempt(db, cleanUsername, meta.ip, false);
        return sendError(res, 401, '账号或密码错误', ERRORS.BAD_CREDENTIALS);
      }

      const identity = await resolveAuthenticatedEmployee(user.id, { client: db });
      if (!identity.ok) return sendIdentityFailure(res, identity);

      client = await db.connect();
      await client.query('BEGIN');

      const lockedRows = await lockBindingsForUpdate(client, appid, ticketPayload.openid, user.id);
      const openidActiveOther = lockedRows.find(
        (r) => r.bind_status === 'active' && r.openid === ticketPayload.openid && Number(r.user_id) !== Number(user.id)
      );
      if (openidActiveOther) {
        await client.query('ROLLBACK');
        return sendError(res, 409, '该微信已绑定其他账号', ERRORS.WECHAT_OPENID_ALREADY_BOUND);
      }

      const userActiveOtherOpenid = lockedRows.find(
        (r) => r.bind_status === 'active' && Number(r.user_id) === Number(user.id) && r.openid !== ticketPayload.openid
      );
      if (userActiveOtherOpenid) {
        await client.query('ROLLBACK');
        return sendError(res, 409, '该账号已绑定其他微信', ERRORS.WECHAT_USER_ALREADY_BOUND);
      }

      const existing = lockedRows.find((r) => r.openid === ticketPayload.openid) || null;
      const oldStatus = existing ? existing.bind_status : null;
      let savedRow;
      try {
        if (existing) {
          savedRow = await reactivateBinding(client, existing.id, {
            userId: user.id,
            employeeId: identity.employeeId,
          });
        } else {
          savedRow = await insertBinding(client, {
            appid,
            openid: ticketPayload.openid,
            unionid: ticketPayload.unionid,
            userId: user.id,
            employeeId: identity.employeeId,
          });
        }
      } catch (err) {
        if (err && err.code === '23505') {
          await client.query('ROLLBACK');
          const mapped = mapUniqueViolation(err);
          return sendError(res, mapped.status, mapped.message, mapped.errorCode);
        }
        throw err;
      }

      await writeAuditLog(client, {
        userId: user.id,
        username: user.username,
        action: existing ? 'wechat_rebind' : 'wechat_bind',
        description: existing ? '微信重新绑定并登录' : '微信首次绑定员工账号',
        ip: meta.ip,
        userAgent: meta.userAgent,
        statusCode: 200,
        detail: {
          bindingId: savedRow.id,
          oldStatus,
          newUserId: user.id,
          newEmployeeId: identity.employeeId,
          openidHash12: hashOpenid12(ticketPayload.openid),
          reason: 'password_bind',
        },
      });
      await recordLoginAttempt(client, cleanUsername, meta.ip, true);
      await client.query('COMMIT');
      committed = true;

      await db.query('UPDATE users SET last_login_at = NOW() WHERE id = $1', [user.id]);
      const { accessToken, refreshToken } = issueTokenPair(user);
      return res.json(success(buildLoginSuccessData({ userRow: user, identity, accessToken, refreshToken }), '登录成功'));
    } catch (err) {
      if (client && !committed) {
        try { await client.query('ROLLBACK'); } catch (_rollbackErr) { /* 忽略回滚二次异常 */ }
      }
      if (err && err.code === '23505') {
        const mapped = mapUniqueViolation(err);
        return sendError(res, mapped.status, mapped.message, mapped.errorCode);
      }
      return sendThrownError(res, err, '绑定失败，请稍后重试');
    } finally {
      if (client && typeof client.release === 'function') client.release();
    }
  });

  // POST /api/wechat-auth/unbind（强制 JWT + 当前密码校验）
  router.post('/unbind', requireAuthenticatedUser, async (req, res) => {
    const { password, refreshToken } = req.body || {};
    if (typeof password !== 'string' || !password || password.length > 72) {
      return sendError(res, 400, '请输入正确的登录密码');
    }

    const db = getDb();
    let client = null;
    let committed = false;
    try {
      const userResult = await db.query(
        `SELECT ${USER_AUTH_COLUMNS} FROM users WHERE id = $1 AND is_active = true`,
        [req.user.id]
      );
      const user = userResult.rows[0];
      if (!user) {
        return sendError(res, 403, '账户已被禁用或不存在');
      }
      const passwordOk = await bcrypt.compare(password, user.password_hash);
      if (!passwordOk) {
        return sendError(res, 401, '密码错误', ERRORS.BAD_CREDENTIALS);
      }

      client = await db.connect();
      await client.query('BEGIN');

      const activeResult = await client.query(
        `SELECT * FROM wechat_user_bindings
          WHERE appid = $1 AND user_id = $2 AND bind_status = 'active'
          FOR UPDATE`,
        [appid, user.id]
      );
      const activeRows = activeResult.rows;

      if (activeRows.length > 0) {
        await client.query(
          `UPDATE wechat_user_bindings
              SET bind_status = 'unbound',
                  unbound_at = NOW(),
                  unbound_by = $2,
                  unbind_reason = 'USER_SELF_UNBIND',
                  session_invalid_before = NOW(),
                  updated_at = NOW()
            WHERE appid = $1 AND user_id = $2 AND bind_status = 'active'`,
          [appid, user.id]
        );
      }

      const meta = getClientMeta(req);
      await writeAuditLog(client, {
        userId: user.id,
        username: user.username,
        action: 'wechat_unbind',
        description: '用户自助解绑微信',
        ip: meta.ip,
        userAgent: meta.userAgent,
        statusCode: 200,
        detail: {
          bindingIds: activeRows.map((r) => r.id),
          unboundCount: activeRows.length,
          openidHash12: activeRows[0] ? hashOpenid12(activeRows[0].openid) : null,
        },
      });

      // 当前 access token 立即失效
      const authHeader = (req.headers && req.headers.authorization) || '';
      const rawAccess = authHeader.startsWith('Bearer ') ? authHeader.substring(7) : null;
      const decodedAccess = rawAccess ? jwt.decode(rawAccess) : null;
      const accessExpiresAt = decodedAccess && decodedAccess.exp
        ? new Date(decodedAccess.exp * 1000)
        : new Date(Date.now() + 12 * 3600 * 1000);
      if (req.user.jti) {
        await blacklistJti(client, req.user.jti, user.id, accessExpiresAt);
      }

      // body.refreshToken 若验签有效且 type==='refresh'，一并拉黑 jti，防止解绑后换 token
      if (typeof refreshToken === 'string' && refreshToken) {
        try {
          const decodedRefresh = jwt.verify(refreshToken, JWT_REFRESH_SECRET);
          if (decodedRefresh && decodedRefresh.type === 'refresh' && decodedRefresh.jti) {
            const refreshExpiresAt = decodedRefresh.exp
              ? new Date(decodedRefresh.exp * 1000)
              : new Date(Date.now() + 7 * 24 * 3600 * 1000);
            await blacklistJti(client, decodedRefresh.jti, user.id, refreshExpiresAt);
          }
        } catch (_err) {
          // 已过期/非法的 refresh token 无需拉黑
        }
      }

      await client.query('COMMIT');
      committed = true;
      return res.json(success({ unbound: true }, '已解绑'));
    } catch (err) {
      if (client && !committed) {
        try { await client.query('ROLLBACK'); } catch (_rollbackErr) { /* 忽略 */ }
      }
      return sendThrownError(res, err, '解绑失败，请稍后重试');
    } finally {
      if (client && typeof client.release === 'function') client.release();
    }
  });

  // POST /api/wechat-auth/admin/unbind（强制 JWT + admin/system_admin）
  router.post('/admin/unbind', requireAuthenticatedUser, requireRole('admin', 'system_admin'), async (req, res) => {
    const rawUserId = req.body && req.body.userId;
    const targetUserId = (typeof rawUserId === 'number' || (typeof rawUserId === 'string' && /^\d+$/.test(rawUserId)))
      ? Number(rawUserId)
      : NaN;
    if (!Number.isInteger(targetUserId) || targetUserId <= 0) {
      return sendError(res, 400, 'userId 必须为正整数');
    }
    const reasonRaw = req.body && req.body.reason;
    const reason = (typeof reasonRaw === 'string' && reasonRaw.trim() ? reasonRaw.trim() : 'ADMIN_UNBIND').slice(0, 200);

    const db = getDb();
    let client = null;
    let committed = false;
    try {
      client = await db.connect();
      await client.query('BEGIN');

      const updateResult = await client.query(
        `UPDATE wechat_user_bindings
            SET bind_status = 'unbound',
                unbound_at = NOW(),
                unbound_by = $1,
                unbind_reason = $2,
                session_invalid_before = NOW(),
                updated_at = NOW()
          WHERE appid = $3 AND user_id = $4 AND bind_status = 'active'
          RETURNING id`,
        [req.user.id, reason, appid, targetUserId]
      );
      const unboundCount = typeof updateResult.rowCount === 'number' ? updateResult.rowCount : updateResult.rows.length;

      const meta = getClientMeta(req);
      await writeAuditLog(client, {
        userId: req.user.id,
        username: req.user.username,
        action: 'wechat_admin_unbind',
        description: '管理员解绑用户微信绑定',
        ip: meta.ip,
        userAgent: meta.userAgent,
        statusCode: 200,
        detail: { targetUserId, reason, unboundCount },
      });

      await client.query('COMMIT');
      committed = true;
      return res.json(success({ unboundCount }));
    } catch (err) {
      if (client && !committed) {
        try { await client.query('ROLLBACK'); } catch (_rollbackErr) { /* 忽略 */ }
      }
      return sendThrownError(res, err, '解绑操作失败');
    } finally {
      if (client && typeof client.release === 'function') client.release();
    }
  });

  // POST /api/wechat-auth/refresh（旋转 refresh token；解绑/停用立即拒绝）
  router.post('/refresh', async (req, res) => {
    try {
      const bodyToken = req.body && req.body.refreshToken;
      const authHeader = (req.headers && req.headers.authorization) || '';
      const headerToken = authHeader.startsWith('Bearer ') ? authHeader.substring(7) : null;
      const refreshToken = (typeof bodyToken === 'string' && bodyToken) ? bodyToken : headerToken;
      if (!refreshToken || typeof refreshToken !== 'string') {
        return sendError(res, 401, '未提供刷新令牌');
      }

      let decoded;
      try {
        decoded = jwt.verify(refreshToken, JWT_REFRESH_SECRET);
      } catch (err) {
        if (err && err.name === 'TokenExpiredError') {
          return sendError(res, 401, '刷新令牌已过期，请重新登录');
        }
        return sendError(res, 401, '刷新令牌无效');
      }
      if (!decoded || decoded.type !== 'refresh') {
        return sendError(res, 401, '令牌类型错误');
      }

      const db = getDb();
      if (await isJtiBlacklisted(db, decoded.jti)) {
        return sendError(res, 401, '刷新令牌已注销');
      }

      const userResult = await db.query(
        'SELECT id, username, real_name, role, department, is_active FROM users WHERE id = $1',
        [decoded.id]
      );
      const user = userResult.rows[0];
      if (!user) {
        return sendError(res, 401, '用户不存在或已删除');
      }
      if (!user.is_active) {
        return sendError(res, 403, '账户已被禁用，请联系管理员');
      }

      const refreshFailedCount = await countRecentFailedAttempts(db, user.username);
      if (refreshFailedCount >= MAX_FAILED_ATTEMPTS) {
        return sendError(res, 423, `登录失败次数过多，账户已锁定，请 ${LOCKOUT_MINUTES} 分钟后重试`, ERRORS.ACCOUNT_LOCKED);
      }

      const activeBinding = await findActiveBindingByUserId(db, appid, user.id);
      if (!activeBinding) {
        return sendError(res, 401, '微信绑定已解绑或失效，请重新登录绑定', ERRORS.WECHAT_BINDING_REVOKED);
      }

      const identity = await resolveAuthenticatedEmployee(user.id, { client: db });
      if (!identity.ok) return sendIdentityFailure(res, identity);

      if (Number(activeBinding.employee_id) !== Number(identity.employeeId)) {
        try {
          const meta = getClientMeta(req);
          await writeAuditLog(db, {
            userId: user.id,
            username: user.username,
            action: 'wechat_refresh_employee_mismatch',
            description: '刷新令牌拒绝：微信绑定员工与当前账号员工不一致',
            ip: meta.ip,
            userAgent: meta.userAgent,
            statusCode: 409,
            detail: {
              bindingId: activeBinding.id,
              bindingEmployeeId: Number(activeBinding.employee_id),
              currentEmployeeId: Number(identity.employeeId),
            },
          });
        } catch (auditErr) {
          console.error('[wechatAuth] refresh 员工不一致审计写入失败:', auditErr && auditErr.message);
        }
        return sendError(res, 409, '微信绑定员工与当前账号员工不一致，请联系管理员核对后重新绑定', ERRORS.EMPLOYEE_MISMATCH);
      }

      const refreshIat = typeof decoded.iat === 'number' ? decoded.iat : null;
      const boundAtMs = activeBinding.bound_at != null ? new Date(activeBinding.bound_at).getTime() : NaN;
      if (refreshIat == null || !Number.isFinite(boundAtMs) || refreshIat < Math.floor(boundAtMs / 1000)) {
        return sendError(res, 401, '刷新令牌签发于当前微信绑定之前，请重新登录绑定', 'WECHAT_TOKEN_BEFORE_BINDING');
      }

      let client = null;
      let committed = false;
      try {
        client = await db.connect();
        await client.query('BEGIN');

        const blResult = await blacklistJti(
          client,
          decoded.jti,
          user.id,
          decoded.exp ? new Date(decoded.exp * 1000) : new Date(Date.now() + 7 * 24 * 3600 * 1000)
        );
        if (blResult && blResult.rowCount === 0) {
          await client.query('ROLLBACK');
          committed = true; // 已显式回滚，无需重复回滚
          return sendError(res, 401, '刷新令牌已注销');
        }

        const { accessToken, refreshToken: newRefreshToken } = issueTokenPair(user);
        await client.query('COMMIT');
        committed = true;

        return res.json(success({
          token: accessToken,
          accessToken,
          refreshToken: newRefreshToken,
          expiresIn: ACCESS_TOKEN_EXPIRES_SECONDS,
        }, '刷新成功'));
      } catch (err) {
        if (client && !committed) {
          try { await client.query('ROLLBACK'); } catch (_rollbackErr) { /* 忽略 */ }
        }
        throw err;
      } finally {
        if (client && typeof client.release === 'function') client.release();
      }
    } catch (err) {
      return sendThrownError(res, err, '刷新令牌失败');
    }
  });

  return router;
}

/**
 * 绑定账号解析（账号体系可能使用手机号作为 username，也可能 username 独立而手机号在 users.phone/employee.phone）：
 * 1) 优先精确匹配 users.username（保持原有 SQL 形态，兼容既有单元测试替身）；
 * 2) 否则仅当输入为 11 位手机号时，在 employee.phone / users.phone / users.employee_id 中解析唯一账号；
 * 3) 多个账号或重复员工手机号一律拒绝（409），不按姓名匹配、不凭手机号直接授权。
 */
const CN_MOBILE_RE = /^1[3-9]\d{9}$/;
async function resolveBindUserByIdentifier(db, rawIdentifier) {
  const identifier = String(rawIdentifier || '').trim();
  if (!identifier) return { ok: false, reason: 'not_found' };
  const byUsername = await db.query(`SELECT ${USER_AUTH_COLUMNS} FROM users WHERE username = $1`, [identifier]);
  if (byUsername.rows.length > 1) return { ok: false, reason: 'account_conflict' };
  if (byUsername.rows.length === 1) {
    const user = byUsername.rows[0];
    if (!CN_MOBILE_RE.test(identifier)) return { ok: true, user };
    const empIdRows = await db.query('SELECT employee_id FROM users WHERE id = $1', [user.id]);
    const userEmployeeId = empIdRows.rows[0] ? empIdRows.rows[0].employee_id : null;
    const phoneUsers = await db.query('SELECT id FROM users WHERE phone = $1', [identifier]);
    if (phoneUsers.rows.some((r) => Number(r.id) !== Number(user.id))) return { ok: false, reason: 'account_conflict' };
    const empPhone = await db.query('SELECT id FROM employee WHERE phone = $1 AND is_deleted = false', [identifier]);
    if (empPhone.rows.length > 1) return { ok: false, reason: 'employee_phone_conflict' };
    if (empPhone.rows.length === 1 && (userEmployeeId == null || Number(empPhone.rows[0].id) !== Number(userEmployeeId))) {
      return { ok: false, reason: 'account_conflict' };
    }
    return { ok: true, user };
  }
  if (!CN_MOBILE_RE.test(identifier)) return { ok: false, reason: 'not_found' };

  const emps = await db.query('SELECT id FROM employee WHERE phone = $1 AND is_deleted = false', [identifier]);
  if (emps.rows.length > 1) return { ok: false, reason: 'employee_phone_conflict' };
  const byPhone = await db.query(`SELECT ${USER_AUTH_COLUMNS}, employee_id FROM users WHERE phone = $1`, [identifier]);
  const byEmp = emps.rows.length === 1
    ? await db.query(`SELECT ${USER_AUTH_COLUMNS}, employee_id FROM users WHERE employee_id = $1`, [emps.rows[0].id])
    : { rows: [] };
  const candidates = new Map();
  for (const row of [...byPhone.rows, ...byEmp.rows]) candidates.set(Number(row.id), row);
  if (candidates.size > 1) return { ok: false, reason: 'account_conflict' };
  if (candidates.size === 0) return { ok: false, reason: 'not_found' };
  const user = Array.from(candidates.values())[0];
  if (emps.rows.length === 1 && user.employee_id != null && Number(user.employee_id) !== Number(emps.rows[0].id)) {
    return { ok: false, reason: 'account_conflict' };
  }
  return { ok: true, user };
}

module.exports = createWechatAuthRouter();
module.exports.createWechatAuthRouter = createWechatAuthRouter;
module.exports.resolveBindUserByIdentifier = resolveBindUserByIdentifier;
