'use strict';

/**
 * FIX03-ACCEPTANCE-FIX02 WP-B recovery test child.
 *
 * Modes:
 *   signal : seed run-owned rows + persistent manifest, wait for a REAL OS
 *            SIGINT/SIGTERM/SIGHUP, then clean up only proven rows.
 *   crash  : seed rows + persistent manifest, then wait to be forcibly killed.
 *
 * The child never trusts IPC to invoke cleanup. Only the OS signal handler
 * (or external recovery script) performs cleanup. Whitelisted local DB only.
 */
const fs = require('fs');
const path = require('path');
const { Client } = require('../node_modules/pg');
const safety = require('./lib/fix03-test-safety.cjs');
const runManifest = require('./lib/fix03-run-manifest.cjs');

const mode = process.argv[2] || 'signal';
const markerPath = process.argv[3];
const resultPath = process.argv[4];
const manifestDir = process.argv[5] || runManifest.resolveManifestDir(path.join(__dirname, '..'));

const cfg = safety.validateTargetConfig({ host: '127.0.0.1', port: 55433, user: 'postgres', database: 'test_hse_fix03_safety' });
const runTag = safety.makeRunTag();
const ident = safety.makeTestIdentities(runTag, Date.now());
const appid = ident.appid;
const manifestFile = runManifest.manifestFilePath(manifestDir, runTag);

(async () => {
  fs.mkdirSync(manifestDir, { recursive: true });
  const client = new Client({ ...cfg, connectionTimeoutMillis: 5000 });
  await client.connect();
  const identity = await safety.verifyDatabaseIdentity(client, cfg);
  const manifest = runManifest.createManifest({ runTag, db: cfg, appid, identities: ident });
  let lastWriteReport = null;
  const persist = () => { lastWriteReport = runManifest.writeManifestAtomic(manifestFile, manifest); return lastWriteReport; };
  persist();

  await client.query('BEGIN');
  let seeded;
  try {
    const er = await client.query('INSERT INTO public.employee (employee_code, name, phone, is_deleted) VALUES ($1,$2,$3,false) RETURNING id', [ident.employeeCodes[0], `FIX02中断恢复演练-${runTag}`, ident.phones[0]]);
    runManifest.addRecord(manifest, 'employee', { id: Number(er.rows[0].id), phone: ident.phones[0], employeeCode: ident.employeeCodes[0] }, 'employeeIds');
    const ur = await client.query("INSERT INTO public.users (username, password_hash, real_name, role, department, phone, is_active, employee_id) VALUES ($1,'x','FIX02中断恢复演练','employee','安环部',$1,true,$2) RETURNING id", [ident.phones[0], er.rows[0].id]);
    runManifest.addRecord(manifest, 'user', { id: Number(ur.rows[0].id), username: ident.phones[0], phone: ident.phones[0], employeeId: Number(er.rows[0].id) }, 'userIds');
    const br = await client.query("INSERT INTO public.wechat_user_bindings (appid, openid, user_id, employee_id, bind_status, bind_method) VALUES ($1,$2,$3,$4,'active','password') RETURNING id", [appid, ident.openids.new, ur.rows[0].id, er.rows[0].id]);
    runManifest.addRecord(manifest, 'binding', { id: Number(br.rows[0].id), appid, openid: ident.openids.new, userId: Number(ur.rows[0].id), employeeId: Number(er.rows[0].id) }, 'bindingIds');
    const hr = await client.query('INSERT INTO public.hazards (description, status, client_request_id, submitter_user_id, submitter_employee_id, submitter_name) VALUES ($1,$2,$3,$4,$5,$6) RETURNING id', [`${runTag} 合成隐患：中断恢复演练`, 'pending', `fix02-${runTag}`, ur.rows[0].id, er.rows[0].id, 'FIX02中断恢复演练']);
    runManifest.addRecord(manifest, 'hazard', { id: Number(hr.rows[0].id), descriptionPrefix: runTag, clientRequestId: `fix02-${runTag}` }, 'hazardIds');
    const ar = await client.query("INSERT INTO public.biz_attachments (bucket, object_key, mime_type, size_bytes, sha256, uploader_user_id, uploader_employee_id) VALUES ('mock',$1,'image/png',1,$2,$3,$4) RETURNING id", [`fix02/${runTag}/a.png`, '0'.repeat(64), ur.rows[0].id, er.rows[0].id]);
    runManifest.addRecord(manifest, 'attachment', { id: Number(ar.rows[0].id), uploaderUserId: Number(ur.rows[0].id), objectKey: `fix02/${runTag}/a.png` }, 'attachmentIds');
    const pr = await client.query('INSERT INTO public.grid_inspection_records (client_request_id, submitter_user_id, submitter_employee_id, town) VALUES ($1,$2,$3,$4) RETURNING id', [`fix02-patrol-${runTag}`, ur.rows[0].id, er.rows[0].id, '预演乡镇']);
    runManifest.addRecord(manifest, 'patrol', { id: Number(pr.rows[0].id), clientRequestId: `fix02-patrol-${runTag}`, submitterEmployeeId: Number(er.rows[0].id) }, 'patrolIds');
    const vr = await client.query('INSERT INTO public.hazard_versions (hazard_id, version, change_type) VALUES ($1,$2,$3) RETURNING id, hazard_id, version, change_type, changed_by', [hr.rows[0].id, '1.0', 'create']);
    runManifest.addRecord(manifest, 'version', { id: Number(vr.rows[0].id), hazardId: Number(vr.rows[0].hazard_id), version: vr.rows[0].version, changeType: vr.rows[0].change_type, changedBy: vr.rows[0].changed_by }, 'versionIds');
    const or = await client.query("INSERT INTO public.pg_sync_outbox (aggregate_type, aggregate_id, sync_revision, event_type) VALUES ('hazard',$1,1,'upsert') RETURNING id, aggregate_type, aggregate_id, sync_revision, event_type", [hr.rows[0].id]);
    runManifest.addRecord(manifest, 'outbox', { id: Number(or.rows[0].id), aggregateType: or.rows[0].aggregate_type, aggregateId: Number(or.rows[0].aggregate_id), syncRevision: Number(or.rows[0].sync_revision), eventType: or.rows[0].event_type }, 'outboxIds');
    const aur = await client.query("INSERT INTO public.sys_operation_log (module, action, target_type, target_id) VALUES ('hazards','fix02_audit','hazard',$1) RETURNING id, module, action, target_type, target_id", [hr.rows[0].id]);
    runManifest.addRecord(manifest, 'audit', { id: Number(aur.rows[0].id), module: aur.rows[0].module, action: aur.rows[0].action, targetType: aur.rows[0].target_type, targetId: Number(aur.rows[0].target_id) }, 'auditIds');
    const lr = await client.query("INSERT INTO public.login_attempts (username, ip_address, success) VALUES ($1,$2,true) RETURNING id, username, ip_address, success, attempt_time::text AS attempt_time", [ident.phones[0], '127.0.0.1']);
    runManifest.addRecord(manifest, 'loginAttempt', { id: Number(lr.rows[0].id), username: lr.rows[0].username, ipAddress: lr.rows[0].ip_address, success: lr.rows[0].success, attemptTime: lr.rows[0].attempt_time }, 'loginAttemptIds');
    seeded = { employee: Number(er.rows[0].id), user: Number(ur.rows[0].id), binding: Number(br.rows[0].id), hazard: Number(hr.rows[0].id), attachment: Number(ar.rows[0].id), patrol: Number(pr.rows[0].id), loginAttempt: Number(lr.rows[0].id), outbox: Number(or.rows[0].id), version: Number(vr.rows[0].id), audit: Number(aur.rows[0].id) };

    // WP-B write-ahead manifest: all IDs + immutable proofs are durably
    // persisted BEFORE the DB transaction commits. If this write fails, the
    // transaction rolls back and no DB rows leak. If the process dies after
    // COMMIT but before the post-commit status update, recovery still has the
    // complete record list under status pending_commit.
    manifest.status = 'pending_commit';
    manifest.manifestRecordedBeforeCommitAt = new Date().toISOString();
    persist();
    if (mode === 'crash_before_commit') {
      fs.writeFileSync(markerPath, JSON.stringify({ ready: true, mode, phase: 'manifest_recorded_before_commit', runTag, manifestPath: manifestFile, manifestStatus: manifest.status, seeded, databaseIdentity: identity }, null, 2));
      // Abrupt process termination: PostgreSQL rolls back the uncommitted tx.
      process.exit(86);
    }
    await client.query('COMMIT');
    if (mode === 'crash_after_commit') {
      // Simulated abrupt termination in the exact window after DB COMMIT and
      // before the manifest is advanced to active. No cleanup handler runs.
      fs.writeFileSync(markerPath, JSON.stringify({ ready: true, mode, phase: 'committed_before_final_manifest', runTag, manifestPath: manifestFile, manifestStatus: manifest.status, seeded, databaseIdentity: identity }, null, 2));
      process.exit(87);
    }
    manifest.status = 'active';
    manifest.committedAt = new Date().toISOString();
    persist();
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    throw e;
  }
  fs.writeFileSync(markerPath, JSON.stringify({ ready: true, mode, phase: 'active', runTag, manifestPath: manifestFile, manifestStatus: manifest.status, seeded, databaseIdentity: identity }, null, 2));

  if (mode === 'crash') {
    // Stay alive until the parent forcibly terminates this process.
    setInterval(() => {}, 1000);
    return;
  }

  let handling = false;
  async function onSignal(sig) {
    if (handling) return;
    handling = true;
    try {
      const idn = await safety.verifyDatabaseIdentity(client, cfg);
      const cleanup = await runManifest.cleanupRunStrict(client, manifest);
      manifest.lastCleanup = cleanup;
      runManifest.appendHistory(manifest, { action: 'signal_cleanup', signal: sig, ok: cleanup.ok });
      manifest.status = cleanup.ok && !cleanup.manualReviewRequired ? 'cleaned' : (cleanup.manualReviewRequired ? 'manual_review' : 'active');
      manifest.cleanedAt = new Date().toISOString();
      const finalWriteReport = persist();
      fs.writeFileSync(resultPath, JSON.stringify({ ok: cleanup.ok, signal: sig, cleanup, databaseIdentity: idn, manifestPath: manifestFile, pid: process.pid, manifestDurability: finalWriteReport }, null, 2));
      await client.end().catch(() => {});
      process.exit(cleanup.ok ? 0 : 4);
    } catch (e) {
      fs.writeFileSync(resultPath, JSON.stringify({ ok: false, signal: sig, error: String(e && e.stack || e), manifestPath: manifestFile, pid: process.pid }, null, 2));
      try { manifest.lastError = String(e && e.message || e); runManifest.appendHistory(manifest, { action: 'signal_cleanup', signal: sig, ok: false, error: manifest.lastError }); persist(); } catch (_) {}
      await client.end().catch(() => {});
      process.exit(5);
    }
  }
  for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(sig, () => onSignal(sig));
  setInterval(() => {}, 1000);
})().catch((e) => {
  try { fs.writeFileSync(resultPath, JSON.stringify({ ok: false, error: String(e && e.stack || e) }, null, 2)); } catch (_) {}
  process.exit(2);
});
