'use strict';

jest.mock('../config/db', () => ({
  pool: { query: jest.fn() },
  isConnected: () => false,
  testConnection: jest.fn().mockResolvedValue(true),
}));

jest.mock('../middleware/upload', () => {
  const actual = jest.requireActual('../middleware/upload');
  const noopMw = (req, res, next) => next();
  const makeStub = () => ({
    single: () => noopMw,
    array: () => noopMw,
    fields: () => noopMw,
    none: () => noopMw,
    any: () => noopMw,
  });
  return {
    ...actual,
    createUploader: makeStub,
    uploadExcel: makeStub(),
    uploadImage: makeStub(),
    uploadDocument: makeStub(),
    uploadInsurance: makeStub(),
    uploadHazard: makeStub(),
  };
});

const express = require('express');
const request = require('supertest');
const { createOutboxAdminRouter } = require('../routes/outboxAdmin');
const appModule = require('../app');

const clone = (v) => JSON.parse(JSON.stringify(v));

function createAdminFakePool(initial = {}) {
  const base = {
    outbox: (initial.outbox || []).map((r, i) => ({
      id: r.id != null ? Number(r.id) : i + 1,
      aggregate_type: 'activity',
      aggregate_id: r.aggregate_id != null ? Number(r.aggregate_id) : 5000 + i,
      sync_revision: 1,
      event_type: 'upsert',
      status: r.status || 'dead',
      attempts: r.attempts != null ? r.attempts : 20,
      reclaim_count: 0,
      next_retry_at: null,
      last_error: r.last_error || 'boom',
      payload: {},
      created_at: '2026-12-20T00:00:00.000Z',
      processed_at: '2026-12-20T01:00:00.000Z',
      ...r,
    })),
    maps: (initial.maps || []).map((m, i) => ({
      id: m.id != null ? Number(m.id) : i + 1,
      biz_type: 'activity',
      pg_table: 'training_activity_records',
      pg_id: 5000 + i,
      feishu_app_token: 'appAdmin',
      feishu_table_id: 'tblAdmin',
      feishu_record_id: 'rec_old',
      last_synced_sync_revision: 1,
      sync_hash: 'hash1',
      sync_status: 'manual_review',
      last_error: '远端记录不存在',
      ...m,
    })),
    logs: [],
    users: { 9: 'real_admin_ops' },
  };
  let state = clone(base);
  const stats = { connects: 0, committedWrites: 0, rollbacks: 0 };

  async function handleQuery(sqlRaw, params = [], ctx) {
    const sql = String(sqlRaw).replace(/\s+/g, ' ').trim();
    const s = ctx ? ctx.getState() : state;

    if (sql === 'BEGIN') {
      ctx.begin();
      return { rows: [], rowCount: 0 };
    }
    if (sql === 'COMMIT') {
      ctx.commit();
      return { rows: [], rowCount: 0 };
    }
    if (sql === 'ROLLBACK') {
      ctx.rollback();
      stats.rollbacks += 1;
      return { rows: [], rowCount: 0 };
    }
    if (sql.startsWith('SELECT username FROM public.users WHERE id = $1')) {
      const u = s.users[params[0]];
      return { rows: u ? [{ username: u }] : [], rowCount: u ? 1 : 0 };
    }
    if (sql.includes('FROM public.pg_sync_outbox GROUP BY status')) {
      const counts = {};
      for (const r of s.outbox) counts[r.status] = (counts[r.status] || 0) + 1;
      return {
        rows: Object.entries(counts).map(([status, count]) => ({ status, count: String(count) })),
        rowCount: Object.keys(counts).length,
      };
    }
    if (sql.includes('FROM public.external_record_map GROUP BY sync_status')) {
      const counts = {};
      for (const m of s.maps) counts[m.sync_status] = (counts[m.sync_status] || 0) + 1;
      return {
        rows: Object.entries(counts).map(([status, count]) => ({ status, count: String(count) })),
        rowCount: Object.keys(counts).length,
      };
    }
    if (sql.includes('oldest_pending_age_seconds')) {
      return { rows: [{ oldest_pending_age_seconds: '12.5' }], rowCount: 1 };
    }
    if (sql.startsWith('SELECT id, status FROM public.pg_sync_outbox') && sql.includes('WHERE id = ANY')) {
      const ids = new Set(params[0].map(Number));
      const rows = s.outbox
        .filter((r) => ids.has(Number(r.id)))
        .map((r) => ({ id: r.id, status: r.status }));
      return { rows, rowCount: rows.length };
    }
    if (sql.startsWith('SELECT id, biz_type, pg_table, pg_id, feishu_record_id FROM public.external_record_map')) {
      const [bizType, pgTable, pgId] = params;
      const rows = s.maps.filter(
        (m) => m.biz_type === bizType && m.pg_table === pgTable && Number(m.pg_id) === Number(pgId)
      );
      return { rows: clone(rows), rowCount: rows.length };
    }
    if (sql.startsWith('SELECT * FROM public.pg_sync_outbox WHERE id = ANY')) {
      const ids = new Set(params[0].map(Number));
      const rows = s.outbox.filter((r) => ids.has(Number(r.id))).sort((a, b) => a.id - b.id);
      return { rows: clone(rows), rowCount: rows.length };
    }
    if (sql.startsWith('UPDATE public.external_record_map') && sql.includes('feishu_record_id = NULL')) {
      const m = s.maps.find((x) => Number(x.id) === Number(params[0]));
      if (m) {
        m.feishu_record_id = null;
        m.last_synced_sync_revision = 0;
        m.sync_hash = null;
        m.sync_status = 'pending';
        m.last_error = null;
        if (ctx) ctx.markWrite();
      }
      return { rows: [], rowCount: m ? 1 : 0 };
    }
    if (sql.startsWith('UPDATE public.pg_sync_outbox') && sql.includes("SET status = 'pending'")) {
      const ids = new Set(params[0].map(Number));
      let n = 0;
      for (const r of s.outbox) {
        if (ids.has(Number(r.id)) && r.status === 'dead') {
          r.status = 'pending';
          r.attempts = 0;
          r.last_error = null;
          r.processed_at = null;
          n += 1;
        }
      }
      if (n > 0 && ctx) ctx.markWrite();
      return { rows: [], rowCount: n };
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
      if (ctx) ctx.markWrite();
      return { rows: [], rowCount: 1 };
    }
    if (sql.includes('FROM public.pg_sync_outbox') && sql.includes('WHERE status = $1')) {
      const status = params[0];
      let rows = s.outbox.filter((r) => r.status === status);
      if (params.length >= 3) {
        rows = rows
          .filter((r) => params[1] === null || Number(r.id) < Number(params[1]))
          .sort((a, b) => b.id - a.id)
          .slice(0, Number(params[2]));
      } else {
        rows = rows.sort((a, b) => b.id - a.id).slice(0, 100);
      }
      return { rows: clone(rows), rowCount: rows.length };
    }
    if (sql.includes("WHERE m.sync_status IN ('manual_review', 'error')")) {
      let rows = s.maps.filter((m) => m.sync_status === 'manual_review' || m.sync_status === 'error');
      const [beforeId, limit] = params;
      rows = rows
        .filter((m) => beforeId === null || Number(m.id) < Number(beforeId))
        .sort((a, b) => b.id - a.id)
        .slice(0, Number(limit))
        .map((m) => {
          const related = s.outbox
            .filter((o) => Number(o.aggregate_id) === Number(m.pg_id))
            .sort((a, b) => b.id - a.id)[0];
          return {
            ...clone(m),
            last_outbox_id: related ? related.id : null,
            last_outbox_status: related ? related.status : null,
          };
        });
      return { rows, rowCount: rows.length };
    }
    throw new Error(`adminFakePool 未识别 SQL: ${sql}`);
  }

  const pool = {
    _state: () => state,
    _stats: stats,
    connect: jest.fn(async () => {
      stats.connects += 1;
      let snapshot = null;
      let dirty = false;
      const ctx = {
        begin() {
          snapshot = clone({ outbox: state.outbox, maps: state.maps, logs: state.logs });
          dirty = false;
        },
        commit() {
          if (dirty) stats.committedWrites += 1;
          snapshot = null;
          dirty = false;
        },
        rollback() {
          if (snapshot) {
            state.outbox = clone(snapshot.outbox);
            state.maps = clone(snapshot.maps);
            state.logs = clone(snapshot.logs);
          }
          snapshot = null;
          dirty = false;
        },
        markWrite() {
          dirty = true;
        },
        getState: () => state,
      };
      return {
        query: (sql, params) => handleQuery(sql, params, ctx),
        release: jest.fn(),
      };
    }),
    query: (sql, params) => handleQuery(sql, params, null),
  };
  return pool;
}

function buildAdminApp({ user, dbPool }) {
  const app = express();
  app.use(express.json());
  app.use((req, res, next) => {
    if (user) req.user = user;
    next();
  });
  app.use('/api/admin/outbox', createOutboxAdminRouter({ dbPool }));
  return app;
}

describe('R04 T0B PKG-2: outboxAdmin 权限、dryRun、重放指针清理与分页', () => {
  test('未登录 401，普通角色/只读角色/hse_manager 一律 403 且完全不触碰 DB', async () => {
    const dbPool = createAdminFakePool({
      outbox: [{ id: 11, status: 'dead', aggregate_id: 5001 }],
    });
    const anonApp = buildAdminApp({ user: null, dbPool });
    for (const req of [
      request(anonApp).get('/api/admin/outbox/stats'),
      request(anonApp).get('/api/admin/outbox/dead'),
      request(anonApp).get('/api/admin/outbox/manual-review'),
      request(anonApp).post('/api/admin/outbox/replay').send({ ids: [11] }),
    ]) {
      const r = await req;
      expect(r.status).toBe(401);
    }
    expect(dbPool._stats.connects).toBe(0);

    for (const role of ['viewer', 'grid_inspector', 'hse_manager', 'unknown_role']) {
      const roleApp = buildAdminApp({ user: { id: 2, role }, dbPool });
      for (const body of [
        { ids: [11] },
        { ids: [11], dryRun: true },
        { ids: [11], mode: 'relink_remote' },
      ]) {
        const r = await request(roleApp).post('/api/admin/outbox/replay').send(body);
        expect(r.status).toBe(403);
      }
      const mr = await request(roleApp).get('/api/admin/outbox/manual-review');
      expect(mr.status).toBe(403);
    }
    expect(dbPool._stats.connects).toBe(0);
    expect(dbPool._state().outbox[0].status).toBe('dead');
  });

  test('admin/system_admin 可访问；dryRun:true 只读预检零写入，默认 retry 不清指针，relink_remote 精确清目标 map 指针并写审计', async () => {
    const dbPool = createAdminFakePool({
      outbox: [
        { id: 101, status: 'dead', aggregate_id: 5001 },
        { id: 102, status: 'dead', aggregate_id: 5002 },
      ],
      maps: [
        { id: 1, pg_id: 5001, feishu_record_id: 'rec_stale_1', sync_status: 'manual_review', last_synced_sync_revision: 3, sync_hash: 'h1' },
        { id: 2, pg_id: 5002, feishu_record_id: 'rec_stale_2', sync_status: 'manual_review', last_synced_sync_revision: 2, sync_hash: 'h2' },
        { id: 3, pg_id: 5999, feishu_record_id: 'rec_other_keep', sync_status: 'synced' },
      ],
    });
    const app = buildAdminApp({ user: { id: 9, role: 'system_admin' }, dbPool });

    // 1) dryRun:true 只读预检
    const dry = await request(app)
      .post('/api/admin/outbox/replay')
      .send({ ids: [101], dryRun: true, mode: 'relink_remote' });
    expect(dry.status).toBe(200);
    expect(dry.body.data).toMatchObject({ dryRun: true, eligible: 1, replayed: 0, wouldClearRemotePointer: true });
    expect(dbPool._state().outbox[0].status).toBe('dead');
    expect(dbPool._state().maps[0].feishu_record_id).toBe('rec_stale_1');
    expect(dbPool._state().logs).toHaveLength(0);
    expect(dbPool._stats.committedWrites).toBe(0);

    // 2) 默认 retry：outbox 重排 pending，保留 map.feishu_record_id
    const retryRes = await request(app).post('/api/admin/outbox/replay').send({ ids: [101] });
    expect(retryRes.status).toBe(200);
    expect(retryRes.body.data).toEqual({ replayed: 1 });
    expect(dbPool._state().outbox[0].status).toBe('pending');
    expect(dbPool._state().maps[0].feishu_record_id).toBe('rec_stale_1');

    // 3) relink_remote（作用于仍为 dead 的 id=102）：精确清理目标 map 指针，不动无关 map 行，审计含 mode 与旧 record_id
    const relink = await request(app)
      .post('/api/admin/outbox/replay')
      .send({ ids: [102], mode: 'relink_remote' });
    expect(relink.status).toBe(200);
    expect(relink.body.data).toMatchObject({ replayed: 1, mode: 'relink_remote', clearedRemotePointers: 1 });
    const s = dbPool._state();
    expect(s.maps[1].feishu_record_id).toBeNull();
    expect(s.maps[1].sync_status).toBe('pending');
    expect(s.maps[1].last_synced_sync_revision).toBe(0);
    expect(s.maps[1].sync_hash).toBeNull();
    expect(s.maps[2].feishu_record_id).toBe('rec_other_keep');
    const audit = s.logs[s.logs.length - 1];
    expect(audit.username).toBe('real_admin_ops');
    expect(audit.detail.mode).toBe('relink_remote');
    expect(audit.detail.clearedRecordIds).toContain('rec_stale_2');

    // 4) 非 dead 状态混合重放 -> 400 整批拒绝
    const bad = await request(app).post('/api/admin/outbox/replay').send({ ids: [101, 102, 999] });
    expect(bad.status).toBe(400);
    expect(bad.body.errorCode).toBe('OUTBOX_REPLAY_INVALID_STATE');
    expect(s.outbox[0].status).toBe('pending');
    expect(s.outbox[1].status).toBe('pending');

    // 5) 非法 mode / dryRun 参数 -> 400
    expect((await request(app).post('/api/admin/outbox/replay').send({ ids: [101], mode: 'bogus' })).status).toBe(400);
    expect((await request(app).post('/api/admin/outbox/replay').send({ ids: [101], dryRun: 'true' })).status).toBe(400);
  });

  test('/dead 游标分页不截断老数据，/manual-review 返回复核映射', async () => {
    const outboxRows = [];
    for (let i = 1; i <= 8; i += 1) {
      outboxRows.push({ id: i, status: 'dead', aggregate_id: 7000 + i });
    }
    const dbPool = createAdminFakePool({
      outbox: outboxRows,
      maps: [
        { id: 10, sync_status: 'manual_review', pg_id: 7001 },
        { id: 11, sync_status: 'synced', pg_id: 7002 },
        { id: 12, sync_status: 'error', pg_id: 7003 },
      ],
    });
    const app = buildAdminApp({ user: { id: 1, role: 'admin' }, dbPool });

    const page1 = await request(app).get('/api/admin/outbox/dead?limit=3');
    expect(page1.status).toBe(200);
    expect(page1.body.data.map((r) => r.id)).toEqual(['8', '7', '6']);
    const lastId = page1.body.data[page1.body.data.length - 1].id;

    const page2 = await request(app).get(`/api/admin/outbox/dead?limit=3&beforeId=${lastId}`);
    expect(page2.status).toBe(200);
    expect(page2.body.data.map((r) => r.id)).toEqual(['5', '4', '3']);
    expect((await request(app).get('/api/admin/outbox/dead?limit=0')).status).toBe(400);

    const mr = await request(app).get('/api/admin/outbox/manual-review');
    expect(mr.status).toBe(200);
    expect(mr.body.data.map((m) => m.id).sort()).toEqual(['10', '12']);
    expect(mr.body.data[0].last_outbox_id).toEqual(expect.any(String));
  });
});

describe('R04 T0B PKG-2: app.js Outbox 双开关接入与默认零定时器', () => {
  test('isInProcessOutboxEnabled 双开关真值判定', () => {
    const fn = appModule.isInProcessOutboxEnabled;
    expect(fn({})).toBe(false);
    expect(fn({ FEISHU_SYNC_ENABLED: 'true' })).toBe(false);
    expect(fn({ OUTBOX_IN_PROCESS_WORKER_ENABLED: 'true' })).toBe(false);
    expect(fn({ FEISHU_SYNC_ENABLED: 'false', OUTBOX_IN_PROCESS_WORKER_ENABLED: 'true' })).toBe(false);
    expect(fn({ FEISHU_SYNC_ENABLED: '1', OUTBOX_IN_PROCESS_WORKER_ENABLED: 'true' })).toBe(false);
    expect(fn({ FEISHU_SYNC_ENABLED: 'true', OUTBOX_IN_PROCESS_WORKER_ENABLED: 'true' })).toBe(true);
  });

  test('createInProcessOutboxLifecycle 开关未开时绝不调用任何工厂；开关开启时幂等 start 并优雅 stop', async () => {
    const fakeRuntime = {
      start: jest.fn(),
      stop: jest.fn().mockResolvedValue({ stopped: true }),
      getState: jest.fn(() => ({ status: 'running' })),
    };
    const createRuntimeFn = jest.fn(() => fakeRuntime);
    const log = { info: jest.fn(), error: jest.fn(), warn: jest.fn() };

    const offLifecycle = appModule.createInProcessOutboxLifecycle({
      env: { FEISHU_SYNC_ENABLED: 'true', OUTBOX_IN_PROCESS_WORKER_ENABLED: 'false' },
      dbPool: { query: jest.fn() },
      createRuntimeFn,
      log,
    });
    expect(await offLifecycle.start()).toMatchObject({ started: false, reason: 'DISABLED' });
    expect(createRuntimeFn).not.toHaveBeenCalled();
    expect(fakeRuntime.start).not.toHaveBeenCalled();

    const onLifecycle = appModule.createInProcessOutboxLifecycle({
      env: { FEISHU_SYNC_ENABLED: 'true', OUTBOX_IN_PROCESS_WORKER_ENABLED: 'true' },
      dbPool: { query: jest.fn() },
      createRuntimeFn,
      log,
    });
    const r1 = onLifecycle.start();
    const r2 = onLifecycle.start();
    expect(await r1).toEqual({ started: true });
    expect(await r2).toEqual({ started: true });
    expect(createRuntimeFn).toHaveBeenCalledTimes(1);
    expect(fakeRuntime.start).toHaveBeenCalledTimes(1);

    await onLifecycle.stop({ timeoutMs: 1234 });
    await onLifecycle.stop({ timeoutMs: 1234 });
    expect(fakeRuntime.stop).toHaveBeenCalledTimes(1);
  });

  test('内嵌工厂启动异常时不抛错、不拖垮 HTTP 主服务且返回 START_FAILED', async () => {
    const log = { info: jest.fn(), error: jest.fn(), warn: jest.fn() };
    const life = appModule.createInProcessOutboxLifecycle({
      env: { FEISHU_SYNC_ENABLED: 'true', OUTBOX_IN_PROCESS_WORKER_ENABLED: 'true' },
      createRuntimeFn: async () => {
        throw new Error('FEISHU_CLIENT_MODULE missing');
      },
      log,
    });
    const r = await life.start();
    expect(r.started).toBe(false);
    expect(r.reason).toBe('START_FAILED');
    expect(log.error).toHaveBeenCalled();
  });

  test('模块级启动验证（mock http.createServer，不监听真实端口）: 默认双开关不开 Worker 定时器，不连外网，非 test 注册 SIGTERM/SIGINT 并优雅 stop', async () => {
    const origNodeEnv = process.env.NODE_ENV;
    const origFeishuSync = process.env.FEISHU_SYNC_ENABLED;
    const origInProc = process.env.OUTBOX_IN_PROCESS_WORKER_ENABLED;
    const origClientMod = process.env.FEISHU_CLIENT_MODULE;

    const runScenario = async (envPatch) => {
      const mockRuntime = {
        start: jest.fn(),
        stop: jest.fn().mockResolvedValue({ stopped: true }),
        getState: jest.fn(() => ({ status: 'stopped' })),
      };
      const mockCreateConfigured = jest.fn(async () => ({
        worker: { runOnce: jest.fn(), releaseUnprocessed: jest.fn() },
        config: { pollMs: 3000 },
      }));
      const mockCreateRuntime = jest.fn(() => mockRuntime);
      const httpCalls = { listen: 0, close: 0 };
      const fakeHttpServer = {
        listen: (port, cb) => {
          httpCalls.listen += 1;
          if (cb) cb();
          return fakeHttpServer;
        },
        close: (cb) => {
          httpCalls.close += 1;
          if (cb) cb();
          return fakeHttpServer;
        },
        on: () => fakeHttpServer,
        closeOutboxRuntime: null,
      };

      const beforeSigterm = new Set(process.listeners('SIGTERM'));
      const beforeSigint = new Set(process.listeners('SIGINT'));

      process.env.NODE_ENV = 'production';
      process.env.FEISHU_SYNC_ENABLED = envPatch.FEISHU_SYNC_ENABLED;
      process.env.OUTBOX_IN_PROCESS_WORKER_ENABLED = envPatch.OUTBOX_IN_PROCESS_WORKER_ENABLED;

      const mockedModules = [
        '../config/db',
        'node-cron',
        'http',
        '../utils/validateEnv',
        '../middleware/queryLogger',
        '../services/wsServer',
        '../services/employeeHealthCheckScheduler',
        '../services/assessmentScheduler',
        '../services/wpsGridSyncScheduler',
        '../services/monthlyLedgerImportScheduler',
        '../services/trainingLedgerAutoInitScheduler',
        '../services/warningCenterService',
        '../workers/outboxWorkerRuntime',
      ];

      jest.resetModules();
      // 不使用 isolateModules（其退出会同步还原 doMock 注册表而 IIFE 在异步微任务中 require）；
      // 显式 doMock 全程保持，本场景结束后再统一清理，确保异步 IIFE 里的 require('http') 等拿到的也是 mock。
      jest.doMock('../config/db', () => ({
        pool: { query: jest.fn().mockResolvedValue({ rows: [], rowCount: 0 }) },
        isConnected: () => false,
        testConnection: jest.fn().mockResolvedValue(true),
      }));
      jest.doMock('node-cron', () => ({
        schedule: jest.fn(() => ({ start: jest.fn(), stop: jest.fn(), destroy: jest.fn() })),
      }));
      jest.doMock('http', () => {
        const actual = jest.requireActual('http');
        return { ...actual, createServer: jest.fn(() => fakeHttpServer) };
      });
      jest.doMock('../utils/validateEnv', () => ({ validateEnv: jest.fn() }));
      jest.doMock('../middleware/queryLogger', () => ({ init: jest.fn() }));
      jest.doMock('../services/wsServer', () => ({ initWebSocketServer: jest.fn() }));
      jest.doMock('../services/employeeHealthCheckScheduler', () => ({ initHealthCheckScheduler: jest.fn() }));
      jest.doMock('../services/assessmentScheduler', () => ({ initAssessmentScheduler: jest.fn() }));
      jest.doMock('../services/wpsGridSyncScheduler', () => ({ initWpsGridSyncScheduler: jest.fn() }));
      jest.doMock('../services/monthlyLedgerImportScheduler', () => ({ initMonthlyLedgerImportScheduler: jest.fn() }));
      jest.doMock('../services/trainingLedgerAutoInitScheduler', () => ({ initTrainingLedgerAutoInitScheduler: jest.fn() }));
      jest.doMock('../services/warningCenterService', () => ({}));
      jest.doMock('../workers/outboxWorkerRuntime', () => ({
        createOutboxWorkerRuntime: mockCreateRuntime,
        createConfiguredOutboxWorker: mockCreateConfigured,
        resolvePollMs: (n) => Number(n) || 3000,
      }));

      const result = require('../app');
      expect(typeof result).toBe('function');

      // 等待 IIFE 内 testConnection() + start() Promise 链完成
      for (let i = 0; i < 8; i += 1) {
        await new Promise((r) => setImmediate(r));
      }

      const newSigterm = process.listeners('SIGTERM').filter((l) => !beforeSigterm.has(l));
      const newSigint = process.listeners('SIGINT').filter((l) => !beforeSigint.has(l));

      expect(typeof result.closeOutboxRuntime).toBe('function');
      return { result, mockRuntime, mockCreateConfigured, mockCreateRuntime, fakeHttpServer, httpCalls, newSigterm, newSigint };
    };

    const cleanListeners = (res) => {
      for (const l of res.newSigterm) process.removeListener('SIGTERM', l);
      for (const l of res.newSigint) process.removeListener('SIGINT', l);
      jest.resetModules();
      for (const m of [
        '../config/db',
        'node-cron',
        'http',
        '../utils/validateEnv',
        '../middleware/queryLogger',
        '../services/wsServer',
        '../services/employeeHealthCheckScheduler',
        '../services/assessmentScheduler',
        '../services/wpsGridSyncScheduler',
        '../services/monthlyLedgerImportScheduler',
        '../services/trainingLedgerAutoInitScheduler',
        '../services/warningCenterService',
        '../workers/outboxWorkerRuntime',
      ]) {
        jest.dontMock(m);
      }
    };

    try {
      // 场景 A：默认两开关未配置 -> 完全不创建 runtime、不开 Worker 定时器；SIG 监听正常挂接供优雅停机
      let res = await runScenario({ FEISHU_SYNC_ENABLED: undefined, OUTBOX_IN_PROCESS_WORKER_ENABLED: undefined });
      try {
        expect(res.mockCreateConfigured).not.toHaveBeenCalled();
        expect(res.mockCreateRuntime).not.toHaveBeenCalled();
        expect(res.httpCalls.listen).toBe(1);
        expect(res.newSigterm.length).toBeGreaterThanOrEqual(1);
        expect(res.newSigint.length).toBeGreaterThanOrEqual(1);
      } finally {
        cleanListeners(res);
      }

      // 场景 B：只开 FEISHU_SYNC_ENABLED -> 仍不启动内嵌 Worker
      res = await runScenario({ FEISHU_SYNC_ENABLED: 'true', OUTBOX_IN_PROCESS_WORKER_ENABLED: 'false' });
      try {
        expect(res.mockCreateConfigured).not.toHaveBeenCalled();
      } finally {
        cleanListeners(res);
      }

      // 场景 C：双开关同时 true -> 启动 runtime；触发 SIGTERM 时先 stop runtime 再 close server 退出
      res = await runScenario({ FEISHU_SYNC_ENABLED: 'true', OUTBOX_IN_PROCESS_WORKER_ENABLED: 'true' });
      const exitSpy = jest.spyOn(process, 'exit').mockImplementation(() => undefined);
      try {
        expect(res.mockCreateConfigured).toHaveBeenCalledTimes(1);
        expect(res.mockRuntime.start).toHaveBeenCalledTimes(1);

        await res.result.handleGracefulShutdown('SIGTERM');
        expect(res.mockRuntime.stop).toHaveBeenCalledTimes(1);
        expect(res.httpCalls.close).toBe(1);
        expect(exitSpy).toHaveBeenCalledWith(0);
      } finally {
        exitSpy.mockRestore();
        cleanListeners(res);
      }
    } finally {
      process.env.NODE_ENV = origNodeEnv;
      if (origFeishuSync === undefined) delete process.env.FEISHU_SYNC_ENABLED;
      else process.env.FEISHU_SYNC_ENABLED = origFeishuSync;
      if (origInProc === undefined) delete process.env.OUTBOX_IN_PROCESS_WORKER_ENABLED;
      else process.env.OUTBOX_IN_PROCESS_WORKER_ENABLED = origInProc;
      if (origClientMod === undefined) delete process.env.FEISHU_CLIENT_MODULE;
      else process.env.FEISHU_CLIENT_MODULE = origClientMod;
    }
  });

  test('NODE_ENV=test 下 require app.js 即便双开关为 true 也不启动监听、不挂信号监听、不开 Worker 定时器', async () => {
    const beforeSigterm = process.listenerCount('SIGTERM');
    const beforeSigint = process.listenerCount('SIGINT');
    jest.isolateModules(() => {
      jest.doMock('../config/db', () => ({
        pool: { query: jest.fn().mockResolvedValue({ rows: [], rowCount: 0 }) },
        isConnected: () => false,
        testConnection: jest.fn().mockResolvedValue(true),
      }));
      jest.doMock('node-cron', () => ({
        schedule: jest.fn(() => ({ start: jest.fn(), stop: jest.fn(), destroy: jest.fn() })),
      }));
      const prevF = process.env.FEISHU_SYNC_ENABLED;
      const prevO = process.env.OUTBOX_IN_PROCESS_WORKER_ENABLED;
      process.env.FEISHU_SYNC_ENABLED = 'true';
      process.env.OUTBOX_IN_PROCESS_WORKER_ENABLED = 'true';
      try {
        const app = require('../app');
        expect(typeof app).toBe('function');
        expect(app.closeOutboxRuntime).toBeUndefined();
      } finally {
        if (prevF === undefined) delete process.env.FEISHU_SYNC_ENABLED;
        else process.env.FEISHU_SYNC_ENABLED = prevF;
        if (prevO === undefined) delete process.env.OUTBOX_IN_PROCESS_WORKER_ENABLED;
        else process.env.OUTBOX_IN_PROCESS_WORKER_ENABLED = prevO;
      }
    });
    expect(process.listenerCount('SIGTERM')).toBe(beforeSigterm);
    expect(process.listenerCount('SIGINT')).toBe(beforeSigint);
  });
});
