#!/usr/bin/env node
/**
 * PHASE08 WP04 GW-01：本机无 nginx.exe，用 Node HTTP 反向代理按拟议 Nginx 精确规则进行“本地等效代理验证”。
 * 仅监听 127.0.0.1:5669 -> 127.0.0.1:5670（PHASE08 隔离 Express），数据库仅 127.0.0.1:55439/test_hse_phase08_mp_20270102。
 * 本结果不是真实 Nginx 验证；真实 Nginx 验证状态 NOT_RUN。
 */
'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const SERVER = 'G:/hse-dashboard/.worktrees/server-phase08-acceptance-closure-01/server';
const { Pool } = require(path.join(SERVER, 'node_modules/pg'));
const LISTEN_PORT = 5669, UPSTREAM = { host: '127.0.0.1', port: 5670 };
const EV = 'G:/hse-dashboard/HSE-PHASE08-ACCEPTANCE-CLOSURE-01/logs';
const DB = { host: '127.0.0.1', port: 55439, user: 'postgres', database: 'test_hse_phase08_mp_20270102' };
const PASSWORD = 'Phase08!Test#2028';
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
const pool = new Pool({ ...DB, max: 2 });
const results = [];
function record(id, name, pass, detail, extra = {}) { results.push({ id, name, testStatus: pass ? 'PASS' : 'FAIL', detail, ...extra }); console.log(`[${pass ? 'PASS' : 'FAIL'}] ${id} ${name} | ${detail}`); }
const REWRITE_RULES = [
  { id: 'R1', match: 'exact', from: '/api/mobile/auth/login', to: '/api/mobile/auth/login' },
  { id: 'R2', match: 'exact', from: '/api/mobile/auth/password', to: '/api/mobile/v1/account/password' },
  { id: 'R3', match: 'exact', from: '/api/mobile/upload', to: '/api/mobile/v1/attachments' },
  { id: 'R4', match: 'prefix', from: '/api/mobile/v1/', to: 'passthrough' },
  { id: 'R5', match: 'exact', from: '/api/mobile/photo', to: null, unmapped: true },
  { id: 'R6', match: 'prefix', from: '/api/mobile/', to: '/api/mobile/v1/' + '<rest>' },
];
function mapPath(url) {
  const q = url.indexOf('?'), pathname = q >= 0 ? url.slice(0, q) : url, search = q >= 0 ? url.slice(q) : '';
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
  proxyLog.push({ at: new Date().toISOString(), method: req.method, incoming: req.url, rule: mapped.rule, mapped: mapped.path, hadAuthorization: !!req.headers.authorization });
  if (mapped.unmapped || !mapped.path) { res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' }); res.end(JSON.stringify({ success: false, code: 404, errorCode: 'GW_LEGACY_PHOTO_UNMAPPED', message: '旧照片接口无 Express 后端路由，需旧照片兼容服务' })); return; }
  const headers = { ...req.headers, host: UPSTREAM.host + ':' + UPSTREAM.port };
  const up = http.request({ host: UPSTREAM.host, port: UPSTREAM.port, method: req.method, path: mapped.path, headers }, (ur) => { res.writeHead(ur.statusCode, ur.headers); ur.pipe(res); });
  up.on('error', (e) => { res.writeHead(502, { 'Content-Type': 'application/json; charset=utf-8' }); res.end(JSON.stringify({ success: false, message: 'upstream error: ' + e.message })); });
  req.pipe(up);
});
async function httpReq(method, p, { token, json, form } = {}) {
  const headers = {}; if (token) headers.Authorization = 'Bearer ' + token;
  let body; if (json !== undefined) { headers['Content-Type'] = 'application/json'; body = JSON.stringify(json); } else if (form) body = form;
  try { const r = await fetch(`http://127.0.0.1:${LISTEN_PORT}` + p, { method, headers, body }); const t = await r.text(); let j = null; try { j = t ? JSON.parse(t) : null; } catch (_) {} return { status: r.status, body: j, text: t.slice(0, 500) }; }
  catch (e) { return { status: 0, error: String(e && e.message || e), body: null, text: '' }; }
}
async function login(phone) { const r = await httpReq('POST', '/api/mobile/auth/login', { json: { phone, password: PASSWORD } }); const b = r.body || {}; return { token: (b.data && b.data.token) || b.token || '', res: r }; }
(async () => {
  fs.mkdirSync(EV, { recursive: true });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(LISTEN_PORT, '127.0.0.1', resolve); });
  const admin = await login('13800080001'), reviewer = await login('13800080002');
  const token = admin.token;
  record('GW-10', '旧登录路径 /api/mobile/auth/login 原样代理（R1）', admin.res.status === 200 && admin.res.body.success === true && !!token, `HTTP ${admin.res.status} rule=${proxyLog[proxyLog.length - 1].rule}`);
  const meta = await httpReq('GET', '/api/mobile/patrol/meta', { token });
  record('GW-11', '旧业务路径 /api/mobile/patrol/meta -> /api/mobile/v1/patrol/meta（R6）', meta.status === 200 && meta.body && meta.body.success === true && Array.isArray(meta.body.grids), `HTTP ${meta.status} rule=${proxyLog[proxyLog.length - 1].rule}`);
  const summaryOld = await httpReq('GET', '/api/mobile/summary', { token });
  record('GW-12', '旧业务路径 /api/mobile/summary -> v1（R6）', summaryOld.status === 200 && summaryOld.body && summaryOld.body.success === true, `HTTP ${summaryOld.status} rule=${proxyLog[proxyLog.length - 1].rule}`);
  const fd = new FormData(); fd.append('file', new Blob([PNG], { type: 'image/png' }), 'gw-p08.png');
  const oldUp = await httpReq('POST', '/api/mobile/upload', { token, form: fd });
  const oldUpId = oldUp.body && oldUp.body.data && oldUp.body.data.attachmentId;
  record('GW-13', '旧上传 /api/mobile/upload -> /api/mobile/v1/attachments（R3）', oldUp.status === 201 && oldUp.body.success === true && !!oldUpId, `HTTP ${oldUp.status} attachmentId=${oldUpId}`);
  const urls = await httpReq('GET', `/api/mobile/v1/attachments/${oldUpId}/url`, { token });
  record('GW-14', '新 v1 附件地址原样转发 /api/mobile/v1/attachments/:id/url（R4）', urls.status === 200 && urls.body && urls.body.success === true && urls.body.data && !!urls.body.data.url, `HTTP ${urls.status} rule=${proxyLog[proxyLog.length - 1].rule}`);
  const oldPhoto = await httpReq('GET', '/api/mobile/photo?ft=legacy-token', { token });
  record('GW-15', '旧照片 /api/mobile/photo?ft= 精确规则 R5 -> 明确 404 不误转发', oldPhoto.status === 404 && oldPhoto.body && oldPhoto.body.errorCode === 'GW_LEGACY_PHOTO_UNMAPPED', `HTTP ${oldPhoto.status} errorCode=${oldPhoto.body && oldPhoto.body.errorCode}`, { externalDependency: true });
  const pwdMap = await httpReq('POST', '/api/mobile/auth/password', { token, json: {} });
  record('GW-16', '旧改密 /api/mobile/auth/password -> v1/account/password（R2）', pwdMap.status === 400 && pwdMap.body && pwdMap.body.success === false, `HTTP ${pwdMap.status} code=${pwdMap.body && (pwdMap.body.errorCode || pwdMap.body.message)}`);
  const hazBody = { category: '环境卫生', level: '一般隐患', description: 'PHASE08 GW 旧路径测试', location: '宁城街道', find_time: '2027-01-02 19:00:00', client_request_id: 'phase08-gw-haz-' + Date.now() + '-' + crypto.randomBytes(2).toString('hex') };
  const oldHaz = await httpReq('POST', '/api/mobile/hazard/submit', { token, json: hazBody });
  const hb = oldHaz.body || {}, hNorm = String(hb.record_id || hb.hazardId || '');
  record('GW-17', '旧隐患提交 /api/mobile/hazard/submit -> v1（R6）', oldHaz.status === 200 && hb.success === true && !!hNorm && oldHaz.text.includes('recordIds') === false, `HTTP ${oldHaz.status} record_id=${hb.record_id} hazardId=${hb.hazardId}`);
  const det = await httpReq('GET', `/api/mobile/hazard/detail?id=${encodeURIComponent(hNorm)}`, { token });
  record('GW-18', '旧隐患详情 /api/mobile/hazard/detail -> v1（R6）', det.status === 200 && det.body && det.body.success === true && String((det.body.item || {}).recordId || (det.body.item || {}).id) === hNorm, `HTTP ${det.status} recordId=${(det.body && det.body.item && det.body.item.recordId) || ''}`);
  const v1direct = await httpReq('GET', '/api/mobile/v1/patrol/meta', { token });
  record('GW-19', '防护：新 v1 路径不被二次改写（R4 优先）', v1direct.status === 200 && proxyLog[proxyLog.length - 1].rule === 'R4' && !proxyLog[proxyLog.length - 1].mapped.includes('/v1/v1/'), `HTTP ${v1direct.status} mapped=${proxyLog[proxyLog.length - 1].mapped}`);
  const v10 = await httpReq('GET', '/api/mobile/v10/nope', { token });
  record('GW-20', '防护：/api/mobile/v10/... 不命中 /api/mobile/v1/ 前缀', v10.status === 404 && proxyLog[proxyLog.length - 1].mapped === '/api/mobile/v1/v10/nope', `HTTP ${v10.status} mapped=${proxyLog[proxyLog.length - 1].mapped}`);
  const noAuth = await httpReq('GET', '/api/mobile/patrol/meta');
  record('GW-21', '防护：旧路径经代理未带 token 仍 401（认证未绕过）', noAuth.status === 401, `HTTP ${noAuth.status}`);
  const legacyRow = (await pool.query("SELECT legacy_feishu_file_token FROM public.biz_attachments WHERE legacy_feishu_file_token IS NOT NULL AND status='bound' ORDER BY id LIMIT 1")).rows[0];
  if (legacyRow) {
    const leg = await httpReq('GET', `/api/mobile/v1/attachments/legacy/${legacyRow.legacy_feishu_file_token}/url`, { token: reviewer.token });
    record('GW-22', '新 legacy v1 路径经代理 R4 原样转发，审核员 200 取预签名 URL', leg.status === 200 && leg.body && leg.body.success === true && leg.body.data && typeof leg.body.data.url === 'string', `HTTP ${leg.status} rule=${proxyLog[proxyLog.length - 1].rule}`);
    record('GW-23', '代理转发 Authorization 到 HSE 后端（record: hadAuthorization=' + proxyLog[proxyLog.length - 1].hadAuthorization + '）', proxyLog[proxyLog.length - 1].hadAuthorization === true, 'Authorization 仅转发至上游 HSE API，不用于对象存储下载');
  } else record('GW-22', 'legacy v1 路径经代理验证', false, 'DB 无已绑定历史 token（请先运行 binding + legacy 测试）');
  const unknownLeg = await httpReq('GET', '/api/mobile/v1/attachments/legacy/leg_p08_proxy_unknown/url', { token: reviewer.token });
  record('GW-24', '未迁移 legacy token 经代理 R4 得到 404 LEGACY_ATTACHMENT_NOT_MIGRATED', unknownLeg.status === 404 && unknownLeg.body && unknownLeg.body.errorCode === 'LEGACY_ATTACHMENT_NOT_MIGRATED', `HTTP ${unknownLeg.status} code=${unknownLeg.body && unknownLeg.body.errorCode}`);
  const nearPhoto = await httpReq('GET', '/api/mobile/photo-extra?ft=x', { token });
  record('GW-25', '路径冲突防护：/api/mobile/photo-extra 不命中 R5 精确规则，按 R6 -> /v1/photo-extra -> 404', nearPhoto.status === 404 && proxyLog[proxyLog.length - 1].rule === 'R6' && proxyLog[proxyLog.length - 1].mapped === '/api/mobile/v1/photo-extra?ft=x', `HTTP ${nearPhoto.status} mapped=${proxyLog[proxyLog.length - 1].mapped}`);
  const passed = results.filter((r) => r.testStatus === 'PASS').length;
  fs.writeFileSync(path.join(EV, 'gateway-proxy-results.json'), JSON.stringify({
    task: 'HSE-MINIPROGRAM-PHASE08-WP04-GW01', evidenceClass: 'LOCAL_EQUIVALENT_PROXY_TESTED', realNginxTest: 'NOT_RUN',
    realNginxReason: '本机无 nginx.exe；未修改生产 Nginx/TLS/域名/生产配置；Node HTTP 等效代理不代表真实 Nginx 已验证',
    proxy: { listen: '127.0.0.1:' + LISTEN_PORT, upstream: '127.0.0.1:' + UPSTREAM.port, mode: 'node-equivalent-proxy' },
    rewriteRules: REWRITE_RULES, total: results.length, passed, failed: results.length - passed, proxyLog, results, finishedAt: new Date().toISOString(),
  }, null, 2) + '\n');
  console.log(`SUMMARY total=${results.length} passed=${passed} failed=${results.length - passed}`);
  server.close(); await pool.end(); process.exit(results.length - passed ? 1 : 0);
})().catch(async (e) => { console.error('FATAL', e.stack || e); try { server.close(); } catch (_) {} try { await pool.end(); } catch (_) {} process.exit(1); });
