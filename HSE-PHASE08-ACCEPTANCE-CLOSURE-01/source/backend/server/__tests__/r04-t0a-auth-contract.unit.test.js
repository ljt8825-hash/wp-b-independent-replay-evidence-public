/**
 * R04-T0A WP-A/WP-B/WP-E 认证登出吊销与后端权限权威单元测试（全 mock，零真实数据库连接）。
 *
 * 覆盖：
 * - POST /api/auth/logout 同时吊销 access jti 与同用户 refresh jti；
 * - 跨用户 refreshToken、伪造/错误类型 refreshToken 不被连带拉黑（仅吊销当前 access jti）；
 * - refresh jti 写入黑名单失败返回 500，绝不伪装登出成功；
 * - 未认证/伪造角色访问受保护业务接口被后端拦截，后端以 DB 最新 role 判定权限（viewer 403，无权限服务不执行）；
 * - 具备权限的后端角色返回 HTTP 201（与前端 WP-B 2xx 判定对应）。
 */
'use strict';

jest.mock('../config/db', () => ({
  pool: { query: jest.fn(), connect: jest.fn() },
  isConnected: () => false,
  testConnection: jest.fn(),
}));

jest.mock('../routes/audit', () => ({
  auditLog: jest.fn().mockResolvedValue(undefined),
}));

jest.mock('../services/activityService', () => ({
  createActivityWithOutbox: jest.fn(),
}));

jest.mock('../middleware/auth', () => {
  const actual = jest.requireActual('../middleware/auth');
  return {
    ...actual,
    blacklistToken: jest.fn().mockResolvedValue(undefined),
  };
});

const express = require('express');
const jwt = require('jsonwebtoken');
const request = require('supertest');
const { pool } = require('../config/db');
const { blacklistToken, authMiddleware } = require('../middleware/auth');
const { createActivityWithOutbox } = require('../services/activityService');
const authRoutes = require('../routes/auth');
const activitiesRouter = require('../routes/mobileV1Activities');

function signAccess(payload, options = {}) {
  return jwt.sign({ type: 'access', ...payload }, process.env.JWT_SECRET, {
    expiresIn: '1h',
    jwtid: 'acc-jti-' + Math.random().toString(36).slice(2),
    ...options,
  });
}

function signRefresh(payload, options = {}) {
  return jwt.sign({ type: 'refresh', ...payload }, process.env.JWT_REFRESH_SECRET, {
    expiresIn: '7d',
    jwtid: 'ref-jti-' + Math.random().toString(36).slice(2),
    ...options,
  });
}

function decodeJti(token) {
  return jwt.decode(token).jti;
}

describe('R04-T0A 登出服务端吊销（access + refresh jti）', () => {
  let app;

  beforeEach(() => {
    jest.clearAllMocks();
    pool.query.mockReset().mockResolvedValue({ rows: [] });
    blacklistToken.mockResolvedValue(undefined);

    app = express();
    app.use(express.json());
    app.use('/api', authMiddleware);
    app.use('/api/auth', authRoutes);
    app.use('/api/mobile/v1/activities', activitiesRouter);
  });

  test('有效 access + 同用户 refresh：两者 jti 均写入黑名单并返回 200', async () => {
    const access = signAccess({ id: 101, username: 'u101', role: 'grid_inspector' });
    const refresh = signRefresh({ id: 101, username: 'u101', role: 'grid_inspector' });

    const res = await request(app)
      .post('/api/auth/logout')
      .set('Authorization', 'Bearer ' + access)
      .send({ refreshToken: refresh });

    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(blacklistToken).toHaveBeenCalledTimes(2);
    const calls = blacklistToken.mock.calls.map((c) => [c[0], c[1]]);
    expect(calls).toContainEqual([decodeJti(access), 101]);
    expect(calls).toContainEqual([decodeJti(refresh), 101]);
  });

  test('body.refreshToken 属于其他用户：不连带拉黑他人 refresh jti，仅吊销当前 access jti', async () => {
    const access = signAccess({ id: 101, username: 'u101', role: 'grid_inspector' });
    const otherRefresh = signRefresh({ id: 202, username: 'u202', role: 'admin' });

    const res = await request(app)
      .post('/api/auth/logout')
      .set('Authorization', 'Bearer ' + access)
      .send({ refreshToken: otherRefresh });

    expect(res.status).toBe(200);
    expect(blacklistToken).toHaveBeenCalledTimes(1);
    expect(blacklistToken.mock.calls[0][0]).toBe(decodeJti(access));
    expect(blacklistToken.mock.calls[0][1]).toBe(101);
  });

  test('body.refreshToken 签名无效或 type 不是 refresh：忽略并仅吊销 access jti，保持兼容', async () => {
    const access = signAccess({ id: 101, username: 'u101', role: 'grid_inspector' });
    const wrongType = signAccess({ id: 101, username: 'u101', role: 'grid_inspector' });

    const r1 = await request(app)
      .post('/api/auth/logout')
      .set('Authorization', 'Bearer ' + access)
      .send({ refreshToken: 'not.a.jwt' });
    const r2 = await request(app)
      .post('/api/auth/logout')
      .set('Authorization', 'Bearer ' + access)
      .send({ refreshToken: wrongType });

    expect(r1.status).toBe(200);
    expect(r2.status).toBe(200);
    expect(blacklistToken).toHaveBeenCalledTimes(2);
    expect(blacklistToken.mock.calls[0][0]).toBe(decodeJti(access));
    expect(blacklistToken.mock.calls[1][0]).toBe(decodeJti(access));
  });

  test('不传 body.refreshToken：保持既有协议只吊销 access jti 且返回 200', async () => {
    const access = signAccess({ id: 101, username: 'u101', role: 'grid_inspector' });
    const res = await request(app)
      .post('/api/auth/logout')
      .set('Authorization', 'Bearer ' + access)
      .send({});

    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(blacklistToken).toHaveBeenCalledTimes(1);
  });

  test('refresh jti 写入黑名单持久化失败：返回 500 success:false，不伪装登出成功', async () => {
    const access = signAccess({ id: 101, username: 'u101', role: 'grid_inspector' });
    const refresh = signRefresh({ id: 101, username: 'u101', role: 'grid_inspector' });
    blacklistToken
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error('token_blacklist insert failed'));

    const res = await request(app)
      .post('/api/auth/logout')
      .set('Authorization', 'Bearer ' + access)
      .send({ refreshToken: refresh });

    expect(res.status).toBe(500);
    expect(res.body.success).toBe(false);
  });
});

describe('R04-T0A 权限最终由后端验证（WP-E #8）', () => {
  let app;

  beforeEach(() => {
    jest.clearAllMocks();
    pool.query.mockReset();
    blacklistToken.mockResolvedValue(undefined);

    app = express();
    app.use(express.json());
    app.use('/api', authMiddleware);
    // 模拟 mobileV1.js 中已生效的 mobileAuthGuard 注入的 req.actor（其守卫本身由既有 PG/单测覆盖）
    app.use('/api/mobile/v1/activities', (req, _res, next) => {
      req.actor = { userId: req.user && req.user.id, employeeId: 9000, role: req.user && req.user.role };
      next();
    }, activitiesRouter);
  });

  test('匿名无 Token 访问受保护 v1 业务接口返回 401，业务服务不执行', async () => {
    const res = await request(app).post('/api/mobile/v1/activities').send({ activityKind: 'monthly_training' });
    expect(res.status).toBe(401);
    expect(res.body.success).toBe(false);
    expect(createActivityWithOutbox).not.toHaveBeenCalled();
  });

  test('JWT 伪造 role:admin 但 DB 当前角色为 viewer：authMiddleware 采用库中角色，返回 403 FORBIDDEN 且不执行服务', async () => {
    const forgedRoleToken = signAccess({ id: 303, username: 'u303', role: 'admin' });
    // authMiddleware 受保护路径：1) 黑名单查询 2) users 表角色查询
    pool.query
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [{ id: 303, username: 'u303', role: 'viewer', real_name: '普通用户', is_active: true }] });

    const res = await request(app)
      .post('/api/mobile/v1/activities')
      .set('Authorization', 'Bearer ' + forgedRoleToken)
      .send({ activityKind: 'monthly_training' });

    expect(res.status).toBe(403);
    expect(res.body.success).toBe(false);
    expect(res.body.errorCode).toBe('FORBIDDEN');
    expect(createActivityWithOutbox).not.toHaveBeenCalled();
  });

  test('后端库中角色具备权限（township_manager）：进入业务服务并返回 HTTP 201', async () => {
    const access = signAccess({ id: 304, username: 'u304', role: 'township_manager' });
    pool.query
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [{ id: 304, username: 'u304', role: 'township_manager', real_name: '乡镇负责人', is_active: true }] });
    createActivityWithOutbox.mockResolvedValueOnce({ id: 9001, clientRequestId: 'crid_ok_1' });

    const res = await request(app)
      .post('/api/mobile/v1/activities')
      .set('Authorization', 'Bearer ' + access)
      .send({ activityKind: 'monthly_training', clientRequestId: 'crid_ok_1' });

    expect(res.status).toBe(201);
    expect(res.body.success).toBe(true);
    expect(res.body.data).toEqual({ id: 9001, clientRequestId: 'crid_ok_1' });
    expect(createActivityWithOutbox).toHaveBeenCalledTimes(1);
  });
});
