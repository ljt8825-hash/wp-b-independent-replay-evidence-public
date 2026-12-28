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
    expect(report.schema).toBe('hse.miniprogram-mobile-contract-audit.v3');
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
    // 完整核对请求体：小程序发送但 Express Service 未读取的字段必须显式记录为告警，而不是静默忽略
    expect(report.parameter_warnings.some((w) => w.pathname === '/api/mobile/v1/hazard/review' && w.warnings.includes('unused_body_parameter:action'))).toBe(true);
    expect(report.cutover_ready).toBe(true);
  });
});