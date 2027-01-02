/**
 * 目标责任书版本管理服务 — 单元测试（OBJECTIVES-TARGET-DATA-ENABLE-01 + FIX-01）
 * 全部 mock 数据库（pool.query 按 SQL 分派 / pool.connect 返回事务 fake client），不接触真实库。
 * 覆盖：DDL 守卫 fail-closed / 创建草稿播种 / 指标确认规则（禁默认0=已确认、显式0合法）/
 *       生效前置校验与同口径旧版归档 / 历史版本只读保护 / 删除仅草稿 /
 *       getConfirmedTargetsForYear 选择规则与旧生产库兼容降级（42P01/42703 明确识别，
 *       非预期异常显式暴露）/ 生效事务原子性（BEGIN/COMMIT/ROLLBACK）/ 并发保护。
 */
jest.mock('../config/db', () => ({
  pool: { query: jest.fn(), connect: jest.fn() },
  isConnected: jest.fn(() => true),
  testConnection: jest.fn(),
}));

jest.mock('../config/hseRules', () => ({
  getContractTypes: jest.fn(() => ['company_level', 'department_level', 'township_level', 'team_level']),
  getContractStatuses: jest.fn(() => []),
  getTargetResponsibilityRule: jest.fn(() => ({})),
  getCommitteeMemberTypes: jest.fn(() => []),
  getAssessmentGradesTR: jest.fn(() => []),
  getBudgetCategories: jest.fn(() => []),
  getBudgetWarningThreshold: jest.fn(() => 85),
}));

const db = require('../config/db');
const { pool, isConnected } = db;
const svc = require('../services/targetVersionService');

/** pool.query 按 SQL 特征分派的查询 mock */
function mockQuery(dispatch) {
  pool.query.mockImplementation(async (sql, params) => {
    for (const [pattern, handler] of dispatch) {
      if (pattern.test(sql)) {
        return typeof handler === 'function' ? handler(sql, params) : handler;
      }
    }
    throw new Error(`unmocked query: ${String(sql).slice(0, 120)}`);
  });
}

/**
 * 事务 fake client（pool.connect 返回值）：
 * 记录 BEGIN/COMMIT/ROLLBACK 次数与全部 SQL 调用，按 dispatch 分派业务查询。
 */
function fakeClient(dispatch) {
  const calls = { queries: [], begin: 0, commit: 0, rollback: 0 };
  const client = {
    query: jest.fn(async (sql, params) => {
      calls.queries.push({ sql, params });
      if (/^\s*BEGIN/i.test(sql)) { calls.begin += 1; return { rows: [], rowCount: 0 }; }
      if (/^\s*COMMIT/i.test(sql)) { calls.commit += 1; return { rows: [], rowCount: 0 }; }
      if (/^\s*ROLLBACK/i.test(sql)) { calls.rollback += 1; return { rows: [], rowCount: 0 }; }
      for (const [pattern, handler] of dispatch) {
        if (pattern.test(sql)) {
          return typeof handler === 'function' ? handler(sql, params) : handler;
        }
      }
      throw new Error(`unmocked client query: ${String(sql).slice(0, 120)}`);
    }),
    release: jest.fn(),
  };
  return { client, calls };
}

const draftRow = (id, over = {}) => ({
  id: String(id), contract_no: `TV-2026-${String(id).padStart(6, '0')}`,
  title: '2026年度目标责任书', contract_type: 'company_level', status: 'draft',
  version: '1.0', period_year: 2026, org_unit_id: null, department: null, township: null,
  content_summary: null, remark: null, effective_date: null, expiry_date: null,
  sign_date: null, created_at: new Date(), updated_at: new Date(),
  created_by: null, updated_by: null, is_archived: false, archived_at: null, is_deleted: false,
  ...over,
});

const allConfirmedIndicatorRows = () => svc.INDICATOR_CATALOG.map((c) => ({
  indicator_key: c.key, indicator_name: c.name, confirm_status: 'confirmed', target_value: String(c.refValue),
}));

beforeEach(() => {
  jest.resetAllMocks();
  isConnected.mockReturnValue(true);
  process.env.DB_NAME = 'safety_dashboard_dev';
  // 重置 DDL 守卫缓存（通过重新 require 无法重置内部标志，用一次成功建表流程自然置位）
  pool.query.mockResolvedValue({ rows: [], rowCount: 0 });
  return svc.ensureVersionTables().catch(() => {});
});

afterEach(() => {
  delete process.env.DB_NAME;
});

describe('DDL 守卫（fail-closed）', () => {
  test('非 dev 库禁止建表/加列', async () => {
    process.env.DB_NAME = 'safety_dashboard_production';
    jest.resetModules();
    const fresh = require('../services/targetVersionService');
    await expect(fresh.ensureVersionTables()).rejects.toThrow(/DDL 未授权/);
  });

  test('ddlAuthorized 仅在 DB_NAME=safety_dashboard_dev 时为真', () => {
    process.env.DB_NAME = 'safety_dashboard_dev';
    expect(svc.ddlAuthorized()).toBe(true);
    process.env.DB_NAME = undefined;
    expect(svc.ddlAuthorized()).toBe(false);
  });
});

describe('versionCreate（新建草稿）', () => {
  test('缺 periodYear 返回 -3', async () => {
    mockQuery([]);
    const r = await svc.versionCreate({ contractType: 'company_level' }, 1);
    expect(r.error.code).toBe(-3);
  });

  test('部门级缺适用组织返回 -3', async () => {
    mockQuery([]);
    const r = await svc.versionCreate({ periodYear: 2026, contractType: 'department_level' }, 1);
    expect(r.error.code).toBe(-3);
    expect(r.error.message).toMatch(/适用组织/);
  });

  test('公司级创建：状态强制 draft 并播种指标目录', async () => {
    let insertedContract = null;
    let seededCount = 0;
    mockQuery([
      [/SELECT 1 FROM hse_target_contracts WHERE contract_no/, { rows: [] }],
      [/INSERT INTO hse_target_contracts/, (sql, params) => {
        insertedContract = { ...draftRow(9001), contract_no: params[0], title: params[1], contract_type: params[2], period_year: params[4] };
        return { rows: [insertedContract], rowCount: 1 };
      }],
      [/INSERT INTO hse_target_contract_indicators/, (sql, params) => {
        seededCount = params.length / 9;
        return { rows: [], rowCount: seededCount };
      }],
    ]);
    const r = await svc.versionCreate({ periodYear: 2026, contractType: 'company_level', title: '2026年度目标责任书' }, 7);
    expect(r.error).toBeUndefined();
    expect(r.payload.status).toBe('draft');
    expect(r.payload.periodYear).toBe(2026);
    expect(r.payload.contractNo).toMatch(/^TV-2026-/);
    expect(seededCount).toBe(svc.INDICATOR_CATALOG.length);
  });
});

describe('versionSaveIndicators（指标维护规则）', () => {
  test('confirmed 无目标值 → -3（禁默认0/空=已确认）', async () => {
    mockQuery([
      [/SELECT \* FROM hse_target_contracts/, { rows: [draftRow(9001)] }],
    ]);
    const r = await svc.versionSaveIndicators(9001, {
      indicators: [{ indicatorKey: 'violationCount', confirmStatus: 'confirmed' }],
    }, 1);
    expect(r.error.code).toBe(-3);
    expect(r.error.message).toMatch(/必须填写目标值/);
  });

  test('显式目标值 0 + confirmed 合法（事故零目标是真实业务目标）', async () => {
    mockQuery([
      [/SELECT \* FROM hse_target_contracts/, { rows: [draftRow(9001)] }],
      [/UPDATE hse_target_contract_indicators/, { rows: [{ id: '1' }], rowCount: 1 }],
      [/SELECT \* FROM hse_target_contract_indicators/, { rows: [{
        id: '1', contract_id: '9001', indicator_key: 'accidentCount', indicator_name: '事故起数控制',
        category: '安全目标', target_value: '0.0000', target_unit: '起', period_year: 2026,
        confirm_status: 'confirmed', description: null, sort_order: 0, is_deleted: false,
        created_at: new Date(), updated_at: new Date(), created_by: null, updated_by: null,
        responsible_org_unit_id: null, responsible_org_name: null,
      }] }],
    ]);
    const r = await svc.versionSaveIndicators(9001, {
      indicators: [{ indicatorKey: 'accidentCount', targetValue: 0, confirmStatus: 'confirmed' }],
    }, 1);
    expect(r.error).toBeUndefined();
    expect(r.payload[0].targetValue).toBe(0);
    expect(r.payload[0].confirmStatus).toBe('confirmed');
  });

  test('未知指标 key → -3', async () => {
    mockQuery([
      [/SELECT \* FROM hse_target_contracts/, { rows: [draftRow(9001)] }],
    ]);
    const r = await svc.versionSaveIndicators(9001, {
      indicators: [{ indicatorKey: 'madeUpIndicator', targetValue: 1, confirmStatus: 'confirmed' }],
    }, 1);
    expect(r.error.code).toBe(-3);
  });
});

describe('版本状态机与历史保护', () => {
  test('activate：存在未确认指标 → -3 且 ROLLBACK、无状态更新', async () => {
    const { client, calls } = fakeClient([
      [/SELECT \* FROM hse_target_contracts[\s\S]*FOR UPDATE/, { rows: [draftRow(9001)] }],
      [/SELECT pg_advisory_xact_lock/, { rows: [{ pg_advisory_xact_lock: 1 }] }],
      [/SELECT indicator_key/, { rows: [
        { indicator_key: 'accidentCount', indicator_name: '事故起数控制', confirm_status: 'confirmed', target_value: '0' },
        { indicator_key: 'violationCount', indicator_name: '三违次数控制', confirm_status: 'draft', target_value: '50' },
      ] }],
    ]);
    pool.connect.mockResolvedValue(client);
    const r = await svc.versionActivate(9001, 1);
    expect(r.error.code).toBe(-3);
    expect(r.error.message).toMatch(/未确认指标/);
    expect(calls.rollback).toBe(1);
    expect(calls.commit).toBe(0);
    // 事务内未执行任何状态 UPDATE（无半完成状态）
    expect(calls.queries.some((q) => /UPDATE hse_target_contracts/.test(q.sql))).toBe(false);
  });

  test('activate：全部确认 → 同一事务内归档旧 signed 并生效（历史保留不删除）', async () => {
    const { client, calls } = fakeClient([
      [/SELECT \* FROM hse_target_contracts[\s\S]*FOR UPDATE/, { rows: [draftRow(9002)] }],
      [/SELECT pg_advisory_xact_lock/, { rows: [{ pg_advisory_xact_lock: 1 }] }],
      [/SELECT indicator_key/, { rows: allConfirmedIndicatorRows() }],
      [/UPDATE hse_target_contracts\s+SET status='archived'/, { rows: [], rowCount: 1 }],
      [/UPDATE hse_target_contracts\s+SET status='signed'/, (sql, params) => ({
        rows: [draftRow(params[0], { status: 'signed', effective_date: '2026-11-29', expiry_date: '2026-12-31' })], rowCount: 1,
      })],
    ]);
    pool.connect.mockResolvedValue(client);
    const r = await svc.versionActivate(9002, 1);
    expect(r.error).toBeUndefined();
    expect(r.payload.status).toBe('signed');
    // 原子性证据：BEGIN/COMMIT 各一次，归档与生效经同一 client、同一事务
    expect(calls.begin).toBe(1);
    expect(calls.commit).toBe(1);
    expect(calls.rollback).toBe(0);
    const archiveQ = calls.queries.find((q) => /SET status='archived'/.test(q.sql));
    const signQ = calls.queries.find((q) => /SET status='signed'/.test(q.sql));
    expect(archiveQ).toBeTruthy();
    expect(signQ).toBeTruthy();
    // 归档只改状态（WHERE status='signed'），不删除历史版本
    expect(archiveQ.sql).toMatch(/status='signed'/);
    expect(calls.queries.some((q) => /DELETE FROM/i.test(q.sql))).toBe(false);
    // NULL-scope（公司级 org_unit_id IS NULL）：SQL 引用的最大参数序号必须与实参数量一致
    //（回归锚点：曾因硬编码 id<>$4 而实参仅 3 个导致公司级生效 500）
    const maxParam = Math.max(...(archiveQ.sql.match(/\$(\d+)/g) || []).map((s) => parseInt(s.slice(1))));
    expect(archiveQ.params.length).toBe(maxParam);
    expect(client.release).toHaveBeenCalledTimes(1);
  });

  test('activate：并发保护 — 同 scope 事务级咨询锁被调用且键含年度/层级/组织范围', async () => {
    const { client, calls } = fakeClient([
      [/SELECT \* FROM hse_target_contracts[\s\S]*FOR UPDATE/, { rows: [draftRow(9002)] }],
      [/SELECT pg_advisory_xact_lock/, { rows: [{ pg_advisory_xact_lock: 1 }] }],
      [/SELECT indicator_key/, { rows: allConfirmedIndicatorRows() }],
      [/UPDATE hse_target_contracts\s+SET status='archived'/, { rows: [], rowCount: 1 }],
      [/UPDATE hse_target_contracts\s+SET status='signed'/, (sql, params) => ({
        rows: [draftRow(params[0], { status: 'signed' })], rowCount: 1,
      })],
    ]);
    pool.connect.mockResolvedValue(client);
    const r = await svc.versionActivate(9002, 1);
    expect(r.error).toBeUndefined();
    const lockQ = calls.queries.find((q) => /pg_advisory_xact_lock/.test(q.sql));
    expect(lockQ).toBeTruthy();
    // 公司级（org_unit_id=NULL）scope 键：年度:层级:company 占位
    expect(lockQ.params[0]).toBe('hse_target_contract_activate:2026:company_level:company');
    // 行级锁：SELECT ... FOR UPDATE 存在（同版本并发 activate 的互斥基础）
    expect(calls.queries.some((q) => /FOR UPDATE/.test(q.sql))).toBe(true);
  });

  test('activate：并发复检 — FOR UPDATE 读到已生效版本（同版本并发第二请求）→ -3 并 ROLLBACK', async () => {
    const { client, calls } = fakeClient([
      [/SELECT \* FROM hse_target_contracts[\s\S]*FOR UPDATE/, { rows: [draftRow(9002, { status: 'signed' })] }],
    ]);
    pool.connect.mockResolvedValue(client);
    const r = await svc.versionActivate(9002, 1);
    expect(r.error.code).toBe(-3);
    expect(r.error.message).toMatch(/仅草稿版本/);
    expect(calls.rollback).toBe(1);
    expect(calls.commit).toBe(0);
  });

  test('activate：生效 UPDATE 失败 → 事务回滚（旧版本保持 signed，无半完成状态）', async () => {
    const { client, calls } = fakeClient([
      [/SELECT \* FROM hse_target_contracts[\s\S]*FOR UPDATE/, { rows: [draftRow(9002)] }],
      [/SELECT pg_advisory_xact_lock/, { rows: [{ pg_advisory_xact_lock: 1 }] }],
      [/SELECT indicator_key/, { rows: allConfirmedIndicatorRows() }],
      [/UPDATE hse_target_contracts\s+SET status='archived'/, { rows: [], rowCount: 1 }],
      [/UPDATE hse_target_contracts\s+SET status='signed'/, () => { throw Object.assign(new Error('deadlock detected'), { code: '40P01' }); }],
    ]);
    pool.connect.mockResolvedValue(client);
    const r = await svc.versionActivate(9002, 1);
    expect(r.error.code).toBe(-1);
    expect(r.error.message).toMatch(/事务已回滚/);
    expect(r.error.message).toMatch(/deadlock detected/);
    // 归档已执行但事务回滚 → 数据库层面旧版本保持 signed；mock 层证据 = ROLLBACK 被调用且未 COMMIT
    expect(calls.rollback).toBe(1);
    expect(calls.commit).toBe(0);
    expect(client.release).toHaveBeenCalledTimes(1);
  });

  test('activate：部门级（org_unit_id 非空）scope 参数与归档条件正确（不同 scope 不误归档）', async () => {
    const deptRow = draftRow(9005, { contract_type: 'department_level', org_unit_id: '77' });
    const { client, calls } = fakeClient([
      [/SELECT \* FROM hse_target_contracts[\s\S]*FOR UPDATE/, { rows: [deptRow] }],
      [/SELECT pg_advisory_xact_lock/, { rows: [{ pg_advisory_xact_lock: 1 }] }],
      [/SELECT indicator_key/, { rows: allConfirmedIndicatorRows() }],
      [/UPDATE hse_target_contracts\s+SET status='archived'/, { rows: [], rowCount: 1 }],
      [/UPDATE hse_target_contracts\s+SET status='signed'/, (sql, params) => ({
        rows: [draftRow(params[0], { status: 'signed' })], rowCount: 1,
      })],
    ]);
    pool.connect.mockResolvedValue(client);
    const r = await svc.versionActivate(9005, 1);
    expect(r.error).toBeUndefined();
    const lockQ = calls.queries.find((q) => /pg_advisory_xact_lock/.test(q.sql));
    expect(lockQ.params[0]).toBe('hse_target_contract_activate:2026:department_level:77');
    const archiveQ = calls.queries.find((q) => /SET status='archived'/.test(q.sql));
    // scope 归档条件含 contract_type 与 org_unit_id（不会误伤其他层级/其他组织）
    expect(archiveQ.sql).toMatch(/contract_type=\$2/);
    expect(archiveQ.sql).toMatch(/org_unit_id=\$3/);
    expect(archiveQ.params).toEqual([2026, 'department_level', '77', 9005]);
    expect(archiveQ.sql).toMatch(/id<>\$4/);
    // advisory lock 不误锁公司级 scope
    expect(lockQ.params[0]).not.toContain('company_level');
  });

  test('activate：connect 失败 → 显式错误（不伪装成业务成功）', async () => {
    pool.connect.mockRejectedValue(Object.assign(new Error('Connection terminated unexpectedly'), { code: 'ECONNRESET' }));
    const r = await svc.versionActivate(9002, 1);
    expect(r.error.code).toBe(-1);
    expect(r.error.message).toMatch(/Connection terminated unexpectedly/);
  });

  test('signed 版本禁止编辑指标（历史保护）', async () => {
    mockQuery([
      [/SELECT \* FROM hse_target_contracts/, { rows: [draftRow(9003, { status: 'signed' })] }],
    ]);
    const r = await svc.versionSaveIndicators(9003, { indicators: [{ indicatorKey: 'violationCount', targetValue: 30, confirmStatus: 'confirmed' }] }, 1);
    expect(r.error.code).toBe(-3);
    expect(r.error.message).toMatch(/历史保护只读/);
  });

  test('signed/归档版本禁止删除（历史版本保护）', async () => {
    mockQuery([
      [/SELECT \* FROM hse_target_contracts/, { rows: [draftRow(9004, { status: 'archived' })] }],
    ]);
    const r = await svc.versionDelete(9004, 1);
    expect(r.error.code).toBe(-3);
    expect(r.error.message).toMatch(/禁止删除/);
  });

  test('非组织级（员工签订）契约不纳入版本管理', async () => {
    mockQuery([
      [/SELECT \* FROM hse_target_contracts/, { rows: [] }],
    ]);
    const r = await svc.versionDetail(2518);
    expect(r.error.code).toBe(-2);
  });
});

describe('getConfirmedTargetsForYear（考核分析目标来源 + 旧生产库兼容）', () => {
  test('当年无生效版本 → null', async () => {
    mockQuery([
      [/FROM hse_target_contracts/, { rows: [] }],
    ]);
    const r = await svc.getConfirmedTargetsForYear(2026);
    expect(r).toBeNull();
  });

  test('有生效版本：仅返回 confirmed 且 target_value 非空的指标', async () => {
    const signedRow = draftRow(9100, { status: 'signed', effective_date: '2026-01-05' });
    mockQuery([
      [/SELECT id, contract_no, title, version, status, contract_type, period_year/, { rows: [signedRow] }],
      [/SELECT c\.id, c\.contract_no/, { rows: [signedRow] }],
      [/SELECT indicator_key, indicator_name, target_value/, { rows: [
        { indicator_key: 'violationCount', indicator_name: '三违次数控制', target_value: '30.0000', target_unit: '次', category: '安全目标', description: 'x' },
        { indicator_key: 'accidentCount', indicator_name: '事故起数控制', target_value: null, target_unit: '起', category: '安全目标', description: 'y' },
      ] }],
    ]);
    const r = await svc.getConfirmedTargetsForYear(2026);
    expect(r.version.id).toBe(9100);
    expect(r.indicators.violationCount.targetValue).toBe(30);
    expect(r.indicators.accidentCount).toBeUndefined();
    expect(r.allVersions).toHaveLength(1);
  });

  test('WP-01：旧生产库缺 period_year 列（42703 + 列名）→ 降级 null（无已确认目标）', async () => {
    mockQuery([
      [/FROM hse_target_contracts/, () => {
        throw Object.assign(new Error('column hse_target_contracts.period_year does not exist'), { code: '42703' });
      }],
    ]);
    const r = await svc.getConfirmedTargetsForYear(2026);
    expect(r).toBeNull();
  });

  test('WP-01：非 period_year 的缺列（42703 其他列）→ 显式抛出，不吞错', async () => {
    mockQuery([
      [/FROM hse_target_contracts/, () => {
        throw Object.assign(new Error('column hse_target_contracts.other_col does not exist'), { code: '42703' });
      }],
    ]);
    await expect(svc.getConfirmedTargetsForYear(2026)).rejects.toThrow(/other_col/);
  });

  test('WP-01：hse_target_contract_indicators 缺表（42P01）→ version 正常返回 + indicators 空（未配置语义）', async () => {
    const signedRow = draftRow(9102, { status: 'signed', effective_date: '2026-02-01' });
    mockQuery([
      [/SELECT id, contract_no, title, version, status, contract_type, period_year/, { rows: [signedRow] }],
      [/SELECT c\.id, c\.contract_no/, { rows: [signedRow] }],
      [/FROM hse_target_contract_indicators/, () => {
        throw Object.assign(new Error('relation "hse_target_contract_indicators" does not exist'), { code: '42P01' });
      }],
    ]);
    const r = await svc.getConfirmedTargetsForYear(2026);
    expect(r.version.id).toBe(9102);
    expect(r.indicators).toEqual({});
    expect(r.allVersions).toHaveLength(1);
  });

  test('WP-01：指标表缺列（42703）→ indicators 空（未配置语义），不伪造已确认目标', async () => {
    const signedRow = draftRow(9103, { status: 'signed' });
    mockQuery([
      [/SELECT id, contract_no, title, version, status, contract_type, period_year/, { rows: [signedRow] }],
      [/SELECT c\.id, c\.contract_no/, { rows: [signedRow] }],
      [/FROM hse_target_contract_indicators/, () => {
        throw Object.assign(new Error('column hse_target_contract_indicators.confirm_status does not exist'), { code: '42703' });
      }],
    ]);
    const r = await svc.getConfirmedTargetsForYear(2026);
    expect(r.version.id).toBe(9103);
    expect(r.indicators).toEqual({});
  });

  test('WP-01：指标表非预期 SQL 异常（语法错误 42601）→ 显式抛出', async () => {
    const signedRow = draftRow(9104, { status: 'signed' });
    mockQuery([
      [/SELECT id, contract_no, title, version, status, contract_type, period_year/, { rows: [signedRow] }],
      [/SELECT c\.id, c\.contract_no/, { rows: [signedRow] }],
      [/FROM hse_target_contract_indicators/, () => {
        throw Object.assign(new Error('syntax error at or near "FROMM"'), { code: '42601' });
      }],
    ]);
    await expect(svc.getConfirmedTargetsForYear(2026)).rejects.toThrow(/syntax error/);
  });

  test('WP-01：数据库连接失败 → 显式抛出，不伪装成「未配置」', async () => {
    mockQuery([
      [/FROM hse_target_contracts/, () => {
        throw Object.assign(new Error('connect ECONNREFUSED 10.0.0.8:5432'), { code: 'ECONNREFUSED' });
      }],
    ]);
    await expect(svc.getConfirmedTargetsForYear(2026)).rejects.toThrow(/ECONNREFUSED/);
  });

  test('WP-01：hse_target_contracts 表缺失（42P01）→ 降级 null', async () => {
    mockQuery([
      [/FROM hse_target_contracts/, () => {
        throw Object.assign(new Error('relation "hse_target_contracts" does not exist'), { code: '42P01' });
      }],
    ]);
    const r = await svc.getConfirmedTargetsForYear(2026);
    expect(r).toBeNull();
  });
});
