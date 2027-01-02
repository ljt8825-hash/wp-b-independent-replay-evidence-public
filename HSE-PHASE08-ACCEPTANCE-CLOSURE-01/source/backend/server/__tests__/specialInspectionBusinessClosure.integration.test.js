/**
 * 专项检查业务闭环集成测试（HSE-DESKTOP-SPECIAL-INSPECTION-BUSINESS-CLOSURE-01）
 *
 * 仅由 jest.integration.config.js 收集（fail-closed 门控 + 隔离库）。
 * 目标库固定：test_hse_special_biz_01（禁止 safety_dashboard）。
 *
 * 覆盖：
 *  1. 专项计划创建 → 生成任务 → 开始 → 完成 → 记录检查结果 → 问题转隐患（指定责任单位/责任人/期限）
 *  2. 专项统计严格限定 plan_type='special'，普通计划不混入；隐患整改分类守恒
 *  3. 非专项计划详情拒绝（-3）
 *  4. 权限：grid_inspector 403
 *  5. fixture 前缀清理与零残留
 */
const request = require('supertest');
const express = require('express');
const db = require('../config/db');
const { pool } = db;
const { authMiddleware, generateAccessToken } = require('../middleware/auth');

const DB_EXPECTED = 'test_hse_business_integration_02';
const PREFIX = 'SIC01-INT-';

let app;
let adminToken;
let inspectorToken;
let employeeId;
let responsibleId;
let deptId;
let specialPlanId;
let taskId;
let hazardId;

function buildApp() {
  const instance = express();
  instance.use(express.json());
  instance.use(authMiddleware);
  instance.use('/api/hse/employee', require('../routes/hse-employee'));
  return instance;
}

async function counts() {
  const r = await pool.query(`
    SELECT
      (SELECT count(*)::int FROM inspection_plan) AS inspection_plan,
      (SELECT count(*)::int FROM inspection_task) AS inspection_task,
      (SELECT count(*)::int FROM inspection_record) AS inspection_record,
      (SELECT count(*)::int FROM hazard_record) AS hazard_record
  `);
  return r.rows[0];
}

async function cleanupPrefix() {
  const before = await counts();
  const planIds = `(SELECT id FROM inspection_plan WHERE plan_code LIKE $1 OR plan_name LIKE $1)`;
  const taskIds = `(SELECT id FROM inspection_task WHERE plan_id IN ${planIds})`;
  await pool.query(`DELETE FROM inspection_record WHERE plan_id IN ${planIds} OR task_id IN ${taskIds}`, [`${PREFIX}%`]);
  await pool.query(`DELETE FROM hazard_record WHERE task_id IN ${taskIds}`, [`${PREFIX}%`]);
  await pool.query(`DELETE FROM inspection_task WHERE plan_id IN ${planIds}`, [`${PREFIX}%`]);
  await pool.query('DELETE FROM inspection_plan WHERE plan_code LIKE $1 OR plan_name LIKE $1', [`${PREFIX}%`]);
  const after = await counts();
  return { before, after };
}

async function residual() {
  const r = await pool.query(`
    SELECT
      (SELECT count(*)::int FROM inspection_plan WHERE plan_code LIKE $1) AS plans,
      (SELECT count(*)::int FROM inspection_task WHERE task_name LIKE $1) AS tasks
  `, [`${PREFIX}%`]);
  return r.rows[0];
}

function expectSuccess(res) {
  expect(res.status).toBe(200);
  expect(res.body.success).toBe(true);
  return res.body.data;
}

beforeAll(async () => {
  await db.testConnection();
  expect(db.isConnected()).toBe(true);
  const dbName = (await pool.query('SELECT current_database() AS db')).rows[0].db;
  expect(dbName).toBe(DB_EXPECTED);

  const admin = (await pool.query(
    "SELECT id, username, role, real_name FROM users WHERE role = 'admin' AND is_active = true ORDER BY id LIMIT 1",
  )).rows[0];
  const inspector = (await pool.query(
    "SELECT id, username, role, real_name FROM users WHERE role = 'grid_inspector' AND is_active = true ORDER BY id LIMIT 1",
  )).rows[0];
  adminToken = generateAccessToken({ id: admin.id, username: admin.username, role: admin.role, realName: admin.real_name });
  inspectorToken = generateAccessToken({ id: inspector.id, username: inspector.username, role: inspector.role, realName: inspector.real_name });

  const emps = (await pool.query('SELECT id FROM employee WHERE is_deleted = false ORDER BY id LIMIT 2')).rows;
  expect(emps.length).toBeGreaterThan(0);
  employeeId = Number(emps[0].id);
  responsibleId = Number(emps[emps.length - 1].id);
  const dept = (await pool.query('SELECT id FROM department ORDER BY id LIMIT 1')).rows[0];
  deptId = dept ? Number(dept.id) : null;

  app = buildApp();
  await cleanupPrefix();
  const r = await residual();
  expect(r.plans).toBe(0);
});

afterAll(async () => {
  const { before, after } = await cleanupPrefix();
  console.log('[SIC01][afterAll] rowCount before clean:', JSON.stringify(before), 'after clean:', JSON.stringify(after));
  const r = await residual();
  expect(r.plans).toBe(0);
  expect(r.tasks).toBe(0);
  await pool.end();
});

describe('D01/D02 专项计划与执行', () => {
  test('创建专项计划 → 生成任务 → 开始 → 完成', async () => {
    const plan = expectSuccess(
      await request(app)
        .post('/api/hse/employee/inspection-plans')
        .set('Authorization', `Bearer ${adminToken}`)
        .send({
          plan_name: `${PREFIX}冬季消防专项检查`,
          plan_code: `${PREFIX}PLAN-001`,
          plan_type: 'special',
          plan_category: 'fire',
          description: '隔离测试专项计划',
          start_date: '2026-12-01',
          end_date: '2026-12-31',
          responsible_id: responsibleId,
          department_id: deptId,
          inspection_items: [{ name: '灭火器压力检查', category: 'fire' }],
        }),
    );
    specialPlanId = plan.id;
    expect(plan.planType).toBe('special');

    const generated = expectSuccess(
      await request(app)
        .post(`/api/hse/employee/inspection-plans/${specialPlanId}/generate-tasks`)
        .set('Authorization', `Bearer ${adminToken}`)
        .send({}),
    );
    // 生成任务返回计划行或 {count}，从数据库取真实任务
    const tasks = (await pool.query(
      'SELECT id, status FROM inspection_task WHERE plan_id = $1 AND is_deleted = false',
      [specialPlanId],
    )).rows;
    expect(tasks.length).toBeGreaterThan(0);
    taskId = Number(tasks[0].id);
    expect(tasks[0].status).not.toBe('completed');

    expectSuccess(
      await request(app)
        .put(`/api/hse/employee/inspection-tasks/${taskId}/start`)
        .set('Authorization', `Bearer ${adminToken}`)
        .send({}),
    );
    const started = (await pool.query('SELECT status FROM inspection_task WHERE id = $1', [taskId])).rows[0];
    expect(started.status).toBe('in_progress');

    expectSuccess(
      await request(app)
        .put(`/api/hse/employee/inspection-tasks/${taskId}/complete`)
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ result_summary: '专项检查完成，发现1项问题' }),
    );
    const completed = (await pool.query('SELECT status FROM inspection_task WHERE id = $1', [taskId])).rows[0];
    expect(completed.status).toBe('completed');
  });
});

describe('D03 问题与整改责任落实', () => {
  test('检查记录 fail 转隐患时使用指定责任单位/责任人/期限，不默认检查人', async () => {
    const record = expectSuccess(
      await request(app)
        .post('/api/hse/employee/inspection-records')
        .set('Authorization', `Bearer ${adminToken}`)
        .send({
          task_id: taskId,
          plan_id: specialPlanId,
          employee_id: employeeId,
          inspection_time: '2026-12-01 09:30:00',
          inspection_location: '1号楼消防通道',
          item_name: '灭火器压力检查',
          item_category: 'fire',
          result: 'fail',
          comment: '灭火器压力不足',
          is_hazard_detected: true,
          hazard_level: 'high',
          hazard_department_id: deptId,
          hazard_responsible_id: responsibleId,
          hazard_deadline: '2026-12-10',
        }),
    );
    expect(record.hazardRecordId).toBeTruthy();
    hazardId = Number(record.hazardRecordId);

    const hazard = (await pool.query(
      'SELECT hazard_level, department_id, responsible_id, deadline_date, status FROM hazard_record WHERE id = $1',
      [hazardId],
    )).rows[0];
    expect(hazard.hazard_level).toBe('high');
    expect(Number(hazard.department_id)).toBe(deptId);
    expect(Number(hazard.responsible_id)).toBe(responsibleId);
    expect(Number(hazard.responsible_id)).not.toBe(employeeId); // 不把检查人自动设为整改责任人
    const dl = hazard.deadline_date;
    const dlStr = dl instanceof Date
      ? `${dl.getFullYear()}-${String(dl.getMonth() + 1).padStart(2, '0')}-${String(dl.getDate()).padStart(2, '0')}`
      : String(dl).slice(0, 10);
    expect(dlStr).toBe('2026-12-10');
    expect(hazard.status).toBe('open');
  });

  test('非法隐患等级被拒绝', async () => {
    const res = await request(app)
      .post('/api/hse/employee/inspection-records')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        task_id: taskId,
        plan_id: specialPlanId,
        employee_id: employeeId,
        inspection_time: '2026-12-01 10:00:00',
        item_name: '非法等级',
        result: 'fail',
        is_hazard_detected: true,
        hazard_level: 'unknown',
      });
    expect(res.body.success).toBe(false);
  });
});

describe('D04 专项统计范围与守恒', () => {
  test('总览严格限定 plan_type=special，任务/记录/隐患与 SQL 一致', async () => {
    const overview = expectSuccess(
      await request(app)
        .get('/api/hse/employee/special-inspection/overview')
        .set('Authorization', `Bearer ${adminToken}`),
    );
    const sql = (await pool.query(`
      SELECT
        (SELECT count(*)::int FROM inspection_plan WHERE is_deleted=false AND plan_type='special') AS plans,
        (SELECT count(*)::int FROM inspection_task it JOIN inspection_plan ip ON it.plan_id=ip.id
          WHERE it.is_deleted=false AND ip.is_deleted=false AND ip.plan_type='special') AS tasks,
        (SELECT count(*)::int FROM inspection_record ir JOIN inspection_plan ip ON ir.plan_id=ip.id
          WHERE ir.is_deleted=false AND ip.is_deleted=false AND ip.plan_type='special') AS records,
        (SELECT count(DISTINCT ir.hazard_record_id) FROM inspection_record ir JOIN inspection_plan ip ON ir.plan_id=ip.id
          WHERE ir.is_deleted=false AND ip.is_deleted=false AND ip.plan_type='special' AND ir.hazard_record_id IS NOT NULL) AS hazards
    `)).rows[0];
    expect(Number(overview.plans.total)).toBe(Number(sql.plans));
    expect(Number(overview.tasks.total)).toBe(Number(sql.tasks));
    expect(Number(overview.records.total)).toBe(Number(sql.records));
    expect(Number(overview.hazards.linked)).toBe(Number(sql.hazards));
    expect(overview.records.failed).toBeGreaterThanOrEqual(1);

    // 隐患整改分类守恒
    const h = overview.hazards;
    expect(h.rectifying + h.rectified + h.rejected + h.unclassified).toBe(
      Object.values(h.byStatus || {}).reduce((a, b) => a + Number(b), 0),
    );
    expect(h.rectifying).toBeGreaterThanOrEqual(1);
  });

  test('普通（非专项）计划不计入专项统计，且专项详情拒绝', async () => {
    const normal = expectSuccess(
      await request(app)
        .post('/api/hse/employee/inspection-plans')
        .set('Authorization', `Bearer ${adminToken}`)
        .send({
          plan_name: `${PREFIX}日常检查计划`,
          plan_code: `${PREFIX}PLAN-DAILY`,
          plan_type: 'routine',
          start_date: '2026-12-01',
          end_date: '2026-12-31',
          responsible_id: responsibleId,
        }),
    );
    const before = expectSuccess(
      await request(app)
        .get('/api/hse/employee/special-inspection/overview')
        .set('Authorization', `Bearer ${adminToken}`),
    );
    const sqlSpecial = (await pool.query(
      "SELECT count(*)::int AS c FROM inspection_plan WHERE is_deleted=false AND plan_type='special'",
    )).rows[0].c;
    expect(before.plans.total).toBe(sqlSpecial);

    const detail = await request(app)
      .get(`/api/hse/employee/special-inspection/plans/${normal.id}`)
      .set('Authorization', `Bearer ${adminToken}`);
    expect(detail.body.success).toBe(false);
    expect(Number(detail.body.code)).toBe(-3);
  });
});

describe('D05 权限边界', () => {
  test('grid_inspector 不能创建专项计划或录入检查记录', async () => {
    let res = await request(app)
      .post('/api/hse/employee/inspection-plans')
      .set('Authorization', `Bearer ${inspectorToken}`)
      .send({ plan_name: `${PREFIX}越权`, plan_code: `${PREFIX}PLAN-X`, plan_type: 'special', start_date: '2026-12-01', responsible_id: responsibleId });
    expect(res.status).toBe(403);

    res = await request(app)
      .post('/api/hse/employee/inspection-records')
      .set('Authorization', `Bearer ${inspectorToken}`)
      .send({ task_id: taskId, employee_id: employeeId, inspection_time: '2026-12-01 10:00:00', item_name: 'x', result: 'pass' });
    expect(res.status).toBe(403);
  });
});
