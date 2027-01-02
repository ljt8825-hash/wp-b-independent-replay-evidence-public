#!/usr/bin/env node
/**
 * PHASE07 WP05 GW-01：本机无 nginx.exe，使用 Node HTTP 反向代理按拟议 Nginx 精确规则做“等效隔离验证”。
 * 仅监听 127.0.0.1:5668 并转发至 127.0.0.1:5667（隔离 Express）与 127.0.0.1:55439 测试库；不接触生产。
 * 注意：这不是真实 Nginx 验证；真实 Nginx 语法/加载验证状态为 NOT_RUN（本机无 Nginx）。
 */
'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { Pool } = require(path.join('F:/hse-preproduction-fix06/worktrees/code-fix06/server', 'node_modules/pg'));
const LISTEN_PORT = 5668;
const UPSTREAM = { host: '127.0.0.1', port: 5667 };
const EV = 'G:/hse-dashboard/HSE-MINIPROGRAM-PHASE07/04-gateway';
const DB = { host: '127.0.0.1', port: 55439, user: 'postgres', database: 'test_hse_phase07_mp_20270102' };
const PHONE = '13800070007';
const PASSWORD = 'Phase07!Test#2027';
const TINY_PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
const pool = new Pool({ ...DB, max: 2 });
const results = [];
function trim(v, n = 300) { const s = typeof v === 'string' ? v : JSON.stringify(v); return s && s.length > n ? s.slice(0, n) + '…' : s; }
function record(id, name, pass, detail, extra = {}) {
  results.push({ id, name, testStatus: pass ? 'PASS' : 'FAIL', detail: trim(detail), ...extra });
  console.log(`[${pass ? 'PASS' : 'FAIL'}] ${id} ${name}${detail ? ' | ' + trim(detail, 220) : ''}`);
}

// 按建议 Nginx 规则精确映射旧路径；收集每次映射用于证据
const REWRITE_RULES = [
  { id: 'R1', match: 'exact', from: '/api/mobile/auth/login', action: 'proxy_pass 原样', to: '/api/mobile/auth/login' },
  { id: 'R2', match: 'exact', from: '/api/mobile/auth/password', action: 'proxy_pass 精确改写', to: '/api/mobile/v1/account/password' },
  { id: 'R3', match: 'exact', from: '/api/mobile/upload', action: 'proxy_pass 精确改写', to: '/api/mobile/v1/attachments' },
  { id: 'R4', match: 'prefix', from: '/api/mobile/v1/', action: '原样转发', to: null },
  { id: 'R5', match: 'exact', from: '/api/mobile/photo', action: '未映射 -> 404（后端无该路由，需外部旧照片服务）', to: null, unmapped: true },
  { id: 'R6', match: 'prefix', from: '/api/mobile/', action: '前缀改写为 /api/mobile/v1/ + 剩余路径', to: null },
];
function mapPath(url) {
  const q = url.indexOf('?');
  const pathname = q >= 0 ? url.slice(0, q) : url;
  const search = q >= 0 ? url.slice(q) : '';
  if (pathname === '/api/mobile/auth/login') return { path: pathname + search, rule: 'R1' };
  if (pathname === '/api/mobile/auth/password') return { path: '/api/mobile/v1/account/password' + search, rule: 'R2' };
  if (pathname === '/api/mobile/upload') return { path: '/api/mobile/v1/attachments' + search, rule: 'R3' };
  if (pathname.startsWith('/api/mobile/v1/')) return { path: pathname + search, rule: 'R4' };
  if (pathname === '/api/mobile/photo') return { path: null, rule: 'R5', unmapped: true };
  if (pathname.startsWith('/api/mobile/')) return { path: '/api/mobile/v1/' + pathname.slice('/api/mobile/'.length) + search, rule: 'R6' };
  return { path: pathname + search, rule: 'PASSTHROUGH' };
}
const proxyLog = [];
const server = http.createServer((req, res) => {
  const mapped = mapPath(req.url);
  proxyLog.push({ at: new Date().toISOString(), method: req.method, incoming: req.url, rule: mapped.rule, mapped: mapped.path });
  if (mapped.unmapped || !mapped.path) {
    res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ success: false, code: 404, errorCode: 'GW_LEGACY_PHOTO_UNMAPPED', message: '旧照片接口无后端路由，需外部兼容服务' }));
    return;
  }
  const headers = { ...req.headers, host: UPSTREAM.host + ':' + UPSTREAM.port };
  const up = http.request({ host: UPSTREAM.host, port: UPSTREAM.port, method: req.method, path: mapped.path, headers }, (ur) => {
    res.writeHead(ur.statusCode, ur.headers);
    ur.pipe(res);
  });
  up.on('error', (e) => { res.writeHead(502, { 'Content-Type': 'application/json; charset=utf-8' }); res.end(JSON.stringify({ success: false, message: 'upstream error: ' + e.message })); });
  req.pipe(up);
});

async function httpReq(method, p, { token, json, form } = {}) {
  const headers = {};
  if (token) headers.Authorization = 'Bearer ' + token;
  let body;
  if (json !== undefined) { headers['Content-Type'] = 'application/json'; body = JSON.stringify(json); }
  else if (form) body = form;
  const ctrl = new AbortController(); const timer = setTimeout(() => ctrl.abort(), 30000);
  try {
    const r = await fetch(`http://127.0.0.1:${LISTEN_PORT}` + p, { method, headers, body, signal: ctrl.signal });
    const t = await r.text(); let j = null; try { j = t ? JSON.parse(t) : null; } catch (_) {}
    return { status: r.status, body: j, text: t.slice(0, 600) };
  } catch (e) { return { status: 0, error: String(e && e.message || e), body: null, text: '' }; }
  finally { clearTimeout(timer); }
}

(async () => {
  fs.mkdirSync(EV, { recursive: true });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(LISTEN_PORT, '127.0.0.1', resolve); });
  const login = await httpReq('POST', '/api/mobile/auth/login', { json: { phone: PHONE, password: PASSWORD } });
  const lb = login.body || {};
  const token = (lb.data && (lb.data.token || lb.data.accessToken)) || lb.token || '';
  record('GW-10', '旧登录路径 /api/mobile/auth/login 原样代理（R1）', login.status === 200 && lb.success === true && !!token, `HTTP ${login.status}，rule=${proxyLog[proxyLog.length - 1].rule}`);
  if (!token) throw new Error('proxy login failed: ' + login.text);

  const meta = await httpReq('GET', '/api/mobile/patrol/meta', { token });
  record('GW-11', '旧业务路径 /api/mobile/patrol/meta -> /api/mobile/v1/patrol/meta（R6）', meta.status === 200 && meta.body && meta.body.success === true && Array.isArray(meta.body.grids), `HTTP ${meta.status} rule=${proxyLog[proxyLog.length - 1].rule} grids=${meta.body && meta.body.grids && meta.body.grids.length}`);

  const summaryOld = await httpReq('GET', '/api/mobile/summary', { token });
  record('GW-12', '旧业务路径 /api/mobile/summary -> v1（R6）', summaryOld.status === 200 && summaryOld.body && summaryOld.body.success === true, `HTTP ${summaryOld.status} rule=${proxyLog[proxyLog.length - 1].rule}`);

  // 旧 /api/mobile/upload -> v1/attachments（R3 兼容旧客户端）
  const fd = new FormData(); fd.append('file', new Blob([TINY_PNG], { type: 'image/png' }), 'gw-old-upload.png');
  const oldUp = await httpReq('POST', '/api/mobile/upload', { token, form: fd });
  const oldUpId = oldUp.body && oldUp.body.data && oldUp.body.data.attachmentId;
  record('GW-13', '旧上传路径 /api/mobile/upload -> /api/mobile/v1/attachments（R3 精确映射）', oldUp.status === 201 && oldUp.body.success === true && !!oldUpId, `HTTP ${oldUp.status} rule=${proxyLog[proxyLog.length - 1].rule} attachmentId=${oldUpId}`);

  const urls = await httpReq('GET', `/api/mobile/v1/attachments/${oldUpId}/url`, { token });
  record('GW-14', '新 v1 附件地址路径原样转发 /api/mobile/v1/attachments/:id/url（R4）', urls.status === 200 && urls.body && urls.body.success === true && urls.body.data && !!urls.body.data.url, `HTTP ${urls.status} rule=${proxyLog[proxyLog.length - 1].rule}`);

  const oldPhoto = await httpReq('GET', '/api/mobile/photo?ft=legacy-token', { token });
  record('GW-15', '旧照片路径 /api/mobile/photo?ft= 无法映射（R5 明确 404，不误转发）', oldPhoto.status === 404 && oldPhoto.body && oldPhoto.body.errorCode === 'GW_LEGACY_PHOTO_UNMAPPED', `HTTP ${oldPhoto.status} errorCode=${oldPhoto.body && oldPhoto.body.errorCode}；需外部旧照片服务或历史 token 迁移`, { externalDependency: true });

  const pwdMap = await httpReq('POST', '/api/mobile/auth/password', { token, json: {} });
  record('GW-16', '旧改密路径 /api/mobile/auth/password -> /api/mobile/v1/account/password（R2 精确映射，空参数应返回 400 而非 404）', pwdMap.status === 400 && pwdMap.body && pwdMap.body.success === false, `HTTP ${pwdMap.status} rule=${proxyLog[proxyLog.length - 1].rule} errorCode=${pwdMap.body && (pwdMap.body.errorCode || pwdMap.body.message)}`);

  const hazBody = { category: '环境卫生', level: '一般隐患', description: 'PHASE07 GW-01 旧隐患路径经等效代理提交', location: '宁城街道', find_time: '2027-01-02 17:40:00', client_request_id: 'phase07-gw-haz-' + Date.now() + '-' + crypto.randomBytes(2).toString('hex') };
  const oldHaz = await httpReq('POST', '/api/mobile/hazard/submit', { token, json: hazBody });
  const hb = oldHaz.body || {};
  const hid = hb.record_id || hb.hazardId || '';
  const hNorm = String(hid || '');
  record('GW-17', '旧业务路径 /api/mobile/hazard/submit -> v1（R6），顶层 record_id/hazardId 可归一化', oldHaz.status === 200 && hb.success === true && !!hNorm && oldHaz.text.includes('recordIds') === false, `HTTP ${oldHaz.status} rule=${proxyLog[proxyLog.length - 1].rule} record_id=${hb.record_id} hazardId=${hb.hazardId}`);

  const det = await httpReq('GET', `/api/mobile/hazard/detail?id=${encodeURIComponent(hNorm)}`, { token });
  record('GW-18', '旧详情路径 /api/mobile/hazard/detail -> v1（R6）', det.status === 200 && det.body && det.body.success === true && String((det.body.item || {}).recordId || (det.body.item || {}).id) === hNorm, `HTTP ${det.status} rule=${proxyLog[proxyLog.length - 1].rule} recordId=${(det.body && det.body.item && det.body.item.recordId) || ''}`);

  // 重复前缀/误匹配防护：不应把 /api/mobile/v1/... 二次改写；/api/mobile/v10/... 不应前缀误匹配
  const v1direct = await httpReq('GET', '/api/mobile/v1/patrol/meta', { token });
  record('GW-19', '防护：新 v1 路径不被二次改写（R4 优先于 R6）', v1direct.status === 200 && proxyLog[proxyLog.length - 1].rule === 'R4' && !proxyLog[proxyLog.length - 1].mapped.includes('/v1/v1/'), `HTTP ${v1direct.status} rule=${proxyLog[proxyLog.length - 1].rule} mapped=${proxyLog[proxyLog.length - 1].mapped}`);
  const v10 = await httpReq('GET', '/api/mobile/v10/nope', { token });
  record('GW-20', '防护：/api/mobile/v10/... 不命中 /api/mobile/v1/ 前缀（R6 -> /v1/v10/nope -> 404）', v10.status === 404 && proxyLog[proxyLog.length - 1].mapped === '/api/mobile/v1/v10/nope', `HTTP ${v10.status} rule=${proxyLog[proxyLog.length - 1].rule} mapped=${proxyLog[proxyLog.length - 1].mapped}`);

  // 未认证旧路径经代理仍 401
  const noAuth = await httpReq('GET', '/api/mobile/patrol/meta');
  record('GW-21', '防护：旧路径经代理未带 token 仍返回 401（认证边界未绕过）', noAuth.status === 401, `HTTP ${noAuth.status}`);

  const passed = results.filter((r) => r.testStatus === 'PASS').length;
  const out = {
    task: 'HSE-MINIPROGRAM-PHASE07-WP05-GW01', evidenceClass: 'LOCAL_EQUIVALENT_PROXY_TESTED',
    realNginxTest: 'NOT_RUN', realNginxReason: '本机未安装 nginx.exe；未修改生产 Nginx/TLS/域名/生产配置；本结果来自 Node HTTP 等效代理，不代表真实 Nginx 已验证',
    proxy: { listen: '127.0.0.1:' + LISTEN_PORT, upstream: UPSTREAM, mode: 'node-equivalent-proxy' },
    rewriteRules: REWRITE_RULES, total: results.length, passed, failed: results.length - passed,
    proxyLog, results, finishedAt: new Date().toISOString(),
  };
  fs.writeFileSync(path.join(EV, 'gateway-proxy-results.json'), JSON.stringify(out, null, 2) + '\n');
  console.log(`SUMMARY total=${results.length} passed=${passed} failed=${results.length - passed}`);
  server.close(); await pool.end();
  process.exit(results.length - passed ? 1 : 0);
})().catch(async (e) => {
  console.error('FATAL', e && e.stack || e);
  try { server.close(); } catch (_) {}
  try { await pool.end(); } catch (_) {}
  process.exit(1);
});
