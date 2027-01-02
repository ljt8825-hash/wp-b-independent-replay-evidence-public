/**
 * FIXUP01 WP-B：契约审计 cutover_ready 门禁修复专项测试。
 * 证明：存在迁移矩阵中未解决的必需业务路由缺口时，即使小程序调用全部匹配，也不得返回 cutover_ready=true。
 */
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { audit } = require('../scripts/audit-miniprogram-mobile-calls.cjs');

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const tmpRoots = [];
afterAll(() => {
  for (const dir of tmpRoots) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch (_) { /* ignore */ }
  }
});

function writeFile(root, rel, content) {
  const full = path.join(root, rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content, 'utf8');
}

function makeFixtureWithMatrix(matrix) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hse-fixup01-audit-'));
  tmpRoots.push(root);
  writeFile(root, 'server/app.js', "const app = require('express')();\napp.use('/api', authMiddleware);\napp.use('/api/mobile/v1', require('./routes/mobileV1'));\nmodule.exports = app;\n");
  writeFile(root, 'server/routes/mobileV1.js', "const express = require('express');\nconst router = express.Router();\nrouter.use(mobileAuthGuard);\nrouter.use('/legacy', require('./mobileV1Legacy'));\nmodule.exports = router;\n");
  writeFile(root, 'server/routes/mobileV1Legacy.js', [
    "const express = require('express');",
    "const router = express.Router();",
    "const svc = require('../services/mobileV1OpsService');",
    "function wrap(fn) { return (req, res) => { const out = fn(req); res.json(out); }; }",
    "function getDb() { throw new Error('db-stub'); }",
    "function actor(req) { return req.actor || req.user || {}; }",
    "router.get('/files/:id/url', wrap((req, q) => svc.getFile(getDb(), actor(req), req.params.id)));",
    'module.exports = router;',
  ].join('\n'));
  writeFile(root, 'server/services/mobileV1OpsService.js',
    "async function getFile(db, actor, payload = {}) { const rid = payload; const r = await db.query('select * from t where id=$1', [rid]); return { ok: true, r }; }\n");
  writeFile(root, 'miniprogram/miniprogram/pages/test/test.ts',
    "export async function f(id: string){ return apiGet('/api/mobile/v1/legacy/files/' + encodeURIComponent(id) + '/url'); }\n");
  if (matrix !== undefined) {
    writeFile(root, 'server/config/legacyToV1MigrationMatrix.json', JSON.stringify(matrix, null, 2));
  }
  return root;
}

function matrixWith(entryOverrides = {}, summaryOverrides = {}) {
  const entry = {
    id: 'activity-void',
    domain: 'activity',
    action: 'void',
    legacyPath: '/api/mobile/training/submit',
    v1Method: 'POST',
    v1Path: '/api/mobile/v1/activities/:id/void',
    v1Exists: false,
    targetRouteIsProposal: true,
    mappingStatus: 'LEGACY_UNMOUNTED_V1_MISSING',
    ...entryOverrides,
  };
  return {
    routes: [entry],
    summary: {
      total: 1,
      v1Available: entry.v1Exists === true ? 1 : 0,
      v1Missing: entry.v1Exists === true ? 0 : 1,
      ...summaryOverrides,
    },
  };
}

describe('FIXUP01 WP-B 契约审计 cutover_ready 与迁移矩阵缺口门禁', () => {
  test('矩阵存在未解决必需业务路由缺口（v1Exists=false / 提议路径 / 非 V1_AVAILABLE）→ cutover_ready=false 且列明缺口', () => {
    const root = makeFixtureWithMatrix(matrixWith());
    const report = audit(root);
    // 小程序侧调用本身完全匹配
    expect(report.call_mappings.every((m) => m.matched)).toBe(true);
    expect(report.unresolved_business_issues).toEqual([]);
    expect(report.migration_matrix_found).toBe(true);
    expect(report.migration_matrix_ok).toBe(false);
    expect(report.migration_matrix_gaps).toEqual([
      expect.objectContaining({
        id: 'activity-void',
        legacyPath: '/api/mobile/training/submit',
        v1Path: '/api/mobile/v1/activities/:id/void',
        mappingStatus: 'LEGACY_UNMOUNTED_V1_MISSING',
      }),
    ]);
    expect(report.cutover_ready).toBe(false);
  });

  test('仅 v1Exists=true 但 targetRouteIsProposal 仍为 true 或 mappingStatus 非 V1_AVAILABLE → 仍阻断', () => {
    const r1 = audit(makeFixtureWithMatrix(matrixWith({ v1Exists: true, targetRouteIsProposal: true, mappingStatus: 'V1_AVAILABLE' })));
    expect(r1.migration_matrix_gaps.length).toBe(1);
    expect(r1.cutover_ready).toBe(false);
    const r2 = audit(makeFixtureWithMatrix(matrixWith({ v1Exists: true, targetRouteIsProposal: false, mappingStatus: 'LEGACY_UNMOUNTED_V1_MISSING' })));
    expect(r2.migration_matrix_gaps.length).toBe(1);
    expect(r2.cutover_ready).toBe(false);
  });

  test('矩阵缺口全部解决且 summary 一致 → cutover_ready=true；summary 不一致仍 fail-closed', () => {
    const okMatrix = matrixWith({ v1Exists: true, targetRouteIsProposal: false, mappingStatus: 'V1_AVAILABLE' });
    const okReport = audit(makeFixtureWithMatrix(okMatrix));
    expect(okReport.migration_matrix_ok).toBe(true);
    expect(okReport.migration_matrix_gaps).toEqual([]);
    expect(okReport.migration_matrix_v1_available).toBe(1);
    expect(okReport.migration_matrix_v1_missing).toBe(0);
    expect(okReport.cutover_ready).toBe(true);

    const badSummary = matrixWith({ v1Exists: true, targetRouteIsProposal: false, mappingStatus: 'V1_AVAILABLE' }, { v1Available: 0, v1Missing: 1 });
    const badReport = audit(makeFixtureWithMatrix(badSummary));
    expect(badReport.migration_matrix_consistency_issues.length).toBeGreaterThan(0);
    expect(badReport.cutover_ready).toBe(false);
  });

  test('真实仓库：activity-void 已挂载且矩阵 24/24 V1_AVAILABLE，无缺口，cutover_ready=true', () => {
    const report = audit(REPO_ROOT);
    expect(report.schema).toBe('hse.miniprogram-mobile-contract-audit.v4');
    expect(report.migration_matrix_found).toBe(true);
    expect(report.migration_matrix_total).toBe(24);
    expect(report.migration_matrix_v1_available).toBe(24);
    expect(report.migration_matrix_v1_missing).toBe(0);
    expect(report.migration_matrix_gaps).toEqual([]);
    expect(report.migration_matrix_consistency_issues).toEqual([]);
    expect(report.existing_express_v1_routes).toContain('POST /api/mobile/v1/activities/:id/void');
    expect(report.non_v1_call_lines).toBe(0);
    expect(report.unmatched_calls).toEqual([]);
    expect(report.unresolved_business_issues).toEqual([]);
    expect(report.migration_matrix_ok).toBe(true);
    expect(report.cutover_ready).toBe(true);
  });
});