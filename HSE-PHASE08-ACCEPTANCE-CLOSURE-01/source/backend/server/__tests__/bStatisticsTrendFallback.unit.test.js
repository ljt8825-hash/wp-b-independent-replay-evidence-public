/**
 * HSE-CORE-FIVE-ACCEPTANCE-GAPS-CLOSURE-01 / B 线 · 统计趋势与降级路径
 *
 * 证据类型：真实 service 调用 + 真实 Express 路由（supertest）+ mock pool。
 * 不连数据库、不执行任何 DDL/DML。
 *
 * 核心证明：
 *   1. risk-trend / rectification-trend 不再读取 hse_statistics_* 快照；
 *   2. 查询异常返回 unavailable（不返回 0 或静态演示数据）；
 *   3. ranking 走 hse_tasks 且受组织范围约束；
 *   4. Dashboard /trend 与 /metrics 同源组织范围，异常显式 unavailable；
 *   5. /overview 辅助区块失败时 available=false，不以 0 冒充。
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
const statisticsTrust = require('../services/statisticsTrustService');

const UA = { id: 501, username: 'b_ua', role: 'production' };
const ADMIN = { id: 1, username: 'admin', role: 'admin' };

let allSql = [];
let state;
let appStats;
let appDashboard;

function ok(rows = [], rowCount = rows.length) {
  return { rows, rowCount };
}

function dispatch(sql, params) {
  const s = String(sql);
  if (state.failOn && state.failOn.test(s)) return Promise.reject(new Error('injected-db-failure'));

  // 身份链
  if (/FROM public\.users WHERE id/i.test(s)) {
    return ok([{ employee_id: 6601, is_active: true }]);
  }
  if (/WITH RECURSIVE sub/i.test(s)) return ok([{ id: 4 }]);
  if (/SELECT DISTINCT org_unit_id\s+FROM employee_assignment/i.test(s)) return ok([{ org_unit_id: 4 }]);

  if (/FROM risk_sources/i.test(s)) {
    return ok([
      { date: '2026-10-01', high_risk_count: 2, medium_risk_count: 3, low_risk_count: 5 },
      { date: '2026-11-01', high_risk_count: 1, medium_risk_count: 4, low_risk_count: 6 },
    ]);
  }
  if (/FROM hse_rectifications/i.test(s)) {
    return ok([
      { date: '2026-10-01', rectification_total: 10, rectification_done: 6, rectification_rate: 60 },
      { date: '2026-11-01', rectification_total: 8, rectification_done: 8, rectification_rate: 100 },
    ]);
  }
  if (/FROM hse_tasks t/i.test(s)) {
    return ok([{ person_id: 1, person_name: '张三', task_total: 4, task_completed: 3, task_overdue: 1, completion_rate: 75, performance_score: 87.5 }]);
  }
  // 五域统计
  if (/FROM hazards|FROM violation_records|FROM accidents|FROM training_records|FROM inspection_record/i.test(s)) {
    if (/COUNT\(\*\) FILTER \(WHERE is_hazard_detected/i.test(s)) return ok([{ hazard_detected: 0 }]);
    return ok([{ total: 0, closed: 0, processing: 0, pending_review: 0, discovered: 0, overdue: 0, expiring: 0, expired: 0 }]);
  }
  // Dashboard trend 按指标表
  if (/date_trunc\('(?:day|week|month)',\s*(?:hazard_date|accident_date|training_date|violation_date)\)/i.test(s)) {
    return ok([{ date: new Date('2026-11-01T00:00:00Z'), value: 3 }]);
  }
  return ok([]);
}

function buildApp(mountPath, router) {
  const a = express();
  a.use(express.json());
  a.use((req, _res, next) => { req.user = state.user; next(); });
  a.use(mountPath, router);
  return a;
}

beforeAll(() => {
  appStats = buildApp('/api/hse/statistics', require('../routes/hse-statistics'));
  appDashboard = buildApp('/api/dashboard', require('../routes/dashboard'));
});

beforeEach(() => {
  state = { user: UA, failOn: null };
  allSql = [];
  pool.query.mockReset();
  isConnected.mockReturnValue(true);
  pool.query.mockImplementation((sql, params) => {
    allSql.push({ sql: String(sql), params });
    return dispatch(sql, params);
  });
});

const hasSql = (re) => allSql.some((x) => re.test(x.sql));

describe('B1 风险趋势来源与降级', () => {
  test('risk-trend 走 risk_sources 业务台账，不再读 hse_statistics_*', async () => {
    const r = await request(appStats).get('/api/hse/statistics/risk-trend?period=monthly&count=2');
    expect(r.status).toBe(200);
    expect(r.body.data.source).toBe('risk_sources');
    expect(r.body.data.unavailable).toBe(false);
    expect(hasSql(/FROM risk_sources/i)).toBe(true);
    expect(hasSql(/hse_statistics_(daily|monthly|yearly)/i)).toBe(false);
  });

  test('风险趋势查询异常 → unavailable，不返回 0 冒充', async () => {
    state.failOn = /FROM risk_sources/i;
    const r = await request(appStats).get('/api/hse/statistics/risk-trend');
    expect(r.status).toBe(200);
    expect(r.body.data.unavailable).toBe(true);
    expect(r.body.data.reason).toBe('injected-db-failure');
    expect(r.body.data.data).toEqual([]);
  });

  test('受限角色查询风险趋势时 SQL 带组织范围', async () => {
    await request(appStats).get('/api/hse/statistics/risk-trend');
    const q = allSql.find((x) => /FROM risk_sources/i.test(x.sql));
    expect(q.sql).toMatch(/COALESCE\(responsible_dept_id, department_id\) = ANY\(\$\d+::bigint\[\]\)/);
    expect(q.params).toEqual(expect.arrayContaining([[4]]));
  });

  test('公司级角色不追加组织范围', async () => {
    state.user = ADMIN;
    await request(appStats).get('/api/hse/statistics/risk-trend');
    const q = allSql.find((x) => /FROM risk_sources/i.test(x.sql));
    expect(q.sql).not.toMatch(/responsible_dept_id, department_id\) = ANY/);
  });
});

describe('B2 整改趋势来源与降级', () => {
  test('rectification-trend 走 hse_rectifications；review 无来源时返回 null + reviewUnavailable', async () => {
    const r = await request(appStats).get('/api/hse/statistics/rectification-trend');
    expect(r.status).toBe(200);
    expect(r.body.data.source).toBe('hse_rectifications');
    expect(r.body.data.reviewUnavailable).toBe(true);
    expect(r.body.data.data.every((x) => x.review_total === null && x.review_passed === null)).toBe(true);
    expect(hasSql(/hse_statistics_(daily|monthly|yearly)/i)).toBe(false);
  });

  test('整改趋势查询异常 → unavailable', async () => {
    state.failOn = /FROM hse_rectifications/i;
    const r = await request(appStats).get('/api/hse/statistics/rectification-trend');
    expect(r.status).toBe(200);
    expect(r.body.data.unavailable).toBe(true);
    expect(r.body.data.data).toEqual([]);
  });
});

describe('B3 责任人排名', () => {
  test('ranking?type=person 走 hse_tasks 且带组织范围', async () => {
    const r = await request(appStats).get('/api/hse/statistics/ranking?type=person');
    expect(r.status).toBe(200);
    expect(r.body.data.source).toBeUndefined();
    expect(r.body.data.list.length).toBe(1);
    const q = allSql.find((x) => /FROM hse_tasks t/i.test(x.sql));
    expect(q.sql).toMatch(/t\.department_id = ANY\(\$\d+::bigint\[\]\)/);
  });

  test('排名查询异常 → unavailable，不 500', async () => {
    state.failOn = /FROM hse_tasks t/i;
    const r = await request(appStats).get('/api/hse/statistics/ranking?type=person');
    expect(r.status).toBe(200);
    expect(r.body.data.unavailable).toBe(true);
    expect(r.body.data.list).toEqual([]);
  });
});

describe('B4 Dashboard 趋势', () => {
  test('受限角色趋势 SQL 带组织范围；正常返回数据', async () => {
    const r = await request(appDashboard).get('/api/dashboard/trend?metricKey=hazards_total');
    expect(r.status).toBe(200);
    expect(r.body.data.restricted).toBe(true);
    expect(r.body.data.unavailable).toBe(false);
    const q = allSql.find((x) => /FROM hazards/i.test(x.sql));
    expect(q.sql).toMatch(/responsible_dept_id = ANY\(\$\d+::bigint\[\]\)/);
  });

  test('公司级角色趋势无组织条件', async () => {
    state.user = ADMIN;
    await request(appDashboard).get('/api/dashboard/trend?metricKey=hazards_total');
    const q = allSql.find((x) => /FROM hazards/i.test(x.sql));
    expect(q.sql).not.toMatch(/responsible_dept_id = ANY/);
  });

  test('趋势查询异常 → unavailable=true，不伪装为空趋势', async () => {
    state.failOn = /FROM hazards/i;
    const r = await request(appDashboard).get('/api/dashboard/trend?metricKey=hazards_total');
    expect(r.status).toBe(200);
    expect(r.body.data.unavailable).toBe(true);
    expect(r.body.data.reason).toBe('QUERY_FAILED');
    expect(r.body.data.data).toEqual([]);
  });
});

describe('B5 /overview 辅助区块降级', () => {
  test('风险区块查询失败 → available=false，返回 sections/降级标记', async () => {
    state.user = ADMIN;
    state.failOn = /FROM risk_sources/i;
    const r = await request(appStats).get('/api/hse/statistics/overview');
    expect(r.status).toBe(200);
    expect(r.body.data.risks.available).toBe(false);
    expect(r.body.data.risks.reason).toBe('QUERY_FAILED');
    expect(r.body.data.sections.risksAvailable).toBe(false);
  });

  test('全部辅助区块正常 → available=true', async () => {
    state.user = ADMIN;
    const r = await request(appStats).get('/api/hse/statistics/overview');
    expect(r.status).toBe(200);
    expect(r.body.data.sections).toEqual({
      tasksAvailable: true, risksAvailable: true, rectificationsAvailable: true,
    });
  });
});

describe('B0 服务层兜底（无组织绑定）', () => {
  test('resolveStatisticsScope 失败 → 趋势 unavailable fail-closed', async () => {
    pool.query.mockImplementation((sql, params) => {
      const s = String(sql);
      allSql.push({ sql: s, params });
      if (/FROM public\.users WHERE id/i.test(s)) return Promise.resolve(ok([{ employee_id: null, is_active: true }]));
      return Promise.resolve(ok([]));
    });
    const result = await statisticsTrust.getRiskTrend(UA, {});
    expect(result.restricted).toBe(true);
    expect(result.unavailable).toBe(true);
    expect(result.data).toEqual([]);
  });
});
