'use strict';

/**
 * FIX04-ACCEPTANCE-FIX04 ownership-proof counterexample integration suite.
 *
 * Every case starts from a real orphan run seeded by
 * fix03-safety-cleanup-child.cjs, then inserts negative/counterexample rows
 * (records that share a run identity but lack a run-scoped proof). The suite
 * proves: only fully proven run-owned rows are deleted; every counterexample
 * is preserved, reported in preservedUncertain, forces manual_review, and
 * drives a non-zero CLI exit code.
 *
 * Whitelisted local DB test_hse_fix03_safety @ 127.0.0.1:55433 only.
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawn, spawnSync } = require('child_process');
const { Client } = require('../node_modules/pg');
const safety = require('./lib/fix03-test-safety.cjs');
const runManifest = require('./lib/fix03-run-manifest.cjs');

const DB = safety.validateTargetConfig({ host: '127.0.0.1', port: 55433, user: 'postgres', database: 'test_hse_fix03_safety' });
const args = process.argv.slice(2);
const getArg = (n, d) => { const i = args.indexOf(n); return i >= 0 && args[i + 1] ? args[i + 1] : d; };
const OUT = getArg('--report', null);
const TMP = getArg('--tmp', 'F:\\hse-preproduction-fix03\\tmp\\fix04-ownership');
const MANIFEST_DIR = getArg('--dir', path.join(TMP, 'manifests'));
const CHILD = path.join(__dirname, 'fix03-safety-cleanup-child.cjs');
const RECOVER = path.join(__dirname, 'fix03-recover-run-manifests.cjs');
const { OVERALL_STATUS, RECOVERY_EXIT_CODES } = runManifest;

function rmrf(p) { try { fs.rmSync(p, { recursive: true, force: true }); } catch (_) {} }
function wait(ms) { return new Promise((r) => setTimeout(r, ms)); }
function randHex(n = 5) { return crypto.randomBytes(n).toString('hex'); }
async function waitFile(p, timeoutMs) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    if (fs.existsSync(p)) { try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch (_) {} }
    await wait(100);
  }
  throw new Error('timeout waiting for ' + p);
}

function spawnOrphan(tagPrefix) {
  const marker = path.join(TMP, `${tagPrefix}-marker.json`);
  const result = path.join(TMP, `${tagPrefix}-result.json`);
  for (const p of [marker, result]) { try { fs.unlinkSync(p); } catch (_) {} }
  const child = spawn(process.execPath, [CHILD, 'crash', marker, result, MANIFEST_DIR], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  let stderr = '';
  child.stderr.on('data', (d) => { stderr += String(d); });
  const exitPromise = new Promise((resolve) => child.on('exit', (code, signal) => resolve({ code, signal })));
  return { child, marker, exitPromise, stderr: () => stderr };
}

async function forceKillAndConfirmOrphan(tagPrefix) {
  const c = spawnOrphan(tagPrefix);
  const marker = await waitFile(c.marker, 20000);
  try { c.child.kill('SIGKILL'); } catch (_) { try { c.child.kill(); } catch (_) {} }
  const exit = await c.exitPromise;
  await wait(200);
  const manifest = runManifest.readManifest(marker.manifestPath);
  return { marker, exit, manifest, stderr: c.stderr() };
}

function runRecoverCli({ tag, dir = MANIFEST_DIR, reportPath }) {
  const cliArgs = [RECOVER, '--dir', dir];
  if (tag) cliArgs.push('--tag', tag);
  cliArgs.push('--report', reportPath);
  const res = spawnSync(process.execPath, cliArgs, { encoding: 'utf8', timeout: 60000, windowsHide: true });
  let report = null;
  if (fs.existsSync(reportPath)) { try { report = JSON.parse(fs.readFileSync(reportPath, 'utf8')); } catch (_) {} }
  return { cli: res, report };
}
function cliReportPath(name) { return path.join(TMP, `recover-${name}-${Date.now()}.json`); }
async function rowExists(client, table, id) {
  const map = {
    employee: ['public.employee', 'bigint'], users: ['public.users', 'int'], binding: ['public.wechat_user_bindings', 'bigint'],
    hazard: ['public.hazards', 'bigint'], patrol: ['public.grid_inspection_records', 'bigint'], attachment: ['public.biz_attachments', 'bigint'],
    login: ['public.login_attempts', 'int'], outbox: ['public.pg_sync_outbox', 'bigint'], version: ['public.hazard_versions', 'bigint'], audit: ['public.sys_operation_log', 'bigint'],
  };
  const [tbl, cast] = map[table];
  return Number((await client.query(`SELECT count(*)::int AS n FROM ${tbl} WHERE id=$1::${cast}`, [id])).rows[0].n) === 1;
}
async function forceDeleteRunRows(client, manifest, extra) {
  const ids = { employee: [], users: [], binding: [], hazard: [], patrol: [], attachment: [], login: [], outbox: [], version: [], audit: [] };
  const push = (k, v) => { const n = Number(v); if (Number.isInteger(n) && n > 0 && !ids[k].includes(n)) ids[k].push(n); };
  for (const k of Object.keys(ids)) for (const r of ((manifest && manifest.records && manifest.records[k === 'users' ? 'user' : k === 'binding' ? 'binding' : k === 'login' ? 'loginAttempt' : k]) || [])) push(k, r.id);
  for (const [k, arr] of Object.entries(extra || {})) for (const v of arr || []) push(k, v);
  const q = async (sql, params) => { if (params && params[0] && params[0].length) await client.query(sql, params).catch(() => {}); };
  await q('DELETE FROM public.pg_sync_outbox WHERE id = ANY($1::bigint[])', [ids.outbox]);
  await q('DELETE FROM public.hazard_versions WHERE id = ANY($1::bigint[])', [ids.version]);
  await q('DELETE FROM public.sys_operation_log WHERE id = ANY($1::bigint[])', [ids.audit]);
  await q('DELETE FROM public.hazards WHERE id = ANY($1::bigint[])', [ids.hazard]);
  await q('DELETE FROM public.grid_inspection_records WHERE id = ANY($1::bigint[])', [ids.patrol]);
  await q('DELETE FROM public.biz_attachments WHERE id = ANY($1::bigint[])', [ids.attachment]);
  await q('DELETE FROM public.wechat_user_bindings WHERE id = ANY($1::bigint[])', [ids.binding]);
  await q('DELETE FROM public.login_attempts WHERE id = ANY($1::int[])', [ids.login]);
  await q('DELETE FROM public.users WHERE id = ANY($1::int[])', [ids.users]);
  await q('DELETE FROM public.employee WHERE id = ANY($1::bigint[])', [ids.employee]);
}

(async () => {
  rmrf(TMP); fs.mkdirSync(MANIFEST_DIR, { recursive: true });
  const report = {
    generatedAt: new Date().toISOString(), database: DB.database, platform: process.platform, node: process.version,
    manifestDir: MANIFEST_DIR, exitCodes: RECOVERY_EXIT_CODES, cases: {}, allPass: true,
  };
  const client = new Client({ ...DB, connectionTimeoutMillis: 5000 });
  await client.connect();
  const setCase = (name, detail) => { report.cases[name] = detail; if (!detail.pass) report.allPass = false; };
  try {
    report.identity = await safety.verifyDatabaseIdentity(client, DB);

    // ---- P0-1 patrol records: run employee alone is NOT ownership; runTag token + exact client_request_id + manifest record required ----
    {
      const run = await forceKillAndConfirmOrphan('p01');
      const mpath = run.marker.manifestPath;
      const m = runManifest.readManifest(mpath);
      const seeded = run.marker.seeded;
      const user = (await client.query('SELECT username, phone FROM public.users WHERE id=$1', [seeded.user])).rows[0];
      const cidUnrecorded = `FIX04-HIST-PATROL-${randHex()}`;
      const cidMismatch = `FIX04-OTHER-TAG-PATROL-${randHex()}`;
      const pA = (await client.query('INSERT INTO public.grid_inspection_records (client_request_id, submitter_user_id, submitter_employee_id, town) VALUES ($1,$2,$3,$4) RETURNING id', [cidUnrecorded, seeded.user, seeded.employee, '历史合法乡镇'])).rows[0].id;
      const pB = (await client.query('INSERT INTO public.grid_inspection_records (client_request_id, submitter_user_id, submitter_employee_id, town) VALUES ($1,$2,$3,$4) RETURNING id', [cidMismatch, seeded.user, seeded.employee, '其他批次乡镇'])).rows[0].id;
      const outA = (await client.query("INSERT INTO public.pg_sync_outbox (aggregate_type, aggregate_id, sync_revision, event_type) VALUES ('patrol',$1,1,'upsert') RETURNING id", [pA])).rows[0].id;
      // B is listed in manifest with a mismatched expected client_request_id proof.
      runManifest.addRecord(m, 'patrol', { id: Number(pB), clientRequestId: `fix03-patrol-${run.marker.runTag}`, submitterEmployeeId: seeded.employee }, 'patrolIds');
      runManifest.writeManifestAtomic(mpath, m);
      const rp = cliReportPath('p01');
      const { cli, report: cr } = runRecoverCli({ tag: run.marker.runTag, reportPath: rp });
      const res = cr && cr.results && cr.results[0];
      const cleanup = res && res.cleanup;
      const preserved = cleanup && cleanup.preservedUncertain || [];
      const preservedPatrol = [pA, pB].every((id) => preserved.some((x) => x.kind === 'patrol' && Number(x.id) === Number(id)));
      const pass = cli.status === 3 && cr && cr.allOk === false && cr.overallStatus === OVERALL_STATUS.MANUAL_REVIEW_REQUIRED
        && cr.manualReviewRequired === 1 && cr.failed === 0 && cleanup && cleanup.manualReviewRequired === true && cleanup.ok === false
        && preservedPatrol && cleanup.deleted.patrols >= 1
        && await rowExists(client, 'patrol', pA) && await rowExists(client, 'patrol', pB) && await rowExists(client, 'outbox', outA)
        && !(await rowExists(client, 'patrol', seeded.patrol))
        && runManifest.readManifest(mpath).status === 'manual_review';
      setCase('P0_1_patrol_ownership_counterexamples', {
        pass, runTag: run.marker.runTag, recoveryExitCode: cli.status,
        summary: cr && { allOk: cr.allOk, overallStatus: cr.overallStatus, exitCode: cr.exitCode, manualReviewRequired: cr.manualReviewRequired, recovered: cr.recovered, failed: cr.failed },
        deleted: cleanup && cleanup.deleted, preservedPatrol, preserved,
        counterexamplePatrolIds: [Number(pA), Number(pB)], counterexampleOutboxId: Number(outA), basePatrolDeleted: !(await rowExists(client, 'patrol', seeded.patrol)),
        outboxPreserved: await rowExists(client, 'outbox', outA), reportPath: rp,
      });
      await forceDeleteRunRows(client, m, { patrol: [pA, pB, seeded.patrol], outbox: [outA] });
    }

    // ---- P0-2 attachments: uploader alone is NOT ownership; object_key must have exact runTag path segment + id + uploader ----
    {
      const run = await forceKillAndConfirmOrphan('p02');
      const mpath = run.marker.manifestPath;
      const m = runManifest.readManifest(mpath);
      const seeded = run.marker.seeded;
      const keyOtherRun = `hse/test/FIX04-OTHER-RUN-${randHex()}/x.png`;
      const keyRunSubstring = `hse/test/FIX04-OTHER-${run.marker.runTag}-X/${randHex()}.png`;
      const keyValidShape = `hse/test/${run.marker.runTag}/${randHex()}.png`;
      const aA = (await client.query("INSERT INTO public.biz_attachments (bucket, object_key, mime_type, size_bytes, sha256, uploader_user_id, uploader_employee_id) VALUES ('mock',$1,'image/png',1,$2,$3,$4) RETURNING id", [keyOtherRun, '0'.repeat(64), seeded.user, seeded.employee])).rows[0].id;
      const aB = (await client.query("INSERT INTO public.biz_attachments (bucket, object_key, mime_type, size_bytes, sha256, uploader_user_id, uploader_employee_id) VALUES ('mock',$1,'image/png',1,$2,$3,$4) RETURNING id", [keyRunSubstring, '0'.repeat(64), seeded.user, seeded.employee])).rows[0].id;
      const aC = (await client.query("INSERT INTO public.biz_attachments (bucket, object_key, mime_type, size_bytes, sha256, uploader_user_id, uploader_employee_id) VALUES ('mock',$1,'image/png',1,$2,$3,$4) RETURNING id", [keyValidShape, '0'.repeat(64), seeded.user, seeded.employee])).rows[0].id;
      // C is recorded in manifest with a mismatched uploader_user_id proof.
      runManifest.addRecord(m, 'attachment', { id: Number(aC), uploaderUserId: Number(seeded.user) + 1000000, objectKey: keyValidShape }, 'attachmentIds');
      runManifest.writeManifestAtomic(mpath, m);
      const rp = cliReportPath('p02');
      const { cli, report: cr } = runRecoverCli({ tag: run.marker.runTag, reportPath: rp });
      const res = cr && cr.results && cr.results[0];
      const cleanup = res && res.cleanup;
      const preserved = cleanup && cleanup.preservedUncertain || [];
      const preservedAtt = [aA, aB, aC].every((id) => preserved.some((x) => x.kind === 'attachment' && Number(x.id) === Number(id)));
      const pass = cli.status === 3 && cr && cr.allOk === false && cr.overallStatus === OVERALL_STATUS.MANUAL_REVIEW_REQUIRED
        && cleanup && cleanup.manualReviewRequired === true && cleanup.ok === false
        && preservedAtt && cleanup.deleted.attachments >= 1
        && await rowExists(client, 'attachment', aA) && await rowExists(client, 'attachment', aB) && await rowExists(client, 'attachment', aC)
        && !(await rowExists(client, 'attachment', seeded.attachment))
        && runManifest.readManifest(mpath).status === 'manual_review';
      setCase('P0_2_attachment_ownership_counterexamples', {
        pass, runTag: run.marker.runTag, recoveryExitCode: cli.status,
        summary: cr && { allOk: cr.allOk, overallStatus: cr.overallStatus, exitCode: cr.exitCode, manualReviewRequired: cr.manualReviewRequired, recovered: cr.recovered, failed: cr.failed },
        deleted: cleanup && cleanup.deleted, preservedAtt, preserved,
        counterexampleAttachmentIds: [Number(aA), Number(aB), Number(aC)], keys: { keyOtherRun, keyRunSubstring, keyValidShape },
        baseAttachmentDeleted: !(await rowExists(client, 'attachment', seeded.attachment)),
        objectStorageDeleteOperations: 0, reportPath: rp,
      });
      await forceDeleteRunRows(client, m, { attachment: [aA, aB, aC, seeded.attachment] });
    }

    // ---- P0-3 login_attempts: never phone-only DELETE; only exact recorded record ID + self proof is deletable ----
    {
      const run = await forceKillAndConfirmOrphan('p03');
      const mpath = run.marker.manifestPath;
      const m = runManifest.readManifest(mpath);
      const seeded = run.marker.seeded;
      const phone = m.phones[0];
      const histA = (await client.query("INSERT INTO public.login_attempts (username, ip_address, success) VALUES ($1,$2,true) RETURNING id", [phone, '10.9.9.1'])).rows[0].id;
      const histB = (await client.query("INSERT INTO public.login_attempts (username, ip_address, success) VALUES ($1,$2,true) RETURNING id", [phone, '10.9.9.2'])).rows[0].id;
      const otherPhone = `OTHER-PHONE-${randHex()}`;
      const otherRow = (await client.query("INSERT INTO public.login_attempts (username, ip_address, success) VALUES ($1,$2,true) RETURNING id", [otherPhone, '10.9.9.3'])).rows[0].id;
      const histBRow = (await client.query('SELECT id, username, ip_address, success, attempt_time::text AS attempt_time FROM public.login_attempts WHERE id=$1', [histB])).rows[0];
      // Manifest record for histB has a mismatched ip_address proof.
      runManifest.addRecord(m, 'loginAttempt', { id: Number(histB), username: histBRow.username, ipAddress: '10.0.0.99', success: histBRow.success, attemptTime: histBRow.attempt_time }, 'loginAttemptIds');
      runManifest.writeManifestAtomic(mpath, m);
      const rp = cliReportPath('p03');
      const { cli, report: cr } = runRecoverCli({ tag: run.marker.runTag, reportPath: rp });
      const res = cr && cr.results && cr.results[0];
      const cleanup = res && res.cleanup;
      const preserved = cleanup && cleanup.preservedUncertain || [];
      const preservedLogin = [histA, histB].every((id) => preserved.some((x) => x.kind === 'loginAttempt' && Number(x.id) === Number(id)));
      const pass = cli.status === 3 && cr && cr.allOk === false && cr.overallStatus === OVERALL_STATUS.MANUAL_REVIEW_REQUIRED
        && cleanup && cleanup.manualReviewRequired === true && cleanup.ok === false
        && preservedLogin && cleanup.deleted.loginAttempts >= 1 && cleanup.residual.loginAttempts === 0
        && await rowExists(client, 'login', histA) && await rowExists(client, 'login', histB) && await rowExists(client, 'login', otherRow)
        && !(await rowExists(client, 'login', seeded.loginAttempt))
        && runManifest.readManifest(mpath).status === 'manual_review';
      setCase('P0_3_login_attempt_counterexamples', {
        pass, runTag: run.marker.runTag, recoveryExitCode: cli.status,
        summary: cr && { allOk: cr.allOk, overallStatus: cr.overallStatus, exitCode: cr.exitCode, manualReviewRequired: cr.manualReviewRequired, recovered: cr.recovered, failed: cr.failed },
        deleted: cleanup && cleanup.deleted, residual: cleanup && cleanup.residual, preservedLogin, preserved,
        runPhone: phone, historicalLoginIds: [Number(histA), Number(histB)], otherPhoneLoginId: Number(otherRow),
        baseRecordedLoginDeleted: !(await rowExists(client, 'login', seeded.loginAttempt)),
        historicalPreserved: await rowExists(client, 'login', histA) && await rowExists(client, 'login', histB),
        otherPhoneUntouched: await rowExists(client, 'login', otherRow), reportPath: rp,
      });
      await forceDeleteRunRows(client, m, { login: [histA, histB, otherRow, seeded.loginAttempt] });
    }

    // ---- P0-4 employees/users: cross-paired phone/code and username/phone/employee_id must be preserved ----
    {
      const run = await forceKillAndConfirmOrphan('p04');
      const mpath = run.marker.manifestPath;
      const m = runManifest.readManifest(mpath);
      const seeded = run.marker.seeded;
      const crossEmp = (await client.query('INSERT INTO public.employee (employee_code, name, phone, is_deleted) VALUES ($1,$2,$3,false) RETURNING id', [`CROSS-CODE-${randHex()}`, 'FIX04交叉配对员工', m.phones[1]])).rows[0].id;
      const crossUser = (await client.query("INSERT INTO public.users (username, password_hash, real_name, role, department, phone, is_active, employee_id) VALUES ($1,'x','FIX04交叉配对用户','employee','安环部',$2,true,$3) RETURNING id", [m.phones[1], m.phones[1], crossEmp])).rows[0].id;
      const rp = cliReportPath('p04');
      const { cli, report: cr } = runRecoverCli({ tag: run.marker.runTag, reportPath: rp });
      const res = cr && cr.results && cr.results[0];
      const cleanup = res && res.cleanup;
      const preserved = cleanup && cleanup.preservedUncertain || [];
      const preservedEmp = preserved.some((x) => x.kind === 'employee' && Number(x.id) === Number(crossEmp));
      const preservedUser = preserved.some((x) => x.kind === 'user' && Number(x.id) === Number(crossUser));
      const pass = cli.status === 3 && cr && cr.allOk === false && cr.overallStatus === OVERALL_STATUS.MANUAL_REVIEW_REQUIRED
        && cleanup && cleanup.manualReviewRequired === true && cleanup.ok === false
        && preservedEmp && preservedUser
        && await rowExists(client, 'employee', crossEmp) && await rowExists(client, 'users', crossUser)
        && !(await rowExists(client, 'employee', seeded.employee)) && !(await rowExists(client, 'users', seeded.user))
        && runManifest.readManifest(mpath).status === 'manual_review';
      setCase('P0_4_cross_identity_pairing_counterexamples', {
        pass, runTag: run.marker.runTag, recoveryExitCode: cli.status,
        summary: cr && { allOk: cr.allOk, overallStatus: cr.overallStatus, exitCode: cr.exitCode, manualReviewRequired: cr.manualReviewRequired, recovered: cr.recovered, failed: cr.failed },
        deleted: cleanup && cleanup.deleted, preservedEmp, preservedUser, preserved,
        crossEmployeeId: Number(crossEmp), crossUserId: Number(crossUser), crossPair: { employee: { phone: m.phones[1], employeeCode: 'CROSS-CODE' }, user: { username: m.phones[1], phone: m.phones[1], employeeId: Number(crossEmp) } },
        baseOwnedDeleted: !(await rowExists(client, 'employee', seeded.employee)) && !(await rowExists(client, 'users', seeded.user)), reportPath: rp,
      });
      await forceDeleteRunRows(client, m, { employee: [crossEmp, seeded.employee], users: [crossUser, seeded.user] });
    }

    // ---- P0-5 dependent rows: an unrecorded outbox row tied to an owned parent prevents parent deletion (no parent-only inference) ----
    {
      const run = await forceKillAndConfirmOrphan('p05');
      const mpath = run.marker.manifestPath;
      const m = runManifest.readManifest(mpath);
      const seeded = run.marker.seeded;
      const extraOutbox = (await client.query("INSERT INTO public.pg_sync_outbox (aggregate_type, aggregate_id, sync_revision, event_type) VALUES ('hazard',$1,99,'upsert') RETURNING id", [seeded.hazard])).rows[0].id;
      const rp = cliReportPath('p05');
      const { cli, report: cr } = runRecoverCli({ tag: run.marker.runTag, reportPath: rp });
      const res = cr && cr.results && cr.results[0];
      const cleanup = res && res.cleanup;
      const preserved = cleanup && cleanup.preservedUncertain || [];
      const extraPreserved = preserved.some((x) => x.kind === 'outbox' && Number(x.id) === Number(extraOutbox));
      const hazardPreserved = preserved.some((x) => x.kind === 'hazard' && Number(x.id) === Number(seeded.hazard));
      const pass = cli.status === 3 && cr && cr.allOk === false && cr.overallStatus === OVERALL_STATUS.MANUAL_REVIEW_REQUIRED
        && cleanup && cleanup.manualReviewRequired === true && cleanup.ok === false
        && extraPreserved && hazardPreserved
        && await rowExists(client, 'outbox', extraOutbox) && await rowExists(client, 'hazard', seeded.hazard)
        && await rowExists(client, 'outbox', seeded.outbox) && await rowExists(client, 'version', seeded.version) && await rowExists(client, 'audit', seeded.audit)
        && !(await rowExists(client, 'patrol', seeded.patrol)) && !(await rowExists(client, 'attachment', seeded.attachment))
        && runManifest.readManifest(mpath).status === 'manual_review';
      setCase('P0_5_unrecorded_dependent_row_blocks_parent_delete', {
        pass, runTag: run.marker.runTag, recoveryExitCode: cli.status,
        summary: cr && { allOk: cr.allOk, overallStatus: cr.overallStatus, exitCode: cr.exitCode, manualReviewRequired: cr.manualReviewRequired, recovered: cr.recovered, failed: cr.failed },
        deleted: cleanup && cleanup.deleted, extraPreserved, hazardPreserved, preserved,
        extraOutboxId: Number(extraOutbox), hazardRowsPreserved: await rowExists(client, 'hazard', seeded.hazard),
        baseOutboxPreserved: await rowExists(client, 'outbox', seeded.outbox), baseVersionPreserved: await rowExists(client, 'version', seeded.version), baseAuditPreserved: await rowExists(client, 'audit', seeded.audit),
        unrelatedOwnedRowsDeleted: !(await rowExists(client, 'patrol', seeded.patrol)) && !(await rowExists(client, 'attachment', seeded.attachment)), reportPath: rp,
      });
      await forceDeleteRunRows(client, m, { hazard: [seeded.hazard], outbox: [extraOutbox, seeded.outbox], version: [seeded.version], audit: [seeded.audit], patrol: [seeded.patrol], attachment: [seeded.attachment] });
    }

    // ---- P0-3 legacy FIX03 1.1.0 manifest compatibility: readable, fail-closed preservation, no unsafe deletion ----
    {
      const run = await forceKillAndConfirmOrphan('legacy');
      const mpath = run.marker.manifestPath;
      const m = runManifest.readManifest(mpath);
      const seeded = run.marker.seeded;
      m.schemaVersion = 'HSE-FIX03-ACCEPTANCE-FIX03-RUN-MANIFEST-1.1.0';
      delete m.identityPairs;
      m.records = { employee: m.records.employee, user: m.records.user, binding: m.records.binding, hazard: m.records.hazard, patrol: m.records.patrol, attachment: m.records.attachment };
      delete m.loginAttemptIds; delete m.outboxIds; delete m.versionIds; delete m.auditIds;
      runManifest.writeManifestAtomic(mpath, m);
      const rp = cliReportPath('legacy');
      const { cli, report: cr } = runRecoverCli({ tag: run.marker.runTag, reportPath: rp });
      const res = cr && cr.results && cr.results[0];
      const cleanup = res && res.cleanup;
      const preserved = cleanup && cleanup.preservedUncertain || [];
      const legacyPreserved = preserved.some((x) => x.kind === 'loginAttempt') && preserved.some((x) => x.kind === 'outbox');
      const pass = rp && (cli.status === 3 || cli.status === 1) && cr && cr.allOk === false
        && legacyPreserved && await rowExists(client, 'login', seeded.loginAttempt) && await rowExists(client, 'outbox', seeded.outbox)
        && await rowExists(client, 'hazard', seeded.hazard);
      setCase('P0_3_legacy_FIX03_manifest_fail_closed_compatibility', {
        pass, runTag: run.marker.runTag, recoveryExitCode: cli.status,
        summary: cr && { allOk: cr.allOk, overallStatus: cr.overallStatus, exitCode: cr.exitCode, manualReviewRequired: cr.manualReviewRequired, recovered: cr.recovered, failed: cr.failed, inputErrors: cr.inputErrors },
        legacyPreserved, preserved, rowsPreserved: {
          login: await rowExists(client, 'login', seeded.loginAttempt), outbox: await rowExists(client, 'outbox', seeded.outbox),
          hazard: await rowExists(client, 'hazard', seeded.hazard), version: await rowExists(client, 'version', seeded.version), audit: await rowExists(client, 'audit', seeded.audit),
        }, reportPath: rp,
      });
      await forceDeleteRunRows(client, m, { hazard: [seeded.hazard], outbox: [seeded.outbox], version: [seeded.version], audit: [seeded.audit], login: [seeded.loginAttempt] });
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
