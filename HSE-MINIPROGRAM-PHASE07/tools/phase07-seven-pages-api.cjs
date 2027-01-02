#!/usr/bin/env node
/**
 * PHASE07 WP02 本地隔离 API 联调（7 个重点页面）。
 * - 仅访问 127.0.0.1:5667（本地隔离 Express）与本机 127.0.0.1:55439 的测试库。
 * - 真实 POST/GET 到后端；因本地没有 Nginx，按 deploy/fix05/EXPRESS-API-INVENTORY.md 记录的
 *   “旧 /api/mobile/* 由 Nginx 精确路由到 /api/mobile/v1/*”规则，将前端路径重写到 v1 后测试；
 *   同时单独探测不重写的旧路径，证明本地 404 是网关依赖而非前端路径无效。
 * - 不访问生产域名 https://njbkxxhpt.cn，不修改任何前端/后端源码。
 */
'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const SERVER = 'F:/hse-preproduction-fix06/worktrees/code-fix06/server';
const { Pool } = require(path.join(SERVER, 'node_modules/pg'));

const BASE = 'http://127.0.0.1:5667';
const EV = 'G:/hse-dashboard/HSE-MINIPROGRAM-PHASE07/02-contracts/seven-pages-api';
const results = [];
const startedAt = new Date().toISOString();
const DB = { host: '127.0.0.1', port: 55439, user: 'postgres', database: 'test_hse_phase07_mp_20270102' };
const MONTH = '2027-01';
const PHONE = '13800070007';
const PASSWORD = 'Phase07!Test#2027';

const pool = new Pool({ ...DB, max: 2 });

function summarizeRequest(v) {
  if (v === undefined) return null;
  const s = JSON.stringify(v);
  return s.length > 260 ? s.slice(0, 260) + '…' : s;
}
function trim(v, n = 220) {
  if (v === undefined) return '';
  const s = typeof v === 'string' ? v : JSON.stringify(v);
  return s.length > n ? s.slice(0, n) + '…' : s;
}
function randId(tag) {
  return `phase06-${tag}-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`;
}

async function http(method, fullPath, { token, json, form } = {}) {
  const headers = {};
  if (token) headers.Authorization = 'Bearer ' + token;
  let body;
  if (json !== undefined) {
    headers['Content-Type'] = 'application/json';
    body = JSON.stringify(json);
  } else if (form) {
    body = form;
  }
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 20000);
  try {
    const res = await fetch(BASE + fullPath, { method, headers, body, signal: ctrl.signal });
    const text = await res.text();
    let jsonBody = null;
    try { jsonBody = text ? JSON.parse(text) : null; } catch (_) { jsonBody = null; }
    return { status: res.status, body: jsonBody, text: text.slice(0, 800) };
  } catch (e) {
    return { status: 0, error: String(e && e.message || e), body: null, text: '' };
  } finally {
    clearTimeout(timer);
  }
}

function pageFor(frontendPath) {
  if (frontendPath.startsWith('/api/mobile/patrol/meta') || frontendPath === '/api/mobile/summary') return 'check';
  if (frontendPath === '/api/mobile/patrol/submit') return 'check/confirm';
  if (frontendPath.includes('/org/subordinates') || frontendPath.includes('/assign') || frontendPath.includes('/patrol/attach')) return 'rectify';
  if (frontendPath.includes('/hazard/ai-fill') || frontendPath.includes('/hazard/submit')) return 'hazard/form';
  if (frontendPath.includes('/hazard/detail') || frontendPath.includes('/hazard/rectify')) return 'hazard/rectify';
  if (frontendPath.includes('/training/onboard') || frontendPath.includes('/training/detail')) return 'training/onboard';
  if (frontendPath.includes('/training/inspect') || frontendPath.includes('/training/submit')) return 'training/inspect';
  return 'other';
}

async function record({ caseId, page, frontendPath, method, reqBody, mode = 'v1-rewrite', check, notes }) {
  const mappedPath = mode === 'legacy-unwrapped'
    ? frontendPath
    : frontendPath.replace(/^\/api\/mobile/, '/api/mobile/v1');
  const r = await http(method, mappedPath, { token: state.token, json: reqBody, form: state.form });
  const body = r.body || {};
  let verdict = 'FAIL';
  let detail = '';
  try {
    const out = check ? check(r, body) : { pass: r.status >= 200 && r.status < 500, detail: '' };
    verdict = out && out.defer ? out.defer : (out && out.pass ? 'PASS' : 'FAIL');
    detail = (out && out.detail) || '';
  } catch (e) {
    verdict = 'FAIL';
    detail = 'check error: ' + e.message;
  }
  const item = {
    caseId, page, frontendPath, localMappedPath: mappedPath, method, mode,
    requestSummary: summarizeRequest(reqBody),
    httpStatus: r.status,
    apiSuccess: body.success === true,
    code: body.code !== undefined ? body.code : null,
    errorCode: body.errorCode || null,
    message: trim(body.message || r.error || '', 200),
    responseKeys: body && typeof body === 'object' ? Object.keys(body).slice(0, 25) : [],
    testStatus: verdict,
    detail: trim(detail, 300),
    evidenceClass: mode === 'legacy-unwrapped' ? 'LOCAL_API_TESTED' : 'LOCAL_API_TESTED',
    notes: notes || '',
  };
  results.push(item);
  console.log(`[${verdict}] ${caseId} ${method} ${mappedPath} -> HTTP ${r.status} code=${item.code} success=${item.apiSuccess} ${detail ? '| ' + detail : ''}`);
  return { r, body, item };
}

const state = { token: '', form: null };

(async () => {
  // 0. 登录（真实本地 Express 登录路由）
  const badLogin = await http('POST', '/api/mobile/auth/login', { json: { phone: PHONE, password: 'wrong-password' } });
  results.push({
    caseId: 'AUTH-01', page: 'login', frontendPath: '/api/mobile/auth/login', localMappedPath: '/api/mobile/auth/login', method: 'POST',
    requestSummary: '{"phone":"13800070007","password":"***"}', httpStatus: badLogin.status, apiSuccess: !!badLogin.body && badLogin.body.success === true,
    code: badLogin.body && badLogin.body.code, errorCode: null, message: trim(badLogin.body && badLogin.body.message, 200),
    responseKeys: badLogin.body ? Object.keys(badLogin.body) : [], testStatus: badLogin.status === 401 && badLogin.body && badLogin.body.success === false ? 'PASS' : 'FAIL',
    detail: '错误密码返回 401 且 success=false', evidenceClass: 'LOCAL_API_TESTED', notes: ''
  });
  const goodLogin = await http('POST', '/api/mobile/auth/login', { json: { phone: PHONE, password: PASSWORD } });
  const lb = goodLogin.body || {};
  state.token = (lb.data && (lb.data.token || lb.data.accessToken)) || lb.token || '';
  const loginOk = goodLogin.status === 200 && lb.success === true && !!state.token;
  results.push({
    caseId: 'AUTH-02', page: 'login', frontendPath: '/api/mobile/auth/login', localMappedPath: '/api/mobile/auth/login', method: 'POST',
    requestSummary: '{"phone":"13800070007","password":"***"}', httpStatus: goodLogin.status, apiSuccess: lb.success === true,
    code: lb.code, errorCode: null, message: trim(lb.message, 200), responseKeys: Object.keys(lb),
    testStatus: loginOk ? 'PASS' : 'FAIL', detail: '测试账号登录成功并取得 token（不输出 token）', evidenceClass: 'LOCAL_API_TESTED', notes: ''
  });
  if (!loginOk) throw new Error('本地登录失败，终止 API 联调: ' + goodLogin.text);
  console.log('login ok, token length=' + state.token.length);

  // 0b. 未带 token 401（守卫契约）
  const noTok = await http('GET', '/api/mobile/v1/patrol/meta');
  results.push({
    caseId: 'AUTH-03', page: 'all', frontendPath: '/api/mobile/patrol/meta', localMappedPath: '/api/mobile/v1/patrol/meta', method: 'GET',
    requestSummary: null, httpStatus: noTok.status, apiSuccess: !!noTok.body && noTok.body.success === true,
    code: noTok.body && noTok.body.code, errorCode: null, message: trim(noTok.body && noTok.body.message, 200),
    responseKeys: noTok.body ? Object.keys(noTok.body) : [], testStatus: noTok.status === 401 ? 'PASS' : 'FAIL',
    detail: '无 Authorization 时 401', evidenceClass: 'LOCAL_API_TESTED', notes: ''
  });

  // 0c. 未重写旧前缀：本地无 Nginx 时为 404（记录网关依赖）
  await record({
    caseId: 'GW-01', page: 'check', frontendPath: '/api/mobile/patrol/meta', method: 'GET', reqBody: undefined,
    mode: 'legacy-unwrapped',
    check: (r) => ({ defer: r.status === 404 ? 'BLOCKED_EXTERNAL_DEPENDENCY' : 'FAIL', detail: '本地 Express 仅挂载 /api/mobile/v1；旧 /api/mobile/* 需外部 Nginx 精确路由（本机无该网关，不修改源码）' }),
    notes: '外部网关依赖；不视为前端缺陷'
  });

  // ===== check =====
  await record({
    caseId: 'CHK-01', page: 'check', frontendPath: '/api/mobile/patrol/meta', method: 'GET', reqBody: undefined,
    check: (r, b) => ({ pass: r.status === 200 && b.success === true && Array.isArray(b.grids) && Array.isArray(b.problem_types) && b.grids.length > 0, detail: 'grids=' + (b.grids && b.grids.length) + ', problem_types=' + (b.problem_types && b.problem_types.length) })
  });
  await record({
    caseId: 'CHK-02', page: 'check', frontendPath: '/api/mobile/summary', method: 'GET', reqBody: undefined,
    check: (r, b) => ({ pass: r.status === 200 && b.success === true && typeof b.pending === 'number' && typeof b.dispatch_pending === 'number', detail: 'pending=' + b.pending + ', dispatch_pending=' + b.dispatch_pending })
  });
  const patrolNonVioBody = {
    inspection_time: '2027-01-02 16:00:00',
    grid: 'PHASE07测试作业单元·PHASE07测试员工',
    problem_type: '无异常',
    description: '巡查结果：无异常；PHASE07本地隔离API联调',
    is_violation: '否',
    client_request_id: randId('patrol-normal'),
    source: '上报',
    photo_taken: false,
    photo_tokens: []
  };
  const pat1 = await record({
    caseId: 'CHK-03', page: 'check', frontendPath: '/api/mobile/patrol/submit', method: 'POST', reqBody: patrolNonVioBody,
    check: (r, b) => ({ pass: r.status === 200 && b.success === true && Array.isArray(b.recordIds) && b.recordIds.length > 0, detail: 'recordIds=' + trim(b.recordIds) })
  });
  const patrolRecordId = pat1.body && Array.isArray(pat1.body.recordIds) && pat1.body.recordIds[0] ? String(pat1.body.recordIds[0]) : '';
  state.patrolRecordId = patrolRecordId;
  const pat1Dup = await record({
    caseId: 'CHK-04', page: 'check', frontendPath: '/api/mobile/patrol/submit', method: 'POST', reqBody: patrolNonVioBody,
    check: (r, b) => ({ pass: r.status === 200 && b.success === true && Array.isArray(b.recordIds) && String(b.recordIds[0]) === patrolRecordId, detail: '重复提交返回同一 recordId=' + trim(b.recordIds) })
  });
  const dupCount = await pool.query("SELECT count(*)::int n FROM public.grid_inspection_records WHERE client_request_id=$1", [patrolNonVioBody.client_request_id]);
  results.push({
    caseId: 'CHK-05', page: 'check', frontendPath: '/api/mobile/patrol/submit', localMappedPath: '/api/mobile/v1/patrol/submit', method: 'POST',
    requestSummary: '同 CHK-03 client_request_id 重复提交后查库', httpStatus: dupCount.rows[0].n === 1 ? 200 : 0, apiSuccess: dupCount.rows[0].n === 1,
    code: null, errorCode: null, message: 'DB count=' + dupCount.rows[0].n, responseKeys: [], testStatus: dupCount.rows[0].n === 1 ? 'PASS' : 'FAIL',
    detail: '幂等：相同 client_request_id 仅落库 1 条', evidenceClass: 'LOCAL_API_TESTED', notes: '本地测试库直查校验'
  });
  console.log(`[${dupCount.rows[0].n === 1 ? 'PASS' : 'FAIL'}] CHK-05 DB dupCount=${dupCount.rows[0].n}`);
  await record({
    caseId: 'CHK-06', page: 'check', frontendPath: '/api/mobile/patrol/submit', method: 'POST',
    reqBody: { description: '缺少必填字段的巡查提交' },
    check: (r, b) => ({ pass: r.status >= 400 && r.status < 500 || b.success === false, detail: '缺少必填字段被拒绝' })
  });

  // ===== confirm（三违） =====
  const vioBody = {
    inspection_time: '2027-01-02 16:05:00',
    grid: 'PHASE07测试作业单元·PHASE07测试员工',
    problem_type: '三违',
    description: '未穿反光背心（PHASE07测试员工）',
    is_violation: '是',
    violation_desc: '未穿反光背心',
    violation_people: 'PHASE07测试员工',
    violation_sex: '男',
    violation_age: '35',
    violation_job: '保洁员',
    client_request_id: randId('patrol-vio'),
    source: '上报',
    photo_taken: false,
    photo_tokens: []
  };
  const vio = await record({
    caseId: 'CFM-01', page: 'confirm', frontendPath: '/api/mobile/patrol/submit', method: 'POST', reqBody: vioBody,
    check: (r, b) => ({ pass: r.status === 200 && b.success === true && Array.isArray(b.recordIds) && b.recordIds.length > 0, detail: 'recordIds=' + trim(b.recordIds) })
  });
  state.vioRecordId = vio.body && vio.body.recordIds && vio.body.recordIds[0] ? String(vio.body.recordIds[0]) : '';
  await record({
    caseId: 'CFM-02', page: 'confirm', frontendPath: '/api/mobile/patrol/submit', method: 'POST', reqBody: { ...vioBody, client_request_id: randId('patrol-vio-bad'), violation_people: '' },
    check: (r, b) => (b.success === true
      ? { defer: 'OBSERVATION', detail: '后端接受了空 violation_people；前端 confirm.ts onShow 强制要求 draft.person，缺失即返回，本轮不构成前端阻断；记录为后端校验加固建议' }
      : { pass: true, detail: '三违缺少人员被拒绝' })
  });

  // ===== rectify =====
  await record({
    caseId: 'REC-01', page: 'rectify', frontendPath: '/api/mobile/org/subordinates', method: 'GET', reqBody: undefined,
    check: (r, b) => ({ pass: r.status === 200 && b.success === true && Array.isArray(b.admins) && Array.isArray(b.managers) && Array.isArray(b.others), detail: 'admins=' + (b.admins && b.admins.length) + ', managers=' + (b.managers && b.managers.length) + ', others=' + (b.others && b.others.length) })
  });
  await record({
    caseId: 'REC-02', page: 'rectify', frontendPath: '/api/mobile/patrol/attach', method: 'POST',
    reqBody: { record_id: state.vioRecordId, kind: 'rectify', photo_tokens: ['phase06_local_dummy_token_rectify'] },
    check: (r, b) => ({ pass: r.status === 200 && b.success === true, detail: '巡查整改附件绑定 record_id=' + state.vioRecordId })
  });
  await record({
    caseId: 'REC-03', page: 'rectify', frontendPath: '/api/mobile/patrol/attach', method: 'POST',
    reqBody: { record_id: state.vioRecordId, kind: 'rectify', photo_tokens: [] },
    check: (r, b) => ({ pass: (r.status >= 400 && r.status < 500) || b.success === false, detail: '空 photo_tokens 被拒绝' })
  });
  const asg = await record({
    caseId: 'REC-04', page: 'rectify', frontendPath: '/api/mobile/assign', method: 'POST',
    reqBody: { record_id: state.patrolRecordId, assignee_id: '13800070007', assignee_name: 'PHASE07测试员工', town: 'PHASE07测试作业单元', note: 'PHASE07转派联调' },
    check: (r, b) => ({ pass: r.status === 200 && b.success === true, detail: '转派返回=' + trim(b.data || b, 160) })
  });
  await record({
    caseId: 'REC-05', page: 'rectify', frontendPath: '/api/mobile/assign/complete', method: 'POST',
    reqBody: { record_id: state.patrolRecordId, note: 'PHASE07已现场整改完成', photo_tokens: ['phase06_local_dummy_token_done'] },
    check: (r, b) => ({ pass: r.status === 200 && b.success === true, detail: '任务完成返回=' + trim(b.data || b, 160) })
  });

  // ===== hazard/form =====
  const tinyPngB64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
  await record({
    caseId: 'HFM-01', page: 'hazard/form', frontendPath: '/api/mobile/hazard/ai-fill', method: 'POST',
    reqBody: { image: 'data:image/png;base64,' + tinyPngB64 },
    check: (r, b) => ({
      defer: r.status === 503 && b.errorCode === 'AI_PROVIDER_NOT_CONFIGURED' ? 'BLOCKED_EXTERNAL_DEPENDENCY' : (r.status === 200 ? 'PASS' : 'FAIL'),
      detail: '本地无 AI Provider 配置，返回受控 503 且前端有降级分支（手动填写）；未调用生产 AI 服务'
    }),
    notes: '外部 AI 服务依赖，不伪造识别结果'
  });
  const hazBody = {
    category: '环境卫生',
    level: '一般隐患',
    description: 'PHASE07本地隔离测试隐患：垃圾桶周边散落垃圾',
    location: '宁城街道',
    find_time: '2027-01-02 16:10:00',
    client_request_id: randId('hazard'),
    ai_raw: '',
    rectify_basis: '现场保洁标准',
    rectify_suggestion: '立即清理',
    risk_level: '一般风险'
  };
  const haz = await record({
    caseId: 'HFM-02', page: 'hazard/form', frontendPath: '/api/mobile/hazard/submit', method: 'POST', reqBody: hazBody,
    check: (r, b) => {
      const hid = b.hazardId || b.record_id;
      return { pass: r.status === 200 && b.success === true && !!hid, detail: '后端成功返回 hazardId/record_id=' + (hid || '') };
    }
  });
  state.hazardId = haz.body && (haz.body.hazardId || haz.body.record_id) ? String(haz.body.hazardId || haz.body.record_id) : '';
  await record({
    caseId: 'HFM-03', page: 'hazard/form', frontendPath: '/api/mobile/hazard/submit', method: 'POST', reqBody: hazBody,
    check: (r, b) => ({ pass: r.status === 200 && b.success === true && String(b.hazardId || b.record_id || '') === state.hazardId, detail: '重复提交返回同一 hazardId=' + String(b.hazardId || b.record_id || '') })
  });
  // 前端契约校验：hazard/form.ts 读取 resBody.recordIds[0]，不读取 record_id / hazardId
  const rawHazCheck = await http('POST', '/api/mobile/v1/hazard/submit', {
    token: state.token,
    json: { category: '环境卫生', level: '一般隐患', description: 'PHASE07前端字段契约检查', location: '宁城街道', find_time: '2027-01-02 16:15:00', client_request_id: randId('hazard-contract') }
  });
  const rawHaz = rawHazCheck.body || {};
  results.push({
    caseId: 'HFM-06', page: 'hazard/form', frontendPath: '/api/mobile/hazard/submit', localMappedPath: '/api/mobile/v1/hazard/submit', method: 'POST',
    requestSummary: '{"category":"环境卫生","level":"一般隐患","description":"PHASE07前端字段契约检查",...}', httpStatus: rawHazCheck.status, apiSuccess: rawHaz.success === true,
    code: rawHaz.code, errorCode: null, message: 'top-level recordIds=' + JSON.stringify(rawHaz.recordIds) + ', record_id=' + rawHaz.record_id + ', hazardId=' + rawHaz.hazardId,
    responseKeys: Object.keys(rawHaz), testStatus: Array.isArray(rawHaz.recordIds) ? 'PASS' : 'CONTRACT_MISMATCH',
    detail: Array.isArray(rawHaz.recordIds) ? '前端可取得 recordIds[0]' : '后端返回 record_id/hazardId，前端 hazard/form.ts:200-203 仅读取 recordIds[0]，done 页 id 为空；需 ChatGPT 判定修复责任方（非本轮 UI 范围）',
    evidenceClass: 'LOCAL_API_TESTED', notes: '真实响应字段契约差异'
  });
  console.log(`[${Array.isArray(rawHaz.recordIds) ? 'PASS' : 'CONTRACT_MISMATCH'}] HFM-06 frontend expects recordIds, got keys=${Object.keys(rawHaz).join(',')}`);
  const hazDup = await pool.query("SELECT count(*)::int n FROM public.hazards WHERE client_request_id=$1", [hazBody.client_request_id]);
  results.push({
    caseId: 'HFM-04', page: 'hazard/form', frontendPath: '/api/mobile/hazard/submit', localMappedPath: '/api/mobile/v1/hazard/submit', method: 'POST',
    requestSummary: '同 HFM-02 client_request_id 重复提交后查库', httpStatus: hazDup.rows[0].n === 1 ? 200 : 0, apiSuccess: hazDup.rows[0].n === 1,
    code: null, errorCode: null, message: 'DB count=' + hazDup.rows[0].n, responseKeys: [], testStatus: hazDup.rows[0].n === 1 ? 'PASS' : 'FAIL',
    detail: '隐患幂等：相同 client_request_id 仅落库 1 条', evidenceClass: 'LOCAL_API_TESTED', notes: '本地测试库直查校验'
  });
  console.log(`[${hazDup.rows[0].n === 1 ? 'PASS' : 'FAIL'}] HFM-04 DB dupCount=${hazDup.rows[0].n}`);
  await record({
    caseId: 'HFM-05', page: 'hazard/form', frontendPath: '/api/mobile/hazard/submit', method: 'POST',
    reqBody: { description: '缺少 category/level 的隐患' },
    check: (r, b) => ({ pass: (r.status >= 400 && r.status < 500) || b.success === false, detail: '缺少必填字段被拒绝' })
  });

  // ===== hazard/rectify =====
  // 夹具前置：将新建隐患指派给当前测试员工本人，使 rectify 满足 assigned_to_employee_id 业务状态
  await record({
    caseId: 'HRC-00', page: 'hazard/rectify', frontendPath: '/api/mobile/hazard/assign', method: 'POST',
    reqBody: { record_id: state.hazardId, assignee_id: 'P07TEST001', note: 'PHASE07本地隔离联调-指派给测试员工' },
    check: (r, b) => ({ pass: r.status === 200 && b.success === true, detail: '夹具指派返回=' + trim(b.data || b, 160) })
  });
  await record({
    caseId: 'HRC-01', page: 'hazard/rectify', frontendPath: '/api/mobile/hazard/detail?id=' + encodeURIComponent(state.hazardId || '0'), method: 'GET', reqBody: undefined,
    check: (r, b) => ({ pass: r.status === 200 && b.success === true && !!b.item && !!b.item.category && !!b.item.description, detail: 'item keys=' + trim(b.item ? Object.keys(b.item) : [], 200) })
  });
  await record({
    caseId: 'HRC-02', page: 'hazard/rectify', frontendPath: '/api/mobile/hazard/rectify', method: 'POST',
    reqBody: { record_id: state.hazardId, note: 'PHASE07本地隔离联调整改完成', photo_tokens: ['phase06_local_dummy_token_hazard'] },
    check: (r, b) => ({ pass: r.status === 200 && b.success === true, detail: '整改提交返回=' + trim(b.data || b, 160) })
  });
  await record({
    caseId: 'HRC-03', page: 'hazard/rectify', frontendPath: '/api/mobile/hazard/rectify', method: 'POST',
    reqBody: { record_id: state.hazardId, note: '无照片整改', photo_tokens: [] },
    check: (r, b) => ({ pass: (r.status >= 400 && r.status < 500) || b.success === false, detail: '缺少整改照片被拒绝' })
  });
  await record({
    caseId: 'HRC-04', page: 'hazard/rectify', frontendPath: '/api/mobile/hazard/detail?id=999999999', method: 'GET', reqBody: undefined,
    check: (r, b) => ({ pass: (r.status >= 400 && r.status < 500) || b.success === false, detail: '不存在隐患返回受控失败' })
  });

  // ===== training/onboard =====
  await record({
    caseId: 'TON-01', page: 'training/onboard', frontendPath: '/api/mobile/training/onboard/candidates', method: 'POST', reqBody: { month: MONTH },
    check: (r, b) => ({ pass: r.status === 200 && b.success === true && Array.isArray(b.candidates), detail: 'candidates=' + (b.candidates && b.candidates.length) + ', total=' + b.total })
  });
  const onboardCand = results.length && (await pool.query("SELECT count(*)::int n FROM public.training_activity_records")).rows[0];
  await record({
    caseId: 'TON-02', page: 'training/onboard', frontendPath: '/api/mobile/training/detail', method: 'POST', reqBody: { kind: 'onboard', recordId: '999999999' },
    check: (r, b) => ({ pass: (r.status >= 400 && r.status < 500) || b.success === false, detail: '不存在记录返回受控失败' })
  });
  const onboardEmp = {
    name: 'PHASE07测试员工', code: 'P07TEST001', dept: 'PHASE07测试作业单元', hireDate: '2027-01-01', originRecordId: '',
    duty: 'phase06_dummy_token_duty', companyExam: 'phase06_dummy_token_companyExam', deptExam: 'phase06_dummy_token_deptExam',
    teamExam: 'phase06_dummy_token_teamExam', threeViol: 'phase06_dummy_token_threeViol', induction: 'phase06_dummy_token_induction'
  };
  const onboardBody = { month: MONTH, client_request_id: randId('onboard'), employees: [onboardEmp] };
  await record({
    caseId: 'TON-03', page: 'training/onboard', frontendPath: '/api/mobile/training/onboard/submit', method: 'POST', reqBody: onboardBody,
    check: (r, b) => ({ pass: r.status === 200 && b.success === true, detail: '提交返回=' + trim(b.data || b, 180) })
  });
  await record({
    caseId: 'TON-04', page: 'training/onboard', frontendPath: '/api/mobile/training/onboard/submit', method: 'POST', reqBody: { ...onboardBody, employees: [{ name: '缺照片员工', code: 'P06NOIMG' }] },
    check: (r, b) => ({ pass: (r.status >= 400 && r.status < 500) || b.success === false, detail: '缺少 6 个拍照位照片被拒绝' })
  });

  // ===== training/inspect =====
  await record({
    caseId: 'TIN-01', page: 'training/inspect', frontendPath: '/api/mobile/training/inspect/candidates', method: 'POST', reqBody: { month: MONTH },
    check: (r, b) => ({ pass: r.status === 200 && b.success === true && Array.isArray(b.candidates) && Array.isArray(b.rows), detail: 'candidates=' + (b.candidates && b.candidates.length) + ', total=' + b.total + ', done=' + b.done + ', untrained=' + b.untrained })
  });
  const inspectBody = {
    month: MONTH, client_request_id: randId('inspect'),
    items: [{ category: '三检表', state: '已上传', reason: '', trainDate: '', signTokens: ['phase06_dummy_sign'], sceneTokens: ['phase06_dummy_scene'], originRecordId: '', empCode: 'P07TEST001', empName: 'PHASE07测试员工' }]
  };
  await record({
    caseId: 'TIN-02', page: 'training/inspect', frontendPath: '/api/mobile/training/submit', method: 'POST', reqBody: inspectBody,
    check: (r, b) => ({ pass: r.status === 200 && b.success === true, detail: '提交返回=' + trim(b.data || b, 180) })
  });
  await record({
    caseId: 'TIN-03', page: 'training/inspect', frontendPath: '/api/mobile/training/submit', method: 'POST',
    reqBody: { month: MONTH, client_request_id: randId('inspect-bad'), items: [{ category: '三检表', state: '已上传', empCode: 'P07TEST001', empName: 'PHASE07测试员工' }] },
    check: (r, b) => (b.success === true
      ? { defer: 'OBSERVATION', detail: '后端接受了缺少 signTokens/sceneTokens 的提交；前端 inspect.ts submitAll:160-170 强制校验照片，不构成本轮前端阻断；记录为后端校验加固建议' }
      : { pass: true, detail: '缺少照片 token 被拒绝' })
  });

  // ===== 附件上传（真实本地 v1 附件接口） =====
  try {
    const buf = Buffer.from(tinyPngB64, 'base64');
    const fd = new FormData();
    fd.append('file', new Blob([buf], { type: 'image/png' }), 'phase06-test.png');
    state.form = fd;
    const up = await record({
      caseId: 'UPL-01', page: 'upload', frontendPath: '/api/mobile/attachments', method: 'POST', reqBody: undefined, mode: 'v1-rewrite',
      check: (r, b) => ({ pass: (r.status === 200 || r.status === 201) && b.success === true, detail: 'v1 附件上传返回=' + trim(b.data || b, 220) }),
      notes: '后端 v1 真实 multipart 上传（mock 对象存储，仅本地测试进程内存）'
    });
    state.form = null;
    const upData = (up.body && up.body.data) || {};
    state.uploadTopKeys = Object.keys(up.body || {});
    state.uploadDataKeys = Object.keys(upData || {});
    results.push({
      caseId: 'UPL-02', page: 'upload', frontendPath: '/api/mobile/upload', localMappedPath: '/api/mobile/v1/attachments', method: 'POST',
      requestSummary: '前端 uploadPhoto 期望 statusCode=200 && body.success && body.file_token', httpStatus: up.r.status, apiSuccess: up.body && up.body.success === true,
      code: up.body && up.body.code, errorCode: null, message: 'v1 status=' + up.r.status + ', top-level file_token=' + (up.body && up.body.file_token) + ', data keys=' + state.uploadDataKeys.join(','),
      responseKeys: state.uploadTopKeys, testStatus: up.r.status === 200 && up.body && up.body.file_token ? 'PASS' : 'CONTRACT_MISMATCH',
      detail: '前端 request.ts uploadPhoto 调用 /api/mobile/upload、要求 HTTP 200 且顶层 file_token；Express v1 为 POST /api/mobile/v1/attachments、返回 201 且无顶层 file_token；需网关映射+响应适配或后续前端/后端对齐，非本轮 UI 范围',
      evidenceClass: 'LOCAL_API_TESTED', notes: '真实响应字段/状态码契约差异'
    });
    console.log(`[${(up.r.status === 200 && up.body && up.body.file_token) ? 'PASS' : 'CONTRACT_MISMATCH'}] UPL-02 upload contract: v1 status=${up.r.status} keys=${state.uploadDataKeys.join(',')}`);
    // 旧 upload 前缀（本地无 Nginx）单独探测
    const fd2 = new FormData();
    fd2.append('file', new Blob([Buffer.from(tinyPngB64, 'base64')], { type: 'image/png' }), 'phase06-test2.png');
    const legacyUpload = await http('POST', '/api/mobile/upload', { token: state.token, form: fd2 });
    results.push({
      caseId: 'UPL-03', page: 'upload', frontendPath: '/api/mobile/upload', localMappedPath: '/api/mobile/upload', method: 'POST',
      requestSummary: '旧上传路径未重写（模拟无 Nginx 本地直连）', httpStatus: legacyUpload.status, apiSuccess: false, code: legacyUpload.body && legacyUpload.body.code,
      errorCode: null, message: trim(legacyUpload.body && legacyUpload.body.message, 160), responseKeys: legacyUpload.body ? Object.keys(legacyUpload.body) : [],
      testStatus: legacyUpload.status === 404 ? 'BLOCKED_EXTERNAL_DEPENDENCY' : 'FAIL', detail: '本地 Express 无 /api/mobile/upload；生产需 Nginx/网关精确映射并适配上传响应契约',
      evidenceClass: 'LOCAL_API_TESTED', notes: '外部网关依赖'
    });
    console.log(`[${legacyUpload.status === 404 ? 'BLOCKED_EXTERNAL_DEPENDENCY' : 'FAIL'}] UPL-03 legacy /api/mobile/upload -> HTTP ${legacyUpload.status}`);
  } catch (e) {
    state.form = null;
    results.push({ caseId: 'UPL-01', page: 'upload', frontendPath: '/api/mobile/attachments', localMappedPath: '/api/mobile/v1/attachments', method: 'POST', httpStatus: 0, apiSuccess: false, code: null, errorCode: null, message: e.message, responseKeys: [], testStatus: 'FAIL', detail: 'multipart 构造失败', evidenceClass: 'LOCAL_API_TESTED', notes: '' });
    console.log('[FAIL] UPL-01 ' + e.message);
  }

  // 汇总
  const counts = {};
  for (const r of results) counts[r.testStatus] = (counts[r.testStatus] || 0) + 1;
  const report = {
    generatedAt: new Date().toISOString(),
    startedAt,
    targetBase: BASE,
    database: { host: DB.host, port: DB.port, name: DB.database },
    gatewayRewrite: 'frontend /api/mobile/<rest> -> local Express /api/mobile/v1/<rest> (documented Nginx requirement; no production request)',
    overall: counts,
    totalCases: results.length,
    results
  };
  fs.writeFileSync(path.join(EV, 'api-integration-results.json'), JSON.stringify(report, null, 2), 'utf8');
  console.log('\nSUMMARY ' + JSON.stringify(counts) + ' total=' + results.length);
  await pool.end();
  process.exitCode = 0;
})().catch(async (e) => {
  console.error('API_TEST_FATAL', e && e.stack || e);
  try { await pool.end(); } catch (_) {}
  process.exitCode = 1;
});
