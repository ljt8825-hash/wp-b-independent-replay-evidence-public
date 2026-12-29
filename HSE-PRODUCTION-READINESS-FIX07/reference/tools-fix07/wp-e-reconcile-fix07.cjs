#!/usr/bin/env node
'use strict';
/**
 * FIX07 WP-E 全量对账 / 记录数核对 / 异常记录报告（只读）。
 *
 * 用法：
 *   1) 离线自检（不连接任何数据库）：
 *      node wp-e-reconcile-fix07.cjs --fixture <fixture.json> --out <report.json>
 *   2) 隔离测试库只读扫描（库名必须匹配 ^test_[a-zA-Z0-9_]+$，拒绝 safety_dashboard）：
 *      PGHOST=127.0.0.1 PGPORT=5432 PGUSER=postgres PGPASSWORD=... \
 *      NODE_PATH=<候选 server/node_modules> \
 *      node wp-e-reconcile-fix07.cjs --db test_fix07_reconcile --out <report.json>
 *
 * 安全边界：
 *   - 不读取 .env；仅使用显式环境变量；库名强校验且 BEGIN READ ONLY；
 *   - 只做 SELECT / 统计，不执行任何写操作、补偿或网络请求；
 *   - 生产只读账号与生产执行窗口需另行审批，本脚本默认拒绝非 test_ 数据库。
 */
const fs = require('fs');
const path = require('path');

const SOURCE_TABLES = ['hazards', 'grid_inspection_records', 'training_activity_records', 'employee_induction_records'];
const TRACKED_TABLES = [
  ...SOURCE_TABLES,
  'biz_attachments', 'pg_sync_outbox', 'external_record_map',
  'legacy_migration_batches', 'legacy_migration_records', 'legacy_migration_failures',
  'wechat_user_bindings', 'users', 'employee',
];

function arg(name) {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : null;
}

function analyzeSnapshot(snapshot) {
  const anomalies = [];
  const counts = snapshot.target_counts || {};
  const expected = snapshot.expected_counts || null;
  if (expected) {
    for (const table of Object.keys(expected)) {
      const got = Number(counts[table] ?? -1);
      if (got !== Number(expected[table])) {
        anomalies.push({ code: 'COUNT_MISMATCH', table, expected: Number(expected[table]), actual: got });
      }
    }
  }

  // 历史迁移账本：重复 legacy 主键、未映射、映射目标缺失
  const legacy = snapshot.legacy_records || [];
  const seen = new Map();
  for (const r of legacy) {
    const key = `${r.source}|${r.entity}|${r.legacy_id}`;
    seen.set(key, (seen.get(key) || 0) + 1);
    if (r.status !== 'mapped' || r.target_pg_id == null) {
      anomalies.push({ code: 'LEGACY_NOT_MAPPED', source: r.source, entity: r.entity, legacy_id: r.legacy_id, status: r.status, target_pg_id: r.target_pg_id ?? null });
    }
    if (r.target_pg_id != null && r.target_exists === false) {
      anomalies.push({ code: 'LEGACY_TARGET_MISSING', source: r.source, entity: r.entity, legacy_id: r.legacy_id, target_pg_id: r.target_pg_id });
    }
  }
  for (const [key, n] of seen.entries()) {
    if (n > 1) anomalies.push({ code: 'LEGACY_DUPLICATE_KEY', key, occurrences: n });
  }

  // Outbox：死信、积压、超限重试
  for (const o of (snapshot.outbox || [])) {
    if (o.status === 'dead') {
      anomalies.push({ code: 'OUTBOX_DEAD', aggregate_type: o.aggregate_type, aggregate_id: o.aggregate_id, attempts: o.attempts, last_error: o.last_error || null });
    } else if (['pending', 'processing', 'retry_wait'].includes(o.status) && Number(o.attempts || 0) >= Number(o.max_attempts || 5)) {
      anomalies.push({ code: 'OUTBOX_MAX_ATTEMPTS_ACTIVE', aggregate_type: o.aggregate_type, aggregate_id: o.aggregate_id, status: o.status, attempts: o.attempts });
    }
  }

  // 附件：元数据与对象键不完整
  for (const a of (snapshot.attachments || [])) {
    if (!a.bucket || !a.object_key || !a.sha256 || !(Number(a.size_bytes) > 0)) {
      anomalies.push({ code: 'ATTACHMENT_METADATA_INCOMPLETE', id: a.id, biz_type: a.biz_type, status: a.status || null });
    }
    if (a.status === 'error' || a.status === 'failed') {
      anomalies.push({ code: 'ATTACHMENT_FAILED', id: a.id, biz_type: a.biz_type, status: a.status });
    }
  }

  // 微信绑定 / 员工权限：active 绑定指向停用或缺失员工
  for (const b of (snapshot.bindings || [])) {
    if (b.bind_status === 'active' && b.employee_active === false) {
      anomalies.push({ code: 'WECHAT_BINDING_TO_INACTIVE_EMPLOYEE', binding_id: b.id, appid: b.appid, employee_id: b.employee_id });
    }
  }
  for (const u of (snapshot.users || [])) {
    if (u.is_active === true && (u.employee_id == null || u.employee_id === '')) {
      anomalies.push({ code: 'ACTIVE_USER_WITHOUT_EMPLOYEE', user_id: u.id, username: u.username || null });
    }
  }

  const byCode = {};
  for (const a of anomalies) byCode[a.code] = (byCode[a.code] || 0) + 1;
  return {
    schema: 'hse.fix07.reconcile-report.v1',
    generated_at: new Date().toISOString(),
    mode: snapshot.mode || 'unknown',
    target_counts: counts,
    source_counts: snapshot.source_counts || null,
    expected_counts: expected,
    anomaly_count: anomalies.length,
    anomaly_by_code: byCode,
    anomalies,
    has_diffs: anomalies.length > 0,
    note: '只读对账报告；发现异常不代表自动修复，生产补偿/去重须按人工审批与 runbook 执行。',
  };
}

async function collectFromDb(dbName) {
  if (!/^test_[a-zA-Z0-9_]+$/.test(dbName) || dbName === 'safety_dashboard') {
    throw new Error('REFUSED_DB_NAME: only test_* databases are allowed by this FIX07 read-only tool');
  }
  let pg;
  try { pg = require('pg'); } catch (e) {
    throw new Error('PG_MODULE_MISSING: set NODE_PATH to candidate server/node_modules or install pg');
  }
  const client = new pg.Client({
    host: process.env.PGHOST || '127.0.0.1',
    port: Number(process.env.PGPORT || 5432),
    user: process.env.PGUSER || 'postgres',
    password: process.env.PGPASSWORD,
    database: dbName,
    connectionTimeoutMillis: 10000,
  });
  await client.connect();
  try {
    await client.query('BEGIN TRANSACTION READ ONLY');
    const ro = (await client.query('SHOW transaction_read_only')).rows[0].transaction_read_only;
    if (ro !== 'on') throw new Error('READ_ONLY_TRANSACTION_NOT_ACTIVE');
    const cur = (await client.query('SELECT current_database() AS db')).rows[0].db;
    if (cur !== dbName) throw new Error('CURRENT_DATABASE_MISMATCH');

    const target_counts = {};
    for (const t of TRACKED_TABLES) {
      const exists = (await client.query(`SELECT to_regclass($1) AS reg`, [`public.${t}`])).rows[0].reg;
      if (!exists) { target_counts[t] = null; continue; }
      const r = await client.query(`SELECT count(*)::bigint AS c FROM public."${t}"`);
      target_counts[t] = Number(r.rows[0].c);
    }
    const legacy_records = (await client.query(`
      SELECT source, entity, legacy_id, target_table, target_pg_id, status
      FROM public.legacy_migration_records ORDER BY id LIMIT 100000`)).rows;
    const outbox = (await client.query(`
      SELECT aggregate_type, aggregate_id::text, status, attempts, last_error
      FROM public.pg_sync_outbox WHERE status IN ('pending','processing','retry_wait','dead')
      ORDER BY created_at LIMIT 10000`)).rows;
    const attachments = (await client.query(`
      SELECT id, biz_type, bucket, object_key, size_bytes, sha256, status
      FROM public.biz_attachments WHERE status <> 'deleted' ORDER BY id LIMIT 100000`)).rows;
    const bindings = (await client.query(`
      SELECT b.id, b.appid, b.employee_id, b.bind_status,
             CASE WHEN e.id IS NULL OR e.is_deleted = true THEN false ELSE true END AS employee_active
      FROM public.wechat_user_bindings b
      LEFT JOIN public.employee e ON e.id = b.employee_id
      WHERE b.bind_status = 'active' ORDER BY b.id LIMIT 100000`)).rows;
    const users = (await client.query(`
      SELECT id, username, employee_id, is_active FROM public.users
      WHERE is_active = true ORDER BY id LIMIT 100000`)).rows;
    await client.query('ROLLBACK');
    return {
      mode: `db_read_only:${dbName}`,
      target_counts,
      legacy_records,
      outbox,
      attachments,
      bindings,
      users,
    };
  } finally {
    try { await client.query('ROLLBACK'); } catch (_) {}
    await client.end();
  }
}

async function main() {
  const fixture = arg('--fixture');
  const db = arg('--db');
  const out = arg('--out');
  if (!fixture && !db) {
    console.error('usage: --fixture <file> | --db test_xxx [--out report.json]');
    process.exit(2);
  }
  const snap = fixture ? JSON.parse(fs.readFileSync(path.resolve(fixture), 'utf8')) : await collectFromDb(db);
  const report = analyzeSnapshot(snap);
  const text = JSON.stringify(report, null, 2) + '\n';
  if (out) { fs.mkdirSync(path.dirname(path.resolve(out)), { recursive: true }); fs.writeFileSync(path.resolve(out), text, 'utf8'); }
  process.stdout.write(text);
  process.exit(0);
}

if (require.main === module) main().catch((e) => { console.error(String(e && e.stack || e)); process.exit(1); });
module.exports = { analyzeSnapshot, collectFromDb };