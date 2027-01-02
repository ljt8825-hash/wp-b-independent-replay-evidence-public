/**
 * HSE-SAFETY-OVERVIEW-REAL-IMPLEMENTATION-01-FIX-01 / WP-01-3.4
 * e2e-data-fixture 自测：begin → createOrg×2 + createEmployee×1(任职) → cleanup → 零残留。
 * 证明隔离机制端到端可用且不污染共用开发库。
 * 用法：node scripts/overview_fix01_fixture_selftest.js [--json <out>]
 */
process.env.DB_NAME = process.env.DB_NAME || 'safety_dashboard_dev';
const fs = require('fs');
const path = require('path');
const fx = require('../tests/e2e/e2e-data-fixture');
const { pool, testConnection } = require('../config/db');

async function main() {
  await testConnection();
  const steps = [];
  const push = (name, ok, detail) => { steps.push({ name, ok, detail }); console.log(`${ok ? 'PASS' : 'FAIL'} | ${name} | ${detail}`); };

  const begun = await fx.begin();
  push('begin（dev 库断言 + runId）', true, `runId=${begun.runId} reclaimed=${JSON.stringify(begun.reclaimed)}`);

  const org = await fx.createOrg({ name: '自测公司', type: 'company' });
  push('createOrg company', /E2E-FIXT-/.test(org.org_name), `#${org.id} ${org.org_name}`);
  const dept = await fx.createOrg({ name: '自测部', type: 'department', parentId: org.id });
  push('createOrg department(子树)', /E2E-FIXT-/.test(dept.org_name), `#${dept.id} parent=${dept.parent_id}`);
  const emp = await fx.createEmployee({ name: '自测员工A', code: 'FIXT-A', orgUnitId: dept.id });
  push('createEmployee(任职)', /E2E-FIXT-/.test(emp.name), `emp#${emp.id} ${emp.name}`);

  // 期间统计（证明行真实存在过）
  const cnt = await pool.query(
    `SELECT
       (SELECT COUNT(*) FROM hse_org_unit WHERE org_name LIKE $1) o,
       (SELECT COUNT(*) FROM employee WHERE name LIKE $1 OR employee_code LIKE $1) e`,
    [`%${fx.MARKER_PREFIX}${begun.runId}%`],
  );
  push('运行期标记行计数', Number(cnt.rows[0].o) === 2 && Number(cnt.rows[0].e) === 1, `org=${cnt.rows[0].o} emp=${cnt.rows[0].e}`);

  const beforeCounts = {
    org: Number((await pool.query('SELECT COUNT(*) n FROM hse_org_unit')).rows[0].n),
    emp: Number((await pool.query('SELECT COUNT(*) n FROM employee')).rows[0].n),
  };
  const report = await fx.cleanup();
  const afterCounts = {
    org: Number((await pool.query('SELECT COUNT(*) n FROM hse_org_unit')).rows[0].n),
    emp: Number((await pool.query('SELECT COUNT(*) n FROM employee')).rows[0].n),
  };
  push('cleanup 删除计数', report.deleted.hse_org_unit === 2 && report.deleted.employee === 1 && report.deleted.employee_assignment === 1,
    JSON.stringify(report.deleted));
  push('零残留断言', report.zeroResidual === true, `runId=${report.runId}`);
  push('库计数复原', beforeCounts.org - afterCounts.org === 2 && beforeCounts.emp - afterCounts.emp === 1,
    `org ${beforeCounts.org}→${afterCounts.org}, emp ${beforeCounts.emp}→${afterCounts.emp}`);

  const allPass = steps.every((s) => s.ok);
  console.log(`SUMMARY: ${steps.filter((s) => s.ok).length}/${steps.length} PASS`);
  if (process.argv.includes('--json')) {
    const out = process.argv[process.argv.indexOf('--json') + 1];
    fs.mkdirSync(path.dirname(out), { recursive: true });
    fs.writeFileSync(out, JSON.stringify({ allPass, steps, report, beforeCounts, afterCounts }, null, 2), 'utf8');
    console.log(`[JSON] ${out}`);
  }
  await pool.end();
  process.exit(allPass ? 0 : 1);
}

main().catch((e) => { console.error('ERR', e.message); process.exit(1); });
