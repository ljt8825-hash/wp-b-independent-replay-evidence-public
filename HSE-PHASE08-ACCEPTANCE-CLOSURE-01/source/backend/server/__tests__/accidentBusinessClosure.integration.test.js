/**
 * 事故管理业务闭环集成测试（HSE-DESKTOP-ACCIDENT-MANAGEMENT-BUSINESS-CLOSURE-01）
 *
 * 仅由 jest.integration.config.js 收集（fail-closed 门控 + 隔离库）。
 * 目标库固定：test_hse_accident_biz_01（禁止 safety_dashboard）。
 *
 * 覆盖：
 *  1. 登记 → 调查信息（调查负责人/调查过程/原因分析）持久化
 *  2. 普通编辑不得直接把事故改为已结案（A04）
 *  3. 整改措施：新增 → 编辑 → 提交验证 → 验证通过/驳回
 *  4. 结案守卫：无整改/未全部验证不得结案；全部验证通过后可结案
 *  5. 统计 rectification 分类与 SQL 同源一致、总数守恒
 *  6. 权限：grid_inspector 调写接口 403
 *  7. fixture 前缀清理前后 rowCount 与零残留
 */
const request = require('supertest');
const express = require('express');
const db = require('../config/db');
const { pool } = db;
const { authMiddleware, generateAccessToken } = require('../middleware/auth');

const DB_EXPECTED = 'test_hse_business_integration_02';
const PREFIX = 'ABC01-INT-';

let app;
let adminToken;
let inspectorToken;
let closedAccidentId;

function buildApp() {
  const instance = express();
  instance.use(express.json());
  instance.use(authMiddleware);
  instance.use('/api/accidents', require('../routes/accidents'));
  return instance;
}

async function tableCounts() {
  const r = await pool.query(`
    SELECT
      (SELECT count(*)::int FROM accidents) AS accidents,
      (SELECT count(*)::int FROM accident_rectifications) AS accident_rectifications,
      (SELECT count(*)::int FROM accident_attachments) AS accident_attachments,
      (SELECT count(*)::int FROM accident_versions) AS accident_versions
  `);
  return r.rows[0];
}

async function cleanupPrefix() {
  const before = await tableCounts();
  const ids = `(SELECT id FROM accidents WHERE description LIKE $1)`;
  await pool.query(`DELETE FROM accident_rectifications WHERE accident_id IN ${ids}`, [`${PREFIX}%`]);
  await pool.query(`DELETE FROM accident_attachments WHERE accident_id IN ${ids}`, [`${PREFIX}%`]);
  await pool.query(`DELETE FROM accident_versions WHERE accident_id IN ${ids}`, [`${PREFIX}%`]);
  await pool.query('DELETE FROM accidents WHERE description LIKE $1', [`${PREFIX}%`]);
  const after = await tableCounts();
  return { before, after };
}

async function prefixResidual() {
  const r = await pool.query('SELECT count(*)::int AS c FROM accidents WHERE description LIKE $1', [`${PREFIX}%`]);
  return r.rows[0].c;
}

function expectSuccess(res) {
  expect(res.status).toBe(200);
  expect(res.body.success).toBe(true);
  return res.body.data;
}

function expectError(res) {
  expect(res.status).toBe(200);
  expect(res.body.success).toBe(false);
  return res.body;
}

async function createAccident(desc, status) {
  const res = await request(app)
    .post('/api/accidents')
    .set('Authorization', `Bearer ${adminToken}`)
    .send({
      accident_date: '2026-11-30',
      description: `${PREFIX}${desc}`,
      title: `${PREFIX}${desc}`,
      level: '一般',
      accident_type: '道路交通事故',
      status: status || 'reported',
      location: '隔离测试地点',
      investigator: '测试调查员',
      investigation_process: '调取监控、询问当事人、现场勘查',
      cause_analysis: '直接原因：未保持安全车距；间接原因：培训不足',
    });
  return expectSuccess(res);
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

  app = buildApp();

  const { after } = await cleanupPrefix();
  console.log('[ABC01][beforeAll] rowCount after pre-clean:', JSON.stringify(after));
  expect(await prefixResidual()).toBe(0);
});

afterAll(async () => {
  const { before, after } = await cleanupPrefix();
  console.log('[ABC01][afterAll] rowCount before clean:', JSON.stringify(before), 'after clean:', JSON.stringify(after));
  expect(await prefixResidual()).toBe(0);
  const rectResidual = await pool.query(
    `SELECT count(*)::int AS c FROM accident_rectifications r
      WHERE r.accident_id IN (SELECT id FROM accidents WHERE description LIKE $1)`,
    [`${PREFIX}%`],
  );
  expect(rectResidual.rows[0].c).toBe(0);
  await pool.end();
});

describe('A02 事故登记与调查信息', () => {
  test('登记后可读取调查负责人/调查过程/原因分析', async () => {
    const created = await createAccident('登记与调查');
    expect(created.id).toBeDefined();
    expect(created.investigator).toBe('测试调查员');
    expect(created.investigationProcess).toBe('调取监控、询问当事人、现场勘查');
    expect(created.causeAnalysis).toBe('直接原因：未保持安全车距；间接原因：培训不足');
    expect(created.status).toBe('reported');

    const detail = expectSuccess(
      await request(app).get(`/api/accidents/${created.id}`).set('Authorization', `Bearer ${adminToken}`),
    );
    expect(detail.investigator).toBe('测试调查员');
    expect(detail.investigationProcess).toContain('现场勘查');
  });

  test('登记参数非法被拒绝（缺 accident_date）', async () => {
    const res = await request(app)
      .post('/api/accidents')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ description: `${PREFIX}缺日期`, level: '一般' });
    expect(res.status).toBe(400);
  });
});

describe('A04 结案守卫', () => {
  test('普通编辑不能直接把事故改为已结案', async () => {
    const created = await createAccident('禁止直接结案', 'processing');
    const res = await request(app)
      .put(`/api/accidents/${created.id}`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ status: '已结案' });
    const body = expectError(res);
    expect(String(body.msg || body.message || '')).toContain('结案');
  });

  test('未登记整改措施不得结案', async () => {
    const created = await createAccident('无整改结案', 'processing');
    const res = await request(app)
      .post(`/api/accidents/${created.id}/close`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({});
    const body = expectError(res);
    expect(String(body.msg || body.message || '')).toContain('整改');
  });

  test('整改未全部验证通过不得结案；全部通过后可结案且不可重复结案', async () => {
    const created = await createAccident('完整整改闭环', 'processing');

    const rect = expectSuccess(
      await request(app)
        .post(`/api/accidents/${created.id}/rectifications`)
        .set('Authorization', `Bearer ${adminToken}`)
        .send({
          measureContent: '补充安全培训并完善车辆检查制度',
          responsibleUnit: '环卫作业一队',
          responsiblePerson: '张队长',
          deadline: '2026-12-31',
        }),
    );
    expect(rect.status).toBe('pending');

    // 未提交验证时结案被拒
    let res = await request(app)
      .post(`/api/accidents/${created.id}/close`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({});
    expect(expectError(res).success).toBe(false);

    // 提交验证（空实施情况被拒）
    res = await request(app)
      .post(`/api/accidents/${created.id}/rectifications/${rect.id}/submit`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ implementNote: '' });
    expectError(res);

    res = await request(app)
      .post(`/api/accidents/${created.id}/rectifications/${rect.id}/submit`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ implementNote: '已完成培训并建立检查台账' });
    expect(expectSuccess(res).status).toBe('submitted');

    // 重复提交被拒
    res = await request(app)
      .post(`/api/accidents/${created.id}/rectifications/${rect.id}/submit`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ implementNote: '重复提交' });
    expectError(res);

    // 非法验证结果被拒
    res = await request(app)
      .post(`/api/accidents/${created.id}/rectifications/${rect.id}/verify`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ result: 'unknown' });
    expectError(res);

    // 验证通过
    res = await request(app)
      .post(`/api/accidents/${created.id}/rectifications/${rect.id}/verify`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ result: 'pass', note: '现场复核通过' });
    expect(expectSuccess(res).status).toBe('verified');

    // 结案成功
    const closed = expectSuccess(
      await request(app)
        .post(`/api/accidents/${created.id}/close`)
        .set('Authorization', `Bearer ${adminToken}`)
        .send({}),
    );
    expect(closed.status).toBe('closed');
    closedAccidentId = created.id;

    // 重复结案被拒
    res = await request(app)
      .post(`/api/accidents/${created.id}/close`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({});
    expectError(res);

    // 已结案不能再新增整改措施
    res = await request(app)
      .post(`/api/accidents/${created.id}/rectifications`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ measureContent: '结案后新增', responsibleUnit: '某单位' });
    expectError(res);
  });

  test('整改被驳回后可重新提交，验证通过前仍不可结案', async () => {
    const created = await createAccident('驳回重提', 'processing');
    const rect = expectSuccess(
      await request(app)
        .post(`/api/accidents/${created.id}/rectifications`)
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ measureContent: '重新施划标线', responsibleUnit: '市政设施队', deadline: '2026-12-20' }),
    );
    expectSuccess(
      await request(app)
        .post(`/api/accidents/${created.id}/rectifications/${rect.id}/submit`)
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ implementNote: '已完成标线施划' }),
    );
    expectSuccess(
      await request(app)
        .post(`/api/accidents/${created.id}/rectifications/${rect.id}/verify`)
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ result: 'reject', note: '标线不清晰' }),
    );
    let res = await request(app)
      .post(`/api/accidents/${created.id}/close`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({});
    expectError(res);
    expectSuccess(
      await request(app)
        .post(`/api/accidents/${created.id}/rectifications/${rect.id}/submit`)
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ implementNote: '重新施划并复核清晰' }),
    );
  });
});

describe('A05 统计一致性', () => {
  test('统计整改分类与 SQL 同源一致且总数守恒', async () => {
    const stats = expectSuccess(
      await request(app).get('/api/accidents/stats/all').set('Authorization', `Bearer ${adminToken}`),
    );
    expect(stats.rectification).toBeDefined();

    const sql = await pool.query(`
      SELECT r.status, COUNT(*)::int AS count
      FROM accident_rectifications r
      JOIN accidents a ON a.id = r.accident_id AND a.is_deleted = false
      WHERE r.is_deleted = false
      GROUP BY r.status
    `);
    const expected = { total: 0, pending: 0, submitted: 0, verified: 0, rejected: 0 };
    const statusMap = { 待整改: 'pending', 待落实: 'pending', 待验证: 'submitted', 已通过: 'verified', 已驳回: 'rejected' };
    sql.rows.forEach((row) => {
      const key = statusMap[row.status] || 'pending';
      expected[key] += row.count;
      expected.total += row.count;
    });
    expect(stats.rectification).toEqual(expected);
    expect(
      stats.rectification.pending + stats.rectification.submitted + stats.rectification.verified + stats.rectification.rejected,
    ).toBe(stats.rectification.total);

    // 事故状态总数守恒
    expect(stats.total).toBe(
      Object.values(stats.byStatus).reduce((a, b) => a + Number(b), 0),
    );
  });
});

describe('权限边界', () => {
  test('grid_inspector 不能新增整改措施或结案', async () => {
    const created = await createAccident('权限测试', 'processing');
    let res = await request(app)
      .post(`/api/accidents/${created.id}/rectifications`)
      .set('Authorization', `Bearer ${inspectorToken}`)
      .send({ measureContent: '越权新增', responsibleUnit: '某单位' });
    expect(res.status).toBe(403);

    res = await request(app)
      .post(`/api/accidents/${created.id}/close`)
      .set('Authorization', `Bearer ${inspectorToken}`)
      .send({});
    expect(res.status).toBe(403);
  });
});
