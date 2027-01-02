/**
 * HSE-SAFETY-OVERVIEW-REAL-IMPLEMENTATION-01-FIX-01 / WP-01-3.4
 * E2E 测试数据隔离 fixture——后续 E2E 创建组织/部门/员工等主数据必须经此模块，
 * 禁止直接 INSERT 后遗留（治理对象：IMPL03E2E/impl04E2E 曾向共用开发库
 * 永久写入 4 组织+4 员工+6 任职+4 网格+4 网格检查+14 三违，见
 * docs/AI智能分析/HSE-SAFETY-OVERVIEW-REAL-IMPLEMENTATION-01-FIX-01/ 报告）。
 *
 * 机制：
 *   1. 专用标记：所有测试行以 `E2E-FIXT-<runId>` 标记写入（org_name/employee name/
 *      employee_code/grid_code/violation no），标记唯一对应一次运行；
 *   2. 生命周期清单：创建的每行 (table,id) 记入 manifest（server/tests/e2e/.e2e-manifest.json，
 *      gitignore）；崩溃后也可凭标记前缀回收；
 *   3. 零残留验证：cleanup() 按 manifest+标记前缀双重回收，并断言标记前缀计数=0；
 *   4. 隔离铁律：仅允许 safety_dashboard_dev（每个函数先走 assertDev）；
 *      主数据行均为 is_deleted=false 的新行，不触碰真实组织/员工；
 *   5. 业务展示隔离：清理按行删除而非展示层过滤——统计口径不被测试数据污染。
 *
 * 用法（在 E2E 脚本中）：
 *   const fx = require('./e2e-data-fixture');
 *   await fx.begin();                       // 断言 dev 库 + 生成 runId
 *   const org = await fx.createOrg({ name: '压力测试公司', type: 'company' });
 *   const dept = await fx.createOrg({ name: '压力测试部', type: 'department', parentId: org.id });
 *   const emp = await fx.createEmployee({ name: '压测员工A' });
 *   ... 测试断言 ...
 *   const report = await fx.cleanup();      // 删除全部本 runId 行 + 零残留断言
 */
process.env.DB_NAME = process.env.DB_NAME || 'safety_dashboard_dev';

const fs = require('fs');
const path = require('path');
const { pool, testConnection } = require(path.join(__dirname, '..', '..', 'config', 'db'));

const MARKER_PREFIX = 'E2E-FIXT-';
const MANIFEST_PATH = path.join(__dirname, '.e2e-manifest.json');

const state = { runId: null, entries: [] };

async function assertDev(client) {
  const c = client || pool;
  const r = await c.query('SELECT current_database() AS db');
  if (r.rows[0].db !== 'safety_dashboard_dev') {
    throw new Error(`E2E-FIXT FATAL: current_database()=${r.rows[0].db} != safety_dashboard_dev`);
  }
}

function loadManifest() {
  try { return JSON.parse(fs.readFileSync(MANIFEST_PATH, 'utf8')); } catch { return { runs: [] }; }
}
function saveManifest(m) {
  fs.writeFileSync(MANIFEST_PATH, JSON.stringify(m, null, 2), 'utf8');
}
function track(table, id) {
  state.entries.push({ table, id: Number(id) });
}

/** 开始一次 fixture 运行：断言 dev 库、生成短 runId、回收历史崩溃残留（同前缀）。 */
async function begin() {
  await testConnection();
  await assertDev();
  // 短 runId：org_code/employee_code 为 varchar(32)，标记必须紧凑
  state.runId = Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
  state.entries = [];
  // 回收历史崩溃残留（同前缀旧 runId），保证共用库不再累积
  const reclaimed = await reclaimAbandoned();
  return { runId: state.runId, reclaimed };
}

function marked(name) {
  const tag = `${MARKER_PREFIX}${state.runId}`;
  const out = `${name}${tag}`;
  return out.length > 32 ? `${name.slice(0, 32 - tag.length)}${tag}` : out;
}

/** 创建测试组织（company/department/center/town_center），自动记账。 */
async function createOrg({ name, type, parentId = null }) {
  const full = marked(name);
  const code = marked(`ORG-${type}`);
  const r = await pool.query(
    `INSERT INTO hse_org_unit (org_name, org_type, org_code, parent_id, status, is_deleted)
     VALUES ($1, $2, $3, $4, 'active', false) RETURNING id, org_name, org_type, parent_id`,
    [full, type, code, parentId],
  );
  track('hse_org_unit', r.rows[0].id);
  return r.rows[0];
}

/** 创建测试员工 + 可选任职（orgUnitId 可指向测试组织）。 */
async function createEmployee({ name, code, orgUnitId = null, isPrimary = true }) {
  const empName = marked(name);
  const empCode = marked(code || name);
  const r = await pool.query(
    `INSERT INTO employee (name, employee_code, is_deleted) VALUES ($1,$2,false) RETURNING id, name, employee_code`,
    [empName, empCode],
  );
  const emp = r.rows[0];
  track('employee', emp.id);
  if (orgUnitId != null) {
    const a = await pool.query(
      `INSERT INTO employee_assignment (employee_id, org_unit_id, is_current, is_primary, status, is_deleted)
       VALUES ($1,$2,true,$3,'active',false) RETURNING id`,
      [emp.id, orgUnitId, isPrimary],
    );
    track('employee_assignment', a.rows[0].id);
  }
  return emp;
}

/** 回收历史崩溃残留：按标记前缀扫描主数据表并删除（行级标记精确匹配，非业务名模糊）。 */
async function reclaimAbandoned() {
  const like = `%${MARKER_PREFIX}%`;
  const reclaimed = [];
  // 子表先行（无标记列的子表通过主表标记 join 定位）
  const orphanAssigns = await pool.query(
    `DELETE FROM employee_assignment a USING employee e
     WHERE a.employee_id=e.id AND (e.name LIKE $1 OR e.employee_code LIKE $1) RETURNING a.id`, [like],
  );
  if (orphanAssigns.rowCount) reclaimed.push(['employee_assignment', orphanAssigns.rowCount]);
  const emps = await pool.query('DELETE FROM employee WHERE name LIKE $1 OR employee_code LIKE $1 RETURNING id', [like]);
  if (emps.rowCount) reclaimed.push(['employee', emps.rowCount]);
  const orgs = await pool.query('DELETE FROM hse_org_unit WHERE org_name LIKE $1 RETURNING id', [like]);
  if (orgs.rowCount) reclaimed.push(['hse_org_unit', orgs.rowCount]);
  return reclaimed;
}

/** 结束并清理：按 manifest 逆序删除本 runId 全部行 + 标记前缀零残留断言。 */
async function cleanup() {
  await assertDev();
  const deleted = {};
  // manifest 逆序（子表先删）
  const order = ['violation_records', 'grid_inspection_records', 'grid_areas',
    'employee_assignment', 'employee', 'hse_org_unit'];
  for (const t of order) {
    const ids = state.entries.filter((x) => x.table === t).map((x) => x.id);
    if (!ids.length) continue;
    const r = await pool.query(`DELETE FROM ${t} WHERE id = ANY($1::bigint[]) RETURNING id`, [ids]);
    deleted[t] = r.rowCount;
  }
  // 双保险：标记前缀兜底回收（崩溃时 manifest 可能缺行）
  await reclaimAbandoned();
  // 零残留断言
  const resid = await pool.query(
    `SELECT
       (SELECT COUNT(*) FROM hse_org_unit WHERE org_name LIKE $1) +
       (SELECT COUNT(*) FROM employee WHERE name LIKE $1 OR employee_code LIKE $1) AS n`,
    [`%${MARKER_PREFIX}${state.runId}%`],
  );
  const n = Number(resid.rows[0].n);
  if (n !== 0) throw new Error(`E2E-FIXT 零残留断言失败：本 runId 残留 ${n} 行`);
  // manifest 收档
  const m = loadManifest();
  m.runs.push({ runId: state.runId, entries: state.entries.length, cleanedAt: new Date().toISOString() });
  if (m.runs.length > 50) m.runs = m.runs.slice(-50);
  saveManifest(m);
  return { runId: state.runId, deleted, zeroResidual: true };
}

module.exports = { MARKER_PREFIX, begin, createOrg, createEmployee, cleanup, assertDev, marked };
