/**
 * Sprint-05 WP-B：真实 Express v1 业务 API → PG 业务记录 → Outbox（同一事务）→ Worker → 飞书 Mock → 对账。
 * 仅使用隔离测试库（默认 test_sprint05_outbox_01）与进程内 Mock 飞书，绝不访问生产飞书。
 */
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-secret-key-for-unit-tests';
process.env.JWT_REFRESH_SECRET = process.env.JWT_REFRESH_SECRET || 'test-refresh-secret-key-for-unit-tests';

const crypto = require('crypto');
const express = require('express');
const request = require('supertest');
const bcrypt = require('bcryptjs');
const { pool } = require('../config/db');
const { authMiddleware, generateAccessToken } = require('../middleware/auth');
const { createMobileAuthGuard } = require('../middleware/mobileAuth');
const { createMobileV1LegacyRouter } = require('../routes/mobileV1Legacy');
const { createFeishuOutboxWorker } = require('../workers/feishuOutboxWorker');
const { FeishuSyncError } = require('../services/feishuSyncClient');
const { WECHAT_APPID } = require('../constants/r03Contracts');

const MARKER = `S05B${process.pid}`;
const APP_TOKEN = `appS05${MARKER}`;
const TABLE_ID = `tblS05${MARKER}`;
const SEARCH_FIELD = '幂等键';
const TARGET_MAP = { activity: { appToken: APP_TOKEN, tableId: TABLE_ID, searchField: SEARCH_FIELD } };
const ALLOWED_TARGETS = [`${APP_TOKEN}:${TABLE_ID}`];
const created = { users: [], employees: [], bindings: [], trainings: [] };
let app;
let token;
let actorEmployeeId;
let remoteSeq = 1;

function createStore() {
  const records = new Map();
  const stats = { searchCalls: 0, createCalls: 0, updateCalls: 0 };
  return {
    stats,
    records,
    client: {
      async searchRecords({ fieldName, value }) {
        stats.searchCalls += 1;
        const items = [];
        for (const rec of records.values()) {
          if (String(rec.fields[fieldName]) === String(value)) items.push({ record_id: rec.record_id, fields: { ...rec.fields } });
        }
        return { items };
      },
      async createRecord({ fields }) {
        stats.createCalls += 1;
        const id = `rec_s05_${MARKER}_${remoteSeq++}`;
        records.set(id, { record_id: id, fields: { ...fields } });
        return { recordId: id };
      },
      async updateRecord({ recordId, fields }) {
        stats.updateCalls += 1;
        const rec = records.get(recordId);
        if (!rec) throw new FeishuSyncError('飞书记录不存在(404): ' + recordId, { httpStatus: 404, code: 1254043, retryable: false });
        rec.fields = { ...rec.fields, ...fields };
        return { recordId, ok: true };
      },
    },
  };
}

function makeWorker(feishuClient, overrides = {}) {
  return createFeishuOutboxWorker({
    dbPool: pool,
    feishuClient,
    workerId: `s05-${MARKER}-${crypto.randomBytes(3).toString('hex')}`,
    leaseMs: 60000,
    batchSize: 20,
    maxAttempts: 3,
    baseBackoffMs: 0,
    jitterMs: 0,
    envMode: 'test',
    allowedTargets: ALLOWED_TARGETS,
    targetMap: TARGET_MAP,
    resolveOutboxFields: async (target, row, ctx) => {
      const sf = (ctx && ctx.searchField) || target.searchField || SEARCH_FIELD;
      const sv = target.searchValue !== undefined && target.searchValue !== null ? target.searchValue : (ctx && ctx.searchValue);
      return { ok: true, fields: { [sf]: sv } };
    },
    advisoryLock: 'try',
    heartbeatIntervalMs: 0,
    ...overrides,
  });
}

beforeAll(async () => {
  const db = (await pool.query('SELECT current_database() AS db')).rows[0].db;
  if (!/^test_/.test(db)) throw new Error(`Refusing non-test DB ${db}`);
  const e = (await pool.query(
    'INSERT INTO public.employee (employee_code, name, department, is_deleted) VALUES ($1,$2,$3,false) RETURNING id',
    [`${MARKER}-EMP`, `${MARKER}员工`, '安环管理部']
  )).rows[0];
  created.employees.push(Number(e.id));
  actorEmployeeId = Number(e.id);
  const u = (await pool.query(
    `INSERT INTO public.users (username, password_hash, real_name, role, department, employee_id, is_active)
     VALUES ($1,$2,$3,'admin','安环管理部',$4,true) RETURNING id`,
    [`${MARKER}_u`, await bcrypt.hash('OldPass#123', 10), `${MARKER}管理员`, actorEmployeeId]
  )).rows[0];
  created.users.push(Number(u.id));
  const b = (await pool.query(
    `INSERT INTO public.wechat_user_bindings (appid, openid, user_id, employee_id, bind_status, bind_method, bound_at, updated_at)
     VALUES ($1,$2,$3,$4,'active','password',NOW() - interval '5 seconds',NOW()) RETURNING id`,
    [WECHAT_APPID, `${MARKER}_openid`, Number(u.id), actorEmployeeId]
  )).rows[0];
  created.bindings.push(Number(b.id));
  token = generateAccessToken({ id: Number(u.id), username: `${MARKER}_u`, role: 'admin' });

  app = express();
  app.use(express.json({ limit: '2mb' }));
  const api = express.Router();
  api.use(authMiddleware);
  api.use('/mobile/v1', createMobileAuthGuard({ db: pool, appid: WECHAT_APPID }));
  const v1 = express.Router();
  v1.use('/', createMobileV1LegacyRouter({ db: pool }));
  api.use('/mobile/v1', v1);
  app.use('/api', api);

  // 只清理本测试专属 appToken 的 map 与遗留 pending outbox
  await pool.query('DELETE FROM public.external_record_map WHERE feishu_app_token=$1', [APP_TOKEN]);
});

afterAll(async () => {
  try {
    if (created.trainings.length) {
      await pool.query("DELETE FROM public.pg_sync_outbox WHERE aggregate_type='activity' AND aggregate_id = ANY($1::bigint[])", [created.trainings]);
      await pool.query('DELETE FROM public.external_record_map WHERE pg_table=$1 AND pg_id = ANY($2::bigint[])', ['training_activity_records', created.trainings]);
      await pool.query('DELETE FROM public.training_activity_records WHERE id = ANY($1::bigint[])', [created.trainings]);
    }
    await pool.query('DELETE FROM public.external_record_map WHERE feishu_app_token=$1', [APP_TOKEN]);
    if (created.bindings.length) await pool.query('DELETE FROM public.wechat_user_bindings WHERE id = ANY($1::bigint[])', [created.bindings]);
    if (created.users.length) await pool.query('DELETE FROM public.users WHERE id = ANY($1::bigint[])', [created.users]);
    if (created.employees.length) await pool.query('DELETE FROM public.employee WHERE id = ANY($1::bigint[])', [created.employees]);
  } catch (e) { console.error('cleanup', e.message); }
  await pool.end();
});

describe('Sprint-05 WP-B Express API → PG → Outbox → Worker → 飞书 Mock', () => {
  test('正常链路与幂等：v1 training/submit 同事务写 PG 与 Outbox，Worker 同步 Mock 飞书且重复请求不产生重复远端副本', async () => {
    const cid = `${MARKER}-normal`;
    const payload = { month: '2026-12', client_request_id: cid, note: `${MARKER}正常链路`, items: [{ category: '日常培训', state: '已上传', trainDate: '2026-12-20', reason: '' }] };
    const r1 = await request(app).post('/api/mobile/v1/training/submit').set({ Authorization: `Bearer ${token}` }).send(payload);
    expect(r1.status).toBe(200);
    expect(r1.body.created.length).toBe(1);
    const rid = Number(r1.body.created[0].recordId);
    created.trainings.push(rid);

    const biz = (await pool.query('SELECT id, record_no, biz_uuid, sync_revision, review_status FROM public.training_activity_records WHERE id=$1', [rid])).rows[0];
    const ob1 = (await pool.query("SELECT * FROM public.pg_sync_outbox WHERE aggregate_type='activity' AND aggregate_id=$1 ORDER BY id", [rid])).rows;
    expect(biz.record_no).toBeTruthy();
    expect(ob1.length).toBe(1);
    expect(ob1[0].status).toBe('pending');
    expect(String(ob1[0].payload.recordNo)).toBe(biz.record_no);
    expect(Number(ob1[0].sync_revision)).toBe(Number(biz.sync_revision));
    expect(ob1[0].created_at.getTime()).toBeLessThanOrEqual(Date.now());

    const r2 = await request(app).post('/api/mobile/v1/training/submit').set({ Authorization: `Bearer ${token}` }).send(payload);
    expect(r2.status).toBe(200);
    expect(Number(r2.body.created[0].recordId)).toBe(rid);
    const obAfterDup = (await pool.query("SELECT * FROM public.pg_sync_outbox WHERE aggregate_type='activity' AND aggregate_id=$1", [rid])).rows;
    expect(obAfterDup.length).toBe(1);

    const store = createStore();
    const w1 = makeWorker(store.client);
    const s1 = await w1.runOnce();
    expect(s1.done).toBe(1);
    expect(store.stats.createCalls).toBe(1);
    const obDone = (await pool.query('SELECT status, attempts FROM public.pg_sync_outbox WHERE id=$1', [ob1[0].id])).rows[0];
    expect(obDone.status).toBe('done');
    const map1 = (await pool.query("SELECT feishu_record_id, sync_status FROM public.external_record_map WHERE biz_type='activity' AND pg_table='training_activity_records' AND pg_id=$1 AND feishu_app_token=$2 AND feishu_table_id=$3", [rid, APP_TOKEN, TABLE_ID])).rows[0];
    expect(map1.feishu_record_id).toBeTruthy();
    expect(map1.sync_status).toBe('synced');
    expect(store.records.size).toBe(1);

    // 再次派发/重复消费不应产生第二条远端记录
    const w2 = makeWorker(store.client);
    await w2.runOnce();
    expect(store.stats.createCalls).toBe(1);
    expect(store.records.size).toBe(1);
  });

  test('失败→重试→恢复：Mock 飞书首次 503 不破坏 PG 正式记录，Outbox 进入 retry_wait 后重试成功', async () => {
    const cid = `${MARKER}-retry`;
    const r = await request(app).post('/api/mobile/v1/training/submit').set({ Authorization: `Bearer ${token}` }).send({ month: '2026-12', client_request_id: cid, items: [{ category: '日常培训', state: '已上传' }] });
    expect(r.status).toBe(200);
    const rid = Number(r.body.created[0].recordId);
    created.trainings.push(rid);
    const ob = (await pool.query("SELECT * FROM public.pg_sync_outbox WHERE aggregate_type='activity' AND aggregate_id=$1", [rid])).rows[0];
    expect(ob.status).toBe('pending');

    const okStore = createStore();
    let failedOnce = false;
    const flakyClient = {
      async searchRecords(arg) { return okStore.client.searchRecords(arg); },
      async createRecord(arg) {
        if (!failedOnce) { failedOnce = true; throw new FeishuSyncError('mock 飞书 503 超时', { retryable: true, httpStatus: 503 }); }
        return okStore.client.createRecord(arg);
      },
      async updateRecord(arg) { return okStore.client.updateRecord(arg); },
    };
    const w = makeWorker(flakyClient);
    const sFail = await w.runOnce();
    expect(sFail.retry_wait).toBe(1);
    const obRetry = (await pool.query('SELECT status, attempts, last_error FROM public.pg_sync_outbox WHERE id=$1', [ob.id])).rows[0];
    expect(obRetry.status).toBe('retry_wait');
    expect(obRetry.attempts).toBe(1);
    expect(obRetry.last_error).toContain('503');
    // 飞书同步失败不影响 PG 正式业务记录
    const bizStill = (await pool.query('SELECT id, review_status FROM public.training_activity_records WHERE id=$1', [rid])).rows[0];
    expect(Number(bizStill.id)).toBe(rid);
    expect(bizStill.review_status).toBe('pending');

    await pool.query("UPDATE public.pg_sync_outbox SET next_retry_at = NOW() - interval '1 second' WHERE id=$1", [ob.id]);
    const sOk = await w.runOnce();
    expect(sOk.done).toBe(1);
    const obDone = (await pool.query('SELECT status, attempts FROM public.pg_sync_outbox WHERE id=$1', [ob.id])).rows[0];
    expect(obDone.status).toBe('done');
    expect(obDone.attempts).toBe(2);
    expect(okStore.stats.createCalls).toBe(1);
  });

  test('审核更新产生新 Outbox 版本并同步更新同一条 Mock 飞书记录，不新建副本', async () => {
    const cid = `${MARKER}-review`;
    const r = await request(app).post('/api/mobile/v1/training/submit').set({ Authorization: `Bearer ${token}` }).send({ month: '2026-12', client_request_id: cid, items: [{ category: '日常培训', state: '已上传' }] });
    const rid = Number(r.body.created[0].recordId);
    created.trainings.push(rid);
    const store = createStore();
    const w = makeWorker(store.client);
    expect((await w.runOnce()).done).toBe(1);
    const recordIdBefore = (await pool.query("SELECT feishu_record_id FROM public.external_record_map WHERE pg_id=$1 AND feishu_app_token=$2 AND feishu_table_id=$3", [rid, APP_TOKEN, TABLE_ID])).rows[0].feishu_record_id;
    const revBefore = Number((await pool.query('SELECT sync_revision FROM public.training_activity_records WHERE id=$1', [rid])).rows[0].sync_revision);

    const rev = await request(app).post('/api/mobile/v1/training/review').set({ Authorization: `Bearer ${token}` }).send({ recordId: rid, action: 'approve', reason: '材料齐全' });
    expect(rev.status).toBe(200);
    const revAfter = Number((await pool.query('SELECT sync_revision FROM public.training_activity_records WHERE id=$1', [rid])).rows[0].sync_revision);
    expect(revAfter).toBeGreaterThan(revBefore);
    const pendingCount = (await pool.query("SELECT count(*)::int n FROM public.pg_sync_outbox WHERE aggregate_type='activity' AND aggregate_id=$1 AND status='pending'", [rid])).rows[0].n;
    expect(pendingCount).toBe(1);
    const w2 = makeWorker(store.client);
    const s = await w2.runOnce();
    expect(s.done).toBe(1);
    expect(store.stats.createCalls).toBe(1); // 未新建副本
    expect(store.stats.updateCalls).toBe(1);
    const recordIdAfter = (await pool.query("SELECT feishu_record_id FROM public.external_record_map WHERE pg_id=$1 AND feishu_app_token=$2 AND feishu_table_id=$3", [rid, APP_TOKEN, TABLE_ID])).rows[0].feishu_record_id;
    expect(recordIdAfter).toBe(recordIdBefore);
    const mapStatus = (await pool.query("SELECT sync_status FROM public.external_record_map WHERE pg_id=$1 AND feishu_app_token=$2 AND feishu_table_id=$3", [rid, APP_TOKEN, TABLE_ID])).rows[0].sync_status;
    expect(mapStatus).toBe('synced');
  });
});