'use strict';
const path = require('path');
const { spawnSync } = require('child_process');
const { Client } = require('pg');
const { resolveTestDatabaseName } = require('../../scripts/integration-gate');
const resolvedTestDb = resolveTestDatabaseName(process.env, 'test_hse_t0b_e_schema_01');
process.env.NODE_ENV = 'test';
process.env.ALLOW_INTEGRATION_TESTS = 'true';
process.env.DB_NAME = resolvedTestDb;
process.env.DB_DATABASE = resolvedTestDb;
process.env.R03_TEST_PG_DBNAME = resolvedTestDb;
process.env.FEISHU_SYNC_ENABLED = 'false';
const ISOLATED_DB = resolvedTestDb;
const SERVER_DIR = path.resolve(__dirname, '..', '..');
// T3 本地隔离库只读 status 工具集成测试（默认 test_hse_t0b_e_schema_01，env 可参数化为合法 test_* 库）。
// 只连接专属隔离库（trust 认证，不传 password），报告仅反映该隔离测试库结构，绝不推断生产库结构。
// 未传 env 时默认库名与原常量逐字一致；传非法库名或变量冲突时在连接前 throw。
// 强制 ^test_[a-zA-Z0-9_]+$ 且拒绝任何包含 safety_dashboard 的库名（大小写不敏感）。
// 原有业务断言与快照一致性检查全部保持不变。

const TARGET_TABLES = ['employee', 'users', 'employee_assignment', 'hse_org_unit'];

function connectDirectClient() {
  return new Client({
    host: '127.0.0.1',
    port: require('../../scripts/integration-gate').assertTestPort(process.env.DB_PORT, '测试端口'),
    user: 'postgres',
    database: ISOLATED_DB,
    // trust 认证：绝不传 password（也不使用 r03PgSetup 写入的 DB_PASSWORD 占位值）
    connectionTimeoutMillis: 5000,
  });
}

async function snapshotAllPublicTables(client) {
  await client.query('BEGIN TRANSACTION READ ONLY');
  try {
    const tRes = await client.query(
      "SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' AND table_type = 'BASE TABLE' ORDER BY table_name"
    );
    const counts = {};
    for (const row of tRes.rows) {
      const safeIdent = '"' + String(row.table_name).replace(/"/g, '""') + '"';
      const cRes = await client.query('SELECT COUNT(*)::text AS n FROM public.' + safeIdent);
      counts[row.table_name] = cRes.rows[0].n;
    }
    return { tables: tRes.rows.map((r) => r.table_name), counts };
  } finally {
    await client.query('ROLLBACK');
  }
}

function runStatusChild(extraArgs) {
  return spawnSync(
    process.execPath,
    ['scripts/check-t3-schema-status.cjs', '--port', String(require('../../scripts/integration-gate').resolveTestPort(process.env)), ...extraArgs],
    {
      cwd: SERVER_DIR,
      env: {
        ...process.env,
        TEMP: 'D:/hse-temp-cache/temp',
        TMP: 'D:/hse-temp-cache/temp',
        NODE_ENV: 'test',
        DB_NAME: ISOLATED_DB,
        DB_DATABASE: ISOLATED_DB,
        R03_TEST_PG_DBNAME: ISOLATED_DB,
        FEISHU_SYNC_ENABLED: 'false',
      },
      encoding: 'utf8',
      timeout: 30000,
    }
  );
}

describe('T3 check-t3-schema-status 隔离 PG 集成测试（仅 test_hse_t0b_e_schema_01）', () => {
  let client;

  beforeAll(async () => {
    expect(process.env.R03_TEST_PG_DBNAME).toBe(ISOLATED_DB);
    expect(ISOLATED_DB).not.toBe('safety_dashboard');
    expect(/^test_/.test(ISOLATED_DB)).toBe(true);
    client = connectDirectClient();
    await client.connect();
    const cur = await client.query('SELECT current_database() AS db');
    expect(cur.rows[0].db).toBe(ISOLATED_DB);
  }, 30000);

  afterAll(async () => {
    if (client) {
      await client.end();
      client = null;
    }
  }, 30000);

  test('子进程真实执行 --status：exit 0、纯 JSON、readOnly=true、notEvidenceOfProductionSchema=true 与 employee 列列表', async () => {
    const before = await snapshotAllPublicTables(client);

    const child = runStatusChild([
      '--status',
      '--db', ISOLATED_DB,
      '--expect-db', ISOLATED_DB,
    ]);

    expect(child.error).toBeUndefined();
    expect(child.status).toBe(0);
    expect(typeof child.stderr).toBe('string');
    expect(child.stderr).toContain('t3-schema-status');
    expect(child.stderr).toContain('非生产结构证据');

    const report = JSON.parse(child.stdout);
    expect(report.ok).toBe(true);
    expect(report.scope).toBe('local-isolated-test-database-only');
    expect(report.notEvidenceOfProductionSchema).toBe(true);
    expect(report.readOnly).toBe(true);
    expect(report.currentDatabase).toBe(ISOLATED_DB);
    expect(report.databaseMatchesRequested).toBe(true);

    for (const t of TARGET_TABLES) {
      expect(report.tables[t]).toBeTruthy();
      expect(typeof report.tables[t].exists).toBe('boolean');
      expect(Array.isArray(report.tables[t].columns)).toBe(true);
      expect(Array.isArray(report.tables[t].expectedReferencesPresent)).toBe(true);
      expect(Array.isArray(report.tables[t].expectedReferencesMissing)).toBe(true);
    }

    // 该隔离库实测存在 employee 且输出真实列列表（仅报告本隔离库，不外推生产）
    expect(report.tables.employee.exists).toBe(true);
    expect(report.tables.employee.columns.length).toBeGreaterThan(0);
    expect(report.tables.employee.columns).toContain('id');
    expect(report.tables.employee.columns).toContain('department');
    expect(report.tables.employee.expectedReferencesMissing).toEqual([]);

    // R03 六表 / 005 / schema_migrations 存在性报告齐全
    expect(report.tables.schema_migrations.exists).toBe(true);
    expect(report.migrationLedger.toRegclassFound).toBe(true);
    expect(report.migrationLedger.rowCount).toBeGreaterThanOrEqual(1);
    expect(report.tables.attachment_storage_gc_tasks).toBeTruthy();
    expect(report.tables.training_activity_records.exists).toBe(true);

    const after = await snapshotAllPublicTables(client);
    expect(after).toEqual(before); // 运行前后全部 public 基表行数与表清单完全一致：0 写入
  }, 60000);

  test('status 报告中的列清单与 information_schema 直连只读查询完全一致（非推断）', async () => {
    const child = runStatusChild(['--db', ISOLATED_DB]); // 未传 --status 也默认执行 status 报告
    expect(child.status).toBe(0);
    const report = JSON.parse(child.stdout);

    await client.query('BEGIN TRANSACTION READ ONLY');
    try {
      for (const t of TARGET_TABLES) {
        const r = await client.query(
          "SELECT column_name FROM information_schema.columns WHERE table_schema = 'public' AND table_name = $1 ORDER BY ordinal_position",
          [t]
        );
        expect(report.tables[t].columns).toEqual(r.rows.map((x) => x.column_name));
      }
    } finally {
      await client.query('ROLLBACK');
    }
  }, 60000);

  test('对生产库名或不匹配 --expect-db 的子进程调用恒拒绝（exit 2、stdout 纯 JSON）', async () => {
    const before = await snapshotAllPublicTables(client);

    const bad1 = runStatusChild(['--status', '--db', 'safety_dashboard']);
    expect(bad1.status).toBe(2);
    expect(JSON.parse(bad1.stdout).ok).toBe(false);

    const bad2 = runStatusChild([
      '--status', '--db', ISOLATED_DB, '--expect-db', 'test_other_db',
    ]);
    expect(bad2.status).toBe(2);
    expect(JSON.parse(bad2.stdout).error.code).toBe('EXPECT_DB_MISMATCH');

    const after = await snapshotAllPublicTables(client);
    expect(after).toEqual(before);
  }, 60000);
});
