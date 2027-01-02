'use strict';

/**
 * Jest 收集集合去重与精确集合门禁（unit / integration / r03-pg）。
 *
 * 只用 --listTests 收集文件清单，绝不执行测试、绝不传 --passWithNoTests。
 * 用法：
 *   node scripts/check-jest-collection.cjs [--json-out <report.json>] [--suite unit|integration|r03-pg] [--strict-unit-124]
 *
 * 说明：b40 基线 unit 白名单为 124 个 *.unit.test.js；P1-05 按授权新增 test-governance-config.unit.test.js
 * 以及后续并行任务新增的 *.unit.test.js 也属于合法 unit 测试。默认门禁精确断言：
 *   - 基线 124 个 unit 文件 100% 全部仍在 unit 收集中（一个不少）；
 *   - 实际 unit 集合与 jest.config.js 规则动态计算的期望集合完全相等，0 个 r03-pg，全部 .unit.test.js；
 *   - 另报告 unitTotalCollected 与 unitBaseline124Exact（--strict-unit-124 可强制总数恰为 124）。
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const Module = require('module');

const SERVER_DIR = path.resolve(__dirname, '..');
const JEST_BIN = path.join(SERVER_DIR, 'node_modules', 'jest', 'bin', 'jest.js');

function ensureNodePath(env = process.env) {
  const nm = path.join(SERVER_DIR, 'node_modules');
  const realNm = fs.existsSync(nm) ? fs.realpathSync(nm) : nm;
  const parts = [...new Set([nm, realNm, env.NODE_PATH].filter(Boolean))];
  env.NODE_PATH = parts.join(path.delimiter);
  if (env === process.env) Module._initPaths();
  return env;
}

ensureNodePath(process.env);
const picomatch = require('picomatch');

const R03_PG_FILES = [
  '__tests__/r03-pg/r03Closure.integration.test.js',
  '__tests__/r03-pg/r03Core.integration.test.js',
  '__tests__/r03-pg/r03Fix01.integration.test.js',
  '__tests__/r03-pg/r03Fix02.integration.test.js',
  '__tests__/r03-pg/r04-t0a-logout-revoke.integration.test.js',
  '__tests__/r03-pg/r04-t0b-gap1-failclosed-pg.integration.test.js',
  '__tests__/r03-pg/r04-t0b-int-fix01-e2e.test.js',
  '__tests__/r03-pg/r04-t0b-pkg1-pg-write.test.js',
  '__tests__/r03-pg/r04-t0b-pkg2-outbox-runtime.test.js',
  '__tests__/r03-pg/r04-t0b-pkg3-pg.integration.test.js',
  '__tests__/r03-pg/r04-t0b-pkg4-attachment-gc.test.js',
  '__tests__/r03-pg/r04-t3-schema-status.integration.test.js',
  '__tests__/r03-pg/r04-t5-reconcile-cli.integration.test.js',
];

const EXPECTED_R03_PG_CASE_COUNTS = {
  '__tests__/r03-pg/r03Closure.integration.test.js': 14,
  '__tests__/r03-pg/r03Core.integration.test.js': 15,
  '__tests__/r03-pg/r03Fix01.integration.test.js': 11,
  '__tests__/r03-pg/r03Fix02.integration.test.js': 4,
  '__tests__/r03-pg/r04-t0a-logout-revoke.integration.test.js': 2,
  '__tests__/r03-pg/r04-t0b-gap1-failclosed-pg.integration.test.js': 3,
  '__tests__/r03-pg/r04-t0b-int-fix01-e2e.test.js': 7,
  '__tests__/r03-pg/r04-t0b-pkg1-pg-write.test.js': 8,
  '__tests__/r03-pg/r04-t0b-pkg2-outbox-runtime.test.js': 13,
  '__tests__/r03-pg/r04-t0b-pkg3-pg.integration.test.js': 7,
  '__tests__/r03-pg/r04-t0b-pkg4-attachment-gc.test.js': 6,
  '__tests__/r03-pg/r04-t3-schema-status.integration.test.js': 3,
  '__tests__/r03-pg/r04-t5-reconcile-cli.integration.test.js': 5,
};

const BASELINE_UNIT_SUITES = [
  '__tests__/aOrgIsolationClosure.unit.test.js',
  '__tests__/accidentBusinessClosure.unit.test.js',
  '__tests__/accidentCloseMemory02.unit.test.js',
  '__tests__/accidentFix01.unit.test.js',
  '__tests__/accidentInvestigation02.unit.test.js',
  '__tests__/accidentInvestigationCloseGuard02.unit.test.js',
  '__tests__/accidentUsability03C.unit.test.js',
  '__tests__/alertsSchemaCapability.unit.test.js',
  '__tests__/alertsStateMachine.unit.test.js',
  '__tests__/assessmentTargetIntegration.unit.test.js',
  '__tests__/auth-gate.unit.test.js',
  '__tests__/bStatisticsTrendFallback.unit.test.js',
  '__tests__/finalFixAccidentWriteGate.unit.test.js',
  '__tests__/fireEquipmentDbPath.unit.test.js',
  '__tests__/fix01-attachment-authz.unit.test.js',
  '__tests__/fix01-employee-status.unit.test.js',
  '__tests__/fix01-idempotency-fingerprint.unit.test.js',
  '__tests__/fix01-upload-resource.unit.test.js',
  '__tests__/fix02-induction-and-st.unit.test.js',
  '__tests__/fix07-statistics-scope.unit.test.js',
  '__tests__/fix09-hazard-safe-closure.unit.test.js',
  '__tests__/hazard-ac-integration-contract.unit.test.js',
  '__tests__/hazard-edit-delete-boundary.unit.test.js',
  '__tests__/hazard-state-guard.unit.test.js',
  '__tests__/hazardOrgAttribution.unit.test.js',
  '__tests__/hazardResolvedMapping.unit.test.js',
  '__tests__/hazardTransitionAudit.unit.test.js',
  '__tests__/import-personnel-behavior.unit.test.js',
  '__tests__/inspection-production-boundary.unit.test.js',
  '__tests__/inspectionCenterService.fix03.unit.test.js',
  '__tests__/inspectionCenterService.unit.test.js',
  '__tests__/inspectionHazardClosure03.unit.test.js',
  '__tests__/inspectionHazardLink02.unit.test.js',
  '__tests__/insurance-file.unit.test.js',
  '__tests__/leaderDashboard.unit.test.js',
  '__tests__/lineAExamAudit.unit.test.js',
  '__tests__/lineAExamFilters.unit.test.js',
  '__tests__/lineATrainingOrgScope.unit.test.js',
  '__tests__/lineApersonnelRecordsOrgScope.unit.test.js',
  '__tests__/lineAtrainingSubroutesOrgScope.unit.test.js',
  '__tests__/lineB-exam-service.unit.test.js',
  '__tests__/lineB-special-inspection-hazard-chain.unit.test.js',
  '__tests__/lineB-training-record-persistence.unit.test.js',
  '__tests__/lineBOrgScopeClosure.unit.test.js',
  '__tests__/lineBTrainingIsolation.unit.test.js',
  '__tests__/lineBpersonnelOrgIsolation.unit.test.js',
  '__tests__/lineBtrainingRuntimeDdlAuthorization.unit.test.js',
  '__tests__/lineC-accident-schema-degradation.unit.test.js',
  '__tests__/lineCSubroutesOrgIsolation.unit.test.js',
  '__tests__/lineD-risk-map-route.unit.test.js',
  '__tests__/lineD-risk-map-service.unit.test.js',
  '__tests__/middleware/response.unit.test.js',
  '__tests__/personnel-insurance.unit.test.js',
  '__tests__/r03-attachments.unit.test.js',
  '__tests__/r03-closure-activity.unit.test.js',
  '__tests__/r03-closure-files-security.unit.test.js',
  '__tests__/r03-closure-outbox-sync.unit.test.js',
  '__tests__/r03-closure-upload-static.unit.test.js',
  '__tests__/r03-closure-wechat-auth.unit.test.js',
  '__tests__/r03-outbox-worker.unit.test.js',
  '__tests__/r03-wechat-binding.unit.test.js',
  '__tests__/r04-t0a-auth-contract.unit.test.js',
  '__tests__/r04-t0b-closure01-crosspkg-contract.unit.test.js',
  '__tests__/r04-t0b-gap1-failclosed-mapping.unit.test.js',
  '__tests__/r04-t0b-int-fix01-mapping-error.unit.test.js',
  '__tests__/r04-t0b-pkg1-induction-review.unit.test.js',
  '__tests__/r04-t0b-pkg1-outbox-tx.unit.test.js',
  '__tests__/r04-t0b-pkg1-wps-guard.unit.test.js',
  '__tests__/r04-t0b-pkg2-admin-app.unit.test.js',
  '__tests__/r04-t0b-pkg2-runtime.unit.test.js',
  '__tests__/r04-t0b-pkg2-worker-di.unit.test.js',
  '__tests__/r04-t0b-pkg3-feishu-client.unit.test.js',
  '__tests__/r04-t0b-pkg3-mapping-reconcile.unit.test.js',
  '__tests__/r04-t0b-pkg4-authz-and-routes.unit.test.js',
  '__tests__/r04-t0b-pkg4-gc-and-compensation.unit.test.js',
  '__tests__/r04-t1-legacy-v1-matrix-contract.unit.test.js',
  '__tests__/r04-t2-permission-matrix-contract.unit.test.js',
  '__tests__/r04-t3-schema-compat-audit.unit.test.js',
  '__tests__/r04-t4-miniprogram-mock-wx.unit.test.js',
  '__tests__/r04-t5-reconcile-cli.unit.test.js',
  '__tests__/riskCoordinateValidation02.unit.test.js',
  '__tests__/routes/import.unit.test.js',
  '__tests__/routes/vehicles.unit.test.js',
  '__tests__/safetyOverview.unit.test.js',
  '__tests__/security-mainline-write-gates.unit.test.js',
  '__tests__/services/riskControlAssessment.unit.test.js',
  '__tests__/services/riskListQuery.unit.test.js',
  '__tests__/site-mgmt-write-authorization-closure.unit.test.js',
  '__tests__/specialHazardStatus.unit.test.js',
  '__tests__/specialInspectionService.unit.test.js',
  '__tests__/statisticsTrust.unit.test.js',
  '__tests__/targetVersion.unit.test.js',
  '__tests__/trainingAssessmentLink.unit.test.js',
  '__tests__/trainingRecordClosure.unit.test.js',
  '__tests__/trainingStatsClosure.unit.test.js',
  '__tests__/utils/excel.unit.test.js',
  '__tests__/w2-hazard-single-path.unit.test.js',
  '__tests__/w3-data-scope.unit.test.js',
  '__tests__/w4-inspection-hazard-bridge.unit.test.js',
  '__tests__/w5-emergency-archive.unit.test.js',
  'middleware/cache.unit.test.js',
  'middleware/queryLogger.unit.test.js',
  'middleware/requireRole.unit.test.js',
  'middleware/response.unit.test.js',
  'middleware/validate.unit.test.js',
  'routes/auth.unit.test.js',
  'routes/risk-control/main.write-auth.unit.test.js',
  'schemas/auth.unit.test.js',
  'schemas/common.unit.test.js',
  'services/__tests__/assessmentScheduler.unit.test.js',
  'services/__tests__/assessmentScoringEngine.fill.unit.test.js',
  'services/__tests__/gridEmployeeCodeResolver.unit.test.js',
  'services/__tests__/trainingShared.memoryInit.unit.test.js',
  'services/__tests__/trainingStatsService.unit.test.js',
  'services/ai/aiApiLayer.unit.test.js',
  'services/ai/aiCapabilityLayer.unit.test.js',
  'services/aiService.unit.test.js',
  'services/ruleEngine/__tests__/adapterRegistry.unit.test.js',
  'services/ruleEngine/__tests__/categoryCap.unit.test.js',
  'services/ruleEngine/__tests__/deductionWriter.unit.test.js',
  'services/ruleEngine/__tests__/engine.unit.test.js',
  'services/ruleEngine/__tests__/runLogger.unit.test.js',
  'services/ruleEngine/__tests__/violationAdapter.unit.test.js',
  'services/ruleEngine/__tests__/violationUnrectifiedAdapter.unit.test.js',
];

function toPosix(p) {
  return String(p).replace(/\\/g, '/');
}

function toServerRel(p) {
  const posix = toPosix(path.resolve(p));
  const marker = '/server/';
  const idx = posix.lastIndexOf(marker);
  if (idx >= 0) return posix.slice(idx + marker.length);
  return toPosix(path.relative(SERVER_DIR, posix));
}

function listDiskTestFiles(serverDir = SERVER_DIR) {
  const out = [];
  function walk(dir) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === 'node_modules' || entry.name === '.git' || entry.name.startsWith('coverage')) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile() && entry.name.endsWith('.test.js')) out.push(full);
    }
  }
  walk(serverDir);
  return out;
}

function computeExpectedSet(config, serverDir = SERVER_DIR) {
  const absFiles = listDiskTestFiles(serverDir).map((f) => toPosix(path.resolve(f)));
  const match = picomatch(config.testMatch || [], { dot: true });
  const ignores = (config.testPathIgnorePatterns || []).map((p) => new RegExp(p));
  return absFiles
    .filter((f) => match(f) && !ignores.some((re) => re.test(f)))
    .map(toServerRel)
    .sort();
}

function defaultCacheRoot() {
  const preferred = 'D:\\hse-temp-cache\\temp';
  const base = fs.existsSync(preferred) ? preferred : os.tmpdir();
  return path.join(base, 'p105-jest-collection-cache');
}

function buildCleanListEnv() {
  const env = { ...process.env };
  for (const k of [
    'ALLOW_INTEGRATION_TESTS', 'DB_NAME', 'DB_DATABASE', 'R03_TEST_PG_DBNAME',
    'DB_PASSWORD', 'DATABASE_URL', 'PGHOST', 'PGDATABASE', 'PGPASSWORD', 'PGUSER', 'PGPORT',
  ]) delete env[k];
  env.NODE_ENV = 'test';
  env.FEISHU_SYNC_ENABLED = 'false';
  env.ATTACHMENT_STORAGE_DRIVER = 'mock';
  env.PORT = '0';
  const tempRoot = fs.existsSync('D:\\hse-temp-cache\\temp') ? 'D:\\hse-temp-cache\\temp' : os.tmpdir();
  env.TEMP = tempRoot;
  env.TMP = tempRoot;
  return ensureNodePath(env);
}

function runListTests(configPath, options = {}) {
  const absConfig = path.isAbsolute(configPath) ? configPath : path.resolve(SERVER_DIR, configPath);
  const label = options.label || path.basename(absConfig);
  const cacheDir = options.cacheDir || path.join(defaultCacheRoot(), label.replace(/[^a-zA-Z0-9_-]/g, '_'));
  fs.mkdirSync(cacheDir, { recursive: true });
  const args = [JEST_BIN, '--config', absConfig, '--listTests', '--json', '--no-cache', '--cacheDirectory', cacheDir];
  const env = options.env || buildCleanListEnv();
  const t0 = Date.now();
  const r = spawnSync(process.execPath, args, {
    cwd: options.cwd || SERVER_DIR,
    env,
    encoding: 'utf8',
    timeout: options.timeoutMs || 180000,
    maxBuffer: 64 * 1024 * 1024,
    windowsHide: true,
  });
  const durationMs = Date.now() - t0;
  let parsed = null;
  let parseError = null;
  try {
    parsed = JSON.parse(String(r.stdout || '').trim());
    if (!Array.isArray(parsed)) {
      parseError = 'stdout JSON 不是数组';
      parsed = null;
    }
  } catch (e) {
    parseError = e.message;
  }
  return {
    label,
    config: absConfig,
    command: [process.execPath, ...args].join(' '),
    cwd: options.cwd || SERVER_DIR,
    jestExitCode: r.status,
    signal: r.signal,
    durationMs,
    parseError,
    stderr: String(r.stderr || '').slice(0, 8000),
    ok: r.status === 0 && !r.error && !parseError,
    error: r.error ? r.error.message : null,
    files: parsed ? parsed.map(toServerRel).sort() : [],
    rawFiles: parsed || [],
  };
}

function diffExactSet(actual, expected) {
  const aSet = new Set(actual);
  const eSet = new Set(expected);
  return {
    actualCount: actual.length,
    expectedCount: expected.length,
    uniqueActualCount: aSet.size,
    duplicates: actual.filter((x, i) => actual.indexOf(x) !== i).filter((x, i, arr) => arr.indexOf(x) === i),
    missing: [...eSet].filter((x) => !aSet.has(x)).sort(),
    extra: [...aSet].filter((x) => !eSet.has(x)).sort(),
    exact: aSet.size === eSet.size && actual.length === eSet.size && [...eSet].every((x) => aSet.has(x)),
  };
}

function intersect(a, b) {
  const bs = new Set(b);
  return [...new Set(a.filter((x) => bs.has(x)))].sort();
}

function evaluateCollectionResults(input) {
  const unit = input.unitFiles || [];
  const integration = input.integrationFiles || [];
  const r03pg = input.r03pgFiles || [];
  const expectedUnit = input.expectedUnitFiles || [];
  const expectedIntegration = input.expectedIntegrationFiles || [];
  const strictUnit124 = Boolean(input.strictUnit124);

  const unitDiff = diffExactSet(unit, expectedUnit);
  const integrationDiff = diffExactSet(integration, expectedIntegration);
  const r03Diff = diffExactSet(r03pg, R03_PG_FILES);
  const expectedIntegrationDiff = diffExactSet(expectedIntegration, expectedIntegration);

  const missingBaselineUnit = BASELINE_UNIT_SUITES.filter((f) => !unit.includes(f));
  const unitExtraBeyondBaseline = unit.filter((f) => !BASELINE_UNIT_SUITES.includes(f)).sort();
  const unitBaselineCollected = BASELINE_UNIT_SUITES.length - missingBaselineUnit.length;

  const unitR03 = unit.filter((f) => f.includes('r03-pg'));
  const unitNonUnitSuffix = unit.filter((f) => !f.endsWith('.unit.test.js'));
  const intUnit = integration.filter((f) => f.endsWith('.unit.test.js'));
  const intR03 = integration.filter((f) => f.includes('r03-pg'));
  const intStandalone = integration.filter((f) => f.toLowerCase().includes('standalone'));
  const intExpectedUnit = expectedIntegration.filter((f) => f.endsWith('.unit.test.js'));
  const intExpectedR03 = expectedIntegration.filter((f) => f.includes('r03-pg'));
  const intExpectedStandalone = expectedIntegration.filter((f) => f.toLowerCase().includes('standalone'));

  const overlaps = {
    unitIntegration: intersect(unit, integration),
    unitR03Pg: intersect(unit, r03pg),
    integrationR03Pg: intersect(integration, r03pg),
    expectedUnitIntegration: intersect(expectedUnit, expectedIntegration),
  };

  const checks = [];
  const add = (name, ok, detail) => checks.push({ name, ok: Boolean(ok), detail });

  add('unit_exact_set_matches_jest_rules', unitDiff.exact, unitDiff);
  add('unit_all_end_with_unit_test_js', unitNonUnitSuffix.length === 0, { offending: unitNonUnitSuffix });
  add('unit_zero_r03_pg', unitR03.length === 0, { offending: unitR03 });
  add('unit_baseline_124_all_collected', BASELINE_UNIT_SUITES.length === 124 && missingBaselineUnit.length === 0 && unitBaselineCollected === 124, {
    baselineExpectedCount: BASELINE_UNIT_SUITES.length,
    baselineCollectedCount: unitBaselineCollected,
    missingBaselineUnit,
  });
  if (strictUnit124) {
    add('unit_strict_total_124', unit.length === 124 && unitExtraBeyondBaseline.length === 0, {
      actualUnitTotal: unit.length,
      extraBeyondBaseline: unitExtraBeyondBaseline,
    });
  }

  add('integration_zero_unit_files', intUnit.length === 0, { offending: intUnit });
  add('integration_zero_r03_pg_files', intR03.length === 0, { offending: intR03 });
  add('integration_zero_standalone_files', intStandalone.length === 0, { offending: intStandalone });
  add('integration_expected_rule_set_clean', intExpectedUnit.length === 0 && intExpectedR03.length === 0 && intExpectedStandalone.length === 0, {
    unitInExpected: intExpectedUnit,
    r03InExpected: intExpectedR03,
    standaloneInExpected: intExpectedStandalone,
  });
  add('integration_exact_set_matches_dynamic_expected', integrationDiff.exact && expectedIntegrationDiff.exact, integrationDiff);
  add('unit_and_integration_intersection_empty', overlaps.unitIntegration.length === 0 && overlaps.expectedUnitIntegration.length === 0, {
    actualOverlap: overlaps.unitIntegration,
    expectedOverlap: overlaps.expectedUnitIntegration,
  });

  add('r03_pg_exact_13_target_files', r03Diff.exact && r03pg.length === 13 && R03_PG_FILES.length === 13, r03Diff);
  add('r03_pg_pairwise_disjoint_from_unit_and_integration', overlaps.unitR03Pg.length === 0 && overlaps.integrationR03Pg.length === 0, {
    unitR03Pg: overlaps.unitR03Pg,
    integrationR03Pg: overlaps.integrationR03Pg,
  });

  const pass = checks.every((c) => c.ok);
  return {
    pass,
    strictUnit124,
    counts: {
      unitBaselineExpected: 124,
      unitBaselineCollected,
      unitBaseline124Exact: unit.length === 124 && unitExtraBeyondBaseline.length === 0,
      unitTotalCollected: unit.length,
      unitExtraBeyondBaselineCount: unitExtraBeyondBaseline.length,
      integrationCollected: integration.length,
      integrationExpectedDynamic: expectedIntegration.length,
      r03pgCollected: r03pg.length,
      r03pgExpected: R03_PG_FILES.length,
    },
    unitExtraBeyondBaseline,
    overlaps,
    checks,
    failedChecks: checks.filter((c) => !c.ok),
  };
}

function parseArgs(argv) {
  const opts = { jsonOut: null, suite: null, strictUnit124: false, help: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--json-out') opts.jsonOut = argv[++i];
    else if (a === '--suite') opts.suite = argv[++i];
    else if (a === '--strict-unit-124') opts.strictUnit124 = true;
    else if (a === '--help' || a === '-h') opts.help = true;
    else throw new Error(`未知参数: ${a}`);
  }
  if (opts.suite && !['unit', 'integration', 'r03-pg'].includes(opts.suite)) {
    throw new Error(`--suite 仅支持 unit|integration|r03-pg，当前: ${opts.suite}`);
  }
  return opts;
}

function runAllCollection(options = {}) {
  const run = options.runListTestsImpl || runListTests;
  const runs = {};
  const lists = {};
  const selected = options.suite;
  if (!selected || selected === 'unit') {
    runs.unit = run(path.join(SERVER_DIR, 'jest.config.js'), { label: 'unit' });
    lists.unit = runs.unit.files;
  }
  if (!selected || selected === 'integration') {
    runs.integration = run(path.join(SERVER_DIR, 'jest.integration.config.js'), { label: 'integration' });
    lists.integration = runs.integration.files;
  }
  if (!selected || selected === 'r03-pg') {
    runs.r03pg = run(path.join(SERVER_DIR, 'jest.r03-pg.config.js'), { label: 'r03-pg' });
    lists.r03pg = runs.r03pg.files;
  }

  const expectedUnitFiles = computeExpectedSet(require(path.join(SERVER_DIR, 'jest.config.js')));
  const expectedIntegrationFiles = computeExpectedSet(require(path.join(SERVER_DIR, 'jest.integration.config.js')));

  let evaluation;
  if (selected === 'r03-pg') {
    const diff = diffExactSet(lists.r03pg || [], R03_PG_FILES);
    const ok = runs.r03pg && runs.r03pg.ok && diff.exact && (lists.r03pg || []).length === 13;
    evaluation = {
      pass: Boolean(ok),
      scope: selected,
      checks: [{ name: 'r03_pg_exact_13_target_files', ok: Boolean(ok), detail: diff }],
      failedChecks: ok ? [] : [{ name: 'r03_pg_exact_13_target_files', ok: false, detail: diff }],
      counts: { r03pgCollected: (lists.r03pg || []).length, r03pgExpected: R03_PG_FILES.length },
      r03pgDiff: diff,
    };
  } else {
    const full = evaluateCollectionResults({
      unitFiles: lists.unit || (selected ? expectedUnitFiles : []),
      integrationFiles: lists.integration || (selected ? expectedIntegrationFiles : []),
      r03pgFiles: lists.r03pg || (selected ? R03_PG_FILES : []),
      expectedUnitFiles: selected && selected !== 'unit' ? lists.unit || expectedUnitFiles : expectedUnitFiles,
      expectedIntegrationFiles: selected && selected !== 'integration' ? lists.integration || expectedIntegrationFiles : expectedIntegrationFiles,
      strictUnit124: Boolean(options.strictUnit124),
    });
    // When --suite filters to a single suite, only enforce checks relevant to that suite.
    if (selected === 'unit') {
      const keep = full.checks.filter((c) => c.name.startsWith('unit_') && !c.name.startsWith('unit_and_'));
      evaluation = { ...full, pass: keep.every((c) => c.ok), scope: selected, checks: keep, failedChecks: keep.filter((c) => !c.ok) };
    } else if (selected === 'integration') {
      const keep = full.checks.filter((c) => c.name.startsWith('integration_') || c.name === 'unit_and_integration_intersection_empty');
      // Avoid comparing a synthetic unit list: overlap with actual unit list is checked by reading actual unit below.
      const realUnitRun = (options.runListTestsImpl || runListTests)(path.join(SERVER_DIR, 'jest.config.js'), { label: 'unit' });
      runs.unit = realUnitRun;
      lists.unit = realUnitRun.files;
      const overlap = intersect(realUnitRun.files, lists.integration);
      keep.push({ name: 'unit_and_integration_intersection_empty_real', ok: overlap.length === 0 && realUnitRun.ok, detail: { overlap } });
      evaluation = { ...full, pass: keep.every((c) => c.ok), scope: selected, checks: keep, failedChecks: keep.filter((c) => !c.ok) };
    } else {
      evaluation = { ...full, scope: 'all' };
    }
  }

  const commandFailures = Object.values(runs)
    .filter((r) => !r.ok)
    .map((r) => ({ label: r.label, jestExitCode: r.jestExitCode, parseError: r.parseError, error: r.error, stderr: r.stderr }));

  return {
    pass: Boolean(evaluation.pass) && commandFailures.length === 0,
    generatedAt: new Date().toISOString(),
    commandFailures,
    runs,
    files: lists,
    expectedFromRules: { unit: expectedUnitFiles, integration: expectedIntegrationFiles },
    ...evaluation,
  };
}

function main(argv = process.argv.slice(2)) {
  const opts = parseArgs(argv);
  if (opts.help) {
    process.stdout.write('Usage: node scripts/check-jest-collection.cjs [--json-out <path>] [--suite unit|integration|r03-pg] [--strict-unit-124]\n');
    return 0;
  }
  const report = runAllCollection({ suite: opts.suite, strictUnit124: opts.strictUnit124 });
  if (opts.jsonOut) {
    const absOut = path.resolve(opts.jsonOut);
    fs.mkdirSync(path.dirname(absOut), { recursive: true });
    fs.writeFileSync(absOut, JSON.stringify(report, null, 2) + '\n', 'utf8');
  }
  const stdoutPayload = {
    pass: report.pass,
    scope: report.scope || 'all',
    counts: report.counts,
    unitExtraBeyondBaseline: report.unitExtraBeyondBaseline,
    commandFailures: report.commandFailures,
    failedChecks: report.failedChecks.map((c) => ({ name: c.name, detail: c.detail })),
    files: report.files,
  };
  process.stdout.write(JSON.stringify(stdoutPayload, null, 2) + '\n');
  return report.pass ? 0 : 1;
}

if (require.main === module) {
  try {
    process.exitCode = main(process.argv.slice(2));
  } catch (e) {
    process.stderr.write('[check-jest-collection] ERROR: ' + (e && e.stack ? e.stack : String(e)) + '\n');
    process.exitCode = 1;
  }
}

module.exports = {
  SERVER_DIR,
  JEST_BIN,
  R03_PG_FILES,
  EXPECTED_R03_PG_CASE_COUNTS,
  BASELINE_UNIT_SUITES,
  ensureNodePath,
  computeExpectedSet,
  buildCleanListEnv,
  runListTests,
  diffExactSet,
  intersect,
  evaluateCollectionResults,
  runAllCollection,
  main,
};
