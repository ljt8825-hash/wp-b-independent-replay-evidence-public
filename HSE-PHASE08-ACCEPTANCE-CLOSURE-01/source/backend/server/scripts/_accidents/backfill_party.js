/**
 * accidents 当事人推断字段回填脚本（已永久改为只读诊断）
 *
 * 强制约束：
 *   - DB_NAME 必须显式为 test_w2prep_b_* 隔离库，无默认库名；
 *   - 连接后第一条查询固定为 SET default_transaction_read_only = on；
 *   - --dry-run 参数仍兼容，但有无参数行为一致为只读；不执行任何写库语句。
 */
const { Pool } = require('pg');

const dbName = process.env.DB_NAME;
if (!dbName || !/^test_w2prep_b_/.test(String(dbName))) {
  console.error('[backfill_party] 拒绝执行：DB_NAME 必须显式设置为 test_w2prep_b_* 隔离库');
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

async function main() {
  const client = await pool.connect();
  try {
    await client.query('SET default_transaction_read_only = on');
    const all = await client.query(
      `SELECT id, involved_person, personnel_id, location, responsibility_team, responsibility_team_id, party_supervisor
       FROM accidents
       WHERE is_deleted = false
       ORDER BY id`
    );
    let withExplicitId = 0;
    let nameOnly = 0;
    let matchedUnique = 0;
    let ambiguous = 0;
    let unmatched = 0;
    for (const row of all.rows) {
      if (row.personnel_id != null) {
        withExplicitId++;
        continue;
      }
      const name = row.involved_person == null ? '' : String(row.involved_person).trim();
      if (!name) {
        unmatched++;
        continue;
      }
      nameOnly++;
      const r = await client.query(
        `SELECT COUNT(*)::int AS cnt FROM employee WHERE is_deleted = false AND btrim(name) = btrim($1)`,
        [name]
      );
      const cnt = (r.rows[0] && r.rows[0].cnt) || 0;
      if (cnt === 1) matchedUnique++;
      else if (cnt > 1) ambiguous++;
      else unmatched++;
      console.log(`[backfill_party][只读诊断] accident id=${row.id} involved_person=${name} 按姓名候选=${cnt} ${cnt > 1 ? '(重名歧义，需人工复核)' : cnt === 0 ? '(未匹配)' : '(唯一候选，仅提示不写回)'}`);
    }
    console.log(`[backfill_party] 只读诊断完成：事故 ${all.rows.length} 条，显式 personnel_id ${withExplicitId} 条，仅姓名 ${nameOnly} 条（唯一候选 ${matchedUnique}、重名歧义 ${ambiguous}、未匹配 ${unmatched}），0 行被修改`);
  } finally {
    client.release();
    await pool.end();
  }
}

main().catch((e) => {
  console.error('[backfill_party] 只读诊断失败:', e.message);
  process.exit(1);
});