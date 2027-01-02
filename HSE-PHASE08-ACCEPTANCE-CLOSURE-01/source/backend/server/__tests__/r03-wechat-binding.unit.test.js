/**
 * R03 WP2 单元测试：微信登录 / 绑定 / 解绑 / 刷新与移动端权限菜单。
 * 全程内存 fakeDb（jest.mock ../config/db 拦截真实 Pool），绝不连接 PostgreSQL 或真实微信 API。
 * 使用真实 authMiddleware（JWT + token_blacklist + users.is_active）与 mobileAuthGuard。
 */
'use strict';

const bcrypt = require('bcryptjs');

function createMemoryStore() {
  const passwordHash = bcrypt.hashSync('CorrectPass123!', 10);
  const wrongHash = bcrypt.hashSync('OtherHash999!', 10);
  let nextBindingId = 1;
  let nextAttemptId = 1;

  const users = [
    { id: 1, username: 'zhangsan', password_hash: passwordHash, real_name: '张三', role: 'grid_inspector', department: '巡查一队', employee_id: 101, is_active: true, last_login_at: null },
    { id: 2, username: 'lisi', password_hash: passwordHash, real_name: '李四', role: 'township_manager', department: '某镇', employee_id: 102, is_active: true, last_login_at: null },
    { id: 3, username: 'adminuser', password_hash: passwordHash, real_name: '王管理', role: 'admin', department: '综合部', employee_id: 103, is_active: true, last_login_at: null },
    { id: 4, username: 'disableduser', password_hash: passwordHash, real_name: '停用号', role: 'grid_inspector', department: '停用部', employee_id: 104, is_active: false, last_login_at: null },
  ];
  const employees = [
    { id: 101, name: '张三', is_deleted: false, employee_code: 'EMP0101' },
    { id: 102, name: '李四', is_deleted: false, employee_code: 'EMP0102' },
    { id: 103, name: '王管理', is_deleted: false, employee_code: 'EMP0103' },
    { id: 104, name: '停用号', is_deleted: false, employee_code: 'EMP0104' },
  ];
  const bindings = [];
  const loginAttempts = [];
  const tokenBlacklist = new Map();
  const auditLogs = [];

  function clone(row) {
    return row ? { ...row } : row;
  }

  function project(row, cols) {
    const out = {};
    cols.forEach((c) => { out[c] = row[c]; });
    return out;
  }

  function assertBindingUnique({ appid, openid, userId, excludeId = null }) {
    const dupOpenid = bindings.find((b) => b.appid === appid && b.openid === openid && b.id !== excludeId);
    if (dupOpenid) {
      const err = new Error('duplicate key value violates unique constraint "uq_wx_binding_app_openid"');
      err.code = '23505';
      err.constraint = 'uq_wx_binding_app_openid';
      throw err;
    }
    const dupActiveUser = bindings.find(
      (b) => b.appid === appid && Number(b.user_id) === Number(userId) && b.bind_status === 'active' && b.id !== excludeId
    );
    if (dupActiveUser) {
      const err = new Error('duplicate key value violates unique constraint "ux_wx_binding_app_user_active"');
      err.code = '23505';
      err.constraint = 'ux_wx_binding_app_user_active';
      throw err;
    }
  }

  async function query(rawSql, params = []) {
    const s = String(rawSql).replace(/\s+/g, ' ').trim();

    if (s === 'BEGIN' || s === 'COMMIT' || s === 'ROLLBACK') {
      return { rows: [], rowCount: 0 };
    }

    // ── token_blacklist ──
    if (s === 'SELECT 1 FROM token_blacklist WHERE token_jti = $1 LIMIT 1') {
      return { rows: tokenBlacklist.has(params[0]) ? [{ '?column?': 1 }] : [], rowCount: tokenBlacklist.has(params[0]) ? 1 : 0 };
    }
    if (s.indexOf('INSERT INTO token_blacklist') === 0) {
      const [jti, userId, expiresAt] = params;
      if (tokenBlacklist.has(jti)) return { rows: [], rowCount: 0 };
      tokenBlacklist.set(jti, { token_jti: jti, user_id: userId, expires_at: expiresAt });
      return { rows: [], rowCount: 1 };
    }

    // ── authMiddleware 用户状态查询 ──
    if (s === 'SELECT id, username, role, real_name, is_active FROM users WHERE id = $1') {
      const u = users.find((x) => Number(x.id) === Number(params[0]));
      const rows = u ? [project(u, ['id', 'username', 'role', 'real_name', 'is_active'])] : [];
      return { rows, rowCount: rows.length };
    }

    // ── authenticatedEmployeeResolver ──
    if (s === 'SELECT id, employee_id FROM public.users WHERE id = $1 AND is_active = true') {
      const u = users.find((x) => Number(x.id) === Number(params[0]) && x.is_active === true);
      const rows = u ? [project(u, ['id', 'employee_id'])] : [];
      return { rows, rowCount: rows.length };
    }
    if (s === 'SELECT id, name, is_deleted, employee_code FROM public.employee WHERE id = $1') {
      const e = employees.find((x) => Number(x.id) === Number(params[0]));
      const rows = e ? [project(e, ['id', 'name', 'is_deleted', 'employee_code'])] : [];
      return { rows, rowCount: rows.length };
    }

    // ── users 业务查询/更新 ──
    if (s === 'SELECT department FROM users WHERE id = $1') {
      const u = users.find((x) => Number(x.id) === Number(params[0]));
      return { rows: u ? [{ department: u.department }] : [], rowCount: u ? 1 : 0 };
    }
    if (s.indexOf('FROM users WHERE username = $1') > 0) {
      const rows = users.filter((u) => u.username === params[0]).map(clone);
      return { rows, rowCount: rows.length };
    }
    if (s.indexOf('FROM users WHERE id = $1 AND is_active = true') > 0) {
      const u = users.find((x) => Number(x.id) === Number(params[0]) && x.is_active === true);
      return { rows: u ? [clone(u)] : [], rowCount: u ? 1 : 0 };
    }
    if (s.indexOf('SELECT id, username, real_name, role, department, is_active FROM users WHERE id = $1') === 0) {
      const u = users.find((x) => Number(x.id) === Number(params[0]));
      const rows = u ? [project(u, ['id', 'username', 'real_name', 'role', 'department', 'is_active'])] : [];
      return { rows, rowCount: rows.length };
    }
    if (s === 'UPDATE users SET last_login_at = NOW() WHERE id = $1') {
      const u = users.find((x) => Number(x.id) === Number(params[0]));
      if (u) u.last_login_at = new Date();
      return { rows: [], rowCount: u ? 1 : 0 };
    }

    // ── wechat_user_bindings 查询 ──
    if (s.indexOf('FROM wechat_user_bindings b JOIN users u ON u.id = b.user_id') > 0) {
      const rows = bindings
        .filter((b) => b.appid === params[0] && b.openid === params[1] && b.bind_status === 'active')
        .map((b) => {
          const u = users.find((x) => Number(x.id) === Number(b.user_id));
          if (!u) return null;
          return {
            id: b.id,
            appid: b.appid,
            openid: b.openid,
            user_id: b.user_id,
            employee_id: b.employee_id,
            bind_status: b.bind_status,
            username: u.username,
            real_name: u.real_name,
            role: u.role,
            department: u.department,
            is_active: u.is_active,
          };
        })
        .filter(Boolean);
      return { rows, rowCount: rows.length };
    }

    if (s.indexOf('FROM public.wechat_user_bindings WHERE appid = $1 AND user_id = $2 ORDER BY updated_at DESC, id DESC LIMIT 1') > 0) {
      const matched = bindings
        .filter((b) => b.appid === params[0] && Number(b.user_id) === Number(params[1]))
        .sort((a, b) => (b.updated_at - a.updated_at) || (b.id - a.id))[0];
      const cols = s.indexOf('bound_at') >= 0
        ? ['id', 'bind_status', 'bound_at']
        : ['id', 'user_id', 'employee_id', 'bind_status'];
      return { rows: matched ? [project(matched, cols)] : [], rowCount: matched ? 1 : 0 };
    }

    if (s.indexOf("WHERE appid = $1 AND user_id = $2 AND bind_status = 'active'") > 0 && s.indexOf('LIMIT 1') > 0) {
      const matched = bindings
        .filter((b) => b.appid === params[0] && Number(b.user_id) === Number(params[1]) && b.bind_status === 'active')
        .sort((a, b) => (b.updated_at - a.updated_at) || (b.id - a.id))[0];
      return {
        rows: matched ? [project(matched, ['id', 'user_id', 'employee_id', 'bind_status', 'bound_at'])] : [],
        rowCount: matched ? 1 : 0,
      };
    }

    if (s.indexOf('WHERE appid = $1 AND (openid = $2 OR (user_id = $3 AND bind_status = \'active\')) FOR UPDATE') > 0) {
      const rows = bindings
        .filter((b) => b.appid === params[0] && (b.openid === params[1] || (Number(b.user_id) === Number(params[2]) && b.bind_status === 'active')))
        .map(clone);
      return { rows, rowCount: rows.length };
    }

    if (s.indexOf("WHERE appid = $1 AND user_id = $2 AND bind_status = 'active' FOR UPDATE") > 0) {
      const rows = bindings
        .filter((b) => b.appid === params[0] && Number(b.user_id) === Number(params[1]) && b.bind_status === 'active')
        .map(clone);
      return { rows, rowCount: rows.length };
    }

    // ── wechat_user_bindings 写入 ──
    if (s.indexOf('INSERT INTO wechat_user_bindings') === 0) {
      const [appid, openid, unionid, userId, employeeId] = params;
      assertBindingUnique({ appid, openid, userId });
      const now = new Date();
      const row = {
        id: nextBindingId++,
        appid,
        openid,
        unionid,
        user_id: userId,
        employee_id: employeeId,
        bind_status: 'active',
        bind_method: 'password',
        bound_at: now,
        unbound_at: null,
        unbound_by: null,
        unbind_reason: null,
        session_invalid_before: null,
        last_login_at: now,
        created_at: now,
        updated_at: now,
      };
      bindings.push(row);
      return { rows: [{ id: row.id }], rowCount: 1 };
    }

    if (s.indexOf("SET bind_status = 'active'") > 0 && s.indexOf('WHERE id = $1') > 0) {
      const row = bindings.find((b) => Number(b.id) === Number(params[0]));
      if (!row) return { rows: [], rowCount: 0 };
      const userId = params[1];
      const employeeId = params[2];
      assertBindingUnique({ appid: row.appid, openid: row.openid, userId, excludeId: row.id });
      Object.assign(row, {
        bind_status: 'active',
        user_id: userId,
        employee_id: employeeId,
        bind_method: 'password',
        bound_at: new Date(),
        unbound_at: null,
        unbound_by: null,
        unbind_reason: null,
        session_invalid_before: null,
        last_login_at: new Date(),
        updated_at: new Date(),
      });
      return { rows: [{ id: row.id }], rowCount: 1 };
    }

    if (s.indexOf("unbind_reason = 'USER_SELF_UNBIND'") > 0) {
      const matched = bindings.filter((b) => b.appid === params[0] && Number(b.user_id) === Number(params[1]) && b.bind_status === 'active');
      matched.forEach((row) => {
        Object.assign(row, {
          bind_status: 'unbound',
          unbound_at: new Date(),
          unbound_by: params[1],
          unbind_reason: 'USER_SELF_UNBIND',
          session_invalid_before: new Date(),
          updated_at: new Date(),
        });
      });
      return { rows: [], rowCount: matched.length };
    }

    if (s.indexOf('unbind_reason = $2') > 0 && s.indexOf('RETURNING id') > 0) {
      const [unboundBy, reason, appid, userId] = params;
      const matched = bindings.filter((b) => b.appid === appid && Number(b.user_id) === Number(userId) && b.bind_status === 'active');
      matched.forEach((row) => {
        Object.assign(row, {
          bind_status: 'unbound',
          unbound_at: new Date(),
          unbound_by: unboundBy,
          unbind_reason: reason,
          session_invalid_before: new Date(),
          updated_at: new Date(),
        });
      });
      return { rows: matched.map((r) => ({ id: r.id })), rowCount: matched.length };
    }

    if (s.indexOf('UPDATE wechat_user_bindings SET last_login_at = NOW(), updated_at = NOW() WHERE id = $1') === 0) {
      const row = bindings.find((b) => Number(b.id) === Number(params[0]));
      if (row) {
        row.last_login_at = new Date();
        row.updated_at = new Date();
      }
      return { rows: [], rowCount: row ? 1 : 0 };
    }

    // ── sys_operation_log / login_attempts ──
    if (s.indexOf('INSERT INTO sys_operation_log') === 0) {
      const [userId, username, action, moduleName, description, ip, userAgent, statusCode, detail] = params;
      auditLogs.push({
        user_id: userId,
        username,
        action,
        module: moduleName,
        description,
        ip_address: ip,
        user_agent: userAgent,
        status_code: statusCode,
        detail: detail ? JSON.parse(detail) : null,
        created_at: new Date(),
      });
      return { rows: [], rowCount: 1 };
    }

    if (s.indexOf('FROM login_attempts WHERE username = $1 AND success = false') > 0) {
      const nowMs = Date.now();
      const count = loginAttempts.filter(
        (a) => a.username === params[0] && a.success === false && (nowMs - a.attempt_time.getTime()) < 15 * 60 * 1000
      ).length;
      return { rows: [{ failed_count: String(count) }], rowCount: 1 };
    }

    if (s.indexOf('INSERT INTO login_attempts') === 0) {
      loginAttempts.push({
        id: nextAttemptId++,
        username: params[0],
        ip_address: params[1],
        success: params[2],
        attempt_time: new Date(),
      });
      return { rows: [], rowCount: 1 };
    }

    throw new Error('Unhandled SQL in fakeDb: ' + s);
  }

  async function connect() {
    return {
      query: (sql, params) => query(sql, params),
      release: () => {},
    };
  }

  return {
    query,
    connect,
    _store: { users, employees, bindings, loginAttempts, tokenBlacklist, auditLogs, wrongHash },
  };
}

const mockDb = createMemoryStore();

jest.mock('../config/db', () => ({
  pool: {
    query: (...args) => mockDb.query(...args),
    connect: (...args) => mockDb.connect(...args),
  },
  testConnection: jest.fn(async () => {}),
  isConnected: () => true,
}));

const express = require('express');
const jwt = require('jsonwebtoken');
const request = require('supertest');

const { authMiddleware, generateAccessToken, JWT_SECRET } = require('../middleware/auth');
const { mobileAuthGuard } = require('../middleware/mobileAuth');
const { ERRORS, MOBILE_PERMISSION_CODES, WECHAT_APPID, ContractError } = require('../constants/r03Contracts');
const { createWechatAuthRouter } = require('../routes/wechatAuth');
const { createMobileV1ProfileRouter } = require('../routes/mobileV1Profile');
const { resolveMobileCapabilities, hasMobilePermission } = require('../services/mobilePermissionService');
const { createDefaultWxCode2Session, signBindTicket, hashOpenid12 } = require('../services/wechatBindingService');

function resetStoreData() {
  const { bindings, loginAttempts, tokenBlacklist, auditLogs, users } = mockDb._store;
  bindings.length = 0;
  loginAttempts.length = 0;
  tokenBlacklist.clear();
  auditLogs.length = 0;
  users.forEach((u) => {
    u.is_active = u.username !== 'disableduser';
    u.last_login_at = null;
  });
}

function buildTestApp() {
  const app = express();
  app.use(express.json());

  const wxCode2Session = jest.fn(async (code) => {
    if (code === 'invalid-wx-code') {
      throw new ContractError(401, ERRORS.WECHAT_CODE_INVALID, '微信登录凭证无效或已过期');
    }
    if (code === 'upstream-down') {
      throw new Error('network socket hangup');
    }
    return { openid: 'openid-' + code, unionid: 'union-' + code };
  });

  // 与 app.js 一致：全局 /api 先过真实 authMiddleware
  app.use('/api', authMiddleware);
  app.use('/api/wechat-auth', createWechatAuthRouter({ db: mockDb, wxCode2Session, appid: WECHAT_APPID }));
  app.use(
    '/api/mobile/v1',
    mobileAuthGuard,
    createMobileV1ProfileRouter({ db: mockDb, appid: WECHAT_APPID })
  );
  app.get('/api/protected-probe', (req, res) => res.json({ ok: true, userId: req.user.id }));

  return { app, wxCode2Session };
}

async function getBindTicket(app, code) {
  const res = await request(app).post('/api/wechat-auth/login').send({ code });
  expect(res.status).toBe(200);
  expect(res.body.success).toBe(true);
  expect(res.body.data.bound).toBe(false);
  expect(res.body.data.bindTicket).toBeTruthy();
  expect(res.body.data.accessToken).toBeUndefined();
  expect(res.body.data.token).toBeUndefined();
  return res.body.data.bindTicket;
}

async function bindUser(app, code, username, password = 'CorrectPass123!') {
  const bindTicket = await getBindTicket(app, code);
  const res = await request(app)
    .post('/api/wechat-auth/bind')
    .send({ bindTicket, username, password });
  expect(res.status).toBe(200);
  expect(res.body.success).toBe(true);
  expect(res.body.data.bound).toBe(true);
  return res.body.data;
}

describe('R03 WP2 微信身份绑定与移动端权限（纯内存单元测试）', () => {
  beforeEach(() => {
    resetStoreData();
  });

  test('1. 未绑定 OpenID 登录只发 5 分钟 bindTicket，绝不发 access token，bindTicket 不能访问受保护接口', async () => {
    const { app } = buildTestApp();
    const bindTicket = await getBindTicket(app, 'wxFresh');

    const decoded = jwt.verify(bindTicket, JWT_SECRET);
    expect(decoded.type).toBe('wx_bind_ticket');
    expect(decoded.openid).toBe('openid-wxFresh');
    expect(decoded.exp - decoded.iat).toBe(300);
    expect(mockDb._store.bindings.length).toBe(0);

    // bindTicket 当 access token 用：一律 401
    const r1 = await request(app).get('/api/mobile/v1/me').set('Authorization', 'Bearer ' + bindTicket);
    expect(r1.status).toBe(401);
    const r2 = await request(app).get('/api/protected-probe').set('Authorization', 'Bearer ' + bindTicket);
    expect(r2.status).toBe(401);
    const r3 = await request(app)
      .post('/api/wechat-auth/unbind')
      .set('Authorization', 'Bearer ' + bindTicket)
      .send({ password: 'CorrectPass123!' });
    expect(r3.status).toBe(401);

    // 参数与上游异常分支
    expect((await request(app).post('/api/wechat-auth/login').send({ code: '' })).status).toBe(400);
    expect((await request(app).post('/api/wechat-auth/login').send({ code: 'a'.repeat(129) })).status).toBe(400);
    const invalid = await request(app).post('/api/wechat-auth/login').send({ code: 'invalid-wx-code' });
    expect(invalid.status).toBe(401);
    expect(invalid.body.errorCode).toBe(ERRORS.WECHAT_CODE_INVALID);
    const upstream = await request(app).post('/api/wechat-auth/login').send({ code: 'upstream-down' });
    expect(upstream.status).toBe(502);
    expect(upstream.body.errorCode).toBe(ERRORS.WECHAT_UPSTREAM_ERROR);
  });

  test('2. 密码绑定成功签发标准 JWT（与 PC 一致），/me 与 /menus 返回正确权限与身份', async () => {
    const { app } = buildTestApp();
    const data = await bindUser(app, 'wxA', 'zhangsan');

    expect(data.token).toBe(data.accessToken);
    expect(typeof data.refreshToken).toBe('string');
    expect(data.expiresIn).toBe(7200);
    expect(data.employeeCode).toBe('EMP0101');
    expect(data.user).toMatchObject({ id: 1, username: 'zhangsan', realName: '张三', role: 'grid_inspector', department: '巡查一队' });

    // 标准 JWT payload 校验：不携带 employee_id / openid 等自定义字段
    const payload = jwt.verify(data.accessToken, JWT_SECRET);
    expect(payload.type).toBe('access');
    expect(payload).toMatchObject({ id: 1, username: 'zhangsan', role: 'grid_inspector', realName: '张三' });
    expect(payload).not.toHaveProperty('employee_id');
    expect(payload).not.toHaveProperty('openid');
    expect(payload.jti).toBeTruthy();

    // 绑定行与审计
    const bRow = mockDb._store.bindings[0];
    expect(bRow).toMatchObject({ appid: WECHAT_APPID, openid: 'openid-wxA', user_id: 1, employee_id: 101, bind_status: 'active', bind_method: 'password' });
    const bindAudit = mockDb._store.auditLogs.find((l) => l.action === 'wechat_bind');
    expect(bindAudit).toBeTruthy();
    expect(bindAudit.detail).toMatchObject({ oldStatus: null, newUserId: 1, newEmployeeId: 101, reason: 'password_bind' });
    expect(bindAudit.detail.openidHash12).toBe(hashOpenid12('openid-wxA'));
    expect(JSON.stringify(mockDb._store.auditLogs)).not.toContain('CorrectPass123!');
    expect(JSON.stringify(mockDb._store.auditLogs)).not.toContain(data.accessToken);

    // 携带标准 access token 访问 /me 与 /menus
    const me = await request(app).get('/api/mobile/v1/me').set('Authorization', 'Bearer ' + data.accessToken);
    expect(me.status).toBe(200);
    expect(me.body.code).toBe(0);
    expect(me.body.success).toBe(true);
    expect(me.body.data.user).toEqual({ id: 1, username: 'zhangsan', realName: '张三', role: 'grid_inspector' });
    expect(me.body.data.employee).toMatchObject({ employeeId: 101, employeeCode: 'EMP0101', employeeName: '张三', department: '巡查一队' });
    expect(me.body.data.appid).toBe(WECHAT_APPID);
    expect(me.body.data.binding.bound).toBe(true);
    expect(me.body.data.permissions).toContain('hse:mobile:patrol:submit');
    expect(me.body.data.personas).toEqual(expect.arrayContaining(['EMPLOYEE', 'GRID_LEADER']));
    expect(Array.isArray(me.body.data.menus)).toBe(true);

    const menus = await request(app).get('/api/mobile/v1/menus').set('Authorization', 'Bearer ' + data.accessToken);
    expect(menus.status).toBe(200);
    expect(menus.body.data.menus.length).toBeGreaterThan(0);
    expect(Array.isArray(menus.body.data.permissions)).toBe(true);

    // 已绑定后再次 /login 直接发标准 token
    const relogin = await request(app).post('/api/wechat-auth/login').send({ code: 'wxA' });
    expect(relogin.status).toBe(200);
    expect(relogin.body.data.bound).toBe(true);
    expect(jwt.verify(relogin.body.data.accessToken, JWT_SECRET).id).toBe(1);
    expect(mockDb._store.auditLogs.some((l) => l.action === 'wechat_login')).toBe(true);
  });

  test('3. 同一 user 绑定第二个微信 → 409 WECHAT_USER_ALREADY_BOUND', async () => {
    const { app } = buildTestApp();
    await bindUser(app, 'wxA', 'zhangsan');

    const ticketB = await getBindTicket(app, 'wxB');
    const res = await request(app)
      .post('/api/wechat-auth/bind')
      .send({ bindTicket: ticketB, username: 'zhangsan', password: 'CorrectPass123!' });
    expect(res.status).toBe(409);
    expect(res.body.success).toBe(false);
    expect(res.body.errorCode).toBe(ERRORS.WECHAT_USER_ALREADY_BOUND);

    // 原绑定不受影响
    const active = mockDb._store.bindings.filter((b) => b.bind_status === 'active');
    expect(active.length).toBe(1);
    expect(active[0].openid).toBe('openid-wxA');
  });

  test('4. 同一 OpenID 绑定第二个 user → 409 WECHAT_OPENID_ALREADY_BOUND', async () => {
    const { app } = buildTestApp();
    await bindUser(app, 'wxA', 'zhangsan');

    // 模拟 TOCTOU：另一用户持已签发但未过期的 bindTicket 绑定已被抢占的 OpenID
    const stolenTicket = signBindTicket({ appid: WECHAT_APPID, openid: 'openid-wxA', unionid: 'union-wxA' });
    const res = await request(app)
      .post('/api/wechat-auth/bind')
      .send({ bindTicket: stolenTicket, username: 'lisi', password: 'CorrectPass123!' });
    expect(res.status).toBe(409);
    expect(res.body.errorCode).toBe(ERRORS.WECHAT_OPENID_ALREADY_BOUND);

    // 绑定归属未变
    const row = mockDb._store.bindings.find((b) => b.openid === 'openid-wxA');
    expect(Number(row.user_id)).toBe(1);
  });

  test('5. 密码连续错误 5 次锁定（423 ACCOUNT_LOCKED），错误提示不泄露账号是否存在；解绑后重绑可激活旧行', async () => {
    const { app } = buildTestApp();
    const bindTicket = await getBindTicket(app, 'wxLock');

    // 不存在的账号与密码错误返回完全一致的 401 文案
    const ghost = await request(app)
      .post('/api/wechat-auth/bind')
      .send({ bindTicket, username: 'no_such_user', password: 'CorrectPass123!' });
    expect(ghost.status).toBe(401);
    expect(ghost.body.message).toBe('账号或密码错误');

    // ghost 已记 1 次失败，再错 4 次达到 5 次阈值
    for (let i = 0; i < 4; i++) {
      const r = await request(app)
        .post('/api/wechat-auth/bind')
        .send({ bindTicket, username: 'no_such_user', password: 'WrongPass!' });
      expect(r.status).toBe(401);
      expect(r.body.message).toBe('账号或密码错误');
    }
    const locked = await request(app)
      .post('/api/wechat-auth/bind')
      .send({ bindTicket, username: 'no_such_user', password: 'CorrectPass123!' });
    expect(locked.status).toBe(423);
    expect(locked.body.errorCode).toBe(ERRORS.ACCOUNT_LOCKED);

    // zhangsan 独立连续 5 次密码错误后，第 6 次正确密码也锁定 423
    const tZ = await getBindTicket(app, 'wxLockZ');
    for (let i = 0; i < 5; i++) {
      const r = await request(app)
        .post('/api/wechat-auth/bind')
        .send({ bindTicket: tZ, username: 'zhangsan', password: 'BadPass!' });
      expect(r.status).toBe(401);
    }
    const lockedZ = await request(app)
      .post('/api/wechat-auth/bind')
      .send({ bindTicket: tZ, username: 'zhangsan', password: 'CorrectPass123!' });
    expect(lockedZ.status).toBe(423);
    expect(lockedZ.body.errorCode).toBe(ERRORS.ACCOUNT_LOCKED);

    // 解绑后重新绑定（reactivate 已有 unbound 行，审计 action=wechat_rebind）
    const data = await bindUser(app, 'wxRe', 'lisi');
    const unbind = await request(app)
      .post('/api/wechat-auth/unbind')
      .set('Authorization', 'Bearer ' + data.accessToken)
      .send({ password: 'CorrectPass123!' });
    expect(unbind.status).toBe(200);
    expect(mockDb._store.bindings.length).toBe(1);
    expect(mockDb._store.bindings[0].bind_status).toBe('unbound');

    const rebound = await bindUser(app, 'wxRe', 'lisi');
    expect(rebound.bound).toBe(true);
    expect(mockDb._store.bindings.length).toBe(1); // 复用原行，不新增重复 (appid, openid) 行
    expect(mockDb._store.bindings[0].bind_status).toBe('active');
    expect(mockDb._store.auditLogs.some((l) => l.action === 'wechat_rebind' && l.detail.oldStatus === 'unbound')).toBe(true);
  });

  test('6. 解绑后旧 access token 访问 /api/mobile/v1/me 返回 401，refresh 也返回 401（双 jti 拉黑 + 绑定撤销）', async () => {
    const { app } = buildTestApp();
    const data = await bindUser(app, 'wxA', 'zhangsan');

    // 错误密码不能解绑
    const wrongPwd = await request(app)
      .post('/api/wechat-auth/unbind')
      .set('Authorization', 'Bearer ' + data.accessToken)
      .send({ password: 'WrongPass!' });
    expect(wrongPwd.status).toBe(401);

    const unbind = await request(app)
      .post('/api/wechat-auth/unbind')
      .set('Authorization', 'Bearer ' + data.accessToken)
      .send({ password: 'CorrectPass123!', refreshToken: data.refreshToken });
    expect(unbind.status).toBe(200);
    expect(unbind.body.data.unbound).toBe(true);

    // 旧 access token 已入 token_blacklist → 401
    expect(mockDb._store.tokenBlacklist.size).toBe(2);
    const meOld = await request(app).get('/api/mobile/v1/me').set('Authorization', 'Bearer ' + data.accessToken);
    expect(meOld.status).toBe(401);

    // 即便是一张未拉黑的新 access token，mobileAuthGuard 也因绑定非 active 拒绝（401）
    const freshUnlistedAccess = generateAccessToken({ id: 1, username: 'zhangsan', role: 'grid_inspector', realName: '张三' });
    const meFresh = await request(app).get('/api/mobile/v1/me').set('Authorization', 'Bearer ' + freshUnlistedAccess);
    expect(meFresh.status).toBe(401);

    // 已拉黑的旧 refresh → 401
    const refOld = await request(app).post('/api/wechat-auth/refresh').send({ refreshToken: data.refreshToken });
    expect(refOld.status).toBe(401);

    // 即便是一张未拉黑的 refresh（绕过 body.refreshToken 拉黑），无 active 绑定同样 401 WECHAT_BINDING_REVOKED
    const freshRefresh = jwt.sign(
      { id: 1, username: 'zhangsan', role: 'grid_inspector', realName: '张三', type: 'refresh' },
      process.env.JWT_REFRESH_SECRET,
      { expiresIn: '1h', jwtid: 'fresh-unblacklisted-jti' }
    );
    const refRevoked = await request(app).post('/api/wechat-auth/refresh').send({ refreshToken: freshRefresh });
    expect(refRevoked.status).toBe(401);
    expect(refRevoked.body.errorCode).toBe(ERRORS.WECHAT_BINDING_REVOKED);

    // 审计存在 wechat_unbind
    expect(mockDb._store.auditLogs.some((l) => l.action === 'wechat_unbind')).toBe(true);
  });

  test('7. users.is_active=false 时：绑定登录 403、已登录访问 /me 403、refresh 403', async () => {
    const { app } = buildTestApp();
    // 停用账号绑定直接 403
    const bindDisabled = await request(app)
      .post('/api/wechat-auth/bind')
      .send({ bindTicket: await getBindTicket(app, 'wxDis'), username: 'disableduser', password: 'CorrectPass123!' });
    expect(bindDisabled.status).toBe(403);

    // 先正常绑定，再停用 users.is_active=false
    const data = await bindUser(app, 'wxA', 'zhangsan');
    const u1 = mockDb._store.users.find((u) => u.id === 1);
    u1.is_active = false;

    // 已绑定后 /login → 403
    expect((await request(app).post('/api/wechat-auth/login').send({ code: 'wxA' })).status).toBe(403);
    // 持有未过期 access token 访问受保护接口 → 403（authMiddleware 拦截停用用户）
    const me = await request(app).get('/api/mobile/v1/me').set('Authorization', 'Bearer ' + data.accessToken);
    expect(me.status).toBe(403);
    // /refresh → 403
    const ref = await request(app).post('/api/wechat-auth/refresh').send({ refreshToken: data.refreshToken });
    expect(ref.status).toBe(403);
  });

  test('8. refresh 旋转成功签发新 token，旧 refresh 重放返回 401', async () => {
    const { app } = buildTestApp();
    const data = await bindUser(app, 'wxA', 'zhangsan');

    const refreshed = await request(app).post('/api/wechat-auth/refresh').send({ refreshToken: data.refreshToken });
    expect(refreshed.status).toBe(200);
    expect(refreshed.body.success).toBe(true);
    const d2 = refreshed.body.data;
    expect(d2.accessToken).toBeTruthy();
    expect(d2.token).toBe(d2.accessToken);
    expect(d2.refreshToken).toBeTruthy();
    expect(d2.refreshToken).not.toBe(data.refreshToken);
    expect(d2.expiresIn).toBe(7200);

    // 新 access token 可正常访问 /me
    const me = await request(app).get('/api/mobile/v1/me').set('Authorization', 'Bearer ' + d2.accessToken);
    expect(me.status).toBe(200);

    // 重放旧 refresh → 401
    const replay = await request(app).post('/api/wechat-auth/refresh').send({ refreshToken: data.refreshToken });
    expect(replay.status).toBe(401);

    // Authorization: Bearer <refreshToken> 方式同样支持
    const viaHeader = await request(app).post('/api/wechat-auth/refresh').set('Authorization', 'Bearer ' + d2.refreshToken).send({});
    expect(viaHeader.status).toBe(200);

    // access token 不能当 refresh token 用
    expect((await request(app).post('/api/wechat-auth/refresh').send({ refreshToken: d2.accessToken })).status).toBe(401);
  });

  test('9. /admin/unbind 权限守卫与管理员解绑语义（不改 users.is_active，写审计，旧 token 访问 /me 401）', async () => {
    const { app } = buildTestApp();
    const userData = await bindUser(app, 'wxA', 'zhangsan');
    const adminData = await bindUser(app, 'wxAdmin', 'adminuser');

    // 普通用户调管理员解绑 → 403；匿名 → 401
    expect((await request(app).post('/api/wechat-auth/admin/unbind').send({ userId: 1 })).status).toBe(401);
    const forbidden = await request(app)
      .post('/api/wechat-auth/admin/unbind')
      .set('Authorization', 'Bearer ' + userData.accessToken)
      .send({ userId: 1 });
    expect(forbidden.status).toBe(403);

    // admin 解绑 userId=1
    const ok = await request(app)
      .post('/api/wechat-auth/admin/unbind')
      .set('Authorization', 'Bearer ' + adminData.accessToken)
      .send({ userId: 1, reason: '管理员核查解绑' });
    expect(ok.status).toBe(200);
    expect(ok.body.data.unboundCount).toBe(1);

    const u1 = mockDb._store.users.find((u) => u.id === 1);
    expect(u1.is_active).toBe(true); // 不修改 users.is_active

    const audit = mockDb._store.auditLogs.find((l) => l.action === 'wechat_admin_unbind');
    expect(audit).toBeTruthy();
    expect(audit.user_id).toBe(3);
    expect(audit.detail).toMatchObject({ targetUserId: 1, reason: '管理员核查解绑' });

    const me = await request(app).get('/api/mobile/v1/me').set('Authorization', 'Bearer ' + userData.accessToken);
    expect(me.status).toBe(401);
  });

  test('10. mobilePermissionService 角色映射与权限交集正确', () => {
    const sys = resolveMobileCapabilities({ role: 'system_admin' });
    expect(sys.permissions).toHaveLength(MOBILE_PERMISSION_CODES.length);
    expect(sys.personas).toEqual(['EMPLOYEE', 'HSE_AUDITOR', 'PROJECT_MANAGER']);

    const inspector = resolveMobileCapabilities({ user: { role: 'grid_inspector' } });
    expect(inspector.permissions).toContain('hse:mobile:patrol:submit');
    expect(inspector.permissions).not.toContain('hse:mobile:activity:review');
    expect(inspector.menus.every((m) => m.key && m.title && m.path)).toBe(true);
    // grid_inspector 拥有 hse:mobile:activity:view，因此可见培训查看菜单，但无 review 权限
    expect(inspector.menus.some((m) => m.key === 'patrol')).toBe(true);
    expect(inspector.menus.some((m) => m.key === 'training')).toBe(true);

    expect(resolveMobileCapabilities({ role: 'viewer' }).menus).toEqual([]);
    expect(resolveMobileCapabilities({ role: 'viewer' }).personas).toEqual(['EMPLOYEE']);
    expect(resolveMobileCapabilities({ role: 'township_manager' }).personas).toEqual(['EMPLOYEE', 'GRID_LEADER', 'TOWNSHIP_MANAGER']);

    expect(hasMobilePermission('grid_inspector', 'hse:mobile:patrol:submit')).toBe(true);
    expect(hasMobilePermission('grid_inspector', 'hse:mobile:activity:review')).toBe(false);
    expect(hasMobilePermission('system_admin', 'hse:mobile:hazard:review')).toBe(true);
  });

  test('11. 默认 wxCode2Session：缺密钥 503、errcode 401、网络异常 502，且丢弃 session_key', async () => {
    const oldFetch = global.fetch;
    const prevSecret = process.env.WX_MINIPROGRAM_SECRET;
    const prevAppSecret = process.env.WX_MINIPROGRAM_APPSECRET;
    try {
      delete process.env.WX_MINIPROGRAM_SECRET;
      delete process.env.WX_MINIPROGRAM_APPSECRET;
      const fnMissing = createDefaultWxCode2Session('wx-test-appid');
      await expect(fnMissing('c1')).rejects.toMatchObject({ httpStatus: 503, errorCode: ERRORS.WECHAT_CONFIG_MISSING });

      process.env.WX_MINIPROGRAM_SECRET = 'test-only-dummy-secret';
      global.fetch = jest.fn(async () => ({
        ok: true,
        json: async () => ({ openid: 'o-test-1', session_key: 'very-sensitive-session-key', unionid: 'u-test-1' }),
      }));
      const fnOk = createDefaultWxCode2Session('wx-test-appid');
      const out = await fnOk('c1');
      expect(out).toEqual({ openid: 'o-test-1', unionid: 'u-test-1' });
      expect(out).not.toHaveProperty('session_key');
      expect(global.fetch.mock.calls[0][0]).toContain('appid=wx-test-appid');
      expect(global.fetch.mock.calls[0][0]).toContain('js_code=c1');

      global.fetch = jest.fn(async () => ({
        ok: true,
        json: async () => ({ errcode: 40029, errmsg: 'invalid code' }),
      }));
      await expect(fnOk('c2')).rejects.toMatchObject({ httpStatus: 401, errorCode: ERRORS.WECHAT_CODE_INVALID });

      global.fetch = jest.fn(async () => { throw new Error('ECONNRESET'); });
      await expect(fnOk('c3')).rejects.toMatchObject({ httpStatus: 502, errorCode: ERRORS.WECHAT_UPSTREAM_ERROR });

      global.fetch = jest.fn(async () => ({ ok: false, status: 502, json: async () => ({}) }));
      await expect(fnOk('c4')).rejects.toMatchObject({ httpStatus: 502, errorCode: ERRORS.WECHAT_UPSTREAM_ERROR });
    } finally {
      global.fetch = oldFetch;
      if (prevSecret === undefined) delete process.env.WX_MINIPROGRAM_SECRET;
      else process.env.WX_MINIPROGRAM_SECRET = prevSecret;
      if (prevAppSecret === undefined) delete process.env.WX_MINIPROGRAM_APPSECRET;
      else process.env.WX_MINIPROGRAM_APPSECRET = prevAppSecret;
    }
  });
});
