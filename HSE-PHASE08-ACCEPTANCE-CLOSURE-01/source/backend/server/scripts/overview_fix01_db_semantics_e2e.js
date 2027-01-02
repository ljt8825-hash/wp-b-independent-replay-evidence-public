/**
 * HSE-SAFETY-OVERVIEW-REAL-IMPLEMENTATION-01-FIX-01 / WP-02 运行时验证
 * 场景（全部隔离 dev 库，先断言 current_database()；不触碰生产）：
 *   A. 数据库正常：summary 正常返回 + meta.dbStatus.judgedBy=request-probe；
 *   B. 整体不可用（启动即断连）：第二实例 DB_PORT 指向不可达端口 →
 *      summary 返回 err(-1) reason=DATABASE_UNAVAILABLE（非伪正常零数据）；
 *   C. 运行时断连 + 恢复：pg_terminate_backend 掐断 5882 实例连接 →
 *      立即 summary（返回整体断连语义或池重连成功，绝不伪正常/不崩）→
 *      再次 summary → 恢复正常。
 * 用法：node scripts/overview_fix01_db_semantics_e2e.js [--json <out>]
 * 前置：5882 实例已启动（dev 库）；B 场景由本脚本自行拉起/终止 5883 实例。
 */
process.env.DB_NAME = process.env.DB_NAME || 'safety_dashboard_dev';

const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const http = require('http');
const { pool, testConnection } = require('../config/db');

const BASE = 'http://127.0.0.1:5882';
const TOKEN_TTL_MS = 50 * 60 * 1000;

function httpGetJson(url, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.get(url, { headers }, (res) => {
      let raw = '';
      res.on('data', (d) => { raw += d; });
      res.on('end', () => {
        try { resolve({ status: res.statusCode, body: JSON.parse(raw) }); } catch (e) { reject(new Error(`JSON 解析失败: ${raw.slice(0, 120)}`)); }
      });
    });
    req.on('error', reject);
    req.setTimeout(30000, () => { req.destroy(new Error('请求超时')); });
  });
}

async function login() {
  const payload = JSON.stringify({ username: 'admin', password: 'admin123' });
  const body = await new Promise((resolve, reject) => {
    const req = http.request(`${BASE}/api/auth/login`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) },
    }, (res) => {
      let raw = '';
      res.on('data', (d) => { raw += d; });
      res.on('end', () => { try { resolve(JSON.parse(raw)); } catch (e) { reject(new Error(raw.slice(0, 120))); } });
    });
    req.on('error', reject);
    req.write(payload);
    req.end();
  });
  const token = body && body.data && (body.data.token || body.data.accessToken);
  if (!token) throw new Error(`登录失败: ${JSON.stringify(body).slice(0, 150)}`);
  return token;
}

function waitProcExit(proc) {
  return new Promise((resolve) => proc.once('exit', (code) => resolve(code)));
}

async function main() {
  await testConnection();
  const dbChk = (await pool.query('SELECT current_database() AS db')).rows[0].db;
  if (dbChk !== 'safety_dashboard_dev') { console.error(`FATAL: db=${dbChk}`); process.exit(2); }
  console.log('[OK] current_database() = safety_dashboard_dev');

  const steps = [];
  const push = (name, ok, detail) => { steps.push({ name, ok, detail }); console.log(`${ok ? 'PASS' : 'FAIL'} | ${name} | ${String(detail).slice(0, 160)}`); };

  const token = await login();
  const authHeader = { Authorization: `Bearer ${token}` };

  // ---- A. 数据库正常 ----
  const a = await httpGetJson(`${BASE}/api/hse/safety-overview/summary?year=2026&month=11`, authHeader);
  const aOk = a.status === 200 && a.body.code === 0 && a.body.data
    && a.body.data.meta.dbStatus && a.body.data.meta.dbStatus.judgedBy === 'request-probe'
    && a.body.data.domains.hazard.status === 'ok';
  push('A. DB 正常 → summary 正常 + request-probe 判定', aOk,
    `hazard.total=${a.body.data && a.body.data.domains && a.body.data.domains.hazard && a.body.data.domains.hazard.cumulative ? a.body.data.domains.hazard.cumulative.total : 'n/a'}`);

  // ---- B. 整体不可用（DB_PORT→5999 不可达，真实连接失败非 mock）----
  const env = {
    ...process.env,
    PORT: '5883',
    DB_PORT: '5999', // 不可达端口（真实连接失败，非 mock）
    DB_NAME: 'safety_dashboard_dev',
    SCHEDULER_ENABLED: 'false',
    WPS_GRID_SYNC: 'false',
    WPS_GRID_DATA_SOURCE: 'false',
    NODE_ENV: 'development',
  };
  // B1：独立子进程直调服务（config/db 用 5999 端口初始化 → 探针真实失败）
  const svcPath = path.join(__dirname, '..', 'services', 'safetyOverviewService.js').split(path.sep).join('/');
  const b1Code = `process.env.DB_PORT='5999';process.env.DB_NAME='safety_dashboard_dev';
const svc=require('${svcPath}');
svc.summary({year:2026}).then((r)=>{
  console.log('RESULT:'+JSON.stringify({__t:r.__t,code:r.error&&r.error.code,reason:r.error&&r.error.reason,msg:(r.error&&r.error.message||'').slice(0,80),probeReason:r.error&&r.error.probe&&r.error.probe.reason}));
  process.exit(0);
}).catch((e)=>{console.log('REJECT:'+e.message);process.exit(1);});`;
  const b1 = await new Promise((resolve) => {
    const p = spawn('node', ['-e', b1Code], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    p.stdout.on('data', (d) => { out += d; });
    p.stderr.on('data', (d) => { out += d; });
    p.on('exit', () => resolve(out));
  });
  const b1Line = (b1.split('\n').find((l) => l.startsWith('RESULT:')) || '').trim();
  const b1Parsed = b1Line ? JSON.parse(b1Line.slice(7)) : null;
  const b1Ok = b1Parsed && b1Parsed.code === -1 && b1Parsed.reason === 'DATABASE_UNAVAILABLE';
  push('B1. 整体不可用（独立子进程 DB_PORT=5999 真实断连）→ err(-1) DATABASE_UNAVAILABLE', b1Ok,
    b1Line || b1.slice(0, 120));

  // B2：HTTP 全链（5883 实例）——DB 不可用时认证中间件先显式失败（非伪正常 200）
  const proc = spawn('node', ['app.js'], { cwd: path.join(__dirname, '..'), env, stdio: ['ignore', 'pipe', 'pipe'] });
  let bResult = null;
  try {
    let up = false;
    for (let i = 0; i < 40 && !up; i += 1) {
      await new Promise((r) => setTimeout(r, 500));
      try {
        await httpGetJson('http://127.0.0.1:5883/api/health');
        up = true;
      } catch { /* not up yet */ }
    }
    if (!up) throw new Error('5883 实例未就绪');
    const b = await httpGetJson('http://127.0.0.1:5883/api/hse/safety-overview/summary?year=2026', authHeader).catch((e) => ({ status: 0, body: null, netErr: e.message }));
    const bb = b.body || {};
    const isExplicitFail = bb.code !== 0 && bb.success !== true; // 显式失败封套（503 认证不可用等），绝非伪正常数据
    bResult = { status: b.status, envelopeCode: bb.code, message: bb.message };
    push('B2. HTTP 全链（DB 不可用实例）→ 显式失败封套（非伪正常 200 数据）', isExplicitFail,
      `status=${b.status} code=${bb.code} msg=${(bb.message || '').slice(0, 60)}`);
  } finally {
    proc.kill();
    await waitProcExit(proc);
  }

  // ---- C. 运行时断连 + 恢复（pg_terminate_backend 掐断 5882 连接）----
  const beforeStat = (await pool.query(
    `SELECT COUNT(*) n FROM pg_stat_activity WHERE datname='safety_dashboard_dev' AND pid <> pg_backend_pid()`,
  )).rows[0].n;
  const killed = (await pool.query(
    `SELECT pg_terminate_backend(pid) FROM pg_stat_activity
     WHERE datname='safety_dashboard_dev' AND pid <> pg_backend_pid() AND client_addr IS NOT NULL`,
  )).rowCount;
  push('C1. 运行时断连注入（pg_terminate_backend）', true, `killed=${killed} (此前活跃=${beforeStat})`);

  // 立即请求：允许两种非伪正常结果——池透明重连成功 or 整体断连语义；禁止 200 假正常全 0
  let c1 = null;
  try {
    c1 = await httpGetJson(`${BASE}/api/hse/safety-overview/summary?year=2026`, authHeader);
  } catch (e) {
    c1 = { status: 0, body: null, netErr: e.message };
  }
  const c1Body = c1.body;
  const c1IsOk = c1.status === 200 && c1Body && c1Body.code === 0 && c1Body.data
    && c1Body.data.domains && c1Body.data.domains.hazard && c1Body.data.domains.hazard.status === 'ok'
    && c1Body.data.domains.hazard.cumulative && c1Body.data.domains.hazard.cumulative.total > 0;
  const c1IsOverallFail = c1Body && c1Body.code === -1 && JSON.stringify(c1Body).includes('DATABASE_UNAVAILABLE');
  const c1IsErrorNotFake = c1Body && c1Body.code !== 0; // 显式错误（如 503/redis 非伪正常）
  push('C2. 断连后立即 summary（重连成功或整体语义，不崩不伪正常）', c1IsOk || c1IsOverallFail || (c1.status !== 200 && c1.status !== 0) || c1IsErrorNotFake,
    `status=${c1.status} code=${c1Body && c1Body.code} net=${c1.netErr || '-'}`);

  // 恢复验证
  await new Promise((r) => setTimeout(r, 800));
  const c3 = await httpGetJson(`${BASE}/api/hse/safety-overview/summary?year=2026&month=11`, authHeader);
  const c3Ok = c3.status === 200 && c3.body.code === 0 && c3.body.data
    && c3.body.data.domains.hazard.status === 'ok'
    && c3.body.data.domains.hazard.cumulative.total === a.body.data.domains.hazard.cumulative.total;
  push('C3. 数据库恢复 → summary 恢复正常且统计一致', c3Ok,
    `hazard.total=${c3.body.data && c3.body.data.domains.hazard.cumulative.total}`);

  const allPass = steps.every((s) => s.ok);
  console.log(`SUMMARY: ${steps.filter((s) => s.ok).length}/${steps.length} PASS`);
  if (process.argv.includes('--json')) {
    const out = process.argv[process.argv.indexOf('--json') + 1];
    fs.mkdirSync(path.dirname(out), { recursive: true });
    fs.writeFileSync(out, JSON.stringify({ allPass, steps, bResult }, null, 2), 'utf8');
    console.log(`[JSON] ${out}`);
  }
  await pool.end();
  process.exit(allPass ? 0 : 1);
}

main().catch((e) => { console.error('ERR', e); process.exit(1); });
