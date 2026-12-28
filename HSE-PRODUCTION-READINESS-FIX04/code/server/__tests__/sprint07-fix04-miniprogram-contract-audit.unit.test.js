'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { audit } = require('../scripts/audit-miniprogram-mobile-calls.cjs');

const tmpRoots = [];
afterAll(() => {
  for (const dir of tmpRoots) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch (_) { /* ignore */ }
  }
});

function writeFile(root, rel, content) {
  const full = path.join(root, rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content, 'utf8');
}

/**
 * 构造最小真实源码树：server/app.js + routes/mobileV1.js + routes/mobileV1Legacy.js + services/mobileV1OpsService.js
 * + miniprogram 调用页面。所有源码都是审计脚本实际解析的 JS/TS 文本。
 */
function makeFixture(opts = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hse-fix04-wpc-'));
  tmpRoots.push(root);
  const appMount = opts.appMount !== false;
  const globalAuth = opts.globalAuth !== false;
  const routerGuard = opts.routerGuard !== false;
  const mountPrefix = opts.mountPrefix || '/legacy';
  const appLines = ["const app = require('express')();"];
  if (globalAuth) appLines.push("app.use('/api', authMiddleware);");
  if (appMount) appLines.push(`app.use('/api/mobile/v1', require('./routes/mobileV1'));`);
  appLines.push('module.exports = app;');
  writeFile(root, 'server/app.js', appLines.join('\n'));

  const entryLines = ["const express = require('express');", "const router = express.Router();"];
  if (routerGuard) entryLines.push('router.use(mobileAuthGuard);');
  entryLines.push(`router.use('${mountPrefix}', require('./mobileV1Legacy'));`);
  entryLines.push('module.exports = router;');
  writeFile(root, 'server/routes/mobileV1.js', entryLines.join('\n'));

  const routeLines = [
    "const express = require('express');",
    "const router = express.Router();",
    "const svc = require('../services/mobileV1OpsService');",
    "function wrap(fn) { return (req, res) => { const out = fn(req); res.json(out); }; }",
    "function getDb() { throw new Error('db-stub'); }",
    "function actor(req) { return req.actor || req.user || {}; }",
  ];
  for (const r of opts.routes || []) {
    const handler = r.handler || `wrap((req, ${r.method === 'GET' ? 'q' : 'body'}) => svc.${r.service} (getDb(), actor(req), ${r.method === 'GET' ? 'q' : 'body'}))`;
    routeLines.push(`router.${r.method.toLowerCase()}('${r.routePath || '/thing'}', ${handler});`);
  }
  routeLines.push('module.exports = router;');
  writeFile(root, 'server/routes/mobileV1Legacy.js', routeLines.join('\n'));

  const serviceLines = [];
  for (const [name, body] of Object.entries(opts.services || {})) {
    serviceLines.push(`async function ${name}(db, actor, payload = {}) { ${body} return { ok: true }; }`);
  }
  writeFile(root, 'server/services/mobileV1OpsService.js', serviceLines.join('\n'));
  writeFile(root, 'miniprogram/miniprogram/pages/test/test.ts', opts.mini || 'export const x = 1;\n');
  return root;
}

const GET_QUERY_ROUTE = { method: 'GET', service: 'getThing' };
const POST_BODY_ROUTE = { method: 'POST', service: 'postThing' };
const services = {
  getThing: "return { ok: true, id: payload.id };",
  postThing: "return { ok: true, name: payload.name };",
};

describe('FIX04 WP-C 接口契约反例', () => {
  test('反例1：小程序 GET，Express 只有 POST → 必须判定 method_mismatch', () => {
    const root = makeFixture({
      routes: [POST_BODY_ROUTE],
      services,
      mini: "export async function f(){ return apiGet('/api/mobile/v1/legacy/thing'); }\n",
    });
    const report = audit(root);
    expect(report.cutover_ready).toBe(false);
    expect(report.call_mappings[0].mismatches.some((m) => m.startsWith('method_mismatch'))).toBe(true);
    expect(report.call_mappings[0].matched).toBe(false);
  });

  test('反例2：小程序 POST，Express 只有 GET → 必须判定 method_mismatch', () => {
    const root = makeFixture({
      routes: [GET_QUERY_ROUTE],
      services,
      mini: "export async function f(){ return apiPost('/api/mobile/v1/legacy/thing', { name: 'n' }); }\n",
    });
    const report = audit(root);
    expect(report.cutover_ready).toBe(false);
    expect(report.call_mappings[0].mismatches.some((m) => m.startsWith('method_mismatch'))).toBe(true);
  });

  test('反例3a：POST 路径一致但参数位置不同（小程序 query 传参，Express 读 body）→ 必须识别', () => {
    const root = makeFixture({
      routes: [POST_BODY_ROUTE],
      services,
      mini: "export async function f(){ return request('/api/mobile/v1/legacy/thing?name=n', { method: 'POST' }); }\n",
    });
    const report = audit(root);
    expect(report.cutover_ready).toBe(false);
    expect(report.call_mappings[0].mismatches).toContain('parameter_location_mismatch:query_on_post');
    expect(report.call_mappings[0].matched).toBe(false);
  });

  test('反例3b：GET 路径一致但发送 body（Express 读 query）→ 必须识别 body_on_get', () => {
    const root = makeFixture({
      routes: [{ ...GET_QUERY_ROUTE, handler: 'wrap((req, body) => svc.getThing(getDb(), actor(req), body))' }],
      services: { getThing: 'return { ok: true, id: payload.id };' },
      mini: "export async function f(){ return request('/api/mobile/v1/legacy/thing', { method: 'GET', data: { id: 1 } }); }\n",
    });
    const report = audit(root);
    expect(report.cutover_ready).toBe(false);
    expect(report.call_mappings[0].mismatches).toContain('parameter_location_mismatch:body_on_get');
  });

  test('反例4：路由在子文件存在但未挂载到 app → 不得判定覆盖', () => {
    const root = makeFixture({
      appMount: false,
      routes: [GET_QUERY_ROUTE],
      services,
      mini: "export async function f(){ return apiGet('/api/mobile/v1/legacy/thing'); }\n",
    });
    const report = audit(root);
    expect(report.express_v1_routes[0].mounted).toBe(false);
    expect(report.cutover_ready).toBe(false);
    expect(report.call_mappings[0].mismatches).toContain('route_not_mounted');
  });

  test('反例5：路由存在且挂载，但 handler 没有真实业务处理 → 不得判定完整覆盖', () => {
    const root = makeFixture({
      routes: [{ method: 'GET', routePath: '/thing', handler: '(_req, res) => res.json({ ok: true })' }],
      services,
      mini: "export async function f(){ return apiGet('/api/mobile/v1/legacy/thing'); }\n",
    });
    const report = audit(root);
    expect(report.interface_mapping[0].business_handler).toBe(false);
    expect(report.cutover_ready).toBe(false);
    expect(report.call_mappings[0].mismatches).toContain('no_business_handler');
  });

  test('反例6：未知动态路径不得被已有动态路由误判覆盖', () => {
    const root = makeFixture({
      routes: [{ method: 'GET', routePath: '/files/:id/url', service: 'getThing' }],
      services,
      mini: "export async function f(){ return apiGet('/api/mobile/v1/legacy/files/123/url'); }\nexport async function g(){ return apiGet('/api/mobile/v1/legacy/files/123/extra'); }\n",
    });
    const report = audit(root);
    expect(report.cutover_ready).toBe(false);
    expect(report.v1_paths_unmatched).toEqual(['/api/mobile/v1/legacy/files/123/extra']);
    const bad = report.call_mappings.find((c) => c.pathname.endsWith('/extra'));
    expect(bad.mismatches).toContain('path_not_registered');
    const good = report.call_mappings.find((c) => c.pathname.endsWith('/123/url'));
    expect(good.matched).toBe(true);
    expect(good.matched_route.path).toBe('/api/mobile/v1/legacy/files/:id/url');
  });

  test('反例7：同一路径多 HTTP 方法分别核对（GET+POST 均匹配），且缺失方法仍报 method_mismatch', () => {
    const rootBoth = makeFixture({
      routes: [GET_QUERY_ROUTE, POST_BODY_ROUTE],
      services,
      mini: "export async function f(){ return apiGet('/api/mobile/v1/legacy/thing?id=1'); }\nexport async function g(){ return apiPost('/api/mobile/v1/legacy/thing', { name: 'n' }); }\n",
    });
    const okReport = audit(rootBoth);
    expect(okReport.cutover_ready).toBe(true);
    expect(okReport.express_v1_route_count).toBe(2);
    expect(okReport.call_mappings.map((c) => c.matched_route.method).sort()).toEqual(['GET', 'POST']);

    const rootOnlyGet = makeFixture({
      routes: [GET_QUERY_ROUTE],
      services,
      mini: "export async function f(){ return apiGet('/api/mobile/v1/legacy/thing?id=1'); }\nexport async function g(){ return apiPost('/api/mobile/v1/legacy/thing', { name: 'n' }); }\n",
    });
    const badReport = audit(rootOnlyGet);
    expect(badReport.cutover_ready).toBe(false);
    const postCall = badReport.call_mappings.find((c) => c.method === 'POST');
    expect(postCall.mismatches.some((m) => m.startsWith('method_mismatch(available=GET)'))).toBe(true);
  });

  test('补充：认证挂载链缺失（未挂 mobileAuthGuard）→ 不得判定 cutover_ready', () => {
    const root = makeFixture({
      routerGuard: false,
      routes: [GET_QUERY_ROUTE],
      services,
      mini: "export async function f(){ return apiGet('/api/mobile/v1/legacy/thing?id=1'); }\n",
    });
    const report = audit(root);
    expect(report.express_v1_routes[0].auth_ok).toBe(false);
    expect(report.call_mappings[0].mismatches).toContain('auth_chain_missing');
    expect(report.cutover_ready).toBe(false);
  });

  test('补充：POST body 字段全部不匹配且非透传 → parameter_name_mismatch', () => {
    const root = makeFixture({
      routes: [POST_BODY_ROUTE],
      services,
      mini: "export async function f(){ return apiPost('/api/mobile/v1/legacy/thing', { wrong: 'n' }); }\n",
    });
    const report = audit(root);
    expect(report.cutover_ready).toBe(false);
    expect(report.call_mappings[0].mismatches).toContain('parameter_name_mismatch:body');
  });
});