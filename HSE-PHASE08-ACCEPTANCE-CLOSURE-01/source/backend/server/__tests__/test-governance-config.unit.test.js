'use strict';

/**
 * P1-05 测试治理配置与门禁单元测试（纯 unit/mock，绝不连接任何真实 PG 或外部服务）。
 *
 * 覆盖：
 * 1) G1–G9 manifest、98 用例静态计数序列、收集集合精确相等与交集为 0；
 * 2) 13 文件参数化默认库名逐字不变、合法 test_* env 生效、非法库名/变量冲突在 Pool/Client/config/db 之前 fail-closed；
 * 3) integration-gate 允许/拒绝矩阵与 CLI 退出码兼容；
 * 4) 11 项基线多重集门禁（PASS / 第 12 项失败 FAIL / skipped/pending/todo FAIL / 基线转绿漂移 FAIL / 套件防漏 FAIL）。
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, spawnSync, execFileSync } = require('child_process');

jest.setTimeout(180000);

const SERVER_DIR = path.resolve(__dirname, '..');
const WT_ROOT = path.resolve(SERVER_DIR, '..');
const {
  R03_PG_FILES,
  EXPECTED_R03_PG_CASE_COUNTS,
  BASELINE_UNIT_SUITES,
  computeExpectedSet,
  diffExactSet,
  evaluateCollectionResults,
} = require('../scripts/check-jest-collection.cjs');
const {
  GROUPS,
  LANE_A,
  LANE_B,
  CANONICAL_CASE_SEQUENCE,
  groupExpectedCases,
  evaluateManifest,
  assertGroupDbAllowed,
  buildGroupChildEnv,
  runGroupsScheduled,
} = require('../scripts/run-r03-pg-suite.cjs');
const {
  DEFAULT_FINGERPRINTS_PATH,
  normalizeNonStack,
  computeFingerprint,
  hashFingerprint,
  loadBaselineFingerprints,
  evaluateBaseline,
  buildCleanUnitEnv,
} = require('../scripts/check-unit-baseline.cjs');
const gate = require('../scripts/integration-gate');

const R03_SCRIPT = path.join(SERVER_DIR, 'scripts', 'run-r03-pg-suite.cjs');
const COLLECT_SCRIPT = path.join(SERVER_DIR, 'scripts', 'check-jest-collection.cjs');
const BASELINE_SCRIPT = path.join(SERVER_DIR, 'scripts', 'check-unit-baseline.cjs');
const GATE_CLI_SCRIPT = path.join(SERVER_DIR, 'scripts', 'check-integration-gate.cjs');
const GATE_LIB_SCRIPT = path.join(SERVER_DIR, 'scripts', 'integration-gate.js');
const SETUP_FILE = path.join(SERVER_DIR, 'test', 'r03PgSetup.js');

const ORIGINAL_DEFAULTS = {
  '__tests__/r03-pg/r03Closure.integration.test.js': 'test_hse_r03_impl_01',
  '__tests__/r03-pg/r03Core.integration.test.js': 'test_hse_r03_impl_01',
  '__tests__/r03-pg/r03Fix01.integration.test.js': 'test_hse_r03_impl_01',
  '__tests__/r03-pg/r03Fix02.integration.test.js': 'test_hse_r03_impl_01',
  '__tests__/r03-pg/r04-t0a-logout-revoke.integration.test.js': 'test_hse_r03_impl_01',
  '__tests__/r03-pg/r04-t0b-gap1-failclosed-pg.integration.test.js': 'test_hse_t0b_a_failclosed_01',
  '__tests__/r03-pg/r04-t0b-int-fix01-e2e.test.js': 'test_hse_t0b_int_fix01_01',
  '__tests__/r03-pg/r04-t0b-pkg1-pg-write.test.js': 'test_hse_t0b_pkg1_01',
  '__tests__/r03-pg/r04-t0b-pkg2-outbox-runtime.test.js': 'test_hse_t0b_pkg2_01',
  '__tests__/r03-pg/r04-t0b-pkg3-pg.integration.test.js': 'test_hse_t0b_pkg3_01',
  '__tests__/r03-pg/r04-t0b-pkg4-attachment-gc.test.js': 'test_hse_t0b_pkg4_01',
  '__tests__/r03-pg/r04-t3-schema-status.integration.test.js': 'test_hse_t0b_e_schema_01',
  '__tests__/r03-pg/r04-t5-reconcile-cli.integration.test.js': 'test_hse_t0b_d_reconcile_01',
};

let tempRoot = null;
let probeScriptPath = null;

const PROBE_LINES = [
  "'use strict';",
  "const Module = require('module');",
  "const path = require('path');",
  "const stats = { pools: [], clients: [], configDbLoaded: false, configDbEnvAtLoad: null };",
  "const noopAsync = async () => ({ rows: [] });",
  "class FakePool {",
  "  constructor(cfg) { this.cfg = cfg || {}; stats.pools.push({ database: this.cfg.database, host: this.cfg.host }); }",
  "  query() { return noopAsync(); }",
  "  connect() { return Promise.resolve({ query: noopAsync, release() {} }); }",
  "  on() {} end() { return Promise.resolve(); }",
  "}",
  "class FakeClient {",
  "  constructor(cfg) { this.cfg = cfg || {}; stats.clients.push({ database: this.cfg.database, host: this.cfg.host }); }",
  "  query() { return noopAsync(); }",
  "  connect() { return Promise.resolve(); }",
  "  end() { return Promise.resolve(); }",
  "}",
  "const fakePool = new Proxy({ query: noopAsync }, { get(t, k) { if (k in t) return t[k]; return () => {}; } });",
  "const origLoad = Module._load;",
  "Module._load = function (request, parent, isMain) {",
  "  if (request === 'pg') return { Pool: FakePool, Client: FakeClient };",
  "  if (/config[\\\\/]db$/.test(request)) {",
  "    stats.configDbLoaded = true;",
  "    stats.configDbEnvAtLoad = { DB_NAME: process.env.DB_NAME, DB_DATABASE: process.env.DB_DATABASE, R03_TEST_PG_DBNAME: process.env.R03_TEST_PG_DBNAME };",
  "    return { pool: fakePool, testConnection: async () => true, isConnected: () => true };",
  "  }",
  "  return origLoad.call(this, request, parent, isMain);",
  "};",
  "global.jest = { setTimeout() {}, mock() {}, unmock() {}, fn() { const f = () => undefined; f.mockImplementation = () => f; f.mockReturnValue = () => f; return f; }, spyOn() { return { mockRestore() {} }; }, restoreAllMocks() {}, resetAllMocks() {}, clearAllMocks() {} };",
  "global.beforeAll = () => {}; global.afterAll = () => {}; global.beforeEach = () => {}; global.afterEach = () => {};",
  "global.describe = () => {}; global.it = () => {}; global.test = () => {}; global.xit = () => {};",
  "global.expect = () => ({ toBe() {}, toEqual() {}, not: { toBe() {} } });",
  "let result;",
  "try {",
  "  require(process.env.PROBE_TARGET);",
  "  result = { ok: true, envAfter: { DB_NAME: process.env.DB_NAME, DB_DATABASE: process.env.DB_DATABASE, R03_TEST_PG_DBNAME: process.env.R03_TEST_PG_DBNAME, DB_HOST: process.env.DB_HOST }, poolCount: stats.pools.length, clientCount: stats.clients.length, poolDbs: stats.pools.map((p) => p.database), clientDbs: stats.clients.map((c) => c.database), configDbLoaded: stats.configDbLoaded, configDbEnvAtLoad: stats.configDbEnvAtLoad };",
  "} catch (e) {",
  "  result = { ok: false, errorMessage: e && e.message ? e.message : String(e), envAfter: { DB_NAME: process.env.DB_NAME, DB_DATABASE: process.env.DB_DATABASE, R03_TEST_PG_DBNAME: process.env.R03_TEST_PG_DBNAME, DB_HOST: process.env.DB_HOST }, poolCount: stats.pools.length, clientCount: stats.clients.length, poolDbs: stats.pools.map((p) => p.database), clientDbs: stats.clients.map((c) => c.database), configDbLoaded: stats.configDbLoaded, configDbEnvAtLoad: stats.configDbEnvAtLoad };",
  "}",
  "require('fs').writeSync(1, JSON.stringify(result));",
  "process.exit(0);",
].join('\n');

function minimalChildEnv(extra = {}) {
  const base = {
    PATH: process.env.PATH || '',
    SystemRoot: process.env.SystemRoot || 'C:\\Windows',
    PATHEXT: process.env.PATHEXT || '.COM;.EXE;.BAT;.CMD',
    TEMP: tempRoot || os.tmpdir(),
    TMP: tempRoot || os.tmpdir(),
    NODE_ENV: 'test',
    JWT_SECRET: 'r03-pg-integration-test-jwt-secret-0123456789abcdef',
    JWT_REFRESH_SECRET: 'r03-pg-integration-test-refresh-secret-fedcba9876543210',
    DB_HOST: '127.0.0.1',
    DB_USER: 'postgres',
    DB_PASSWORD: 'probe-placeholder-never-used-no-pg',
    FEISHU_SYNC_ENABLED: 'false',
    ATTACHMENT_STORAGE_DRIVER: 'mock',
    PORT: '0',
    NO_COLOR: '1',
    FORCE_COLOR: '0',
  };
  const nm = path.join(SERVER_DIR, 'node_modules');
  const realNm = fs.existsSync(nm) ? fs.realpathSync(nm) : nm;
  base.NODE_PATH = [...new Set([nm, realNm, process.env.NODE_PATH].filter(Boolean))].join(path.delimiter);
  return Object.assign(base, extra);
}

function runNodeJson(scriptPath, env, args = [], timeoutMs = 60000) {
  return new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    const child = spawn(process.execPath, [scriptPath, ...args], {
      cwd: SERVER_DIR,
      env,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch (_) { /* ignore */ }
    }, timeoutMs);
    child.stdout.on('data', (c) => { stdout += c.toString('utf8'); });
    child.stderr.on('data', (c) => { stderr += c.toString('utf8'); });
    child.on('close', (code) => {
      clearTimeout(timer);
      let parsed = null;
      const lines = stdout.trim().split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
      for (let i = lines.length - 1; i >= 0 && !parsed; i--) {
        try {
          const v = JSON.parse(lines[i]);
          if (v && typeof v === 'object' && Object.prototype.hasOwnProperty.call(v, 'ok')) parsed = v;
        } catch (_) { /* try previous line (skipping winston log lines) */ }
      }
      resolve({ code, stdout, stderr, parsed });
    });
    child.on('error', (err) => {
      clearTimeout(timer);
      resolve({ code: null, stdout, stderr: stderr + '\n' + err.message, parsed: null });
    });
  });
}

async function mapWithConcurrency(items, concurrency, fn) {
  const out = new Array(items.length);
  let cursor = 0;
  async function worker() {
    while (cursor < items.length) {
      const idx = cursor++;
      out[idx] = await fn(items[idx], idx);
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, Math.max(1, items.length)) }, () => worker()));
  return out;
}

function runProbeFile(absTarget, extraEnv) {
  // Sprint-09：隔离执行必须显式提供非 5432 测试端口；夹具默认注入 55432，不改变被测库名/主机断言。
  const env = minimalChildEnv({ DB_PORT: '55432', ...extraEnv, PROBE_TARGET: absTarget });
  return runNodeJson(probeScriptPath, env, [], 45000).then((r) => {
    if (!r.parsed) throw new Error(`probe 未输出 JSON (exit=${r.code}): stderr=${r.stderr.slice(-1500)} | stdoutTail=${r.stdout.slice(-800)}`);
    return r.parsed;
  });
}

beforeAll(() => {
  tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'p105-gov-unit-'));
  probeScriptPath = path.join(tempRoot, 'module-probe.cjs');
  fs.writeFileSync(probeScriptPath, PROBE_LINES, 'utf8');
});

afterAll(() => {
  if (tempRoot && fs.existsSync(tempRoot)) {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});

describe('P1-05 manifest、用例数与 Jest 收集治理', () => {
  test('G1–G9 manifest 13 文件、9 个独立 test_* 库、用例数总和 98 且 Lane A=58 / Lane B=40', () => {
    const ev = evaluateManifest();
    expect(ev.failedChecks).toEqual([]);
    expect(ev.pass).toBe(true);
    expect(GROUPS).toHaveLength(9);
    expect(new Set(GROUPS.map((g) => g.db)).size).toBe(9);
    for (const g of GROUPS) {
      expect(g.db).toMatch(/^test_[a-zA-Z0-9_]+$/);
      expect(g.db.toLowerCase()).not.toContain('safety_dashboard');
    }
    expect(LANE_A).toEqual(['G5', 'G6', 'G2', 'G7']);
    expect(LANE_B).toEqual(['G1', 'G4', 'G3', 'G8', 'G9']);
    expect(GROUPS.filter((g) => LANE_A.includes(g.id)).reduce((s, g) => s + groupExpectedCases(g), 0)).toBe(58);
    expect(GROUPS.filter((g) => LANE_B.includes(g.id)).reduce((s, g) => s + groupExpectedCases(g), 0)).toBe(40);
    // G2 组内固定顺序 gap1 -> Closure -> Core
    expect(GROUPS.find((g) => g.id === 'G2').files.map((f) => f.file)).toEqual([
      '__tests__/r03-pg/r04-t0b-gap1-failclosed-pg.integration.test.js',
      '__tests__/r03-pg/r03Closure.integration.test.js',
      '__tests__/r03-pg/r03Core.integration.test.js',
    ]);
  });

  test('13 文件静态 test/it 用例数严格为 14,15,11,4,2,3,7,8,13,7,6,3,5（合计 98）且目录恰好 13 个文件', () => {
    const counts = R03_PG_FILES.map((f) => {
      const src = fs.readFileSync(path.join(SERVER_DIR, f), 'utf8');
      expect(src.includes('\r')).toBe(false);
      return src.split('\n').filter((l) => /^\s*(?:test|it)(?:\.[a-zA-Z]+)?\s*\(/.test(l)).length;
    });
    expect(counts).toEqual(CANONICAL_CASE_SEQUENCE);
    expect(counts.join(',')).toBe('14,15,11,4,2,3,7,8,13,7,6,3,5');
    expect(counts.reduce((s, x) => s + x, 0)).toBe(98);
    for (let i = 0; i < R03_PG_FILES.length; i++) {
      expect(EXPECTED_R03_PG_CASE_COUNTS[R03_PG_FILES[i]]).toBe(counts[i]);
    }
    const dirEntries = fs.readdirSync(path.join(SERVER_DIR, '__tests__', 'r03-pg'));
    expect(dirEntries).toHaveLength(13);
    expect(dirEntries.sort()).toEqual(R03_PG_FILES.map((f) => path.basename(f)).sort());
  });

  test('run-r03-pg-suite.cjs --collect-only 子进程 exit 0、输出 98 用例与精确序列、0 次 PG 连接', () => {
    const r = spawnSync(process.execPath, [R03_SCRIPT, '--collect-only', '--out-dir', path.join(tempRoot, 'collect-only')], {
      cwd: SERVER_DIR,
      env: minimalChildEnv(),
      encoding: 'utf8',
      timeout: 90000,
      windowsHide: true,
    });
    expect(r.status).toBe(0);
    const out = JSON.parse(r.stdout.trim());
    expect(out.pass).toBe(true);
    expect(out.pgConnectionsMade).toBe(0);
    expect(out.totalExpectedCases).toBe(98);
    expect(out.canonicalStaticTotal).toBe(98);
    expect(out.canonicalStaticCaseSequence).toEqual([14, 15, 11, 4, 2, 3, 7, 8, 13, 7, 6, 3, 5]);
    expect(out.jestListCount).toBe(13);
  });

  test('runner 库名白名单与 --groups / --jobs 参数 fail-closed', () => {
    expect(() => assertGroupDbAllowed('safety_dashboard')).toThrow();
    expect(() => assertGroupDbAllowed('SAFETY_DASHBOARD')).toThrow();
    expect(() => assertGroupDbAllowed('postgres')).toThrow();
    expect(() => assertGroupDbAllowed('test_x_01')).not.toThrow();
    expect(() => buildGroupChildEnv('hse_prod')).toThrow();
    const badArgs1 = spawnSync(process.execPath, [R03_SCRIPT, '--groups', 'G99'], { cwd: SERVER_DIR, env: minimalChildEnv(), encoding: 'utf8' });
    expect(badArgs1.status).not.toBe(0);
    const badArgs2 = spawnSync(process.execPath, [R03_SCRIPT, '--jobs', '0'], { cwd: SERVER_DIR, env: minimalChildEnv(), encoding: 'utf8' });
    expect(badArgs2.status).not.toBe(0);
  });

  test('runGroupsScheduled 在 jobs=2 时按 Lane A/B 顺序且不并发同库，jobs=1 时严格 G1..G9 串行', async () => {
    const runningDbs = new Set();
    const starts = [];
    let activeCount = 0;
    let maxActive = 0;
    const fakeRun = async (g) => {
      expect(runningDbs.has(g.db)).toBe(false);
      runningDbs.add(g.db);
      activeCount++;
      maxActive = Math.max(maxActive, activeCount);
      starts.push(g.id);
      await new Promise((r) => setTimeout(r, 15));
      activeCount--;
      runningDbs.delete(g.db);
      return { id: g.id, pass: true };
    };
    const res2 = await runGroupsScheduled(['G1', 'G2', 'G5', 'G6'], 2, fakeRun);
    expect(res2.map((x) => x.id)).toEqual(['G1', 'G2', 'G5', 'G6']);
    expect(starts.slice(0, 2).sort()).toEqual(['G1', 'G5']);
    expect(maxActive).toBe(2);

    starts.length = 0;
    maxActive = 0;
    await runGroupsScheduled(['G3', 'G1', 'G2'], 1, fakeRun);
    expect(starts).toEqual(['G1', 'G2', 'G3']);
    expect(maxActive).toBe(1);
  });

  test('evaluateCollectionResults 纯函数对重叠、unit 混入 integration、r03-pg 混入、漏套件均判 FAIL', () => {
    const expectedUnit = BASELINE_UNIT_SUITES;
    const expectedIntegration = computeExpectedSet(require('../jest.integration.config.js'));
    const base = {
      unitFiles: [...BASELINE_UNIT_SUITES],
      integrationFiles: expectedIntegration,
      r03pgFiles: [...R03_PG_FILES],
      expectedUnitFiles: expectedUnit,
      expectedIntegrationFiles: expectedIntegration,
    };
    expect(evaluateCollectionResults(base).pass).toBe(true);

    const badIntegrationWithUnit = evaluateCollectionResults({
      ...base,
      integrationFiles: [...expectedIntegration, '__tests__/auth-gate.unit.test.js'],
    });
    expect(badIntegrationWithUnit.pass).toBe(false);
    expect(badIntegrationWithUnit.failedChecks.map((c) => c.name)).toEqual(
      expect.arrayContaining(['integration_zero_unit_files', 'unit_and_integration_intersection_empty'])
    );

    expect(evaluateCollectionResults({ ...base, unitFiles: [...base.unitFiles, '__tests__/r03-pg/r03Core.integration.test.js'] }).pass).toBe(false);
    expect(evaluateCollectionResults({ ...base, r03pgFiles: base.r03pgFiles.slice(0, 12) }).pass).toBe(false);
    expect(evaluateCollectionResults({ ...base, integrationFiles: base.integrationFiles.slice(1) }).pass).toBe(false);
    expect(evaluateCollectionResults({ ...base, unitFiles: base.unitFiles.filter((f) => f !== BASELINE_UNIT_SUITES[0]) }).pass).toBe(false);
    // 新增合法 unit 文件在默认模式下被允许（基线 124 仍在且与动态磁盘期望集合一致），但 --strict-unit-124 拒绝
    const expectedUnitWithExtra = [...expectedUnit, '__tests__/new-extra.unit.test.js'];
    const withExtraUnit = evaluateCollectionResults({ ...base, unitFiles: [...base.unitFiles, '__tests__/new-extra.unit.test.js'], expectedUnitFiles: expectedUnitWithExtra });
    expect(withExtraUnit.pass).toBe(true);
    expect(withExtraUnit.counts.unitTotalCollected).toBe(125);
    expect(evaluateCollectionResults({ ...base, unitFiles: [...base.unitFiles, '__tests__/new-extra.unit.test.js'], expectedUnitFiles: expectedUnitWithExtra, strictUnit124: true }).pass).toBe(false);
  });

  test('真实 --listTests 收集门禁：unit/integration/r03-pg 三者精确集合、交集为 0、exit 0', () => {
    const jsonOut = path.join(tempRoot, 'collection-report.json');
    const r = spawnSync(process.execPath, [COLLECT_SCRIPT, '--json-out', jsonOut], {
      cwd: SERVER_DIR,
      env: minimalChildEnv(),
      encoding: 'utf8',
      timeout: 120000,
      windowsHide: true,
    });
    expect(r.status).toBe(0);
    const report = JSON.parse(fs.readFileSync(jsonOut, 'utf8'));
    expect(report.pass).toBe(true);
    expect(report.counts.unitBaselineCollected).toBe(124);
    expect(report.counts.unitTotalCollected).toBe(124 + report.unitExtraBeyondBaseline.length);
    expect(report.unitExtraBeyondBaseline).toEqual(
      report.files.unit.filter((f) => !BASELINE_UNIT_SUITES.includes(f)).slice().sort()
    );
    expect(report.unitExtraBeyondBaseline).toContain('__tests__/test-governance-config.unit.test.js');
    expect(report.unitExtraBeyondBaseline.length).toBeGreaterThanOrEqual(1);
    expect(report.files.unit.filter((f) => f.includes('r03-pg'))).toEqual([]);
    expect(report.files.integration.filter((f) => f.endsWith('.unit.test.js'))).toEqual([]);
    expect(report.files.integration.filter((f) => f.includes('r03-pg') || f.toLowerCase().includes('standalone'))).toEqual([]);
    expect(diffExactSet(report.files.integration, report.expectedFromRules.integration).exact).toBe(true);
    expect(report.files.integration.filter((f) => report.files.unit.includes(f))).toEqual([]);
    expect(diffExactSet(report.files.r03pg, R03_PG_FILES).exact).toBe(true);
    expect(new Set(report.files.unit).size).toBe(report.files.unit.length);
  });

  test('jest.integration.config.js 保留 globalSetup 门控且不挂载 setupFilesAfterEnv/忽略 unit/r03-pg/standalone', () => {
    const cfg = require('../jest.integration.config.js');
    expect(cfg.globalSetup).toBe('<rootDir>/scripts/jest-integration-gate-setup.cjs');
    expect(cfg.setupFilesAfterEnv).toBeUndefined();
    expect(cfg.testTimeout).toBe(60000);
    expect(cfg.maxWorkers).toBe(1);
    expect(cfg.testPathIgnorePatterns).toEqual(expect.arrayContaining(['/node_modules/', '\\.unit\\.test\\.js$', '/__tests__/r03-pg/', '\\.standalone\\.test\\.js$']));
    const expectedInt = computeExpectedSet(cfg);
    expect(expectedInt.length).toBeGreaterThan(0);
    expect(expectedInt.some((f) => f.endsWith('.unit.test.js'))).toBe(false);
  });

  test('jest.integration.config.js 非覆写缺省值：干净 env 子进程加载 config + middleware/auth 不退出且不改写 DB_NAME', () => {
    const env = minimalChildEnv({ DB_NAME: 'test_governance_env_sentinel' });
    delete env.JWT_SECRET;
    delete env.JWT_REFRESH_SECRET;
    delete env.DB_PASSWORD;
    const script = [
      "require('./jest.integration.config.js');",
      "require('./middleware/auth.js');",
      "if (process.env.DB_NAME !== 'test_governance_env_sentinel') { process.exit(9); }",
      "if (process.env.JWT_SECRET && process.env.JWT_REFRESH_SECRET && process.env.DB_PASSWORD) { console.log('GOVERNANCE_DEFAULTS_OK'); } else { process.exit(8); }",
    ].join(' ');
    const r = spawnSync(process.execPath, ['-e', script], { cwd: SERVER_DIR, env, encoding: 'utf8', timeout: 30000, windowsHide: true });
    expect(r.status).toBe(0);
    expect(r.stdout).toContain('GOVERNANCE_DEFAULTS_OK');
  });
});

function expectResolvedDbReachedTarget(relFile, r, expectedDb) {
  const expected = { DB_NAME: expectedDb, DB_DATABASE: expectedDb, R03_TEST_PG_DBNAME: expectedDb };
  if (r.configDbLoaded) {
    expect(r.configDbEnvAtLoad).toMatchObject(expected);
  }
  if (relFile.includes('int-fix01') || relFile.includes('pkg1-pg-write')) {
    expect(r.poolDbs).toContain(expectedDb);
  }
  if (relFile.includes('gap1') || relFile.includes('pkg2-outbox')) {
    expect(r.poolCount).toBe(0); // Pool 在 beforeAll 创建（单测不执行 beforeAll），顶部 env 已同步为期望库
  }
}

describe('P1-05 13 文件与 r03PgSetup 参数化默认值、自定义 test_* 生效及连接前 fail-closed', () => {
  test.each(R03_PG_FILES.map((f) => [f, ORIGINAL_DEFAULTS[f]]))(
    '%s 未传 env 时默认库名与改造前逐字一致并在 Pool/config/db 前同步',
    async (relFile, defaultDb) => {
      const r = await runProbeFile(path.join(SERVER_DIR, relFile), {});
      expect(r.ok).toBe(true);
      expect(r.envAfter).toMatchObject({ DB_NAME: defaultDb, DB_DATABASE: defaultDb, R03_TEST_PG_DBNAME: defaultDb });
      expectResolvedDbReachedTarget(relFile, r, defaultDb);
    }
  );

  test.each(R03_PG_FILES.map((f, i) => [f, `test_p105_custom_${i + 1}`, i % 2 === 0 ? 'R03_TEST_PG_DBNAME' : 'DB_NAME']))(
    '%s 显式传合法 test_*（%s 单独传入）时解析并全量同步为该库',
    async (relFile, customDb, envKey) => {
      const r = await runProbeFile(path.join(SERVER_DIR, relFile), { [envKey]: customDb });
      expect(r.ok).toBe(true);
      expect(r.envAfter).toMatchObject({ DB_NAME: customDb, DB_DATABASE: customDb, R03_TEST_PG_DBNAME: customDb });
      expectResolvedDbReachedTarget(relFile, r, customDb);
    }
  );

  test('13 文件对全部非法库名（含大小写 safety_dashboard、空串、注入字符、非 test_）均在 Pool/Client/config/db 前抛错', async () => {
    const illegal = [
      'safety_dashboard', 'SAFETY_DASHBOARD', 'Safety_Dashboard_Test',
      'postgres', 'hse_prod', '', '   ', 'test_', 'test_bad;drop', 'foo_test', 'prod_test', 'test_bad-name',
    ];
    const jobs = [];
    for (const relFile of R03_PG_FILES) {
      for (const bad of illegal) {
        const useR03 = bad.length % 2 === 0;
        jobs.push({ relFile, bad, env: useR03 ? { R03_TEST_PG_DBNAME: bad } : { DB_NAME: bad }, key: useR03 ? 'R03_TEST_PG_DBNAME' : 'DB_NAME' });
      }
    }
    const results = await mapWithConcurrency(jobs, 8, async (j) => {
      const r = await runProbeFile(path.join(SERVER_DIR, j.relFile), j.env);
      return { j, r };
    });
    for (const { j, r } of results) {
      if (r.ok || r.poolCount > 0 || r.clientCount > 0 || r.configDbLoaded) {
        throw new Error(`未 fail-closed: ${j.relFile} ${j.key}=${JSON.stringify(j.bad)} -> ${JSON.stringify(r)}`);
      }
      expect(r.ok).toBe(false);
      expect(r.poolCount).toBe(0);
      expect(r.clientCount).toBe(0);
      expect(r.configDbLoaded).toBe(false);
    }
  });

  test('13 文件 R03_TEST_PG_DBNAME 与 DB_NAME 同时传入且不一致时 fail-closed 且不建 Pool/Client', async () => {
    const jobs = R03_PG_FILES.map((relFile) => ({ relFile }));
    const results = await mapWithConcurrency(jobs, 8, async (j) => ({
      j,
      r: await runProbeFile(path.join(SERVER_DIR, j.relFile), { R03_TEST_PG_DBNAME: 'test_r03_side', DB_NAME: 'test_dbname_side' }),
    }));
    for (const { r } of results) {
      expect(r.ok).toBe(false);
      expect(r.errorMessage).toContain('不一致');
      expect(r.poolCount).toBe(0);
      expect(r.clientCount).toBe(0);
      expect(r.configDbLoaded).toBe(false);
    }
  });

  test('r03PgSetup.js 默认库为 test_hse_r03_impl_01、同步三键并拒绝非法库名/非回环主机', async () => {
    const def = await runProbeFile(SETUP_FILE, {});
    expect(def.ok).toBe(true);
    expect(def.envAfter.DB_NAME).toBe('test_hse_r03_impl_01');
    expect(def.envAfter.R03_TEST_PG_DBNAME).toBe('test_hse_r03_impl_01');
    expect(def.envAfter.DB_DATABASE).toBe('test_hse_r03_impl_01');

    const custom = await runProbeFile(SETUP_FILE, { DB_NAME: 'test_setup_custom_1' });
    expect(custom.ok).toBe(true);
    expect(custom.envAfter.R03_TEST_PG_DBNAME).toBe('test_setup_custom_1');
    expect(custom.envAfter.DB_DATABASE).toBe('test_setup_custom_1');

    for (const badEnv of [
      { R03_TEST_PG_DBNAME: 'safety_dashboard' },
      { R03_TEST_PG_DBNAME: 'SAFETY_DASHBOARD' },
      { R03_TEST_PG_DBNAME: '' },
      { DB_NAME: 'postgres' },
      { R03_TEST_PG_DBNAME: 'test_a', DB_NAME: 'test_b' },
      { DB_HOST: '192.168.1.100' },
      { R03_TEST_PG_HOST: '10.0.0.1' },
    ]) {
      const r = await runProbeFile(SETUP_FILE, badEnv);
      expect(r.ok).toBe(false);
    }
  });

  test('13 文件 SQL 行号与 HEAD 逐行一致且未改业务断言（t3-schema-compat 审计对 r03-pg 零新增 occurrence）', () => {
    for (const rel of R03_PG_FILES) {
      const headText = execFileSync('git', ['show', `HEAD:server/${rel}`], { cwd: WT_ROOT, encoding: 'utf8' });
      const curText = fs.readFileSync(path.join(SERVER_DIR, rel), 'utf8');
      const headLines = headText.split('\n');
      const curLines = curText.split('\n');
      expect(curLines.length).toBe(headLines.length);
      const isSqlLine = (l) => /INSERT INTO|SELECT |UPDATE |DELETE FROM|CREATE TABLE|DROP TABLE/.test(l);
      const headSql = headLines.map((l, i) => [i + 1, l]).filter(([, l]) => isSqlLine(l));
      const curSql = curLines.map((l, i) => [i + 1, l]).filter(([, l]) => isSqlLine(l));
      expect(curSql).toEqual(headSql);
    }
  });
});

describe('integration-gate 允许/拒绝矩阵与 CLI 兼容', () => {
  const validBase = { ALLOW_INTEGRATION_TESTS: 'true', NODE_ENV: 'test', DB_NAME: 'test_hse_unit_ok_01' };

  test('导出函数向后兼容 checkIntegrationGate / assertIntegrationGate', () => {
    expect(typeof gate.checkIntegrationGate).toBe('function');
    expect(typeof gate.assertIntegrationGate).toBe('function');
    const setupSrc = fs.readFileSync(path.join(SERVER_DIR, 'scripts', 'jest-integration-gate-setup.cjs'), 'utf8');
    expect(setupSrc).toContain('assertIntegrationGate');
    const cliSrc = fs.readFileSync(GATE_CLI_SCRIPT, 'utf8');
    expect(cliSrc).toContain("require('./integration-gate')");
    expect(cliSrc).toContain('assertIntegrationGate');
  });

  test('允许矩阵：合法 test_* 库 + 显式授权 + test env + 回环主机通过', () => {
    const allowed = [
      validBase,
      { ...validBase, DB_HOST: '127.0.0.1' },
      { ...validBase, DB_HOST: 'localhost' },
      { ALLOW_INTEGRATION_TESTS: 'true', NODE_ENV: 'test', R03_TEST_PG_DBNAME: 'test_only_r03_1' },
      { ALLOW_INTEGRATION_TESTS: 'true', NODE_ENV: 'test', DB_DATABASE: 'test_only_dbdatabase' },
      { ...validBase, R03_TEST_PG_DBNAME: 'test_hse_unit_ok_01', DB_DATABASE: 'test_hse_unit_ok_01', DB_HOST: '127.0.0.1' },
    ];
    for (const env of allowed) expect(gate.checkIntegrationGate(env)).toEqual({ ok: true });
  });

  test('拒绝矩阵：未授权/非 test env/非 test_ 库名/safety_dashboard 大小写/空串/非回环/变量冲突一律拒绝', () => {
    const denied = [
      { ...validBase, ALLOW_INTEGRATION_TESTS: undefined },
      { ...validBase, ALLOW_INTEGRATION_TESTS: 'TRUE' },
      { ...validBase, ALLOW_INTEGRATION_TESTS: '1' },
      { ...validBase, NODE_ENV: 'development' },
      { ...validBase, NODE_ENV: 'production' },
      { ALLOW_INTEGRATION_TESTS: 'true', NODE_ENV: 'test' },
      ...['safety_dashboard', 'SAFETY_DASHBOARD', 'safety_dashboard_1', 'test_safety_dashboard', 'postgres', 'hse_prod', '', '   ', 'test_', 'test_bad;drop', 'foo_test', 'prod_test', 'test-a-b'].map((db) => ({ ...validBase, DB_NAME: db })),
      { ...validBase, DB_HOST: '10.1.2.3' },
      { ...validBase, DB_HOST: '8.8.8.8' },
      { ...validBase, DB_HOST: 'db.internal.example.com' },
      { ...validBase, R03_TEST_PG_HOST: '172.16.0.9' },
      { ...validBase, PGHOST: '192.168.0.2' },
      { ...validBase, R03_TEST_PG_DBNAME: 'test_other_1' },
      { ...validBase, DB_DATABASE: 'test_other_2' },
    ];
    for (const env of denied) {
      const cleanEnv = Object.fromEntries(Object.entries(env).filter(([, v]) => v !== undefined));
      const res = gate.checkIntegrationGate(cleanEnv);
      expect(res.ok).toBe(false);
      expect(typeof res.reason).toBe('string');
      expect(res.reason.length).toBeGreaterThan(0);
    }
  });

  test('两个门控 CLI 子进程对允许环境 exit 0、对非 test_ / safety_dashboard exit 1（且无需真实连接）', () => {
    for (const script of [GATE_CLI_SCRIPT, GATE_LIB_SCRIPT]) {
      const okR = spawnSync(process.execPath, [script], { cwd: SERVER_DIR, env: minimalChildEnv({ ...validBase, DB_HOST: '127.0.0.1' }), encoding: 'utf8' });
      expect(okR.status).toBe(0);
      for (const badDb of ['safety_dashboard', 'SAFETY_DASHBOARD', 'postgres', 'foo_test', '']) {
        const badR = spawnSync(process.execPath, [script], { cwd: SERVER_DIR, env: minimalChildEnv({ ...validBase, DB_NAME: badDb }), encoding: 'utf8' });
        expect(badR.status).toBe(1);
      }
    }
  });
});

function makeSyntheticBaselineJestJson(baseline) {
  const byFile = new Map();
  for (const b of baseline) {
    if (!byFile.has(b.file)) byFile.set(b.file, []);
    byFile.get(b.file).push(b);
  }
  const testResults = BASELINE_UNIT_SUITES.map((file) => {
    const fails = byFile.get(file) || [];
    const assertionResults = [];
    for (let k = 0; k < 5; k++) assertionResults.push({ fullName: `${file} synthetic pass ${k}`, status: 'passed', failureMessages: [] });
    for (const b of fails) {
      assertionResults.push({
        fullName: b.fullName,
        status: 'failed',
        failureMessages: [b.nonStackSummary + '\n    at Object.<anonymous> (D:\\mock-worktree\\server\\__tests__\\demo.test.js:10:5)\n    at D:\\mock-worktree\\server\\__tests__\\demo.test.js:20:7'],
      });
    }
    return {
      name: path.join(SERVER_DIR, file),
      status: fails.length > 0 ? 'failed' : 'passed',
      assertionResults,
      message: '',
      startTime: 0,
      endTime: 1,
    };
  });
  const out = { testResults };
  recountSyntheticTotals(out);
  return out;
}

function recountSyntheticTotals(json) {
  let total = 0, passed = 0, failed = 0, pending = 0, todo = 0, failedSuites = 0, passedSuites = 0;
  for (const tr of json.testResults) {
    let sf = 0;
    for (const a of tr.assertionResults || []) {
      total++;
      if (a.status === 'passed') passed++;
      else if (a.status === 'failed') { failed++; sf++; }
      else if (a.status === 'todo') todo++;
      else pending++;
    }
    if (sf > 0 || tr.status === 'failed') failedSuites++;
    else passedSuites++;
  }
  json.numTotalTests = total;
  json.numPassedTests = passed;
  json.numFailedTests = failed;
  json.numPendingTests = pending;
  json.numTodoTests = todo;
  json.numTotalTestSuites = json.testResults.length;
  json.numPassedTestSuites = passedSuites;
  json.numFailedTestSuites = failedSuites;
  json.numRuntimeErrorTestSuites = json.numRuntimeErrorTestSuites || 0;
  json.success = failed === 0 && failedSuites === 0 && pending === 0 && todo === 0;
  return json;
}

describe('unit 基线多重集指纹门禁（11 项基线样例）', () => {
  const baseline = loadBaselineFingerprints(DEFAULT_FINGERPRINTS_PATH);

  function runBaselineCliOnFixture(name, fixtureJson) {
    const dir = path.join(tempRoot, 'baseline-cases', name);
    fs.mkdirSync(dir, { recursive: true });
    const jsonFile = path.join(dir, 'fixture.jest.json');
    fs.writeFileSync(jsonFile, JSON.stringify(fixtureJson), 'utf8');
    const reportOut = path.join(dir, 'report.json');
    const r = spawnSync(process.execPath, [BASELINE_SCRIPT, '--json-file', jsonFile, '--out', reportOut], {
      cwd: SERVER_DIR,
      env: buildCleanUnitEnv(),
      encoding: 'utf8',
      timeout: 30000,
      windowsHide: true,
    });
    const report = JSON.parse(fs.readFileSync(reportOut, 'utf8'));
    return { status: r.status, report, stdoutJson: JSON.parse(r.stdout.trim()) };
  }

  test('基线 JSON 含 11 项合法 sha256 指纹且每项 sha256(file\\0fullName\\0norm) 自洽', () => {
    expect(baseline).toHaveLength(11);
    for (const b of baseline) {
      expect(b.fp).toMatch(/^[0-9a-f]{64}$/);
      expect(hashFingerprint(b.file, b.fullName, b.nonStackSummary)).toBe(b.fp);
    }
  });

  test('11 项基线样例判 PASS：baselineGateExitCode=0、expectedPassed = numTotalTests - 11、raw 与 gate 退出码分开', () => {
    const fx = makeSyntheticBaselineJestJson(baseline);
    const pure = evaluateBaseline(fx, baseline);
    expect(pure.failedChecks).toEqual([]);
    expect(pure.pass).toBe(true);
    expect(pure.baselineGateExitCode).toBe(0);
    expect(pure.expectedPassed).toBe(fx.numTotalTests - 11);
    expect(pure.metrics.numPassedTests).toBe(fx.numTotalTests - 11);

    const cli = runBaselineCliOnFixture('pass-11', fx);
    expect(cli.status).toBe(0);
    expect(cli.report.pass).toBe(true);
    expect(cli.report.baselineGateExitCode).toBe(0);
    expect(cli.stdoutJson.rawJestExitCode).toBe(1);
    expect(cli.report.rawJestExitCodeSource).toBe('inferred-from-jest-json-success-flag');
    expect(cli.report.rawJestExitCodeExact).toBe(false);
  });

  test('第 12 个新失败（含同计数不同指纹）判 FAIL 且 CLI exit 1', () => {
    // 12th failure appended
    const fx1 = makeSyntheticBaselineJestJson(baseline);
    const target1 = fx1.testResults.find((tr) => tr.status === 'passed');
    target1.status = 'failed';
    target1.assertionResults.push({ fullName: '第十二个全新失败用例', status: 'failed', failureMessages: ['Error: unexpected new failure #12'] });
    recountSyntheticTotals(fx1);
    const p1 = evaluateBaseline(fx1, baseline);
    expect(p1.pass).toBe(false);
    expect(p1.multiset.addedFailureCount).toBe(1);
    expect(p1.multiset.unmatchedBaselineCount).toBe(0);
    expect(runBaselineCliOnFixture('fail-12th', fx1).status).toBe(1);

    // 总数仍是 11 个失败，但其中一个基线失败换成另一个新失败 -> 多重集也必须 FAIL
    const fx2 = makeSyntheticBaselineJestJson(baseline);
    const failingSuite = fx2.testResults.find((tr) => tr.status === 'failed');
    const failedIdx = failingSuite.assertionResults.findIndex((a) => a.status === 'failed');
    failingSuite.assertionResults[failedIdx] = { fullName: '替换后的新失败', status: 'failed', failureMessages: ['Error: swapped failure with identical count'] };
    recountSyntheticTotals(fx2);
    expect(fx2.numFailedTests).toBe(11);
    const p2 = evaluateBaseline(fx2, baseline);
    expect(p2.pass).toBe(false);
    expect(p2.multiset.addedFailureCount).toBe(1);
    expect(p2.multiset.unmatchedBaselineCount).toBe(1);
    expect(runBaselineCliOnFixture('fail-swap-same-count', fx2).status).toBe(1);
  });

  test('基线失败原因文案变化（同 fullName 同计数）也判 FAIL', () => {
    const fx = makeSyntheticBaselineJestJson(baseline);
    const s = fx.testResults.find((tr) => tr.status === 'failed');
    const idx = s.assertionResults.findIndex((a) => a.status === 'failed');
    s.assertionResults[idx] = { ...s.assertionResults[idx], failureMessages: ['Error: completely different assertion message'] };
    const p = evaluateBaseline(fx, baseline);
    expect(p.pass).toBe(false);
    expect(p.failedChecks.map((c) => c.name)).toContain('failed_multiset_exact_match');
    expect(runBaselineCliOnFixture('fail-msg-changed', fx).status).toBe(1);
  });

  test('旧基线意外转绿/减少失败（多重集 unmatchedBaseline）判 FAIL 且 CLI exit 1', () => {
    const fx = makeSyntheticBaselineJestJson(baseline);
    const s = fx.testResults.find((tr) => tr.assertionResults.some((a) => a.status === 'failed'));
    const idx = s.assertionResults.findIndex((a) => a.status === 'failed');
    s.assertionResults[idx] = { fullName: s.assertionResults[idx].fullName, status: 'passed', failureMessages: [] };
    s.status = s.assertionResults.some((a) => a.status === 'failed') ? 'failed' : 'passed';
    recountSyntheticTotals(fx);
    const p = evaluateBaseline(fx, baseline);
    expect(p.pass).toBe(false);
    expect(p.multiset.unmatchedBaselineCount).toBe(1);
    expect(runBaselineCliOnFixture('fail-turned-green', fx).status).toBe(1);

    // 全部 11 项意外转绿（0 失败）同样 FAIL，绝不用 0 失败自动放行
    const allGreen = makeSyntheticBaselineJestJson([]);
    allGreen.testResults.forEach((tr) => { tr.status = 'passed'; });
    recountSyntheticTotals(allGreen);
    expect(evaluateBaseline(allGreen, baseline).pass).toBe(false);
    expect(runBaselineCliOnFixture('fail-all-turned-green', allGreen).status).toBe(1);
  });

  test.each(['skipped', 'pending', 'todo', 'disabled'])('出现 1 个 %s 即判 FAIL 且 CLI exit 1', (badStatus) => {
    const fx = makeSyntheticBaselineJestJson(baseline);
    const s = fx.testResults[0];
    const pIdx = s.assertionResults.findIndex((a) => a.status === 'passed');
    s.assertionResults[pIdx] = { fullName: s.assertionResults[pIdx].fullName, status: badStatus, failureMessages: [] };
    // 故意令顶层 numPendingTests 保持 0（除 todo 外），验证断言状态层本身即可拦截 skipped/pending/todo
    fx.numPendingTests = 0;
    fx.numTodoTests = badStatus === 'todo' ? 1 : 0;
    fx.numTotalTests = fx.testResults.reduce((sum, tr) => sum + tr.assertionResults.length, 0);
    let actualPassed = 0;
    for (const tr of fx.testResults) for (const a of tr.assertionResults) if (a.status === 'passed') actualPassed++;
    fx.numPassedTests = actualPassed;
    const p = evaluateBaseline(fx, baseline);
    expect(p.pass).toBe(false);
    expect(p.failedChecks.map((c) => c.name)).toContain('zero_skipped_pending_todo_disabled');
    const cli = runBaselineCliOnFixture('fail-status-' + badStatus, fx);
    expect(cli.status).toBe(1);
    expect(cli.report.baselineGateExitCode).toBe(1);
  });

  test('numPendingTests 或 numTodoTests 非 0、numRuntimeErrorTestSuites 非 0、套件无失败断言却 failed 均 FAIL', () => {
    const fx1 = makeSyntheticBaselineJestJson(baseline);
    fx1.numPendingTests = 1;
    expect(evaluateBaseline(fx1, baseline).pass).toBe(false);
    expect(runBaselineCliOnFixture('fail-numpending-1', fx1).status).toBe(1);

    const fx2 = makeSyntheticBaselineJestJson(baseline);
    fx2.numTodoTests = 1;
    expect(evaluateBaseline(fx2, baseline).pass).toBe(false);
    expect(runBaselineCliOnFixture('fail-numtodo-1', fx2).status).toBe(1);

    const fx3 = makeSyntheticBaselineJestJson(baseline);
    fx3.numRuntimeErrorTestSuites = 1;
    expect(evaluateBaseline(fx3, baseline).pass).toBe(false);
    expect(runBaselineCliOnFixture('fail-runtime-suite-1', fx3).status).toBe(1);

    const fx4 = makeSyntheticBaselineJestJson(baseline);
    fx4.testResults[0].status = 'failed';
    fx4.numFailedTestSuites += 1;
    fx4.numPassedTestSuites -= 1;
    const p4 = evaluateBaseline(fx4, baseline);
    expect(p4.pass).toBe(false);
    expect(p4.failedChecks.map((c) => c.name)).toContain('no_suite_failed_without_failed_assertions');
    expect(runBaselineCliOnFixture('fail-suite-without-assertions', fx4).status).toBe(1);
  });

  test('漏执行基线套件或非 unit/失败的新套件判 FAIL；合法全过的新增 unit 套件允许', () => {
    const missing = makeSyntheticBaselineJestJson(baseline);
    missing.testResults = missing.testResults.filter((_, i) => i !== 0);
    recountSyntheticTotals(missing);
    const pm = evaluateBaseline(missing, baseline);
    expect(pm.pass).toBe(false);
    expect(pm.failedChecks.map((c) => c.name)).toContain('baseline_124_unit_suites_executed');
    expect(runBaselineCliOnFixture('fail-missing-suite', missing).status).toBe(1);

    const extraPass = makeSyntheticBaselineJestJson(baseline);
    extraPass.testResults.push({
      name: path.join(SERVER_DIR, '__tests__/another-new.unit.test.js'),
      status: 'passed',
      assertionResults: [{ fullName: 'new pass', status: 'passed', failureMessages: [] }],
    });
    recountSyntheticTotals(extraPass);
    expect(evaluateBaseline(extraPass, baseline).pass).toBe(true);

    const extraBad = makeSyntheticBaselineJestJson(baseline);
    extraBad.testResults.push({
      name: path.join(SERVER_DIR, '__tests__/r03-pg/sneaky.integration.test.js'),
      status: 'passed',
      assertionResults: [{ fullName: 'sneaky pass', status: 'passed', failureMessages: [] }],
    });
    recountSyntheticTotals(extraBad);
    expect(evaluateBaseline(extraBad, baseline).pass).toBe(false);
    expect(runBaselineCliOnFixture('fail-extra-nonunit-suite', extraBad).status).toBe(1);
  });

  test('空基线与篡改指纹文件均判 FAIL（防改指纹白名单绕过）', () => {
    const fx = makeSyntheticBaselineJestJson(baseline);
    expect(evaluateBaseline(fx, []).pass).toBe(false);
    const tampered = baseline.map((b, i) => (i === 0 ? { ...b, fp: '0'.repeat(64) } : b));
    const pt = evaluateBaseline(fx, tampered);
    expect(pt.pass).toBe(false);
    expect(pt.failedChecks.map((c) => c.name)).toContain('baseline_fingerprints_self_consistent');

    const dir = path.join(tempRoot, 'tampered-fp');
    fs.mkdirSync(dir, { recursive: true });
    const fpFile = path.join(dir, 'fp.json');
    const fxFile = path.join(dir, 'fx.json');
    fs.writeFileSync(fpFile, JSON.stringify(tampered), 'utf8');
    fs.writeFileSync(fxFile, JSON.stringify(fx), 'utf8');
    const r = spawnSync(process.execPath, [BASELINE_SCRIPT, '--json-file', fxFile, '--fingerprints', fpFile, '--out-dir', dir], {
      cwd: SERVER_DIR, env: buildCleanUnitEnv(), encoding: 'utf8', windowsHide: true,
    });
    expect(r.status).toBe(1);
  });

  test('本机 b40 真实全量 baseline JSON 经 --json-file 评估 exit 0 且 rawJestExitCode=1 如实保留（若文件可读）', () => {
    const realJson = 'D:\\hse-temp-cache\\p1-wave1-parallel-01\\evidence\\baseline-full-jest\\full-b40-baseline-lf.jest.json';
    if (!fs.existsSync(realJson)) {
      // 在非集成机环境中用同构 fixture 验证（已在其它测试覆盖）
      return;
    }
    const r = spawnSync(process.execPath, [BASELINE_SCRIPT, '--json-file', realJson, '--out-dir', path.join(tempRoot, 'real-b40-gate')], {
      cwd: SERVER_DIR, env: buildCleanUnitEnv(), encoding: 'utf8', timeout: 30000, windowsHide: true,
    });
    expect(r.status).toBe(0);
    const out = JSON.parse(r.stdout.trim());
    expect(out.pass).toBe(true);
    expect(out.baselineGateExitCode).toBe(0);
    expect(out.rawJestExitCode).toBe(1);
    expect(out.expectedPassed).toBe(2198);
  });

  test('check-unit-baseline 干净 env 强制剥离 DB/连接变量并禁用集成测试授权', () => {
    process.env.ALLOW_INTEGRATION_TESTS = 'true';
    process.env.DATABASE_URL = 'postgres://127.0.0.1:5432/test_should_strip';
    process.env.PGHOST = '127.0.0.1';
    process.env.PGDATABASE = 'test_should_strip';
    try {
      const clean = buildCleanUnitEnv();
      for (const k of ['ALLOW_INTEGRATION_TESTS', 'DATABASE_URL', 'PGHOST', 'PGDATABASE', 'DB_NAME', 'DB_DATABASE', 'R03_TEST_PG_DBNAME', 'DB_PASSWORD']) {
        expect(clean[k]).toBeUndefined();
      }
      expect(clean.NODE_ENV).toBe('test');
    } finally {
      delete process.env.ALLOW_INTEGRATION_TESTS;
      delete process.env.DATABASE_URL;
      delete process.env.PGHOST;
      delete process.env.PGDATABASE;
      process.env.DB_NAME = 'test_database';
    }
  });

  test('normalizeNonStack 与 computeFingerprint 忽略堆栈行、路径、行列号与 ANSI 颜色', () => {
    const msg1 = 'Error: expect(received).toBe(expected)\n  at D:\\worktree\\a\\server\\x.test.js:12:3\nExpected: 1\nReceived: 2';
    const msg2 = '\u001b[31mError: expect(received).toBe(expected)\u001b[0m\n  at D:/other/b/server/x.test.js:99:88\nExpected: 1\nReceived: 2';
    expect(normalizeNonStack(msg1)).toBe(normalizeNonStack(msg2));
    const f1 = computeFingerprint('__tests__/x.test.js', 'case a', [msg1]);
    const f2 = computeFingerprint('__tests__/x.test.js', 'case a', [msg2]);
    expect(f1.fp).toBe(f2.fp);
  });
});

describe('package.json 与非授权保护文件边界', () => {
  test('package.json 保留默认 test 行为与依赖不新增，新增脚本指向存在文件', () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(SERVER_DIR, 'package.json'), 'utf8'));
    const headPkg = JSON.parse(execFileSync('git', ['show', 'HEAD:server/package.json'], { cwd: WT_ROOT, encoding: 'utf8' }));
    expect(pkg.scripts.test).toBe('cross-env NODE_ENV=test jest');
    expect(pkg.scripts['test:unit']).toBe('cross-env NODE_ENV=test jest');
    expect(pkg.dependencies).toEqual(headPkg.dependencies);
    expect(pkg.devDependencies).toEqual(headPkg.devDependencies);
    for (const k of ['test:r03-pg', 'test:r03-pg:collect', 'test:collect-check', 'test:baseline', 'test:governance']) {
      expect(typeof pkg.scripts[k]).toBe('string');
    }
    expect(pkg.scripts['test:r03-pg']).toContain('run-r03-pg-suite.cjs');
    expect(pkg.scripts['test:collect-check']).toContain('check-jest-collection.cjs');
    expect(pkg.scripts['test:baseline']).toContain('check-unit-baseline.cjs');
  });

  test('非 augFiles 保护文件（jest.config.js、test/setup.js、两个门控 .cjs）未被修改', () => {
    for (const rel of [
      'server/jest.config.js',
      'server/test/setup.js',
      'server/scripts/check-integration-gate.cjs',
      'server/scripts/jest-integration-gate-setup.cjs',
      'server/config/db.js',
      'server/services/externalRecordMapService.js',
    ]) {
      const headText = execFileSync('git', ['show', `HEAD:${rel}`], { cwd: WT_ROOT, encoding: 'utf8' });
      const curText = fs.readFileSync(path.join(WT_ROOT, rel), 'utf8');
      expect(curText.replace(/\r\n/g, '\n')).toBe(headText.replace(/\r\n/g, '\n'));
    }
  });
});
