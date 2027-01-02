/**
 * W3 组织数据隔离单元测试（W3-DATA-SCOPE）
 *
 * 覆盖（全部 mock config/db，零真实连接、零写入）：
 *   A. /api/site-mgmt/grid-areas GET 列表/详情/筛选：
 *      - 受限角色（grid_inspector）按 users.employee_id → grid_areas.personnel_id 收敛；
 *      - A/B 两单位正反向互不可见；范围条件必须出现在 SQL（列表 COUNT 与列表同源）；
 *      - 未绑定员工 / 身份解析失败 → 空集（列表）或「不存在」（详情），fail-closed；
 *      - 公司级角色（admin）保持全量，SQL 不出现网格范围条件。
 *   B. /api/violations/:id 行级守卫：
 *      - grid_inspector 仅能读取本人检查（inspector_id === users.employee_id）的记录；
 *      - 枚举他人记录 id → 403，且不进入 controller；admin 不受影响。
 *   C. 专项检查计划详情：
 *      - 受限角色按统一身份链（employee_assignment → hse_org_unit 子树）收敛；
 *      - 猜 id 读取其他组织计划 → 「计划不存在」且不做全局存在性探针；
 *      - 无组织归属 → 403 fail-closed；公司级角色行为不变。
 *   D. 考试结果统计/详情：
 *      - applyExamScope 对 stats 与 detail 同样生效（dept_id 范围条件入 SQL / 行级判定）；
 *      - A/B 两单位正反向；未绑定 → 403；非 production 角色不受影响。
 */
jest.mock('../config/db', () => ({
  __esModule: true,
  pool: { query: jest.fn(), connect: jest.fn() },
  isConnected: jest.fn(() => true),
  testConnection: jest.fn(),
}));

jest.mock('../controllers/violationController', () => {
  const ok = (req, res) => res.json({ success: true, code: 0, data: { id: Number(req.params.id) || null } });
  return {
    list: jest.fn(ok),
    stats: jest.fn(ok),
    filterOptions: jest.fn(ok),
    evidenceChain: jest.fn(ok),
    detail: jest.fn(ok),
    create: jest.fn(ok),
    update: jest.fn(ok),
    batchDelete: jest.fn(ok),
    remove: jest.fn(ok),
    exportCsv: jest.fn(ok),
    rectify: jest.fn(ok),
    review: jest.fn(ok),
    statisticsEmployeeCount: jest.fn(ok),
    statisticsHighRisk: jest.fn(ok),
    statisticsDepartmentRanking: jest.fn(ok),
    statisticsPositionRanking: jest.fn(ok),
    statisticsOverview: jest.fn(ok),
  };
});

const express = require('express');
const request = require('supertest');
const { pool, isConnected } = require('../config/db');
const violationCtl = require('../controllers/violationController');
const special = require('../services/specialInspectionService');
const exam = require('../services/examService');

const ORG_A = [10, 11, 12];
const ORG_B = [20, 21];
const EMP_A = 7001;
const EMP_B = 8001;

const USER_A = { id: 501, username: 'grid_a', role: 'grid_inspector' };
const USER_B = { id: 502, username: 'grid_b', role: 'grid_inspector' };
const ADMIN = { id: 1, username: 'admin', role: 'admin' };
const PROD_A = { id: 601, username: 'prod_a', role: 'production' };
const PROD_B = { id: 602, username: 'prod_b', role: 'production' };

const GRID_ROWS = [
  { id: 101, grid_code: 'G-A1', name: 'A单位网格1', personnel_id: EMP_A, is_deleted: false },
  { id: 102, grid_code: 'G-A2', name: 'A单位网格2', personnel_id: EMP_A, is_deleted: false },
  { id: 201, grid_code: 'G-B1', name: 'B单位网格1', personnel_id: EMP_B, is_deleted: false },
];

let currentUser = USER_A;
let sqlLog = [];
let state;

function baseState(overrides = {}) {
  const userEmployees = { 501: EMP_A, 502: EMP_B, 601: EMP_A, 602: EMP_B, 1: 9000 };
  return {
    userEmployees,
    throwUsersQuery: false,
    empOrgMap: { [EMP_A]: [10], [EMP_B]: [20] },
    orgUnitIds: { 501: ORG_A, 502: ORG_B, 601: ORG_A, 602: ORG_B },
    gridRows: GRID_ROWS,
    inspectorId: EMP_A,
    planRow: { id: 9, plan_type: 'special', is_deleted: false, responsible_id: EMP_A, department_id: 10 },
    planOrg: ORG_A,
    probeRow: null,
    examStatsRow: { total: '5', passed: '4', failed: '1', avg_score: '88' },
    examRow: { id: 9, dept_id: 10, is_deleted: false },
    ...overrides,
  };
}

function dispatch(sql, params) {
  const s = String(sql);
  sqlLog.push({ sql: s, params });
  // 组织身份链
  if (/information_schema\.columns/i.test(s)) {
    return { rows: [{ column_name: 'dept_id' }, { column_name: 'employee_id' }] };
  }
  if (/FROM (?:public\.)?users WHERE id/i.test(s)) {
    if (state.throwUsersQuery) throw new Error('simulated users query failure');
    const uid = Number(params && params[0]);
    if (!Object.prototype.hasOwnProperty.call(state.userEmployees, uid)) return { rows: [] };
    return { rows: [{ employee_id: state.userEmployees[uid], is_active: true }] };
  }
  if (/WITH RECURSIVE sub/i.test(s)) {
    const orgIds = state.orgUnitIds[currentUser.id] || ORG_A;
    return { rows: orgIds.map((id) => ({ id })) };
  }
  // 专项检查（优先于 employee_assignment：计划 SQL 内含组织范围子查询）
  if (/SELECT plan_type FROM inspection_plan/i.test(s)) {
    return state.probeRow ? { rows: [state.probeRow] } : { rows: [] };
  }
  if (/FROM inspection_plan ip/i.test(s)) {
    if (!state.planRow) return { rows: [] };
    if (/employee_assignment/i.test(s)) {
      const scopeOrg = params && params[1];
      if (Array.isArray(scopeOrg) && state.planOrg.some((id) => scopeOrg.includes(id))) {
        return { rows: [state.planRow] };
      }
      return { rows: [] };
    }
    return { rows: [state.planRow] };
  }
  if (/FROM employee_assignment/i.test(s)) {
    // 专项计划范围子查询（计划责任人 → 组织）：按当前 scope 判断计划责任人所在组织
    if (/SELECT ea\.employee_id FROM employee_assignment/i.test(s)) {
      const scopeOrg = params[1];
      if (Array.isArray(scopeOrg) && state.planOrg.some((id) => scopeOrg.includes(id))) {
        return { rows: [{ employee_id: EMP_A }] };
      }
      return { rows: [] };
    }
    const empId = Number(params && params[0]);
    const ids = state.empOrgMap[empId] || [];
    return { rows: ids.map((id) => ({ org_unit_id: id })) };
  }
  // 网格区域
  if (/^\s*SELECT id FROM grid_areas WHERE personnel_id/i.test(s)) {
    const empId = Number(params && params[0]);
    return { rows: state.gridRows.filter((g) => Number(g.personnel_id) === empId).map((g) => ({ id: g.id })) };
  }
  if (/FROM grid_areas ga/i.test(s)) return { rows: [] }; // 完成率辅助查询
  if (/SELECT COUNT\(\*\)::int AS total FROM grid_areas/i.test(s)) {
    return { rows: [{ total: scopeFilteredGrids(s, params).length }] };
  }
  if (/SELECT \* FROM grid_areas WHERE id = \$1/i.test(s)) {
    if (/1 = 0/.test(s)) return { rows: [] };
    const id = Number(params && params[0]);
    if (/personnel_id = \$/i.test(s)) {
      const empId = Number(params && params[1]);
      return { rows: state.gridRows.filter((g) => g.id === id && Number(g.personnel_id) === empId) };
    }
    return { rows: state.gridRows.filter((g) => g.id === id) };
  }
  if (/SELECT \* FROM grid_areas/i.test(s)) {
    return { rows: scopeFilteredGrids(s, params) };
  }
  if (/SELECT DISTINCT (grid_level|township|status) FROM grid_areas/i.test(s)) {
    if (/1 = 0/.test(s)) return { rows: [] };
    return { rows: [] };
  }
  // 三违守卫
  if (/SELECT inspector_id FROM violation_records/i.test(s)) {
    return { rows: [{ inspector_id: state.inspectorId }] };
  }
  // 考试结果
  if (/FROM assessment_records ar/i.test(s) && /COUNT\(\*\)/i.test(s)) {
    return { rows: [state.examStatsRow] };
  }
  if (/FROM assessment_records ar/i.test(s)) {
    return { rows: state.examRow ? [state.examRow] : [] };
  }
  return { rows: [] };
}

/** 按 SQL 中的范围条件模拟 DB 侧过滤（仅用于断言结果集，不参与授权） */
function scopeFilteredGrids(sql, params) {
  if (/1 = 0/.test(sql)) return [];
  if (/personnel_id = \$/i.test(sql)) {
    const empId = params.find((p) => typeof p === 'number' && p >= 7000 && p < 9000);
    return state.gridRows.filter((g) => Number(g.personnel_id) === Number(empId));
  }
  return state.gridRows;
}

function primePool(overrides = {}) {
  state = baseState(overrides);
  sqlLog = [];
  isConnected.mockReturnValue(overrides.connected !== false);
  pool.query.mockImplementation(async (sql, params) => dispatch(sql, params));
}

function buildApp() {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => { req.user = currentUser; next(); });
  app.use('/api/site-mgmt', require('../routes/site-mgmt'));
  app.use('/api/violations', require('../routes/violations'));
  return app;
}

let app;
beforeAll(() => { app = buildApp(); });
beforeEach(() => {
  currentUser = USER_A;
  jest.clearAllMocks();
  primePool();
});

const gridSqls = () => sqlLog.filter((x) => /FROM grid_areas/i.test(x.sql));

// ================================================================
// A. grid-areas 列表 / 详情 / 筛选
// ================================================================
describe('A. /api/site-mgmt/grid-areas GET 组织网格范围', () => {
  test('A 单位 grid_inspector 列表：COUNT 与列表 SQL 均带 personnel_id 范围，参数为本人 employee_id', async () => {
    const res = await request(app).get('/api/site-mgmt/grid-areas');
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);

    const count = sqlLog.find((x) => /SELECT COUNT\(\*\)::int AS total FROM grid_areas/i.test(x.sql));
    const list = sqlLog.find((x) => /SELECT \* FROM grid_areas .*ORDER BY id/i.test(x.sql));
    expect(count.sql).toMatch(/id IN \(SELECT id FROM grid_areas WHERE personnel_id = \$\d+ AND is_deleted = false\)/);
    expect(list.sql).toMatch(/id IN \(SELECT id FROM grid_areas WHERE personnel_id = \$\d+ AND is_deleted = false\)/);
    expect(count.params).toContain(EMP_A);
    expect(list.params).toContain(EMP_A);
    expect(res.body.data.list.map((r) => r.id).sort()).toEqual([101, 102]);
  });

  test('B 单位 grid_inspector 使用自己的 employee_id，不混用 A 的范围', async () => {
    currentUser = USER_B;
    primePool();
    const res = await request(app).get('/api/site-mgmt/grid-areas');
    expect(res.status).toBe(200);
    const list = sqlLog.find((x) => /SELECT \* FROM grid_areas .*ORDER BY id/i.test(x.sql));
    expect(list.params).toContain(EMP_B);
    expect(list.params).not.toContain(EMP_A);
    expect(res.body.data.list.map((r) => r.id)).toEqual([201]);
  });

  test('公司级 admin 不受影响：SQL 无网格范围条件，可见全部', async () => {
    currentUser = ADMIN;
    primePool();
    const res = await request(app).get('/api/site-mgmt/grid-areas');
    expect(res.status).toBe(200);
    const list = sqlLog.find((x) => /SELECT \* FROM grid_areas .*ORDER BY id/i.test(x.sql));
    expect(list.sql).not.toMatch(/personnel_id = \$/);
    expect(res.body.data.list).toHaveLength(3);
  });

  test('未绑定员工 → 列表 SQL 为 1 = 0（空集 fail-closed）', async () => {
    currentUser = USER_A;
    primePool({ userEmployees: { 501: null, 1: 9000 } });
    const res = await request(app).get('/api/site-mgmt/grid-areas');
    expect(res.status).toBe(200);
    const list = sqlLog.find((x) => /SELECT \* FROM grid_areas .*ORDER BY id/i.test(x.sql));
    expect(list.sql).toContain('1 = 0');
    expect(res.body.data.list).toEqual([]);
  });

  test('身份解析异常 → 不返回全量，列表为空（fail-closed）', async () => {
    currentUser = USER_A;
    primePool({ throwUsersQuery: true });
    const res = await request(app).get('/api/site-mgmt/grid-areas');
    expect(res.status).toBe(200);
    const list = sqlLog.find((x) => /SELECT \* FROM grid_areas .*ORDER BY id/i.test(x.sql));
    expect(list.sql).toContain('1 = 0');
    expect(res.body.data.list).toEqual([]);
  });

  test('详情：本人网格可见；修改 id 枚举他人网格 → 记录不存在', async () => {
    const own = await request(app).get('/api/site-mgmt/grid-areas/101');
    expect(own.status).toBe(200);
    expect(own.body.success).toBe(true);
    expect(own.body.data.id).toBe(101);
    const ownSql = sqlLog.find((x) => /SELECT \* FROM grid_areas WHERE id = \$1/i.test(x.sql));
    expect(ownSql.sql).toMatch(/personnel_id = \$/);
    expect(Number(ownSql.params[0])).toBe(101);
    expect(ownSql.params[1]).toBe(EMP_A);

    sqlLog = [];
    const other = await request(app).get('/api/site-mgmt/grid-areas/201');
    expect(other.status).toBe(200);
    expect(other.body.success).toBe(false);
    expect(other.body.code).toBe(-2);
    const otherSql = sqlLog.find((x) => /SELECT \* FROM grid_areas WHERE id = \$1/i.test(x.sql));
    expect(otherSql.sql).toMatch(/personnel_id = \$/);
    expect(Number(otherSql.params[0])).toBe(201);
    expect(otherSql.params[1]).toBe(EMP_A);
  });

  test('筛选选项同样按范围收敛（不泄露其他组织网格选项）', async () => {
    const res = await request(app).get('/api/site-mgmt/grid-areas/filter-options');
    expect(res.status).toBe(200);
    const distinct = sqlLog.filter((x) => /SELECT DISTINCT (grid_level|township|status) FROM grid_areas/i.test(x.sql));
    expect(distinct).toHaveLength(3);
    for (const q of distinct) {
      expect(q.sql).toMatch(/personnel_id = \$/);
      expect(q.params).toContain(EMP_A);
    }
  });
});

// ================================================================
// B. 三违 /api/violations/:id 行级守卫
// ================================================================
describe('B. /api/violations/:id 三违本人记录守卫', () => {
  test('grid_inspector 枚举他人检查记录 id → 403，且不进入 controller', async () => {
    currentUser = USER_A;
    primePool({ inspectorId: EMP_B });
    const res = await request(app).get('/api/violations/9');
    expect(res.status).toBe(403);
    expect(res.body.code).toBe(403);
    expect(violationCtl.detail).not.toHaveBeenCalled();
  });

  test('grid_inspector 读取本人检查记录 → 放行', async () => {
    currentUser = USER_A;
    primePool({ inspectorId: EMP_A });
    const res = await request(app).get('/api/violations/9');
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(violationCtl.detail).toHaveBeenCalledTimes(1);
  });

  test('grid_inspector 未绑定员工 → 403 fail-closed', async () => {
    currentUser = USER_A;
    primePool({ userEmployees: { 501: null } , inspectorId: EMP_A });
    const res = await request(app).get('/api/violations/9');
    expect(res.status).toBe(403);
    expect(violationCtl.detail).not.toHaveBeenCalled();
  });

  test('admin 不受本人记录守卫影响（原有全量语义）', async () => {
    currentUser = ADMIN;
    primePool({ inspectorId: EMP_B });
    const res = await request(app).get('/api/violations/9');
    expect(res.status).toBe(200);
    expect(violationCtl.detail).toHaveBeenCalledTimes(1);
  });
});

// ================================================================
// C. 专项检查计划详情
// ================================================================
describe('C. 专项检查计划详情组织范围', () => {
  test('受限角色读取本组织计划：SQL 带 employee_assignment 组织子树条件', async () => {
    currentUser = PROD_A;
    primePool();
    const r = await special.getSpecialPlanDetail(9, PROD_A);
    expect(r.error).toBeUndefined();
    expect(r.plan.id).toBe(9);
    const planSql = sqlLog.find((x) => /FROM inspection_plan ip/i.test(x.sql));
    expect(planSql.sql).toContain('employee_assignment');
    expect(planSql.params[1]).toEqual(ORG_A);
  });

  test('B 组织受限角色猜 A 组织计划 id → 计划不存在，且不做全局存在性探针', async () => {
    currentUser = PROD_B;
    primePool({ planOrg: ORG_A });
    const r = await special.getSpecialPlanDetail(9, PROD_B);
    expect(r.error).toBe(-2);
    expect(r.message).toContain('检查计划不存在');
    expect(sqlLog.some((x) => /SELECT plan_type FROM inspection_plan/i.test(x.sql))).toBe(false);
  });

  test('受限角色无在职组织 → 403 fail-closed，不执行计划 SQL', async () => {
    currentUser = PROD_A;
    primePool({ userEmployees: { 601: null } });
    const r = await special.getSpecialPlanDetail(9, PROD_A);
    expect(r.error).toBe(403);
    expect(sqlLog.some((x) => /FROM inspection_plan ip/i.test(x.sql))).toBe(false);
  });

  test('公司级角色保持既有行为：SQL 无组织范围条件', async () => {
    currentUser = ADMIN;
    primePool();
    const r = await special.getSpecialPlanDetail(9, ADMIN);
    expect(r.error).toBeUndefined();
    const planSql = sqlLog.find((x) => /FROM inspection_plan ip/i.test(x.sql));
    expect(planSql.sql).not.toContain('employee_assignment');
  });
});

// ================================================================
// D. 考试结果统计 / 详情
// ================================================================
describe('D. 考试结果统计与详情范围', () => {
  test('production 统计：SQL 注入 dept_id 组织子树条件（A 范围）', async () => {
    currentUser = PROD_A;
    primePool();
    const r = await exam.getExamStats({}, PROD_A);
    expect(r.total).toBe(5);
    const statsSql = sqlLog.find((x) => /FROM assessment_records ar/i.test(x.sql) && /COUNT\(\*\)/i.test(x.sql));
    expect(statsSql.sql).toMatch(/ar\.dept_id = ANY\(\$\d+::bigint\[\]\)/);
    expect(statsSql.params).toContainEqual(ORG_A);
  });

  test('production 统计：B 范围不与 A 混用', async () => {
    currentUser = PROD_B;
    primePool();
    await exam.getExamStats({}, PROD_B);
    const statsSql = sqlLog.find((x) => /FROM assessment_records ar/i.test(x.sql) && /COUNT\(\*\)/i.test(x.sql));
    expect(statsSql.params).toContainEqual(ORG_B);
    expect(statsSql.params).not.toContainEqual(ORG_A);
  });

  test('production 详情：他人组织记录按「不存在」返回（rowInScope 生效）', async () => {
    currentUser = PROD_A;
    primePool({ examRow: { id: 9, dept_id: 20, is_deleted: false } });
    const r = await exam.getExamResult(9, PROD_A);
    expect(r.error).toBe(-2);
    expect(r.message).toContain('考试结果不存在');
  });

  test('production 详情：本组织记录可读', async () => {
    currentUser = PROD_A;
    primePool({ examRow: { id: 9, dept_id: 10, is_deleted: false } });
    const r = await exam.getExamResult(9, PROD_A);
    expect(r.error).toBeUndefined();
    expect(r.row.id).toBe(9);
  });

  test('受限角色未绑定员工 → 统计 403 fail-closed', async () => {
    currentUser = PROD_A;
    primePool({ userEmployees: { 601: null } });
    const r = await exam.getExamStats({}, PROD_A);
    expect(r.error).toBe(403);
  });

  test('非 production 角色（admin）不受影响：统计 SQL 无 dept_id 范围条件', async () => {
    currentUser = ADMIN;
    primePool();
    await exam.getExamStats({}, ADMIN);
    const statsSql = sqlLog.find((x) => /FROM assessment_records ar/i.test(x.sql) && /COUNT\(\*\)/i.test(x.sql));
    expect(statsSql.sql).not.toMatch(/dept_id = ANY\(/);
  });
});
