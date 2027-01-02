/**
 * FIX-ACCEPTANCE-05 / A 线 · 定向业务修复自验证据
 *
 * 直接调用 trainingLedgerService.getPersonnelRecords / getUntrained，
 * mock 数据访问层（trainingShared.pool）与组织身份链（hazardScope），
 * 断言修复后的**真实生成 SQL**：
 *   1. getPersonnelRecords 的 COUNT 与 LIST 都带 tr.dept_id = ANY($n::bigint[])，
 *      且两者使用完全相同的 orgUnitIds 参数（统计与列表同源、分页/换月无法绕过）；
 *   2. 目标员工归属校验仍在（范围外 403，不查业务表）；
 *   3. 受限角色 fail-closed（无组织 → 403；dept_id 空行被 rowInScope 过滤）；
 *   4. getUntrained 对名单内被培训人员用 EXISTS + employee_assignment.org_unit_id 过滤；
 *   5. 非受限角色保持既有 SQL（无附加范围条件）。
 *
 * 与 B 线（真实 Express 路由链）是两类独立证据：本文件聚焦 service 生成的 SQL 契约。
 */
jest.mock('../services/hazardScope', () => {
  const actual = jest.requireActual('../services/hazardScope');
  return {
    ...actual,
    resolveDataScope: jest.fn(),
    resolveEmployeeOrgUnitIds: jest.fn(),
  };
});

jest.mock('../services/trainingShared', () => {
  const computeMonthRange = (month) => {
    const m = month && /^\d{4}-\d{2}$/.test(String(month)) ? String(month) : '2026-12';
    const y = +m.slice(0, 4), mo = +m.slice(5, 7);
    const pad = (n) => String(n).padStart(2, '0');
    const monthLabel = `${y}-${pad(mo)}`;
    let endY = y, endM = mo + 1;
    if (endM > 12) { endM = 1; endY++; }
    return { monthLabel, startDate: `${monthLabel}-01`, endDate: `${endY}-${pad(endM)}-01` };
  };
  return {
    __esModule: true,
    pool: { query: jest.fn(), connect: jest.fn() },
    isConnected: jest.fn(() => true),
    ensureTables: jest.fn(async () => {}),
    computeMonthRange,
    calcExpiryStatus: jest.fn(() => 'valid'),
    camelKeys: jest.fn((x) => x),
    formatRecordRow: jest.fn((r) => r),
    buildTrainingCsvExport: jest.fn(() => ({ csv: '', contentType: 'text/csv' })),
    initMemoryData: jest.fn(),
    memoryRecords: [],
  };
});

const { pool } = require('../services/trainingShared');
const scope = require('../services/hazardScope');
const ledger = require('../services/trainingLedgerService');

const ORG_A = [4];
const ADMIN = { id: 1, username: 'admin', role: 'admin' };
const PROD_A = { id: 501, username: 'prod_a', role: 'production' };

let mockScope;
let empOrgResult;

beforeEach(() => {
  jest.clearAllMocks();
  mockScope = { restricted: false, allowed: true, orgUnitIds: null, baseOrgUnitIds: [], employeeId: null, reason: null };
  empOrgResult = { ok: true, orgUnitIds: [4], reason: null };
  scope.resolveDataScope.mockImplementation(async () => mockScope);
  scope.resolveEmployeeOrgUnitIds.mockImplementation(async () => empOrgResult);
  pool.query.mockImplementation(async (sql) => (
    /COUNT\(\*\)::int AS total/i.test(String(sql))
      ? { rows: [{ total: 0 }] }
      : { rows: [] }
  ));
});

function sqlCalls() {
  return pool.query.mock.calls.map(([sql, params]) => ({ sql: String(sql), params }));
}

describe('getPersonnelRecords — 记录自身 dept_id 组织范围', () => {
  it('受限角色：COUNT 与 LIST 均带 tr.dept_id 范围且参数同源', async () => {
    mockScope = { restricted: true, allowed: true, orgUnitIds: ORG_A, baseOrgUnitIds: [4], employeeId: 501, reason: null };
    pool.query
      .mockResolvedValueOnce({ rows: [{ total: 0 }] })
      .mockResolvedValueOnce({ rows: [] });
    await ledger.getPersonnelRecords(6704, '2026-12', 1, 20, PROD_A);
    const calls = sqlCalls();
    expect(calls).toHaveLength(2);
    const countSql = calls[0].sql, listSql = calls[1].sql;
    expect(countSql).toMatch(/COUNT\(\*\)::int AS total FROM training_records tr/);
    expect(countSql).toMatch(/tr\.dept_id = ANY\(\$4::bigint\[\]\)/);
    expect(listSql).toMatch(/FROM training_records tr/);
    expect(listSql).toMatch(/tr\.dept_id = ANY\(\$6::bigint\[\]\)/);
    // COUNT 的 $4 与 LIST 的 $6 必须是同一组 orgUnitIds（同源）
    expect(calls[0].params[3]).toEqual(ORG_A);
    expect(calls[1].params[5]).toEqual(ORG_A);
  });

  it('非受限角色：COUNT 与 LIST 不带附加范围条件，保持既有口径', async () => {
    pool.query
      .mockResolvedValueOnce({ rows: [{ total: 0 }] })
      .mockResolvedValueOnce({ rows: [] });
    await ledger.getPersonnelRecords(6704, '2026-12', 1, 20, ADMIN);
    const calls = sqlCalls();
    expect(calls[0].sql).not.toMatch(/dept_id = ANY/);
    expect(calls[1].sql).not.toMatch(/dept_id = ANY/);
    expect(calls[0].params).toEqual([6704, expect.any(String), expect.any(String)]);
    expect(calls[1].params).toEqual([6704, expect.any(String), expect.any(String), 20, 0]);
  });

  it('目标员工组织在范围外：403 且不查业务表', async () => {
    mockScope = { restricted: true, allowed: true, orgUnitIds: ORG_A, baseOrgUnitIds: [4], employeeId: 501, reason: null };
    empOrgResult = { ok: true, orgUnitIds: [7], reason: null };
    const r = await ledger.getPersonnelRecords(6706, '2026-12', 1, 20, PROD_A);
    expect(r.error && r.error.code).toBe(403);
    // 仅组织归属解析查询（mock 在 hazardScope 内，不计入 pool.query），业务表零查询
    expect(pool.query).not.toHaveBeenCalled();
  });

  it('无组织身份（restricted && !allowed）：403 fail-closed，不查业务表', async () => {
    mockScope = { restricted: true, allowed: false, orgUnitIds: null, baseOrgUnitIds: [], employeeId: null, reason: 'NO_ASSIGNMENT' };
    const r = await ledger.getPersonnelRecords(6704, '2026-12', 1, 20, PROD_A);
    expect(r.error && r.error.code).toBe(403);
    expect(pool.query).not.toHaveBeenCalled();
  });

  it('员工归属解析失败（无在职组织）：403 fail-closed', async () => {
    mockScope = { restricted: true, allowed: true, orgUnitIds: ORG_A, baseOrgUnitIds: [4], employeeId: 501, reason: null };
    empOrgResult = { ok: false, orgUnitIds: null, reason: 'EMPLOYEE_NO_ACTIVE_ASSIGNMENT' };
    const r = await ledger.getPersonnelRecords(6704, '2026-12', 1, 20, PROD_A);
    expect(r.error && r.error.code).toBe(403);
    expect(pool.query).not.toHaveBeenCalled();
  });

  it('分页/换月切换不改变组织范围参数（仍同源）', async () => {
    mockScope = { restricted: true, allowed: true, orgUnitIds: ORG_A, baseOrgUnitIds: [4], employeeId: 501, reason: null };
    for (const [page, size, month] of [[2, 5, '2026-11'], [9, 50, '2026-10']]) {
      pool.query.mockReset();
      pool.query.mockResolvedValueOnce({ rows: [{ total: 0 }] }).mockResolvedValueOnce({ rows: [] });
      await ledger.getPersonnelRecords(6704, month, page, size, PROD_A);
      const calls = sqlCalls();
      expect(calls[0].params[3]).toEqual(ORG_A);
      expect(calls[1].params[5]).toEqual(ORG_A);
      expect(calls[1].sql).toMatch(/tr\.dept_id = ANY/);
    }
  });

  it('应用层 rowInScope 二次判定：dept_id 空/范围外行被过滤', async () => {
    mockScope = { restricted: true, allowed: true, orgUnitIds: ORG_A, baseOrgUnitIds: [4], employeeId: 501, reason: null };
    pool.query
      .mockResolvedValueOnce({ rows: [{ total: 3 }] })
      .mockResolvedValueOnce({ rows: [
        { id: 1, dept_id: 4, name: 'in' },
        { id: 2, dept_id: 7, name: 'out' },
        { id: 3, dept_id: null, name: 'null' },
      ] });
    const r = await ledger.getPersonnelRecords(6704, '2026-12', 1, 20, PROD_A);
    expect(r.list).toHaveLength(1);
    expect(r.list[0].name).toBe('in');
  });

  it('DB 异常不回退全量：抛出错误由上层解释', async () => {
    mockScope = { restricted: true, allowed: true, orgUnitIds: ORG_A, baseOrgUnitIds: [4], employeeId: 501, reason: null };
    pool.query.mockRejectedValueOnce(new Error('db down'));
    await expect(ledger.getPersonnelRecords(6704, '2026-12', 1, 20, PROD_A)).rejects.toThrow('db down');
  });
});

describe('getUntrained — 名单内被培训人员组织归属', () => {
  it('受限角色：SQL 带 EXISTS + employee_assignment.org_unit_id 范围', async () => {
    mockScope = { restricted: true, allowed: true, orgUnitIds: ORG_A, baseOrgUnitIds: [4], employeeId: 501, reason: null };
    pool.query.mockResolvedValueOnce({ rows: [] });
    const r = await ledger.getUntrained(6704, '2026-12', PROD_A);
    const calls = sqlCalls();
    expect(calls).toHaveLength(1);
    const s = calls[0].sql;
    expect(s).toMatch(/FROM hse_untrained_log u/);
    expect(s).toMatch(/EXISTS \(\s*SELECT 1 FROM employee_assignment ea/);
    expect(s).toMatch(/ea\.org_unit_id = ANY\(\$3::bigint\[\]\)/);
    expect(calls[0].params).toEqual([6704, '2026-12', ORG_A]);
    expect(r.payload.total).toBe(0);
  });

  it('非受限角色：不附加 EXISTS，保持既有 SQL', async () => {
    pool.query.mockResolvedValueOnce({ rows: [{ id: 1 }] });
    await ledger.getUntrained(6704, '2026-12', ADMIN);
    const s = sqlCalls()[0].sql;
    expect(s).not.toMatch(/EXISTS/);
    expect(s).toMatch(/FROM hse_untrained_log u/);
    expect(sqlCalls()[0].params).toEqual([6704, '2026-12']);
  });

  it('trainer 组织在范围外：403 且不查业务表', async () => {
    mockScope = { restricted: true, allowed: true, orgUnitIds: ORG_A, baseOrgUnitIds: [4], employeeId: 501, reason: null };
    empOrgResult = { ok: true, orgUnitIds: [7], reason: null };
    const r = await ledger.getUntrained(6706, '2026-12', PROD_A);
    expect(r.error && r.error.code).toBe(403);
    expect(pool.query).not.toHaveBeenCalled();
  });

  it('无组织身份：403 fail-closed', async () => {
    mockScope = { restricted: true, allowed: false, orgUnitIds: null, baseOrgUnitIds: [], employeeId: null, reason: 'NO_ASSIGNMENT' };
    const r = await ledger.getUntrained(6704, '2026-12', PROD_A);
    expect(r.error && r.error.code).toBe(403);
    expect(pool.query).not.toHaveBeenCalled();
  });

  it('total 与列表同源（均来自过滤后 rows）', async () => {
    mockScope = { restricted: true, allowed: true, orgUnitIds: ORG_A, baseOrgUnitIds: [4], employeeId: 501, reason: null };
    pool.query.mockResolvedValueOnce({ rows: [{ id: 1 }, { id: 2 }] });
    const r = await ledger.getUntrained(6704, '2026-12', PROD_A);
    expect(r.payload.total).toBe(2);
    expect(r.payload.list).toHaveLength(2);
  });
});

describe('C-FIND-02 外溢面 — loadPersonnelSummary 的 untrained CTE 名单归属', () => {
  it('受限角色：getPersonnelSummary 的 CTE 带 EXISTS + org_unit_id 范围，复用 $2 同源', async () => {
    mockScope = { restricted: true, allowed: true, orgUnitIds: ORG_A, baseOrgUnitIds: [4], employeeId: 501, reason: null };
    pool.query.mockResolvedValueOnce({ rows: [] });
    await ledger.getPersonnelSummary('2026-12', PROD_A);
    const s = sqlCalls()[0].sql;
    expect(s).toMatch(/untrained AS \(/);
    expect(s).toMatch(/FROM hse_untrained_log u/);
    expect(s).toMatch(/EXISTS \(\s*SELECT 1 FROM employee_assignment ea/);
    expect(s).toMatch(/ea\.org_unit_id = ANY\(\$2::bigint\[\]\)/);
    // 主查询对培训师范围的 $2 与 CTE 名单范围的 $2 是同一参数：同一 orgUnitIds
    expect(sqlCalls()[0].params).toEqual(['2026-12', ORG_A]);
  });

  it('受限角色：exportPersonnelSummary 的 CTE 同样带名单范围（CSV 列 9/10 不外溢）', async () => {
    mockScope = { restricted: true, allowed: true, orgUnitIds: ORG_A, baseOrgUnitIds: [4], employeeId: 501, reason: null };
    pool.query.mockResolvedValueOnce({ rows: [] });
    await ledger.exportPersonnelSummary('2026-12', PROD_A);
    const s = sqlCalls()[0].sql;
    expect(s).toMatch(/EXISTS \(\s*SELECT 1 FROM employee_assignment ea/);
    expect(s).toMatch(/ea\.org_unit_id = ANY\(\$2::bigint\[\]\)/);
  });

  it('非受限角色：CTE 不附加 EXISTS，保持既有汇总口径', async () => {
    pool.query.mockResolvedValueOnce({ rows: [] });
    await ledger.getPersonnelSummary('2026-12', ADMIN);
    const s = sqlCalls()[0].sql;
    expect(s).toMatch(/untrained AS \(/);
    expect(s).not.toMatch(/EXISTS/);
  });

  it('无组织身份：getPersonnelSummary 403，不查业务表', async () => {
    mockScope = { restricted: true, allowed: false, orgUnitIds: null, baseOrgUnitIds: [], employeeId: null, reason: 'NO_ASSIGNMENT' };
    const r = await ledger.getPersonnelSummary('2026-12', PROD_A);
    expect(r.error && r.error.code).toBe(403);
    expect(pool.query).not.toHaveBeenCalled();
  });
});
