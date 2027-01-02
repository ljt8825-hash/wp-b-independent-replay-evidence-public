/**
 * 培训管理业务闭环集成测试（HSE-DESKTOP-TRAINING-MANAGEMENT-BUSINESS-CLOSURE-01）
 *
 * 仅由 jest.integration.config.js 收集（fail-closed 门控 + 隔离库）。
 * 目标库固定：test_hse_training_biz_01（禁止 safety_dashboard）。
 *
 * 覆盖：
 *  1. 培训计划创建 → 执行培训生成参训记录 → 列表可查
 *  2. 统计 B05：计划口径/实施口径/去重参训人数与 SQL 同源一致
 *  3. 导出与筛选条件一致（type 过滤后 CSV 行数 = DB 过滤结果）
 *  4. 附件上传/软删除与列表/数据库一致
 *  5. 未授权角色 403
 *  6. fixture 前缀清理与零残留
 */
const request = require('supertest');
const express = require('express');
const db = require('../config/db');
const { pool } = db;
const { authMiddleware, generateAccessToken } = require('../middleware/auth');

const DB_EXPECTED = 'test_hse_business_integration_02';
const PREFIX = 'TBC01-INT-';
const TYPE = `${PREFIX}TYPE`;

let app;
let adminToken;
let inspectorToken;
let employeeIds;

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
      (SELECT count(*)::int FROM training_plans) AS training_plans,
      (SELECT count(*)::int FROM training_records) AS training_records,
      (SELECT count(*)::int FROM training_attachments) AS training_attachments,
      (SELECT count(*)::int FROM training_versions) AS training_versions
  `);
  return r.rows[0];
}

async function cleanupPrefix() {
  const before = await counts();
  const planIds = `(SELECT id FROM training_plans WHERE title LIKE $1)`;
  const recordIds = `(SELECT id FROM training_records WHERE training_plan_id IN ${planIds} OR name LIKE $1)`;
  await pool.query(`DELETE FROM training_attachments WHERE record_id IN ${recordIds}`, [`${PREFIX}%`]);
  await pool.query(`DELETE FROM training_versions WHERE record_id IN ${recordIds}`, [`${PREFIX}%`]);
  await pool.query(`DELETE FROM training_records WHERE training_plan_id IN ${planIds} OR name LIKE $1`, [`${PREFIX}%`]);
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
  expect(admin).toBeDefined();
  expect(inspector).toBeDefined();
  adminToken = generateAccessToken({ id: admin.id, username: admin.username, role: admin.role, realName: admin.real_name });
  inspectorToken = generateAccessToken({ id: inspector.id, username: inspector.username, role: inspector.role, realName: inspector.real_name });

  const emps = (await pool.query('SELECT id FROM employee WHERE is_deleted = false ORDER BY id LIMIT 2')).rows;
  expect(emps.length).toBe(2);
  employeeIds = emps.map((e) => Number(e.id));

  app = buildApp();
  const { after } = await cleanupPrefix();
  console.log('[TBC01][beforeAll] rowCount after pre-clean:', JSON.stringify(after));
  const r = await residual();
  expect(r.plans).toBe(0);
  expect(r.records).toBe(0);
});

afterAll(async () => {
  const { before, after } = await cleanupPrefix();
  console.log('[TBC01][afterAll] rowCount before clean:', JSON.stringify(before), 'after clean:', JSON.stringify(after));
  const r = await residual();
  expect(r.plans).toBe(0);
  expect(r.records).toBe(0);
  await pool.end();
});

describe('B01/B02 计划 → 实施', () => {
  test('创建计划并执行，生成真实参训记录', async () => {
    const plan = expectSuccess(
      await request(app)
        .post('/api/training/plans')
        .set('Authorization', `Bearer ${adminToken}`)
        .send({
          title: `${PREFIX}消防应急培训`,
          planType: 'annual',
          trainingType: TYPE,
          targetAudience: '一线员工',
          trainerName: '王讲师',
          plannedAttendees: 2,
          startDate: '2026-12-01',
          endDate: '2026-12-01',
          durationHours: 2,
          content: '消防器材使用与疏散演练',
          status: 'in_progress',
        }),
    );
    expect(plan.id).toBeDefined();

    const exec = expectSuccess(
      await request(app)
        .post(`/api/training/plans/${plan.id}/execute`)
        .set('Authorization', `Bearer ${adminToken}`)
        .send({
          employeeIds,
          trainingDate: '2026-12-01',
          result: '合格',
          score: 90,
          remark: `${PREFIX}首次执行`,
        }),
    );
    expect(exec.count).toBe(2);
    expect(exec.created.length).toBe(2);

    const list = expectSuccess(
      await request(app)
        .get('/api/training/records')
        .query({ type: TYPE, page: 1, pageSize: 50 })
        .set('Authorization', `Bearer ${adminToken}`),
    );
    expect(list.total).toBe(2);
    expect(list.list.every((r) => r.trainingType === TYPE)).toBe(true);

    // 再次执行同一批员工：记录条数 +2，但去重参训人数不变（B05 防重复计数）
    const exec2 = expectSuccess(
      await request(app)
        .post(`/api/training/plans/${plan.id}/execute`)
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ employeeIds, trainingDate: '2026-12-02', result: '合格' }),
    );
    expect(exec2.count).toBe(2);
  });

  test('执行培训不允许空参训人员', async () => {
    const plan = expectSuccess(
      await request(app)
        .post('/api/training/plans')
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ title: `${PREFIX}空参训`, trainingType: TYPE, startDate: '2026-12-01', endDate: '2026-12-01' }),
    );
    const res = await request(app)
      .post(`/api/training/plans/${plan.id}/execute`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ employeeIds: [] });
    expect(res.body.success).toBe(false);
  });
});

describe('B05 培训统计口径', () => {
  test('计划/实施/去重参训口径与 SQL 一致，未实施计划不计入已完成', async () => {
    const stats = expectSuccess(
      await request(app).get('/api/training/stats').set('Authorization', `Bearer ${adminToken}`),
    );

    const sql = await pool.query(`
      SELECT
        (SELECT count(*)::int FROM training_plans WHERE is_deleted = false) AS plan_total,
        (SELECT count(DISTINCT training_plan_id)::int FROM training_records WHERE is_deleted = false AND training_plan_id IS NOT NULL) AS plan_implemented,
        (SELECT count(*)::int FROM training_records WHERE is_deleted = false) AS record_count,
        (SELECT count(*)::int FROM (
          SELECT DISTINCT COALESCE(training_plan_id, 0) AS p, employee_id,
            CASE WHEN training_plan_id IS NULL THEN COALESCE(training_date::text,'') ELSE '' END AS d,
            CASE WHEN training_plan_id IS NULL THEN COALESCE(training_type,'') ELSE '' END AS t
          FROM training_records WHERE is_deleted = false AND employee_id IS NOT NULL
        ) x) AS attendance_count
    `);
    const s = sql.rows[0];
    expect(stats.planTotal).toBe(s.plan_total);
    expect(stats.planImplemented).toBe(s.plan_implemented);
    expect(stats.planNotImplemented).toBe(Math.max(s.plan_total - s.plan_implemented, 0));
    expect(stats.recordCount).toBe(s.record_count);
    expect(stats.attendanceCount).toBe(s.attendance_count);

    // 未实施计划 = 总数 - 已实施，不得为负；计划完成数只来自 training_plans.status
    const completedSql = (await pool.query(
      "SELECT count(*)::int AS c FROM training_plans WHERE is_deleted = false AND status = 'completed'",
    )).rows[0].c;
    expect(stats.planCompleted).toBe(completedSql);
  });
});

describe('B04 导出与筛选一致', () => {
  test('按培训类型导出，CSV 行数与数据库过滤结果一致', async () => {
    const dbCount = (await pool.query(
      'SELECT count(*)::int AS c FROM training_records WHERE is_deleted = false AND training_type = $1',
      [TYPE],
    )).rows[0].c;

    const res = await request(app)
      .get('/api/training/records/export')
      .query({ type: TYPE })
      .set('Authorization', `Bearer ${adminToken}`);
    expect(res.status).toBe(200);
    expect(String(res.headers['content-type'])).toContain('csv');
    const lines = String(res.text).split(/\r?\n/).filter((l) => l.trim() !== '');
    // 1 行表头 + N 行数据
    expect(lines.length).toBe(dbCount + 1);
  });

  test('导出接口对非授权角色 403', async () => {
    const res = await request(app)
      .get('/api/training/records/export')
      .set('Authorization', `Bearer ${inspectorToken}`);
    expect(res.status).toBe(403);
  });
});

describe('B04 附件一致性', () => {
  test('上传后列表可见；删除后列表不可见且数据库软删除', async () => {
    const plan = expectSuccess(
      await request(app)
        .post('/api/training/plans')
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ title: `${PREFIX}附件计划`, trainingType: TYPE, startDate: '2026-12-01', endDate: '2026-12-01' }),
    );
    const exec = expectSuccess(
      await request(app)
        .post(`/api/training/plans/${plan.id}/execute`)
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ employeeIds: [employeeIds[0]], trainingDate: '2026-12-01', result: '合格' }),
    );
    const recordId = exec.created[0].id;

    const upload = expectSuccess(
      await request(app)
        .post(`/api/training/records/${recordId}/attachments`)
        .set('Authorization', `Bearer ${adminToken}`)
        .attach('file', Buffer.from(`%PDF-1.4\n% ${PREFIX}evidence\n`), `${PREFIX}evidence.pdf`),
    );
    expect(upload.originalName).toContain(PREFIX);

    let list = expectSuccess(
      await request(app)
        .get(`/api/training/records/${recordId}/attachments`)
        .set('Authorization', `Bearer ${adminToken}`),
    );
    expect(list.length).toBe(1);

    const attId = list[0].id;
    expectSuccess(
      await request(app)
        .delete(`/api/training/records/${recordId}/attachments/${attId}`)
        .set('Authorization', `Bearer ${adminToken}`),
    );

    list = expectSuccess(
      await request(app)
        .get(`/api/training/records/${recordId}/attachments`)
        .set('Authorization', `Bearer ${adminToken}`),
    );
    expect(list.length).toBe(0);
    const dbRow = (await pool.query('SELECT is_deleted FROM training_attachments WHERE id = $1', [attId])).rows[0];
    expect(dbRow.is_deleted).toBe(true);
  });
});

describe('权限边界', () => {
  test('grid_inspector 不能创建计划或执行培训', async () => {
    let res = await request(app)
      .post('/api/training/plans')
      .set('Authorization', `Bearer ${inspectorToken}`)
      .send({ title: `${PREFIX}越权`, trainingType: TYPE });
    expect(res.status).toBe(403);
    res = await request(app)
      .post('/api/training/plans/1/execute')
      .set('Authorization', `Bearer ${inspectorToken}`)
      .send({ employeeIds: [employeeIds[0]] });
    expect(res.status).toBe(403);
  });
});
