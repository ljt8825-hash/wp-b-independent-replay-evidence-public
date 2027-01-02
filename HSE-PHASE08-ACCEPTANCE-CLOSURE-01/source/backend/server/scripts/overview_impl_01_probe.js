/**
 * HSE-SAFETY-OVERVIEW-REAL-IMPLEMENTATION-01 WP-01/02 只读探针
 * 断言 current_database()=safety_dashboard_dev 后只读取证：
 * 各业务域真实表结构、状态分布、组织字段、时间字段，用于确定总览统计口径。
 * 严禁任何 DML/DDL。
 */
/* eslint-disable no-console */
process.env.DB_NAME = 'safety_dashboard_dev';
process.env.SCHEDULER_ENABLED = 'false';
process.env.WPS_GRID_SYNC = 'false';

const { pool, testConnection, isConnected } = require('../config/db');

async function assertDevDb() {
  const r = await pool.query('SELECT current_database() AS db');
  const db = r.rows[0].db;
  if (db !== 'safety_dashboard_dev') {
    console.error(`FATAL: current_database()=${db} != safety_dashboard_dev`);
    process.exit(2);
  }
  console.log(`[OK] current_database()=${db}`);
}

async function cols(table) {
  const r = await pool.query(
    `SELECT column_name, data_type FROM information_schema.columns
     WHERE table_schema='public' AND table_name=$1 ORDER BY ordinal_position`,
    [table],
  );
  return r.rows;
}

async function exists(table) {
  const r = await pool.query(
    `SELECT 1 FROM information_schema.tables WHERE table_schema='public' AND table_name=$1`,
    [table],
  );
  return r.rows.length > 0;
}

async function dist(table, col, where = 'is_deleted=false') {
  try {
    const r = await pool.query(
      `SELECT ${col} AS k, COUNT(*) AS n FROM ${table} WHERE ${where} GROUP BY ${col} ORDER BY n DESC LIMIT 15`,
    );
    return r.rows.map((x) => `${x.k ?? 'NULL'}:${x.n}`).join(' | ');
  } catch (e) {
    return `ERR:${e.code || e.message}`;
  }
}

async function count(table, where = 'is_deleted=false') {
  try {
    const r = await pool.query(`SELECT COUNT(*) AS n FROM ${table} WHERE ${where}`);
    return parseInt(r.rows[0].n);
  } catch (e) {
    return `ERR:${e.code}`;
  }
}

async function main() {
  await assertDevDb();
  if (!isConnected()) await testConnection();

  const tables = [
    'hazards',
    'hazard_record',
    'hse_rectifications',
    'hse_tasks',
    'rectification_task',
    'review_record',
    'grid_inspection_records',
    'violation_records',
    'violations',
    'training_records',
    'training_plans',
    'certificates',
    'accident_cases',
    'accidents',
    'hse_accidents',
    'hse_org_unit',
    'employees',
    'hse_target_contracts',
    'hse_target_contract_indicators',
  ];
  console.log('\n===== 表存在性 =====');
  for (const t of tables) {
    console.log(`${t}: ${await exists(t) ? 'EXISTS' : 'MISSING'}`);
  }

  console.log('\n===== 关键表结构 =====');
  for (const t of ['hazards', 'hazard_record', 'grid_inspection_records', 'violation_records']) {
    if (await exists(t)) {
      const c = await cols(t);
      console.log(`\n-- ${t} (${c.length} cols) --`);
      console.log(c.map((x) => x.column_name).join(', '));
    }
  }

  console.log('\n===== 状态分布 =====');
  if (await exists('hazards')) {
    console.log(`hazards.total=${await count('hazards')}`);
    console.log(`hazards.status: ${await dist('hazards', 'status')}`);
    console.log(`hazards.hazard_level: ${await dist('hazards', 'hazard_level')}`);
    console.log(`hazards.status(未闭环): ${await dist('hazards', 'status', "is_deleted=false AND status<>'closed'")}`);
  }
  if (await exists('hazard_record')) {
    console.log(`hazard_record.total=${await count('hazard_record')}`);
    console.log(`hazard_record.status: ${await dist('hazard_record', 'status')}`);
    console.log(`hazard_record.hazard_level: ${await dist('hazard_record', 'hazard_level')}`);
  }
  if (await exists('grid_inspection_records')) {
    console.log(`grid_inspection_records.total=${await count('grid_inspection_records')}`);
    console.log(`grid_inspection_records.status: ${await dist('grid_inspection_records', 'status')}`);
  }
  if (await exists('violation_records')) {
    console.log(`violation_records.total=${await count('violation_records')}`);
    console.log(`violation_records.status: ${await dist('violation_records', 'status')}`);
  }
  if (await exists('training_records')) {
    console.log(`training_records.total=${await count('training_records')}`);
  }
  if (await exists('training_plans')) {
    console.log(`training_plans.total=${await count('training_plans')}`);
    console.log(`training_plans.status: ${await dist('training_plans', 'status')}`);
  }
  for (const t of ['accident_cases', 'accidents', 'hse_accidents']) {
    if (await exists(t)) {
      console.log(`${t}.total=${await count(t)}`);
      const c = (await cols(t)).map((x) => x.column_name);
      console.log(`  cols: ${c.slice(0, 25).join(', ')}`);
    }
  }

  console.log('\n===== 组织 =====');
  if (await exists('hse_org_unit')) {
    console.log(`hse_org_unit.all=${await count('hse_org_unit', 'true')}`);
    const r = await pool.query(
      `SELECT org_type, COUNT(*) AS n, array_agg(org_name ORDER BY org_name) AS names
       FROM hse_org_unit WHERE is_deleted=false GROUP BY org_type ORDER BY org_type`,
    );
    r.rows.forEach((x) => console.log(`${x.org_type}(${x.n}): ${x.names.join('、')}`));
    const c = (await cols('hse_org_unit')).map((x) => x.column_name);
    console.log(`cols: ${c.join(', ')}`);
  }

  console.log('\n===== 时间字段样本（口径取证） =====');
  if (await exists('hazards')) {
    const r = await pool.query(
      `SELECT MIN(created_at) AS mn, MAX(created_at) AS mx, COUNT(*) FILTER (WHERE deadline_date < CURRENT_DATE AND status<>'closed') AS overdue_now FROM hazards WHERE is_deleted=false`,
    );
    console.log(`hazards.created_at ${r.rows[0].mn} ~ ${r.rows[0].mx}; overdue_now=${r.rows[0].overdue_now}`);
  }
  if (await exists('grid_inspection_records')) {
    const r = await pool.query(
      `SELECT MIN(created_at) AS mn, MAX(created_at) AS mx, COUNT(*) FILTER (WHERE created_at >= date_trunc('month', CURRENT_DATE)) AS this_month FROM grid_inspection_records WHERE is_deleted=false`,
    );
    console.log(`grid_inspection_records.created_at ${r.rows[0].mn} ~ ${r.rows[0].mx}; this_month=${r.rows[0].this_month}`);
  }

  await pool.end();
  console.log('\nPROBE DONE (read-only)');
}

main().catch((e) => {
  console.error('PROBE FAILED:', e.message);
  process.exit(1);
});
