/**
 * HSE-P1-BACKEND-ROLE-CANONICALIZATION-01 —— 后端角色体系收敛验收测试（集成）
 *
 * 覆盖：
 *   1. 角色权限映射：safety_manager 已移除；production/group_admin 最小授权；
 *      hse_manager 无用户/角色管理权限码；未知角色 fail-closed 返回 []。
 *   2. hse_manager：安全总览聚合 200、三违登记 200、隐患复核不被放宽。
 *   3. production：网格巡查执行（受控 GET + 受控 POST/PUT）可用；用户管理 / 复核结案 403。
 *   4. group_admin：公司级总览/统计只读 200；写接口 403。
 *   5. viewer：典型写接口 403。
 *   6. 未知角色 ghost_role：所有受角色保护接口 403，不回落 viewer。
 *   7. admin：用户管理接口不退化。
 *   8. 数据范围：production 查询仅见本人网格（SQL 核对），写入不能改他网格（SQL 核对）。
 *
 * 运行（必须指向隔离测试库）：
 *   $env:NODE_ENV='test'; $env:ALLOW_INTEGRATION_TESTS='true'
 *   npx jest --config jest.integration.config.js __tests__/p1-backend-role-canonicalization.test.js
 */
const request = require('supertest');
const bcrypt = require('bcryptjs');

// 与 test/setup.js 一致：uuid@14 为 ESM-only、pdf-parse 级联原生模块，Jest CJS 下统一 mock
jest.mock('uuid', () => ({ v4: () => '00000000-0000-4000-8000-000000000000' }));
jest.mock('pdf-parse', () => jest.fn());

const app = require('../app');
const { pool, testConnection } = require('../config/db');
const {
  getPermissionsForRole,
  ROLE_PERMISSIONS_MAP,
} = require('../middleware/auth');

const PASSWORD = 'Hse@2026Test';
const MARKER_PREFIX = 'P1-ROLE-CANONICALIZATION';
const TMP_PROD = `${MARKER_PREFIX}-prod-${Date.now()}`;
const TMP_GHOST = `${MARKER_PREFIX}-ghost-${Date.now()}`;

const ctx = {
  tokens: {},
  prodUserId: null,
  ghostUserId: null,
  employeeId: null,
  ownGridId: null,
  otherGridId: null,
  ownRecordId: null,
  otherRecordId: null,
  apiRecordId: null,
  violationId: null,
};

function authed(method, url, token) {
  return request(app)[method](url).set('Authorization', `Bearer ${token}`);
}

async function login(username, password = PASSWORD) {
  const res = await request(app).post('/api/auth/login').send({ username, password });
  if (res.status !== 200 || !res.body?.data?.token) {
    throw new Error(`登录失败 ${username}: ${res.status} ${JSON.stringify(res.body)}`);
  }
  return res.body.data.token;
}

beforeAll(async () => {
  // supertest 直接 require app 不会触发启动时的连接初始化；显式连通真实隔离库，
  // 否则业务层会进入「内存降级模式」，数据范围断言失去意义。
  await testConnection();
  expect(pool).toBeTruthy();
  for (const u of ['qa_admin', 'qa_hse', 'qa_prod', 'qa_group', 'qa_viewer']) {
    ctx.tokens[u] = await login(u);
  }

  // 选择「仅负责 1 个有效网格」的现职员工，作为 production 身份绑定（隔离库测试夹具）
  const emp = await pool.query(`
    SELECT e.id AS employee_id, g.id AS grid_id
      FROM employee e
      JOIN grid_areas g ON g.personnel_id = e.id AND g.is_deleted = false
     WHERE e.is_deleted = false
       AND NOT EXISTS (SELECT 1 FROM users u WHERE u.employee_id = e.id)
       AND (SELECT count(*) FROM grid_areas g2
             WHERE g2.personnel_id = e.id AND g2.is_deleted = false) = 1
     ORDER BY e.id
     LIMIT 1`);
  expect(emp.rows.length).toBe(1);
  ctx.employeeId = Number(emp.rows[0].employee_id);
  ctx.ownGridId = Number(emp.rows[0].grid_id);

  const other = await pool.query(
    'SELECT id FROM grid_areas WHERE is_deleted = false AND id <> $1 ORDER BY id LIMIT 1',
    [ctx.ownGridId]
  );
  ctx.otherGridId = Number(other.rows[0].id);

  // 临时 production 用户（绑定员工/网格，用于验证 own_grid 数据范围）；测试结束删除
  const prod = await pool.query(
    `INSERT INTO users (username, password_hash, role, real_name, is_active, employee_id)
     SELECT $1, password_hash, 'production', $2, true, $3 FROM users WHERE username = 'qa_prod'
     RETURNING id`,
    [TMP_PROD, `${MARKER_PREFIX} 临时生产执行`, ctx.employeeId]
  );
  ctx.prodUserId = prod.rows[0].id;

  // 临时未知角色用户（ghost_role）：验证 fail-closed，不回落 viewer
  const ghost = await pool.query(
    `INSERT INTO users (username, password_hash, role, real_name, is_active)
     SELECT $1, password_hash, 'ghost_role', $2, true FROM users WHERE username = 'qa_prod'
     RETURNING id`,
    [TMP_GHOST, `${MARKER_PREFIX} 临时未知角色`]
  );
  ctx.ghostUserId = ghost.rows[0].id;

  const hash = await bcrypt.hash(PASSWORD, 10);
  await pool.query('UPDATE users SET password_hash = $1 WHERE id = ANY($2::int[])', [
    hash,
    [ctx.prodUserId, ctx.ghostUserId],
  ]);
  ctx.tokens[TMP_PROD] = await login(TMP_PROD);
  ctx.tokens[TMP_GHOST] = await login(TMP_GHOST);

  // 数据范围夹具：本人网格 1 条 + 他网格 1 条（SQL 直插，测试后清理）
  const own = await pool.query(
    `INSERT INTO grid_inspection_records
       (grid_id, inspection_date, area_team, personnel_name, violation_behavior, marker)
     VALUES ($1, '2026-12-01', $2, $2, '无三违行为', $3) RETURNING id`,
    [ctx.ownGridId, `${MARKER_PREFIX}-OWN`, `${MARKER_PREFIX}-REC-OWN`]
  );
  ctx.ownRecordId = Number(own.rows[0].id);

  const oth = await pool.query(
    `INSERT INTO grid_inspection_records
       (grid_id, inspection_date, area_team, personnel_name, violation_behavior, marker)
     VALUES ($1, '2026-12-01', $2, $2, '无三违行为', $3) RETURNING id`,
    [ctx.otherGridId, `${MARKER_PREFIX}-OTHER`, `${MARKER_PREFIX}-REC-OTHER`]
  );
  ctx.otherRecordId = Number(oth.rows[0].id);
});

afterAll(async () => {
  try {
    await pool.query("DELETE FROM grid_inspection_records WHERE marker LIKE $1", [`${MARKER_PREFIX}%`]);
    await pool.query('DELETE FROM violation_records WHERE description LIKE $1', [`%${MARKER_PREFIX}%`]);
    await pool.query("DELETE FROM users WHERE username LIKE $1", [`${MARKER_PREFIX}%`]);
  } finally {
    await pool.end();
  }
});

describe('一、角色权限映射（fail-closed）', () => {
  test('safety_manager 不再是真实授权角色（映射表已删除）', () => {
    expect(ROLE_PERMISSIONS_MAP.safety_manager).toBeUndefined();
    expect(getPermissionsForRole('safety_manager')).toEqual([]);
  });

  test('未知角色返回空权限集合（不回落 viewer）', () => {
    expect(getPermissionsForRole('ghost_role')).toEqual([]);
    expect(getPermissionsForRole(undefined)).toEqual([]);
    expect(getPermissionsForRole('')).toEqual([]);
  });

  test('hse_manager 保留隐患复核/结案，但不含用户/角色管理权限码', () => {
    const p = getPermissionsForRole('hse_manager');
    expect(p).toContain('hse:hazard:review');
    expect(p).toContain('hse:hazard:close');
    expect(p).not.toContain('hse:system:users:view');
    expect(p).not.toContain('hse:system:roles:view');
  });

  test('production 最小授权：无复核/结案/删除/用户管理/导入管理台', () => {
    const p = getPermissionsForRole('production');
    expect(p).toContain('hse:site:grid:create');
    expect(p).toContain('hse:site:grid:update');
    for (const code of [
      'hse:hazard:review', 'hse:hazard:close', 'hse:hazard:delete',
      'hse:site:grid:delete', 'hse:site:grid:purge',
      'hse:system:users:view', 'hse:system:roles:view',
      'hse:personnel:create', 'hse:personnel:update',
      'hse:training:delete', 'hse:training:import',
    ]) {
      expect(p).not.toContain(code);
    }
  });

  test('group_admin 仅只读：无任何写/复核/用户管理权限码', () => {
    const p = getPermissionsForRole('group_admin');
    expect(p).toContain('hse:overview:view');
    expect(p).toContain('hse:hazard:statistics:view');
    expect(p.every((c) => c.endsWith(':view'))).toBe(true);
  });

  test('viewer 保持只读最小集，无写权限码', () => {
    const p = getPermissionsForRole('viewer');
    expect(p.length).toBeGreaterThan(0);
    expect(p.every((c) => c.endsWith(':view'))).toBe(true);
  });
});

describe('二、hse_manager（HSE 监督）不再 403', () => {
  test('GET /api/hse/safety-overview/summary → 200', async () => {
    const res = await authed('get', '/api/hse/safety-overview/summary', ctx.tokens.qa_hse);
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
  });

  test('POST /api/violations 三违登记 → 200 且落库', async () => {
    const res = await authed('post', '/api/violations', ctx.tokens.qa_hse).send({
      violationType: '三违',
      violationLevel: '一般',
      riskLevel: '中',
      description: `${MARKER_PREFIX} hse_manager 登记`,
      violatorName: 'P1测试人员',
      violationDate: '2026-12-01',
      checkSource: 'company',
      location: 'P1测试地点',
    });
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    const id = res.body.data && res.body.data.id;
    expect(id).toBeTruthy();
    ctx.violationId = id;
    const row = await pool.query(
      'SELECT id, description FROM violation_records WHERE id = $1',
      [id]
    );
    expect(row.rows.length).toBe(1);
    expect(row.rows[0].description).toContain(MARKER_PREFIX);
  });

  test('隐患复核/结案权限未被放宽到普通编辑：production 调复核接口仍 403', async () => {
    const review = await authed('put', '/api/hazards/1/review', ctx.tokens[TMP_PROD]).send({});
    expect(review.status).toBe(403);
    const close = await authed('put', '/api/hazards/1/close', ctx.tokens[TMP_PROD]).send({});
    expect(close.status).toBe(403);
  });
});

describe('三、production（生产执行）', () => {
  test('GET /api/site-mgmt/grid-records → 200，仅返回本人网格记录（查询范围）', async () => {
    const res = await authed('get', '/api/site-mgmt/grid-records?pageSize=200', ctx.tokens[TMP_PROD]);
    expect(res.status).toBe(200);
    const list = res.body.data.list || [];
    const ids = list.map((r) => Number(r.id));
    expect(ids).toContain(ctx.ownRecordId);
    expect(ids).not.toContain(ctx.otherRecordId);

    // SQL 核对：本人网格记录数 vs 他网格记录数，确认列表范围确实被 own_grid 收敛
    const sql = await pool.query(
      `SELECT
         (SELECT count(*)::int FROM grid_inspection_records WHERE marker LIKE $1 AND grid_id = $2) AS own_rows,
         (SELECT count(*)::int FROM grid_inspection_records WHERE marker LIKE $1 AND grid_id = $3) AS other_rows`,
      [`${MARKER_PREFIX}%`, ctx.ownGridId, ctx.otherGridId]
    );
    expect(sql.rows[0].own_rows).toBeGreaterThan(0);
    expect(sql.rows[0].other_rows).toBeGreaterThan(0);
  });

  test('POST /api/site-mgmt/grid-records → 200，grid_id 由后端派生为本人网格', async () => {
    const res = await authed('post', '/api/site-mgmt/grid-records', ctx.tokens[TMP_PROD]).send({
      areaTeam: `${MARKER_PREFIX}-API`,
      inspectionDate: '2026-12-01',
      violationBehavior: '无三违行为',
      marker: `${MARKER_PREFIX}-REC-API`,
    });
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    ctx.apiRecordId = Number(res.body.data.id);
    const row = await pool.query('SELECT grid_id FROM grid_inspection_records WHERE id = $1', [ctx.apiRecordId]);
    expect(Number(row.rows[0].grid_id)).toBe(ctx.ownGridId);
  });

  test('PUT 他网格记录 → 403 且 SQL 核对未被修改（写入范围）', async () => {
    const before = await pool.query(
      'SELECT area_team FROM grid_inspection_records WHERE id = $1',
      [ctx.otherRecordId]
    );
    const res = await authed('put', `/api/site-mgmt/grid-records/${ctx.otherRecordId}`, ctx.tokens[TMP_PROD]).send({
      area_team: `${MARKER_PREFIX}-HACKED`,
    });
    expect(res.status).toBe(403);
    const after = await pool.query(
      'SELECT area_team FROM grid_inspection_records WHERE id = $1',
      [ctx.otherRecordId]
    );
    expect(after.rows[0].area_team).toBe(before.rows[0].area_team);
  });

  test('PUT 本人网格记录 → 200（受控写可用）', async () => {
    const res = await authed('put', `/api/site-mgmt/grid-records/${ctx.ownRecordId}`, ctx.tokens[TMP_PROD]).send({
      area_team: `${MARKER_PREFIX}-OWN-EDIT`,
    });
    expect(res.status).toBe(200);
    const row = await pool.query(
      'SELECT area_team FROM grid_inspection_records WHERE id = $1',
      [ctx.ownRecordId]
    );
    expect(row.rows[0].area_team).toBe(`${MARKER_PREFIX}-OWN-EDIT`);
  });

  test('对用户管理 / 复核结案接口 403', async () => {
    const users = await authed('get', '/api/core/users', ctx.tokens[TMP_PROD]);
    expect(users.status).toBe(403);
    const review = await authed('put', '/api/hazards/1/review', ctx.tokens[TMP_PROD]).send({});
    expect(review.status).toBe(403);
    const close = await authed('put', '/api/hazards/1/close', ctx.tokens[TMP_PROD]).send({});
    expect(close.status).toBe(403);
  });
});

describe('四、group_admin（公司管理层只读）', () => {
  test('公司级总览 / 统计 GET → 200', async () => {
    const overview = await authed('get', '/api/hse/safety-overview/summary', ctx.tokens.qa_group);
    expect(overview.status).toBe(200);
    const leader = await authed('get', '/api/hse/leader-dashboard/centers', ctx.tokens.qa_group);
    expect(leader.status).toBe(200);
  });

  test('写接口 → 403', async () => {
    const v = await authed('post', '/api/violations', ctx.tokens.qa_group).send({ checkSource: 'company' });
    expect(v.status).toBe(403);
    const t = await authed('post', '/api/training/records', ctx.tokens.qa_group).send({ name: 'x' });
    expect(t.status).toBe(403);
    const g = await authed('post', '/api/site-mgmt/grid-records', ctx.tokens.qa_group).send({ areaTeam: 'x' });
    expect(g.status).toBe(403);
  });
});

describe('五、viewer 只读', () => {
  test.each([
    ['post', '/api/violations', {}],
    ['post', '/api/training/records', { name: 'x' }],
    ['post', '/api/site-mgmt/grid-records', { areaTeam: 'x' }],
    ['put', '/api/hazards/1/review', {}],
    ['post', '/api/accidents', {}],
  ])('viewer %s %s → 403', async (method, url, body) => {
    const res = await authed(method, url, ctx.tokens.qa_viewer).send(body);
    expect(res.status).toBe(403);
  });
});

describe('六、未知角色 fail-closed', () => {
  test('ghost_role 访问受角色保护接口全部 403', async () => {
    const endpoints = [
      ['get', '/api/hse/safety-overview/summary'],
      ['get', '/api/core/users'],
      ['post', '/api/violations'],
      ['post', '/api/training/records'],
    ];
    for (const [method, url] of endpoints) {
      const res = await authed(method, url, ctx.tokens[TMP_GHOST]).send({});
      expect([401, 403]).toContain(res.status);
      expect(res.status).toBe(403);
    }
  });
});

describe('七、admin 不退化', () => {
  test('GET /api/core/users → 200；安全总览 → 200', async () => {
    const users = await authed('get', '/api/core/users?page=1&pageSize=1', ctx.tokens.qa_admin);
    expect(users.status).toBe(200);
    const overview = await authed('get', '/api/hse/safety-overview/summary', ctx.tokens.qa_admin);
    expect(overview.status).toBe(200);
  });
});

// ============================================================
// 八、检查中心（inspection_task / inspection_record）生产执行范围
// ============================================================
describe('八、检查中心 production 执行范围', () => {
  const TASK_MARKER = `${MARKER_PREFIX}-TASK`;
  const scope = { planId: null, otherEmployeeId: null, ownTaskId: null, otherTaskId: null };
  const API = '/api/hse/employee';

  beforeAll(async () => {
    const plan = await pool.query('SELECT id FROM inspection_plan WHERE is_deleted = false ORDER BY id LIMIT 1');
    scope.planId = Number(plan.rows[0].id);
    const other = await pool.query(
      'SELECT id FROM employee WHERE is_deleted = false AND id <> $1 ORDER BY id LIMIT 1',
      [ctx.employeeId]
    );
    scope.otherEmployeeId = Number(other.rows[0].id);
    const own = await pool.query(
      `INSERT INTO inspection_task (plan_id, task_name, task_code, assignee_id, scheduled_date, status)
       VALUES ($1, $2, $3, $4, '2026-12-01', 'pending') RETURNING id`,
      [scope.planId, `${TASK_MARKER} 本人任务`, `${TASK_MARKER}-OWN`, ctx.employeeId]
    );
    scope.ownTaskId = Number(own.rows[0].id);
    const oth = await pool.query(
      `INSERT INTO inspection_task (plan_id, task_name, task_code, assignee_id, scheduled_date, status)
       VALUES ($1, $2, $3, $4, '2026-12-01', 'pending') RETURNING id`,
      [scope.planId, `${TASK_MARKER} 他人任务`, `${TASK_MARKER}-OTHER`, scope.otherEmployeeId]
    );
    scope.otherTaskId = Number(oth.rows[0].id);
  });

  afterAll(async () => {
    await pool.query('DELETE FROM inspection_record WHERE task_id = ANY($1::bigint[])', [
      [scope.ownTaskId, scope.otherTaskId].filter(Boolean),
    ]);
    await pool.query('DELETE FROM inspection_task WHERE task_code LIKE $1', [`${TASK_MARKER}%`]);
  });

  test('production 任务列表 200，仅本人任务；传入他人 assignee 仍只返回本人', async () => {
    const r1 = await authed('get', `${API}/inspection-tasks?pageSize=200`, ctx.tokens[TMP_PROD]);
    expect(r1.status).toBe(200);
    const list1 = r1.body.data.list;
    const ids1 = list1.map((t) => Number(t.id));
    expect(ids1).toContain(scope.ownTaskId);
    expect(ids1).not.toContain(scope.otherTaskId);
    expect(list1.every((t) => Number(t.assigneeId ?? t.assignee_id) === ctx.employeeId)).toBe(true);

    const r2 = await authed('get', `${API}/inspection-tasks?pageSize=200&assignee_id=${scope.otherEmployeeId}`, ctx.tokens[TMP_PROD]);
    expect(r2.status).toBe(200);
    const list2 = r2.body.data.list;
    expect(list2.map((t) => Number(t.id))).not.toContain(scope.otherTaskId);
    expect(list2.every((t) => Number(t.assigneeId ?? t.assignee_id) === ctx.employeeId)).toBe(true);

    // SQL 核对：他人任务确实存在且归属于他人
    const sql = await pool.query('SELECT assignee_id FROM inspection_task WHERE id = $1', [scope.otherTaskId]);
    expect(Number(sql.rows[0].assignee_id)).toBe(scope.otherEmployeeId);
  });

  test('production 访问他人任务详情 403，本人任务详情 200', async () => {
    const other = await authed('get', `${API}/inspection-tasks/${scope.otherTaskId}`, ctx.tokens[TMP_PROD]);
    expect(other.status).toBe(403);
    const own = await authed('get', `${API}/inspection-tasks/${scope.ownTaskId}`, ctx.tokens[TMP_PROD]);
    expect(own.status).toBe(200);
  });

  test('production start/complete：他人任务 403 且状态未变；本人任务 200', async () => {
    const otherStart = await authed('put', `${API}/inspection-tasks/${scope.otherTaskId}/start`, ctx.tokens[TMP_PROD]).send({});
    expect(otherStart.status).toBe(403);
    let otherRow = await pool.query('SELECT status FROM inspection_task WHERE id = $1', [scope.otherTaskId]);
    expect(otherRow.rows[0].status).toBe('pending');

    const ownStart = await authed('put', `${API}/inspection-tasks/${scope.ownTaskId}/start`, ctx.tokens[TMP_PROD]).send({});
    expect(ownStart.status).toBe(200);
    let ownRow = await pool.query('SELECT status FROM inspection_task WHERE id = $1', [scope.ownTaskId]);
    expect(ownRow.rows[0].status).toBe('in_progress');

    const otherComplete = await authed('put', `${API}/inspection-tasks/${scope.otherTaskId}/complete`, ctx.tokens[TMP_PROD]).send({ result_summary: 'x' });
    expect(otherComplete.status).toBe(403);
    otherRow = await pool.query('SELECT status FROM inspection_task WHERE id = $1', [scope.otherTaskId]);
    expect(otherRow.rows[0].status).toBe('pending');

    const ownComplete = await authed('put', `${API}/inspection-tasks/${scope.ownTaskId}/complete`, ctx.tokens[TMP_PROD]).send({ result_summary: 'P1 完成' });
    expect(ownComplete.status).toBe(200);
    ownRow = await pool.query('SELECT status FROM inspection_task WHERE id = $1', [scope.ownTaskId]);
    expect(ownRow.rows[0].status).toBe('completed');
  });

  test('production 为他人任务录记录 403 且记录数不变；本人任务成功', async () => {
    const countBefore = await pool.query('SELECT count(*)::int n FROM inspection_record WHERE task_id = $1', [scope.otherTaskId]);
    const denied = await authed('post', `${API}/inspection-records`, ctx.tokens[TMP_PROD]).send({
      task_id: scope.otherTaskId,
      employee_id: ctx.employeeId,
      item_name: `${TASK_MARKER} 非法记录`,
      inspection_time: '2026-12-01T10:00:00',
      result: 'pass',
    });
    expect(denied.status).toBe(403);
    const countAfter = await pool.query('SELECT count(*)::int n FROM inspection_record WHERE task_id = $1', [scope.otherTaskId]);
    expect(countAfter.rows[0].n).toBe(countBefore.rows[0].n);

    const spoof = await authed('post', `${API}/inspection-records`, ctx.tokens[TMP_PROD]).send({
      task_id: scope.ownTaskId,
      employee_id: scope.otherEmployeeId,
      item_name: `${TASK_MARKER} 冒用身份`,
      inspection_time: '2026-12-01T10:00:00',
      result: 'pass',
    });
    expect(spoof.status).toBe(403);

    const ok = await authed('post', `${API}/inspection-records`, ctx.tokens[TMP_PROD]).send({
      task_id: scope.ownTaskId,
      employee_id: ctx.employeeId,
      item_name: `${TASK_MARKER} 本人记录`,
      inspection_time: '2026-12-01T10:00:00',
      result: 'pass',
    });
    expect(ok.status).toBe(200);
    expect(ok.body.success).toBe(true);
    const saved = await pool.query('SELECT employee_id, task_id FROM inspection_record WHERE id = $1', [ok.body.data.id]);
    expect(Number(saved.rows[0].employee_id)).toBe(ctx.employeeId);
    expect(Number(saved.rows[0].task_id)).toBe(scope.ownTaskId);
  });

  test('production 检查记录列表仅本人记录', async () => {
    const r = await authed('get', `${API}/inspection-records?pageSize=200`, ctx.tokens[TMP_PROD]);
    expect(r.status).toBe(200);
    const list = r.body.data.list;
    expect(list.length).toBeGreaterThan(0);
    expect(list.every((x) => Number(x.employeeId ?? x.employee_id) === ctx.employeeId)).toBe(true);
  });

  test('production 访问计划/任务写/审批/清单模板/隐患复核结案全部 403', async () => {
    const cases = [
      ['get', `${API}/inspection-plans`],
      ['post', `${API}/inspection-plans`, { plan_name: 'x', plan_code: 'x', start_date: '2026-12-01', responsible_id: ctx.employeeId }],
      ['post', `${API}/inspection-tasks`, { plan_id: scope.planId, task_name: 'x', task_code: 'x', assignee_id: ctx.employeeId, scheduled_date: '2026-12-01' }],
      ['put', `${API}/inspection-tasks/${scope.ownTaskId}/approve`, { approval_status: 'approved' }],
      ['delete', `${API}/inspection-tasks/${scope.ownTaskId}`],
      ['get', `${API}/checklist-templates`],
      ['get', `${API}/hazard-records`],
      ['put', `${API}/hazard-records/1/review`, {}],
      ['put', `${API}/hazard-records/1/close`, {}],
    ];
    for (const [m, u, b] of cases) {
      const res = await authed(m, u, ctx.tokens[TMP_PROD]).send(b || {});
      expect(res.status).toBe(403);
    }
  });

  test('未绑定员工身份的生产账号 403 且提示中文原因', async () => {
    const res = await authed('get', `${API}/inspection-tasks`, ctx.tokens.qa_prod);
    expect(res.status).toBe(403);
    expect(res.body.message).toMatch(/未绑定员工身份/);
  });

  test('hse_manager 管理接口不退化（计划/任务/记录 200）', async () => {
    const plans = await authed('get', `${API}/inspection-plans`, ctx.tokens.qa_hse);
    expect(plans.status).toBe(200);
    const tasks = await authed('get', `${API}/inspection-tasks?pageSize=5`, ctx.tokens.qa_hse);
    expect(tasks.status).toBe(200);
    const detail = await authed('get', `${API}/inspection-tasks/${scope.ownTaskId}`, ctx.tokens.qa_hse);
    expect(detail.status).toBe(200);
    const rec = await authed('post', `${API}/inspection-records`, ctx.tokens.qa_hse).send({
      task_id: scope.ownTaskId,
      employee_id: ctx.employeeId,
      item_name: `${TASK_MARKER} HSE记录`,
      inspection_time: '2026-12-01T11:00:00',
      result: 'pass',
    });
    expect(rec.status).toBe(200);
  });

  test('viewer 检查中心全部 403', async () => {
    const cases = [
      ['get', `${API}/inspection-tasks`],
      ['get', `${API}/inspection-records`],
      ['put', `${API}/inspection-tasks/${scope.ownTaskId}/start`],
      ['post', `${API}/inspection-records`, { task_id: scope.ownTaskId }],
      ['get', `${API}/inspection-plans`],
    ];
    for (const [m, u, b] of cases) {
      const res = await authed(m, u, ctx.tokens.qa_viewer).send(b || {});
      expect(res.status).toBe(403);
    }
  });

  test('admin 管理接口不退化（计划/任务 200）', async () => {
    const plans = await authed('get', `${API}/inspection-plans`, ctx.tokens.qa_admin);
    expect(plans.status).toBe(200);
    const tasks = await authed('get', `${API}/inspection-tasks?pageSize=5`, ctx.tokens.qa_admin);
    expect(tasks.status).toBe(200);
  });
});
