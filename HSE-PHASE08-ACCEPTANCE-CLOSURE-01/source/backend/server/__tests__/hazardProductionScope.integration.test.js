/**
 * HSE-DESKTOP-OVERALL-BLOCKER-CLOSURE-01 / WP-03
 * 旧隐患域（/api/hazards）production 本单位行级数据隔离 —— 集成测试
 *
 * 仅由 jest.integration.config.js 收集（ALLOW_INTEGRATION_TESTS 门控 + 隔离库硬校验）。
 * 目标库固定 test_hse_integration_blocker_01，禁止连接生产库。
 *
 * 数据构造（全部在隔离库内，测试结束清理）：
 *   - 两个真实生产单位（hse_org_unit A / B）+ 员工档案 + 在职组织关系 + production 账号；
 *   - A/B 各 2 条隐患（discovered / processing），另有 1 条无组织归属（responsible_dept_id NULL）
 *     与 1 条第三单位隐患，用于验证 fail-closed 与跨单位隔离；
 *   - 另构造：未绑定员工的生产账号、已绑定员工但无在职组织的生产账号。
 *
 * 覆盖：列表 / 详情 / 统计 / 编辑 / 整改 / 提交复查 / 删除 / 导出 / 附件 / 版本 /
 *       提醒 / 分析 / 创建落定归属 / 查询参数无法扩大范围 / 无归属 fail-closed。
 */
const request = require('supertest');
const express = require('express');
const db = require('../config/db');
const { pool } = db;
const { authMiddleware } = require('../middleware/auth');

const EXPECTED_DB = 'test_hse_integration_blocker_01';
const PREFIX = 'WP03-';
const TS = Date.now();

let app;
let tokens = {};
let ids = {};

function buildApp() {
  const instance = express();
  instance.use(express.json());
  instance.use('/api/auth', require('../routes/auth'));
  instance.use('/api', authMiddleware);
  instance.use('/api/hazards', require('../routes/hazards'));
  return instance;
}

async function login(username) {
  const res = await request(app).post('/api/auth/login').send({ username, password: 'Hse@2026Test' });
  expect(res.status).toBe(200);
  expect(res.body.success).toBe(true);
  return `Bearer ${res.body.data.token}`;
}

async function insertHazard({ desc, deptId, status = 'discovered' }) {
  const r = await pool.query(
    `INSERT INTO hazards (description, status, hazard_date, responsible_dept_id, deadline_days)
     VALUES ($1, $2, CURRENT_DATE, $3, 30) RETURNING id`,
    [`${PREFIX}${desc}`, status, deptId]
  );
  return Number(r.rows[0].id);
}

async function cleanup() {
  await pool.query('DELETE FROM hazard_versions WHERE hazard_id IN (SELECT id FROM hazards WHERE description LIKE $1)', [`${PREFIX}%`]);
  await pool.query('DELETE FROM hazard_attachments WHERE hazard_id IN (SELECT id FROM hazards WHERE description LIKE $1)', [`${PREFIX}%`]);
  await pool.query('DELETE FROM hazards WHERE description LIKE $1', [`${PREFIX}%`]);
  await pool.query("DELETE FROM users WHERE username = ANY($1::text[])", [[
    `qa_wp03_prod_a_${TS}`, `qa_wp03_prod_b_${TS}`, `qa_wp03_prod_c_${TS}`,
  ]]);
  await pool.query('DELETE FROM employee_assignment WHERE employee_id = ANY($1::bigint[])', [ids.employees || []]);
  await pool.query('DELETE FROM employee WHERE name LIKE $1', [`${PREFIX}%`]);
  await pool.query('DELETE FROM hse_org_unit WHERE org_code LIKE $1', [`WP03-${TS}%`]);
}

async function createProductionUser({ suffix, employeeId }) {
  const username = `qa_wp03_prod_${suffix}_${TS}`;
  const r = await pool.query(
    `INSERT INTO users (username, password_hash, role, is_active, real_name, employee_id)
     SELECT $1, password_hash, 'production', true, $2, $3 FROM users WHERE username = 'qa_prod'
     RETURNING id`,
    [username, `${PREFIX}账号${suffix}`, employeeId]
  );
  expect(r.rows.length).toBe(1);
  return username;
}

async function createEmployeeWithOrg(suffix, orgUnitId) {
  const e = await pool.query(
    'INSERT INTO employee (employee_code, name) VALUES ($1, $2) RETURNING id',
    [`WP03-${TS}-${suffix}`, `${PREFIX}员工${suffix}`]
  );
  const employeeId = Number(e.rows[0].id);
  await pool.query(
    `INSERT INTO employee_assignment (employee_id, org_unit_id, is_current, status, is_primary, start_date)
     VALUES ($1, $2, TRUE, 'active', TRUE, CURRENT_DATE)`,
    [employeeId, orgUnitId]
  );
  return employeeId;
}

beforeAll(async () => {
  await db.testConnection();
  const dbName = await pool.query('SELECT current_database() AS name');
  expect(dbName.rows[0].name).toBe(EXPECTED_DB);

  app = buildApp();
  ids.employees = [];

  // 先清理历史残留，避免唯一键冲突
  ids.employees = [];
  await cleanup();

  // 两个生产单位
  const unitA = await pool.query(
    `INSERT INTO hse_org_unit (org_name, org_type, org_code, org_path, level, status)
     VALUES ($1, 'town_center', $2, $3, 3, 'active') RETURNING id`,
    [`${PREFIX}生产单位A`, `WP03-${TS}-A`, `/WP03-${TS}/A`]
  );
  const unitB = await pool.query(
    `INSERT INTO hse_org_unit (org_name, org_type, org_code, org_path, level, status)
     VALUES ($1, 'town_center', $2, $3, 3, 'active') RETURNING id`,
    [`${PREFIX}生产单位B`, `WP03-${TS}-B`, `/WP03-${TS}/B`]
  );
  ids.unitA = Number(unitA.rows[0].id);
  ids.unitB = Number(unitB.rows[0].id);

  // 员工 + 在职组织关系
  ids.empA = await createEmployeeWithOrg('A', ids.unitA);
  ids.empB = await createEmployeeWithOrg('B', ids.unitB);
  const empNoAssign = await pool.query(
    'INSERT INTO employee (employee_code, name) VALUES ($1, $2) RETURNING id',
    [`WP03-${TS}-C`, `${PREFIX}员工C`]
  );
  ids.empC = Number(empNoAssign.rows[0].id);
  ids.employees = [ids.empA, ids.empB, ids.empC];

  // 生产账号（A / B 有组织，C 无组织；另用既有 qa_prod 作为未绑定员工账号）
  const userA = await createProductionUser({ suffix: 'a', employeeId: ids.empA });
  const userB = await createProductionUser({ suffix: 'b', employeeId: ids.empB });
  const userC = await createProductionUser({ suffix: 'c', employeeId: ids.empC });

  // 隐患数据
  ids.hazA1 = await insertHazard({ desc: 'A单位-隐患1', deptId: ids.unitA });
  ids.hazA2 = await insertHazard({ desc: 'A单位-隐患2', deptId: ids.unitA, status: 'processing' });
  ids.hazB1 = await insertHazard({ desc: 'B单位-隐患1', deptId: ids.unitB });
  ids.hazB2 = await insertHazard({ desc: 'B单位-隐患2', deptId: ids.unitB, status: 'processing' });
  ids.hazNull = await insertHazard({ desc: '无组织归属-隐患', deptId: null });
  ids.hazOther = await insertHazard({ desc: '第三单位-隐患', deptId: 8 });

  tokens.admin = await login('qa_admin');
  tokens.prodA = await login(userA);
  tokens.prodB = await login(userB);
  tokens.prodC = await login(userC);
  tokens.prodUnbound = await login('qa_prod');
});

afterAll(async () => {
  await cleanup();
  const left = await pool.query('SELECT count(*)::int AS n FROM hazards WHERE description LIKE $1', [`${PREFIX}%`]);
  expect(left.rows[0].n).toBe(0);
  await pool.end();
});

describe('production 列表行级范围', () => {
  test('A 只看到本单位隐患；B / 无组织归属 / 第三单位均不可见', async () => {
    const res = await request(app).get('/api/hazards').set({ Authorization: tokens.prodA });
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    const descs = res.body.data.list.map((x) => x.description);
    expect(descs).toContain(`${PREFIX}A单位-隐患1`);
    expect(descs).toContain(`${PREFIX}A单位-隐患2`);
    expect(descs).not.toContain(`${PREFIX}B单位-隐患1`);
    expect(descs).not.toContain(`${PREFIX}无组织归属-隐患`);
    expect(descs).not.toContain(`${PREFIX}第三单位-隐患`);
  });

  test('查询参数（department_id / responsible_dept）不能扩大范围', async () => {
    const res = await request(app)
      .get('/api/hazards')
      .query({ department_id: ids.unitB, responsible_dept: ids.unitB, responsibleDeptId: ids.unitB })
      .set({ Authorization: tokens.prodA });
    expect(res.status).toBe(200);
    const descs = res.body.data.list.map((x) => x.description);
    expect(descs).toContain(`${PREFIX}A单位-隐患1`);
    expect(descs).not.toContain(`${PREFIX}B单位-隐患1`);
  });

  test('无员工绑定的 production：403 且不返回任何隐患', async () => {
    const res = await request(app).get('/api/hazards').set({ Authorization: tokens.prodUnbound });
    expect(res.status).toBe(403);
    expect(res.body.success).toBe(false);
    expect(res.body.code).toBe(403);
    expect(res.body.data).toBeNull();
  });

  test('有员工但无在职组织的 production：403（fail-closed）', async () => {
    const res = await request(app).get('/api/hazards').set({ Authorization: tokens.prodC });
    expect(res.status).toBe(403);
    expect(res.body.code).toBe(403);
  });
});

describe('production 详情 / 统计 / 导出', () => {
  test('本单位详情 200，他单位/无归属详情 403', async () => {
    const okRes = await request(app).get(`/api/hazards/${ids.hazA1}`).set({ Authorization: tokens.prodA });
    expect(okRes.status).toBe(200);
    expect(String(okRes.body.data.id)).toBe(String(ids.hazA1));

    for (const id of [ids.hazB1, ids.hazNull, ids.hazOther]) {
      const res = await request(app).get(`/api/hazards/${id}`).set({ Authorization: tokens.prodA });
      expect(res.status).toBe(403);
      expect(res.body.code).toBe(403);
    }
  });

  test('统计范围与列表一致：total = 本单位条数', async () => {
    const res = await request(app).get('/api/hazards/stats').set({ Authorization: tokens.prodA });
    expect(res.status).toBe(200);
    expect(res.body.data.total).toBe(2);
    expect(res.body.data.discovered).toBe(1);
    expect(res.body.data.processing).toBe(1);
  });

  test('导出 CSV 只包含本单位隐患', async () => {
    const res = await request(app).get('/api/hazards/export').set({ Authorization: tokens.prodA });
    expect(res.status).toBe(200);
    expect(res.text).toContain(`${PREFIX}A单位-隐患1`);
    expect(res.text).not.toContain(`${PREFIX}B单位-隐患1`);
    expect(res.text).not.toContain(`${PREFIX}无组织归属-隐患`);
  });
});

describe('production 变更操作行级校验', () => {
  test('编辑：本单位 200，他单位 403 且不改动数据', async () => {
    const okRes = await request(app)
      .put(`/api/hazards/${ids.hazA1}`)
      .set({ Authorization: tokens.prodA })
      .send({ remark: '本单位编辑' });
    expect(okRes.status).toBe(200);
    expect(okRes.body.success).toBe(true);

    const before = await pool.query('SELECT remark FROM hazards WHERE id = $1', [ids.hazB1]);
    const denied = await request(app)
      .put(`/api/hazards/${ids.hazB1}`)
      .set({ Authorization: tokens.prodA })
      .send({ remark: '越权编辑' });
    expect(denied.status).toBe(403);
    const after = await pool.query('SELECT remark FROM hazards WHERE id = $1', [ids.hazB1]);
    expect(after.rows[0].remark).toBe(before.rows[0].remark);
    expect(after.rows[0].remark).not.toBe('越权编辑');
  });

  test('整改：本单位 200，他单位 403 且状态不变', async () => {
    const okRes = await request(app)
      .put(`/api/hazards/${ids.hazA1}/rectify`)
      .set({ Authorization: tokens.prodA })
      .send({ rectification: '已整改' });
    expect(okRes.status).toBe(200);
    expect(okRes.body.success).toBe(true);

    const denied = await request(app)
      .put(`/api/hazards/${ids.hazB1}/rectify`)
      .set({ Authorization: tokens.prodA })
      .send({ rectification: '越权整改' });
    expect(denied.status).toBe(403);
    const b = await pool.query('SELECT status FROM hazards WHERE id = $1', [ids.hazB1]);
    expect(b.rows[0].status).toBe('discovered');
  });

  test('提交复查：本单位 200，他单位 403 且状态不变', async () => {
    const okRes = await request(app)
      .put(`/api/hazards/${ids.hazA2}/submit-review`)
      .set({ Authorization: tokens.prodA });
    expect(okRes.status).toBe(200);
    expect(okRes.body.data.status).toBe('pending_review');

    const denied = await request(app)
      .put(`/api/hazards/${ids.hazB2}/submit-review`)
      .set({ Authorization: tokens.prodA });
    expect(denied.status).toBe(403);
    const b = await pool.query('SELECT status FROM hazards WHERE id = $1', [ids.hazB2]);
    expect(b.rows[0].status).toBe('processing');
  });

  test('删除：production 无删除权限，路由层 403 且记录仍在', async () => {
    const res = await request(app).delete(`/api/hazards/${ids.hazB1}`).set({ Authorization: tokens.prodA });
    expect(res.status).toBe(403);
    const b = await pool.query('SELECT is_deleted FROM hazards WHERE id = $1', [ids.hazB1]);
    expect(b.rows[0].is_deleted).toBe(false);
  });

  test('附件 / 版本 / 关联风险点：他单位 403', async () => {
    const a1 = await request(app).get(`/api/hazards/${ids.hazB1}/attachments`).set({ Authorization: tokens.prodA });
    expect(a1.status).toBe(403);
    const v1 = await request(app).get(`/api/hazards/${ids.hazB1}/versions`).set({ Authorization: tokens.prodA });
    expect(v1.status).toBe(403);
    const r1 = await request(app).get(`/api/hazards/${ids.hazB1}/related-risk`).set({ Authorization: tokens.prodA });
    expect(r1.status).toBe(403);

    const own = await request(app).get(`/api/hazards/${ids.hazA1}/versions`).set({ Authorization: tokens.prodA });
    expect(own.status).toBe(200);
  });

  test('提醒 / 分析接口同样收敛到本单位', async () => {
    for (const p of ['/api/hazards/reminders/high-risk', '/api/hazards/reminders/overdue', '/api/hazards/analysis/repeated', '/api/hazards/analysis/responsible-overdue']) {
      const res = await request(app).get(p).set({ Authorization: tokens.prodA });
      expect(res.status).toBe(200);
      const text = JSON.stringify(res.body);
      expect(text).not.toContain(`${PREFIX}B单位`);
    }
  });
});

describe('production 创建：服务端落定归属单位', () => {
  test('创建成功后自动归属本单位，本单位可见、他单位不可见', async () => {
    const created = await request(app)
      .post('/api/hazards')
      .set({ Authorization: tokens.prodA })
      .send({ description: `${PREFIX}生产创建隐患`, measure: '整改措施', checkDate: '2026-12-01' });
    expect(created.status).toBe(200);
    expect(created.body.success).toBe(true);
    const newId = created.body.data.id;

    const row = await pool.query('SELECT responsible_dept_id FROM hazards WHERE id = $1', [newId]);
    expect(Number(row.rows[0].responsible_dept_id)).toBe(ids.unitA);

    const listA = await request(app).get('/api/hazards').set({ Authorization: tokens.prodA });
    expect(listA.body.data.list.map((x) => x.id)).toContain(newId);

    const detailB = await request(app).get(`/api/hazards/${newId}`).set({ Authorization: tokens.prodB });
    expect(detailB.status).toBe(403);

    // 请求体伪造 responsible_dept_id 不影响服务端落定
    const forged = await request(app)
      .post('/api/hazards')
      .set({ Authorization: tokens.prodA })
      .send({ description: `${PREFIX}伪造归属隐患`, measure: '整改措施', checkDate: '2026-12-01', responsible_dept_id: ids.unitB, responsibleDeptId: ids.unitB });
    expect(forged.status).toBe(200);
    const forgedRow = await pool.query('SELECT responsible_dept_id FROM hazards WHERE id = $1', [forged.body.data.id]);
    expect(Number(forgedRow.rows[0].responsible_dept_id)).toBe(ids.unitA);
  });
});

describe('非 production 角色不受影响（回归）', () => {
  test('admin 仍可查看全部隐患（含无组织归属）', async () => {
    const res = await request(app).get('/api/hazards').query({ pageSize: 200 }).set({ Authorization: tokens.admin });
    expect(res.status).toBe(200);
    const idsInList = res.body.data.list.map((x) => String(x.id));
    expect(idsInList).toContain(String(ids.hazNull));
    expect(idsInList).toContain(String(ids.hazB1));
  });
});
