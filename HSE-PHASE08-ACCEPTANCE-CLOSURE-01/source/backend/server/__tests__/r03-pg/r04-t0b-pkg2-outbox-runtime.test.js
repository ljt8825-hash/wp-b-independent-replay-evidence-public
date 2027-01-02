'use strict';
const { resolveTestDatabaseName } = require('../../scripts/integration-gate');
const resolvedTestDb = resolveTestDatabaseName(process.env, 'test_hse_t0b_pkg2_01');
process.env.R03_TEST_PG_DBNAME = resolvedTestDb; process.env.DB_NAME = resolvedTestDb; process.env.DB_DATABASE = resolvedTestDb;
// R04 T0B PKG-2 — Outbox Worker 运行时与可靠性 真实 PostgreSQL 集成测试。
// 运行约束：
// - 默认在专属隔离库 test_hse_t0b_pkg2_01 执行（r03PgSetup 门控 + 显式 current_database() 断言，支持合法 test_* env）；
// - 飞书侧使用进程内 Mock 远端存储（零外网调用），数据库连接使用自建 Pool（不传 password，本地 trust）；
// - 所有测试业务行/outbox/map/审计/用户数据使用随机 RUN 后缀并在 afterAll 精确清理，可连续重跑。

const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const express = require('express');
const request = require('supertest');
const bcrypt = require('bcryptjs');
const { Pool } = require('pg');

const { authMiddleware, generateAccessToken } = require('../../middleware/auth');
const { createOutboxAdminRouter } = require('../../routes/outboxAdmin');
const { createFeishuOutboxWorker } = require('../../workers/feishuOutboxWorker');
const {
  createOutboxWorkerRuntime,
} = require('../../workers/outboxWorkerRuntime');
const { FeishuSyncError } = require('../../services/feishuSyncClient');
const { pool: configPool } = require('../../config/db');

const EXPECTED_DB = process.env.R03_TEST_PG_DBNAME || process.env.DB_NAME || 'test_hse_t0b_pkg2_01';
const RUN = crypto.randomBytes(5).toString('hex');
const APP_TOKEN = `appPkg2${RUN}`;
const TABLE_ID = `tblPkg2${RUN}`;
const SEARCH_FIELD = '幂等键';
const TARGET_MAP = { activity: { appToken: APP_TOKEN, tableId: TABLE_ID, searchField: SEARCH_FIELD } };
const ALLOWED_TARGETS = [`${APP_TOKEN}:${TABLE_ID}`];

let mainPool;
let peerPool;
let baseEmpId;
let adminUser;
let viewerUser;
let testApp;

const createdEmployeeIds = [];
const createdUserIds = [];
const activityIds = [];
let seq = 0;
let globalRemoteSeq = 1;
let trackTestResources = true;
const activeRuntimes = new Set();
const activeWorkers = new Set();
const tempFiles = [];
let fixtureFieldResolverFile = '';

function ensureFixtureFieldResolverModule() {
  if (fixtureFieldResolverFile && fs.existsSync(fixtureFieldResolverFile)) return fixtureFieldResolverFile;
  fixtureFieldResolverFile = path.join(os.tmpdir(), `pkg2-test-field-resolver-${RUN}-${process.pid}.cjs`);
  tempFiles.push(fixtureFieldResolverFile);
  fs.writeFileSync(
    fixtureFieldResolverFile,
    `'use strict';
module.exports = {
  resolveOutboxFields: async (target, row, ctx) => {
    const sf = (ctx && ctx.searchField) || target.searchField || ${JSON.stringify(SEARCH_FIELD)};
    const sv = target.searchValue !== undefined && target.searchValue !== null ? target.searchValue : (ctx && ctx.searchValue);
    return { ok: true, fields: { [sf]: sv } };
  },
};
`,
    'utf8'
  );
  return fixtureFieldResolverFile;
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function parkForeignActiveOutbox() {
  await mainPool.query(
    `UPDATE public.pg_sync_outbox
        SET status = 'done',
            processed_at = now(),
            locked_at = NULL,
            locked_by = NULL
      WHERE status IN ('pending', 'processing', 'retry_wait')`
  );
}

async function seedActivity({ employeeId = baseEmpId, recordNoSuffix } = {}) {
  seq += 1;
  const clientRequestId = `pkg2-${RUN}-${seq}-${crypto.randomBytes(4).toString('hex')}`;
  const recordNo = `PN${RUN.slice(0, 6)}${String(seq).padStart(5, '0')}${recordNoSuffix || ''}`.slice(0, 60);
  const r = await mainPool.query(
    `INSERT INTO public.training_activity_records
       (record_no, batch_no, activity_kind, training_category, state_code, submitter_employee_id,
        submitter_dept, town, month, client_request_id, remark,
        version, sync_revision, record_status, review_status)
     VALUES ($1, $2, 'daily_training', '安全培训', 'uploaded', $3,
             '测试部门', '测试镇', '2026-12', $4, $5,
             1, 1, 'active', 'pending')
     RETURNING id, biz_uuid, client_request_id, sync_revision`,
    [recordNo, `B${RUN.slice(0, 8)}`, employeeId, clientRequestId, `PKG2备注${seq}`]
  );
  const row = r.rows[0];
  activityIds.push(Number(row.id));
  row.searchValue = `PG:${row.biz_uuid || `activity:${row.id}`}`;
  return row;
}

async function insertOutbox(aggregateId, { status = 'pending', attempts = 0, syncRevision = 1, eventType = 'upsert' } = {}) {
  const r = await mainPool.query(
    `INSERT INTO public.pg_sync_outbox
       (aggregate_type, aggregate_id, sync_revision, event_type, payload, status, attempts)
     VALUES ('activity', $1, $2, $3, $4::jsonb, $5, $6)
     RETURNING id, aggregate_type, aggregate_id, sync_revision, attempts, status`,
    [aggregateId, syncRevision, eventType, JSON.stringify({ pkg2Run: RUN }), status, attempts]
  );
  return r.rows[0];
}

async function getOutboxRow(id) {
  const r = await mainPool.query('SELECT * FROM public.pg_sync_outbox WHERE id = $1', [id]);
  return r.rows[0] || null;
}

async function getMapRow(aggregateId) {
  const r = await mainPool.query(
    `SELECT * FROM public.external_record_map
      WHERE biz_type = 'activity' AND pg_table = 'training_activity_records'
        AND pg_id = $1 AND feishu_app_token = $2 AND feishu_table_id = $3`,
    [aggregateId, APP_TOKEN, TABLE_ID]
  );
  return r.rows[0] || null;
}

/**
 * 模拟真实飞书多维表格的远端内存存储（记录 record_id <-> fields，支持真实语义 search/update/create）。
 */
function createRemoteStore({ latencyMs = 0 } = {}) {
  const records = new Map();
  const stats = { searchCalls: 0, createCalls: 0, updateCalls: 0 };
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  return {
    stats,
    records,
    seedRecord(recordId, fields) {
      records.set(recordId, { record_id: recordId, fields: { ...fields } });
    },
    client: {
      async searchRecords({ fieldName, value }) {
        stats.searchCalls += 1;
        if (latencyMs) await sleep(latencyMs);
        const items = [];
        for (const rec of records.values()) {
          if (String(rec.fields[fieldName]) === String(value)) {
            items.push({ record_id: rec.record_id, fields: { ...rec.fields } });
          }
        }
        return { items };
      },
      async createRecord({ fields }) {
        stats.createCalls += 1;
        if (latencyMs) await sleep(latencyMs);
        const id = `rec_${RUN}_${globalRemoteSeq++}`;
        records.set(id, { record_id: id, fields: { ...fields } });
        return { recordId: id };
      },
      async updateRecord({ recordId, fields }) {
        stats.updateCalls += 1;
        if (latencyMs) await sleep(latencyMs);
        const rec = records.get(recordId);
        if (!rec) {
          throw new FeishuSyncError('飞书记录不存在(404): ' + recordId, {
            httpStatus: 404,
            code: 1254043,
            retryable: false,
          });
        }
        rec.fields = { ...rec.fields, ...fields };
        return { recordId, ok: true };
      },
    },
  };
}

function makeWorker(overrides = {}) {
  const dbPool = overrides.dbPool || mainPool;
  const w = createFeishuOutboxWorker({
    dbPool,
    feishuClient: overrides.feishuClient || createRemoteStore().client,
    workerId: overrides.workerId || `pkg2-${RUN}-${crypto.randomBytes(3).toString('hex')}`,
    leaseMs: 60000,
    batchSize: 5,
    maxAttempts: 5,
    baseBackoffMs: 500,
    jitterMs: 0,
    envMode: 'test',
    allowedTargets: ALLOWED_TARGETS,
    targetMap: TARGET_MAP,
    // 测试夹具显式映射：仅使用受控 searchField/searchValue（不依赖已删除的裸默认拼装）
    resolveOutboxFields: async (target, row, ctx) => {
      const sf = (ctx && ctx.searchField) || target.searchField || SEARCH_FIELD;
      const sv = target.searchValue !== undefined && target.searchValue !== null ? target.searchValue : (ctx && ctx.searchValue);
      return { ok: true, fields: { [sf]: sv } };
    },
    advisoryLock: 'try',
    heartbeatIntervalMs: 0,
    ...overrides,
  });
  if (trackTestResources) activeWorkers.add(w);
  return w;
}

function makeRuntime(opts) {
  const rt = createOutboxWorkerRuntime(opts);
  activeRuntimes.add(rt);
  return rt;
}

beforeAll(async () => {
  mainPool = new Pool({
    host: process.env.DB_HOST || '127.0.0.1',
    port: require('../../scripts/integration-gate').assertTestPort(process.env.DB_PORT, '测试端口'),
    user: process.env.DB_USER || 'postgres',
    database: EXPECTED_DB,
    max: 12,
    connectionTimeoutMillis: 5000,
  });
  peerPool = new Pool({
    host: process.env.DB_HOST || '127.0.0.1',
    port: require('../../scripts/integration-gate').assertTestPort(process.env.DB_PORT, '测试端口'),
    user: process.env.DB_USER || 'postgres',
    database: EXPECTED_DB,
    max: 12,
    connectionTimeoutMillis: 5000,
  });

  const ident = await mainPool.query('SELECT current_database() AS db');
  if (ident.rows[0].db !== EXPECTED_DB || EXPECTED_DB === 'safety_dashboard' || !/^test_/.test(EXPECTED_DB)) {
    throw new Error(`PG 集成库隔离校验失败: 当前库=${ident.rows[0].db}, 预期=${EXPECTED_DB}`);
  }

  const empRes = await mainPool.query('SELECT id FROM public.employee ORDER BY id ASC LIMIT 1');
  if (empRes.rows.length) {
    baseEmpId = Number(empRes.rows[0].id);
  } else {
    const er = await mainPool.query(
      'INSERT INTO public.employee (employee_code, name, department) VALUES ($1, $2, $3) RETURNING id',
      [`BASE${RUN.slice(0, 6)}`, 'PKG2基座员工', '测试部门']
    );
    baseEmpId = Number(er.rows[0].id);
    createdEmployeeIds.push(baseEmpId);
  }

  const mkUser = async (role, prefix) => {
    const code = `E${RUN.slice(0, 6)}${prefix}`.slice(0, 30);
    const er = await mainPool.query(
      'INSERT INTO public.employee (employee_code, name, department) VALUES ($1, $2, $3) RETURNING id',
      [code, `PKG2${prefix}员工`, '测试部门']
    );
    const eid = Number(er.rows[0].id);
    createdEmployeeIds.push(eid);
    const username = `pkg2_${RUN}_${prefix}`.slice(0, 45);
    const ur = await mainPool.query(
      `INSERT INTO public.users (username, password_hash, real_name, role, department, phone, employee_id, is_active)
       VALUES ($1, $2, $3, $4, '测试部门', $5, $6, true) RETURNING id, username, role`,
      [
        username,
        bcrypt.hashSync('Passw0rd!123', 10),
        `PKG2 ${role}`,
        role,
        `138${String(Math.floor(Math.random() * 100000000)).padStart(8, '0')}`,
        eid,
      ]
    );
    const u = { id: Number(ur.rows[0].id), username: ur.rows[0].username, role };
    createdUserIds.push(u.id);
    u.token = generateAccessToken({ id: u.id, username: u.username, role: u.role });
    return u;
  };

  adminUser = await mkUser('admin', 'adm');
  viewerUser = await mkUser('viewer', 'view');

  testApp = express();
  testApp.use(express.json());
  testApp.use('/api', authMiddleware);
  testApp.use('/api/admin/outbox', createOutboxAdminRouter({ dbPool: mainPool }));
});

beforeEach(async () => {
  await parkForeignActiveOutbox();
});

afterEach(async () => {
  for (const rt of [...activeRuntimes]) {
    await rt.stop({ timeoutMs: 3000 }).catch(() => {});
  }
  activeRuntimes.clear();
  for (const w of [...activeWorkers]) {
    if (typeof w.releaseUnprocessed === 'function') {
      await w.releaseUnprocessed().catch(() => {});
    }
  }
  activeWorkers.clear();
});

afterAll(async () => {
  const cleanupErrors = [];
  try {
    const extraOutbox = await mainPool.query(
      "SELECT id FROM public.pg_sync_outbox WHERE payload->>'pkg2Run' = $1",
      [RUN]
    );
    const outboxIds = [
      ...new Set(extraOutbox.rows.map((r) => String(r.id))),
    ];
    const userIds = createdUserIds.length ? createdUserIds : [-1];

    if (outboxIds.length || userIds[0] !== -1) {
      await mainPool.query(
        `DELETE FROM public.sys_operation_log
          WHERE user_id = ANY($2::int[])
             OR (action IN ('outbox_dead', 'outbox_replay', 'outbox_target_missing') AND (
               detail->>'outboxId' = ANY($1::text[])
               OR EXISTS (
                 SELECT 1 FROM jsonb_array_elements_text(
                   CASE WHEN jsonb_typeof(detail->'ids') = 'array' THEN detail->'ids' ELSE '[]'::jsonb END
                 ) AS x(v) WHERE x.v = ANY($1::text[])
               )
             ))`,
        [outboxIds.length ? outboxIds : ['-1'], userIds]
      );
    }
    await mainPool.query('DELETE FROM public.token_blacklist WHERE user_id = ANY($1::int[])', [userIds]);
    await mainPool.query(
      "DELETE FROM public.pg_sync_outbox WHERE id = ANY($1::bigint[]) OR payload->>'pkg2Run' = $2",
      [outboxIds.length ? outboxIds : ['-1'], RUN]
    );
    // 清理本测试创建的 map（按专属 appToken 精确匹配，绝不触碰基座/其他测试 map）
    await mainPool.query('DELETE FROM public.external_record_map WHERE feishu_app_token = $1', [APP_TOKEN]);
    if (activityIds.length) {
      await mainPool.query('DELETE FROM public.training_activity_records WHERE id = ANY($1::bigint[])', [activityIds]);
    }
    if (createdUserIds.length) {
      await mainPool.query('DELETE FROM public.users WHERE id = ANY($1::int[])', [createdUserIds]);
    }
    if (createdEmployeeIds.length) {
      await mainPool.query('DELETE FROM public.employee WHERE id = ANY($1::int[])', [createdEmployeeIds]);
    }
  } catch (err) {
    cleanupErrors.push(err);
  } finally {
    for (const p of [mainPool, peerPool, configPool]) {
      if (p) await p.end().catch(() => {});
    }
    for (const f of tempFiles) {
      try {
        fs.unlinkSync(f);
      } catch (_) {}
    }
  }
  if (cleanupErrors.length) {
    console.error('[PKG-2 afterAll] 清理异常:', cleanupErrors.map((e) => e.message).join('; '));
    throw cleanupErrors[0];
  }
});

describe('PKG-2 PG-1 网络阶段不持有数据库事务锁与行锁（双连接 lock_timeout 实证）', () => {
  test('searchRecords 挂起期间，第二连接对同一 outbox 行与业务行 FOR UPDATE 不阻塞', async () => {
    const act = await seedActivity();
    const ob = await insertOutbox(act.id);
    const httpGate = deferred();
    const httpEntered = deferred();
    const feishuClient = {
      searchRecords: async () => {
        httpEntered.resolve();
        await httpGate.promise;
        return { items: [] };
      },
      createRecord: async () => ({ recordId: `rec_lock_${act.id}` }),
      updateRecord: async () => ({ ok: true }),
    };
    const worker = makeWorker({ feishuClient, advisoryLock: 'try' });
    const [claimed] = await worker.claimBatch();
    expect(Number(claimed.id)).toBe(Number(ob.id));

    const runPromise = worker.processEvent(claimed);
    await httpEntered.promise;

    const client2 = await peerPool.connect();
    try {
      await client2.query('BEGIN');
      await client2.query("SET LOCAL lock_timeout = '500ms'");
      const rOutbox = await client2.query('SELECT id, status FROM public.pg_sync_outbox WHERE id = $1 FOR UPDATE', [ob.id]);
      const rBiz = await client2.query('SELECT id FROM public.training_activity_records WHERE id = $1 FOR UPDATE', [act.id]);
      expect(rOutbox.rows[0].status).toBe('processing');
      expect(Number(rBiz.rows[0].id)).toBe(Number(act.id));
      await client2.query('COMMIT');
    } catch (err) {
      await client2.query('ROLLBACK').catch(() => {});
      throw new Error(`外部 HTTP 期间另一连接 FOR UPDATE 被阻塞/超时：${err.code || ''} ${err.message}`);
    } finally {
      client2.release();
    }

    httpGate.resolve();
    expect(await runPromise).toBe('done');
    expect((await getOutboxRow(ob.id)).status).toBe('done');
    expect((await getMapRow(act.id)).sync_status).toBe('synced');
  });

  test('updateRecord（含 map 写入前置阶段）HTTP 挂起期间，第二连接同时 FOR UPDATE outbox 行与 map 行不阻塞', async () => {
    const act = await seedActivity();
    const ob = await insertOutbox(act.id, { status: 'done' });
    await mainPool.query(
      `INSERT INTO public.external_record_map
         (biz_type, pg_table, pg_id, feishu_app_token, feishu_table_id, feishu_record_id,
          last_synced_sync_revision, sync_hash, sync_status)
       VALUES ('activity', 'training_activity_records', $1, $2, $3, $4, 1, 'oldhash', 'synced')`,
      [act.id, APP_TOKEN, TABLE_ID, `rec_exist_${act.id}`]
    );
    const mapRowBefore = await getMapRow(act.id);
    await mainPool.query(
      "UPDATE public.pg_sync_outbox SET status = 'pending', sync_revision = sync_revision + 1 WHERE id = $1",
      [ob.id]
    );

    const httpGate = deferred();
    const httpEntered = deferred();
    const feishuClient = {
      searchRecords: async () => ({ items: [] }),
      createRecord: async () => ({ recordId: 'should_not_create' }),
      updateRecord: async () => {
        httpEntered.resolve();
        await httpGate.promise;
        return { ok: true };
      },
    };
    const worker = makeWorker({ feishuClient });
    const [claimed] = await worker.claimBatch();
    const runPromise = worker.processEvent(claimed);
    await httpEntered.promise;

    const client2 = await peerPool.connect();
    try {
      await client2.query('BEGIN');
      await client2.query("SET LOCAL lock_timeout = '500ms'");
      await client2.query('SELECT id FROM public.pg_sync_outbox WHERE id = $1 FOR UPDATE', [ob.id]);
      await client2.query('SELECT id FROM public.external_record_map WHERE id = $1 FOR UPDATE', [mapRowBefore.id]);
      await client2.query('COMMIT');
    } catch (err) {
      await client2.query('ROLLBACK').catch(() => {});
      throw new Error(`update HTTP 期间行锁未释放：${err.code || ''} ${err.message}`);
    } finally {
      client2.release();
    }

    httpGate.resolve();
    expect(await runPromise).toBe('done');
    expect((await getMapRow(act.id)).sync_status).toBe('synced');
  });
});

describe('PKG-2 PG-2 双实例 SKIP LOCKED 并发领取不重复', () => {
  test('两个独立连接池实例并发 claimBatch 领取互斥且并集覆盖全部候选；并发 runOnce 同一事件只同步一次', async () => {
    const ids = [];
    for (let i = 0; i < 24; i += 1) {
      const act = await seedActivity();
      const ob = await insertOutbox(act.id);
      ids.push(Number(ob.id));
    }
    const storeA = createRemoteStore({ latencyMs: 20 });
    const storeB = createRemoteStore({ latencyMs: 20 });
    const wA = makeWorker({ dbPool: mainPool, feishuClient: storeA.client, workerId: `wA-${RUN}`, batchSize: 12 });
    const wB = makeWorker({ dbPool: peerPool, feishuClient: storeB.client, workerId: `wB-${RUN}`, batchSize: 12 });

    const [claimA, claimB] = await Promise.all([wA.claimBatch(), wB.claimBatch()]);
    const setA = new Set(claimA.map((r) => Number(r.id)));
    const overlap = claimB.filter((r) => setA.has(Number(r.id)));
    expect(overlap).toHaveLength(0);
    const union = new Set([...setA, ...claimB.map((r) => Number(r.id))]);
    expect(union.size).toBe(ids.length);
    for (const id of ids) expect(union.has(id)).toBe(true);

    await Promise.all([wA.releaseUnprocessed(), wB.releaseUnprocessed()]);
    const stillLocked = await mainPool.query(
      "SELECT count(*)::int n FROM public.pg_sync_outbox WHERE id = ANY($1::bigint[]) AND status = 'processing'",
      [ids]
    );
    expect(stillLocked.rows[0].n).toBe(0);

    // 并发 runOnce 消费：仅保留 6 条可领取，其余保持 done，同一事件不会被两实例同时处理
    await mainPool.query(
      "UPDATE public.pg_sync_outbox SET status = 'done', processed_at = now() WHERE id = ANY($1::bigint[])",
      [ids]
    );
    const sixIds = ids.slice(0, 6);
    await mainPool.query(
      "UPDATE public.pg_sync_outbox SET status = 'pending', next_retry_at = now(), attempts = 0 WHERE id = ANY($1::bigint[])",
      [sixIds]
    );
    const s1 = createRemoteStore({ latencyMs: 40 });
    const s2 = createRemoteStore({ latencyMs: 40 });
    const rA = makeWorker({ dbPool: mainPool, feishuClient: s1.client, workerId: `wRA-${RUN}`, batchSize: 4 });
    const rB = makeWorker({ dbPool: peerPool, feishuClient: s2.client, workerId: `wRB-${RUN}`, batchSize: 4 });
    const [resA, resB] = await Promise.all([rA.runOnce(), rB.runOnce()]);
    expect(resA.done + resB.done).toBe(6);
    expect(s1.stats.createCalls + s2.stats.createCalls).toBe(6);
    const doneRows = await mainPool.query(
      "SELECT count(*)::int n FROM public.pg_sync_outbox WHERE id = ANY($1::bigint[]) AND status = 'done'",
      [sixIds]
    );
    expect(doneRows.rows[0].n).toBe(6);
  });
});

describe('PKG-2 PG-3 租约崩溃恢复、慢请求心跳与迟到 CAS 不覆盖', () => {
  test('实例 1 领取后模拟崩溃未归还，租约过期后实例 2 接管并完成；实例 1 僵尸迟到写被 CAS 拒绝且不覆盖', async () => {
    const act = await seedActivity();
    const ob = await insertOutbox(act.id);
    const w1 = makeWorker({
      dbPool: mainPool,
      workerId: `wCrash-${RUN}`,
      leaseMs: 1500,
      advisoryLock: 'none',
    });
    const claimed1 = await w1.claimBatch();
    expect(claimed1).toHaveLength(1);

    // 模拟实例 1 崩溃后租约到期
    await mainPool.query(
      "UPDATE public.pg_sync_outbox SET locked_at = now() - interval '30 seconds' WHERE id = $1",
      [ob.id]
    );

    const store2 = createRemoteStore();
    const w2 = makeWorker({
      dbPool: peerPool,
      feishuClient: store2.client,
      workerId: `wHeal-${RUN}`,
      leaseMs: 1500,
      advisoryLock: 'try',
    });
    const s2 = await w2.runOnce();
    expect(s2.done).toBe(1);
    const afterHeal = await getOutboxRow(ob.id);
    expect(afterHeal.status).toBe('done');
    expect(Number(afterHeal.reclaim_count)).toBe(1);
    const mapAfter = await getMapRow(act.id);
    expect(mapAfter.sync_status).toBe('synced');

    // 僵尸实例 1 醒来尝试处理旧行 -> 租约归属校验 + CAS 双重拦截
    const rLate = await w1.processEvent(claimed1[0]);
    expect(rLate).toBe('lease_lost');
    expect(store2.stats.createCalls).toBe(1);
    const finalRow = await getOutboxRow(ob.id);
    expect(finalRow.status).toBe('done');
    expect((await getMapRow(act.id)).feishu_record_id).toBe(mapAfter.feishu_record_id);
  });

  test('HTTP 在途期间租约过期被实例 2 接管完成后，实例 1 迟到结果不覆盖 map/outbox', async () => {
    const act = await seedActivity();
    const ob = await insertOutbox(act.id);
    const httpGate1 = deferred();
    const httpEntered1 = deferred();
    const slowStore1 = {
      searchRecords: async () => {
        httpEntered1.resolve();
        await httpGate1.promise;
        return { items: [] };
      },
      createRecord: async () => ({ recordId: `rec_LATE_W1_${act.id}` }),
      updateRecord: async () => ({ ok: true }),
    };
    const w1 = makeWorker({
      dbPool: mainPool,
      feishuClient: slowStore1,
      workerId: `wSlow1-${RUN}`,
      leaseMs: 1500,
      advisoryLock: 'none',
      heartbeatIntervalMs: 0,
    });
    const [row1] = await w1.claimBatch();
    const latePromise = w1.processEvent(row1);
    await httpEntered1.promise;

    // 强制租约过期（模拟 W1 卡死超过租约期），W2 接管并同步完成
    await mainPool.query(
      "UPDATE public.pg_sync_outbox SET locked_at = now() - interval '30 seconds' WHERE id = $1",
      [ob.id]
    );
    const store2 = createRemoteStore();
    const w2 = makeWorker({
      dbPool: peerPool,
      feishuClient: store2.client,
      workerId: `wTakeover2-${RUN}`,
      leaseMs: 5000,
      advisoryLock: 'none',
    });
    const s2 = await w2.runOnce();
    expect(s2.done).toBe(1);
    const mapByW2 = await getMapRow(act.id);
    expect(mapByW2.feishu_record_id).toMatch(/^rec_/);

    // W1 的迟到 HTTP 响应现在才返回 -> CAS 必须拒绝 W1 覆盖
    httpGate1.resolve();
    expect(await latePromise).toBe('lease_lost');
    const afterLate = await getOutboxRow(ob.id);
    expect(afterLate.status).toBe('done');
    expect((await getMapRow(act.id)).feishu_record_id).toBe(mapByW2.feishu_record_id);
  });

  test('开启心跳续租后，慢 HTTP 持续超过 leaseMs 也不会被第二实例误回收，最终正常落 done', async () => {
    const act = await seedActivity();
    const ob = await insertOutbox(act.id);
    const httpGate = deferred();
    const httpEntered = deferred();
    const w1 = makeWorker({
      dbPool: mainPool,
      feishuClient: {
        searchRecords: async () => {
          httpEntered.resolve();
          await httpGate.promise;
          return { items: [] };
        },
        createRecord: async () => ({ recordId: `rec_hb_${act.id}` }),
        updateRecord: async () => ({ ok: true }),
      },
      workerId: `wHB-${RUN}`,
      leaseMs: 1200,
      heartbeatIntervalMs: 250,
    });
    const runP = w1.runOnce();
    await httpEntered.promise;

    await new Promise((r) => setTimeout(r, 1500)); // 超过 1.2s 租约期
    const w2 = makeWorker({
      dbPool: peerPool,
      workerId: `wPeerCheck-${RUN}`,
      leaseMs: 1200,
      heartbeatIntervalMs: 0,
    });
    const peerClaim = await w2.claimBatch();
    expect(peerClaim).toHaveLength(0); // 心跳已续租，尾部租约仍有效未被回收

    httpGate.resolve();
    const summary = await runP;
    expect(summary.done).toBe(1);
    const row = await getOutboxRow(ob.id);
    expect(row.status).toBe('done');
    expect(Number(row.reclaim_count)).toBe(0);
  });
});

describe('PKG-2 PG-4 有界重试、不可重试终态、CHECK 状态安全与非阻塞聚合锁', () => {
  test('5xx/超时有限重试：attempts 递增、next_retry_at 合理，达到 maxAttempts 落 dead 并写审计（不写 CHECK 外状态）', async () => {
    const act = await seedActivity();
    const ob = await insertOutbox(act.id);
    const client = {
      searchRecords: jest.fn(async () => {
        throw new FeishuSyncError('飞书网关 503 超时', { retryable: true, httpStatus: 503 });
      }),
      createRecord: jest.fn(),
      updateRecord: jest.fn(),
    };
    const w = makeWorker({
      feishuClient: client,
      maxAttempts: 3,
      baseBackoffMs: 200,
      jitterMs: 0,
    });

    for (const expectedAttempt of [1, 2, 3]) {
      const s = await w.runOnce();
      const row = await getOutboxRow(ob.id);
      expect(Number(row.attempts)).toBe(expectedAttempt);
      if (expectedAttempt < 3) {
        expect(s.retry_wait).toBe(1);
        expect(row.status).toBe('retry_wait');
        expect(row.next_retry_at).not.toBeNull();
        expect(new Date(row.next_retry_at).getTime()).toBeGreaterThan(Date.now());
        await mainPool.query(
          "UPDATE public.pg_sync_outbox SET next_retry_at = now() - interval '1 second' WHERE id = $1",
          [ob.id]
        );
      } else {
        expect(s.dead).toBe(1);
        expect(row.status).toBe('dead');
      }
    }

    expect(client.searchRecords).toHaveBeenCalledTimes(3);
    expect(client.createRecord).not.toHaveBeenCalled();
    // 所有状态值严格落在 CHECK 允许集合内，无 manual_review 误写 outbox
    const checkRes = await mainPool.query('SELECT status FROM public.pg_sync_outbox WHERE id = $1', [ob.id]);
    expect(['pending', 'processing', 'retry_wait', 'done', 'dead']).toContain(checkRes.rows[0].status);

    const audit = await mainPool.query(
      "SELECT * FROM public.sys_operation_log WHERE action = 'outbox_dead' AND detail->>'outboxId' = $1",
      [String(ob.id)]
    );
    expect(audit.rows.length).toBe(1);

    // 死信不会在后续轮询被反复领取
    const nextRun = await w.runOnce();
    expect(nextRun.claimed).toBe(0);
  });

  test('不可重试 4xx 参数错误首次即落 dead（不盲目重试 N 次），map 同步状态保持 CHECK 合法', async () => {
    const act = await seedActivity();
    const ob = await insertOutbox(act.id);
    const client = {
      searchRecords: jest.fn(async () => {
        throw new FeishuSyncError('参数校验失败 400', { retryable: false, httpStatus: 400 });
      }),
      createRecord: jest.fn(),
      updateRecord: jest.fn(),
    };
    const w = makeWorker({ feishuClient: client, maxAttempts: 20 });
    const s = await w.runOnce();
    expect(s.dead).toBe(1);
    expect(s.retry_wait).toBe(0);
    const row = await getOutboxRow(ob.id);
    expect(row.status).toBe('dead');
    expect(Number(row.attempts)).toBe(1);
    expect(client.searchRecords).toHaveBeenCalledTimes(1);
  });

  test('advisoryLock="try" 同聚合会话锁被占用时非阻塞立即退回 retry_wait，不消耗 attempts；锁释放后正常同步', async () => {
    const act = await seedActivity();
    const ob = await insertOutbox(act.id);
    const blocker = await peerPool.connect();
    const store = createRemoteStore();
    try {
      await blocker.query('SELECT pg_advisory_lock(hashtextextended($1, 0))', [
        `sync:activity:${act.id}`,
      ]);
      const w = makeWorker({
        dbPool: mainPool,
        feishuClient: store.client,
        advisoryLock: 'try',
        lockBusyRetryMs: 3000,
      });
      const [claimed] = await w.claimBatch();
      const t0 = Date.now();
      const r = await w.processEvent(claimed);
      expect(Date.now() - t0).toBeLessThan(500);
      expect(r).toBe('retry_wait');
      const row = await getOutboxRow(ob.id);
      expect(row.status).toBe('retry_wait');
      expect(row.locked_by).toBeNull();
      expect(Number(row.attempts)).toBe(0); // 预领取 +1 被释放回退
      expect(store.stats.searchCalls).toBe(0);

      await blocker.query('SELECT pg_advisory_unlock(hashtextextended($1, 0))', [
        `sync:activity:${act.id}`,
      ]);
      await mainPool.query('UPDATE public.pg_sync_outbox SET next_retry_at = now() WHERE id = $1', [ob.id]);
      const s2 = await w.runOnce();
      expect(s2.done).toBe(1);
      expect(store.stats.createCalls).toBe(1);
    } finally {
      await blocker.query('SELECT pg_advisory_unlock(hashtextextended($1, 0))', [
        `sync:activity:${act.id}`,
      ]).catch(() => {});
      blocker.release();
    }
  });
});

describe('PKG-2 PG-5 重放闭环：权限、dryRun、旧指针清理与 Search-Before-Create 防重复建卡', () => {
  test('重放全流程验证 + 真实 JWT admin/viewer/匿名权限 + /dead 游标与 /manual-review', async () => {
    const act = await seedActivity();
    const staleRecordId = `rec_stale_missing_${act.id}`;
    // 预置旧 map 指针指向远端已不存在的记录（构造 404 死信循环场景）
    await mainPool.query(
      `INSERT INTO public.external_record_map
         (biz_type, pg_table, pg_id, feishu_app_token, feishu_table_id, feishu_record_id,
          last_synced_sync_revision, sync_hash, sync_status, last_error)
       VALUES ('activity', 'training_activity_records', $1, $2, $3, $4, 1, 'stale_hash', 'manual_review', '旧远端 404')
       RETURNING id`,
      [act.id, APP_TOKEN, TABLE_ID, staleRecordId]
    );
    const ob = await insertOutbox(act.id, { status: 'dead', attempts: 20 });
    await mainPool.query(
      "UPDATE public.pg_sync_outbox SET last_error = '飞书记录不存在 404' WHERE id = $1",
      [ob.id]
    );

    const store = createRemoteStore();
    // 远端实际存在同幂等键的 1 条记录（但旧指针指向的 record_id 已不存在）
    store.seedRecord(`rec_remote_real_${act.id}`, {
      [SEARCH_FIELD]: act.searchValue,
      活动名称: '远端已存在的行',
    });

    // 1) 匿名 401、viewer 403（HTTP dryRun 与 relink_remote 都拦截，零写入）
    const anonRes = await request(testApp)
      .post('/api/admin/outbox/replay')
      .send({ ids: [Number(ob.id)], dryRun: true });
    expect(anonRes.status).toBe(401);
    const viewerRes = await request(testApp)
      .post('/api/admin/outbox/replay')
      .set('Authorization', `Bearer ${viewerUser.token}`)
      .send({ ids: [Number(ob.id)], mode: 'relink_remote' });
    expect(viewerRes.status).toBe(403);
    expect((await getOutboxRow(ob.id)).status).toBe('dead');

    // 2) admin dryRun:true 只读预检（连审计也不写）
    const auditBefore = await mainPool.query(
      "SELECT count(*)::int n FROM public.sys_operation_log WHERE action = 'outbox_replay' AND detail->'ids' @> $1::jsonb",
      [JSON.stringify([String(ob.id)])]
    );
    const dryRes = await request(testApp)
      .post('/api/admin/outbox/replay')
      .set('Authorization', `Bearer ${adminUser.token}`)
      .send({ ids: [Number(ob.id)], dryRun: true, mode: 'relink_remote' });
    expect(dryRes.status).toBe(200);
    expect(dryRes.body.data).toMatchObject({ dryRun: true, replayed: 0, eligible: 1, wouldClearRemotePointer: true });
    expect((await getOutboxRow(ob.id)).status).toBe('dead');
    expect((await getMapRow(act.id)).feishu_record_id).toBe(staleRecordId);
    const auditAfterDry = await mainPool.query(
      "SELECT count(*)::int n FROM public.sys_operation_log WHERE action = 'outbox_replay' AND detail->'ids' @> $1::jsonb",
      [JSON.stringify([String(ob.id)])]
    );
    expect(auditAfterDry.rows[0].n).toBe(auditBefore.rows[0].n);

    // 3) 普通 retry（默认不清指针）：Worker 带旧指针 update 已删除的 recordId -> 再次 404 落 dead + manual_review
    const retryRes = await request(testApp)
      .post('/api/admin/outbox/replay')
      .set('Authorization', `Bearer ${adminUser.token}`)
      .send({ ids: [Number(ob.id)] });
    expect(retryRes.status).toBe(200);
    expect(retryRes.body.data).toEqual({ replayed: 1 });
    expect((await getMapRow(act.id)).feishu_record_id).toBe(staleRecordId);

    const w1 = makeWorker({ feishuClient: store.client, advisoryLock: 'try' });
    const sLoop = await w1.runOnce();
    expect(sLoop.dead).toBe(1);
    expect(store.stats.createCalls).toBe(0);
    expect((await getMapRow(act.id)).sync_status).toBe('manual_review');

    // 4) admin relink_remote：事务内精确清除旧指针 -> Worker Search 命中已有远端行 -> update 复用，create=0 不新建重复远端记录
    const relinkRes = await request(testApp)
      .post('/api/admin/outbox/replay')
      .set('Authorization', `Bearer ${adminUser.token}`)
      .send({ ids: [Number(ob.id)], mode: 'relink_remote' });
    expect(relinkRes.status).toBe(200);
    expect(relinkRes.body.data).toMatchObject({ replayed: 1, mode: 'relink_remote' });
    expect((await getMapRow(act.id)).feishu_record_id).toBeNull();

    const w2 = makeWorker({ feishuClient: store.client, advisoryLock: 'try' });
    const sAfter = await w2.runOnce();
    expect(sAfter.done).toBe(1); // done_after_search 计入 done
    expect(store.stats.createCalls).toBe(0); // 没有新建任何新远端记录！
    expect(store.stats.updateCalls).toBe(2); // 第一次 404 尝试 + 一次成功复用更新
    expect(store.records.size).toBe(1); // 远端仍只有原来那 1 条，绝无重复记录

    const finalMap = await getMapRow(act.id);
    expect(finalMap.feishu_record_id).toBe(`rec_remote_real_${act.id}`);
    expect(finalMap.sync_status).toBe('synced');
    expect((await getOutboxRow(ob.id)).status).toBe('done');

    const auditReplay = await mainPool.query(
      "SELECT * FROM public.sys_operation_log WHERE action = 'outbox_replay' AND detail->>'mode' = 'relink_remote' AND detail->'ids' @> $1::jsonb",
      [JSON.stringify([String(ob.id)])]
    );
    expect(auditReplay.rows.length).toBe(1);
    expect(Number(auditReplay.rows[0].user_id)).toBe(adminUser.id);
    expect(auditReplay.rows[0].username).toBe(adminUser.username);
    expect(auditReplay.rows[0].detail.clearedRecordIds).toContain(staleRecordId);

    // 5) /stats、/dead（默认与游标分页）、/manual-review 在真实 PG 上返回合法数据
    const stats = await request(testApp)
      .get('/api/admin/outbox/stats')
      .set('Authorization', `Bearer ${adminUser.token}`);
    expect(stats.status).toBe(200);
    expect(stats.body.data.outboxByStatus).toBeDefined();

    const deadPage = await request(testApp)
      .get('/api/admin/outbox/dead?limit=5')
      .set('Authorization', `Bearer ${adminUser.token}`);
    expect(deadPage.status).toBe(200);
    expect(deadPage.body.data.length).toBeLessThanOrEqual(5);
    if (deadPage.body.data.length >= 2) {
      const lastId = deadPage.body.data[deadPage.body.data.length - 1].id;
      const nextPage = await request(testApp)
        .get(`/api/admin/outbox/dead?limit=5&beforeId=${lastId}`)
        .set('Authorization', `Bearer ${adminUser.token}`);
      expect(nextPage.status).toBe(200);
      for (const item of nextPage.body.data) {
        expect(Number(item.id)).toBeLessThan(Number(lastId));
      }
    }

    // 额外构造一条 map manual_review 让复核清单可见
    const actMr = await seedActivity();
    await mainPool.query(
      `INSERT INTO public.external_record_map
         (biz_type, pg_table, pg_id, feishu_app_token, feishu_table_id, feishu_record_id, sync_status, last_error)
       VALUES ('activity', 'training_activity_records', $1, $2, $3, $4, 'manual_review', '[DUPLICATE_REMOTE_ROWS] 重复记录')`,
      [actMr.id, APP_TOKEN, TABLE_ID, `rec_dup_mr_${actMr.id}`]
    );
    const mrList = await request(testApp)
      .get('/api/admin/outbox/manual-review?limit=50')
      .set('Authorization', `Bearer ${adminUser.token}`);
    expect(mrList.status).toBe(200);
    expect(mrList.body.data.some((m) => Number(m.pg_id) === Number(actMr.id))).toBe(true);
  });
});

describe('PKG-2 PG-6 Runtime 内嵌循环集成与独立脚本入口 run-outbox-worker.cjs', () => {
  test('createOutboxWorkerRuntime 在真实 PG + mock 飞书上启动消费、stop 中断循环并归还未处理租约，不关闭外部 Pool', async () => {
    const act = await seedActivity();
    const ob = await insertOutbox(act.id);
    const store = createRemoteStore();
    const worker = makeWorker({ feishuClient: store.client, workerId: `wRt-${RUN}` });
    const runtime = makeRuntime({ worker, pollMs: 500, ownsDbPool: false, dbPool: mainPool });

    const releaseSpy = jest.spyOn(worker, 'releaseUnprocessed');
    runtime.start();
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline) {
      const row = await getOutboxRow(ob.id);
      if (row.status === 'done') break;
      await new Promise((r) => setTimeout(r, 50));
    }
    expect((await getOutboxRow(ob.id)).status).toBe('done');

    // 再投入一条，在 runtime 处理后 stop：stop 幂等、状态 stopped、不关闭外部 mainPool
    const res = await runtime.stop({ timeoutMs: 3000 });
    expect(res.stopped).toBe(true);
    expect(runtime.getState().status).toBe('stopped');
    expect(releaseSpy).toHaveBeenCalled();
    await mainPool.query('SELECT 1'); // 外部 Pool 仍可用未被关闭
  });

  test('run-outbox-worker.cjs --once 真实子进程：加载 DOTENV_CONFIG_PATH 独立 .env、批参数夹紧、处理 1 条后退出码 0', async () => {
    const act = await seedActivity();
    const ob = await insertOutbox(act.id);

    // 子进程专用 mock 飞书模块（写远端状态到临时 JSON 文件以便父进程验证无重复 create）
    const remoteStateFile = path.join(os.tmpdir(), `pkg2-mock-remote-${RUN}-${Date.now()}.json`);
    const mockClientFile = path.join(os.tmpdir(), `pkg2-mock-client-${RUN}-${Date.now()}.cjs`);
    const envFile = path.join(os.tmpdir(), `pkg2-worker-${RUN}-${Date.now()}.env`);
    tempFiles.push(remoteStateFile, mockClientFile, envFile);
    fs.writeFileSync(remoteStateFile, JSON.stringify({ seq: 1, records: [] }), 'utf8');
    fs.writeFileSync(
      mockClientFile,
      `'use strict';
const fs = require('fs');
const stateFile = ${JSON.stringify(remoteStateFile)};
function load() { return JSON.parse(fs.readFileSync(stateFile, 'utf8')); }
function save(s) { fs.writeFileSync(stateFile, JSON.stringify(s), 'utf8'); }
module.exports = {
  searchRecords: async ({ fieldName, value }) => {
    const s = load();
    return { items: s.records.filter(r => String(r.fields[fieldName]) === String(value)) };
  },
  createRecord: async ({ fields }) => {
    const s = load();
    const id = 'rec_child_' + s.seq++;
    s.records.push({ record_id: id, fields });
    save(s);
    return { recordId: id };
  },
  updateRecord: async ({ recordId, fields }) => {
    const s = load();
    const r = s.records.find(x => x.record_id === recordId);
    if (!r) { const e = new Error('remote not found'); e.httpStatus = 404; e.code = 1254043; throw e; }
    r.fields = Object.assign({}, r.fields, fields);
    save(s);
    return { ok: true };
  }
};
`,
      'utf8'
    );
    fs.writeFileSync(envFile, 'OUTBOX_BATCH_SIZE=7\nOUTBOX_POLL_MS=50\n', 'utf8');

    const serverDir = path.resolve(__dirname, '..', '..');
    const scriptPath = path.join(serverDir, 'scripts', 'run-outbox-worker.cjs');
    const childEnv = { ...process.env };
    delete childEnv.DB_PASSWORD; // trust 认证，严禁传非空占位密码
    Object.assign(childEnv, {
      DOTENV_CONFIG_PATH: envFile,
      FEISHU_SYNC_ENABLED: 'true',
      FEISHU_SYNC_ENV: 'test',
      DB_HOST: '127.0.0.1',
      DB_PORT: '5432',
      DB_USER: 'postgres',
      DB_NAME: EXPECTED_DB,
      FEISHU_SYNC_ALLOWED_TARGETS: JSON.stringify(ALLOWED_TARGETS),
      FEISHU_OUTBOX_TARGET_MAP: JSON.stringify(TARGET_MAP),
      FEISHU_CLIENT_MODULE: mockClientFile,
      OUTBOX_FIELD_RESOLVER_MODULE: ensureFixtureFieldResolverModule(),
    });

    const childOut = await new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [scriptPath, '--once', '--timeout-ms', '5000'], {
        cwd: serverDir,
        env: childEnv,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', (d) => {
        stdout += d.toString('utf8');
      });
      child.stderr.on('data', (d) => {
        stderr += d.toString('utf8');
      });
      const timer = setTimeout(() => {
        child.kill('SIGKILL');
        reject(new Error(`子进程 --once 超时未退出\nstdout=${stdout}\nstderr=${stderr}`));
      }, 25000);
      child.on('error', (err) => {
        clearTimeout(timer);
        reject(err);
      });
      child.on('close', (code) => {
        clearTimeout(timer);
        resolve({ code, stdout, stderr });
      });
    });

    expect(childOut.code).toBe(0);
    expect(childOut.stdout).toContain('ONCE_SUMMARY');
    const summaryLine = childOut.stdout
      .split('\n')
      .find((l) => l.includes('ONCE_SUMMARY'));
    const summaryJson = JSON.parse(summaryLine.slice(summaryLine.indexOf('{')));

    expect(summaryJson).toMatchObject({ done: 1 });
    // 验证 DOTENV_CONFIG_PATH 生效（OUTBOX_BATCH_SIZE=7）且 OUTBOX_POLL_MS=50 被夹紧 >=500
    expect(childOut.stdout).toMatch(/"batchSize":7/);
    expect(childOut.stdout).toMatch(/"pollMs":500/);
    expect((await getOutboxRow(ob.id)).status).toBe('done');

    const remoteState = JSON.parse(fs.readFileSync(remoteStateFile, 'utf8'));
    expect(remoteState.records).toHaveLength(1);
  }, 40000);

  test('独立脚本入口 fail-closed 参数校验与优雅 stop（不关闭外部注入 Pool、不触发 exit）', async () => {
    const { main } = require('../../scripts/run-outbox-worker.cjs');
    // 缺 FEISHU_SYNC_ENABLED=true -> 退出码 1 拒绝启动
    const exitCodes = [];
    const bad = await main({
      argv: ['--once'],
      env: { ...process.env, FEISHU_SYNC_ENABLED: 'false', DB_NAME: EXPECTED_DB },
      dbPool: mainPool,
      feishuClient: createRemoteStore().client,
      exitFn: (code) => exitCodes.push(code),
      registerSignals: false,
      log: () => {},
      errorLog: () => {},
    });
    expect(bad.exitCode).toBe(1);
    expect(exitCodes).toEqual([1]);

    // 正常 loop 启动后 stop({ exitProcess:false }) 不调用 exitFn，不关闭外部 Pool
    const act = await seedActivity();
    const ob = await insertOutbox(act.id);
    const store = createRemoteStore();
    const loopExitCodes = [];
    const handle = await main({
      argv: ['--timeout-ms', '5000'],
      env: {
        ...process.env,
        FEISHU_SYNC_ENABLED: 'true',
        FEISHU_SYNC_ENV: 'test',
        DB_NAME: EXPECTED_DB,
        FEISHU_SYNC_ALLOWED_TARGETS: JSON.stringify(ALLOWED_TARGETS),
        FEISHU_OUTBOX_TARGET_MAP: JSON.stringify(TARGET_MAP),
        OUTBOX_POLL_MS: '500',
        OUTBOX_FIELD_RESOLVER_MODULE: ensureFixtureFieldResolverModule(),
      },
      dbPool: mainPool,
      feishuClient: store.client,
      exitFn: (code) => loopExitCodes.push(code),
      registerSignals: false,
      log: () => {},
      errorLog: () => {},
    });
    expect(handle.exitCode).toBeNull();
    expect(handle.runtime.getState().status).toBe('running');
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline) {
      if ((await getOutboxRow(ob.id)).status === 'done') break;
      await new Promise((r) => setTimeout(r, 50));
    }
    expect((await getOutboxRow(ob.id)).status).toBe('done');
    await handle.stop({ timeoutMs: 3000 });
    expect(handle.runtime.getState().status).toBe('stopped');
    expect(loopExitCodes).toEqual([]);
    await mainPool.query('SELECT 1');
  });
});
