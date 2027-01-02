'use strict';

/**
 * FIX06-ACCEPTANCE-01：真实隔离 PostgreSQL 专项验证。
 *
 * 运行前置：
 *   - 目标库必须是 test_* 或 *_test，端口必须显式为隔离端口（默认 55433）；
 *   - 功能库已执行 001/005..011 迁移；
 *   - 可选 ACC_MISSING_DB：缺少 hazard_versions 的隔离库（验证缺表 fail-closed）；
 *   - 可选 ACC_BAD_DB：hazard_versions 结构不兼容的隔离库（验证结构不兼容 fail-closed）。
 *
 * 用法：
 *   ACC_DB_NAME=test_hse_fix06_acc01_func ACC_MISSING_DB=test_hse_fix06_acc01_missing \
 *   ACC_BAD_DB=test_hse_fix06_acc01_bad ACC_OUT=...json \
 *   node server/scripts/fix06-acceptance01-pg-verify.cjs
 */

const fs = require('fs');
const path = require('path');
const { Pool } = require('pg');
const ops = require('../services/mobileV1OpsService');
const { insertHazardVersion } = require('../services/hazardVersionStore');

const DB_HOST = process.env.DB_HOST || '127.0.0.1';
const DB_PORT = Number(process.env.DB_PORT || 55433);
const DB_USER = process.env.DB_USER || 'postgres';
const DB_NAME = process.env.ACC_DB_NAME || 'test_hse_fix06_acc01_func';
const MISSING_DB = process.env.ACC_MISSING_DB || '';
const BAD_DB = process.env.ACC_BAD_DB || '';
const OUT = process.env.ACC_OUT || '';
const ACTOR = { userId: 1, employeeId: 1, role: 'admin', username: 'admin', employeeName: 'Admin' };
const PREFIX = `FIX06-ACC01:${Date.now()}`;

function assertSafeDb(name) {
  if (!name || !/^(test_[A-Za-z0-9_]+|[A-Za-z0-9_]+_test)$/.test(name)) {
    throw new Error(`[fix06-acc01] 拒绝在非隔离测试库执行: ${name || '(empty)'}`);
  }
  if (!Number.isInteger(DB_PORT) || DB_PORT === 5432) {
    throw new Error(`[fix06-acc01] 端口必须是显式隔离端口，当前: ${DB_PORT}`);
  }
}

function makePool(dbName) {
  assertSafeDb(dbName);
  return new Pool({ host: DB_HOST, port: DB_PORT, user: DB_USER, database: dbName, max: 10, connectionTimeoutMillis: 5000 });
}

const checks = [];
function check(name, ok, detail) {
  checks.push({ name, ok: Boolean(ok), detail });
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ' :: ' + JSON.stringify(detail) : ''}`);
}

async function versionsOf(pool, hazardId) {
  const r = await pool.query(
    'SELECT id, hazard_id, version, change_type, change_summary, changed_by FROM public.hazard_versions WHERE hazard_id=$1 ORDER BY id',
    [hazardId]
  );
  return r.rows;
}
function versionsList(rows) {
  return rows.map((r) => r.version);
}

async function functionalSuite(pool) {
  // 1) 提交产生审计版本 1.0
  const submitRes = await ops.submitHazard(pool, ACTOR, {
    client_request_id: `${PREFIX}:submit`,
    description: `${PREFIX} 主流程隐患`,
    township: '测试镇',
    source: 'acc01',
  });
  check('submit_success', submitRes && submitRes.ok === true && submitRes.data && submitRes.data.success === true, { status: submitRes && submitRes.status, id: submitRes && submitRes.data && (submitRes.data.hazardId || submitRes.data.record_id) });
  const hazardId = Number(submitRes.data.hazardId || submitRes.data.record_id);
  const v1 = await versionsOf(pool, hazardId);
  const log1 = await pool.query("SELECT count(*)::int AS n FROM public.sys_operation_log WHERE action='mobile_hazard_submit' AND target_id::text=$1", [String(hazardId)]);
  check('submit_creates_audit_version_1_0', v1.length === 1 && v1[0].version === '1.0' && v1[0].change_type === 'mobile_hazard_submit' && String(v1[0].changed_by) === String(ACTOR.employeeName) && log1.rows[0].n === 1, { versions: versionsList(v1), sysLog: log1.rows[0].n });

  // 2) 指派产生新版本 1.1
  const assignRes = await ops.assignHazard(pool, ACTOR, { record_id: String(hazardId), assignee_id: String(ACTOR.employeeId) });
  const v2 = await versionsOf(pool, hazardId);
  check('assign_creates_audit_version_1_1', assignRes && assignRes.ok === true && v2.length === 2 && v2[1].version === '1.1' && v2[1].change_type === 'mobile_hazard_assign', { status: assignRes && assignRes.status, versions: versionsList(v2), changeTypes: v2.map((x) => x.change_type) });

  // 3) 整改产生新版本 1.2
  const rectifyRes = await ops.rectifyHazard(pool, ACTOR, { record_id: String(hazardId), note: '已整改完成', photo_tokens: ['acc01-photo-1'] });
  const v3 = await versionsOf(pool, hazardId);
  check('rectify_creates_audit_version_1_2', rectifyRes && rectifyRes.ok === true && v3.length === 3 && v3[2].version === '1.2' && v3[2].change_type === 'mobile_hazard_rectify', { status: rectifyRes && rectifyRes.status, versions: versionsList(v3), changeTypes: v3.map((x) => x.change_type) });

  // 4) 复核通过产生新版本 1.3
  const reviewPassRes = await ops.reviewHazard(pool, ACTOR, { record_id: String(hazardId), action: 'pass', comment: '复核通过' });
  const v4 = await versionsOf(pool, hazardId);
  check('review_pass_creates_audit_version_1_3', reviewPassRes && reviewPassRes.ok === true && v4.length === 4 && v4[3].version === '1.3' && v4[3].change_type === 'mobile_hazard_review_pass', { status: reviewPassRes && reviewPassRes.status, versions: versionsList(v4), changeTypes: v4.map((x) => x.change_type) });

  // 5) 复核退回产生新版本，且退回后再次整改/复核版本继续递增
  const submit2 = await ops.submitHazard(pool, ACTOR, { client_request_id: `${PREFIX}:submit2`, description: `${PREFIX} 退回流程隐患`, township: '测试镇', source: 'acc01' });
  const h2 = Number(submit2.data.hazardId || submit2.data.record_id);
  await ops.assignHazard(pool, ACTOR, { record_id: String(h2), assignee_id: String(ACTOR.employeeId) });
  await ops.rectifyHazard(pool, ACTOR, { record_id: String(h2), note: '首次整改', photo_tokens: ['acc01-photo-2'] });
  const reviewRejectRes = await ops.reviewHazard(pool, ACTOR, { record_id: String(h2), action: 'reject', comment: '退回重新整改' });
  const v5 = await versionsOf(pool, h2);
  check('review_reject_creates_audit_version', reviewRejectRes && reviewRejectRes.ok === true && v5.length === 4 && v5[3].version === '1.3' && v5[3].change_type === 'mobile_hazard_review_reject', { status: reviewRejectRes && reviewRejectRes.status, versions: versionsList(v5), changeTypes: v5.map((x) => x.change_type) });

  await ops.rectifyHazard(pool, ACTOR, { record_id: String(h2), note: '退回后再次整改', photo_tokens: ['acc01-photo-3'] });
  await ops.reviewHazard(pool, ACTOR, { record_id: String(h2), action: 'pass', comment: '二次复核通过' });
  const v6 = await versionsOf(pool, h2);
  const expected = ['1.0', '1.1', '1.2', '1.3', '1.4', '1.5'];
  check('continuous_changes_strict_increment', v6.length === expected.length && JSON.stringify(versionsList(v6)) === JSON.stringify(expected) && new Set(versionsList(v6)).size === v6.length, { versions: versionsList(v6) });

  // 6) 审计写入失败：业务更新、状态、Outbox、sys_operation_log 一起回滚
  const submit3 = await ops.submitHazard(pool, ACTOR, { client_request_id: `${PREFIX}:submit3`, description: `${PREFIX} 审计失败回滚隐患`, township: '测试镇', source: 'acc01' });
  const h3 = Number(submit3.data.hazardId || submit3.data.record_id);
  const before = await pool.query('SELECT status, assigned_to_employee_id FROM public.hazards WHERE id=$1', [h3]);
  const outboxBefore = await pool.query("SELECT count(*)::int AS n FROM public.pg_sync_outbox WHERE aggregate_type='hazard' AND aggregate_id=$1", [h3]);
  await pool.query(`CREATE OR REPLACE FUNCTION public.acc01_fail_hazard_version() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      IF NEW.hazard_id = ${h3} AND NEW.change_type = 'mobile_hazard_assign' THEN
        RAISE EXCEPTION 'acc01 simulated hazard_versions audit failure' USING ERRCODE = 'P0001';
      END IF;
      RETURN NEW;
    END $$`);
  await pool.query('DROP TRIGGER IF EXISTS trg_acc01_fail_hazard_version ON public.hazard_versions');
  await pool.query('CREATE TRIGGER trg_acc01_fail_hazard_version BEFORE INSERT ON public.hazard_versions FOR EACH ROW EXECUTE FUNCTION public.acc01_fail_hazard_version()');
  let auditErr = null;
  try {
    await ops.assignHazard(pool, ACTOR, { record_id: String(h3), assignee_id: String(ACTOR.employeeId) });
  } catch (e) {
    auditErr = e;
  } finally {
    await pool.query('DROP TRIGGER IF EXISTS trg_acc01_fail_hazard_version ON public.hazard_versions').catch(() => {});
    await pool.query('DROP FUNCTION IF EXISTS public.acc01_fail_hazard_version()').catch(() => {});
  }
  const after = await pool.query('SELECT status, assigned_to_employee_id FROM public.hazards WHERE id=$1', [h3]);
  const outboxAfter = await pool.query("SELECT count(*)::int AS n FROM public.pg_sync_outbox WHERE aggregate_type='hazard' AND aggregate_id=$1", [h3]);
  const vh3 = await versionsOf(pool, h3);
  const logAssign3 = await pool.query("SELECT count(*)::int AS n FROM public.sys_operation_log WHERE action='mobile_hazard_assign' AND target_id::text=$1", [String(h3)]);
  check('audit_failure_rolls_back_business_outbox_and_log', Boolean(auditErr) && before.rows[0].status === after.rows[0].status && after.rows[0].assigned_to_employee_id == null && outboxBefore.rows[0].n === outboxAfter.rows[0].n && vh3.length === 1 && logAssign3.rows[0].n === 0, { error: auditErr && auditErr.message, before: before.rows[0], after: after.rows[0], outboxBefore: outboxBefore.rows[0].n, outboxAfter: outboxAfter.rows[0].n, versions: versionsList(vh3), assignLogCount: logAssign3.rows[0].n });

  // 7) 并发版本分配：8 个事务串行递增，无重复版本
  const submit4 = await ops.submitHazard(pool, ACTOR, { client_request_id: `${PREFIX}:submit4`, description: `${PREFIX} 并发版本隐患`, township: '测试镇', source: 'acc01' });
  const h4 = Number(submit4.data.hazardId || submit4.data.record_id);
  const conc = await Promise.all(Array.from({ length: 8 }, async (_, idx) => {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query('SELECT id FROM public.hazards WHERE id=$1 FOR UPDATE', [h4]);
      const version = await insertHazardVersion(client, h4, 'concurrency_probe', `并发测试 ${idx}`, String(ACTOR.employeeName), { lockParent: false });
      await client.query('COMMIT');
      return { ok: true, version };
    } catch (e) {
      await client.query('ROLLBACK').catch(() => {});
      return { ok: false, error: e.message };
    } finally {
      client.release();
    }
  }));
  const vConc = await versionsOf(pool, h4);
  const concVersions = versionsList(vConc);
  const concExpected = ['1.0', '1.1', '1.2', '1.3', '1.4', '1.5', '1.6', '1.7', '1.8'];
  check('concurrent_allocator_no_duplicate_versions', conc.every((x) => x.ok) && new Set(conc.map((x) => x.version)).size === 8 && JSON.stringify(concVersions) === JSON.stringify(concExpected), { results: conc, versions: concVersions });

  // 8) 并发业务动作（同一隐患同时指派）：只有一个成功，版本号不重复
  const submit5 = await ops.submitHazard(pool, ACTOR, { client_request_id: `${PREFIX}:submit5`, description: `${PREFIX} 并发指派隐患`, township: '测试镇', source: 'acc01' });
  const h5 = Number(submit5.data.hazardId || submit5.data.record_id);
  const twoAssign = await Promise.allSettled([
    ops.assignHazard(pool, ACTOR, { record_id: String(h5), assignee_id: String(ACTOR.employeeId) }),
    ops.assignHazard(pool, ACTOR, { record_id: String(h5), assignee_id: String(ACTOR.employeeId) }),
  ]);
  const okCount = twoAssign.filter((r) => r.status === 'fulfilled' && r.value && r.value.ok).length;
  const conflictCount = twoAssign.filter((r) => r.status === 'fulfilled' && r.value && r.value.ok === false && r.value.status === 409).length;
  const vh5 = await versionsOf(pool, h5);
  check('concurrent_assign_single_winner_no_duplicate_version', okCount === 1 && conflictCount === 1 && vh5.length === 2 && new Set(versionsList(vh5)).size === 2 && JSON.stringify(versionsList(vh5)) === JSON.stringify(['1.0', '1.1']), { okCount, conflictCount, versions: versionsList(vh5), outcomes: twoAssign.map((r) => r.status === 'fulfilled' ? { ok: r.value.ok, status: r.value.status, code: r.value.code } : { rejected: r.reason && r.reason.message }) });

  // 清理本次功能测试数据（不影响库内其他记录）
  const ids = [hazardId, h2, h3, h4, h5].filter(Number.isFinite);
  await pool.query('DELETE FROM public.hazard_versions WHERE hazard_id = ANY($1::bigint[])', [ids]);
  await pool.query("DELETE FROM public.pg_sync_outbox WHERE aggregate_type='hazard' AND aggregate_id = ANY($1::bigint[])", [ids]);
  await pool.query("DELETE FROM public.sys_operation_log WHERE target_type='hazard' AND target_id::text = ANY($1::text[])", [ids.map(String)]);
  await pool.query('DELETE FROM public.hazards WHERE id = ANY($1::bigint[])', [ids]);
}

async function missingTableSuite(pool) {
  const tbl = await pool.query("SELECT to_regclass('public.hazard_versions')::text AS t");
  check('missing_db_table_absent', tbl.rows[0].t === null, tbl.rows[0]);
  const requestId = `${PREFIX}:missing`;
  let err = null;
  try {
    await ops.submitHazard(pool, ACTOR, { client_request_id: requestId, description: `${PREFIX} 缺表失败`, township: '测试镇', source: 'acc01' });
  } catch (e) {
    err = e;
  }
  const h = await pool.query('SELECT count(*)::int AS n FROM public.hazards WHERE client_request_id=$1', [requestId]);
  const o = await pool.query("SELECT count(*)::int AS n FROM public.pg_sync_outbox WHERE payload->>'clientRequestId'=$1 OR payload->>'client_request_id'=$1", [requestId]);
  check('missing_table_fails_closed_without_silent_audit_loss', Boolean(err) && err.code === '42P01' && h.rows[0].n === 0, { errorCode: err && err.code, error: err && err.message, hazardRows: h.rows[0].n, outboxRows: o.rows[0].n });
}

async function badSchemaSuite(pool) {
  const col = await pool.query("SELECT count(*)::int AS n FROM information_schema.columns WHERE table_schema='public' AND table_name='hazard_versions' AND column_name='changed_by'");
  check('bad_schema_setup_missing_changed_by', col.rows[0].n === 0, col.rows[0]);
  const requestId = `${PREFIX}:bad`;
  let err = null;
  try {
    await ops.submitHazard(pool, ACTOR, { client_request_id: requestId, description: `${PREFIX} 结构不兼容失败`, township: '测试镇', source: 'acc01' });
  } catch (e) {
    err = e;
  }
  const h = await pool.query('SELECT count(*)::int AS n FROM public.hazards WHERE client_request_id=$1', [requestId]);
  check('incompatible_schema_fails_closed_without_silent_audit_loss', Boolean(err) && (err.code === '42703' || /changed_by/.test(String(err.message))) && h.rows[0].n === 0, { errorCode: err && err.code, error: err && err.message, hazardRows: h.rows[0].n });
}

(async () => {
  assertSafeDb(DB_NAME);
  const out = { startedAt: new Date().toISOString(), host: DB_HOST, port: DB_PORT, database: DB_NAME, checks: [] };
  const pool = makePool(DB_NAME);
  try {
    await functionalSuite(pool);
  } finally {
    await pool.end();
  }
  if (MISSING_DB) {
    const p = makePool(MISSING_DB);
    try { await missingTableSuite(p); } finally { await p.end(); }
  }
  if (BAD_DB) {
    const p = makePool(BAD_DB);
    try { await badSchemaSuite(p); } finally { await p.end(); }
  }
  out.finishedAt = new Date().toISOString();
  out.checks = checks;
  out.allPass = checks.length > 0 && checks.every((c) => c.ok);
  if (OUT) {
    fs.mkdirSync(path.dirname(path.resolve(OUT)), { recursive: true });
    fs.writeFileSync(path.resolve(OUT), JSON.stringify(out, null, 2) + '\n', 'utf8');
  }
  console.log(`SUMMARY allPass=${out.allPass} checks=${checks.length}`);
  if (!out.allPass) process.exitCode = 1;
})().catch((e) => { console.error('FATAL', e && (e.stack || e.message)); process.exit(1); });
