/**
 * 安全总览聚合服务 — 单元测试（HSE-SAFETY-OVERVIEW-REAL-IMPLEMENTATION-01）
 * 全部 mock 数据库（pool.query 按 SQL 精确分派），不接触真实库。覆盖：
 *   - 正常聚合（各域 status=ok、BIGINT 字符串→Number、累计/本期分离）；
 *   - 单域缺表(42P01)/缺列(42703) → schema_missing（可识别降级，非 0 伪装）；
 *   - 单域非预期异常 → status=error（真实故障上浮，不吞错）；
 *   - DB 离线 → 整体 error(-1)，绝不返回全 0 假正常；
 *   - month 参数校验 / periodRange 口径；
 *   - targets 域：未配置语义（复用 FIX-01 null 契约）与配置语义；
 *   - org 域 parentId Number 转换与 org_type 分层；
 *   - controller 契约：先 await 再 respond；service 抛错 → error(-1) 不落 success(null)。
 */
jest.mock('../config/db', () => ({
  pool: { query: jest.fn() },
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
const svc = require('../services/safetyOverviewService');
const ctl = require('../controllers/safetyOverviewController');

/** pool.query 按 SQL 特征精确分派的查询 mock（每个模式只命中本域自己的查询） */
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

// 各域查询特征（与 safetyOverviewService.js 中 SQL 一一对应）
const P = {
  probe: /^\s*SELECT 1\s*;?\s*$/, // FIX-01 WP-02 整体可用性探针
  hazardBase: /org_attributed/, // hazards 基数查询（含 org 归属计数）
  hazardPeriod: /MIN\(hazard_date\)/,
  hazardLevel: /COALESCE\(hazard_level/, // hazards 分级分组
  recordBase: /review_pending/, // hazard_record 基数
  recordPeriod: /AS n FROM hazard_record/,
  rectBase: /overdue_cnt/, // rectification_task 基数
  rectStatus: /COALESCE\(status, '未定'\) AS k, COUNT\(\*\) AS v FROM rectification_task/,
  rectPeriod: /AS n FROM rectification_task/,
  reviewCount: /FROM review_record/,
  inspBase: /need_rectification = '是'/,
  inspPeriod: /MIN\(inspection_date\)/,
  violBase: /AS total FROM violation_records/,
  violPeriod: /AS n FROM violation_records/,
  violStatus: /COALESCE\(status, '未定'\) AS k, COUNT\(\*\) AS v FROM violation_records/,
  violLevel: /COALESCE\(violation_level/,
  planStatus: /FROM training_plans/,
  trainBase: /SUM\(hours_actual\)/,
  trainPeriod: /AS n FROM training_records/,
  accBase: /AS total FROM accidents/,
  accPeriod: /MIN\(accident_date\)/,
  accStatus: /COALESCE\(status, '未定'\) AS k, COUNT\(\*\) AS v FROM accidents/,
  orgCounts: /FROM hse_org_unit WHERE is_deleted = false GROUP BY/,
  orgUnits: /FROM hse_org_unit\s*\n?\s*WHERE is_deleted = false ORDER BY/,
  tVersion: /FROM hse_target_contracts\s*\n?\s*WHERE is_deleted=false AND status='signed'/, // getConfirmedTargetsForYear 版本选择
  tAllVersions: /FROM hse_target_contracts c\s*\n?\s*WHERE c\.is_deleted=false/, // 当年全部 signed 版本
  tIndicators: /FROM hse_target_contract_indicators/, // 已确认指标
};

const okRows = [
  [P.probe, { rows: [{ '?column?': 1 }] }], // 探针默认通过
  [P.hazardBase, { rows: [{ total: '119', open_cnt: '59', closed_cnt: '60', overdue_cnt: '3', org_attributed: '17', org_unattributed: '102' }] }],
  [P.hazardPeriod, { rows: [{ n: '12', first_date: '2026-03-05', last_date: '2026-03-20' }] }],
  [P.hazardLevel, { rows: [{ k: '一般', v: '80' }, { k: '未定级', v: '39' }] }],
  [P.recordBase, { rows: [{ total: '13', open_cnt: '9', processing_cnt: '2', review_pending: '11', review_rejected: '2', closed_cnt: '0' }] }],
  [P.recordPeriod, { rows: [{ n: '3' }] }],
  [P.rectBase, { rows: [{ total: '7', overdue_cnt: '1', completed_cnt: '4' }] }],
  [P.rectStatus, { rows: [{ k: 'rejected', v: '2' }] }],
  [P.rectPeriod, { rows: [{ n: '1' }] }],
  [P.reviewCount, { rows: [{ n: '6' }] }],
  [P.inspBase, { rows: [{ total: '2081', need_rectification: '19', no_rectification: '19' }] }],
  [P.inspPeriod, { rows: [{ n: '12', first_date: '2026-11-01', last_date: '2026-11-21' }] }],
  [P.violBase, { rows: [{ total: '2534' }] }],
  [P.violPeriod, { rows: [{ n: '120' }] }],
  [P.violStatus, { rows: [{ k: '待处理', v: '2534' }] }],
  [P.violLevel, { rows: [{ k: '一般', v: '2500' }, { k: '严重', v: '34' }] }],
  [P.planStatus, { rows: [{ k: 'approved', v: '34' }, { k: 'draft', v: '1' }] }],
  [P.trainBase, { rows: [{ total: '5', total_hours: '12.5', covered_employees: '4' }] }],
  [P.trainPeriod, { rows: [{ n: '2' }] }],
  [P.accBase, { rows: [{ total: '56' }] }],
  [P.accPeriod, { rows: [{ n: '5', first_date: '2026-09-10', last_date: '2026-11-02' }] }],
  [P.accStatus, { rows: [{ k: '已结案', v: '52' }, { k: '处理中', v: '4' }] }],
  [P.orgCounts, { rows: [{ org_type: 'company', n: '1' }, { org_type: 'department', n: '7' }] }],
  [P.orgUnits, { rows: [
    { id: '1', org_name: '宁津项目公司', org_type: 'company', parent_id: null, sort_order: '0' },
    { id: '3', org_name: '安环管理部', org_type: 'department', parent_id: '1', sort_order: '1' },
  ] }],
  [P.tVersion, { rows: [] }],
  [P.tAllVersions, { rows: [] }],
  [P.tIndicators, { rows: [] }],
];

function defaultDispatch() {
  return okRows.map(([p, v]) => [p, v]);
}

const thrower = (msg, code) => () => {
  const e = new Error(msg);
  if (code) e.code = code;
  throw e;
};

beforeEach(() => {
  jest.clearAllMocks();
  isConnected.mockReturnValue(true);
});

describe('safetyOverviewService.summary — 正常聚合', () => {
  test('各域 status=ok 且 BIGINT 字符串转 Number、累计/本期分离', async () => {
    mockQuery(defaultDispatch());
    const r = await svc.summary({ year: 2026, month: 3 });
    expect(r.__t).toBe('json');
    expect(r.error).toBeUndefined();
    const payload = r.payload;
    expect(payload.meta.period).toEqual(
      expect.objectContaining({ year: 2026, month: 3, label: '2026年3月' }),
    );
    expect(payload.domains.hazard.status).toBe('ok');
    // BIGINT 返回字符串，必须 Number() 化
    expect(payload.domains.hazard.cumulative.total).toBe(119);
    expect(typeof payload.domains.hazard.cumulative.total).toBe('number');
    expect(payload.domains.hazard.cumulative.overdue).toBe(3);
    expect(payload.domains.hazard.cumulative.orgUnattributed).toBe(102);
    expect(payload.domains.hazard.period.count).toBe(12);
    expect(payload.domains.hazardRecord.cumulative.reviewPending).toBe(11);
    expect(payload.domains.rectification.cumulative.overdue).toBe(1);
    expect(payload.domains.inspection.cumulative.total).toBe(2081);
    expect(payload.domains.violation.cumulative.total).toBe(2534);
    expect(payload.domains.violation.period.count).toBe(120);
    expect(payload.domains.violation.statusBreakdown['待处理']).toBe(2534);
    expect(payload.domains.training.cumulative.coveredEmployees).toBe(4);
    expect(payload.domains.training.period.count).toBe(2);
    expect(payload.domains.accident.period.count).toBe(5);
    expect(payload.domains.accident.statusBreakdown['已结案']).toBe(52);
    expect(payload.integrity).toEqual({ domainsOk: 9, domainsSchemaMissing: 0, domainsError: 0 });
  });

  test('periodRange 口径：全年 / 单月 / 闰年2月', () => {
    expect(svc.periodRange(2026, null)).toEqual({
      start: '2026-01-01', end: '2026-12-31', label: '2026年',
    });
    expect(svc.periodRange(2026, 11)).toEqual({
      start: '2026-11-01', end: '2026-11-30', label: '2026年11月',
    });
    expect(svc.periodRange(2028, 2).end).toBe('2028-02-29');
  });

  test('month 非法 → err(-2)，不返回数据', async () => {
    const r = await svc.summary({ year: 2026, month: 13 });
    expect(r.__t).toBe('json');
    expect(r.error.code).toBe(-2);
  });
});

describe('safetyOverviewService.summary — 降级与异常语义（WP-05）', () => {
  test('单域缺表 42P01 → schema_missing，其余域仍 ok（非全 0）', async () => {
    const dispatch = defaultDispatch().map(([p, v]) => (p === P.hazardBase ? [p, thrower('relation "hazards" does not exist', '42P01')] : [p, v]));
    mockQuery(dispatch);
    const r = await svc.summary({ year: 2026 });
    const payload = r.payload;
    expect(payload.domains.hazard.status).toBe('schema_missing');
    expect(payload.domains.hazard.reason).toBe('TABLE_MISSING');
    expect(payload.domains.violation.status).toBe('ok');
    expect(payload.domains.violation.cumulative.total).toBe(2534);
    expect(payload.integrity).toEqual({ domainsOk: 8, domainsSchemaMissing: 1, domainsError: 0 });
  });

  test('单域缺列 42703 → schema_missing/COLUMN_MISSING', async () => {
    const dispatch = defaultDispatch().map(([p, v]) => (p === P.rectBase ? [p, thrower('column "deadline_date" does not exist', '42703')] : [p, v]));
    mockQuery(dispatch);
    const r = await svc.summary({ year: 2026 });
    expect(r.payload.domains.rectification.status).toBe('schema_missing');
    expect(r.payload.domains.rectification.reason).toBe('COLUMN_MISSING');
    expect(r.payload.domains.hazard.status).toBe('ok');
    expect(r.payload.integrity.domainsSchemaMissing).toBe(1);
    expect(r.payload.integrity.domainsError).toBe(0);
  });

  test('单域非预期异常 → status=error 上浮（不伪装成正常零数据）', async () => {
    // 非连接类异常（连接类异常由整体断连语义接管，见 WP-02 用例）
    const dispatch = defaultDispatch().map(([p, v]) => (p === P.trainBase || p === P.planStatus ? [p, thrower('query planner internal failure')] : [p, v]));
    mockQuery(dispatch);
    const r = await svc.summary({ year: 2026 });
    const d = r.payload.domains.training;
    expect(d.status).toBe('error');
    expect(d.reason).toBe('UNEXPECTED_DB_ERROR');
    expect(d.message).toContain('query planner');
    expect(r.payload.integrity.domainsError).toBe(1);
    expect(r.payload.integrity.domainsOk).toBe(8);
    // 其他域不受影响
    expect(r.payload.domains.violation.status).toBe('ok');
  });

  test('探针失败（DB 离线）→ 整体 err(-1) reason=DATABASE_UNAVAILABLE，绝不返回全 0 假正常', async () => {
    const dispatch = defaultDispatch().map(([p, v]) => (p === P.probe ? [p, thrower('connect ECONNREFUSED 127.0.0.1:5432')] : [p, v]));
    mockQuery(dispatch);
    const r = await svc.summary({ year: 2026 });
    expect(r.__t).toBe('json');
    expect(r.error.code).toBe(-1);
    expect(r.error.reason).toBe('DATABASE_UNAVAILABLE');
    expect(r.error.message).toContain('数据库整体不可用');
    expect(r.error.message).toContain('不返回占位数据');
    expect(r.error.probe).toEqual(expect.objectContaining({ reason: 'CONNECTION_FAILURE' }));
    // 不进入域查询：payload 为空
    expect(r.payload).toBeUndefined();
  });

  test('FIX-01 WP-02：isConnected()=false（静态标志不可靠）但探针通过 → 正常返回（不依赖静态态）', async () => {
    isConnected.mockReturnValue(false); // 模拟生产语义失真/开发环境 flag 未置位
    mockQuery(defaultDispatch());
    const r = await svc.summary({ year: 2026 });
    expect(r.error).toBeUndefined();
    expect(r.payload.domains.hazard.status).toBe('ok');
    expect(r.payload.meta.dbStatus).toEqual(
      expect.objectContaining({ status: 'available', judgedBy: 'request-probe' }),
    );
  });

  test('FIX-01 WP-02：运行时断连（探针通过后域查询命中连接类错误）→ 整体 DATABASE_UNAVAILABLE，非逐域 error 伪正常', async () => {
    const dispatch = defaultDispatch().map(([p, v]) => (p === P.violBase ? [p, thrower('Connection terminated unexpectedly')] : [p, v]));
    mockQuery(dispatch);
    const r = await svc.summary({ year: 2026 });
    expect(r.error).toBeDefined();
    expect(r.error.code).toBe(-1);
    expect(r.error.reason).toBe('DATABASE_UNAVAILABLE');
    expect(r.error.probe.reason).toBe('RUNTIME_DISCONNECT');
    expect(r.error.affectedDomains).toContain('violation');
    // 绝不返回逐域 error 的伪正常 payload
    expect(r.payload).toBeUndefined();
  });

  test('FIX-01 WP-02：数据库恢复（探针首轮失败→次轮通过）→ 正常聚合', async () => {
    let probeCalls = 0;
    const dispatch = defaultDispatch().map(([p, v]) => (p === P.probe
      ? [p, () => {
        probeCalls += 1;
        if (probeCalls === 1) return thrower('connect ECONNREFUSED')();
        return { rows: [{ '?column?': 1 }] };
      }]
      : [p, v]));
    mockQuery(dispatch);
    const first = await svc.summary({ year: 2026 });
    expect(first.error.reason).toBe('DATABASE_UNAVAILABLE');
    const second = await svc.summary({ year: 2026 });
    expect(second.error).toBeUndefined();
    expect(second.payload.domains.hazard.cumulative.total).toBe(119);
  });

  test('isConnectionClassError 识别矩阵：PG 08xxx/57P01/53300 + 驱动错误命中，业务错误不误判', () => {
    expect(svc.isConnectionClassError(Object.assign(new Error('x'), { code: '08006' }))).toBe(true);
    expect(svc.isConnectionClassError(Object.assign(new Error('x'), { code: '57P01' }))).toBe(true);
    expect(svc.isConnectionClassError(Object.assign(new Error('x'), { code: '53300' }))).toBe(true);
    expect(svc.isConnectionClassError(new Error('connect ECONNREFUSED 127.0.0.1:5432'))).toBe(true);
    expect(svc.isConnectionClassError(new Error('the database system is shutting down'))).toBe(true);
    // 非 PG code 的缺表/缺列错误不误判为连接类
    expect(svc.isConnectionClassError(Object.assign(new Error('relation x does not exist'), { code: '42P01' }))).toBe(false);
    expect(svc.isConnectionClassError(Object.assign(new Error('column y does not exist'), { code: '42703' }))).toBe(false);
    expect(svc.isConnectionClassError(new Error('query planner internal failure'))).toBe(false);
  });

  test('classifyDomainError 分类锚点', () => {
    const e42 = Object.assign(new Error('relation x does not exist'), { code: '42P01' });
    const e42703 = Object.assign(new Error('column y does not exist'), { code: '42703' });
    expect(svc.classifyDomainError(e42)).toEqual(
      expect.objectContaining({ status: 'schema_missing', reason: 'TABLE_MISSING' }),
    );
    expect(svc.classifyDomainError(e42703)).toEqual(
      expect.objectContaining({ status: 'schema_missing', reason: 'COLUMN_MISSING' }),
    );
    expect(svc.classifyDomainError(new Error('boom'))).toEqual(
      expect.objectContaining({ status: 'error', reason: 'UNEXPECTED_DB_ERROR' }),
    );
  });
});

describe('safetyOverviewService.summary — targets 域（复用 FIX-01 契约）', () => {
  test('无生效版本（getConfirmedTargetsForYear→null）→ unconfigured，不伪造目标值', async () => {
    mockQuery(defaultDispatch());
    const origQuery = pool.query.getMockImplementation();
    pool.query.mockImplementation(async (sql, params) => {
      if (/FROM hse_target_contracts\s*\n?\s*WHERE is_deleted=false AND status='signed'/i.test(sql)) {
        return { rows: [] };
      }
      return origQuery(sql, params);
    });
    const r = await svc.summary({ year: 2026 });
    const t = r.payload.domains.targets;
    expect(t.status).toBe('ok');
    expect(t.targetStatus).toBe('unconfigured');
    expect(t.version).toBeNull();
    expect(t.indicators).toEqual([]);
    expect(r.payload.integrity.domainsOk).toBe(9);
  });

  test('有生效版本 → configured，指标含 targetValue（来自配置值，非默认值）', async () => {
    mockQuery(defaultDispatch());
    const origQuery = pool.query.getMockImplementation();
    pool.query.mockImplementation(async (sql, params) => {
      if (/FROM hse_target_contracts\s*\n?\s*WHERE is_deleted=false AND status='signed'/i.test(sql)) {
        return { rows: [{ id: '9', contract_no: 'TV-2026-000009', title: '2026年度目标责任书', version: '1.0', status: 'signed', contract_type: 'company_level', period_year: 2026, org_unit_id: null, department: null, township: null, effective_date: '2026-03-01', created_at: new Date() }] };
      }
      if (/FROM hse_target_contract_indicators/i.test(sql)) {
        return { rows: [{ indicator_key: 'violationCount', indicator_name: '三违次数', target_value: '30', target_unit: '次', category: '行为安全', description: null }] };
      }
      return origQuery(sql, params);
    });
    const r = await svc.summary({ year: 2026 });
    const t = r.payload.domains.targets;
    expect(t.targetStatus).toBe('configured');
    expect(t.version.contractNo).toBe('TV-2026-000009');
    expect(t.indicators[0]).toEqual(
      expect.objectContaining({ key: 'violationCount', targetValue: 30 }),
    );
  });
});

describe('safetyOverviewService.summary — org 域（分层展示）', () => {
  test('org_type 分层 + parentId Number 转换 + 空值防御', async () => {
    mockQuery(defaultDispatch());
    const r = await svc.summary({ year: 2026 });
    const o = r.payload.domains.org;
    expect(o.status).toBe('ok');
    expect(o.counts).toEqual({ company: 1, department: 7 });
    expect(o.units[0]).toEqual(
      expect.objectContaining({ id: 1, name: '宁津项目公司', type: 'company', parentId: null }),
    );
    expect(o.units[1]).toEqual(
      expect.objectContaining({ id: 3, name: '安环管理部', type: 'department', parentId: 1 }),
    );
    expect(typeof o.units[1].parentId).toBe('number');
    expect(typeof o.units[0].id).toBe('number');
  });
});

describe('safetyOverviewController — respond 契约（先 await 再解释）', () => {
  function mockRes() {
    return { json: jest.fn((x) => x) };
  }

  test('service 描述符 → success envelope（code 0）', async () => {
    mockQuery(defaultDispatch());
    const res = mockRes();
    await ctl.summary({ query: { year: 2026 } }, res);
    const body = res.json.mock.calls[0][0];
    expect(body.code).toBe(0);
    expect(body.success).toBe(true);
    expect(body.data.domains.hazard.status).toBe('ok');
  });

  test('service 抛错 → controller catch → error(-1)（不落 success(null) 假成功）', async () => {
    const spy = jest.spyOn(svc, 'summary').mockRejectedValueOnce(new Error('boom'));
    const res = mockRes();
    await ctl.summary({ query: { year: 2026 } }, res);
    const body = res.json.mock.calls[0][0];
    expect(body.code).toBe(-1);
    expect(body.success).toBe(false);
    expect(body.data).toBeNull();
    spy.mockRestore();
  });

  test('FIX-01 WP-02：整体断连描述符 → 透传 reason/probe/affectedDomains（稳定可识别语义）', async () => {
    const descriptor = {
      __t: 'json',
      error: {
        code: -1,
        message: '数据库整体不可用：安全总览拒绝返回统计数据（不返回占位数据、不返回全 0 假正常）',
        reason: 'DATABASE_UNAVAILABLE',
        probe: { reason: 'RUNTIME_DISCONNECT', message: 'x', probeLatencyMs: 3 },
        affectedDomains: ['violation'],
      },
    };
    const spy = jest.spyOn(svc, 'summary').mockResolvedValueOnce(descriptor);
    const res = mockRes();
    await ctl.summary({ query: { year: 2026 } }, res);
    const body = res.json.mock.calls[0][0];
    expect(body.code).toBe(-1);
    expect(body.success).toBe(false);
    expect(body.reason).toBe('DATABASE_UNAVAILABLE');
    expect(body.probe).toEqual(expect.objectContaining({ reason: 'RUNTIME_DISCONNECT' }));
    expect(body.affectedDomains).toEqual(['violation']);
    spy.mockRestore();
  });
});
