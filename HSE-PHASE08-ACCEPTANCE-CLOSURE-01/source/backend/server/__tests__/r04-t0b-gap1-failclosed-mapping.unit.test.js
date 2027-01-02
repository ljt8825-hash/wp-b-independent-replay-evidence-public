'use strict';

/**
 * HSE-R04 GAP-1 关闭验证（纯内存 DB + Mock 飞书客户端，零真实 PG、零真实网络请求）：
 * - 默认路径绝不回退 buildDefaultFieldsFromRow 裸字段拼装；
 * - 显式 DI、环境变量模块（OUTBOX_FIELD_RESOLVER_MODULE）、默认启动三条路径分别验证；
 * - 配置未就绪/加载异常 → MAPPING_NOT_CONFIGURED → retry_wait（配置退避、attempts 不增长、不进 dead、
 *   不产生虚假 done、零飞书 HTTP、首次审计仅 1 条）；配置补齐后同一 Worker 无需重启恢复 done；
 * - required 缺失、optionMap 不匹配、select 未配 optionMap 的分类契约；
 * - 生产表黑名单 / test-prod 互斥 / allowedTargets 白名单仍在映射守卫之前 fail-closed。
 */

const fs = require('fs');
const os = require('os');
const path = require('path');

jest.mock('../config/db', () => ({
  pool: { query: jest.fn(), connect: jest.fn() },
  isConnected: () => false,
  testConnection: jest.fn(),
}));

const workerModuleSource = fs.readFileSync(
  path.join(__dirname, '..', 'workers', 'feishuOutboxWorker.js'),
  'utf8'
);

const {
  createFeishuOutboxWorker,
  defaultTargetResolver,
} = require('../workers/feishuOutboxWorker');
const { createConfiguredOutboxWorker } = require('../workers/outboxWorkerRuntime');
const {
  createOutboxMappingAssembly,
  createModuleResolverFromLoader,
  buildOutboxMappingResolver,
} = require('../services/outboxMappingAssembly');
const { createFieldMapperRegistry } = require('../config/feishuSyncSchemas');
const {
  PROD_FEISHU_TARGETS,
  TEST_FEISHU_TABLE_IDS,
  MAIN_PROD_BASE_FOR_TEST,
} = (() => {
  const mod = require('../services/feishuSyncClient');
  return { ...mod, MAIN_PROD_BASE_FOR_TEST: 'WX9TbTqJKa7sywsgrU4cVoKdnXb' };
})();

const clone = (v) => JSON.parse(JSON.stringify(v));

function createMemoryPool() {
  const state = {
    outbox: [],
    maps: [],
    logs: [],
    activities: [],
    nextOutboxId: 1,
    nextMapId: 1,
  };

  async function runQuery(sqlRaw, params = [], ctx) {
    const sql = String(sqlRaw).replace(/\s+/g, ' ').trim();
    const s = state;

    if (sql === 'BEGIN') {
      ctx.inTx = true;
      ctx.snapshot = clone({ outbox: s.outbox, maps: s.maps, logs: s.logs });
      return { rows: [], rowCount: 0 };
    }
    if (sql === 'COMMIT') {
      ctx.inTx = false;
      ctx.snapshot = null;
      return { rows: [], rowCount: 0 };
    }
    if (sql === 'ROLLBACK') {
      if (ctx && ctx.snapshot) {
        s.outbox = ctx.snapshot.outbox;
        s.maps = ctx.snapshot.maps;
        s.logs = ctx.snapshot.logs;
      }
      if (ctx) {
        ctx.inTx = false;
        ctx.snapshot = null;
      }
      return { rows: [], rowCount: 0 };
    }
    if (sql.includes('pg_try_advisory_lock')) return { rows: [{ ok: true }], rowCount: 1 };
    if (sql.includes('pg_advisory_lock') || sql.includes('pg_advisory_unlock')) {
      return { rows: [{ ok: true }], rowCount: 1 };
    }
    if (sql.includes('FOR UPDATE SKIP LOCKED')) {
      const [leaseMs, limit] = params;
      const now = Date.now();
      const candidates = s.outbox
        .filter((r) => {
          const due =
            r.status === 'pending' ||
            (r.status === 'retry_wait' && (!r.next_retry_at || Date.parse(r.next_retry_at) <= now)) ||
            (r.status === 'processing' &&
              (!r.locked_at || Date.parse(r.locked_at) + Number(leaseMs) <= now));
          return due;
        })
        .sort((a, b) => Number(a.id) - Number(b.id))
        .slice(0, Number(limit));
      if (ctx) ctx.pendingClaimIds = candidates.map((r) => Number(r.id));
      return {
        rows: candidates.map((r) => ({ id: r.id, prev_status: r.status })),
        rowCount: candidates.length,
      };
    }
    if (sql.startsWith('UPDATE public.pg_sync_outbox') && sql.includes('unnest')) {
      const [lockedBy, ids] = params;
      const idSet = new Set(ids.map(Number));
      for (const r of s.outbox) {
        if (idSet.has(Number(r.id))) {
          if (r.status === 'processing') r.reclaim_count += 1;
          r.status = 'processing';
          r.locked_at = new Date().toISOString();
          r.locked_by = lockedBy;
          r.attempts += 1;
        }
      }
      return { rowCount: idSet.size, rows: [] };
    }
    if (sql.startsWith('SELECT username FROM public.users WHERE id = $1')) {
      return { rows: [{ username: 'ops_admin' }], rowCount: 1 };
    }
    if (sql.startsWith('SELECT id, status FROM public.pg_sync_outbox') && sql.includes('WHERE id = ANY')) {
      const ids = new Set(params[0].map(Number));
      const rows = s.outbox.filter((r) => ids.has(Number(r.id))).map((r) => ({ id: r.id, status: r.status }));
      return { rows, rowCount: rows.length };
    }
    if (sql.startsWith('SELECT * FROM public.pg_sync_outbox WHERE id = ANY')) {
      const ids = new Set(params[0].map(Number));
      const rows = s.outbox.filter((r) => ids.has(Number(r.id))).map(clone);
      return { rows, rowCount: rows.length };
    }
    if (sql.startsWith('UPDATE public.pg_sync_outbox') && sql.includes("SET status = 'done'")) {
      const [id, lockedBy] = params;
      const r = s.outbox.find((x) => Number(x.id) === Number(id));
      if (r && r.status === 'processing' && r.locked_by === lockedBy) {
        r.status = 'done';
        r.processed_at = new Date().toISOString();
        r.next_retry_at = null;
        r.locked_at = null;
        r.locked_by = null;
        return { rowCount: 1, rows: [] };
      }
      return { rowCount: 0, rows: [] };
    }
    if (sql.startsWith('UPDATE public.pg_sync_outbox') && sql.includes("SET status = 'dead'")) {
      const [id, lastError, lockedBy] = params;
      const r = s.outbox.find((x) => Number(x.id) === Number(id));
      if (r && r.status === 'processing' && r.locked_by === lockedBy) {
        r.status = 'dead';
        r.last_error = lastError;
        r.processed_at = new Date().toISOString();
        r.locked_at = null;
        r.locked_by = null;
        return { rowCount: 1, rows: [] };
      }
      return { rowCount: 0, rows: [] };
    }
    if (sql.startsWith('UPDATE public.pg_sync_outbox') && sql.includes("SET status = 'retry_wait'")) {
      const [id, delayMs, lastError, lockedBy] = params;
      const r = s.outbox.find((x) => Number(x.id) === Number(id));
      if (r && r.status === 'processing' && r.locked_by === lockedBy) {
        r.status = 'retry_wait';
        r.next_retry_at = new Date(Date.now() + Number(delayMs)).toISOString();
        if (lastError !== null) r.last_error = lastError;
        r.locked_at = null;
        r.locked_by = null;
        if (sql.includes('GREATEST(attempts - 1, 0)')) r.attempts = Math.max(r.attempts - 1, 0);
        return { rowCount: 1, rows: [] };
      }
      return { rowCount: 0, rows: [] };
    }
    if (sql.startsWith('UPDATE public.pg_sync_outbox') && sql.includes('SET locked_at = now()')) {
      if (sql.includes('id = $1 AND status')) {
        const [id, lockedBy] = params;
        const r = s.outbox.find((x) => Number(x.id) === Number(id));
        if (r && r.status === 'processing' && r.locked_by === lockedBy) {
          r.locked_at = new Date().toISOString();
          return { rowCount: 1, rows: [] };
        }
        return { rowCount: 0, rows: [] };
      }
      const [lockedBy, ids] = params;
      const idSet = new Set(ids.map(Number));
      for (const r of s.outbox) {
        if (r.status === 'processing' && r.locked_by === lockedBy && idSet.has(Number(r.id))) {
          r.locked_at = new Date().toISOString();
        }
      }
      return { rows: [], rowCount: 0 };
    }
    if (sql.startsWith('SELECT * FROM public.training_activity_records WHERE id = $1')) {
      const row = s.activities.find((x) => Number(x.id) === Number(params[0]));
      return { rows: row ? [clone(row)] : [], rowCount: row ? 1 : 0 };
    }
    if (sql.startsWith('SELECT * FROM public.external_record_map WHERE biz_type = $1')) {
      const [bizType, pgTable, pgId, appToken, tableId] = params;
      const row = s.maps.find(
        (m) =>
          m.biz_type === bizType &&
          m.pg_table === pgTable &&
          Number(m.pg_id) === Number(pgId) &&
          m.feishu_app_token === appToken &&
          m.feishu_table_id === tableId
      );
      return { rows: row ? [clone(row)] : [], rowCount: row ? 1 : 0 };
    }
    if (sql.startsWith('INSERT INTO public.external_record_map')) {
      const [bizType, pgTable, pgId, appToken, tableId, recordId, rev, hash, syncStatus, lastError] = params;
      let m = s.maps.find(
        (x) =>
          x.biz_type === bizType &&
          x.pg_table === pgTable &&
          Number(x.pg_id) === Number(pgId) &&
          x.feishu_app_token === appToken &&
          x.feishu_table_id === tableId
      );
      if (!m) {
        m = { id: s.nextMapId++ };
        s.maps.push(m);
      }
      Object.assign(m, {
        biz_type: bizType,
        pg_table: pgTable,
        pg_id: Number(pgId),
        feishu_app_token: appToken,
        feishu_table_id: tableId,
        feishu_record_id: recordId,
        last_synced_sync_revision: Number(rev),
        sync_hash: hash,
        sync_status: syncStatus,
        last_error: lastError,
        updated_at: new Date().toISOString(),
      });
      return { rows: [], rowCount: 1 };
    }
    if (sql.startsWith('UPDATE public.external_record_map') && sql.includes('WHERE id = $1')) {
      const [id, syncStatus, lastError] = params;
      const m = s.maps.find((x) => Number(x.id) === Number(id));
      if (m) {
        m.sync_status = syncStatus;
        m.last_error = lastError;
      }
      return { rowCount: m ? 1 : 0, rows: [] };
    }
    if (sql.startsWith('UPDATE public.external_record_map') && sql.includes('WHERE biz_type = $1')) {
      const [bizType, pgTable, pgId, appToken, tableId, syncStatus, lastError] = params;
      const m = s.maps.find(
        (x) =>
          x.biz_type === bizType &&
          x.pg_table === pgTable &&
          Number(x.pg_id) === Number(pgId) &&
          x.feishu_app_token === appToken &&
          x.feishu_table_id === tableId
      );
      if (m) {
        m.sync_status = syncStatus;
        m.last_error = lastError;
      }
      return { rowCount: m ? 1 : 0, rows: [] };
    }
    if (sql.startsWith('INSERT INTO public.sys_operation_log')) {
      s.logs.push({
        user_id: params[0],
        username: params[1],
        action: params[2],
        module: params[3],
        description: params[4],
        detail: JSON.parse(params[5]),
      });
      return { rows: [], rowCount: 1 };
    }
    throw new Error(`memoryPool 未识别 SQL: ${sql}`);
  }

  function makeClient(workerId = 'worker') {
    const ctx = { inTx: false, snapshot: null, workerId };
    return { query: (sql, params) => runQuery(sql, params, ctx), release: jest.fn() };
  }

  const pool = {
    connect: jest.fn(async () => makeClient(pool._currentWorkerId || 'gap1-worker')),
    query: (sql, params) => runQuery(sql, params, null),
  };

  return {
    pool,
    state,
    bindWorker(workerId) {
      pool._currentWorkerId = workerId;
      pool.connect = jest.fn(async () => makeClient(workerId));
    },
    seedActivity(id, patch = {}) {
      state.activities.push({
        id,
        biz_uuid: `biz-uuid-${id}`,
        record_no: `TR20261224-${id}`,
        activity_kind: 'safety',
        activity_name: '安全培训',
        town: '测试镇',
        month: '2026-12',
        review_status: 'pending',
        submitter_name: '张三',
        train_date: '2026-12-20',
        sync_revision: 1,
        record_status: 'active',
        ...patch,
      });
    },
    seedOutbox({ aggregateId, status = 'pending' } = {}) {
      const id = state.nextOutboxId++;
      state.outbox.push({
        id,
        aggregate_type: 'activity',
        aggregate_id: aggregateId || id,
        sync_revision: 1,
        event_type: 'upsert',
        payload: { fields: { 所属乡镇: 'EVIL' }, searchValue: 'EVIL_KEY' },
        status,
        attempts: 0,
        reclaim_count: 0,
        next_retry_at: new Date(Date.now() - 1000).toISOString(),
        locked_at: null,
        locked_by: null,
        processed_at: null,
        last_error: null,
        created_at: new Date().toISOString(),
      });
      return id;
    },
    makeDue() {
      for (const r of state.outbox) {
        if (r.status === 'retry_wait') r.next_retry_at = new Date(Date.now() - 1000).toISOString();
      }
    },
  };
}

function createMockFeishu() {
  return {
    searchRecords: jest.fn(async () => ({ items: [] })),
    createRecord: jest.fn(async () => ({ recordId: 'rec_gap1_ok_1' })),
    updateRecord: jest.fn(async () => ({ ok: true })),
  };
}

const APP_TOKEN = 'appGap1Test';
const TABLE_ID = 'tblGap1Test';
const TARGET_KEY = `${APP_TOKEN}:${TABLE_ID}`;
const TARGET_MAP = { activity: { appToken: APP_TOKEN, tableId: TABLE_ID, searchField: '幂等键' } };

function makeBaseEnv(extra = {}) {
  return {
    FEISHU_SYNC_ENABLED: 'true',
    FEISHU_SYNC_ENV: 'test',
    FEISHU_SYNC_ALLOWED_TARGETS: JSON.stringify([TARGET_KEY]),
    FEISHU_OUTBOX_TARGET_MAP: JSON.stringify(TARGET_MAP),
    DB_NAME: 'test_gap1_unit',
    OUTBOX_MAX_ATTEMPTS: '1',
    OUTBOX_CONFIG_RETRY_DELAY_MS: '1000',
    ...extra,
  };
}

async function buildWorker(envExtra = {}, overrides = {}, mem = createMemoryPool(), feishu = createMockFeishu()) {
  const built = await createConfiguredOutboxWorker({
    env: makeBaseEnv(envExtra),
    dbPool: mem.pool,
    feishuClient: feishu,
    overrides: {
      workerId: 'gap1-w',
      maxAttempts: 1,
      jitterMs: 0,
      baseBackoffMs: 1000,
      heartbeatIntervalMs: 0,
      ...overrides,
    },
  });
  mem.bindWorker(built.worker.workerId || 'gap1-w');
  return { ...built, mem, feishu };
}

async function runCycles(worker, mem, count) {
  const summaries = [];
  for (let i = 0; i < count; i += 1) {
    mem.makeDue();
    summaries.push(await worker.runOnce());
  }
  return summaries;
}

const VALID_SCHEMA_CONFIG = {
  schemas: {
    activity: {
      aggregateType: 'activity',
      fields: [
        { target: '测试幂等列', source: 'biz_uuid', type: 'text' },
        { target: '测试乡镇列', source: 'town', type: 'text' },
      ],
    },
  },
};

const tmpDirs = [];
const trackedModules = [];

function makeTmpDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gap1-a-unit-'));
  tmpDirs.push(dir);
  return dir;
}

afterAll(() => {
  for (const file of trackedModules) {
    try {
      delete require.cache[require.resolve(file)];
    } catch (_) {
      // 忽略
    }
  }
  for (const dir of tmpDirs) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch (_) {
      // 忽略
    }
  }
});

describe('GAP-1 静态与默认目标解析契约：裸映射回退彻底删除', () => {
  test('feishuOutboxWorker 源码不再存在 buildDefaultFieldsFromRow，defaultTargetResolver 不返回裸 fields', async () => {
    expect(workerModuleSource).not.toMatch(/function\s+buildDefaultFieldsFromRow/);
    expect(workerModuleSource).not.toMatch(/buildDefaultFieldsFromRow\s*\(/);
    expect(workerModuleSource).not.toMatch(/reviewStatusLabel/);
    expect(workerModuleSource).not.toMatch(/formatDateField/);
    expect(require('../workers/feishuOutboxWorker').buildDefaultFieldsFromRow).toBeUndefined();

    const resolved = await defaultTargetResolver({
      event: { aggregate_type: 'activity', aggregate_id: 1, event_type: 'upsert', payload: {} },
      aggregateRow: { biz_uuid: 'u1', record_no: 'R1', town: '测试镇' },
      targetMap: { activity: { appToken: APP_TOKEN, tableId: TABLE_ID, fieldMapping: { 自定义: 'town' } } },
    });
    expect(resolved.tableId).toBe(TABLE_ID);
    expect(resolved.searchValue).toBe('PG:u1');
    expect(resolved).not.toHaveProperty('fields');
  });

  test('直接 createFeishuOutboxWorker 不传 resolveOutboxFields（含 targetResolver 自带 fields）也 fail-closed、零 HTTP、attempts 不增长', async () => {
    const mem = createMemoryPool();
    const feishu = createMockFeishu();
    mem.seedActivity(101);
    mem.seedOutbox({ aggregateId: 101 });
    const worker = createFeishuOutboxWorker({
      dbPool: mem.pool,
      feishuClient: feishu,
      workerId: 'gap1-direct',
      envMode: 'test',
      allowedTargets: [TARGET_KEY],
      targetMap: TARGET_MAP,
      targetResolver: async () => ({
        appToken: APP_TOKEN,
        tableId: TABLE_ID,
        searchField: '幂等键',
        searchValue: 'PG:biz-uuid-101',
        fields: { 幂等键: 'PG:biz-uuid-101', 所属乡镇: '不应裸写' },
      }),
      maxAttempts: 1,
      jitterMs: 0,
      heartbeatIntervalMs: 0,
    });

    const summaries = await runCycles(worker, mem, 3);
    expect(summaries.every((s) => s.retry_wait === 1 && s.dead === 0 && s.done === 0)).toBe(true);
    expect(mem.state.outbox[0].status).toBe('retry_wait');
    expect(mem.state.outbox[0].attempts).toBe(0);
    expect(mem.state.outbox[0].last_error).toContain('MAPPING_NOT_CONFIGURED');
    expect(mem.state.maps).toHaveLength(0);
    expect(feishu.searchRecords).not.toHaveBeenCalled();
    expect(feishu.createRecord).not.toHaveBeenCalled();
    expect(feishu.updateRecord).not.toHaveBeenCalled();
    expect(mem.state.logs.filter((l) => l.action === 'outbox_target_missing')).toHaveLength(1);
    expect(mem.state.logs.some((l) => l.action === 'outbox_dead')).toBe(false);
  });
});

describe('GAP-1 路径一：显式 DI（overrides.resolveOutboxFields / schemaRegistry / schemaConfig）', () => {
  test('显式 DI resolveOutboxFields 优先于 schemaConfig 与 env 模块，走 PKG-3 之外的注入函数正常同步 done', async () => {
    const dir = makeTmpDir();
    const modFile = path.join(dir, 'explicit-priority.cjs');
    fs.writeFileSync(modFile, 'module.exports = () => { throw new Error("不应加载"); };', 'utf8');
    trackedModules.push(modFile);

    const explicit = jest.fn(async (target, row, ctx) => ({
      ok: true,
      fields: { 显式列: `DI:${ctx.aggregateRow.town}`, 幂等键: ctx.searchValue },
    }));
    const { worker, mem, feishu } = await buildWorker(
      { OUTBOX_FIELD_RESOLVER_MODULE: modFile },
      {
        resolveOutboxFields: explicit,
        schemaConfig: { bad: true },
      },
      createMemoryPool(),
      createMockFeishu()
    );
    mem.seedActivity(201);
    mem.seedOutbox({ aggregateId: 201 });

    const s = await worker.runOnce();
    expect(s.done).toBe(1);
    expect(explicit).toHaveBeenCalledTimes(1);
    expect(feishu.createRecord).toHaveBeenCalledWith(
      expect.objectContaining({
        fields: expect.objectContaining({ 显式列: 'DI:测试镇', 幂等键: 'PG:biz-uuid-201' }),
      })
    );
    expect(mem.state.maps[0].sync_status).toBe('synced');
  });

  test('显式注入 schemaRegistry / schemaConfig 经标准装配工厂生成正式适配器：缺 schema 时 fail-closed，补 registry 后恢复', async () => {
    let currentRegistry = null; // 模拟外部 schema registry 尚未下发
    const { worker, mem, feishu } = await buildWorker({}, { schemaRegistryProvider: async () => currentRegistry });
    mem.seedActivity(211);
    mem.seedOutbox({ aggregateId: 211 });

    const s1 = await runCycles(worker, mem, 2);
    expect(s1.every((s) => s.retry_wait === 1 && s.dead === 0)).toBe(true);
    expect(mem.state.outbox[0].attempts).toBe(0);
    expect(feishu.createRecord).not.toHaveBeenCalled();

    currentRegistry = createFieldMapperRegistry({ schemas: VALID_SCHEMA_CONFIG.schemas });
    mem.makeDue();
    const s2 = await worker.runOnce();
    expect(s2.done).toBe(1);
    expect(mem.state.outbox[0].status).toBe('done');
    expect(feishu.createRecord).toHaveBeenCalledTimes(1);
    const createdFields = feishu.createRecord.mock.calls[0][0].fields;
    expect(createdFields).toEqual(
      expect.objectContaining({ 测试幂等列: 'biz-uuid-211', 测试乡镇列: '测试镇' })
    );
    expect(createdFields).not.toHaveProperty('所属乡镇');
    expect(createdFields).not.toHaveProperty('记录编号');
  });
});

describe('GAP-1 路径二：环境变量模块（OUTBOX_FIELD_RESOLVER_MODULE 动态加载与恢复）', () => {
  test('模块文件不存在 → 坏语法 → 未导出函数 → 补齐有效模块：全程零 HTTP 直到补齐，attempts 恒 0，同一 Worker 恢复 done', async () => {
    const dir = makeTmpDir();
    const modFile = path.join(dir, 'dynamic-resolver.cjs');
    trackedModules.push(modFile);
    const { worker, mem, feishu } = await buildWorker({ OUTBOX_FIELD_RESOLVER_MODULE: modFile });
    mem.seedActivity(301);
    mem.seedOutbox({ aggregateId: 301 });

    // 1) 文件不存在
    await runCycles(worker, mem, 2);
    expect(mem.state.outbox[0]).toMatchObject({ status: 'retry_wait', attempts: 0 });
    expect(mem.state.outbox[0].last_error).toContain('MAPPING_NOT_CONFIGURED');

    // 2) 坏语法
    fs.writeFileSync(modFile, 'module.exports = { broken syntax (((', 'utf8');
    await runCycles(worker, mem, 2);
    expect(mem.state.outbox[0]).toMatchObject({ status: 'retry_wait', attempts: 0 });
    expect(mem.state.outbox[0].last_error).toContain('MAPPING_NOT_CONFIGURED');

    // 3) 合法 JS 但未导出函数
    fs.writeFileSync(modFile, 'module.exports = { note: "no resolver" };', 'utf8');
    await runCycles(worker, mem, 2);
    expect(mem.state.outbox[0]).toMatchObject({ status: 'retry_wait', attempts: 0 });

    // 至此零远端 HTTP、零 done、零 dead
    expect(feishu.searchRecords).not.toHaveBeenCalled();
    expect(feishu.createRecord).not.toHaveBeenCalled();
    expect(feishu.updateRecord).not.toHaveBeenCalled();
    expect(mem.state.maps).toHaveLength(0);
    expect(mem.state.logs.filter((l) => l.action === 'outbox_target_missing')).toHaveLength(1);

    // 4) 补齐正式映射模块 → 同一 Worker 无需重启恢复（且输出仅来自模块，不含裸拼装字段）
    fs.writeFileSync(
      modFile,
      `'use strict';
module.exports = {
  resolveOutboxFields: async (target, row, ctx) => ({
    ok: true,
    fields: { 模块列: ctx.aggregateRow.record_no, [ctx.searchField]: ctx.searchValue },
  }),
};`,
      'utf8'
    );
    mem.makeDue();
    const s = await worker.runOnce();
    expect(s.done).toBe(1);
    expect(mem.state.outbox[0].status).toBe('done');
    expect(mem.state.maps[0]).toMatchObject({ sync_status: 'synced', feishu_record_id: 'rec_gap1_ok_1' });
    expect(feishu.createRecord).toHaveBeenCalledWith(
      expect.objectContaining({
        fields: { 模块列: 'TR20261224-301', 幂等键: 'PG:biz-uuid-301' },
      })
    );
  });

  test('环境变量模块导出映射返回 ok:false MAPPING_NOT_CONFIGURED 时同样走配置退避而非死信', async () => {
    const dir = makeTmpDir();
    const modFile = path.join(dir, 'not-ready-resolver.cjs');
    fs.writeFileSync(
      modFile,
      `module.exports.resolveOutboxFields = async () => ({ ok: false, code: 'MAPPING_NOT_CONFIGURED', message: 'schema registry 未下发', retryable: false });`,
      'utf8'
    );
    trackedModules.push(modFile);
    const { worker, mem, feishu } = await buildWorker({ OUTBOX_FIELD_RESOLVER_MODULE: modFile });
    mem.seedActivity(311);
    mem.seedOutbox({ aggregateId: 311 });

    await runCycles(worker, mem, 3);
    expect(mem.state.outbox[0]).toMatchObject({ status: 'retry_wait', attempts: 0 });
    expect(mem.state.outbox[0].last_error).toContain('MAPPING_NOT_CONFIGURED');
    expect(feishu.searchRecords).not.toHaveBeenCalled();
    expect(feishu.createRecord).not.toHaveBeenCalled();
  });
});

describe('GAP-1 路径三：默认启动（无任何字段映射配置）与标准 schema 来源', () => {
  test('默认启动无适配器、无 schema：maxAttempts=1 连续 5 轮全部 retry_wait、attempts 恒 0、零 HTTP、无 done/dead、审计 1 条', async () => {
    const { worker, mem, feishu } = await buildWorker({});
    mem.seedActivity(401);
    mem.seedOutbox({ aggregateId: 401 });

    const summaries = await runCycles(worker, mem, 5);
    expect(summaries).toHaveLength(5);
    for (const s of summaries) {
      expect(s.retry_wait).toBe(1);
      expect(s.done).toBe(0);
      expect(s.dead).toBe(0);
    }
    const row = mem.state.outbox[0];
    expect(row.status).toBe('retry_wait');
    expect(row.attempts).toBe(0);
    expect(row.last_error).toContain('MAPPING_NOT_CONFIGURED');
    expect(row.next_retry_at).toBeTruthy();
    expect(mem.state.maps).toHaveLength(0);
    expect(feishu.searchRecords).not.toHaveBeenCalled();
    expect(feishu.createRecord).not.toHaveBeenCalled();
    expect(feishu.updateRecord).not.toHaveBeenCalled();
    expect(mem.state.logs.filter((l) => l.action === 'outbox_target_missing')).toHaveLength(1);
  });

  test('默认启动缺 schema 配置后通过环境变量 FEISHU_SYNC_SCHEMA_JSON 补齐（含坏 JSON 阶段）→ 同一 Worker 自动恢复 done', async () => {
    const env = makeBaseEnv({ FEISHU_SYNC_SCHEMA_JSON: '{not-valid-json' });
    const mem = createMemoryPool();
    const feishu = createMockFeishu();
    const builtOk = await createConfiguredOutboxWorker({
      env,
      dbPool: mem.pool,
      feishuClient: feishu,
      overrides: { workerId: 'gap1-env-schema', maxAttempts: 1, jitterMs: 0, heartbeatIntervalMs: 0 },
    });
    mem.bindWorker('gap1-env-schema');
    mem.seedActivity(411);
    mem.seedOutbox({ aggregateId: 411 });

    // 坏 JSON 阶段：fail-closed 配置等待，零 HTTP
    await runCycles(builtOk.worker, mem, 2);
    expect(mem.state.outbox[0]).toMatchObject({ status: 'retry_wait', attempts: 0 });
    expect(mem.state.outbox[0].last_error).toContain('MAPPING_NOT_CONFIGURED');
    expect(feishu.createRecord).not.toHaveBeenCalled();

    // schema 结构非法（fields 为空）阶段：同样配置等待
    env.FEISHU_SYNC_SCHEMA_JSON = JSON.stringify({ activity: { fields: [] } });
    await runCycles(builtOk.worker, mem, 2);
    expect(mem.state.outbox[0]).toMatchObject({ status: 'retry_wait', attempts: 0 });
    expect(feishu.createRecord).not.toHaveBeenCalled();

    // 补齐合法显式 schema：自动编译并投递成功（字段完全来自配置，不猜任何列名）
    env.FEISHU_SYNC_SCHEMA_JSON = JSON.stringify({
      schemas: [
        {
          aggregateType: 'activity',
          fields: [
            { target: '配置列_标题', source: 'record_no', type: 'text' },
            { target: '幂等键', source: 'biz_uuid', type: 'text', valuePrefix: 'PG:' },
          ],
        },
      ],
    });
    mem.makeDue();
    const s = await builtOk.worker.runOnce();
    expect(s.done).toBe(1);
    expect(mem.state.outbox[0].status).toBe('done');
    expect(feishu.createRecord).toHaveBeenCalledWith(
      expect.objectContaining({
        fields: { 配置列_标题: 'TR20261224-411', 幂等键: 'PG:biz-uuid-411' },
      })
    );
  });

  test('标准装配工厂 createOutboxMappingAssembly 支持 schemaConfigProvider / schemaModuleProvider / 无来源直接调用均 fail-closed', async () => {
    const emptyFactory = createOutboxMappingAssembly();
    const r0 = await emptyFactory.resolveOutboxFields({}, { id: 1 }, { aggregateRow: { town: 'T' } });
    expect(r0).toMatchObject({ ok: false, code: 'MAPPING_NOT_CONFIGURED', retryable: false });

    const moduleFactory = createOutboxMappingAssembly({
      schemaModuleProvider: async () => {
        throw new Error('远程 schema 仓库暂不可用');
      },
    });
    const r1 = await moduleFactory.resolveOutboxFields({}, { id: 1 }, { aggregateRow: { town: 'T' } });
    expect(r1).toMatchObject({ ok: false, code: 'MAPPING_NOT_CONFIGURED', retryable: false });

    // 通过 Worker 跑 moduleProvider 抛普通 Error：必须被归为 MAPPING_NOT_CONFIGURED 配置退避（而非普通可重试 attempts+1）
    const { worker, mem, feishu } = await buildWorker({}, {
      resolveOutboxFields: undefined,
      schemaConfigProvider: async () => {
        throw new Error('数据库 schema 配置读取失败');
      },
    });
    mem.seedActivity(421);
    mem.seedOutbox({ aggregateId: 421 });
    await runCycles(worker, mem, 3);
    expect(mem.state.outbox[0]).toMatchObject({ status: 'retry_wait', attempts: 0 });
    expect(mem.state.outbox[0].last_error).toContain('MAPPING_NOT_CONFIGURED');
    expect(feishu.createRecord).not.toHaveBeenCalled();

    // buildOutboxMappingResolver 优先级与缺省返回
    expect(buildOutboxMappingResolver({ env: {}, overrides: {} })).toBeUndefined();
    expect(typeof buildOutboxMappingResolver({ env: {}, overrides: { schemaConfig: VALID_SCHEMA_CONFIG } })).toBe('function');
  });

  test('标准装配工厂只从 ctx.aggregateRow 取数，缺 aggregateRow 时拒绝用事件行冒充（AGGREGATE_ROW_MISSING）', async () => {
    const asm = createOutboxMappingAssembly({ schemaConfig: VALID_SCHEMA_CONFIG });
    const r = await asm.resolveOutboxFields({}, { id: 1, town: '事件假镇' }, {});
    expect(r.ok).toBe(false);
    expect(r.code).toBe('AGGREGATE_ROW_MISSING');

    const ok = await asm.resolveOutboxFields(
      { aggregateType: 'activity' },
      { aggregate_type: 'activity', id: 1 },
      { aggregateRow: { town: '真业务镇', biz_uuid: 'u-real' } }
    );
    expect(ok.ok).toBe(true);
    expect(ok.fields).toEqual({ 测试幂等列: 'u-real', 测试乡镇列: '真业务镇' });
  });
});

describe('GAP-1 字段级校验：required 缺失、optionMap 不匹配、select 未配 optionMap', () => {
  const requiredSchema = {
    schemas: {
      activity: {
        aggregateType: 'activity',
        fields: [
          { target: '必填标题列', source: 'activity_name', type: 'text', required: true },
          {
            target: '状态选项列',
            source: 'review_status',
            type: 'select',
            optionMap: { pending: '待审核', approved: '已通过' },
          },
          { target: '幂等键', source: 'biz_uuid', type: 'text', valuePrefix: 'PG:' },
        ],
      },
    },
  };

  test('required 字段缺失（源值为空）→ FIELD_VALUE_INVALID（retryable:false，非 MAPPING_NOT_CONFIGURED），不盲重试零 HTTP', async () => {
    const { worker, mem, feishu } = await buildWorker(
      {},
      { schemaConfig: requiredSchema },
      createMemoryPool(),
      createMockFeishu()
    );
    mem.seedActivity(501, { activity_name: '' });
    mem.seedOutbox({ aggregateId: 501 });

    const s = await worker.runOnce();
    expect(s.dead).toBe(1);
    expect(s.retry_wait).toBe(0);
    expect(mem.state.outbox[0].last_error).toContain('FIELD_VALUE_INVALID');
    expect(feishu.searchRecords).not.toHaveBeenCalled();
    expect(feishu.createRecord).not.toHaveBeenCalled();
  });

  test('optionMap 不匹配 → STATUS_OPTION_UNMAPPED（保持不可重试业务值错误，不误判为配置等待）', async () => {
    const { worker, mem, feishu } = await buildWorker(
      {},
      { schemaConfig: requiredSchema },
      createMemoryPool(),
      createMockFeishu()
    );
    mem.seedActivity(511, { review_status: 'not_in_option_map' });
    mem.seedOutbox({ aggregateId: 511 });

    const s = await worker.runOnce();
    expect(s.dead).toBe(1);
    expect(mem.state.outbox[0].last_error).toContain('STATUS_OPTION_UNMAPPED');
    expect(feishu.createRecord).not.toHaveBeenCalled();
  });

  test('select 完全未配置 optionMap → MAPPING_NOT_CONFIGURED 配置退避（不消耗 attempts、不进 dead、零 HTTP）', async () => {
    const noOmSchema = {
      schemas: {
        activity: {
          aggregateType: 'activity',
          fields: [{ target: '状态列', source: 'review_status', type: 'select' }],
        },
      },
    };
    const { worker, mem, feishu } = await buildWorker({}, { schemaConfig: noOmSchema });
    mem.seedActivity(521);
    mem.seedOutbox({ aggregateId: 521 });

    await runCycles(worker, mem, 3);
    expect(mem.state.outbox[0]).toMatchObject({ status: 'retry_wait', attempts: 0 });
    expect(mem.state.outbox[0].last_error).toContain('MAPPING_NOT_CONFIGURED');
    expect(feishu.createRecord).not.toHaveBeenCalled();
  });

  test('显式 requiredFields（mappingRequiredFields）要求 schema 输出必填目标 key，结果缺 key 时 MAPPING_REQUIRED_FIELD_EMPTY 拒绝投递', async () => {
    const { worker, mem, feishu } = await buildWorker(
      {},
      {
        schemaConfig: {
          activity: {
            aggregateType: 'activity',
            fields: [{ target: '只有这一列', source: 'town', type: 'text' }],
          },
        },
        mappingRequiredFields: ['显式要求的另一列'],
      }
    );
    mem.seedActivity(531);
    mem.seedOutbox({ aggregateId: 531 });

    const s = await worker.runOnce();
    expect(s.dead).toBe(1);
    expect(mem.state.outbox[0].last_error).toContain('MAPPING_REQUIRED_FIELD_EMPTY');
    expect(feishu.createRecord).not.toHaveBeenCalled();
  });
});

describe('GAP-1 生产/测试白名单与目标安全仍然 fail-closed 且先于映射检查', () => {
  test('envMode=test 目标误指生产表（即使 allowedTargets 放行且未配字段映射）→ PROD_TARGET_FORBIDDEN dead，零 HTTP', async () => {
    const prodPair = [...PROD_FEISHU_TARGETS][0];
    const [prodApp, prodTable] = prodPair.split(':');
    const { worker, mem, feishu } = await buildWorker(
      {},
      {
        allowedTargets: [prodPair],
        targetResolver: async () => ({
          appToken: prodApp,
          tableId: prodTable,
          searchField: '幂等键',
          searchValue: 'PG:biz-uuid-601',
        }),
      }
    );
    mem.seedActivity(601);
    mem.seedOutbox({ aggregateId: 601 });

    const s = await worker.runOnce();
    expect(s.dead).toBe(1);
    expect(mem.state.outbox[0].status).toBe('dead');
    expect(mem.state.outbox[0].last_error).toContain('PROD_TARGET_FORBIDDEN');
    expect(feishu.searchRecords).not.toHaveBeenCalled();
    expect(feishu.createRecord).not.toHaveBeenCalled();
  });

  test('目标不在 allowedTargets 白名单内（即使未配映射适配器）→ TARGET_NOT_ALLOWED dead，零 HTTP', async () => {
    const otherTable = `${APP_TOKEN}:tblOtherNotAllowed`;
    const { worker, mem, feishu } = await buildWorker(
      {},
      {
        allowedTargets: [TARGET_KEY],
        targetResolver: async () => ({
          appToken: APP_TOKEN,
          tableId: 'tblOtherNotAllowed',
          searchField: '幂等键',
          searchValue: 'PG:biz-uuid-611',
        }),
      }
    );
    expect(otherTable).toContain('tblOtherNotAllowed');
    mem.seedActivity(611);
    mem.seedOutbox({ aggregateId: 611 });

    const s = await worker.runOnce();
    expect(s.dead).toBe(1);
    expect(mem.state.outbox[0].last_error).toContain('TARGET_NOT_ALLOWED');
    expect(feishu.createRecord).not.toHaveBeenCalled();
  });

  test('envMode=prod 目标误指测试表 → TEST_TARGET_FORBIDDEN dead，零 HTTP', async () => {
    const testTable = [...TEST_FEISHU_TABLE_IDS][0];
    const pair = `${MAIN_PROD_BASE_FOR_TEST}:${testTable}`;
    const mem = createMemoryPool();
    const feishu = createMockFeishu();
    const built = await createConfiguredOutboxWorker({
      env: makeBaseEnv({ FEISHU_SYNC_ENV: 'prod' }),
      dbPool: mem.pool,
      feishuClient: feishu,
      overrides: {
        envMode: 'prod',
        allowedTargets: [pair],
        targetResolver: async () => ({
          appToken: MAIN_PROD_BASE_FOR_TEST,
          tableId: testTable,
          searchField: '幂等键',
          searchValue: 'PG:biz-uuid-621',
        }),
        workerId: 'gap1-prod-mode',
        jitterMs: 0,
        heartbeatIntervalMs: 0,
      },
    });
    mem.bindWorker('gap1-prod-mode');
    mem.seedActivity(621);
    mem.seedOutbox({ aggregateId: 621 });

    const s = await built.worker.runOnce();
    expect(s.dead).toBe(1);
    expect(mem.state.outbox[0].last_error).toContain('TEST_TARGET_FORBIDDEN');
    expect(feishu.createRecord).not.toHaveBeenCalled();
  });

  test('createConfiguredOutboxWorker 空 allowedTargets 仍在启动期 fail-closed 拒绝', async () => {
    await expect(
      createConfiguredOutboxWorker({
        env: makeBaseEnv({ FEISHU_SYNC_ALLOWED_TARGETS: '[]' }),
        dbPool: createMemoryPool().pool,
        feishuClient: createMockFeishu(),
      })
    ).rejects.toMatchObject({ code: 'OUTBOX_ALLOWED_TARGETS_EMPTY' });
  });
});

describe('GAP-1 辅助函数边界', () => {
  test('createModuleResolverFromLoader 拒绝非函数入参；模块返回非法结果时给出 INVALID_FIELD_RESOLVER_RESULT', async () => {
    expect(() => createModuleResolverFromLoader(null)).toThrow(TypeError);
    const r = createModuleResolverFromLoader(async () => ({ resolveOutboxFields: async () => null }));
    const out = await r({}, {}, {});
    expect(out.ok).toBe(false);
    expect(out.code).toBe('INVALID_FIELD_RESOLVER_RESULT');
  });
});
