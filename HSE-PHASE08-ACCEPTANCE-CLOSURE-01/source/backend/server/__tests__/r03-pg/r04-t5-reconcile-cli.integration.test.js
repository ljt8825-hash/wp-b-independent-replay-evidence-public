'use strict';
const path = require('path');
const { spawnSync } = require('child_process');
const { Client } = require('pg');
const { resolveTestDatabaseName } = require('../../scripts/integration-gate');
const resolvedTestDb = resolveTestDatabaseName(process.env, 'test_hse_t0b_d_reconcile_01');
process.env.R03_TEST_PG_DBNAME = resolvedTestDb;
process.env.DB_NAME = resolvedTestDb;
process.env.DB_DATABASE = resolvedTestDb;
// T5 只读对账 CLI 隔离 PG 集成测试（默认 test_hse_t0b_d_reconcile_01，env 参数化为合法 test_* 库）。
// 仅允许连接专属隔离测试库（127.0.0.1:5432，postgres，trust 认证绝不传 password）。
// 测试 setup/teardown 内用 DELETE 按测试专属标记清理自身 seed 行（不在 CLI 内做任何写操作）。
// 库名强制 ^test_[a-zA-Z0-9_]+$ 且拒绝 safety_dashboard；通过子进程真实运行对账脚本。

const EXPECTED_DB = process.env.R03_TEST_PG_DBNAME;
const SERVER_DIR = path.resolve(__dirname, '..', '..');
const SEED_BATCH = 't5cli_r04_seed';
const SEED_TAG = 't5cli_r04_seed';
const DUP_REC_ID = 'rec_t5cli_dup01';

// 远离现有自增/业务 ID 的高位测试 aggregate_id（bigint 范围内）
const PTR_IDS = {
  missingMap: 987654321001,
  versionLag: 987654321002,
  badStatus: 987654321003,
};

let client = null;
let submitterEmployeeId = null;
const seededBizRowIds = [];
const seededOutboxIds = {
  missingMap: null,
  versionLag: null,
  badStatus: null,
};

async function cleanSeedRows(c) {
  await c.query('DELETE FROM public.external_record_map WHERE migration_batch_id = $1', [SEED_BATCH]);
  await c.query(`DELETE FROM public.pg_sync_outbox WHERE payload->>'t5CliTest' = $1`, [SEED_TAG]);
  await c.query(`DELETE FROM public.training_activity_records WHERE record_no LIKE 'T5CLI-%'`);
}

async function seedScenarios(c) {
  // 只读复用库内已有 employee 作为外键提交人，绝不修改 employee / users 表
  const empRes = await c.query('SELECT id FROM public.employee ORDER BY id LIMIT 1');
  if (!empRes.rows.length) {
    throw new Error('测试库 employee 表为空，无法为 training_activity_records 提供外键 submitter_employee_id');
  }
  submitterEmployeeId = empRes.rows[0].id;

  // a) 缺失事件：业务表有行，但 pg_sync_outbox 无对应事件、external_record_map 也无记录
  const bizRows = [
    {
      recordNo: 'T5CLI-MISS-001',
      clientReq: 't5cli-req-miss-001',
    },
    {
      recordNo: 'T5CLI-MISS-002',
      clientReq: 't5cli-req-miss-002',
    },
  ];
  for (const b of bizRows) {
    const r = await c.query(
      `INSERT INTO public.training_activity_records
         (record_no, batch_no, activity_kind, state_code, submitter_employee_id, submitter_dept, town, month, client_request_id, sync_revision, remark)
       VALUES ($1, 'T5CLI-BATCH', 'daily_training', 'uploaded', $2, '测试部门', '测试镇', '2026-12', $3, 1, 't5cli 只读对账测试')
       RETURNING id::text AS id`,
      [b.recordNo, submitterEmployeeId, b.clientReq]
    );
    seededBizRowIds.push(r.rows[0].id);
  }

  // b) 外部指针差异：3 条 status='done' 的 Outbox
  //    B1 完全缺 map；B2 map 版本落后；B3 map sync_status 非 synced（pending）
  const outboxSpecs = [
    { key: 'missingMap', aggId: PTR_IDS.missingMap, rev: 3 },
    { key: 'versionLag', aggId: PTR_IDS.versionLag, rev: 5 },
    { key: 'badStatus', aggId: PTR_IDS.badStatus, rev: 1 },
  ];
  for (const o of outboxSpecs) {
    const r = await c.query(
      `INSERT INTO public.pg_sync_outbox (aggregate_type, aggregate_id, sync_revision, event_type, status, processed_at, payload)
       VALUES ('activity', $1, $2, 'upsert', 'done', now(), jsonb_build_object('t5CliTest', $3::text))
       RETURNING id::text AS id`,
      [o.aggId, o.rev, SEED_TAG]
    );
    seededOutboxIds[o.key] = r.rows[0].id;
  }

  // B2 对应 map：sync_status='synced' 有 record_id，但 last_synced_sync_revision=2 < outbox 5（版本落后）
  await c.query(
    `INSERT INTO public.external_record_map
       (biz_type, pg_table, pg_id, feishu_app_token, feishu_table_id, feishu_record_id, last_synced_sync_revision, sync_status, migration_batch_id)
     VALUES ('activity', 'training_activity_records', $1, 't5cliAppToken', 't5cliTblId', 'rec_t5cli_verlag', 2, 'synced', $2)`,
    [PTR_IDS.versionLag, SEED_BATCH]
  );

  // B3 对应 map：sync_status='pending' 且 feishu_record_id 为空（非有效 synced 指针）
  await c.query(
    `INSERT INTO public.external_record_map
       (biz_type, pg_table, pg_id, feishu_app_token, feishu_table_id, feishu_record_id, last_synced_sync_revision, sync_status, migration_batch_id)
     VALUES ('activity', 'training_activity_records', $1, 't5cliAppToken', 't5cliTblId', NULL, 0, 'pending', $2)`,
    [PTR_IDS.badStatus, SEED_BATCH]
  );

  // c) 重复映射：
  //    ux_external_record_map_feishu_rec 定义为 (biz_type, feishu_app_token, feishu_table_id, feishu_record_id)，
  //    包含 biz_type，因此允许不同 biz_type 共享同一飞书 record_id；构造跨 biz_type 两条重复行验证查询可检出。
  await c.query(
    `INSERT INTO public.external_record_map
       (biz_type, pg_table, pg_id, feishu_app_token, feishu_table_id, feishu_record_id, last_synced_sync_revision, sync_status, migration_batch_id)
     VALUES
       ('patrol', 'grid_inspection_records', 987654321011, 't5cliAppToken', 't5cliTblId', $1, 1, 'synced', $2),
       ('hazard', 'hazards', 987654321012, 't5cliAppToken', 't5cliTblId', $1, 1, 'synced', $2)`,
    [DUP_REC_ID, SEED_BATCH]
  );
}

function runCliChild(extraArgs = []) {
  const env = {
    ...process.env,
    NODE_ENV: 'test',
    FEISHU_SYNC_ENABLED: 'false',
    TEMP: 'D:\\hse-temp-cache\\temp',
    TMP: 'D:\\hse-temp-cache\\temp',
  };
  delete env.PGPASSWORD;
  delete env.DB_PASSWORD;

  return spawnSync(
    process.execPath,
    [
      'scripts/check-outbox-reconciliation.cjs',
      '--db',
      EXPECTED_DB,
      '--host',
      '127.0.0.1',
      '--port',
      String(require('../../scripts/integration-gate').resolveTestPort(process.env)),
      '--user',
      'postgres',
      ...extraArgs,
    ],
    {
      cwd: SERVER_DIR,
      env,
      encoding: 'utf8',
      timeout: 45000,
      maxBuffer: 32 * 1024 * 1024,
    }
  );
}

beforeAll(async () => {
  expect(process.env.NODE_ENV).toBe('test');
  expect(process.env.ALLOW_INTEGRATION_TESTS).toBe('true');
  expect(process.env.DB_NAME).toBe(EXPECTED_DB);
  expect(process.env.R03_TEST_PG_DBNAME).toBe(EXPECTED_DB);
  expect(process.env.FEISHU_SYNC_ENABLED).toBe('false');

  // trust 认证：绝不传 password，也不读取 r03PgSetup 注入的 DB_PASSWORD 占位串
  client = new Client({
    host: process.env.R03_TEST_PG_HOST || '127.0.0.1',
    port: require('../../scripts/integration-gate').resolveTestPort(process.env),
    user: process.env.R03_TEST_PG_USER || 'postgres',
    database: EXPECTED_DB,
  });
  await client.connect();

  const dbCheck = await client.query('SELECT current_database() AS dbname');
  expect(dbCheck.rows[0].dbname).toBe(EXPECTED_DB);

  await cleanSeedRows(client);
  await seedScenarios(client);
});

afterAll(async () => {
  if (client) {
    try {
      await cleanSeedRows(client);
      const left = await client.query(
        `SELECT
           (SELECT count(*)::int FROM public.external_record_map WHERE migration_batch_id = $1) AS map_left,
           (SELECT count(*)::int FROM public.pg_sync_outbox WHERE payload->>'t5CliTest' = $1) AS outbox_left,
           (SELECT count(*)::int FROM public.training_activity_records WHERE record_no LIKE 'T5CLI-%') AS biz_left`,
        [SEED_BATCH]
      );
      expect(left.rows[0]).toEqual({ map_left: 0, outbox_left: 0, biz_left: 0 });
    } finally {
      await client.end();
      client = null;
    }
  }
});

test('索引元数据确认：ux_external_record_map_feishu_rec 含 biz_type（跨 biz_type 允许重复，同 biz_type 被 DB 拒绝）', async () => {
  const idx = await client.query(
    `SELECT indexdef FROM pg_indexes WHERE schemaname = 'public' AND indexname = 'ux_external_record_map_feishu_rec'`
  );
  expect(idx.rows).toHaveLength(1);
  expect(idx.rows[0].indexdef).toContain('(biz_type, feishu_app_token, feishu_table_id, feishu_record_id)');
  expect(idx.rows[0].indexdef).toContain('WHERE (feishu_record_id IS NOT NULL)');

  // 同一 biz_type 再插同 feishu_record_id（不同 pg_id 以避开另一唯一索引）→ 被 ux_external_record_map_feishu_rec 拒绝 23505
  let caught = null;
  try {
    await client.query(
      `INSERT INTO public.external_record_map
         (biz_type, pg_table, pg_id, feishu_app_token, feishu_table_id, feishu_record_id, last_synced_sync_revision, sync_status, migration_batch_id)
       VALUES ('patrol', 'grid_inspection_records', 987654321099, 't5cliAppToken', 't5cliTblId', $1, 1, 'synced', $2)`,
      [DUP_REC_ID, SEED_BATCH]
    );
  } catch (err) {
    caught = err;
  }
  expect(caught).not.toBeNull();
  expect(caught.code).toBe('23505');
  expect(caught.constraint).toBe('ux_external_record_map_feishu_rec');
});

test('PostgreSQL 只读事务本身可执行扫描 SQL 并拒绝写入（SQLSTATE 25006）', async () => {
  await client.query('BEGIN TRANSACTION READ ONLY');
  try {
    const ro = await client.query('SHOW transaction_read_only');
    expect(ro.rows[0].transaction_read_only).toBe('on');
    const sel = await client.query('SELECT count(*)::int AS n FROM public.pg_sync_outbox');
    expect(sel.rows[0].n).toBeGreaterThan(0);

    let insertErr = null;
    try {
      await client.query(
        `INSERT INTO public.pg_sync_outbox (aggregate_type, aggregate_id, sync_revision) VALUES ('activity', 1, 1)`
      );
    } catch (err) {
      insertErr = err;
    }
    expect(insertErr).not.toBeNull();
    expect(insertErr.code).toBe('25006');
  } finally {
    await client.query('ROLLBACK');
  }
  const roAfter = await client.query('SHOW transaction_read_only');
  expect(roAfter.rows[0].transaction_read_only).toBe('off');
});

test('真实子进程运行 CLI：exit 0、stdout 可 JSON.parse、检出缺失/指针差异/跨 biz_type 重复映射，stderr 有中文摘要，且零写入', async () => {
  // 运行 CLI 前快照（测试连接仅做 SELECT）
  const beforeOutbox = (await client.query('SELECT * FROM public.pg_sync_outbox ORDER BY id')).rows;
  const beforeMap = (await client.query('SELECT * FROM public.external_record_map ORDER BY id')).rows;
  const beforeBiz = (await client.query('SELECT * FROM public.training_activity_records ORDER BY id')).rows;

  const child = runCliChild(['--json', '--batch-size', '2000']);

  const afterOutbox = (await client.query('SELECT * FROM public.pg_sync_outbox ORDER BY id')).rows;
  const afterMap = (await client.query('SELECT * FROM public.external_record_map ORDER BY id')).rows;
  const afterBiz = (await client.query('SELECT * FROM public.training_activity_records ORDER BY id')).rows;

  // 零写入证明：Outbox、map、业务表在 CLI 前后逐行 deepEqual
  expect(afterOutbox).toEqual(beforeOutbox);
  expect(afterMap).toEqual(beforeMap);
  expect(afterBiz).toEqual(beforeBiz);

  expect(child.error).toBeUndefined();
  expect(child.status).toBe(0);
  expect(child.stderr).toBeTruthy();

  const result = JSON.parse(child.stdout);
  expect(result.ok).toBe(true);
  expect(result.database).toBe(EXPECTED_DB);
  expect(result.readOnly).toBe(true);
  expect(result.hasDiffs).toBe(true);
  expect(result.details.transactionReadOnly).toBe('on');

  // 1. scanResult 透传真实 service 扫描结果
  expect(result.scanResult).toBeTruthy();
  expect(result.scanResult.ok).toBe(true);
  expect(result.scanResult.dryRun).toBe(true);
  expect(result.scanResult.summary).toBeTruthy();
  expect(result.scanResult.summary.doneButMissingMap).toBeGreaterThanOrEqual(3);
  const scanDoneIds = result.scanResult.categories.done_but_missing_map.items.map((it) => String(it.id));
  expect(scanDoneIds).toEqual(
    expect.arrayContaining([
      String(seededOutboxIds.missingMap),
      String(seededOutboxIds.versionLag),
      String(seededOutboxIds.badStatus),
    ])
  );

  // 2. 缺失事件：两条 seed 业务行均检出（业务有行但无 pg_sync_outbox 事件）
  expect(result.summary.missingEvents).toBeGreaterThanOrEqual(2);
  expect(result.details.missingEvents.count).toBe(result.summary.missingEvents);
  const missingIds = result.details.missingEvents.items.map((it) => String(it.id));
  for (const id of seededBizRowIds) {
    expect(missingIds).toContain(String(id));
  }

  // 3. 外部指针差异：done 但缺 map / 版本落后 / sync_status 非 synced 均被补充查询与 scan 检出
  expect(result.summary.pointerDifferences).toBeGreaterThanOrEqual(3);
  const ptrOutboxIds = result.details.pointerDifferences.items.map((it) => String(it.outbox_id));
  expect(ptrOutboxIds).toEqual(
    expect.arrayContaining([
      String(seededOutboxIds.missingMap),
      String(seededOutboxIds.versionLag),
      String(seededOutboxIds.badStatus),
    ])
  );

  // 4. 重复映射：跨 biz_type 重复 feishu_record_id 被检出非空；同 biz_type 由 DB 唯一约束保证
  expect(result.summary.duplicateMappings).toBeGreaterThanOrEqual(1);
  const dupHit = result.details.duplicateMappings.items.find((it) => it.feishu_record_id === DUP_REC_ID);
  expect(dupHit).toBeTruthy();
  expect(Number(dupHit.row_count)).toBe(2);
  expect(dupHit.biz_types).toEqual(expect.arrayContaining(['patrol', 'hazard']));
  expect(result.details.duplicateMappings.note).toContain('ux_external_record_map_feishu_rec');

  // 5. Outbox / map 各状态计数摘要完整且与补充 SELECT 一致
  expect(typeof result.summary.outboxByStatus).toBe('object');
  expect(result.summary.outboxByStatus.done).toBeGreaterThanOrEqual(3);
  expect(result.summary.outboxByStatus.done).toBe(
    beforeOutbox.filter((r) => r.status === 'done').length
  );
  expect(typeof result.summary.mapBySyncStatus).toBe('object');
  const mapSyncedCount = beforeMap.filter((r) => r.sync_status === 'synced').length;
  expect(result.summary.mapBySyncStatus.synced || 0).toBe(mapSyncedCount);

  // 6. stderr 为多行中文可读摘要
  expect(child.stderr).toContain('缺失事件');
  expect(child.stderr).toContain('外部指针差异');
  expect(child.stderr).toContain('重复映射');
});

test('同一快照下连续两次运行 CLI 结果计数稳定且两次前后均无写入', () => {
  const run1 = runCliChild();
  const run2 = runCliChild();
  expect(run1.status).toBe(0);
  expect(run2.status).toBe(0);
  const r1 = JSON.parse(run1.stdout);
  const r2 = JSON.parse(run2.stdout);
  expect(r1.summary.missingEvents).toBe(r2.summary.missingEvents);
  expect(r1.summary.pointerDifferences).toBe(r2.summary.pointerDifferences);
  expect(r1.summary.duplicateMappings).toBe(r2.summary.duplicateMappings);
});

test('子进程传入生产库名 safety_dashboard 仍立即拒绝（exit 2，不连接）', () => {
  const r = spawnSync(
    process.execPath,
    ['scripts/check-outbox-reconciliation.cjs', '--db', 'safety_dashboard'],
    { cwd: SERVER_DIR, encoding: 'utf8', timeout: 15000 }
  );
  expect(r.status).toBe(2);
  expect(JSON.parse(r.stdout)).toEqual({
    ok: false,
    code: 'INVALID_TEST_DATABASE_NAME',
    database: 'safety_dashboard',
    connected: false,
  });
});
