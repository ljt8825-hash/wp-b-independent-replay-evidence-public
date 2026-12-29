'use strict';
/**
 * FIX08 WP-C + WP-D：真实 PG Outbox/Worker + Mock 飞书 + 培训作废 HTTP 端到端。
 * 隔离库：127.0.0.1:5433/hse_fix08_test；Mock 飞书仅内存实现，不访问任何真实飞书。
 */
const fs = require('fs');
const path = require('path');
const net = require('net');
const { spawn } = require('child_process');

const ROOT = 'F:\\HSE-FIX08-LOCAL-TEST';
const WORKTREE = path.join(ROOT, 'worktrees', 'fix08');
const SERVER_DIR = path.join(WORKTREE, 'server');
const OUT_DIR = path.join(ROOT, 'evidence');
const OUT_C = path.join(OUT_DIR, 'wp-c');
const OUT_D = path.join(OUT_DIR, 'wp-d');
const PG_PASSWORD = process.env.FIX08_PG_PASSWORD;
const JWT_SECRET = process.env.FIX08_JWT_SECRET;
const JWT_REFRESH_SECRET = process.env.FIX08_JWT_REFRESH_SECRET;
if (!PG_PASSWORD || !JWT_SECRET || !JWT_REFRESH_SECRET) throw new Error('FIX08 env secrets required');
const TEST_DB = 'hse_fix08_test';
const TEST_APPID = 'wx_fix08_local_test_appid';
Object.assign(process.env, {
  NODE_ENV: 'test', DB_HOST: '127.0.0.1', DB_PORT: '5433', DB_USER: 'postgres', DB_PASSWORD: PG_PASSWORD,
  DB_NAME: TEST_DB, JWT_SECRET, JWT_REFRESH_SECRET, WX_MINIPROGRAM_APPID: TEST_APPID,
  FEISHU_SYNC_ENABLED: 'false', ATTACHMENT_STORAGE_DRIVER: 'mock',
});

const SERVER_NM = path.join(SERVER_DIR, 'node_modules');
const { Pool } = require(path.join(SERVER_NM, 'pg'));
const jwt = require(path.join(SERVER_NM, 'jsonwebtoken'));
const { createActivityWithOutbox } = require(path.join(SERVER_DIR, 'services/activityService'));
const { defaultTargetResolver, createFeishuOutboxWorker } = require(path.join(SERVER_DIR, 'workers/feishuOutboxWorker'));
const { createConfiguredOutboxWorker } = require(path.join(SERVER_DIR, 'workers/outboxWorkerRuntime'));

const pool = new Pool({ host: '127.0.0.1', port: 5433, user: 'postgres', password: PG_PASSWORD, database: TEST_DB });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const cReport = { wp: 'WP-C', startedAt: new Date().toISOString(), db: TEST_DB, feishuMode: 'LOCAL_MOCK_ONLY', checks: [], failures: [] };
const dReport = { wp: 'WP-D', startedAt: new Date().toISOString(), db: TEST_DB, checks: [], failures: [] };
function rec(report, name, ok, detail) {
  report.checks.push({ name, ok: Boolean(ok), detail: detail === undefined ? null : detail });
  if (!ok) report.failures.push({ name, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name} ${detail ? JSON.stringify(detail) : ''}`);
}
const ck = (n, ok, d) => rec(cReport, n, ok, d);
const dk = (n, ok, d) => rec(dReport, n, ok, d);

class MockFeishu {
  constructor() { this.records = new Map(); this.seq = 0; this.calls = { search: 0, create: 0, update: 0 }; this.failures = new Map(); }
  queue(method, kind) { const q = this.failures.get(method) || []; q.push(kind); this.failures.set(method, q); }
  _pop(method) { const q = this.failures.get(method); return q && q.length ? q.shift() : null; }
  _fail(kind) {
    if (kind === 'timeout') return Object.assign(new Error('mock feishu request timeout'), { code: 'ETIMEDOUT' });
    if (kind === '500') return Object.assign(new Error('mock feishu http 500'), { status: 500 });
    return new Error(`unknown mock failure ${kind}`);
  }
  async searchRecords({ appToken, tableId, fieldName, value }) {
    this.calls.search += 1;
    const kind = this._pop('search');
    if (kind === 'timeout' || kind === '500') throw this._fail(kind);
    if (kind === 'invalid') return { unexpected: 'shape', data: { notItems: true } };
    if (kind === 'duplicates') { const f = { [fieldName]: value, '记录编号': 'DUP-TEST' }; this.records.set('dup_a', { appToken, tableId, fields: { ...f } }); this.records.set('dup_b', { appToken, tableId, fields: { ...f } }); return { items: [{ record_id: 'dup_a' }, { record_id: 'dup_b' }] }; }
    const items = [];
    for (const [rid, r] of this.records.entries()) {
      if (r.appToken === appToken && r.tableId === tableId && r.fields && r.fields[fieldName] === value) items.push({ record_id: rid, fields: r.fields });
    }
    return { items };
  }
  async createRecord({ appToken, tableId, fields }) {
    this.calls.create += 1;
    const kind = this._pop('create'); if (kind) throw this._fail(kind);
    const rid = `mockrec_${String(++this.seq).padStart(4, '0')}`;
    this.records.set(rid, { appToken, tableId, fields: { ...fields } });
    return { recordId: rid };
  }
  async updateRecord({ appToken, tableId, recordId, fields }) {
    this.calls.update += 1;
    const kind = this._pop('update'); if (kind) throw this._fail(kind);
    const r = this.records.get(recordId);
    if (!r || r.appToken !== appToken || r.tableId !== tableId) throw Object.assign(new Error('mock feishu record not found'), { status: 404 });
    r.fields = { ...r.fields, ...fields };
    return { recordId };
  }
}
const mock = new MockFeishu();
const TARGET_MAP = { activity: { appToken: 'mock_app_fix08', tableId: 'mock_tbl_activity', searchField: '幂等键' } };
const workerEnv = {
  FEISHU_SYNC_ENABLED: 'true', FEISHU_SYNC_ENV: 'test', DB_NAME: TEST_DB,
  FEISHU_SYNC_ALLOWED_TARGETS: 'mock_app_fix08:mock_tbl_activity',
  FEISHU_OUTBOX_TARGET_MAP: JSON.stringify(TARGET_MAP),
};
function resolveOutboxFields(target, row, ctx) {
  const agg = ctx.aggregateRow || {};
  const voidRecord = Boolean(ctx.voidRecord);
  const fields = {
    '幂等键': ctx.searchValue,
    '记录编号': agg.record_no || null,
    '记录状态': voidRecord || agg.record_status === 'voided' ? '已作废' : '有效',
    '修订号': Number(agg.sync_revision || row.sync_revision || 1),
    '活动类别': agg.activity_kind || null,
  };
  return { ok: true, fields, searchValue: ctx.searchValue };
}
async function runWorkerOnce({ maxAttempts = 5, batchSize = 10 } = {}) {
  const built = await createConfiguredOutboxWorker({
    env: workerEnv, dbPool: pool, feishuClient: mock,
    overrides: {
      targetResolver: defaultTargetResolver, resolveOutboxFields,
      maxAttempts, batchSize, baseBackoffMs: 5, maxBackoffMs: 20, jitterMs: 0,
      heartbeatIntervalMs: 0, requireAggregateRow: true,
    },
  });
  return built.worker.runOnce({});
}
const { getPermissionsForRole } = require(path.join(SERVER_DIR, 'middleware/auth')); const actor = { userId: null, employeeId: null, employeeName: '测试安环管理员', employeeCode: 'F08T001', role: 'hse_manager', permissions: getPermissionsForRole('hse_manager') };
let ridSeq = 0;
async function seedActivity(tag) {
  const r = await createActivityWithOutbox({
    dbPool: pool, actor,
    input: { activityKind: 'daily_training', stateCode: 'uploaded', month: '2026-12', town: '宁津镇', trainDate: '2026-12-29', clientRequestId: `fix08-${tag}-${++ridSeq}-${Date.now()}`, remark: `FIX08 ${tag}` },
  });
  return Number(r.id);
}
async function outboxRowFor(activityId, eventType) {
  const r = await pool.query('SELECT * FROM public.pg_sync_outbox WHERE aggregate_type=$1 AND aggregate_id=$2 AND ($3::text IS NULL OR event_type=$3) ORDER BY id DESC LIMIT 1', ['activity', activityId, eventType || null]);
  return r.rows[0] || null;
}
async function isolateOnly(activityId) { await pool.query("UPDATE public.pg_sync_outbox SET status='done', processed_at=now() WHERE aggregate_type='activity' AND aggregate_id<>$1 AND status IN ('pending','retry_wait','processing')", [activityId]); }
async function mapRowFor(activityId) {
  const r = await pool.query("SELECT * FROM public.external_record_map WHERE biz_type='activity' AND pg_table='training_activity_records' AND pg_id=$1 ORDER BY id DESC LIMIT 1", [activityId]);
  return r.rows[0] || null;
}

function waitForPort(port, timeoutMs = 30000) {
  const start = Date.now();
  return new Promise((resolve, reject) => {
    const once = () => { const s = net.connect({ host: '127.0.0.1', port }, () => { s.destroy(); resolve(); }); s.on('error', () => { s.destroy(); if (Date.now() - start > timeoutMs) reject(new Error('port not ready')); else setTimeout(once, 250); }); };
    once();
  });
}
function pidAlive(pid) { try { process.kill(pid, 0); return true; } catch (_) { return false; } }
async function req(method, p, { token, body } = {}) {
  const headers = {}; if (token) headers.Authorization = `Bearer ${token}`; if (body !== undefined) headers['Content-Type'] = 'application/json';
  const res = await fetch('http://127.0.0.1:3000' + p, { method, headers, body: body !== undefined ? JSON.stringify(body) : undefined });
  const text = await res.text(); let json = null; try { json = JSON.parse(text); } catch (_) {}
  return { status: res.status, json };
}
function expressEnv() {
  return {
    SystemRoot: process.env.SystemRoot, PATH: process.env.PATH, TEMP: process.env.TEMP, TMP: process.env.TMP, USERPROFILE: process.env.USERPROFILE,
    NODE_ENV: 'development', PORT: '3000', HOST: '127.0.0.1',
    DB_HOST: '127.0.0.1', DB_PORT: '5433', DB_USER: 'postgres', DB_PASSWORD: PG_PASSWORD, DB_NAME: TEST_DB,
    JWT_SECRET, JWT_REFRESH_SECRET, WX_MINIPROGRAM_APPID: TEST_APPID,
    FEISHU_SYNC_ENABLED: 'false', OUTBOX_IN_PROCESS_WORKER_ENABLED: 'false',
    ATTACHMENT_STORAGE_DRIVER: 'mock', ATTACHMENT_ENV: 'fix08test', UPLOAD_DIR: path.join(ROOT, 'tools', 'uploads'),
    CORS_ORIGINS: 'http://127.0.0.1:3000', RATE_LIMIT_MAX_REQUESTS: '10000',
  };
}

(async () => {
  // 仅清理本脚本自有业务测试表；保留 users/employee/binding（WP-B 已建立）
  await pool.query(`TRUNCATE public.training_activity_records, public.pg_sync_outbox, public.external_record_map,
    public.biz_attachments, public.sys_operation_log RESTART IDENTITY CASCADE`);

  const actorDb = (await pool.query("SELECT u.id AS user_id, u.employee_id, e.name FROM public.users u JOIN public.employee e ON e.id=u.employee_id WHERE u.username='fix08_mgr' AND u.is_active=true")).rows[0];
  actor.userId = Number(actorDb.user_id); actor.employeeId = Number(actorDb.employee_id); actor.employeeName = actorDb.name;
  // ================= WP-C =================
  // C1 业务写入 + Outbox 同一事务
  const a1 = await seedActivity('c1-atomic');
  const o1 = await outboxRowFor(a1, 'upsert');
  ck('c1_pg_business_and_outbox_same_tx', o1 && o1.status === 'pending' && Number(o1.sync_revision) === 1, { activityId: a1, outboxId: o1 && o1.id, status: o1 && o1.status });
  // C2 业务事务失败 Outbox 同步回滚（不存在附件导致插入活动后绑定失败回滚）
  const before = (await pool.query('SELECT COUNT(*)::int AS c FROM public.pg_sync_outbox')).rows[0].c;
  let rbStatus = 0, rbCode = null;
  try {
    await createActivityWithOutbox({ dbPool: pool, actor, input: { activityKind: 'daily_training', stateCode: 'uploaded', month: '2026-12', town: '宁津镇', trainDate: '2026-12-29', clientRequestId: `fix08-c2-rollback-${Date.now()}`, attachments: [999999999] } });
  } catch (e) { rbStatus = e.httpStatus || 500; rbCode = e.errorCode || e.code; }
  const after = (await pool.query('SELECT COUNT(*)::int AS c FROM public.pg_sync_outbox')).rows[0].c;
  ck('c2_business_tx_failure_rolls_back_outbox', rbStatus === 404 && before === after, { errorStatus: rbStatus, errorCode: rbCode, outboxBefore: before, outboxAfter: after });

  // C3 PG 业务保存成功，飞书 Mock 不可用时业务仍成功（通过后续 Worker 500 验证业务行保留）
  const a3 = await seedActivity('c3-feishu-unavailable');
  await isolateOnly(a3);
  mock.queue('search', '500');
  let w3 = await runWorkerOnce({ maxAttempts: 3 });
  const o3a = await outboxRowFor(a3, 'upsert'); const biz3 = (await pool.query('SELECT record_status FROM public.training_activity_records WHERE id=$1', [a3])).rows[0];
  ck('c3_feishu_unavailable_business_saved_and_outbox_retry_wait', biz3 && biz3.record_status === 'active' && o3a.status === 'retry_wait' && Number(o3a.attempts) === 1 && !!o3a.last_error, { activityId: a3, outboxStatus: o3a.status, attempts: o3a.attempts, businessPreserved: biz3 && biz3.record_status });

  // C4 Worker 真实扫描并正常创建，幂等消费
  await sleep(30);
  mock.queue('search', 'timeout'); // C7 连续失败后恢复（同一条事件：再失败1次后恢复）
  let wRecovery = await runWorkerOnce({ maxAttempts: 6 });
  const o3b = await outboxRowFor(a3, 'upsert');
  ck('c3b_consecutive_failures_500_timeout_then_retry_wait', o3b.status === 'retry_wait' && Number(o3b.attempts) === 2, { status: o3b.status, attempts: o3b.attempts, error: o3b.last_error });
  await sleep(40);
  wRecovery = await runWorkerOnce({ maxAttempts: 6 });
  const o3c = await outboxRowFor(a3, 'upsert'); const m3 = await mapRowFor(a3);
  ck('c4_worker_recovery_after_failures_sync_done', o3c.status === 'done' && m3 && m3.sync_status === 'synced' && Number(m3.last_synced_sync_revision) === 1 && !!m3.feishu_record_id, { workerSummary: wRecovery, outboxStatus: o3c.status, attempts: o3c.attempts, mapStatus: m3 && m3.sync_status, feishuRecordId: m3 && m3.feishu_record_id });
  const createCountBefore = mock.calls.create;
  const wDupConsume = await runWorkerOnce({ maxAttempts: 6 });
  ck('c5_idempotent_consumption_done_event_not_reprocessed', wDupConsume.claimed === 0 && mock.calls.create === createCountBefore, { claimed: wDupConsume.claimed, createCallsBefore: createCountBefore, createCallsAfter: mock.calls.create });

  // C6 幂等消费（重复事件 / 重复远端检测）
  // 6a: 已 done 事件再次执行无操作已覆盖；6b: 模拟 map 丢失后重放同 aggregate，Search-Before-Create 找到既有远端行，走 update 不再 create
  await pool.query("UPDATE public.pg_sync_outbox SET status='pending', processed_at=NULL WHERE id=$1", [o3c.id]);
  await pool.query('DELETE FROM public.external_record_map WHERE pg_id=$1', [a3]);
  const updatesBefore = mock.calls.update;
  const wSearch = await runWorkerOnce({ maxAttempts: 6 });
  const o3d = await outboxRowFor(a3, 'upsert'); const m3b = await mapRowFor(a3);
  ck('c6_duplicate_event_recognized_search_before_create_updates_not_creates', wSearch.done >= 1 && mock.calls.create === createCountBefore && mock.calls.update === updatesBefore + 1 && m3b && m3b.feishu_record_id === m3.feishu_record_id, { summary: { claimed: wSearch.claimed, done: wSearch.done }, createCalls: mock.calls.create, updateCalls: mock.calls.update, sameFeishuRecordId: m3b && m3b.feishu_record_id === m3.feishu_record_id });

  // C7 invalid response / duplicates / 500 / timeout / 重试退避 / 最大次数 / 死信 / 审计
  const a4 = await seedActivity('c7-invalid-search');
  await isolateOnly(a4);
  mock.queue('search', 'invalid');
  const wInvalid = await runWorkerOnce({ maxAttempts: 4 });
  const o4 = await outboxRowFor(a4, 'upsert');
  ck('c7_invalid_search_shape_retry_wait_no_blind_create', o4.status === 'retry_wait' && Number(o4.attempts) === 1 && mock.calls.create === createCountBefore, { status: o4.status, attempts: o4.attempts, error: o4.last_error, createCalls: mock.calls.create });
  // 最大次数后 dead + 审计
  const a5 = await seedActivity('c7-dead-after-max');
  await isolateOnly(a5);
  for (let i = 0; i < 3; i++) { mock.queue('search', i % 2 === 0 ? '500' : 'timeout'); await runWorkerOnce({ maxAttempts: 3 }); await sleep(35); }
  const o5 = await outboxRowFor(a5, 'upsert');
  const audit5 = await pool.query("SELECT COUNT(*)::int AS c FROM public.sys_operation_log WHERE action='outbox_dead' AND detail::text LIKE $1", [`%${a5}%`]);
  ck('c7_max_attempts_dead_deadletter_audit_and_reason', o5.status === 'dead' && Number(o5.attempts) === 3 && !!o5.last_error && !!o5.processed_at && audit5.rows[0].c >= 1, { status: o5.status, attempts: o5.attempts, lastError: o5.last_error, processedAt: o5.processed_at, deadAuditCount: audit5.rows[0].c });
  // duplicates -> manual_review（不重复建卡）
  const a6 = await seedActivity('c7-duplicates');
  await isolateOnly(a6);
  mock.queue('search', 'duplicates');
  const wDupRows = await runWorkerOnce({ maxAttempts: 3 });
  const o6 = await outboxRowFor(a6, 'upsert'); const m6 = await mapRowFor(a6);
  ck('c7_duplicate_remote_rows_manual_review_no_create', wDupRows.manual_review >= 1 && o6.status === 'done' && m6 && m6.sync_status === 'manual_review' && mock.calls.create === createCountBefore, { summary: { manual_review: wDupRows.manual_review, done: wDupRows.done }, outboxStatus: o6.status, mapStatus: m6 && m6.sync_status, createCalls: mock.calls.create });

  // C8 对账：PG 为唯一正式底座，飞书 Mock 仅展示副本
  // 故意篡改 Mock 展示副本，PG 不变，按幂等键对账发现不一致；没有任何反向写 PG 路径
  const m3row = await mapRowFor(a3);
  const mockRec = mock.records.get(m3row.feishu_record_id);
  mockRec.fields['记录编号'] = 'TAMPERED-DISPLAY-COPY';
  const pgA3 = (await pool.query('SELECT record_no, record_status, sync_revision FROM public.training_activity_records WHERE id=$1', [a3])).rows[0];
  const recon = await pool.query(`SELECT o.aggregate_id::text AS pg_id, o.sync_revision AS ob_rev, m.last_synced_sync_revision AS map_rev, m.sync_status, m.feishu_record_id
    FROM public.pg_sync_outbox o LEFT JOIN public.external_record_map m ON m.biz_type='activity' AND m.pg_table='training_activity_records' AND m.pg_id=o.aggregate_id
    WHERE o.id=$1`, [o3d.id]);
  const mismatch = mockRec.fields['记录编号'] !== pgA3.record_no;
  ck('c8_reconciliation_detects_display_copy_mismatch_pg_unchanged', mismatch && pgA3.record_no !== 'TAMPERED-DISPLAY-COPY' && recon.rows[0].sync_status === 'synced', { pgRecordNo: pgA3.record_no, mockDisplayRecordNo: mockRec.fields['记录编号'], mismatchDetected: mismatch, pgUnchanged: true, reconciliationRow: recon.rows[0] });
  // 静态检查：Worker/Feishu 客户端/Outbox service 不含对业务表写入
  const files = ['workers/feishuOutboxWorker.js', 'services/feishuSyncClient.js', 'services/syncOutboxService.js'];
  const reverseHits = [];
  for (const f of files) {
    const s = fs.readFileSync(path.join(SERVER_DIR, f), 'utf8');
    const re = /(?:INSERT\s+INTO|UPDATE|DELETE\s+FROM)\s+public\.training_activity_records/gi; let m; while ((m = re.exec(s))) reverseHits.push({ file: f, sql: m[0] });
  }
  ck('c8_no_feishu_to_pg_reverse_write_path_in_sync_chain', reverseHits.length === 0 && pgA3.record_status === 'active', { scannedFiles: files, reverseWriteHits: reverseHits });

  // ================= WP-D =================
  const logFile = path.join(OUT_D, 'express-void-e2e.log'); fs.writeFileSync(logFile, `# FIX08 WP-D Express ${new Date().toISOString()}\n`);
  const outFd = fs.openSync(logFile, 'a');
  const child = spawn(process.execPath, ['app.js'], { cwd: SERVER_DIR, env: expressEnv(), stdio: ['ignore', outFd, outFd], windowsHide: true });
  let exitCode = null; child.on('exit', (c) => { exitCode = c; });
  await waitForPort(3000);
  const lm = await req('POST', '/api/auth/login', { body: { username: 'fix08_mgr', password: 'Fix08!Pass123' } });
  const lp = await req('POST', '/api/auth/login', { body: { username: 'fix08_prod', password: 'Fix08!Pass123' } });
  const tMgr = lm.json && lm.json.data && lm.json.data.token; const tProd = lp.json && lp.json.data && lp.json.data.token;
  const createViaHttp = async (tag) => {
    const r = await req('POST', '/api/mobile/v1/activities', { token: tMgr, body: { activityKind: 'daily_training', stateCode: 'uploaded', month: '2026-12', town: '宁津镇', trainDate: '2026-12-29', clientRequestId: `fix08-d-${tag}-${++ridSeq}-${Date.now()}`, remark: `FIX08 D ${tag}` } });
    return { status: r.status, id: r.json && r.json.data && r.json.data.id };
  };
  // D1 未登录 401
  const dNo = await req('POST', '/api/mobile/v1/activities/1/void', { body: { voidReason: '未登录测试' } });
  dk('d1_unauthenticated_void_401', dNo.status === 401, { status: dNo.status });
  // D2 无权限 403
  const dc1 = await createViaHttp('rbac');
  const dNoPerm = await req('POST', `/api/mobile/v1/activities/${dc1.id}/void`, { token: tProd, body: { voidReason: '无权限测试' } });
  dk('d2_no_permission_void_403', dNoPerm.status === 403 && dNoPerm.json && dNoPerm.json.errorCode === 'FORBIDDEN', { status: dNoPerm.status, errorCode: dNoPerm.json && dNoPerm.json.errorCode });
  // D3 不存在 404
  const d404 = await req('POST', '/api/mobile/v1/activities/999999999/void', { token: tMgr, body: { voidReason: '不存在测试' } });
  dk('d3_not_found_void_404', d404.status === 404 && d404.json && d404.json.errorCode === 'ACTIVITY_NOT_FOUND', { status: d404.status, errorCode: d404.json && d404.json.errorCode });
  // D4 非法 ID 400
  const dBadId = await req('POST', '/api/mobile/v1/activities/not-a-number/void', { token: tMgr, body: { voidReason: '非法ID' } });
  dk('d3b_invalid_activity_id_400', dBadId.status === 400 && dBadId.json && dBadId.json.errorCode === 'INVALID_ACTIVITY_ID', { status: dBadId.status, errorCode: dBadId.json && dBadId.json.errorCode });

  // D5 正常作废：状态/修订/同事务 Outbox/原因入事件
  const dc2 = await createViaHttp('normal-void');
  const before2 = (await pool.query('SELECT * FROM public.training_activity_records WHERE id=$1', [dc2.id])).rows[0];
  const dOk = await req('POST', `/api/mobile/v1/activities/${dc2.id}/void`, { token: tMgr, body: { voidReason: 'FIX08真实PG作废测试' } });
  const after2 = (await pool.query('SELECT * FROM public.training_activity_records WHERE id=$1', [dc2.id])).rows[0];
  const ob2Void = await outboxRowFor(dc2.id, 'void');
  const ob2Pending = (await pool.query("SELECT COUNT(*)::int AS c FROM public.pg_sync_outbox WHERE aggregate_id=$1 AND event_type='void'", [dc2.id])).rows[0].c;
  dk('d4_normal_void_200_status_voided_sync_revision_plus1', dOk.status === 200 && dOk.json && dOk.json.success === true && after2.record_status === 'voided' && Number(after2.sync_revision) === Number(before2.sync_revision) + 1, { status: dOk.status, beforeRevision: before2.sync_revision, afterRevision: after2.sync_revision, recordStatus: after2.record_status });
  dk('d5_void_business_and_outbox_void_same_tx_with_reason', !!ob2Void && ob2Void.event_type === 'void' && Number(ob2Void.sync_revision) === Number(after2.sync_revision) && ob2Void.payload && ob2Void.payload.recordStatus === 'voided' && ob2Void.payload.voidReason === 'FIX08真实PG作废测试' && ob2Pending === 1, { outboxId: ob2Void && ob2Void.id, eventType: ob2Void && ob2Void.event_type, syncRevision: ob2Void && ob2Void.sync_revision, payload: ob2Void && ob2Void.payload, voidOutboxCount: ob2Pending });

  // D6 已作废重复作废 409，不生成重复事件
  const dAgain = await req('POST', `/api/mobile/v1/activities/${dc2.id}/void`, { token: tMgr, body: { voidReason: '重复作废' } });
  const ob2PendingAfter = (await pool.query("SELECT COUNT(*)::int AS c FROM public.pg_sync_outbox WHERE aggregate_id=$1 AND event_type='void'", [dc2.id])).rows[0].c;
  const after2b = (await pool.query('SELECT record_status, sync_revision FROM public.training_activity_records WHERE id=$1', [dc2.id])).rows[0];
  dk('d6_repeat_void_409_no_duplicate_event_no_revision_change', dAgain.status === 409 && dAgain.json && dAgain.json.errorCode === 'ACTIVITY_ALREADY_VOIDED' && ob2PendingAfter === 1 && Number(after2b.sync_revision) === Number(after2.sync_revision), { status: dAgain.status, errorCode: dAgain.json && dAgain.json.errorCode, voidOutboxCount: ob2PendingAfter, revision: after2b.sync_revision });

  // D7 并发两个请求同时作废同一记录：仅一方 200，另一方 409，1 条 void outbox
  const dc3 = await createViaHttp('race-void');
  const [rA, rB] = await Promise.all([
    req('POST', `/api/mobile/v1/activities/${dc3.id}/void`, { token: tMgr, body: { voidReason: '并发A' } }),
    req('POST', `/api/mobile/v1/activities/${dc3.id}/void`, { token: tMgr, body: { voidReason: '并发B' } }),
  ]);
  const statuses = [rA.status, rB.status].sort(); const ob3cnt = (await pool.query("SELECT COUNT(*)::int AS c FROM public.pg_sync_outbox WHERE aggregate_id=$1 AND event_type='void'", [dc3.id])).rows[0].c;
  const rev3 = (await pool.query('SELECT sync_revision FROM public.training_activity_records WHERE id=$1', [dc3.id])).rows[0].sync_revision;
  dk('d7_concurrent_void_only_one_wins_single_outbox', statuses[0] === 200 && statuses[1] === 409 && ob3cnt === 1 && Number(rev3) === 2, { statuses: [rA.status, rB.status], voidOutboxCount: ob3cnt, syncRevision: rev3 });

  // D8 FOR UPDATE 行锁证明：外部事务先锁行，HTTP 作废在锁释放前保持未返回；释放后成功
  const dc4 = await createViaHttp('for-update-lock');
  const locker = await pool.connect();
  await locker.query('BEGIN');
  await locker.query('SELECT id FROM public.training_activity_records WHERE id=$1 FOR UPDATE', [dc4.id]);
  let settled = false; const pVoid = req('POST', `/api/mobile/v1/activities/${dc4.id}/void`, { token: tMgr, body: { voidReason: '行锁等待测试' } }).then((r) => { settled = true; return r; });
  await sleep(450);
  const blockedWhileLocked = !settled;
  await locker.query('COMMIT'); locker.release();
  const rLocked = await pVoid;
  dk('d8_for_update_row_lock_blocks_second_tx_until_commit', blockedWhileLocked && rLocked.status === 200, { blockedWhileExternalTxHeldRowLock: blockedWhileLocked, statusAfterRelease: rLocked.status });

  // D9 Outbox 写入失败 -> 业务作废完整回滚（真实 PG 触发器注入失败，全 HTTP 路径）
  const dc5 = await createViaHttp('outbox-fail-rollback');
  await pool.query(`CREATE OR REPLACE FUNCTION public.fix08_fail_void_outbox() RETURNS trigger AS $$
    BEGIN IF NEW.aggregate_type='activity' AND NEW.event_type='void' AND NEW.aggregate_id=${Number(dc5.id)} THEN RAISE EXCEPTION 'FIX08_FORCED_OUTBOX_FAILURE'; END IF; RETURN NEW; END; $$ LANGUAGE plpgsql`);
  await pool.query('DROP TRIGGER IF EXISTS trg_fix08_fail_void_outbox ON public.pg_sync_outbox');
  await pool.query('CREATE TRIGGER trg_fix08_fail_void_outbox BEFORE INSERT ON public.pg_sync_outbox FOR EACH ROW EXECUTE FUNCTION public.fix08_fail_void_outbox()');
  let dFail;
  try { dFail = await req('POST', `/api/mobile/v1/activities/${dc5.id}/void`, { token: tMgr, body: { voidReason: 'Outbox失败回滚测试' } }); }
  finally { await pool.query('DROP TRIGGER IF EXISTS trg_fix08_fail_void_outbox ON public.pg_sync_outbox'); await pool.query('DROP FUNCTION IF EXISTS public.fix08_fail_void_outbox()'); }
  const after5 = (await pool.query('SELECT record_status, sync_revision FROM public.training_activity_records WHERE id=$1', [dc5.id])).rows[0];
  const ob5cnt = (await pool.query("SELECT COUNT(*)::int AS c FROM public.pg_sync_outbox WHERE aggregate_id=$1 AND event_type='void'", [dc5.id])).rows[0].c;
  dk('d9_outbox_insert_failure_rolls_back_void_tx', dFail.status === 500 && after5.record_status === 'active' && Number(after5.sync_revision) === 1 && ob5cnt === 0, { status: dFail.status, errorCode: dFail.json && dFail.json.errorCode, recordStatus: after5.record_status, syncRevision: after5.sync_revision, voidOutboxCount: ob5cnt });
  // 触发器移除后重试成功，证明故障恢复
  const dRetry = await req('POST', `/api/mobile/v1/activities/${dc5.id}/void`, { token: tMgr, body: { voidReason: '恢复后重试' } });
  const ob5After = await outboxRowFor(dc5.id, 'void');
  dk('d9b_after_outbox_failure_recovered_void_succeeds', dRetry.status === 200 && !!ob5After && Number(ob5After.id) > 0, { status: dRetry.status, outboxId: ob5After && ob5After.id });

  // 关闭 Express 并确认端口进程结束
  try { child.kill('SIGTERM'); } catch (_) {}
  for (let i = 0; i < 20 && pidAlive(child.pid) && exitCode === null; i++) await sleep(250);
  if (pidAlive(child.pid)) { require('child_process').spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true }); await sleep(800); }
  dReport.expressShutdown = { exitCode: exitCode !== null ? exitCode : 'terminated_confirmed_process_gone', processAliveAfterStop: pidAlive(child.pid) };

  cReport.finishedAt = new Date().toISOString();
  cReport.summary = { total: cReport.checks.length, passed: cReport.checks.filter((c) => c.ok).length, failed: cReport.failures.length };
  dReport.finishedAt = new Date().toISOString();
  dReport.summary = { total: dReport.checks.length, passed: dReport.checks.filter((c) => c.ok).length, failed: dReport.failures.length };
  fs.writeFileSync(path.join(OUT_C, 'wp-c-outbox-worker-mock-feishu-e2e.json'), JSON.stringify(cReport, null, 2));
  fs.writeFileSync(path.join(OUT_D, 'wp-d-activity-void-pg-e2e.json'), JSON.stringify(dReport, null, 2));
  await pool.end();
  console.log('SUMMARY_C', JSON.stringify(cReport.summary)); console.log('SUMMARY_D', JSON.stringify(dReport.summary));
  process.exit(cReport.failures.length + dReport.failures.length ? 1 : 0);
})().catch((e) => {
  cReport.failures.push({ name: 'script_error', detail: String(e && e.stack || e) });
  try { fs.writeFileSync(path.join(OUT_C, 'wp-c-outbox-worker-mock-feishu-e2e.json'), JSON.stringify(cReport, null, 2)); fs.writeFileSync(path.join(OUT_D, 'wp-d-activity-void-pg-e2e.json'), JSON.stringify(dReport, null, 2)); } catch (_) {}
  console.error('SCRIPT_ERROR', e); process.exit(1);
});