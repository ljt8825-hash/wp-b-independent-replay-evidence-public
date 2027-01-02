'use strict';
const { resolveTestDatabaseName } = require('../../scripts/integration-gate');
const resolvedTestDb = resolveTestDatabaseName(process.env, 'test_hse_t0b_a_failclosed_01');
process.env.R03_TEST_PG_DBNAME = resolvedTestDb; process.env.DB_NAME = resolvedTestDb; process.env.DB_DATABASE = resolvedTestDb;
// GAP-1 真实 PostgreSQL 隔离库集成验证（默认 test_hse_t0b_a_failclosed_01）：
// - 强制 test_* 隔离库并核对 current_database()，绝不连接生产库；
// - 飞书侧仅使用进程内 jest.fn Mock（零真实飞书 HTTP）；
// - 所有业务行/outbox/map/审计按本用例 RUN 与精确 ID 清理，可重复执行。

const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { Pool } = require('pg');

const { createConfiguredOutboxWorker } = require('../../workers/outboxWorkerRuntime');
const { createFieldMapperRegistry } = require('../../config/feishuSyncSchemas');

const EXPECTED_DB =
  process.env.R03_TEST_PG_DBNAME || process.env.DB_NAME || 'test_hse_t0b_a_failclosed_01';
const RUN = crypto.randomBytes(5).toString('hex');
const APP_TOKEN = `appGap1Pg${RUN}`;
const TABLE_ID = `tblGap1Pg${RUN}`;
const TARGET_KEY = `${APP_TOKEN}:${TABLE_ID}`;
const TARGET_MAP = {
  activity: { appToken: APP_TOKEN, tableId: TABLE_ID, searchField: '测试幂等键' },
};

let pool;
let employeeId;
const createdActivityIds = [];
const createdOutboxIds = [];
const tempFiles = [];

function makeMockFeishu() {
  return {
    searchRecords: jest.fn(async () => ({ items: [] })),
    createRecord: jest.fn(async () => ({ recordId: `rec_${RUN}_${crypto.randomBytes(4).toString('hex')}` })),
    updateRecord: jest.fn(async () => ({ ok: true })),
  };
}

function makeEnv(extra = {}) {
  return {
    FEISHU_SYNC_ENABLED: 'true',
    FEISHU_SYNC_ENV: 'test',
    FEISHU_SYNC_ALLOWED_TARGETS: JSON.stringify([TARGET_KEY]),
    FEISHU_OUTBOX_TARGET_MAP: JSON.stringify(TARGET_MAP),
    DB_NAME: EXPECTED_DB,
    OUTBOX_MAX_ATTEMPTS: '1',
    OUTBOX_CONFIG_RETRY_DELAY_MS: '60000',
    ...extra,
  };
}

async function seedActivityWithOutbox(town = '隔离测试镇') {
  const suffix = crypto.randomBytes(3).toString('hex');
  const recNo = `GAP1${RUN.slice(0, 4)}${suffix}`.slice(0, 24);
  const r = await pool.query(
    `INSERT INTO public.training_activity_records
       (record_no, batch_no, activity_kind, state_code, submitter_employee_id, submitter_name, submitter_dept, town, month, client_request_id)
     VALUES ($1, $2, 'daily_training', 'uploaded', $3, 'GAP1测试', '测试部门', $4, '2026-12', $5)
     RETURNING id`,
    [recNo, `B${suffix}`, employeeId, town, crypto.randomUUID()]
  );
  const actId = Number(r.rows[0].id);
  createdActivityIds.push(actId);

  const ob = await pool.query(
    `INSERT INTO public.pg_sync_outbox (aggregate_type, aggregate_id, sync_revision, event_type, payload)
     VALUES ('activity', $1, 1, 'upsert', '{}'::jsonb) RETURNING id`,
    [actId]
  );
  const obId = Number(ob.rows[0].id);
  createdOutboxIds.push(obId);
  return { actId, obId };
}

async function parkForeignOutbox() {
  await pool.query(
    `UPDATE public.pg_sync_outbox
        SET status = 'done', processed_at = now(), locked_at = NULL, locked_by = NULL
      WHERE status IN ('pending', 'retry_wait') AND NOT (id = ANY($1::bigint[]))`,
    [createdOutboxIds.map(String)]
  );
}

async function forceDue(obId) {
  await pool.query(
    `UPDATE public.pg_sync_outbox SET next_retry_at = now() WHERE id = $1`,
    [String(obId)]
  );
}

async function getOutbox(obId) {
  return (
    await pool.query(`SELECT status, attempts, last_error FROM public.pg_sync_outbox WHERE id = $1`, [
      String(obId),
    ])
  ).rows[0];
}

beforeAll(async () => {
  if (!/^test_[a-zA-Z0-9_]+$/.test(EXPECTED_DB) || EXPECTED_DB === 'safety_dashboard') {
    throw new Error(`非法测试库名: ${EXPECTED_DB}`);
  }
  pool = new Pool({
    host: process.env.DB_HOST || '127.0.0.1',
    port: require('../../scripts/integration-gate').assertTestPort(process.env.DB_PORT, '测试端口'),
    user: process.env.DB_USER || 'postgres',
    database: EXPECTED_DB,
    max: 6,
    connectionTimeoutMillis: 5000,
  });
  const ident = await pool.query('SELECT current_database() AS db');
  if (ident.rows[0].db !== EXPECTED_DB) {
    throw new Error(`隔离库校验失败: 当前库=${ident.rows[0].db}, 预期=${EXPECTED_DB}`);
  }
  const emp = await pool.query('SELECT id FROM public.employee ORDER BY id LIMIT 1');
  if (!emp.rows.length) throw new Error('隔离库 employee 表无可用记录用于测试外键');
  employeeId = Number(emp.rows[0].id);
});

afterAll(async () => {
  if (pool) {
    if (createdOutboxIds.length) {
      const ids = createdOutboxIds.map(String);
      await pool.query(`DELETE FROM public.sys_operation_log WHERE action='outbox_target_missing' AND detail->>'outboxId' = ANY($1::text[])`, [ids]).catch(() => {});
      await pool.query(`DELETE FROM public.sys_operation_log WHERE action='outbox_dead' AND detail->>'outboxId' = ANY($1::text[])`, [ids]).catch(() => {});
      await pool.query(`DELETE FROM public.pg_sync_outbox WHERE id = ANY($1::bigint[])`, [ids]).catch(() => {});
    }
    if (createdActivityIds.length) {
      await pool.query(
        `DELETE FROM public.external_record_map WHERE biz_type = 'activity' AND pg_id = ANY($1::text[])`,
        [createdActivityIds.map(String)]
      ).catch(() => {});
      await pool.query(`DELETE FROM public.training_activity_records WHERE id = ANY($1::bigint[])`, [
        createdActivityIds.map(String),
      ]).catch(() => {});
    }
    await pool.end();
  }
  for (const f of tempFiles) {
    try {
      delete require.cache[require.resolve(f)];
      fs.rmSync(f, { force: true });
    } catch (_) {
      // 忽略
    }
  }
});

describe('GAP-1 真实隔离 PG：默认无映射 fail-closed 与配置补齐恢复', () => {
  test('默认启动无映射适配器：多轮 retry_wait、attempts 恒 0、零 map、零 done、零远端调用、审计仅 1 条', async () => {
    await parkForeignOutbox();
    const { actId, obId } = await seedActivityWithOutbox();
    await parkForeignOutbox();
    const feishu = makeMockFeishu();

    const { worker } = await createConfiguredOutboxWorker({
      env: makeEnv(),
      dbPool: pool,
      feishuClient: feishu,
      overrides: {
        workerId: `gap1-pg-w1-${RUN}`,
        maxAttempts: 1,
        jitterMs: 0,
        heartbeatIntervalMs: 0,
      },
    });

    for (let i = 0; i < 5; i += 1) {
      await forceDue(obId);
      const s = await worker.runOnce();
      expect(s).toMatchObject({ done: 0, dead: 0, retry_wait: 1 });
    }

    const row = await getOutbox(obId);
    expect(row.status).toBe('retry_wait');
    expect(Number(row.attempts)).toBe(0);
    expect(row.last_error).toContain('MAPPING_NOT_CONFIGURED');

    const maps = await pool.query(
      `SELECT * FROM public.external_record_map WHERE biz_type='activity' AND pg_id=$1`,
      [String(actId)]
    );
    expect(maps.rows).toHaveLength(0);
    expect(feishu.searchRecords).not.toHaveBeenCalled();
    expect(feishu.createRecord).not.toHaveBeenCalled();
    expect(feishu.updateRecord).not.toHaveBeenCalled();

    const audit = await pool.query(
      `SELECT count(*)::int AS n FROM public.sys_operation_log WHERE action='outbox_target_missing' AND detail->>'outboxId'=$1`,
      [String(obId)]
    );
    expect(audit.rows[0].n).toBe(1);

    const doneRows = await pool.query(
      `SELECT count(*)::int AS n FROM public.pg_sync_outbox WHERE aggregate_type='activity' AND aggregate_id=$1 AND status='done'`,
      [String(actId)]
    );
    expect(doneRows.rows[0].n).toBe(0);
  }, 30000);

  test('外部 schemaRegistryProvider 配置补齐后无需重启同一 Worker 自动恢复 done 并写入 external_record_map', async () => {
    await parkForeignOutbox();
    const { actId, obId } = await seedActivityWithOutbox('恢复镇');
    await parkForeignOutbox();
    const feishu = makeMockFeishu();

    let currentRegistry = null;
    const { worker } = await createConfiguredOutboxWorker({
      env: makeEnv(),
      dbPool: pool,
      feishuClient: feishu,
      overrides: {
        workerId: `gap1-pg-w2-${RUN}`,
        maxAttempts: 1,
        jitterMs: 0,
        heartbeatIntervalMs: 0,
        schemaRegistryProvider: async () => currentRegistry,
      },
    });

    await forceDue(obId);
    await worker.runOnce();
    expect(await getOutbox(obId)).toMatchObject({ status: 'retry_wait', attempts: 0 });

    currentRegistry = createFieldMapperRegistry({
      schemas: {
        activity: {
          aggregateType: 'activity',
          fields: [
            { target: '测试幂等键', source: 'record_no', type: 'text' },
            { target: '测试映射乡镇列', source: 'town', type: 'text' },
          ],
        },
      },
    });
    await forceDue(obId);
    const s = await worker.runOnce();
    expect(s.done).toBe(1);

    const row = await getOutbox(obId);
    expect(row.status).toBe('done');
    expect(row.last_error).toBeNull();
    const maps = await pool.query(
      `SELECT feishu_record_id, sync_status FROM public.external_record_map WHERE biz_type='activity' AND pg_id=$1`,
      [String(actId)]
    );
    expect(maps.rows).toHaveLength(1);
    expect(maps.rows[0].sync_status).toBe('synced');
    expect(maps.rows[0].feishu_record_id).toBeTruthy();
    expect(feishu.createRecord).toHaveBeenCalledTimes(1);
    const fields = feishu.createRecord.mock.calls[0][0].fields;
    expect(fields).toEqual(expect.objectContaining({ 测试映射乡镇列: '恢复镇', 测试幂等键: expect.any(String) }));
    expect(fields).not.toHaveProperty('所属乡镇');
  }, 30000);

  test('OUTBOX_FIELD_SCHEMA_MODULE 文件原本不存在 → 补齐模块文件后同一 Worker 自动加载恢复 done（真实 PG）', async () => {
    await parkForeignOutbox();
    const { actId, obId } = await seedActivityWithOutbox('模块镇');
    await parkForeignOutbox();
    const feishu = makeMockFeishu();
    const schemaFile = path.join(os.tmpdir(), `gap1-pg-schema-module-${RUN}.cjs`);
    tempFiles.push(schemaFile);

    const { worker } = await createConfiguredOutboxWorker({
      env: makeEnv({ OUTBOX_FIELD_SCHEMA_MODULE: schemaFile }),
      dbPool: pool,
      feishuClient: feishu,
      overrides: {
        workerId: `gap1-pg-w3-${RUN}`,
        maxAttempts: 1,
        jitterMs: 0,
        heartbeatIntervalMs: 0,
      },
    });

    await forceDue(obId);
    await worker.runOnce();
    expect(await getOutbox(obId)).toMatchObject({ status: 'retry_wait', attempts: 0 });
    expect(feishu.createRecord).not.toHaveBeenCalled();

    fs.writeFileSync(
      schemaFile,
      `'use strict';
module.exports = {
  schemaConfig: {
    activity: {
      aggregateType: 'activity',
      fields: [
        { target: '测试幂等键', source: 'record_no', type: 'text' },
        { target: '测试模块列', source: 'town', type: 'text' }
      ]
    }
  }
};`,
      'utf8'
    );
    await forceDue(obId);
    const s = await worker.runOnce();
    expect(s.done).toBe(1);
    expect((await getOutbox(obId)).status).toBe('done');
    const maps = await pool.query(
      `SELECT sync_status FROM public.external_record_map WHERE biz_type='activity' AND pg_id=$1`,
      [String(actId)]
    );
    expect(maps.rows[0].sync_status).toBe('synced');
    expect(feishu.createRecord).toHaveBeenCalledWith(
      expect.objectContaining({
        fields: expect.objectContaining({ 测试模块列: '模块镇' }),
      })
    );
  }, 30000);
});
