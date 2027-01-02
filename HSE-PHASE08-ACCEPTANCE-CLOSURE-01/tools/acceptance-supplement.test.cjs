#!/usr/bin/env node
/**
 * PHASE08 独立验收补充核验（仅 127.0.0.1:5670 + test_hse_phase08_mp_20270102）。
 * 目的：补证 WP02 绑定失败回滚时 Outbox/业务行均不落库；新附件接口匿名 401；审核员/无权用户读取已绑定附件。
 * 只读/合成隔离数据，不访问生产。
 */
'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const SERVER = 'G:/hse-dashboard/.worktrees/server-phase08-acceptance-closure-01/server';
const { Pool } = require(path.join(SERVER, 'node_modules/pg'));
const BASE = 'http://127.0.0.1:5670';
const OUT = process.argv[2] || 'G:/hse-dashboard/HSE-PHASE08-ACCEPTANCE-CLOSURE-01/logs/acceptance-supplement-results.json';
const pool = new Pool({ host: '127.0.0.1', port: 55439, user: 'postgres', database: 'test_hse_phase08_mp_20270102', max: 2 });
const PASSWORD = 'Phase08!Test#2028';
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
const tag = Date.now().toString(36) + crypto.randomBytes(2).toString('hex');
const results = [];
function rec(id, name, pass, status, detail) {
  results.push({ id, name, pass: !!pass, httpStatus: status, detail: detail || '' });
  console.log(`[${pass ? 'PASS' : 'FAIL'}] ${id} ${name} -> HTTP ${status} | ${detail || ''}`);
}
async function http(method, p, { token, json, form } = {}) {
  const headers = {};
  if (token) headers.Authorization = 'Bearer ' + token;
  let body;
  if (json !== undefined) { headers['Content-Type'] = 'application/json'; body = JSON.stringify(json); }
  else if (form) body = form;
  const res = await fetch(BASE + p, { method, headers, body });
  const text = await res.text();
  let b = null; try { b = text ? JSON.parse(text) : null; } catch (_) {}
  return { status: res.status, body: b, text: text.slice(0, 400) };
}
async function login(phone) {
  const r = await http('POST', '/api/mobile/auth/login', { json: { phone, password: PASSWORD } });
  const b = r.body || {};
  return (b.data && b.data.token) || b.token || '';
}
async function upload(token) {
  const form = new FormData();
  form.append('file', new Blob([PNG], { type: 'image/png' }), 'p08-sup-' + tag + '.png');
  const r = await http('POST', '/api/mobile/v1/attachments', { token, form });
  return String((r.body && r.body.data && r.body.data.attachmentId) || '');
}
async function count(sql, params) { return Number((await pool.query(sql, params)).rows[0].n); }
(async () => {
  const A = await login('13800080001');
  const R = await login('13800080002');
  const V = await login('13800080003');
  rec('SUP-00', '三角色隔离环境登录', !!A && !!R && !!V, 200, 'admin/hse_manager/viewer');

  // 1) 匿名访问新附件预签名接口必须 401
  const rid = 'phase08-sup-haz-' + tag;
  const beforeHaz = await count('SELECT count(*)::int n FROM public.hazards');
  const beforeOutbox = await count('SELECT count(*)::int n FROM public.pg_sync_outbox');
  const reviewToken = await upload(R);
  const failHaz = await http('POST', '/api/mobile/v1/hazard/submit', {
    token: A,
    json: { client_request_id: rid, description: '验收补充-他人附件不得绑定', photo_tokens: [reviewToken], township: '验收测试街道' },
  });
  const afterHaz = await count('SELECT count(*)::int n FROM public.hazards');
  const afterOutbox = await count('SELECT count(*)::int n FROM public.pg_sync_outbox');
  const attAfter = (await pool.query('SELECT status, biz_type, biz_id, slot, uploader_user_id FROM public.biz_attachments WHERE id::text=$1', [reviewToken])).rows[0] || {};
  rec('SUP-01', '隐患绑定失败403：业务行、Outbox均回滚且附件仍 staging/无错误关联',
    failHaz.status === 403 && afterHaz === beforeHaz && afterOutbox === beforeOutbox && attAfter.status === 'staging' && !attAfter.biz_type && !attAfter.biz_id,
    failHaz.status, `hazards ${beforeHaz}->${afterHaz}, outbox ${beforeOutbox}->${afterOutbox}, att=${JSON.stringify(attAfter)}`);

  // 2) 培训绑定失败：培训记录/Outbox 均回滚
  const beforeTrn = await count('SELECT count(*)::int n FROM public.training_activity_records');
  const beforeOutbox2 = await count('SELECT count(*)::int n FROM public.pg_sync_outbox');
  const badTrn = await http('POST', '/api/mobile/v1/training/submit', {
    token: A,
    json: { month: '2027-01', client_request_id: 'phase08-sup-trn-' + tag, items: [{ category: '日常培训', trainDate: '2027-01-02', signTokens: [reviewToken], sceneTokens: ['999999999'] }] },
  });
  const afterTrn = await count('SELECT count(*)::int n FROM public.training_activity_records');
  const afterOutbox2 = await count('SELECT count(*)::int n FROM public.pg_sync_outbox');
  const att2 = (await pool.query('SELECT status, biz_type, biz_id, slot FROM public.biz_attachments WHERE id::text=$1', [reviewToken])).rows[0] || {};
  rec('SUP-02', '培训多附件部分失败：整批回滚，培训行与Outbox均不落库，有效附件不误绑定',
    badTrn.status === 404 && afterTrn === beforeTrn && afterOutbox2 === beforeOutbox2 && att2.status === 'staging' && !att2.biz_type,
    badTrn.status, `training ${beforeTrn}->${afterTrn}, outbox ${beforeOutbox2}->${afterOutbox2}, att=${JSON.stringify(att2)}`);

  // 3) 审核员/无权用户/匿名读取已绑定附件
  const bound = (await pool.query("SELECT id, uploader_user_id FROM public.biz_attachments WHERE status='bound' AND biz_type='hazard' ORDER BY id DESC LIMIT 1")).rows[0];
  if (!bound) {
    rec('SUP-03', '存在已绑定隐患附件用于权限核验', false, 200, 'no bound hazard attachment');
  } else {
    const anon = await http('GET', `/api/mobile/v1/attachments/${bound.id}/url`);
    rec('SUP-03', '新附件预签名接口匿名访问返回 401（不放宽鉴权）', anon.status === 401, anon.status, anon.text.slice(0, 160));
    const rev = await http('GET', `/api/mobile/v1/attachments/${bound.id}/url`, { token: R });
    rec('SUP-04', '审核角色可读取已绑定隐患附件预签名 URL', rev.status === 200 && !!(rev.body && rev.body.data), rev.status, `attachmentId=${bound.id}`);
    const view = await http('GET', `/api/mobile/v1/attachments/${bound.id}/url`, { token: V });
    rec('SUP-05', '无权 viewer 读取已绑定隐患附件仍 403', view.status === 403, view.status, view.text.slice(0, 200));
  }

  fs.mkdirSync(path.dirname(OUT), { recursive: true });
  const passed = results.filter((x) => x.pass).length;
  fs.writeFileSync(OUT, JSON.stringify({ total: results.length, passed, failed: results.length - passed, results }, null, 2));
  console.log(`SUMMARY total=${results.length} passed=${passed} failed=${results.length - passed}`);
  await pool.end();
  process.exit(passed === results.length ? 0 : 1);
})().catch(async (e) => { console.error('SUP_FAILED', e && e.stack || e); try { await pool.end(); } catch (_) {} process.exit(1); });
