/**
 * HSE-R03-CLOSURE-01 WP-B 单元测试：微信绑定身份与移动端认证闭环。
 * 全程纯内存 fake DB（jest.mock ../config/db 拦截真实 Pool，绝不连接 PostgreSQL 或真实微信/COS API），
 * 挂载真实 authMiddleware（JWT 验签 + jti 黑名单 + users.is_active）与 mobileAuthGuard。
 *
 * 时钟策略：仅 spy Date.now 加可控偏移 clockOffsetMs，fake DB 的 NOW()/new Date(Date.now()) 同步偏移，
 * 使 jwt.sign/jwt.verify 与 DB 时间戳严格一致，可无 sleep 确定性地跨秒验证 bound_at 失效边界。
 */
'use strict';

process.env.JWT_SECRET = 'r03-closure-wpb-unit-access-secret-0123456789abcdef';
process.env.JWT_REFRESH_SECRET = 'r03-closure-wpb-unit-refresh-secret-0123456789abcdef';
process.env.ATTACHMENT_STORAGE_DRIVER = 'mock';

const bcrypt = require('bcryptjs');

function cloneValue(v) {
  if (v instanceof Date) return new Date(v.getTime());
  if (Array.isArray(v)) return v.map(cloneValue);
  if (v && typeof v === 'object') {
    const out = {};
    for (const k of Object.keys(v)) out[k] = cloneValue(v[k]);
    return out;
  }
  return v;
}

function createMemoryStore() {
  const passwordHash = bcrypt.hashSync('CorrectPass123!', 10);
  let nextBindingId = 1;
  let nextAttemptId = 1;
  let nextLogId = 1;
  const queryLog = [];
  const txStack = [];

  const store = {
    users: [
      { id: 1, username: 'zhangsan', password_hash: passwordHash, real_name: '张三', role: 'grid_inspector', department: '巡查一队', employee_id: 101, is_active: true, last_login_at: null },
      { id: 2, username: 'lisi', password_hash: passwordHash, real_name: '李四', role: 'township_manager', department: '某镇', employee_id: 102, is_active: true, last_login_at: null },
      { id: 3, username: 'adminuser', password_hash: passwordHash, real_name: '王管理', role: 'admin', department: '综合部', employee_id: 103, is_active: true, last_login_at: null },
      { id: 4, username: 'sysadmin', password_hash: passwordHash, real_name: '系管员', role: 'system_admin', department: '信息部', employee_id: 104, is_active: true, last_login_at: null },
    ],
    employees: [
      { id: 101, name: '张三', is_deleted: false, employee_code: 'EMP0101' },
      { id: 102, name: '李四', is_deleted: false, employee_code: 'EMP0102' },
      { id: 103, name: '王管理', is_deleted: false, employee_code: 'EMP0103' },
      { id: 104, name: '系管员', is_deleted: false, employee_code: 'EMP0104' },
    ],
    bindings: [],
    loginAttempts: [],
    tokenBlacklist: new Map(),
    auditLogs: [],
    queryLog,
  };

  function nowDate() {
    return new Date(Date.now());
  }

  function project(row, cols) {
    const out = {};
    cols.forEach((c) => { out[c] = row[c]; });
    return out;
  }

  function assertBindingUnique({ appid, openid, userId, excludeId = null }) {
    const dupOpenid = store.bindings.find((b) => b.appid === appid && b.openid === openid && b.id !== excludeId);
    if (dupOpenid) {
      const err = new Error('duplicate key value violates unique constraint "uq_wx_binding_app_openid"');
      err.code = '23505';
      err.constraint = 'uq_wx_binding_app_openid';
      throw err;
    }
    const dupActiveUser = store.bindings.find(
      (b) => b.appid === appid && Number(b.user_id) === Number(userId) && b.bind_status === 'active' && b.id !== excludeId
    );
    if (dupActiveUser) {
      const err = new Error('duplicate key value violates unique constraint "ux_wx_binding_app_user_active"');
      err.code = '23505';
      err.constraint = 'ux_wx_binding_app_user_active';
      throw err;
    }
  }

  function takeSnapshot() {
    return {
      users: cloneValue(store.users),
      employees: cloneValue(store.employees),
      bindings: cloneValue(store.bindings),
      loginAttempts: cloneValue(store.loginAttempts),
      tokenBlacklist: Array.from(store.tokenBlacklist.entries()).map(([k, v]) => [k, cloneValue(v)]),
      auditLogs: cloneValue(store.auditLogs),
    };
  }

  function restoreSnapshot(snap) {
    store.users.splice(0, store.users.length, ...cloneValue(snap.users));
    store.employees.splice(0, store.employees.length, ...cloneValue(snap.employees));
    store.bindings.splice(0, store.bindings.length, ...cloneValue(snap.bindings));
    store.loginAttempts.splice(0, store.loginAttempts.length, ...cloneValue(snap.loginAttempts));
    store.tokenBlacklist.clear();
    snap.tokenBlacklist.forEach(([k, v]) => store.tokenBlacklist.set(k, cloneValue(v)));
    store.auditLogs.splice(0, store.auditLogs.length, ...cloneValue(snap.auditLogs));
  }

  async function query(rawSql, params = []) {
    const s = String(rawSql).replace(/\s+/g, ' ').trim();
    queryLog.push({ sql: s, params });

    if (s === 'BEGIN') {
      txStack.push(takeSnapshot());
      return { rows: [], rowCount: 0 };
    }
    if (s === 'COMMIT') {
      txStack.pop();
      return { rows: [], rowCount: 0 };
    }
    if (s === 'ROLLBACK') {
      const snap = txStack.pop();
      if (snap) restoreSnapshot(snap);
      return { rows: [], rowCount: 0 };
    }

    // ── token_blacklist ──
    if (s === 'SELECT 1 FROM token_blacklist WHERE token_jti = $1 LIMIT 1') {
      const hit = store.tokenBlacklist.has(params[0]);
      return { rows: hit ? [{ '?column?': 1 }] : [], rowCount: hit ? 1 : 0 };
    }
    if (s.indexOf('INSERT INTO token_blacklist') === 0) {
      const [jti, userId, expiresAt] = params;
      if (store.tokenBlacklist.has(jti)) return { rows: [], rowCount: 0 };
      store.tokenBlacklist.set(jti, { token_jti: jti, user_id: userId, expires_at: expiresAt });
      return { rows: [], rowCount: 1 };
    }

    // ── authMiddleware 用户状态查询（须先于其他 users 匹配） ──
    if (s === 'SELECT id, username, role, real_name, is_active FROM users WHERE id = $1') {
      const u = store.users.find((x) => Number(x.id) === Number(params[0]));
      const rows = u ? [project(u, ['id', 'username', 'role', 'real_name', 'is_active'])] : [];
      return { rows, rowCount: rows.length };
    }

    // ── authenticatedEmployeeResolver ──
    if (s === 'SELECT id, employee_id FROM public.users WHERE id = $1 AND is_active = true') {
      const u = store.users.find((x) => Number(x.id) === Number(params[0]) && x.is_active === true);
      const rows = u ? [project(u, ['id', 'employee_id'])] : [];
      return { rows, rowCount: rows.length };
    }
    if (s === 'SELECT id, name, is_deleted, employee_code FROM public.employee WHERE id = $1') {
      const e = store.employees.find((x) => Number(x.id) === Number(params[0]));
      const rows = e ? [project(e, ['id', 'name', 'is_deleted', 'employee_code'])] : [];
      return { rows, rowCount: rows.length };
    }

    // ── users 其他业务查询/更新 ──
    if (s === 'SELECT username FROM public.users WHERE id = $1') {
      const u = store.users.find((x) => Number(x.id) === Number(params[0]));
      return { rows: u ? [{ username: u.username }] : [], rowCount: u ? 1 : 0 };
    }
    if (s === 'SELECT department FROM users WHERE id = $1') {
      const u = store.users.find((x) => Number(x.id) === Number(params[0]));
      return { rows: u ? [{ department: u.department }] : [], rowCount: u ? 1 : 0 };
    }
    if (s === 'SELECT id, username, password_hash, real_name, role, department, is_active FROM users WHERE username = $1') {
      const rows = store.users.filter((u) => u.username === params[0]).map(cloneValue);
      return { rows, rowCount: rows.length };
    }
    if (s === 'SELECT id, username, password_hash, real_name, role, department, is_active FROM users WHERE id = $1 AND is_active = true') {
      const u = store.users.find((x) => Number(x.id) === Number(params[0]) && x.is_active === true);
      return { rows: u ? [cloneValue(u)] : [], rowCount: u ? 1 : 0 };
    }
    if (s === 'SELECT id, username, real_name, role, department, is_active FROM users WHERE id = $1') {
      const u = store.users.find((x) => Number(x.id) === Number(params[0]));
      const rows = u ? [project(u, ['id', 'username', 'real_name', 'role', 'department', 'is_active'])] : [];
      return { rows, rowCount: rows.length };
    }
    if (s === 'UPDATE users SET last_login_at = NOW() WHERE id = $1') {
      const u = store.users.find((x) => Number(x.id) === Number(params[0]));
      if (u) u.last_login_at = nowDate();
      return { rows: [], rowCount: u ? 1 : 0 };
    }

    // ── wechat_user_bindings 查询 ──
    if (s.indexOf('FROM wechat_user_bindings b JOIN users u ON u.id = b.user_id') > 0) {
      const rows = store.bindings
        .filter((b) => b.appid === params[0] && b.openid === params[1] && b.bind_status === 'active')
        .map((b) => {
          const u = store.users.find((x) => Number(x.id) === Number(b.user_id));
          if (!u) return null;
          return {
            id: b.id,
            appid: b.appid,
            openid: b.openid,
            user_id: b.user_id,
            employee_id: b.employee_id,
            bind_status: b.bind_status,
            bound_at: b.bound_at,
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
      const matched = store.bindings
        .filter((b) => b.appid === params[0] && Number(b.user_id) === Number(params[1]))
        .sort((a, b) => (b.updated_at - a.updated_at) || (b.id - a.id))[0];
      return { rows: matched ? [cloneValue(matched)] : [], rowCount: matched ? 1 : 0 };
    }

    if (s.indexOf("WHERE appid = $1 AND user_id = $2 AND bind_status = 'active'") > 0 && s.indexOf('LIMIT 1') > 0) {
      const matched = store.bindings
        .filter((b) => b.appid === params[0] && Number(b.user_id) === Number(params[1]) && b.bind_status === 'active')
        .sort((a, b) => (b.updated_at - a.updated_at) || (b.id - a.id))[0];
      return {
        rows: matched ? [project(matched, ['id', 'user_id', 'employee_id', 'bind_status', 'bound_at'])] : [],
        rowCount: matched ? 1 : 0,
      };
    }

    if (s.indexOf('FOR UPDATE') > 0 && s.indexOf('(openid = $2 OR (user_id = $3') > 0) {
      const rows = store.bindings
        .filter((b) => b.appid === params[0] && (b.openid === params[1] || (Number(b.user_id) === Number(params[2]) && b.bind_status === 'active')))
        .map(cloneValue);
      return { rows, rowCount: rows.length };
    }

    if (s.indexOf("WHERE appid = $1 AND user_id = $2 AND bind_status = 'active' FOR UPDATE") > 0) {
      const rows = store.bindings
        .filter((b) => b.appid === params[0] && Number(b.user_id) === Number(params[1]) && b.bind_status === 'active')
        .map(cloneValue);
      return { rows, rowCount: rows.length };
    }

    // ── wechat_user_bindings 写入 ──
    if (s.indexOf('INSERT INTO wechat_user_bindings') === 0) {
      const [appid, openid, unionid, userId, employeeId] = params;
      assertBindingUnique({ appid, openid, userId });
      const now = nowDate();
      const row = {
        id: nextBindingId++,
        appid,
        openid,
        unionid,
        user_id: userId,
        employee_id: employeeId,
        bind_status: 'active',
        bind_method: 'password',
        bound_at: new Date(now.getTime()),
        unbound_at: null,
        unbound_by: null,
        unbind_reason: null,
        session_invalid_before: null,
        last_login_at: new Date(now.getTime()),
        created_at: new Date(now.getTime()),
        updated_at: new Date(now.getTime()),
      };
      store.bindings.push(row);
      return { rows: [{ id: row.id }], rowCount: 1 };
    }

    if (s.indexOf("SET bind_status = 'active'") > 0 && s.indexOf('WHERE id = $1') > 0) {
      const row = store.bindings.find((b) => Number(b.id) === Number(params[0]));
      if (!row) return { rows: [], rowCount: 0 };
      const userId = params[1];
      const employeeId = params[2];
      assertBindingUnique({ appid: row.appid, openid: row.openid, userId, excludeId: row.id });
      const now = nowDate();
      Object.assign(row, {
        bind_status: 'active',
        user_id: userId,
        employee_id: employeeId,
        bind_method: 'password',
        bound_at: new Date(now.getTime()),
        unbound_at: null,
        unbound_by: null,
        unbind_reason: null,
        session_invalid_before: null,
        last_login_at: new Date(now.getTime()),
        updated_at: new Date(now.getTime()),
      });
      return { rows: [{ id: row.id }], rowCount: 1 };
    }

    if (s.indexOf("unbind_reason = 'USER_SELF_UNBIND'") > 0) {
      const now = nowDate();
      const matched = store.bindings.filter((b) => b.appid === params[0] && Number(b.user_id) === Number(params[1]) && b.bind_status === 'active');
      matched.forEach((row) => {
        Object.assign(row, {
          bind_status: 'unbound',
          unbound_at: new Date(now.getTime()),
          unbound_by: params[1],
          unbind_reason: 'USER_SELF_UNBIND',
          session_invalid_before: new Date(now.getTime()),
          updated_at: new Date(now.getTime()),
        });
      });
      return { rows: [], rowCount: matched.length };
    }

    if (s.indexOf('unbind_reason = $2') > 0 && s.indexOf('RETURNING id') > 0) {
      const [unboundBy, reason, appid, userId] = params;
      const now = nowDate();
      const matched = store.bindings.filter((b) => b.appid === appid && Number(b.user_id) === Number(userId) && b.bind_status === 'active');
      matched.forEach((row) => {
        Object.assign(row, {
          bind_status: 'unbound',
          unbound_at: new Date(now.getTime()),
          unbound_by: unboundBy,
          unbind_reason: reason,
          session_invalid_before: new Date(now.getTime()),
          updated_at: new Date(now.getTime()),
        });
      });
      return { rows: matched.map((r) => ({ id: r.id })), rowCount: matched.length };
    }

    if (s.indexOf('UPDATE wechat_user_bindings SET last_login_at = NOW(), updated_at = NOW() WHERE id = $1') === 0) {
      const row = store.bindings.find((b) => Number(b.id) === Number(params[0]));
      if (row) {
        row.last_login_at = nowDate();
        row.updated_at = nowDate();
      }
      return { rows: [], rowCount: row ? 1 : 0 };
    }

    // ── sys_operation_log / login_attempts ──
    if (s.indexOf('INSERT INTO sys_operation_log') === 0) {
      const [userId, username, action, moduleName, description, ip, userAgent, statusCode, detail] = params;
      store.auditLogs.push({
        id: nextLogId++,
        user_id: userId,
        username,
        action,
        module: moduleName,
        description,
        ip_address: ip,
        user_agent: userAgent,
        status_code: statusCode,
        detail: detail ? JSON.parse(detail) : null,
        created_at: nowDate(),
      });
      return { rows: [], rowCount: 1 };
    }

    if (s.indexOf('FROM login_attempts WHERE username = $1 AND success = false') > 0) {
      const nowMs = Date.now();
      const count = store.loginAttempts.filter(
        (a) => a.username === params[0] && a.success === false && a.attempt_time.getTime() > nowMs - 15 * 60 * 1000
      ).length;
      return { rows: [{ failed_count: String(count) }], rowCount: 1 };
    }

    if (s.indexOf('INSERT INTO login_attempts') === 0) {
      store.loginAttempts.push({
        id: nextAttemptId++,
        username: params[0],
        ip_address: params[1],
        success: params[2],
        attempt_time: nowDate(),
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

  function reset() {
    store.bindings.length = 0;
    store.loginAttempts.length = 0;
    store.tokenBlacklist.clear();
    store.auditLogs.length = 0;
    store.queryLog.length = 0;
    txStack.length = 0;
    store.users.forEach((u) => {
      u.is_active = true;
      u.last_login_at = null;
    });
    store.users.find((u) => u.id === 1).employee_id = 101;
    store.users.find((u) => u.id === 2).employee_id = 102;
    store.employees.forEach((e) => { e.is_deleted = false; });
  }

  return { query, connect, _store: store, reset };
}

const mockDb = createMemoryStore();

jest.mock('../config/db', () => ({
  pool: {
    query: (...args) => mockDb.query(...args),
    connect: (...args) => mockDb.connect(...args),
    on: jest.fn(),
    end: jest.fn(async () => {}),
  },
  testConnection: jest.fn(async () => true),
  isConnected: () => true,
}));

const crypto = require('crypto');
const express = require('express');
const jwt = require('jsonwebtoken');
const request = require('supertest');

const { authMiddleware, generateAccessToken, JWT_SECRET, JWT_REFRESH_SECRET } = require('../middleware/auth');
const { mobileAuthGuard, createMobileAuthGuard } = require('../middleware/mobileAuth');
const { ERRORS, WECHAT_APPID } = require('../constants/r03Contracts');
const { createWechatAuthRouter } = require('../routes/wechatAuth');
const { createMobileV1ProfileRouter } = require('../routes/mobileV1Profile');
const { createMobileAttachmentsRouter } = require('../routes/mobileV1Attachments');
const { createMobileV1ActivitiesRouter } = require('../routes/mobileV1Activities');
const { MockAttachmentStorage } = require('../services/attachmentStorage');
const defaultMobileV1Router = require('../routes/mobileV1');
const { signBindTicket } = require('../services/wechatBindingService');

const PASSWORD = 'CorrectPass123!';
const realDateNow = Date.now.bind(Date);
let clockOffsetMs = 0;
let dateNowSpy = null;

function advanceClock(ms) {
  clockOffsetMs += ms;
}

function buildTestApp() {
  const app = express();
  app.use(express.json());

  const wxCode2Session = jest.fn(async (code) => {
    if (code === 'invalid-wx-code') {
      const { ContractError } = require('../constants/r03Contracts');
      throw new ContractError(401, ERRORS.WECHAT_CODE_INVALID, '微信登录凭证无效或已过期');
    }
    return { openid: 'openid-' + code, unionid: 'union-' + code };
  });

  // 与 app.js 一致：/api 下全局先过真实 authMiddleware
  app.use('/api', authMiddleware);
  app.use('/api/wechat-auth', createWechatAuthRouter({ db: mockDb, wxCode2Session, appid: WECHAT_APPID }));

  const mobileV1 = express.Router();
  mobileV1.use(createMobileAuthGuard({ db: mockDb, appid: WECHAT_APPID }));
  mobileV1.use('/', createMobileV1ProfileRouter({ db: mockDb, appid: WECHAT_APPID }));
  mobileV1.use('/attachments', createMobileAttachmentsRouter({
    db: mockDb,
    storage: new MockAttachmentStorage({ bucket: 'r03-closure-unit-bucket' }),
  }));
  mobileV1.use('/activities', createMobileV1ActivitiesRouter({ dbPool: mockDb }));
  app.use('/api/mobile/v1', mobileV1);

  // 直接挂载项目默认 mobileV1（内部用默认 mobileAuthGuard + mock pool），验证默认导出口径一致
  app.use('/api/mobile-default', defaultMobileV1Router);

  return app;
}

async function getBindTicket(app, code) {
  const res = await request(app).post('/api/wechat-auth/login').send({ code });
  expect(res.status).toBe(200);
  expect(res.body.success).toBe(true);
  expect(res.body.data.bound).toBe(false);
  return res.body.data.bindTicket;
}

async function bindUser(app, code, username, password = PASSWORD) {
  const bindTicket = await getBindTicket(app, code);
  const res = await request(app)
    .post('/api/wechat-auth/bind')
    .send({ bindTicket, username, password });
  expect(res.status).toBe(200);
  expect(res.body.success).toBe(true);
  expect(res.body.data.bound).toBe(true);
  return res.body.data;
}

function vbenAccessFor(user) {
  return generateAccessToken({
    id: user.id,
    username: user.username,
    role: user.role,
    realName: user.real_name,
  });
}

function adminAuth(app) {
  const admin = mockDb._store.users.find((u) => u.username === 'adminuser');
  return { Authorization: 'Bearer ' + vbenAccessFor(admin) };
}

describe('HSE-R03-CLOSURE-01 WP-B 微信绑定身份与移动端认证闭环（纯内存）', () => {
  beforeAll(() => {
    dateNowSpy = jest.spyOn(Date, 'now').mockImplementation(() => realDateNow() + clockOffsetMs);
  });

  afterAll(() => {
    if (dateNowSpy) dateNowSpy.mockRestore();
  });

  beforeEach(() => {
    clockOffsetMs = 0;
    mockDb.reset();
  });

  test('1. 未绑定微信的 Vben PC JWT / H5 同构 JWT 访问 /me、/menus、/activities、/attachments 全部 401 WECHAT_BINDING_REQUIRED，不冒用他人绑定', async () => {
    const app = buildTestApp();
    const zs = mockDb._store.users[0];
    const lisiData = await bindUser(app, 'wxOther', 'lisi'); // user 2 已绑定，user 1 未绑定
    expect(lisiData.bound).toBe(true);

    const vbenToken = vbenAccessFor(zs);
    // H5 /api/mobile/auth/login 同样走 generateAccessToken（标准 access JWT），未绑定微信亦不得绕过
    const h5Token = vbenAccessFor(zs);
    for (const token of [vbenToken, h5Token]) {
      const me = await request(app).get('/api/mobile/v1/me').set('Authorization', 'Bearer ' + token);
      expect(me.status).toBe(401);
      expect(me.body.errorCode).toBe('WECHAT_BINDING_REQUIRED');

      const menus = await request(app).get('/api/mobile/v1/menus').set('Authorization', 'Bearer ' + token);
      expect(menus.status).toBe(401);
      expect(menus.body.errorCode).toBe('WECHAT_BINDING_REQUIRED');

      const act = await request(app).post('/api/mobile/v1/activities').set('Authorization', 'Bearer ' + token).send({});
      expect(act.status).toBe(401);
      expect(act.body.errorCode).toBe('WECHAT_BINDING_REQUIRED');

      const att = await request(app).post('/api/mobile/v1/attachments').set('Authorization', 'Bearer ' + token).send({});
      expect(att.status).toBe(401);
      expect(att.body.errorCode).toBe('WECHAT_BINDING_REQUIRED');

      const attUrl = await request(app).get('/api/mobile/v1/attachments/1/url').set('Authorization', 'Bearer ' + token);
      expect(attUrl.status).toBe(401);
      expect(attUrl.body.errorCode).toBe('WECHAT_BINDING_REQUIRED');

      const defMe = await request(app).get('/api/mobile-default/me').set('Authorization', 'Bearer ' + token);
      expect(defMe.status).toBe(401);
      expect(defMe.body.errorCode).toBe('WECHAT_BINDING_REQUIRED');
    }

    // 匿名访问一律被 authMiddleware 401
    expect((await request(app).get('/api/mobile/v1/me')).status).toBe(401);
    expect((await request(app).get('/api/mobile/v1/menus')).status).toBe(401);
    expect((await request(app).post('/api/mobile/v1/activities').send({})).status).toBe(401);
    expect((await request(app).post('/api/mobile/v1/attachments')).status).toBe(401);
  });

  test('2. 精确公开白名单不扩大：匿名 unbind/admin/unbind/非白名单方法与路径 401，精确 3 条白名单可匿名到达路由', async () => {
    const app = buildTestApp();

    expect((await request(app).post('/api/wechat-auth/unbind').send({ password: PASSWORD })).status).toBe(401);
    expect((await request(app).post('/api/wechat-auth/admin/unbind').send({ userId: 1 })).status).toBe(401);
    expect((await request(app).post('/api/wechat-auth/unbind').set('Authorization', 'Bearer garbage').send({ password: PASSWORD })).status).toBe(401);
    expect((await request(app).get('/api/wechat-auth/login')).status).toBe(401);
    expect((await request(app).post('/api/wechat-auth/login/extra').send({ code: 'x' })).status).toBe(401);
    expect((await request(app).post('/api/wechat-auth/bind/extra').send({})).status).toBe(401);
    expect((await request(app).post('/api/wechat-auth/refresh/extra').send({})).status).toBe(401);
    expect((await request(app).post('/api/wechat-auth/logout').send({})).status).toBe(401);

    // 精确白名单 POST /login、/bind、/refresh 可匿名进入路由自身参数校验（不被 authMiddleware 拦截）
    const loginParam = await request(app).post('/api/wechat-auth/login').send({});
    expect(loginParam.status).toBe(400);
    const bindParam = await request(app).post('/api/wechat-auth/bind').send({});
    expect(bindParam.status).toBe(400);
    const refreshParam = await request(app).post('/api/wechat-auth/refresh').send({});
    expect(refreshParam.status).toBe(401);
    expect(refreshParam.body.message).toBe('未提供刷新令牌');

    // 非管理员携带有效 JWT 调 /admin/unbind → 403
    const zsToken = vbenAccessFor(mockDb._store.users[0]);
    const forbidden = await request(app)
      .post('/api/wechat-auth/admin/unbind')
      .set('Authorization', 'Bearer ' + zsToken)
      .send({ userId: 2 });
    expect(forbidden.status).toBe(403);
  });

  test('3. 合法绑定可访问 /me、/menus，/activities 与 /attachments 通过身份守卫；/login 只刷 last_login_at 不刷 bound_at', async () => {
    const app = buildTestApp();
    const data = await bindUser(app, 'wxOk', 'zhangsan');
    const row = mockDb._store.bindings[0];
    const boundAtBefore = row.bound_at.getTime();

    const me = await request(app)
      .get('/api/mobile/v1/me?employeeId=102&userId=2')
      .set('Authorization', 'Bearer ' + data.accessToken);
    expect(me.status).toBe(200);
    expect(me.body.data.user.id).toBe(1);
    expect(me.body.data.employee.employeeId).toBe(101); // 客户端 query 伪造无效
    expect(me.body.data.binding.bound).toBe(true);

    const menus = await request(app).get('/api/mobile/v1/menus').set('Authorization', 'Bearer ' + data.accessToken);
    expect(menus.status).toBe(200);
    expect(Array.isArray(menus.body.data.menus)).toBe(true);

    // 过了 mobileAuthGuard 后到达业务子路由（附件缺文件 400 ATTACHMENT_INVALID_TYPE；grid_inspector 无提交活动权限 403）
    const att = await request(app).post('/api/mobile/v1/attachments').set('Authorization', 'Bearer ' + data.accessToken).send({});
    expect(att.status).toBe(400);
    expect(att.body.errorCode).toBe(ERRORS.ATTACHMENT_INVALID_TYPE);
    const act = await request(app).post('/api/mobile/v1/activities').set('Authorization', 'Bearer ' + data.accessToken).send({});
    expect(act.status).toBe(403);

    // /login 一键登录更新 last_login_at，但不刷新 bound_at，原 token 与新 token 均有效
    advanceClock(2000);
    const login = await request(app).post('/api/wechat-auth/login').send({ code: 'wxOk' });
    expect(login.status).toBe(200);
    expect(login.body.data.bound).toBe(true);
    expect(row.bound_at.getTime()).toBe(boundAtBefore);
    expect(row.last_login_at.getTime()).toBeGreaterThan(boundAtBefore);
    const loginUpdateSql = mockDb._store.queryLog
      .map((q) => q.sql)
      .find((sql) => sql.indexOf('UPDATE wechat_user_bindings SET last_login_at') === 0);
    expect(loginUpdateSql).toBeTruthy();
    expect(loginUpdateSql).not.toContain('bound_at');

    expect((await request(app).get('/api/mobile/v1/me').set('Authorization', 'Bearer ' + login.body.data.accessToken)).status).toBe(200);
    expect((await request(app).get('/api/mobile/v1/me').set('Authorization', 'Bearer ' + data.accessToken)).status).toBe(200);
  });

  test('4. 解绑后旧 access/refresh 立即失效：未主动拉黑 refresh jti 时仍因非 active 绑定 401 WECHAT_BINDING_REVOKED', async () => {
    const app = buildTestApp();
    const data = await bindUser(app, 'wxUnbind', 'zhangsan');

    const unbind = await request(app)
      .post('/api/wechat-auth/unbind')
      .set('Authorization', 'Bearer ' + data.accessToken)
      .send({ password: PASSWORD }); // 不传 body.refreshToken → refresh jti 不进黑名单
    expect(unbind.status).toBe(200);

    // access jti 已拉黑 → authMiddleware 401
    expect((await request(app).get('/api/mobile/v1/me').set('Authorization', 'Bearer ' + data.accessToken)).status).toBe(401);

    // 未拉黑的同用户新 access token：mobileAuthGuard 因最新绑定行 bind_status='unbound' 拒 401 REVOKED
    const freshAccess = vbenAccessFor(mockDb._store.users[0]);
    const meFresh = await request(app).get('/api/mobile/v1/me').set('Authorization', 'Bearer ' + freshAccess);
    expect(meFresh.status).toBe(401);
    expect(meFresh.body.errorCode).toBe(ERRORS.WECHAT_BINDING_REVOKED);

    // 未拉黑的旧 refresh → /refresh 401 WECHAT_BINDING_REVOKED
    expect(mockDb._store.tokenBlacklist.has(jwt.decode(data.refreshToken).jti)).toBe(false);
    const ref = await request(app).post('/api/wechat-auth/refresh').send({ refreshToken: data.refreshToken });
    expect(ref.status).toBe(401);
    expect(ref.body.errorCode).toBe(ERRORS.WECHAT_BINDING_REVOKED);

    expect(mockDb._store.auditLogs.some((l) => l.action === 'wechat_unbind')).toBe(true);
  });

  test('5. 解绑后重绑刷新 bound_at：旧 access/refresh（jti 未拉黑）仍 401，新 token 可用且 refresh 可正常轮换', async () => {
    const app = buildTestApp();
    const d1 = await bindUser(app, 'wxRe', 'zhangsan');
    const b1 = mockDb._store.bindings[0].bound_at.getTime();

    // 管理员解绑：不会拉黑目标用户 access/refresh 的 jti → 专门验证时间窗口与绑定态防线
    const adminUnbind = await request(app)
      .post('/api/wechat-auth/admin/unbind')
      .set(adminAuth())
      .send({ userId: 1, reason: '测试管理员解绑后重绑失效' });
    expect(adminUnbind.status).toBe(200);
    expect(adminUnbind.body.data.unboundCount).toBe(1);

    const decodedOldAccess = jwt.decode(d1.accessToken);
    const decodedOldRefresh = jwt.decode(d1.refreshToken);
    expect(mockDb._store.tokenBlacklist.has(decodedOldAccess.jti)).toBe(false);
    expect(mockDb._store.tokenBlacklist.has(decodedOldRefresh.jti)).toBe(false);

    // 推进 2 秒确保整秒严格递增（floor((t+2000)/1000) = floor(t/1000)+2 恒成立）
    advanceClock(2000);
    const d2 = await bindUser(app, 'wxRe', 'zhangsan');

    const row = mockDb._store.bindings[0];
    expect(mockDb._store.bindings.length).toBe(1);
    expect(row.bind_status).toBe('active');
    expect(row.bound_at.getTime()).toBeGreaterThan(b1);
    expect(row.session_invalid_before).toBeNull();

    const reactSql = mockDb._store.queryLog
      .map((q) => q.sql)
      .find((sql) => sql.indexOf("SET bind_status = 'active'") > 0 && sql.indexOf('WHERE id = $1') > 0);
    expect(reactSql).toContain('bound_at = NOW()');

    // 旧 access 访问移动端各端点全部 401 WECHAT_TOKEN_BEFORE_BINDING（非黑名单拦截）
    for (const call of [
      request(app).get('/api/mobile/v1/me'),
      request(app).get('/api/mobile/v1/menus'),
      request(app).post('/api/mobile/v1/activities').send({}),
      request(app).post('/api/mobile/v1/attachments').send({}),
    ]) {
      const res = await call.set('Authorization', 'Bearer ' + d1.accessToken);
      expect(res.status).toBe(401);
      expect(res.body.errorCode).toBe('WECHAT_TOKEN_BEFORE_BINDING');
    }

    // 旧 refresh（jti 未拉黑）→ /refresh 401 拒绝换新 token
    const oldRefreshRes = await request(app).post('/api/wechat-auth/refresh').send({ refreshToken: d1.refreshToken });
    expect(oldRefreshRes.status).toBe(401);
    expect(oldRefreshRes.body.errorCode).toBe('WECHAT_TOKEN_BEFORE_BINDING');
    expect(oldRefreshRes.body.data).toBeNull();
    expect(oldRefreshRes.body.token).toBeUndefined();
    expect(oldRefreshRes.body.accessToken).toBeUndefined();

    // 重绑后的新 access / 新 refresh 均可用
    expect((await request(app).get('/api/mobile/v1/me').set('Authorization', 'Bearer ' + d2.accessToken)).status).toBe(200);
    const rotated = await request(app).post('/api/wechat-auth/refresh').send({ refreshToken: d2.refreshToken });
    expect(rotated.status).toBe(200);
    expect(rotated.body.data.accessToken).toBeTruthy();
    expect((await request(app).get('/api/mobile/v1/me').set('Authorization', 'Bearer ' + rotated.body.data.accessToken)).status).toBe(200);
  });

  test('6. 秒级精度边界与缺失 iat：与 bound_at 同秒 token 放行，早于整秒 1 秒及无 iat token 一律 401', async () => {
    const app = buildTestApp();
    await bindUser(app, 'wxBoundSec', 'zhangsan');
    const boundSec = Math.floor(mockDb._store.bindings[0].bound_at.getTime() / 1000);
    const basePayload = { id: 1, username: 'zhangsan', role: 'grid_inspector', realName: '张三', type: 'access' };

    const sameSecToken = jwt.sign(
      { ...basePayload, iat: boundSec },
      JWT_SECRET,
      { expiresIn: 3600, jwtid: crypto.randomUUID() }
    );
    expect((await request(app).get('/api/mobile/v1/me').set('Authorization', 'Bearer ' + sameSecToken)).status).toBe(200);

    const earlierToken = jwt.sign(
      { ...basePayload, iat: boundSec - 1 },
      JWT_SECRET,
      { expiresIn: 3600, jwtid: crypto.randomUUID() }
    );
    const earlierRes = await request(app).get('/api/mobile/v1/me').set('Authorization', 'Bearer ' + earlierToken);
    expect(earlierRes.status).toBe(401);
    expect(earlierRes.body.errorCode).toBe('WECHAT_TOKEN_BEFORE_BINDING');

    const noIatToken = jwt.sign(basePayload, JWT_SECRET, { expiresIn: 3600, noTimestamp: true, jwtid: crypto.randomUUID() });
    expect(jwt.decode(noIatToken).iat).toBeUndefined();
    expect((await request(app).get('/api/mobile/v1/me').set('Authorization', 'Bearer ' + noIatToken)).status).toBe(401);

    // refresh 无 iat 同样拒绝（先把绑定 bound_at 调早以排除其他原因——无 iat 仍 401）
    const noIatRefresh = jwt.sign(
      { id: 1, username: 'zhangsan', role: 'grid_inspector', realName: '张三', type: 'refresh' },
      JWT_REFRESH_SECRET,
      { expiresIn: 3600, noTimestamp: true, jwtid: crypto.randomUUID() }
    );
    const refRes = await request(app).post('/api/wechat-auth/refresh').send({ refreshToken: noIatRefresh });
    expect(refRes.status).toBe(401);
    expect(refRes.body.errorCode).toBe('WECHAT_TOKEN_BEFORE_BINDING');
  });

  test('7. users.is_active=false 员工/账号停用：/mobile/v1 403、/wechat-auth/login 403、/refresh 403', async () => {
    const app = buildTestApp();
    const data = await bindUser(app, 'wxDis', 'zhangsan');
    mockDb._store.users[0].is_active = false;

    expect((await request(app).get('/api/mobile/v1/me').set('Authorization', 'Bearer ' + data.accessToken)).status).toBe(403);
    expect((await request(app).get('/api/mobile/v1/menus').set('Authorization', 'Bearer ' + data.accessToken)).status).toBe(403);
    expect((await request(app).post('/api/wechat-auth/login').send({ code: 'wxDis' })).status).toBe(403);
    expect((await request(app).post('/api/wechat-auth/refresh').send({ refreshToken: data.refreshToken })).status).toBe(403);
  });

  test('8. 员工软删（is_deleted=true）与 users.employee_id 置空：移动端与登录/刷新均 fail-closed 拒绝', async () => {
    const app = buildTestApp();
    const data = await bindUser(app, 'wxSoftDel', 'zhangsan');

    mockDb._store.employees.find((e) => e.id === 101).is_deleted = true;
    const meDel = await request(app).get('/api/mobile/v1/me').set('Authorization', 'Bearer ' + data.accessToken);
    expect(meDel.status).toBe(409);
    expect(meDel.body.errorCode).toBe('EMPLOYEE_DELETED');
    expect((await request(app).post('/api/wechat-auth/refresh').send({ refreshToken: data.refreshToken })).status).toBe(409);
    expect((await request(app).post('/api/wechat-auth/login').send({ code: 'wxSoftDel' })).status).toBe(409);

    // 恢复软删但解除 users.employee_id → EMPLOYEE_NOT_BOUND 403
    mockDb._store.employees.find((e) => e.id === 101).is_deleted = false;
    mockDb._store.users[0].employee_id = null;
    const meNoEmp = await request(app).get('/api/mobile/v1/me').set('Authorization', 'Bearer ' + data.accessToken);
    expect(meNoEmp.status).toBe(403);
    expect(meNoEmp.body.errorCode).toBe('EMPLOYEE_NOT_BOUND');
  });

  test('9. 账号锁定：近 15 分钟失败 ≥5 时 /mobile/v1、/login、/refresh 全 423 ACCOUNT_LOCKED；窗口过后自动恢复；guard 兼容无 req.user.username', async () => {
    const app = buildTestApp();
    const data = await bindUser(app, 'wxLockBound', 'zhangsan');

    // 通过 /bind 错误密码真实写入 5 条失败 login_attempts（与生产锁定来源一致）
    const ticket = signBindTicket({ appid: WECHAT_APPID, openid: 'openid-wxLockAttempt', unionid: null });
    for (let i = 0; i < 5; i++) {
      const r = await request(app).post('/api/wechat-auth/bind').send({ bindTicket: ticket, username: 'zhangsan', password: 'WrongPass!' });
      expect(r.status).toBe(401);
    }
    expect(mockDb._store.loginAttempts.filter((a) => a.username === 'zhangsan' && a.success === false).length).toBe(5);

    const meLocked = await request(app).get('/api/mobile/v1/me').set('Authorization', 'Bearer ' + data.accessToken);
    expect(meLocked.status).toBe(423);
    expect(meLocked.body.errorCode).toBe(ERRORS.ACCOUNT_LOCKED);

    const loginLocked = await request(app).post('/api/wechat-auth/login').send({ code: 'wxLockBound' });
    expect(loginLocked.status).toBe(423);
    expect(loginLocked.body.errorCode).toBe(ERRORS.ACCOUNT_LOCKED);

    const refLocked = await request(app).post('/api/wechat-auth/refresh').send({ refreshToken: data.refreshToken });
    expect(refLocked.status).toBe(423);
    expect(refLocked.body.errorCode).toBe(ERRORS.ACCOUNT_LOCKED);

    // req.user.username 缺失时 mobileAuthGuard 从 DB 查 username 后仍识别锁定 → 423
    const guard = createMobileAuthGuard({ db: mockDb, appid: WECHAT_APPID });
    const fakeRes = {
      statusCode: null,
      body: null,
      status(code) { this.statusCode = code; return this; },
      json(payload) { this.body = payload; return this; },
    };
    const nextSpy = jest.fn();
    await guard({ user: { id: 1 }, headers: { authorization: 'Bearer ' + data.accessToken } }, fakeRes, nextSpy);
    expect(nextSpy).not.toHaveBeenCalled();
    expect(fakeRes.statusCode).toBe(423);
    expect(fakeRes.body.errorCode).toBe(ERRORS.ACCOUNT_LOCKED);

    // 423 锁定检查在 refresh 轮换/拉黑之前 → 原 refresh 未被拉黑；把失败时间回拨到 16 分钟前后恢复可用
    mockDb._store.loginAttempts
      .filter((a) => a.username === 'zhangsan')
      .forEach((a) => { a.attempt_time = new Date(Date.now() - 16 * 60 * 1000); });

    expect((await request(app).get('/api/mobile/v1/me').set('Authorization', 'Bearer ' + data.accessToken)).status).toBe(200);
    expect((await request(app).post('/api/wechat-auth/login').send({ code: 'wxLockBound' })).status).toBe(200);
    expect((await request(app).post('/api/wechat-auth/refresh').send({ refreshToken: data.refreshToken })).status).toBe(200);
  });

  test('10. 绑定员工快照与 users.employee_id 不一致：/mobile/v1、/login、/refresh 拒绝（409 EMPLOYEE_MISMATCH）并写安全审计', async () => {
    const app = buildTestApp();
    const data = await bindUser(app, 'wxMis', 'zhangsan');

    // 管理员把账号改派到员工 102，而微信绑定快照仍是 101
    mockDb._store.users[0].employee_id = 102;

    const me = await request(app).get('/api/mobile/v1/me').set('Authorization', 'Bearer ' + data.accessToken);
    expect(me.status).toBe(409);
    expect(me.body.errorCode).toBe(ERRORS.EMPLOYEE_MISMATCH);
    expect((await request(app).get('/api/mobile/v1/menus').set('Authorization', 'Bearer ' + data.accessToken)).status).toBe(409);

    const login = await request(app).post('/api/wechat-auth/login').send({ code: 'wxMis' });
    expect(login.status).toBe(409);
    expect(login.body.errorCode).toBe(ERRORS.EMPLOYEE_MISMATCH);

    const ref = await request(app).post('/api/wechat-auth/refresh').send({ refreshToken: data.refreshToken });
    expect(ref.status).toBe(409);
    expect(ref.body.errorCode).toBe(ERRORS.EMPLOYEE_MISMATCH);
    expect(ref.body.data).toBeNull();
    // 安全拒绝发生在 token 轮换拉黑前，但已写安全审计
    expect(mockDb._store.tokenBlacklist.has(jwt.decode(data.refreshToken).jti)).toBe(false);
    expect(mockDb._store.auditLogs.some((l) => l.action === 'wechat_refresh_employee_mismatch' && l.status_code === 409)).toBe(true);
  });

  test('11. 管理员解绑（/admin/unbind）与重绑（/bind）写审计记录：含操作者、目标、原因与 OpenID 脱敏哈希，不泄露密码/token', async () => {
    const app = buildTestApp();
    const lisiData = await bindUser(app, 'wxLisiAudit', 'lisi');

    const adminUnbind = await request(app)
      .post('/api/wechat-auth/admin/unbind')
      .set(adminAuth())
      .send({ userId: 2, reason: '岗位调整核查解绑' });
    expect(adminUnbind.status).toBe(200);
    expect(adminUnbind.body.data.unboundCount).toBe(1);

    const adminAudit = mockDb._store.auditLogs.find((l) => l.action === 'wechat_admin_unbind');
    expect(adminAudit).toBeTruthy();
    expect(adminAudit.user_id).toBe(3);
    expect(adminAudit.username).toBe('adminuser');
    expect(adminAudit.module).toBe('wechat_auth');
    expect(adminAudit.status_code).toBe(200);
    expect(adminAudit.detail).toMatchObject({ targetUserId: 2, reason: '岗位调整核查解绑', unboundCount: 1 });

    expect((await request(app).get('/api/mobile/v1/me').set('Authorization', 'Bearer ' + lisiData.accessToken)).status).toBe(401);
    // 解绑后 OpenID 走 /login 不再直接发 token，只回 bindTicket
    const afterUnbindLogin = await request(app).post('/api/wechat-auth/login').send({ code: 'wxLisiAudit' });
    expect(afterUnbindLogin.status).toBe(200);
    expect(afterUnbindLogin.body.data.bound).toBe(false);

    advanceClock(2000);
    const rebound = await bindUser(app, 'wxLisiAudit', 'lisi');
    expect(rebound.bound).toBe(true);

    const rebindAudit = mockDb._store.auditLogs.find((l) => l.action === 'wechat_rebind');
    expect(rebindAudit).toBeTruthy();
    expect(rebindAudit.user_id).toBe(2);
    expect(rebindAudit.detail.oldStatus).toBe('unbound');
    expect(rebindAudit.detail.reason).toBe('password_bind');
    expect(rebindAudit.detail.newEmployeeId).toBe(102);
    expect(rebindAudit.detail.openidHash12).toMatch(/^[0-9a-f]{12}$/);

    const auditText = JSON.stringify(mockDb._store.auditLogs);
    expect(auditText).not.toContain(PASSWORD);
    expect(auditText).not.toContain(rebound.accessToken);
    expect(auditText).not.toContain('openid-wxLisiAudit');

    // system_admin 角色同样允许调用 /admin/unbind（权限集合不变）
    const sysadmin = mockDb._store.users.find((u) => u.username === 'sysadmin');
    const sysOk = await request(app)
      .post('/api/wechat-auth/admin/unbind')
      .set('Authorization', 'Bearer ' + vbenAccessFor(sysadmin))
      .send({ userId: 2 });
    expect(sysOk.status).toBe(200);
  });
});
