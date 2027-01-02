/**
 * HSE-SAFETY-OVERVIEW-REAL-IMPLEMENTATION-01-FIX-01 / WP-01 清理执行（全链终版）
 * 清理对象：经只读盘点+两轮关联审查确证的 IMPL03E2E / impl04E2E 测试数据链（精确 ID，
 * 全部持行级 E2E 标记证据，非名称模糊匹配）：
 *   hse_org_unit          174,175,1381,1382                （组织名含 E2E 标记）
 *   employee              10363,10364,11700,11701          （name/employee_code 含 E2E 标记）
 *   employee_assignment   38236~38238,39627~39629 共6行      （4行指向测试组织 +
 *                          2行 MIXED 员工在真实组织#4 的 E2E 任职——删行不动组织#4）
 *   grid_areas            288,289,760,761                  （grid_code 含 E2E 标记）
 *   grid_inspection_records 7800,7801,8220,8221            （personnel_name=E2E巡查-*）
 *   violation_records     7835~7841,8125~8131 共14行        （no 字段含 E2E 标记；
 *                          其中 7841/8131 violator 为真实员工 6693/6694——删行不删人）
 * 关联审查结论：risk_scene_violation_links=0、grid_violation_candidates=0、
 *   hazards/hse_target_contracts/training/accidents 等全部=0。
 * 安全措施：
 *   1. 硬断言 current_database() = safety_dashboard_dev，不符 exit(2)；
 *   2. 单事务内逐项复核存在性与行级 E2E 标记（任一不符 → ROLLBACK exit(3)）；
 *   3. 事务内引用复核（下游 RESTRICT/no-action 外键先删子表）；
 *   4. 删除顺序：violation → grid_insp → grid → assignment → employee → org；
 *   5. 删除后验证：真实组织行数不变（21 条 is_deleted=false）、真实员工
 *      6693/6694 等不受影响、E2E 残留计数=0；
 *   6. 任一步骤异常即 ROLLBACK，不产生半完成状态。
 * 用法：node scripts/overview_fix01_cleanup.js [--dry-run] [--json <out>]
 */
process.env.DB_NAME = process.env.DB_NAME || 'safety_dashboard_dev';

const fs = require('fs');
const path = require('path');
const { pool, testConnection } = require('../config/db');

// 盘点阶段确证的精确证据（行级标记在事务内二次校验）
const ORGS = [
  { id: 174, orgName: 'E2E公司B-IMPL03E2E' },
  { id: 175, orgName: 'E2E生产部B-IMPL03E2E' },
  { id: 1381, orgName: 'E2E公司B-impl04E2E' },
  { id: 1382, orgName: 'E2E生产部B-impl04E2E' },
];
const EMPLOYEES = [
  { id: 10363, name: 'E2E生产B-IMPL03E2E' },
  { id: 10364, name: 'E2E主岗混合-IMPL03E2E' },
  { id: 11700, name: 'E2E生产B-impl04E2E' },
  { id: 11701, name: 'E2E主岗混合-impl04E2E' },
];
const ASSIGN_IDS = [38236, 38237, 38238, 39627, 39628, 39629];
const GRIDS = [
  { id: 288, code: 'IMPL03E2E-GRID-B' },
  { id: 289, code: 'IMPL03E2E-GRID-MIXED' },
  { id: 760, code: 'impl04E2E-GRID-B' },
  { id: 761, code: 'impl04E2E-GRID-MIXED' },
];
const GRID_INSP_IDS = [7800, 7801, 8220, 8221];
const VIOLATION_IDS = [7835, 7836, 7837, 7838, 7839, 7840, 7841, 8125, 8126, 8127, 8128, 8129, 8130, 8131];
const REAL_EMPLOYEE_SENTINELS = [6693, 6694]; // 7841/8131 引用的真实员工——必须删除后仍存在
const ORG_LIST = `(${ORGS.map((o) => o.id).join(',')})`;
const EMP_LIST = `(${EMPLOYEES.map((e) => e.id).join(',')})`;
const VIO_LIST = `(${VIOLATION_IDS.join(',')})`;
const GRID_LIST = `(${GRIDS.map((g) => g.id).join(',')})`;
const INSP_LIST = `(${GRID_INSP_IDS.join(',')})`;
const ASSIGN_LIST = `(${ASSIGN_IDS.join(',')})`;

async function verifyMarkers(client) {
  // 逐行级 E2E 标记复核（精确匹配盘点证据）
  for (const o of ORGS) {
    const r = await client.query('SELECT org_name, org_type FROM hse_org_unit WHERE id=$1', [o.id]);
    if (!r.rows.length || r.rows[0].org_name !== o.orgName) throw new Error(`org #${o.id} 证据不符`);
    if (!/E2E/i.test(r.rows[0].org_name)) throw new Error(`org #${o.id} 无 E2E 标记`);
  }
  for (const e of EMPLOYEES) {
    const r = await client.query('SELECT name, employee_code FROM employee WHERE id=$1', [e.id]);
    if (!r.rows.length || r.rows[0].name !== e.name) throw new Error(`employee #${e.id} 证据不符`);
    if (!/E2E/i.test(r.rows[0].name) || !/E2E/i.test(r.rows[0].employee_code)) throw new Error(`employee #${e.id} 无 E2E 标记`);
  }
  for (const g of GRIDS) {
    const r = await client.query('SELECT grid_code FROM grid_areas WHERE id=$1', [g.id]);
    if (!r.rows.length || r.rows[0].grid_code !== g.code) throw new Error(`grid #${g.id} 证据不符`);
  }
  for (const id of GRID_INSP_IDS) {
    const r = await client.query('SELECT personnel_name FROM grid_inspection_records WHERE id=$1', [id]);
    if (!r.rows.length || !/^E2E/.test(r.rows[0].personnel_name || '')) throw new Error(`grid_insp #${id} 无 E2E 标记`);
  }
  for (const id of VIOLATION_IDS) {
    const r = await client.query('SELECT no FROM violation_records WHERE id=$1', [id]);
    if (!r.rows.length || !/^(IMPL03E2E|impl04E2E)/.test(r.rows[0].no || '')) throw new Error(`violation #${id} 无 E2E 标记`);
  }
  for (const id of ASSIGN_IDS) {
    const r = await client.query(
      `SELECT a.org_unit_id, e.name AS emp_name, e.employee_code
       FROM employee_assignment a JOIN employee e ON e.id=a.employee_id WHERE a.id=$1`, [id],
    );
    // 任职行锚定证据 = 员工本身持 E2E 标记；组织可为测试组织或真实组织（MIXED 场景）。
    if (!r.rows.length) throw new Error(`assignment #${id} 不存在`);
    if (!/E2E/i.test(r.rows[0].emp_name) || !/E2E/i.test(r.rows[0].employee_code)) {
      throw new Error(`assignment #${id} 员工无 E2E 标记`);
    }
    const oid = Number(r.rows[0].org_unit_id);
    if (!ORGS.some((o) => o.id === oid) && oid !== 4) throw new Error(`assignment #${id} 指向非预期组织 #${oid}`);
  }
  console.log('[OK] 行级 E2E 标记复核通过（22 行逐一精确匹配）');
}

async function checkReferences(client) {
  const checks = [
    ['hazards.org_unit_id', `SELECT COUNT(*) n FROM hazards WHERE org_unit_id IN ${ORG_LIST}`],
    ['hazard_record.department_id', `SELECT COUNT(*) n FROM hazard_record WHERE department_id IN ${ORG_LIST}`],
    ['hse_target_contracts.org_unit_id', `SELECT COUNT(*) n FROM hse_target_contracts WHERE org_unit_id IN ${ORG_LIST}`],
    ['risk_scene_violation_links→14条三违', `SELECT COUNT(*) n FROM risk_scene_violation_links WHERE violation_id IN ${VIO_LIST}`],
    ['grid_violation_candidates→4条检查', `SELECT COUNT(*) n FROM grid_violation_candidates WHERE grid_record_id IN ${INSP_LIST}`],
    ['grid_inspection_records→4条网格', `SELECT COUNT(*) n FROM grid_inspection_records WHERE grid_id IN ${GRID_LIST} AND id NOT IN ${INSP_LIST}`],
    ['employee_assignment→4名员工(非范围行)', `SELECT COUNT(*) n FROM employee_assignment WHERE employee_id IN ${EMP_LIST} AND id NOT IN ${ASSIGN_LIST}`],
    ['grid_areas→4名员工(非范围行)', `SELECT COUNT(*) n FROM grid_areas WHERE personnel_id IN ${EMP_LIST} AND id NOT IN ${GRID_LIST}`],
    ['violation_records→4名员工(非范围行)', `SELECT COUNT(*) n FROM violation_records WHERE (violator_id IN ${EMP_LIST} OR inspector_id IN ${EMP_LIST} OR handler_id IN ${EMP_LIST} OR punisher_id IN ${EMP_LIST}) AND id NOT IN ${VIO_LIST}`],
    ['hse_assessment_target→4名员工', `SELECT COUNT(*) n FROM hse_assessment_target WHERE employee_id IN ${EMP_LIST}`],
    ['personnel_insurance→4名员工', `SELECT COUNT(*) n FROM personnel_insurance WHERE employee_id IN ${EMP_LIST}`],
    ['training_record→4名员工', `SELECT COUNT(*) n FROM training_record WHERE employee_id IN ${EMP_LIST}`],
  ];
  const results = [];
  for (const [label, sql] of checks) {
    const r = await client.query(sql);
    results.push({ label, count: Number(r.rows[0].n) });
    if (Number(r.rows[0].n) !== 0) throw new Error(`引用非零：${label}=${r.rows[0].n} —— 禁止删除`);
  }
  return results;
}

async function main() {
  const dryRun = process.argv.includes('--dry-run');
  await testConnection();
  const dbChk = await pool.query('SELECT current_database() AS db');
  if (dbChk.rows[0].db !== 'safety_dashboard_dev') {
    console.error(`FATAL: current_database()=${dbChk.rows[0].db} != safety_dashboard_dev — 立即停止`);
    process.exit(2);
  }
  console.log(`[OK] current_database() = safety_dashboard_dev${dryRun ? '（DRY-RUN）' : ''}`);

  const before = {
    orgTotal: Number((await pool.query('SELECT COUNT(*) n FROM hse_org_unit')).rows[0].n),
    orgActive: Number((await pool.query('SELECT COUNT(*) n FROM hse_org_unit WHERE is_deleted=false')).rows[0].n),
    empTotal: Number((await pool.query('SELECT COUNT(*) n FROM employee')).rows[0].n),
    violTotal: Number((await pool.query('SELECT COUNT(*) n FROM violation_records WHERE is_deleted=false')).rows[0].n),
    gridTotal: Number((await pool.query('SELECT COUNT(*) n FROM grid_areas')).rows[0].n),
    inspTotal: Number((await pool.query('SELECT COUNT(*) n FROM grid_inspection_records')).rows[0].n),
    realEmployees: {},
  };
  for (const sid of REAL_EMPLOYEE_SENTINELS) {
    before.realEmployees[sid] = (await pool.query('SELECT name FROM employee WHERE id=$1', [sid])).rows[0].name;
  }
  console.log(`[PRE] org=${before.orgTotal}(active ${before.orgActive}) emp=${before.empTotal} viol=${before.violTotal} grid=${before.gridTotal} insp=${before.inspTotal}`);

  const client = await pool.connect();
  const result = { database: 'safety_dashboard_dev', dryRun, before, deleted: {} };
  try {
    await client.query('BEGIN');
    await verifyMarkers(client);
    result.references = await checkReferences(client);
    console.log('[OK] 事务内引用复核 12 项全零');
    if (dryRun) {
      await client.query('ROLLBACK');
      console.log('[DRY-RUN] 全部断言通过，未执行删除。');
    } else {
      // 删除顺序：业务子表 → 主数据
      const steps = [
        ['violation_records', VIO_LIST],
        ['grid_inspection_records', INSP_LIST],
        ['grid_areas', GRID_LIST],
        ['employee_assignment', ASSIGN_LIST],
      ];
      for (const [t, list] of steps) {
        const d = await client.query(`DELETE FROM ${t} WHERE id IN ${list} RETURNING id`);
        result.deleted[t] = d.rows.map((x) => Number(x.id));
        console.log(`[DEL] ${t}: ${d.rows.length} 行`);
      }
      const de = await client.query(`DELETE FROM employee WHERE id IN ${EMP_LIST} RETURNING id`);
      result.deleted.employee = de.rows.map((x) => Number(x.id));
      console.log(`[DEL] employee: ${de.rows.length} 行`);
      const do_ = await client.query(`DELETE FROM hse_org_unit WHERE id IN ${ORG_LIST} RETURNING id`);
      result.deleted.hse_org_unit = do_.rows.map((x) => Number(x.id));
      console.log(`[DEL] hse_org_unit: ${do_.rows.length} 行`);

      // 事务内后验
      const realOrgs = await client.query('SELECT COUNT(*) n FROM hse_org_unit WHERE is_deleted=false');
      if (Number(realOrgs.rows[0].n) !== before.orgActive - 4) throw new Error('真实组织计数不符');
      for (const sid of REAL_EMPLOYEE_SENTINELS) {
        const r = await client.query('SELECT name FROM employee WHERE id=$1', [sid]);
        if (!r.rows.length || r.rows[0].name !== before.realEmployees[sid]) throw new Error(`真实员工 #${sid} 受影响`);
      }
      await client.query('COMMIT');
      console.log('[TX] COMMIT 成功');
    }
  } catch (e) {
    await client.query('ROLLBACK');
    console.error(`FATAL: ${dryRun ? '' : '事务失败已 ROLLBACK——'}${e.message}`);
    process.exit(e.message.includes('引用非零') || e.message.includes('证据不符') || e.message.includes('标记') ? 3 : 4);
  } finally {
    client.release();
  }

  const after = {
    orgTotal: Number((await pool.query('SELECT COUNT(*) n FROM hse_org_unit')).rows[0].n),
    orgActive: Number((await pool.query('SELECT COUNT(*) n FROM hse_org_unit WHERE is_deleted=false')).rows[0].n),
    empTotal: Number((await pool.query('SELECT COUNT(*) n FROM employee')).rows[0].n),
    violTotal: Number((await pool.query('SELECT COUNT(*) n FROM violation_records WHERE is_deleted=false')).rows[0].n),
    gridTotal: Number((await pool.query('SELECT COUNT(*) n FROM grid_areas')).rows[0].n),
    inspTotal: Number((await pool.query('SELECT COUNT(*) n FROM grid_inspection_records')).rows[0].n),
    e2eOrgResidual: Number((await pool.query(`SELECT COUNT(*) n FROM hse_org_unit WHERE id IN ${ORG_LIST}`)).rows[0].n),
  };
  result.after = after;
  console.log(`[AFTER] org ${before.orgTotal}→${after.orgTotal}(active ${before.orgActive}→${after.orgActive}) emp ${before.empTotal}→${after.empTotal} viol ${before.violTotal}→${after.violTotal} grid ${before.gridTotal}→${after.gridTotal} insp ${before.inspTotal}→${after.inspTotal} E2E残留=${after.e2eOrgResidual}`);
  if (!dryRun && after.e2eOrgResidual !== 0) { console.error('FATAL: 仍有残留'); process.exit(5); }

  if (process.argv.includes('--json')) {
    const out = process.argv[process.argv.indexOf('--json') + 1];
    fs.mkdirSync(path.dirname(out), { recursive: true });
    fs.writeFileSync(out, JSON.stringify(result, null, 2), 'utf8');
    console.log(`[JSON] ${out}`);
  }
  await pool.end();
  console.log('DONE');
}

main().catch((e) => { console.error('ERR', e); process.exit(1); });
