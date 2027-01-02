#!/usr/bin/env node
/**
 * T3 数据结构兼容性 — 本地隔离库只读 --status 工具
 *
 * 安全红线：
 *   - 绝不读取 server/.env、绝不使用 process.env.DB_NAME / DB_DATABASE 兜底；--db 必填；
 *   - 连接前强制校验 --db 匹配 /^test_[a-zA-Z0-9_]+$/ 且非 safety_dashboard，且 --expect-db（若给）等于 --db；
 *   - 校验失败退出码 2、stdout 纯 JSON 错误、clientFactory 调用 0 次；
 *   - 连接后 SELECT current_database() 核对库名，BEGIN TRANSACTION READ ONLY 并用
 *     SELECT current_setting('transaction_read_only') 验证为 'on'；
 *   - 全程只执行 SELECT（外加 BEGIN / ROLLBACK），结束 ROLLBACK 并关闭连接；
 *   - 本地测试库结果绝不作为生产库结构证据（notEvidenceOfProductionSchema: true）。
 *
 * 用法：
 *   node scripts/check-t3-schema-status.cjs --status --db test_xxx [--expect-db test_xxx] [--host 127.0.0.1] [--port 5432] [--user postgres]
 *   node scripts/check-t3-schema-status.cjs --help
 */
'use strict';

const fs = require('fs');
const path = require('path');

const SCOPE = 'local-isolated-test-database-only';
const TARGET_TABLES = Object.freeze(['employee', 'employee_assignment', 'hse_org_unit', 'users']);
const R03_CORE_TABLES = Object.freeze([
  'training_activity_records',
  'employee_induction_records',
  'wechat_user_bindings',
  'biz_attachments',
  'pg_sync_outbox',
  'external_record_map',
]);
const ATTACHMENT_GC_TABLES = Object.freeze(['attachment_storage_gc_tasks']);
const LEDGER_TABLES = Object.freeze(['schema_migrations']);

const AUDIT_JSON_PATH = path.join(__dirname, '..', 'db', 'audit', 't3-schema-compat-audit.json');
const TEST_DB_NAME_RE = /^test_[a-zA-Z0-9_]+$/;

function cmpStr(a, b) {
  const sa = String(a);
  const sb = String(b);
  return sa < sb ? -1 : sa > sb ? 1 : 0;
}

function defaultClientFactory(config) {
  // 延迟 require('pg')：参数校验失败的路径完全不加载 pg、不建立任何连接
  const { Client } = require('pg');
  // 本地隔离库为 trust 认证：绝不传 password，也不读取 DB_PASSWORD 环境变量或 .env
  return new Client(config);
}

function parseArgs(argv) {
  const opts = {
    help: false,
    status: false,
    db: undefined,
    expectDb: undefined,
    host: '127.0.0.1',
    port: undefined,
    user: 'postgres',
  };
  const errors = [];

  function takeValue(arg, name, next, idxRef) {
    if (arg.startsWith(name + '=')) return { matched: true, value: arg.slice(name.length + 1) };
    if (arg === name) {
      if (idxRef.i + 1 >= argv.length) {
        errors.push(name + ' 缺少参数值');
        return { matched: true, value: undefined };
      }
      idxRef.i += 1;
      return { matched: true, value: argv[idxRef.i] };
    }
    return { matched: false };
  }

  const idxRef = { i: 0 };
  for (; idxRef.i < argv.length; idxRef.i++) {
    const arg = argv[idxRef.i];
    if (arg === '--help' || arg === '-h') {
      opts.help = true;
      continue;
    }
    if (arg === '--status') {
      opts.status = true;
      continue;
    }
    let r;
    r = takeValue(arg, '--db', null, idxRef);
    if (r.matched) { opts.db = r.value; continue; }
    r = takeValue(arg, '--expect-db', null, idxRef);
    if (r.matched) { opts.expectDb = r.value; continue; }
    r = takeValue(arg, '--host', null, idxRef);
    if (r.matched) { opts.host = r.value; continue; }
    r = takeValue(arg, '--port', null, idxRef);
    if (r.matched) { opts.port = r.value; continue; }
    r = takeValue(arg, '--user', null, idxRef);
    if (r.matched) { opts.user = r.value; continue; }
    errors.push('未知参数: ' + arg);
  }

  if (opts.port !== undefined && opts.port !== null && String(opts.port).trim() !== '') {
    const portStr = String(opts.port);
    if (!/^\d+$/.test(portStr) || Number(portStr) < 1 || Number(portStr) > 65535) {
      errors.push('--port 必须是 1..65535 的整数');
    } else {
      opts.port = Number(portStr);
    }
  }
  return { opts, errors };
}

function validateStatusOptions(opts) {
  if (!opts || typeof opts.db !== 'string' || opts.db.length === 0) {
    return {
      ok: false,
      code: 'MISSING_DB',
      message: '必须显式传入 --db <name>（本工具不读取 .env，也不使用 process.env.DB_NAME 兜底）',
    };
  }
  if (!TEST_DB_NAME_RE.test(opts.db) || opts.db === 'safety_dashboard') {
    return {
      ok: false,
      code: 'INVALID_TEST_DB_NAME',
      message: '--db 必须匹配 /^test_[a-zA-Z0-9_]+$/ 且不等于 safety_dashboard（当前: ' + opts.db + '）',
    };
  }
  if (opts.expectDb !== undefined && opts.expectDb !== opts.db) {
    return {
      ok: false,
      code: 'EXPECT_DB_MISMATCH',
      message: '--expect-db (' + opts.expectDb + ') 与 --db (' + opts.db + ') 不一致，拒绝连接',
    };
  }
  const portNum = Number(opts.port);
  if (opts.port === undefined || opts.port === null || opts.port === '' || !Number.isInteger(portNum) || portNum < 1024 || portNum > 65535 || portNum === 5432) {
    return { ok: false, code: 'INVALID_PORT', message: '--port 必须显式指定为 1024..65535 且不得为默认 5432' };
  }
  return { ok: true };
}

function makeErrorResult(code, message, extra) {
  return {
    ok: false,
    scope: SCOPE,
    notEvidenceOfProductionSchema: true,
    error: { code, message },
    ...(extra || {}),
  };
}

function loadExpectedRuntimeColumns(auditJsonOverride) {
  let audit = auditJsonOverride;
  if (!audit) {
    audit = JSON.parse(fs.readFileSync(AUDIT_JSON_PATH, 'utf8'));
  }
  const expected = new Map();
  for (const occ of audit.occurrences || []) {
    if (!occ || occ.refType !== 'column' || !occ.column) continue;
    if (occ.codeCategory !== 'runtime-static' && occ.codeCategory !== 'runtime-dynamic') continue;
    if (occ.sourceKind && occ.sourceKind !== 'js-string-literal') continue;
    if (!expected.has(occ.table)) expected.set(occ.table, new Set());
    expected.get(occ.table).add(occ.column);
  }
  const out = {};
  for (const [table, set] of expected.entries()) {
    out[table] = [...set].sort(cmpStr);
  }
  return out;
}

function quoteIdent(name) {
  return '"' + String(name).replace(/"/g, '""') + '"';
}

/**
 * 执行只读 status 报告（纯函数式返回 { exitCode, result }，不写 stdout/stderr，便于单测注入 clientFactory spy）。
 */
async function runStatus(options, deps = {}) {
  const opts = {
    host: '127.0.0.1',
    user: 'postgres',
    ...options,
  };
  const validation = validateStatusOptions(opts);
  if (!validation.ok) {
    // 连接前拒绝：不调用 clientFactory，不读取任何环境变量或 .env
    return {
      exitCode: 2,
      result: makeErrorResult(validation.code, validation.message, {
        databaseRequested: opts.db === undefined ? null : opts.db,
        clientFactoryCalls: 0,
      }),
    };
  }

  const clientFactory = deps.clientFactory || defaultClientFactory;
  const expectedColumnsMap = loadExpectedRuntimeColumns(deps.auditJson);

  const config = {
    host: opts.host || '127.0.0.1',
    port: Number(opts.port),
    user: opts.user || 'postgres',
    database: opts.db,
    connectionTimeoutMillis: 5000,
  };

  const allTables = [
    ...TARGET_TABLES,
    ...R03_CORE_TABLES,
    ...ATTACHMENT_GC_TABLES,
    ...LEDGER_TABLES,
  ];
  const allTableSet = new Set(allTables);
  const expectedForTable = (t) => expectedColumnsMap[t] || [];

  let client = null;
  let connected = false;
  let txStarted = false;

  try {
    client = clientFactory(config);
    await client.connect();
    connected = true;

    const dbRes = await client.query('SELECT current_database() AS db_name');
    const actualDb = dbRes && dbRes.rows && dbRes.rows[0] ? dbRes.rows[0].db_name : null;
    if (actualDb !== opts.db) {
      return {
        exitCode: 2,
        result: makeErrorResult(
          'CURRENT_DATABASE_MISMATCH',
          'SELECT current_database() 返回 ' + String(actualDb) + '，与 --db ' + opts.db + ' 不一致，已拒绝继续查询',
          { databaseRequested: opts.db, currentDatabase: actualDb, readOnly: false }
        ),
      };
    }

    await client.query('BEGIN TRANSACTION READ ONLY');
    txStarted = true;

    const roRes = await client.query("SELECT current_setting('transaction_read_only') AS transaction_read_only");
    const roSetting = roRes && roRes.rows && roRes.rows[0] ? roRes.rows[0].transaction_read_only : null;
    if (roSetting !== 'on') {
      return {
        exitCode: 2,
        result: makeErrorResult(
          'READ_ONLY_NOT_ENABLED',
          'transaction_read_only 当前值为 ' + String(roSetting) + '，未能确认只读模式，已中止',
          { databaseRequested: opts.db, currentDatabase: actualDb, readOnly: false }
        ),
      };
    }

    // 1) 表存在性：pg_catalog.pg_class JOIN pg_catalog.pg_namespace
    const existsRes = await client.query(
      'SELECT c.relname AS table_name FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = $1 AND c.relkind IN ($2, $3) AND c.relname = ANY($4::text[]) ORDER BY c.relname',
      ['public', 'r', 'p', allTables]
    );
    const existingSet = new Set((existsRes.rows || []).map((r) => r.table_name));

    // 2) 实际列清单：information_schema.columns
    const colRes = await client.query(
      'SELECT table_name, column_name, data_type, is_nullable, ordinal_position FROM information_schema.columns WHERE table_schema = $1 AND table_name = ANY($2::text[]) ORDER BY table_name, ordinal_position',
      ['public', allTables]
    );
    const columnsByTable = new Map();
    for (const t of allTables) columnsByTable.set(t, []);
    for (const row of colRes.rows || []) {
      if (!allTableSet.has(row.table_name)) continue;
      if (!columnsByTable.has(row.table_name)) columnsByTable.set(row.table_name, []);
      columnsByTable.get(row.table_name).push(row);
    }

    const tables = {};
    for (const t of allTables) {
      const exists = existingSet.has(t);
      const details = exists ? columnsByTable.get(t) || [] : [];
      const actualCols = details.map((d) => d.column_name);
      const actualSet = new Set(actualCols);
      const expected = expectedForTable(t);
      tables[t] = {
        exists,
        columns: actualCols,
        expectedReferencesPresent: exists ? expected.filter((c) => actualSet.has(c)) : [],
        expectedReferencesMissing: exists ? expected.filter((c) => !actualSet.has(c)) : expected.slice(),
        runtimeJsSqlExpectedColumns: expected,
        columnDetails: details.map((d) => ({
          column_name: d.column_name,
          data_type: d.data_type,
          is_nullable: d.is_nullable,
          ordinal_position: Number(d.ordinal_position),
        })),
      };
    }

    // 3) schema_migrations 迁移账本（to_regclass 非空判断 + 按实际存在列只 SELECT）
    const regRes = await client.query("SELECT to_regclass('public.schema_migrations') AS schema_migrations_regclass");
    const regVal = regRes && regRes.rows && regRes.rows[0] ? regRes.rows[0].schema_migrations_regclass : null;
    let migrationLedger = {
      exists: false,
      toRegclassFound: Boolean(regVal),
      rowCount: null,
      columns: [],
      versions: [],
      versionFileNames: [],
    };
    if (regVal) {
      const ledgerCols = (columnsByTable.get('schema_migrations') || []).map((d) => d.column_name);
      migrationLedger.columns = ledgerCols.slice();
      migrationLedger.exists = true;
      if (ledgerCols.length > 0) {
        const selList = ledgerCols.map(quoteIdent).join(', ');
        const ledgerRes = await client.query('SELECT ' + selList + ' FROM public.schema_migrations');
        const rows = ledgerRes.rows || [];
        migrationLedger.rowCount = rows.length;
        if (ledgerCols.includes('version')) {
          migrationLedger.versions = [...new Set(rows.map((r) => String(r.version)))].sort(cmpStr);
        }
        if (ledgerCols.includes('name')) {
          const names = rows.map((r) => String(r.name)).sort(cmpStr);
          migrationLedger.versionFileNames = [...new Set(names.filter((n) => n.endsWith('.sql')))]
            .sort(cmpStr);
          if (migrationLedger.versionFileNames.length === 0) {
            migrationLedger.versionFileNames = [...new Set(names)].sort(cmpStr);
          }
        }
      }
    }

    return {
      exitCode: 0,
      result: {
        ok: true,
        scope: SCOPE,
        notEvidenceOfProductionSchema: true,
        readOnly: true,
        transactionMode: 'BEGIN TRANSACTION READ ONLY',
        transactionReadOnlySetting: roSetting,
        currentDatabase: actualDb,
        databaseMatchesRequested: true,
        connection: {
          host: config.host,
          port: config.port,
          user: config.user,
          database: opts.db,
        },
        crossCheckBasis: 'runtime (non-test JS SQL string) column references from t3-schema-compat-audit.json occurrences',
        tableGroups: {
          targetTables: TARGET_TABLES.slice(),
          r03CoreTables: R03_CORE_TABLES.slice(),
          attachmentGcTables: ATTACHMENT_GC_TABLES.slice(),
          migrationLedgerTables: LEDGER_TABLES.slice(),
        },
        targetTables: TARGET_TABLES.slice(),
        targetTableDetails: TARGET_TABLES.reduce((acc, t) => {
          acc[t] = tables[t];
          return acc;
        }, {}),
        tables,
        migrationLedger,
      },
    };
  } catch (err) {
    return {
      exitCode: 1,
      result: makeErrorResult(
        (err && err.code) ? String(err.code) : 'STATUS_QUERY_FAILED',
        (err && err.message) ? String(err.message) : String(err),
        {
          databaseRequested: opts.db,
          readOnly: txStarted ? false : undefined,
        }
      ),
    };
  } finally {
    if (client && txStarted) {
      try {
        await client.query('ROLLBACK');
      } catch (_) {
        // 忽略回滚收尾异常，保留原始结果
      }
      txStarted = false;
    }
    if (client && connected) {
      try {
        if (typeof client.end === 'function') await client.end();
        else if (typeof client.release === 'function') client.release();
      } catch (_) {
        // 忽略关闭连接异常
      }
    }
  }
}

function buildHumanSummary(res) {
  const lines = [];
  lines.push('[t3-schema-status] 仅本地隔离测试库只读报告（非生产结构证据 / notEvidenceOfProductionSchema=true）');
  if (!res.ok) {
    lines.push('[t3-schema-status] 失败/拒绝 code=' + (res.error && res.error.code) + ' message=' + (res.error && res.error.message));
    return lines.join('\n') + '\n';
  }
  lines.push('[t3-schema-status] database=' + res.currentDatabase + ' readOnly=' + res.readOnly);
  for (const t of Object.keys(res.tables)) {
    const info = res.tables[t];
    lines.push(
      '  - ' + t + ': exists=' + info.exists +
      ' columns=' + (info.exists ? info.columns.length : 0) +
      ' expectedPresent=' + info.expectedReferencesPresent.length +
      ' expectedMissing=' + (info.expectedReferencesMissing.length ? info.expectedReferencesMissing.join(',') : '0')
    );
  }
  lines.push('[t3-schema-status] schema_migrations rowCount=' + String(res.migrationLedger.rowCount));
  return lines.join('\n') + '\n';
}

function writeHelp(out) {
  out([
    'T3 schema local isolated DB read-only status tool',
    'Usage:',
    '  node scripts/check-t3-schema-status.cjs [--status] --db <test_db_name> [--expect-db <test_db_name>]',
    '    [--host 127.0.0.1] [--port 5432] [--user postgres]',
    '  node scripts/check-t3-schema-status.cjs --help',
    '',
    'Rules:',
    '  --status        Explicit status flag (also the default action when omitted).',
    '  --db            Required. Must match /^test_[a-zA-Z0-9_]+$/ and not be safety_dashboard.',
    '                  Never read from .env or process.env.DB_NAME.',
    '  --expect-db     Optional. When provided must equal --db, otherwise exit 2 before connecting.',
    '  Read-only:      BEGIN TRANSACTION READ ONLY + current_setting check + SELECT-only queries + ROLLBACK.',
    '  Output:         stdout is pure JSON (including errors); human summary is on stderr.',
  ].join('\n') + '\n');
}

async function main(argv, deps = {}) {
  const stdoutFn = deps.stdout || ((s) => process.stdout.write(s));
  const stderrFn = deps.stderr || ((s) => process.stderr.write(s));

  const parsed = parseArgs(argv || []);
  if (parsed.opts.help) {
    writeHelp(stdoutFn);
    return 0;
  }
  if (parsed.errors.length > 0) {
    const errRes = makeErrorResult('INVALID_ARGUMENTS', parsed.errors.join('; '));
    stdoutFn(JSON.stringify(errRes, null, 2));
    stderrFn('[t3-schema-status] ' + parsed.errors.join('; ') + '\n');
    return 2;
  }

  const res = await runStatus(parsed.opts, deps);
  stdoutFn(JSON.stringify(res.result, null, 2));
  stderrFn(buildHumanSummary(res.result));
  return res.exitCode;
}

if (require.main === module) {
  main(process.argv.slice(2))
    .then((code) => {
      process.exitCode = code;
    })
    .catch((err) => {
      const msg = err && err.message ? err.message : String(err);
      process.stdout.write(JSON.stringify(makeErrorResult('UNHANDLED_ERROR', msg), null, 2));
      process.stderr.write('[t3-schema-status] unhandled error: ' + msg + '\n');
      process.exitCode = 1;
    });
}

module.exports = {
  parseArgs,
  validateStatusOptions,
  runStatus,
  main,
  buildHumanSummary,
  TARGET_TABLES,
  R03_CORE_TABLES,
};
