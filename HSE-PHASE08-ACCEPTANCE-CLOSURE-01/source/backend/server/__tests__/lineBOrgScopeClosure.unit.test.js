/**
 * B 线 · 组织数据隔离闭环单测（ACCEPTANCE-02）
 *
 * 覆盖的基线缺陷：
 *   1. 告警中心（/api/hse/alerts）直接查 hazards 且完全没有行级范围 →
 *      production 账号可绕过隐患清单的组织收敛读到其他单位隐患（同一个表两套口径）。
 *   2. 考试结果（assessment_records）与培训记录（training_records）列表/统计/详情
 *      没有任何行级范围 → 有读权限的任何角色都能跨组织读。
 *   3. 拒绝态此前只能表现为「200 + 空列表」，无法审计越权尝试。
 *
 * 本测试不连数据库：pool / isConnected 全部 mock，逐条断言真实 SQL 与参数。
 */
const express = require('express');
const request = require('supertest');

jest.mock('../config/db', () => ({
  __esModule: true,
  pool: { query: jest.fn(), connect: jest.fn() },
  isConnected: jest.fn(() => true),
  testConnection: jest.fn(),
}));

const { pool, isConnected } = require('../config/db');
const schemaCapabilities = require('../utils/schemaCapabilities');
const scopeModule = require('../services/hazardScope');
const examService = require('../services/examService');
const trainingRecordService = require('../services/trainingRecordService');

const ORG_A = [10, 11, 12];
const PRODUCTION_USER = { id: 501, username: 'qa_prod_a', role: 'production' };
const ADMIN_USER = { id: 1, username: 'admin', role: 'admin' };

const HAZARD_COLUMNS = [
  'id', 'description', 'level', 'status', 'location', 'created_at', 'updated_at',
  'is_deleted', 'responsible_dept_id',
];

/**
 * 统一的 pool.query 桩：按 SQL 语义分派，避免依赖调用顺序。
 * @param {object} opt
 * @param {number[]} opt.orgUnitIds 身份链解析出的组织子树
 * @param {boolean} opt.bound 是否绑定员工/组织
 * @param {object[]} opt.listRows 业务查询返回行
 */
function primePool(opt = {}) {
  const { orgUnitIds = ORG_A, bound = true, listRows = [], total = 0, columns } = opt;
  const cols = new Set(columns || HAZARD_COLUMNS);
  pool.query.mockImplementation((sql, params) => {
    const s = String(sql);
    if (/information_schema\.columns/i.test(s)) {
      return Promise.resolve({ rows: [...cols].map((c) => ({ column_name: c })), rowCount: cols.size });
    }
    if (/FROM public\.users WHERE id/i.test(s)) {
      return Promise.resolve({ rows: bound ? [{ employee_id: 9001, is_active: true }] : [], rowCount: bound ? 1 : 0 });
    }
    if (/FROM employee_assignment/i.test(s)) {
      return Promise.resolve({ rows: bound ? [{ org_unit_id: orgUnitIds[0] }] : [], rowCount: bound ? 1 : 0 });
    }
    if (/WITH RECURSIVE sub/i.test(s)) {
      return Promise.resolve({ rows: orgUnitIds.map((id) => ({ id })), rowCount: orgUnitIds.length });
    }
    if (/COUNT\(\*\)/i.test(s)) {
      return Promise.resolve({ rows: [{ total, passed: 1, failed: 0, avg_score: 80 }], rowCount: 1 });
    }
    if (/^\s*UPDATE/i.test(s)) {
      return Promise.resolve({ rows: listRows, rowCount: listRows.length });
    }
    return Promise.resolve({ rows: listRows, rowCount: listRows.length });
  });
}

function callsMatching(re) {
  return pool.query.mock.calls.filter((c) => re.test(String(c[0])));
}

beforeEach(() => {
  pool.query.mockReset();
  isConnected.mockReturnValue(true);
  schemaCapabilities.__resetForTest();
});

describe('A. 身份链解析（resolveDataScope 复用隐患域唯一口径）', () => {
  test('非受限角色（admin）不追加任何范围条件且不查身份链', async () => {
    primePool();
    const scope = await scopeModule.resolveDataScope(ADMIN_USER);
    expect(scope.restricted).toBe(false);
    expect(scope.orgUnitIds).toBeNull();
    expect(pool.query).not.toHaveBeenCalled();
  });

  test('production 绑定在职组织 → 解析出本级与子树', async () => {
    primePool({ orgUnitIds: ORG_A });
    const scope = await scopeModule.resolveDataScope(PRODUCTION_USER);
    expect(scope.restricted).toBe(true);
    expect(scope.allowed).toBe(true);
    expect(scope.orgUnitIds).toEqual(ORG_A);
    expect(scope.employeeId).toBe(9001);
  });

  test('production 未绑定员工 → fail-closed（allowed=false, reason=UNBOUND）', async () => {
    primePool({ bound: false });
    const scope = await scopeModule.resolveDataScope({ id: 777, role: 'production' });
    expect(scope.restricted).toBe(true);
    expect(scope.allowed).toBe(false);
    expect(scope.reason).toBe(scopeModule.MESSAGES.UNBOUND);
  });

  test('身份链查询异常 → fail-closed（reason=RESOLVE_FAILED）', async () => {
    pool.query.mockRejectedValue(new Error('db down'));
    const scope = await scopeModule.resolveDataScope(PRODUCTION_USER);
    expect(scope.allowed).toBe(false);
    expect(scope.reason).toBe(scopeModule.MESSAGES.RESOLVE_FAILED);
  });

  test('拒绝态生成的 SQL 条件为 1 = 0（不是「无条件下」）', () => {
    const denied = scopeModule.scopeClauseFor(
      { restricted: true, allowed: false, orgUnitIds: null },
      'dept_id',
      1,
    );
    expect(denied.sql).toBe('1 = 0');
  });

  test('归属列为空的记录对受限角色不可见', () => {
    const scope = { restricted: true, allowed: true, orgUnitIds: ORG_A };
    expect(scopeModule.canAccessHazard(scope, { responsible_dept_id: null })).toBe(false);
    expect(scopeModule.canAccessHazard(scope, { responsible_dept_id: 10 })).toBe(true);
    expect(scopeModule.canAccessHazard(scope, { responsible_dept_id: 99 })).toBe(false);
  });
});

describe('B. 告警中心组织隔离（原先完全无范围）', () => {
  let app;
  let currentUser = ADMIN_USER;

  beforeAll(() => {
    const alertsRouter = require('../routes/alerts');
    app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      req.user = currentUser;
      next();
    });
    app.use('/alerts', alertsRouter);
  });

  beforeEach(() => {
    currentUser = ADMIN_USER;
  });

  test('production 用户请求告警列表：SQL 必须带 responsible_dept_id 范围并传组织参数', async () => {
    currentUser = PRODUCTION_USER;
    primePool({ orgUnitIds: ORG_A, listRows: [{ id: 1, description: 'x', level: '一般', status: 'discovered' }], total: 1 });
    const res = await request(app).get('/alerts?page=1&pageSize=10');
    expect(res.status).toBe(200);
    const hazSql = callsMatching(/FROM hazards/i);
    expect(hazSql.length).toBeGreaterThan(0);
    for (const [, params] of hazSql) {
      expect(String(hazSql[0][0])).toMatch(/responsible_dept_id = ANY\(\$\d+::bigint\[\]\)/);
      expect(params).toContainEqual(ORG_A);
    }
  });

  test('production 未绑定组织：告警列表 403，不返回 200 空列表', async () => {
    currentUser = { id: 778, username: 'qa_prod_unbound', role: 'production' };
    primePool({ bound: false });
    const res = await request(app).get('/alerts');
    expect(res.status).toBe(403);
    expect(res.body.success).toBe(false);
    expect(String(res.body.message)).toContain('未绑定员工身份');
  });

  test('参数篡改（department_id/org_unit_id）不能扩大范围', async () => {
    currentUser = PRODUCTION_USER;
    primePool({ orgUnitIds: ORG_A, listRows: [], total: 0 });
    await request(app).get('/alerts?department_id=999&org_unit_id=999&responsible_dept_id=999');
    const hazSql = callsMatching(/FROM hazards/i);
    expect(hazSql.length).toBeGreaterThan(0);
    const [sql, params] = hazSql[0];
    expect(String(sql)).not.toMatch(/department_id\s*=\s*\$/);
    expect(String(sql)).not.toMatch(/org_unit_id\s*=\s*\$/);
    expect(params).not.toContain(999);
    expect(params).toContainEqual(ORG_A);
  });

  test('告警详情：范围外记录按不存在处理（404），不泄露存在性', async () => {
    currentUser = PRODUCTION_USER;
    primePool({ orgUnitIds: ORG_A, listRows: [{ id: 42, responsible_dept_id: 999, level: '一般', status: 'discovered' }] });
    const res = await request(app).get('/alerts/42');
    expect(res.status).toBe(404);
  });

  test('告警统计与导出同样带范围条件（统计口径不得分叉）', async () => {
    currentUser = PRODUCTION_USER;
    primePool({ orgUnitIds: ORG_A, listRows: [] });
    await request(app).get('/alerts/stats');
    await request(app).get('/alerts/statistics');
    await request(app).get('/alerts/trend');
    await request(app).get('/alerts/export');
    const hazSql = callsMatching(/FROM hazards/i);
    expect(hazSql.length).toBeGreaterThanOrEqual(4);
    for (const [sql] of hazSql) {
      expect(String(sql)).toMatch(/responsible_dept_id = ANY\(\$\d+::bigint\[\]\)/);
    }
  });

  test('admin 不受范围限制（保持既有行为）', async () => {
    currentUser = ADMIN_USER;
    primePool({ listRows: [], total: 0 });
    const res = await request(app).get('/alerts');
    expect(res.status).toBe(200);
    const hazSql = callsMatching(/FROM hazards/i);
    expect(String(hazSql[0][0])).not.toMatch(/responsible_dept_id = ANY/);
  });
});

describe('C. 考试结果组织隔离', () => {
  test('列表：SQL 带 ar.dept_id 范围，count 与 list 同口径', async () => {
    primePool({ orgUnitIds: ORG_A, listRows: [], total: 0 });
    await examService.listExamResults({ page: 1, pageSize: 20 }, PRODUCTION_USER);
    const sqls = callsMatching(/assessment_records/i);
    expect(sqls.length).toBeGreaterThanOrEqual(2);
    for (const [sql] of sqls) {
      expect(String(sql)).toMatch(/ar\.dept_id = ANY\(\$\d+::bigint\[\]\)/);
    }
  });

  test('统计：同样带范围条件（不能用合格率反推他单位）', async () => {
    primePool({ orgUnitIds: ORG_A });
    await examService.getExamStats({}, PRODUCTION_USER);
    const [sql, params] = callsMatching(/FROM assessment_records/i)[0];
    expect(String(sql)).toMatch(/dept_id = ANY\(\$\d+::bigint\[\]\)/);
    expect(params).toContainEqual(ORG_A);
  });

  test('详情：范围外记录返回「不存在」（-2）', async () => {
    primePool({ orgUnitIds: ORG_A, listRows: [{ id: 5, dept_id: 999 }] });
    const r = await examService.getExamResult(5, PRODUCTION_USER);
    expect(r.error).toBe(-2);
  });

  test('详情：范围内记录正常返回', async () => {
    primePool({ orgUnitIds: ORG_A, listRows: [{ id: 5, dept_id: 11 }] });
    const r = await examService.getExamResult(5, PRODUCTION_USER);
    expect(r.error).toBeUndefined();
    expect(r.row.id).toBe(5);
  });

  test('新增：受限角色写入范围外组织被 403 拒绝', async () => {
    primePool({ orgUnitIds: ORG_A });
    const r = await examService.createExamResult(
      { assessment_title: '越权成绩', dept_id: 999, score: 90 },
      501,
      PRODUCTION_USER,
    );
    expect(r.error).toBe(403);
    expect(String(r.message)).toContain('其他单位');
  });

  test('更新：范围外记录不可改（-2），且不得改挂到范围外组织', async () => {
    primePool({ orgUnitIds: ORG_A, listRows: [{ id: 6, dept_id: 999 }] });
    const outside = await examService.updateExamResult(6, { score: 100 }, 501, PRODUCTION_USER);
    expect(outside.error).toBe(-2);

    pool.query.mockReset();
    primePool({ orgUnitIds: ORG_A, listRows: [{ id: 7, dept_id: 10 }] });
    const moveOut = await examService.updateExamResult(7, { dept_id: 999 }, 501, PRODUCTION_USER);
    expect(moveOut.error).toBe(403);
  });

  test('删除：范围外记录不可删（-2）', async () => {
    primePool({ orgUnitIds: ORG_A, listRows: [{ id: 8, dept_id: 999 }] });
    const r = await examService.deleteExamResult(8, PRODUCTION_USER);
    expect(r.error).toBe(-2);
  });

  test('未绑定组织的 production：列表直接 403 描述符', async () => {
    primePool({ bound: false });
    const r = await examService.listExamResults({}, { id: 779, role: 'production' });
    expect(r.error).toBe(403);
  });

  test('admin 查询不带范围条件（既有行为不变）', async () => {
    primePool({ listRows: [], total: 0 });
    await examService.listExamResults({}, ADMIN_USER);
    for (const [sql] of callsMatching(/assessment_records/i)) {
      expect(String(sql)).not.toMatch(/dept_id = ANY/);
    }
  });
});

describe('D. 培训记录组织隔离', () => {
  test('列表：SQL 带 tr.dept_id 范围条件', async () => {
    primePool({ orgUnitIds: ORG_A, listRows: [], total: 0 });
    const r = await trainingRecordService.listRecords({ page: 1, pageSize: 20 }, PRODUCTION_USER);
    expect(r.__t).toBe('list');
    const sqls = callsMatching(/training_records/i);
    expect(sqls.length).toBeGreaterThanOrEqual(2);
    for (const [sql] of sqls) {
      expect(String(sql)).toMatch(/tr\.dept_id = ANY\(\$\d+::bigint\[\]\)/);
    }
  });

  test('未绑定组织：返回 403 描述符（不是空列表）', async () => {
    primePool({ bound: false });
    const r = await trainingRecordService.listRecords({}, { id: 780, role: 'production' });
    expect(r.__t).toBe('list');
    expect(r.error.code).toBe(403);
  });

  test('数据库降级 + 受限角色：范围无法确认 → 403 fail-closed（不返回内存演示数据）', async () => {
    isConnected.mockReturnValue(false);
    // pool 不可用 → 身份链解析失败 → fail-closed，绝不能退化成「返回内存数据」。
    const r = await trainingRecordService.listRecords({}, PRODUCTION_USER);
    expect(r.__t).toBe('list');
    expect(r.error.code).toBe(403);
    expect(r.list).toBeUndefined();
  });

  test('数据库降级 + admin：仍走内存模式（既有行为不变）', async () => {
    isConnected.mockReturnValue(false);
    const r = await trainingRecordService.listRecords({}, ADMIN_USER);
    expect(r.__t).toBe('list');
    expect(Array.isArray(r.list)).toBe(true);
  });

  test('admin 列表不带范围条件', async () => {
    primePool({ listRows: [], total: 0 });
    await trainingRecordService.listRecords({}, ADMIN_USER);
    for (const [sql] of callsMatching(/training_records/i)) {
      expect(String(sql)).not.toMatch(/dept_id = ANY/);
    }
  });
});
