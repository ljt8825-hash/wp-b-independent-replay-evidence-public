/**
 * MAINLINE-01-FIX-01 安环角色生产执行边界专项测试
 *
 * 真实挂载 hse-employee/inspection-center 路由与真实 auth 中间件；
 * 数据库使用 mock（isConnected=false），用于验证角色门禁本身；
 * production 正向业务链由隔离后端真实 API 测试覆盖。
 */
const express = require('express');
const request = require('supertest');
const jwt = require('jsonwebtoken');

jest.mock('../config/db', () => ({
  pool: { query: jest.fn() },
  isConnected: () => false,
}));

const { pool } = require('../config/db');
const { authMiddleware } = require('../middleware/auth');
const inspectionCenterRouter = require('../routes/hse-employee/inspection-center');

let authUser = { id: 1, username: 'admin', role: 'admin', is_active: true };
const writeQueries = [];

function buildApp() {
  const app = express();
  app.use(express.json());
  app.use('/api', authMiddleware);
  app.use('/api/hse/employee', inspectionCenterRouter);
  return app;
}

function tokenFor(role, id = 1) {
  return jwt.sign(
    { id, username: `user-${role}`, role, realName: 'Test', type: 'access', jti: `jti-${role}-${id}` },
    process.env.JWT_SECRET,
    { expiresIn: '1h' },
  );
}

function as(role) {
  authUser = { id: role === 'admin' ? 1 : 2, username: `user-${role}`, role, is_active: true };
  return tokenFor(role, authUser.id);
}

beforeEach(() => {
  writeQueries.length = 0;
  authUser = { id: 1, username: 'admin', role: 'admin', is_active: true };
  pool.query.mockReset();
  pool.query.mockImplementation(async (sql) => {
    const s = String(sql);
    if (/token_blacklist/i.test(s)) return { rows: [] };
    if (/SELECT id, username, role, real_name, is_active FROM users WHERE id = \$1/i.test(s)) {
      return { rows: [authUser] };
    }
    if (/SELECT employee_id FROM users WHERE id = \$1/i.test(s)) return { rows: [{ employee_id: 1001 }] };
    if (/^\s*(INSERT|UPDATE|DELETE)/i.test(s)) {
      writeQueries.push(s);
      return { rows: [{ id: 1 }] };
    }
    return { rows: [] };
  });
});

const app = buildApp();

const EXECUTION_CASES = [
  { name: '创建检查记录', method: 'post', path: '/api/hse/employee/inspection-records', body: { task_id: 10, employee_id: 1001, item_name: 'x', inspection_time: '2026-12-03T10:00:00+08:00' } },
  { name: '批量创建检查记录', method: 'post', path: '/api/hse/employee/inspection-records/batch-create', body: { records: [] } },
  { name: '开始检查任务', method: 'put', path: '/api/hse/employee/inspection-tasks/10/start', body: {} },
  { name: '完成检查任务', method: 'put', path: '/api/hse/employee/inspection-tasks/10/complete', body: {} },
  { name: '提交隐患整改', method: 'put', path: '/api/hse/employee/hazard-records/20/complete', body: { corrective_actions: ['x'] } },
];

describe('生产执行写接口：未登录 401', () => {
  for (const c of EXECUTION_CASES) {
    it(`${c.name} 未登录 401`, async () => {
      const res = await request(app)[c.method](c.path).send(c.body || {});
      expect(res.status).toBe(401);
    });
  }
});

describe('生产执行写接口：hse_manager 403 且无写副作用', () => {
  for (const c of EXECUTION_CASES) {
    it(`${c.name} hse_manager 403`, async () => {
      const res = await request(app)[c.method](c.path)
        .set('Authorization', `Bearer ${as('hse_manager')}`)
        .send(c.body || {});
      expect(res.status).toBe(403);
      expect(res.body.success).toBe(false);
      expect(writeQueries).toEqual([]);
    });
  }
});

describe('生产执行写接口：viewer 与 production 越权 403', () => {
  for (const c of EXECUTION_CASES) {
    it(`${c.name} viewer 403`, async () => {
      const res = await request(app)[c.method](c.path)
        .set('Authorization', `Bearer ${as('viewer')}`)
        .send(c.body || {});
      expect(res.status).toBe(403);
      expect(writeQueries).toEqual([]);
    });
  }
});

describe('admin 保留管理授权（路由可达，不被角色门禁拦截）', () => {
  for (const c of EXECUTION_CASES) {
    it(`${c.name} admin 不被 401/403 拦截`, async () => {
      const res = await request(app)[c.method](c.path)
        .set('Authorization', `Bearer ${as('admin')}`)
        .send(c.body || {});
      expect([401, 403]).not.toContain(res.status);
      expect(writeQueries).toEqual([]);
    });
  }
});

describe('hse_manager 监督与复核权限保留', () => {
  const supervisionCases = [
    { name: '复核隐患', method: 'put', path: '/api/hse/employee/hazard-records/20/review', body: { review_status: 'passed' } },
    { name: '审核检查任务', method: 'put', path: '/api/hse/employee/inspection-tasks/10/approve', body: {} },
    { name: '关闭隐患', method: 'put', path: '/api/hse/employee/hazard-records/20/close', body: {} },
    { name: '查看检查计划', method: 'get', path: '/api/hse/employee/inspection-plans', body: undefined },
  ];
  for (const c of supervisionCases) {
    it(`${c.name} hse_manager 不被 401/403 拦截`, async () => {
      const res = await request(app)[c.method](c.path)
        .set('Authorization', `Bearer ${as('hse_manager')}`)
        .send(c.body || {});
      expect([401, 403]).not.toContain(res.status);
    });
  }
});
