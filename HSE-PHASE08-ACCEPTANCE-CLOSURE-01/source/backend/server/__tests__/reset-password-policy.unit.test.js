'use strict';

/**
 * P1-09 · 重置密码强度门禁测试（全本地 mock：mock config/db + mock auditLog，真实 authMiddleware + usersRouter + supertest，不连库）
 *
 * 覆盖：
 *  - 弱密码（含 123456、短纯数字、空、非字符串、满足 schema 的常见弱口令 Password1/Aa123456 等）返回 400/422 且不执行 UPDATE 密码 SQL、不写审计；
 *  - 合法强临时密码正常通过校验并透传给原有 bcrypt + UPDATE 逻辑；
 *  - 未登录 401、非 admin 登录用户 403（adminOnly 权限门禁）；
 *  - 密码缺省无默认弱口令回退；
 *  - 不改 token 黑名单 / 会话吊销逻辑。
 */

jest.mock('uuid', () => ({ v4: () => '00000000-0000-4000-8000-000000000000' }));
jest.mock('pdf-parse', () => jest.fn());

const mockPoolQuery = jest.fn();
const mockPoolConnect = jest.fn();
jest.mock('../config/db', () => ({
  pool: {
    query: (...args) => mockPoolQuery(...args),
    connect: (...args) => mockPoolConnect(...args),
  },
  isConnected: jest.fn(() => true),
  testConnection: jest.fn(async () => true),
}));

jest.mock('../routes/audit', () => ({
  auditLog: jest.fn(async () => undefined),
}));

const express = require('express');
const request = require('supertest');
const { pool } = require('../config/db');
const { authMiddleware, generateAccessToken } = require('../middleware/auth');
const usersRoutes = require('../routes/users');
const { auditLog } = require('../routes/audit');

const app = express();
app.use(express.json());
app.use('/api', authMiddleware);
app.use('/api/core/users', usersRoutes);
app.use('/api', (req, res) => {
  res.status(404).json({ code: 404, success: false, message: '接口不存在' });
});
app.use((err, req, res, next) => {
  res.status(err.status || 500).json({ code: err.status || 500, message: err.message });
});

const ADMIN_USER = {
  id: 1,
  username: 'admin_tester',
  role: 'admin',
  real_name: '管理员测试',
  is_active: true,
};
const VIEWER_USER = {
  id: 2,
  username: 'viewer_tester',
  role: 'viewer',
  real_name: '普通用户测试',
  is_active: true,
};

let authDbUser = ADMIN_USER;
let updateResultRows = [{ id: 42, username: 'target_user' }];
let updateCalls = [];
let allSqlCalls = [];

function tokenFor(user) {
  return generateAccessToken({
    id: user.id,
    username: user.username,
    role: user.role,
    realName: user.real_name,
  });
}

function postReset(id = 42, body = {}) {
  return request(app)
    .post(`/api/core/users/${id}/reset-password`)
    .set('Authorization', `Bearer ${tokenFor(ADMIN_USER)}`)
    .send(body);
}

beforeEach(() => {
  jest.clearAllMocks();
  authDbUser = ADMIN_USER;
  updateResultRows = [{ id: 42, username: 'target_user' }];
  updateCalls = [];
  allSqlCalls = [];

  mockPoolQuery.mockImplementation(async (sql, params) => {
    const s = String(sql);
    allSqlCalls.push({ sql: s, params });
    if (/token_blacklist/i.test(s)) {
      return { rows: [], rowCount: 0 };
    }
    if (/SELECT id, username, role, real_name, is_active FROM users WHERE id = \$1/i.test(s)) {
      return { rows: authDbUser ? [authDbUser] : [], rowCount: authDbUser ? 1 : 0 };
    }
    if (/^\s*UPDATE\s+users\s+SET\s+password_hash/i.test(s)) {
      updateCalls.push({ sql: s, params });
      return { rows: updateResultRows, rowCount: updateResultRows.length };
    }
    return { rows: [], rowCount: 0 };
  });
});

describe('P1-09 · 重置密码权限与认证门禁（真实 authMiddleware + adminOnly）', () => {
  test('未登录请求被 authMiddleware 拦截返回 401，不执行 UPDATE', async () => {
    const res = await request(app)
      .post('/api/core/users/42/reset-password')
      .send({ password: 'Abcdef12!' });
    expect(res.status).toBe(401);
    expect(updateCalls).toHaveLength(0);
    expect(auditLog).not.toHaveBeenCalled();
  });

  test('无效 Bearer Token 返回 401，不执行 UPDATE', async () => {
    const res = await request(app)
      .post('/api/core/users/42/reset-password')
      .set('Authorization', 'Bearer invalid.jwt.token')
      .send({ password: 'Abcdef12!' });
    expect(res.status).toBe(401);
    expect(updateCalls).toHaveLength(0);
  });

  test('身份不存在（Token 对应用户在 users 表中已不存在，查询返回空行）返回 401，不执行 UPDATE', async () => {
    authDbUser = null;
    const res = await request(app)
      .post('/api/core/users/42/reset-password')
      .set('Authorization', `Bearer ${tokenFor(ADMIN_USER)}`)
      .send({ password: 'Abcdef12!' });
    expect(res.status).toBe(401);
    expect(updateCalls).toHaveLength(0);
    expect(auditLog).not.toHaveBeenCalled();
  });

  test('非 admin 登录用户（viewer）被 adminOnly 拦截返回 403，不执行 UPDATE', async () => {
    authDbUser = VIEWER_USER;
    const res = await request(app)
      .post('/api/core/users/42/reset-password')
      .set('Authorization', `Bearer ${tokenFor(VIEWER_USER)}`)
      .send({ password: 'Abcdef12!' });
    expect(res.status).toBe(403);
    expect(updateCalls).toHaveLength(0);
    expect(auditLog).not.toHaveBeenCalled();
  });
});

describe('P1-09 · 弱密码服务端拒绝（400/422 且零 UPDATE SQL）', () => {
  const weakPasswords = [
    { label: '123456', password: '123456' },
    { label: '纯数字短口令 1234', password: '1234' },
    { label: '纯数字 8 位 12345678', password: '12345678' },
    { label: '空字符串', password: '' },
    { label: '纯空白', password: '        ' },
    { label: '纯小写字母 8 位', password: 'abcdefgh' },
    { label: '小写+数字但无大写', password: 'abcdefgh123' },
    { label: '大写+数字但无小写', password: 'ABCDEFGH123' },
    { label: '长度 7 位不足', password: 'Abc1234' },
    { label: '经典弱口令 Password1（可通过 Zod 组合规则但被 handler 黑名单拦截）', password: 'Password1' },
    { label: '经典弱口令 Aa123456（handler 黑名单拦截）', password: 'Aa123456' },
    { label: '经典弱口令 Admin123（handler 黑名单拦截）', password: 'Admin123' },
    { label: '经典弱口令 Qwerty123（handler 黑名单拦截）', password: 'Qwerty123' },
  ];

  test.each(weakPasswords)('拒绝弱密码：$label', async ({ password }) => {
    const res = await postReset(42, { password });
    expect([400, 422]).toContain(res.status);
    expect(res.status).toBe(400);
    expect(res.body.code).toBe(400);
    expect(updateCalls).toHaveLength(0);
    expect(auditLog).not.toHaveBeenCalled();
  });

  test.each([
    { label: '数字类型 123456', body: { password: 123456 } },
    { label: 'boolean 类型', body: { password: true } },
    { label: 'null', body: { password: null } },
    { label: 'password 字段缺省（绝不回退到任何默认口令）', body: {} },
    { label: '误传旧字段 newPassword 不含 password', body: { newPassword: 'Abcdef12!' } },
  ])('非字符串/缺省输入拒绝：$label', async ({ body }) => {
    const res = await postReset(42, body);
    expect(res.status).toBe(400);
    expect(updateCalls).toHaveLength(0);
    expect(auditLog).not.toHaveBeenCalled();
  });

  test('handler 自身最终门禁独立生效（直接调用 handler，即便绕过外层 validateBody 也拒绝弱口令且不 UPDATE）', async () => {
    const layer = usersRoutes.stack.find(
      (l) =>
        l.route &&
        l.route.path === '/:id/reset-password' &&
        l.route.methods &&
        l.route.methods.post
    );
    expect(layer).toBeTruthy();
    const handlers = layer.route.stack.map((s) => s.handle);
    const finalHandler = handlers[handlers.length - 1];
    expect(handlers.length).toBeGreaterThan(1); // adminOnly + validateParams + validateBody + handler

    for (const weak of ['Password1', 'Aa123456', 'Admin123', '123456', '']) {
      updateCalls = [];
      const req = {
        params: { id: '42' },
        body: { password: weak },
        user: { id: 1, username: 'admin_tester' },
        ip: '127.0.0.1',
      };
      let statusCode = null;
      let jsonBody = null;
      const res = {
        status(code) {
          statusCode = code;
          return this;
        },
        json(body) {
          jsonBody = body;
          return this;
        },
      };
      const next = jest.fn();
      await finalHandler(req, res, next);
      expect(statusCode).toBe(400);
      expect(jsonBody && jsonBody.code).toBe(400);
      expect(next).not.toHaveBeenCalled();
      expect(updateCalls).toHaveLength(0);
    }
  });
});

describe('P1-09 · 合法强临时密码透传原有更新逻辑', () => {
  const strongPasswords = [
    'Abcdef12!', // 仓库 security-mainline 测试惯用强口令
    'Hse@2026Test', // 仓库 users-auth-closure 测试惯用强口令
    'NewPass2026', // 满足 schema（8+大小写+数字，无特殊字符）的合法口令
    'K9m2Qx7Lp4', // 10 位高熵字母数字
  ];

  test.each(strongPasswords)('强临时密码 %s 通过校验、bcrypt 哈希后 UPDATE 并写审计', async (password) => {
    const res = await postReset(42, { password });
    expect(res.status).toBe(200);
    expect(res.body.code).toBe(0);
    expect(updateCalls).toHaveLength(1);

    const { sql, params } = updateCalls[0];
    expect(sql).toContain('UPDATE users SET password_hash = $1');
    expect(params).toHaveLength(2);
    expect(typeof params[0]).toBe('string');
    expect(params[0]).not.toBe(password); // 存哈希而非明文
    expect(params[0]).toMatch(/^\$2[aby]\$/);
    expect(Number(params[1])).toBe(42);

    expect(auditLog).toHaveBeenCalledTimes(1);
    expect(auditLog.mock.calls[0][0]).toMatchObject({
      action: 'reset_password',
      module: 'users',
      userId: ADMIN_USER.id,
    });

    // 不触碰会话吊销 / token 黑名单写入
    const blacklistWrites = allSqlCalls.filter((c) => /INSERT\s+INTO\s+token_blacklist/i.test(c.sql));
    expect(blacklistWrites).toHaveLength(0);
  });

  test('目标用户不存在时保持原有 404 语义且不写重置成功审计', async () => {
    updateResultRows = [];
    const res = await postReset(9999, { password: 'Abcdef12!' });
    expect(res.status).toBe(404);
    expect(auditLog).not.toHaveBeenCalled();
  });

  test('不修改 users.js 其它鉴权边界：启停路由仍为 PATCH 且拒绝字符串 status（布尔门禁原样保留）', async () => {
    const res = await request(app)
      .patch('/api/core/users/42/status')
      .set('Authorization', `Bearer ${tokenFor(ADMIN_USER)}`)
      .send({ status: 'active' });
    expect(res.status).toBe(400);
    expect(mockPoolConnect).not.toHaveBeenCalled(); // 在开启事务前即拒绝非布尔 status
  });
});
