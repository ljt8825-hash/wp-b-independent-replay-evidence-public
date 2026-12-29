'use strict';
/**
 * FIX08 WP-B：Express 真实启动 + 本机隔离 PG(hse_fix08_test) 集成验证。
 * 仅连接 127.0.0.1:5433 / hse_fix08_test；不读取生产 .env，不访问任何外部域名。
 */
const fs = require('fs');
const path = require('path');
const net = require('net');
const { spawn } = require('child_process');

const ROOT = 'F:\\HSE-FIX08-LOCAL-TEST';
const WORKTREE = path.join(ROOT, 'worktrees', 'fix08');
const SERVER_DIR = path.join(WORKTREE, 'server');
const OUT_DIR = path.join(ROOT, 'evidence', 'wp-b');
const PG_PASSWORD = process.env.FIX08_PG_PASSWORD;
if (!PG_PASSWORD) throw new Error('FIX08_PG_PASSWORD env required (local test PG only)');

const bcrypt = require(path.join(SERVER_DIR, 'node_modules', 'bcryptjs'));
const { Client } = require(path.join(SERVER_DIR, 'node_modules', 'pg'));
const jwt = require(path.join(SERVER_DIR, 'node_modules', 'jsonwebtoken'));

const TEST_DB = 'hse_fix08_test';
const TEST_APPID = 'wx_fix08_local_test_appid';
const JWT_SECRET = process.env.FIX08_JWT_SECRET;
const JWT_REFRESH_SECRET = process.env.FIX08_JWT_REFRESH_SECRET;
if (!JWT_SECRET || !JWT_REFRESH_SECRET) throw new Error('test JWT secrets required');

const pgCfg = { host: '127.0.0.1', port: 5433, user: 'postgres', password: PG_PASSWORD, database: TEST_DB };
const report = { wp: 'WP-B', startedAt: new Date().toISOString(), db: { host: '127.0.0.1', port: 5433, database: TEST_DB }, checks: [], failures: [] };
function check(name, ok, detail) {
  report.checks.push({ name, ok: Boolean(ok), detail: detail === undefined ? null : detail });
  if (!ok) report.failures.push({ name, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name} ${detail ? JSON.stringify(detail) : ''}`);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function waitForPort(port, timeoutMs = 20000) {
  const start = Date.now();
  return new Promise((resolve, reject) => {
    const tryOnce = () => {
      const s = net.connect({ host: '127.0.0.1', port }, () => { s.destroy(); resolve(); });
      s.on('error', () => {
        s.destroy();
        if (Date.now() - start > timeoutMs) reject(new Error(`port ${port} not ready`)); else setTimeout(tryOnce, 250);
      });
    };
    tryOnce();
  });
}
async function req(base, method, p, { token, body, rawBody, headers = {} } = {}) {
  const h = { ...headers };
  if (token) h.Authorization = `Bearer ${token}`;
  if (body !== undefined) h['Content-Type'] = 'application/json';
  const res = await fetch(base + p, { method, headers: h, body: rawBody !== undefined ? rawBody : body !== undefined ? JSON.stringify(body) : undefined });
  let json = null; const text = await res.text();
  try { json = JSON.parse(text); } catch (_) { json = null; }
  return { status: res.status, json, text: json ? undefined : text.slice(0, 300) };
}
function serverEnv(port, overrides = {}) {
  return {
    SystemRoot: process.env.SystemRoot, PATH: process.env.PATH, TEMP: process.env.TEMP, TMP: process.env.TMP,
    USERPROFILE: process.env.USERPROFILE,
    NODE_ENV: 'development', PORT: String(port), HOST: '127.0.0.1',
    DB_HOST: '127.0.0.1', DB_PORT: '5433', DB_USER: 'postgres', DB_PASSWORD: PG_PASSWORD, DB_NAME: TEST_DB,
    JWT_SECRET, JWT_REFRESH_SECRET,
    WX_MINIPROGRAM_APPID: TEST_APPID,
    FEISHU_SYNC_ENABLED: 'false', OUTBOX_IN_PROCESS_WORKER_ENABLED: 'false',
    ATTACHMENT_STORAGE_DRIVER: 'mock', ATTACHMENT_ENV: 'fix08test',
    UPLOAD_DIR: path.join(ROOT, 'tools', 'uploads'), CORS_ORIGINS: `http://127.0.0.1:${port}`,
    RATE_LIMIT_MAX_REQUESTS: '10000', CORS_ALLOW_ALL: 'false',
    ...overrides,
  };
}
async function startServer(port, env, logFile) {
  const out = fs.openSync(logFile, 'a');
  const child = spawn(process.execPath, ['app.js'], { cwd: SERVER_DIR, env, stdio: ['ignore', out, out], windowsHide: true });
  let exitCode = null;
  child.on('exit', (code) => { exitCode = code; });
  await waitForPort(port, 30000);
  return { child, logFile, getExitCode: () => exitCode };
}
function pidAlive(pid) { try { process.kill(pid, 0); return true; } catch (_) { return false; } }
async function stopServer(srv) {
  if (srv.getExitCode() !== null) return srv.getExitCode();
  try { srv.child.kill('SIGTERM'); } catch (_) {}
  for (let i = 0; i < 20 && pidAlive(srv.child.pid) && srv.getExitCode() === null; i++) await sleep(250);
  if (pidAlive(srv.child.pid)) {
    const { spawnSync } = require('child_process');
    spawnSync('taskkill', ['/PID', String(srv.child.pid), '/T', '/F'], { windowsHide: true });
    await sleep(800);
  }
  return srv.getExitCode() !== null ? srv.getExitCode() : (pidAlive(srv.child.pid) ? null : 'terminated_confirmed_port_process_gone');
}

(async () => {
  const client = new Client(pgCfg);
  await client.connect();
  const db = await client.query('SELECT current_database() AS db, current_setting(\'server_version\') AS ver');
  check('connected_to_isolated_test_db', db.rows[0].db === TEST_DB && db.rows[0].ver.startsWith('17.'), { db: db.rows[0].db, serverVersion: db.rows[0].ver });

  // 清空本脚本自有测试数据（仅测试库），保留迁移表/表结构
  await client.query(`TRUNCATE public.training_activity_records, public.pg_sync_outbox, public.external_record_map,
    public.wechat_user_bindings, public.biz_attachments, public.sys_operation_log, public.login_attempts, public.token_blacklist,
    public.employee_induction_records RESTART IDENTITY CASCADE`);
  await client.query('DELETE FROM public.users WHERE username LIKE \'fix08_%\'');
  await client.query('DELETE FROM public.employee WHERE employee_code LIKE \'F08%\'');

  const hash = bcrypt.hashSync('Fix08!Pass123', 10);
  const emp = async (code, name, dept) => (await client.query(
    'INSERT INTO public.employee (name, employee_code, department, is_deleted) VALUES ($1,$2,$3,false) RETURNING id',
    [name, code, dept])).rows[0].id;
  const eMgr = await emp('F08T001', '测试安环管理员', '安环管理部');
  const eProd = await emp('F08T002', '测试一线员工', '宁津镇');
  const eNoBind = await emp('F08T003', '测试未绑定员工', '安环管理部');
  const user = async (username, role, dept, employeeId) => (await client.query(
    `INSERT INTO public.users (username, password_hash, real_name, role, department, is_active, employee_id)
     VALUES ($1,$2,$3,$4,$5,true,$6) RETURNING id`,
    [username, hash, username, role, dept, employeeId])).rows[0].id;
  const uMgr = await user('fix08_mgr', 'hse_manager', '安环管理部', eMgr);
  const uProd = await user('fix08_prod', 'production', '宁津镇', eProd);
  const uNoBind = await user('fix08_nobind', 'hse_manager', '安环管理部', eNoBind);
  const uNoEmp = await user('fix08_noemp', 'production', '宁津镇', null);
  const bind = async (openid, uid, eid) => client.query(
    `INSERT INTO public.wechat_user_bindings (appid, openid, user_id, employee_id, bind_status, bind_method, bound_at, last_login_at, created_at, updated_at)
     VALUES ($1,$2,$3,$4,'active','password', now() - interval '1 hour', now(), now(), now())`,
    [TEST_APPID, openid, uid, eid]);
  await bind('mock_openid_mgr_fix08', uMgr, eMgr);
  await bind('mock_openid_prod_fix08', uProd, eProd);

  const startupLog = path.join(OUT_DIR, 'express-startup.log');
  fs.writeFileSync(startupLog, `# FIX08 Express startup ${new Date().toISOString()}\n`);
  const base = 'http://127.0.0.1:3000';
  const srv = await startServer(3000, serverEnv(3000), startupLog);
  report.express = { port: 3000, logFile: 'express-startup.log' };

  // 1. health / 启动
  const health = await req(base, 'GET', '/api/health');
  check('express_health_200', health.status === 200 && health.json && health.json.success !== false, { status: health.status, statusField: health.json && health.json.data && health.json.data.status, databaseExposedAnonymously: !!(health.json && health.json.data && health.json.data.database) });

  // 2. 登录
  const login = async (username) => req(base, 'POST', '/api/auth/login', { body: { username, password: 'Fix08!Pass123' } });
  const lm = await login('fix08_mgr'); const lp = await login('fix08_prod');
  const lnb = await login('fix08_nobind'); const lne = await login('fix08_noemp');
  const tokenOf = (r) => r && r.json && r.json.data && (r.json.data.token || r.json.data.accessToken);
  const tMgr = tokenOf(lm), tProd = tokenOf(lp), tNoBind = tokenOf(lnb), tNoEmp = tokenOf(lne);
  check('login_hse_manager_200', lm.status === 200 && !!tMgr && lm.json.data.user.role === 'hse_manager', { status: lm.status, role: lm.json && lm.json.data && lm.json.data.user && lm.json.data.user.role });
  check('login_production_200', lp.status === 200 && !!tProd && lp.json.data.user.role === 'production', { status: lp.status });
  check('login_other_users_200', lnb.status === 200 && lne.status === 200, { nobind: lnb.status, noemp: lne.status });

  // 3. 认证与微信绑定闭环
  const meNo = await req(base, 'GET', '/api/mobile/v1/me');
  check('mobile_me_no_token_401', meNo.status === 401, { status: meNo.status });
  const meBad = await req(base, 'GET', '/api/mobile/v1/me', { token: 'not-a-jwt' });
  check('mobile_me_invalid_token_401', meBad.status === 401, { status: meBad.status });
  const expired = jwt.sign({ id: uMgr, username: 'fix08_mgr', role: 'hse_manager', type: 'access', jti: 'expired-fix08' }, JWT_SECRET, { expiresIn: -60 });
  const meExp = await req(base, 'GET', '/api/mobile/v1/me', { token: expired });
  check('mobile_me_expired_token_401', meExp.status === 401, { status: meExp.status });
  const meNoBind = await req(base, 'GET', '/api/mobile/v1/me', { token: tNoBind });
  check('wechat_unbound_rejected_401', meNoBind.status === 401 && meNoBind.json && meNoBind.json.errorCode === 'WECHAT_BINDING_REQUIRED', { status: meNoBind.status, errorCode: meNoBind.json && meNoBind.json.errorCode });
  const meNoEmp = await req(base, 'GET', '/api/mobile/v1/me', { token: tNoEmp });
  check('user_without_employee_rejected_403', meNoEmp.status === 403 && meNoEmp.json && meNoEmp.json.errorCode === 'EMPLOYEE_NOT_BOUND', { status: meNoEmp.status, errorCode: meNoEmp.json && meNoEmp.json.errorCode });
  const meMgr = await req(base, 'GET', '/api/mobile/v1/me', { token: tMgr });
  check('mobile_me_bound_hse_manager_200', meMgr.status === 200 && meMgr.json && meMgr.json.success === true, { status: meMgr.status });
  const menus = await req(base, 'GET', '/api/mobile/v1/menus', { token: tMgr });
  check('mobile_menus_200', menus.status === 200, { status: menus.status });

  // 4. 创建活动（业务+Outbox 同事务）
  const mkInput = (rid) => ({ activityKind: 'daily_training', stateCode: 'uploaded', month: '2026-12', town: '宁津镇', trainDate: '2026-12-29', clientRequestId: rid, remark: 'FIX08本机隔离真实PG测试' });
  const crid = 'fix08-http-create-001';
  const c1 = await req(base, 'POST', '/api/mobile/v1/activities', { token: tMgr, body: mkInput(crid) });
  const actId = c1.json && c1.json.data && c1.json.data.id;
  const row1 = actId ? (await client.query('SELECT * FROM public.training_activity_records WHERE id=$1', [actId])).rows[0] : null;
  const ob1 = actId ? (await client.query('SELECT * FROM public.pg_sync_outbox WHERE aggregate_type=$1 AND aggregate_id=$2', ['activity', actId])).rows : [];
  check('activity_create_201_pg_business_row', c1.status === 201 && row1 && row1.record_status === 'active' && row1.state_code === 'uploaded' && Number(row1.sync_revision) === 1, { status: c1.status, id: actId, recordStatus: row1 && row1.record_status, syncRevision: row1 && row1.sync_revision });
  check('activity_create_outbox_same_tx', ob1.length === 1 && ob1[0].event_type === 'upsert' && Number(ob1[0].sync_revision) === 1 && ob1[0].status === 'pending', { outboxCount: ob1.length, eventType: ob1[0] && ob1[0].event_type, status: ob1[0] && ob1[0].status });

  // 幂等重放
  const c1b = await req(base, 'POST', '/api/mobile/v1/activities', { token: tMgr, body: mkInput(crid) });
  const cntReplay = await client.query('SELECT COUNT(*)::int AS c FROM public.training_activity_records WHERE client_request_id=$1', [crid]);
  const obReplay = await client.query('SELECT COUNT(*)::int AS c FROM public.pg_sync_outbox WHERE aggregate_type=$1 AND aggregate_id=$2', ['activity', actId]);
  check('activity_idempotent_replay_same_id', [200,201].includes(c1b.status) && String(c1b.json && c1b.json.data && c1b.json.data.id) === String(actId) && c1b.json.data.idempotentReplay === true && cntReplay.rows[0].c === 1 && obReplay.rows[0].c === 1, { status: c1b.status, idempotentReplay: c1b.json && c1b.json.data && c1b.json.data.idempotentReplay, rows: cntReplay.rows[0].c, outboxRows: obReplay.rows[0].c });

  // RBAC：production 无提交权限 403
  const cProd = await req(base, 'POST', '/api/mobile/v1/activities', { token: tProd, body: mkInput('fix08-rbac-prod-001') });
  check('rbac_production_submit_forbidden_403', cProd.status === 403 && cProd.json && cProd.json.errorCode === 'FORBIDDEN', { status: cProd.status, errorCode: cProd.json && cProd.json.errorCode });
  // production 无作废权限 403（路由真实检查角色权限，不依赖前端隐藏）
  const vProd = await req(base, 'POST', `/api/mobile/v1/activities/${actId}/void`, { token: tProd, body: { voidReason: 'rbac拒绝测试' } });
  check('rbac_production_void_forbidden_403', vProd.status === 403 && vProd.json && vProd.json.errorCode === 'FORBIDDEN', { status: vProd.status, errorCode: vProd.json && vProd.json.errorCode });

  // 5. 事务回滚：插入活动后绑定不存在附件，整事务回滚（业务行+Outbox 均不落库）
  const rbRid = 'fix08-rollback-bad-attachment-001';
  const cRollback = await req(base, 'POST', '/api/mobile/v1/activities', { token: tMgr, body: { ...mkInput(rbRid), attachments: [999999999] } });
  const rbRows = await client.query('SELECT COUNT(*)::int AS c FROM public.training_activity_records WHERE client_request_id=$1', [rbRid]);
  const rbAnyOutbox = await client.query("SELECT COUNT(*)::int AS c FROM public.pg_sync_outbox WHERE payload::text LIKE $1", [`%${rbRid}%`]).catch(() => ({ rows: [{ c: -1 }] }));
  check('transaction_rollback_bad_attachment_no_business_row', cRollback.status >= 400 && rbRows.rows[0].c === 0, { status: cRollback.status, errorCode: cRollback.json && cRollback.json.errorCode, rowsLeft: rbRows.rows[0].c, outboxRowsLeft: rbAnyOutbox.rows[0].c });

  // 6. 并发：同 clientRequestId 两个并发请求 → 仅 1 业务行 + 1 Outbox
  const ccRid = 'fix08-concurrent-same-key-001';
  const [ccA, ccB] = await Promise.all([
    req(base, 'POST', '/api/mobile/v1/activities', { token: tMgr, body: mkInput(ccRid) }),
    req(base, 'POST', '/api/mobile/v1/activities', { token: tMgr, body: mkInput(ccRid) }),
  ]);
  const ccRow = (await client.query('SELECT * FROM public.training_activity_records WHERE client_request_id=$1', [ccRid])).rows;
  const ccOb = ccRow[0] ? await client.query('SELECT COUNT(*)::int AS c FROM public.pg_sync_outbox WHERE aggregate_type=$1 AND aggregate_id=$2', ['activity', ccRow[0].id]) : { rows: [{ c: -1 }] };
  check('concurrent_same_idempotency_key_single_row_outbox', ccRow.length === 1 && ccOb.rows[0].c === 1 && [ccA.status, ccB.status].every((s) => s === 200 || s === 201) && String((ccA.json && ccA.json.data && ccA.json.data.id)) === String((ccB.json && ccB.json.data && ccB.json.data.id)), { statuses: [ccA.status, ccB.status], ids: [ccA.json && ccA.json.data && ccA.json.data.id, ccB.json && ccB.json.data && ccB.json.data.id], rows: ccRow.length, outboxRows: ccOb.rows[0].c });
  // 不同 key 并发 → 不同 id / 唯一 record_no / 各自 outbox
  const [cdA, cdB] = await Promise.all([
    req(base, 'POST', '/api/mobile/v1/activities', { token: tMgr, body: mkInput('fix08-concurrent-distinct-001') }),
    req(base, 'POST', '/api/mobile/v1/activities', { token: tMgr, body: mkInput('fix08-concurrent-distinct-002') }),
  ]);
  const cdRows = await client.query("SELECT id, record_no, client_request_id FROM public.training_activity_records WHERE client_request_id IN ($1,$2) ORDER BY id", ['fix08-concurrent-distinct-001', 'fix08-concurrent-distinct-002']);
  check('concurrent_distinct_keys_no_duplicate_record_no', cdA.status === 201 && cdB.status === 201 && cdRows.rows.length === 2 && new Set(cdRows.rows.map((r) => r.record_no)).size === 2, { statuses: [cdA.status, cdB.status], rows: cdRows.rows.length, distinctRecordNo: new Set(cdRows.rows.map((r) => r.record_no)).size });

  // 7. 越权/伪造身份：提交 body 伪造 submitterUserId 被拒 403
  const forge = await req(base, 'POST', '/api/mobile/v1/activities', { token: tMgr, body: { ...mkInput('fix08-forged-submitter-001'), submitterUserId: 999999 } });
  check('forged_submitter_identity_rejected_403', forge.status === 403 && forge.json && forge.json.errorCode === 'FORGED_SUBMITTER_IDENTITY', { status: forge.status, errorCode: forge.json && forge.json.errorCode });

  // 8. 关闭 Express
  const exitCode = await stopServer(srv);
  await sleep(800);
  report.express.shutdown = { exitCode };
  check('express_started_and_closed', exitCode !== null, { exitCode });

  // 9. DB 不可用场景：换不可达端口启动第二个隔离实例，验证 503/安全失败不泄露敏感信息
  const badLog = path.join(OUT_DIR, 'express-db-down.log');
  fs.writeFileSync(badLog, `# FIX08 Express with unreachable PG port ${new Date().toISOString()}\n`);
  const badSrv = await startServer(3081, serverEnv(3081, { DB_PORT: '59999' }), badLog);
  const badBase = 'http://127.0.0.1:3081';
  const badLogin = await req(badBase, 'POST', '/api/auth/login', { body: { username: 'fix08_mgr', password: 'x' } });
  const badHealth = await req(badBase, 'GET', '/api/health');
  const leakText = JSON.stringify(badLogin.json || '') + JSON.stringify(badHealth.json || '');
  const leaked = /59999|postgres|password|5433|hse_fix08_test|ECONNREFUSED/i.test(leakText);
  check('db_down_login_fails_safely_no_sensitive_leak', badLogin.status >= 500 && badLogin.status !== 401 && !leaked, { status: badLogin.status, healthStatus: badHealth.status, sensitiveLeak: leaked, message: badLogin.json && badLogin.json.message });
  const badExit = await stopServer(badSrv);
  report.dbDownServer = { port: 3081, exitCode: badExit };

  report.finishedAt = new Date().toISOString();
  report.summary = { total: report.checks.length, passed: report.checks.filter((c) => c.ok).length, failed: report.failures.length };
  fs.writeFileSync(path.join(OUT_DIR, 'wp-b-express-pg-e2e.json'), JSON.stringify(report, null, 2));
  await client.end();
  console.log('SUMMARY', JSON.stringify(report.summary));
  process.exit(report.failures.length ? 1 : 0);
})().catch((e) => {
  report.failures.push({ name: 'script_error', detail: String(e && e.stack || e) });
  report.finishedAt = new Date().toISOString();
  try { fs.writeFileSync(path.join(OUT_DIR, 'wp-b-express-pg-e2e.json'), JSON.stringify(report, null, 2)); } catch (_) {}
  console.error('SCRIPT_ERROR', e);
  process.exit(1);
});
