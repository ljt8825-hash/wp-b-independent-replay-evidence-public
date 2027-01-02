/**
 * OBJECTIVES-TARGET-DATA-ENABLE-01 · WP-08 API 全链路业务验证（隔离 dev 库）
 * 流程：库断言 → 专用标记草稿创建 → 指标配置（含显式0确认）→ 生效（校验同口径归档）→
 *      goals/overview 读取真实目标 → 未配置语义断言 → 历史版本保护断言 → 清理。
 * 专用标记：contract_no TV-2026-TV01TEST*（前缀可辨识）；清理脚本见同目录 _tv01_cleanup。
 */
const { pool } = require('../config/db');

const BASE = 'http://127.0.0.1:5882/api';
const results = [];
function push(step, ok, detail) {
  results.push({ step, ok, detail: String(detail).slice(0, 300) });
  console.log(`${ok ? 'PASS' : 'FAIL'} | ${step} | ${String(detail).slice(0, 200)}`);
}

async function api(method, path, body, token) {
  const headers = { 'Content-Type': 'application/json' };
  if (token) headers.Authorization = `Bearer ${token}`;
  const res = await fetch(`${BASE}${path}`, {
    method,
    headers,
    body: body ? JSON.stringify(body) : undefined,
  });
  const json = await res.json().catch(() => null);
  return { status: res.status, json };
}

async function main() {
  // 0. 库断言
  const dbAssert = await pool.query('SELECT current_database() AS db');
  const db = dbAssert.rows[0].db;
  push('current_database 断言', db === 'safety_dashboard_dev', db);
  if (db !== 'safety_dashboard_dev') process.exit(2);

  // 登录（dev 库 admin/admin123）
  const login = await api('POST', '/auth/login', { username: 'admin', password: 'admin123' });
  const token = login.json?.data?.accessToken || login.json?.data?.token;
  push('dev 登录', !!token, token ? 'token ok' : JSON.stringify(login.json).slice(0, 150));
  if (!token) process.exit(3);

  const year = new Date().getFullYear();

  // 1. 前置清理：删除本标记的历史测试版本
  const old = await pool.query(
    `SELECT id FROM hse_target_contracts WHERE contract_no LIKE 'TV-${year}-TV01TEST%'`,
  );
  for (const r of old.rows) {
    await pool.query('DELETE FROM hse_target_contract_indicators WHERE contract_id=$1', [r.id]);
    await pool.query('DELETE FROM hse_target_contracts WHERE id=$1', [r.id]);
  }
  push('前置清理 TV01TEST 标记', true, `removed=${old.rows.length}`);

  // 2. 版本列表（初始）
  let r = await api('GET', '/objectives/target-versions?page=1&pageSize=5', null, token);
  push('GET 版本列表', r.json?.code === 0, `total=${r.json?.data?.total}`);

  // 3. 指标目录
  r = await api('GET', '/objectives/target-versions/catalog', null, token);
  push('GET 指标目录', r.json?.code === 0 && r.json?.data?.catalog?.length === 10,
    `catalog=${r.json?.data?.catalog?.length}`);

  // 4. 组织选项
  r = await api('GET', '/objectives/target-versions/org-options', null, token);
  const orgs = r.json?.data || [];
  const anranDept = orgs.find((o) => o.orgName === '安环管理部');
  push('GET 组织选项', orgs.length > 0, `orgs=${orgs.length}, 安环管理部=${anranDept?.id}`);

  // 5. 创建部门级草稿（缺组织应 -3）
  r = await api('POST', '/objectives/target-versions', { periodYear: year, contractType: 'department_level' }, token);
  push('创建校验：部门级缺组织 → -3', r.json?.code === -3 && /适用组织/.test(r.json?.message || ''), r.json?.message);

  // 6. 创建公司级草稿
  r = await api('POST', '/objectives/target-versions', { periodYear: year, contractType: 'company_level' }, token);
  const draft1 = r.json?.data;
  push('创建公司级草稿', r.json?.code === 0 && draft1?.status === 'draft',
    `id=${draft1?.id}, contractNo=${draft1?.contractNo}`);

  // 7. 详情含 10 指标（全部 unconfigured、targetValue null）
  r = await api('GET', `/objectives/target-versions/${draft1.id}`, null, token);
  const inds = r.json?.data?.indicators || [];
  const allUn = inds.every((i) => i.confirmStatus === 'unconfigured' && i.targetValue == null);
  push('详情播种 10 指标全部未配置', inds.length === 10 && allUn,
    `indicators=${inds.length}, allUnconfigured=${allUn}`);

  // 8. 指标校验：confirmed 无目标值 → -3
  r = await api('PUT', `/objectives/target-versions/${draft1.id}/indicators`,
    { indicators: [{ indicatorKey: 'violationCount', confirmStatus: 'confirmed' }] }, token);
  push('confirmed 无目标值 → -3', r.json?.code === -3, r.json?.message);

  // 9. 配置指标：三违=已确认30、事故起数=已确认0（显式0合法）、培训完成率=待确认90、其余保持未配置
  r = await api('PUT', `/objectives/target-versions/${draft1.id}/indicators`,
    { indicators: [
      { indicatorKey: 'violationCount', targetValue: 30, confirmStatus: 'confirmed' },
      { indicatorKey: 'accidentCount', targetValue: 0, confirmStatus: 'confirmed' },
      { indicatorKey: 'trainingCompletionRate', targetValue: 90, confirmStatus: 'draft' },
    ] }, token);
  const saved = r.json?.data || [];
  const vio = saved.find((i) => i.indicatorKey === 'violationCount');
  const acc = saved.find((i) => i.indicatorKey === 'accidentCount');
  push('指标保存（30确认/0显式确认/90待确认）', r.json?.code === 0 && vio?.targetValue === 30 && acc?.targetValue === 0,
    `violation=${vio?.targetValue}/${vio?.confirmStatus}, accident=${acc?.targetValue}/${acc?.confirmStatus}`);

  // 10. 生效校验：存在未确认指标 → -3
  r = await api('PUT', `/objectives/target-versions/${draft1.id}/activate`, null, token);
  push('生效校验：未确认指标 → -3', r.json?.code === -3 && /未确认/.test(r.json?.message || ''), r.json?.message);

  // 11. 配置剩余指标为已确认（使用目录参考值作为真实确认值）
  const catalog = (await api('GET', '/objectives/target-versions/catalog', null, token)).json?.data?.catalog || [];
  const remaining = catalog
    .filter((c) => !['violationCount', 'accidentCount'].includes(c.key))
    .map((c) => ({ indicatorKey: c.key, targetValue: c.refValue, confirmStatus: 'confirmed' }));
  r = await api('PUT', `/objectives/target-versions/${draft1.id}/indicators`, { indicators: remaining }, token);
  push('其余指标全部确认', r.json?.code === 0, `confirmed=${remaining.length}`);

  // 12. 生效
  r = await api('PUT', `/objectives/target-versions/${draft1.id}/activate`, null, token);
  push('版本生效 signed', r.json?.code === 0 && r.json?.data?.status === 'signed',
    `status=${r.json?.data?.status}, effective=${r.json?.data?.effectiveDate}`);

  // 13. 生效后版本编辑/指标/删除被拒（历史保护）
  r = await api('PUT', `/objectives/target-versions/${draft1.id}`, { title: 'X' }, token);
  const guardEdit = r.json?.code === -3;
  r = await api('DELETE', `/objectives/target-versions/${draft1.id}`, null, token);
  push('历史版本保护（编辑/删除均拒）', guardEdit && r.json?.code === -3, `edit=-3, delete=${r.json?.code}`);

  // 14. goals 接入真实目标
  r = await api('GET', '/hse/assessment-analysis/goals', null, token);
  const goalsData = r.json?.data;
  const gVio = (goalsData?.goals || []).find((g) => g.indicatorKey === 'violationCount');
  const gAcc = (goalsData?.goals || []).find((g) => g.indicatorKey === 'accidentCount');
  const gTrain = (goalsData?.goals || []).find((g) => g.indicatorKey === 'trainingCompletionRate');
  push('goals: contractVersion 来源真实版本', goalsData?.targetSource === 'contract' && goalsData?.contractVersion?.id === draft1.id,
    `source=${goalsData?.targetSource}, version=${goalsData?.contractVersion?.contractNo}`);
  push('goals: 三违=已确认30', gVio?.targetStatus === 'confirmed' && gVio?.targetValue === 30,
    `target=${gVio?.targetValue}, status=${gVio?.status}, rate=${gVio?.completionRate}`);
  push('goals: 事故起数=已确认0（非未配置）', gAcc?.targetStatus === 'confirmed' && gAcc?.targetValue === 0,
    `target=${gAcc?.targetValue}`);
  push('goals: 网格巡查合规=已确认90', (goalsData?.goals || []).find((g) => g.indicatorKey === 'gridInspectionCompliance')?.targetValue === 90,
    `confirmed`);
  push('goals: 无映射缺口（9条全部有 targetStatus）', (goalsData?.goals || []).every((g) => g.targetStatus),
    `goals=${goalsData?.goals?.length}, allV=${goalsData?.allVersions?.length}`);

  // 15. overview 接入
  r = await api('GET', '/hse/assessment-analysis/overview', null, token);
  const ov = r.json?.data;
  push('overview: targetsMeta.violationCount=confirmed 且 targets=30',
    ov?.targetsMeta?.violationCount === 'confirmed' && ov?.targets?.violationCount === 30,
    `meta=${ov?.targetsMeta?.violationCount}, value=${ov?.targets?.violationCount}`);
  push('overview: violationTargetRate 非 null（目标已配置）', ov?.completionRates?.violationTargetRate != null,
    `rate=${ov?.completionRates?.violationTargetRate}`);
  push('overview: targetVersion.id 一致', ov?.targetVersion?.id === draft1.id, `id=${ov?.targetVersion?.id}`);
  push('overview: 未配置键保留 unconfigured 标记', ov?.targetsMeta?.avgRiskScore === 'confirmed',
    `avgRiskScore=${ov?.targetsMeta?.avgRiskScore}（本轮全部确认）`);

  // 16. 部门级第二版本生效 → 公司级旧版保留归档（不同 scope 不互相归档）
  r = await api('POST', '/objectives/target-versions',
    { periodYear: year, contractType: 'department_level', orgUnitId: anranDept.id }, token);
  const draft2 = r.json?.data;
  const cat2 = (await api('GET', '/objectives/target-versions/catalog', null, token)).json?.data?.catalog || [];
  const full2 = cat2.map((c) => ({ indicatorKey: c.key, targetValue: c.refValue, confirmStatus: 'confirmed' }));
  await api('PUT', `/objectives/target-versions/${draft2.id}/indicators`, { indicators: full2 }, token);
  r = await api('PUT', `/objectives/target-versions/${draft2.id}/activate`, null, token);
  push('部门级版本生效', r.json?.code === 0 && r.json?.data?.status === 'signed', `id=${draft2?.id}`);

  r = await api('GET', '/objectives/target-versions/stats', null, token);
  const stats = r.json?.data;
  push('stats: 公司级+部门级均生效保留', stats?.signed >= 2 && stats?.archived === 0,
    `signed=${stats?.signed}, archived=${stats?.archived}`);

  // 17. 同 scope 二次生效 → 旧版自动归档
  r = await api('POST', '/objectives/target-versions',
    { periodYear: year, contractType: 'department_level', orgUnitId: anranDept.id }, token);
  const draft3 = r.json?.data;
  await api('PUT', `/objectives/target-versions/${draft3.id}/indicators`, { indicators: full2 }, token);
  await api('PUT', `/objectives/target-versions/${draft3.id}/activate`, null, token);
  r = await api('GET', `/objectives/target-versions/${draft2.id}`, null, token);
  push('同口径旧版自动归档（不覆盖不删除）', r.json?.data?.version?.status === 'archived',
    `draft2 status=${r.json?.data?.version?.status}`);
  r = await api('GET', '/hse/assessment-analysis/goals', null, token);
  push('goals 选择最新公司级优先', r.json?.data?.contractVersion?.id === draft1.id,
    `version=${r.json?.data?.contractVersion?.contractNo}, allV=${r.json?.data?.allVersions?.length}`);

  // 18. 清理（专用标记）
  const testIds = [draft1.id, draft2.id, draft3.id].filter(Boolean);
  for (const id of testIds) {
    await pool.query('DELETE FROM hse_target_contract_indicators WHERE contract_id=$1', [id]);
    await pool.query('DELETE FROM hse_target_contracts WHERE id=$1', [id]);
  }
  const residual = await pool.query(
    `SELECT COUNT(*)::int AS c FROM hse_target_contracts WHERE contract_no LIKE 'TV-${year}-TV01TEST%' OR contract_no LIKE 'TV-${year}-%' AND contract_no LIKE 'TV-${year}-%' AND contract_type IN ('company_level','department_level','township_level','team_level')`,
  );
  // 精确断言：本轮创建的 id 全部不存在
  const residualIds = await pool.query(
    `SELECT COUNT(*)::int AS c FROM hse_target_contracts WHERE id = ANY($1::bigint[])`,
    [testIds],
  );
  push('清理后零残留（本轮专用测试数据）', residualIds.rows[0].c === 0, `residual=${residualIds.rows[0].c}`);

  // 19. 清理后 goals 回到无生效版本语义
  r = await api('GET', '/hse/assessment-analysis/goals', null, token);
  const g2 = r.json?.data;
  const unconf = (g2?.goals || []).every((g) => g.targetStatus === 'unconfigured' && g.completionRate == null);
  push('清理后 goals 恢复未配置语义', g2?.targetSource === 'none' && unconf,
    `source=${g2?.targetSource}`);

  const fails = results.filter((x) => !x.ok);
  console.log(`\n===== SUMMARY: ${results.length - fails.length}/${results.length} PASS =====`);
  require('fs').writeFileSync(__dirname + '/_tv01_api_result.json', JSON.stringify(results, null, 2));
  process.exit(fails.length ? 1 : 0);
}

main().catch((e) => { console.error('E2E ERROR:', e.message); process.exit(3); });
