'use strict';
const { resolveTestDatabaseName } = require('../../scripts/integration-gate');
const resolvedTestDb = resolveTestDatabaseName(process.env, 'test_hse_t0b_int_fix01_01');
process.env.R03_TEST_PG_DBNAME = resolvedTestDb; process.env.DB_NAME = resolvedTestDb; process.env.DB_DATABASE = resolvedTestDb;
// T0B-INTEGRATION-FIX01 跨包端到端集成测试（专属隔离 PG + 纯本地 Mock fetch）。
// 链路：PKG-1 业务事务 → pg_sync_outbox → PKG-2 Worker 领取/默认 aggregateLoader 读业务主表
// → 正式 createOutboxFieldMappingAdapter → PKG-3 createHttpFeishuSyncClient（Mock fetchImpl）
// → external_record_map → PKG-3 findExternalPointer 回读 → Outbox done。
// 安全约束：
// - 默认连接 test_hse_t0b_int_fix01_01（127.0.0.1 trust 认证，不传 password），支持合法 test_* env 参数化。
// - 全程替换 global.fetch 为抛错桩，且所有客户端显式注入本地内存 fetchImpl；零真实飞书请求。
// - 测试专用 schema 的飞书列名仅用于验证映射链路，不代表 GBD-03 已确认的生产映射配置。
// 强制 ^test_[a-zA-Z0-9_]+$ 且拒绝 safety_dashboard（大小写不敏感），校验在 config/db 与 Pool/Client 之前完成。
// 环境变量不一致同样 fail-closed；原业务断言与用例数保持不变。

const crypto = require('crypto');
const { Pool } = require('pg');
const {
  createActivityWithOutbox,
  createActivityInTx,
} = require('../../services/activityService');
const { MOBILE_ROLE_DEFAULT_PERMISSIONS } = require('../../constants/r03Contracts');
const { createFeishuOutboxWorker } = require('../../workers/feishuOutboxWorker');
const { createHttpFeishuSyncClient, assertFeishuTargetAllowed } = require('../../services/feishuSyncClient');
const { createFieldMapperRegistry } = require('../../config/feishuSyncSchemas');
const { createOutboxFieldMappingAdapter } = require('../../services/outboxFieldMappingAdapter');
const { findExternalPointer } = require('../../services/externalRecordMapService');

const EXPECTED_DB = process.env.R03_TEST_PG_DBNAME;
const RUN = crypto.randomBytes(4).toString('hex');
const APP = 'app_fix01_mock_test';
const TBL = 'tbl_fix01_mock_test';
const TARGET_KEY = `${APP}:${TBL}`;
const ALLOWED = [TARGET_KEY];
const TARGET_MAP = { activity: { appToken: APP, tableId: TBL, searchField: '幂等键' } };

const pool = new Pool({
  host: '127.0.0.1',
  port: require('../../scripts/integration-gate').assertTestPort(process.env.DB_PORT, '测试端口'),
  user: 'postgres',
  database: EXPECTED_DB,
  max: 8,
  connectionTimeoutMillis: 10000,
});

const TEST_SPEC = {
  aggregateType: 'activity',
  fields: [
    { source: 'record_no', target: '测试业务单号', type: 'text', required: true },
    { source: 'town', target: '测试所属乡镇', type: 'text', required: true },
    { source: 'activity_kind', target: '测试活动类别', type: 'text', required: true },
    { source: 'event.aggregate_id', target: '测试事件聚合ID', type: 'text', required: true },
  ],
};

const createdActivityIds = [];
const createdAttachmentIds = [];
let actor = null;
let originalGlobalFetch = null;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function makeMockBitable() {
  const records = new Map();
  const calls = [];
  let seq = 0;

  const fetchImpl = async (url, init = {}) => {
    const u = String(url);
    const method = String(init.method || 'GET').toUpperCase();
    if (!u.startsWith('https://open.feishu.cn/')) {
      throw new Error(`禁止非本地模拟的非预期请求 URL: ${u}`);
    }
    const body = init.body ? JSON.parse(init.body) : null;
    const pathOnly = u.replace('https://open.feishu.cn', '').split('?')[0];
    calls.push({ method, path: pathOnly, url: u, body });

    let payload;
    if (u.includes('/tenant_access_token')) {
      payload = { code: 0, msg: 'ok', tenant_access_token: 'tok_MOCK_FIX01_ONLY_123456', expire: 7200 };
    } else if (method === 'POST' && u.includes('/records/search')) {
      const cond = body && body.filter && body.filter.conditions && body.filter.conditions[0];
      const fieldName = cond && cond.field_name;
      const expectVal = cond && Array.isArray(cond.value) ? String(cond.value[0]) : undefined;
      const matched = [];
      for (const rec of records.values()) {
        if (rec.fields[fieldName] !== undefined && String(rec.fields[fieldName]) === expectVal) {
          matched.push({ record_id: rec.record_id, fields: { ...rec.fields } });
        }
      }
      payload = { code: 0, msg: 'success', data: { items: matched, has_more: false, page_token: '', total: matched.length } };
    } else if (method === 'POST' && /\/records$/.test(u)) {
      seq += 1;
      const recordId = `recFIX01_${String(seq).padStart(5, '0')}`;
      records.set(recordId, { record_id: recordId, fields: { ...(body && body.fields ? body.fields : {}) } });
      payload = { code: 0, msg: 'success', data: { record: { record_id: recordId } } };
    } else if (method === 'PUT' && /\/records\//.test(u)) {
      const m = u.match(/\/records\/([^/?]+)/);
      const rid = m ? decodeURIComponent(m[1]) : '';
      if (!records.has(rid)) {
        payload = { code: 1254043, msg: 'record not found', data: null };
        return {
          ok: false,
          status: 404,
          headers: { get: () => null },
          json: async () => payload,
          text: async () => JSON.stringify(payload),
        };
      }
      Object.assign(records.get(rid).fields, body && body.fields ? body.fields : {});
      payload = { code: 0, msg: 'success', data: { record: { record_id: rid } } };
    } else {
      payload = { code: 0, msg: 'ok', data: {} };
    }

    return {
      ok: true,
      status: 200,
      headers: { get: () => null },
      json: async () => payload,
      text: async () => JSON.stringify(payload),
    };
  };

  return {
    records,
    calls,
    fetchImpl,
    countBy: (pred) => calls.filter(pred).length,
    tokenCalls: () => calls.filter((c) => c.path.includes('/tenant_access_token')).length,
    searchCalls: () => calls.filter((c) => c.method === 'POST' && c.path.endsWith('/records/search')).length,
    createCalls: () => calls.filter((c) => c.method === 'POST' && c.path.endsWith('/records')).length,
    updateCalls: () => calls.filter((c) => c.method === 'PUT' && c.path.includes('/records/')).length,
  };
}

function makeHttpClient(mf) {
  return createHttpFeishuSyncClient({
    appId: 'cli_fix01_mock_appid',
    appSecret: 'sec_fix01_mock_secret_000',
    envMode: 'test',
    allowedTargets: ALLOWED, // 第二层：PKG-3 客户端白名单
    maxRetries: 0,
    fetchImpl: mf.fetchImpl, // 全部走本地 Mock fetchImpl
    sleepFn: async () => {},
  });
}

function makeWorker({ feishuClient, registryOrAdapter, targetMap, adapterOptions, workerOptions = {} }) {
  const resolveOutboxFields =
    typeof registryOrAdapter === 'function'
      ? registryOrAdapter
      : createOutboxFieldMappingAdapter(registryOrAdapter, adapterOptions);
  return createFeishuOutboxWorker({
    dbPool: pool,
    feishuClient,
    allowedTargets: ALLOWED, // 第一层：PKG-2 Worker 白名单
    envMode: 'test',
    targetMap: targetMap || TARGET_MAP,
    resolveOutboxFields,
    // 不注入 aggregateLoader：强制使用 Worker 默认 SQL 真实读取业务主表行
    batchSize: 50,
    maxAttempts: 3,
    baseBackoffMs: 60,
    maxBackoffMs: 150,
    jitterMs: 0,
    configRetryDelayMs: 120,
    advisoryLock: 'try',
    ...workerOptions,
  });
}

async function createActivityViaPkg1(extraInput = {}) {
  const clientRequestId = `${RUN}-${crypto.randomUUID()}`;
  const res = await createActivityWithOutbox({
    dbPool: pool,
    actor,
    input: {
      activityKind: 'daily_training',
      stateCode: 'uploaded',
      month: '2026-12',
      town: '青山镇',
      clientRequestId,
      ...extraInput,
    },
  });
  createdActivityIds.push(Number(res.id));
  return res;
}

async function getOutboxRows(activityId) {
  const r = await pool.query(
    `SELECT * FROM public.pg_sync_outbox WHERE aggregate_type='activity' AND aggregate_id::text = $1::text ORDER BY id ASC`,
    [String(activityId)]
  );
  return r.rows;
}

async function getSingleOutbox(activityId) {
  const rows = await getOutboxRows(activityId);
  expect(rows.length).toBe(1);
  return rows[0];
}

async function countMapRows(activityId) {
  const r = await pool.query(
    `SELECT count(*)::int AS n FROM public.external_record_map WHERE biz_type='activity' AND pg_id::text = $1::text`,
    [String(activityId)]
  );
  return r.rows[0].n;
}

async function cleanupTrackedActivities() {
  if (createdActivityIds.length) {
    const ids = [...new Set(createdActivityIds.map(String))];
    const ob = await pool.query(
      `SELECT id::text AS id FROM public.pg_sync_outbox WHERE aggregate_type='activity' AND aggregate_id::text = ANY($1::text[])`,
      [ids]
    );
    const obIds = ob.rows.map((r) => r.id);
    if (obIds.length) {
      await pool.query(
        `DELETE FROM public.sys_operation_log WHERE action IN ('outbox_dead','outbox_target_missing') AND detail->>'outboxId' = ANY($1::text[])`,
        [obIds]
      );
      await pool.query(`DELETE FROM public.pg_sync_outbox WHERE id::text = ANY($1::text[])`, [obIds]);
    }
    await pool.query(`DELETE FROM public.external_record_map WHERE biz_type='activity' AND pg_id::text = ANY($1::text[])`, [ids]);
    await pool.query(`DELETE FROM public.training_activity_records WHERE id::text = ANY($1::text[])`, [ids]);
    createdActivityIds.length = 0;
  }
  if (createdAttachmentIds.length) {
    await pool.query(`DELETE FROM public.biz_attachments WHERE id::text = ANY($1::text[])`, [createdAttachmentIds.map(String)]);
    createdAttachmentIds.length = 0;
  }
}

beforeAll(async () => {
  expect(EXPECTED_DB).not.toBe('safety_dashboard');
  if (process.env.DB_NAME && process.env.DB_NAME !== EXPECTED_DB) {
    throw new Error(`DB_NAME(${process.env.DB_NAME}) 与专属隔离库 ${EXPECTED_DB} 不一致，拒绝运行`);
  }
  if (process.env.R03_TEST_PG_DBNAME && process.env.R03_TEST_PG_DBNAME !== EXPECTED_DB) {
    throw new Error(`R03_TEST_PG_DBNAME(${process.env.R03_TEST_PG_DBNAME}) 与专属隔离库不一致，拒绝运行`);
  }
  const idRes = await pool.query('SELECT current_database() AS db');
  expect(idRes.rows[0].db).toBe(EXPECTED_DB);
  expect(process.env.FEISHU_SYNC_ENABLED || 'false').not.toBe('true');

  // 硬保护：任何绕过注入 fetchImpl 的真实全局 fetch 调用都会直接抛错
  originalGlobalFetch = global.fetch;
  global.fetch = async () => {
    throw new Error('FORBIDDEN_REAL_GLOBAL_FETCH_IN_E2E');
  };

  const empRes = await pool.query(
    'INSERT INTO public.employee (employee_code, name, department) VALUES ($1, $2, $3) RETURNING id, name',
    [String(Math.floor(700000 + Math.random() * 299999)), `FIX01员工_${RUN}`, '青山镇片区']
  );
  const employeeId = Number(empRes.rows[0].id);
  const username = `fix01_${RUN}_${crypto.randomBytes(3).toString('hex')}`.slice(0, 40);
  const uRes = await pool.query(
    'INSERT INTO public.users (username, password_hash, real_name, role, department, employee_id, is_active) VALUES ($1,$2,$3,$4,$5,$6,true) RETURNING id, real_name',
    [username, 'fix01-not-used-hash', `FIX01用户_${RUN.slice(-4)}`, 'township_manager', '青山镇片区', employeeId]
  );
  actor = {
    userId: Number(uRes.rows[0].id),
    employeeId,
    employeeName: uRes.rows[0].real_name,
    role: 'township_manager',
    permissions: MOBILE_ROLE_DEFAULT_PERMISSIONS.township_manager,
    _employeeRowId: employeeId,
  };
});

afterEach(async () => {
  await cleanupTrackedActivities();
});

afterAll(async () => {
  try {
    await cleanupTrackedActivities();
    if (actor) {
      await pool.query('DELETE FROM public.users WHERE id = $1', [actor.userId]);
      await pool.query('DELETE FROM public.employee WHERE id = $1', [actor._employeeRowId]);
    }
    const leftover = await pool.query(
      `SELECT count(*)::int AS n FROM public.training_activity_records WHERE submitter_user_id = $1`,
      [actor ? actor.userId : -1]
    );
    expect(leftover.rows[0].n).toBe(0);
    // 确认专属库 outbox/map 未被残留 pending/retry_wait 测试行污染
    const pend = await pool.query(`SELECT count(*)::int AS n FROM public.pg_sync_outbox WHERE status IN ('pending','processing')`);
    expect(pend.rows[0].n).toBe(0);
  } finally {
    global.fetch = originalGlobalFetch;
    await pool.end();
  }
});

describe('FIX01 跨包完整 E2E（隔离 PG + 本地 Mock fetch）', () => {
  test('[E2E-01][E2E-02] PKG-1 业务主表与 Outbox 同一事务写入；回滚时两者同时 0 落库', async () => {
    // 1) 显式事务提交前外部不可见，COMMIT 后业务行与 Outbox 同时可见
    const client = await pool.connect();
    let committedActivityId = null;
    try {
      await client.query('BEGIN');
      const inTxRes = await createActivityInTx(client, {
        actor,
        input: {
          activityKind: 'daily_training',
          stateCode: 'uploaded',
          month: '2026-12',
          town: '青山镇',
          clientRequestId: `${RUN}-tx-commit-${crypto.randomUUID()}`,
        },
      });
      committedActivityId = Number(inTxRes.id);
      createdActivityIds.push(committedActivityId);
      // 未提交时：事务内两者均可见，事务外（pool）均不可见
      const inBiz = await client.query('SELECT count(*)::int n FROM training_activity_records WHERE id=$1', [committedActivityId]);
      const inOb = await client.query('SELECT count(*)::int n FROM pg_sync_outbox WHERE aggregate_type=$1 AND aggregate_id::text=$2::text', ['activity', String(committedActivityId)]);
      expect(inBiz.rows[0].n).toBe(1);
      expect(inOb.rows[0].n).toBe(1);
      const outBizBefore = await pool.query('SELECT count(*)::int n FROM training_activity_records WHERE id=$1', [committedActivityId]);
      const outObBefore = await pool.query('SELECT count(*)::int n FROM pg_sync_outbox WHERE aggregate_type=$1 AND aggregate_id::text=$2::text', ['activity', String(committedActivityId)]);
      expect(outBizBefore.rows[0].n).toBe(0);
      expect(outObBefore.rows[0].n).toBe(0);
      await client.query('COMMIT');
    } catch (e) {
      await client.query('ROLLBACK').catch(() => {});
      throw e;
    } finally {
      client.release();
    }
    expect(await getOutboxRows(committedActivityId)).toHaveLength(1);

    // 2) PKG-1 业务校验/附件绑定失败（他人附件）→ 业务行与 Outbox 同时回滚 0 新增
    const otherEmp = await pool.query('INSERT INTO public.employee (employee_code, name, department) VALUES ($1,$2,$3) RETURNING id', [String(Math.floor(100000 + Math.random() * 89999)), `FIX01其他_${RUN}`, '青山镇片区']);
    const otherEmpId = Number(otherEmp.rows[0].id);
    const otherUserRes = await pool.query('INSERT INTO public.users (username, password_hash, real_name, role, department, employee_id, is_active) VALUES ($1,$2,$3,$4,$5,$6,true) RETURNING id', [`fix01_oth_${RUN}`.slice(0, 40), 'hash', '他人', 'township_manager', '青山镇片区', otherEmpId]);
    const otherUserId = Number(otherUserRes.rows[0].id);
    try {
      const attRes = await pool.query(
        `INSERT INTO public.biz_attachments (biz_type, biz_id, slot, storage_provider, bucket, object_key, original_name, mime_type, size_bytes, sha256, status, uploader_user_id, uploader_employee_id)
         VALUES (NULL,NULL,'scene','mock','pkg1-test-bucket',$1,'a.jpg','image/jpeg',64,$2,'staging',$3,$4) RETURNING id`,
        [`test/fix01/${RUN}/${crypto.randomUUID()}.jpg`, crypto.createHash('sha256').update(RUN).digest('hex'), otherUserId, otherEmpId]
      );
      const foreignAttId = Number(attRes.rows[0].id);
      createdAttachmentIds.push(foreignAttId);
      const failReqId = `${RUN}-rollback-${crypto.randomUUID()}`;
      await expect(
        createActivityWithOutbox({
          dbPool: pool,
          actor,
          input: {
            activityKind: 'daily_training',
            stateCode: 'uploaded',
            month: '2026-12',
            town: '青山镇',
            clientRequestId: failReqId,
            attachments: { scene: [foreignAttId] },
          },
        })
      ).rejects.toBeDefined();
      const bizCnt = await pool.query('SELECT count(*)::int n FROM training_activity_records WHERE client_request_id=$1', [failReqId]);
      expect(bizCnt.rows[0].n).toBe(0);
    } finally {
      await pool.query('DELETE FROM public.biz_attachments WHERE uploader_user_id=$1', [otherUserId]);
      await pool.query('DELETE FROM public.users WHERE id=$1', [otherUserId]);
      await pool.query('DELETE FROM public.employee WHERE id=$1', [otherEmpId]);
    }
  });

  test('[E2E-03]~[E2E-09] Worker 领取→默认读真实业务主表→正式适配器→PKG-3 HTTP search/create→map 落库→PKG-3 指针回读→Outbox done', async () => {
    const created = await createActivityViaPkg1();
    const activityId = Number(created.id);
    const bizRowRes = await pool.query('SELECT * FROM public.training_activity_records WHERE id=$1', [activityId]);
    const bizRow = bizRowRes.rows[0];

    const mf = makeMockBitable();
    const feishuClient = makeHttpClient(mf);
    const registry = createFieldMapperRegistry({ schemas: { activity: TEST_SPEC } });
    const realAdapter = createOutboxFieldMappingAdapter(registry, { requiredFields: ['测试业务单号'] });
    const adapterSpy = jest.fn((...args) => realAdapter(...args));

    const worker = makeWorker({ feishuClient, registryOrAdapter: adapterSpy });
    const summary = await worker.runOnce();

    expect(summary.done).toBeGreaterThanOrEqual(1);
    expect(adapterSpy).toHaveBeenCalledTimes(1);
    // [E2E-03] 领取的是本事件且第二参数为 Outbox 行
    const [, outboxArg, ctxArg] = adapterSpy.mock.calls[0];
    expect(outboxArg.aggregate_type).toBe('activity');
    expect(String(outboxArg.aggregate_id)).toBe(String(activityId));
    // [E2E-04] 默认 aggregateLoader 从真实业务主表读取完整行
    expect(String(ctxArg.aggregateRow.id)).toBe(String(activityId));
    expect(ctxArg.aggregateRow.record_no).toBe(bizRow.record_no);

    // [E2E-05][E2E-06] 正式适配器 + PKG-3 Mock HTTP search + create
    expect(mf.searchCalls()).toBe(1);
    expect(mf.createCalls()).toBe(1);
    const createCall = mf.calls.find((c) => c.method === 'POST' && c.path.endsWith('/records'));
    expect(createCall.body.fields['测试业务单号']).toBe(bizRow.record_no);
    expect(createCall.body.fields['测试所属乡镇']).toBe(bizRow.town);
    expect(createCall.body.fields['测试活动类别']).toBe(bizRow.activity_kind);
    expect(createCall.body.fields['测试事件聚合ID']).toBe(String(activityId));
    expect(createCall.body.fields['测试业务单号']).not.toBe('');

    // [E2E-07] 写入 external_record_map
    expect(await countMapRows(activityId)).toBe(1);
    // [E2E-08] PKG-3 查询指针并正确回读
    const ptr = await findExternalPointer(pool, {
      bizType: 'activity',
      pgId: String(activityId),
      appToken: APP,
      tableId: TBL,
    });
    expect(ptr).not.toBeNull();
    expect(ptr.sync_status).toBe('synced');
    expect(String(ptr.feishu_record_id)).toMatch(/^recFIX01_/);

    // [E2E-09] Outbox 进入 done
    const ob = await getSingleOutbox(activityId);
    expect(ob.status).toBe('done');
    expect(ob.last_error).toBeNull();
    expect(mf.records.size).toBe(1);
  });

  test('[E2E-10][E2E-11] MAPPING_NOT_CONFIGURED 配置退避 retry_wait、attempts 不增长、超 maxAttempts 不进 dead、配置补齐后自动恢复成功（含 retryable:false 裸传场景）', async () => {
    const actA = await createActivityViaPkg1();
    const actB = await createActivityViaPkg1();
    const mf = makeMockBitable();
    const feishuClient = makeHttpClient(mf);

    // 事件 A 走正式适配器（缺 schema 时返回 retryable:true）；事件 B 直接用 PKG-3 裸 registry（返回 retryable:false）
    let currentRegistry = createFieldMapperRegistry({ schemas: {} });
    const officialAdapter = createOutboxFieldMappingAdapter(() => currentRegistry);

    const workerA = makeWorker({
      feishuClient,
      registryOrAdapter: officialAdapter,
      workerOptions: { maxAttempts: 2, configRetryDelayMs: 120 },
    });
    // 用自定义 targetResolver 把 actB 也路由到同一目标（默认 targetMap 对两者一致，因此分批用独立 targetMap key 控制太繁，
    // 直接让 workerA 使用适配器即可；再用第二个 workerBare 测裸 registry.retryable=false 时使用相同 targetMap，但先只让 actB 处于 pending）
    // 测试 A 期间把 B 的 next_retry_at 推迟到 1 小时后，避免两个 worker 交叉领取对方事件
    const outboxB = await getSingleOutbox(actB.id);
    await pool.query(`UPDATE public.pg_sync_outbox SET next_retry_at = now() + interval '1 hour' WHERE id=$1`, [outboxB.id]);

    // --- 子场景 A：正式适配器 MAPPING_NOT_CONFIGURED 配置退避 ---
    await workerA.runOnce();
    let rowA = await getSingleOutbox(actA.id);
    expect(rowA.status).toBe('retry_wait');
    expect(rowA.attempts).toBe(0); // 不消耗普通业务重试次数
    expect(rowA.last_error).toContain('MAPPING_NOT_CONFIGURED');
    expect(await countMapRows(actA.id)).toBe(0);
    expect(mf.searchCalls()).toBe(0);
    expect(mf.createCalls()).toBe(0);

    // 连续多轮退避（远超 maxAttempts=2），不得因配置未就绪进入 dead，attempts 恒为 0
    for (let i = 0; i < 5; i += 1) {
      await sleep(150);
      await workerA.runOnce();
      rowA = await getSingleOutbox(actA.id);
      expect(rowA.status).toBe('retry_wait');
      expect(rowA.attempts).toBe(0);
    }

    // 补齐映射配置：不手工改 outbox 状态，仅等 next_retry_at 到期自动领取恢复
    currentRegistry = createFieldMapperRegistry({ schemas: { activity: TEST_SPEC } });
    await sleep(150);
    await workerA.runOnce();
    rowA = await getSingleOutbox(actA.id);
    expect(rowA.status).toBe('done');
    expect(rowA.attempts).toBe(1);
    expect(mf.createCalls()).toBe(1);
    const ptrA = await findExternalPointer(pool, { bizType: 'activity', pgId: String(actA.id), appToken: APP, tableId: TBL });
    expect(ptrA && ptrA.sync_status).toBe('synced');

    // --- 子场景 B：PKG-3 裸返回 MAPPING_NOT_CONFIGURED(retryable:false) 同样不得进 dead ---
    await pool.query(`UPDATE public.pg_sync_outbox SET next_retry_at=now() WHERE id=$1`, [outboxB.id]);
    let useBareRegistry = true;
    const workerB = makeWorker({
      feishuClient,
      registryOrAdapter: (target, outboxRow, ctx) => {
        if (useBareRegistry) {
          // 未经适配器加工：直接透传 PKG-3 registry 的原始返回（code=MAPPING_NOT_CONFIGURED, retryable=false）
          return createFieldMapperRegistry({ schemas: {} }).resolveOutboxFields(
            { ...target, aggregateType: outboxRow.aggregate_type },
            ctx.aggregateRow,
            { ...ctx, event: outboxRow }
          );
        }
        return officialAdapter(target, outboxRow, ctx);
      },
      workerOptions: { maxAttempts: 2, configRetryDelayMs: 120 },
    });
    await workerB.runOnce();
    const rowB1 = await getSingleOutbox(actB.id);
    expect(rowB1.status).toBe('retry_wait'); // 不是 dead
    expect(rowB1.attempts).toBe(0);
    useBareRegistry = false;
    await sleep(150);
    await workerB.runOnce();
    const rowB2 = await getSingleOutbox(actB.id);
    expect(rowB2.status).toBe('done');
    expect(await countMapRows(actB.id)).toBe(1);
  });

  test('[E2E-12] 必填字段缺失或映射结果为空时 fail-closed，绝不发出任何错误 HTTP 请求（连 token 请求均为 0）', async () => {
    const act1 = await createActivityViaPkg1();
    const mf1 = makeMockBitable();
    const client1 = makeHttpClient(mf1);
    const missingColRegistry = createFieldMapperRegistry({
      schemas: {
        activity: {
          aggregateType: 'activity',
          fields: [
            { source: 'record_no', target: '测试业务单号', type: 'text', required: true },
            { source: 'column_does_not_exist_xyz', target: '测试缺失必填源列', type: 'text', required: true },
          ],
        },
      },
    });
    const worker1 = makeWorker({ feishuClient: client1, registryOrAdapter: createOutboxFieldMappingAdapter(missingColRegistry) });
    await worker1.runOnce();
    const ob1 = await getSingleOutbox(act1.id);
    expect(ob1.status).toBe('dead');
    expect(ob1.last_error).toContain('FIELD_VALUE_INVALID');
    expect(ob1.last_error).not.toContain('MAPPING_NOT_CONFIGURED');
    expect(mf1.calls.length).toBe(0); // 0 次 token / search / create
    expect(await countMapRows(act1.id)).toBe(0);

    // 映射器返回 ok:true 但 fields 全空：适配器 fail-closed 拦截，同样 0 HTTP
    const act2 = await createActivityViaPkg1();
    const mf2 = makeMockBitable();
    const client2 = makeHttpClient(mf2);
    const emptyRegistry = { resolveOutboxFields: async () => ({ ok: true, fields: { 测试业务单号: '' } }) };
    const worker2 = makeWorker({ feishuClient: client2, registryOrAdapter: createOutboxFieldMappingAdapter(emptyRegistry) });
    await worker2.runOnce();
    const ob2 = await getSingleOutbox(act2.id);
    expect(ob2.status).toBe('dead');
    expect(ob2.last_error).toContain('MAPPING_EMPTY_FIELDS');
    expect(mf2.calls.length).toBe(0);
    expect(await countMapRows(act2.id)).toBe(0);

    // 再次 runOnce：dead 不被重新领取
    await sleep(100);
    await worker2.runOnce();
    expect((await getSingleOutbox(act2.id)).attempts).toBe(1);
  });

  test('[E2E-13] 远端 create 成功但本地提交前崩溃，同一事件重试经 Search-Before-Create 恢复，绝不重复创建飞书记录', async () => {
    const act = await createActivityViaPkg1();
    const mf = makeMockBitable();
    const feishuClient = makeHttpClient(mf);
    const registry = createFieldMapperRegistry({ schemas: { activity: TEST_SPEC } });

    let crashOnce = true;
    let firstRecordId = null;
    const worker = makeWorker({
      feishuClient,
      registryOrAdapter: createOutboxFieldMappingAdapter(registry),
      workerOptions: {
        maxAttempts: 5,
        baseBackoffMs: 60,
        maxBackoffMs: 100,
        jitterMs: 0,
        hooks: {
          afterRemoteCreateBeforeCommit: async ({ recordId }) => {
            if (crashOnce) {
              crashOnce = false;
              firstRecordId = recordId;
              const err = new Error('simulated connection drop after remote create commit');
              err.code = 'ECONNRESET';
              throw err;
            }
          },
        },
      },
    });

    await worker.runOnce();
    const ob1 = await getSingleOutbox(act.id);
    expect(ob1.status).toBe('retry_wait');
    expect(mf.records.size).toBe(1); // 远端已有 1 条
    expect(mf.createCalls()).toBe(1);
    expect(await countMapRows(act.id)).toBe(0); // 本地指针尚未提交

    await sleep(120);
    await worker.runOnce();
    const ob2 = await getSingleOutbox(act.id);
    expect(ob2.status).toBe('done');
    expect(mf.createCalls()).toBe(1); // 关键断言：未重复 create
    expect(mf.updateCalls()).toBeGreaterThanOrEqual(1); // 命中已有记录走 update
    expect(mf.records.size).toBe(1);

    const ptr = await findExternalPointer(pool, { bizType: 'activity', pgId: String(act.id), appToken: APP, tableId: TBL });
    expect(String(ptr.feishu_record_id)).toBe(firstRecordId);
    expect(ptr.sync_status).toBe('synced');
  });

  test('[WP-C-PG] SQLSTATE 22001 / 22P02 / 23505 首次即进 dead 且不再被领取；死锁 40P01 与网络超时仍走 retry_wait 并可恢复', async () => {
    const acts = await Promise.all([createActivityViaPkg1(), createActivityViaPkg1(), createActivityViaPkg1(), createActivityViaPkg1()]);
    const [id22001, id22P02, id23505, id40P01] = acts.map((a) => Number(a.id));

    const mf = makeMockBitable();
    const baseClient = makeHttpClient(mf);
    // 用业务主表行 town 无法区分（同 town），改在包装层用聚合查找：通过 searchRecords 前按事件顺序注入
    // 更稳妥方式：在 feishuClient.searchRecords 包装里查询 searchValue 对应的 biz_uuid → activityId
    const planByBizUuid = new Map();
    for (const [id, code] of [[id22001, '22001'], [id22P02, '22P02'], [id23505, '23505'], [id40P01, '40P01']]) {
      const r = await pool.query('SELECT biz_uuid FROM public.training_activity_records WHERE id=$1', [id]);
      planByBizUuid.set(String(r.rows[0].biz_uuid), code);
    }
    const injectedAttempts = new Map();
    const wrappedClient = {
      ...baseClient,
      searchRecords: async (args) => {
        const key = String(args.value || '').replace(/^PG:/, '');
        const code = planByBizUuid.get(key);
        if (code) {
          const n = injectedAttempts.get(code) || 0;
          injectedAttempts.set(code, n + 1);
          if (n === 0 || code !== '40P01') {
            const pgErr = new Error(`simulated pg error ${code}`);
            pgErr.code = code;
            throw pgErr;
          }
        }
        return baseClient.searchRecords(args);
      },
    };

    const registry = createFieldMapperRegistry({ schemas: { activity: TEST_SPEC } });
    const worker = makeWorker({
      feishuClient: wrappedClient,
      registryOrAdapter: createOutboxFieldMappingAdapter(registry),
      workerOptions: { maxAttempts: 5, baseBackoffMs: 50, maxBackoffMs: 80, jitterMs: 0 },
    });

    await worker.runOnce();
    for (const [id, code] of [[id22001, '22001'], [id22P02, '22P02'], [id23505, '23505']]) {
      const ob = await getSingleOutbox(id);
      expect(ob.status).toBe('dead');
      expect(ob.attempts).toBe(1);
      expect(ob.last_error).toContain(`[${code}]`);
    }
    expect((await getSingleOutbox(id40P01)).status).toBe('retry_wait');

    await sleep(120);
    await worker.runOnce();
    await worker.runOnce();
    for (const [id, code] of [[id22001, '22001'], [id22P02, '22P02'], [id23505, '23505']]) {
      const ob = await getSingleOutbox(id);
      expect(ob.status).toBe('dead');
      expect(ob.attempts).toBe(1); // dead 后不再被领取重试
      expect(injectedAttempts.get(code)).toBe(1);
    }
    expect((await getSingleOutbox(id40P01)).status).toBe('done');
    expect(injectedAttempts.get('40P01')).toBe(2);
  });

  test('[白名单/envMode 保留] 非白名单目标 TARGET_NOT_ALLOWED 0 HTTP 拒绝且不可重试；生产表黑名单在 test 模式拒绝', async () => {
    const act = await createActivityViaPkg1();
    const mf = makeMockBitable();
    const feishuClient = makeHttpClient(mf);
    const registry = createFieldMapperRegistry({ schemas: { activity: TEST_SPEC } });

    const otherTableMap = { activity: { appToken: APP, tableId: 'tbl_not_in_whitelist', searchField: '幂等键' } };
    const worker = makeWorker({
      feishuClient,
      registryOrAdapter: createOutboxFieldMappingAdapter(registry),
      targetMap: otherTableMap,
    });
    await worker.runOnce();
    const ob = await getSingleOutbox(act.id);
    expect(ob.status).toBe('dead');
    expect(ob.last_error).toContain('TARGET_NOT_ALLOWED');
    expect(mf.calls.length).toBe(0);

    // 白名单之外绝不能用本测试专用 Base 冒充生产；直接验证 PROD 目标黑名单函数本身保持 fail-closed
    expect(() =>
      assertFeishuTargetAllowed({
        appToken: 'WX9TbTqJKa7sywsgrU4cVoKdnXb',
        tableId: 'tbl5QiCv5Qbal044',
        envMode: 'test',
        allowedTargets: ['WX9TbTqJKa7sywsgrU4cVoKdnXb:tbl5QiCv5Qbal044'],
      })
    ).toThrow(/生产飞书表/);
  });
});
