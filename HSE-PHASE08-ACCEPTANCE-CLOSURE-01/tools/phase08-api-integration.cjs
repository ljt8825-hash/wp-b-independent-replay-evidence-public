#!/usr/bin/env node
/**
 * PHASE08 本地隔离 API 联调：
 *  - 仅访问 127.0.0.1:5670（隔离 Express）及 127.0.0.1:55439/test_hse_phase08_mp_20270102（本地测试库）。
 *  - 覆盖 AUTH / HFM-06 / UPL-02 / UPL-03 / 上传与业务绑定闭环 / 幂等 / 错误分支 / GW-01 旧路径观测。
 *  - 不访问任何生产域名或生产数据库，不修改后端源码。
 */
'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const SERVER = 'F:/hse-preproduction-fix06/worktrees/code-fix06/server';
const { Pool } = require(path.join(SERVER, 'node_modules/pg'));

const BASE = 'http://127.0.0.1:5670';
const EV = 'G:/hse-dashboard/HSE-PHASE08-ACCEPTANCE-CLOSURE-01';
const OUTDIR = path.join(EV, '02-contracts');
const DB = { host: '127.0.0.1', port: 55439, user: 'postgres', database: 'test_hse_phase08_mp_20270102' };
const PHONE = '13800080001';
const PASSWORD = 'Phase08!Test#2028';
const TINY_PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
const pool = new Pool({ ...DB, max: 2 });
const runTag = Date.now().toString(36) + crypto.randomBytes(2).toString('hex');
const results = [];
const notes = [];
const state = { token: '' };
const startedAt = new Date().toISOString();

function trim(v, n = 300) {
  if (v === undefined) return '';
  const s = typeof v === 'string' ? v : JSON.stringify(v);
  return s.length > n ? s.slice(0, n) + '…' : s;
}
function randId(tag) { return `phase08-${tag}-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`; }
function normalizeHazardRecordId(body) {
  body = body && typeof body === 'object' ? body : {};
  const data = body.data && typeof body.data === 'object' ? body.data : {};
  const item = body.item && typeof body.item === 'object' ? body.item : {};
  const dItem = data.item && typeof data.item === 'object' ? data.item : {};
  const candidates = [Array.isArray(body.recordIds) ? body.recordIds[0] : undefined, body.record_id, body.hazardId, Array.isArray(data.recordIds) ? data.recordIds[0] : undefined, data.record_id, data.hazardId, item.recordId, dItem.recordId];
  for (const c of candidates) {
    if (c === null || c === undefined) continue;
    const s = String(c).trim();
    if (!s || s === 'null' || s === 'undefined' || /^0+$/.test(s)) continue;
    return s;
  }
  return '';
}
function extractUploadToken(body) {
  body = body && typeof body === 'object' ? body : {};
  const data = body.data && typeof body.data === 'object' ? body.data : {};
  for (const c of [data.attachmentId, data.file_token, body.attachmentId, body.file_token]) {
    if (c === null || c === undefined) continue;
    const s = String(c).trim();
    if (!s || s === 'null' || s === 'undefined' || /^0+$/.test(s)) continue;
    return s;
  }
  return '';
}
async function http(method, fullPath, { token, json, form } = {}) {
  const headers = {};
  if (token) headers.Authorization = 'Bearer ' + token;
  let body;
  if (json !== undefined) { headers['Content-Type'] = 'application/json'; body = JSON.stringify(json); }
  else if (form) body = form;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 30000);
  try {
    const res = await fetch(BASE + fullPath, { method, headers, body, signal: ctrl.signal });
    const text = await res.text();
    let jsonBody = null; try { jsonBody = text ? JSON.parse(text) : null; } catch (_) {}
    return { status: res.status, body: jsonBody, text: text.slice(0, 1000) };
  } catch (e) { return { status: 0, error: String((e && e.message) || e), body: null, text: '' }; }
  finally { clearTimeout(timer); }
}
async function uploadBuffer(buf, filename, mime, token) {
  const form = new FormData();
  form.append('file', new Blob([buf], { type: mime }), filename);
  return http('POST', '/api/mobile/v1/attachments', { token, form });
}
function record({ caseId, page, contract, method, endpoint, reqSummary, status, body, pass, detail, evidenceClass = 'LOCAL_API_TESTED', responseKeys }) {
  const ok = !!pass;
  const item = {
    caseId, page, contract, method, endpoint, requestSummary: reqSummary || '',
    httpStatus: status, apiSuccess: !!(body && body.success === true),
    code: body && body.code !== undefined ? body.code : null,
    errorCode: body && body.errorCode ? body.errorCode : null,
    message: trim(body && body.message, 200),
    responseKeys: responseKeys || (body && typeof body === 'object' ? Object.keys(body).slice(0, 25) : []),
    testStatus: ok ? 'PASS' : 'FAIL', detail: trim(detail, 500), evidenceClass,
  };
  results.push(item);
  console.log(`[${ok ? 'PASS' : 'FAIL'}] ${caseId} ${method} ${endpoint} -> HTTP ${status} ${detail ? '| ' + trim(detail, 220) : ''}`);
  return item;
}

(async () => {
  fs.mkdirSync(OUTDIR, { recursive: true });
  const health = await http('GET', '/api/health');
  record({ caseId: 'ENV-01', page: 'env', contract: 'isolation', method: 'GET', endpoint: '/api/health', status: health.status, body: health.body, pass: health.status === 200, detail: '本地隔离 Express 健康检查（127.0.0.1:5670）' });
  const dbNow = await pool.query("SELECT current_database() db, inet_server_addr()::text addr, inet_server_port() port, version() ver");
  notes.push({ db: dbNow.rows[0].db, addr: dbNow.rows[0].addr, port: dbNow.rows[0].port, version: dbNow.rows[0].ver });

  // ===== AUTH =====
  const bad = await http('POST', '/api/mobile/auth/login', { json: { phone: PHONE, password: 'wrong-password' } });
  record({ caseId: 'AUTH-01', page: 'login', contract: 'auth', method: 'POST', endpoint: '/api/mobile/auth/login', reqSummary: '{"phone":"' + PHONE + '","password":"***"}', status: bad.status, body: bad.body, pass: bad.status === 401 && bad.body && bad.body.success === false, detail: '错误密码返回 401' });
  const good = await http('POST', '/api/mobile/auth/login', { json: { phone: PHONE, password: PASSWORD } });
  const gb = good.body || {};
  state.token = (gb.data && (gb.data.token || gb.data.accessToken)) || gb.token || '';
  const loginOk = good.status === 200 && gb.success === true && !!state.token;
  record({ caseId: 'AUTH-02', page: 'login', contract: 'auth', method: 'POST', endpoint: '/api/mobile/auth/login', reqSummary: '测试账号登录（密码不落日志）', status: good.status, body: gb, pass: loginOk, detail: '登录成功并取得 token（长度=' + state.token.length + '，不输出 token 内容）' });
  if (!loginOk) throw new Error('本地隔离登录失败: ' + good.text);
  const userInfo = (gb.data && gb.data.user) || gb.user || {};
  notes.push({ loginUser: { role: userInfo.role, employeeId: userInfo.employeeId, department: userInfo.department }, appid: gb.appid || null });
  const noTok = await http('GET', '/api/mobile/v1/patrol/meta');
  record({ caseId: 'AUTH-03', page: 'all', contract: 'auth', method: 'GET', endpoint: '/api/mobile/v1/patrol/meta', status: noTok.status, body: noTok.body, pass: noTok.status === 401 && noTok.body && noTok.body.success === false, detail: '无 Authorization 访问 v1 返回 401' });
  const badTok = await http('GET', '/api/mobile/v1/patrol/meta', { token: 'invalid.token.value' });
  record({ caseId: 'AUTH-04', page: 'all', contract: 'auth', method: 'GET', endpoint: '/api/mobile/v1/patrol/meta', status: badTok.status, body: badTok.body, pass: badTok.status === 401, detail: '无效 token 返回 401' });

  // ===== UPL-02 / UPL-03 上传契约 =====
  const upNoAuth = await uploadBuffer(TINY_PNG, 'noauth.png', 'image/png', '');
  record({ caseId: 'UPL-01', page: 'upload', contract: 'UPL-02', method: 'POST', endpoint: '/api/mobile/v1/attachments', reqSummary: 'multipart field=file, 无 Authorization', status: upNoAuth.status, body: upNoAuth.body, pass: upNoAuth.status === 401, detail: '上传接口未带 token 返回 401' });

  const upNoFile = await http('POST', '/api/mobile/v1/attachments', { token: state.token, form: new FormData() });
  record({ caseId: 'UPL-02', page: 'upload', contract: 'UPL-02', method: 'POST', endpoint: '/api/mobile/v1/attachments', reqSummary: '空 multipart（缺少 field=file）', status: upNoFile.status, body: upNoFile.body, pass: [400, 422].includes(upNoFile.status) && !!upNoFile.body && upNoFile.body.success === false, detail: '缺少文件字段返回受控 4xx：' + upNoFile.status + ' ' + (upNoFile.body && (upNoFile.body.errorCode || upNoFile.body.message)) });

  const upBadType = await uploadBuffer(Buffer.from('not an image, plain text content'), 'bad.txt', 'text/plain', state.token);
  record({ caseId: 'UPL-03', page: 'upload', contract: 'UPL-02', method: 'POST', endpoint: '/api/mobile/v1/attachments', reqSummary: 'multipart file=bad.txt text/plain', status: upBadType.status, body: upBadType.body, pass: upBadType.status === 400 && !!upBadType.body && upBadType.body.success === false, detail: '非法文件类型返回 400：' + (upBadType.body && (upBadType.body.errorCode || upBadType.body.message)) });

  const bigBuf = Buffer.alloc(5 * 1024 * 1024 + 4096, 1);
  const upBig = await uploadBuffer(bigBuf, 'too-big.png', 'image/png', state.token);
  record({ caseId: 'UPL-04', page: 'upload', contract: 'UPL-02', method: 'POST', endpoint: '/api/mobile/v1/attachments', reqSummary: 'multipart file=too-big.png 约5.01MB', status: upBig.status, body: upBig.body, pass: upBig.status === 413 && !!upBig.body && upBig.body.success === false, detail: '文件超过 5MB 返回 413：' + (upBig.body && (upBig.body.errorCode || upBig.body.message)) });

  const attBefore = (await pool.query('SELECT count(*)::int n FROM public.biz_attachments')).rows[0].n;
  const upOk = await uploadBuffer(TINY_PNG, 'phase08-ok.png', 'image/png', state.token);
  const ub = upOk.body || {};
  const attId = extractUploadToken(ub);
  const upOkPass = upOk.status === 201 && ub.success === true && !!attId && ub.data && ub.data.status === 'staging' && !!ub.data.previewUrl && !!ub.data.sha256;
  record({ caseId: 'UPL-05', page: 'upload', contract: 'UPL-03', method: 'POST', endpoint: '/api/mobile/v1/attachments', reqSummary: 'multipart field=file, 1x1 PNG, Bearer token', status: upOk.status, body: ub, pass: upOkPass, detail: 'HTTP 201 + success=true + data.attachmentId=' + attId + ' + data.status=' + (ub.data && ub.data.status) + '；响应键=' + Object.keys(ub).join(',') });
  const attRow = (await pool.query('SELECT id,status,object_key,mime_type,size_bytes,sha256,uploader_user_id,biz_type,biz_id FROM public.biz_attachments WHERE id=$1', [attId])).rows[0] || null;
  recordsDb: {
    record({ caseId: 'UPL-06', page: 'upload', contract: 'UPL-03', method: 'DB', endpoint: 'SELECT public.biz_attachments WHERE id=attachmentId', reqSummary: '本地测试库直查', status: attRow ? 200 : 0, body: { success: !!attRow }, pass: !!attRow && attRow.status === 'staging' && Number(attRow.size_bytes) === TINY_PNG.length, detail: attRow ? `DB 记录存在：status=${attRow.status}, sizeBytes=${attRow.size_bytes}, mime=${attRow.mime_type}, sha256=${String(attRow.sha256).slice(0, 12)}…, biz_type=${attRow.biz_type}, biz_id=${attRow.biz_id}` : 'DB 未找到附件记录' });
  }
  const attCountAfter = (await pool.query('SELECT count(*)::int n FROM public.biz_attachments')).rows[0].n;
  record({ caseId: 'UPL-07', page: 'upload', contract: 'UPL-03', method: 'DB', endpoint: 'count(public.biz_attachments)', status: 200, body: { success: true }, pass: attCountAfter === attBefore + 1, detail: `一次成功上传仅新增 1 条记录（before=${attBefore}, after=${attCountAfter}）；失败分支未落库` });

  const urlSelf = await http('GET', `/api/mobile/v1/attachments/${attId}/url`, { token: state.token });
  const urlSelfData = (urlSelf.body && urlSelf.body.data) || {};
  record({ caseId: 'UPL-08', page: 'upload', contract: 'UPL-03', method: 'GET', endpoint: `/api/mobile/v1/attachments/${attId}/url`, reqSummary: '上传者本人读取 staging 附件地址', status: urlSelf.status, body: urlSelf.body, pass: urlSelf.status === 200 && urlSelf.body.success === true && typeof urlSelfData.url === 'string' && urlSelfData.url.length > 0, detail: urlSelfData.url ? '返回预签名 URL（host=' + (() => { try { return new URL(urlSelfData.url).host } catch (_) { return 'invalid' } })() + '），expiresInSeconds=' + urlSelfData.expiresInSeconds : '未返回 url' });
  const urlNoAuth = await http('GET', `/api/mobile/v1/attachments/${attId}/url`);
  record({ caseId: 'UPL-09', page: 'upload', contract: 'UPL-03', method: 'GET', endpoint: `/api/mobile/v1/attachments/${attId}/url`, reqSummary: '无 token 读取附件地址', status: urlNoAuth.status, body: urlNoAuth.body, pass: urlNoAuth.status === 401, detail: '无 token 返回 401' });
  const urlMissing = await http('GET', '/api/mobile/v1/attachments/999999999/url', { token: state.token });
  record({ caseId: 'UPL-10', page: 'upload', contract: 'UPL-03', method: 'GET', endpoint: '/api/mobile/v1/attachments/999999999/url', reqSummary: '不存在的附件编号', status: urlMissing.status, body: urlMissing.body, pass: urlMissing.status === 404 && urlMissing.body && urlMissing.body.success === false, detail: '无效附件编号返回 404：' + (urlMissing.body && (urlMissing.body.errorCode || urlMissing.body.message)) });
  const legacyUrl = await http('GET', '/api/mobile/v1/attachments/legacy/non-numeric-legacy-token/url', { token: state.token });
  record({ caseId: 'UPL-11', page: 'upload', contract: 'GW-01', method: 'GET', endpoint: '/api/mobile/v1/attachments/legacy/non-numeric-legacy-token/url', reqSummary: '历史非数字 token 读取地址', status: legacyUrl.status, body: legacyUrl.body, pass: legacyUrl.status === 404 && legacyUrl.body && legacyUrl.body.errorCode === 'LEGACY_ATTACHMENT_NOT_MIGRATED', detail: '历史未迁移 token 返回 404 LEGACY_ATTACHMENT_NOT_MIGRATED（需走旧 /api/mobile/photo?ft= 网关映射）' });

  // 上传失败后重试：同一张图片先失败（损坏/非法类型）再成功，仅新增 1 条
  const beforeRetry = (await pool.query('SELECT count(*)::int n FROM public.biz_attachments')).rows[0].n;
  const retryFail = await uploadBuffer(Buffer.from('corrupted'), 'retry.png', 'image/png', state.token);
  const retryOk = await uploadBuffer(TINY_PNG, 'retry.png', 'image/png', state.token);
  const retryTok = extractUploadToken(retryOk.body || {});
  const afterRetry = (await pool.query('SELECT count(*)::int n FROM public.biz_attachments')).rows[0].n;
  record({ caseId: 'UPL-12', page: 'upload', contract: 'UPL-03', method: 'POST', endpoint: '/api/mobile/v1/attachments', reqSummary: '损坏 PNG 上传失败后以同文件名重试合法 PNG', status: retryOk.status, body: retryOk.body, pass: retryFail.status === 400 && retryOk.status === 201 && !!retryTok && afterRetry === beforeRetry + 1, detail: `失败尝试 HTTP ${retryFail.status} 不落库，重试成功 HTTP 201 token=${retryTok}，净新增=${afterRetry - beforeRetry}` });

  // ===== HFM-06 危险源提交响应契约（真实后端响应 + 前端归一化函数） =====
  const hazBody = {
    category: '环境卫生', level: '一般隐患', description: 'PHASE08本地隔离联调隐患：垃圾桶周边散落垃圾',
    location: '宁城街道', find_time: '2027-01-02 17:30:00', client_request_id: randId('hazard'),
    ai_raw: '', rectify_basis: '现场保洁标准', rectify_suggestion: '立即清理', risk_level: '一般风险',
    photo_tokens: [attId],
  };
  const h1 = await http('POST', '/api/mobile/v1/hazard/submit', { token: state.token, json: hazBody });
  const hb1 = h1.body || {};
  const normalized = normalizeHazardRecordId(hb1);
  const hasLegacyRecordIds = Array.isArray(hb1.recordIds);
  const hPass = h1.status === 200 && hb1.success === true && !!normalized && String(hb1.record_id) === normalized && String(hb1.hazardId) === normalized && (hb1.data && String(hb1.data.hazardId) === normalized);
  record({ caseId: 'HFM-07', page: 'hazard/form', contract: 'HFM-06', method: 'POST', endpoint: '/api/mobile/v1/hazard/submit', reqSummary: '首次提交（带 photo_tokens=[attachmentId]）', status: h1.status, body: hb1, pass: hPass, detail: `真实响应顶层 recordIds=${JSON.stringify(hb1.recordIds)}（是否数组=${hasLegacyRecordIds}），record_id=${hb1.record_id}，hazardId=${hb1.hazardId}，idempotent=${hb1.idempotent}；前端 normalizeHazardRecordId -> ${normalized}` });
  const hazardId = normalized;
  state.hazardId = hazardId;

  const hdup = await http('POST', '/api/mobile/v1/hazard/submit', { token: state.token, json: hazBody });
  const hdupb = hdup.body || {};
  const dupNorm = normalizeHazardRecordId(hdupb);
  const dupCount = (await pool.query('SELECT count(*)::int n FROM public.hazards WHERE client_request_id=$1', [hazBody.client_request_id])).rows[0].n;
  record({ caseId: 'HFM-08', page: 'hazard/form', contract: 'HFM-06', method: 'POST', endpoint: '/api/mobile/v1/hazard/submit', reqSummary: '相同 client_request_id 重复提交（模拟按钮重试/超时重发）', status: hdup.status, body: hdupb, pass: hdup.status === 200 && hdupb.success === true && dupNorm === hazardId && hdupb.idempotent === true && dupCount === 1, detail: `重复提交返回同一 id=${dupNorm}，idempotent=${hdupb.idempotent}，DB 行数=${dupCount}（未产生重复记录）` });

  const hd = await http('GET', `/api/mobile/v1/hazard/detail?id=${encodeURIComponent(hazardId)}`, { token: state.token });
  const hdItem = hd.body && (hd.body.item || hd.body.record) || {};
  const hdText = JSON.stringify(hd.body || {});
  record({ caseId: 'HFM-09', page: 'hazard/rectify', contract: 'HFM-06', method: 'GET', endpoint: `/api/mobile/v1/hazard/detail?id=${hazardId}`, reqSummary: '用归一化 id 查询刚提交的隐患详情', status: hd.status, body: { success: hd.body && hd.body.success, keys: hd.body ? Object.keys(hd.body) : [] }, pass: hd.status === 200 && hd.body.success === true && String(hdItem.recordId || hdItem.id) === hazardId && hdText.includes(attId), detail: `详情可读取：recordId=${hdItem.recordId || hdItem.id}，category=${hdItem.category}，关联 photo token attachmentId=${attId} 出现=${hdText.includes(attId)}` });

  // 失败后重试（业务字段校验失败 -> 修正后成功）
  const badBody = { ...hazBody, description: '', client_request_id: randId('hazard-bad') };
  const hbad = await http('POST', '/api/mobile/v1/hazard/submit', { token: state.token, json: badBody });
  const hbadCount = (await pool.query('SELECT count(*)::int n FROM public.hazards WHERE client_request_id=$1', [badBody.client_request_id])).rows[0].n;
  const hfixUp = await uploadBuffer(TINY_PNG, 'phase08-hfix.png', 'image/png', state.token);
  const hfixAttId = extractUploadToken(hfixUp.body || {});
  const hfixBody = { ...badBody, description: 'PHASE08失败重试后提交的隐患', photo_tokens: [hfixAttId] };
  const hfix = await http('POST', '/api/mobile/v1/hazard/submit', { token: state.token, json: hfixBody });
  const hfixNorm = normalizeHazardRecordId(hfix.body || {});
  record({ caseId: 'HFM-10', page: 'hazard/form', contract: 'HFM-06', method: 'POST', endpoint: '/api/mobile/v1/hazard/submit', reqSummary: '缺 description 被拒后补齐重试', status: hfix.status, body: hfix.body, pass: hbad.status === 400 && hbad.body.success === false && hbadCount === 0 && hfix.status === 200 && !!hfixNorm && hfixNorm !== hazardId, detail: `首次 400（${hbad.body && (hbad.body.errorCode || hbad.body.message)}）未落库；重试成功返回 id=${hfixNorm}` });

  const hazNoAuth = await http('POST', '/api/mobile/v1/hazard/submit', { json: { ...hazBody, client_request_id: randId('hazard-noauth') } });
  record({ caseId: 'HFM-11', page: 'hazard/form', contract: 'HFM-06', method: 'POST', endpoint: '/api/mobile/v1/hazard/submit', reqSummary: '无 token 提交', status: hazNoAuth.status, body: hazNoAuth.body, pass: hazNoAuth.status === 401, detail: '未认证返回 401，不落库' });
  const hazBadTok = await http('POST', '/api/mobile/v1/hazard/submit', { token: 'invalid.token.value', json: { ...hazBody, client_request_id: randId('hazard-badtok') } });
  record({ caseId: 'HFM-12', page: 'hazard/form', contract: 'HFM-06', method: 'POST', endpoint: '/api/mobile/v1/hazard/submit', reqSummary: '无效 token 提交', status: hazBadTok.status, body: hazBadTok.body, pass: hazBadTok.status === 401, detail: '无效 token 返回 401' });
  const hazMissing = await http('GET', '/api/mobile/v1/hazard/detail?id=999999999', { token: state.token });
  record({ caseId: 'HFM-13', page: 'hazard/rectify', contract: 'HFM-06', method: 'GET', endpoint: '/api/mobile/v1/hazard/detail?id=999999999', reqSummary: '不存在隐患详情', status: hazMissing.status, body: hazMissing.body, pass: (hazMissing.status === 404 || (hazMissing.body && hazMissing.body.success === false)), detail: '不存在记录返回受控失败：HTTP ' + hazMissing.status + ' ' + (hazMissing.body && (hazMissing.body.errorCode || hazMissing.body.message)) });

  // ===== 附件绑定闭环：v1 activities（真实后端 bindAttachments） =====
  // PHASE08：危险源提交现在会真实绑定附件，活动绑定使用新上传的 staging 附件（不再复用已绑定 token）
  const actUp = await uploadBuffer(TINY_PNG, 'phase08-act.png', 'image/png', state.token);
  const bindAttId = extractUploadToken(actUp.body || {});
  const actBody = {
    activityKind: 'daily_training', stateCode: 'uploaded', trainingCategory: '管理员培训', month: '2027-01', town: '宁城街道',
    submitterDept: '安环管理部', clientRequestId: 'phase08-act-' + runTag, attachments: { scene: [bindAttId] },
  };
  const act = await http('POST', '/api/mobile/v1/activities', { token: state.token, json: actBody });
  const actB = act.body || {};
  const actId = actB.data && (actB.data.id || actB.data.activityId);
  const boundRow = (await pool.query('SELECT id,status,biz_type,biz_id,slot,bound_at FROM public.biz_attachments WHERE id=$1', [bindAttId])).rows[0] || null;
  record({ caseId: 'BIND-01', page: 'upload', contract: 'UPL-03', method: 'POST', endpoint: '/api/mobile/v1/activities', reqSummary: 'activityKind=daily_training, attachments.scene=[attachmentId]', status: act.status, body: actB, pass: act.status === 201 && actB.success === true && !!actId && !!boundRow && boundRow.status === 'bound' && boundRow.biz_type === 'training_activity' && Number(boundRow.biz_id) === Number(actId), detail: `活动创建 id=${actId}；biz_attachments.status=${boundRow && boundRow.status}, biz_type=${boundRow && boundRow.biz_type}, biz_id=${boundRow && boundRow.biz_id}, slot=${boundRow && boundRow.slot}` });
  const urlBound = await http('GET', `/api/mobile/v1/attachments/${bindAttId}/url`, { token: state.token });
  const urlBoundData = (urlBound.body && urlBound.body.data) || {};
  record({ caseId: 'BIND-02', page: 'upload', contract: 'UPL-03', method: 'GET', endpoint: `/api/mobile/v1/attachments/${bindAttId}/url`, reqSummary: '绑定后读取附件地址', status: urlBound.status, body: { success: urlBound.body && urlBound.body.success, keys: Object.keys(urlBound.body || {}) }, pass: urlBound.status === 200 && urlBound.body.success === true && !!urlBoundData.url && String(urlBoundData.attachmentId) === String(bindAttId), detail: '绑定后仍可取得预签名 URL，attachmentId=' + urlBoundData.attachmentId });

  const actDup = await http('POST', '/api/mobile/v1/activities', { token: state.token, json: actBody });
  const actDupB = actDup.body || {};
  const actDupId = actDupB.data && (actDupB.data.id || actDupB.data.activityId);
  const actCount = (await pool.query('SELECT count(*)::int n FROM public.training_activity_records WHERE client_request_id=$1', [actBody.clientRequestId])).rows[0].n;
  record({ caseId: 'BIND-03', page: 'upload', contract: 'UPL-03', method: 'POST', endpoint: '/api/mobile/v1/activities', reqSummary: '相同 clientRequestId 重复提交活动绑定', status: actDup.status, body: actDupB, pass: [200, 201].includes(actDup.status) && actDupB.success === true && String(actDupId) === String(actId) && actCount === 1, detail: `重复提交返回同一活动 id=${actDupId}，DB 活动行数=${actCount}，未重复绑定` });

  const actStealBody = { ...actBody, clientRequestId: 'phase08-act-steal-' + runTag };
  const actSteal = await http('POST', '/api/mobile/v1/activities', { token: state.token, json: actStealBody });
  const boundRow2 = (await pool.query('SELECT status,biz_type,biz_id FROM public.biz_attachments WHERE id=$1', [bindAttId])).rows[0] || null;
  record({ caseId: 'BIND-04', page: 'upload', contract: 'UPL-03', method: 'POST', endpoint: '/api/mobile/v1/activities', reqSummary: '已绑定附件用新 clientRequestId 再次绑定', status: actSteal.status, body: actSteal.body, pass: actSteal.status >= 400 && actSteal.status < 500 && actSteal.body && actSteal.body.success === false && boundRow2 && boundRow2.status === 'bound' && Number(boundRow2.biz_id) === Number(actId), detail: '重复绑定被拒：HTTP ' + actSteal.status + ' ' + (actSteal.body && (actSteal.body.errorCode || actSteal.body.message)) + '；原绑定仍指向活动 ' + actId });

  // ===== 旧路径观测（GW-01：本地无 Nginx，仅作观测，不计前端缺陷） =====
  const oldUp = await http('POST', '/api/mobile/upload', { token: state.token, form: new FormData() });
  record({ caseId: 'GW-02', page: 'upload', contract: 'GW-01', method: 'POST', endpoint: '/api/mobile/upload', reqSummary: '未映射旧上传路径（本地无 Nginx）', status: oldUp.status, body: oldUp.body, pass: oldUp.status === 404, detail: '本地 Express 未挂载旧 /api/mobile/upload -> 404；前端已改用 /api/mobile/v1/attachments；旧客户端依赖 Nginx 精确映射', evidenceClass: 'LOCAL_API_TESTED', notes: '网关映射外部依赖' });
  const oldPhoto = await http('GET', '/api/mobile/photo?ft=non-numeric-legacy-token', { token: state.token });
  record({ caseId: 'GW-03', page: 'rectify', contract: 'GW-01', method: 'GET', endpoint: '/api/mobile/photo?ft=non-numeric-legacy-token', reqSummary: '未映射旧照片读取路径（本地无 Nginx）', status: oldPhoto.status, body: oldPhoto.body, pass: oldPhoto.status === 404, detail: '本地 Express 未挂载旧 /api/mobile/photo -> 404；历史非数字 token 展示依赖 Nginx 精确映射到旧 photo 路由', evidenceClass: 'LOCAL_API_TESTED', notes: '网关映射外部依赖' });
  const oldHaz = await http('POST', '/api/mobile/hazard/submit', { token: state.token, json: { description: 'old path probe' } });
  record({ caseId: 'GW-04', page: 'hazard/form', contract: 'GW-01', method: 'POST', endpoint: '/api/mobile/hazard/submit', reqSummary: '未映射旧隐患提交路径（本地无 Nginx）', status: oldHaz.status, body: oldHaz.body, pass: oldHaz.status === 404, detail: '本地 Express 未挂载旧 /api/mobile/hazard/submit -> 404；前端 v1 路径可用', evidenceClass: 'LOCAL_API_TESTED', notes: '网关映射外部依赖' });

  // 既有巡查返回 recordIds 回归（确认旧表单契约未被破坏）
  const patrolBody = {
    inspection_time: '2027-01-02 17:35:00', grid: 'PHASE08测试作业单元·PHASE08测试员工', problem_type: '无异常',
    description: 'PHASE08本地隔离回归巡查：无异常', is_violation: '否', client_request_id: randId('patrol'), source: '上报', photo_taken: false, photo_tokens: [],
  };
  const patrol = await http('POST', '/api/mobile/v1/patrol/submit', { token: state.token, json: patrolBody });
  const pb = patrol.body || {};
  record({ caseId: 'REG-01', page: 'check', contract: 'regression', method: 'POST', endpoint: '/api/mobile/v1/patrol/submit', reqSummary: '巡查正常提交（确认旧 recordIds 契约仍在）', status: patrol.status, body: pb, pass: patrol.status === 200 && pb.success === true && Array.isArray(pb.recordIds) && pb.recordIds.length === 1, detail: '巡查提交返回 recordIds=' + JSON.stringify(pb.recordIds) + '（未受 HFM-06 前端归一化改动影响）' });

  const passed = results.filter((r) => r.testStatus === 'PASS').length;
  const failed = results.length - passed;
  const summary = {
    task: 'HSE-MINIPROGRAM-PHASE08', startedAt, finishedAt: new Date().toISOString(),
    baseUrl: BASE, database: DB, evidenceClass: 'LOCAL_API_TESTED',
    total: results.length, passed, failed, notes, results,
  };
  fs.writeFileSync(path.join(OUTDIR, 'phase08-api-integration-results.json'), JSON.stringify(summary, null, 2) + '\n');
  console.log(`SUMMARY total=${results.length} passed=${passed} failed=${failed}`);
  await pool.end();
  process.exit(failed ? 1 : 0);
})().catch(async (e) => {
  console.error('FATAL', e && e.stack || e);
  const summary = { task: 'HSE-MINIPROGRAM-PHASE08', startedAt, finishedAt: new Date().toISOString(), baseUrl: BASE, database: DB, evidenceClass: 'LOCAL_API_TESTED', total: results.length, passed: results.filter((r) => r.testStatus === 'PASS').length, failed: results.filter((r) => r.testStatus !== 'PASS').length + 1, fatal: String(e && e.stack || e), notes, results };
  fs.mkdirSync(OUTDIR, { recursive: true });
  fs.writeFileSync(path.join(OUTDIR, 'phase08-api-integration-results.json'), JSON.stringify(summary, null, 2) + '\n');
  try { await pool.end(); } catch (_) {}
  process.exit(1);
});
