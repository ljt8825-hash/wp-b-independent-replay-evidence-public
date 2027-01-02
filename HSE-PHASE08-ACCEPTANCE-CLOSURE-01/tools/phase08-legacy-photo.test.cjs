#!/usr/bin/env node
/** PHASE08 WP03 历史照片 token 兼容本地隔离验证（127.0.0.1:5670 + test_hse_phase08_mp_20270102）。 */
'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const SERVER = 'G:/hse-dashboard/.worktrees/server-phase08-acceptance-closure-01/server';
const { Pool } = require(path.join(SERVER, 'node_modules/pg'));
const BASE = 'http://127.0.0.1:5670';
const OUT = 'G:/hse-dashboard/HSE-PHASE08-ACCEPTANCE-CLOSURE-01/logs/legacy-photo-results.json';
const DB = { host: '127.0.0.1', port: 55439, user: 'postgres', database: 'test_hse_phase08_mp_20270102' };
const pool = new Pool({ ...DB, max: 1 });
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
const PASSWORD = 'Phase08!Test#2028';
const results = [];
const tag = Date.now().toString(36) + crypto.randomBytes(2).toString('hex');
function rec(id, name, pass, status, detail) { results.push({ id, name, pass: !!pass, httpStatus: status, detail: detail || '' }); console.log(`[${pass ? 'PASS' : 'FAIL'}] ${id} ${name} -> HTTP ${status} ${detail ? '| ' + detail : ''}`); }
async function http(method, p, { token, json, form } = {}) {
  const headers = {}; if (token) headers.Authorization = 'Bearer ' + token;
  let body; if (json !== undefined) { headers['Content-Type'] = 'application/json'; body = JSON.stringify(json); } else if (form) body = form;
  const r = await fetch(BASE + p, { method, headers, body }); const t = await r.text(); let b = null; try { b = JSON.parse(t); } catch (_) {}
  return { status: r.status, body: b, text: t.slice(0, 300) };
}
async function login(phone) { const r = await http('POST', '/api/mobile/auth/login', { json: { phone, password: PASSWORD } }); const b = r.body || {}; return (b.data && b.data.token) || b.token || ''; }
async function upload(token) { const f = new FormData(); f.append('file', new Blob([PNG], { type: 'image/png' }), 'legacy-p08.png'); const r = await http('POST', '/api/mobile/v1/attachments', { token, form: f }); return String(r.body && r.body.data && r.body.data.attachmentId || ''); }
(async () => {
  const A = await login('13800080001'), R = await login('13800080002'), V = await login('13800080003');
  rec('LEG-00', '三角色登录与隔离库确认', !!A && !!R && !!V, 200, 'admin/hse_manager/viewer');
  // 历史 token 盘点（隔离库内仅本轮合成数据）
  const legacyCols = (await pool.query("SELECT column_name,data_type,character_maximum_length FROM information_schema.columns WHERE table_name='biz_attachments' AND column_name IN ('legacy_feishu_file_token','legacy_source_base','migration_batch_id') ORDER BY column_name")).rows;
  const legacyBefore = Number((await pool.query("SELECT count(*)::int n FROM public.biz_attachments WHERE legacy_feishu_file_token IS NOT NULL AND legacy_feishu_file_token<>''")).rows[0].n);
  rec('LEG-01', '历史 token 存储字段盘点：legacy_feishu_file_token varchar(64) + legacy_source_base + migration_batch_id', legacyCols.length === 3 && legacyCols.find((x) => x.column_name === 'legacy_feishu_file_token').character_maximum_length === 64, 200, `before=${legacyBefore}, columns=${JSON.stringify(legacyCols)}`);

  // 已迁移且已绑定到隐患的历史 token：审核员可读，无权 viewer 403，上传者 admin 200
  const bound = (await pool.query("SELECT id, biz_type, biz_id, slot FROM public.biz_attachments WHERE status='bound' AND biz_type='hazard' ORDER BY id LIMIT 1")).rows[0];
  if (!bound) throw new Error('没有可用的已绑定隐患附件，请先运行 phase08-binding.test.cjs');
  const tokenBound = `leg_p08_bound_${tag}`.slice(0, 64);
  await pool.query("UPDATE public.biz_attachments SET legacy_feishu_file_token=$1, legacy_source_base='feishu_legacy', migration_batch_id='PHASE08-SYNTH' WHERE id=$2", [tokenBound, bound.id]);
  const rUrl = await http('GET', `/api/mobile/v1/attachments/legacy/${tokenBound}/url`, { token: R });
  const aUrl = await http('GET', `/api/mobile/v1/attachments/legacy/${tokenBound}/url`, { token: A });
  const vUrl = await http('GET', `/api/mobile/v1/attachments/legacy/${tokenBound}/url`, { token: V });
  const urlOk = rUrl.status === 200 && rUrl.body && rUrl.body.success === true && rUrl.body.data && typeof rUrl.body.data.url === 'string';
  rec('LEG-02', '已迁移历史 token：审核员走统一鉴权读取 200，返回预签名 URL', urlOk, rUrl.status, `attachmentId=${bound.id}, urlHost=${(() => { try { return new URL(rUrl.body.data.url).host } catch (_) { return '' } })()}`);
  rec('LEG-03', '已迁移历史 token：上传者本人仍可读取 200', aUrl.status === 200 && aUrl.body.success === true, aUrl.status, 'same owner');
  rec('LEG-04', '已迁移历史 token：无权 viewer 仍 403（未放宽权限）', vUrl.status === 403 && vUrl.body && vUrl.body.success === false, vUrl.status, `code=${vUrl.body && (vUrl.body.errorCode || vUrl.body.code)}`);
  const noAuth = await http('GET', `/api/mobile/v1/attachments/legacy/${tokenBound}/url`);
  rec('LEG-05', '已迁移历史 token：匿名请求 401', noAuth.status === 401, noAuth.status, '认证边界未绕过');

  // 未迁移 token -> 404 LEGACY_ATTACHMENT_NOT_MIGRATED（前端仅对此状态回退旧 /api/mobile/photo?ft=）
  const unknown = `leg_p08_unknown_${tag}`;
  const uRes = await http('GET', `/api/mobile/v1/attachments/legacy/${unknown}/url`, { token: R });
  rec('LEG-06', '未迁移历史 token：404 LEGACY_ATTACHMENT_NOT_MIGRATED', uRes.status === 404 && uRes.body && uRes.body.success === false && uRes.body.errorCode === 'LEGACY_ATTACHMENT_NOT_MIGRATED', uRes.status, `errorCode=${uRes.body && uRes.body.errorCode}`);
  const longTok = 'x'.repeat(201);
  const longRes = await http('GET', `/api/mobile/v1/attachments/legacy/${longTok}/url`, { token: R });
  rec('LEG-07', '超长/异常历史 token（>200）：受控 400', [400, 404].includes(longRes.status) && longRes.body && longRes.body.success === false, longRes.status, `code=${longRes.body && (longRes.body.errorCode || longRes.body.code)}`);

  // 历史 token 但仍 staging：审核员不可读（绑定状态而不是 token 格式决定权限）
  const stagingId = await upload(A);
  const tokenStaging = `leg_p08_stage_${tag}`.slice(0, 64);
  await pool.query("UPDATE public.biz_attachments SET legacy_feishu_file_token=$1, legacy_source_base='feishu_legacy', migration_batch_id='PHASE08-SYNTH' WHERE id=$2 AND status='staging'", [tokenStaging, stagingId]);
  const sReview = await http('GET', `/api/mobile/v1/attachments/legacy/${tokenStaging}/url`, { token: R });
  const sAdmin = await http('GET', `/api/mobile/v1/attachments/legacy/${tokenStaging}/url`, { token: A });
  rec('LEG-08', '未绑定（staging）历史 token：审核员 403、上传者本人 200（权限未放宽）', sReview.status === 403 && sAdmin.status === 200, sReview.status, `reviewer=${sReview.status}, uploader=${sAdmin.status}, att=${stagingId}`);

  // 旧 /api/mobile/photo 在 Express 未挂载；本地等效网关 R5 明确 404，不误转发
  const oldDirect = await http('GET', `/api/mobile/photo?ft=${encodeURIComponent(tokenBound)}`, { token: R });
  rec('LEG-09', 'Express 未挂载旧 /api/mobile/photo?ft= 路由 -> 404（需旧 CF Worker/网关兼容层提供）', oldDirect.status === 404, oldDirect.status, 'EXTERNAL_DEPENDENCY：旧照片兼容层/历史数据实机验证 NOT_RUN');

  const passed = results.filter((x) => x.pass).length, failed = results.length - passed;
  fs.writeFileSync(OUT, JSON.stringify({ total: results.length, passed, failed, syntheticOnly: true, realLegacyProductionDataTest: 'NOT_RUN', results }, null, 2) + '\n');
  console.log(`SUMMARY total=${results.length} passed=${passed} failed=${failed}`);
  process.exit(failed === 0 ? 0 : 1);
})().catch((e) => { console.error('FATAL', e.stack || e); process.exit(2); }).finally(() => setTimeout(() => pool.end().catch(() => {}), 100));
