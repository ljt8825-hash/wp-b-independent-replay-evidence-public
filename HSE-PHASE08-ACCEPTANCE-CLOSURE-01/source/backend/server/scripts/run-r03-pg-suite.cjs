'use strict';

/**
 * r03-pg 专属库组并行测试 runner（G1–G9，共 13 文件 98 用例）。
 *
 * 安全与诚实规则：
 * - 仅连接 127.0.0.1:5432 且匹配 ^test_[a-zA-Z0-9_]+$、不含 safety_dashboard 的隔离库；
 *   任何目标库非法立即 fail-closed，在 require('pg') / 创建任何连接之前退出（exit != 0）。
 * - 每个 Jest 子进程固定 --runInBand --ci；同组内文件按 manifest 固定顺序逐个进程串行执行；
 *   默认 J=2 按 Lane A（G5→G6→G2→G7，58 项）/ Lane B（G1→G4→G3→G8→G9，40 项）两通道并行。
 * - 组级运行前执行 integration-gate 纯函数校验与 check-integration-gate.cjs CLI 校验，并持有该库
 *   session 级 advisory lock 防止同库重入；核验 current_database() 与 pg_database 存在性。
 * - 测试前后只读快照 public 全部基表行数（READ ONLY 事务）：G8 强制前后 0 变化；其余组如实记录行数差与残留，
 *   绝不清理非测试行、绝不 TRUNCATE、绝不 DROP 库/表、绝不杀外部进程。
 * - 禁 --forceExit、禁 --passWithNoTests、禁重跑掩盖首次失败；保留每组/每文件原始 stdout/stderr 日志与 .jest.json。
 *   任一文件失败/计数漂移/跳过/运行异常或组门禁失败 => suite-summary.json pass=false 且脚本最终 exit != 0。
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, spawnSync, execFileSync } = require('child_process');

const {
  SERVER_DIR,
  JEST_BIN,
  R03_PG_FILES,
  EXPECTED_R03_PG_CASE_COUNTS,
  ensureNodePath,
  diffExactSet,
  runListTests,
} = require('./check-jest-collection.cjs');
const { normalizeNonStack } = require('./check-unit-baseline.cjs');
const {
  isValidTestDbName,
  assertValidTestDbName,
  assertLoopbackHost,
  resolveTestPort,
  checkIntegrationGate,
} = require('./integration-gate');

const PG_HOST = '127.0.0.1';
const PG_USER = 'postgres';

const GROUPS = Object.freeze([
  Object.freeze({
    id: 'G1',
    db: 'test_hse_r03_impl_01',
    files: Object.freeze([
      Object.freeze({ file: '__tests__/r03-pg/r03Fix01.integration.test.js', expectedCases: 11 }),
      Object.freeze({ file: '__tests__/r03-pg/r03Fix02.integration.test.js', expectedCases: 4 }),
      Object.freeze({ file: '__tests__/r03-pg/r04-t0a-logout-revoke.integration.test.js', expectedCases: 2 }),
    ]),
  }),
  Object.freeze({
    id: 'G2',
    db: 'test_hse_t0b_a_failclosed_01',
    files: Object.freeze([
      Object.freeze({ file: '__tests__/r03-pg/r04-t0b-gap1-failclosed-pg.integration.test.js', expectedCases: 3 }),
      Object.freeze({ file: '__tests__/r03-pg/r03Closure.integration.test.js', expectedCases: 14 }),
      Object.freeze({ file: '__tests__/r03-pg/r03Core.integration.test.js', expectedCases: 15 }),
    ]),
  }),
  Object.freeze({
    id: 'G3',
    db: 'test_hse_t0b_int_fix01_01',
    files: Object.freeze([
      Object.freeze({ file: '__tests__/r03-pg/r04-t0b-int-fix01-e2e.test.js', expectedCases: 7 }),
    ]),
  }),
  Object.freeze({
    id: 'G4',
    db: 'test_hse_t0b_pkg1_01',
    files: Object.freeze([
      Object.freeze({ file: '__tests__/r03-pg/r04-t0b-pkg1-pg-write.test.js', expectedCases: 8 }),
    ]),
  }),
  Object.freeze({
    id: 'G5',
    db: 'test_hse_t0b_pkg2_01',
    files: Object.freeze([
      Object.freeze({ file: '__tests__/r03-pg/r04-t0b-pkg2-outbox-runtime.test.js', expectedCases: 13 }),
    ]),
  }),
  Object.freeze({
    id: 'G6',
    db: 'test_hse_t0b_pkg3_01',
    files: Object.freeze([
      Object.freeze({ file: '__tests__/r03-pg/r04-t0b-pkg3-pg.integration.test.js', expectedCases: 7 }),
    ]),
  }),
  Object.freeze({
    id: 'G7',
    db: 'test_hse_t0b_pkg4_01',
    files: Object.freeze([
      Object.freeze({ file: '__tests__/r03-pg/r04-t0b-pkg4-attachment-gc.test.js', expectedCases: 6 }),
    ]),
  }),
  Object.freeze({
    id: 'G8',
    db: 'test_hse_t0b_e_schema_01',
    files: Object.freeze([
      Object.freeze({ file: '__tests__/r03-pg/r04-t3-schema-status.integration.test.js', expectedCases: 3 }),
    ]),
  }),
  Object.freeze({
    id: 'G9',
    db: 'test_hse_t0b_d_reconcile_01',
    files: Object.freeze([
      Object.freeze({ file: '__tests__/r03-pg/r04-t5-reconcile-cli.integration.test.js', expectedCases: 5 }),
    ]),
  }),
]);

const LANE_A = Object.freeze(['G5', 'G6', 'G2', 'G7']);
const LANE_B = Object.freeze(['G1', 'G4', 'G3', 'G8', 'G9']);
const CANONICAL_CASE_SEQUENCE = Object.freeze([14, 15, 11, 4, 2, 3, 7, 8, 13, 7, 6, 3, 5]);

function countStaticTestCases(source) {
  return source.split('\n').filter((l) => /^\s*(?:test|it)(?:\.[a-zA-Z]+)?\s*\(/.test(l)).length;
}

function groupExpectedCases(group) {
  return group.files.reduce((s, f) => s + f.expectedCases, 0);
}

function assertGroupDbAllowed(db) {
  assertValidTestDbName(db, '库组目标库名');
  if (db.toLowerCase().includes('safety_dashboard')) {
    throw new Error(`严禁目标库包含 safety_dashboard: ${db}`);
  }
  assertLoopbackHost(PG_HOST, 'PG 主机');
  return db;
}

function evaluateManifest(manifest = GROUPS, options = {}) {
  const serverDir = options.serverDir || SERVER_DIR;
  const checks = [];
  const add = (name, ok, detail) => checks.push({ name, ok: Boolean(ok), detail });

  const ids = manifest.map((g) => g.id);
  const expectedIds = ['G1', 'G2', 'G3', 'G4', 'G5', 'G6', 'G7', 'G8', 'G9'];
  const diffIds = diffExactSet(ids, expectedIds);
  add('nine_groups_exact_G1_to_G9', diffIds.exact, diffIds);

  const dbs = manifest.map((g) => g.db);
  add('nine_unique_dbs', new Set(dbs).size === dbs.length && dbs.length === 9, { dbs });

  const badDbs = dbs.filter((db) => !isValidTestDbName(db) || String(db).toLowerCase().includes('safety_dashboard'));
  add('all_group_dbs_safe_test_whitelist', badDbs.length === 0, { badDbs });

  const allFiles = manifest.flatMap((g) => g.files.map((f) => f.file));
  const fileSetDiff = diffExactSet(allFiles, R03_PG_FILES);
  add('manifest_files_exact_13_r03_pg_files', fileSetDiff.exact && allFiles.length === 13, fileSetDiff);
  add('no_file_assigned_to_multiple_groups', new Set(allFiles).size === allFiles.length, {
    totalEntries: allFiles.length,
    uniqueFiles: new Set(allFiles).size,
  });

  const expectedCaseMismatches = [];
  let totalExpected = 0;
  for (const g of manifest) {
    for (const f of g.files) {
      totalExpected += f.expectedCases;
      if (EXPECTED_R03_PG_CASE_COUNTS[f.file] !== f.expectedCases) {
        expectedCaseMismatches.push({ file: f.file, expected: f.expectedCases, manifest: f.expectedCases });
      }
    }
  }
  add('sum_expected_cases_98_and_per_file_contract', totalExpected === 98 && expectedCaseMismatches.length === 0, {
    totalExpected,
    expectedCaseMismatches,
  });

  const sortedManifestFiles = [...R03_PG_FILES].sort();
  const staticCountsByFile = {};
  const staticSeq = [];
  let staticMismatch = [];
  for (const rel of sortedManifestFiles) {
    const abs = path.join(serverDir, rel);
    let cnt = null;
    let readError = null;
    try {
      cnt = countStaticTestCases(fs.readFileSync(abs, 'utf8'));
    } catch (e) {
      readError = e.message;
    }
    staticCountsByFile[rel] = { count: cnt, error: readError, expected: EXPECTED_R03_PG_CASE_COUNTS[rel] };
    staticSeq.push(cnt);
    if (cnt !== EXPECTED_R03_PG_CASE_COUNTS[rel]) staticMismatch.push({ file: rel, count: cnt, expected: EXPECTED_R03_PG_CASE_COUNTS[rel] });
  }
  const canonicalStaticSeq = R03_PG_FILES.map((f) => staticCountsByFile[f] && staticCountsByFile[f].count);
  add('static_test_case_sequence_matches_14_15_..._5', staticMismatch.length === 0 && canonicalStaticSeq.join(',') === CANONICAL_CASE_SEQUENCE.join(','), {
    canonicalStaticSeq,
    expectedSequence: CANONICAL_CASE_SEQUENCE,
    staticMismatch,
  });

  const byId = new Map(manifest.map((g) => [g.id, g]));
  const laneSum = (ids) => ids.reduce((s, id) => s + (byId.get(id) ? groupExpectedCases(byId.get(id)) : 0), 0);
  const laneASum = laneSum(LANE_A);
  const laneBSum = laneSum(LANE_B);
  add('lane_a_58_and_lane_b_40_cases', laneASum === 58 && laneBSum === 40 && laneASum + laneBSum === 98, {
    laneA: LANE_A,
    laneACases: laneASum,
    laneB: LANE_B,
    laneBCases: laneBSum,
  });

  return {
    pass: checks.every((c) => c.ok),
    totalExpectedCases: totalExpected,
    checks,
    failedChecks: checks.filter((c) => !c.ok),
    staticCountsByFile,
    canonicalStaticSeq,
  };
}

function buildGroupChildEnv(db) {
  assertGroupDbAllowed(db);
  const suitePort = resolveTestPort(process.env);
  const env = { ...process.env };
  for (const k of [
    'DB_PASSWORD', 'DATABASE_URL', 'PGHOST', 'PGDATABASE', 'PGPASSWORD',
    'PGUSER', 'PGPORT', 'PGSERVICE', 'PGSERVICEFILE', 'PGPASSFILE',
  ]) delete env[k];
  const tempRoot = fs.existsSync('D:\\hse-temp-cache\\temp') ? 'D:\\hse-temp-cache\\temp' : os.tmpdir();
  Object.assign(env, {
    NODE_ENV: 'test',
    ALLOW_INTEGRATION_TESTS: 'true',
    DB_HOST: PG_HOST,
    DB_PORT: String(suitePort),
    DB_USER: PG_USER,
    DB_NAME: db,
    DB_DATABASE: db,
    R03_TEST_PG_DBNAME: db,
    R03_TEST_PG_HOST: PG_HOST,
    R03_TEST_PG_PORT: String(suitePort),
    R03_TEST_PG_USER: PG_USER,
    FEISHU_SYNC_ENABLED: 'false',
    ATTACHMENT_STORAGE_DRIVER: 'mock',
    PORT: '0',
    TEMP: tempRoot,
    TMP: tempRoot,
  });
  return ensureNodePath(env);
}

function runIntegrationGateCli(env) {
  const script = path.join(SERVER_DIR, 'scripts', 'check-integration-gate.cjs');
  const r = spawnSync(process.execPath, [script], {
    cwd: SERVER_DIR,
    env,
    encoding: 'utf8',
    timeout: 30000,
    windowsHide: true,
  });
  return {
    command: [process.execPath, script].join(' '),
    exitCode: r.status,
    ok: r.status === 0 && !r.error,
    stdout: String(r.stdout || '').trim(),
    stderr: String(r.stderr || '').trim(),
  };
}

function toServerRel(p) {
  const posix = String(p || '').replace(/\\/g, '/');
  const idx = posix.lastIndexOf('/server/');
  if (idx >= 0) return posix.slice(idx + 8);
  if (posix.startsWith('server/')) return posix.slice('server/'.length);
  return posix.replace(/^\.\//, '');
}

function quoteIdent(name) {
  return '"' + String(name).replace(/"/g, '""') + '"';
}

async function snapshotPublicTables(client) {
  const dbRow = await client.query('SELECT ' + 'current_database() AS db, count(*) OVER ()::int AS one_row');
  const ident = dbRow.rows[0] || {};
  const existsRes = await client.query('SELECT ' + 'count(*)::int AS n FROM pg_database WHERE datname = current_database()');
  const sessionsRes = await client.query(
    'SELECT ' + 'pid, application_name, state, client_addr::text AS client_addr FROM pg_stat_activity WHERE datname = current_database() AND pid <> pg_backend_pid()'
  );
  await client.query('BEGIN TRANSACTION READ ONLY');
  let tables = [];
  const counts = {};
  try {
    const tRes = await client.query(
      'SELECT ' + "table_name FROM information_schema.tables WHERE table_schema='public' AND table_type='BASE TABLE' ORDER BY table_name"
    );
    tables = tRes.rows.map((r) => r.table_name).filter((t) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(t));
    if (tables.length > 0) {
      const unionSql = tables
        .map((t) => 'SELECT ' + "'" + t + "' AS t, COUNT(*)::text AS n FROM public." + quoteIdent(t))
        .join(' UNION ALL ');
      const cRes = await client.query(unionSql);
      for (const row of cRes.rows) counts[row.t] = row.n;
    }
    await client.query('COMMIT');
  } catch (e) {
    try { await client.query('ROLLBACK'); } catch (_) { /* ignore rollback error */ }
    throw e;
  }
  return {
    capturedAt: new Date().toISOString(),
    currentDatabase: ident.db || null,
    tableCount: tables.length,
    tables,
    counts,
    dbExistsInCatalog: existsRes.rows[0] && existsRes.rows[0].n,
    otherSessions: sessionsRes.rows,
  };
}

function diffSnapshots(pre, post) {
  const diffs = [];
  const allTables = [...new Set([...(pre.tables || []), ...(post.tables || [])])].sort();
  for (const t of allTables) {
    const b = pre.counts[t];
    const a = post.counts[t];
    if (b !== a) diffs.push({ table: t, before: b === undefined ? null : b, after: a === undefined ? null : a });
  }
  return diffs;
}

function spawnFileJest(args, options) {
  const { cwd, env, stdoutPath, stderrPath, timeoutMs } = options;
  return new Promise((resolve) => {
    fs.writeFileSync(stdoutPath, '', 'utf8');
    fs.writeFileSync(stderrPath, '', 'utf8');
    let stdoutTail = '';
    let stderrTail = '';
    let timedOut = false;
    let spawnError = null;
    let settled = false;
    const t0 = Date.now();
    const startTime = new Date().toISOString();

    let child;
    try {
      child = spawn(process.execPath, args, {
        cwd,
        env,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (e) {
      resolve({ code: null, signal: null, error: e.message, timedOut: false, startTime, endTime: new Date().toISOString(), durationMs: 0, stdoutTail: '', stderrTail: '' });
      return;
    }

    const timer = setTimeout(() => {
      timedOut = true;
      try { child.kill('SIGKILL'); } catch (_) { /* best-effort kill of our own child only */ }
    }, timeoutMs);

    child.stdout.on('data', (chunk) => {
      const s = chunk.toString('utf8');
      try { fs.appendFileSync(stdoutPath, s, 'utf8'); } catch (_) { /* keep running, meta records below */ }
      stdoutTail = (stdoutTail + s).slice(-65536);
    });
    child.stderr.on('data', (chunk) => {
      const s = chunk.toString('utf8');
      try { fs.appendFileSync(stderrPath, s, 'utf8'); } catch (_) { /* keep running */ }
      stderrTail = (stderrTail + s).slice(-65536);
    });
    child.on('error', (err) => {
      spawnError = err.message;
    });
    child.on('close', (code, signal) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({
        code: typeof code === 'number' ? code : null,
        signal: signal || null,
        error: spawnError,
        timedOut,
        startTime,
        endTime: new Date().toISOString(),
        durationMs: Date.now() - t0,
        stdoutTail,
        stderrTail,
      });
    });
  });
}

async function runSingleFile(group, fileEntry, indexInGroup, outDir, env, timeoutMs) {
  const relFile = fileEntry.file;
  const absFile = path.join(SERVER_DIR, relFile);
  const baseNoExt = path.basename(relFile).replace(/\.test\.js$/, '').replace(/[^a-zA-Z0-9_-]/g, '_');
  const tag = `${group.id}-${String(indexInGroup + 1).padStart(2, '0')}-${baseNoExt}`;
  const jestJsonPath = path.join(outDir, `${tag}.jest.json`);
  const stdoutPath = path.join(outDir, `${tag}.stdout.log`);
  const stderrPath = path.join(outDir, `${tag}.stderr.log`);
  const metaPath = path.join(outDir, `${tag}.run-meta.json`);
  const cacheDir = path.join(outDir, 'cache', tag);
  fs.mkdirSync(cacheDir, { recursive: true });
  // 删除同名旧 JSON，杜绝复用固定 --out-dir 时把上一次结果误当本次结果
  if (fs.existsSync(jestJsonPath)) fs.unlinkSync(jestJsonPath);

  const args = [
    JEST_BIN,
    '--config', path.join(SERVER_DIR, 'jest.r03-pg.config.js'),
    '--runInBand',
    '--ci',
    '--no-cache',
    '--cacheDirectory', cacheDir,
    '--json',
    '--outputFile', jestJsonPath,
    '--runTestsByPath',
    absFile,
  ];
  const commandArgs = [process.execPath, ...args];
  const r = await spawnFileJest(args, { cwd: SERVER_DIR, env, stdoutPath, stderrPath, timeoutMs });

  let j = null;
  let parseError = null;
  if (fs.existsSync(jestJsonPath)) {
    try {
      j = JSON.parse(fs.readFileSync(jestJsonPath, 'utf8'));
    } catch (e) {
      parseError = e.message;
    }
  } else {
    parseError = 'Jest JSON 结果文件不存在';
  }

  const statuses = { passed: 0, failed: 0, skipped: 0, pending: 0, todo: 0, disabled: 0, other: 0 };
  const failed = [];
  let suiteNames = [];
  if (j && Array.isArray(j.testResults)) {
    suiteNames = j.testResults.map((tr) => toServerRel(tr.name));
    for (const tr of j.testResults) {
      for (const a of tr.assertionResults || []) {
        const s = Object.prototype.hasOwnProperty.call(statuses, a.status) ? a.status : 'other';
        statuses[s]++;
        if (a.status === 'failed') {
          const msg0 = String((a.failureMessages || [])[0] || '');
          failed.push({
            file: toServerRel(tr.name),
            fullName: a.fullName,
            nonStackSummary: normalizeNonStack(msg0),
            firstLine: msg0.split(/\r?\n/).map((x) => x.trim()).filter(Boolean)[0] || '',
            failureMessageHead: msg0.slice(0, 4000),
          });
        }
      }
    }
  }

  const nonZeroSkipLike = statuses.skipped + statuses.pending + statuses.todo + statuses.disabled + statuses.other;
  const expectedCount = fileEntry.expectedCases;
  const countsMatch = Boolean(j) &&
    j.numTotalTests === expectedCount &&
    j.numPassedTests === statuses.passed &&
    j.numFailedTests === statuses.failed &&
    j.numRuntimeErrorTestSuites === 0;
  const expectedSuiteRan = suiteNames.length === 1 && suiteNames[0] === relFile;
  const pass = Boolean(
    j &&
    !r.timedOut &&
    !r.error &&
    r.code === 0 &&
    parseError === null &&
    countsMatch &&
    expectedSuiteRan &&
    statuses.failed === 0 &&
    j.numFailedTests === 0 &&
    nonZeroSkipLike === 0
  );

  const xwp13Failures = failed.filter((f) =>
    relFile.endsWith('r04-t0b-pkg3-pg.integration.test.js') &&
    (f.fullName.includes('5 个并发事务对同一业务键 upsert') || /ux_external_record_map_feishu_rec|23505|MAP_RECORD_POINTER_CONFLICT/.test(f.failureMessageHead))
  );

  const meta = {
    group: group.id,
    db: group.db,
    file: relFile,
    expectedCases: expectedCount,
    pass,
    command: commandArgs.join(' '),
    commandArgs,
    cwd: SERVER_DIR,
    jestExitCode: r.code,
    signal: r.signal,
    timedOut: r.timedOut,
    spawnError: r.error,
    parseError,
    startTime: r.startTime,
    endTime: r.endTime,
    durationMs: r.durationMs,
    jestJsonPath,
    stdoutPath,
    stderrPath,
    numTotalTests: j ? j.numTotalTests : null,
    numPassedTests: j ? j.numPassedTests : null,
    numFailedTests: j ? j.numFailedTests : null,
    numPendingTests: j ? j.numPendingTests : null,
    numTodoTests: j ? j.numTodoTests : null,
    numRuntimeErrorTestSuites: j ? j.numRuntimeErrorTestSuites : null,
    assertionStatuses: statuses,
    expectedSuiteRan,
    countsMatch,
    failedAssertions: failed,
    xwp13FailureCount: xwp13Failures.length,
    xwp13Hit: xwp13Failures.length > 0,
    stdoutTail: r.stdoutTail.slice(-4000),
    stderrTail: r.stderrTail.slice(-4000),
  };
  fs.writeFileSync(metaPath, JSON.stringify(meta, null, 2) + '\n', 'utf8');
  return { ...meta, metaPath };
}

async function runGroup(group, options) {
  const { outDir, timeoutMs } = options;
  const startedAt = new Date().toISOString();
  const t0 = Date.now();
  const baseResult = {
    group: group.id,
    db: group.db,
    expectedCases: groupExpectedCases(group),
    startedAt,
    files: [],
  };

  // 1) 白名单与 loopback 校验（在任何 require('pg') 或建立连接之前）
  try {
    assertGroupDbAllowed(group.db);
  } catch (e) {
    return {
      ...baseResult,
      pass: false,
      rejectedBeforeConnect: true,
      dbConnected: false,
      reason: e.message,
      durationMs: Date.now() - t0,
    };
  }

  const env = buildGroupChildEnv(group.db);
  const gatePure = checkIntegrationGate(env);
  const gateCli = runIntegrationGateCli(env);
  if (!gatePure.ok || !gateCli.ok) {
    return {
      ...baseResult,
      pass: false,
      gateFailed: true,
      dbConnected: false,
      gate: { pure: gatePure, cli: gateCli },
      reason: 'integration-gate 门控未通过，未连接数据库、未启动 Jest',
      durationMs: Date.now() - t0,
    };
  }

  // 2) 所有库名校验和门控通过后才加载 pg 并连接目标库
  const { Client } = require('pg');
  const client = new Client({
    host: PG_HOST,
    port: resolveTestPort(process.env),
    user: PG_USER,
    database: group.db,
    connectionTimeoutMillis: 8000,
    query_timeout: 120000,
  });

  let connected = false;
  let lockAcquired = false;
  let pre = null;
  let post = null;
  let fileResults = [];
  let groupError = null;
  let currentDatabaseAfter = null;

  try {
    await client.connect();
    connected = true;
    const idRes = await client.query('SELECT ' + 'current_database() AS db, inet_server_addr()::text AS ip');
    const currentDb = idRes.rows[0] && idRes.rows[0].db;
    const serverIp = idRes.rows[0] && idRes.rows[0].ip;
    if (currentDb !== group.db) {
      throw new Error(`current_database()(${currentDb}) 与目标库(${group.db})不一致，拒绝执行测试`);
    }
    if (serverIp !== '127.0.0.1' && serverIp !== '::1' && !(serverIp || '').startsWith('127.')) {
      throw new Error(`inet_server_addr()(${serverIp}) 非回环地址，拒绝执行测试`);
    }

    const lockRes = await client.query('SELECT ' + 'pg_try_advisory_lock(hashtextextended($1, 0)) AS locked', ['r03-pg-suite:' + group.db]);
    lockAcquired = Boolean(lockRes.rows[0] && lockRes.rows[0].locked);
    if (!lockAcquired) {
      groupError = '目标库 session advisory lock 已被其他运行占用，拒绝并发重跑同库';
    } else {
      pre = await snapshotPublicTables(client);
      for (let i = 0; i < group.files.length; i++) {
        const fr = await runSingleFile(group, group.files[i], i, outDir, env, timeoutMs);
        fileResults.push(fr);
        // 单文件失败也继续把同组剩余已排定文件按原顺序跑完以获取完整 98 项事实（绝不重跑失败文件）
      }
      post = await snapshotPublicTables(client);
      const afterId = await client.query('SELECT ' + 'current_database() AS db');
      currentDatabaseAfter = afterId.rows[0] && afterId.rows[0].db;
    }
  } catch (e) {
    groupError = e && e.message ? e.message : String(e);
  } finally {
    if (connected) {
      if (lockAcquired) {
        try { await client.query('SELECT ' + 'pg_advisory_unlock(hashtextextended($1, 0)) AS unlocked', ['r03-pg-suite:' + group.db]); } catch (_) { /* session close releases */ }
      }
      try { await client.end(); } catch (_) { /* ignore close error */ }
    }
  }

  const rowDiffs = pre && post ? diffSnapshots(pre, post) : [];
  const tablesSame = Boolean(pre && post) && pre.tables.join('|') === post.tables.join('|');
  const rowCountsUnchanged = rowDiffs.length === 0 && tablesSame;
  const total = fileResults.reduce((s, x) => s + (x.numTotalTests || 0), 0);
  const passed = fileResults.reduce((s, x) => s + (x.numPassedTests || 0), 0);
  const failed = fileResults.reduce((s, x) => s + (x.numFailedTests || 0), 0);
  const skippedLike = fileResults.reduce((s, x) => {
    const st = x.assertionStatuses || {};
    return s + (st.skipped || 0) + (st.pending || 0) + (st.todo || 0) + (st.disabled || 0) + (st.other || 0);
  }, 0);
  const expectedSuiteFiles = group.files.map((f) => f.file);
  const ranSuiteFiles = fileResults.map((x) => x.file);
  const expectedFileOrderExact = expectedSuiteFiles.length === ranSuiteFiles.length && expectedSuiteFiles.every((f, idx) => f === ranSuiteFiles[idx]);
  const allFilesPass = fileResults.length === group.files.length && fileResults.every((x) => x.pass);
  const g8SnapshotExactOk = group.id === 'G8' ? rowCountsUnchanged && Boolean(pre && post && pre.dbExistsInCatalog === 1 && post.dbExistsInCatalog === 1) : true;
  const pass = Boolean(
    lockAcquired &&
    !groupError &&
    currentDatabaseAfter === group.db &&
    pre && pre.dbExistsInCatalog === 1 &&
    post && post.dbExistsInCatalog === 1 &&
    total === groupExpectedCases(group) &&
    failed === 0 &&
    skippedLike === 0 &&
    allFilesPass &&
    expectedFileOrderExact &&
    g8SnapshotExactOk
  );

  return {
    ...baseResult,
    pass,
    dbConnected: connected,
    lockAcquired,
    gate: { pure: gatePure, cli: gateCli },
    currentDatabaseBefore: pre ? pre.currentDatabase : null,
    currentDatabaseAfter,
    serverIdentityChecked: true,
    preSnapshot: pre,
    postSnapshot: post,
    rowCountDiffs: rowDiffs,
    rowCountsUnchanged,
    tablesUnchanged: tablesSame,
    g8SnapshotExactOk,
    groupError,
    fileOrder: ranSuiteFiles,
    expectedFileOrderExact,
    total,
    passed,
    failed,
    skippedLike,
    xwp13FailureCount: fileResults.reduce((s, x) => s + (x.xwp13FailureCount || 0), 0),
    xwp13Hit: fileResults.some((x) => x.xwp13Hit),
    files: fileResults,
    durationMs: Date.now() - t0,
    endedAt: new Date().toISOString(),
  };
}

async function runGroupsScheduled(selectedIds, jobs, runGroupFn) {
  const selectedSet = new Set(selectedIds);
  const groupById = new Map(GROUPS.map((g) => [g.id, g]));
  const results = new Map();

  if (jobs === 1) {
    for (const g of GROUPS) {
      if (!selectedSet.has(g.id)) continue;
      results.set(g.id, await runGroupFn(g));
    }
  } else if (jobs === 2) {
    const lanes = [
      LANE_A.filter((id) => selectedSet.has(id)),
      LANE_B.filter((id) => selectedSet.has(id)),
    ];
    await Promise.all(
      lanes.map(async (lane) => {
        for (const id of lane) {
          results.set(id, await runGroupFn(groupById.get(id)));
        }
      })
    );
  } else {
    const queue = [...LANE_A, ...LANE_B].filter((id) => selectedSet.has(id));
    let cursor = 0;
    async function worker() {
      while (cursor < queue.length) {
        const id = queue[cursor++];
        results.set(id, await runGroupFn(groupById.get(id)));
      }
    }
    const workerCount = Math.min(jobs, Math.max(1, queue.length));
    await Promise.all(Array.from({ length: workerCount }, () => worker()));
  }

  return GROUPS.filter((g) => selectedSet.has(g.id)).map((g) => results.get(g.id)).filter(Boolean);
}

function parseArgs(argv) {
  const opts = {
    collectOnly: false, jobs: 2, groups: null, outDir: null, jsonOut: null,
    timeoutMs: 360000, help: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--collect-only' || a === '--check-only') opts.collectOnly = true;
    else if (a === '--jobs') opts.jobs = Number(argv[++i]);
    else if (a === '--groups') opts.groups = String(argv[++i]).split(',').map((s) => s.trim().toUpperCase()).filter(Boolean);
    else if (a === '--out-dir') opts.outDir = argv[++i];
    else if (a === '--json-out') opts.jsonOut = argv[++i];
    else if (a === '--timeout-ms') opts.timeoutMs = Number(argv[++i]);
    else if (a === '--help' || a === '-h') opts.help = true;
    else throw new Error(`未知参数: ${a}`);
  }
  if (!Number.isInteger(opts.jobs) || opts.jobs < 1) throw new Error(`--jobs 必须为正整数，当前: ${opts.jobs}`);
  if (!Number.isFinite(opts.timeoutMs) || opts.timeoutMs < 1000) throw new Error(`--timeout-ms 不合法: ${opts.timeoutMs}`);
  if (opts.groups !== null) {
    const validIds = new Set(GROUPS.map((g) => g.id));
    if (opts.groups.length === 0) throw new Error('--groups 不能为空');
    const unknown = opts.groups.filter((id) => !validIds.has(id));
    if (unknown.length) throw new Error(`未知库组 ID: ${unknown.join(',')}`);
    opts.groups = [...new Set(opts.groups)];
  }
  return opts;
}

function runCollectOnly(options = {}) {
  const manifestEval = evaluateManifest(GROUPS, options);
  let listRun = null;
  if (manifestEval.pass && options.skipListTests !== true) {
    listRun = runListTests(path.join(SERVER_DIR, 'jest.r03-pg.config.js'), { label: 'r03-pg-collect-only' });
  }
  const listDiff = listRun ? diffExactSet(listRun.files, R03_PG_FILES) : null;
  const listOk = options.skipListTests === true ? true : Boolean(listRun && listRun.ok && listDiff && listDiff.exact && listRun.files.length === 13);
  const pass = manifestEval.pass && listOk;
  return {
    pass,
    mode: 'collect-only',
    pgConnectionsMade: 0,
    manifest: {
      groups: GROUPS.map((g) => ({ id: g.id, db: g.db, expectedCases: groupExpectedCases(g), files: g.files })),
      lanes: { laneA: LANE_A, laneB: LANE_B, laneACases: 58, laneBCases: 40 },
      totalExpectedCases: manifestEval.totalExpectedCases,
      canonicalStaticCaseSequence: manifestEval.canonicalStaticSeq,
      canonicalStaticTotal: manifestEval.canonicalStaticSeq.reduce((s, x) => s + (x || 0), 0),
    },
    manifestChecks: manifestEval.checks,
    jestListTests: listRun
      ? { ok: listRun.ok, jestExitCode: listRun.jestExitCode, command: listRun.command, count: listRun.files.length, diff: listDiff, parseError: listRun.parseError, stderr: listRun.stderr }
      : null,
    failedChecks: manifestEval.failedChecks,
  };
}

function defaultOutDir() {
  const base = fs.existsSync('D:\\hse-temp-cache\\temp') ? 'D:\\hse-temp-cache\\temp' : os.tmpdir();
  const ts = new Date().toISOString().replace(/[:.]/g, '-');
  return path.join(base, `r03-pg-suite-${ts}-${process.pid}`);
}

async function main(argv = process.argv.slice(2)) {
  const opts = parseArgs(argv);
  if (opts.help) {
    process.stdout.write('Usage: node scripts/run-r03-pg-suite.cjs [--collect-only] [--groups G1,G2] [--jobs 2] [--out-dir <dir>] [--timeout-ms <ms>]\n');
    return 0;
  }

  if (opts.collectOnly) {
    const report = runCollectOnly();
    if (opts.outDir || opts.jsonOut) {
      const target = opts.jsonOut ? path.resolve(opts.jsonOut) : path.join(path.resolve(opts.outDir), 'collect-only-report.json');
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, JSON.stringify(report, null, 2) + '\n', 'utf8');
    }
    process.stdout.write(JSON.stringify({
      pass: report.pass,
      mode: report.mode,
      pgConnectionsMade: report.pgConnectionsMade,
      totalExpectedCases: report.manifest.totalExpectedCases,
      canonicalStaticCaseSequence: report.manifest.canonicalStaticCaseSequence,
      canonicalStaticTotal: report.manifest.canonicalStaticTotal,
      jestListCount: report.jestListTests ? report.jestListTests.count : null,
      failedChecks: report.failedChecks.map((c) => c.name),
    }, null, 2) + '\n');
    return report.pass ? 0 : 1;
  }

  // 实跑模式：先对全部选中库组做白名单预校验，任何非法库名在连接任何库前立即失败
  const selectedIds = opts.groups || GROUPS.map((g) => g.id);
  const selectedGroups = GROUPS.filter((g) => selectedIds.includes(g.id));
  for (const g of selectedGroups) assertGroupDbAllowed(g.db);

  const outDir = path.resolve(opts.outDir || defaultOutDir());
  fs.mkdirSync(outDir, { recursive: true });
  ensureNodePath(process.env);

  const wtRoot = path.resolve(SERVER_DIR, '..');
  let gitStatusBefore = null;
  try { gitStatusBefore = execFileSync('git', ['status', '--porcelain'], { cwd: wtRoot, encoding: 'utf8' }); } catch (_) { /* non-git env */ }

  const startedAt = new Date().toISOString();
  const t0 = Date.now();
  const groups = await runGroupsScheduled(selectedIds, opts.jobs, (g) => runGroup(g, { outDir, timeoutMs: opts.timeoutMs }));

  let gitStatusAfter = null;
  try { gitStatusAfter = execFileSync('git', ['status', '--porcelain'], { cwd: wtRoot, encoding: 'utf8' }); } catch (_) { /* ignore */ }

  const total = groups.reduce((s, g) => s + (g.total || 0), 0);
  const passed = groups.reduce((s, g) => s + (g.passed || 0), 0);
  const failed = groups.reduce((s, g) => s + (g.failed || 0), 0);
  const skippedLike = groups.reduce((s, g) => s + (g.skippedLike || 0), 0);
  const expectedCases = selectedGroups.reduce((s, g) => s + groupExpectedCases(g), 0);
  const xwp13FailureCount = groups.reduce((s, g) => s + (g.xwp13FailureCount || 0), 0);
  const allFailedAssertions = groups.flatMap((g) => (g.files || []).flatMap((f) => f.failedAssertions || []));
  const expectedRanCount = groups.length === selectedGroups.length;

  const pass = Boolean(
    groups.every((g) => g.pass) &&
    total === expectedCases &&
    failed === 0 &&
    skippedLike === 0 &&
    expectedRanCount
  );

  const summary = {
    pass,
    mode: 'real-pg-g1-g9',
    startedAt,
    endedAt: new Date().toISOString(),
    durationMs: Date.now() - t0,
    runnerCommand: [process.execPath, ...process.argv.slice(1)].join(' '),
    options: { jobs: opts.jobs, groups: selectedIds, outDir, timeoutMs: opts.timeoutMs, laneA: LANE_A, laneB: LANE_B },
    gitStatusBefore,
    gitStatusAfter,
    totals: {
      groupsSelected: selectedGroups.length,
      groupsPassed: groups.filter((g) => g.pass).length,
      groupsFailed: groups.filter((g) => !g.pass).length,
      filesExecuted: groups.reduce((s, g) => s + (g.files ? g.files.length : 0), 0),
      expectedCases,
      totalTests: total,
      passedTests: passed,
      failedTests: failed,
      skippedLike,
      xwp13FailureCount,
      otherFailureCount: Math.max(0, failed - xwp13FailureCount),
    },
    xwp13Statement: 'XWP-13 并发 upsert 竞态属 P1-06 范围，P1-05 未修复也不冒充修复；命中时保留首次失败原始日志且不自动重跑。',
    groups,
    failedAssertions: allFailedAssertions,
  };
  fs.writeFileSync(path.join(outDir, 'suite-summary.json'), JSON.stringify(summary, null, 2) + '\n', 'utf8');

  process.stdout.write(JSON.stringify({
    pass: summary.pass,
    outDir,
    summaryFile: path.join(outDir, 'suite-summary.json'),
    totals: summary.totals,
    groups: groups.map((g) => ({ group: g.group, db: g.db, pass: g.pass, total: g.total, passed: g.passed, failed: g.failed, xwp13FailureCount: g.xwp13FailureCount, rowCountsUnchanged: g.rowCountsUnchanged, groupError: g.groupError || null })),
  }, null, 2) + '\n');
  return summary.pass ? 0 : 1;
}

if (require.main === module) {
  main(process.argv.slice(2)).then(
    (code) => { process.exitCode = code; },
    (err) => {
      process.stderr.write('[run-r03-pg-suite] ERROR: ' + (err && err.stack ? err.stack : String(err)) + '\n');
      process.exitCode = 1;
    }
  );
}

module.exports = {
  GROUPS,
  LANE_A,
  LANE_B,
  CANONICAL_CASE_SEQUENCE,
  countStaticTestCases,
  groupExpectedCases,
  assertGroupDbAllowed,
  evaluateManifest,
  buildGroupChildEnv,
  runCollectOnly,
  runGroupsScheduled,
  parseArgs,
  main,
};
