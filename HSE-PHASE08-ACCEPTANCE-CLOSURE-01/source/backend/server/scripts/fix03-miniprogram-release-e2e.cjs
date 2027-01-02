'use strict';

/**
 * HSE-MINIPROGRAM-RELEASE-01
 * Isolated local E2E: mini-program-shaped requests -> HSE Express -> PostgreSQL -> Outbox,
 * WeChat mock login + employee binding, attachments, PC hazard query/action interop,
 * duplicate submission protection and DB-unavailable fail-closed.
 *
 * Localhost + isolated test database only. No production endpoints, data, secrets or Feishu calls.
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');

const SERVER_DIR = path.resolve(__dirname, '..');
const { Client } = require(path.join(SERVER_DIR, 'node_modules', 'pg'));
const bcrypt = require(path.join(SERVER_DIR, 'node_modules', 'bcryptjs'));

const safety = require('./lib/fix03-test-safety.cjs');
const runManifest = require('./lib/fix03-run-manifest.cjs');

const DB = safety.validateTargetConfig({
  host: process.env.DB_HOST || '127.0.0.1',
  port: Number(process.env.DB_PORT || 55433),
  user: process.env.DB_USER || 'postgres',
  database: process.env.DB_NAME || 'test_hse_fix03_e2e',
});

const PORT = Number(process.env.E2E_PORT || 5697);
const DOWN_PORT = PORT + 1;
const BASE = `http://127.0.0.1:${PORT}`;
const RUN = safety.makeRunTag();
const IDENT = safety.makeTestIdentities(RUN);
const APPID = IDENT.appid;
const PASSWORD = 'Fix03Local!Pilot2027';
const JWT_SECRET = crypto.randomBytes(48).toString('hex');
const JWT_REFRESH_SECRET = crypto.randomBytes(48).toString('hex');
const DB_PASSWORD = crypto.randomBytes(18).toString('hex');

const results = [];
const observations = {};
function check(name, ok, detail) {
  results.push({ name, ok: !!ok, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail !== undefined ? ' :: ' + JSON.stringify(detail) : ''}`);
}

async function req(base, method, p, { token, body, headers } = {}) {
  const h = Object.assign({}, headers || {});
  if (body !== undefined && !(body instanceof FormData)) h['Content-Type'] = 'application/json';
  if (token) h.Authorization = 'Bearer ' + token;
  const res = await fetch(base + p, {
    method,
    headers: h,
    body: body === undefined ? undefined : body instanceof FormData ? body : JSON.stringify(body),
  });
  const text = await res.text();
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch (_) { json = null; }
  return { status: res.status, json, text };
}

function baseEnv(port) {
  return {
    ...process.env,
    NODE_ENV: 'local',
    PORT: String(port),
    DB_HOST: DB.host,
    DB_PORT: String(DB.port),
    DB_USER: DB.user,
    DB_PASSWORD,
    DB_NAME: DB.database,
    JWT_SECRET,
    JWT_REFRESH_SECRET,
    WX_MINIPROGRAM_APPID: APPID,
    WECHAT_MOCK_LOGIN_ENABLED: 'true',
    ATTACHMENT_STORAGE_DRIVER: 'mock',
    COS_MOCK_BASE_URL: BASE,
    RATE_LIMIT_DISABLED: 'true',
    CORS_ORIGINS: BASE,
    LOG_LEVEL: 'error',
  };
}

function startServer(port, envOverrides, logFile) {
  const logFd = fs.openSync(logFile, 'a');
  const child = spawn(process.execPath, ['app.js'], {
    cwd: SERVER_DIR,
    env: { ...baseEnv(port), ...(envOverrides || {}) },
    stdio: ['ignore', logFd, logFd],
    windowsHide: true,
  });
  return { child, logFd };
}

async function waitHealth(port, timeoutMs, expectOk) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const r = await fetch(`http://127.0.0.1:${port}/api/health`);
      if (expectOk ? r.status === 200 : r.status >= 400) return r.status;
    } catch (_) { /* not listening yet */ }
    await new Promise((r) => setTimeout(r, 400));
  }
  return null;
}

async function waitReachable(port, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const r = await fetch(`http://127.0.0.1:${port}/api/health`);
      return r.status;
    } catch (_) { /* not listening yet */ }
    await new Promise((r) => setTimeout(r, 300));
  }
  return null;
}

function stopServer(s) {
  try { s.child.kill(); } catch (_) {}
  try { fs.closeSync(s.logFd); } catch (_) {}
}

async function main() {
  const reportPathArg = process.argv.indexOf('--report');
  const reportPath = reportPathArg >= 0 ? process.argv[reportPathArg + 1] : null;
  const logDir = path.resolve(SERVER_DIR, '..', '..', 'logs');
  fs.mkdirSync(logDir, { recursive: true });
  const mainLog = path.join(logDir, 'fix03-server-5697.log');
  const downLog = path.join(logDir, 'fix03-server-5698-db-down.log');
  fs.writeFileSync(mainLog, '');
  fs.writeFileSync(downLog, '');

  const db = new Client({ ...DB, connectionTimeoutMillis: 5000 });
  await db.connect();
  // WP-A fail-closed identity proof completes BEFORE any DELETE/INSERT/UPDATE.
  const dbIdentity = await safety.verifyDatabaseIdentity(db, DB);
  if (!fs.existsSync(logDir)) fs.mkdirSync(logDir, { recursive: true });
  fs.writeFileSync(mainLog, '');
  fs.writeFileSync(downLog, '');
  const manifestDir = runManifest.resolveManifestDir(SERVER_DIR);
  fs.mkdirSync(manifestDir, { recursive: true });
  const manifestPath = runManifest.manifestFilePath(manifestDir, RUN);
  const manifest = runManifest.createManifest({ runTag: RUN, db: DB, appid: APPID, identities: IDENT });
  const persistManifest = () => runManifest.writeManifestAtomic(manifestPath, manifest);
  persistManifest();
  async function captureHazardChildren(hazardId) {
    if (!hazardId) return;
    const vr = await db.query('SELECT id, hazard_id, version, change_type, changed_by FROM public.hazard_versions WHERE hazard_id=$1 ORDER BY id', [hazardId]);
    for (const r of vr.rows) runManifest.addRecord(manifest, 'version', { id: Number(r.id), hazardId: Number(r.hazard_id), version: r.version, changeType: r.change_type, changedBy: r.changed_by }, 'versionIds');
    const or = await db.query("SELECT id, aggregate_type, aggregate_id, sync_revision, event_type FROM public.pg_sync_outbox WHERE aggregate_type='hazard' AND aggregate_id=$1 ORDER BY id", [hazardId]);
    for (const r of or.rows) runManifest.addRecord(manifest, 'outbox', { id: Number(r.id), aggregateType: r.aggregate_type, aggregateId: Number(r.aggregate_id), syncRevision: Number(r.sync_revision), eventType: r.event_type }, 'outboxIds');
    const ar = await db.query("SELECT id, module, action, target_type, target_id FROM public.sys_operation_log WHERE target_type='hazard' AND target_id=$1 AND module='hazards' ORDER BY id", [hazardId]);
    for (const r of ar.rows) runManifest.addRecord(manifest, 'audit', { id: Number(r.id), module: r.module, action: r.action, targetType: r.target_type, targetId: Number(r.target_id) }, 'auditIds');
    persistManifest();
  }
  async function capturePatrolOutbox(patrolId) {
    if (!patrolId) return;
    const or = await db.query("SELECT id, aggregate_type, aggregate_id, sync_revision, event_type FROM public.pg_sync_outbox WHERE aggregate_type='patrol' AND aggregate_id=$1 ORDER BY id", [patrolId]);
    for (const r of or.rows) runManifest.addRecord(manifest, 'outbox', { id: Number(r.id), aggregateType: r.aggregate_type, aggregateId: Number(r.aggregate_id), syncRevision: Number(r.sync_revision), eventType: r.event_type }, 'outboxIds');
    persistManifest();
  }
  async function captureLoginAttempts() {
    const lr = await db.query('SELECT id, username, ip_address, success, attempt_time::text AS attempt_time FROM public.login_attempts WHERE username = ANY($1::text[]) ORDER BY id', [IDENT.phones]);
    for (const r of lr.rows) runManifest.addRecord(manifest, 'loginAttempt', { id: Number(r.id), username: r.username, ipAddress: r.ip_address, success: r.success, attemptTime: r.attempt_time }, 'loginAttemptIds');
    persistManifest();
    return lr.rows.length;
  }
  let cleanupReport = null;
  let cleanupStarted = false;
  async function scopedCleanup() {
    if (cleanupStarted) return cleanupReport;
    cleanupStarted = true;
    const c = new Client(DB);
    await c.connect();
    try {
      const idn = await safety.verifyDatabaseIdentity(c, DB);
      const res = await runManifest.cleanupRunStrict(c, manifest);
      cleanupReport = { ...res, runTag: RUN, databaseIdentity: idn, manifestPath };
      manifest.lastCleanup = cleanupReport;
      runManifest.appendHistory(manifest, { action: 'normal_cleanup', ok: cleanupReport.ok, residual: cleanupReport.residual, preservedUncertain: cleanupReport.preservedUncertain.length });
      manifest.status = cleanupReport.ok && !cleanupReport.manualReviewRequired ? 'cleaned' : (cleanupReport.manualReviewRequired ? 'manual_review' : 'active');
      manifest.cleanedAt = cleanupReport.ok ? new Date().toISOString() : manifest.cleanedAt;
      delete manifest.lastError;
      const finalWriteReport = persistManifest();
      cleanupReport.manifestDurability = finalWriteReport;
    } catch (e) {
      await c.query('ROLLBACK').catch(() => {});
      cleanupReport = { ok: false, runTag: RUN, error: String(e && e.message || e), manifestPath };
      manifest.lastError = cleanupReport.error;
      runManifest.appendHistory(manifest, { action: 'normal_cleanup', ok: false, error: cleanupReport.error });
      persistManifest();
      throw e;
    } finally {
      await c.end().catch(() => {});
    }
    return cleanupReport;
  }
  const emergency = (sig) => scopedCleanup().catch((e) => console.error('EMERGENCY_CLEANUP_FAILED', e && e.message)).finally(() => process.exit(sig === 'SIGINT' ? 130 : 143));
  process.once('SIGINT', () => emergency('SIGINT'));
  process.once('SIGTERM', () => emergency('SIGTERM'));
  process.once('SIGHUP', () => emergency('SIGHUP'));

  // Unique run namespace; never pre-delete fixed IDs or data from earlier runs.
  await safety.assertNamespaceUnused(db, IDENT, { runTag: RUN });
  const hash = bcrypt.hashSync(PASSWORD, 10);
  await db.query('BEGIN');
  try {
    const employeeSeed = [
      [IDENT.employeeCodes[0], 'FIX03预演新绑定员工', IDENT.phones[0]],
      [IDENT.employeeCodes[1], 'FIX03预演管理员', IDENT.phones[1]],
      [IDENT.employeeCodes[2], 'FIX03预演停用员工', IDENT.phones[2]],
      [IDENT.employeeCodes[3], 'FIX03预演不一致员工', IDENT.phones[3]],
      [IDENT.employeeCodes[4], 'FIX03预演未绑定员工', IDENT.phones[4]],
    ];
    const employeeIds = [];
    for (const e of employeeSeed) {
      const r = await db.query(
        `INSERT INTO public.employee (employee_code, name, phone, is_deleted) VALUES ($1,$2,$3,false) RETURNING id`,
        e
      );
      employeeIds.push(Number(r.rows[0].id));
      runManifest.addRecord(manifest, 'employee', { id: Number(r.rows[0].id), phone: e[2], employeeCode: e[0] }, 'employeeIds');
      persistManifest();
    }
    const userSeed = [
      [IDENT.phones[0], 'FIX03预演新绑定员工', 'grid_inspector', true, employeeIds[0]],
      [IDENT.phones[1], 'FIX03预演管理员', 'admin', true, employeeIds[1]],
      [IDENT.phones[2], 'FIX03预演停用员工', 'employee', false, employeeIds[2]],
      [IDENT.phones[3], 'FIX03预演不一致员工', 'employee', true, employeeIds[3]],
      [IDENT.phones[4], 'FIX03预演未绑定员工', 'employee', true, employeeIds[4]],
    ];
    const userIds = [];
    for (const u of userSeed) {
      const r = await db.query(
        `INSERT INTO public.users (username, password_hash, real_name, role, department, phone, is_active, employee_id)
         VALUES ($1,$2,$3,$4,'安环部',$1,$5,$6) RETURNING id`,
        [u[0], hash, u[1], u[2], u[3], u[4]]
      );
      userIds.push(Number(r.rows[0].id));
      runManifest.addRecord(manifest, 'user', { id: Number(r.rows[0].id), username: u[0], phone: u[0], employeeId: Number(u[4]) }, 'userIds');
      persistManifest();
    }
    for (const b of [
      [IDENT.openids.admin, userIds[1], employeeIds[1]],
      [IDENT.openids.disabled, userIds[2], employeeIds[2]],
      [IDENT.openids.mismatch, userIds[3], employeeIds[4]],
    ]) {
      const br = await db.query(
        `INSERT INTO public.wechat_user_bindings (appid, openid, user_id, employee_id, bind_status, bind_method)
         VALUES ($1,$2,$3,$4,'active','password') RETURNING id`,
        [APPID, b[0], b[1], b[2]]
      );
      runManifest.addRecord(manifest, 'binding', { id: Number(br.rows[0].id), appid: APPID, openid: b[0], userId: Number(b[1]), employeeId: Number(b[2]) }, 'bindingIds');
      persistManifest();
    }
    // Write-ahead manifest before COMMIT: if DB commits and the process dies
    // before any post-commit manifest update, every seeded ID + proof is
    // already durable under pending_commit.
    manifest.status = 'pending_commit';
    manifest.manifestRecordedBeforeCommitAt = new Date().toISOString();
    persistManifest();
    await db.query('COMMIT');
    manifest.status = 'active';
    manifest.committedAt = new Date().toISOString();
    persistManifest();
  } catch (e) {
    await db.query('ROLLBACK').catch(() => {});
    throw e;
  }
  const emp = { admin: manifest.employeeIds[1], disabled: manifest.employeeIds[2], mismatch: manifest.employeeIds[3], unbound: manifest.employeeIds[4], new: manifest.employeeIds[0] };
  const usr = { admin: manifest.userIds[1], disabled: manifest.userIds[2], mismatch: manifest.userIds[3], unbound: manifest.userIds[4], new: manifest.userIds[0] };
  const openid = IDENT.openids;

  const server = startServer(PORT, {}, mainLog);
  let downServer = null;
  try {
    const healthStatus = await waitHealth(PORT, 30000, true);
    if (healthStatus === null) throw new Error('server did not become healthy; see ' + mainLog);

    // 1) Health and unauthenticated guard
    const health = await req(BASE, 'GET', '/api/health');
    check('health_200', health.status === 200 && health.json && health.json.success !== false, { status: health.status });

    // 2) Unbound WeChat login -> bind ticket
    const loginNew = await req(BASE, 'POST', '/api/wechat-auth/login', { body: { code: IDENT.mockCodes.new } });
    const loginNewData = loginNew.json && loginNew.json.data;
    check('wechat_login_unbound_returns_bind_ticket',
      loginNew.status === 200 && loginNewData && loginNewData.bound === false && typeof loginNewData.bindTicket === 'string' && loginNewData.bindTicket.length > 20,
      { status: loginNew.status, bound: loginNewData && loginNewData.bound });

    // 3) Wrong password must not bind
    const badBind = await req(BASE, 'POST', '/api/wechat-auth/bind', {
      body: { bindTicket: loginNewData && loginNewData.bindTicket, username: IDENT.phones[0], password: 'WrongPassword!' },
    });
    const badBindCount = await db.query(`SELECT count(*)::int AS n FROM public.wechat_user_bindings WHERE openid=$1 AND bind_status='active'`, [IDENT.openids.new]);
    check('wechat_bind_wrong_password_rejected_no_binding', badBind.status === 401 && badBindCount.rows[0].n === 0, { status: badBind.status, bindings: badBindCount.rows[0].n });

    // 4) Correct bind -> employee identity bound, server issues token
    const bind = await req(BASE, 'POST', '/api/wechat-auth/bind', {
      body: { bindTicket: loginNewData && loginNewData.bindTicket, username: IDENT.phones[0], password: PASSWORD },
    });
    const bindData = bind.json && bind.json.data;
    const bindToken = bindData && (bindData.token || bindData.accessToken);
    const bindRow = await db.query(`SELECT b.id, b.user_id, b.employee_id, b.bind_status, u.employee_id AS user_employee_id
      FROM public.wechat_user_bindings b JOIN public.users u ON u.id=b.user_id
      WHERE b.appid=$1 AND b.openid=$2`, [APPID, IDENT.openids.new]);
    if (bindRow.rows[0]) {
      runManifest.addRecord(manifest, 'binding', { id: Number(bindRow.rows[0].id), appid: APPID, openid: IDENT.openids.new, userId: Number(bindRow.rows[0].user_id), employeeId: Number(bindRow.rows[0].employee_id) }, 'bindingIds');
      persistManifest();
    }
    check('wechat_bind_success_employee_consistent',
      bind.status === 200 && !!bindToken && bindRow.rows[0] && bindRow.rows[0].bind_status === 'active' && Number(bindRow.rows[0].employee_id) === emp.new && Number(bindRow.rows[0].user_employee_id) === emp.new,
      { status: bind.status, binding: bindRow.rows[0] || null });

    // 5) Bound login and /me server identity
    const loginBound = await req(BASE, 'POST', '/api/wechat-auth/login', { body: { code: IDENT.mockCodes.new } });
    const loginBoundData = loginBound.json && loginBound.json.data;
    const token = loginBoundData && (loginBoundData.token || loginBoundData.accessToken);
    check('wechat_login_bound_success', loginBound.status === 200 && loginBoundData && loginBoundData.bound === true && !!token, { status: loginBound.status });
    const loginAdmin = await req(BASE, 'POST', '/api/wechat-auth/login', { body: { code: IDENT.mockCodes.admin } });
    const adminToken = loginAdmin.json && loginAdmin.json.data && (loginAdmin.json.data.token || loginAdmin.json.data.accessToken);
    check('wechat_login_bound_admin_success', loginAdmin.status === 200 && !!adminToken, { status: loginAdmin.status });

    const me = await req(BASE, 'GET', '/api/mobile/v1/me', { token });
    const meEmp = me.json && me.json.data && me.json.data.employee;
    const mePerms = me.json && me.json.data && me.json.data.permissions;
    check('mobile_v1_me_server_identity',
      me.status === 200 && meEmp && meEmp.employeeCode === IDENT.employeeCodes[0] && meEmp.employeeId === emp.new && me.json.data.user && me.json.data.user.role === 'grid_inspector' && Array.isArray(mePerms) && mePerms.length > 0,
      { status: me.status, employeeCode: meEmp && meEmp.employeeCode, employeeId: meEmp && meEmp.employeeId, permissionCount: Array.isArray(mePerms) ? mePerms.length : null });

    const meNoToken = await req(BASE, 'GET', '/api/mobile/v1/me');
    check('mobile_v1_me_no_token_401', meNoToken.status === 401, { status: meNoToken.status });

    // 6) Password token for unbound user rejected by v1 guard
    const oldLogin = await req(BASE, 'POST', '/api/mobile/auth/login', { body: { phone: IDENT.phones[4], password: PASSWORD } });
    const oldToken = oldLogin.json && oldLogin.json.data && (oldLogin.json.data.token || oldLogin.json.data.accessToken);
    const guardResp = await req(BASE, 'GET', '/api/mobile/v1/me', { token: oldToken });
    check('mobile_v1_unbound_password_token_rejected',
      oldLogin.status === 200 && !!oldToken && [401, 403].includes(guardResp.status) && guardResp.json && guardResp.json.errorCode === 'WECHAT_BINDING_REQUIRED',
      { loginStatus: oldLogin.status, guardStatus: guardResp.status, errorCode: guardResp.json && guardResp.json.errorCode });

    // 7) Disabled and mismatched identities rejected
    const disabledLogin = await req(BASE, 'POST', '/api/wechat-auth/login', { body: { code: IDENT.mockCodes.disabled } });
    check('wechat_login_disabled_employee_403', disabledLogin.status === 403, { status: disabledLogin.status });
    const mismatchLogin = await req(BASE, 'POST', '/api/wechat-auth/login', { body: { code: IDENT.mockCodes.mismatch } });
    check('wechat_login_employee_mismatch_409', mismatchLogin.status === 409 && mismatchLogin.json && mismatchLogin.json.errorCode === 'EMPLOYEE_MISMATCH', { status: mismatchLogin.status, errorCode: mismatchLogin.json && mismatchLogin.json.errorCode });

    // 8) Attachment upload + authorized URL + legacy token mapping
    const png1x1 = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl2n1cAAAAASUVORK5CYII=', 'base64');
    const fd = new FormData();
    fd.append('file', new Blob([png1x1], { type: 'image/png' }), 'fix03-photo.png');
    const upload = await req(BASE, 'POST', '/api/mobile/v1/attachments', { token, body: fd });
    const attachmentId = upload.json && upload.json.data && upload.json.data.attachmentId;
    if (attachmentId) {
      // FIX04 cleanup requires a run-scoped object_key namespace. The mock
      // upload stores the object in memory; point the metadata row at the
      // run-scoped synthetic key before recording manifest proof.
      const scopedObjectKey = `hse/test/${RUN}/${crypto.randomBytes(6).toString('hex')}.png`;
      await db.query('UPDATE public.biz_attachments SET object_key=$1 WHERE id=$2', [scopedObjectKey, attachmentId]);
    }
    const attRow = attachmentId ? (await db.query('SELECT id, biz_type, uploader_user_id, object_key, mime_type, size_bytes FROM public.biz_attachments WHERE id=$1', [attachmentId])).rows[0] : null;
    if (attRow) {
      runManifest.addRecord(manifest, 'attachment', { id: Number(attachmentId), uploaderUserId: Number(attRow.uploader_user_id), objectKey: attRow.object_key }, 'attachmentIds');
      persistManifest();
    }
    check('attachment_upload_201_and_metadata', upload.status === 201 && !!attachmentId && attRow && Number(attRow.uploader_user_id) === usr.new && attRow.mime_type === 'image/png' && Number(attRow.size_bytes) === png1x1.length,
      { status: upload.status, attachmentId: attachmentId || null, metadata: attRow || null });

    const urlResp = await req(BASE, 'GET', `/api/mobile/v1/attachments/${attachmentId}/url`, { token });
    const signedUrl = urlResp.json && urlResp.json.data && urlResp.json.data.url;
    check('attachment_authorized_url_200_local_only', urlResp.status === 200 && typeof signedUrl === 'string' && signedUrl.startsWith(BASE + '/') && !/njbkxxhpt|feishu|cos\.ap-/i.test(signedUrl),
      { status: urlResp.status, urlPrefix: signedUrl ? signedUrl.split('?')[0].replace(attachmentId, ':id') : null });

    const legacyToken = 'fld_synth_' + crypto.randomBytes(6).toString('hex');
    await db.query(`UPDATE public.biz_attachments SET legacy_feishu_file_token=$1, migration_batch_id='SYNTH-FIX03' WHERE id=$2`, [legacyToken, attachmentId]);
    const legacyUrl = await req(BASE, 'GET', `/api/mobile/v1/attachments/legacy/${legacyToken}/url`, { token });
    check('attachment_legacy_token_mapped_url_200', legacyUrl.status === 200 && legacyUrl.json && legacyUrl.json.data && !!legacyUrl.json.data.url, { status: legacyUrl.status });
    const legacyUnknown = await req(BASE, 'GET', '/api/mobile/v1/attachments/legacy/fld_unknown_xyz/url', { token });
    check('attachment_legacy_token_unknown_404', legacyUnknown.status === 404 && legacyUnknown.json && legacyUnknown.json.errorCode === 'LEGACY_ATTACHMENT_NOT_MIGRATED', { status: legacyUnknown.status, errorCode: legacyUnknown.json && legacyUnknown.json.errorCode });

    // 9) Hazard submit (mini-program shaped payload) with forged role/user id ignored
    const clientRequestId = 'fix03-hazard-' + crypto.randomBytes(5).toString('hex');
    const submit = await req(BASE, 'POST', '/api/mobile/v1/hazard/submit', {
      token,
      body: {
        client_request_id: clientRequestId,
        description: `${RUN} 合成隐患：井盖破损`,
        town: '预演乡镇',
        category: '设施',
        level: '一般隐患',
        location: '合成点位A',
        photo_tokens: [String(attachmentId)],
        role: 'admin',
        user_id: usr.admin,
        employee_id: emp.admin,
      },
    });
    const submitData = submit.json && submit.json.data;
    const hid = submitData && (submitData.hazardId || submitData.record_id);
    if (hid) {
      runManifest.addRecord(manifest, 'hazard', { id: Number(hid), descriptionPrefix: RUN, clientRequestId }, 'hazardIds');
      persistManifest();
    }
    const hRow = hid ? (await db.query('SELECT id, client_request_id, submitter_user_id, submitter_employee_id, submitter_name, status, description, ai_fill FROM public.hazards WHERE id=$1', [hid])).rows[0] : null;
    check('mobile_hazard_submit_preserves_payload_and_actor',
      submit.status === 200 && !!hid && hRow && Number(hRow.submitter_user_id) === usr.new && Number(hRow.submitter_employee_id) === emp.new && hRow.submitter_name === 'FIX03预演新绑定员工',
      { status: submit.status, hazardId: hid || null, dbActorUserId: hRow && hRow.submitter_user_id, dbActorEmployeeId: hRow && hRow.submitter_employee_id, dbStatus: hRow && hRow.status });

    const hVer = hid ? await db.query('SELECT version, changed_by, change_type FROM public.hazard_versions WHERE hazard_id=$1 ORDER BY id', [hid]) : { rows: [] };
    const hOutbox = hid ? await db.query(`SELECT id, status, sync_revision, aggregate_type, aggregate_id FROM public.pg_sync_outbox WHERE aggregate_type='hazard' AND aggregate_id=$1 ORDER BY id`, [hid]) : { rows: [] };
    const hAudit = hid ? await db.query(`SELECT count(*)::int AS n FROM public.sys_operation_log WHERE target_type='hazard' AND target_id=$1 AND module='hazards'`, [hid]) : { rows: [{ n: 0 }] };
    check('mobile_hazard_submit_version_outbox_audit_atomic',
      hVer.rows.length === 1 && Number(hVer.rows[0].version) === 1 && hVer.rows[0].changed_by === 'FIX03预演新绑定员工' && hOutbox.rows.length === 1 && hAudit.rows[0].n === 1,
      { versions: hVer.rows, outbox: hOutbox.rows, auditCount: hAudit.rows[0].n });
    await captureHazardChildren(hid);

    // 10) Duplicate/replayed submit must be idempotent
    const idem = await req(BASE, 'POST', '/api/mobile/v1/hazard/submit', {
      token,
      body: { client_request_id: clientRequestId, description: '重复提交应幂等', photo_tokens: [] },
    });
    const hCount = await db.query('SELECT count(*)::int AS n FROM public.hazards WHERE client_request_id=$1', [clientRequestId]);
    const hVerAfterIdem = await db.query('SELECT count(*)::int AS n FROM public.hazard_versions WHERE hazard_id=$1', [hid]);
    const hOutboxAfterIdem = await db.query(`SELECT count(*)::int AS n FROM public.pg_sync_outbox WHERE aggregate_type='hazard' AND aggregate_id=$1`, [hid]);
    check('mobile_hazard_submit_idempotent_no_duplicate_side_effects',
      idem.status === 200 && idem.json && idem.json.data && idem.json.data.idempotent === true && hCount.rows[0].n === 1 && hVerAfterIdem.rows[0].n === 1 && hOutboxAfterIdem.rows[0].n === 1,
      { status: idem.status, hazardCount: hCount.rows[0].n, versionCount: hVerAfterIdem.rows[0].n, outboxCount: hOutboxAfterIdem.rows[0].n });

    // 11) Mobile lifecycle: admin assign -> employee rectify -> admin review pass
    const assign = await req(BASE, 'POST', '/api/mobile/v1/hazard/assign', {
      token: adminToken,
      body: { record_id: hid, assignee_id: String(emp.new), note: '请及时整改' },
    });
    const assignRow = (await db.query('SELECT status, assigned_to_employee_id, assigned_by_employee_id, fixer FROM public.hazards WHERE id=$1', [hid])).rows[0];
    check('mobile_hazard_assign_admin_only',
      assign.status === 200 && assignRow && assignRow.status === 'processing' && Number(assignRow.assigned_to_employee_id) === emp.new && Number(assignRow.assigned_by_employee_id) === emp.admin,
      { status: assign.status, dbStatus: assignRow && assignRow.status, assignee: assignRow && assignRow.assigned_to_employee_id });
    const employeeAssignDenied = await req(BASE, 'POST', '/api/mobile/v1/hazard/assign', { token, body: { record_id: hid, assignee_id: String(emp.new) } });
    check('mobile_hazard_assign_employee_403', employeeAssignDenied.status === 403, { status: employeeAssignDenied.status });

    const rectify = await req(BASE, 'POST', '/api/mobile/v1/hazard/rectify', {
      token,
      body: { record_id: hid, note: '已更换井盖', photo_tokens: [String(attachmentId)] },
    });
    const rectifyRow = (await db.query('SELECT status, rectify_note, rectify_photos FROM public.hazards WHERE id=$1', [hid])).rows[0];
    check('mobile_hazard_rectify_assignee_with_photo',
      rectify.status === 200 && rectifyRow && rectifyRow.status === 'pending_review' && rectifyRow.rectify_note === '已更换井盖' && Array.isArray(rectifyRow.rectify_photos) && rectifyRow.rectify_photos.includes(String(attachmentId)),
      { status: rectify.status, dbStatus: rectifyRow && rectifyRow.status, photoCount: rectifyRow && Array.isArray(rectifyRow.rectify_photos) ? rectifyRow.rectify_photos.length : null });

    const nonAssigneeReview = await req(BASE, 'POST', '/api/mobile/v1/hazard/review', { token, body: { record_id: hid, action: 'pass' } });
    check('mobile_hazard_review_non_hse_403', nonAssigneeReview.status === 403, { status: nonAssigneeReview.status });

    const review = await req(BASE, 'POST', '/api/mobile/v1/hazard/review', {
      token: adminToken,
      body: { record_id: hid, action: 'pass', comment: '整改到位，复核通过' },
    });
    const closedRow = (await db.query('SELECT status, review_result, reviewer_employee_id, reviewed_at FROM public.hazards WHERE id=$1', [hid])).rows[0];
    check('mobile_hazard_review_pass_closed',
      review.status === 200 && closedRow && closedRow.status === 'closed' && closedRow.review_result === '通过' && Number(closedRow.reviewer_employee_id) === emp.admin && !!closedRow.reviewed_at,
      { status: review.status, dbStatus: closedRow && closedRow.status, reviewResult: closedRow && closedRow.review_result, reviewerEmployeeId: closedRow && closedRow.reviewer_employee_id });

    const versions = (await db.query('SELECT version, changed_by, change_type FROM public.hazard_versions WHERE hazard_id=$1 ORDER BY version', [hid])).rows;
    const outboxRows = (await db.query(`SELECT id, status, sync_revision FROM public.pg_sync_outbox WHERE aggregate_type='hazard' AND aggregate_id=$1 ORDER BY id`, [hid])).rows;
    const audits = (await db.query(`SELECT action, username FROM public.sys_operation_log WHERE target_type='hazard' AND target_id=$1 AND module='hazards' ORDER BY id`, [hid])).rows;
    check('hazard_versions_increment_1_to_4_and_actor_truth',
      versions.length === 4 && versions.map((v) => v.version).join(',') === '1.0,1.1,1.2,1.3' && versions.every((v) => v.changed_by === 'FIX03预演新绑定员工' || v.changed_by === 'FIX03预演管理员'),
      { versions: versions.map((v) => ({ version: v.version, action: v.change_type, actor: v.changed_by })) });
    check('hazard_lifecycle_outbox_same_tx_and_distinct_revisions',
      outboxRows.length === 4 && new Set(outboxRows.map((o) => o.sync_revision)).size === 4 && audits.length === 4 && audits.map((a) => a.action).join(',') === 'mobile_hazard_submit,mobile_hazard_assign,mobile_hazard_rectify,mobile_hazard_review_pass',
      { outbox: outboxRows, audits: audits.map((a) => a.action) });
    await captureHazardChildren(hid);

    observations.hazardId = hid;
    observations.firstHazard = { versions, outboxRows, audits, finalStatus: closedRow.status };

    // 12) PC login and query of mini-program-created record
    const pcLogin = await req(BASE, 'POST', '/api/auth/login', { body: { username: IDENT.phones[1], password: PASSWORD } });
    const pcData = pcLogin.json && (pcLogin.json.data || pcLogin.json);
    const pcToken = pcData && (pcData.accessToken || pcData.token);
    check('pc_login_200_admin', pcLogin.status === 200 && !!pcToken, { status: pcLogin.status, role: pcData && pcData.user && pcData.user.role });
    const pcDetail = await req(BASE, 'GET', `/api/hazards/${hid}`, { token: pcToken });
    const pcBody = pcDetail.json && (pcDetail.json.data || pcDetail.json);
    const pcDetailId = pcBody && (pcBody.id || pcBody.hazardId || pcBody.recordId || (pcBody.item && pcBody.item.id) || (pcBody.item && pcBody.item.recordId));
    const pcText = pcDetail.text || '';
    check('pc_can_read_miniprogram_hazard_same_id_and_status',
      pcDetail.status === 200 && String(pcDetailId) === String(hid) && pcText.includes(String(hid)) && pcText.includes('FIX03预演新绑定员工') && (pcText.includes('closed') || pcText.includes('已关闭')),
      { status: pcDetail.status, pcDetailId: pcDetailId || null, containsDescription: pcText.includes(RUN), statusMentionsClosed: pcText.includes('closed') || pcText.includes('已关闭') });

    const pcList = await req(BASE, 'GET', `/api/hazards?keyword=${encodeURIComponent(RUN)}&page=1&pageSize=20`, { token: pcToken });
    check('pc_list_contains_miniprogram_hazard', pcList.status === 200 && (pcList.text || '').includes(String(hid)), { status: pcList.status, listHasId: (pcList.text || '').includes(String(hid)) });

    // 13) Second hazard: mini-program submits; PC performs review + close; mini-program re-reads consistent status.
    const cid2 = 'fix03-pc-' + crypto.randomBytes(5).toString('hex');
    const submit2 = await req(BASE, 'POST', '/api/mobile/v1/hazard/submit', {
      token,
      body: { client_request_id: cid2, description: `${RUN} 合成隐患：PC复核` },
    });
    const hid2 = submit2.json && submit2.json.data && (submit2.json.data.hazardId || submit2.json.data.record_id);
    if (hid2) {
      runManifest.addRecord(manifest, 'hazard', { id: Number(hid2), descriptionPrefix: RUN, clientRequestId: cid2 }, 'hazardIds');
      persistManifest();
    }
    const assign2 = await req(BASE, 'POST', '/api/mobile/v1/hazard/assign', { token: adminToken, body: { record_id: hid2, assignee_id: String(emp.new) } });
    const rectify2 = await req(BASE, 'POST', '/api/mobile/v1/hazard/rectify', { token, body: { record_id: hid2, note: 'PC复核流程整改', photo_tokens: [String(attachmentId)] } });
    const pcReview = await req(BASE, 'PUT', `/api/hazards/${hid2}/review`, { token: pcToken, body: { reviewResult: 'pass', reviewNote: 'PC端复查合格' } });
    const pcClose = await req(BASE, 'PUT', `/api/hazards/${hid2}/close`, { token: pcToken, body: { remark: 'PC端正式关闭' } });
    const row2 = (await db.query('SELECT status, review_result, reviewer_id, review_date FROM public.hazards WHERE id=$1', [hid2])).rows[0];
    const mobileDetail2 = await req(BASE, 'GET', `/api/mobile/v1/hazard/detail?id=${hid2}`, { token });
    const mobileItem2 = mobileDetail2.json && mobileDetail2.json.data && mobileDetail2.json.data.item;
    const pcDetail2 = await req(BASE, 'GET', `/api/hazards/${hid2}`, { token: pcToken });
    const mobileStatus2 = mobileItem2 && (mobileItem2.status || mobileItem2.canonicalStatus);
    check('pc_review_and_close_then_miniprogram_reads_consistent_closed',
      submit2.status === 200 && assign2.status === 200 && rectify2.status === 200 && pcReview.status === 200 && pcClose.status === 200 && row2 && row2.status === 'closed' && row2.review_result === 'pass' &&
      mobileDetail2.status === 200 && pcDetail2.status === 200 && (mobileStatus2 === '已闭环') && (pcDetail2.text || '').includes('closed'),
      { submitStatus: submit2.status, assignStatus: assign2.status, rectifyStatus: rectify2.status, pcReviewStatus: pcReview.status, pcReviewBody: pcReview.json && pcReview.json.message, pcCloseStatus: pcClose.status, pcCloseBody: pcClose.json && pcClose.json.message, dbStatus: row2 && row2.status, dbReviewResult: row2 && row2.review_result, mobileReadStatus: mobileStatus2, mobileReadHttp: mobileDetail2.status, pcReadHttp: pcDetail2.status });
    observations.hazard2Id = hid2;
    await captureHazardChildren(hid2);

    // 13b) Mini-program read/patrol/training API contract smoke against real Express + PG.
    const hazardList = await req(BASE, 'GET', '/api/mobile/v1/hazard/list?scope=all', { token: adminToken });
    const hazardListContains = (hazardList.text || '').includes(String(hid)) && (hazardList.text || '').includes(String(hid2));
    const hazardDetailMobile = await req(BASE, 'GET', `/api/mobile/v1/hazard/detail?id=${hid}`, { token });
    const hazardTodos = await req(BASE, 'GET', '/api/mobile/v1/hazard/todos', { token: adminToken });
    const hazardAssignable = await req(BASE, 'GET', '/api/mobile/v1/hazard/assignable?q=' + encodeURIComponent(IDENT.employeeCodes[0]), { token: adminToken });
    const aiFill = await req(BASE, 'POST', '/api/mobile/v1/hazard/ai-fill', { token, body: { image: 'data:image/png;base64,AA==' } });
    check('mobile_hazard_read_endpoints_200_and_consistent',
      hazardList.status === 200 && hazardListContains && hazardDetailMobile.status === 200 && (hazardDetailMobile.text || '').includes('已闭环') && hazardTodos.status === 200 && hazardAssignable.status === 200,
      { listStatus: hazardList.status, listContainsBoth: hazardListContains, detailStatus: hazardDetailMobile.status, detailShowsClosed: (hazardDetailMobile.text || '').includes('已闭环'), todosStatus: hazardTodos.status, assignableStatus: hazardAssignable.status });
    check('mobile_hazard_ai_fill_explicit_unconfigured_not_fake', aiFill.status === 503 && aiFill.json && aiFill.json.errorCode === 'AI_PROVIDER_NOT_CONFIGURED', { status: aiFill.status, errorCode: aiFill.json && aiFill.json.errorCode });

    const patrolCid = 'fix03-patrol-' + RUN + '-' + crypto.randomBytes(5).toString('hex');
    const patrolSubmit = await req(BASE, 'POST', '/api/mobile/v1/patrol/submit', {
      token,
      body: { client_request_id: patrolCid, grid: '预演网格A', problem_type: '无异常', description: `${RUN} 合成巡查记录`, photo_tokens: [String(attachmentId)], town: '预演乡镇', role: 'admin' },
    });
    const patrolRow = (await db.query('SELECT id, submitter_employee_id, photos, town FROM public.grid_inspection_records WHERE client_request_id=$1', [patrolCid])).rows[0];
    if (patrolRow && patrolRow.id) {
      runManifest.addRecord(manifest, 'patrol', { id: Number(patrolRow.id), clientRequestId: patrolCid, submitterEmployeeId: emp.new }, 'patrolIds');
      persistManifest();
      await capturePatrolOutbox(patrolRow.id);
    }
    check('mobile_patrol_submit_with_photo_pg', patrolSubmit.status === 200 && patrolRow && Number(patrolRow.submitter_employee_id) === emp.new && Array.isArray(patrolRow.photos) && patrolRow.photos.includes(String(attachmentId)), { status: patrolSubmit.status, patrolId: patrolRow && patrolRow.id, photos: patrolRow && patrolRow.photos });
    const patrolReads = [];
    for (const [p, useToken, method, body] of [
      ['/api/mobile/v1/patrol/meta', token, 'GET'],
      ['/api/mobile/v1/patrol/records', token, 'GET'],
      ['/api/mobile/v1/summary', token, 'GET'],
      ['/api/mobile/v1/inbox', token, 'GET'],
      ['/api/mobile/v1/dispatched', token, 'GET'],
      ['/api/mobile/v1/roster', token, 'GET'],
      ['/api/mobile/v1/org/subordinates', token, 'GET'],
      ['/api/mobile/v1/training/list', token, 'POST', { month: '2027-01' }],
      ['/api/mobile/v1/training/todos', token, 'POST', {}],
      ['/api/mobile/v1/training/summary', token, 'POST', { month: '2027-01' }],
    ]) {
      const r = method === 'GET' ? await req(BASE, 'GET', p, { token: useToken }) : await req(BASE, 'POST', p, { token: useToken, body });
      patrolReads.push({ path: p, method, status: r.status, ok: r.status === 200 && r.json && r.json.success !== false });
    }
    check('mobile_read_and_training_endpoints_all_200', patrolReads.every((x) => x.ok), { endpoints: patrolReads });

    // 14) Database unavailable -> business request must fail closed, never return fake success.
    downServer = startServer(DOWN_PORT, { DB_PORT: '59999', PORT: String(DOWN_PORT), COS_MOCK_BASE_URL: `http://127.0.0.1:${DOWN_PORT}` }, downLog);
    const downReachableStatus = await waitReachable(DOWN_PORT, 30000);
    if (downReachableStatus === null) throw new Error('db-down server did not become reachable; see ' + downLog);
    const cidDown = 'fix03-dbdown-' + crypto.randomBytes(5).toString('hex');
    let downResp;
    try {
      downResp = await req(`http://127.0.0.1:${DOWN_PORT}`, 'POST', '/api/mobile/v1/hazard/submit', {
        token,
        body: { client_request_id: cidDown, description: `${RUN} DB断开必须失败` },
      });
    } catch (e) {
      downResp = { status: 0, json: null, text: String(e && e.message) };
    }
    const fakeCreated = (await db.query('SELECT count(*)::int AS n FROM public.hazards WHERE client_request_id=$1', [cidDown])).rows[0].n;
    check('db_unavailable_business_request_fail_closed_no_fake_success',
      downResp.status >= 500 && (!downResp.json || downResp.json.success !== true) && fakeCreated === 0,
      { status: downResp.status, errorCode: downResp.json && downResp.json.errorCode, message: downResp.json && downResp.json.message, createdRows: fakeCreated });

    observations.loginAttemptsCaptured = await captureLoginAttempts();

    // Final DB row counts / observations
    observations.dbTotals = {
      hazards: (await db.query('SELECT count(*)::int AS n FROM public.hazards WHERE description LIKE $1', [RUN + '%'])).rows[0].n,
      outbox: (await db.query(`SELECT count(*)::int AS n FROM public.pg_sync_outbox WHERE aggregate_type='hazard' AND aggregate_id IN (SELECT id FROM public.hazards WHERE description LIKE $1)`, [RUN + '%'])).rows[0].n,
      versions: (await db.query(`SELECT count(*)::int AS n FROM public.hazard_versions WHERE hazard_id IN (SELECT id FROM public.hazards WHERE description LIKE $1)`, [RUN + '%'])).rows[0].n,
      attachments: (await db.query('SELECT count(*)::int AS n FROM public.biz_attachments WHERE uploader_user_id=$1', [usr.new])).rows[0].n,
    };
    check('final_database_reconciliation', observations.dbTotals.hazards === 2 && observations.dbTotals.outbox >= 7 && observations.dbTotals.versions >= 8 && observations.dbTotals.attachments >= 1, observations.dbTotals);
  } finally {
    if (downServer) stopServer(downServer);
    stopServer(server);
    try {
      if (!cleanupStarted) await captureLoginAttempts();
    } catch (e) { console.error('CAPTURE_LOGIN_ATTEMPTS_FAILED', e && e.message); }
    try {
      cleanupReport = await scopedCleanup();
    } catch (e) {
      cleanupReport = { ok: false, error: String(e && e.message || e) };
    }
    await db.end().catch(() => {});
  }
  observations.cleanup = cleanupReport;
  observations.dbIdentity = dbIdentity;
  if (!cleanupReport || cleanupReport.ok !== true) {
    results.push({ name: 'run_scoped_cleanup_complete', ok: false, detail: cleanupReport || null });
  } else {
    results.push({ name: 'run_scoped_cleanup_complete', ok: true, detail: { runTag: RUN, residual: cleanupReport.residual } });
  }

  const failed = results.filter((r) => !r.ok);
  const summary = { total: results.length, passed: results.length - failed.length, failed: failed.length };
  console.log(`SUMMARY total=${summary.total} passed=${summary.passed} failed=${summary.failed}`);
  if (reportPath) {
    fs.writeFileSync(reportPath, JSON.stringify({
      generatedAt: new Date().toISOString(),
      environment: { node: process.version, os: process.platform, db: DB, apiPort: PORT, dbDownPort: DOWN_PORT, appid: APPID, run: RUN },
      summary,
      observations,
      checks: results,
      logs: { main: mainLog, dbDown: downLog },
      failed: failed.map((f) => f.name),
    }, null, 2) + '\n');
  }
  if (failed.length) {
    console.log('FAILED: ' + failed.map((f) => f.name).join(', '));
    process.exitCode = 1;
  }
}

main().catch((e) => {
  console.error('FATAL', e && e.stack ? e.stack : e);
  process.exitCode = 2;
});
