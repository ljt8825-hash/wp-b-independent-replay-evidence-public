/**
 * 历史外键人工回填脚本（已永久改为只读诊断）
 *
 * 本工具已永久改为只读诊断，禁止批量改写历史 employee_id/violator_id/checker_id/
 * fixer_id/handler_id/responsible_person_id。仅输出按姓名匹配的候选/重名歧义/未匹配统计。
 *
 * 强制约束：
 *   - DB_NAME 必须显式为 test_w2prep_b_* 隔离库，无默认库名；
 *   - 连接后第一条查询固定为 SET default_transaction_read_only = on；
 *   - 不含任何写库语句。
 */

require('dotenv').config();
const { Pool } = require('pg');

const dbName = process.env.DB_NAME;
if (!dbName || !/^test_w2prep_b_/.test(String(dbName))) {
  console.error('[backfillEmployeeId] 拒绝执行：DB_NAME 必须显式设置为 test_w2prep_b_* 隔离库');
  process.exit(1);
}

const pool = new Pool({
  host: process.env.DB_HOST || '127.0.0.1',
  port: parseInt(process.env.DB_PORT, 10) || 5432,
  user: process.env.DB_USER || 'postgres',
  password: process.env.DB_PASSWORD,
  database: dbName,
  max: 2,
  idleTimeoutMillis: 10000,
  connectionTimeoutMillis: 5000,
  client_encoding: 'UTF8',
});

const DIAGNOSTIC_TARGETS = [
  { table: 'training_records', targetCol: 'employee_id', nameCol: 'name' },
  { table: 'violation_records', targetCol: 'violator_id', nameCol: 'violator_name' },
  { table: 'hazards', targetCol: 'checker_id', nameCol: 'checker' },
  { table: 'hazards', targetCol: 'fixer_id', nameCol: 'fixer' },
  { table: 'accidents', targetCol: 'handler_id', nameCol: 'handler' },
  { table: 'emergency_plans', targetCol: 'responsible_person_id', nameCol: 'responsible_person' },
];

async function diagnoseTarget(client, cfg) {
  const { table, targetCol, nameCol } = cfg;
  if (!/^[a-z_]+$/i.test(table) || !/^[a-z_]+$/i.test(targetCol) || !/^[a-z_]+$/i.test(nameCol)) {
    throw new Error('非法诊断标识符');
  }
  const statsSql = `
    SELECT
      COUNT(*)::int AS total_null,
      COUNT(*) FILTER (WHERE "${nameCol}" IS NOT NULL AND btrim("${nameCol}") <> '')::int AS has_name
    FROM "${table}"
    WHERE is_deleted = false AND "${targetCol}" IS NULL
  `;
  const stats = (await client.query(statsSql)).rows[0] || {};
  const candidateSql = `
    SELECT
      COUNT(*)::int AS candidate_rows,
      COUNT(*) FILTER (WHERE emp_cnt = 1)::int AS unique_name_rows,
      COUNT(*) FILTER (WHERE emp_cnt > 1)::int AS ambiguous_rows,
      COUNT(*) FILTER (WHERE emp_cnt = 0)::int AS unmatched_rows
    FROM (
      SELECT (
        SELECT COUNT(*) FROM employee e
        WHERE e.is_deleted = false AND e.name = btrim(t."${nameCol}")
      )::int AS emp_cnt
      FROM "${table}" t
      WHERE t.is_deleted = false AND t."${targetCol}" IS NULL
        AND t."${nameCol}" IS NOT NULL AND btrim(t."${nameCol}") <> ''
    ) x
  `;
  const cand = (await client.query(candidateSql)).rows[0] || {};
  const out = {
    table,
    targetCol,
    totalNull: stats.total_null || 0,
    hasName: stats.has_name || 0,
    candidateRows: cand.candidate_rows || 0,
    uniqueNameRows: cand.unique_name_rows || 0,
    ambiguousRows: cand.ambiguous_rows || 0,
    unmatchedRows: cand.unmatched_rows || 0,
  };
  console.log(`[backfillEmployeeId][只读诊断] ${JSON.stringify(out)}`);
  return out;
}

async function main() {
  console.log('========================================');
  console.log('历史数据回填脚本（已永久改为只读诊断）');
  console.log('本工具已永久改为只读诊断，禁止批量改写历史 employee_id/violator_id/checker_id/fixer_id/handler_id/responsible_person_id');
  console.log('目标库:', dbName);
  console.log('========================================');
  const client = await pool.connect();
  try {
    await client.query('SET default_transaction_read_only = on');
    const results = [];
    for (const cfg of DIAGNOSTIC_TARGETS) {
      results.push(await diagnoseTarget(client, cfg));
    }
    console.log(`[backfillEmployeeId] 只读诊断完成：${results.length} 个外键列，0 行被修改`);
  } finally {
    client.release();
    await pool.end();
  }
}

main().catch((e) => {
  console.error('[backfillEmployeeId] 只读诊断失败:', e.message);
  process.exit(1);
});