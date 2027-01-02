/**
 * 专项检查统计 FIX-01 集成测试（HSE-DESKTOP-PARALLEL-BUSINESS-CLOSURE-02-FIX-01 / D 线）
 *
 * 仅由 jest.integration.config.js 收集（fail-closed 门控 + 隔离库）。
 * 目标库固定：test_hse_business_integration_02（整合候选隔离库，禁止 safety_dashboard）。
 *
 * 覆盖 D-FIX-01/02/03：
 *  1) 一个隐患只关联一条专项检查记录
 *  2) 同一隐患关联多条专项检查记录（只计 1 个实体）
 *  3) 已软删除隐患仍被历史检查记录引用（从总数与分类同时排除）
 *  4) 未知隐患状态（计入 unclassified，不丢弃）
 *  5) 普通检查关联隐患（不进入专项统计）
 *  6) 专项检查关联隐患（进入统计）
 *  7) 多种隐患状态同时存在
 *  守恒：关联隐患总数 = 整改中 + 已整改 + 已驳回 + 未分类
 *  一致性：API = SQL = 页面数据源
 */
const request = require('supertest');
const express = require('express');
const db = require('../config/db');
const { pool } = db;
const { authMiddleware, generateAccessToken } = require('../middleware/auth');

const DB_EXPECTED = 'test_hse_business_integration_02';
const PREFIX = 'DFIX01-INT-';

let app;
let adminToken;
let employeeId;
let responsibleId;

function buildApp() {
  const instance = express();
  instance.use(express.json());
  instance.use(authMiddleware);
  instance.use('/api/hse/employee', require('../routes/hse-employee/special-inspection'));
  return instance;
}

async function getOverview() {
    const res = await request(app)
    .get('/api/hse/employee/special-inspection/overview')
    .set('Authorization', `Bearer ${adminToken}`);
  expect(res.status).toBe(200);
  expect(res.body.success).toBe(true);
  return res.body.data;
}

async function insertPlan(planType, code) {
  const r = await pool.query(
    `INSERT INTO inspection_plan
       (plan_name, plan_code, plan_type, frequency, start_date, responsible_id,
        is_active, approval_required, ai_analysis_enabled, is_deleted)
     VALUES ($1, $2, $3, 'monthly', '2099-01-01', $4, true, false, false, false)
     RETURNING id`,
    [`${PREFIX}${code}`, `${PREFIX}${code}`, planType, responsibleId],
  );
  return Number(r.rows[0].id);
}

async function insertTask(planId, code) {
  const r = await pool.query(
    `INSERT INTO inspection_task
       (plan_id, task_name, task_code, assignee_id, scheduled_date, status, priority, progress, is_deleted)
     VALUES ($1, $2, $3, $4, '2099-01-02', 'completed', 'normal', 100, false)
     RETURNING id`,
    [planId, `${PREFIX}${code}`, `${PREFIX}${code}`, employeeId],
  );
  return Number(r.rows[0].id);
}

async function insertHazard(code, status, isDeleted = false) {
  const r = await pool.query(
    `INSERT INTO hazard_record
       (hazard_code, employee_id, hazard_level, hazard_category, description,
        responsible_id, deadline_date, status, is_closed, is_deleted, version)
     VALUES ($1, $2, '一般', '其他', $3, $4, '2099-12-31', $5, false, $6, 1)
     RETURNING id`,
    [`${PREFIX}${code}`, employeeId, `${PREFIX}隐患-${code}`, responsibleId, status, isDeleted],
  );
  return Number(r.rows[0].id);
}

async function insertRecord(taskId, planId, hazardId, code) {
  const r = await pool.query(
    `INSERT INTO inspection_record
       (task_id, plan_id, employee_id, inspection_time, item_name, result, is_hazard_detected, hazard_record_id, is_deleted)
     VALUES ($1, $2, $3, NOW(), $4, 'fail', true, $5, false)
     RETURNING id`,
    [taskId, planId, employeeId, `${PREFIX}检查项-${code}`, hazardId],
  );
  return Number(r.rows[0].id);
}

async function cleanupPrefix() {
  const before = (await pool.query(`
    SELECT (SELECT count(*)::int FROM inspection_plan) AS plans,
           (SELECT count(*)::int FROM inspection_task) AS tasks,
           (SELECT count(*)::int FROM inspection_record) AS records,
           (SELECT count(*)::int FROM hazard_record) AS hazards
  `)).rows[0];
  // 删除顺序：record → task → hazard → plan（无 FK，但保持业务顺序）
  const recs = await pool.query(
    `SELECT id FROM inspection_record WHERE item_name LIKE $1`, [`${PREFIX}%`]);
  if (recs.rows.length > 0) {
    await pool.query('DELETE FROM inspection_record WHERE item_name LIKE $1', [`${PREFIX}%`]);
  }
  await pool.query('DELETE FROM inspection_task WHERE task_name LIKE $1', [`${PREFIX}%`]);
  await pool.query('DELETE FROM hazard_record WHERE hazard_code LIKE $1', [`${PREFIX}%`]);
  await pool.query('DELETE FROM inspection_plan WHERE plan_name LIKE $1', [`${PREFIX}%`]);
  const after = (await pool.query(`
    SELECT (SELECT count(*)::int FROM inspection_plan) AS plans,
           (SELECT count(*)::int FROM inspection_task) AS tasks,
           (SELECT count(*)::int FROM inspection_record) AS records,
           (SELECT count(*)::int FROM hazard_record) AS hazards
  `)).rows[0];
  return { before, after };
}

async function residual() {
  const r = await pool.query(`
    SELECT (SELECT count(*)::int FROM inspection_plan WHERE plan_name LIKE $1) AS plans,
           (SELECT count(*)::int FROM inspection_task WHERE task_name LIKE $1) AS tasks,
           (SELECT count(*)::int FROM inspection_record WHERE item_name LIKE $1) AS records,
           (SELECT count(*)::int FROM hazard_record WHERE hazard_code LIKE $1) AS hazards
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

  const emp = (await pool.query('SELECT id FROM employee WHERE is_deleted = false ORDER BY id LIMIT 1')).rows[0];
  expect(emp).toBeDefined();
  employeeId = Number(emp.id);
  responsibleId = employeeId;

  app = buildApp();
  const { after } = await cleanupPrefix();
  console.log('[DFIX01][beforeAll] rowCount after pre-clean:', JSON.stringify(after));
  const r = await residual();
  expect(r.plans + r.tasks + r.records + r.hazards).toBe(0);
});

afterAll(async () => {
  const { before, after } = await cleanupPrefix();
  console.log('[DFIX01][afterAll] rowCount before clean:', JSON.stringify(before), 'after clean:', JSON.stringify(after));
  const r = await residual();
  expect(r.plans).toBe(0);
  expect(r.tasks).toBe(0);
  expect(r.records).toBe(0);
  expect(r.hazards).toBe(0);
  await pool.end();
});

describe('D-FIX-01/02/03 专项关联隐患统计统一口径', () => {
  test('实体去重 + 软删排除 + 状态分类 + 守恒', async () => {
    const before = await getOverview();

    const specialPlan = await insertPlan('special', 'SP-1');
    const specialPlan2 = await insertPlan('special', 'SP-2');
    const routinePlan = await insertPlan('routine', 'RT-1');
    const task1 = await insertTask(specialPlan, 'T-1');
    const task2 = await insertTask(specialPlan2, 'T-2');
    const routineTask = await insertTask(routinePlan, 'T-3');

    // 1) 一个隐患 ↔ 一条专项记录：open → 整改中
    const h1 = await insertHazard('H1', 'open');
    await insertRecord(task1, specialPlan, h1, 'R-H1');

    // 2) 同一隐患 ↔ 多条专项记录：closed → 已整改，只计 1
    const h2 = await insertHazard('H2', 'closed');
    await insertRecord(task1, specialPlan, h2, 'R-H2-A');
    await insertRecord(task2, specialPlan2, h2, 'R-H2-B');

    // 3) 软删除隐患仍被历史记录引用：必须排除
    const h3 = await insertHazard('H3', 'open', true);
    await insertRecord(task1, specialPlan, h3, 'R-H3');

    // 4) 未知状态：计入 unclassified
    const h4 = await insertHazard('H4', 'legacy_unknown');
    await insertRecord(task1, specialPlan, h4, 'R-H4');

    // 5) 普通检查关联隐患：不进入专项统计
    const h5 = await insertHazard('H5', 'open');
    await insertRecord(routineTask, routinePlan, h5, 'R-H5');

    // 6) 专项检查关联隐患：进入统计（同隐患同时被普通检查引用也只计 1）
    const h6 = await insertHazard('H6', 'in_progress');
    await insertRecord(task1, specialPlan, h6, 'R-H6-SPECIAL');
    await insertRecord(routineTask, routinePlan, h6, 'R-H6-ROUTINE');

    // 7) 已驳回
    const h7 = await insertHazard('H7', 'rejected');
    await insertRecord(task2, specialPlan2, h7, 'R-H7');

    const after = await getOverview();

    expect(after.hazards.linked).toBe(before.hazards.linked + 5); // H1,H2,H4,H6,H7（H3 软删、H5 仅普通）
    expect(after.hazards.rectifying).toBe(before.hazards.rectifying + 2); // H1,H6
    expect(after.hazards.rectified).toBe(before.hazards.rectified + 1); // H2
    expect(after.hazards.rejected).toBe(before.hazards.rejected + 1); // H7
    expect(after.hazards.unclassified).toBe(before.hazards.unclassified + 1); // H4

    // 守恒（同一批隐患实体）
    const h = after.hazards;
    expect(h.linked).toBe(h.rectifying + h.rectified + h.rejected + h.unclassified);
    expect(h.total).toBe(h.linked);
    expect(h.linked).toBe(
      Object.values(h.byStatus).reduce((a, b) => a + Number(b), 0),
    );

    // API = SQL：同口径参考查询
    const sql = (await pool.query(`
      SELECT hr.status, count(*)::int AS c
        FROM (
          SELECT DISTINCT ir.hazard_record_id AS hazard_id
            FROM inspection_record ir
            JOIN inspection_plan ip ON ir.plan_id = ip.id
           WHERE ir.is_deleted = false AND ip.is_deleted = false
             AND ip.plan_type = 'special' AND ir.hazard_record_id IS NOT NULL
        ) l
        JOIN hazard_record hr ON hr.id = l.hazard_id
       WHERE hr.is_deleted = false
       GROUP BY hr.status
    `)).rows;
    const sqlTotal = sql.reduce((a, r) => a + Number(r.c), 0);
    expect(h.linked).toBe(sqlTotal);
    // 路由层会 camelKeys（in_progress → inProgress），按计数值多重集对照，避免 key 命名干扰
    const apiCounts = Object.values(h.byStatus).map((v) => Number(v)).sort((a, b) => a - b);
    const sqlCounts = sql.map((r) => Number(r.c)).sort((a, b) => a - b);
    expect(apiCounts).toEqual(sqlCounts);

    // 软删除隐患不得出现在任何分类
    const deletedCount = (await pool.query(
      'SELECT count(*)::int AS c FROM hazard_record WHERE hazard_code LIKE $1 AND is_deleted = true',
      [`${PREFIX}%`],
    )).rows[0].c;
    expect(deletedCount).toBe(1);
  });

  test('普通检查单独关联的隐患不进入专项统计（隔离性）', async () => {
    const before = await getOverview();
    const routinePlan = await insertPlan('routine', 'RT-ONLY');
    const routineTask = await insertTask(routinePlan, 'T-ONLY');
    const h = await insertHazard('H-ROUTINE-ONLY', 'open');
    await insertRecord(routineTask, routinePlan, h, 'R-ROUTINE-ONLY');

    const after = await getOverview();
    expect(after.hazards.linked).toBe(before.hazards.linked);
    expect(after.hazards.rectifying).toBe(before.hazards.rectifying);
    expect(after.records.total).toBe(before.records.total); // 记录数同样限定专项
  });
});
