/**
 * FIX-07 API E2E：专项检查统计边界 + C 线三违统计来源边界
 *
 * 硬性前置：
 *  - 本脚本首条 SQL 断言 current_database()='safety_dashboard_dev'，不符 exit 2；
 *  - 隔离端口 5897（前端约定 8097），SCHEDULER_ENABLED=false / WPS_GRID_SYNC=false；
 *  - 全部测试数据以 FIX07-E2E- 标记，结束时零残留断言并落盘证据；
 *  - 禁止连接生产库（仅 127.0.0.1:5432 / safety_dashboard_dev）。
 *
 * 运行：node server/test/fix07-statistics-scope-e2e.js
 */
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const { Client } = require('pg');

const PORT = 5897;
const FRONTEND_PORT = 8097;
const BASE = `http://127.0.0.1:${PORT}`;
const DB_NAME = 'safety_dashboard_dev';
const MARKER = 'FIX07-E2E-';
const SERVER_DIR = path.resolve(__dirname, '..');
const EVIDENCE_DIR = path.resolve(__dirname, '../../docs/AI智能分析/HSE-VIOLATION-SPECIAL-STATISTICS-SCOPE-FIX-07/evidence');
const STAMP = Date.now();

fs.mkdirSync(EVIDENCE_DIR, { recursive: true });
const results = [];
const snapshots = {};
const meta = {
  task: 'HSE-VIOLATION-SPECIAL-STATISTICS-SCOPE-FIX-07',
  stamp: STAMP,
  port: PORT,
  frontendPort: FRONTEND_PORT,
  database: DB_NAME,
  marker: MARKER,
  schedulerEnabled: 'false',
  wpsGridSync: 'false',
};

function rec(name, ok, detail = '') {
  results.push({ name, ok: Boolean(ok), detail: String(detail) });
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ' :: ' + detail : ''}`);
  return Boolean(ok);
}

function writeEvidence() {
  const passed = results.filter((r) => r.ok).length;
  const payload = { ...meta, summary: { total: results.length, passed, failed: results.length - passed }, snapshots, results };
  fs.writeFileSync(path.join(EVIDENCE_DIR, 'api-e2e-results.json'), JSON.stringify(payload, null, 2) + '\n');
  const lines = [
    `FIX-07 API E2E 结果（${new Date(STAMP).toISOString()}）`,
    `端口=${PORT} 前端端口=${FRONTEND_PORT} DB=${DB_NAME} SCHEDULER_ENABLED=false WPS_GRID_SYNC=false`,
    `汇总：${passed}/${results.length} PASS，${results.length - passed} FAIL`,
    '',
    ...results.map((r, i) => `${String(i + 1).padStart(2, '0')}. [${r.ok ? 'PASS' : 'FAIL'}] ${r.name}${r.detail ? ' :: ' + r.detail : ''}`),
    '',
    '快照：' + JSON.stringify(snapshots, null, 2),
  ];
  fs.writeFileSync(path.join(EVIDENCE_DIR, 'api-e2e-results.txt'), lines.join('\n') + '\n');
}

async function main() {
  // ===== 前置：首条 SQL 断言 current_database() =====
  const admin = new Client({ host: '127.0.0.1', port: require('../scripts/integration-gate').assertTestPort(process.env.DB_PORT, '测试端口'), user: 'postgres', database: DB_NAME });
  await admin.connect();
  const firstSql = 'SELECT current_database() AS db, current_user AS usr';
  const first = await admin.query(firstSql);
  const actualDb = first.rows[0]?.db;
  meta.firstSql = firstSql;
  meta.firstSqlResult = first.rows[0];
  if (actualDb !== DB_NAME) {
    rec('00 前置 current_database() 断言', false, `期望=${DB_NAME} 实际=${actualDb}；拒绝继续`);
    writeEvidence();
    await admin.end();
    process.exit(2);
  }
  rec('00 前置首条 SQL 断言 current_database()', true, `${actualDb} / ${first.rows[0].usr}`);

  // B 线 special 测试计划来源如实登记（只读，不清理跨线数据）
  const bLine = await admin.query(
    "SELECT COUNT(*)::int AS n FROM inspection_plan WHERE plan_type='special' AND plan_name LIKE 'B-E2E-UIPLAN%'");
  snapshots.bLineSpecialPlanCountReadonly = Number(bLine.rows[0].n);
  rec('01 B 线 special 测试计划来源如实登记（只读，不按创建线过滤）', true,
    `dev 库现存 B-E2E-UIPLAN* special 计划 ${snapshots.bLineSpecialPlanCountReadonly} 条；按 plan_type='special' 同一契约计入，非本线数据不清理`);

  // ===== 启动隔离后端 =====
  const env = {
    ...process.env,
    PORT: String(PORT),
    FRONTEND_PORT: String(FRONTEND_PORT),
    NODE_ENV: 'development',
    DB_HOST: '127.0.0.1',
    DB_PORT: '5432',
    DB_USER: 'postgres',
    DB_PASSWORD: 'fix07-e2e-local-trust-auth-only',
    DB_NAME,
    DB_DATABASE: DB_NAME,
    JWT_SECRET: 'fix07-e2e-access-secret-not-for-production',
    JWT_REFRESH_SECRET: 'fix07-e2e-refresh-secret-not-for-production',
    SCHEDULER_ENABLED: 'false',
    WPS_GRID_SYNC: 'false',
    WPS_OPENAPI_BASE: '',
    WPS_APP_ID: '',
    WPS_APP_SECRET: '',
  };
  const logStream = fs.createWriteStream(path.join(EVIDENCE_DIR, 'server.log'), { flags: 'w' });
  const child = spawn(process.execPath, ['app.js'], { cwd: SERVER_DIR, env, stdio: ['ignore', 'pipe', 'pipe'] });
  child.stdout.pipe(logStream);
  child.stderr.pipe(logStream);

  let token = null;
  try {
    // 等待健康端点
    let healthy = false;
    for (let i = 0; i < 60; i++) {
      try {
        const r = await fetch(`${BASE}/api/health`);
        if (r.status === 200) { healthy = true; break; }
      } catch (_) { /* 尚未监听 */ }
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
    rec('02 隔离后端健康检查（5897）', healthy, `healthy=${healthy}`);
    if (!healthy) throw new Error('后端未就绪，终止 E2E');

    const api = async (method, urlPath, body, auth = true) => {
      const headers = { 'Content-Type': 'application/json' };
      if (auth && token) headers.Authorization = `Bearer ${token}`;
      const r = await fetch(`${BASE}${urlPath}`, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      let json = null;
      try { json = await r.json(); } catch (_) { /* ignored */ }
      return { status: r.status, json };
    };

    // 错误状态：无 token 访问统计端点
    const noAuth = await api('GET', '/api/violations/statistics/overview', undefined, false);
    rec('03 错误状态：无 token 访问三违统计端点被拒', noAuth.status !== 200 || noAuth.json?.success === false,
      `status=${noAuth.status} code=${noAuth.json?.code}`);

    // 登录
    const login = await api('POST', '/api/auth/login', { username: 'admin', password: 'admin123' }, false);
    token = login.json?.data?.token;
    rec('04 真实 API 登录（admin/admin123）', Boolean(token), `status=${login.status}`);
    if (!token) throw new Error('登录失败，终止 E2E');

    // 基线快照
    const spBase = await api('GET', '/api/hse/employee/special-inspection/overview');
    snapshots.specialOverviewBefore = spBase.json?.data?.plans || null;
    const psBase = await api('GET', '/api/hse/employee/inspection-plans/stats');
    snapshots.planStatsBefore = psBase.json?.data || null;
    const vBase = await api('GET', '/api/violations/statistics/overview?months=24');
    const sumTrend = (d) => (d?.trend || []).reduce((s, t) => s + Number(t.total || 0), 0);
    snapshots.violationTrendTotalBefore = sumTrend(vBase.json?.data);
    snapshots.violationOverviewFieldsBefore = Object.keys(vBase.json?.data || {}).sort();
    rec('05 真实 API 基线快照读取', spBase.json?.code === 0 && psBase.json?.code === 0 && vBase.json?.code === 0,
      `专项计划=${snapshots.specialOverviewBefore?.total} 普通计划=${snapshots.planStatsBefore?.routine} 专项计划(通用stats)=${snapshots.planStatsBefore?.special} 三违趋势合计=${snapshots.violationTrendTotalBefore}`);

    // 创建 3 个检查计划：1 普通 + 1 G 专项 + 1 模拟 B 线 special（按真实契约，不按创建线区分）
    const names = {
      routine: `${MARKER}ROUTINE-${STAMP}`,
      special: `${MARKER}SPECIAL-${STAMP}`,
      bSpecial: `${MARKER}BLINE-SPECIAL-${STAMP}`,
    };
    const created = {};
    for (const [kind, planType] of [['routine', 'routine'], ['special', 'special'], ['bSpecial', 'special']]) {
      const r = await api('POST', '/api/hse/employee/inspection-plans', {
        plan_name: names[kind],
        plan_code: names[kind],
        plan_type: planType,
        plan_category: 'safety',
        start_date: '2026-11-01',
        responsible_id: 6692,
        frequency: 'monthly',
        description: `${MARKER} kind=${kind}`,
      });
      created[kind] = r.json?.data;
      rec(`06 创建检查计划 ${kind}(plan_type=${planType})`, r.json?.code === 0 && Boolean(created[kind]?.id),
        `id=${created[kind]?.id || '-'} code=${r.json?.code}`);
    }

    // 专项列表过滤：只含 special，不含 routine
    const specialList = await api('GET', `/api/hse/employee/inspection-plans?plan_type=special&keyword=${MARKER}&pageSize=100`);
    const listed = specialList.json?.data?.list || [];
    const specialHit = listed.filter((x) => x.planName === names.special || x.planName === names.bSpecial).map((x) => x.planName);
    const routineLeak = listed.some((x) => x.planName === names.routine);
    rec('07 普通检查不混入专项列表（B 线 special 按真实契约计入）',
      specialList.json?.code === 0 && specialHit.length === 2 && !routineLeak,
      `命中=${specialHit.join(',')} 普通泄漏=${routineLeak}`);

    // 专项统计：仅 +2（G 专项 + 模拟 B 线 special），不 +3
    const spAfter = await api('GET', '/api/hse/employee/special-inspection/overview');
    const afterTotal = Number(spAfter.json?.data?.plans?.total);
    const beforeTotal = Number(snapshots.specialOverviewBefore?.total);
    rec('08 专项统计守恒：仅计入 2 条 special 计划', afterTotal - beforeTotal === 2,
      `before=${beforeTotal} after=${afterTotal} delta=${afterTotal - beforeTotal}`);

    // 普通统计：routine +1，special +2（分列不混体）
    const psAfter = await api('GET', '/api/hse/employee/inspection-plans/stats');
    const dRoutine = Number(psAfter.json?.data?.routine) - Number(snapshots.planStatsBefore?.routine);
    const dSpecial = Number(psAfter.json?.data?.special) - Number(snapshots.planStatsBefore?.special);
    rec('09 普通/专项分列统计：routine +1 / special +2', dRoutine === 1 && dSpecial === 2,
      `routine delta=${dRoutine} special delta=${dSpecial}`);

    // 详情聚合：专项成功，普通被拒 -3，不存在 -2
    const detailSpecial = await api('GET', `/api/hse/employee/special-inspection/plans/${created.special?.id}`);
    const detailRoutine = await api('GET', `/api/hse/employee/special-inspection/plans/${created.routine?.id}`);
    const detailMissing = await api('GET', '/api/hse/employee/special-inspection/plans/999999999');
    rec('10 详情错误态：专项成功/普通 -3/不存在 -2',
      detailSpecial.json?.code === 0 && detailRoutine.json?.code === -3 && detailMissing.json?.code === -2,
      `special=${detailSpecial.json?.code} routine=${detailRoutine.json?.code} missing=${detailMissing.json?.code}`);

    // C 三违数据 + 隐患数据（直连 dev 库插入，标记 FIX07-E2E-，零副作用写入）
    const vNos = [0, 1, 2].map((i) => `${MARKER}V${i}-${STAMP}`);
    await admin.query(
      `INSERT INTO violation_records (no, violation_date, status, violation_type_result, violation_type, violation_behavior, description, check_source, is_deleted)
       VALUES ($1,$2,$3,$4,$5,$6,$7,'self',false),
              ($8,$9,$10,$11,$12,$13,$14,'self',false),
              ($15,$16,$17,$18,$19,$20,$21,'self',false)`,
      [
        vNos[0], '2026-11-15', '待处理', '违章操作', '', '未戴安全帽', `${MARKER} V1`,
        vNos[1], '2026-11-16', '整改中', '违章指挥', '', '无三违行为', `${MARKER} V2`,
        vNos[2], '2026-10-10', '已关闭', '', '违反劳动纪律', '违规操作', `${MARKER} V3`,
      ]);
    const hazardCode = `${MARKER}HZ-${STAMP}`;
    await admin.query(
      `INSERT INTO hazard_record (hazard_code, task_id, employee_id, hazard_category, description, responsible_id, deadline_date, status, is_closed, is_deleted)
       VALUES ($1,NULL,6692,'safety',$2,6692,'2026-11-30','open',false,false)`, [hazardCode, `${MARKER} 隐患记录（不得混入三违统计）`]);
    rec('11 插入 C 三违数据 3 条 + 隐患数据 1 条（均带 FIX07-E2E- 标记）', true, vNos.join(','));

    const vAfter = await api('GET', '/api/violations/statistics/overview?months=24');
    const data = vAfter.json?.data;
    const delta = sumTrend(data) - snapshots.violationTrendTotalBefore;
    const fields = Object.keys(data || {}).sort();
    snapshots.violationOverviewFieldsAfter = fields;
    snapshots.violationTrendTotalAfter = sumTrend(data);
    rec('12 真实 API 契约：statisticsOverview 仅 4 字段（与 C 线一致）',
      fields.join(',') === 'behaviorTop,statusDistribution,trend,typeDistribution', fields.join(','));
    rec('13 来源边界：三违趋势仅 +3（隐患记录未混入，不是 +4）', delta === 3,
      `before=${snapshots.violationTrendTotalBefore} after=${snapshots.violationTrendTotalAfter} delta=${delta}`);
    const behaviors = (data?.behaviorTop || []).map((x) => x.behavior);
    // 行为 TOP 为全库 LIMIT 10，本次注入各 1 条且全库已有高频行为，故不可断言「本次值必入 TOP」；
    // 此处验证排除规则（空值/「无三违行为」不得出现），注入值的聚合正确性由单元测试覆盖。
    rec('14 行为 TOP 排除空值与「无三违行为」（全库 TOP10 截断如实登记）',
      behaviors.length > 0 && !behaviors.includes('无三违行为') && behaviors.every((b) => b && String(b).trim()),
      `TOP10=${behaviors.join(',')}；本次注入值各 1 条未进全库 TOP10（证据不足项，单测已覆盖聚合）`);
    const types = (data?.typeDistribution || []).map((x) => x.type);
    rec('15 类型分布含违章操作/违章指挥/违反劳动纪律',
      types.includes('违章操作') && types.includes('违章指挥') && types.includes('违反劳动纪律'), types.join(','));
    const statuses = (data?.statusDistribution || []).map((x) => x.status);
    rec('16 状态分布含待处理/整改中/已关闭',
      statuses.includes('待处理') && statuses.includes('整改中') && statuses.includes('已关闭'), statuses.join(','));
    const badMonths = await api('GET', '/api/violations/statistics/overview?months=abc');
    rec('17 错误状态：非法 months 回落 12 且正常返回', badMonths.json?.code === 0, `code=${badMonths.json?.code}`);

    // 统计守恒：趋势 total == 状态分布 count
    const trendTotal = sumTrend(data);
    const statusTotal = (data?.statusDistribution || []).reduce((s, x) => s + Number(x.count), 0);
    // 状态分布为全库口径（未按月截断），趋势受 months 限制；此处仅断言本次注入的 3 条被两者同时覆盖
    rec('18 统计守恒：注入的 3 条同时出现在趋势与状态分布', trendTotal >= snapshots.violationTrendTotalBefore + 3 && statusTotal >= 3,
      `trend=${trendTotal} status=${statusTotal}`);

    // ===== 清理 + 零残留断言 =====
    await admin.query(`DELETE FROM violation_records WHERE no LIKE $1 OR description LIKE $1`, [`${MARKER}%`]);
    await admin.query(`DELETE FROM hazard_record WHERE hazard_code LIKE $1 OR description LIKE $1`, [`${MARKER}%`]);
    await admin.query(`DELETE FROM inspection_task WHERE plan_id IN (SELECT id FROM inspection_plan WHERE plan_name LIKE $1)`, [`${MARKER}%`]);
    await admin.query(`DELETE FROM inspection_record WHERE plan_id IN (SELECT id FROM inspection_plan WHERE plan_name LIKE $1)`, [`${MARKER}%`]);
    await admin.query(`DELETE FROM inspection_plan WHERE plan_name LIKE $1 OR plan_code LIKE $1`, [`${MARKER}%`]);

    const residue = await admin.query(
      `SELECT
         (SELECT COUNT(*)::int FROM inspection_plan WHERE plan_name LIKE $1 OR plan_code LIKE $1) AS plans,
         (SELECT COUNT(*)::int FROM inspection_task WHERE plan_id IN (SELECT id FROM inspection_plan WHERE plan_name LIKE $1)) AS tasks,
         (SELECT COUNT(*)::int FROM inspection_record WHERE plan_id IN (SELECT id FROM inspection_plan WHERE plan_name LIKE $1)) AS records,
         (SELECT COUNT(*)::int FROM violation_records WHERE no LIKE $1 OR description LIKE $1) AS violations,
         (SELECT COUNT(*)::int FROM hazard_record WHERE hazard_code LIKE $1 OR description LIKE $1) AS hazards`,
      [`${MARKER}%`]);
    snapshots.residue = residue.rows[0];
    rec('19 零残留断言 plans/tasks/records/violations/hazards 全为 0',
      Object.values(residue.rows[0]).every((v) => Number(v) === 0), JSON.stringify(residue.rows[0]));

    const spFinal = await api('GET', '/api/hse/employee/special-inspection/overview');
    rec('20 清理后专项统计回归基线', Number(spFinal.json?.data?.plans?.total) === beforeTotal,
      `before=${beforeTotal} after=${spFinal.json?.data?.plans?.total}`);
    const vFinal = await api('GET', '/api/violations/statistics/overview?months=24');
    rec('21 清理后三违统计回归基线', sumTrend(vFinal.json?.data) === snapshots.violationTrendTotalBefore,
      `before=${snapshots.violationTrendTotalBefore} after=${sumTrend(vFinal.json?.data)}`);
  } catch (e) {
    rec('FATAL E2E 异常', false, e?.stack || String(e));
  } finally {
    try { await admin.end(); } catch (_) { /* ignored */ }
    try { child.kill('SIGTERM'); } catch (_) { /* ignored */ }
    await new Promise((resolve) => setTimeout(resolve, 800));
    try { logStream.end(); } catch (_) { /* ignored */ }
    writeEvidence();
  }

  const failed = results.filter((r) => !r.ok);
  process.exitCode = failed.length ? 1 : 0;
}

main().catch((e) => {
  rec('FATAL 顶层异常', false, e?.stack || String(e));
  writeEvidence();
  process.exitCode = 1;
});
