#!/usr/bin/env node
/**
 * OBJECTIVES-TARGET-DATA-ENABLE-01-FIX-01 WP-02 — 真实并发 E2E（隔离 dev 数据库）
 *
 * 红线断言：current_database() 必须 = safety_dashboard_dev，不符立即退出（exit 2），
 * 绝不触碰生产数据库。DDL 守卫同样依赖 DB_NAME=safety_dashboard_dev（fail-closed）。
 *
 * 并发场景（service 层直驱，真实 PostgreSQL 事务/锁/咨询锁行为）：
 *   S1 同 scope 双 draft 版本并发 activate → 最终该 scope 恰好 1 份 signed + 1 份 archived
 *   S2 同一版本（同 id）并发 activate → 恰好 1 个成功、1 个被状态复检拒绝（-3）
 *   S3 不同 scope（公司级 + 部门级）并发 activate → 互不误归档，双双生效
 *
 * 专用标记数据：title 前缀 TVFIX01-，结束时硬删除清零（indicators + contracts）。
 * 输出：docs/AI智能分析/OBJECTIVES-TARGET-DATA-ENABLE-01-FIX-01/evidence/fix01_concurrency_e2e.json
 */
process.env.DB_NAME = 'safety_dashboard_dev'; // 必须在 require config/db 之前设置（DDL 守卫 + 库路由）

const fs = require('fs');
const path = require('path');
const db = require('../config/db');
const svc = require('../services/targetVersionService');

const YEAR = new Date().getFullYear();
const MARK = `TVFIX01-${Date.now()}`;
const USER = 9999;
const results = [];

function step(name, ok, detail) {
  results.push({ step: name, ok, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'} | ${name} | ${detail}`);
  return ok;
}

const confirmAll = () => svc.INDICATOR_CATALOG.map((c) => ({
  indicatorKey: c.key, targetValue: c.refValue, confirmStatus: 'confirmed',
}));

async function cleanup() {
  const ids = await db.pool.query(
    `SELECT id FROM hse_target_contracts WHERE title LIKE $1`, [`${MARK}%`],
  );
  const idList = ids.rows.map((r) => r.id);
  if (idList.length) {
    await db.pool.query(`DELETE FROM hse_target_contract_indicators WHERE contract_id = ANY($1::bigint[])`, [idList]);
    await db.pool.query(`DELETE FROM hse_target_contracts WHERE id = ANY($1::bigint[])`, [idList]);
  }
  return idList.length;
}

async function createConfirmedDraft(title, contractType, orgUnitId) {
  const body = { periodYear: YEAR, contractType, title };
  if (orgUnitId) body.orgUnitId = orgUnitId;
  const created = await svc.versionCreate(body, USER);
  if (created.error) throw new Error(`创建失败: ${JSON.stringify(created.error)}`);
  const saved = await svc.versionSaveIndicators(created.payload.id, { indicators: confirmAll() }, USER);
  if (saved.error) throw new Error(`指标确认失败: ${JSON.stringify(saved.error)}`);
  return created.payload.id;
}

async function main() {
  let failures = 0;
  try {
    // ===== 红线：隔离 dev 库断言 =====
    const dbR = await db.pool.query('SELECT current_database() AS db');
    if (!step('S0 current_database() 断言（隔离 dev 红线）', dbR.rows[0].db === 'safety_dashboard_dev', dbR.rows[0].db)) {
      console.error('非隔离 dev 库，终止（不执行任何写操作）');
      process.exit(2);
    }
    await db.testConnection();
    if (!step('S0 连接池 testConnection', db.isConnected() === true, `isConnected=${db.isConnected()}`)) failures++;

    // 前置清理（同名标记历史残留）
    const pre = await cleanup();
    step('S0 前置清理 TVFIX01 历史残留', true, `removed=${pre}`);

    // ===== S1 同 scope 双 draft 并发 activate =====
    const a1 = await createConfirmedDraft(`${MARK}-公司级-并发A`, 'company_level', null);
    const a2 = await createConfirmedDraft(`${MARK}-公司级-并发B`, 'company_level', null);
    const s1 = await Promise.allSettled([
      svc.versionActivate(a1, USER),
      svc.versionActivate(a2, USER),
    ]);
    const s1ok = s1.every((x) => x.status === 'fulfilled' && !x.value.error);
    step('S1 并发 activate 双双业务成功（串行化后各自生效）', s1ok,
      s1.map((x) => (x.status === 'fulfilled' ? (x.value.error ? `err${x.value.error.code}` : 'ok') : `rejected:${x.reason.message}`)).join(','));
    const st1 = await db.pool.query(
      `SELECT id, status FROM hse_target_contracts WHERE title LIKE $1 AND is_deleted=false ORDER BY id`,
      [`${MARK}-公司级-并发%`],
    );
    const signedCnt = st1.rows.filter((r) => r.status === 'signed').length;
    const archivedCnt = st1.rows.filter((r) => r.status === 'archived').length;
    step('S1 同 scope 最终状态 = 1 signed + 1 archived（无双 signed、无中间态）',
      signedCnt === 1 && archivedCnt === 1,
      st1.rows.map((r) => `${r.id}:${r.status}`).join(', '));

    // ===== S2 同一版本并发 activate（互斥复检） =====
    const b1 = await createConfirmedDraft(`${MARK}-公司级-同ID并发`, 'company_level', null);
    const s2 = await Promise.allSettled([
      svc.versionActivate(b1, USER),
      svc.versionActivate(b1, USER),
    ]);
    const s2ok = s2.filter((x) => x.status === 'fulfilled' && !x.value.error).length;
    const s2dup = s2.filter((x) => x.status === 'fulfilled' && x.value.error && x.value.error.code === -3).length;
    step('S2 同 id 并发 activate：恰 1 成功 + 1 被状态复检拒绝(-3)',
      s2ok === 1 && s2dup === 1,
      s2.map((x) => (x.status === 'fulfilled' ? (x.value.error ? `err${x.value.error.code}(${x.value.error.message.slice(0, 18)})` : 'ok') : `rejected:${x.reason.message.slice(0, 30)}`)).join(' | '));
    const st2 = await db.pool.query(`SELECT status FROM hse_target_contracts WHERE id=$1`, [b1]);
    step('S2 同 id 并发后终态 = signed（恰好生效一次）', st2.rows[0] && st2.rows[0].status === 'signed', st2.rows[0] && st2.rows[0].status);

    // ===== S3 不同 scope 并发（公司级 + 部门级，互不误归档） =====
    const orgR = await db.pool.query(
      `SELECT id, org_name FROM hse_org_unit WHERE org_type='department' AND is_deleted=false ORDER BY id LIMIT 1`,
    );
    if (!orgR.rows.length) throw new Error('dev 库无 department 组织，无法构造部门级场景');
    const deptId = orgR.rows[0].id;
    const c1 = await createConfirmedDraft(`${MARK}-部门级-并发`, 'department_level', deptId);
    const c2 = await createConfirmedDraft(`${MARK}-公司级-对照组`, 'company_level', null);
    const s3 = await Promise.allSettled([
      svc.versionActivate(c1, USER),
      svc.versionActivate(c2, USER),
    ]);
    const s3ok = s3.every((x) => x.status === 'fulfilled' && !x.value.error);
    step('S3 不同 scope 并发 activate 双双成功', s3ok,
      s3.map((x) => (x.status === 'fulfilled' ? (x.value.error ? `err${x.value.error.code}` : 'ok') : `rejected:${x.reason.message}`)).join(','));
    const st3 = await db.pool.query(
      `SELECT id, status, contract_type, org_unit_id FROM hse_target_contracts
       WHERE (id=$1 OR id=$2) AND is_deleted=false`, [c1, c2],
    );
    const deptSigned = st3.rows.some((r) => String(r.id) === String(c1) && r.status === 'signed');
    const compSigned = st3.rows.some((r) => String(r.id) === String(c2) && r.status === 'signed');
    step('S3 部门级与公司级均保持 signed（不同 scope 不被误归档）', deptSigned && compSigned,
      st3.rows.map((r) => `${r.contract_type}: ${r.status}`).join(', '));
    // 公司级旧 signed（S1 产生的赢家）应被 S3 公司级归档（同 scope 轮换），部门级不受影响 —— 顺带断言
    const allS3 = await db.pool.query(
      `SELECT status, contract_type, org_unit_id FROM hse_target_contracts WHERE title LIKE $1 AND is_deleted=false`,
      [`${MARK}%`],
    );
    const deptAllSignedCnt = allS3.rows.filter((r) => r.contract_type === 'department_level').filter((r) => r.status === 'signed').length;
    step('S3 部门级 scope 全程仅 1 份 signed（公司级轮换不影响部门级）', deptAllSignedCnt === 1, `dept signed=${deptAllSignedCnt}`);

    // ===== 清理（专用标记，硬删除零残留） =====
    const removed = await cleanup();
    const remain = await db.pool.query(`SELECT COUNT(*)::int AS c FROM hse_target_contracts WHERE title LIKE $1`, [`${MARK}%`]);
    step('清理专用测试数据（TVFIX01 前缀零残留）', removed > 0 && remain.rows[0].c === 0, `removed=${removed}, remaining=${remain.rows[0].c}`);

    // ===== 汇总 =====
    const passCnt = results.filter((r) => r.ok).length;
    const failCnt = results.filter((r) => !r.ok).length;
    console.log(`\n===== FIX-01 并发 E2E 汇总: ${passCnt} PASS / ${failCnt} FAIL =====`);
    const outDir = path.join(__dirname, '..', '..', 'docs', 'AI智能分析', 'OBJECTIVES-TARGET-DATA-ENABLE-01-FIX-01', 'evidence');
    fs.mkdirSync(outDir, { recursive: true });
    fs.writeFileSync(path.join(outDir, 'fix01_concurrency_e2e.json'), JSON.stringify({
      task: 'OBJECTIVES-TARGET-DATA-ENABLE-01-FIX-01 WP-02 并发 E2E',
      database: 'safety_dashboard_dev',
      year: YEAR, mark: MARK,
      results, summary: { pass: passCnt, fail: failCnt },
    }, null, 2));
    console.log(`证据 JSON 已写入 docs/AI智能分析/OBJECTIVES-TARGET-DATA-ENABLE-01-FIX-01/evidence/fix01_concurrency_e2e.json`);
    failures += failCnt;
  } catch (e) {
    console.error('E2E 执行异常（尝试清理标记数据）:', e);
    try { const removed = await cleanup(); console.log(`清理 removed=${removed}`); } catch (_) {}
    failures++;
  } finally {
    await db.pool.end().catch(() => {});
  }
  process.exit(failures ? 1 : 0);
}

main();
