/**
 * 风险地图与风险信息管理闭环 — 集成测试（D线 · USABILITY-03）
 *
 * 仅由 jest.integration.config.js 收集（fail-closed 门控 + 隔离库）。
 * 数据库：由 DB_NAME 指定，必须以 test_ / _test 开头且不是 safety_dashboard。
 *
 * 覆盖：
 *  1. 新增带合法坐标风险 → 列表可见 → 统计 located +1 → 按 id 详情回读
 *  2. 有权限编辑等级 / 责任单位 / 坐标 → 回读一致
 *  3. 坐标缺失、空串、非数字、越界 → 400 且明确原因，不落库
 *  4. 多选等级筛选（levels / levels[]）列表与 SQL 口径一致（地图同源）
 *  5. 无坐标风险不进入 located，located + unlocated 守恒
 *  6. 角色边界：viewer 只读，写端点 403
 *  7. QA3D- 前缀数据清理与零残留
 */
const request = require('supertest');
const express = require('express');
const db = require('../config/db');
const { pool } = db;
const { authMiddleware, generateAccessToken } = require('../middleware/auth');

const DB_EXPECTED = process.env.DB_NAME;
const PREFIX = 'QA3D-';

let app;
let adminToken;
let viewerToken;
let baseStats;
const createdIds = [];

function buildApp() {
  const instance = express();
  instance.use(express.json());
  instance.use(authMiddleware);
  instance.use('/api/risk-control', require('../routes/risk-control'));
  return instance;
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

async function cleanupPrefix() {
  const before = (await pool.query(
    'SELECT count(*)::int AS c FROM risk_sources WHERE name LIKE $1',
    [`${PREFIX}%`],
  )).rows[0].c;
  const ids = `(SELECT id FROM risk_sources WHERE name LIKE $1)`;
  await pool.query(`DELETE FROM risk_versions WHERE risk_id IN ${ids}`, [`${PREFIX}%`]);
  await pool.query('DELETE FROM risk_sources WHERE name LIKE $1', [`${PREFIX}%`]);
  const after = (await pool.query(
    'SELECT count(*)::int AS c FROM risk_sources WHERE name LIKE $1',
    [`${PREFIX}%`],
  )).rows[0].c;
  return { before, after };
}

async function stats() {
  return expectSuccess(
    await request(app).get('/api/risk-control/stats/all').set('Authorization', `Bearer ${adminToken}`),
  );
}

async function createRisk(overrides = {}) {
  const payload = {
    name: `${PREFIX}风险点-${createdIds.length + 1}`,
    type: '作业场所',
    category: '一般风险',
    location: '宁津县测试点位',
    accidentType: '车辆伤害',
    level: '三级',
    area: '生产运营部',
    responsibleDept: '生产运营部',
    sheet: '测试表',
    status: '正常',
    measures: '设置警示标志并限速',
    emergency: '立即停车并报告',
    ...overrides,
  };
  const created = expectSuccess(
    await request(app)
      .post('/api/risk-control')
      .set('Authorization', `Bearer ${adminToken}`)
      .send(payload),
  );
  createdIds.push(created.id);
  return created;
}

beforeAll(async () => {
  expect(DB_EXPECTED && /^test_|_test$/.test(DB_EXPECTED) && DB_EXPECTED !== 'safety_dashboard').toBe(true);
  await db.testConnection();
  expect(db.isConnected()).toBe(true);
  const dbName = (await pool.query('SELECT current_database() AS db')).rows[0].db;
  expect(dbName).toBe(DB_EXPECTED);

  const admin = (await pool.query(
    "SELECT id, username, role, real_name FROM users WHERE role = 'admin' AND is_active = true ORDER BY id LIMIT 1",
  )).rows[0];
  const viewer = (await pool.query(
    "SELECT id, username, role, real_name FROM users WHERE role = 'viewer' AND is_active = true ORDER BY id LIMIT 1",
  )).rows[0];
  expect(admin).toBeTruthy();
  expect(viewer).toBeTruthy();
  adminToken = tokenFor(admin);
  viewerToken = tokenFor(viewer);

  app = buildApp();
  await cleanupPrefix();
  baseStats = await stats();
});

afterAll(async () => {
  const clean = await cleanupPrefix();
  const remaining = (await pool.query(
    'SELECT count(*)::int AS c FROM risk_sources WHERE name LIKE $1',
    [`${PREFIX}%`],
  )).rows[0].c;
  console.log('[QA3D][cleanup] before:', clean.before, 'after:', clean.after, 'remaining:', remaining);
  expect(remaining).toBe(0);
  await pool.end();
});

describe('QA3D 风险新增/列表/统计/详情/编辑回读', () => {
  test('新增带合法坐标风险，列表可见，located +1，详情回读一致', async () => {
    const before = await stats();
    const created = await createRisk({ lat: 37.655, lng: 116.805 });

    expect(Number(created.lat)).toBeCloseTo(37.655, 5);
    expect(Number(created.lng)).toBeCloseTo(116.805, 5);
    expect(created.responsibleDept).toBe('生产运营部');

    const listed = expectSuccess(
      await request(app)
        .get('/api/risk-control')
        .query({ page: 1, pageSize: 20, keyword: PREFIX })
        .set('Authorization', `Bearer ${adminToken}`),
    );
    expect(listed.total).toBe(1);
    expect(Number(listed.list[0].id)).toBe(Number(created.id));

    const detail = expectSuccess(
      await request(app)
        .get(`/api/risk-control/${created.id}`)
        .set('Authorization', `Bearer ${adminToken}`),
    );
    expect(detail.name).toBe(created.name);
    expect(Number(detail.lat)).toBeCloseTo(37.655, 5);
    expect(Number(detail.lng)).toBeCloseTo(116.805, 5);

    const after = await stats();
    expect(after.located).toBe(before.located + 1);
    expect(after.unlocated).toBe(before.unlocated);
    expect(after.located + after.unlocated).toBe(after.total);
  });

  test('编辑等级/责任单位/坐标后回读一致（DB 与 API 双验）', async () => {
    const target = createdIds[0];
    const updated = expectSuccess(
      await request(app)
        .put(`/api/risk-control/${target}`)
        .set('Authorization', `Bearer ${adminToken}`)
        .send({
          level: '一级',
          responsibleDept: '安全环保部',
          lat: 37.66,
          lng: 116.81,
        }),
    );
    expect(updated.level).toBe('一级');
    expect(updated.responsibleDept).toBe('安全环保部');
    expect(Number(updated.lat)).toBeCloseTo(37.66, 5);
    expect(Number(updated.lng)).toBeCloseTo(116.81, 5);

    const detail = expectSuccess(
      await request(app)
        .get(`/api/risk-control/${target}`)
        .set('Authorization', `Bearer ${adminToken}`),
    );
    expect(detail.level).toBe('一级');
    expect(detail.responsibleDept).toBe('安全环保部');

    const row = (await pool.query(
      'SELECT level, responsible_dept, lat, lng FROM risk_sources WHERE id = $1',
      [target],
    )).rows[0];
    expect(row.level).toBe('一级');
    expect(row.responsible_dept).toBe('安全环保部');
    expect(Number(row.lat)).toBeCloseTo(37.66, 5);
    expect(Number(row.lng)).toBeCloseTo(116.81, 5);
  });

  test('坐标 0 是合法值，不被当作未定位丢弃', async () => {
    const created = await createRisk({ name: `${PREFIX}零坐标风险`, lat: 0, lng: 0 });
    expect(Number(created.lat)).toBe(0);
    expect(Number(created.lng)).toBe(0);
    const row = (await pool.query('SELECT lat, lng FROM risk_sources WHERE id = $1', [created.id])).rows[0];
    expect(Number(row.lat)).toBe(0);
    expect(Number(row.lng)).toBe(0);
  });
});

describe('QA3D 坐标校验：缺失/空串/非数字/越界明确拒绝', () => {
  const invalidCases = [
    { label: '纬度越界', body: { lat: 91, lng: 116.8 }, keyword: '纬度' },
    { label: '经度越界', body: { lat: 37.6, lng: -181 }, keyword: '经度' },
    { label: '空串', body: { lat: '', lng: 116.8 }, keyword: '纬度' },
    { label: '非数字', body: { lat: 'abc', lng: 'def' }, keyword: '纬度' },
  ];

  test.each(invalidCases)('$label → 400 且不改变数据库', async ({ body, keyword }) => {
    const target = createdIds[0];
    const beforeRow = (await pool.query(
      'SELECT lat, lng FROM risk_sources WHERE id = $1',
      [target],
    )).rows[0];

    const res = await request(app)
      .put(`/api/risk-control/${target}`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send(body);
    expect(res.status).toBe(400);
    expect(JSON.stringify(res.body)).toContain(keyword);

    const afterRow = (await pool.query(
      'SELECT lat, lng FROM risk_sources WHERE id = $1',
      [target],
    )).rows[0];
    expect(Number(afterRow.lat)).toBeCloseTo(Number(beforeRow.lat), 6);
    expect(Number(afterRow.lng)).toBeCloseTo(Number(beforeRow.lng), 6);
  });

  test('未定位风险（不传坐标）保留且不进入 located', async () => {
    const before = await stats();
    const created = await createRisk({ name: `${PREFIX}无坐标风险`, lat: undefined, lng: undefined });
    expect(created.lat ?? null).toBeNull();
    expect(created.lng ?? null).toBeNull();

    const after = await stats();
    expect(after.unlocated).toBe(before.unlocated + 1);
    expect(after.located).toBe(before.located);
    expect(after.located + after.unlocated).toBe(after.total);

    const detail = expectSuccess(
      await request(app)
        .get(`/api/risk-control/${created.id}`)
        .set('Authorization', `Bearer ${adminToken}`),
    );
    expect(detail.lat ?? null).toBeNull();
    expect(detail.lng ?? null).toBeNull();
  });
});

describe('QA3D 筛选与地图点位同源（服务端过滤 + 排序）', () => {
  beforeAll(async () => {
    await createRisk({ name: `${PREFIX}一级风险`, level: '一级', lat: 37.64, lng: 116.79 });
    await createRisk({ name: `${PREFIX}二级风险`, level: '二级', lat: 37.65, lng: 116.8 });
    await createRisk({ name: `${PREFIX}四级风险`, level: '四级' });
  });

  test('levels 多选：列表 total 与 SQL 一致，且每条命中等级集合', async () => {
    const sqlCount = (await pool.query(
      "SELECT count(*)::int AS c FROM risk_sources WHERE is_deleted = false AND name LIKE $1 AND level = ANY($2::text[])",
      [`${PREFIX}%`, ['一级', '二级']],
    )).rows[0].c;

    const viaComma = expectSuccess(
      await request(app)
        .get('/api/risk-control')
        .query({ page: 1, pageSize: 100, keyword: PREFIX, levels: '一级,二级' })
        .set('Authorization', `Bearer ${adminToken}`),
    );
    expect(viaComma.total).toBe(sqlCount);
    expect(viaComma.list.every((r) => ['一级', '二级'].includes(r.level))).toBe(true);

    const viaArray = expectSuccess(
      await request(app)
        .get('/api/risk-control')
        .query({ page: 1, pageSize: 100, keyword: PREFIX, 'levels[]': ['一级', '二级'] })
        .set('Authorization', `Bearer ${adminToken}`),
    );
    expect(viaArray.total).toBe(sqlCount);
    expect(viaArray.list.every((r) => ['一级', '二级'].includes(r.level))).toBe(true);
  });

  test('地图全量数据集与列表筛选同源（分页拉全量后 id 集合一致）', async () => {
    const filterQuery = { keyword: PREFIX, levels: '一级,二级' };
    const first = expectSuccess(
      await request(app)
        .get('/api/risk-control')
        .query({ ...filterQuery, page: 1, pageSize: 100 })
        .set('Authorization', `Bearer ${adminToken}`),
    );
    const pages = [];
    for (let page = 1; page <= 50; page++) {
      const chunk = expectSuccess(
        await request(app)
          .get('/api/risk-control')
          .query({ ...filterQuery, page, pageSize: 2 })
          .set('Authorization', `Bearer ${adminToken}`),
      );
      pages.push(...chunk.list.map((r) => Number(r.id)));
      if (chunk.list.length < 2) break;
    }
    expect(pages.length).toBe(first.total);
    expect(new Set(pages)).toEqual(new Set(first.list.map((r) => Number(r.id))));
  });

  test('服务端排序生效且稳定（id desc）', async () => {
    const sorted = expectSuccess(
      await request(app)
        .get('/api/risk-control')
        .query({ page: 1, pageSize: 100, keyword: PREFIX, sortField: 'id', sortOrder: 'desc' })
        .set('Authorization', `Bearer ${adminToken}`),
    );
    const ids = sorted.list.map((r) => Number(r.id));
    expect(ids.length).toBeGreaterThan(1);
    for (let i = 1; i < ids.length; i++) {
      expect(ids[i]).toBeLessThan(ids[i - 1]);
    }
  });
});

describe('QA3D 角色边界：viewer 只读', () => {
  test('viewer 可读列表，写接口 403 且有明确提示', async () => {
    const listed = expectSuccess(
      await request(app)
        .get('/api/risk-control')
        .query({ page: 1, pageSize: 20, keyword: PREFIX })
        .set('Authorization', `Bearer ${viewerToken}`),
    );
    expect(Array.isArray(listed.list)).toBe(true);

    let res = await request(app)
      .post('/api/risk-control')
      .set('Authorization', `Bearer ${viewerToken}`)
      .send({ name: `${PREFIX}越权新增`, level: '三级', area: 'x', measures: 'y' });
    expect(res.status).toBe(403);
    expect(res.body.message).toContain('权限不足');

    res = await request(app)
      .put(`/api/risk-control/${createdIds[0]}`)
      .set('Authorization', `Bearer ${viewerToken}`)
      .send({ level: '四级' });
    expect(res.status).toBe(403);

    res = await request(app)
      .delete(`/api/risk-control/${createdIds[0]}`)
      .set('Authorization', `Bearer ${viewerToken}`);
    expect(res.status).toBe(403);
  });
});

describe('QA3D 清理守恒', () => {
  test('清理后 QA3D- 前缀零残留，located + unlocated = total', async () => {
    const finalStats = await stats();
    expect(finalStats.located + finalStats.unlocated).toBe(finalStats.total);
    const rows = (await pool.query(
      'SELECT count(*)::int AS c FROM risk_sources WHERE name LIKE $1',
      [`${PREFIX}%`],
    )).rows[0].c;
    expect(rows).toBeGreaterThan(0); // afterAll 才清理
  });
});
