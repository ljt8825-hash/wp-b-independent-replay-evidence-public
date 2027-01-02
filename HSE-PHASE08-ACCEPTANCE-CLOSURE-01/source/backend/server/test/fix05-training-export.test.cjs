/**
 * FIX-05 培训导出 API 测试（真实 dev 库 safety_dashboard_dev，隔离后端 127.0.0.1:5895）
 *
 * 覆盖：
 *  - 导出成功：admin / hse_manager 拿到 200 + text/csv + Content-Disposition
 *  - 导出失败/鉴权：未带 token 401、伪造 token 401、非授权角色 403
 *  - 数据一致性：CSV 行数 == training_records 未软删行数（不改统计口径）
 *  - 前端静态契约：导出按钮不再 hidden、@export 绑定、API 调用 requestClient.download
 *
 * 用法（后端须先以 dev 库隔离端口启动）：
 *   node server/test/fix05-training-export.test.cjs
 */
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const bcrypt = require('bcryptjs');
const { pool } = require('../config/db');

const BASE = 'http://127.0.0.1:5895';
const EVIDENCE_DIR = path.resolve(
  __dirname,
  '../../docs/AI智能分析/HSE-TRAINING-EXPORT-ATTACHMENT-FIX-05/evidence',
);
const WORKTREE = path.resolve(__dirname, '..', '..');
const API_FILE = path.join(
  WORKTREE,
  '安全看板vben/apps/web-naive/src/api/hse/training.ts',
);
const VIEW_FILE = path.join(
  WORKTREE,
  '安全看板vben/apps/web-naive/src/views/training/records-manage/index.vue',
);
const RC_FILE = path.join(
  WORKTREE,
  '安全看板vben/packages/effects/request/src/request-client/request-client.ts',
);

const results = [];
const details = {};
function check(name, cond, detail = '') {
  if (cond) {
    results.push(`PASS  ${name}`);
  } else {
    results.push(`FAIL  ${name}${detail ? ` :: ${detail}` : ''}`);
    throw new Error(`断言失败：${name} ${detail}`);
  }
}

async function login(username, password) {
  const res = await fetch(`${BASE}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username, password }),
  });
  const json = await res.json();
  const token = json?.data?.token || json?.data?.accessToken;
  return { status: res.status, token, json };
}

async function exportGet(token, endpoint) {
  const headers = token ? { Authorization: `Bearer ${token}` } : {};
  const res = await fetch(`${BASE}${endpoint}`, { method: 'GET', headers });
  const bytes = Buffer.from(await res.arrayBuffer());
  return {
    status: res.status,
    contentType: res.headers.get('content-type') || '',
    disposition: res.headers.get('content-disposition') || '',
    // TextDecoder 默认剥离 BOM，故单独保留原始字节用于 BOM 断言
    hasBom: bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf,
    bytes,
    text: bytes.toString('utf8').replace(/^\uFEFF/, ''),
  };
}

async function createTempUser(username, role) {
  const hash = await bcrypt.hash('Fix05@Test123', 10);
  const r = await pool.query(
    `INSERT INTO users (username, password_hash, real_name, role, is_active)
     VALUES ($1, $2, $3, $4, true) RETURNING id`,
    [username, hash, `FIX05-E2E-${role}`, role],
  );
  return r.rows[0].id;
}

function csvRowCount(text) {
  const body = text.startsWith('\uFEFF') ? text.slice(1) : text;
  const lines = body.split('\n').filter((l) => l.trim().length > 0);
  return Math.max(0, lines.length - 1);
}

async function run() {
  // 首条 SQL 断言（与任务书要求一致）
  const dbRow = await pool.query('SELECT current_database() AS db');
  check(
    '首条 SQL 断言 current_database()=safety_dashboard_dev',
    dbRow.rows[0].db === 'safety_dashboard_dev',
    dbRow.rows[0].db,
  );

  const uid = String(Date.now());
  const smUser = `FIX05-E2E-smgr-${uid}`;
  const inspectorUser = `FIX05-E2E-insp-${uid}`;
  const createdUserIds = [];

  try {
    // ---- A. 鉴权 / 权限 ----
    const anon = await exportGet(null, '/api/training/records/export');
    check('未授权访问导出端点返回 401', anon.status === 401, `status=${anon.status}`);
    details.anonymous = { status: anon.status, contentType: anon.contentType, body: anon.text.slice(0, 120) };

    const forged = await exportGet('forged.token.value', '/api/training/records/export');
    check('伪造 token 访问导出端点返回 401', forged.status === 401, `status=${forged.status}`);
    details.forgedToken = { status: forged.status };

    const adminLogin = await login('admin', 'admin123');
    check('admin 登录成功', !!adminLogin.token, JSON.stringify(adminLogin.json)?.slice(0, 200));

    const smId = await createTempUser(smUser, 'hse_manager');
    createdUserIds.push(smId);
    const smLogin = await login(smUser, 'Fix05@Test123');
    check('hse_manager 登录成功（临时测试用户）', !!smLogin.token);

    const inspId = await createTempUser(inspectorUser, 'grid_inspector');
    createdUserIds.push(inspId);
    const inspLogin = await login(inspectorUser, 'Fix05@Test123');
    check('grid_inspector 登录成功（临时测试用户）', !!inspLogin.token);

    const inspExport = await exportGet(inspLogin.token, '/api/training/records/export');
    check('非授权角色 grid_inspector 导出返回 403', inspExport.status === 403, `status=${inspExport.status}`);
    details.unauthorizedRole = { status: inspExport.status, body: inspExport.text.slice(0, 120) };

    // ---- B. 成功导出 ----
    const adminExport = await exportGet(adminLogin.token, '/api/training/records/export');
    check('admin 导出 records 返回 200', adminExport.status === 200, `status=${adminExport.status}`);
    check('导出 Content-Type 为 text/csv', adminExport.contentType.includes('text/csv'), adminExport.contentType);
    check(
      '导出 Content-Disposition 为 attachment',
      adminExport.disposition.includes('attachment'),
      adminExport.disposition,
    );
    check('导出 CSV 含 BOM（Excel 中文兼容，原始字节 EF BB BF）', adminExport.hasBom);
    check('导出 CSV 含中文表头「姓名」', adminExport.text.includes('姓名'));
    details.adminExport = {
      status: adminExport.status,
      contentType: adminExport.contentType,
      disposition: adminExport.disposition,
      bytes: Buffer.byteLength(adminExport.text, 'utf8'),
      csvRowCount: csvRowCount(adminExport.text),
      head: adminExport.text.slice(0, 160),
    };

    const smExport = await exportGet(smLogin.token, '/api/training/records/export');
    check('hse_manager 导出 records 返回 200', smExport.status === 200, `status=${smExport.status}`);
    check('hse_manager 导出同为 CSV', smExport.contentType.includes('text/csv'));
    details.safetyManagerExport = { status: smExport.status, csvRowCount: csvRowCount(smExport.text) };

    const ledgerExport = await exportGet(adminLogin.token, '/api/training/ledger/export');
    check('admin 导出 ledger 返回 200', ledgerExport.status === 200, `status=${ledgerExport.status}`);
    check('ledger 导出同为 CSV', ledgerExport.contentType.includes('text/csv'));
    details.ledgerExport = { status: ledgerExport.status, csvRowCount: csvRowCount(ledgerExport.text) };

    // ---- C. 数据一致性（不改统计口径）----
    const dbCount = await pool.query(
      'SELECT COUNT(*)::int AS n FROM training_records WHERE is_deleted = FALSE',
    );
    check(
      `CSV 行数与 DB 未软删记录数一致 (${csvRowCount(adminExport.text)})`,
      csvRowCount(adminExport.text) === dbCount.rows[0].n,
      `csv=${csvRowCount(adminExport.text)} db=${dbCount.rows[0].n}`,
    );
    details.dbNonDeletedRecords = dbCount.rows[0].n;

    // ---- D. 静态契约核实（事实纠正）----
    const rc = fs.readFileSync(RC_FILE, 'utf8');
    check('requestClient 声明 download 方法（L43 事实）', /public\s+download:\s*FileDownloader\['download'\]/.test(rc));
    check('requestClient 绑定 download 方法（L89 事实）', /this\.download\s*=\s*fileDownloader\.download\.bind\(fileDownloader\)/.test(rc));

    const api = fs.readFileSync(API_FILE, 'utf8');
    check('training.ts exportTrainingRecords 调用 download', /export async function exportTrainingRecords\(\)\s*\{\s*return requestClient\.download\('\/training\/records\/export'\)/.test(api));
    check('training.ts exportTrainingLedger 调用 download', /export async function exportTrainingLedger\(\)\s*\{\s*return requestClient\.download\('\/training\/ledger\/export'\)/.test(api));

    const view = fs.readFileSync(VIEW_FILE, 'utf8');
    check('导出按钮不再 hidden', !/export:\s*\{\s*hidden:\s*true\s*\}/.test(view));
    check('视图绑定 @export="onExport"', /@export="onExport"/.test(view));
    check('视图实现 onExport 调用 exportTrainingRecords', /async function onExport\(\)[\s\S]{0,300}exportTrainingRecords\(\)/.test(view));

    // ---- E. 证据落盘 ----
    fs.mkdirSync(EVIDENCE_DIR, { recursive: true });
    const resultPath = path.join(EVIDENCE_DIR, 'training-export-test-result.txt');
    fs.writeFileSync(
      resultPath,
      [
        `FIX-05 training export API test @ ${new Date().toISOString()}`,
        `BASE=${BASE}`,
        `DB=${dbRow.rows[0].db}`,
        `total=${results.length} pass=${results.filter((r) => r.startsWith('PASS')).length} fail=${results.filter((r) => r.startsWith('FAIL')).length}`,
        ...results,
        '--- details ---',
        JSON.stringify(details, null, 2),
        '',
      ].join('\n'),
      'utf8',
    );
    console.log(`training export: ${results.length}/${results.length} PASS -> ${resultPath}`);
  } finally {
    // 仅清理本测试自建的临时用户
    if (createdUserIds.length > 0) {
      await pool.query('DELETE FROM users WHERE id = ANY($1::bigint[])', [createdUserIds]);
    }
  }
}

run()
  .catch((e) => {
    results.push(`FAIL  测试异常 :: ${e.message}`);
    console.error(e);
    process.exitCode = 1;
  })
  .finally(async () => {
    await pool.end();
  });
