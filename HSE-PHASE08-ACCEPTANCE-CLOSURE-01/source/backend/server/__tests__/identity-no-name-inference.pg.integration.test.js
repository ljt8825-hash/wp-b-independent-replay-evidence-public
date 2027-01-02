/**
 * P1-02 PG 集成测试（隔离本地库 test_hse_p1_02_w1_01）：
 *   - 身份链 req.user.id → users.employee_id → employee.id（同名 2 员工零串档、未绑定拒绝）
 *   - 违章查询 violation_records(violator_id)，库中无旧 violations 表时返回 200 / 合法空态
 *   - 培训记录纯姓名落 employee_id=NULL、personnel_id 不冒充、跨乡镇 403 拒绝
 *
 * 本文件为 *.pg.integration.test.js，不匹配默认 unit jest 的 testMatch（仅收 *.unit.test.js），
 * 仅在显式经 run-jest.cjs --pgdb test_hse_p1_02_w1_01 --allow-integration 运行时执行。
 * 任何连接前均强校验 current_database() === 'test_hse_p1_02_w1_01'，测试后清理全部夹具并核对行数快照。
 */
// 与 test/setup.js 相同的测试专用 JWT 占位（jest.integration.config.js 不加载 test/setup.js，wsServer 模块级强校验）
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-secret-key-for-unit-tests';
process.env.JWT_REFRESH_SECRET = process.env.JWT_REFRESH_SECRET || 'test-refresh-secret-key-for-unit-tests';

const path = require('path');
const fs = require('fs');
const { Client } = require('pg');

const REQUIRED_DB = 'test_hse_p1_02_w1_01';
const STATE_OUT = path.join('D:\\hse-temp-cache\\p1-wave1-parallel-01\\evidence\\P1-02', 'pg-state-verification.json');
const MARKER = `P102-ITEST-${process.pid}`;

// 强门禁：未显式授权集成测试或目标库非本专属 test_ 库时直接抛错（绝不连默认库、绝不跳过冒充通过）
const targetDbEnv = process.env.DB_NAME || process.env.DB_DATABASE;
if (process.env.ALLOW_INTEGRATION_TESTS !== 'true') {
  throw new Error('P1-02 PG integration test requires ALLOW_INTEGRATION_TESTS=true (run via run-jest --pgdb test_hse_p1_02_w1_01 --allow-integration)');
}
if (targetDbEnv !== REQUIRED_DB || !String(targetDbEnv).startsWith('test_')) {
  throw new Error(`P1-02 PG integration test refusing DB_NAME=${targetDbEnv}; required ${REQUIRED_DB}`);
}

const { pool, testConnection, isConnected } = require('../config/db');
const employeeService = require('../services/employeeService');
const trainingRecordService = require('../services/trainingRecordService');
const { resolveCurrentEmployee } = require('../services/currentEmployeeContext');
const { resolveAuthenticatedEmployee } = require('../services/authenticatedEmployeeResolver');
const employeeController = require('../controllers/hse-employee');
const currentEmployeeRouter = require('../routes/current-employee');

const express = require('express');
const request = require('supertest');

const TABLES = ['employee', 'users', 'employee_assignment', 'hse_org_unit', 'violation_records', 'training_records'];

let client;
let beforeCounts = {};
let afterCounts = {};
let ids = { employees: [], assignments: [], users: [], orgs: [], violations: [], trainings: [] };
let fix = {};
let stateRecord = { db: null, beforeCounts: null, afterCounts: null, assertions: {} };

async function snapshotCounts() {
  const out = {};
  for (const t of TABLES) {
    const r = await pool.query(`SELECT COUNT(*)::int AS c FROM public.${t}`);
    out[t] = r.rows[0].c;
  }
  return out;
}

async function assertTestDb(dbHandle) {
  const r = await dbHandle.query('SELECT current_database() AS db');
  const db = r.rows[0].db;
  if (db !== REQUIRED_DB || !db.startsWith('test_')) {
    throw new Error(`Refusing to touch database "${db}"; expected "${REQUIRED_DB}"`);
  }
  return db;
}

async function cleanupFixtures() {
  if (ids.trainings.length) {
    await pool.query('DELETE FROM public.training_records WHERE id = ANY($1::bigint[])', [ids.trainings]).catch(() => {});
  }
  await pool.query('DELETE FROM public.training_records WHERE remark = $1', [MARKER]).catch(() => {});
  if (ids.violations.length) {
    await pool.query('DELETE FROM public.violation_records WHERE id = ANY($1::bigint[])', [ids.violations]).catch(() => {});
  }
  if (ids.users.length) {
    await pool.query('DELETE FROM public.users WHERE id = ANY($1::int[])', [ids.users]).catch(() => {});
  }
  if (ids.assignments.length) {
    await pool.query('DELETE FROM public.employee_assignment WHERE id = ANY($1::bigint[])', [ids.assignments]).catch(() => {});
  }
  if (ids.employees.length) {
    await pool.query('DELETE FROM public.employee WHERE id = ANY($1::bigint[])', [ids.employees]).catch(() => {});
  }
  if (ids.orgs.length) {
    await pool.query('DELETE FROM public.hse_org_unit WHERE id = ANY($1::bigint[])', [ids.orgs]).catch(() => {});
  }
}

beforeAll(async () => {
  expect(process.env.NODE_ENV).not.toBe('production');
  await assertTestDb(pool);
  await testConnection();
  expect(isConnected()).toBe(true);

  client = new Client({ host: '127.0.0.1', port: require('../scripts/integration-gate').assertTestPort(process.env.DB_PORT, '测试端口'), user: 'postgres', database: REQUIRED_DB });
  await client.connect();
  await assertTestDb(client);

  beforeCounts = await snapshotCounts();
  stateRecord.db = REQUIRED_DB;
  stateRecord.beforeCounts = beforeCounts;

  const suffix = `${process.pid}_${Date.now()}`;
  // 同名员工 E1 / E2 + 无违章历史员工 E3
  for (const [key, code, name] of [
    ['e1', `P102-E1-${suffix}`, 'P1O2同名员工'],
    ['e2', `P102-E2-${suffix}`, 'P1O2同名员工'],
    ['e3', `P102-E3-${suffix}`, 'P1O2无违章员工'],
  ]) {
    const r = await pool.query('INSERT INTO public.employee (employee_code, name, is_deleted) VALUES ($1, $2, false) RETURNING id', [code, name]);
    const id = Number(r.rows[0].id);
    ids.employees.push(id);
    fix[key] = { id, name };
  }

  for (const [key, orgName] of [['orgA', `P102甲乡镇-${suffix}`], ['orgB', `P102乙乡镇-${suffix}`]]) {
    const r = await pool.query('INSERT INTO public.hse_org_unit (org_name, org_type, is_deleted) VALUES ($1, $2, false) RETURNING id', [orgName, 'town']);
    ids.orgs.push(Number(r.rows[0].id));
    fix[key] = Number(r.rows[0].id);
  }

  for (const [empId, orgId, key] of [[fix.e1.id, fix.orgA, 'a1'], [fix.e2.id, fix.orgB, 'a2'], [fix.e3.id, fix.orgA, 'a3']]) {
    const r = await pool.query(
      `INSERT INTO public.employee_assignment (employee_id, org_unit_id, status, is_current, is_primary, is_deleted)
       VALUES ($1, $2, 'active', true, true, false) RETURNING id`,
      [empId, orgId]
    );
    const id = Number(r.rows[0].id);
    ids.assignments.push(id);
    fix[key] = id;
  }

  // 账号：u1 绑 E1，u2 绑 E2，u3 未绑定 employee_id
  const userSpecs = [
    ['u1', `p102_u1_${suffix}`, fix.e1.id],
    ['u2', `p102_u2_${suffix}`, fix.e2.id],
    ['u3', `p102_u3_${suffix}`, null],
  ];
  for (const [key, username, empId] of userSpecs) {
    const r = await pool.query(
      `INSERT INTO public.users (username, password_hash, role, is_active, employee_id)
       VALUES ($1, 'p102-test-only-hash', 'production', true, $2) RETURNING id`,
      [username, empId]
    );
    const id = Number(r.rows[0].id);
    ids.users.push(id);
    fix[key] = { id, employee_id: empId };
  }

  // violation_records 违章数据（2 条属于 E1、1 条属于 E2，另有 1 条 E1 软删记录；姓名完全相同）
  const violSpecs = [
    [`P102-V1-${suffix}`, fix.e1.id, false],
    [`P102-V2-${suffix}`, fix.e1.id, false],
    [`P102-V3-${suffix}`, fix.e2.id, false],
    [`P102-V4-${suffix}`, fix.e1.id, true],
  ];
  for (const [no, violatorId, deleted] of violSpecs) {
    const r = await pool.query(
      `INSERT INTO public.violation_records (no, violation_type, status, violator_name, violator_id, violation_date, is_deleted)
       VALUES ($1, '违章操作', '待处理', $2, $3, '2026-12-20', $4) RETURNING id`,
      [no, fix.e1.name, violatorId, deleted]
    );
    ids.violations.push(Number(r.rows[0].id));
  }
  fix.violNosE1 = [`P102-V1-${suffix}`, `P102-V2-${suffix}`];
  fix.violNosE2 = [`P102-V3-${suffix}`];
}, 60000);

afterAll(async () => {
  let assertionErr = null;
  try {
    await cleanupFixtures();
    afterCounts = await snapshotCounts();
    stateRecord.afterCounts = afterCounts;
    stateRecord.countsRestored = TABLES.every((t) => afterCounts[t] === beforeCounts[t]);
    fs.mkdirSync(path.dirname(STATE_OUT), { recursive: true });
    fs.writeFileSync(STATE_OUT, JSON.stringify(stateRecord, null, 2), 'utf8');
    for (const t of TABLES) {
      expect(afterCounts[t]).toBe(beforeCounts[t]);
    }
  } catch (e) {
    assertionErr = e;
    throw e;
  } finally {
    if (client) await client.end().catch(() => {});
    await pool.end().catch(() => {});
  }
}, 60000);

describe('P1-02 PG 集成：真实 PostgreSQL 验证去姓名推断与违章表修复', () => {
  test('门禁确认：连接的是 test_hse_p1_02_w1_01，且库中不存在旧 violations 表', async () => {
    expect(await assertTestDb(pool)).toBe(REQUIRED_DB);
    expect(await assertTestDb(client)).toBe(REQUIRED_DB);
    const r = await pool.query("SELECT to_regclass('public.violations') AS legacy");
    expect(r.rows[0].legacy).toBeNull();
    const hasVr = await pool.query("SELECT to_regclass('public.violation_records') AS formal");
    expect(hasVr.rows[0].formal).not.toBeNull();
  });

  test('同名 2 名员工按 violator_id 精确返回各自违章；无旧 violations 表下服务与 HTTP 均正常 200，历史缺失返回空态', async () => {
    const r1 = await employeeService.listEmployeeViolations(fix.e1.id, { page: 1, pageSize: 10 });
    const r2 = await employeeService.listEmployeeViolations(fix.e2.id, { page: 1, pageSize: 10 });
    expect(r1.total).toBe(2);
    expect(r1.rows.map((x) => x.no).sort()).toEqual(fix.violNosE1.slice().sort());
    expect(r1.rows.every((x) => Number(x.violator_id) === fix.e1.id)).toBe(true);
    expect(r2.total).toBe(1);
    expect(r2.rows[0].no).toBe(fix.violNosE2[0]);
    expect(Number(r2.rows[0].violator_id)).toBe(fix.e2.id);

    const p1 = await employeeService.getEmployeeProfile(fix.e1.id);
    const p2 = await employeeService.getEmployeeProfile(fix.e2.id);
    expect(p1.profile.stats.violationCount).toBe(2);
    expect(p2.profile.stats.violationCount).toBe(1);

    // 空历史员工正常返回 total=0 / violationCount=0
    const emptyR = await employeeService.listEmployeeViolations(fix.e3.id, {});
    expect(emptyR).toMatchObject({ rows: [], total: 0 });
    const emptyP = await employeeService.getEmployeeProfile(fix.e3.id);
    expect(emptyP.profile.stats.violationCount).toBe(0);

    // HTTP 层 200 验证（挂载真实 controller）
    const app = express();
    app.use((req, res, next) => { req.user = { id: 1, role: 'admin' }; req.orgScope = { restricted: false }; next(); });
    app.get('/employees/:id/profile', employeeController.getEmployeeProfile);
    app.get('/employees/:id/violations', employeeController.listEmployeeViolations);

    const hr1 = await request(app).get(`/employees/${fix.e1.id}/violations`);
    const hr2 = await request(app).get(`/employees/${fix.e2.id}/violations`);
    const hp = await request(app).get(`/employees/${fix.e1.id}/profile`);
    expect(hr1.status).toBe(200);
    expect(hr1.body.code).toBe(0);
    expect(hr1.body.data.total).toBe(2);
    expect(hr2.status).toBe(200);
    expect(hr2.body.data.total).toBe(1);
    expect(hp.status).toBe(200);
    expect(hp.body.data.stats.violationCount).toBe(2);

    // 跨乡镇 scope 拒绝访问 E2（E1/E3 在 orgA，E2 在 orgB）
    const crossDetail = await employeeService.getEmployeeDetail(fix.e2.id, { restricted: true, allowed: true, orgUnitIds: [fix.orgA] });
    expect(crossDetail.error).toBe(403);

    stateRecord.assertions.violations = { e1Count: r1.total, e2Count: r2.total, e3Count: emptyR.total, httpStatuses: [hr1.status, hr2.status, hp.status] };
  });

  test('currentEmployeeContext 权威身份链（PG 实时查询）：同名账号解析各自 employee.id，未绑定拒绝，realName 忽略', async () => {
    const c1 = await resolveCurrentEmployee({ id: fix.u1.id, realName: fix.e1.name }, { db: client });
    const c2 = await resolveCurrentEmployee({ id: fix.u2.id, realName: fix.e1.name }, { db: client });
    expect(c1.ok).toBe(true);
    expect(c2.ok).toBe(true);
    expect(c1.context.employeeId).toBe(fix.e1.id);
    expect(c2.context.employeeId).toBe(fix.e2.id);
    expect(c1.context.employeeId).not.toBe(c2.context.employeeId);

    // 伪造 realName 为他人姓名仍取 users.employee_id 绑定
    const forgedName = await resolveCurrentEmployee({ id: fix.u1.id, realName: '完全无关的名字' }, { db: client });
    expect(forgedName.ok).toBe(true);
    expect(forgedName.context.employeeId).toBe(fix.e1.id);

    // 无 id 纯姓名拒绝
    const pureName = await resolveCurrentEmployee({ realName: fix.e1.name }, { db: client });
    expect(pureName.ok).toBe(false);
    expect(pureName.reason).toBe('not_authenticated');

    // 未绑定 users.employee_id 拒绝
    const unbound = await resolveCurrentEmployee({ id: fix.u3.id, realName: fix.e1.name }, { db: client });
    expect(unbound.ok).toBe(false);
    expect(unbound.reason).toBe('employee_not_found');
    expect(unbound.code).toBe('EMPLOYEE_NOT_BOUND');
    const authDirect = await resolveAuthenticatedEmployee(fix.u3.id, { client });
    expect(authDirect).toMatchObject({ ok: false, code: 'EMPLOYEE_NOT_BOUND', httpStatus: 403 });

    // 真实 GET /api/current-employee 路由（默认 pool 连同一 PG 测试库）
    let currentHttpUser = { id: fix.u2.id, realName: '伪造姓名' };
    const app = express();
    app.use((req, res, next) => { req.user = currentHttpUser; next(); });
    app.use('/api/current-employee', currentEmployeeRouter);

    const okRes = await request(app).get('/api/current-employee');
    expect(okRes.status).toBe(200);
    expect(okRes.body.data.context.employeeId).toBe(fix.e2.id);

    currentHttpUser = { id: fix.u3.id, realName: fix.e1.name };
    const unboundHttp = await request(app).get('/api/current-employee');
    expect(unboundHttp.status).toBe(422);
    expect(unboundHttp.body.data.reason).toBe('employee_not_found');

    stateRecord.assertions.identityChain = { u1EmployeeId: c1.context.employeeId, u2EmployeeId: c2.context.employeeId, unboundReason: unbound.reason, httpOk: okRes.status, httpUnbound: unboundHttp.status };
  });

  test('trainingRecordService.createRecord（PG 真实落库）：纯姓名/personnel_id 不落 employee_id，显式 employee_id 正常，跨镇 403 零写入', async () => {
    const admin = { id: fix.u1.id, role: 'admin' };

    // 1) 纯姓名（库中有两名同名员工！）→ employee_id NULL，不按姓名猜人
    const r1 = await trainingRecordService.createRecord({ name: fix.e1.name, remark: MARKER, trainer: 'P1O2讲师' }, admin);
    expect(r1.error).toBeUndefined();
    ids.trainings.push(Number(r1.payload.id));
    const q1 = await pool.query('SELECT employee_id, personnel_id, trainer_id, name FROM public.training_records WHERE id = $1', [Number(r1.payload.id)]);
    expect(q1.rows[0].employee_id).toBeNull();
    expect(q1.rows[0].trainer_id).toBeNull();
    expect(q1.rows[0].name).toBe(fix.e1.name);

    // 2) personnel_id 不冒充 employee_id
    const r2 = await trainingRecordService.createRecord({ name: fix.e1.name, personnel_id: 987654321, remark: MARKER }, admin);
    expect(r2.error).toBeUndefined();
    ids.trainings.push(Number(r2.payload.id));
    const q2 = await pool.query('SELECT employee_id, personnel_id FROM public.training_records WHERE id = $1', [Number(r2.payload.id)]);
    expect(q2.rows[0].employee_id).toBeNull();
    expect(Number(q2.rows[0].personnel_id)).toBe(987654321);

    // 3) 显式 employee_id = E2 → 精确落 E2
    const r3 = await trainingRecordService.createRecord({ name: fix.e1.name, employee_id: fix.e2.id, remark: MARKER }, admin);
    expect(r3.error).toBeUndefined();
    ids.trainings.push(Number(r3.payload.id));
    const q3 = await pool.query('SELECT employee_id FROM public.training_records WHERE id = $1', [Number(r3.payload.id)]);
    expect(Number(q3.rows[0].employee_id)).toBe(fix.e2.id);

    // 4) 跨乡镇 production 用户（u1 在 orgA）给 orgB 同名员工 E2 建记录 → 403 且零写入
    const beforeCnt = await pool.query('SELECT COUNT(*)::int AS c FROM public.training_records WHERE remark = $1', [MARKER]);
    const r4 = await trainingRecordService.createRecord(
      { name: fix.e2.name, employee_id: fix.e2.id, remark: MARKER },
      { id: fix.u1.id, role: 'production' }
    );
    expect(r4.error).toBeTruthy();
    expect(r4.error.code).toBe(403);
    const afterCnt = await pool.query('SELECT COUNT(*)::int AS c FROM public.training_records WHERE remark = $1', [MARKER]);
    expect(afterCnt.rows[0].c).toBe(beforeCnt.rows[0].c);

    // 5) 未绑定 users.employee_id 的 production 账号 → 403 拒绝
    const r5 = await trainingRecordService.createRecord(
      { name: fix.e1.name, employee_id: fix.e1.id, remark: MARKER },
      { id: fix.u3.id, role: 'production' }
    );
    expect(r5.error).toBeTruthy();
    expect(r5.error.code).toBe(403);

    stateRecord.assertions.trainingCreate = {
      pureNameEmployeeId: q1.rows[0].employee_id,
      personnelIdNotUsedAsEmployeeId: q2.rows[0].employee_id === null,
      explicitEmployeeId: Number(q3.rows[0].employee_id),
      crossTownErrorCode: r4.error.code,
      unboundErrorCode: r5.error.code,
    };
  }, 60000);
});
