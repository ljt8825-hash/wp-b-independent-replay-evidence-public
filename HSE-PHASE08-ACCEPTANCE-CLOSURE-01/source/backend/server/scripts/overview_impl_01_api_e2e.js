/**
 * 安全总览聚合 — API 端到端验证（HSE-SAFETY-OVERVIEW-REAL-IMPLEMENTATION-01）
 * 前置：隔离 dev 后端 5882（DB_NAME=safety_dashboard_dev 注入）。
 * 断言：
 *   1. current_database() = safety_dashboard_dev（只读探针）；
 *   2. /api/hse/safety-overview/summary 真实数据与库内实测一致（119/2534/56/5/2081）；
 *   3. 域状态语义（ok/未配置）；未配置目标不伪造值；
 *   4. month 参数行为；鉴权（无 token 401）；
 *   5. 与探针实测组织结构一致（company=1 + E2E 残留按真实数据展示）。
 * 产物：_ov01_api_result.json
 */
/* eslint-disable no-console */
const fs = require('fs');
const http = require('http');

process.env.DB_NAME = 'safety_dashboard_dev';
const { pool, testConnection } = require('../config/db');

const BASE = 'http://127.0.0.1:5882';
const results = [];
function step(name, pass, detail) {
  results.push({ name, pass, detail });
  console.log(`${pass ? 'PASS' : 'FAIL'} | ${name} | ${detail}`);
}

function req(path, { method = 'GET', token, body } = {}) {
  return new Promise((resolve, reject) => {
    const data = body ? JSON.stringify(body) : null;
    const r = http.request(
      `${BASE}${path}`,
      {
        method,
        headers: {
          'Content-Type': 'application/json',
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
          ...(data ? { 'Content-Length': Buffer.byteLength(data) } : {}),
        },
      },
      (res) => {
        let buf = '';
        res.on('data', (c) => (buf += c));
        res.on('end', () => {
          try {
            resolve({ status: res.statusCode, json: JSON.parse(buf) });
          } catch {
            resolve({ status: res.statusCode, json: null, raw: buf.slice(0, 200) });
          }
        });
      },
    );
    r.on('error', reject);
    r.setTimeout(20000, () => reject(new Error('timeout')));
    if (data) r.write(data);
    r.end();
  });
}

async function main() {
  // 1. dev 库断言（只读）
  await testConnection();
  const db = (await pool.query('SELECT current_database() AS db')).rows[0].db;
  step('dev库断言 current_database()', db === 'safety_dashboard_dev', `db=${db}`);

  // 2. 库内实测基准值（与探针口径一致）
  const base = {};
  base.hazards = parseInt((await pool.query('SELECT COUNT(*) n FROM hazards WHERE is_deleted=false')).rows[0].n);
  base.violations = parseInt((await pool.query('SELECT COUNT(*) n FROM violation_records WHERE is_deleted=false')).rows[0].n);
  base.accidents = parseInt((await pool.query('SELECT COUNT(*) n FROM accidents WHERE is_deleted=false')).rows[0].n);
  base.training = parseInt((await pool.query('SELECT COUNT(*) n FROM training_records WHERE is_deleted=false')).rows[0].n);
  base.inspection = parseInt((await pool.query('SELECT COUNT(*) n FROM grid_inspection_records')).rows[0].n);
  base.orgCompany = parseInt((await pool.query("SELECT COUNT(*) n FROM hse_org_unit WHERE is_deleted=false AND org_type='company'")).rows[0].n);

  // 3. 登录
  const login = await req('/api/auth/login', { method: 'POST', body: { username: 'admin', password: 'admin123' } });
  const token = login.json?.data?.token || login.json?.data?.accessToken || login.json?.token;
  step('登录 admin', Boolean(token), `status=${login.status}`);

  // 4. 无 token → 拒绝（requireRole 保护）
  const noauth = await req('/api/hse/safety-overview/summary');
  step('未鉴权请求被拒绝', noauth.status === 401 || (noauth.json && noauth.json.success === false), `status=${noauth.status}`);

  // 5. 汇总接口
  const r = await req('/api/hse/safety-overview/summary', { token });
  step('summary HTTP 200 + code 0', r.status === 200 && r.json?.code === 0, `status=${r.status} code=${r.json?.code}`);
  const d = r.json?.data;
  if (!d) throw new Error('summary 无数据');

  step('meta.period/scope', d.meta?.period?.year && d.meta?.scope === 'company', `label=${d.meta?.period?.label}`);

  // 6. 真实数据一致性（总览 vs 库内实测，防伪造口径）
  const hz = d.domains.hazard;
  step('隐患域=库内实测', hz.status === 'ok' && hz.cumulative.total === base.hazards, `total=${hz.cumulative?.total} expected=${base.hazards}`);
  const vl = d.domains.violation;
  step('三违域=库内实测(活表)', vl.status === 'ok' && vl.cumulative.total === base.violations, `total=${vl.cumulative?.total} expected=${base.violations}`);
  const ac = d.domains.accident;
  step('事故域=库内实测', ac.status === 'ok' && ac.cumulative.total === base.accidents, `total=${ac.cumulative?.total} expected=${base.accidents}`);
  const tr = d.domains.training;
  step('培训域=库内实测', tr.status === 'ok' && tr.cumulative.recordTotal === base.training, `records=${tr.cumulative?.recordTotal} expected=${base.training}`);
  const ins = d.domains.inspection;
  step('检查域=库内实测', ins.status === 'ok' && ins.cumulative.total === base.inspection, `total=${ins.cumulative?.total} expected=${base.inspection}`);
  const og = d.domains.org;
  step('组织域 company 计数', og.status === 'ok' && og.counts.company === base.orgCompany, `counts=${JSON.stringify(og.counts)}`);

  // 7. 语义断言
  step('integrity 全域 ok（隔离 dev 全表就绪）', d.integrity.domainsOk === 9 && d.integrity.domainsError === 0, JSON.stringify(d.integrity));
  const tg = d.domains.targets;
  step('目标域语义（configured/unconfigured 显式）', tg.status === 'ok' && ['configured', 'unconfigured'].includes(tg.targetStatus), `targetStatus=${tg.targetStatus} indicators=${tg.indicators?.length}`);
  if (tg.targetStatus === 'unconfigured') {
    step('未配置目标不伪造值', tg.version === null && tg.indicators.length === 0, 'version=null indicators=[]');
  } else {
    const bad = tg.indicators.some((i) => i.targetValue == null);
    step('已配置目标值非空', !bad, `indicators=${tg.indicators.length}`);
  }

  // 8. month 参数
  const rm = await req('/api/hse/safety-overview/summary?year=2026&month=11', { token });
  step('month=11 生效', rm.json?.code === 0 && rm.json.data.meta.period.label === '2026年11月', `label=${rm.json?.data?.meta?.period?.label} hazardPeriod=${rm.json?.data?.domains?.hazard?.period?.count}`);
  const bad = await req('/api/hse/safety-overview/summary?year=2026&month=13', { token });
  step('month=13 拒绝 err(-2)', bad.json?.code === -2, `code=${bad.json?.code}`);

  const pass = results.filter((x) => x.pass).length;
  console.log(`\nSUMMARY: ${pass}/${results.length} PASS`);
  fs.writeFileSync(__dirname + '/_ov01_api_result.json', JSON.stringify({ summary: `${pass}/${results.length}`, results }, null, 2));
  await pool.end();
  process.exit(pass === results.length ? 0 : 1);
}

main().catch((e) => {
  console.error('E2E FAILED:', e.message);
  process.exit(1);
});
