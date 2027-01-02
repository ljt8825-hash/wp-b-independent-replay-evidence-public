/**
 * 事故业务操作闭环 — 集成测试（USABILITY-03 C 线）
 *
 * 真实 Express 路由 + 隔离库 test_hse_usa3_c（禁止生产/开发库）。
 * 覆盖完整业务链：
 *   登记事故 → 维护调查摘要 + 结构化调查记录 → 新增整改措施 → 提交实施 → 验证通过
 *   → 结案成功 → 回读 DB 行/状态 → 重复结案拒绝 → 已结案后修改调查拒绝
 * 另覆盖：调查不完整拒绝结案（FIX-01 守卫保持）、角色边界（viewer 不可读写）。
 */
const request = require('supertest');
const express = require('express');
const db = require('../config/db');
const { pool } = db;
const { authMiddleware, generateAccessToken } = require('../middleware/auth');

const DB_EXPECTED = process.env.DB_NAME || 'test_hse_usa3_c';
if (!DB_EXPECTED.startsWith('test_')) {
  throw new Error(`integration tests refuse non-test database: ${DB_EXPECTED}`);
}
const PREFIX = 'QA3C-';

let app;
let adminToken;
let managerToken;
let viewerToken;

function buildApp() {
  const instance = express();
  instance.use(express.json());
  instance.use(authMiddleware);
  instance.use('/api/accidents', require('../routes/accidents'));
  return instance;
}

async function cleanupPrefix() {
  const ids = '(SELECT id FROM accidents WHERE description LIKE $1)';
  await pool.query(`DELETE FROM accident_investigations WHERE accident_id IN ${ids}`, [`${PREFIX}%`]);
  await pool.query(`DELETE FROM accident_rectifications WHERE accident_id IN ${ids}`, [`${PREFIX}%`]);
  await pool.query(`DELETE FROM accident_versions WHERE accident_id IN ${ids}`, [`${PREFIX}%`]);
  await pool.query(`DELETE FROM accident_attachments WHERE accident_id IN ${ids}`, [`${PREFIX}%`]);
  await pool.query('DELETE FROM accidents WHERE description LIKE $1', [`${PREFIX}%`]);
}

async function countRows(table) {
  const r = await pool.query(
    `SELECT count(*)::int AS c FROM ${table} WHERE accident_id IN (SELECT id FROM accidents WHERE description LIKE $1)`,
    [`${PREFIX}%`],
  );
  return r.rows[0].c;
}

function auth(token) {
  return { Authorization: `Bearer ${token}` };
}

async function createAccident(desc, extra = {}) {
  const res = await request(app)
    .post('/api/accidents')
    .set(auth(adminToken))
    .send({
      accident_date: '2026-12-02',
      title: `${PREFIX}${desc}`,
      description: `${PREFIX}${desc}`,
      level: '一般',
      location: 'QA3C-测试地点',
      casualties: 0,
      injuries: 1,
      loss_amount: 0,
      ...extra,
    });
  expect(res.status).toBe(200);
  expect(res.body.success).toBe(true);
  return res.body.data;
}

beforeAll(async () => {
  await db.testConnection();
  expect(db.isConnected()).toBe(true);
  const dbName = (await pool.query('SELECT current_database() AS db')).rows[0].db;
  expect(dbName).toBe(DB_EXPECTED);

  const pick = async (role) => (await pool.query(
    'SELECT id, username, role, real_name FROM users WHERE role = $1 AND is_active = true ORDER BY id LIMIT 1',
    [role],
  )).rows[0];
  const admin = await pick('admin');
  const manager = await pick('hse_manager');
  const viewer = await pick('viewer');
  expect(admin).toBeDefined();
  expect(manager).toBeDefined();
  expect(viewer).toBeDefined();

  adminToken = generateAccessToken({ id: admin.id, username: admin.username, role: admin.role, realName: admin.real_name });
  managerToken = generateAccessToken({ id: manager.id, username: manager.username, role: manager.role, realName: manager.real_name });
  viewerToken = generateAccessToken({ id: viewer.id, username: viewer.username, role: viewer.role, realName: viewer.real_name });

  app = buildApp();
  await cleanupPrefix();
  expect(await countRows('accident_rectifications')).toBe(0);
});

afterAll(async () => {
  await cleanupPrefix();
  expect((await pool.query('SELECT count(*)::int AS c FROM accidents WHERE description LIKE $1', [`${PREFIX}%`])).rows[0].c).toBe(0);
  expect(await countRows('accident_investigations')).toBe(0);
  expect(await countRows('accident_rectifications')).toBe(0);
  await pool.end();
});

describe('事故完整业务链（登记→调查→整改→验证→结案）', () => {
  let accidentId;

  test('1. admin 登记事故并回读', async () => {
    const created = await createAccident('完整闭环');
    accidentId = Number(created.id);
    expect(accidentId).toBeGreaterThan(0);

    const detail = await request(app).get(`/api/accidents/${accidentId}`).set(auth(adminToken));
    expect(detail.body.success).toBe(true);
    expect(detail.body.data.status).toBe('processing');
    expect(detail.body.data.title).toContain('QA3C-完整闭环');
    expect(detail.body.data.investigationStatus).toBe('missing');
  });

  test('2. 维护调查摘要并真实落库', async () => {
    const res = await request(app)
      .put(`/api/accidents/${accidentId}/investigation`)
      .set(auth(adminToken))
      .send({
        investigator: 'QA3C 调查员',
        investigationProcess: 'QA3C 现场勘查与询问',
        causeAnalysis: 'QA3C 直接原因：未按规定作业',
      });
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);

    const row = (await pool.query(
      'SELECT investigator, investigation_process, cause_analysis FROM accidents WHERE id = $1',
      [accidentId],
    )).rows[0];
    expect(row.investigator).toBe('QA3C 调查员');
    expect(row.investigation_process).toContain('QA3C 现场勘查');
    expect(row.cause_analysis).toContain('QA3C 直接原因');
  });

  test('3. 新增结构化调查记录（完整五项）并回读', async () => {
    const res = await request(app)
      .post(`/api/accidents/${accidentId}/investigations`)
      .set(auth(managerToken))
      .send({
        investigator: 'QA3C 调查员',
        investigateDate: '2026-12-02',
        processDetail: 'QA3C 调取监控、询问当事人',
        findings: 'QA3C 未佩戴防护用品',
        conclusion: 'QA3C 当事人负主要责任',
      });
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.data.findings).toBe('QA3C 未佩戴防护用品');

    const rows = (await pool.query(
      'SELECT investigator, process_detail, findings, conclusion FROM accident_investigations WHERE accident_id = $1 AND is_deleted = false',
      [accidentId],
    )).rows;
    expect(rows.length).toBe(1);
    expect(rows[0].conclusion).toContain('QA3C');

    const detail = await request(app).get(`/api/accidents/${accidentId}`).set(auth(adminToken));
    expect(detail.body.data.investigationAssessment.status).toBe('complete');
    expect(detail.body.data.investigationAssessment.evidenceSource).toBe('structured');
  });

  test('4. 新增整改措施 → 提交实施 → 验证通过（状态真实流转）', async () => {
    const create = await request(app)
      .post(`/api/accidents/${accidentId}/rectifications`)
      .set(auth(managerToken))
      .send({
        measureContent: 'QA3C 补齐防护用品并复训',
        responsibleUnit: 'QA3C 作业中心',
        responsiblePerson: 'QA3C 责任人',
        deadline: '2026-12-20',
      });
    expect(create.body.success).toBe(true);
    const rid = create.body.data.id;
    expect(create.body.data.status).toBe('pending');

    const submit = await request(app)
      .post(`/api/accidents/${accidentId}/rectifications/${rid}/submit`)
      .set(auth(managerToken))
      .send({ implementNote: 'QA3C 已补齐防护用品并完成复训' });
    expect(submit.body.success).toBe(true);
    expect(submit.body.data.status).toBe('submitted');

    const verify = await request(app)
      .post(`/api/accidents/${accidentId}/rectifications/${rid}/verify`)
      .set(auth(managerToken))
      .send({ result: 'pass', note: 'QA3C 验证通过' });
    expect(verify.body.success).toBe(true);
    expect(verify.body.data.status).toBe('verified');

    const row = (await pool.query(
      'SELECT measure, responsible_team, responsible_person, deadline, status, implement_note, verified_by, verified_at FROM accident_rectifications WHERE id = $1',
      [rid],
    )).rows[0];
    expect(row.measure).toContain('QA3C 补齐防护用品');
    expect(row.responsible_team).toBe('QA3C 作业中心');
    expect(row.responsible_person).toBe('QA3C 责任人');
    expect(row.status).toBe('已通过');
    expect(row.implement_note).toContain('QA3C 已补齐');
    expect(row.verified_by).toBeTruthy();
    expect(row.verified_at).not.toBeNull();
  });

  test('5. 结案成功并回读事故/整改状态', async () => {
    const res = await request(app)
      .post(`/api/accidents/${accidentId}/close`)
      .set(auth(managerToken))
      .send({});
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.data.status).toBe('closed');

    const state = (await pool.query('SELECT status, close_date FROM accidents WHERE id = $1', [accidentId])).rows[0];
    expect(state.status).toBe('已结案');
    expect(state.close_date).not.toBeNull();
  });

  test('6. 重复结案被后端拒绝并返回真实原因', async () => {
    const res = await request(app)
      .post(`/api/accidents/${accidentId}/close`)
      .set(auth(managerToken))
      .send({});
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(false);
    expect(res.body.message).toContain('重复结案');
  });

  test('7. 结案后修改调查摘要/调查记录被后端拒绝', async () => {
    const summary = await request(app)
      .put(`/api/accidents/${accidentId}/investigation`)
      .set(auth(adminToken))
      .send({ investigator: 'QA3C 事后篡改' });
    expect(summary.body.success).toBe(false);
    expect(summary.body.message).toContain('已结案');

    const iid = (await pool.query(
      'SELECT id FROM accident_investigations WHERE accident_id = $1 AND is_deleted = false LIMIT 1',
      [accidentId],
    )).rows[0].id;
    const record = await request(app)
      .put(`/api/accidents/${accidentId}/investigations/${iid}`)
      .set(auth(adminToken))
      .send({ findings: 'QA3C 事后篡改' });
    expect(record.body.success).toBe(false);
    expect(record.body.message).toContain('已结案');
  });
});

describe('FIX-01 调查完整性结案守卫保持 + 角色边界', () => {
  test('调查缺失且整改已通过仍拒绝结案（真实阻断原因）', async () => {
    const accident = await createAccident('调查缺失拒绝结案');
    const create = await request(app)
      .post(`/api/accidents/${accident.id}/rectifications`)
      .set(auth(adminToken))
      .send({
        measureContent: 'QA3C 整改措施',
        responsibleUnit: 'QA3C 单位',
        responsiblePerson: 'QA3C 责任人',
        deadline: '2026-12-20',
      });
    const rid = create.body.data.id;
    await request(app).post(`/api/accidents/${accident.id}/rectifications/${rid}/submit`)
      .set(auth(adminToken)).send({ implementNote: 'QA3C 已完成' });
    await request(app).post(`/api/accidents/${accident.id}/rectifications/${rid}/verify`)
      .set(auth(adminToken)).send({ result: 'pass' });

    const close = await request(app)
      .post(`/api/accidents/${accident.id}/close`)
      .set(auth(adminToken))
      .send({});
    expect(close.body.success).toBe(false);
    expect(close.body.message).toContain('调查证据缺失');
    const state = (await pool.query('SELECT status FROM accidents WHERE id = $1', [accident.id])).rows[0];
    expect(state.status).toBe('处理中');
  });

  test('viewer：读写均拒绝（读取 403，写操作 403）', async () => {
    // RDFIX-01：事故模块读取权限收敛为 admin / hse_manager，viewer 不再具备事故读取能力
    const list = await request(app).get('/api/accidents').set(auth(viewerToken));
    expect(list.status).toBe(403);
    expect(list.body.code).toBe(403);
    expect(list.body.data).toBeUndefined();

    const create = await request(app)
      .post('/api/accidents')
      .set(auth(viewerToken))
      .send({ accident_date: '2026-12-02', description: `${PREFIX}viewer 越权` });
    expect(create.status).toBe(403);

    const investigation = await request(app)
      .post('/api/accidents/1/investigations')
      .set(auth(viewerToken))
      .send({ investigator: 'x', investigateDate: '2026-12-02' });
    expect(investigation.status).toBe(403);
  });

  test('admin 与 hse_manager 均具备事故写权限（既有边界不扩大）', async () => {
    const created = await createAccident('权限边界');
    expect(Number(created.id)).toBeGreaterThan(0);
    const managerUpdate = await request(app)
      .put(`/api/accidents/${created.id}/investigation`)
      .set(auth(managerToken))
      .send({ investigator: 'QA3C 经理调查员' });
    expect(managerUpdate.body.success).toBe(true);
  });
});
