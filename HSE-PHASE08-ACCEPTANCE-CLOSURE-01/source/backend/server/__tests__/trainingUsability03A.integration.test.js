/**
 * 培训—考核闭环 USABILITY-03 A 线 —— 集成测试（真实 Express 路由 + 隔离库）
 *
 * 门控：ALLOW_INTEGRATION_TESTS=true / NODE_ENV=test / DB_NAME 以 test_ 开头。
 * 隔离库：test_hse_usa3_a（不连生产库）。
 *
 * 覆盖：
 *  1. 计划创建（planNo/planHours 落库）
 *  2. 培训记录新增 → 按 trainingPlanId 服务端过滤可查 → 详情可读 → 更新 → 再次读取保持
 *  3. 无关联记录的计划返回空列表（total=0）
 *  4. 角色边界：production 可写、viewer 只读（写 403）
 *  5. QA3A- 前缀数据清理与零残留
 */
const request = require('supertest');
const express = require('express');
const db = require('../config/db');
const { pool } = db;
const { authMiddleware, generateAccessToken } = require('../middleware/auth');

const PREFIX = 'QA3A-';

let app;
let adminToken;
let productionToken;
let viewerToken;
let planId;
let emptyPlanId;
let recordId;
let employeeId;

function buildApp() {
  const instance = express();
  instance.use(express.json());
  instance.use(authMiddleware);
  instance.use('/api/training', require('../routes/training'));
  return instance;
}

async function counts() {
  const r = await pool.query(`
    SELECT
      (SELECT count(*)::int FROM training_plans) AS plans,
      (SELECT count(*)::int FROM training_records) AS records
  `);
  return r.rows[0];
}

async function cleanupPrefix() {
  const before = await counts();
  const planIds = '(SELECT id FROM training_plans WHERE title LIKE $1)';
  await pool.query(
    `DELETE FROM training_records WHERE training_plan_id IN ${planIds} OR name LIKE $1`,
    [`${PREFIX}%`],
  );
  await pool.query('DELETE FROM training_plans WHERE title LIKE $1', [`${PREFIX}%`]);
  const after = await counts();
  return { before, after };
}

async function residual() {
  const r = await pool.query(`
    SELECT
      (SELECT count(*)::int FROM training_plans WHERE title LIKE $1) AS plans,
      (SELECT count(*)::int FROM training_records WHERE name LIKE $1) AS records
  `, [`${PREFIX}%`]);
  return r.rows[0];
}

function expectSuccess(res) {
  expect(res.status).toBe(200);
  expect(res.body.success).toBe(true);
  return res.body.data;
}

function tokenFor(user) {
  return generateAccessToken({
    id: user.id,
    username: user.username,
    role: user.role,
    realName: user.real_name,
  });
}

beforeAll(async () => {
  await db.testConnection();
  expect(db.isConnected()).toBe(true);
  const dbName = (await pool.query('SELECT current_database() AS db')).rows[0].db;
  expect(dbName).toMatch(/^test_/);
  expect(dbName).toBe(process.env.DB_NAME || 'test_hse_usa3_a');

  const users = (await pool.query(
    "SELECT id, username, role, real_name FROM users WHERE username IN ('qa_admin','qa_prod_s','qa_viewer') AND is_active = true",
  )).rows;
  const admin = users.find((u) => u.username === 'qa_admin');
  const production = users.find((u) => u.username === 'qa_prod_s');
  const viewer = users.find((u) => u.username === 'qa_viewer');
  expect(admin).toBeDefined();
  expect(production).toBeDefined();
  expect(viewer).toBeDefined();
  adminToken = tokenFor(admin);
  productionToken = tokenFor(production);
  viewerToken = tokenFor(viewer);

  const emp = (await pool.query('SELECT id FROM employee WHERE is_deleted = false ORDER BY id LIMIT 1')).rows[0];
  expect(emp).toBeDefined();
  employeeId = Number(emp.id);

  app = buildApp();
  const { after } = await cleanupPrefix();
  console.log('[QA3A][beforeAll] rowCount after pre-clean:', JSON.stringify(after));
  expect((await residual()).plans).toBe(0);
});

afterAll(async () => {
  const { before, after } = await cleanupPrefix();
  console.log('[QA3A][afterAll] rowCount before clean:', JSON.stringify(before), 'after clean:', JSON.stringify(after));
  const r = await residual();
  expect(r.plans).toBe(0);
  expect(r.records).toBe(0);
  await pool.end();
});

describe('计划 → 培训实施记录 → 回读闭环', () => {
  test('创建计划落库 planNo/planHours', async () => {
    const plan = expectSuccess(
      await request(app)
        .post('/api/training/plans')
        .set('Authorization', `Bearer ${adminToken}`)
        .send({
          title: `${PREFIX}安全培训计划`,
          planType: 'annual',
          trainingType: 'HSE',
          targetAudience: '一线员工',
          startDate: '2026-12-01',
          endDate: '2026-12-31',
          planNo: `${PREFIX}01`,
          planHours: 3.5,
          content: `${PREFIX}培训内容`,
        }),
    );
    planId = Number(plan.id);
    expect(plan.planNo).toBe(`${PREFIX}01`);
    expect(Number(plan.planHours)).toBe(3.5);
  });

  test('无关联记录的计划按 trainingPlanId 查询返回空列表', async () => {
    const emptyPlan = expectSuccess(
      await request(app)
        .post('/api/training/plans')
        .set('Authorization', `Bearer ${adminToken}`)
        .send({
          title: `${PREFIX}空计划`,
          planType: 'special',
          trainingType: 'HSE',
          targetAudience: '管理人员',
          startDate: '2026-12-01',
          endDate: '2026-12-31',
        }),
    );
    emptyPlanId = Number(emptyPlan.id);

    const list = expectSuccess(
      await request(app)
        .get(`/api/training/records?trainingPlanId=${emptyPlanId}&pageSize=50`)
        .set('Authorization', `Bearer ${adminToken}`),
    );
    expect(list.total).toBe(0);
    expect(list.list).toHaveLength(0);
  });

  test('新增参训记录 → 列表/详情回读 → 编辑后刷新保持', async () => {
    const created = expectSuccess(
      await request(app)
        .post('/api/training/records')
        .set('Authorization', `Bearer ${adminToken}`)
        .send({
          name: `${PREFIX}参训人甲`,
          dept: `${PREFIX}测试部`,
          position: '操作工',
          training_type: 'HSE',
          training_date: '2026-12-02',
          duration_minutes: 90,
          content: `${PREFIX}培训内容`,
          result: '不合格',
          score: 55,
          trainer: `${PREFIX}讲师`,
          training_plan_id: planId,
        }),
    );
    recordId = Number(created.id);
    expect(Number(created.trainingPlanId)).toBe(planId);
    expect(created.result).toBe('不合格');
    expect(Number(created.durationMinutes)).toBe(90);

    // 服务端过滤（不是前端当前页数组过滤）
    const filtered = expectSuccess(
      await request(app)
        .get(`/api/training/records?trainingPlanId=${planId}&pageSize=50`)
        .set('Authorization', `Bearer ${adminToken}`),
    );
    expect(filtered.total).toBe(1);
    expect(filtered.list).toHaveLength(1);
    expect(Number(filtered.list[0].id)).toBe(recordId);
    expect(filtered.list[0].name).toBe(`${PREFIX}参训人甲`);

    // 详情重新 GET
    const detail = expectSuccess(
      await request(app)
        .get(`/api/training/records/${recordId}`)
        .set('Authorization', `Bearer ${adminToken}`),
    );
    expect(detail.result).toBe('不合格');
    expect(detail.score).toBe(55);

    // 编辑后再次读取（模拟刷新）
    expectSuccess(
      await request(app)
        .put(`/api/training/records/${recordId}`)
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ result: '合格', score: 88, duration_minutes: 120 }),
    );

    const reread = expectSuccess(
      await request(app)
        .get(`/api/training/records/${recordId}`)
        .set('Authorization', `Bearer ${adminToken}`),
    );
    expect(reread.result).toBe('合格');
    expect(reread.score).toBe(88);
    expect(Number(reread.durationMinutes)).toBe(120);

    const refreshedList = expectSuccess(
      await request(app)
        .get(`/api/training/records?trainingPlanId=${planId}&pageSize=50`)
        .set('Authorization', `Bearer ${adminToken}`),
    );
    expect(refreshedList.total).toBe(1);
    expect(refreshedList.list[0].result).toBe('合格');
  });

  test('生产执行角色可写参训记录；未填写结果不伪造为合格', async () => {
    const created = expectSuccess(
      await request(app)
        .post('/api/training/records')
        .set('Authorization', `Bearer ${productionToken}`)
        .send({
          name: `${PREFIX}参训人乙`,
          training_type: 'HSE',
          training_date: '2026-12-02',
          training_plan_id: planId,
        }),
    );
    expect(created.id).toBeDefined();
    expect(created.result).toBe('');

    const filtered = expectSuccess(
      await request(app)
        .get(`/api/training/records?trainingPlanId=${planId}&pageSize=50`)
        .set('Authorization', `Bearer ${productionToken}`),
    );
    expect(filtered.total).toBe(2);
    const row = filtered.list.find((r) => Number(r.id) === Number(created.id));
    expect(row.result).toBe('');
    expect(row.durationMinutes).toBeNull();
  });

  test('viewer 只读：写接口 403，读接口 200', async () => {
    const forbidden = await request(app)
      .post('/api/training/records')
      .set('Authorization', `Bearer ${viewerToken}`)
      .send({ name: `${PREFIX}越权写入`, training_type: 'HSE' });
    expect(forbidden.status).toBe(403);

    const readable = await request(app)
      .get(`/api/training/records?trainingPlanId=${planId}`)
      .set('Authorization', `Bearer ${viewerToken}`);
    expect(readable.status).toBe(200);
    expect(readable.body.success).toBe(true);
  });
});
