'use strict';
/**
 * FIX02 WP-F: real PostgreSQL + local HTTP mock Feishu end-to-end verification.
 * No external network, no real Feishu credentials, no production endpoints.
 *
 * Usage:
 *   DB_HOST=127.0.0.1 DB_PORT=55432 DB_USER=postgres DB_NAME=test_hse_fix02_outbox \
 *   node server/scripts/fix02-outbox-http-e2e.cjs --report <json-path>
 */
const fs = require('fs');
const http = require('http');
const { Pool } = require('pg');
const { createFeishuOutboxWorker, replayOutboxEvents } = require('../workers/feishuOutboxWorker');

const APP_TOKEN = 'app_local_fix02_mock';
const TABLE_ID = 'tbl_local_fix02_mock';
const TARGET_KEY = `${APP_TOKEN}:${TABLE_ID}`;
const SEARCH_FIELD = '幂等键';

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i += 1) if (argv[i] === '--report') out.report = argv[i + 1];
  return out;
}

function assertSafeEnv() {
  const dbName = process.env.DB_NAME || process.env.MIGRATION_DB_NAME;
  if (!/^(test_[a-zA-Z0-9_]+)$/.test(dbName || '')) throw new Error(`拒绝在非测试库运行 E2E: ${JSON.stringify(dbName)}`);
  const port = Number(process.env.DB_PORT || 55432);
  if (!Number.isInteger(port) || port === 5432 || port < 1024 || port > 65535) throw new Error('必须使用非 5432 隔离测试端口');
  return dbName;
}

function createMockFeishuServer(log) {
  const state = {
    mode: 'ok',
    records: new Map(),
    requests: [],
    seq: 0,
    counts: { search: 0, create: 0, update: 0, httpErrors500: 0, timeouts: 0, resets: 0, httpRequests: 0 },
  };
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      state.counts.httpRequests += 1;
      let body = {};
      try { body = raw ? JSON.parse(raw) : {}; } catch (_) { body = {}; }
      const entry = { at: new Date().toISOString(), method: req.method, url: req.url, mode: state.mode, body: { appToken: body.appToken, tableId: body.tableId, fieldName: body.fieldName, value: body.value, recordId: body.recordId } };
      state.requests.push(entry);
      log(`[mock-http] ${req.method} ${req.url} mode=${state.mode} field=${body.fieldName || ''} value=${body.value || ''} recordId=${body.recordId || ''}`);
      if (state.mode === '500') {
        state.counts.httpErrors500 += 1;
        res.writeHead(500, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ code: 500, msg: 'mock upstream 500' }));
        return;
      }
      if (state.mode === 'reset') {
        state.counts.resets += 1;
        req.socket.destroy();
        return;
      }
      if (state.mode === 'timeout') {
        state.counts.timeouts += 1;
        const timer = setTimeout(() => {
          if (!res.writableEnded && !res.destroyed) {
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ code: 0 }));
          }
        }, 800);
        req.on('close', () => clearTimeout(timer));
        return;
      }
      if (req.url === '/search') {
        state.counts.search += 1;
        const items = [];
        for (const [recordId, rec] of state.records.entries()) {
          if (String(rec.fields[body.fieldName]) === String(body.value)) items.push({ record_id: recordId, fields: rec.fields });
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ items }));
        return;
      }
      if (req.url === '/create') {
        state.counts.create += 1;
        state.seq += 1;
        const recordId = `rec_fix02_${String(state.seq).padStart(4, '0')}`;
        state.records.set(recordId, { fields: body.fields || {}, createdAt: new Date().toISOString() });
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ recordId }));
        return;
      }
      if (req.url === '/update') {
        state.counts.update += 1;
        const rec = state.records.get(body.recordId);
        if (!rec) {
          res.writeHead(404, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ code: 404, msg: 'not found' }));
          return;
        }
        rec.fields = { ...rec.fields, ...(body.fields || {}) };
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true, recordId: body.recordId }));
        return;
      }
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ msg: 'unknown mock endpoint' }));
    });
  });
  return { server, state };
}

function createHttpFeishuClient(baseUrl, requestTimeoutMs = 120) {
  async function call(path, payload) {
    const res = await fetch(`${baseUrl}${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(requestTimeoutMs),
    });
    if (!res.ok) {
      const err = new Error(`mock feishu HTTP ${res.status}`);
      err.status = res.status;
      err.httpStatus = res.status;
      throw err;
    }
    return res.json();
  }
  return {
    async searchRecords({ appToken, tableId, fieldName, value }) {
      return call('/search', { appToken, tableId, fieldName, value });
    },
    async createRecord({ appToken, tableId, fields }) {
      return call('/create', { appToken, tableId, fields });
    },
    async updateRecord({ appToken, tableId, recordId, fields }) {
      return call('/update', { appToken, tableId, recordId, fields });
    },
  };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const dbName = assertSafeEnv();
  const report = {
    startedAt: new Date().toISOString(),
    database: dbName,
    mode: 'real local PostgreSQL + local HTTP mock server (no external network)',
    steps: [],
    checks: [],
    httpRequests: [],
    sqlTrace: [],
  };
  const check = (name, condition, detail) => {
    const item = { name, pass: Boolean(condition), detail: detail === undefined ? null : detail };
    report.checks.push(item);
    console.log(`${condition ? 'PASS' : 'FAIL'} ${name}${detail !== undefined ? ' ' + JSON.stringify(detail) : ''}`);
    if (!condition) throw new Error(`CHECK_FAILED: ${name}`);
  };
  const pool = new Pool({ host: process.env.DB_HOST || '127.0.0.1', port: Number(process.env.DB_PORT || 55432), user: process.env.DB_USER || 'postgres', database: dbName, max: 5 });
  const mock = createMockFeishuServer((line) => console.log(line));
  await new Promise((resolve) => mock.server.listen(0, '127.0.0.1', resolve));
  const port = mock.server.address().port;
  const baseUrl = `http://127.0.0.1:${port}`;
  report.mockBaseUrl = baseUrl;
  const feishuClient = createHttpFeishuClient(baseUrl, 120);
  const workerIdPrefix = 'fix02-e2e-worker';
  let workerSeq = 0;
  const makeWorker = (extra = {}) => createFeishuOutboxWorker({
    dbPool: pool,
    feishuClient,
    workerId: `${workerIdPrefix}-${++workerSeq}`,
    envMode: 'test',
    allowedTargets: [TARGET_KEY],
    targetMap: { hazard: { appToken: APP_TOKEN, tableId: TABLE_ID, searchField: SEARCH_FIELD } },
    leaseMs: 1000,
    batchSize: 5,
    maxAttempts: 3,
    baseBackoffMs: 100,
    maxBackoffMs: 400,
    jitterMs: 0,
    random: () => 0,
    advisoryLock: 'none',
    resolveOutboxFields: async (target, outboxRow, ctx) => ({
      ok: true,
      fields: {
        [SEARCH_FIELD]: target.searchValue,
        '描述': ctx.aggregateRow.description,
        '状态': ctx.aggregateRow.status,
      },
    }),
    ...extra,
  });

  async function insertHazardAndOutbox(label, { failOutboxInsert = false } = {}) {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const h = await client.query(
        `INSERT INTO public.hazards (description, status, created_at, updated_at, sync_revision, rectify_photos, ai_fill)
         VALUES ($1, 'open', now(), now(), 1, '[]'::jsonb, '{}'::jsonb) RETURNING id`,
        [label]
      );
      const hazardId = h.rows[0].id;
      let outboxId = null;
      if (failOutboxInsert) {
        await client.query(
          `INSERT INTO public.pg_sync_outbox (aggregate_type, aggregate_id, sync_revision, event_type, payload)
           VALUES ($1, $2, 1, 'upsert', '{"source":"fix02_e2e"}'::jsonb)`,
          ['x'.repeat(80), hazardId]
        );
      } else {
        const o = await client.query(
          `INSERT INTO public.pg_sync_outbox (aggregate_type, aggregate_id, sync_revision, event_type, payload)
           VALUES ('hazard', $1, 1, 'upsert', '{"source":"fix02_e2e"}'::jsonb) RETURNING id`,
          [hazardId]
        );
        outboxId = o.rows[0].id;
      }
      await client.query('COMMIT');
      return { hazardId, outboxId };
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  }
  async function outboxRow(id) {
    return (await pool.query('SELECT id,status,attempts,next_retry_at,last_error,locked_by,reclaim_count,processed_at FROM public.pg_sync_outbox WHERE id=$1', [id])).rows[0];
  }
  async function mapRows() {
    return (await pool.query("SELECT biz_type,pg_table,pg_id,feishu_record_id,last_synced_sync_revision,sync_hash,sync_status,last_error FROM public.external_record_map ORDER BY id")).rows;
  }
  async function sleep(ms) { await new Promise((r) => setTimeout(r, ms)); }

  try {
    // Clean only synthetic E2E rows in this dedicated test DB.
    await pool.query("DELETE FROM public.external_record_map WHERE biz_type='hazard'");
    await pool.query("DELETE FROM public.pg_sync_outbox WHERE aggregate_type='hazard'");
    await pool.query("DELETE FROM public.sys_operation_log WHERE module IN ('outbox','hazard') OR action IN ('outbox_dead','outbox_replay')");
    await pool.query("DELETE FROM public.hazards WHERE description LIKE 'FIX02-E2E-%'");

    // 1) Atomic PG transaction: hazard row + outbox row commit together.
    const e1 = await insertHazardAndOutbox('FIX02-E2E-SUCCESS');
    const both = await pool.query('SELECT (SELECT count(*) FROM public.hazards WHERE id=$1)::int AS h, (SELECT count(*) FROM public.pg_sync_outbox WHERE id=$2)::int AS o', [e1.hazardId, e1.outboxId]);
    check('atomic_pg_business_and_outbox_visible_after_commit', both.rows[0].h === 1 && both.rows[0].o === 1, both.rows[0]);
    report.steps.push({ step: 'atomic_commit', eventId: e1.outboxId, hazardId: e1.hazardId });

    // 2) Success path: worker -> local HTTP search 0 -> create -> outbox done + map synced.
    mock.state.mode = 'ok';
    let summary = await makeWorker().runOnce();
    let r1 = await outboxRow(e1.outboxId);
    let maps = await mapRows();
    check('success_outbox_done', r1.status === 'done' && r1.attempts === 1, { status: r1.status, attempts: r1.attempts, summary });
    check('success_map_synced_with_record_id', maps.length === 1 && maps[0].sync_status === 'synced' && /^rec_fix02_/.test(maps[0].feishu_record_id || ''), maps[0]);
    check('success_mock_remote_record_created_once', mock.state.records.size === 1 && mock.state.counts.create === 1, { remote: mock.state.records.size, counts: mock.state.counts });
    report.steps.push({ step: 'success', eventId: e1.outboxId, outbox: r1, map: maps[0], summary });

    // 3) Duplicate consumption of the SAME outbox must not create a second remote record.
    await pool.query("UPDATE public.pg_sync_outbox SET status='pending', attempts=0, next_retry_at=now(), processed_at=NULL, locked_at=NULL, locked_by=NULL, last_error=NULL WHERE id=$1", [e1.outboxId]);
    summary = await makeWorker().runOnce();
    r1 = await outboxRow(e1.outboxId);
    maps = await mapRows();
    check('duplicate_consumption_no_duplicate_remote_create', mock.state.records.size === 1 && mock.state.counts.create === 1 && r1.status === 'done', { remote: mock.state.records.size, creates: mock.state.counts.create, summary, status: r1.status });
    report.steps.push({ step: 'duplicate_consumption', eventId: e1.outboxId, summary, remoteRecords: mock.state.records.size });

    // 4) Feishu HTTP unavailable (500) does NOT roll back already committed PG business data.
    mock.state.mode = '500';
    const e2 = await insertHazardAndOutbox('FIX02-E2E-RETRY-DEAD-REPLAY');
    const pg2 = await pool.query('SELECT (SELECT count(*) FROM public.hazards WHERE id=$1)::int AS h, (SELECT count(*) FROM public.pg_sync_outbox WHERE id=$2)::int AS o', [e2.hazardId, e2.outboxId]);
    check('feishu_down_pg_business_write_committed', pg2.rows[0].h === 1 && pg2.rows[0].o === 1, pg2.rows[0]);
    summary = await makeWorker().runOnce();
    let r2 = await outboxRow(e2.outboxId);
    const backoff1 = r2.next_retry_at ? new Date(r2.next_retry_at).getTime() - Date.now() : 0;
    check('http_500_retry_wait_attempt_1', r2.status === 'retry_wait' && r2.attempts === 1 && /HTTP 500/.test(r2.last_error || '') && backoff1 > 0, { status: r2.status, attempts: r2.attempts, last_error: r2.last_error, backoffMsRemaining: backoff1 });
    const pg2After = await pool.query('SELECT count(*)::int AS n FROM public.hazards WHERE id=$1', [e2.hazardId]);
    check('sync_failure_does_not_rollback_pg_business_row', pg2After.rows[0].n === 1, pg2After.rows[0]);
    report.steps.push({ step: 'http_500', eventId: e2.outboxId, outbox: r2, summary });

    // 5) Timeout -> attempts 2 retry_wait, with larger backoff (exponential).
    await sleep(180);
    mock.state.mode = 'timeout';
    summary = await makeWorker().runOnce();
    r2 = await outboxRow(e2.outboxId);
    const backoff2 = r2.next_retry_at ? new Date(r2.next_retry_at).getTime() - Date.now() : 0;
    check('http_timeout_retry_wait_attempt_2', r2.status === 'retry_wait' && r2.attempts === 2 && backoff2 > backoff1, { status: r2.status, attempts: r2.attempts, last_error: r2.last_error, backoffMsRemaining: backoff2, priorBackoff: backoff1 });
    report.steps.push({ step: 'http_timeout', eventId: e2.outboxId, outbox: r2, summary });

    // 6) Connection reset -> reaches maxAttempts=3 -> dead + audit log.
    await sleep(360);
    mock.state.mode = 'reset';
    summary = await makeWorker().runOnce();
    r2 = await outboxRow(e2.outboxId);
    check('connection_reset_reaches_max_attempts_dead', r2.status === 'dead' && r2.attempts === 3 && /超过最大自动尝试次数/.test(r2.last_error || ''), { status: r2.status, attempts: r2.attempts, last_error: r2.last_error, summary });
    const deadAudit = await pool.query("SELECT count(*)::int AS n FROM public.sys_operation_log WHERE module='outbox' AND action='outbox_dead' AND detail::text LIKE $1", [`%${e2.outboxId}%`]);
    check('dead_letter_audit_written', deadAudit.rows[0].n >= 1, deadAudit.rows[0]);
    report.steps.push({ step: 'connection_reset_dead', eventId: e2.outboxId, outbox: r2, summary });

    // 7) Fix mock service and manually replay dead event -> pending -> worker success.
    mock.state.mode = 'ok';
    const replayRes = await replayOutboxEvents({ dbPool: pool, ids: [e2.outboxId], actorUserId: 0, mode: 'retry', dryRun: false });
    const replayAudit = await pool.query("SELECT count(*)::int AS n FROM public.sys_operation_log WHERE module='outbox' AND action='outbox_replay' AND detail::text LIKE $1", [`%${e2.outboxId}%`]);
    check('dead_letter_replay_audited', replayRes.replayed === 1 && replayAudit.rows[0].n >= 1, { replayRes, audit: replayAudit.rows[0] });
    summary = await makeWorker().runOnce();
    r2 = await outboxRow(e2.outboxId);
    check('dead_letter_replay_success_done', r2.status === 'done' && mock.state.records.size === 2, { status: r2.status, remoteRecords: mock.state.records.size, summary });
    report.steps.push({ step: 'dead_replay_success', eventId: e2.outboxId, replayRes, outbox: r2, summary });

    // 8) Worker crash/restart: stale processing lease reclaimed and completed, no duplicate remote create.
    const e3 = await insertHazardAndOutbox('FIX02-E2E-CRASH-RECLAIM');
    await pool.query("UPDATE public.pg_sync_outbox SET status='processing', attempts=1, locked_by='crashed-worker', locked_at=now() - interval '10 seconds' WHERE id=$1", [e3.outboxId]);
    summary = await makeWorker().runOnce();
    const r3 = await outboxRow(e3.outboxId);
    check('crash_restart_reclaims_stale_processing_and_completes', r3.status === 'done' && Number(r3.reclaim_count) >= 1 && mock.state.records.size === 3, { status: r3.status, reclaim_count: r3.reclaim_count, attempts: r3.attempts, remoteRecords: mock.state.records.size, summary });
    report.steps.push({ step: 'crash_restart_reclaim', eventId: e3.outboxId, outbox: r3, summary });

    // 9) Transaction failure rollback: if outbox insert fails, business insert rolls back too (no memory fake success).
    let rollbackThrew = false;
    try { await insertHazardAndOutbox('FIX02-E2E-ROLLBACK', { failOutboxInsert: true }); } catch (_) { rollbackThrew = true; }
    const noHazard = await pool.query("SELECT count(*)::int AS n FROM public.hazards WHERE description='FIX02-E2E-ROLLBACK'");
    check('outbox_insert_failure_rolls_back_business_insert', rollbackThrew && noHazard.rows[0].n === 0, { rollbackThrew, remaining: noHazard.rows[0].n });

    // 10) Final row-level reconciliation.
    const recon = {
      hazards: Number((await pool.query("SELECT count(*)::int AS n FROM public.hazards WHERE description LIKE 'FIX02-E2E-%'")).rows[0].n),
      outbox: (await pool.query("SELECT status, count(*)::int AS n FROM public.pg_sync_outbox WHERE aggregate_type='hazard' GROUP BY status ORDER BY status")).rows,
      maps: (await pool.query("SELECT sync_status, count(*)::int AS n, count(DISTINCT feishu_record_id)::int AS distinct_remote FROM public.external_record_map WHERE biz_type='hazard' GROUP BY sync_status")).rows,
      remoteRecords: mock.state.records.size,
      distinctRemoteIdsInMap: Number((await pool.query("SELECT count(DISTINCT feishu_record_id)::int AS n FROM public.external_record_map WHERE biz_type='hazard' AND feishu_record_id IS NOT NULL")).rows[0].n),
      deadAuditCount: deadAudit.rows[0].n,
      replayAuditCount: replayAudit.rows[0].n,
      mockCounts: mock.state.counts,
    };
    check('final_reconciliation_all_synced_no_duplicate_remote', recon.hazards === 3 && recon.outbox.length === 1 && recon.outbox[0].status === 'done' && recon.outbox[0].n === 3 && recon.remoteRecords === 3 && recon.distinctRemoteIdsInMap === 3 && recon.mockCounts.create === 3, recon);
    report.reconciliation = recon;
    report.httpRequests = mock.state.requests;
    report.finishedAt = new Date().toISOString();
    report.allPass = report.checks.every((c) => c.pass);
    if (args.report) fs.writeFileSync(args.report, JSON.stringify(report, null, 2) + '\n', 'utf8');
    console.log(`FIX02_HTTP_E2E_ALL_PASS=${report.allPass} checks=${report.checks.length} report=${args.report || ''}`);
  } finally {
    await new Promise((resolve) => mock.server.close(resolve));
    await pool.end();
  }
}

main().catch((err) => { console.error(err && err.stack ? err.stack : err); process.exit(1); });
