'use strict';

/**
 * FIX03-ACCEPTANCE-FIX03 WP-A/WP-B integration proof for truthful recovery
 * status, durable write-ahead manifests, committed-before-manifest discovery,
 * real process termination and fail-closed malformed input handling.
 *
 * Whitelisted local DB test_hse_fix03_safety @ 127.0.0.1:55433 only.
 */
const fs = require('fs');
const path = require('path');
const { spawn, spawnSync } = require('child_process');
const { Client } = require('../node_modules/pg');
const safety = require('./lib/fix03-test-safety.cjs');
const runManifest = require('./lib/fix03-run-manifest.cjs');

const DB = safety.validateTargetConfig({ host: '127.0.0.1', port: 55433, user: 'postgres', database: 'test_hse_fix03_safety' });
const args = process.argv.slice(2);
const getArg = (n, d) => { const i = args.indexOf(n); return i >= 0 && args[i + 1] ? args[i + 1] : d; };
const OUT = getArg('--report', null);
const TMP = getArg('--tmp', 'F:\\hse-preproduction-fix03\\tmp\\fix03-recovery');
const MANIFEST_DIR = getArg('--dir', path.join(TMP, 'manifests'));
const CHILD = path.join(__dirname, 'fix03-safety-cleanup-child.cjs');
const RECOVER = path.join(__dirname, 'fix03-recover-run-manifests.cjs');
const { OVERALL_STATUS, RECOVERY_EXIT_CODES } = runManifest;

function rmrf(p) { try { fs.rmSync(p, { recursive: true, force: true }); } catch (_) {} }
function wait(ms) { return new Promise((r) => setTimeout(r, ms)); }
async function waitFile(p, timeoutMs) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    if (fs.existsSync(p)) {
      try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch (_) {}
    }
    await wait(100);
  }
  throw new Error('timeout waiting for ' + p);
}

async function countSeeded(client, seeded) {
  const out = {};
  const q = async (sql, params) => (await client.query(sql, params)).rows[0].n;
  out.employee = await q('SELECT count(*)::int AS n FROM public.employee WHERE id=$1', [seeded.employee]);
  out.user = await q('SELECT count(*)::int AS n FROM public.users WHERE id=$1', [seeded.user]);
  out.binding = await q('SELECT count(*)::int AS n FROM public.wechat_user_bindings WHERE id=$1', [seeded.binding]);
  out.hazard = await q('SELECT count(*)::int AS n FROM public.hazards WHERE id=$1', [seeded.hazard]);
  out.attachment = await q('SELECT count(*)::int AS n FROM public.biz_attachments WHERE id=$1', [seeded.attachment]);
  out.patrol = await q('SELECT count(*)::int AS n FROM public.grid_inspection_records WHERE id=$1', [seeded.patrol]);
  out.outbox = await q("SELECT count(*)::int AS n FROM public.pg_sync_outbox WHERE aggregate_type='hazard' AND aggregate_id=$1", [seeded.hazard]);
  out.versions = await q('SELECT count(*)::int AS n FROM public.hazard_versions WHERE hazard_id=$1', [seeded.hazard]);
  out.audit = await q("SELECT count(*)::int AS n FROM public.sys_operation_log WHERE target_type='hazard' AND target_id=$1 AND action='fix02_audit'", [seeded.hazard]);
  out.login = await q('SELECT count(*)::int AS n FROM public.login_attempts WHERE username = (SELECT phone FROM public.employee WHERE id=$1)', [seeded.employee]);
  return out;
}

async function countSeededWhenEmployeeGone(client, seeded, before) {
  const out = await countSeeded(client, seeded);
  // After employee deletion, the login lookup subquery returns NULL; verify
  // remaining dependent rows directly by captured IDs / runTag-independent IDs.
  out.outbox = (await client.query("SELECT count(*)::int AS n FROM public.pg_sync_outbox WHERE aggregate_type='hazard' AND aggregate_id=$1", [seeded.hazard])).rows[0].n;
  out.versions = (await client.query('SELECT count(*)::int AS n FROM public.hazard_versions WHERE hazard_id=$1', [seeded.hazard])).rows[0].n;
  out.audit = (await client.query("SELECT count(*)::int AS n FROM public.sys_operation_log WHERE target_type='hazard' AND target_id=$1 AND action='fix02_audit'", [seeded.hazard])).rows[0].n;
  out.login = before && before.login ? (await client.query('SELECT count(*)::int AS n FROM public.login_attempts WHERE username=$1', [before.loginPhone])).rows[0].n : 0;
  return out;
}

function spawnChild(mode, tagPrefix, manifestDir = MANIFEST_DIR) {
  const marker = path.join(TMP, `${tagPrefix}-marker.json`);
  const result = path.join(TMP, `${tagPrefix}-result.json`);
  for (const p of [marker, result]) { try { fs.unlinkSync(p); } catch (_) {} }
  const child = spawn(process.execPath, [CHILD, mode, marker, result, manifestDir], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  let stderr = '';
  child.stderr.on('data', (d) => { stderr += String(d); });
  const exitPromise = new Promise((resolve) => child.on('exit', (code, signal) => resolve({ code, signal })));
  return { child, marker, result, exitPromise, stderr: () => stderr };
}

async function forceKillAndConfirmOrphan(client, tagPrefix, manifestDir = MANIFEST_DIR) {
  const c = spawnChild('crash', tagPrefix, manifestDir);
  const marker = await waitFile(c.marker, 20000);
  // Forcible termination without running any user cleanup handler.
  try { c.child.kill('SIGKILL'); } catch (_) { try { c.child.kill(); } catch (_) {} }
  const exit = await c.exitPromise;
  await wait(200);
  const manifest = runManifest.readManifest(marker.manifestPath);
  const residualBefore = await countSeeded(client, marker.seeded);
  return { marker, exit, manifest, residualBefore, stderr: c.stderr() };
}

function runRecoverCli({ tag = null, dir = MANIFEST_DIR, reportPath }) {
  const cliArgs = [RECOVER, '--dir', dir];
  if (tag) cliArgs.push('--tag', tag);
  cliArgs.push('--report', reportPath);
  const res = spawnSync(process.execPath, cliArgs, { encoding: 'utf8', timeout: 60000, windowsHide: true });
  let report = null;
  if (fs.existsSync(reportPath)) {
    try { report = JSON.parse(fs.readFileSync(reportPath, 'utf8')); } catch (_) {}
  }
  return { cli: res, report };
}

function cliReportPath(name) { return path.join(TMP, `recover-${name}-${Date.now()}.json`); }

(async () => {
  rmrf(TMP); fs.mkdirSync(MANIFEST_DIR, { recursive: true });
  const report = {
    generatedAt: new Date().toISOString(), database: DB.database, platform: process.platform,
    node: process.version, manifestDir: MANIFEST_DIR, exitCodes: RECOVERY_EXIT_CODES, cases: {}, allPass: true,
  };
  const client = new Client({ ...DB, connectionTimeoutMillis: 5000 });
  await client.connect();
  const setCase = (name, detail) => {
    report.cases[name] = detail;
    if (!detail.pass) report.allPass = false;
  };
  try {
    report.identity = await safety.verifyDatabaseIdentity(client, DB);

    // ---- Case 1: forced termination leaves orphan rows + active manifest; external recovery cleans ----
    {
      const run = await forceKillAndConfirmOrphan(client, 'crash1');
      const seededAll = Object.values(run.residualBefore).every((n) => n >= 1);
      const activeManifest = run.manifest.status === 'active';
      const rp = cliReportPath('case1');
      const { cli, report: cliReport } = runRecoverCli({ tag: run.marker.runTag, reportPath: rp });
      const after = await countSeeded(client, run.marker.seeded);
      const residualAfter = Object.values(after).every((n) => n === 0);
      const recoveredManifest = runManifest.readManifest(run.marker.manifestPath);
      const del = (cliReport && cliReport.results && cliReport.results[0] && cliReport.results[0].cleanup && cliReport.results[0].cleanup.deleted) || {};
      const deletedAllKinds = ['employees', 'users', 'bindings', 'hazards', 'attachments', 'patrols', 'outbox', 'versions', 'hazardAudit', 'loginAttempts'].every((k) => (del[k] || 0) >= 1);
      const pass = run.exit.code !== 0 || run.exit.signal !== null ? (seededAll && activeManifest && cli.status === 0 && cliReport && cliReport.allOk === true && cliReport.overallStatus === OVERALL_STATUS.ALL_AUTO_SUCCESS && cliReport.exitCode === 0 && cliReport.processed === 1 && cliReport.recovered === 1 && cliReport.manualReviewRequired === 0 && residualAfter && recoveredManifest.status === 'recovered' && deletedAllKinds) : false;
      setCase('forcedKillOrphanRecovery', {
        pass, runTag: run.marker.runTag, childExit: run.exit, manifestStatusBefore: run.manifest.status, residualBefore: run.residualBefore,
        recoveryExitCode: cli.status, recoverySummary: cliReport && { scanned: cliReport.scanned, processed: cliReport.processed, recovered: cliReport.recovered, failed: cliReport.failed, manualReviewRequired: cliReport.manualReviewRequired, skipped: cliReport.skipped, allOk: cliReport.allOk, overallStatus: cliReport.overallStatus, exitCode: cliReport.exitCode },
        recoveryResult: cliReport && cliReport.results && cliReport.results[0] && { skipped: cliReport.results[0].skipped, ok: cliReport.results[0].ok, status: cliReport.results[0].status, deleted: del, residual: cliReport.results[0].cleanup && cliReport.results[0].cleanup.residual },
        residualAfter, manifestStatusAfter: recoveredManifest.status, deletedAllKinds, stderr: run.stderr, reportPath: rp,
      });

      // ---- Case 2: repeated recovery is idempotent ----
      const rp2 = cliReportPath('case2');
      const again = runRecoverCli({ tag: run.marker.runTag, reportPath: rp2 });
      const repeatPass = again.cli.status === 0 && again.report && again.report.allOk === true && again.report.results.length === 1 && again.report.results[0].skipped === true && /status=recovered/.test(again.report.results[0].reason || '');
      setCase('repeatedRecoveryIdempotent', { pass: repeatPass, exitCode: again.cli.status, summary: again.report && { allOk: again.report.allOk, overallStatus: again.report.overallStatus, exitCode: again.report.exitCode }, result: again.report && again.report.results[0], residualAfter: await countSeeded(client, run.marker.seeded), reportPath: rp2 });
    }

    // ---- Case 3: cleanup failure rolls back all deletes; manifest stays active; later recovery succeeds ----
    {
      const run = await forceKillAndConfirmOrphan(client, 'crash2');
      const manifest = runManifest.readManifest(run.marker.manifestPath);
      let injected = false;
      const wrapped = {
        async query(sql, params) {
          if (!injected && /DELETE FROM public\.hazards\b/.test(String(sql))) {
            injected = true;
            const e = new Error('INJECTED_CLEANUP_FAILURE at hazard delete');
            e.code = 'INJECTED_CLEANUP_FAILURE';
            throw e;
          }
          return client.query(sql, params);
        },
      };
      let errCode = null;
      try { await runManifest.cleanupRunStrict(wrapped, manifest); } catch (e) { errCode = e.code; }
      const afterFailure = await countSeeded(client, run.marker.seeded);
      const unchangedAfterFailure = Object.entries(afterFailure).every(([k, v]) => v === run.residualBefore[k]);
      const manifestStillActive = runManifest.readManifest(run.marker.manifestPath).status === 'active';
      const rp = cliReportPath('case3');
      const { cli, report: cliReport } = runRecoverCli({ tag: run.marker.runTag, reportPath: rp });
      const afterRecover = await countSeeded(client, run.marker.seeded);
      const pass = injected && errCode === 'INJECTED_CLEANUP_FAILURE' && unchangedAfterFailure && manifestStillActive && cli.status === 0 && cliReport && cliReport.allOk === true && cliReport.recovered === 1 && Object.values(afterRecover).every((n) => n === 0);
      setCase('cleanupFailureRollbackThenRecover', {
        pass, runTag: run.marker.runTag, injectedErrorCode: errCode, rowsBeforeFailure: run.residualBefore, rowsAfterFailure: afterFailure,
        allRowsUnchangedAfterRollback: unchangedAfterFailure, manifestStillActive, recoveryExitCode: cli.status,
        recoverySummary: cliReport && { processed: cliReport.processed, recovered: cliReport.recovered, failed: cliReport.failed, allOk: cliReport.allOk, overallStatus: cliReport.overallStatus, exitCode: cliReport.exitCode },
        rowsAfterRecovery: afterRecover, reportPath: rp,
      });
    }

    // ---- Case 4: concurrent recovery serialized by advisory lock; one recovers, other skips ----
    {
      const run = await forceKillAndConfirmOrphan(client, 'crash3');
      const reports = [path.join(TMP, `concurrent-a-${run.marker.runTag}.json`), path.join(TMP, `concurrent-b-${run.marker.runTag}.json`)];
      for (const p of reports) { try { fs.unlinkSync(p); } catch (_) {} }
      const spawnCli = (reportPath) => new Promise((resolve) => {
        const c = spawn(process.execPath, [RECOVER, '--dir', MANIFEST_DIR, '--tag', run.marker.runTag, '--report', reportPath], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
        let err = ''; c.stderr.on('data', (d) => { err += String(d); });
        c.on('exit', (code) => resolve({ code, err }));
      });
      const [a, b] = await Promise.all([spawnCli(reports[0]), spawnCli(reports[1])]);
      const ra = fs.existsSync(reports[0]) ? JSON.parse(fs.readFileSync(reports[0], 'utf8')) : null;
      const rb = fs.existsSync(reports[1]) ? JSON.parse(fs.readFileSync(reports[1], 'utf8')) : null;
      const all = [ra, rb].filter(Boolean).flatMap((r) => r.results || []);
      const recoveredCount = all.filter((x) => x.skipped === false && x.ok === true).length;
      const skippedCount = all.filter((x) => x.skipped === true).length;
      const after = await countSeeded(client, run.marker.seeded);
      const manifest = runManifest.readManifest(run.marker.manifestPath);
      const reportsOk = [ { code: a.code, r: ra }, { code: b.code, r: rb } ].every(({ code, r }) => {
        if (!r) return false;
        if (r.lockBusy > 0) return code === 4 && r.exitCode === 4 && r.allOk === false && r.overallStatus === OVERALL_STATUS.LOCK_BUSY_RETRY_REQUIRED && r.recovered === 0 && r.failed === 0;
        return code === 0 && r.exitCode === 0 && r.allOk === true && r.overallStatus === OVERALL_STATUS.ALL_AUTO_SUCCESS && r.failed === 0;
      });
      const pass = reportsOk && ra && rb && ra.failed === 0 && rb.failed === 0 && recoveredCount === 1 && skippedCount >= 1
        && all.every((x) => x.ok !== false || (x.lockBusy === true && x.status === 'in_progress_other_process'))
        && Object.values(after).every((n) => n === 0) && manifest.status === 'recovered';
      setCase('concurrentRecovery', {
        pass, runTag: run.marker.runTag, exitA: a.code, exitB: b.code,
        summaryA: ra && { allOk: ra.allOk, overallStatus: ra.overallStatus, exitCode: ra.exitCode, recovered: ra.recovered, lockBusy: ra.lockBusy },
        summaryB: rb && { allOk: rb.allOk, overallStatus: rb.overallStatus, exitCode: rb.exitCode, recovered: rb.recovered, lockBusy: rb.lockBusy },
        resultsA: ra && ra.results, resultsB: rb && rb.results,
        recoveredCount, skippedCount, rowsAfter: after, manifestStatusAfter: manifest.status, stderrA: a.err, stderrB: b.err,
      });
    }

    // ---- Case 4c: FIX04 P1 - all tasks lock busy must NOT report success; retry after lock release recovers ----
    {
      const run = await forceKillAndConfirmOrphan(client, 'lockbusy');
      const lockKey = `FIX02-RECOVER:${run.marker.runTag}`;
      await client.query('SELECT pg_advisory_lock(hashtext($1))', [lockKey]);
      const rpBusy = cliReportPath('lockbusy');
      let busy;
      try {
        busy = runRecoverCli({ tag: run.marker.runTag, reportPath: rpBusy });
      } finally {
        await client.query('SELECT pg_advisory_unlock(hashtext($1))', [lockKey]).catch(() => {});
      }
      const rowsWhileBusy = await countSeeded(client, run.marker.seeded);
      const manifestWhileBusy = runManifest.readManifest(run.marker.manifestPath);
      const busyPass = busy.cli.status === 4 && busy.report && busy.report.allOk === false
        && busy.report.overallStatus === OVERALL_STATUS.LOCK_BUSY_RETRY_REQUIRED && busy.report.exitCode === 4
        && busy.report.recovered === 0 && busy.report.lockBusy === 1 && busy.report.processed === 0
        && busy.report.results && busy.report.results[0] && busy.report.results[0].lockBusy === true
        && busy.report.results[0].retryable === true
        && Object.values(rowsWhileBusy).every((n) => n >= 1) && manifestWhileBusy.status === 'active';
      const rpRetry = cliReportPath('lockbusy-retry');
      const retry = runRecoverCli({ tag: run.marker.runTag, reportPath: rpRetry });
      const rowsAfterRetry = await countSeeded(client, run.marker.seeded);
      const pass = busyPass && retry.cli.status === 0 && retry.report && retry.report.allOk === true
        && retry.report.recovered === 1 && retry.report.lockBusy === 0
        && Object.values(rowsAfterRetry).every((n) => n === 0)
        && runManifest.readManifest(run.marker.manifestPath).status === 'recovered';
      setCase('allTasksLockBusyNotReportedAsSuccess', {
        pass, runTag: run.marker.runTag, busyExitCode: busy.cli.status,
        busySummary: busy.report && { allOk: busy.report.allOk, overallStatus: busy.report.overallStatus, exitCode: busy.report.exitCode, recovered: busy.report.recovered, lockBusy: busy.report.lockBusy, processed: busy.report.processed, results: busy.report.results },
        rowsWhileBusy, manifestStatusWhileBusy: manifestWhileBusy.status,
        retryExitCode: retry.cli.status, retrySummary: retry.report && { allOk: retry.report.allOk, overallStatus: retry.report.overallStatus, exitCode: retry.report.exitCode, recovered: retry.report.recovered, lockBusy: retry.report.lockBusy },
        rowsAfterRetry, reportPaths: [rpBusy, rpRetry],
      });
    }

    // ---- Case 4b: concurrent recovery of DIFFERENT tasks never cross-deletes a bystander task ----
    {
      const concDir = path.join(TMP, 'concurrent-diff');
      fs.mkdirSync(concDir, { recursive: true });
      const runA = await forceKillAndConfirmOrphan(client, 'diff-a', concDir);
      const runB = await forceKillAndConfirmOrphan(client, 'diff-b', concDir);
      const bystander = await forceKillAndConfirmOrphan(client, 'diff-bystander', concDir);
      const spawnTagged = (tag, reportPath) => new Promise((resolve) => {
        const c = spawn(process.execPath, [RECOVER, '--dir', concDir, '--tag', tag, '--report', reportPath], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
        let err = ''; c.stderr.on('data', (d) => { err += String(d); });
        c.on('exit', (code) => resolve({ code, err }));
      });
      const rpA = path.join(TMP, 'diff-a-report.json');
      const rpB = path.join(TMP, 'diff-b-report.json');
      const [a, b] = await Promise.all([spawnTagged(runA.marker.runTag, rpA), spawnTagged(runB.marker.runTag, rpB)]);
      const ra = fs.existsSync(rpA) ? JSON.parse(fs.readFileSync(rpA, 'utf8')) : null;
      const rb = fs.existsSync(rpB) ? JSON.parse(fs.readFileSync(rpB, 'utf8')) : null;
      const afterA = await countSeeded(client, runA.marker.seeded);
      const afterB = await countSeeded(client, runB.marker.seeded);
      const bystanderAfter = await countSeeded(client, bystander.marker.seeded);
      const bystanderManifest = runManifest.readManifest(bystander.marker.manifestPath);
      const pass = a.code === 0 && b.code === 0 && ra && rb && ra.allOk === true && rb.allOk === true
        && Object.values(afterA).every((n) => n === 0) && Object.values(afterB).every((n) => n === 0)
        && Object.values(bystanderAfter).every((n) => n >= 1) && bystanderManifest.status === 'active';
      const cleanupRp = path.join(TMP, 'diff-bystander-report.json');
      const cleanup = runRecoverCli({ tag: bystander.marker.runTag, dir: concDir, reportPath: cleanupRp });
      const bystanderFinal = await countSeeded(client, bystander.marker.seeded);
      setCase('concurrentDifferentTasksNoCrossDeletion', {
        pass: pass && cleanup.cli.status === 0 && cleanup.report && cleanup.report.allOk === true && Object.values(bystanderFinal).every((n) => n === 0),
        runTagA: runA.marker.runTag, runTagB: runB.marker.runTag, bystanderTag: bystander.marker.runTag,
        exitA: a.code, exitB: b.code, rowsAfterA: afterA, rowsAfterB: afterB,
        bystanderRowsBeforeOwnRecovery: bystanderAfter, bystanderManifestStatus: bystanderManifest.status,
        bystanderCleanupExitCode: cleanup.cli.status, bystanderRowsAfterOwnRecovery: bystanderFinal,
      });
    }

    // ---- Case 5: ownership proof mismatch preserves row, exits 3, allOk=false, requires manual review ----
    {
      const run = await forceKillAndConfirmOrphan(client, 'crash4');
      const before = await countSeeded(client, run.marker.seeded);
      before.loginPhone = (await client.query('SELECT phone FROM public.employee WHERE id=$1', [run.marker.seeded.employee])).rows[0].phone;
      const originalDesc = `${run.marker.runTag} 合成隐患：中断恢复演练`;
      await client.query('UPDATE public.hazards SET description=$1 WHERE id=$2', ['NOT_OWNED_PROOF_MISMATCH', run.marker.seeded.hazard]);
      const rp = cliReportPath('case5');
      const { cli, report: cliReport } = runRecoverCli({ tag: run.marker.runTag, reportPath: rp });
      const after = await countSeededWhenEmployeeGone(client, run.marker.seeded, before);
      const manifest = runManifest.readManifest(run.marker.manifestPath);
      const result = cliReport && cliReport.results && cliReport.results[0];
      const preserved = result && result.cleanup && result.cleanup.preservedUncertain || [];
      const hazardPreserved = preserved.some((x) => x.kind === 'hazard' && Number(x.id) === Number(run.marker.seeded.hazard));
      const pass = cli.status === RECOVERY_EXIT_CODES[OVERALL_STATUS.MANUAL_REVIEW_REQUIRED]
        && cliReport && cliReport.allOk === false && cliReport.overallStatus === OVERALL_STATUS.MANUAL_REVIEW_REQUIRED
        && cliReport.exitCode === 3 && cliReport.manualReviewRequired === 1 && cliReport.failed === 0
        && result && result.ok === false && result.manualReviewRequired === true && result.cleanup.manualReviewRequired === true
        && result.cleanup.ok === false && hazardPreserved && after.hazard === 1 && manifest.status === 'manual_review';
      // Test teardown: restore proof and explicitly resolve manual review, then recover.
      await client.query('UPDATE public.hazards SET description=$1 WHERE id=$2', [originalDesc, run.marker.seeded.hazard]);
      const m2 = runManifest.readManifest(run.marker.manifestPath);
      m2.status = 'active';
      runManifest.writeManifestAtomic(run.marker.manifestPath, m2);
      const rpFinal = cliReportPath('case5-final');
      const finalRun = runRecoverCli({ tag: run.marker.runTag, reportPath: rpFinal });
      const finalAfter = await countSeeded(client, run.marker.seeded);
      setCase('ownershipProofMismatchPreserved', {
        pass: pass && finalRun.cli.status === 0 && finalRun.report && finalRun.report.allOk === true && Object.values(finalAfter).every((n) => n === 0),
        runTag: run.marker.runTag, recoveryExitCode: cli.status, recoverySummary: cliReport && { processed: cliReport.processed, recovered: cliReport.recovered, manualReviewRequired: cliReport.manualReviewRequired, failed: cliReport.failed, inputErrors: cliReport.inputErrors, allOk: cliReport.allOk, overallStatus: cliReport.overallStatus, exitCode: cliReport.exitCode },
        resultOk: result && result.ok, resultStatus: result && result.status, statusAfterFirstRecovery: manifest.status,
        preservedUncertain: preserved, rowsAfterFirstRecovery: after,
        manualReviewResolutionExitCode: finalRun.cli.status, rowsAfterManualResolution: finalAfter, reportPath: rp,
      });
    }

    // ---- Case 6: multi-task partial auto success + partial manual review; aggregate truth and no reprocessing ----
    {
      const multiDir = path.join(TMP, 'multi');
      fs.mkdirSync(multiDir, { recursive: true });
      const okRun = await forceKillAndConfirmOrphan(client, 'multi-ok', multiDir);
      const manRun = await forceKillAndConfirmOrphan(client, 'multi-manual', multiDir);
      await client.query('UPDATE public.hazards SET description=$1 WHERE id=$2', ['NOT_OWNED_PROOF_MISMATCH_MULTI', manRun.marker.seeded.hazard]);
      const rp = cliReportPath('multi-1');
      const first = runRecoverCli({ dir: multiDir, reportPath: rp });
      const okManifestAfterFirst = runManifest.readManifest(okRun.marker.manifestPath);
      const manualManifestAfterFirst = runManifest.readManifest(manRun.marker.manifestPath);
      const okAfter = await countSeeded(client, okRun.marker.seeded);
      const manualAfter = await countSeeded(client, manRun.marker.seeded);
      const firstPass = first.cli.status === 3 && first.report && first.report.allOk === false && first.report.overallStatus === OVERALL_STATUS.MANUAL_REVIEW_REQUIRED
        && first.report.recovered === 1 && first.report.manualReviewRequired === 1 && first.report.failed === 0 && first.report.exitCode === 3
        && okManifestAfterFirst.status === 'recovered' && Object.values(okAfter).every((n) => n === 0)
        && manualManifestAfterFirst.status === 'manual_review' && manualAfter.hazard === 1;
      const rp2 = cliReportPath('multi-2');
      const second = runRecoverCli({ dir: multiDir, reportPath: rp2 });
      const okManifestAfterSecond = runManifest.readManifest(okRun.marker.manifestPath);
      // add a corrupt manifest to the same directory: aggregate input error must
      // not reprocess already-recovered tasks and manual_review remains pending.
      const corrupt = path.join(multiDir, 'FIX03-CORRUPT-SIBLING.json');
      fs.writeFileSync(corrupt, '{"truncated":', 'utf8');
      const rp2b = cliReportPath('multi-2b');
      const third = runRecoverCli({ dir: multiDir, reportPath: rp2b });
      const okManifestAfterThird = runManifest.readManifest(okRun.marker.manifestPath);
      const secondPass = second.cli.status === 3 && second.report && second.report.allOk === false && second.report.manualReviewRequired === 1
        && second.report.recovered === 0 && second.report.skipped >= 2 && second.report.failed === 0
        && okManifestAfterSecond.status === 'recovered' && okManifestAfterSecond.recoveredAt === okManifestAfterFirst.recoveredAt;
      const thirdPass = third.cli.status === 2 && third.report && third.report.allOk === false && third.report.overallStatus === OVERALL_STATUS.INPUT_OR_IDENTITY_ERROR
        && third.report.inputErrors === 1 && third.report.manualReviewRequired === 1 && third.report.recovered === 0
        && okManifestAfterThird.status === 'recovered' && okManifestAfterThird.recoveredAt === okManifestAfterFirst.recoveredAt;
      try { fs.unlinkSync(corrupt); } catch (_) {}
      // cleanup test rows: resolve manual after restoring proof
      const originalDesc = `${manRun.marker.runTag} 合成隐患：中断恢复演练`;
      await client.query('UPDATE public.hazards SET description=$1 WHERE id=$2', [originalDesc, manRun.marker.seeded.hazard]);
      const mm = runManifest.readManifest(manRun.marker.manifestPath);
      mm.status = 'active';
      runManifest.writeManifestAtomic(manRun.marker.manifestPath, mm);
      const rp3 = cliReportPath('multi-3');
      const final = runRecoverCli({ tag: manRun.marker.runTag, dir: multiDir, reportPath: rp3 });
      const manualFinal = await countSeeded(client, manRun.marker.seeded);
      setCase('multiTaskPartialManualReview', {
        pass: firstPass && secondPass && thirdPass && final.cli.status === 0 && final.report && final.report.allOk === true && Object.values(manualFinal).every((n) => n === 0),
        exitCodeFirst: first.cli.status, summaryFirst: first.report && { scanned: first.report.scanned, processed: first.report.processed, recovered: first.report.recovered, manualReviewRequired: first.report.manualReviewRequired, failed: first.report.failed, allOk: first.report.allOk, overallStatus: first.report.overallStatus, exitCode: first.report.exitCode },
        statusesAfterFirst: { ok: okManifestAfterFirst.status, manual: manualManifestAfterFirst.status },
        rowsAfterFirst: { ok: okAfter, manual: manualAfter },
        exitCodeSecond: second.cli.status, summarySecond: second.report && { scanned: second.report.scanned, processed: second.report.processed, recovered: second.report.recovered, manualReviewRequired: second.report.manualReviewRequired, skipped: second.report.skipped, allOk: second.report.allOk, overallStatus: second.report.overallStatus, exitCode: second.report.exitCode },
        okManifestUntouchedOnSecondRun: okManifestAfterSecond.recoveredAt === okManifestAfterFirst.recoveredAt,
        exitCodeWithCorruptSibling: third.cli.status, summaryWithCorruptSibling: third.report && { scanned: third.report.scanned, processed: third.report.processed, recovered: third.report.recovered, manualReviewRequired: third.report.manualReviewRequired, inputErrors: third.report.inputErrors, skipped: third.report.skipped, allOk: third.report.allOk, overallStatus: third.report.overallStatus, exitCode: third.report.exitCode },
        okManifestUntouchedWithCorruptSibling: okManifestAfterThird.recoveredAt === okManifestAfterFirst.recoveredAt,
        finalResolutionExitCode: final.cli.status, finalRows: manualFinal, reportPath: rp,
      });
    }

    // ---- Case 7: crash BEFORE DB commit: WAL manifest has IDs, DB rolled back, recovery handles absent rows ----
    {
      const c = spawnChild('crash_before_commit', 'wal-before');
      const marker = await waitFile(c.marker, 20000);
      const exit = await c.exitPromise;
      await wait(300);
      const manifestBefore = runManifest.readManifest(marker.manifestPath);
      const dbBefore = await countSeeded(client, marker.seeded);
      const rp = cliReportPath('wal-before');
      const { cli, report: cliReport } = runRecoverCli({ tag: marker.runTag, reportPath: rp });
      const manifestAfter = runManifest.readManifest(marker.manifestPath);
      const dbAfter = await countSeeded(client, marker.seeded);
      const pass = exit.code === 86 && marker.phase === 'manifest_recorded_before_commit'
        && manifestBefore.status === 'pending_commit' && manifestBefore.records.hazard.length === 1
        && Object.values(dbBefore).every((n) => n === 0)
        && cli.status === 0 && cliReport && cliReport.allOk === true && cliReport.recovered === 1
        && manifestAfter.status === 'recovered' && Object.values(dbAfter).every((n) => n === 0);
      setCase('crashBeforeCommitWalAbsentRows', {
        pass, runTag: marker.runTag, childExit: exit, phase: marker.phase, manifestStatusBefore: manifestBefore.status,
        manifestRecordedHazardIds: manifestBefore.records.hazard.length, dbRowsBeforeRecovery: dbBefore,
        recoveryExitCode: cli.status, recoverySummary: cliReport && { processed: cliReport.processed, recovered: cliReport.recovered, allOk: cliReport.allOk, overallStatus: cliReport.overallStatus, exitCode: cliReport.exitCode },
        skippedAbsent: cliReport && cliReport.results && cliReport.results[0] && cliReport.results[0].cleanup && cliReport.results[0].cleanup.skippedAbsent,
        manifestStatusAfter: manifestAfter.status, dbRowsAfterRecovery: dbAfter, reportPath: rp,
      });
    }

    // ---- Case 8: abrupt exit AFTER DB COMMIT but BEFORE final manifest write; WAL has IDs, recovery cleans ----
    {
      const c = spawnChild('crash_after_commit', 'wal-after');
      const marker = await waitFile(c.marker, 20000);
      const exit = await c.exitPromise;
      await wait(200);
      const manifestBefore = runManifest.readManifest(marker.manifestPath);
      const dbBefore = await countSeeded(client, marker.seeded);
      const rp = cliReportPath('wal-after');
      const { cli, report: cliReport } = runRecoverCli({ tag: marker.runTag, reportPath: rp });
      const manifestAfter = runManifest.readManifest(marker.manifestPath);
      const dbAfter = await countSeeded(client, marker.seeded);
      const pass = exit.code === 87 && marker.phase === 'committed_before_final_manifest'
        && manifestBefore.status === 'pending_commit' && manifestBefore.records.hazard.length === 1
        && Object.values(dbBefore).every((n) => n >= 1)
        && cli.status === 0 && cliReport && cliReport.allOk === true && cliReport.recovered === 1
        && manifestAfter.status === 'recovered' && Object.values(dbAfter).every((n) => n === 0);
      setCase('crashAfterCommitBeforeFinalManifestRecovered', {
        pass, runTag: marker.runTag, childExit: exit, phase: marker.phase, manifestStatusBefore: manifestBefore.status,
        manifestRecordedHazardIds: manifestBefore.records.hazard.length, dbRowsAfterCommitBeforeRecovery: dbBefore,
        recoveryExitCode: cli.status, recoverySummary: cliReport && { processed: cliReport.processed, recovered: cliReport.recovered, allOk: cliReport.allOk, overallStatus: cliReport.overallStatus, exitCode: cliReport.exitCode },
        manifestStatusAfter: manifestAfter.status, dbRowsAfterRecovery: dbAfter, reportPath: rp,
      });
    }

    // ---- Case 9: committed rows exist but manifest has NO recorded IDs (simulated total loss); run-scoped proof discovery recovers ----
    {
      const c = spawnChild('crash_after_commit', 'discovery');
      const marker = await waitFile(c.marker, 20000);
      const exit = await c.exitPromise;
      await wait(200);
      const dbBefore = await countSeeded(client, marker.seeded);
      const m = runManifest.readManifest(marker.manifestPath);
      m.records = { ...m.records, employee: [], user: [], binding: [], hazard: [], patrol: [], attachment: [] };
      m.employeeIds = []; m.userIds = []; m.bindingIds = []; m.hazardIds = []; m.patrolIds = []; m.attachmentIds = [];
      runManifest.writeManifestAtomic(marker.manifestPath, m);
      const rp = cliReportPath('discovery');
      const { cli, report: cliReport } = runRecoverCli({ tag: marker.runTag, reportPath: rp });
      const manifestAfter = runManifest.readManifest(marker.manifestPath);
      const dbAfter = await countSeeded(client, marker.seeded);
      const cleanup = cliReport && cliReport.results && cliReport.results[0] && cliReport.results[0].cleanup;
      const discoveredKinds = new Set((cleanup && cleanup.discoveredUnrecorded && cleanup.discoveredUnrecorded.entries || []).map((e) => e.kind));
      const pass = exit.code === 87 && Object.values(dbBefore).every((n) => n >= 1)
        && cli.status === 0 && cliReport && cliReport.allOk === true && cliReport.recovered === 1
        && cleanup && cleanup.discoveredUnrecorded.total >= 6
        && ['employee', 'user', 'binding', 'hazard', 'patrol', 'attachment'].every((k) => discoveredKinds.has(k))
        && manifestAfter.status === 'recovered' && Object.values(dbAfter).every((n) => n === 0);
      setCase('committedRowsMissingManifestIdsDiscoveredByProof', {
        pass, runTag: marker.runTag, childExit: exit, dbRowsBeforeRecovery: dbBefore,
        manifestRecordsCleared: true, recoveryExitCode: cli.status,
        discoverySummary: cleanup && cleanup.discoveredUnrecorded, deleted: cleanup && cleanup.deleted,
        recoverySummary: cliReport && { recovered: cliReport.recovered, allOk: cliReport.allOk, overallStatus: cliReport.overallStatus, exitCode: cliReport.exitCode },
        manifestStatusAfter: manifestAfter.status, dbRowsAfterRecovery: dbAfter, reportPath: rp,
      });
    }

    // ---- Case 10: corrupted/truncated/missing-field manifest and non-whitelisted DB fail closed with exit 2 and no writes ----
    {
      const inputDir = path.join(TMP, 'input');
      fs.mkdirSync(inputDir, { recursive: true });
      const badJson = path.join(inputDir, 'FIX03-BAD-JSON.json');
      fs.writeFileSync(badJson, '{"schemaVersion":"HSE-FIX03-ACCEPTANCE-FIX03-RUN-MANIFEST-1.1.0","runTag":"FIX03-BAD-JSON",', 'utf8');
      const missingField = path.join(inputDir, 'FIX03-MISSING-FIELD.json');
      const baseIdent = safety.makeTestIdentities('FIX03-MISSING-FIELD', 1700000000000);
      const mMissing = runManifest.createManifest({ runTag: 'FIX03-MISSING-FIELD', db: DB, appid: baseIdent.appid, identities: baseIdent });
      delete mMissing.records;
      fs.writeFileSync(missingField, JSON.stringify(mMissing), 'utf8');
      const prodDb = path.join(inputDir, 'FIX03-PROD-DB.json');
      const identProd = safety.makeTestIdentities('FIX03-PROD-DB', 1700000000001);
      const mProd = runManifest.createManifest({ runTag: 'FIX03-PROD-DB', db: DB, appid: identProd.appid, identities: identProd });
      mProd.database.database = 'hse_production';
      fs.writeFileSync(prodDb, JSON.stringify(mProd), 'utf8');
      const beforeRaw = { badJson: fs.readFileSync(badJson, 'utf8'), missingField: fs.readFileSync(missingField, 'utf8'), prodDb: fs.readFileSync(prodDb, 'utf8') };
      const totalBefore = (await client.query("SELECT (SELECT count(*) FROM public.employee) + (SELECT count(*) FROM public.users) + (SELECT count(*) FROM public.hazards) AS n")).rows[0].n;
      const rp = cliReportPath('input');
      const { cli, report: cliReport } = runRecoverCli({ dir: inputDir, reportPath: rp });
      const totalAfter = (await client.query("SELECT (SELECT count(*) FROM public.employee) + (SELECT count(*) FROM public.users) + (SELECT count(*) FROM public.hazards) AS n")).rows[0].n;
      const codes = (cliReport && cliReport.results || []).map((r) => r.errorCode).sort();
      const unchanged = fs.readFileSync(badJson, 'utf8') === beforeRaw.badJson && fs.readFileSync(missingField, 'utf8') === beforeRaw.missingField && fs.readFileSync(prodDb, 'utf8') === beforeRaw.prodDb;
      const pass = cli.status === 2 && cliReport && cliReport.allOk === false && cliReport.overallStatus === OVERALL_STATUS.INPUT_OR_IDENTITY_ERROR
        && cliReport.exitCode === 2 && cliReport.inputErrors === 3 && cliReport.manualReviewRequired === 0
        && codes.join(',') === ['MANIFEST_JSON_INVALID', 'MANIFEST_SCHEMA_INVALID', 'TEST_DB_NAME_REJECTED'].sort().join(',')
        && totalBefore === totalAfter && unchanged;
      setCase('malformedManifestAndInvalidDbFailClosed', {
        pass, exitCode: cli.status, summary: cliReport && { scanned: cliReport.scanned, processed: cliReport.processed, recovered: cliReport.recovered, failed: cliReport.failed, inputErrors: cliReport.inputErrors, manualReviewRequired: cliReport.manualReviewRequired, allOk: cliReport.allOk, overallStatus: cliReport.overallStatus, exitCode: cliReport.exitCode },
        errorCodes: codes, dbTotalRowsBefore: totalBefore, dbTotalRowsAfter: totalAfter, dbTotalsUnchanged: totalBefore === totalAfter, inputFilesUnchanged: unchanged, reportPath: rp,
      });
    }
  } catch (e) {
    report.allPass = false;
    report.error = String(e && e.stack || e);
  } finally {
    await client.end().catch(() => {});
  }
  console.log(JSON.stringify(report, null, 2));
  if (OUT) fs.writeFileSync(OUT, JSON.stringify(report, null, 2) + '\n');
  process.exitCode = report.allPass ? 0 : 1;
})();
