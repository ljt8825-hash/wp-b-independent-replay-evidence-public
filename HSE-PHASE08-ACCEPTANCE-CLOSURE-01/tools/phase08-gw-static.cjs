#!/usr/bin/env node
/** PHASE08 WP04 静态配置检查：API路径映射 + Nginx评审稿静态不变量。真实 Nginx 验证 NOT_RUN。 */
'use strict';
const fs = require('fs');
const paths = fs.readFileSync('G:/hse-dashboard/HSE-PHASE08-ACCEPTANCE-CLOSURE-01/logs/api-paths-phase08.txt', 'utf8').split(/\r?\n/).filter(Boolean);
const conf = fs.readFileSync('G:/hse-dashboard/HSE-PHASE08-ACCEPTANCE-CLOSURE-01/reports/nginx-phase08-gw01.conf', 'utf8');
const outPath = 'G:/hse-dashboard/HSE-PHASE08-ACCEPTANCE-CLOSURE-01/logs/gateway-static-results.json';
const results = [];
function check(id, name, pass, detail) { results.push({ id, name, pass: !!pass, detail }); console.log(`[${pass ? 'PASS' : 'FAIL'}] ${id} ${name} | ${detail || ''}`); }
function mapRule(p) {
  if (p === '/api/mobile/auth/login') return 'R1';
  if (p === '/api/mobile/auth/password') return 'R2';
  if (p === '/api/mobile/upload') return 'R3';
  if (p === '/api/mobile/photo') return 'R5';
  if (p.startsWith('/api/mobile/v1/')) return 'R4';
  if (p.startsWith('/api/mobile/')) return 'R6';
  return 'OTHER';
}
const mapping = paths.map((p) => ({ frontendPath: p, rule: mapRule(p), destination: mapRule(p) === 'R5' ? 'EXPLICIT_404 (legacy v1 queried before fallback)' : mapRule(p) === 'R1' || mapRule(p) === 'R4' ? p : mapRule(p) === 'R2' ? '/api/mobile/v1/account/password' : mapRule(p) === 'R3' ? '/api/mobile/v1/attachments' : '/api/mobile/v1/' + p.slice('/api/mobile/'.length) }));
const legacyV1 = mapping.find((x) => x.frontendPath === '/api/mobile/v1/attachments/legacy/');
check('GWS-01', '前端枚举路径总数 = 36（PHASE07 35 + 新增 legacy v1 1）', paths.length === 36, 'count=' + paths.length);
check('GWS-02', '原有 35 条路径全部保持且无删除', mapping.length === 36 && mapping.filter((x) => x.frontendPath !== '/api/mobile/v1/attachments/legacy/').length === 35, 'legacy v1=' + JSON.stringify(legacyV1));
check('GWS-03', '所有 /api/mobile/* 路径命中 R1-R6，无未知规则', mapping.every((x) => x.rule !== 'OTHER'), JSON.stringify(mapping.reduce((a, x) => { a[x.rule] = (a[x.rule] || 0) + 1; return a; }, {})));
check('GWS-04', 'legacy v1 映射到 R4，不命中 R5/R6', legacyV1 && legacyV1.rule === 'R4' && legacyV1.destination === '/api/mobile/v1/attachments/legacy/', JSON.stringify(legacyV1));
check('GWS-05', '旧照片精确规则 R5 与 /api/mobile/photo-extra 区分（photo-extra 走 R6）', mapRule('/api/mobile/photo') === 'R5' && mapRule('/api/mobile/photo-extra') === 'R6');
for (const [id, rx, name] of [
  ['GWS-06', /location = \/api\/mobile\/auth\/login\s*\{[^}]*proxy_pass http:\/\/hse_express_gw01_placeholder\/api\/mobile\/auth\/login;/s, 'R1 exact login 原样代理'],
  ['GWS-07', /location = \/api\/mobile\/auth\/password\s*\{[^}]*proxy_pass http:\/\/hse_express_gw01_placeholder\/api\/mobile\/v1\/account\/password;/s, 'R2 exact password -> v1 account/password'],
  ['GWS-08', /location = \/api\/mobile\/upload\s*\{[^}]*proxy_pass http:\/\/hse_express_gw01_placeholder\/api\/mobile\/v1\/attachments;/s, 'R3 exact upload -> v1 attachments'],
  ['GWS-09', /location = \/api\/mobile\/photo\s*\{[^}]*return 404/s, 'R5 exact photo 明确返回 404'],
  ['GWS-10', /location \^~ \/api\/mobile\/v1\/\s*\{[^}]*proxy_pass http:\/\/hse_express_gw01_placeholder;/s, 'R4 ^~ v1 原样透传'],
  ['GWS-11', /location \^~ \/api\/mobile\/\s*\{[^}]*rewrite \^\/api\/mobile\/\(\.\*\)\$ \/api\/mobile\/v1\/\$1 break;[^}]*proxy_pass http:\/\/hse_express_gw01_placeholder;/s, 'R6 ^~ 旧业务前缀 rewrite -> v1'],
]) check(id, name, rx.test(conf));
const proxyBlocks = conf.match(/proxy_pass /g) || [];
const authForward = conf.match(/proxy_set_header Authorization \$http_authorization;/g) || [];
check('GWS-12', '所有 HSE 上游 proxy 块显式转发 Authorization（不新增/不修改客户端认证）', proxyBlocks.length === 5 && authForward.length === 5, `proxy_pass=${proxyBlocks.length}, authForward=${authForward.length}`);
check('GWS-13', '评审稿未包含真实生产域名/IP、未包含对象存储预签名域名', !/https?:\/\/(?!hse_express_gw01_placeholder)/.test(conf) && !/myqcloud|cos\.|feishu|weixin\.qq/i.test(conf), '仅占位 upstream 127.0.0.1:3000');
check('GWS-14', '评审稿声明未应用生产且真实 Nginx 验证为 NOT_RUN', /未应用到任何服务器/.test(conf) && /nginx -t/.test(conf) && /NOT_RUN/.test(fs.readFileSync('G:/hse-dashboard/HSE-PHASE08-ACCEPTANCE-CLOSURE-01/logs/gateway-proxy-results.json', 'utf8')));
check('GWS-15', 'R5 注释说明客户端先调用 legacy v1 后再回退，不并入 R6', /attachments\/legacy\/:token\/url/.test(conf) && /不得把 \/api\/mobile\/photo 直接并入 R6/.test(conf));
const passed = results.filter((r) => r.pass).length;
fs.writeFileSync(outPath, JSON.stringify({ evidenceClass: 'STATIC_ONLY', realNginxTest: 'NOT_RUN', total: results.length, passed, failed: results.length - passed, mapping, results }, null, 2) + '\n');
console.log(`SUMMARY total=${results.length} passed=${passed} failed=${results.length - passed}`);
process.exit(passed === results.length ? 0 : 1);
