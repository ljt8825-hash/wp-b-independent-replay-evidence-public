'use strict';

/**
 * 全量 unit 基线多重集门禁（默认全量跑干净 env unit Jest 后判门禁；--json-file 只评估已有结果）。
 *
 * 硬规则（05-TEST-GOVERNANCE-PLAN.md §6.2–6.3 与 P1-05 任务书）：
 *  - 基线指纹 = sha256(file + NUL + fullName + NUL + normalizeNonStack(failureMessages[0]))；多重集比较，禁止只比计数；
 *  - 新增第 12 个失败 / 任意基线意外转绿或消息变化（多重集不相等）=> FAIL；
 *  - 0 skipped / pending / todo / disabled 容忍（出现 1 个即 FAIL，绝不自动归类为基线）；
 *  - numRuntimeErrorTestSuites === 0，且任何套件 status=failed 却无失败断言 => FAIL；
 *  - 套件集合防漏检：基线 124 个 unit 套件与全部基线失败套件必须实际执行；额外套件仅允许 *.unit.test.js、不在 r03-pg、
 *    且自身全部 passed（避免并行任务新增的合法 unit 测试误伤，同时拦截新增失败套件）；
 *  - expectedPassed = numTotalTests - 基线条数，实际 numPassedTests 必须严格相等；
 *  - 原始 Jest 退出码（rawJestExitCode）与基线门禁退出码（baselineGateExitCode）分开如实记录，脚本自身 exit = baselineGateExitCode。
 *
 * 禁用 --passWithNoTests / --forceExit；绝不写业务库（强制清除 DB 连接与 ALLOW_INTEGRATION_TESTS 环境变量）。
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawnSync } = require('child_process');

const {
  SERVER_DIR,
  JEST_BIN,
  BASELINE_UNIT_SUITES,
  ensureNodePath,
  diffExactSet,
} = require('./check-jest-collection.cjs');

const DEFAULT_FINGERPRINTS_PATH = path.join(__dirname, 'test-baseline-fingerprints.json');
const NUL = String.fromCharCode(0);
const ESC = String.fromCharCode(27);
const ANSI_RE = new RegExp(ESC + '\\[[0-9;]*m', 'g');

function normalizeNonStack(msg) {
  return String(msg || '')
    .split(/\r?\n/)
    .filter((l) => l.trim() && !/^\s*at\s+/.test(l))
    .map((l) =>
      l
        .replace(ANSI_RE, '')
        .replace(/[A-Za-z]:\\[^\s()]+/g, '<PATH>')
        .replace(/[A-Za-z]:\/[^\s()]+/g, '<PATH>')
        .replace(/:\d+:\d+\b/g, ':<L>:<C>')
        .replace(/\s+/g, ' ')
        .trim()
    )
    .filter(Boolean)
    .join(' |');
}

function hashFingerprint(file, fullName, norm) {
  return crypto.createHash('sha256').update(file + NUL + fullName + NUL + norm, 'utf8').digest('hex');
}

function computeFingerprint(file, fullName, failureMessages) {
  const norm = normalizeNonStack(Array.isArray(failureMessages) ? failureMessages[0] || '' : '');
  return { file, fullName, nonStackSummary: norm, fp: hashFingerprint(file, fullName, norm) };
}

function toServerRel(p) {
  const posix = String(p || '').replace(/\\/g, '/');
  const idx = posix.lastIndexOf('/server/');
  if (idx >= 0) return posix.slice(idx + 8);
  if (posix.startsWith('server/')) return posix.slice('server/'.length);
  return posix.replace(/^\.\//, '');
}

function loadBaselineFingerprints(filePath = DEFAULT_FINGERPRINTS_PATH) {
  const raw = fs.readFileSync(filePath, 'utf8');
  const parsed = JSON.parse(raw);
  const list = Array.isArray(parsed) ? parsed : parsed && (parsed.fingerprints || parsed.baseline);
  if (!Array.isArray(list)) throw new Error('基线指纹文件格式错误：应为数组或含 fingerprints 数组的对象');
  return list;
}

function multisetMap(keys) {
  const m = new Map();
  for (const k of keys) m.set(k, (m.get(k) || 0) + 1);
  return m;
}

function evaluateBaseline(jestJson, baselineEntries, options = {}) {
  const baseline = Array.isArray(baselineEntries) ? baselineEntries : [];
  const checks = [];
  const add = (name, ok, detail) => checks.push({ name, ok: Boolean(ok), detail });

  add('baseline_nonempty', baseline.length > 0, { count: baseline.length });
  const baselineShapeOk = baseline.every(
    (b) => b && typeof b.file === 'string' && typeof b.fullName === 'string' && typeof b.nonStackSummary === 'string' && /^[0-9a-f]{64}$/.test(b.fp || '')
  );
  const selfConsistentCount = baselineShapeOk ? baseline.filter((b) => hashFingerprint(b.file, b.fullName, b.nonStackSummary) !== b.fp).length : baseline.length;
  add('baseline_fingerprints_self_consistent', baselineShapeOk && selfConsistentCount === 0, {
    invalidShapeCount: baselineShapeOk ? 0 : baseline.length,
    hashMismatchCount: selfConsistentCount,
  });

  const j = jestJson && typeof jestJson === 'object' ? jestJson : {};
  const suites = Array.isArray(j.testResults) ? j.testResults : [];
  const statuses = { passed: 0, failed: 0, skipped: 0, pending: 0, todo: 0, disabled: 0, other: 0 };
  const actualFailedItems = [];
  let assertionsTotal = 0;

  for (const tr of suites) {
    const list = Array.isArray(tr.assertionResults) ? tr.assertionResults : [];
    for (const a of list) {
      assertionsTotal++;
      const s = Object.prototype.hasOwnProperty.call(statuses, a.status) ? a.status : 'other';
      statuses[s]++;
      if (a.status === 'failed') {
        const file = toServerRel(tr.name);
        const norm = normalizeNonStack(Array.isArray(a.failureMessages) ? a.failureMessages[0] || '' : '');
        actualFailedItems.push({ file, fullName: a.fullName, nonStackSummary: norm, fp: hashFingerprint(file, a.fullName, norm) });
      }
    }
  }

  const totalSkippedLike = statuses.skipped + statuses.pending + statuses.todo + statuses.disabled + statuses.other;
  const topPending = Number(j.numPendingTests || 0);
  const topTodo = Number(j.numTodoTests || 0);
  const topSkipped = Number(j.numSkippedTests || 0);

  const expectedCountByFp = multisetMap(baseline.map((b) => b.fp));
  const actualCountByFp = multisetMap(actualFailedItems.map((x) => x.fp));
  const allFps = [...new Set([...expectedCountByFp.keys(), ...actualCountByFp.keys()])];

  const addedFailures = [];
  const unmatchedBaseline = [];
  for (const fp of allFps) {
    const e = expectedCountByFp.get(fp) || 0;
    const a = actualCountByFp.get(fp) || 0;
    if (a > e) {
      const items = actualFailedItems.filter((x) => x.fp === fp).slice(0, a - e);
      for (const it of items) addedFailures.push({ ...it, extraCopies: a - e, baselineCopies: e, actualCopies: a });
    } else if (e > a) {
      const sample = baseline.find((b) => b.fp === fp);
      unmatchedBaseline.push({
        file: sample && sample.file,
        fullName: sample && sample.fullName,
        nonStackSummary: sample && sample.nonStackSummary,
        fp,
        missingCopies: e - a,
        baselineCopies: e,
        actualCopies: a,
      });
    }
  }
  const multisetEqual = addedFailures.length === 0 && unmatchedBaseline.length === 0;

  const runtimeErrorSuites = [];
  for (const tr of suites) {
    const list = Array.isArray(tr.assertionResults) ? tr.assertionResults : [];
    const failedAsserts = list.filter((a) => a.status === 'failed').length;
    if ((tr.status === 'failed' || (tr.status !== 'passed' && list.length > 0)) && failedAsserts === 0) {
      runtimeErrorSuites.push({
        file: toServerRel(tr.name),
        status: tr.status,
        assertionCount: list.length,
        messageHead: String(tr.message || tr.failureMessage || '').slice(0, 400),
      });
    }
    if (list.length === 0 && tr.status !== 'passed') {
      runtimeErrorSuites.push({
        file: toServerRel(tr.name),
        status: tr.status,
        assertionCount: 0,
        messageHead: String(tr.message || tr.failureMessage || '').slice(0, 400),
      });
    }
  }
  // 去重（同一套件只记录一次）
  const seenRt = new Set();
  const rtDedup = runtimeErrorSuites.filter((x) => {
    const k = x.file + '|' + x.status;
    if (seenRt.has(k)) return false;
    seenRt.add(k);
    return true;
  });
  const numRuntimeErrorTestSuites = Number(j.numRuntimeErrorTestSuites || 0);

  const executedSuiteFiles = suites.map((tr) => toServerRel(tr.name));
  const uniqueSuiteSet = new Set(executedSuiteFiles);
  const suiteDiffBaseline = diffExactSet(executedSuiteFiles, BASELINE_UNIT_SUITES);
  const missingBaselineUnitSuites = suiteDiffBaseline.missing;
  const extraUnitSuites = suiteDiffBaseline.extra;
  const suiteByFile = new Map();
  for (const tr of suites) {
    const f = toServerRel(tr.name);
    if (!suiteByFile.has(f)) suiteByFile.set(f, []);
    suiteByFile.get(f).push(tr);
  }
  const invalidExtraSuites = extraUnitSuites.filter((f) => !f.endsWith('.unit.test.js') || f.includes('r03-pg'));
  const nonPassingExtraSuites = extraUnitSuites.filter((f) => {
    const list = suiteByFile.get(f) || [];
    return list.some((tr) => {
      const st = (tr.assertionResults || []).reduce((acc, a) => {
        if (a.status === 'passed') acc.passed++;
        else if (a.status === 'failed') acc.failed++;
        else acc.nonPass++;
        return acc;
      }, { passed: 0, failed: 0, nonPass: 0 });
      return tr.status !== 'passed' || st.failed > 0 || st.nonPass > 0 || (tr.assertionResults || []).length === 0;
    });
  });

  const baselineFailureFiles = [...new Set(baseline.map((b) => b.file))].sort();
  const missingBaselineFailureSuites = baselineFailureFiles.filter((f) => !uniqueSuiteSet.has(f));
  const failedSuitesByAssertion = suites.filter((tr) => (tr.assertionResults || []).some((a) => a.status === 'failed')).length;

  const numTotalTests = Number(j.numTotalTests);
  const numPassedTests = Number(j.numPassedTests);
  const numFailedTests = Number(j.numFailedTests);
  const numTotalTestSuites = Number(j.numTotalTestSuites);
  const baselineCount = baseline.length;
  const expectedPassed = numTotalTests - baselineCount;

  add('num_runtime_error_test_suites_zero', numRuntimeErrorTestSuites === 0, { numRuntimeErrorTestSuites });
  add('no_suite_failed_without_failed_assertions', rtDedup.length === 0, { runtimeErrorSuites: rtDedup });
  add('zero_skipped_pending_todo_disabled', totalSkippedLike === 0 && topPending === 0 && topTodo === 0 && topSkipped === 0, {
    assertionStatuses: statuses,
    numPendingTests: topPending,
    numTodoTests: topTodo,
    numSkippedTests: topSkipped,
  });
  add('failed_multiset_exact_match', multisetEqual, {
    baselineCount,
    actualFailedAssertions: actualFailedItems.length,
    addedFailureCount: addedFailures.length,
    unmatchedBaselineCount: unmatchedBaseline.length,
  });
  add('num_failed_tests_matches_baseline_and_assertions', numFailedTests === baselineCount && numFailedTests === actualFailedItems.length, {
    numFailedTests,
    baselineCount,
    actualFailedAssertions: actualFailedItems.length,
  });
  add('passed_and_total_arithmetic_consistent', numTotalTests === numPassedTests + numFailedTests && numPassedTests === statuses.passed && numTotalTests === assertionsTotal, {
    numTotalTests,
    numPassedTests,
    numFailedTests,
    assertionStatusesSum: statuses.passed + statuses.failed,
    assertionsArrayLength: assertionsTotal,
  });
  add('expected_passed_exact', numPassedTests === expectedPassed, { expectedPassed, actualPassed: numPassedTests });
  add('suite_count_consistent_and_unique', numTotalTestSuites === executedSuiteFiles.length && uniqueSuiteSet.size === executedSuiteFiles.length && numTotalTestSuites > 0, {
    numTotalTestSuites,
    executedSuiteCount: executedSuiteFiles.length,
    uniqueSuiteCount: uniqueSuiteSet.size,
  });
  add('baseline_124_unit_suites_executed', BASELINE_UNIT_SUITES.length === 124 && missingBaselineUnitSuites.length === 0, {
    expectedBaselineUnitSuites: BASELINE_UNIT_SUITES.length,
    missingCount: missingBaselineUnitSuites.length,
    missingSample: missingBaselineUnitSuites.slice(0, 10),
    extraUnitSuiteCount: extraUnitSuites.length,
  });
  add('all_baseline_failure_suites_executed', missingBaselineFailureSuites.length === 0, {
    baselineFailureFiles,
    missingBaselineFailureSuites,
    suitesWithFailedAssertions: failedSuitesByAssertion,
  });
  add('extra_suites_all_unit_and_passing', invalidExtraSuites.length === 0 && nonPassingExtraSuites.length === 0, {
    extraUnitSuites,
    invalidExtraSuites,
    nonPassingExtraSuites,
  });
  if (Array.isArray(options.strictExpectedSuiteFiles)) {
    const strictDiff = diffExactSet(executedSuiteFiles, options.strictExpectedSuiteFiles);
    add('strict_expected_suite_set_exact', strictDiff.exact, strictDiff);
  }

  const pass = checks.every((c) => c.ok);
  return {
    pass,
    baselineGateExitCode: pass ? 0 : 1,
    baselineCount,
    expectedPassed,
    metrics: {
      numTotalTestSuites: j.numTotalTestSuites,
      numFailedTestSuites: j.numFailedTestSuites,
      numRuntimeErrorTestSuites,
      numTotalTests: j.numTotalTests,
      numPassedTests: j.numPassedTests,
      numFailedTests: j.numFailedTests,
      numPendingTests: j.numPendingTests,
      numTodoTests: j.numTodoTests,
      assertionStatuses: statuses,
      baselineFailureSuitesExpected: baselineFailureFiles.length,
      suitesWithFailedAssertions: failedSuitesByAssertion,
      extraUnitSuiteCount: extraUnitSuites.length,
      successField: j.success,
    },
    multiset: {
      equal: multisetEqual,
      addedFailureCount: addedFailures.length,
      unmatchedBaselineCount: unmatchedBaseline.length,
      addedFailures,
      unmatchedBaseline,
    },
    skippedOrPending: {
      assertionStatuses: statuses,
      topLevelPending: topPending,
      topLevelTodo: topTodo,
      totalSkippedLike,
    },
    runtimeErrorLikeSuites: rtDedup,
    suiteSet: {
      executedSuiteCount: executedSuiteFiles.length,
      missingBaselineUnitSuites,
      extraUnitSuites,
      invalidExtraSuites,
      nonPassingExtraSuites,
      missingBaselineFailureSuites,
    },
    checks,
    failedChecks: checks.filter((c) => !c.ok),
  };
}

function findSiblingRawExitCode(jsonFilePath) {
  const dir = path.dirname(jsonFilePath);
  const base = path.basename(jsonFilePath);
  const candidates = [
    path.join(dir, base.replace(/\.jest\.json$/, '.summary.json')),
    path.join(dir, base.replace(/\.json$/, '.summary.json')),
  ];
  for (const c of candidates) {
    try {
      if (fs.existsSync(c)) {
        const s = JSON.parse(fs.readFileSync(c, 'utf8'));
        const code = Number.isInteger(s.code) ? s.code : Number.isInteger(s.exitCode) ? s.exitCode : null;
        if (code !== null) return { rawJestExitCode: code, rawJestExitCodeSource: 'sibling-summary-json', summaryPath: c };
      }
    } catch (_) {
      // ignore unreadable sibling summary
    }
  }
  return null;
}

function buildCleanUnitEnv() {
  const env = { ...process.env };
  for (const k of [
    'ALLOW_INTEGRATION_TESTS', 'DB_PASSWORD', 'DATABASE_URL', 'PGHOST', 'PGDATABASE',
    'DB_NAME', 'DB_DATABASE', 'R03_TEST_PG_DBNAME', 'PGPASSWORD', 'PGUSER', 'PGPORT',
    'PGSERVICE', 'PGSERVICEFILE', 'PGPASSFILE',
  ]) delete env[k];
  env.NODE_ENV = 'test';
  env.FEISHU_SYNC_ENABLED = 'false';
  env.ATTACHMENT_STORAGE_DRIVER = 'mock';
  env.PORT = '0';
  env.NO_COLOR = '1';
  env.FORCE_COLOR = '0';
  const tempRoot = fs.existsSync('D:\\hse-temp-cache\\temp') ? 'D:\\hse-temp-cache\\temp' : os.tmpdir();
  env.TEMP = tempRoot;
  env.TMP = tempRoot;
  return ensureNodePath(env);
}

function defaultOutDir(prefix = 'unit-baseline-gate') {
  const base = fs.existsSync('D:\\hse-temp-cache\\temp') ? 'D:\\hse-temp-cache\\temp' : os.tmpdir();
  const ts = new Date().toISOString().replace(/[:.]/g, '-');
  return path.join(base, `${prefix}-${ts}-${process.pid}`);
}

function runFullUnitJest(outDir, options = {}) {
  fs.mkdirSync(outDir, { recursive: true });
  const cacheDir = path.join(outDir, 'jest-cache');
  fs.mkdirSync(cacheDir, { recursive: true });
  const jestJsonPath = path.join(outDir, 'unit-jest.jest.json');
  const stdoutPath = path.join(outDir, 'unit-jest.stdout.log');
  const stderrPath = path.join(outDir, 'unit-jest.stderr.log');
  if (fs.existsSync(jestJsonPath)) fs.unlinkSync(jestJsonPath);

  const args = [
    JEST_BIN,
    '--config', path.join(SERVER_DIR, 'jest.config.js'),
    '--runInBand',
    '--ci',
    '--no-cache',
    '--cacheDirectory', cacheDir,
    '--json',
    '--outputFile', jestJsonPath,
  ];
  const env = buildCleanUnitEnv();
  const startTime = new Date();
  const t0 = Date.now();
  const r = spawnSync(process.execPath, args, {
    cwd: SERVER_DIR,
    env,
    encoding: 'utf8',
    timeout: options.timeoutMs || 1800000,
    maxBuffer: 256 * 1024 * 1024,
    windowsHide: true,
  });
  const endTime = new Date();
  fs.writeFileSync(stdoutPath, r.stdout || '', 'utf8');
  fs.writeFileSync(stderrPath, r.stderr || '', 'utf8');
  const meta = {
    command: [process.execPath, ...args].join(' '),
    commandArgs: [process.execPath, ...args],
    cwd: SERVER_DIR,
    startTime: startTime.toISOString(),
    endTime: endTime.toISOString(),
    durationMs: Date.now() - t0,
    rawJestExitCode: typeof r.status === 'number' ? r.status : null,
    rawJestExitCodeSource: 'child-process-spawn-status',
    signal: r.signal || null,
    spawnError: r.error ? r.error.message : null,
    timedOut: Boolean(r.error && r.error.code === 'ETIMEDOUT'),
    stdoutPath,
    stderrPath,
    jestJsonPath,
    cleanEnvVerified: {
      ALLOW_INTEGRATION_TESTS: env.ALLOW_INTEGRATION_TESTS === undefined,
      DB_PASSWORD: env.DB_PASSWORD === undefined,
      DATABASE_URL: env.DATABASE_URL === undefined,
      DB_NAME: env.DB_NAME === undefined,
      DB_DATABASE: env.DB_DATABASE === undefined,
      PGHOST: env.PGHOST === undefined,
      PGDATABASE: env.PGDATABASE === undefined,
      NODE_ENV: env.NODE_ENV,
    },
  };
  fs.writeFileSync(path.join(outDir, 'spawn-meta.json'), JSON.stringify(meta, null, 2) + '\n', 'utf8');
  return meta;
}

function parseArgs(argv) {
  const opts = {
    jsonFile: null, fingerprints: DEFAULT_FINGERPRINTS_PATH, outDir: null, out: null,
    timeoutMs: null, help: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--json-file') opts.jsonFile = argv[++i];
    else if (a === '--fingerprints') opts.fingerprints = argv[++i];
    else if (a === '--out-dir') opts.outDir = argv[++i];
    else if (a === '--out' || a === '--json-out') opts.out = argv[++i];
    else if (a === '--timeout-ms') opts.timeoutMs = Number(argv[++i]);
    else if (a === '--help' || a === '-h') opts.help = true;
    else throw new Error(`未知参数: ${a}`);
  }
  return opts;
}

function runCli(argv = process.argv.slice(2)) {
  const opts = parseArgs(argv);
  if (opts.help) {
    process.stdout.write('Usage: node scripts/check-unit-baseline.cjs [--json-file <jest.json>] [--fingerprints <path>] [--out-dir <dir>] [--out <report.json>]\n');
    return 0;
  }
  const outDir = path.resolve(opts.outDir || defaultOutDir(opts.jsonFile ? 'unit-baseline-eval' : 'unit-baseline-run'));
  fs.mkdirSync(outDir, { recursive: true });
  const reportPath = opts.out ? path.resolve(opts.out) : path.join(outDir, 'baseline-gate-report.json');
  fs.mkdirSync(path.dirname(reportPath), { recursive: true });

  const baseline = loadBaselineFingerprints(path.resolve(opts.fingerprints));
  let jestJson = null;
  let spawnMeta = null;
  let rawJestExitCode = null;
  let rawJestExitCodeSource = null;
  let rawJestExitCodeExact = false;
  let loadError = null;
  let sourceJestFile = null;

  if (opts.jsonFile) {
    sourceJestFile = path.resolve(opts.jsonFile);
    try {
      jestJson = JSON.parse(fs.readFileSync(sourceJestFile, 'utf8'));
    } catch (e) {
      loadError = e.message;
    }
    if (jestJson) {
      const inferred = (!jestJson.success || Number(jestJson.numFailedTests) > 0 || Number(jestJson.numFailedTestSuites) > 0) ? 1 : 0;
      const sibling = findSiblingRawExitCode(sourceJestFile);
      if (sibling) {
        rawJestExitCode = sibling.rawJestExitCode;
        rawJestExitCodeSource = sibling.rawJestExitCodeSource;
        rawJestExitCodeExact = true;
      } else {
        rawJestExitCode = inferred;
        rawJestExitCodeSource = 'inferred-from-jest-json-success-flag';
        rawJestExitCodeExact = false;
      }
    }
  } else {
    spawnMeta = runFullUnitJest(outDir, { timeoutMs: opts.timeoutMs || 1800000 });
    rawJestExitCode = spawnMeta.rawJestExitCode;
    rawJestExitCodeSource = spawnMeta.rawJestExitCodeSource;
    rawJestExitCodeExact = true;
    if (fs.existsSync(spawnMeta.jestJsonPath)) {
      try {
        jestJson = JSON.parse(fs.readFileSync(spawnMeta.jestJsonPath, 'utf8'));
      } catch (e) {
        loadError = e.message;
      }
    } else {
      loadError = 'Jest 未生成 --outputFile 结果文件（可能崩溃、超时或被门控拒绝）';
    }
  }

  let evaluation;
  if (jestJson && !loadError) {
    evaluation = evaluateBaseline(jestJson, baseline);
  } else {
    evaluation = {
      pass: false,
      baselineGateExitCode: 1,
      failedChecks: [{ name: 'jest_json_readable', ok: false, detail: { loadError } }],
      checks: [{ name: 'jest_json_readable', ok: false, detail: { loadError } }],
      loadError,
    };
  }

  const extraSpawnFailure = Boolean(spawnMeta && (spawnMeta.timedOut || Boolean(spawnMeta.spawnError) || spawnMeta.rawJestExitCode === null));
  const baselineGatePass = Boolean(evaluation.pass) && !extraSpawnFailure;
  const baselineGateExitCode = baselineGatePass ? 0 : 1;

  const report = {
    mode: opts.jsonFile ? 'json-file' : 'spawn-full-unit',
    generatedAt: new Date().toISOString(),
    sourceJestFile: sourceJestFile || (spawnMeta && spawnMeta.jestJsonPath),
    fingerprintsFile: path.resolve(opts.fingerprints),
    rawJestExitCode,
    rawJestExitCodeSource,
    rawJestExitCodeExact,
    extraSpawnFailure,
    spawnMeta,
    ...evaluation,
    pass: baselineGatePass,
    baselineGateExitCode,
  };
  const serialized = JSON.stringify(report, null, 2) + '\n';
  fs.writeFileSync(reportPath, serialized, 'utf8');
  const defaultReportInOutDir = path.join(outDir, 'baseline-gate-report.json');
  if (path.resolve(reportPath) !== defaultReportInOutDir) {
    fs.writeFileSync(defaultReportInOutDir, serialized, 'utf8');
  }

  const summaryOut = {
    pass: report.pass,
    mode: report.mode,
    rawJestExitCode: report.rawJestExitCode,
    rawJestExitCodeSource: report.rawJestExitCodeSource,
    rawJestExitCodeExact: report.rawJestExitCodeExact,
    baselineGateExitCode,
    baselineCount: report.baselineCount,
    expectedPassed: report.expectedPassed,
    metrics: report.metrics,
    addedFailureCount: report.multiset ? report.multiset.addedFailureCount : null,
    unmatchedBaselineCount: report.multiset ? report.multiset.unmatchedBaselineCount : null,
    failedChecks: (report.failedChecks || []).map((c) => c.name),
    reportPath,
    outDir,
  };
  process.stdout.write(JSON.stringify(summaryOut, null, 2) + '\n');
  return baselineGateExitCode;
}

if (require.main === module) {
  try {
    process.exitCode = runCli(process.argv.slice(2));
  } catch (e) {
    process.stderr.write('[check-unit-baseline] ERROR: ' + (e && e.stack ? e.stack : String(e)) + '\n');
    process.exitCode = 1;
  }
}

module.exports = {
  DEFAULT_FINGERPRINTS_PATH,
  normalizeNonStack,
  hashFingerprint,
  computeFingerprint,
  loadBaselineFingerprints,
  evaluateBaseline,
  buildCleanUnitEnv,
  runFullUnitJest,
  parseArgs,
  runCli,
};
