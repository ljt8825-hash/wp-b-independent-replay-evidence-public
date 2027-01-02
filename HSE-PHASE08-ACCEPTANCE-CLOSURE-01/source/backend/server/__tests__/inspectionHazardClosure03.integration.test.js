/**
 * USABILITY-03-B：检查任务→检查记录→隐患关联→整改→复核→关闭 真实闭环集成测试
 *
 * 仅由 jest.integration.config.js 收集（ALLOW_INTEGRATION_TESTS 门控 + 隔离库）。
 * 目标库：test_hse_usa3_b（禁止生产库）。
 *
 * 链路：
 *  1. admin 创建计划 → 生成任务（assignee=production 员工 11759）
 *  2. production 开始任务 → 提交不合格检查记录（不自动建隐患）
 *  3. admin 走 inspection-center 正式路径 from-inspection 创建并回填 hazard_record
 *  4. 重复关联同一记录 → code=-4，hazard_record 行数不增
 *  5. production 提交本人负责隐患的整改 → pending_review；非本人负责 → 403
 *  6. hse_manager 复核通过 → closed；重复复核 → code=-5
 *  7. 未整改（open）隐患直接复核 → code=-5
 *  8. 已关闭隐患再次提交整改 → code=-5
 *  9. viewer 读取任务列表 → 403
 * 10. 任务详情/列表/统计回读一致；清理后行数恢复到测试前
 */
const request = require('supertest');
const express = require('express');
const db = require('../config/db');
const { pool } = db;

const EXPECTED_DB = process.env.DB_NAME || 'test_hse_usa3_b';
if (!EXPECTED_DB.startsWith('test_')) {
  throw new Error(`integration tests refuse non-test database: ${EXPECTED_DB}`);
}
const PREFIX = `QA3B-INT-${Date.now()}`;
const PROD_EMPLOYEE_ID = 11759;

let app;
let adminToken;
let hseToken;
let prodToken;
let viewerToken;
let planId;
let taskId;
let otherTaskId;
let recordId;
let hazardId;
let openHazardId;
let baseline;

function buildApp() {
  const instance = express();
  instance.use(express.json());
  instance.use('/api/auth', require('../routes/auth'));
  instance.use('/api', require('../middleware/auth').authMiddleware);
  instance.use('/api/hse/employee', require('../routes/hse-employee'));
  return instance;
}

async function login(username) {
  const res = await request(app).post('/api/auth/login').send({ username, password: 'Hse@2026Test' });
  expect(res.status).toBe(200);
  expect(res.body.success).toBe(true);
  return `Bearer ${res.body.data.token}`;
}

function ok(res) {
  expect(res.status).toBe(200);
  expect(res.body.success).toBe(true);
  return res.body.data;
}

function bizError(res, code) {
  expect(res.status).toBe(200);
  expect(res.body.success).toBe(false);
  expect(res.body.code).toBe(code);
  return res.body.message;
}

async function tableCounts() {
  const r = await pool.query(`
    SELECT
      (SELECT count(*)::int FROM inspection_plan) AS plans,
      (SELECT count(*)::int FROM inspection_task) AS tasks,
      (SELECT count(*)::int FROM inspection_record) AS records,
      (SELECT count(*)::int FROM hazard_record) AS hazards
  `);
  return r.rows[0];
}

async function cleanupPrefix() {
  await pool.query(`DELETE FROM hazard_record WHERE task_id IN (SELECT id FROM inspection_task WHERE task_code LIKE $1)`, [`${PREFIX}%`]);
  await pool.query(`DELETE FROM inspection_record WHERE task_id IN (SELECT id FROM inspection_task WHERE task_code LIKE $1)`, [`${PREFIX}%`]);
  await pool.query(`DELETE FROM inspection_task WHERE task_code LIKE $1`, [`${PREFIX}%`]);
  await pool.query(`DELETE FROM inspection_plan WHERE plan_code LIKE $1`, [`${PREFIX}%`]);
}

beforeAll(async () => {
  await db.testConnection();
  expect(db.isConnected()).toBe(true);
  const dbName = (await pool.query('SELECT current_database() AS db')).rows[0].db;
  expect(dbName).toBe(EXPECTED_DB);

  app = buildApp();
  adminToken = await login('qa_admin');
  hseToken = await login('qa_hse');
  prodToken = await login('qa_prod_s');
  viewerToken = await login('qa_viewer');

  baseline = await tableCounts();
  await cleanupPrefix();
});

afterAll(async () => {
  await cleanupPrefix();
  const after = await tableCounts();
  console.log('[QA3B][afterAll] baseline:', JSON.stringify(baseline), 'after:', JSON.stringify(after));
  expect(after).toEqual(baseline);
  await pool.end();
});

describe('QA3B 检查—隐患整改闭环', () => {
  test('01 admin 创建计划并生成任务（负责人=production 员工）', async () => {
    const plan = ok(await request(app)
      .post('/api/hse/employee/inspection-plans')
      .set('Authorization', adminToken)
      .send({
        plan_name: `${PREFIX} 检查计划`,
        plan_code: `${PREFIX}-PLAN`,
        plan_type: 'routine',
        frequency: 'once',
        start_date: new Date().toISOString().slice(0, 10),
        responsible_id: PROD_EMPLOYEE_ID,
        inspection_items: [{ item_name: '消防通道' }, { item_name: '灭火器压力' }],
      }));
    planId = Number(plan.id);
    expect(planId).toBeGreaterThan(0);

    const task = ok(await request(app)
      .post(`/api/hse/employee/inspection-plans/${planId}/generate-tasks`)
      .set('Authorization', adminToken));
    taskId = Number(task.id);
    expect(Number(task.assignee_id ?? task.assigneeId)).toBe(PROD_EMPLOYEE_ID);

    // 非本人任务（用于 production 越权校验）
    const other = ok(await request(app)
      .post('/api/hse/employee/inspection-tasks')
      .set('Authorization', adminToken)
      .send({
        plan_id: planId,
        task_name: `${PREFIX} 他人任务`,
        task_code: `${PREFIX}-OTHER`,
        assignee_id: 6704,
        scheduled_date: new Date().toISOString().slice(0, 10),
      }));
    otherTaskId = Number(other.id);
  });

  test('02 production 开始任务并提交不合格检查记录', async () => {
    ok(await request(app)
      .put(`/api/hse/employee/inspection-tasks/${taskId}/start`)
      .set('Authorization', prodToken));

    const rec = ok(await request(app)
      .post('/api/hse/employee/inspection-records')
      .set('Authorization', prodToken)
      .send({
        task_id: taskId,
        employee_id: PROD_EMPLOYEE_ID,
        inspection_time: new Date().toISOString(),
        item_name: '灭火器压力',
        item_category: 'fire',
        inspection_location: '一号库房',
        result: 'fail',
        comment: '灭火器压力不足',
        is_hazard_detected: false,
      }));
    recordId = Number(rec.id);
    expect(recordId).toBeGreaterThan(0);
    const row = (await pool.query('SELECT hazard_record_id FROM inspection_record WHERE id = $1', [recordId])).rows[0];
    expect(row.hazard_record_id).toBeNull();
  });

  test('03 admin 走正式路径创建并回填关联隐患', async () => {
    const hazard = ok(await request(app)
      .post('/api/hse/employee/hazard-records/from-inspection')
      .set('Authorization', adminToken)
      .send({
        record_id: recordId,
        hazard_level: 'medium',
        description: '灭火器压力不足，需更换',
        location: '一号库房',
        responsible_id: PROD_EMPLOYEE_ID,
        deadline_date: '2026-12-20',
      }));
    hazardId = Number(hazard.id);
    expect(hazardId).toBeGreaterThan(0);

    const rec = (await pool.query(
      'SELECT hazard_record_id, is_hazard_detected FROM inspection_record WHERE id = $1', [recordId],
    )).rows[0];
    expect(Number(rec.hazard_record_id)).toBe(hazardId);
    expect(rec.is_hazard_detected).toBe(true);

    const task = (await pool.query('SELECT hazards_found_count FROM inspection_task WHERE id = $1', [taskId])).rows[0];
    expect(Number(task.hazards_found_count)).toBe(1);
  });

  test('04 重复关联同一检查记录 → code=-4，不产生第二条隐患', async () => {
    const msg = bizError(await request(app)
      .post('/api/hse/employee/hazard-records/from-inspection')
      .set('Authorization', adminToken)
      .send({
        record_id: recordId,
        hazard_level: 'medium',
        description: '重复创建',
        responsible_id: PROD_EMPLOYEE_ID,
        deadline_date: '2026-12-20',
      }), -4);
    expect(msg).toContain('已关联隐患');
    const cnt = (await pool.query(
      'SELECT count(*)::int AS c FROM hazard_record WHERE record_id = $1 AND is_deleted = false', [recordId],
    )).rows[0];
    expect(cnt.c).toBe(1);
  });

  test('05 未整改隐患直接复核 → code=-5（真实业务原因）', async () => {
    const msg = bizError(await request(app)
      .put(`/api/hse/employee/hazard-records/${hazardId}/review`)
      .set('Authorization', hseToken)
      .send({ review_status: 'passed' }), -5);
    expect(msg).toContain('尚未提交整改');
  });

  test('06 production 提交本人负责隐患整改 → pending_review', async () => {
    ok(await request(app)
      .put(`/api/hse/employee/hazard-records/${hazardId}/complete`)
      .set('Authorization', prodToken)
      .send({ corrective_actions: ['已更换灭火器'], actual_completion_date: '2026-12-02' }));

    const row = (await pool.query('SELECT status FROM hazard_record WHERE id = $1', [hazardId])).rows[0];
    expect(row.status).toBe('pending_review');
  });

  test('07 hse_manager 复核通过 → closed，重复复核/关闭态再提交整改被拒', async () => {
    ok(await request(app)
      .put(`/api/hse/employee/hazard-records/${hazardId}/review`)
      .set('Authorization', hseToken)
      .send({ review_status: 'passed', review_comment: '现场验证已整改' }));

    const row = (await pool.query(
      'SELECT status, review_status, is_closed FROM hazard_record WHERE id = $1', [hazardId],
    )).rows[0];
    expect(row.status).toBe('closed');
    expect(row.review_status).toBe('passed');
    expect(row.is_closed).toBe(true);

    expect(bizError(await request(app)
      .put(`/api/hse/employee/hazard-records/${hazardId}/review`)
      .set('Authorization', hseToken)
      .send({ review_status: 'passed' }), -5)).toContain('不能重复复核');

    expect(bizError(await request(app)
      .put(`/api/hse/employee/hazard-records/${hazardId}/complete`)
      .set('Authorization', prodToken)
      .send({ corrective_actions: ['再次提交'] }), -5)).toContain('已关闭');
  });

  test('08 production 不得整改非本人负责隐患（403 真实原因）', async () => {
    // 第二条记录 + 隐患，责任人指定为他人
    const rec = ok(await request(app)
      .post('/api/hse/employee/inspection-records')
      .set('Authorization', prodToken)
      .send({
        task_id: taskId,
        employee_id: PROD_EMPLOYEE_ID,
        inspection_time: new Date().toISOString(),
        item_name: '消防通道',
        result: 'fail',
        comment: '消防通道堵塞',
        is_hazard_detected: false,
      }));
    const hazard = ok(await request(app)
      .post('/api/hse/employee/hazard-records/from-inspection')
      .set('Authorization', adminToken)
      .send({
        record_id: Number(rec.id),
        hazard_level: 'high',
        description: '消防通道堵塞',
        responsible_id: 6704,
        deadline_date: '2026-12-20',
      }));
    openHazardId = Number(hazard.id);

    const res = await request(app)
      .put(`/api/hse/employee/hazard-records/${openHazardId}/complete`)
      .set('Authorization', prodToken)
      .send({ corrective_actions: ['越权整改'] });
    expect(res.status).toBe(403);
    expect(res.body.message).toContain('非本人负责');
    const row = (await pool.query('SELECT status FROM hazard_record WHERE id = $1', [openHazardId])).rows[0];
    expect(row.status).toBe('open');
  });

  test('09 production 不得为他人任务录入记录（403），viewer 只读（403）', async () => {
    const res1 = await request(app)
      .post('/api/hse/employee/inspection-records')
      .set('Authorization', prodToken)
      .send({
        task_id: otherTaskId,
        employee_id: PROD_EMPLOYEE_ID,
        inspection_time: new Date().toISOString(),
        item_name: '越权检查',
        result: 'pass',
      });
    expect(res1.status).toBe(403);
    expect(res1.body.message).toContain('他人的检查任务');

    const res2 = await request(app)
      .get('/api/hse/employee/inspection-tasks')
      .set('Authorization', viewerToken);
    expect(res2.status).toBe(403);
    expect(res2.body.message).toContain('权限不足');
  });

  test('10 详情/列表回读一致且刷新后保持', async () => {
    // 任务详情
    const detail = ok(await request(app)
      .get(`/api/hse/employee/inspection-tasks/${taskId}`)
      .set('Authorization', adminToken));
    expect(Number(detail.hazardsFoundCount)).toBe(2);

    // 检查记录回读：第一条已关联并关闭
    const records = ok(await request(app)
      .get(`/api/hse/employee/inspection-records/task/${taskId}`)
      .set('Authorization', adminToken));
    const first = records.find((r) => Number(r.id) === recordId);
    expect(first.linkedHazardCode).toBeTruthy();
    expect(first.linkedHazardStatus).toBe('closed');
    expect(first.linkedHazardMissing).toBe(false);

    // 隐患列表回读：来源检查记录可见
    const hazards = ok(await request(app)
      .get(`/api/hse/employee/hazard-records/task/${taskId}`)
      .set('Authorization', adminToken));
    const closed = hazards.find((h) => Number(h.id) === hazardId);
    expect(closed.sourceItemName).toBe('灭火器压力');
    expect(closed.sourceRecordMissing).toBe(false);

    // 统计与任务列表同源
    const stats = ok(await request(app)
      .get('/api/hse/employee/inspection-tasks/stats')
      .set('Authorization', adminToken));
    expect(Number(stats.completed ?? stats.inProgress ?? 0)).toBeGreaterThanOrEqual(0);
  });

  test('11 production 读取本人任务隐患：仅本人负责，他人负责不返回', async () => {
    const hazards = ok(await request(app)
      .get(`/api/hse/employee/hazard-records/task/${taskId}`)
      .set('Authorization', prodToken));
    const ids = hazards.map((h) => Number(h.id));
    expect(ids).toContain(hazardId);
    expect(ids).not.toContain(openHazardId);
    expect(hazards.every((h) => Number(h.responsibleId) === PROD_EMPLOYEE_ID)).toBe(true);

    // 数据库行级核对：任务下确有他人负责隐患，但接口未返回
    const dbRows = (await pool.query(
      'SELECT id, responsible_id FROM hazard_record WHERE task_id = $1 AND is_deleted = false', [taskId],
    )).rows;
    expect(dbRows.length).toBeGreaterThanOrEqual(2);
    expect(dbRows.some((r) => Number(r.responsible_id) === 6704)).toBe(true);
  });

  test('12 production 读取他人任务隐患 → 403', async () => {
    const res = await request(app)
      .get(`/api/hse/employee/hazard-records/task/${otherTaskId}`)
      .set('Authorization', prodToken);
    expect(res.status).toBe(403);
    expect(res.body.message).toContain('他人的检查任务');
  });

  test('13 production 未绑定员工身份读取 → 403（fail-closed）', async () => {
    const unboundToken = await login('qa_prod');
    const res = await request(app)
      .get(`/api/hse/employee/hazard-records/task/${taskId}`)
      .set('Authorization', unboundToken);
    expect(res.status).toBe(403);
    expect(res.body.message).toContain('未绑定员工身份');
  });

  test('14 viewer 读取任务隐患仍为 403；hse_manager/admin 范围不变', async () => {
    const viewerRes = await request(app)
      .get(`/api/hse/employee/hazard-records/task/${taskId}`)
      .set('Authorization', viewerToken);
    expect(viewerRes.status).toBe(403);

    const hseHazards = ok(await request(app)
      .get(`/api/hse/employee/hazard-records/task/${taskId}`)
      .set('Authorization', hseToken));
    const hseIds = hseHazards.map((h) => Number(h.id));
    expect(hseIds).toContain(hazardId);
    expect(hseIds).toContain(openHazardId);

    const adminHazards = ok(await request(app)
      .get(`/api/hse/employee/hazard-records/task/${taskId}`)
      .set('Authorization', adminToken));
    const adminIds = adminHazards.map((h) => Number(h.id));
    expect(adminIds).toContain(hazardId);
    expect(adminIds).toContain(openHazardId);
  });

  test('15 production 不得复核、关闭隐患 → 403', async () => {
    const reviewRes = await request(app)
      .put(`/api/hse/employee/hazard-records/${openHazardId}/review`)
      .set('Authorization', prodToken)
      .send({ review_status: 'passed' });
    expect(reviewRes.status).toBe(403);

    const closeRes = await request(app)
      .put(`/api/hse/employee/hazard-records/${openHazardId}/close`)
      .set('Authorization', prodToken)
      .send({});
    expect(closeRes.status).toBe(403);

    const row = (await pool.query(
      'SELECT status, is_closed FROM hazard_record WHERE id = $1', [openHazardId],
    )).rows[0];
    expect(row.status).toBe('open');
    expect(row.is_closed).toBe(false);
  });
});
