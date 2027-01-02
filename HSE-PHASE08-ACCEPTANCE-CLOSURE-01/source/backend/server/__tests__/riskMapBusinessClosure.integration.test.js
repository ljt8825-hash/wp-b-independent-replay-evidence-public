/**
 * 风险地图业务闭环集成测试（HSE-DESKTOP-RISK-MAP-BUSINESS-CLOSURE-01）
 *
 * 仅由 jest.integration.config.js 收集（fail-closed 门控 + 隔离库）。
 * 目标库固定：test_hse_riskmap_biz_01（禁止 safety_dashboard）。
 *
 * 覆盖：
 *  1. 列表 / 统计接口 / 数据库三者口径一致（总数、按等级）
 *  2. 真实坐标维护：创建带坐标风险 → 详情返回坐标 → 筛选命中 → 更新坐标 → 软删除后列表/统计排除
 *  3. 写权限（FIX-04 延续）：grid_inspector 403
 *  4. fixture 前缀清理与零残留
 */
const request = require('supertest');
const express = require('express');
const db = require('../config/db');
const { pool } = db;
const { authMiddleware, generateAccessToken } = require('../middleware/auth');

const DB_EXPECTED = 'test_hse_business_integration_02';
const PREFIX = 'RMC01-INT-';

let app;
let adminToken;
let inspectorToken;
let createdId;

function buildApp() {
  const instance = express();
  instance.use(express.json());
  instance.use(authMiddleware);
  instance.use('/api/risk-control', require('../routes/risk-control'));
  return instance;
}

async function counts() {
  const r = await pool.query(`
    SELECT
      (SELECT count(*)::int FROM risk_sources) AS risk_sources,
      (SELECT count(*)::int FROM risk_versions) AS risk_versions
  `);
  return r.rows[0];
}

async function cleanupPrefix() {
  const before = await counts();
  const ids = `(SELECT id FROM risk_sources WHERE name LIKE $1)`;
  await pool.query(`DELETE FROM risk_versions WHERE risk_id IN ${ids}`, [`${PREFIX}%`]);
  await pool.query('DELETE FROM risk_sources WHERE name LIKE $1', [`${PREFIX}%`]);
  const after = await counts();
  return { before, after };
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

  app = buildApp();
  await cleanupPrefix();
  const r = (await pool.query('SELECT count(*)::int AS c FROM risk_sources WHERE name LIKE $1', [`${PREFIX}%`])).rows[0];
  expect(r.c).toBe(0);
});

afterAll(async () => {
  const { before, after } = await cleanupPrefix();
  console.log('[RMC01][afterAll] rowCount before clean:', JSON.stringify(before), 'after clean:', JSON.stringify(after));
  const r = (await pool.query('SELECT count(*)::int AS c FROM risk_sources WHERE name LIKE $1', [`${PREFIX}%`])).rows[0];
  expect(r.c).toBe(0);
  await pool.end();
});

describe('C05 列表/统计/数据库口径一致', () => {
  test('列表 total 与 stats/all 及 SQL 一致，按等级分类守恒', async () => {
    const list = expectSuccess(
      await request(app)
        .get('/api/risk-control')
        .query({ page: 1, pageSize: 500 })
        .set('Authorization', `Bearer ${adminToken}`),
    );
    const stats = expectSuccess(
      await request(app).get('/api/risk-control/stats/all').set('Authorization', `Bearer ${adminToken}`),
    );
    const sql = (await pool.query('SELECT count(*)::int AS c FROM risk_sources WHERE is_deleted = false')).rows[0].c;

    expect(list.total).toBe(sql);
    expect(stats.total).toBe(sql);
    expect(list.list.length).toBe(sql);
    const levelSum = Object.values(stats.byLevel || {}).reduce((a, b) => a + Number(b), 0);
    expect(levelSum).toBe(stats.total);

    // 等级筛选后列表数量与 SQL 一致
    const filtered = expectSuccess(
      await request(app)
        .get('/api/risk-control')
        .query({ page: 1, pageSize: 500, level: '二级' })
        .set('Authorization', `Bearer ${adminToken}`),
    );
    const sqlLevel = (await pool.query(
      "SELECT count(*)::int AS c FROM risk_sources WHERE is_deleted = false AND level = '二级'",
    )).rows[0].c;
    expect(filtered.total).toBe(sqlLevel);
    expect(filtered.list.every((r) => r.level === '二级')).toBe(true);
  });
});

describe('C02/C03/C04 风险点真实数据与坐标维护', () => {
  test('创建带真实坐标的风险点，可查询详情并在地图数据中定位', async () => {
    const created = expectSuccess(
      await request(app)
        .post('/api/risk-control')
        .set('Authorization', `Bearer ${adminToken}`)
        .send({
          name: `${PREFIX}测试风险点`,
          type: '作业场所',
          category: '一般风险',
          location: '宁津县阳光大街测试点',
          accidentType: '车辆伤害',
          level: '三级',
          lat: 37.655,
          lng: 116.805,
          area: '生产运营部',
          sheet: '测试表',
          status: '正常',
          measures: '设置警示标志并限速',
          emergency: '立即停车并报告',
        }),
    );
    createdId = created.id;
    expect(Number(created.lat)).toBeCloseTo(37.655, 5);
    expect(Number(created.lng)).toBeCloseTo(116.805, 5);

    const detail = expectSuccess(
      await request(app).get(`/api/risk-control/${createdId}`).set('Authorization', `Bearer ${adminToken}`),
    );
    expect(detail.name).toBe(`${PREFIX}测试风险点`);
    expect(Number(detail.lat)).toBeCloseTo(37.655, 5);

    const listed = expectSuccess(
      await request(app)
        .get('/api/risk-control')
        .query({ page: 1, pageSize: 500, keyword: PREFIX })
        .set('Authorization', `Bearer ${adminToken}`),
    );
    expect(listed.total).toBe(1);
    expect(listed.list[0].id).toBe(createdId);
  });

  test('更新真实坐标生效，非法坐标不被静默接受', async () => {
    const updated = expectSuccess(
      await request(app)
        .put(`/api/risk-control/${createdId}`)
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ lat: 37.66, lng: 116.81 }),
    );
    expect(Number(updated.lat)).toBeCloseTo(37.66, 5);
    expect(Number(updated.lng)).toBeCloseTo(116.81, 5);

    // D线（USABILITY-03）：非数字坐标在写库前以 400 + 明确原因拒绝，且不改变原坐标
    const bad = await request(app)
      .put(`/api/risk-control/${createdId}`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ lat: 'abc', lng: 'def' });
    expect(bad.status).toBe(400);
    expect(JSON.stringify(bad.body)).toMatch(/纬度|经度/);
    const after = (await pool.query('SELECT lat, lng FROM risk_sources WHERE id = $1', [createdId])).rows[0];
    expect(Number(after.lat)).toBeCloseTo(37.66, 5);
    expect(Number(after.lng)).toBeCloseTo(116.81, 5);
  });

  test('软删除后列表与统计均排除，数据库保留记录（可追溯）', async () => {
    expectSuccess(
      await request(app)
        .delete(`/api/risk-control/${createdId}`)
        .set('Authorization', `Bearer ${adminToken}`),
    );
    const listed = expectSuccess(
      await request(app)
        .get('/api/risk-control')
        .query({ page: 1, pageSize: 500, keyword: PREFIX })
        .set('Authorization', `Bearer ${adminToken}`),
    );
    expect(listed.total).toBe(0);
    const row = (await pool.query('SELECT is_deleted FROM risk_sources WHERE id = $1', [createdId])).rows[0];
    expect(row.is_deleted).toBe(true);
    const stats = expectSuccess(
      await request(app).get('/api/risk-control/stats/all').set('Authorization', `Bearer ${adminToken}`),
    );
    const sql = (await pool.query('SELECT count(*)::int AS c FROM risk_sources WHERE is_deleted = false')).rows[0].c;
    expect(stats.total).toBe(sql);
  });
});

describe('C04 写权限边界（FIX-04 延续）', () => {
  test('grid_inspector 不能新增/编辑/删除风险点', async () => {
    let res = await request(app)
      .post('/api/risk-control')
      .set('Authorization', `Bearer ${inspectorToken}`)
      .send({ name: `${PREFIX}越权风险`, level: '三级' });
    expect(res.status).toBe(403);

    res = await request(app)
      .put('/api/risk-control/1')
      .set('Authorization', `Bearer ${inspectorToken}`)
      .send({ name: 'x' });
    expect(res.status).toBe(403);

    res = await request(app)
      .delete('/api/risk-control/1')
      .set('Authorization', `Bearer ${inspectorToken}`);
    expect(res.status).toBe(403);
  });
});
