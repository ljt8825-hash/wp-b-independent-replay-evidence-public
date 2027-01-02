/**
 * HSE-DESKTOP-LEGACY-HAZARD-READ-PERMISSION-CLOSURE-01
 * 旧隐患域（/api/hazards）只读接口权限闭环 + production 行级隔离 + 回归 —— 集成测试
 *
 * 仅由 jest.integration.config.js 收集（ALLOW_INTEGRATION_TESTS 门控 + 隔离库硬校验）。
 * 目标库固定 test_hse_integration_blocker_01，禁止连接生产库。
 *
 * 覆盖：
 *   A. 无权限读取拒绝（未登录 401；已登录但无读取/统计/导出权限 403；未知角色/无效角色 fail-closed）
 *   B. 有权限读取成功（admin / hse_manager / group_admin / township_manager / viewer / production 实测）
 *   C. production 行级数据隔离（列表/详情/统计/导出/附件/版本/关联风险/提醒/分析 + 伪造参数 + 无归属）
 *   D. 回归（旧隐患写流程状态机、写入权限边界、用户管理边界、标准整改域不受影响）
 */
const request = require('supertest');
const express = require('express');
const db = require('../config/db');
const { pool } = db;
const { authMiddleware, getPermissionsForRole, ROLE_PERMISSIONS_MAP } = require('../middleware/auth');

const EXPECTED_DB = 'test_hse_integration_blocker_01';
const PREFIX = 'HAZREAD-';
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
  instance.use('/api/core/users', require('../routes/users'));
  instance.use('/api/hse/hazard-rectification', require('../routes/hse-hazard-rectification'));
  return instance;
}

async function login(username, password = 'Hse@2026Test') {
  const res = await request(app).post('/api/auth/login').send({ username, password });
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

async function createEmployeeWithOrg(suffix, orgUnitId) {
  const e = await pool.query(
    'INSERT INTO employee (employee_code, name) VALUES ($1, $2) RETURNING id',
    [`${PREFIX}${TS}-${suffix}`, `${PREFIX}员工${suffix}`]
  );
  const employeeId = Number(e.rows[0].id);
  await pool.query(
    `INSERT INTO employee_assignment (employee_id, org_unit_id, is_current, status, is_primary, start_date)
     VALUES ($1, $2, TRUE, 'active', TRUE, CURRENT_DATE)`,
    [employeeId, orgUnitId]
  );
  return employeeId;
}

async function createProductionUser({ suffix, employeeId }) {
  const username = `qa_hazread_prod_${suffix}_${TS}`;
  const r = await pool.query(
    `INSERT INTO users (username, password_hash, role, is_active, real_name, employee_id)
     SELECT $1, password_hash, 'production', true, $2, $3 FROM users WHERE username = 'qa_prod'
     RETURNING id`,
    [username, `${PREFIX}账号${suffix}`, employeeId]
  );
  expect(r.rows.length).toBe(1);
  return username;
}

async function cleanup() {
  await pool.query('DELETE FROM hazard_versions WHERE hazard_id IN (SELECT id FROM hazards WHERE description LIKE $1)', [`${PREFIX}%`]);
  await pool.query('DELETE FROM hazard_attachments WHERE hazard_id IN (SELECT id FROM hazards WHERE description LIKE $1)', [`${PREFIX}%`]);
  await pool.query('DELETE FROM hazards WHERE description LIKE $1', [`${PREFIX}%`]);
  await pool.query("DELETE FROM users WHERE username LIKE 'qa_hazread_%'");
  await pool.query('DELETE FROM employee_assignment WHERE employee_id IN (SELECT id FROM employee WHERE employee_code LIKE $1)', [`${PREFIX}%`]);
  await pool.query('DELETE FROM employee WHERE employee_code LIKE $1', [`${PREFIX}%`]);
  await pool.query('DELETE FROM hse_org_unit WHERE org_code LIKE $1', [`${PREFIX}%`]);
}

beforeAll(async () => {
  await db.testConnection();
  const dbName = await pool.query('SELECT current_database() AS name');
  expect(dbName.rows[0].name).toBe(EXPECTED_DB);

  app = buildApp();
  await cleanup();

  // 两个生产单位 + 员工 + 在职组织关系
  const unitA = await pool.query(
    `INSERT INTO hse_org_unit (org_name, org_type, org_code, org_path, level, status)
     VALUES ($1, 'town_center', $2, $3, 3, 'active') RETURNING id`,
    [`${PREFIX}生产单位A`, `${PREFIX}${TS}-A`, `/${PREFIX}${TS}/A`]
  );
  const unitB = await pool.query(
    `INSERT INTO hse_org_unit (org_name, org_type, org_code, org_path, level, status)
     VALUES ($1, 'town_center', $2, $3, 3, 'active') RETURNING id`,
    [`${PREFIX}生产单位B`, `${PREFIX}${TS}-B`, `/${PREFIX}${TS}/B`]
  );
  ids.unitA = Number(unitA.rows[0].id);
  ids.unitB = Number(unitB.rows[0].id);

  ids.empA = await createEmployeeWithOrg('A', ids.unitA);
  ids.empB = await createEmployeeWithOrg('B', ids.unitB);

  const userA = await createProductionUser({ suffix: 'a', employeeId: ids.empA });
  const userB = await createProductionUser({ suffix: 'b', employeeId: ids.empB });

  // 无效角色账号（已登录但角色不在 ROLE_PERMISSIONS_MAP 中）
  const ghostName = `qa_hazread_ghost_${TS}`;
  await pool.query(
    `INSERT INTO users (username, password_hash, role, is_active, real_name)
     SELECT $1, password_hash, 'ghost_role', true, $2 FROM users WHERE username = 'qa_prod'`,
    [ghostName, `${PREFIX}无效角色`]
  );

  // 隐患数据：A 单位 2 条、B 单位 1 条、无组织归属 1 条
  ids.hazA1 = await insertHazard({ desc: 'A单位隐患1', deptId: ids.unitA });
  ids.hazA2 = await insertHazard({ desc: 'A单位隐患2', deptId: ids.unitA, status: 'processing' });
  ids.hazB1 = await insertHazard({ desc: 'B单位隐患1', deptId: ids.unitB });
  ids.hazNull = await insertHazard({ desc: '无组织归属隐患', deptId: null });

  tokens.admin = await login('qa_admin');
  tokens.hse = await login('qa_hse');
  tokens.prod = await login('qa_prod'); // 未绑定员工（fail-closed 用例）
  tokens.group = await login('qa_group');
  tokens.town = await login('qa_town');
  tokens.grid = await login('qa_grid');
  tokens.viewer = await login('qa_viewer');
  tokens.unknown = await login('qa_unknown');
  tokens.ghost = await login(ghostName);
  tokens.prodA = await login(userA);
  tokens.prodB = await login(userB);
});

afterAll(async () => {
  await cleanup();
  const left = await pool.query('SELECT count(*)::int AS n FROM hazards WHERE description LIKE $1', [`${PREFIX}%`]);
  expect(left.rows[0].n).toBe(0);
  await pool.end();
});

// =====================================================================================
// A. 无权限读取拒绝
// =====================================================================================
describe('A. 无权限读取拒绝（fail-closed）', () => {
  test('未登录：只读接口一律 401', async () => {
    const paths = [
      '/api/hazards',
      '/api/hazards/stats',
      '/api/hazards/export',
      `/api/hazards/${ids.hazA1}`,
      '/api/hazards/reminders/high-risk',
      '/api/hazards/analysis/repeated',
      '/api/hazards/rules/levels',
    ];
    for (const p of paths) {
      const res = await request(app).get(p);
      expect(res.status).toBe(401);
    }
  });

  test('已登录但无隐患读取权限（grid_inspector）：列表/详情/关联风险/附件/版本/提醒/规则 403', async () => {
    const paths = [
      '/api/hazards',
      `/api/hazards/${ids.hazA1}`,
      `/api/hazards/${ids.hazA1}/related-risk`,
      `/api/hazards/${ids.hazA1}/attachments`,
      `/api/hazards/${ids.hazA1}/versions`,
      '/api/hazards/reminders/high-risk',
      '/api/hazards/reminders/overdue',
      '/api/hazards/rules/levels',
    ];
    for (const p of paths) {
      const res = await request(app).get(p).set({ Authorization: tokens.grid });
      expect(res.status).toBe(403);
      expect(res.body.code).toBe(403);
    }
  });

  test('已登录但无统计权限（viewer）：stats/analysis 403，普通读取 200', async () => {
    for (const p of ['/api/hazards/stats', '/api/hazards/analysis/repeated', '/api/hazards/analysis/responsible-overdue']) {
      const res = await request(app).get(p).set({ Authorization: tokens.viewer });
      expect(res.status).toBe(403);
    }
    const list = await request(app).get('/api/hazards').set({ Authorization: tokens.viewer });
    expect(list.status).toBe(200);
  });

  test('已登录但无导出权限（viewer / group_admin）：export 403', async () => {
    for (const token of [tokens.viewer, tokens.group]) {
      const res = await request(app).get('/api/hazards/export').set({ Authorization: token });
      expect(res.status).toBe(403);
    }
  });

  test('未知角色（unknown_role）：全部只读接口 403', async () => {
    const paths = ['/api/hazards', '/api/hazards/stats', '/api/hazards/export', '/api/hazards/rules/all'];
    for (const p of paths) {
      const res = await request(app).get(p).set({ Authorization: tokens.unknown });
      expect(res.status).toBe(403);
    }
  });

  test('无效角色（ghost_role，不在权限映射表内）：列表 403', async () => {
    const res = await request(app).get('/api/hazards').set({ Authorization: tokens.ghost });
    expect(res.status).toBe(403);
    expect(res.body.code).toBe(403);
  });
});

// =====================================================================================
// B. 有权限读取成功
// =====================================================================================
const READ_ENDPOINTS = [
  ['列表', '/api/hazards'],
  ['详情', () => `/api/hazards/${ids.hazA1}`],
  ['关联风险', () => `/api/hazards/${ids.hazA1}/related-risk`],
  ['附件', () => `/api/hazards/${ids.hazA1}/attachments`],
  ['版本', () => `/api/hazards/${ids.hazA1}/versions`],
  ['重大隐患提醒', '/api/hazards/reminders/high-risk'],
  ['超期隐患提醒', '/api/hazards/reminders/overdue'],
  ['统计', '/api/hazards/stats'],
  ['重复隐患分析', '/api/hazards/analysis/repeated'],
  ['责任人超期分析', '/api/hazards/analysis/responsible-overdue'],
  ['规则', '/api/hazards/rules/levels'],
];

describe('B. 有权限读取成功', () => {
  test('admin：全部只读接口 200（含导出）', async () => {
    for (const [, p] of READ_ENDPOINTS) {
      const path = typeof p === 'function' ? p() : p;
      const res = await request(app).get(path).set({ Authorization: tokens.admin });
      expect(res.status).toBe(200);
    }
    const exp = await request(app).get('/api/hazards/export').set({ Authorization: tokens.admin });
    expect(exp.status).toBe(200);
    expect(exp.headers['content-type']).toContain('text/csv');
  });

  test('hse_manager：全部只读接口 200（含导出）', async () => {
    for (const [, p] of READ_ENDPOINTS) {
      const path = typeof p === 'function' ? p() : p;
      const res = await request(app).get(path).set({ Authorization: tokens.hse });
      expect(res.status).toBe(200);
    }
    const exp = await request(app).get('/api/hazards/export').set({ Authorization: tokens.hse });
    expect(exp.status).toBe(200);
  });

  test('group_admin：读取/统计/分析 200，导出 403（无导出权限码）', async () => {
    for (const [, p] of READ_ENDPOINTS) {
      const path = typeof p === 'function' ? p() : p;
      const res = await request(app).get(path).set({ Authorization: tokens.group });
      expect(res.status).toBe(200);
    }
    const exp = await request(app).get('/api/hazards/export').set({ Authorization: tokens.group });
    expect(exp.status).toBe(403);
  });

  test('township_manager（town_admin 同义角色）：读取/统计/导出 200', async () => {
    for (const p of ['/api/hazards', '/api/hazards/stats', '/api/hazards/export']) {
      const res = await request(app).get(p).set({ Authorization: tokens.town });
      expect(res.status).toBe(200);
    }
  });

  test('viewer：读取 200，统计/分析/导出 403（最小只读）', async () => {
    for (const p of ['/api/hazards', `/api/hazards/${ids.hazA1}`, `/api/hazards/${ids.hazA1}/attachments`, `/api/hazards/${ids.hazA1}/versions`, '/api/hazards/reminders/overdue', '/api/hazards/rules/levels']) {
      const res = await request(app).get(p).set({ Authorization: tokens.viewer });
      expect(res.status).toBe(200);
    }
    for (const p of ['/api/hazards/stats', '/api/hazards/analysis/repeated', '/api/hazards/export']) {
      const res = await request(app).get(p).set({ Authorization: tokens.viewer });
      expect(res.status).toBe(403);
    }
  });

  test('production（本单位有组织归属）：读取/统计/导出 200', async () => {
    for (const p of ['/api/hazards', '/api/hazards/stats', '/api/hazards/export', '/api/hazards/reminders/overdue', '/api/hazards/analysis/repeated']) {
      const res = await request(app).get(p).set({ Authorization: tokens.prodA });
      expect(res.status).toBe(200);
    }
  });
});

// =====================================================================================
// C. production 行级数据隔离（DB 级证据）
// =====================================================================================
describe('C. production 行级数据隔离', () => {
  test('列表只返回本单位隐患；他单位/无归属隐患在库内存在但不可见', async () => {
    const bCount = await pool.query(
      'SELECT count(*)::int AS n FROM hazards WHERE responsible_dept_id = $1 AND is_deleted = false',
      [ids.unitB]
    );
    expect(bCount.rows[0].n).toBeGreaterThan(0);

    const res = await request(app).get('/api/hazards').query({ pageSize: 500 }).set({ Authorization: tokens.prodA });
    expect(res.status).toBe(200);
    const descs = res.body.data.list.map((x) => x.description);
    expect(descs).toContain(`${PREFIX}A单位隐患1`);
    expect(descs).not.toContain(`${PREFIX}B单位隐患1`);
    expect(descs).not.toContain(`${PREFIX}无组织归属隐患`);
  });

  test('伪造部门查询参数不能扩大范围', async () => {
    const res = await request(app)
      .get('/api/hazards')
      .query({ department_id: ids.unitB, responsible_dept: ids.unitB, responsibleDeptId: ids.unitB, pageSize: 500 })
      .set({ Authorization: tokens.prodA });
    expect(res.status).toBe(200);
    const descs = res.body.data.list.map((x) => x.description);
    expect(descs).not.toContain(`${PREFIX}B单位隐患1`);
  });

  test('跨单位详情/关联风险/附件/版本 403', async () => {
    for (const p of [
      `/api/hazards/${ids.hazB1}`,
      `/api/hazards/${ids.hazB1}/related-risk`,
      `/api/hazards/${ids.hazB1}/attachments`,
      `/api/hazards/${ids.hazB1}/versions`,
    ]) {
      const res = await request(app).get(p).set({ Authorization: tokens.prodA });
      expect(res.status).toBe(403);
    }
    const own = await request(app).get(`/api/hazards/${ids.hazA1}`).set({ Authorization: tokens.prodA });
    expect(own.status).toBe(200);
  });

  test('导出只包含本单位数据', async () => {
    const res = await request(app).get('/api/hazards/export').set({ Authorization: tokens.prodA });
    expect(res.status).toBe(200);
    expect(res.text).toContain(`${PREFIX}A单位隐患1`);
    expect(res.text).not.toContain(`${PREFIX}B单位隐患1`);
    expect(res.text).not.toContain(`${PREFIX}无组织归属隐患`);
  });

  test('统计与列表范围一致（只统计本单位）', async () => {
    const res = await request(app).get('/api/hazards/stats').set({ Authorization: tokens.prodA });
    expect(res.status).toBe(200);
    expect(res.body.data.total).toBe(2);
    expect(res.body.data.discovered).toBe(1);
    expect(res.body.data.processing).toBe(1);
  });

  test('提醒/分析不泄漏跨单位数据', async () => {
    for (const p of ['/api/hazards/reminders/high-risk', '/api/hazards/reminders/overdue', '/api/hazards/analysis/repeated', '/api/hazards/analysis/responsible-overdue']) {
      const res = await request(app).get(p).set({ Authorization: tokens.prodA });
      expect(res.status).toBe(200);
      expect(JSON.stringify(res.body)).not.toContain(`${PREFIX}B单位`);
    }
  });

  test('无组织归属（未绑定员工）的 production：403 fail-closed', async () => {
    for (const p of ['/api/hazards', '/api/hazards/stats', '/api/hazards/export', '/api/hazards/reminders/overdue']) {
      const res = await request(app).get(p).set({ Authorization: tokens.prod });
      expect(res.status).toBe(403);
      expect(res.body.code).toBe(403);
    }
  });
});

// =====================================================================================
// D. 回归
// =====================================================================================
describe('D. 回归（写流程 / 写入权限 / 其他域不受影响）', () => {
  test('旧隐患状态机完整流程：创建 → 整改 → 提交复查 → 复查通过 → 关闭', async () => {
    const created = await request(app)
      .post('/api/hazards')
      .set({ Authorization: tokens.admin })
      .send({ description: `${PREFIX}回归创建隐患`, measure: '整改措施', checkDate: '2026-12-01' });
    expect(created.status).toBe(200);
    expect(created.body.success).toBe(true);
    const id = created.body.data.id;

    const rect = await request(app)
      .put(`/api/hazards/${id}/rectify`)
      .set({ Authorization: tokens.admin })
      .send({ rectification: '已整改' });
    expect(rect.status).toBe(200);
    expect(rect.body.success).toBe(true);

    const submitted = await request(app)
      .put(`/api/hazards/${id}/submit-review`)
      .set({ Authorization: tokens.admin });
    expect(submitted.status).toBe(200);
    expect(submitted.body.data.status).toBe('pending_review');

    const reviewed = await request(app)
      .put(`/api/hazards/${id}/review`)
      .set({ Authorization: tokens.admin })
      .send({ reviewResult: 'pass' });
    expect(reviewed.status).toBe(200);
    expect(reviewed.body.success).toBe(true);

    const closed = await request(app)
      .put(`/api/hazards/${id}/close`)
      .set({ Authorization: tokens.admin })
      .send({ closeNote: '验收通过' });
    expect(closed.status).toBe(200);
    expect(closed.body.success).toBe(true);

    const row = await pool.query('SELECT status FROM hazards WHERE id = $1', [id]);
    expect(row.rows[0].status).toBe('closed');
  });

  test('写入路由权限边界未被放宽：viewer 创建 403；production 删除/复查/关闭 403', async () => {
    const created = await request(app)
      .post('/api/hazards')
      .set({ Authorization: tokens.viewer })
      .send({ description: `${PREFIX}越权创建`, measure: 'x', checkDate: '2026-12-01' });
    expect(created.status).toBe(403);

    const del = await request(app).delete(`/api/hazards/${ids.hazA1}`).set({ Authorization: tokens.prodA });
    expect(del.status).toBe(403);

    const review = await request(app)
      .put(`/api/hazards/${ids.hazA1}/review`)
      .set({ Authorization: tokens.prodA })
      .send({ reviewResult: 'pass' });
    expect(review.status).toBe(403);

    const close = await request(app)
      .put(`/api/hazards/${ids.hazA1}/close`)
      .set({ Authorization: tokens.prodA })
      .send({});
    expect(close.status).toBe(403);
  });

  test('用户管理边界不受影响：viewer 访问用户列表 403，admin 200', async () => {
    const denied = await request(app).get('/api/core/users').set({ Authorization: tokens.viewer });
    expect(denied.status).toBe(403);
    const allowed = await request(app).get('/api/core/users').set({ Authorization: tokens.admin });
    expect(allowed.status).toBe(200);
  });

  test('标准整改域（/api/hse/hazard-rectification）读取不受本次改动影响', async () => {
    const res = await request(app)
      .get('/api/hse/hazard-rectification/tasks')
      .set({ Authorization: tokens.admin });
    expect(res.status).toBe(200);
  });

  test('权限映射不变量：safety_manager 不存在；production 不含删除/复查/关闭；viewer 无写权限码', () => {
    expect(ROLE_PERMISSIONS_MAP.safety_manager).toBeUndefined();
    expect(getPermissionsForRole('safety_manager')).toEqual([]);

    const prod = getPermissionsForRole('production');
    expect(prod).not.toContain('hse:hazard:delete');
    expect(prod).not.toContain('hse:hazard:review');
    expect(prod).not.toContain('hse:hazard:close');
    // 条件授权：仅本单位统计/导出（行级范围由 hazardScope 强制）
    expect(prod).toContain('hse:hazard:statistics:view');
    expect(prod).toContain('hse:hazard:export');

    const viewer = getPermissionsForRole('viewer');
    expect(viewer.every((c) => c.endsWith(':view'))).toBe(true);
    expect(viewer).not.toContain('hse:hazard:statistics:view');
    expect(viewer).not.toContain('hse:hazard:export');
  });
});
