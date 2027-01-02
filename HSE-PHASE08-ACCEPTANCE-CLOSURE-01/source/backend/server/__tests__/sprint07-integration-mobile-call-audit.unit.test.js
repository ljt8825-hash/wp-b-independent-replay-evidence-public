'use strict';

const path = require('path');
const { audit, collectExpressV1Routes } = require('../scripts/audit-miniprogram-mobile-calls.cjs');

describe('Sprint-07-FIX04：小程序移动端 API 真实契约审计（方法/路径/挂载/挂载链/参数位置/业务处理）', () => {
  const repoRoot = path.resolve(__dirname, '..', '..');

  test('真实仓库：全部小程序 v1 调用按方法+路径+挂载+业务处理+参数位置匹配，无旧非 v1 调用', () => {
    const routes = collectExpressV1Routes(repoRoot);
    expect(routes.length).toBeGreaterThanOrEqual(30);
    expect(routes.some((r) => r.method === 'GET' && r.path === '/api/mobile/v1/me')).toBe(true);
    expect(routes.some((r) => r.method === 'POST' && r.path === '/api/mobile/v1/hazard/submit')).toBe(true);
    expect(routes.some((r) => r.method === 'POST' && r.path === '/api/mobile/v1/attachments')).toBe(true);
    expect(routes.some((r) => r.method === 'GET' && r.path === '/api/mobile/v1/attachments/:id/url')).toBe(true);

    const report = audit(repoRoot);
    expect(report.schema).toBe('hse.miniprogram-mobile-contract-audit.v4');
    expect(report.non_v1_call_lines).toBe(0);
    expect(report.distinct_non_v1_paths).toBe(0);
    expect(report.v1_call_lines).toBeGreaterThanOrEqual(50);
    expect(report.distinct_v1_paths).toBeGreaterThanOrEqual(30);
    expect(report.v1_paths_unmatched).toEqual([]);
    expect(report.contract_violations).toEqual([]);
    expect(report.interface_mapping.every((r) => r.mounted === true && r.business_handler === true && r.auth_ok === true)).toBe(true);
    expect(report.call_mappings.every((c) => c.matched === true && c.mismatches.length === 0)).toBe(true);
    expect(report.call_mappings.some((c) => c.method === 'POST' && c.pathname === '/api/mobile/v1/attachments' && c.multipart === true && c.body_keys.includes('file'))).toBe(true);
    expect(report.call_mappings.some((c) => c.method === 'GET' && c.pathname === '/api/mobile/v1/attachments/:id/url')).toBe(true);
    // FIX05 强化：hazard/review 客户端 action 已被服务端真实消费，不再有未消费业务参数告警；
    // 全部业务参数消费与动态路径参数映射必须无告警/无未解决业务问题。
    const reviewCall = report.call_mappings.find((c) => c.method === 'POST' && c.pathname === '/api/mobile/v1/hazard/review');
    expect(reviewCall).toBeTruthy();
    expect(reviewCall.service_fields_consumed).toContain('action');
    expect(reviewCall.mismatches).toEqual([]);
    expect(report.parameter_warnings).toEqual([]);
    expect(report.unresolved_business_issues).toEqual([]);
    expect(report.cutover_ready).toBe(true);
  });
});