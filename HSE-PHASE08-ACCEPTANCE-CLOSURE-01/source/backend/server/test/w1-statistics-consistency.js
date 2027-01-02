/**
 * W1 统计一致性核验（只读 SELECT）
 *
 * 对 dev 库执行「statisticsTrustService 统计值 vs 业务明细 COUNT」，
 * 逐项输出 PASS/FAIL。脚本拒绝任何写操作；仅使用 SELECT。
 *
 * 运行：node server/test/w1-statistics-consistency.js
 */

const db = require('../config/db');
const { pool } = db;
const trust = require('../services/statisticsTrustService');

const ADMIN = { id: 1, role: 'admin' };
const results = [];

function record(label, expected, actual, extra = '') {
  const pass = Number(expected) === Number(actual);
  results.push({ label, expected, actual, pass });
  const line = `${pass ? 'PASS' : 'FAIL'} | ${label} | expected=${expected} actual=${actual}${extra ? ` | ${extra}` : ''}`;
  console.log(line);
}

async function detailCount(sql, params = []) {
  const r = await pool.query(sql, params);
  return Number(r.rows[0] ? r.rows[0].c : 0);
}

async function main() {
  await db.testConnection();
  if (!db.isConnected()) {
    console.error('FAIL | 数据库未连接，无法执行一致性核验');
    process.exitCode = 1;
    return;
  }

  const overview = await trust.getStatisticsOverview(ADMIN);
  const d = overview.domains;

  // ---- 隐患 ----
  const hzTotal = await detailCount('SELECT COUNT(*)::int AS c FROM hazards WHERE COALESCE(is_deleted, false) = false');
  record('hazards.total 统计值 vs 明细 COUNT', hzTotal, d.hazards.total, 'table=hazards');

  const hzClosed = await detailCount(
    'SELECT COUNT(*)::int AS c FROM hazards WHERE COALESCE(is_deleted, false) = false AND status = ANY($1::text[])',
    [trust.STATUS_VOCAB.hazards.closed]
  );
  record('hazards.closed 统计值 vs 明细 COUNT', hzClosed, d.hazards.closed, `closed=${trust.STATUS_VOCAB.hazards.closed.join('/')}`);

  const hzBucketSum = d.hazards.closed + d.hazards.processing + d.hazards.pending_review + d.hazards.discovered + d.hazards.unknown;
  record('hazards 状态分桶之和 == total', d.hazards.total, hzBucketSum, 'closed+processing+pending_review+discovered+unknown');

  // ---- 三违 ----
  const vTotal = await detailCount('SELECT COUNT(*)::int AS c FROM violation_records WHERE COALESCE(is_deleted, false) = false');
  record('violations.total 统计值 vs 明细 COUNT', vTotal, d.violations.total, 'table=violation_records');

  const vClosed = await detailCount(
    'SELECT COUNT(*)::int AS c FROM violation_records WHERE COALESCE(is_deleted, false) = false AND status = ANY($1::text[])',
    [trust.STATUS_VOCAB.violations.closed]
  );
  record('violations.closed 统计值 vs 明细 COUNT', vClosed, d.violations.closed, `closed=${trust.STATUS_VOCAB.violations.closed.join('/')}`);

  const vBucketSum = d.violations.closed + d.violations.processing + d.violations.pending_review + d.violations.discovered + d.violations.unknown;
  record('violations 状态分桶之和 == total', d.violations.total, vBucketSum);

  // ---- 事故 ----
  const aTotal = await detailCount('SELECT COUNT(*)::int AS c FROM accidents WHERE COALESCE(is_deleted, false) = false');
  record('accidents.total 统计值 vs 明细 COUNT', aTotal, d.accidents.total, 'table=accidents');

  const aClosed = await detailCount(
    'SELECT COUNT(*)::int AS c FROM accidents WHERE COALESCE(is_deleted, false) = false AND status = ANY($1::text[])',
    [trust.STATUS_VOCAB.accidents.closed]
  );
  record('accidents.closed 统计值 vs 明细 COUNT', aClosed, d.accidents.closed, `closed=${trust.STATUS_VOCAB.accidents.closed.join('/')}`);

  const aBucketSum = d.accidents.closed + d.accidents.processing + d.accidents.pending_review + d.accidents.discovered + d.accidents.unknown;
  record('accidents 状态分桶之和 == total', d.accidents.total, aBucketSum);

  // ---- 培训 ----
  const tTotal = await detailCount('SELECT COUNT(*)::int AS c FROM training_records WHERE COALESCE(is_deleted, false) = false');
  record('trainings.total 统计值 vs 明细 COUNT', tTotal, d.trainings.total, 'table=training_records');

  // ---- 检查 ----
  const iTotal = await detailCount('SELECT COUNT(*)::int AS c FROM inspection_record WHERE COALESCE(is_deleted, false) = false');
  record('inspections.total 统计值 vs 明细 COUNT', iTotal, d.inspections.total, 'table=inspection_record');

  // ---- 汇总 ----
  const failed = results.filter((r) => !r.pass);
  console.log('');
  console.log(`SUMMARY | total=${results.length} pass=${results.length - failed.length} fail=${failed.length}`);
  console.log(`STATUS | ${failed.length === 0 ? 'ALL_PASS' : 'HAS_FAILURE'}`);
  if (failed.length > 0) process.exitCode = 1;
}

main()
  .catch((err) => {
    console.error('FAIL | 核验脚本异常:', err && err.message);
    process.exitCode = 1;
  })
  .finally(async () => {
    try { await pool.end(); } catch (e) { /* ignore */ }
  });
