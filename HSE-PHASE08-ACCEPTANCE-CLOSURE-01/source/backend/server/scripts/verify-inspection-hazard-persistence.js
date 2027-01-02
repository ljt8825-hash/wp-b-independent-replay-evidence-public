'use strict';

/**
 * HSE-CORE-FIVE-ACCEPTANCE-GAPS-CLOSURE-01 / C 线
 * 检查隐患桥接 · 真实数据库持久化验证脚本
 *
 * 用法（必须指向专用测试库，禁止生产库）：
 *   $env:DB_NAME='test_hse_ru01_e'; node server/scripts/verify-inspection-hazard-persistence.js
 *
 * 验证项：
 *   1. 一条真实检查问题 → hazardService.create 创建正式隐患，初始状态 discovered；
 *   2. hazards.hazard_source 落库标记 inspection_record:<id>，重启（新连接）后仍可查询；
 *   3. 重复提交不重复创建（幂等）；
 *   4. getFormalHazard / getInspectionSource 两端互相可追溯；
 *   5. 整改 → 提交复核 → 复查(pass) → 关闭 四阶段后，检查侧读取的正式隐患状态一致；
 *   6. 统计只计一次（marker 唯一）；
 *   7. 跨组织读取（受限用户不在该组织）由 hazardService 范围校验拒绝。
 *
 * 清理：脚本结束按本次插入的 id 精确删除测试数据（仅测试库）。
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
  console.log(`${pass ? 'PASS' : 'FAIL'} :: ${name}${detail ? ' :: ' + JSON.stringify(detail) : ''}`);
}

const reqAdmin = { user: { id: 1, username: 'c_admin', role: 'admin' }, ip: '127.0.0.1' };
const reqManager = { user: { id: 900, username: 'c_manager', role: 'hse_manager' }, ip: '127.0.0.1' };
const reqOutOrg = { user: { id: 950, username: 'c_prod_b', role: 'production' }, ip: '127.0.0.1' };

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
    // 1) 真实检查记录 + 检查隐患
    const ir = await pool.query(
      `INSERT INTO inspection_record
         (task_id, employee_id, inspection_time, inspection_location, item_name, result, is_hazard_detected)
       VALUES ($1,$2,NOW(),$3,$4,'fail',TRUE) RETURNING id`,
      [taskId, employeeId, 'C线-桥接验证现场', `C线检查项-${stamp}`]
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
        `CBRIDGE-${stamp}`, taskId, recordId, employeeId, deptId,
        `C线桥接验证隐患-${stamp}`, 'C线桥接验证现场',
        `C线桥接验证隐患标题-${stamp}`, `C线桥接验证隐患描述-${stamp}`,
      ]
    );
    hazardRecordId = hr.rows[0].id;

    // 2) 首次同步：创建正式隐患
    const first = await bridge.linkFormalHazard(hazardRecordId, reqAdmin);
    check('linkFormalHazard 首次成功', first.ok === true && first.alreadyLinked === false, first);
    hazardId = first?.data?.formalHazard?.id || null;
    check('正式隐患初始状态 discovered', first?.data?.formalHazard?.status === 'discovered', first?.data?.formalHazard);

    // 3) 数据库持久化：marker + 唯一
    const persisted = await pool.query(
      'SELECT id, status, hazard_source FROM hazards WHERE id = $1 AND is_deleted = false',
      [hazardId]
    );
    check('hazards 行已落库', persisted.rows.length === 1, persisted.rows[0]);
    check(
      'hazard_source marker 正确',
      persisted.rows[0]?.hazard_source === bridge.sourceMarker(recordId),
      persisted.rows[0]?.hazard_source
    );

    // 4) 重复提交幂等
    const second = await bridge.linkFormalHazard(hazardRecordId, reqAdmin);
    const cnt = await pool.query(
      'SELECT COUNT(*)::int AS n FROM hazards WHERE hazard_source = $1 AND is_deleted = false',
      [bridge.sourceMarker(recordId)]
    );
    check('重复提交返回 alreadyLinked', second.ok === true && second.alreadyLinked === true, second);
    check('正式隐患仅 1 条（不重复计数）', cnt.rows[0].n === 1, cnt.rows[0]);

    // 5) 服务重启模拟：新连接池 + 清空 schema 缓存后重新读取
    bridge.__resetSchemaCache();
    const freshPool = new Pool({
      host: process.env.DB_HOST || '127.0.0.1',
      port: TEST_DB_PORT,
      user: process.env.DB_USER || 'postgres',
      database: DB_NAME,
      ...(process.env.DB_PASSWORD ? { password: process.env.DB_PASSWORD } : {}),
    });
    const afterRestart = await freshPool.query(
      'SELECT id, status, hazard_source FROM hazards WHERE id = $1 AND is_deleted = false',
      [hazardId]
    );
    check('重启后关联仍存在', afterRestart.rows.length === 1 && afterRestart.rows[0].hazard_source === bridge.sourceMarker(recordId), afterRestart.rows[0]);
    await freshPool.end();

    // 6) 两端溯源
    const formal = await bridge.getFormalHazard(hazardRecordId);
    check('检查侧可读正式隐患', formal.ok && formal.data.linked === true, formal.data);
    const source = await bridge.getInspectionSource(hazardId);
    check('正式隐患可追溯检查来源', source.ok && source.data.linked === true && Number(source.data.hazardRecord?.id) === Number(hazardRecordId), source.data);

    // 7) 四阶段状态流转 + 两端一致
    const r1 = await hazardService.rectify({ id: hazardId }, { rectification: 'C线整改完成', correctorId: employeeId }, reqManager);
    check('rectify → processing', r1?.__t === 'json' && !r1.error && r1.payload?.status === 'processing', r1);
    let g = await bridge.getFormalHazard(hazardRecordId);
    check('检查侧同步显示 processing', g?.data?.formalHazard?.status === 'processing', g?.data?.formalHazard);

    const r2 = await hazardService.submitReview({ id: hazardId }, reqManager);
    check('submitReview → pending_review', r2?.__t === 'json' && !r2.error && r2.payload?.status === 'pending_review', r2);
    g = await bridge.getFormalHazard(hazardRecordId);
    check('检查侧同步显示 pending_review', g?.data?.formalHazard?.status === 'pending_review', g?.data?.formalHazard);

    const r3 = await hazardService.review({ id: hazardId }, { reviewResult: 'pass', reviewNote: 'C线复查合格' }, reqManager);
    check('review(pass) 成功', r3?.__t === 'json' && !r3.error, r3);
    const afterReview = await pool.query('SELECT status, review_result FROM hazards WHERE id = $1', [hazardId]);
    check('复查后状态仍 pending_review 且 review_result=pass', afterReview.rows[0]?.status === 'pending_review' && afterReview.rows[0]?.review_result === 'pass', afterReview.rows[0]);

    const r4 = await hazardService.close({ id: hazardId }, { closeNote: 'C线关闭' }, reqManager);
    check('close → closed', r4?.__t === 'json' && !r4.error && r4.payload?.status === 'closed', r4);
    g = await bridge.getFormalHazard(hazardRecordId);
    check('检查侧同步显示 closed', g?.data?.formalHazard?.status === 'closed', g?.data?.formalHazard);
    const src2 = await bridge.getInspectionSource(hazardId);
    check('关闭后正式隐患仍可追溯检查来源', src2.ok && src2.data.linked === true, src2.data);

    // 8) 跨组织拒绝：受限用户无组织归属 → fail-closed
    const denied = await bridge.linkFormalHazard(hazardRecordId, reqOutOrg);
    check('跨组织/无归属用户同步被拒绝', denied.ok === false && (denied.httpStatus === 403 || denied.httpStatus === 409), denied);
  } finally {
    // 清理测试数据（仅测试库、仅本次 id）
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
