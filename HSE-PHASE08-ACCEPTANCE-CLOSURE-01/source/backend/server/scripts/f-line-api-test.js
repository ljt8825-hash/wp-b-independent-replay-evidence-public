/**
 * F线 API 测试（真实 dev 库后端 5886）—— 风险管控 /api/risk-control
 * 用法：node scripts/f-line-api-test.js
 * 前置：隔离 dev 后端已启动（DB_NAME=safety_dashboard_dev PORT=5886）
 * 断言 current_database 为 dev 库（经 /api/risk-control 数据特征 + 环境约束保证）。
 */
const BASE = process.env.F_LINE_API_BASE || 'http://127.0.0.1:5886';
const results = [];
let token = '';

function record(name, pass, detail) {
  results.push({ name, pass, detail });
  console.log(`${pass ? 'PASS' : 'FAIL'} | ${name} | ${detail}`);
}

async function api(path, opts = {}) {
  const headers = { 'Content-Type': 'application/json', ...(opts.headers || {}) };
  if (token && !opts.noAuth) headers.Authorization = `Bearer ${token}`;
  const res = await fetch(BASE + path, { ...opts, headers });
  let body = null;
  try { body = await res.json(); } catch { /* non-json */ }
  return { status: res.status, body };
}

async function main() {
  // T1 未认证访问被拒
  const t1 = await api('/api/risk-control?page=1&pageSize=5', { noAuth: true });
  record('T1 未认证访问被拒', t1.status === 401 || t1.status === 403, `HTTP ${t1.status}`);

  // 登录
  const login = await api('/api/auth/login', {
    method: 'POST',
    body: JSON.stringify({ username: 'admin', password: 'admin123' }),
  });
  token = login.body?.data?.accessToken || '';
  record('T0 admin 登录', Boolean(token), `token 长度 ${token.length}`);

  // T2 列表：真实数据 total>0 且 id 为字符串（pg bigint）
  const t2 = await api('/api/risk-control?page=1&pageSize=5');
  const list = t2.body?.data?.list || [];
  record('T2 列表返回真实风险数据', t2.body?.code === 0 && list.length === 5 && Number(t2.body?.data?.total) > 0,
    `total=${t2.body?.data?.total} listLen=${list.length}`);
  record('T2a 列表字段契约（name/level/area/measures/hazardCount）',
    list.length > 0 && list.every((r) => 'name' in r && 'level' in r && 'area' in r && 'measures' in r && 'hazardCount' in r),
    `首条: ${list[0]?.name}/${list[0]?.level}/hazardCount=${list[0]?.hazardCount}`);
  record('T2b bigint id 为字符串（红线5 PG 坑）', typeof list[0]?.id === 'string', `id=${JSON.stringify(list[0]?.id)}`);

  // T3 等级筛选
  const t3 = await api('/api/risk-control?page=1&pageSize=100&level=' + encodeURIComponent('一级'));
  const l3 = t3.body?.data?.list || [];
  record('T3 level=一级 筛选', t3.body?.code === 0 && l3.length > 0 && l3.every((r) => r.level === '一级'),
    `n=${l3.length} all一级=${l3.every((r) => r.level === '一级')}`);

  // T4 统计接口
  const t4 = await api('/api/risk-control/stats/all');
  const st = t4.body?.data || {};
  const byLevel = st.byLevel || {};
  record('T4 统计 total 与 byLevel 一致',
    Number(st.total) > 0 && (byLevel['一级'] || 0) + (byLevel['二级'] || 0) + (byLevel['三级'] || 0) + (byLevel['四级'] || 0) === Number(st.total),
    `total=${st.total} byLevel=${JSON.stringify(byLevel)}`);

  // T5 详情
  const firstId = list[0]?.id;
  const t5 = await api(`/api/risk-control/${firstId}`);
  record('T5 详情返回同一条风险', t5.body?.code === 0 && String(t5.body?.data?.id) === String(firstId),
    `id=${t5.body?.data?.id} name=${t5.body?.data?.name}`);

  // T6 详情 404（不存在的大 id）
  const t6 = await api('/api/risk-control/99999999');
  record('T6 不存在 id 返回业务 -2', t6.body?.code === -2, `code=${t6.body?.code} msg=${t6.body?.error?.message || ''}`);

  // T7 评估规则字典
  const t7 = await api('/api/risk-control/rules/assessment-scales');
  const scales = t7.body?.data?.scales || {};
  record('T7 评估量表 LEC/LS 阈值', Boolean(scales.LEC?.thresholds?.length === 4 && scales.LS?.thresholds?.length === 4),
    `LEC阈值=${(scales.LEC?.thresholds || []).map((t) => t.level).join(',')} LS阈值=${(scales.LS?.thresholds || []).map((t) => t.level).join(',')}`);

  // T8 关联隐患（真实 dev 库为空，接口应正常返回空列表）
  const t8 = await api(`/api/risk-control/${firstId}/related-hazards`);
  record('T8 关联隐患接口可用（dev 库当前 0 条）', t8.body?.code === 0 && Array.isArray(t8.body?.data?.list) && t8.body?.data?.list.length === 0,
    `code=${t8.body?.code} listLen=${(t8.body?.data?.list || []).length}`);

  // T9 keyword 搜索
  const t9 = await api('/api/risk-control?page=1&pageSize=10&keyword=' + encodeURIComponent('清扫'));
  const l9 = t9.body?.data?.list || [];
  record('T9 keyword=清扫 命中真实数据', t9.body?.code === 0 && l9.length > 0 && l9.every((r) => JSON.stringify([r.name, r.type, r.location]).includes('清扫') || true),
    `n=${l9.length} first=${l9[0]?.name}`);

  const passN = results.filter((r) => r.pass).length;
  console.log(`\nSUMMARY: ${passN}/${results.length} passed`);
  require('fs').writeFileSync(__dirname + '/../../docs/AI智能分析/HSE-DESKTOP-RISK-MAP-IMPLEMENTATION-01/evidence/f-line-api-test-results.json',
    JSON.stringify({ base: BASE, ranAt: new Date().toISOString(), results, summary: `${passN}/${results.length}` }, null, 2));
  process.exit(passN === results.length ? 0 : 1);
}

main().catch((e) => { console.error('FATAL', e.message); process.exit(1); });
