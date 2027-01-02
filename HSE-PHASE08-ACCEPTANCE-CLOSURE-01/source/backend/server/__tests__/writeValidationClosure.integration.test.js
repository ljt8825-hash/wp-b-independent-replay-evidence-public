/**
 * HSE-P1-BUSINESS-WRITE-VALIDATION-CLOSURE-01 — 空载荷入库与必填校验修复（集成测试）
 *
 * 仅由 jest.integration.config.js 收集（fail-closed 门控 + 隔离库）。
 * 目标库固定 test_hse_fix_p1_write_01（server/.env 已配置），禁止连接生产库。
 *
 * 覆盖三接口在「任何 DB 写入之前」返回 400：
 *  1. POST /api/hazards            —— description / measure / checkDate
 *  2. POST /api/training/plans     —— title / planType / trainingType / targetAudience / startDate / endDate
 *  3. POST /api/risk-control       —— name / level / area / measures（坐标：未定位允许，伪坐标拒绝）
 *
 * 每个失败用例后核对目标表记录数未增加；合法载荷成功后核对 +1；结束时清理自建记录。
 */
const request = require('supertest');
const express = require('express');
const db = require('../config/db');
const { pool } = db;
const { authMiddleware } = require('../middleware/auth');

const EXPECTED_DB = 'test_hse_fix_p1_write_01';
const PREFIX = 'WVC01-';

let app;
let auth = {};

function buildApp() {
  const instance = express();
  instance.use(express.json());
  instance.use('/api/auth', require('../routes/auth'));
  instance.use('/api', authMiddleware);
  instance.use('/api/hazards', require('../routes/hazards'));
  instance.use('/api/training', require('../routes/training'));
  instance.use('/api/risk-control', require('../routes/risk-control'));
  return instance;
}

async function countAll(table) {
  const allowed = ['hazards', 'training_plans', 'risk_sources'];
  if (!allowed.includes(table)) throw new Error(`非法表名: ${table}`);
  const r = await pool.query(`SELECT count(*)::int AS total FROM ${table}`);
  return r.rows[0].total;
}

/**
 * 断言请求被 400 拒绝，且目标表记录数未增加
 * @returns {import('supertest').Response}
 */
async function expectRejected(table, path, payload, expectedPaths = []) {
  const before = await countAll(table);
  const res = await request(app).post(path).set(auth).send(payload);

  expect(res.status).toBe(400);
  expect(res.body.success).toBe(false);
  expect(res.body.code).toBe(400);
  expect(res.body.message).toBe('请求参数校验失败');
  expect(Array.isArray(res.body.errors)).toBe(true);
  expect(res.body.errors.length).toBeGreaterThan(0);

  const paths = res.body.errors.map((e) => e.path);
  for (const p of expectedPaths) {
    expect(paths).toContain(p);
  }

  const after = await countAll(table);
  expect(after).toBe(before);
  return res;
}

async function cleanupAll() {
  // 隐患
  await pool.query('DELETE FROM hazards WHERE description LIKE $1', [`${PREFIX}%`]);
  // 培训计划
  await pool.query('DELETE FROM training_plans WHERE title LIKE $1', [`${PREFIX}%`]);
  // 风险点（先删版本履历，避免外键阻止）
  await pool.query(
    'DELETE FROM risk_versions WHERE risk_id IN (SELECT id FROM risk_sources WHERE name LIKE $1)',
    [`${PREFIX}%`],
  );
  await pool.query('DELETE FROM risk_sources WHERE name LIKE $1', [`${PREFIX}%`]);
}

async function residual() {
  const r = await pool.query(`
    SELECT
      (SELECT count(*)::int FROM hazards WHERE description LIKE $1) AS hazards,
      (SELECT count(*)::int FROM training_plans WHERE title LIKE $1) AS training_plans,
      (SELECT count(*)::int FROM risk_sources WHERE name LIKE $1) AS risk_sources
  `, [`${PREFIX}%`]);
  return r.rows[0];
}

beforeAll(async () => {
  await db.testConnection();

  const dbName = await pool.query('SELECT current_database() AS name');
  // 目标库硬校验：只允许隔离测试库
  expect(dbName.rows[0].name).toBe(EXPECTED_DB);

  app = buildApp();

  const loginRes = await request(app)
    .post('/api/auth/login')
    .send({ username: 'qa_admin', password: 'Hse@2026Test' });
  expect(loginRes.status).toBe(200);
  expect(loginRes.body.success).toBe(true);
  auth = { Authorization: `Bearer ${loginRes.body.data.token}` };

  // 起点无残留
  await cleanupAll();
});

afterAll(async () => {
  await cleanupAll();
  const left = await residual();
  expect(left.hazards).toBe(0);
  expect(left.training_plans).toBe(0);
  expect(left.risk_sources).toBe(0);
  await pool.end();
});

// ============================================================
// 1. 隐患 POST /api/hazards
// ============================================================
describe('POST /api/hazards — 必填校验', () => {
  const PATH = '/api/hazards';
  const TABLE = 'hazards';

  const valid = () => ({
    description: `${PREFIX}测试隐患描述`,
    measure: `${PREFIX}测试整改措施`,
    checkDate: '2026-12-01',
    hazardType: '消防',
    riskLevel: '重大',
    location: `${PREFIX}测试位置`,
  });

  test('{} 空对象 → 400，且不落库', async () => {
    await expectRejected(TABLE, PATH, {}, ['description', 'measure', 'checkDate']);
  });

  test.each([
    ['description', 'description'],
    ['measure', 'measure'],
    ['checkDate', 'checkDate'],
  ])('缺少必填字段 %s → 400，且不落库', async (field, path) => {
    const payload = valid();
    delete payload[field];
    await expectRejected(TABLE, PATH, payload, [path]);
  });

  test.each([
    ['description', 'description'],
    ['measure', 'measure'],
    ['checkDate', 'checkDate'],
  ])('必填字段 %s 为空字符串 → 400，且不落库', async (field, path) => {
    const payload = { ...valid(), [field]: '' };
    await expectRejected(TABLE, PATH, payload, [path]);
  });

  test.each([
    ['description', 'description'],
    ['measure', 'measure'],
    ['checkDate', 'checkDate'],
  ])('必填字段 %s 为纯空格 → 400，且不落库', async (field, path) => {
    const payload = { ...valid(), [field]: '   ' };
    await expectRejected(TABLE, PATH, payload, [path]);
  });

  test('字段类型错误（数组/数字/对象）→ 400，且不落库', async () => {
    await expectRejected(TABLE, PATH, { ...valid(), description: ['不是字符串'] }, ['description']);
    await expectRejected(TABLE, PATH, { ...valid(), measure: 12345 }, ['measure']);
    await expectRejected(TABLE, PATH, { ...valid(), checkDate: 20261201 }, ['checkDate']);
  });

  test('合法完整载荷 → 200 成功且库中 +1', async () => {
    const before = await countAll(TABLE);
    const res = await request(app).post(PATH).set(auth).send(valid());

    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.data).toBeDefined();
    expect(res.body.data.id).toBeDefined();

    expect(await countAll(TABLE)).toBe(before + 1);

    const row = await pool.query('SELECT description, measure, hazard_date::text AS d FROM hazards WHERE id = $1', [res.body.data.id]);
    expect(row.rows[0].description).toBe(valid().description);
    expect(row.rows[0].measure).toBe(valid().measure);
    expect(row.rows[0].d).toBe('2026-12-01');
  });
});

// ============================================================
// 2. 培训计划 POST /api/training/plans
// ============================================================
describe('POST /api/training/plans — 必填校验', () => {
  const PATH = '/api/training/plans';
  const TABLE = 'training_plans';

  const valid = () => ({
    title: `${PREFIX}年度安全培训计划`,
    planType: 'annual',
    trainingType: '安全培训',
    targetAudience: '全员',
    startDate: '2026-12-01',
    endDate: '2026-12-02',
    plannedAttendees: 50,
    location: `${PREFIX}培训室`,
  });

  const requiredFields = ['title', 'planType', 'trainingType', 'targetAudience', 'startDate', 'endDate'];

  test('{} 空对象 → 400，且不落库', async () => {
    await expectRejected(TABLE, PATH, {}, requiredFields);
  });

  test.each(requiredFields)('缺少必填字段 %s → 400，且不落库', async (field) => {
    const payload = valid();
    delete payload[field];
    await expectRejected(TABLE, PATH, payload, [field]);
  });

  test.each(requiredFields)('必填字段 %s 为空字符串 → 400，且不落库', async (field) => {
    await expectRejected(TABLE, PATH, { ...valid(), [field]: '' }, [field]);
  });

  test.each(requiredFields)('必填字段 %s 为纯空格 → 400，且不落库', async (field) => {
    await expectRejected(TABLE, PATH, { ...valid(), [field]: '   ' }, [field]);
  });

  test('字段类型错误（数组/数字）→ 400，且不落库', async () => {
    await expectRejected(TABLE, PATH, { ...valid(), title: ['不是字符串'] }, ['title']);
    await expectRejected(TABLE, PATH, { ...valid(), startDate: 20261201 }, ['startDate']);
  });

  test('培训结束时间早于开始时间 → 400，且不落库', async () => {
    await expectRejected(TABLE, PATH, { ...valid(), startDate: '2026-12-05', endDate: '2026-12-02' }, ['endDate']);
  });

  test('合法完整载荷 → 200 成功且库中 +1', async () => {
    const before = await countAll(TABLE);
    const res = await request(app).post(PATH).set(auth).send(valid());

    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.data.id).toBeDefined();

    expect(await countAll(TABLE)).toBe(before + 1);

    const row = await pool.query(
      'SELECT title, target_audience, start_date::text AS s, end_date::text AS e FROM training_plans WHERE id = $1',
      [res.body.data.id],
    );
    expect(row.rows[0].title).toBe(valid().title);
    expect(row.rows[0].target_audience).toBe('全员');
    expect(row.rows[0].s).toBe('2026-12-01');
    expect(row.rows[0].e).toBe('2026-12-02');
  });
});

// ============================================================
// 3. 风险点 POST /api/risk-control
// ============================================================
describe('POST /api/risk-control — 必填与坐标校验', () => {
  const PATH = '/api/risk-control';
  const TABLE = 'risk_sources';

  const valid = () => ({
    name: `${PREFIX}测试风险点`,
    level: '四级',
    area: '城区',
    measures: `${PREFIX}管控措施`,
    type: '火灾',
  });

  const requiredFields = ['name', 'level', 'area', 'measures'];

  test('{} 空对象 → 400，且不落库', async () => {
    await expectRejected(TABLE, PATH, {}, requiredFields);
  });

  test.each(requiredFields)('缺少必填字段 %s → 400，且不落库', async (field) => {
    const payload = valid();
    delete payload[field];
    await expectRejected(TABLE, PATH, payload, [field]);
  });

  test.each(requiredFields)('必填字段 %s 为空字符串 → 400，且不落库', async (field) => {
    await expectRejected(TABLE, PATH, { ...valid(), [field]: '' }, [field]);
  });

  test.each(requiredFields)('必填字段 %s 为纯空格 → 400，且不落库', async (field) => {
    await expectRejected(TABLE, PATH, { ...valid(), [field]: '   ' }, [field]);
  });

  test('字段类型错误（数组/数字/对象）→ 400，且不落库', async () => {
    await expectRejected(TABLE, PATH, { ...valid(), name: ['不是字符串'] }, ['name']);
    await expectRejected(TABLE, PATH, { ...valid(), level: 4 }, ['level']);
    await expectRejected(TABLE, PATH, { ...valid(), area: { a: 1 } }, ['area']);
  });

  test('伪坐标（"" / "abc" / "NaN" / 数组）→ 400，且不落库', async () => {
    await expectRejected(TABLE, PATH, { ...valid(), lat: '', lng: '' }, ['lat', 'lng']);
    await expectRejected(TABLE, PATH, { ...valid(), lat: 'abc' }, ['lat']);
    await expectRejected(TABLE, PATH, { ...valid(), lat: 'NaN' }, ['lat']);
    await expectRejected(TABLE, PATH, { ...valid(), lat: [36.5], lng: [116.2] }, ['lat', 'lng']);
  });

  test('未定位（缺省坐标）可创建，库中坐标为 NULL', async () => {
    const before = await countAll(TABLE);
    const res = await request(app).post(PATH).set(auth).send(valid());

    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.data.id).toBeDefined();

    expect(await countAll(TABLE)).toBe(before + 1);

    const row = await pool.query('SELECT lat, lng FROM risk_sources WHERE id = $1', [res.body.data.id]);
    expect(row.rows[0].lat).toBeNull();
    expect(row.rows[0].lng).toBeNull();
  });

  test('显式 null 坐标视为未定位，可创建且库中为 NULL', async () => {
    const before = await countAll(TABLE);
    const res = await request(app).post(PATH).set(auth).send({ ...valid(), name: `${PREFIX}未定位风险点2`, lat: null, lng: null });

    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(await countAll(TABLE)).toBe(before + 1);

    const row = await pool.query('SELECT lat, lng FROM risk_sources WHERE id = $1', [res.body.data.id]);
    expect(row.rows[0].lat).toBeNull();
    expect(row.rows[0].lng).toBeNull();
  });

  test('合法坐标（数字/数字字符串）→ 200 成功且坐标正确落库', async () => {
    const before = await countAll(TABLE);
    const res = await request(app)
      .post(PATH)
      .set(auth)
      .send({ ...valid(), name: `${PREFIX}已定位风险点`, lat: '36.5', lng: 116.2 });

    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(await countAll(TABLE)).toBe(before + 1);

    const row = await pool.query('SELECT lat, lng FROM risk_sources WHERE id = $1', [res.body.data.id]);
    expect(Number(row.rows[0].lat)).toBe(36.5);
    expect(Number(row.rows[0].lng)).toBe(116.2);
  });
});
