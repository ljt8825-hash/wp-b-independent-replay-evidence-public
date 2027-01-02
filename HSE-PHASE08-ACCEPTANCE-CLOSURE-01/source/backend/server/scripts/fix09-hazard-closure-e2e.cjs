/**
 * HSE-LEGACY-HAZARD-SAFE-CLOSURE-FIX-09 真实 DB E2E（仅 safety_dashboard_dev）
 *
 * 运行前置（强制）：
 *   DB_NAME=safety_dashboard_dev SCHEDULER=false WPS=false
 *   FIX09_ENV_FILE=<可选 .env 路径，仅用于补充 DB 凭据，不打印>
 * 首条 SQL 必须是 SELECT current_database() 并断言等于 safety_dashboard_dev；
 * 测试数据统一标记 FIX09-E2E-；结束前零残留断言；证据 JSON/TXT 落盘，不以 stdout 冒充。
 */
const fs = require('fs');
const path = require('path');
const assert = require('assert');

// ---- 环境门禁：只有 dev 库可执行，绝不连生产 ----
if (process.env.FIX09_ENV_FILE && fs.existsSync(process.env.FIX09_ENV_FILE)) {
  const dotenv = require('dotenv');
  const parsed = dotenv.parse(fs.readFileSync(process.env.FIX09_ENV_FILE));
  for (const [k, v] of Object.entries(parsed)) {
    if (process.env[k] === undefined) process.env[k] = v;
  }
}
assert.strictEqual(
  process.env.DB_NAME,
  'safety_dashboard_dev',
  'FIX-09 E2E 前置校验失败：DB_NAME 必须为 safety_dashboard_dev',
);
process.env.SCHEDULER = 'false';
process.env.WPS = 'false';

// mock 事件同步与通知，避免 E2E 产生 hse_events / notifications 副作用残留。
for (const [rel, exports] of [
  ['../services/hseEventSyncService', { syncHazard: async () => {} }],
  ['../services/notificationService', { createNotification: async () => {} }],
]) {
  const p = require.resolve(rel);
  require.cache[p] = { id: p, filename: p, loaded: true, exports };
}

const { pool, isConnected, testConnection } = require('../config/db');
const service = require('../services/hazardService');

const MARK = 'FIX09-E2E-';
const REQ = { user: { id: 9001, username: 'fix09-e2e-reviewer' }, ip: '127.0.0.1' };
const REQ_CLOSE = { user: { id: 9002, username: 'fix09-e2e-closer' }, ip: '127.0.0.1' };
const EVIDENCE = [];
const insertedIds = [];

function log(step, input, output) {
  EVIDENCE.push({ step, at: new Date().toISOString(), input, output });
  console.log(`[FIX09-E2E] ${step}: ${JSON.stringify(output)}`);
}

async function createHazard(label) {
  const r = await service.create(
    { description: `${MARK}${label}`, measure: 'E2E 措施', hazardType: '其他', riskLevel: '三级', deadlineDays: 30 },
    REQ,
  );
  assert.ok(r.payload && r.payload.id, '创建失败');
  insertedIds.push(r.payload.id);
  return r.payload.id;
}

async function advanceToPass(id) {
  const rect = await service.rectify({ id }, { rectification: `${MARK}已整改` }, REQ);
  assert.strictEqual(rect.payload.status, 'processing', '整改状态不符');
  const sub = await service.submitReview({ id }, REQ);
  assert.strictEqual(sub.payload.status, 'pending_review', '提交复查状态不符');
  const rev = await service.review({ id }, { reviewResult: 'pass', reviewNote: `${MARK}复查通过` }, REQ);
  assert.strictEqual(rev.payload.reviewResult, 'pass', '复查结果不符');
}

async function main() {
  // 1) 首条 SQL：current_database() 断言
  const boot = await pool.query('SELECT current_database() AS db');
  const dbName = boot.rows[0].db;
  assert.strictEqual(dbName, 'safety_dashboard_dev', `首条 SQL 断言失败：current_database()=${dbName}`);
  log('00-db-guard-first-sql', {}, { currentDatabase: dbName, scheduler: process.env.SCHEDULER, wps: process.env.WPS });

  await testConnection();
  assert.strictEqual(isConnected(), true, 'dev 库未连接');
  log('01-connection', {}, { isConnected: true });

  // 2) 全链路：create → rectify → submit-review → review(pass) → close
  const id = await createHazard('复查关闭全链路');
  log('02-create', { id }, { status: 'discovered' });

  const rectified = await service.rectify({ id }, { rectification: `${MARK}已整改` }, REQ);
  assert.strictEqual(rectified.payload.status, 'processing');
  log('03-rectify', { id }, { status: rectified.payload.status });

  const submitted = await service.submitReview({ id }, REQ);
  assert.strictEqual(submitted.payload.status, 'pending_review');
  log('04-submit-review', { id }, { status: submitted.payload.status });

  const badClose = await service.close({ id }, {}, REQ_CLOSE);
  assert.strictEqual(badClose.error.code, -3, '无复查记录时必须拒绝关闭');
  log('05-close-without-review', { id }, badClose.error);

  const reviewed = await service.review({ id }, { reviewResult: 'pass', reviewNote: `${MARK}复查通过` }, REQ);
  assert.strictEqual(reviewed.payload.status, 'pending_review');
  assert.strictEqual(reviewed.payload.reviewResult, 'pass');
  log('06-review-pass', { id }, { status: reviewed.payload.status, reviewResult: reviewed.payload.reviewResult });

  const dupReview = await service.review({ id }, { reviewResult: 'fail' }, REQ);
  assert.strictEqual(dupReview.error.code, -3, '已通过待关闭不得重复复查');
  log('07-duplicate-review', { id }, dupReview.error);

  const closed = await service.close({ id }, { closeNote: `${MARK}正式关闭` }, REQ_CLOSE);
  assert.strictEqual(closed.payload.status, 'closed');
  log('08-close-legal', { id }, { status: closed.payload.status });

  const dupClose = await service.close({ id }, {}, REQ_CLOSE);
  assert.strictEqual(dupClose.error.code, -3, '已关闭不得重复关闭');
  log('09-duplicate-close', { id }, dupClose.error);

  const editClosed = await service.update({ id }, { description: '改后描述' }, REQ);
  assert.strictEqual(editClosed.error.code, -3, 'closed 不得被普通编辑修改');
  log('10-ordinary-edit-closed', { id }, editClosed.error);

  // 3) 复查 fail 回退 processing（失败后业务处理）
  const idFail = await createHazard('复查不合格回退');
  await service.rectify({ id: idFail }, { rectification: `${MARK}整改` }, REQ);
  await service.submitReview({ id: idFail }, REQ);
  const failReview = await service.review({ id: idFail }, { reviewResult: 'fail', reviewNote: `${MARK}返工` }, REQ);
  assert.strictEqual(failReview.payload.status, 'processing');
  log('11-review-fail-rollback', { id: idFail }, { status: failReview.payload.status });

  // 4) 真并发独立 client：同一已 pass 记录两个 close，仅一个成功
  const idConcurrent = await createHazard('并发关闭');
  await advanceToPass(idConcurrent);
  const [c1, c2] = await Promise.all([
    service.close({ id: idConcurrent }, {}, REQ_CLOSE),
    service.close({ id: idConcurrent }, {}, REQ_CLOSE),
  ]);
  const okCount = [c1, c2].filter((r) => !r.error).length;
  const rejectCount = [c1, c2].filter((r) => r.error && r.error.code === -3).length;
  assert.strictEqual(okCount, 1, '并发关闭应仅一个成功');
  assert.strictEqual(rejectCount, 1, '并发关闭另一个应被拒绝');
  log('12-concurrent-close', { id: idConcurrent, clients: 2 }, { okCount, rejectCount });

  // 5) 审计 / 履历断言
  const versions = await pool.query(
    `SELECT change_type, change_summary FROM hazard_versions WHERE hazard_id = $1 ORDER BY id`,
    [id],
  );
  const changeTypes = versions.rows.map((r) => r.change_type);
  for (const t of ['review', 'status_change', 'close']) {
    assert.ok(changeTypes.includes(t), `缺少履历记录：${t}`);
  }
  log('13-version-records', { id }, { changeTypes });

  const audits = await pool.query(
    `SELECT action FROM sys_operation_log WHERE user_id IN (9001, 9002) ORDER BY id`,
  );
  const actions = audits.rows.map((r) => r.action);
  for (const a of ['review', 'close']) {
    assert.ok(actions.includes(a), `缺少审计记录：${a}`);
  }
  log('14-audit-records', { userIds: [9001, 9002] }, { actions });

  // 6) 零残留清理（测试专用 ID / 标记）
  const ids = insertedIds;
  await pool.query(`DELETE FROM hazard_versions WHERE hazard_id = ANY($1::bigint[])`, [ids]);
  await pool.query(`DELETE FROM sys_operation_log WHERE user_id IN (9001, 9002)`);
  await pool.query(`DELETE FROM hazards WHERE id = ANY($1::bigint[])`, [ids]);

  const residueHazard = await pool.query(`SELECT COUNT(*)::int AS n FROM hazards WHERE description LIKE $1`, [`%${MARK}%`]);
  const residueVersion = await pool.query(`SELECT COUNT(*)::int AS n FROM hazard_versions WHERE change_summary LIKE $1`, [`%${MARK}%`]);
  const residueAudit = await pool.query(`SELECT COUNT(*)::int AS n FROM sys_operation_log WHERE user_id IN (9001, 9002)`);
  const residue = {
    hazards: residueHazard.rows[0].n,
    versions: residueVersion.rows[0].n,
    audits: residueAudit.rows[0].n,
  };
  assert.deepStrictEqual(residue, { hazards: 0, versions: 0, audits: 0 }, `零残留断言失败：${JSON.stringify(residue)}`);
  log('15-zero-residue', { marker: MARK }, residue);

  return { passed: true, residue, caseCount: EVIDENCE.length };
}

async function writeEvidence(result) {
  const dir = path.resolve(__dirname, '../../docs/AI智能分析/HSE-LEGACY-HAZARD-SAFE-CLOSURE-FIX-09/evidence');
  fs.mkdirSync(dir, { recursive: true });
  const json = {
    suite: 'HSE-LEGACY-HAZARD-SAFE-CLOSURE-FIX-09',
    mode: 'REAL_DB_E2E',
    generatedAt: new Date().toISOString(),
    database: 'safety_dashboard_dev',
    firstSqlAssertion: 'SELECT current_database() = safety_dashboard_dev',
    scheduler: process.env.SCHEDULER,
    wps: process.env.WPS,
    marker: MARK,
    result,
    steps: EVIDENCE,
  };
  fs.writeFileSync(path.join(dir, 'fix09-e2e-evidence.json'), JSON.stringify(json, null, 2), 'utf8');
  const txt = [
    'FIX-09 REAL DB E2E EVIDENCE',
    `generatedAt=${json.generatedAt}`,
    `database=${json.database}`,
    `firstSqlAssertion=${json.firstSqlAssertion}`,
    `scheduler=${json.scheduler} wps=${json.wps}`,
    `marker=${json.marker}`,
    `result=${JSON.stringify(result)}`,
    '',
    ...EVIDENCE.map((e) => `[${e.step}] ${JSON.stringify(e.output)}`),
  ].join('\n');
  fs.writeFileSync(path.join(dir, 'fix09-e2e-evidence.txt'), txt, 'utf8');
}

main()
  .then(async (result) => {
    await writeEvidence(result);
    console.log('[FIX09-E2E] RESULT=' + JSON.stringify(result));
  })
  .catch(async (err) => {
    EVIDENCE.push({ step: 'FATAL', at: new Date().toISOString(), input: {}, output: { message: err.message, stack: err.stack } });
    try {
      // 异常路径也尽力清理，避免 dev 库残留
      await pool.query(`DELETE FROM hazard_versions WHERE hazard_id = ANY($1::bigint[])`, [insertedIds]);
      await pool.query(`DELETE FROM sys_operation_log WHERE user_id IN (9001, 9002)`);
      await pool.query(`DELETE FROM hazards WHERE id = ANY($1::bigint[])`, [insertedIds]);
    } catch (_e) { /* 忽略清理异常，原始错误优先 */ }
    await writeEvidence({ passed: false, error: err.message });
    console.error('[FIX09-E2E] FATAL=' + err.message);
    process.exitCode = 1;
  })
  .finally(async () => {
    await pool.end();
  });
