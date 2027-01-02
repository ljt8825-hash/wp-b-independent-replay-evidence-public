'use strict';

const { createFeishuOutboxWorker } = require('../workers/feishuOutboxWorker');
const { FeishuSyncError } = require('../services/feishuSyncClient');

const clone = (v) => JSON.parse(JSON.stringify(v));

function createMemoryPool({ tryLockGranted = true } = {}) {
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
    if (sql.includes('pg_try_advisory_lock')) {
      return { rows: [{ ok: Boolean(tryLockGranted) }], rowCount: 1 };
    }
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
            ((r.status === 'retry_wait') && (!r.next_retry_at || Date.parse(r.next_retry_at) <= now)) ||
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
    if (sql.startsWith('UPDATE public.pg_sync_outbox') && sql.includes("SET status = 'pending'")) {
      const ids = new Set(params[0].map(Number));
      let n = 0;
      for (const r of s.outbox) {
        if (ids.has(Number(r.id)) && r.status === 'dead') {
          r.status = 'pending';
          r.attempts = 0;
          r.next_retry_at = new Date().toISOString();
          r.last_error = null;
          r.processed_at = null;
          r.locked_at = null;
          r.locked_by = null;
          n += 1;
        }
      }
      return { rowCount: n, rows: [] };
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
      // 批内批量续租
      const [lockedBy, ids] = params;
      const idSet = new Set(ids.map(Number));
      let n = 0;
      for (const r of s.outbox) {
        if (r.status === 'processing' && r.locked_by === lockedBy && idSet.has(Number(r.id))) {
          r.locked_at = new Date().toISOString();
          n += 1;
        }
      }
      return { rowCount: n, rows: [] };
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
        m.updated_at = new Date().toISOString();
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
    return {
      query: (sql, params) => runQuery(sql, params, ctx),
      release: jest.fn(),
    };
  }

  const pool = {
    _state: state,
    connect: jest.fn(async () => {
      // 把当前 workerId 注入到下一次 client 查询上下文：claimBatch 用 pool connect
      return makeClient(pool._currentWorkerId || 'worker');
    }),
    query: (sql, params) => runQuery(sql, params, null),
  };

  return {
    pool,
    state,
    makeClient,
    bindWorker(workerId) {
      pool.connect = jest.fn(async () => makeClient(workerId));
    },
    seedActivity(id) {
      state.activities.push({
        id,
        activity_kind: 'safety',
        activity_name: '安全培训',
        town: '测试镇',
        location: '测试点',
        client_request_id: `req-${id}`,
        sync_revision: 1,
        record_status: 'active',
      });
    },
    seedOutbox({ aggregateId, status = 'pending', attempts = 0 } = {}) {
      const id = state.nextOutboxId++;
      state.outbox.push({
        id,
        aggregate_type: 'activity',
        aggregate_id: aggregateId || id,
        sync_revision: 1,
        event_type: 'upsert',
        payload: { source: 'unit' },
        status,
        attempts,
        reclaim_count: 0,
        next_retry_at: null,
        locked_at: null,
        locked_by: null,
        processed_at: null,
        last_error: null,
        created_at: new Date().toISOString(),
      });
      return id;
    },
  };
}

const TARGET_MAP = {
  activity: {
    appToken: 'appUnit',
    tableId: 'tblUnit',
    searchField: '幂等键',
  },
};

describe('R04 T0B PKG-2: Worker 字段映射 DI、租约归还与错误分类（内存离线）', () => {
  let consoleErrorSpy;
  beforeEach(() => {
    consoleErrorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
  });
  afterEach(() => {
    consoleErrorSpy.mockRestore();
  });

  test('注入 resolveOutboxFields 时替代内置字段拼装：字段契约完全由映射器决定，无中英文双写猜测', async () => {
    const mem = createMemoryPool();
    mem.seedActivity(9001);
    mem.seedOutbox({ aggregateId: 9001 });
    mem.bindWorker('w-dimap');

    const seenArgs = [];
    const resolveOutboxFields = jest.fn(async (entry, row, ctx) => {
      seenArgs.push({ entry, row, ctx });
      return {
        ok: true,
        fields: { 标准活动类别: ctx.aggregateRow.activity_kind === 'safety' ? '安全活动' : '其他' },
        searchValue: `MAP-${ctx.aggregateRow.id}`,
      };
    });
    const calls = { search: [], create: [], update: [] };
    const feishuClient = {
      searchRecords: jest.fn(async (q) => {
        calls.search.push(q);
        return { items: [] };
      }),
      createRecord: jest.fn(async (q) => {
        calls.create.push(q);
        return { recordId: 'rec_dimap_1' };
      }),
      updateRecord: jest.fn(async (q) => {
        calls.update.push(q);
        return { ok: true };
      }),
    };

    const worker = createFeishuOutboxWorker({
      dbPool: mem.pool,
      feishuClient,
      workerId: 'w-dimap',
      targetMap: TARGET_MAP,
      envMode: 'test',
      allowedTargets: ['appUnit:tblUnit'],
      resolveOutboxFields,
    });

    const summary = await worker.runOnce();
    expect(summary.done).toBe(1);
    expect(resolveOutboxFields).toHaveBeenCalledTimes(1);
    expect(seenArgs[0].entry.appToken).toBe('appUnit');
    expect(seenArgs[0].ctx.aggregateRow.id).toBe(9001);
    expect(calls.search).toEqual([
      { appToken: 'appUnit', tableId: 'tblUnit', fieldName: '幂等键', value: 'MAP-9001' },
    ]);
    expect(calls.create[0].fields).toEqual({
      标准活动类别: '安全活动',
      幂等键: 'MAP-9001',
    });
    expect(calls.create[0].fields).not.toHaveProperty('所属乡镇');
    expect(calls.create[0].fields).not.toHaveProperty('activity_kind');
    expect(mem.state.outbox[0].status).toBe('done');
    expect(mem.state.maps[0]).toMatchObject({
      feishu_record_id: 'rec_dimap_1',
      sync_status: 'synced',
    });
  });

  test('resolveOutboxFields 返回 ok:false 不可重试（默认 retryable=false）时不盲目重试直接落 dead，last_error 带分类码，零远端 HTTP', async () => {
    for (const explicitRetryable of [undefined, false]) {
      const mem = createMemoryPool();
      mem.seedActivity(9101);
      mem.seedOutbox({ aggregateId: 9101 });
      mem.bindWorker('w-mapfail');

      const remote = {
        searchRecords: jest.fn(),
        createRecord: jest.fn(),
        updateRecord: jest.fn(),
      };
      const worker = createFeishuOutboxWorker({
        dbPool: mem.pool,
        feishuClient: remote,
        workerId: 'w-mapfail',
        targetMap: TARGET_MAP,
        envMode: 'test',
        allowedTargets: ['appUnit:tblUnit'],
        maxAttempts: 20,
        resolveOutboxFields: async () => {
          const r = { ok: false, code: 'OPTION_MAP_MISSING', message: '未识别的字段选项' };
          if (explicitRetryable !== undefined) r.retryable = explicitRetryable;
          return r;
        },
      });

      const summary = await worker.runOnce();
      expect(summary.dead).toBe(1);
      expect(summary.retry_wait).toBe(0);
      expect(mem.state.outbox[0].status).toBe('dead');
      expect(mem.state.outbox[0].last_error).toContain('[OPTION_MAP_MISSING]');
      expect(mem.state.outbox[0].last_error).toContain('未识别的字段选项');
      expect(remote.searchRecords).not.toHaveBeenCalled();
      expect(remote.createRecord).not.toHaveBeenCalled();
      expect(remote.updateRecord).not.toHaveBeenCalled();
      expect(mem.state.logs.some((l) => l.action === 'outbox_dead')).toBe(true);
    }
  });

  test('resolveOutboxFields 返回 ok:false retryable:true 走有界退避重试，恢复后可成功落 done', async () => {
    const mem = createMemoryPool();
    mem.seedActivity(9201);
    mem.seedOutbox({ aggregateId: 9201 });
    mem.bindWorker('w-mapretry');

    let shouldFail = true;
    const remote = {
      searchRecords: jest.fn().mockResolvedValue({ items: [] }),
      createRecord: jest.fn().mockResolvedValue({ recordId: 'rec_ok_after_map_retry' }),
      updateRecord: jest.fn(),
    };
    const worker = createFeishuOutboxWorker({
      dbPool: mem.pool,
      feishuClient: remote,
      workerId: 'w-mapretry',
      targetMap: TARGET_MAP,
      envMode: 'test',
      allowedTargets: ['appUnit:tblUnit'],
      maxAttempts: 5,
      baseBackoffMs: 1000,
      jitterMs: 0,
      resolveOutboxFields: async () =>
        shouldFail
          ? { ok: false, code: 'MAP_SOURCE_NOT_READY', message: '映射配置尚未就绪', retryable: true }
          : { ok: true, fields: { 标准活动类别: '安全活动' } },
    });

    const s1 = await worker.runOnce();
    expect(s1.retry_wait).toBe(1);
    expect(mem.state.outbox[0].status).toBe('retry_wait');
    expect(mem.state.outbox[0].attempts).toBe(1);
    expect(new Date(mem.state.outbox[0].next_retry_at).getTime()).toBeGreaterThan(Date.now() - 1000);
    expect(mem.state.outbox[0].last_error).toContain('[MAP_SOURCE_NOT_READY]');
    expect(remote.createRecord).not.toHaveBeenCalled();

    shouldFail = false;
    mem.state.outbox[0].next_retry_at = new Date(Date.now() - 1000).toISOString();
    const s2 = await worker.runOnce();
    expect(s2.done).toBe(1);
    expect(mem.state.outbox[0].status).toBe('done');
    expect(remote.createRecord).toHaveBeenCalledTimes(1);
  });

  test('PG SQLSTATE 23505 确定性约束错误不重试 20 次，首次即进入 dead', async () => {
    const mem = createMemoryPool();
    mem.seedActivity(9301);
    mem.seedOutbox({ aggregateId: 9301 });
    mem.bindWorker('w-23505');

    const err = new Error('duplicate key value violates unique constraint');
    err.code = '23505';
    const worker = createFeishuOutboxWorker({
      dbPool: mem.pool,
      feishuClient: {
        searchRecords: jest.fn().mockResolvedValue({ items: [] }),
        createRecord: jest.fn().mockRejectedValue(err),
        updateRecord: jest.fn(),
      },
      workerId: 'w-23505',
      targetMap: TARGET_MAP,
      resolveOutboxFields: async (target, row, ctx) => ({
        ok: true,
        fields: { '幂等键': (ctx && ctx.searchValue) || target.searchValue || 'MAP-9301' },
      }),
      envMode: 'test',
      allowedTargets: ['appUnit:tblUnit'],
    });

    const s = await worker.runOnce();
    expect(s.dead).toBe(1);
    expect(mem.state.outbox[0].status).toBe('dead');
    expect(mem.state.outbox[0].attempts).toBe(1);
    expect(mem.state.outbox[0].last_error).toContain('[23505]');
  });

  test('停机 signal 中断批次：已领取未处理尾部行通过 releaseUnprocessed 归还，不残留 processing', async () => {
    const mem = createMemoryPool();
    for (let i = 1; i <= 4; i += 1) {
      mem.seedActivity(9400 + i);
      mem.seedOutbox({ aggregateId: 9400 + i });
    }
    mem.bindWorker('w-stop');

    const ac = new AbortController();
    const worker = createFeishuOutboxWorker({
      dbPool: mem.pool,
      feishuClient: {
        searchRecords: jest.fn().mockImplementation(async () => {
          ac.abort(); // 第一条网络请求期间收到停机信号
          return { items: [] };
        }),
        createRecord: jest.fn().mockResolvedValue({ recordId: 'rec_first' }),
        updateRecord: jest.fn(),
      },
      workerId: 'w-stop',
      targetMap: TARGET_MAP,
      resolveOutboxFields: async (target, row, ctx) => ({
        ok: true,
        fields: { '幂等键': (ctx && ctx.searchValue) || target.searchValue || `MAP-${row.aggregate_id}` },
      }),
      envMode: 'test',
      allowedTargets: ['appUnit:tblUnit'],
      batchSize: 5,
    });

    const summary = await worker.runOnce({ signal: ac.signal });
    expect(worker.feishuCreateCount).toBeUndefined();
    expect(summary.done).toBe(1);
    expect(summary.released).toBe(3);
    expect(mem.state.outbox[0].status).toBe('done');
    for (const rest of mem.state.outbox.slice(1)) {
      expect(rest.status).toBe('retry_wait');
      expect(rest.locked_by).toBeNull();
      expect(rest.locked_at).toBeNull();
    }
    // 回退预领取计数：4 条被领取，3 条归还回退 1 次 attempts
    const returned = mem.state.outbox.slice(1);
    for (const r of returned) expect(r.attempts).toBe(0);
  });

  test('advisoryLock="try" 同聚合锁被占用时不阻塞等待、退回 retry_wait 且不消耗 attempts、零远端 HTTP', async () => {
    const mem = createMemoryPool({ tryLockGranted: false });
    mem.seedActivity(9501);
    mem.seedOutbox({ aggregateId: 9501 });
    mem.bindWorker('w-try');

    const remote = {
      searchRecords: jest.fn(),
      createRecord: jest.fn(),
      updateRecord: jest.fn(),
    };
    const worker = createFeishuOutboxWorker({
      dbPool: mem.pool,
      feishuClient: remote,
      workerId: 'w-try',
      targetMap: TARGET_MAP,
      envMode: 'test',
      allowedTargets: ['appUnit:tblUnit'],
      advisoryLock: 'try',
      lockBusyRetryMs: 1500,
    });

    const claimed = await worker.claimBatch();
    expect(claimed).toHaveLength(1);
    expect(mem.state.outbox[0].attempts).toBe(1);

    const r = await worker.processEvent(claimed[0]);
    expect(r).toBe('retry_wait');
    expect(mem.state.outbox[0].status).toBe('retry_wait');
    expect(mem.state.outbox[0].locked_by).toBeNull();
    expect(mem.state.outbox[0].attempts).toBe(0);
    expect(remote.searchRecords).not.toHaveBeenCalled();
    expect(remote.createRecord).not.toHaveBeenCalled();
  });

  test('worker.replayOutbox 默认 dryRun:true 只读预检，显式 dryRun:false 才重排 dead，且非 dead 整批拒绝', async () => {
    const mem = createMemoryPool();
    const id = mem.seedOutbox({ aggregateId: 9601, status: 'dead', attempts: 20 });
    const idPending = mem.seedOutbox({ aggregateId: 9602, status: 'pending', attempts: 1 });
    const worker = createFeishuOutboxWorker({
      dbPool: mem.pool,
      feishuClient: { searchRecords: jest.fn(), createRecord: jest.fn(), updateRecord: jest.fn() },
      workerId: 'w-replay',
      targetMap: TARGET_MAP,
      envMode: 'test',
      allowedTargets: ['appUnit:tblUnit'],
    });

    const preview = await worker.replayOutbox({ ids: [id], actorUserId: 7 });
    expect(preview).toMatchObject({ dryRun: true, replayed: 0, eligible: 1 });
    expect(mem.state.outbox.find((r) => Number(r.id) === id).status).toBe('dead');
    expect(mem.state.logs).toHaveLength(0);

    const done = await worker.replayOutbox({ ids: [id], actorUserId: 7, dryRun: false });
    expect(done).toEqual({ replayed: 1 });
    expect(mem.state.outbox.find((r) => Number(r.id) === id).status).toBe('pending');

    await expect(
      worker.replayOutbox({ ids: [id, idPending], actorUserId: 7, dryRun: false })
    ).rejects.toMatchObject({ errorCode: 'OUTBOX_REPLAY_INVALID_STATE', httpStatus: 400 });
    expect(mem.state.outbox.find((r) => Number(r.id) === id).status).toBe('pending');
  });
});
