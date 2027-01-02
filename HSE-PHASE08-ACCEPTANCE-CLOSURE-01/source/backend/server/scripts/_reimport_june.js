/**
 * 培训月度台账重导入脚本（已永久改为只读诊断）
 *
 * 因无显式 trainer_id 外键、禁止按姓名重建讲师月度汇总：
 *   - 删除按姓名映射 employee 与删除/插入 hse_training_ledger_monthly 的全部写库逻辑；
 *   - DB_NAME 必须显式为 test_w2prep_b_* 隔离库，无默认库名；
 *   - 连接后第一条查询固定为 SET default_transaction_read_only = on；
 *   - 仅输出源表当月统计摘要，0 行被修改。
 */
const { Pool } = require('pg');

const dbName = process.env.DB_NAME;
if (!dbName || !/^test_w2prep_b_/.test(String(dbName))) {
  console.error('[_reimport_june] 拒绝执行：DB_NAME 必须显式设置为 test_w2prep_b_* 隔离库');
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

const MONTH = '2026-06';

async function main() {
  const client = await pool.connect();
  try {
    await client.query('SET default_transaction_read_only = on');
    const summary = await client.query(
      `SELECT
         COUNT(*)::int AS total_rows,
         COUNT(*) FILTER (
           WHERE inspection_date IS NOT NULL
             AND to_char(inspection_date, 'YYYY-MM') = $1
         )::int AS month_rows
       FROM grid_inspection_records`,
      [MONTH]
    );
    const ledger = await client.query(
      `SELECT COUNT(*)::int AS ledger_rows FROM hse_training_ledger_monthly WHERE month = $1`,
      [MONTH]
    );
    const s = summary.rows[0] || {};
    const l = ledger.rows[0] || {};
    console.log(`[_reimport_june][只读诊断] 源表 grid_inspection_records 总计=${s.total_rows || 0}，${MONTH} 记录=${s.month_rows || 0}`);
    console.log(`[_reimport_june][只读诊断] hse_training_ledger_monthly ${MONTH} 现有行数=${l.ledger_rows || 0}`);
    console.log('[_reimport_june] 因无显式 trainer_id 外键、禁止按姓名重建讲师月度汇总；本工具永久只读，0 行被修改');
  } finally {
    client.release();
    await pool.end();
  }
}

main().catch((e) => {
  console.error('[_reimport_june] 只读诊断失败:', e.message);
  process.exit(1);
});