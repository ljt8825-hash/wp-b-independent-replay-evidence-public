'use strict';
/**
 * FIX08 WP-F（历史数据迁移专项）：合成 JSONL（非生产数据）+ 真实隔离 PG hse_fix08_test。
 * 验证：迁移前后数量/主键映射/关联/去重/冲突/失败隔离/中断恢复/重复执行幂等/对账/历史作废保留。
 */
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = 'F:\\HSE-FIX08-LOCAL-TEST';
const SERVER_DIR = path.join(ROOT, 'worktrees', 'fix08', 'server');
const OUT = path.join(ROOT, 'evidence', 'wp-f');
const FIXTURE = path.join(ROOT, 'tools', 'wp-f-synthetic-legacy.jsonl');
const PG_PASSWORD = process.env.FIX08_PG_PASSWORD;
if (!PG_PASSWORD) throw new Error('FIX08_PG_PASSWORD required');
const DB = 'hse_fix08_test';
const { Client } = require(path.join(SERVER_DIR, 'node_modules', 'pg'));
const client = new Client({ host: '127.0.0.1', port: 5433, user: 'postgres', password: PG_PASSWORD, database: DB });
const report = { wp: 'WP-F-migration', startedAt: new Date().toISOString(), db: DB, fixture: 'synthetic-only-not-production-data', checks: [], failures: [], rawReports: [] };
function ck(name, ok, detail) { report.checks.push({ name, ok: Boolean(ok), detail }); if (!ok) report.failures.push({ name, detail }); console.log(`${ok ? 'PASS' : 'FAIL'} ${name} ${detail ? JSON.stringify(detail) : ''}`); }
function runCli(args, logName) {
  const env = { ...process.env, DB_HOST: '127.0.0.1', DB_PORT: '5433', DB_USER: 'postgres', DB_PASSWORD: PG_PASSWORD, DB_NAME: DB, NODE_ENV: 'test' };
  delete env.FEISHU_APP_ID; delete env.FEISHU_APP_SECRET;
  const r = spawnSync(process.execPath, ['scripts/r04-legacy-migration.cjs', ...args], { cwd: SERVER_DIR, env, encoding: 'utf8', windowsHide: true, timeout: 120000 });
  fs.writeFileSync(path.join(OUT, logName), `# args: ${args.join(' ')}\n# exitCode: ${r.status}\n--- stdout ---\n${r.stdout || ''}\n--- stderr ---\n${r.stderr || ''}\n`);
  let json = null; try { json = JSON.parse(String(r.stdout || '').trim()); } catch (_) {}
  return { status: r.status, stdout: r.stdout || '', stderr: r.stderr || '', json };
}
async function cleanupLegacyRows() {
  await client.query('TRUNCATE public.legacy_migration_batches, public.legacy_migration_records, public.legacy_migration_failures RESTART IDENTITY CASCADE');
  await client.query("DELETE FROM public.training_activity_records WHERE client_request_id LIKE 'legacy:%'");
  await client.query("DELETE FROM public.biz_attachments WHERE bucket = 'legacy-pending-cos'");
  await client.query("DELETE FROM public.external_record_map WHERE pg_table = 'training_activity_records' AND pg_id NOT IN (SELECT id FROM public.training_activity_records)");
}
async function snapshotCounts() {
  const q = async (sql) => (await client.query(sql)).rows;
  return {
    activities: await q("SELECT id, record_no, client_request_id, record_status, sync_revision, migration_batch_id FROM public.training_activity_records WHERE client_request_id LIKE 'legacy:%' ORDER BY id"),
    attachments: await q("SELECT id, biz_type, biz_id, object_key, status, bucket, migration_batch_id FROM public.biz_attachments WHERE bucket='legacy-pending-cos' ORDER BY id"),
    ledger: await q('SELECT batch_id, source, entity, legacy_id, status, target_table, target_pg_id FROM public.legacy_migration_records ORDER BY source, entity, legacy_id'),
    failures: await q('SELECT batch_id, batch_id AS b, line_no, entity, legacy_id, error_code FROM public.legacy_migration_failures ORDER BY line_no'),
    batch: await q('SELECT batch_id, status, total_lines, processed_lines, staged_count, orphan_count, failed_count, checkpoint_line, last_error FROM public.legacy_migration_batches ORDER BY batch_id'),
  };
}

(async () => {
  await client.connect();
  const dbRow = (await client.query('SELECT current_database() AS db')).rows[0];
  ck('connected_to_isolated_db', dbRow.db === DB, dbRow);

  // ---------- 场景1：中断恢复（--fail-after 4 + --resume）+ 重复执行幂等 ----------
  await cleanupLegacyRows();
  const intr = runCli(['--input', FIXTURE, '--batch-id', 'fix08-mig-interrupt', '--formal', '--fail-after', '4'], 'migration-interrupt.log');
  const afterIntr = await snapshotCounts();
  ck('migration_interruption_detected_and_checkpoint_saved', intr.status === 1 && /SIMULATED_INTERRUPTION/.test(intr.stderr + intr.stdout) && afterIntr.batch[0].status === 'failed' && Number(afterIntr.batch[0].checkpoint_line) === 4 && Number(afterIntr.batch[0].processed_lines) === 3, { exitCode: intr.status, batchStatus: afterIntr.batch[0].status, checkpointLine: afterIntr.batch[0].checkpoint_line, processedLines: afterIntr.batch[0].processed_lines, activitiesWrittenBeforeInterrupt: afterIntr.activities.length, ledgerRecordsBeforeInterrupt: afterIntr.ledger.length });
  const resumed = runCli(['--input', FIXTURE, '--batch-id', 'fix08-mig-interrupt', '--formal', '--resume'], 'migration-resume.log');
  const afterResume = await snapshotCounts();
  const rr = resumed.json || {};
  ck('migration_resume_completes_from_checkpoint_reconciled', resumed.status === 0 && rr.status === 'completed_with_errors' && rr.reconciled === true && rr.checkpoint_line === 16 && rr.processed_lines === 16 && rr.totals && rr.totals.staged === 9 && rr.totals.orphan === 1 && rr.totals.failed === 8, { exitCode: resumed.status, status: rr.status, reconciled: rr.reconciled, checkpoint: rr.checkpoint_line, processed: rr.processed_lines, totals: rr.totals });
  report.rawReports.push({ scenario: 'interrupt-resume', report: rr });

  // 再次执行相同已完成批次：不重复写业务行/附件/账本
  const beforeRerun = await snapshotCounts();
  const rerun = runCli(['--input', FIXTURE, '--batch-id', 'fix08-mig-interrupt', '--formal'], 'migration-rerun-completed.log');
  const afterRerun = await snapshotCounts();
  ck('migration_repeat_execute_completed_batch_idempotent', rerun.status === 0 && rerun.json && rerun.json.alreadyCompleted === true && afterRerun.activities.length === beforeRerun.activities.length && afterRerun.attachments.length === beforeRerun.attachments.length && afterRerun.ledger.length === beforeRerun.ledger.length && afterRerun.failures.length === beforeRerun.failures.length, { exitCode: rerun.status, alreadyCompleted: rerun.json && rerun.json.alreadyCompleted, before: { activities: beforeRerun.activities.length, attachments: beforeRerun.attachments.length, ledger: beforeRerun.ledger.length, failures: beforeRerun.failures.length }, after: { activities: afterRerun.activities.length, attachments: afterRerun.attachments.length, ledger: afterRerun.ledger.length, failures: afterRerun.failures.length } });

  // 重复执行但强制重新跑（新批次 ID，同源数据）幂等：业务行数不增加，PK 映射不重复
  const beforeNewBatch = await snapshotCounts();
  const newBatch = runCli(['--input', FIXTURE, '--batch-id', 'fix08-mig-replay-new-batch', '--formal'], 'migration-replay-new-batch.log');
  const afterNewBatch = await snapshotCounts();
  ck('migration_repeat_with_new_batch_no_duplicate_business_or_attachment_rows', newBatch.status === 0 && newBatch.json && newBatch.json.status === 'completed_with_errors' && afterNewBatch.activities.length === beforeNewBatch.activities.length && afterNewBatch.attachments.length === beforeNewBatch.attachments.length && new Set(afterNewBatch.activities.map((a) => a.client_request_id)).size === afterNewBatch.activities.length && new Set(afterNewBatch.attachments.map((a) => a.object_key)).size === afterNewBatch.attachments.length, { exitCode: newBatch.status, newBatchStatus: newBatch.json && newBatch.json.status, activitiesBefore: beforeNewBatch.activities.length, activitiesAfter: afterNewBatch.activities.length, attachmentsBefore: beforeNewBatch.attachments.length, attachmentsAfter: afterNewBatch.attachments.length, uniqueClientRequestIds: new Set(afterNewBatch.activities.map((a) => a.client_request_id)).size, uniqueObjectKeys: new Set(afterNewBatch.attachments.map((a) => a.object_key)).size });

  // ---------- 场景2：全量首次执行（干净账本）详细对账 ----------
  await cleanupLegacyRows();
  const full = runCli(['--input', FIXTURE, '--batch-id', 'fix08-mig-full', '--formal'], 'migration-full.log');
  const fullR = full.json || {};
  const snap = await snapshotCounts();
  fs.writeFileSync(path.join(OUT, 'migration-reconcile-full.json'), JSON.stringify(fullR, null, 2));
  report.rawReports.push({ scenario: 'full', report: fullR });
  ck('migration_full_reconcile_counts', full.status === 0 && fullR.status === 'completed_with_errors' && fullR.reconciled === true && fullR.total_lines === 16 && fullR.uniqueRecords === 10 && fullR.duplicateLines === 1 && fullR.totals.staged === 9 && fullR.totals.orphan === 1 && fullR.totals.failed === 8, { exitCode: full.status, status: fullR.status, reconciled: fullR.reconciled, totalLines: fullR.total_lines, uniqueRecords: fullR.uniqueRecords, duplicateLines: fullR.duplicateLines, totals: fullR.totals, failure_code_counts: fullR.failure_code_counts, record_status_counts: fullR.record_status_counts });

  // 业务表记录：2 active + 2 voided（历史作废保留），无失败行泄漏
  const actByReq = Object.fromEntries(snap.activities.map((a) => [a.client_request_id, a]));
  const actStatuses = snap.activities.map((a) => `${a.client_request_id}:${a.record_status}`).sort();
  ck('history_normal_and_voided_records_preserved_after_fix', snap.activities.length === 4 && actByReq['legacy:h5:activity:f08-leg-act-001'] && actByReq['legacy:h5:activity:f08-leg-act-001'].record_status === 'active' && actByReq['legacy:h5:activity:f08-leg-act-002'].record_status === 'active' && actByReq['legacy:h5:activity:f08-leg-act-void-001'].record_status === 'voided' && actByReq['legacy:feishu:activity:f08-leg-act-void-002'].record_status === 'voided', { activityCount: snap.activities.length, statuses: actStatuses });
  ck('history_voided_record_mapping_from_list_in_failed_list_absent', !snap.failures.some((f) => ['f08-leg-act-void-001', 'f08-leg-act-void-002'].includes(f.legacy_id)), { failureLegacyIds: snap.failures.map((f) => f.legacy_id) });
  ck('migration_failed_records_isolated_no_partial_business_rows', !actByReq['legacy:h5:activity:f08-leg-act-noemp'] && !actByReq['legacy:h5:activity:f08-leg-act-badmonth'] && !actByReq['legacy:h5:activity:f08-leg-act-badstatus'] && !actByReq['legacy:h5:activity:f08-leg-act-missing-field'], { activityKeys: Object.keys(actByReq) });
  const failCodes = snap.failures.map((f) => f.error_code).sort();
  const expectedFailCodes = ['ATTACHMENT_UPLOADER_REQUIRED', 'EMPLOYEE_MAP_NOT_FOUND', 'INVALID_ATTACHMENT_SIZE', 'INVALID_JSON', 'INVALID_MONTH', 'INVALID_RECORD_STATUS', 'MISSING_LEGACY_ID', 'MISSING_REQUIRED_FIELD'];
  ck('migration_conflict_format_anomaly_failure_codes_exact', JSON.stringify(failCodes) === JSON.stringify(expectedFailCodes), { actual: failCodes, expected: expectedFailCodes });

  // 主键映射 & 关联关系：ledger target_pg_id 指向实际业务行/附件行，附件 biz_id 指向正确父活动
  const ledgerByKey = Object.fromEntries(snap.ledger.map((l) => [`${l.source}:${l.entity}:${l.legacy_id}`, l]));
  const actById = Object.fromEntries(snap.activities.map((a) => [String(a.id), a]));
  const attById = Object.fromEntries(snap.attachments.map((a) => [String(a.id), a]));
  const lAct1 = ledgerByKey['h5:activity:f08-leg-act-001'];
  const lAct2 = ledgerByKey['h5:activity:f08-leg-act-002'];
  const lVoid1 = ledgerByKey['h5:activity:f08-leg-act-void-001'];
  const lVoid2 = ledgerByKey['feishu:activity:f08-leg-act-void-002'];
  const lAttGood = ledgerByKey['h5:attachment:f08-leg-att-good'];
  const lAttVoid = ledgerByKey['h5:attachment:f08-leg-att-void'];
  const lOrphan = ledgerByKey['h5:attachment:f08-leg-att-orphan'];
  const lNoUploader = ledgerByKey['h5:attachment:f08-leg-att-nouploader'];
  const mappingOk = lAct1 && lAct1.status === 'mapped' && lAct1.target_table === 'training_activity_records' && lAct1.target_pg_id && actById[String(lAct1.target_pg_id)] && actById[String(lAct1.target_pg_id)].client_request_id === 'legacy:h5:activity:f08-leg-act-001'
    && lAct2 && lAct2.status === 'mapped' && actById[String(lAct2.target_pg_id)].client_request_id === 'legacy:h5:activity:f08-leg-act-002'
    && lVoid1 && lVoid1.status === 'mapped' && actById[String(lVoid1.target_pg_id)].record_status === 'voided'
    && lVoid2 && lVoid2.status === 'mapped' && actById[String(lVoid2.target_pg_id)].record_status === 'voided'
    && lAttGood && lAttGood.status === 'mapped' && lAttGood.target_table === 'biz_attachments' && attById[String(lAttGood.target_pg_id)] && String(attById[String(lAttGood.target_pg_id)].biz_id) === String(lAct1.target_pg_id)
    && lAttVoid && lAttVoid.status === 'mapped' && String(attById[String(lAttVoid.target_pg_id)].biz_id) === String(lVoid1.target_pg_id)
    && lOrphan && lOrphan.status === 'orphan' && lOrphan.target_pg_id === null
    && lNoUploader && lNoUploader.status === 'staged' && lNoUploader.target_pg_id === null;
  ck('migration_pk_mapping_and_attachment_parent_association_correct', mappingOk, { ledgerCount: snap.ledger.length, mapped: snap.ledger.filter((l) => l.status === 'mapped').length, orphan: snap.ledger.filter((l) => l.status === 'orphan').length, attachmentParentBizIds: snap.attachments.map((a) => ({ id: a.id, biz_id: a.biz_id, object_key: a.object_key })) });
  ck('migration_attachment_metadata_staging_not_fake_cos_upload', snap.attachments.length === 2 && snap.attachments.every((a) => a.status === 'staging' && a.bucket === 'legacy-pending-cos' && a.biz_type === 'training_activity'), { attachments: snap.attachments });
  ck('migration_orphan_and_failed_attachment_not_written_to_biz_attachments', !snap.activities.some((a) => a.client_request_id.includes('missing-parent')) && !snap.attachments.some((a) => a.object_key.includes('orphan') || a.object_key.includes('act-002-a') || a.object_key.includes('badsize')), { objectKeys: snap.attachments.map((a) => a.object_key) });

  // 重复执行同一已完成批次（full）幂等
  const beforeFullRerun = await snapshotCounts();
  const fullRerun = runCli(['--input', FIXTURE, '--batch-id', 'fix08-mig-full', '--formal'], 'migration-full-rerun.log');
  const afterFullRerun = await snapshotCounts();
  ck('migration_full_rerun_same_batch_idempotent', fullRerun.status === 0 && fullRerun.json && fullRerun.json.alreadyCompleted === true && afterFullRerun.activities.length === beforeFullRerun.activities.length && afterFullRerun.attachments.length === beforeFullRerun.attachments.length && afterFullRerun.ledger.length === beforeFullRerun.ledger.length, { exitCode: fullRerun.status, alreadyCompleted: fullRerun.json && fullRerun.json.alreadyCompleted, countsUnchanged: true });

  report.finalSnapshot = { batch: snap.batch, activities: snap.activities.map((a) => ({ id: a.id, client_request_id: a.client_request_id, record_status: a.record_status })), attachments: snap.attachments, failures: snap.failures, ledgerCounts: { mapped: snap.ledger.filter((l) => l.status === 'mapped').length, orphan: snap.ledger.filter((l) => l.status === 'orphan').length, staged: snap.ledger.filter((l) => l.status === 'staged').length } };
  report.finishedAt = new Date().toISOString();
  report.summary = { total: report.checks.length, passed: report.checks.filter((c) => c.ok).length, failed: report.failures.length };
  fs.writeFileSync(path.join(OUT, 'wp-f-migration-e2e.json'), JSON.stringify(report, null, 2));
  await client.end();
  console.log('SUMMARY_F_MIGRATION', JSON.stringify(report.summary));
  process.exit(report.failures.length ? 1 : 0);
})().catch((e) => {
  report.failures.push({ name: 'script_error', detail: String(e && e.stack || e) });
  try { fs.writeFileSync(path.join(OUT, 'wp-f-migration-e2e.json'), JSON.stringify(report, null, 2)); } catch (_) {}
  console.error('SCRIPT_ERROR', e); process.exit(1);
});