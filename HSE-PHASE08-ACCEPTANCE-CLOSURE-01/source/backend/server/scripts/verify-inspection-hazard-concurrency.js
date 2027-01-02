'use strict';

/**
 * HSE-CORE-FIVE-ACCEPTANCE-FINAL-FIX-01 / B 线
 * 检查隐患桥接 · PostgreSQL advisory lock 并发幂等验证（真实专用测试库）
 *
 * 用法：
 *   $env:DB_NAME='test_hse_ru01_e'; node server/scripts/verify-inspection-hazard-concurrency.js
 *
 * 验证：
 *   1. 同一检查隐患 10 个并发同步请求，全部成功且返回同一正式隐患 ID；
 *   2. 数据库仅 1 条正式隐患（marker 唯一）；
 *   3. 不使用进程内锁（锁在数据库集群，跨连接/跨进程生效）；
 *   4. 新连接、清空 schema 缓存（模拟重启）后关联仍存在；
 *   5. 跨组织 / 无组织归属请求被拒绝，且不产生无归属正式隐患；
 *   6. 正式隐患整改 → 提交复核 → 复查 → 关闭仍走原状态机。
 */

const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '..', '.env') });
const { resolveTestPort } = require('./integration-gate');
const TEST_DB_PORT = resolveTestPort(process.env);
process.env.DB_PORT = String(TEST_DB_PORT);

const { Pool } = require('pg');
const { pool, testConnection, isConnected } = require('../config/db');
const bridge = require('../services/inspectionHazardBridgeService');
const hazardService = require('../services/hazardService');

const DB_NAME = process.env.DB_NAME || 'safety_dashboard';
if (!/^test_/i.test(DB_NAME) && !/^safety_dashboard_closure_/i.test(DB_NAME)) {
  console.error(JSON.stringify({ ok: false, reason: `拒绝在非专用测试库执行：${DB_NAME}` }));
  process.exit(2);
}

const results = [];
function check(name, pass, detail) {
  results.push({ name, pass: Boolean(pass), detail });
  console.log(`${pass ? 'PASS' : 'FAIL'} :: ${name}${detail !== undefined ? ' :: ' + JSON.stringify(detail) : ''}`);
}

const reqAdmin = { user: { id: 1, username: 'ff_admin', role: 'admin' }, ip: '127.0.0.1' };
const reqManager = { user: { id: 901, username: 'ff_manager', role: 'hse_manager' }, ip: '127.0.0.1' };
const reqOutOrg = { user: { id: 951, username: 'ff_prod', role: 'production' }, ip: '127.0.0.1' };

(async () => {
  await testConnection();
  if (!isConnected()) throw new Error('数据库连接失败');

  const taskRow = await pool.query('SELECT id FROM inspection_task ORDER BY id DESC LIMIT 1');
  const empRow = await pool.query('SELECT id FROM employee ORDER BY id ASC LIMIT 1');
  if (taskRow.rows.length === 0 || empRow.rows.length === 0) {
    throw new Error('测试库缺少 inspection_task 或 employee 基础数据');
  }
  const taskId = taskRow.rows[0].id;
  const employeeId = empRow.rows[0].id;
  const deptId = 1;
  const stamp = Date.now();

  let recordId = null;
  let hazardRecordId = null;
  let hazardId = null;

  try {
    const ir = await pool.query(
      `INSERT INTO inspection_record
         (task_id, employee_id, inspection_time, inspection_location, item_name, result, is_hazard_detected)
       VALUES ($1,$2,NOW(),$3,$4,'fail',TRUE) RETURNING id`,
      [taskId, employeeId, 'FF并发验证现场', `FF并发检查项-${stamp}`]
    );
    recordId = ir.rows[0].id;

    const hr = await pool.query(
      `INSERT INTO hazard_record
         (hazard_code, task_id, record_id, employee_id, department_id,
          hazard_level, hazard_category, description, location,
          responsible_id, deadline_date, status, is_closed, is_deleted,
          hazard_title, hazard_description, created_at, updated_at, version)
       VALUES ($1,$2,$3,$4,$5,'一般','现场管理',$6,$7,$4,CURRENT_DATE + 3,'pending',FALSE,FALSE,$8,$9,NOW(),NOW(),1)
       RETURNING id`,
      [
        `FFCONC-${stamp}`, taskId, recordId, employeeId, deptId,
        `FF并发隐患-${stamp}`, 'FF并发验证现场',
        `FF并发隐患标题-${stamp}`, `FF并发隐患描述-${stamp}`,
      ]
    );
    hazardRecordId = hr.rows[0].id;

    // 10 个并发同步（同一检查隐患）
    const N = 10;
    const responses = await Promise.all(
      Array.from({ length: N }, () => bridge.linkFormalHazard(hazardRecordId, reqAdmin))
    );

    const okCount = responses.filter((r) => r && r.ok === true).length;
    const ids = [...new Set(responses.map((r) => r?.data?.formalHazard?.id).filter(Boolean))];
    const createdCount = responses.filter((r) => r && r.ok === true && r.alreadyLinked === false).length;

    check('10 个并发请求全部成功', okCount === N, { okCount, total: N });
    check('全部返回同一个正式隐患 ID', ids.length === 1, { ids });
    check('仅 1 个请求实际创建，其余 alreadyLinked', createdCount === 1,
      { createdCount, alreadyLinked: N - createdCount });
    hazardId = ids[0];

    const cnt = await pool.query(
      'SELECT COUNT(*)::int AS n FROM hazards WHERE hazard_source = $1 AND is_deleted = false',
      [bridge.sourceMarker(recordId)]
    );
    check('数据库正式隐患仅 1 条', cnt.rows[0].n === 1, cnt.rows[0]);

    const noOrg = await pool.query(
      `SELECT COUNT(*)::int AS n FROM hazards
        WHERE hazard_source = $1 AND (responsible_dept_id IS NULL OR responsible_dept_id = 0)`,
      [bridge.sourceMarker(recordId)]
    );
    check('未产生无组织归属正式隐患', noOrg.rows[0].n === 0, noOrg.rows[0]);

    // 新连接验证（跨连接仍可见）
    const freshPool = new Pool({
      host: process.env.DB_HOST || '127.0.0.1',
      port: TEST_DB_PORT,
      user: process.env.DB_USER || 'postgres',
      database: DB_NAME,
      ...(process.env.DB_PASSWORD ? { password: process.env.DB_PASSWORD } : {}),
    });
    const fresh = await freshPool.query(
      'SELECT id, status, hazard_source, responsible_dept_id FROM hazards WHERE id = $1 AND is_deleted = false',
      [hazardId]
    );
    check('新连接可读取关联记录', fresh.rows.length === 1 && fresh.rows[0].hazard_source === bridge.sourceMarker(recordId), fresh.rows[0]);
    await freshPool.end();

    // 模拟重启：清空进程内 schema 缓存后重新读取
    bridge.__resetSchemaCache();
    const afterRestart = await bridge.getFormalHazard(hazardRecordId, reqAdmin);
    check('模拟重启后关联仍存在', afterRestart.ok === true && afterRestart.data.linked === true && Number(afterRestart.data.formalHazard.id) === Number(hazardId), afterRestart.data);

    // 跨组织拒绝
    const denied = await bridge.linkFormalHazard(hazardRecordId, reqOutOrg);
    check('跨组织/无归属请求被拒绝', denied.ok === false && denied.httpStatus === 403, denied);

    // 原状态机仍可用
    const r1 = await hazardService.rectify({ id: hazardId }, { rectification: 'FF并发后整改', correctorId: employeeId }, reqManager);
    check('整改 → processing', r1?.__t === 'json' && !r1.error && r1.payload?.status === 'processing', r1?.payload?.status);
    const r2 = await hazardService.submitReview({ id: hazardId }, reqManager);
    check('提交复核 → pending_review', r2?.__t === 'json' && !r2.error && r2.payload?.status === 'pending_review', r2?.payload?.status);
    const r3 = await hazardService.review({ id: hazardId }, { reviewResult: 'pass', reviewNote: 'FF复查合格' }, reqManager);
    check('复查(pass) 成功', r3?.__t === 'json' && !r3.error, r3?.error || 'ok');
    const r4 = await hazardService.close({ id: hazardId }, { closeNote: 'FF关闭' }, reqManager);
    check('关闭 → closed', r4?.__t === 'json' && !r4.error && r4.payload?.status === 'closed', r4?.payload?.status);
    const g = await bridge.getFormalHazard(hazardRecordId, reqAdmin);
    check('关闭后检查侧仍可追溯且状态一致', g?.data?.formalHazard?.status === 'closed', g?.data?.formalHazard?.status);

    // FINAL-FIX-02：连接异常销毁后，会话级 advisory lock 由 PostgreSQL 自动释放
    const disconnectKey = `inspection_hazard_bridge:disconnect-check:${stamp}`;
    const holder = await pool.connect();
    let acquiredBeforeDisconnect = false;
    try {
      const a = await holder.query(
        'SELECT pg_try_advisory_lock(hashtextextended($1, 0)) AS locked',
        [disconnectKey]
      );
      acquiredBeforeDisconnect = a.rows[0] && a.rows[0].locked === true;
    } finally {
      // 等价于 pg-pool 的 release(err)：移除并关闭连接，而不是回池
      holder.release(new Error('FF模拟连接异常销毁'));
    }
    check('模拟断连前成功持有 advisory lock', acquiredBeforeDisconnect === true, { acquiredBeforeDisconnect });

    const probe = await pool.connect();
    let reAcquired = false;
    try {
      for (let i = 0; i < 50; i++) {
        const r = await probe.query(
          'SELECT pg_try_advisory_lock(hashtextextended($1, 0)) AS locked',
          [disconnectKey]
        );
        if (r.rows[0] && r.rows[0].locked === true) {
          reAcquired = true;
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, 40));
      }
      if (reAcquired) {
        await probe.query('SELECT pg_advisory_unlock(hashtextextended($1, 0))', [disconnectKey]);
      }
    } finally {
      probe.release();
    }
    check('连接销毁后 advisory lock 自动释放（新连接可立即获取）', reAcquired === true, { reAcquired });
  } finally {
    try {
      if (hazardId) {
        await pool.query('DELETE FROM hazard_versions WHERE hazard_id = $1', [hazardId]);
        await pool.query('DELETE FROM hazards WHERE id = $1', [hazardId]);
      }
      if (hazardRecordId) await pool.query('DELETE FROM hazard_record WHERE id = $1', [hazardRecordId]);
      if (recordId) await pool.query('DELETE FROM inspection_record WHERE id = $1', [recordId]);
    } catch (e) {
      console.error('cleanup warning:', e.message);
    }
    await pool.end().catch(() => {});
  }

  const failed = results.filter((r) => !r.pass);
  console.log(JSON.stringify({
    database: DB_NAME,
    total: results.length,
    passed: results.length - failed.length,
    failed: failed.length,
    failedNames: failed.map((x) => x.name),
  }));
  process.exit(failed.length === 0 ? 0 : 1);
})().catch(async (err) => {
  console.error('FATAL', err);
  try { await pool.end(); } catch (_) {}
  process.exit(1);
});
