/**
 * 网格长巡查台账层级核对脚本（已永久改为只读诊断）
 *
 * 不再按 grid_areas.name / personnel_name 模糊匹配后回写 grid_level/position；
 * 仅只读输出“原 grid_level/position 与候选网格不一致”的行数与需人工复核清单。
 *
 * 强制约束：
 *   - DB_NAME 必须显式为 test_w2prep_b_* 隔离库，无默认库名；
 *   - 连接后第一条查询固定为 SET default_transaction_read_only = on；
 *   - 不含任何写库语句。
 */
const { Pool } = require('pg');

const dbName = process.env.DB_NAME;
if (!dbName || !/^test_w2prep_b_/.test(String(dbName))) {
  console.error('[reconcile-grid-level] 拒绝执行：DB_NAME 必须显式设置为 test_w2prep_b_* 隔离库');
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

function gridLevenshtein(a, b) {
  const m = a.length;
  const n = b.length;
  if (!m) return n;
  if (!n) return m;
  const dp = new Array(n + 1).fill(0).map((_, j) => j);
  for (let i = 1; i <= m; i++) {
    let prev = dp[0];
    dp[0] = i;
    for (let j = 1; j <= n; j++) {
      const tmp = dp[j];
      dp[j] = Math.min(dp[j] + 1, dp[j - 1] + 1, prev + (a[i - 1] === b[j - 1] ? 0 : 1));
      prev = tmp;
    }
  }
  return dp[n];
}

function pickGridArea(areas, inputName) {
  const name = String(inputName || '').trim();
  if (!name) return null;
  const cands = areas.filter((g) => {
    const gn = String(g.name || '').trim();
    if (!gn) return false;
    if (name === gn) return true;
    if (name.includes(gn) || gn.includes(name)) return true;
    if (Math.max(name.length, gn.length) >= 3 && gridLevenshtein(name, gn) <= 1) return true;
    return false;
  });
  return cands.length ? cands[0] : null;
}

async function main() {
  const client = await pool.connect();
  try {
    await client.query('SET default_transaction_read_only = on');
    const areas = (await client.query(
      `SELECT id, name, grid_level, position FROM grid_areas
       WHERE is_deleted = false AND name IS NOT NULL AND name <> ''`
    )).rows;
    const rows = (await client.query(
      `SELECT id, personnel_name, grid_level, position FROM grid_inspection_records
       WHERE personnel_name IS NOT NULL AND personnel_name <> ''
       ORDER BY id`
    )).rows;

    let matched = 0;
    let mismatch = 0;
    let unmatched = 0;
    const reviewList = [];
    for (const r of rows) {
      const area = pickGridArea(areas, r.personnel_name);
      if (!area) { unmatched++; continue; }
      matched++;
      const differs = String(r.grid_level || '') !== String(area.grid_level || '')
        || String(r.position || '') !== String(area.position || '');
      if (differs) {
        mismatch++;
        if (reviewList.length < 50) {
          reviewList.push({ id: r.id, personnel_name: r.personnel_name, current: { grid_level: r.grid_level, position: r.position }, candidate: { grid_level: area.grid_level, position: area.position } });
        }
      }
    }
    console.log(`[reconcile-grid-level][只读诊断] 台账记录=${rows.length}，姓名可匹配网格=${matched}，未匹配=${unmatched}，原 grid_level/position 与候选网格不一致需人工复核=${mismatch}`);
    for (const item of reviewList) {
      console.log(`[reconcile-grid-level][需人工复核] ${JSON.stringify(item)}`);
    }
    console.log('[reconcile-grid-level] 本工具永久只读，0 行被修改');
  } finally {
    client.release();
    await pool.end();
  }
}

main().catch((e) => {
  console.error('[reconcile-grid-level] 只读诊断失败:', e.message);
  process.exit(1);
});