/**
 * 事故管理 FIX-01 集成测试（HSE-DESKTOP-PARALLEL-BUSINESS-CLOSURE-02-FIX-01 / A 线）
 *
 * 仅由 jest.integration.config.js 收集（fail-closed 门控 + 隔离库）。
 * 目标库固定：test_hse_business_integration_02（整合候选隔离库，禁止 safety_dashboard）。
 *
 * 覆盖：
 *  A-FIX-01：结构只读校验（迁移后 ready，业务接口 200；DDL 移除由单测静态断言）
 *  A-FIX-02：事故主记录与整改措施统一写锁（新增/修改/提交/验证 vs 结案、重复结案、已结案写入）
 *  A-FIX-03：年度统计以 accident_date 为唯一权威字段（跨年、改日期、历史 year 不一致）
 */
const request = require('supertest');
const express = require('express');
const db = require('../config/db');
const { pool } = db;
const { authMiddleware, generateAccessToken } = require('../middleware/auth');

const DB_EXPECTED = 'test_hse_business_integration_02';
const PREFIX = 'AFIX01-INT-';

let app;
let adminToken;

function buildApp() {
  const instance = express();
  instance.use(express.json());
  instance.use(authMiddleware);
  instance.use('/api/accidents', require('../routes/accidents'));
  return instance;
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

async function counts() {
  const r = await pool.query(`
    SELECT
      (SELECT count(*)::int FROM accidents) AS accidents,
      (SELECT count(*)::int FROM accident_rectifications) AS accident_rectifications
  `);
  return r.rows[0];
}

async function cleanupPrefix() {
  const before = await counts();
  const ids = `(SELECT id FROM accidents WHERE description LIKE $1)`;
  await pool.query(`DELETE FROM accident_investigations WHERE accident_id IN ${ids}`, [`${PREFIX}%`]);
  await pool.query(`DELETE FROM accident_rectifications WHERE accident_id IN ${ids}`, [`${PREFIX}%`]);
  await pool.query(`DELETE FROM accident_versions WHERE accident_id IN ${ids}`, [`${PREFIX}%`]);
  await pool.query(`DELETE FROM accident_attachments WHERE accident_id IN ${ids}`, [`${PREFIX}%`]);
  await pool.query('DELETE FROM accidents WHERE description LIKE $1', [`${PREFIX}%`]);
  const after = await counts();
  return { before, after };
}

async function residual() {
  const r = await pool.query('SELECT count(*)::int AS c FROM accidents WHERE description LIKE $1', [`${PREFIX}%`]);
  return r.rows[0].c;
}

async function createAccident(desc, status = 'processing', accidentDate = '2026-11-30', extra = {}) {
  return expectSuccess(await request(app)
    .post('/api/accidents')
    .set('Authorization', `Bearer ${adminToken}`)
    .send({
      accident_date: accidentDate,
      description: `${PREFIX}${desc}`,
      title: `${PREFIX}${desc}`,
      level: '一般',
      accident_type: '道路交通事故',
      status,
      location: '隔离测试地点',
      // USABILITY-CLOSURE-02-FIX-01：结案新增「调查完整性」服务端硬条件。
      // 本套件聚焦 A-FIX-02 整改-结案锁；补全调查摘要以满足新契约，不改变既有锁断言。
      investigator: 'FIX01测试调查员',
      investigation_process: '现场勘查、询问当事人、调取监控',
      cause_analysis: '直接原因：未保持安全车距；间接原因：培训不足',
      ...extra,
    }));
}

async function createRect(accidentId, content = '整改措施') {
  return expectSuccess(await request(app)
    .post(`/api/accidents/${accidentId}/rectifications`)
    .set('Authorization', `Bearer ${adminToken}`)
    .send({ measureContent: content, responsibleUnit: '环卫作业一队', responsiblePerson: '张队长', deadline: '2026-12-31' }));
}

async function submitRect(accidentId, rid, note = '已完成整改') {
  return expectSuccess(await request(app)
    .post(`/api/accidents/${accidentId}/rectifications/${rid}/submit`)
    .set('Authorization', `Bearer ${adminToken}`)
    .send({ implementNote: note }));
}

async function verifyRect(accidentId, rid) {
  return expectSuccess(await request(app)
    .post(`/api/accidents/${accidentId}/rectifications/${rid}/verify`)
    .set('Authorization', `Bearer ${adminToken}`)
    .send({ result: 'pass', note: '现场复核通过' }));
}

async function closeAccident(accidentId) {
  return request(app)
    .post(`/api/accidents/${accidentId}/close`)
    .set('Authorization', `Bearer ${adminToken}`)
    .send({});
}

async function rectCount(accidentId) {
  const r = await pool.query(
    'SELECT count(*)::int AS c FROM accident_rectifications WHERE accident_id = $1 AND is_deleted = false',
    [accidentId],
  );
  return r.rows[0].c;
}

async function accidentStatus(accidentId) {
  const r = await pool.query('SELECT status FROM accidents WHERE id = $1', [accidentId]);
  return r.rows[0] ? r.rows[0].status : null;
}

async function prepareClosableAccident(desc) {
  const accident = await createAccident(desc);
  const rect = await createRect(accident.id);
  await submitRect(accident.id, rect.id);
  await verifyRect(accident.id, rect.id);
  return accident;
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

  app = buildApp();
  const { after } = await cleanupPrefix();
  console.log('[AFIX01][beforeAll] rowCount after pre-clean:', JSON.stringify(after));
  expect(await residual()).toBe(0);
});

afterAll(async () => {
  const { before, after } = await cleanupPrefix();
  console.log('[AFIX01][afterAll] rowCount before clean:', JSON.stringify(before), 'after clean:', JSON.stringify(after));
  expect(await residual()).toBe(0);
  await pool.end();
});

describe('A-FIX-01 结构只读校验（无运行时 DDL）', () => {
  test('迁移后结构就绪：stats/list/rectifications 正常返回', async () => {
    const stats = expectSuccess(await request(app)
      .get('/api/accidents/stats/all').set('Authorization', `Bearer ${adminToken}`));
    expect(typeof stats.total).toBe('number');

    const list = expectSuccess(await request(app)
      .get('/api/accidents?page=1&pageSize=1').set('Authorization', `Bearer ${adminToken}`));
    expect(Array.isArray(list.list)).toBe(true);
  });

  test('所需表/列在隔离库真实存在（information_schema）', async () => {
    const r = await pool.query(`
      SELECT table_name, column_name FROM information_schema.columns
       WHERE table_schema = 'public'
         AND ((table_name = 'accidents' AND column_name IN ('investigator','investigation_process'))
           OR (table_name = 'accident_rectifications' AND column_name IN ('implement_note','submitted_at','verified_by','verify_note','verified_at')))
    `);
    expect(r.rows).toHaveLength(7);
  });
});

describe('A-FIX-02 统一写锁：整改措施 vs 结案', () => {
  test('新增整改与结案并发：二者仅一个成功，结案后无新增待整改', async () => {
    for (let i = 0; i < 3; i += 1) {
      const accident = await prepareClosableAccident(`并发-新增-${i}`);
      const [closeRes, createRes] = await Promise.all([
        closeAccident(accident.id),
        request(app)
          .post(`/api/accidents/${accident.id}/rectifications`)
          .set('Authorization', `Bearer ${adminToken}`)
          .send({ measureContent: `并发新增-${i}`, responsibleUnit: '某单位', deadline: '2026-12-31' }),
      ]);
      const closeOk = closeRes.body && closeRes.body.success === true;
      const createOk = createRes.body && createRes.body.success === true;
      expect([closeOk, createOk].filter(Boolean)).toHaveLength(1);

      const status = await accidentStatus(accident.id);
      const cnt = await rectCount(accident.id);
      if (closeOk) {
        expect(status).toBe('已结案');
        expect(cnt).toBe(1); // 只有结案前已验证的那一条
      } else {
        expect(normalizeCn(status)).not.toBe('closed');
        expect(cnt).toBe(2);
      }
    }
  });

  test('修改整改与结案并发：结案不得在存在待整改措施时成功', async () => {
    const accident = await createAccident('并发-修改');
    const pending = await createRect(accident.id, '待修改措施');
    const [closeRes, updateRes] = await Promise.all([
      closeAccident(accident.id),
      request(app)
        .put(`/api/accidents/${accident.id}/rectifications/${pending.id}`)
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ measureContent: '并发修改后的措施' }),
    ]);
    expect(closeRes.body.success).toBe(false);
    expect(updateRes.body.success).toBe(true);
    expect(await accidentStatus(accident.id)).not.toBe('已结案');

    const row = (await pool.query(
      'SELECT measure, status FROM accident_rectifications WHERE id = $1', [pending.id],
    )).rows[0];
    expect(row.measure).toBe('并发修改后的措施');
    expect(row.status).toBe('待整改');
  });

  test('提交验证与结案并发：未验证通过前结案不得成功', async () => {
    const accident = await createAccident('并发-提交');
    const rect = await createRect(accident.id, '待提交措施');
    const [submitRes, closeRes] = await Promise.all([
      request(app)
        .post(`/api/accidents/${accident.id}/rectifications/${rect.id}/submit`)
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ implementNote: '并发提交实施情况' }),
      closeAccident(accident.id),
    ]);
    expect(submitRes.body.success).toBe(true);
    expect(closeRes.body.success).toBe(false);
    expect(await accidentStatus(accident.id)).not.toBe('已结案');
  });

  test('验证通过与结案并发：结案成功时整改必须全部已验证', async () => {
    for (let i = 0; i < 3; i += 1) {
      const accident = await createAccident(`并发-验证-${i}`);
      const rect = await createRect(accident.id, `待验证措施-${i}`);
      await submitRect(accident.id, rect.id);
      const [verifyRes, closeRes] = await Promise.all([
        request(app)
          .post(`/api/accidents/${accident.id}/rectifications/${rect.id}/verify`)
          .set('Authorization', `Bearer ${adminToken}`)
          .send({ result: 'pass', note: '并发验证' }),
        closeAccident(accident.id),
      ]);
      const verifyOk = verifyRes.body.success === true;
      const closeOk = closeRes.body.success === true;
      const status = await accidentStatus(accident.id);
      if (closeOk) {
        expect(status).toBe('已结案');
        const unverified = (await pool.query(
          `SELECT count(*)::int AS c FROM accident_rectifications
            WHERE accident_id = $1 AND is_deleted = false AND status <> '已通过'`, [accident.id],
        )).rows[0].c;
        expect(unverified).toBe(0);
      } else {
        expect(status).not.toBe('已结案');
        expect(verifyOk).toBe(true);
      }
    }
  });

  test('重复结案：并发两次结案仅一次成功', async () => {
    const accident = await prepareClosableAccident('并发-重复结案');
    const [a, b] = await Promise.all([closeAccident(accident.id), closeAccident(accident.id)]);
    const okCount = [a, b].filter((r) => r.body && r.body.success === true).length;
    expect(okCount).toBe(1);
    expect(await accidentStatus(accident.id)).toBe('已结案');
  });

  test('已结案事故继续新增/修改/提交整改均被拒绝且数据不变', async () => {
    const accident = await prepareClosableAccident('已结案写入拦截');
    expectSuccess(await closeAccident(accident.id));
    const beforeCount = await rectCount(accident.id);
    const verifiedRow = (await pool.query(
      "SELECT id FROM accident_rectifications WHERE accident_id = $1 AND status = '已通过' LIMIT 1", [accident.id],
    )).rows[0];

    let res = await request(app)
      .post(`/api/accidents/${accident.id}/rectifications`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ measureContent: '结案后新增', responsibleUnit: '某单位', deadline: '2026-12-31' });
    expectError(res);

    res = await request(app)
      .put(`/api/accidents/${accident.id}/rectifications/${verifiedRow.id}`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ measureContent: '结案后修改' });
    expectError(res);

    res = await request(app)
      .post(`/api/accidents/${accident.id}/rectifications/${verifiedRow.id}/submit`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ implementNote: '结案后提交' });
    expectError(res);

    expect(await rectCount(accident.id)).toBe(beforeCount);
    expect(await accidentStatus(accident.id)).toBe('已结案');
  });

  test('失败的结案不改变事故状态与整改数据（回滚一致性）', async () => {
    const accident = await createAccident('回滚一致性');
    const rect = await createRect(accident.id, '未验证措施');
    const before = { status: await accidentStatus(accident.id), rects: await rectCount(accident.id) };
    const res = await closeAccident(accident.id);
    expect(res.body.success).toBe(false);
    expect(await accidentStatus(accident.id)).toBe(before.status);
    expect(await rectCount(accident.id)).toBe(before.rects);
    const row = (await pool.query('SELECT status FROM accident_rectifications WHERE id = $1', [rect.id])).rows[0];
    expect(row.status).toBe('待整改');
  });
});

describe('A-FIX-03 年度统计口径以 accident_date 为权威', () => {
  function yearOf(dateStr) {
    return new Date(dateStr).getFullYear();
  }

  test('创建时传入的 year 不得覆盖 accident_date 派生年度', async () => {
    const accident = await createAccident('跨年度创建', 'reported', '2025-12-31', { year: 2020 });
    const row = (await pool.query('SELECT year, month FROM accidents WHERE id = $1', [accident.id])).rows[0];
    expect(row.year).toBe(2025);
    expect(row.month).toBe(12);

    const stats = expectSuccess(await request(app)
      .get('/api/accidents/stats/all').set('Authorization', `Bearer ${adminToken}`));
    expect(Number(stats.byYear['2025'])).toBeGreaterThanOrEqual(1);
    expect(stats.byYear['2020']).toBeUndefined();

    const yearly = expectSuccess(await request(app)
      .get('/api/accidents/stats/yearly?year=2025').set('Authorization', `Bearer ${adminToken}`));
    expect(Number(yearly.total)).toBeGreaterThanOrEqual(1);
    expect(yearly.byMonth['12']).toBeGreaterThanOrEqual(1);
    expect(Object.values(yearly.byType).reduce((a, b) => a + Number(b), 0)).toBe(
      Number(yearly.total),
    );

    const list2025 = expectSuccess(await request(app)
      .get('/api/accidents?year=2025&pageSize=500').set('Authorization', `Bearer ${adminToken}`));
    expect(list2025.list.map((x) => x.id)).toContain(accident.id);

    const list2020 = expectSuccess(await request(app)
      .get('/api/accidents?year=2020&pageSize=500').set('Authorization', `Bearer ${adminToken}`));
    expect(list2020.list.map((x) => x.id)).not.toContain(accident.id);
  });

  test('修改事故日期后列表/年度统计随之迁移（不保留旧年度）', async () => {
    const accident = await createAccident('修改日期', 'reported', '2026-01-15');
    const res = await request(app)
      .put(`/api/accidents/${accident.id}`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ accident_date: '2024-06-15' });
    expectSuccess(res);
    const row = (await pool.query('SELECT accident_date, year, month FROM accidents WHERE id = $1', [accident.id])).rows[0];
    expect(row.year).toBe(2024);
    expect(row.month).toBe(6);

    const yearly2024 = expectSuccess(await request(app)
      .get('/api/accidents/stats/yearly?year=2024').set('Authorization', `Bearer ${adminToken}`));
    expect(Number(yearly2024.byMonth['6'])).toBeGreaterThanOrEqual(1);

    const list2026 = expectSuccess(await request(app)
      .get('/api/accidents?year=2026&pageSize=500').set('Authorization', `Bearer ${adminToken}`));
    expect(list2026.list.map((x) => x.id)).not.toContain(accident.id);
    const list2024 = expectSuccess(await request(app)
      .get('/api/accidents?year=2024&pageSize=500').set('Authorization', `Bearer ${adminToken}`));
    expect(list2024.list.map((x) => x.id)).toContain(accident.id);
  });

  test('历史 year 与 accident_date 不一致时以日期为准（统计/列表/年度一致）', async () => {
    const accident = await createAccident('历史year不一致', 'reported', '2023-03-08');
    await pool.query('UPDATE accidents SET year = 1999, month = 1 WHERE id = $1', [accident.id]);

    const stats = expectSuccess(await request(app)
      .get('/api/accidents/stats/all').set('Authorization', `Bearer ${adminToken}`));
    expect(Number(stats.byYear['2023'])).toBeGreaterThanOrEqual(1);
    expect(stats.byYear['1999']).toBeUndefined();

    const list1999 = expectSuccess(await request(app)
      .get('/api/accidents?year=1999&pageSize=500').set('Authorization', `Bearer ${adminToken}`));
    expect(list1999.list.map((x) => x.id)).not.toContain(accident.id);

    // 与 SQL 同源对照
    const sqlYear = (await pool.query(
      "SELECT count(*)::int AS c FROM accidents WHERE is_deleted = false AND EXTRACT(YEAR FROM accident_date) = 2023",
    )).rows[0].c;
    const yearly = expectSuccess(await request(app)
      .get('/api/accidents/stats/yearly?year=2023').set('Authorization', `Bearer ${adminToken}`));
    expect(Number(yearly.total)).toBe(sqlYear);
  });

  test('总览 byYear 与 SQL 派生年度一致；未归年计数等于空日期数', async () => {
    const stats = expectSuccess(await request(app)
      .get('/api/accidents/stats/all').set('Authorization', `Bearer ${adminToken}`));
    const sqlRows = (await pool.query(`
      SELECT EXTRACT(YEAR FROM accident_date)::int AS y, count(*)::int AS c
        FROM accidents WHERE is_deleted = false GROUP BY 1
    `)).rows;
    sqlRows.forEach((row) => {
      if (row.y === null) {
        expect(Number(stats.unassignedYearCount)).toBe(Number(row.c));
      } else {
        expect(Number(stats.byYear[String(row.y)])).toBe(Number(row.c));
      }
    });
    expect(
      Object.values(stats.byYear).reduce((a, b) => a + Number(b), 0) + Number(stats.unassignedYearCount || 0),
    ).toBe(Number(stats.total));
  });
});

function normalizeCn(status) {
  const map = { 已上报: 'reported', 调查中: 'investigating', 处理中: 'processing', 已结案: 'closed' };
  return map[status] || status;
}
