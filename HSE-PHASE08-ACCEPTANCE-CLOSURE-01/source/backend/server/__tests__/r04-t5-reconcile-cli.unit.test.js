'use strict';

/**
 * T5 只读对账 CLI 纯单元测试（不连接任何真实数据库、不发任何网络请求）。
 */

jest.mock('../services/outboxReconciliationService', () => ({
  scanReconciliationDiffs: jest.fn(),
  requeueMissingOutbox: jest.fn(),
}));

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const {
  scanReconciliationDiffs,
  requeueMissingOutbox,
} = require('../services/outboxReconciliationService');
const {
  runCli,
  runReconciliationCheck,
  isValidTestDatabaseName,
} = require('../scripts/check-outbox-reconciliation.cjs');

const SERVER_DIR = path.resolve(__dirname, '..');
const CLI_PATH = path.join(SERVER_DIR, 'scripts', 'check-outbox-reconciliation.cjs');
const CLI_SOURCE = fs.readFileSync(CLI_PATH, 'utf8');
const TEST_DB = 'test_cli_unit_01';

const WRITE_KEYWORD_RE =
  /\b(INSERT|UPDATE|DELETE|ALTER|CREATE|DROP|TRUNCATE|GRANT|REVOKE|MERGE)\b/i;
const READONLY_STMT_RE = /^\s*(SELECT\b|SHOW\b|BEGIN\s+TRANSACTION\s+READ\s+ONLY\b|ROLLBACK\b)/i;

function createCapture() {
  const parts = [];
  const write = (text) => {
    parts.push(String(text));
  };
  write.text = () => parts.join('');
  return write;
}

function makeMockScanResult(overrides = {}) {
  return {
    ok: true,
    dryRun: true,
    skipped: false,
    summary: {
      doneButMissingMap: 7,
      stuckProcessing: 0,
      businessMissingOrStaleMap: 3,
      orphanOutbox: 0,
      mapSyncedWithoutRecordId: 0,
      duplicateBusinessTargetMap: 0,
      outboxByStatus: { done: 10, pending: 2 },
      ...(overrides.summary || {}),
    },
    categories: {
      done_but_missing_map: { count: 7, items: [{ id: '9001', aggregate_type: 'activity' }] },
      map_revision_or_status_lag: { count: 3, items: [{ id: '101', aggregateType: 'activity' }] },
    },
    ...overrides,
  };
}

function makeFakeClient(queryOverrides = {}) {
  const executedSql = [];
  const callLog = [];
  const defaultRows = (sql) => {
    if (/SELECT\s+current_database\(\)/i.test(sql)) {
      return { rows: [{ dbname: queryOverrides.actualDb || TEST_DB }] };
    }
    if (/SHOW\s+transaction_read_only/i.test(sql)) {
      return {
        rows: [{ transaction_read_only: queryOverrides.readOnlyValue || 'on' }],
      };
    }
    if (/information_schema\.tables/i.test(sql)) {
      return { rows: [{ table_name: 'training_activity_records' }] };
    }
    if (sql.includes('FROM public.training_activity_records b')) {
      return {
        rows: [
          {
            id: '101',
            aggregate_type: 'activity',
            table_name: 'training_activity_records',
            sync_revision: '1',
            total_matches: 5,
          },
        ],
      };
    }
    if (sql.includes('FROM public.pg_sync_outbox o') && sql.includes("o.status = 'done'")) {
      return {
        rows: [
          {
            outbox_id: '9001',
            aggregate_type: 'activity',
            aggregate_id: '202',
            sync_revision: '3',
            event_type: 'upsert',
            total_matches: 7,
          },
        ],
      };
    }
    if (sql.includes('HAVING COUNT(*) > 1')) {
      return {
        rows: [
          {
            feishu_app_token: 'appCli1',
            feishu_table_id: 'tblCli1',
            feishu_record_id: 'recDupCli1',
            row_count: 2,
            map_ids: ['501', '502'],
            biz_types: ['activity', 'hazard'],
            total_groups: 3,
          },
        ],
      };
    }
    if (/FROM\s+public\.pg_sync_outbox\s+GROUP\s+BY\s+status/i.test(sql)) {
      return { rows: [{ status: 'done', count: 10 }, { status: 'pending', count: 2 }] };
    }
    if (/FROM\s+public\.external_record_map\s+GROUP\s+BY\s+sync_status/i.test(sql)) {
      return {
        rows: [{ sync_status: 'synced', count: 8 }, { sync_status: 'pending', count: 4 }],
      };
    }
    throw new Error(`mock query 收到未预期的 SQL: ${sql}`);
  };

  const client = {
    connect: jest.fn(async () => {
      callLog.push('connect');
    }),
    query: jest.fn(async (sql, params) => {
      executedSql.push(sql);
      const tag = sql.trim().split(/\s+/).slice(0, 3).join(' ');
      callLog.push(`query:${tag}`);
      if (queryOverrides.failOnMatch && queryOverrides.failOnMatch.test(sql)) {
        throw new Error('模拟查询失败');
      }
      if (/BEGIN\s+TRANSACTION|ROLLBACK/i.test(sql)) {
        return { rows: [] };
      }
      return defaultRows(sql);
    }),
    end: jest.fn(async () => {
      callLog.push('end');
    }),
  };
  return { client, executedSql, callLog };
}

beforeEach(() => {
  jest.clearAllMocks();
});

describe('源码静态安全约束（只读、无补发调用、无飞书/HTTP、无 dotenv）', () => {
  test('源码不引用补发函数、不加载 feishu 客户端、无网络调用、不读环境库名', () => {
    expect(CLI_SOURCE.includes('requeueMissingOutbox')).toBe(false);
    expect(/require\s*\(\s*['"][^'"]*feishu[^'"]*['"]\s*\)/i.test(CLI_SOURCE)).toBe(false);
    expect(/require\s*\(\s*['"][^'"]*bitable[^'"]*['"]\s*\)/i.test(CLI_SOURCE)).toBe(false);
    expect(/\bfetch\s*\(/.test(CLI_SOURCE)).toBe(false);
    expect(/https?\s*\.\s*(request|get)\s*\(/i.test(CLI_SOURCE)).toBe(false);
    expect(/require\s*\(\s*['"](?:node:)?https?['"]\s*\)/i.test(CLI_SOURCE)).toBe(false);
    expect(/require\s*\(\s*['"]axios['"]\s*\)/i.test(CLI_SOURCE)).toBe(false);
    expect(/dotenv|process\.env/.test(CLI_SOURCE)).toBe(false);
  });
});

describe('连接前强制数据库名校验（fail-closed）', () => {
  const invalidCases = [
    ['safety_dashboard 生产库名', ['--db', 'safety_dashboard'], 'safety_dashboard'],
    ['生产/业务库名 prod_hse', ['--db', 'prod_hse'], 'prod_hse'],
    ['业务库名 hse_dashboard', ['--db', 'hse_dashboard'], 'hse_dashboard'],
    ['空字符串库名', ['--db', ''], ''],
    ['缺少 --db 参数', [], null],
    ['只有 test 没有下划线后缀', ['--db', 'test'], 'test'],
    ['test 后无下划线', ['--db', 'test123'], 'test123'],
    ['连字符不符正则', ['--db', 'test-abc'], 'test-abc'],
    ['大写 TEST_ 前缀不符', ['--db', 'TEST_abc'], 'TEST_abc'],
    ['含中文库名', ['--db', 'test_测试'], 'test_测试'],
    ['--db 后缺值', ['--db'], null],
    ['系统库 postgres', ['--db', 'postgres'], 'postgres'],
  ];

  test.each(invalidCases)(
    '非法库名场景：%s → exit 2、stdout 合法 JSON、clientFactory 调用 0 次',
    async (_label, args, expectedDbField) => {
      // 即使环境变量中存在 DB_NAME 也绝不拿它兜底
      const prevDbName = process.env.DB_NAME;
      process.env.DB_NAME = 'safety_dashboard';
      try {
        const clientFactory = jest.fn(() => {
          throw new Error('不应调用 clientFactory');
        });
        const stdout = createCapture();
        const stderr = createCapture();
        const exitCode = await runCli(args, { clientFactory, stdout, stderr });

        expect(exitCode).toBe(2);
        expect(clientFactory).toHaveBeenCalledTimes(0);
        expect(scanReconciliationDiffs).toHaveBeenCalledTimes(0);
        expect(requeueMissingOutbox).toHaveBeenCalledTimes(0);
        expect(stderr.text().length).toBeGreaterThan(0);
        expect(stderr.text()).toMatch(/数据库|库名/);

        const parsed = JSON.parse(stdout.text());
        expect(parsed).toEqual({
          ok: false,
          code: 'INVALID_TEST_DATABASE_NAME',
          database: expectedDbField,
          connected: false,
        });
      } finally {
        if (prevDbName === undefined) delete process.env.DB_NAME;
        else process.env.DB_NAME = prevDbName;
      }
    }
  );

  test('isValidTestDatabaseName 纯函数边界校验', () => {
    expect(isValidTestDatabaseName('test_hse_t0b_d_reconcile_01')).toBe(true);
    expect(isValidTestDatabaseName('test_A1_')).toBe(true);
    expect(isValidTestDatabaseName('test_')).toBe(false);
    expect(isValidTestDatabaseName('safety_dashboard')).toBe(false);
    expect(isValidTestDatabaseName('')).toBe(false);
    expect(isValidTestDatabaseName(undefined)).toBe(false);
    expect(isValidTestDatabaseName(null)).toBe(false);
  });

  test('runReconciliationCheck 直接调用同样在构造 client 前拒绝非法库名', async () => {
    const clientFactory = jest.fn();
    const res = await runReconciliationCheck(
      { db: 'safety_dashboard' },
      { clientFactory }
    );
    expect(res.exitCode).toBe(2);
    expect(res.payload).toEqual({
      ok: false,
      code: 'INVALID_TEST_DATABASE_NAME',
      database: 'safety_dashboard',
      connected: false,
    });
    expect(clientFactory).toHaveBeenCalledTimes(0);
  });

  test('子进程真实执行 --db safety_dashboard：exit 2 且 stdout 可 JSON.parse', () => {
    const r = spawnSync(process.execPath, [CLI_PATH, '--db', 'safety_dashboard'], {
      cwd: SERVER_DIR,
      encoding: 'utf8',
      env: { ...process.env, DB_NAME: 'safety_dashboard' },
    });
    expect(r.status).toBe(2);
    const parsed = JSON.parse(r.stdout);
    expect(parsed).toEqual({
      ok: false,
      code: 'INVALID_TEST_DATABASE_NAME',
      database: 'safety_dashboard',
      connected: false,
    });
    expect(r.stderr.length).toBeGreaterThan(0);
  });

  test('子进程真实执行缺省 --db：即使 env 带 DB_NAME 也拒绝且 database=null', () => {
    const r = spawnSync(process.execPath, [CLI_PATH], {
      cwd: SERVER_DIR,
      encoding: 'utf8',
      env: { ...process.env, DB_NAME: TEST_DB },
    });
    expect(r.status).toBe(2);
    const parsed = JSON.parse(r.stdout);
    expect(parsed.ok).toBe(false);
    expect(parsed.code).toBe('INVALID_TEST_DATABASE_NAME');
    expect(parsed.database).toBeNull();
    expect(parsed.connected).toBe(false);
  });

  test('子进程 --db test_x --port 5432：连接前拒绝且 exit 2', () => {
    const r = spawnSync(process.execPath, [CLI_PATH, '--db', TEST_DB, '--port', '5432'], {
      cwd: SERVER_DIR,
      encoding: 'utf8',
    });
    expect(r.status).toBe(2);
    const parsed = JSON.parse(r.stdout);
    expect(parsed.ok).toBe(false);
    expect(parsed.connected).toBe(false);
    expect(r.stderr).toMatch(/5432|端口/);
  });

  test('子进程 --help 输出到 stderr，stdout 保持为空且退出码 0', () => {
    const r = spawnSync(process.execPath, [CLI_PATH, '--help'], {
      cwd: SERVER_DIR,
      encoding: 'utf8',
    });
    expect(r.status).toBe(0);
    expect(r.stdout).toBe('');
    expect(r.stderr).toContain('--db');
  });
});

describe('只读对账主流程（注入 mock queryable）', () => {
  test('调用 scanReconciliationDiffs 恰好 1 次、补发 spy 0 次、全部 SQL 只读、stdout JSON 与 stderr 中文摘要', async () => {
    const scanResult = makeMockScanResult();
    scanReconciliationDiffs.mockResolvedValueOnce(scanResult);

    const { client, executedSql, callLog } = makeFakeClient();
    const clientFactory = jest.fn(() => client);
    const stdout = createCapture();
    const stderr = createCapture();

    const exitCode = await runCli(
      ['--db', TEST_DB, '--host', '127.0.0.1', '--port', '55432', '--user', 'postgres', '--json'],
      { clientFactory, stdout, stderr }
    );

    expect(exitCode).toBe(0);
    expect(clientFactory).toHaveBeenCalledTimes(1);
    const clientCfg = clientFactory.mock.calls[0][0];
    expect(clientCfg).toMatchObject({
      host: '127.0.0.1',
      port: 55432,
      user: 'postgres',
      database: TEST_DB,
      connectionTimeoutMillis: 15000,
    });
    expect(Object.prototype.hasOwnProperty.call(clientCfg, 'password')).toBe(false);

    expect(client.connect).toHaveBeenCalledTimes(1);
    expect(scanReconciliationDiffs).toHaveBeenCalledTimes(1);
    expect(scanReconciliationDiffs.mock.calls[0][0]).toMatchObject({ client });
    expect(requeueMissingOutbox).toHaveBeenCalledTimes(0);

    // 每条传给 queryable 的 SQL 都只能是只读查询或只读事务控制语句
    expect(executedSql.length).toBeGreaterThan(5);
    for (const sql of executedSql) {
      expect(READONLY_STMT_RE.test(sql)).toBe(true);
      expect(WRITE_KEYWORD_RE.test(sql)).toBe(false);
    }

    // 连接后核对库名 → 开只读事务 → 确认只读开启 → 扫描 → 最后 ROLLBACK → end
    expect(executedSql[0]).toMatch(/SELECT\s+current_database\(\)/i);
    expect(executedSql[1]).toMatch(/^BEGIN\s+TRANSACTION\s+READ\s+ONLY$/i);
    expect(executedSql[2]).toMatch(/SHOW\s+transaction_read_only/i);
    expect(executedSql[executedSql.length - 1]).toMatch(/^ROLLBACK$/i);
    const rollbackIdx = callLog.findIndex((c) => c.startsWith('query:ROLLBACK'));
    const endIdx = callLog.indexOf('end');
    expect(rollbackIdx).toBeGreaterThan(-1);
    expect(endIdx).toBeGreaterThan(rollbackIdx);
    expect(client.end).toHaveBeenCalledTimes(1);

    // stdout 必须整体可直接 JSON.parse，且不得混入日志文本
    const result = JSON.parse(stdout.text());
    expect(result.ok).toBe(true);
    expect(result.database).toBe(TEST_DB);
    expect(result.readOnly).toBe(true);
    expect(result.hasDiffs).toBe(true);
    expect(result.scanResult).toEqual(scanResult);

    // 缺失事件 / 外部指针差异 / 重复映射 / 状态计数汇总字段完整
    expect(result.summary.missingEvents).toBe(5);
    expect(result.summary.pointerDifferences).toBe(7);
    expect(result.summary.duplicateMappings).toBe(3);
    expect(result.summary.outboxByStatus).toEqual({ done: 10, pending: 2 });
    expect(result.summary.mapBySyncStatus).toEqual({ synced: 8, pending: 4 });
    expect(result.details.missingEvents.count).toBe(5);
    expect(result.details.missingEvents.items).toHaveLength(1);
    expect(result.details.pointerDifferences.count).toBe(7);
    expect(result.details.pointerDifferences.items[0].outbox_id).toBe('9001');
    expect(result.details.duplicateMappings.count).toBe(3);
    expect(result.details.duplicateMappings.items[0].feishu_record_id).toBe('recDupCli1');

    // stderr 为中文人类可读多行 "- 指标: 值" 摘要
    const errLines = stderr.text().trim().split('\n');
    expect(errLines.length).toBeGreaterThan(3);
    for (const line of errLines) {
      expect(line).toMatch(/^- .+:\s*.+/);
    }
    expect(stderr.text()).toContain('缺失事件');
    expect(stderr.text()).toContain('外部指针差异');
    expect(stderr.text()).toContain('重复映射');
  });

  test('无差异场景：exit 0 且 hasDiffs=false（差异本身不算 CLI 失败，无差异也正常退出 0）', async () => {
    scanReconciliationDiffs.mockResolvedValueOnce(
      makeMockScanResult({
        summary: {
          doneButMissingMap: 0,
          stuckProcessing: 0,
          businessMissingOrStaleMap: 0,
          orphanOutbox: 0,
          mapSyncedWithoutRecordId: 0,
          outboxByStatus: {},
        },
      })
    );
    const { client } = makeFakeClient({
      // 通过自定义 query 包装让各统计返回空
    });
    const emptyQuery = jest.fn(async (sql) => {
      if (/current_database\(\)/i.test(sql)) return { rows: [{ dbname: TEST_DB }] };
      if (/transaction_read_only/i.test(sql)) return { rows: [{ transaction_read_only: 'on' }] };
      if (/information_schema\.tables/i.test(sql)) return { rows: [] };
      return { rows: [] };
    });
    client.query = emptyQuery;

    const stdout = createCapture();
    const stderr = createCapture();
    const exitCode = await runCli(['--db', TEST_DB, '--port', '55432'], {
      clientFactory: () => client,
      stdout,
      stderr,
    });

    expect(exitCode).toBe(0);
    const parsed = JSON.parse(stdout.text());
    expect(parsed.ok).toBe(true);
    expect(parsed.hasDiffs).toBe(false);
    expect(parsed.summary.missingEvents).toBe(0);
    expect(parsed.summary.pointerDifferences).toBe(0);
    expect(parsed.summary.duplicateMappings).toBe(0);
    expect(stderr.text()).toContain('false');
  });

  test('连接后 current_database() 与 --db 不一致：立即终止、不开扫描、非 0 退出并 end()', async () => {
    const { client } = makeFakeClient({ actualDb: 'test_other_db' });
    const clientFactory = jest.fn(() => client);
    const stdout = createCapture();
    const stderr = createCapture();

    const exitCode = await runCli(['--db', TEST_DB, '--port', '55432'], { clientFactory, stdout, stderr });
    expect(exitCode).toBe(3);
    expect(scanReconciliationDiffs).not.toHaveBeenCalled();
    expect(client.end).toHaveBeenCalledTimes(1);
    const parsed = JSON.parse(stdout.text());
    expect(parsed.ok).toBe(false);
    expect(parsed.code).toBe('DATABASE_NAME_MISMATCH');
  });

  test('SHOW transaction_read_only 非 on 时拒绝执行扫描并回滚关闭连接', async () => {
    const { client, executedSql } = makeFakeClient({ readOnlyValue: 'off' });
    const stdout = createCapture();
    const stderr = createCapture();

    const exitCode = await runCli(['--db', TEST_DB, '--port', '55432'], {
      clientFactory: () => client,
      stdout,
      stderr,
    });
    expect(exitCode).not.toBe(0);
    expect(scanReconciliationDiffs).not.toHaveBeenCalled();
    expect(executedSql.some((s) => /^ROLLBACK$/i.test(s))).toBe(true);
    expect(client.end).toHaveBeenCalledTimes(1);
    expect(JSON.parse(stdout.text()).code).toBe('READ_ONLY_TRANSACTION_NOT_ENFORCED');
  });
});
