/**
 * 培训统计 FIX-01 集成测试（HSE-DESKTOP-PARALLEL-BUSINESS-CLOSURE-02-FIX-01 / B 线）
 *
 * 仅由 jest.integration.config.js 收集（fail-closed 门控 + 隔离库）。
 * 目标库固定：test_hse_business_integration_02（整合候选隔离库，禁止 safety_dashboard）。
 *
 * 覆盖 B-FIX-01/02：
 *  - 数据库模式统计字段完整
 *  - 同一员工多条记录去重
 *  - 同一计划多人参训
 *  - 无计划记录按 (员工, 日期, 类型) 去重
 *  - 已完成计划无参训记录 ≠ 已实施计划
 *  - API 统计 = SQL 口径
 */
const request = require('supertest');
const express = require('express');
const db = require('../config/db');
const { pool } = db;
const { authMiddleware, generateAccessToken } = require('../middleware/auth');

const DB_EXPECTED = 'test_hse_business_integration_02';
const PREFIX = 'TFIX01-INT-';

let app;
let adminToken;
let emp1;
let emp2;
let emp3;

function buildApp() {
  const instance = express();
  instance.use(express.json());
  instance.use(authMiddleware);
  instance.use('/api/training', require('../routes/training'));
  return instance;
}

async function getStats() {
  const res = await request(app).get('/api/training/stats').set('Authorization', `Bearer ${adminToken}`);
  expect(res.status).toBe(200);
  expect(res.body.success).toBe(true);
  return res.body.data;
}

async function insertPlan(status, type, titleSuffix) {
  const r = await pool.query(
    `INSERT INTO training_plans (title, training_type, start_date, end_date, status, is_deleted)
     VALUES ($1, $2, '2026-01-01', '2026-12-31', $3, false) RETURNING id`,
    [`${PREFIX}${titleSuffix}`, type, status],
  );
  return Number(r.rows[0].id);
}

async function insertRecord({ employeeId, planId = null, type, date = '2099-01-01', result = '合格' }) {
  const r = await pool.query(
    `INSERT INTO training_records
       (name, training_type, training_date, employee_id, training_plan_id, dept, duration_minutes, result, is_deleted)
     VALUES ($1, $2, $3, $4, $5, 'AFIX-测试部', 60, $6, false) RETURNING id`,
    [`${PREFIX}记录`, type, date, employeeId, planId, result],
  );
  return Number(r.rows[0].id);
}

async function cleanupPrefix() {
  const before = (await pool.query(`
    SELECT (SELECT count(*)::int FROM training_plans) AS plans,
           (SELECT count(*)::int FROM training_records) AS records
  `)).rows[0];
  await pool.query('DELETE FROM training_records WHERE name LIKE $1', [`${PREFIX}%`]);
  await pool.query('DELETE FROM training_plans WHERE title LIKE $1', [`${PREFIX}%`]);
  const after = (await pool.query(`
    SELECT (SELECT count(*)::int FROM training_plans) AS plans,
           (SELECT count(*)::int FROM training_records) AS records
  `)).rows[0];
  return { before, after };
}

async function residual() {
  const r = await pool.query(`
    SELECT (SELECT count(*)::int FROM training_plans WHERE title LIKE $1) AS plans,
           (SELECT count(*)::int FROM training_records WHERE name LIKE $1) AS records
  `, [`${PREFIX}%`]);
  return r.rows[0];
}

beforeAll(async () => {
  await db.testConnection();
  expect(db.isConnected()).toBe(true);
  const dbName = (await pool.query('SELECT current_database() AS db')).rows[0].db;
  expect(dbName).toBe(DB_EXPECTED);

  const admin = (await pool.query(
    "SELECT id, username, role, real_name FROM users WHERE role = 'admin' AND is_active = true ORDER BY id LIMIT 1",
  )).rows[0];
  expect(admin).toBeDefined();
  adminToken = generateAccessToken({ id: admin.id, username: admin.username, role: admin.role, realName: admin.real_name });

  const emps = (await pool.query('SELECT id FROM employee WHERE is_deleted = false ORDER BY id LIMIT 3')).rows;
  expect(emps.length).toBe(3);
  emp1 = Number(emps[0].id);
  emp2 = Number(emps[1].id);
  emp3 = Number(emps[2].id);

  app = buildApp();
  const { after } = await cleanupPrefix();
  console.log('[TFIX01][beforeAll] rowCount after pre-clean:', JSON.stringify(after));
  expect((await residual()).plans).toBe(0);
});

afterAll(async () => {
  const { before, after } = await cleanupPrefix();
  console.log('[TFIX01][afterAll] rowCount before clean:', JSON.stringify(before), 'after clean:', JSON.stringify(after));
  const r = await residual();
  expect(r.plans).toBe(0);
  expect(r.records).toBe(0);
  await pool.end();
});

describe('B-FIX-01/02 统计字段与去重语义', () => {
  test('数据库模式字段完整；去重参训人数与记录条数分离；已完成计划无记录不计入已实施', async () => {
    const before = await getStats();
    const fields = [
      'planTotal', 'planImplemented', 'planNotImplemented', 'planInProgress',
      'planCompleted', 'planCancelled', 'planDraft', 'recordCount', 'attendanceCount',
    ];
    fields.forEach((f) => expect(typeof before[f]).toBe('number'));

    const planA = await insertPlan('in_progress', 'AFIX-A', '实施计划');
    const planB = await insertPlan('completed', 'AFIX-B', '已完成未实施计划');

    await insertRecord({ employeeId: emp1, planId: planA, type: 'AFIX-A' });
    await insertRecord({ employeeId: emp1, planId: planA, type: 'AFIX-A' }); // 同员工同计划重复
    await insertRecord({ employeeId: emp2, planId: planA, type: 'AFIX-A' }); // 同一计划多人
    await insertRecord({ employeeId: emp1, planId: null, type: 'AFIX-N' }); // 无计划
    await insertRecord({ employeeId: emp1, planId: null, type: 'AFIX-N' }); // 无计划重复
    await insertRecord({ employeeId: emp3, planId: null, type: 'AFIX-M' }); // 无计划不同类型

    const after = await getStats();

    expect(after.planTotal).toBe(before.planTotal + 2);
    expect(after.planImplemented).toBe(before.planImplemented + 1); // 仅 planA
    expect(after.planNotImplemented).toBe(before.planNotImplemented + 1);
    expect(after.planInProgress).toBe(before.planInProgress + 1);
    expect(after.planCompleted).toBe(before.planCompleted + 1);
    expect(after.recordCount).toBe(before.recordCount + 6);
    expect(after.attendanceCount).toBe(before.attendanceCount + 4);

    // 计划 B（completed，无参训记录）不得被计为已实施
    const implementedIds = (await pool.query(
      'SELECT DISTINCT training_plan_id AS id FROM training_records WHERE is_deleted = false AND training_plan_id IS NOT NULL',
    )).rows.map((r) => Number(r.id));
    expect(implementedIds).toContain(planA);
    expect(implementedIds).not.toContain(planB);

    // API 与 SQL 同源
    const sqlStats = (await pool.query(`
      SELECT
        (SELECT count(*)::int FROM training_plans WHERE is_deleted = false) AS plan_total,
        (SELECT count(DISTINCT training_plan_id)::int FROM training_records
          WHERE is_deleted = false AND training_plan_id IS NOT NULL) AS plan_implemented,
        (SELECT count(*)::int FROM training_records WHERE is_deleted = false) AS record_count,
        (SELECT count(*)::int FROM (
          SELECT DISTINCT COALESCE(training_plan_id, 0) AS plan_key, employee_id,
                 CASE WHEN training_plan_id IS NULL THEN COALESCE(training_date::text, '') ELSE '' END AS day_key,
                 CASE WHEN training_plan_id IS NULL THEN COALESCE(training_type, '') ELSE '' END AS type_key
          FROM training_records WHERE is_deleted = false AND employee_id IS NOT NULL
        ) t) AS attendance_count
    `)).rows[0];
    expect(after.planTotal).toBe(Number(sqlStats.plan_total));
    expect(after.planImplemented).toBe(Number(sqlStats.plan_implemented));
    expect(after.recordCount).toBe(Number(sqlStats.record_count));
    expect(after.attendanceCount).toBe(Number(sqlStats.attendance_count));
  });

  test('同一员工多条无计划记录按 (员工,日期,类型) 只计 1 人', async () => {
    const before = await getStats();
    await insertRecord({ employeeId: emp2, planId: null, type: 'AFIX-DEDUP', date: '2099-02-02' });
    await insertRecord({ employeeId: emp2, planId: null, type: 'AFIX-DEDUP', date: '2099-02-02' });
    await insertRecord({ employeeId: emp2, planId: null, type: 'AFIX-DEDUP', date: '2099-02-02' });
    const after = await getStats();
    expect(after.attendanceCount).toBe(before.attendanceCount + 1);
    expect(after.recordCount).toBe(before.recordCount + 3);
  });
});
