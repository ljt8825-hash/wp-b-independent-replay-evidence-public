'use strict';

const path = require('path');
const { audit, collectExpressV1Routes } = require('../scripts/audit-miniprogram-mobile-calls.cjs');

describe('Sprint-07 集成交付：小程序移动端 API 路由覆盖审计', () => {
  const repoRoot = path.resolve(__dirname, '..', '..');

  test('Express v1 路由清单从源码解析，覆盖小程序全部 v1 调用且无旧非 v1 调用', () => {
    const routes = collectExpressV1Routes(repoRoot);
    expect(routes.length).toBeGreaterThanOrEqual(30);
    expect(routes.some((r) => r.method === 'GET' && r.path === '/api/mobile/v1/me')).toBe(true);
    expect(routes.some((r) => r.method === 'POST' && r.path === '/api/mobile/v1/hazard/submit')).toBe(true);

    const report = audit(repoRoot);
    expect(report.non_v1_call_lines).toBe(0);
    expect(report.distinct_non_v1_paths).toBe(0);
    expect(report.distinct_v1_paths).toBeGreaterThanOrEqual(30);
    expect(report.v1_paths_unmatched).toEqual([]);
    expect(report.v1_endpoints.every((e) => e.mounted === true && e.matched_routes.length > 0)).toBe(true);
    expect(report.cutover_ready).toBe(true);
  });
});