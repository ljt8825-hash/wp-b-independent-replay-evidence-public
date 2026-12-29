'use strict';
/**
 * FIXUP03 WP-B：受控 CLI 新安全限制的真实 Express/PG 本机验证（隔离库 hse_fixup02_test）。
 * 不连接生产；不输出密码/令牌。
 */
const fs = require('fs');
const path = require('path');
const http = require('http');
const { spawn, spawnSync } = require('child_process');
const ROOT = 'F:\\HSE-FIXUP03';
const SERVER_DIR = path.join(ROOT, 'worktrees', 'candidate', 'server');
const OUT = path.join(ROOT, 'evidence', 'wp-b');
const PG_PASSWORD = process.env.FIXUP03_PG_PASSWORD;
const TEST_PASSWORD = process.env.FIXUP03_TEST_PASSWORD;
if (!PG_PASSWORD || !TEST_PASSWORD) throw new Error('FIXUP03_PG_PASSWORD and FIXUP03_TEST_PASSWORD required');
const DB = 'hse_fixup02_test';
const PORT = 3103;
const BASE = `http://127.0.0.1:${PORT}`;
const { Client } = require(path.join(SERVER_DIR, 'node_modules', 'pg'));
const bcrypt = require(path.join(SERVER_DIR, 'node_modules', 'bcryptjs'));
const client = new Client({ host: '127.0.0.1', port: 5433, user: 'postgres', password: PG_PASSWORD, database: DB });
const report = { wp: 'WP-B-cli-security-e2e', db: DB, startedAt: new Date().toISOString(), checks: [], failures: [] };
function ck(name, ok, detail) { report.checks.push({ name, ok: Boolean(ok), detail }); if (!ok) report.failures.push({ name, detail }); console.log(`${ok ? 'PASS' : 'FAIL'} ${name} ${JSON.stringify(detail)}`); }
async function waitHealth(timeoutMs = 20000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try { const r = await fetch(`${BASE}/api/health`); if (r.status === 200 || r.status === 503) return true; } catch (_) {}
    await new Promise((r) => setTimeout(r, 250));
  }
  return false;
}
function runCli(extraEnv, args, logName) {
  const env = {
    ...process.env, HSE_ADMIN_USERNAME: 'fup02_mgr', HSE_ADMIN_PASSWORD: TEST_PASSWORD,
    HSE_ADMIN_ENV: '', HSE_ADMIN_API_BASE: '', HSE_ADMIN_API_ALLOWED_HOSTS: '', ...extraEnv,
  };
  const r = spawnSync(process.execPath, ['scripts/void-activity.cjs', ...args], { cwd: SERVER_DIR, env, encoding: 'utf8', windowsHide: true, timeout: 30000 });
  const redacted = String(`${r.stdout || ''}${r.stderr || ''}`).replaceAll(TEST_PASSWORD, '<REDACTED>').replace(/Bearer\s+[A-Za-z0-9._-]+/g, 'Bearer <REDACTED>');
  fs.writeFileSync(path.join(OUT, logName), `# exitCode=${r.status}\n# stdout/stderr (redacted):\n${redacted}\n`);
  return { status: r.status, stdout: r.stdout || '', stderr: r.stderr || '', combined: redacted };
}
function runCliAsync(extraEnv, args, logName) {
  return new Promise((resolve) => {
    const env = {
      ...process.env, HSE_ADMIN_USERNAME: 'fup02_mgr', HSE_ADMIN_PASSWORD: TEST_PASSWORD,
      HSE_ADMIN_ENV: '', HSE_ADMIN_API_BASE: '', HSE_ADMIN_API_ALLOWED_HOSTS: '', ...extraEnv,
    };
    const child = spawn(process.execPath, ['scripts/void-activity.cjs', ...args], { cwd: SERVER_DIR, env, windowsHide: true });
    let stdout = '', stderr = '';
    child.stdout.on('data', (d) => { stdout += d.toString(); });
    child.stderr.on('data', (d) => { stderr += d.toString(); });
    child.on('close', (code) => {
      const redacted = String(`${stdout}${stderr}`).replaceAll(TEST_PASSWORD, '<REDACTED>').replace(/Bearer\s+[A-Za-z0-9._-]+/g, 'Bearer <REDACTED>');
      fs.writeFileSync(path.join(OUT, logName), `# exitCode=${code}\n# stdout/stderr (redacted):\n${redacted}\n`);
      resolve({ status: code, stdout, stderr, combined: redacted });
    });
  });
}
(async () => {
  await client.connect();
  const pwHash = await bcrypt.hash(TEST_PASSWORD, 10);
  await client.query("INSERT INTO public.employee (name, employee_code, is_deleted, town, department) VALUES ('合成CLI测试员工','FUP03MGR',false,'宁津镇','安环管理部') ON CONFLICT DO NOTHING");
  const emp = (await client.query("SELECT id FROM public.employee WHERE employee_code='FUP03MGR' ORDER BY id LIMIT 1")).rows[0];
  await client.query(
    `INSERT INTO public.users (username, password_hash, real_name, role, department, is_active, employee_id)
     VALUES ('fup02_mgr',$1,'合成CLI测试用户','hse_manager','安环管理部',true,$2)
     ON CONFLICT (username) DO UPDATE SET password_hash=EXCLUDED.password_hash, role='hse_manager', is_active=true, employee_id=$2`,
    [pwHash, emp.id]
  );
  const recordNo = `F03-${Date.now().toString(36)}-${Math.floor(Math.random() * 1e4)}`;
  const act = (await client.query(
    `INSERT INTO public.training_activity_records
       (record_no, batch_no, activity_kind, state_code, submitter_employee_id, submitter_name, submitter_dept, town, month, review_status, record_status, client_request_id, remark)
     VALUES ($1,'fixup03-cli-test','daily_training','uploaded',$2,'合成CLI测试员工','安环管理部','宁津镇','2026-11','pending','active',$3,'fixup03 synthetic seed')
     RETURNING id`, [recordNo, emp.id, `fixup03-cli-${Date.now()}`]
  )).rows[0];
  await client.query("DELETE FROM public.pg_sync_outbox WHERE aggregate_type='activity' AND aggregate_id=$1", [act.id]);

  const env = {
    ...process.env, NODE_ENV: 'development', PORT: String(PORT),
    DB_HOST: '127.0.0.1', DB_PORT: '5433', DB_USER: 'postgres', DB_PASSWORD: PG_PASSWORD, DB_NAME: DB,
    JWT_SECRET: 'a'.repeat(64), JWT_REFRESH_SECRET: 'b'.repeat(64),
    WX_MINIPROGRAM_APPID: 'wx_fixup03_local_test_appid', FEISHU_SYNC_ENABLED: 'false',
    ATTACHMENT_STORAGE_DRIVER: 'mock', CORS_ORIGINS: BASE, RATE_LIMIT_MAX_REQUESTS: '10000',
  };
  const child = spawn(process.execPath, ['app.js'], { cwd: SERVER_DIR, env, windowsHide: true });
  let serverOut = ''; child.stdout.on('data', (d) => { serverOut += d.toString(); }); child.stderr.on('data', (d) => { serverOut += d.toString(); });
  try {
    ck('express_health_ok', await waitHealth(), { base: BASE });
    const okRun = runCli({ HSE_ADMIN_API_BASE: BASE, HSE_ADMIN_ENV: 'local' }, ['--id', String(act.id), '--reason', 'FIXUP03 CLI 安全验证'], 'cli-local-success.log');
    const row = (await client.query('SELECT record_status, sync_revision FROM public.training_activity_records WHERE id=$1', [act.id])).rows[0];
    const outbox = (await client.query("SELECT id, event_type, sync_revision FROM public.pg_sync_outbox WHERE aggregate_type='activity' AND aggregate_id=$1", [act.id])).rows;
    const out = JSON.parse(okRun.stdout);
    const sanitized = !okRun.stdout.includes(TEST_PASSWORD) && !/Bearer\s+[A-Za-z0-9._-]+/.test(okRun.stdout + okRun.stderr);
    ck('cli_local_loopback_success_pg_void_outbox_sanitized', okRun.status === 0 && row.record_status === 'voided' && Number(row.sync_revision) === 2 && outbox.length === 1 && outbox[0].event_type === 'void' && out.target.env === 'local' && out.target.host === '127.0.0.1' && sanitized, { exitCode: okRun.status, target: out.target, recordStatus: row.record_status, syncRevision: row.sync_revision, outboxCount: outbox.length, sanitized });

    const rejectCases = [
      ['missing_env_rejected', { HSE_ADMIN_API_BASE: BASE }, ['--id', String(act.id)], 'cli-reject-missing-env.log'],
      ['local_rejects_production_domain', { HSE_ADMIN_API_BASE: 'https://njbkxxhpt.cn', HSE_ADMIN_ENV: 'local' }, ['--id', String(act.id)], 'cli-reject-local-prod-domain.log'],
      ['production_http_rejected', { HSE_ADMIN_API_BASE: BASE, HSE_ADMIN_ENV: 'production', HSE_ADMIN_API_ALLOWED_HOSTS: 'localhost' }, ['--id', String(act.id), '--confirm-production'], 'cli-reject-prod-http.log'],
      ['production_missing_confirm_rejected', { HSE_ADMIN_API_BASE: 'https://admin.example.com', HSE_ADMIN_ENV: 'production', HSE_ADMIN_API_ALLOWED_HOSTS: 'admin.example.com' }, ['--id', String(act.id)], 'cli-reject-prod-no-confirm.log'],
      ['production_wildcard_allowlist_rejected', { HSE_ADMIN_API_BASE: 'https://admin.example.com', HSE_ADMIN_ENV: 'production', HSE_ADMIN_API_ALLOWED_HOSTS: '*.example.com' }, ['--id', String(act.id), '--confirm-production'], 'cli-reject-prod-wildcard.log'],
      ['production_unlisted_host_rejected', { HSE_ADMIN_API_BASE: 'https://other.example.com', HSE_ADMIN_ENV: 'production', HSE_ADMIN_API_ALLOWED_HOSTS: 'admin.example.com' }, ['--id', String(act.id), '--confirm-production'], 'cli-reject-prod-unlisted.log'],
    ];
    for (const [name, envs, args, logName] of rejectCases) {
      const r = runCli(envs, args, logName);
      ck(`cli_${name}`, r.status !== 0 && /HSE_ADMIN|loopback|HTTPS|confirm-production|未登记|非法或不受支持/.test(r.combined), { exitCode: r.status, message: r.combined.trim() });
    }

    // 真实 HTTP 302 测试：CLI 必须拒绝重定向（redirect: 'error'）。
    const redirectServer = http.createServer((req, res) => { res.writeHead(302, { Location: 'http://127.0.0.1:9/redirected' }); res.end(); });
    await new Promise((resolve) => redirectServer.listen(3104, '127.0.0.1', resolve));
    try {
      const redirRun = await runCliAsync({ HSE_ADMIN_API_BASE: 'http://127.0.0.1:3104', HSE_ADMIN_ENV: 'local' }, ['--id', String(act.id)], 'cli-reject-redirect.log');
      ck('cli_rejects_http_redirect', redirRun.status !== 0 && /重定向/.test(redirRun.combined), { exitCode: redirRun.status, message: redirRun.combined.trim() });
    } finally {
      await new Promise((resolve) => redirectServer.close(resolve));
    }
  } finally {
    child.kill();
    await new Promise((r) => setTimeout(r, 500));
    fs.writeFileSync(path.join(OUT, 'express-server.log'), serverOut.replaceAll(PG_PASSWORD, '<REDACTED>'));
    report.finishedAt = new Date().toISOString();
    report.summary = { total: report.checks.length, passed: report.checks.filter((c) => c.ok).length, failed: report.failures.length };
    fs.writeFileSync(path.join(OUT, 'wp-b-cli-e2e.json'), JSON.stringify(report, null, 2));
    await client.end();
  }
  console.log('SUMMARY_CLI_E2E', JSON.stringify(report.summary));
  process.exit(report.failures.length ? 1 : 0);
})().catch((e) => { console.error('SCRIPT_ERROR', e); process.exit(1); });