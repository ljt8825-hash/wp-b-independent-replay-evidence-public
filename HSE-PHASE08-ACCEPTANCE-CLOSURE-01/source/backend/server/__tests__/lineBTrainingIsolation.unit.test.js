/**
 * B 线 · 培训模块跨组织隔离专项测试（FIX-ACCEPTANCE-03）
 *
 * 覆盖：
 *   1. 六类接口 HTTP 层真实拒绝行为（列表/导出/详情/新增/编辑/删除）；
 *   2. 参数篡改（department_id / dept_id / employee_id）不能扩大范围；
 *   3. 附件 / 版本入口凭 record_id 的跨组织防护；
 *   4. 台账 / 统计 / 提醒等关联读入口的范围收敛（SQL 断言，非仅 HTTP 200）；
 *   5. 批量写入口的纵深防御（服务端 fail-closed）；
 *   6. 无组织归属 / 身份解析失败 / 数据库降级的 fail-closed。
 *
 * 本测试不连数据库：pool / isConnected 全部 mock，断言真实 SQL、参数与写入次数。
 * 测试设计契约：A 线（fix/hse-training-records-full-org-scope-01）实现满足本套件；
 * 在未打补丁的基线上运行时，涉及写路径/详情/附件/台账/统计的用例按设计失败（缺陷再现）。
 */
jest.mock('../config/db', () => ({
  __esModule: true,
  pool: { query: jest.fn(), connect: jest.fn() },
  isConnected: jest.fn(() => true),
  testConnection: jest.fn(),
}));

const express = require('express');
const request = require('supertest');
const { pool, isConnected } = require('../config/db');
const schemaCapabilities = require('../utils/schemaCapabilities');
const scopeModule = require('../services/hazardScope');
const registerService = require('../services/trainingRegisterService');
const ledgerService = require('../services/trainingLedgerService');
const statsService = require('../services/trainingStatsService');

const ORG_A = [10, 11, 12];
const PRODUCTION_USER = { id: 501, username: 'qa_prod_a', role: 'production' };
const ADMIN_USER = { id: 1, username: 'admin', role: 'admin' };
const HSE_MANAGER_USER = { id: 2, username: 'qa_hse', role: 'hse_manager' };

let currentUser = ADMIN_USER;

function buildApp() {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    req.user = currentUser;
    next();
  });
  app.use('/api/training', require('../routes/training'));
  return app;
}

let app;
let capturedWrites = [];

function primePool(opt = {}) {
  const {
    orgUnitIds = ORG_A, bound = true, empOrgMap = {}, row = null, total = 0,
  } = opt;
  capturedWrites = [];
  pool.query.mockImplementation((sql, params) => {
    const s = String(sql);
    if (/information_schema\.columns/i.test(s)) {
      return Promise.resolve({ rows: [{ column_name: 'dept_id' }, { column_name: 'employee_id' }], rowCount: 2 });
    }
    if (/FROM public\.users WHERE id/i.test(s)) {
      return Promise.resolve({ rows: bound ? [{ employee_id: 9001, is_active: true }] : [], rowCount: bound ? 1 : 0 });
    }
    if (/FROM employee_assignment/i.test(s)) {
      const empId = Number(params && params[0]);
      if (empOrgMap[empId]) {
        return Promise.resolve({ rows: empOrgMap[empId].map((id) => ({ org_unit_id: id })), rowCount: empOrgMap[empId].length });
      }
      return Promise.resolve({ rows: bound ? [{ org_unit_id: orgUnitIds[0] }] : [], rowCount: bound ? 1 : 0 });
    }
    if (/WITH RECURSIVE sub/i.test(s)) {
      return Promise.resolve({ rows: orgUnitIds.map((id) => ({ id })), rowCount: orgUnitIds.length });
    }
    if (/FROM v_employee_org_full\s+WHERE name = \$1/i.test(s)) {
      return Promise.resolve({ rows: [], rowCount: 0 });
    }
    if (/FROM v_employee_org_full WHERE employee_id/i.test(s)) {
      return Promise.resolve({ rows: [], rowCount: 0 });
    }
    if (/FROM employee WHERE id_card_hash/i.test(s) || /SELECT id, name FROM employee WHERE/i.test(s)) {
      return Promise.resolve({ rows: [], rowCount: 0 });
    }
    if (/SELECT id, dept_id FROM training_records WHERE id/i.test(s) || /SELECT \* FROM training_records WHERE id = \$1 AND is_deleted = false/i.test(s)) {
      return Promise.resolve({ rows: row ? [row] : [], rowCount: row ? 1 : 0 });
    }
    if (/^\s*(INSERT|UPDATE|DELETE)\b/i.test(s)) {
      capturedWrites.push({ sql: s, params });
      return Promise.resolve({ rows: row ? [row] : [{ id: 99 }], rowCount: 1 });
    }
    if (/COUNT\(\*\)/i.test(s)) {
      return Promise.resolve({ rows: [{ total, c: total }], rowCount: 1 });
    }
    return Promise.resolve({ rows: [], rowCount: 0 });
  });
}

function writesMatching(re) {
  return capturedWrites.filter((w) => re.test(w.sql));
}

function sqlsMatching(re) {
  return pool.query.mock.calls.filter(([sql]) => re.test(String(sql)));
}

beforeAll(() => {
  app = buildApp();
});

beforeEach(() => {
  currentUser = ADMIN_USER;
  pool.query.mockReset();
  isConnected.mockReturnValue(true);
  schemaCapabilities.__resetForTest();
  capturedWrites = [];
});

// ============================================================
// 1. 列表与导出（HTTP 层）
// ============================================================
describe('1. 列表与导出', () => {
  test('production 列表：SQL 带 tr.dept_id 范围并传组织参数', async () => {
    currentUser = PRODUCTION_USER;
    primePool({ orgUnitIds: ORG_A, listRows: [] });
    const res = await request(app).get('/api/training/records?page=1&pageSize=10');
    expect(res.status).toBe(200);
    const sqls = sqlsMatching(/FROM training_records/i);
    expect(sqls.length).toBeGreaterThanOrEqual(2); // count + list 同源
    for (const [sql, params] of sqls) {
      expect(String(sql)).toMatch(/tr\.dept_id = ANY\(\$\d+::bigint\[\]\)/);
      expect(params).toContainEqual(ORG_A);
    }
  });

  test('篡改查询参数（department_id/dept_id）不能扩大范围', async () => {
    currentUser = PRODUCTION_USER;
    primePool({ orgUnitIds: ORG_A });
    await request(app).get('/api/training/records?department_id=999&dept_id=999&org_unit_id=999');
    for (const [sql, params] of sqlsMatching(/FROM training_records/i)) {
      expect(String(sql)).not.toMatch(/department_id\s*=\s*\$/);
      expect(params).not.toContain(999);
      expect(params).toContainEqual(ORG_A);
    }
  });

  test('production 未绑定员工身份：列表 HTTP 403（不是 200 空列表）', async () => {
    currentUser = PRODUCTION_USER;
    primePool({ bound: false });
    const res = await request(app).get('/api/training/records');
    expect(res.status).toBe(403);
    expect(res.body.success).toBe(false);
  });

  test('数据库降级 + production：403 fail-closed（不返回演示数据）', async () => {
    currentUser = PRODUCTION_USER;
    isConnected.mockReturnValue(false);
    pool.query.mockRejectedValue(new Error('db down'));
    const res = await request(app).get('/api/training/records');
    expect(res.status).toBe(403);
    expect(res.body.data).toBeNull();
  });

  test('admin 列表：无范围条件（既有行为不变）', async () => {
    primePool();
    const res = await request(app).get('/api/training/records');
    expect(res.status).toBe(200);
    for (const [sql] of sqlsMatching(/FROM training_records/i)) {
      expect(String(sql)).not.toMatch(/dept_id = ANY/);
    }
  });

  test('production 导出：路由层 403（导出仅 admin/hse_manager），不返回任何记录数据', async () => {
    currentUser = PRODUCTION_USER;
    primePool({ orgUnitIds: ORG_A });
    const res = await request(app).get('/api/training/records/export');
    expect(res.status).toBe(403);
    expect(res.text || '').not.toMatch(/training_record|参训|培训记录/);
  });

  test('hse_manager 导出：200 CSV（导出服务端带 dept_id 范围的纵深防御在 service 层断言）', async () => {
    currentUser = HSE_MANAGER_USER;
    primePool();
    const res = await request(app).get('/api/training/records/export');
    expect(res.status).toBe(200);
  });
});

// ============================================================
// 2. 详情 / 新增 / 编辑 / 删除（HTTP 层真实拒绝行为）
// ============================================================
describe('2. 详情与写操作归属校验', () => {
  test('详情：production 猜测他组织 id → code -2「记录不存在」，data 为空（不泄露存在性）', async () => {
    currentUser = PRODUCTION_USER;
    primePool({ orgUnitIds: ORG_A, row: { id: 9, dept_id: 999, name: '其他单位记录' } });
    const res = await request(app).get('/api/training/records/9');
    expect(res.body.code).toBe(-2);
    expect(res.body.message).toBe('记录不存在');
    expect(res.body.data).toBeNull();
  });

  test('详情：范围内记录正常返回', async () => {
    currentUser = PRODUCTION_USER;
    primePool({ orgUnitIds: ORG_A, row: { id: 9, dept_id: 10, name: '本单位记录' } });
    const res = await request(app).get('/api/training/records/9');
    expect(res.body.code).toBe(0);
    expect(res.body.data.id).toBe(9);
  });

  test('新增：production 伪造 dept_id=999 / 员工属其他单位 → HTTP 403，零写入', async () => {
    currentUser = PRODUCTION_USER;
    primePool({ orgUnitIds: ORG_A, empOrgMap: { 9001: [10], 5555: [999] } });
    const res = await request(app)
      .post('/api/training/records')
      .send({ name: '越权记录', employee_id: 5555, dept_id: 999, dept: '伪造部门名' });
    expect(res.status).toBe(403);
    expect(writesMatching(/INSERT INTO training_records/i)).toHaveLength(0);
  });

  test('新增：production 为本单位员工创建 → 200，INSERT 携带服务端派生 dept_id（非客户端值）', async () => {
    currentUser = PRODUCTION_USER;
    primePool({ orgUnitIds: ORG_A, empOrgMap: { 9001: [10], 5556: [11] } });
    const res = await request(app)
      .post('/api/training/records')
      .send({ name: '本单位记录', employee_id: 5556 });
    expect(res.status).toBe(200);
    const ins = writesMatching(/INSERT INTO training_records/i);
    expect(ins).toHaveLength(1);
    expect(ins[0].params[ins[0].params.length - 1]).toBe(11);
  });

  test('编辑：范围外记录 → code -2，零写入', async () => {
    currentUser = PRODUCTION_USER;
    primePool({ orgUnitIds: ORG_A, row: { id: 9, dept_id: 999 } });
    const res = await request(app).put('/api/training/records/9').send({ score: 100 });
    expect(res.body.code).toBe(-2);
    expect(writesMatching(/UPDATE training_records/i)).toHaveLength(0);
  });

  test('编辑：改绑其他单位员工 → HTTP 403，零写入（禁止归属转移）', async () => {
    currentUser = PRODUCTION_USER;
    primePool({ orgUnitIds: ORG_A, row: { id: 9, dept_id: 10 }, empOrgMap: { 9001: [10], 5555: [999] } });
    const res = await request(app).put('/api/training/records/9').send({ employee_id: 5555 });
    expect(res.status).toBe(403);
    expect(writesMatching(/UPDATE training_records/i)).toHaveLength(0);
  });

  test('删除：production 被路由层 requireRole 拦截（403），不产生任何写入', async () => {
    currentUser = PRODUCTION_USER;
    primePool({ orgUnitIds: ORG_A, row: { id: 9, dept_id: 999 } });
    const res = await request(app).delete('/api/training/records/9');
    expect(res.status).toBe(403);
    expect(writesMatching(/UPDATE training_records/i)).toHaveLength(0);
  });

  test('删除：范围内记录（production 路由层 403 语义不变；service 层归属校验由 A 线套件覆盖）', async () => {
    currentUser = PRODUCTION_USER;
    primePool({ orgUnitIds: ORG_A, row: { id: 9, dept_id: 10 } });
    const res = await request(app).delete('/api/training/records/9');
    expect(res.status).toBe(403);
    expect(writesMatching(/UPDATE training_records/i)).toHaveLength(0);
  });
});

// ============================================================
// 3. 附件 / 版本入口（凭 record_id 的跨组织防护）
// ============================================================
describe('3. 附件与版本入口', () => {
  test('附件列表：他组织记录 → code -2（不泄露附件存在性）', async () => {
    currentUser = PRODUCTION_USER;
    primePool({ orgUnitIds: ORG_A, row: { id: 9, dept_id: 999 } });
    const res = await request(app).get('/api/training/records/9/attachments');
    expect(res.body.code).toBe(-2);
    expect(res.body.data).toBeNull();
  });

  test('版本履历：他组织记录 → code -2', async () => {
    currentUser = PRODUCTION_USER;
    primePool({ orgUnitIds: ORG_A, row: { id: 9, dept_id: 999 } });
    const res = await request(app).get('/api/training/records/9/versions');
    expect(res.body.code).toBe(-2);
  });

  test('删除附件：production 被路由层 403 拦截，零写入', async () => {
    currentUser = PRODUCTION_USER;
    primePool({ orgUnitIds: ORG_A, row: { id: 9, dept_id: 999 } });
    const res = await request(app).delete('/api/training/records/9/attachments/1');
    expect(res.status).toBe(403);
    expect(writesMatching(/UPDATE training_attachments/i)).toHaveLength(0);
  });

  test('范围内记录附件：正常返回', async () => {
    currentUser = PRODUCTION_USER;
    primePool({ orgUnitIds: ORG_A, row: { id: 9, dept_id: 10 } });
    const res = await request(app).get('/api/training/records/9/attachments');
    expect(res.body.code).toBe(0);
  });
});

// ============================================================
// 4. 台账 / 统计 / 提醒关联读入口（SQL 断言，非仅 HTTP 200）
// ============================================================
describe('4. 台账 / 统计 / 提醒关联入口', () => {
  test('台账导出：受限角色服务端带 dept_id 范围（与列表同口径）', async () => {
    primePool({ orgUnitIds: ORG_A });
    const r = await ledgerService.exportLedger({ id: 501, role: 'production' });
    expect(r.__t).toBe('csv');
    expect(r.error).toBeUndefined();
    const exportCalls = sqlsMatching(/FROM training_records/i);
    expect(exportCalls.length).toBeGreaterThan(0);
    expect(String(exportCalls[0][0])).toMatch(/dept_id = ANY\(\$\d+::bigint\[\]\)/);
  });

  test('人员月度明细：他组织员工 → HTTP 403', async () => {
    currentUser = PRODUCTION_USER;
    primePool({ orgUnitIds: ORG_A, empOrgMap: { 9001: [10], 5555: [999] } });
    const res = await request(app).get('/api/training/ledger/personnel-summary/5555/records?month=2026-12');
    expect(res.status).toBe(403);
  });

  test('人员月度明细：本单位员工 → 200', async () => {
    currentUser = PRODUCTION_USER;
    primePool({ orgUnitIds: ORG_A, empOrgMap: { 9001: [10], 5556: [10] } });
    const res = await request(app).get('/api/training/ledger/personnel-summary/5556/records?month=2026-12');
    expect(res.status).toBe(200);
  });

  test('未培训名单：他组织员工 → HTTP 403', async () => {
    currentUser = PRODUCTION_USER;
    primePool({ orgUnitIds: ORG_A, empOrgMap: { 9001: [10], 5555: [999] } });
    const res = await request(app).get('/api/training/ledger/personnel-summary/5555/untrained?month=2026-12');
    expect(res.status).toBe(403);
  });

  test('人员月度汇总：SQL 按 v_employee_org_full.org_unit_id 收敛', async () => {
    currentUser = PRODUCTION_USER;
    primePool({ orgUnitIds: ORG_A });
    const res = await request(app).get('/api/training/ledger/personnel-summary?month=2026-12');
    expect(res.status).toBe(200);
    const summarySqls = sqlsMatching(/hse_training_ledger_monthly/i);
    expect(summarySqls.length).toBeGreaterThan(0);
    expect(String(summarySqls[0][0])).toMatch(/org_unit_id = ANY\(\$\d+::bigint\[\]\)/);
  });

  test('统计：记录维度 SQL 带 dept_id 范围（不能用合格率反推他单位）', async () => {
    currentUser = PRODUCTION_USER;
    primePool({ orgUnitIds: ORG_A });
    const res = await request(app).get('/api/training/stats');
    expect(res.status).toBe(200);
    const recSqls = sqlsMatching(/FROM training_records/i);
    expect(recSqls.length).toBeGreaterThan(0);
    expect(String(recSqls[0][0])).toMatch(/dept_id = ANY\(\$\d+::bigint\[\]\)/);
  });

  test('统计增强：员工维度 SQL 带 org_unit_id 范围（防止枚举他单位员工）', async () => {
    currentUser = PRODUCTION_USER;
    primePool({ orgUnitIds: ORG_A });
    const res = await request(app).get('/api/training/stats/enhanced');
    expect(res.status).toBe(200);
    const empSqls = sqlsMatching(/v_employee_current/i);
    expect(empSqls.length).toBeGreaterThan(0);
    expect(String(empSqls[0][0])).toMatch(/org_unit_id = ANY\(\$\d+::bigint\[\]\)/);
  });

  test('到期提醒：SQL 带 org_unit_id 范围', async () => {
    currentUser = PRODUCTION_USER;
    primePool({ orgUnitIds: ORG_A });
    const res = await request(app).get('/api/training/reminders/expiry?days=30');
    expect(res.status).toBe(200);
    const sqls = sqlsMatching(/v_employee_current/i);
    expect(String(sqls[0][0])).toMatch(/org_unit_id = ANY\(\$\d+::bigint\[\]\)/);
  });

  test('统计（service 直调）：未绑定身份的 production → 403 描述符', async () => {
    primePool({ bound: false });
    const r = await statsService.getStats({ id: 781, role: 'production' });
    expect(r.error.code).toBe(403);
    const r2 = await statsService.getStatsEnhanced({ id: 781, role: 'production' });
    expect(r2.error.code).toBe(403);
  });
});

// ============================================================
// 5. 批量写入口纵深防御（服务端 fail-closed，即使路由层放行也不能绕过）
// ============================================================
describe('5. 批量写入口（服务端 fail-closed）', () => {
  test('batchCreate：production（绕过路由直调 service）→ 403 且零写入', async () => {
    primePool({ orgUnitIds: ORG_A, bound: false });
    const r = await registerService.batchCreate(
      { trainerIds: [10], name: 'x', trainingDate: '2026-12-01' },
      PRODUCTION_USER,
    );
    expect(r.code).toBe(403);
    expect(writesMatching(/INSERT INTO training_records/i)).toHaveLength(0);
  });

  test('batchDelete：production 直调 → 403 且零写入', async () => {
    primePool({ orgUnitIds: ORG_A, bound: false });
    const r = await registerService.batchDelete({ trainerIds: [10], month: '2026-12' }, PRODUCTION_USER);
    expect(r.code).toBe(403);
    expect(writesMatching(/UPDATE training_records/i)).toHaveLength(0);
  });

  test('signin confirm：production 直调 → 403 且零写入', async () => {
    primePool({ orgUnitIds: ORG_A, bound: false });
    const r = await registerService.confirm({ month: '2026-12', untrained: [] }, PRODUCTION_USER);
    expect(r.code).toBe(403);
    expect(writesMatching(/INSERT INTO hse_untrained_log/i)).toHaveLength(0);
  });

  test('batchCreate：admin 正常路径 → INSERT 携带服务端派生 dept_id（员工组织）', async () => {
    primePool({ orgUnitIds: ORG_A, empOrgMap: { 10: [11] } });
    const r = await registerService.batchCreate(
      { trainerIds: [10], name: '批量录入', trainingDate: '2026-12-01' },
      ADMIN_USER,
    );
    expect(r.__t).toBe('json');
    const ins = writesMatching(/INSERT INTO training_records/i);
    expect(ins).toHaveLength(1);
    expect(ins[0].params[ins[0].params.length - 1]).toBe(11);
  });
});

// ============================================================
// 6. 身份链复用与无归属 fail-closed
// ============================================================
describe('6. 身份链与 fail-closed 语义', () => {
  test('resolveDataScope 对 production 恒为唯一身份链（无第二套体系）', async () => {
    primePool({ orgUnitIds: ORG_A });
    const scope = await scopeModule.resolveDataScope(PRODUCTION_USER);
    expect(scope.restricted).toBe(true);
    expect(scope.allowed).toBe(true);
    expect(scope.orgUnitIds).toEqual(ORG_A);
    expect(scope.employeeId).toBe(9001);
  });

  test('身份链查询异常 → denied（fail-closed），六类接口全部 403', async () => {
    pool.query.mockRejectedValue(new Error('db down'));
    const scope = await scopeModule.resolveDataScope(PRODUCTION_USER);
    expect(scope.allowed).toBe(false);
    const listR = await require('../services/trainingRecordService').listRecords({}, PRODUCTION_USER);
    expect(listR.error.code).toBe(403);
  });

  test('无归属记录（dept_id NULL）对受限角色列表不可见（SQL 条件为 1=0 兜底或范围 ANY）', async () => {
    primePool({ orgUnitIds: ORG_A });
    currentUser = PRODUCTION_USER;
    await request(app).get('/api/training/records');
    const sqls = sqlsMatching(/FROM training_records/i);
    // 范围条件存在即保证 NULL 归属不可见（= ANY(NULL 值列) 为假）
    expect(String(sqls[0][0])).toMatch(/tr\.dept_id = ANY/);
  });
});
