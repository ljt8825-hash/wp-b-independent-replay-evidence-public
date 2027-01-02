'use strict';

const path = require('path');
const { audit, ALLOWED_PRODUCTION_WRITERS, LEGACY_RUNTIME_ENTRY } = require('../scripts/audit-feishu-write-paths.cjs');

describe('飞书写入入口治理静态审计', () => {
  const report = audit(path.resolve(__dirname, '..', '..'));

  test('所有命中入口均已分类，无未分类运行时代码', () => {
    expect(report.unclassified_runtime_count).toBe(0);
    expect(report.finding_count).toBeGreaterThan(0);
  });

  test('服务端唯一允许的业务写入者为 Outbox Worker 适配器 feishuBitableClient', () => {
    const runtimeServer = report.findings.filter((f) => f.path.startsWith('server/') && !f.path.startsWith('server/__tests__/'));
    expect(runtimeServer.map((f) => f.path).sort()).toEqual([...ALLOWED_PRODUCTION_WRITERS].sort());
    expect(runtimeServer[0].category).toBe('allowed_production_outbox_writer');
  });

  test('旧 Cloudflare Worker 直接写飞书入口被显式标记为切换前阻断项', () => {
    const legacy = report.findings.find((f) => f.path === LEGACY_RUNTIME_ENTRY);
    expect(legacy).toBeDefined();
    expect(legacy.category).toBe('legacy_runtime_direct_writer');
    expect(report.production_ready).toBe(false);
    expect(report.cutover_blockers.some((x) => x.includes('旧 Cloudflare Worker'))).toBe(true);
  });
});