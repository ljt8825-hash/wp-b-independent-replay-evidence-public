/**
 * P1-02 / B10-S1：员工违章档案查询 violation_records(violator_id)，去旧 violations 表与姓名关联
 */
jest.mock('../config/db', () => ({
  pool: { query: jest.fn(), connect: jest.fn() },
  isConnected: jest.fn(() => true),
}));

const express = require('express');
const request = require('supertest');
const { pool } = require('../config/db');
const employeeService = require('../services/employeeService');
const controller = require('../controllers/hse-employee');
const { isEmployeeInOrgScope } = require('../services/employeeService');

const quietLogger = { error: jest.fn(), warn: jest.fn(), log: jest.fn() };

let db;

function seedDb() {
  return {
    employees: [
      { id: 101, employee_code: 'E101', name: '同名员工', gender: '男', age: 31, id_card: null, phone: null, is_deleted: false },
      { id: 202, employee_code: 'E202', name: '同名员工', gender: '女', age: 29, id_card: null, phone: null, is_deleted: false },
      { id: 303, employee_code: 'E303', name: '无违章历史员工', gender: '男', age: 40, id_card: null, phone: null, is_deleted: false },
      { id: 404, employee_code: 'E404', name: '已删除员工', gender: '男', age: 45, id_card: null, phone: null, is_deleted: true },
    ],
    assignments: [
      { employee_id: 101, org_unit_id: 10, operation_unit_id: 1, position_id: 1, start_date: '2024-01-01', status: 'active', is_current: true, is_deleted: false },
      { employee_id: 202, org_unit_id: 99, operation_unit_id: 2, position_id: 1, start_date: '2024-01-01', status: 'active', is_current: true, is_deleted: false },
      { employee_id: 303, org_unit_id: 10, operation_unit_id: 1, position_id: 1, start_date: '2024-01-01', status: 'active', is_current: true, is_deleted: false },
    ],
    violation_records: [
      { id: 1, no: 'V-001', violation_date: '2026-12-01', violation_type: '违章指挥', status: '待处理', violator_name: '同名员工', violator_id: 101, position: '驾驶员', description: '属于101', is_deleted: false },
      { id: 2, no: 'V-002', violation_date: '2026-12-02', violation_type: '违章操作', status: '已闭环', violator_name: '同名员工', violator_id: 101, position: '驾驶员', description: '也属于101', is_deleted: false },
      { id: 3, no: 'V-003', violation_date: '2026-12-03', violation_type: '违章作业', status: '待处理', violator_name: '同名员工', violator_id: 202, position: '保洁员', description: '属于202', is_deleted: false },
      { id: 4, no: 'V-004', violation_date: '2026-12-04', violation_type: '违章作业', status: '作废', violator_name: '同名员工', violator_id: 101, position: '驾驶员', description: '已软删101记录', is_deleted: true },
    ],
    failTables: {},
  };
}

function fakePoolQuery(sql, params = []) {
  const s = String(sql);
  // 模拟生产库：根本不存在旧表 violations（裸表名，排除 violation_records）
  if (/\b(?:FROM|JOIN|INTO|UPDATE)\s+(?:public\.)?violations\b/i.test(s)) {
    return Promise.reject(Object.assign(new Error('relation "violations" does not exist'), { code: '42P01' }));
  }
  // 禁止姓名过滤关联与错误外键列
  if (/violations?/i.test(s) && (/WHERE[^]*\bviolator_name\s*=/i.test(s) || /\bWHERE\b[^]*(?<![_\w])name\s*=/i.test(s))) {
    return Promise.reject(Object.assign(new Error('forbidden name filter in violation query'), { code: '42703' }));
  }
  if (/FROM\s+violation_records/i.test(s) && /SELECT[^]*\bemployee_id\b[^]*FROM\s+violation_records/i.test(s)) {
    return Promise.reject(Object.assign(new Error('column violation_records.employee_id does not exist'), { code: '42703' }));
  }

  for (const [t, flag] of Object.entries(db.failTables)) {
    if (flag && new RegExp(`\\bFROM\\s+${t}\\b`, 'i').test(s)) {
      return Promise.reject(Object.assign(new Error(`simulated failure on ${t}`), { code: '42P01' }));
    }
  }

  if (/SELECT 1 FROM employee_assignment/i.test(s)) {
    const [empId, orgIds] = params;
    const hit = db.assignments.filter((a) => a.employee_id === Number(empId) && a.is_current && !a.is_deleted && (orgIds || []).map(Number).includes(Number(a.org_unit_id)));
    return Promise.resolve({ rows: hit.length ? [{ '?column?': 1 }] : [] });
  }

  if (/FROM employee_assignment ea/i.test(s)) {
    const row = db.assignments.find((a) => a.employee_id === Number(params[0]) && a.is_current && !a.is_deleted);
    return Promise.resolve({ rows: row ? [{ ...row, org_name: row.org_unit_id === 10 ? '城东单位' : '跨镇单位', org_type: 'town', unit_name: '运营单元', operation_unit_type: 'unit', position_name: '驾驶员', is_driver: true }] : [] });
  }

  if (/FROM employee\s+WHERE id = \$1/i.test(s) || /FROM employee e WHERE e\.id = \$1/i.test(s)) {
    const emp = db.employees.find((e) => e.id === Number(params[0]));
    if (!emp) return Promise.resolve({ rows: [] });
    if (/is_deleted = false/i.test(s) && emp.is_deleted) return Promise.resolve({ rows: [] });
    return Promise.resolve({ rows: [emp] });
  }

  if (/FROM violation_records/i.test(s)) {
    const rows = db.violation_records.filter((r) => r.violator_id === Number(params[0]) && r.is_deleted === false);
    if (/COUNT\(\*\)/i.test(s)) {
      const key = /AS total/i.test(s) ? 'total' : 'c';
      return Promise.resolve({ rows: [{ [key]: rows.length }] });
    }
    const mapped = rows.map((r) => ({ ...r, name: r.violator_name }));
    const offset = params.length >= 3 ? Number(params[2]) : 0;
    const limit = params.length >= 3 ? Number(params[1]) : mapped.length;
    return Promise.resolve({ rows: mapped.slice(offset, offset + limit) });
  }

  if (/FROM training_records/i.test(s) && /COUNT\(\*\)/i.test(s)) return Promise.resolve({ rows: [{ c: 0 }] });
  if (/(hazards|accidents|emergency_plans)/i.test(s) && /COUNT\(\*\)/i.test(s)) return Promise.resolve({ rows: [{ c: 0 }] });

  return Promise.resolve({ rows: [] });
}

function createEmployeeHttpApp() {
  const app = express();
  app.use(express.json());
  // 复刻真实挂载层：先注入登录态与 orgScope（角色/范围由网关注入，伪造 query/header 不改范围）
  app.use((req, res, next) => {
    req.user = req.testUser || { id: 1, role: 'admin' };
    req.orgScope = req.testScope || { restricted: false, orgUnitIds: null };
    req.logger = quietLogger;
    next();
  });
  app.get('/employees/:id', controller.getEmployeeDetail);
  app.get('/employees/:id/profile', controller.getEmployeeProfile);
  app.get('/employees/:id/violations', controller.listEmployeeViolations);
  return app;
}

beforeEach(() => {
  db = seedDb();
  pool.query.mockReset();
  pool.query.mockImplementation(fakePoolQuery);
});

describe('employeeService 违章查询（去 violations 错表 + 去姓名推断）', () => {
  test('同名 2 名员工各自查询违章：仅查 violation_records WHERE violator_id = $1 AND is_deleted = false，零串档', async () => {
    pool.query.mockClear();
    const r1 = await employeeService.listEmployeeViolations(101, { page: 1, pageSize: 10 });
    const r2 = await employeeService.listEmployeeViolations(202, { page: 1, pageSize: 10 });

    expect(r1.error).toBeUndefined();
    expect(r1.total).toBe(2);
    expect(r1.rows.map((x) => x.no).sort()).toEqual(['V-001', 'V-002']);
    expect(r1.rows.every((x) => Number(x.violator_id) === 101)).toBe(true);

    expect(r2.total).toBe(1);
    expect(r2.rows[0].no).toBe('V-003');
    expect(Number(r2.rows[0].violator_id)).toBe(202);

    for (const [sql, params] of pool.query.mock.calls) {
      const s = String(sql);
      expect(s).toContain('violation_records');
      expect(s).not.toMatch(/\bFROM\s+(?:public\.)?violations\b/i);
      expect(s).not.toMatch(/\bemployee_id\s*=/i);
      expect(s).toMatch(/violator_id = \$1 AND is_deleted = false/);
      expect(params[0]).toEqual(expect.any(Number));
      expect(params[0]).not.toBe('同名员工');
    }
  });

  test('模拟库中无旧 violations 表：档案详情（profile）与违章列表接口返回 HTTP 200 正常数据而非 42P01 500', async () => {
    const app = createEmployeeHttpApp();
    const rProfile1 = await request(app).get('/employees/101/profile');
    const rViol1 = await request(app).get('/employees/101/violations').query({ page: 1, pageSize: 10 });
    const rViol2 = await request(app).get('/employees/202/violations');

    expect(rProfile1.status).toBe(200);
    expect(rProfile1.body.code).toBe(0);
    expect(rProfile1.body.data.stats.violationCount).toBe(2);
    expect(rProfile1.body.data.degradedSources).toEqual([]);

    expect(rViol1.status).toBe(200);
    expect(rViol1.body.code).toBe(0);
    expect(rViol1.body.data.total).toBe(2);
    expect(rViol2.status).toBe(200);
    expect(rViol2.body.data.total).toBe(1);
    expect(rViol2.body.data.list[0].violatorId).toBe(202);
  });

  test('员工存在但历史违章记录缺失/为 0：返回合法空态与 0 计数，不报错', async () => {
    const app = createEmployeeHttpApp();
    const rViol = await request(app).get('/employees/303/violations');
    expect(rViol.status).toBe(200);
    expect(rViol.body.data).toMatchObject({ total: 0, list: [] });

    const rProfile = await request(app).get('/employees/303/profile');
    expect(rProfile.status).toBe(200);
    expect(rProfile.body.data.stats.violationCount).toBe(0);
  });

  test('员工不存在 / 已软删：明确拒绝或空态，不自动创建也不关联他人', async () => {
    const detail404 = await employeeService.getEmployeeDetail(999999, { restricted: false });
    expect(detail404.error).toBe(-2);
    const deletedDetail = await employeeService.getEmployeeDetail(404, { restricted: false });
    expect(deletedDetail.error).toBe(-2);

    const profileMissing = await employeeService.getEmployeeProfile(999999);
    expect(profileMissing.error).toBe(-2);

    const listMissing = await employeeService.listEmployeeViolations(999999, {});
    expect(listMissing.total).toBe(0);
    expect(listMissing.rows).toEqual([]);
    // 非法 ID 直接 400 空态
    const badId = await employeeService.listEmployeeViolations('abc', {});
    expect(badId).toMatchObject({ error: 400, total: 0, rows: [] });
    expect(pool.query.mock.calls.some(([sql]) => /INSERT INTO/i.test(String(sql)))).toBe(false);
  });

  test('跨乡镇权限边界：service 层与 HTTP 接口双重校验拒绝跨单位访问，本单位可正常读取', async () => {
    const townAScope = { restricted: true, allowed: true, orgUnitIds: [10] };
    expect(await isEmployeeInOrgScope(101, townAScope)).toBe(true);
    expect(await isEmployeeInOrgScope(202, townAScope)).toBe(false);

    const crossDetail = await employeeService.getEmployeeDetail(202, townAScope);
    expect(crossDetail).toEqual({ error: 403, message: '无权访问其他单位的员工数据' });
    const ownDetail = await employeeService.getEmployeeDetail(101, townAScope);
    expect(ownDetail.row.id).toBe(101);

    // HTTP 层（denyOutOfScopeEmployee + isEmployeeInOrgScope）
    const app = createEmployeeHttpApp();
    // 通过包装中间件模拟受限乡镇用户进入路由
    const scopedApp = express();
    scopedApp.use((req, res, next) => {
      req.user = { id: 10, role: 'production' };
      req.orgScope = townAScope;
      req.logger = quietLogger;
      next();
    });
    scopedApp.get('/employees/:id', controller.getEmployeeDetail);
    scopedApp.get('/employees/:id/profile', controller.getEmployeeProfile);
    scopedApp.get('/employees/:id/violations', controller.listEmployeeViolations);

    for (const p of ['/employees/202', '/employees/202/profile', '/employees/202/violations']) {
      const res = await request(scopedApp).get(p).query({ orgUnitId: 99, department_id: 99 });
      expect(res.status).toBe(403);
      expect(res.body.code).toBe(403);
    }
    const ownOk = await request(scopedApp).get('/employees/101/violations');
    expect(ownOk.status).toBe(200);
    expect(ownOk.body.data.total).toBe(2);

    // 未绑定 users.employee_id / scope.restricted 但 orgUnitIds 非数组：service 直接 fail-closed
    expect(await isEmployeeInOrgScope(202, { restricted: true, allowed: false, orgUnitIds: null })).toBe(false);
  });
});

describe('employeeService 子源异常隔离（B10-S2：不静默伪装 0、不吞权限错误）', () => {
  test('其他统计子源（如 hazards）42P01 失败：profile 仍正常返回，violationCount 准确，失败项标 null 并列入 degradedSources', async () => {
    db.failTables.hazards = true;
    const r = await employeeService.getEmployeeProfile(101);
    expect(r.error).toBeUndefined();
    expect(r.profile.stats.violationCount).toBe(2);
    expect(r.profile.stats.hazardCount).toBeNull();
    expect(r.profile.degradedSources).toContain('hazard');
  });

  test('违章列表查询本身失败：抛受控 SOURCE_QUERY_FAILED，绝不静默返回伪 0 总数', async () => {
    db.failTables.violation_records = true;
    await expect(employeeService.listEmployeeViolations(101, {})).rejects.toMatchObject({
      code: 'SOURCE_QUERY_FAILED',
      statusCode: 503,
    });
  });

  test('权限错误（403）在列表与档案统计中绝不吞掉', async () => {
    pool.query.mockImplementation(async (sql, params) => {
      const s = String(sql);
      if (/FROM violation_records|FROM hazards/i.test(s)) {
        throw Object.assign(new Error('row level security denied'), { code: '42501', statusCode: 403 });
      }
      return fakePoolQuery(sql, params);
    });
    await expect(employeeService.listEmployeeViolations(101, {})).rejects.toMatchObject({ statusCode: 403 });
    await expect(employeeService.getEmployeeProfile(101)).rejects.toMatchObject({ statusCode: 403 });
  });
});
