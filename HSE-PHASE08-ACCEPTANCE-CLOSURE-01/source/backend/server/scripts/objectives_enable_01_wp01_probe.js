/**
 * OBJECTIVES-TARGET-DATA-ENABLE-01 · WP-01 只读探针
 * 断言 current_database()=safety_dashboard_dev，否则 exit(2)（fail-closed）。
 * 只执行 SELECT，不写任何数据。
 */
process.env.DB_NAME = 'safety_dashboard_dev';
const { pool } = require('../config/db');

async function main() {
  const assert = await pool.query('SELECT current_database() AS db');
  const db = assert.rows[0].db;
  console.log('[ASSERT] current_database =', db);
  if (db !== 'safety_dashboard_dev') {
    console.error('FATAL: not dev database, abort');
    process.exit(2);
  }

  // 1. 目标/责任书/指标相关表是否存在
  const tables = await pool.query(`
    SELECT table_name FROM information_schema.tables
    WHERE table_schema='public' AND (
      table_name ILIKE '%objective%' OR table_name ILIKE '%goal%'
      OR table_name ILIKE '%contract%' OR table_name ILIKE '%indicator%'
      OR table_name IN ('hse_assessment_target','hse_assessment_cycle','safety_responsibility_forms')
    ) ORDER BY table_name`);
  console.log('[TABLES] objective/goal/contract/indicator related:');
  for (const t of tables.rows) {
    const c = await pool.query(`SELECT COUNT(*)::int AS c FROM "${t.table_name}"`);
    console.log(`  - ${t.table_name}: ${c.rows[0].c} rows`);
  }

  // 2. hse_target_contracts 列结构与样本
  const cols = await pool.query(`
    SELECT column_name, data_type FROM information_schema.columns
    WHERE table_name='hse_target_contracts' ORDER BY ordinal_position`);
  console.log('[hse_target_contracts columns]:');
  cols.rows.forEach(r => console.log(`  - ${r.column_name} (${r.data_type})`));
  const sample = await pool.query(`SELECT * FROM hse_target_contracts WHERE is_deleted=false ORDER BY id DESC LIMIT 3`);
  console.log('[hse_target_contracts sample]:', JSON.stringify(sample.rows, null, 1));

  // 3. safety_goals 样本
  const sg = await pool.query(`SELECT * FROM safety_goals WHERE is_deleted=false LIMIT 5`);
  console.log('[safety_goals sample]:', JSON.stringify(sg.rows, null, 1));

  // 4. hse_org_unit 组织范围（公司/部门/中心/乡镇）
  const orgs = await pool.query(`
    SELECT org_type, COUNT(*)::int AS c FROM hse_org_unit
    WHERE is_deleted=false GROUP BY org_type ORDER BY org_type`);
  console.log('[hse_org_unit by org_type]:', orgs.rows);
  const townList = await pool.query(`
    SELECT id, org_name FROM hse_org_unit WHERE is_deleted=false AND org_type='town_center' ORDER BY org_name`);
  console.log('[town_centers]:', townList.rows.map(r => `${r.id}:${r.org_name}`).join(', '));
  const deptList = await pool.query(`
    SELECT id, org_name, org_type FROM hse_org_unit WHERE is_deleted=false AND org_type IN ('department','center') ORDER BY org_name`);
  console.log('[departments/centers]:', deptList.rows.map(r => `${r.id}:${r.org_name}(${r.org_type})`).join(', '));

  process.exit(0);
}

main().catch((e) => { console.error('PROBE ERROR:', e.message); process.exit(3); });
