/**
 * HSE-SAFETY-OVERVIEW-REAL-IMPLEMENTATION-01-FIX-01 / WP-01
 * 开发库 E2E 组织污染只读盘点（零写入、零 DDL）。
 * 硬断言 current_database() = safety_dashboard_dev，不符 exit(2)。
 * 输出：测试组织候选清单、层级子树、关联业务数据引用、创建时间、清理范围建议。
 * 用法：node scripts/overview_fix01_inventory.js [--json out.json]
 */
process.env.DB_NAME = process.env.DB_NAME || 'safety_dashboard_dev';

const fs = require('fs');
const path = require('path');
const { pool, testConnection } = require('../config/db');

const E2E_MARKERS = ['E2E', 'IMPL03', 'impl04', 'IMPL', 'TV-', 'TVFIX01', 'OV01', 'TEST'];
// 名称含任一标记（不区分大小写）视为测试数据候选；仅用于「盘点候选圈定」，不用于直接删除。

async function assertDevDb() {
  const r = await pool.query('SELECT current_database() AS db');
  const db = r.rows[0].db;
  if (db !== 'safety_dashboard_dev') {
    console.error(`FATAL: current_database()=${db} != safety_dashboard_dev — 立即停止`);
    process.exit(2);
  }
  console.log(`[OK] current_database() = ${db}`);
  return db;
}

async function main() {
  await testConnection();
  const dbName = await assertDevDb();
  const report = { database: dbName, generatedAt: new Date().toISOString() };

  // 1) 全部组织 + 测试候选圈定
  const orgs = await pool.query(
    `SELECT id, org_name, org_type, parent_id, is_deleted, created_at, updated_at
     FROM hse_org_unit ORDER BY id`,
  );
  report.orgTotal = orgs.rows.length;
  const cand = orgs.rows.filter((o) =>
    E2E_MARKERS.some((m) => (o.org_name || '').toUpperCase().includes(m.toUpperCase())),
  );
  report.candidates = cand.map((o) => ({
    id: Number(o.id), orgName: o.org_name, orgType: o.org_type,
    parentId: o.parent_id != null ? Number(o.parent_id) : null,
    isDeleted: o.is_deleted, createdAt: o.created_at, updatedAt: o.updated_at,
  }));
  console.log(`\n[1] 组织总数=${report.orgTotal}，测试候选=${cand.length}`);
  cand.forEach((o) => console.log(`    #${o.id} [${o.orgType}] ${o.orgName} parent=${o.parentId} is_deleted=${o.isDeleted} created=${o.createdAt ? o.createdAt.toISOString().slice(0, 10) : '-'}`));

  // 2) 候选组织的完整子树（children 递归，即使名称不含标记）
  const byParent = new Map();
  for (const o of orgs.rows) {
    const k = o.parent_id != null ? Number(o.parent_id) : null;
    if (!byParent.has(k)) byParent.set(k, []);
    byParent.get(k).push(o);
  }
  const subtreeIds = new Set(cand.map((o) => Number(o.id)));
  let grew = true;
  while (grew) {
    grew = false;
    for (const o of orgs.rows) {
      const p = o.parent_id != null ? Number(o.parent_id) : null;
      if (p != null && subtreeIds.has(p) && !subtreeIds.has(Number(o.id))) {
        subtreeIds.add(Number(o.id));
        grew = true;
      }
    }
  }
  report.subtreeOrgIds = [...subtreeIds].sort((a, b) => a - b);
  console.log(`\n[2] 候选子树组织 id：${report.subtreeOrgIds.join(', ')}`);
  for (const id of report.subtreeOrgIds) {
    const o = orgs.rows.find((x) => Number(x.id) === id);
    const inCand = cand.some((x) => Number(x.id) === id);
    console.log(`    #${id} [${o.org_type}] ${o.org_name}${inCand ? ' (候选)' : ' (子树成员)'}`);
  }

  const idList = report.subtreeOrgIds.length ? `(${report.subtreeOrgIds.join(',')})` : '(NULL)';

  // 3) 关联业务数据审查（逐表计数）
  const checks = [
    ['employee', `SELECT COUNT(*) n FROM employee WHERE org_unit_id IN ${idList}`],
    ['employee (is_deleted=false)', `SELECT COUNT(*) n FROM employee WHERE org_unit_id IN ${idList} AND is_deleted=false`],
    ['hazards (org_unit_id)', `SELECT COUNT(*) n FROM hazards WHERE org_unit_id IN ${idList}`],
    ['hazard_record (org_unit_id)', `SELECT COUNT(*) n FROM hazard_record WHERE org_unit_id IN ${idList}`],
    ['hazard_record (attributed org col 探测)', `SELECT COUNT(*) n FROM information_schema.columns WHERE table_name='hazard_record' AND column_name LIKE '%org%'`],
    ['grid_inspection_records (org col 探测)', `SELECT COUNT(*) n FROM information_schema.columns WHERE table_name='grid_inspection_records' AND column_name LIKE '%org%'`],
    ['hse_assessment_target (org_unit_id)', `SELECT COUNT(*) n FROM hse_assessment_target WHERE org_unit_id IN ${idList}`],
    ['hse_target_contracts (org_unit_id)', `SELECT COUNT(*) n FROM hse_target_contracts WHERE org_unit_id IN ${idList}`],
    ['hse_target_contracts (department/township 名称引用)', `SELECT COUNT(*) n FROM hse_target_contracts WHERE department IN (SELECT org_name FROM hse_org_unit WHERE id IN ${idList}) OR township IN (SELECT org_name FROM hse_org_unit WHERE id IN ${idList})`],
  ];
  report.references = [];
  console.log('\n[3] 关联业务数据引用审查：');
  for (const [label, sql] of checks) {
    try {
      const r = await pool.query(sql);
      const n = Number(r.rows[0].n);
      report.references.push({ label, count: n });
      console.log(`    ${label}: ${n}`);
    } catch (e) {
      report.references.push({ label, error: e.message });
      console.log(`    ${label}: ERR ${e.message.slice(0, 80)}`);
    }
  }

  // 3b) 逐表列名探测后按真实组织列计数（hazard_record/grid_inspection/inspection-center 链）
  const probeCols = [
    ['hazard_record', 'attributed_org_unit_id'],
    ['hazard_record', 'org_unit_id'],
    ['grid_inspection_records', 'org_unit_id'],
    ['grid_inspection_records', 'inspection_org_unit_id'],
    ['violation_records', 'org_unit_id'],
    ['training_records', 'org_unit_id'],
    ['accidents', 'org_unit_id'],
  ];
  for (const [t, c] of probeCols) {
    const ex = await pool.query(
      `SELECT COUNT(*) n FROM information_schema.columns WHERE table_name=$1 AND column_name=$2`, [t, c],
    );
    if (Number(ex.rows[0].n) > 0) {
      const r = await pool.query(`SELECT COUNT(*) n FROM ${t} WHERE ${c} IN ${idList}`);
      report.references.push({ label: `${t}.${c}`, count: Number(r.rows[0].n) });
      console.log(`    ${t}.${c}: ${r.rows[0].n}`);
    }
  }

  // 4) 候选组织自身业务角色引用（users/employee_id 等）
  const usersChk = await pool.query(
    `SELECT COUNT(*) n FROM information_schema.tables WHERE table_name='users'`,
  );
  if (Number(usersChk.rows[0].n) > 0) {
    const r = await pool.query(
      `SELECT COUNT(*) n FROM users WHERE org_unit_id IN ${idList}`,
    ).catch(() => null);
    if (r) { report.references.push({ label: 'users.org_unit_id', count: Number(r.rows[0].n) }); console.log(`    users.org_unit_id: ${r.rows[0].n}`); }
  }

  // 5) 清理范围建议（仅盘点，不执行）
  const bizRef = report.references
    .filter((x) => x.count && !x.label.includes('探测') && !x.label.startsWith('hazard_record (attr') || (x.count && x.label.includes('.org_unit_id') && x.count > 0));
  report.cleanupScopeSuggestion = {
    candidateOrgIds: report.candidates.map((x) => x.id),
    subtreeOrgIds: report.subtreeOrgIds,
    hasBusinessReferences: bizRef.length > 0,
    note: bizRef.length
      ? '存在业务数据引用——禁止直接删除组织记录，需先明确关联数据处置方案（任务书 3.3）。'
      : '候选组织未见 org_unit_id 业务引用——可仅软删/删除组织行，仍需逐表复核。',
  };
  console.log(`\n[4] 清理范围建议：${report.cleanupScopeSuggestion.note}`);

  if (process.argv.includes('--json')) {
    const out = process.argv[process.argv.indexOf('--json') + 1];
    fs.mkdirSync(path.dirname(out), { recursive: true });
    fs.writeFileSync(out, JSON.stringify(report, null, 2), 'utf8');
    console.log(`\n[JSON] ${out}`);
  }
  await pool.end();
  console.log('DONE (read-only)');
}

main().catch((e) => { console.error('ERR', e); process.exit(1); });
