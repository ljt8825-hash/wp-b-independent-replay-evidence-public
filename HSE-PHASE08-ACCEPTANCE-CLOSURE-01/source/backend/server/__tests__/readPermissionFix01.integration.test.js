/**
 * HSE-DESKTOP-OVERALL-RUNNABLE-CANDIDATE-01-FIX-01
 * 读取权限闭环（审计日志 / 事故模块 / 培训计划）—— 集成测试
 *
 * 仅由 jest.integration.config.js 收集（ALLOW_INTEGRATION_TESTS 门控 + 隔离库命名校验）。
 * 真实挂载路由并通过 HTTP 调用，不做单一权限函数单测。
 *
 * 覆盖：
 *   A. 审计日志 5 类 GET：admin 200；hse_manager / production / viewer 403 且无业务数据
 *   B. 事故模块全部 GET（列表/统计/未结案/导出/团队人员/详情/整改/调查/附件/版本）：
 *      admin / hse_manager 200；production / viewer 403 且无业务数据；导出既有保护未削弱
 *   C. 培训计划 GET /plans、/plans/:id：admin / hse_manager 200；production / viewer 403；
 *      production 原有培训记录执行（读+写）继续可用；viewer 培训记录只读范围不扩大
 */
const request = require('supertest');
const express = require('express');
const db = require('../config/db');
const { pool } = db;
const { authMiddleware } = require('../middleware/auth');

const PREFIX = 'RDFIX01-';

let app;
const tokens = {};
let accidentId;
let planId;

function buildApp() {
  const instance = express();
  instance.use(express.json());
  instance.use('/api/auth', require('../routes/auth'));
  instance.use('/api', authMiddleware);
  instance.use('/api/hse/audit', require('../routes/audit'));
  instance.use('/api/accidents', require('../routes/accidents'));
  instance.use('/api/training', require('../routes/training'));
  return instance;
}

async function login(username, password = 'Hse@2026Test') {
  const res = await request(app).post('/api/auth/login').send({ username, password });
  expect(res.status).toBe(200);
  expect(res.body.success).toBe(true);
  return `Bearer ${res.body.data.token}`;
}

function expectDenied(res, label) {
  expect({ label, status: res.status }).toEqual({ label, status: 403 });
  expect(res.body.code).toBe(403);
  // 未授权响应不得携带任何业务数据字段
  expect(res.body.data).toBeUndefined();
  expect(res.body.success).toBe(false);
}

async function cleanup() {
  const accidentIds = '(SELECT id FROM accidents WHERE description LIKE $1)';
  await pool.query(`DELETE FROM accident_investigations WHERE accident_id IN ${accidentIds}`, [`${PREFIX}%`]);
  await pool.query(`DELETE FROM accident_rectifications WHERE accident_id IN ${accidentIds}`, [`${PREFIX}%`]);
  await pool.query(`DELETE FROM accident_versions WHERE accident_id IN ${accidentIds}`, [`${PREFIX}%`]);
  await pool.query(`DELETE FROM accident_attachments WHERE accident_id IN ${accidentIds}`, [`${PREFIX}%`]);
  await pool.query('DELETE FROM accidents WHERE description LIKE $1', [`${PREFIX}%`]);
  await pool.query('DELETE FROM training_plans WHERE title LIKE $1', [`${PREFIX}%`]);
  await pool.query('DELETE FROM training_records WHERE name LIKE $1', [`${PREFIX}%`]);
}

beforeAll(async () => {
  await db.testConnection();
  const dbName = (await pool.query('SELECT current_database() AS name')).rows[0].name;
  expect(/^test_/.test(dbName)).toBe(true);
  expect(dbName).not.toBe('safety_dashboard');

  app = buildApp();
  await cleanup();

  tokens.admin = await login('qa_admin');
  tokens.hse = await login('qa_hse');
  tokens.prod = await login('qa_prod_s');
  tokens.viewer = await login('qa_viewer');

  // 事故读取类用例所需的真实记录（admin 创建，走真实业务路由）
  const created = await request(app)
    .post('/api/accidents')
    .set({ Authorization: tokens.admin })
    .send({
      accident_date: '2026-12-01',
      description: `${PREFIX}读取权限测试事故`,
      level: '一般',
      status: '处理中',
    });
  expect(created.status).toBe(200);
  expect(created.body.success).toBe(true);
  accidentId = created.body.data.id;

  // 培训计划读取类用例所需的真实记录（admin 创建，走真实业务路由）
  const plan = await request(app)
    .post('/api/training/plans')
    .set({ Authorization: tokens.admin })
    .send({
      title: `${PREFIX}读取权限测试培训计划`,
      planType: 'annual',
      trainingType: 'HSE',
      targetAudience: '全员',
      startDate: '2026-12-01',
      endDate: '2026-12-05',
    });
  expect(plan.status).toBe(200);
  planId = plan.body.data.id;
  expect(planId).toBeTruthy();
});

afterAll(async () => {
  await cleanup();
  const left = await pool.query(
    'SELECT (SELECT count(*)::int FROM accidents WHERE description LIKE $1) AS accidents, (SELECT count(*)::int FROM training_plans WHERE title LIKE $1) AS plans',
    [`${PREFIX}%`],
  );
  expect(left.rows[0]).toEqual({ accidents: 0, plans: 0 });
  await pool.end();
});

// =====================================================================================
// A. 审计日志：admin 可读；hse_manager / production / viewer 一律 403
// =====================================================================================
const AUDIT_PATHS = [
  ['logs', '/api/hse/audit/logs'],
  ['stats', '/api/hse/audit/stats'],
  ['export', '/api/hse/audit/export'],
  ['operators', '/api/hse/audit/operators'],
  ['action-types', '/api/hse/audit/action-types'],
];

describe('A. 审计日志读取权限', () => {
  test('admin：5 类读取接口全部 200', async () => {
    for (const [label, p] of AUDIT_PATHS) {
      const res = await request(app).get(p).set({ Authorization: tokens.admin });
      expect({ label, status: res.status }).toEqual({ label, status: 200 });
      expect(res.body.success).toBe(true);
      expect(res.body.data).toBeDefined();
    }
  });

  test('hse_manager：5 类读取接口全部 403，且不返回审计日志数据', async () => {
    for (const [label, p] of AUDIT_PATHS) {
      const res = await request(app).get(p).set({ Authorization: tokens.hse });
      expectDenied(res, `hse_manager ${label}`);
    }
  });

  test('production：5 类读取接口全部 403，且不返回审计日志数据', async () => {
    for (const [label, p] of AUDIT_PATHS) {
      const res = await request(app).get(p).set({ Authorization: tokens.prod });
      expectDenied(res, `production ${label}`);
    }
  });

  test('viewer：5 类读取接口全部 403，且不返回审计日志数据', async () => {
    for (const [label, p] of AUDIT_PATHS) {
      const res = await request(app).get(p).set({ Authorization: tokens.viewer });
      expectDenied(res, `viewer ${label}`);
    }
  });
});

// =====================================================================================
// B. 事故模块全部 GET：admin / hse_manager 可读；production / viewer 一律 403
// =====================================================================================
const ACCIDENT_READS = [
  ['列表', '/api/accidents'],
  ['统计 all', '/api/accidents/stats/all'],
  ['统计 yearly', '/api/accidents/stats/yearly'],
  ['未结案统计', '/api/accidents/unsettled'],
  ['统计 legacy', '/api/accidents/stats'],
  ['导出', '/api/accidents/export'],
  ['团队查询', '/api/accidents/teams'],
  ['人员查询', '/api/accidents/personnel-search?keyword=%E6%B5%8B%E8%AF%95'],
  ['班组建议', '/api/accidents/suggest-team'],
  ['类别性质', '/api/accidents/category-nature'],
  ['当事人建议', '/api/accidents/suggest-party'],
  ['详情', () => `/api/accidents/${accidentId}`],
  ['整改措施', () => `/api/accidents/${accidentId}/rectifications`],
  ['调查记录', () => `/api/accidents/${accidentId}/investigations`],
  ['附件', () => `/api/accidents/${accidentId}/attachments`],
  ['版本', () => `/api/accidents/${accidentId}/versions`],
];

function accidentPath(p) {
  return typeof p === 'function' ? p() : p;
}

describe('B. 事故模块读取权限', () => {
  test('admin：全部事故 GET 接口 200（含导出）', async () => {
    for (const [label, p] of ACCIDENT_READS) {
      const res = await request(app).get(accidentPath(p)).set({ Authorization: tokens.admin });
      expect({ label, status: res.status }).toEqual({ label, status: 200 });
    }
  });

  test('hse_manager：全部事故 GET 接口 200（含导出，既有保护未削弱）', async () => {
    for (const [label, p] of ACCIDENT_READS) {
      const res = await request(app).get(accidentPath(p)).set({ Authorization: tokens.hse });
      expect({ label, status: res.status }).toEqual({ label, status: 200 });
    }
  });

  test('production：全部事故 GET 接口 403，且不返回事故业务数据', async () => {
    for (const [label, p] of ACCIDENT_READS) {
      const res = await request(app).get(accidentPath(p)).set({ Authorization: tokens.prod });
      expectDenied(res, `production ${label}`);
    }
  });

  test('viewer：全部事故 GET 接口 403，且不返回事故业务数据', async () => {
    for (const [label, p] of ACCIDENT_READS) {
      const res = await request(app).get(accidentPath(p)).set({ Authorization: tokens.viewer });
      expectDenied(res, `viewer ${label}`);
    }
  });

  test('事故写入与结案守卫保持原样：production 结案 403，admin 详情仍含测试事故', async () => {
    const close = await request(app)
      .post(`/api/accidents/${accidentId}/close`)
      .set({ Authorization: tokens.prod })
      .send({});
    expect(close.status).toBe(403);

    const detail = await request(app)
      .get(`/api/accidents/${accidentId}`)
      .set({ Authorization: tokens.admin });
    expect(detail.status).toBe(200);
    expect(JSON.stringify(detail.body)).toContain(`${PREFIX}读取权限测试事故`);
  });
});

// =====================================================================================
// C. 培训计划读取权限（production 培训记录业务不受影响）
// =====================================================================================
describe('C. 培训计划读取权限', () => {
  test('admin / hse_manager：GET /plans 与 /plans/:id 均 200', async () => {
    for (const token of [tokens.admin, tokens.hse]) {
      const list = await request(app).get('/api/training/plans').set({ Authorization: token });
      expect(list.status).toBe(200);
      const detail = await request(app).get(`/api/training/plans/${planId}`).set({ Authorization: token });
      expect(detail.status).toBe(200);
    }
  });

  test('production / viewer：GET /plans 与 /plans/:id 均 403', async () => {
    for (const token of [tokens.prod, tokens.viewer]) {
      const list = await request(app).get('/api/training/plans').set({ Authorization: token });
      expectDenied(list, 'training plans list');
      const detail = await request(app).get(`/api/training/plans/${planId}`).set({ Authorization: token });
      expectDenied(detail, 'training plans detail');
    }
  });

  test('production 原有培训记录业务继续可用：读列表 200、写参训记录成功', async () => {
    const list = await request(app).get('/api/training/records').set({ Authorization: tokens.prod });
    expect(list.status).toBe(200);

    const created = await request(app)
      .post('/api/training/records')
      .set({ Authorization: tokens.prod })
      .send({
        name: `${PREFIX}production参训人`,
        training_type: 'HSE',
        training_date: '2026-12-01',
      });
    expect(created.status).toBe(200);
    expect(created.body.success).toBe(true);
  });

  test('viewer 原有只读范围不扩大：培训记录读取 200，培训计划 403', async () => {
    const records = await request(app).get('/api/training/records').set({ Authorization: tokens.viewer });
    expect(records.status).toBe(200);

    const plans = await request(app).get('/api/training/plans').set({ Authorization: tokens.viewer });
    expectDenied(plans, 'viewer training plans');
  });

  test('未登录：三类读取接口均为 401', async () => {
    for (const p of ['/api/hse/audit/logs', '/api/accidents', '/api/training/plans']) {
      const res = await request(app).get(p);
      expect(res.status).toBe(401);
    }
  });
});
