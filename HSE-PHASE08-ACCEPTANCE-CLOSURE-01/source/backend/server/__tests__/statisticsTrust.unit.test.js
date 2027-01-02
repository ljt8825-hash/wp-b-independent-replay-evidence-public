/**
 * W1 统计口径统一单元测试（statisticsTrustService）
 *
 * 覆盖：
 *  A. 五域 SQL 来源表正确（hazards / violation_records / accidents / training_records / inspection_record）
 *  B. 组织范围注入（受限角色 = ANY(orgUnitIds)，公司级角色不注入）
 *  C. 禁止出现 hse_events / sanwei_violations
 *  D. 空数据返回 0（不是不可用）
 *  E. 受限角色组织范围解析失败 → fail-closed（unavailable，不查业务表）
 *  F. 趋势/部门排名同样基于业务台账
 *
 * 全部 mock config/db，零真实连接。
 */
jest.mock('../config/db', () => ({
  pool: { query: jest.fn() },
  isConnected: jest.fn(() => true),
  testConnection: jest.fn(),
}));

const db = require('../config/db');
const { pool } = db;
const trust = require('../services/statisticsTrustService');
const vocab = require('../services/hazardStatusVocab');

const ADMIN = { id: 1, role: 'admin' };
const PRODUCTION = { id: 9, role: 'production' };

const ZERO_ROW = {
  total: '0',
  closed: '0',
  processing: '0',
  pending_review: '0',
  discovered: '0',
  overdue: '0',
  expiring: '0',
  expired: '0',
};

function installDispatcher(options = {}) {
  const {
    userRows = [{ employee_id: 77, is_active: true }],
    assignmentRows = [{ org_unit_id: 10 }],
    subtreeRows = [{ id: 10 }, { id: 11 }],
    domainRow = ZERO_ROW,
  } = options;

  pool.query.mockImplementation(async (sql) => {
    const s = String(sql);
    if (s.includes('FROM public.users')) return { rows: userRows };
    if (s.includes('WITH RECURSIVE sub AS')) return { rows: subtreeRows };
    if (s.includes('FROM employee_assignment') && !s.includes('ea.')) return { rows: assignmentRows };
    if (s.includes('is_hazard_detected IS TRUE')) return { rows: [{ hazard_detected: 0 }] };
    if (s.includes('COUNT(*)::int AS total')) return { rows: [domainRow] };
    return { rows: [] };
  });
}

function sqlCalls() {
  return pool.query.mock.calls.map((c) => String(c[0]));
}

beforeEach(() => {
  pool.query.mockReset();
  db.isConnected.mockReset();
  db.isConnected.mockReturnValue(true);
});

describe('A. 五域来源表正确，且不出现 hse_events / sanwei_violations', () => {
  const cases = [
    ['hazards', 'FROM hazards'],
    ['violations', 'FROM violation_records'],
    ['accidents', 'FROM accidents'],
    ['trainings', 'FROM training_records'],
    ['inspections', 'FROM inspection_record'],
  ];

  test.each(cases)('%s → %s', async (domain, fromClause) => {
    installDispatcher();
    const result = await trust.getDomainStatistics(domain, ADMIN);
    const calls = sqlCalls();
    expect(calls.some((s) => s.includes(fromClause))).toBe(true);
    expect(calls.every((s) => !s.includes('hse_events'))).toBe(true);
    expect(calls.every((s) => !s.includes('sanwei_violations'))).toBe(true);
    expect(result.unavailable).toBe(false);
    expect(result.domain).toBe(domain);
  });
});

describe('B. 组织范围注入', () => {
  test('受限角色：hazards 注入 responsible_dept_id = ANY(orgUnitIds)', async () => {
    installDispatcher();
    await trust.getDomainStatistics('hazards', PRODUCTION);
    const sql = sqlCalls().find((s) => s.includes('FROM hazards'));
    expect(sql).toContain('responsible_dept_id = ANY($');
    const call = pool.query.mock.calls.find((c) => String(c[0]).includes('FROM hazards'));
    expect(call[1]).toEqual(expect.arrayContaining([[10, 11]]));
  });

  test('受限角色：violations 经 violator_id/inspector_id 关联组织', async () => {
    installDispatcher();
    await trust.getDomainStatistics('violations', PRODUCTION);
    const sql = sqlCalls().find((s) => s.includes('FROM violation_records'));
    expect(sql).toContain('ea.employee_id IN (violation_records.violator_id, violation_records.inspector_id)');
    expect(sql).toContain('ea.org_unit_id = ANY($');
  });

  test('受限角色：accidents 注入 party_dept_id / responsibility_team_id', async () => {
    installDispatcher();
    await trust.getDomainStatistics('accidents', PRODUCTION);
    const sql = sqlCalls().find((s) => s.includes('FROM accidents'));
    expect(sql).toContain('party_dept_id = ANY($');
    expect(sql).toContain('responsibility_team_id = ANY($');
  });

  test('受限角色：trainings 注入 dept_id；inspections 经 employee_id 关联组织', async () => {
    installDispatcher();
    await trust.getDomainStatistics('trainings', PRODUCTION);
    await trust.getDomainStatistics('inspections', PRODUCTION);
    const trainingSql = sqlCalls().find((s) => s.includes('FROM training_records'));
    const inspectionSql = sqlCalls().find((s) => s.includes('FROM inspection_record'));
    expect(trainingSql).toContain('dept_id = ANY($');
    expect(inspectionSql).toContain('ea.employee_id = inspection_record.employee_id');
  });

  test('公司级角色（admin）不注入组织列条件', async () => {
    installDispatcher();
    await trust.getDomainStatistics('hazards', ADMIN);
    const sql = sqlCalls().find((s) => s.includes('FROM hazards'));
    expect(sql).not.toContain('responsible_dept_id = ANY');
  });

  test('公司级角色集合包含 admin/hse_manager/system_admin/group_admin/general_manager', () => {
    expect(trust.COMPANY_LEVEL_ROLES).toEqual(
      expect.arrayContaining(['admin', 'hse_manager', 'system_admin', 'group_admin', 'general_manager'])
    );
  });
});

describe('C. 空数据 / 状态口径', () => {
  test('空数据返回真实 0，不是 unavailable', async () => {
    installDispatcher();
    const r = await trust.getDomainStatistics('hazards', ADMIN);
    expect(r.total).toBe(0);
    expect(r.closed).toBe(0);
    expect(r.processing).toBe(0);
    expect(r.pending_review).toBe(0);
    expect(r.unknown).toBe(0);
    expect(r.unavailable).toBe(false);
  });

  test('隐患状态词表与 hazardStatusVocab 同源（closed 含历史兼容值）', () => {
    expect(trust.STATUS_VOCAB.hazards.closed).toEqual(vocab.statusValuesOf(vocab.HAZARD_STATUS.CLOSED));
    expect(trust.STATUS_VOCAB.hazards.closed).toEqual(
      expect.arrayContaining(['closed', '已完成', '已整改', '已验收', '已关闭', 'completed'])
    );
    expect(trust.STATUS_VOCAB.hazards.processing).toEqual(
      expect.arrayContaining(['processing', '处理中', '整改中'])
    );
  });

  test('状态分桶互斥：unknown = total - 四态桶', async () => {
    installDispatcher({
      domainRow: { total: '10', closed: '4', processing: '2', pending_review: '1', discovered: '1', overdue: '0' },
    });
    const r = await trust.getDomainStatistics('hazards', ADMIN);
    expect(r.closed + r.processing + r.pending_review + r.discovered).toBe(8);
    expect(r.unknown).toBe(2);
  });
});

describe('D. 受限角色 fail-closed', () => {
  test('用户未绑定员工身份 → unavailable，且不查询业务台账', async () => {
    installDispatcher({ userRows: [{ employee_id: null, is_active: true }] });
    const r = await trust.getDomainStatistics('hazards', PRODUCTION);
    expect(r.total).toBe(0);
    expect(r.restricted).toBe(true);
    expect(r.unavailable).toBe(true);
    expect(r.reason).toBeTruthy();
    expect(sqlCalls().some((s) => s.includes('FROM hazards'))).toBe(false);
  });

  test('无在职组织归属 → unavailable', async () => {
    installDispatcher({ assignmentRows: [] });
    const r = await trust.getDomainStatistics('violations', PRODUCTION);
    expect(r.unavailable).toBe(true);
    expect(r.total).toBe(0);
    expect(sqlCalls().some((s) => s.includes('FROM violation_records'))).toBe(false);
  });

  test('多域总览：受限角色解析失败时五域全部 unavailable', async () => {
    installDispatcher({ userRows: [] });
    const r = await trust.getStatisticsOverview(PRODUCTION);
    expect(r.unavailable).toBe(true);
    expect(Object.keys(r.domains)).toEqual(trust.DOMAINS);
    for (const d of trust.DOMAINS) {
      expect(r.domains[d].unavailable).toBe(true);
      expect(r.domains[d].total).toBe(0);
    }
  });

  test('DB 离线：degraded + 五域 unavailable', async () => {
    db.isConnected.mockReturnValue(false);
    const r = await trust.getStatisticsOverview(ADMIN);
    expect(r.degraded).toBe(true);
    expect(r.unavailable).toBe(true);
    for (const d of trust.DOMAINS) {
      expect(r.domains[d].unavailable).toBe(true);
      expect(r.domains[d].total).toBe(0);
    }
  });
});

describe('E. 趋势 / 部门排名基于业务台账', () => {
  test('趋势 SQL 使用业务台账，不读 hse_events / hse_statistics_*', async () => {
    installDispatcher();
    pool.query.mockResolvedValue({ rows: [] });
    const r = await trust.getStatisticsTrend(ADMIN, { period: 'monthly', count: 6 });
    const sql = sqlCalls().find((s) => s.includes('WITH buckets'));
    expect(sql).toBeDefined();
    expect(sql).toContain('FROM hazards');
    expect(sql).toContain('FROM violation_records');
    expect(sql).toContain('FROM accidents');
    expect(sql).toContain('FROM training_records');
    expect(sql).not.toContain('hse_events');
    expect(sql).not.toContain('hse_statistics_');
    expect(r.unavailable).toBe(false);
  });

  test('部门排名 SQL 不 JOIN hse_events', async () => {
    installDispatcher();
    pool.query.mockResolvedValue({ rows: [] });
    const r = await trust.getDepartmentRanking(ADMIN, {});
    const sql = sqlCalls().find((s) => s.includes('FROM hse_org_unit'));
    expect(sql).toBeDefined();
    expect(sql).not.toContain('hse_events');
    expect(sql).toContain('FROM hazards');
    expect(sql).toContain('FROM violation_records');
    expect(r.unavailable).toBe(false);
  });
});
