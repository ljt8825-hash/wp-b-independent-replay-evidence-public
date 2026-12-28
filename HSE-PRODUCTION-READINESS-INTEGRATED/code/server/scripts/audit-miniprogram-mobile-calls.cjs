#!/usr/bin/env node
'use strict';

/**
 * 小程序移动端 API 静态盘点（只读，不修改小程序）。
 * 1. 列出 Express 实际挂载的 /api/mobile/v1/* 路由（从 mobileV1.js 及其子路由源码解析，不硬编码清单）。
 * 2. 检查小程序是否仍存在旧 `/api/mobile/*`（非 v1）调用。
 * 3. 检查小程序调用的 `/api/mobile/v1/*` 路径是否全部能在 Express 路由中匹配。
 */
const fs = require('fs');
const path = require('path');

function walk(dir, out = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) walk(full, out);
    else if (e.isFile() && ['.ts', '.js'].includes(path.extname(e.name))) out.push(full);
  }
  return out;
}

function isCommentLine(line) {
  const t = line.trim();
  return t.startsWith('//') || t.startsWith('*') || t.startsWith('/*');
}

function inferMethod(line, pathname) {
  if (/apiPost|mobileApiPost|method:\s*['"]POST['"]/.test(line)) return 'POST';
  if (/apiGet|mobileApiGet|method:\s*['"]GET['"]/.test(line)) return 'GET';
  if (/upload|photo/.test(pathname) && /upload/i.test(pathname)) return 'POST';
  return 'GET';
}

function joinRoute(prefix, routePath) {
  const p = String(routePath || '').trim();
  const pre = String(prefix || '').trim();
  if (p === '/' || p === '') return pre || '';
  return (pre + '/' + p.replace(/^\/+/, '')).replace(/\/+/g, '/');
}

/** 解析 mobileV1.js 的子路由挂载前缀，再读取各子路由文件中的 router.get/post 定义。 */
function collectExpressV1Routes(rootDir) {
  const routesDir = path.join(rootDir, 'server', 'routes');
  const entryPath = path.join(routesDir, 'mobileV1.js');
  const prefixes = new Map();
  let entry = '';
  try { entry = fs.readFileSync(entryPath, 'utf8'); } catch (_err) { return []; }
  const useRe = /router\.use\(\s*['"]([^'"]*)['"]\s*,\s*require\(\s*['"]\.\/([^'"]+)['"]\s*\)\s*\)/g;
  let m;
  while ((m = useRe.exec(entry))) {
    const prefix = m[1] === '/' ? '' : m[1];
    prefixes.set(m[2], prefix);
  }
  const routes = [];
  const routeRe = /router\.(get|post|put|patch|delete)\(\s*['"]([^'"]+)['"]/g;
  for (const [mod, prefix] of prefixes.entries()) {
    const fileName = mod.endsWith('.js') ? mod : `${mod}.js`;
    const full = path.join(routesDir, fileName);
    if (!fs.existsSync(full)) continue;
    const text = fs.readFileSync(full, 'utf8');
    let r;
    while ((r = routeRe.exec(text))) {
      const method = r[1].toUpperCase();
      const routePath = '/api/mobile/v1' + joinRoute(prefix, r[2]);
      routes.push({ method, path: routePath.replace(/\/+$/, '') || '/api/mobile/v1', file: `server/routes/${fileName}` });
    }
  }
  return routes;
}

function routePatternToRegex(routePath) {
  const escaped = routePath
    .split('/')
    .map((seg) => (seg.startsWith(':') ? '[^/]+' : seg.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')))
    .join('/');
  return new RegExp(`^${escaped}$`);
}

function audit(rootDir) {
  const miniRoot = path.join(rootDir, 'miniprogram', 'miniprogram');
  const calls = [];
  const byPath = {};
  const v1ByPath = {};
  const expressRoutes = collectExpressV1Routes(rootDir);
  const routeMatchers = expressRoutes.map((r) => ({ ...r, re: routePatternToRegex(r.path) }));

  for (const full of walk(miniRoot)) {
    const rel = path.relative(rootDir, full).replace(/\\/g, '/');
    if (rel.endsWith('/api/client.ts')) continue; // 安全守卫中的路径分类常量，不是网络调用
    const lines = fs.readFileSync(full, 'utf8').split(/\r?\n/);
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i];
      if (isCommentLine(line)) continue;

      // 旧非 v1 `/api/mobile/*`（排除 `/api/mobile/v1`）
      const legacy = line.match(/['"`](\/api\/mobile\/(?!v1)[^'"`]*)['"`]/);
      if (legacy) {
        const rawPath = legacy[1];
        const pathname = rawPath.split('?')[0];
        const method = inferMethod(line, pathname);
        calls.push({
          file: rel, line: i + 1, method, raw_path: rawPath, pathname,
          disposition: 'blocked_missing_v1_route',
          reason: 'Express v1 尚未实现等价参数/响应/权限契约，禁止仅替换 URL',
        });
        byPath[pathname] = byPath[pathname] || { pathname, count: 0, files: new Set() };
        byPath[pathname].count += 1;
        byPath[pathname].files.add(rel);
      }

      // 新 v1 路径调用（覆盖路径和挂载契约，不把路径常量清单当运行时证据）
      const v1Matches = line.match(/\/api\/mobile\/v1\/[A-Za-z0-9_/:.-]*/g) || [];
      for (let rawPath of v1Matches) {
        if (/\/attachments\/$/.test(rawPath) && /['"]\/url['"]/.test(line)) rawPath += ':id/url';
        const pathname = rawPath.replace(/[?#].*$/, '').replace(/\/+$/, '');
        if (!pathname || pathname === '/api/mobile/v1') continue;
        const entry = v1ByPath[pathname] || { pathname, count: 0, files: new Set() };
        entry.count += 1;
        entry.files.add(rel);
        v1ByPath[pathname] = entry;
      }
    }
  }

  const endpoints = Object.values(byPath)
    .map((x) => ({ pathname: x.pathname, call_lines: x.count, files: [...x.files].sort(), disposition: 'blocked_missing_v1_route' }))
    .sort((a, b) => b.call_lines - a.call_lines || a.pathname.localeCompare(b.pathname));

  const v1Endpoints = Object.values(v1ByPath)
    .map((x) => {
      const matched = routeMatchers.filter((r) => r.re.test(x.pathname));
      return {
        pathname: x.pathname,
        call_lines: x.count,
        files: [...x.files].sort(),
        matched_routes: matched.map((r) => `${r.method} ${r.path}`),
        mounted: matched.length > 0,
      };
    })
    .sort((a, b) => a.pathname.localeCompare(b.pathname));
  const unmatchedV1 = v1Endpoints.filter((x) => !x.mounted).map((x) => x.pathname);

  return {
    schema: 'hse.miniprogram-mobile-calls.v2',
    existing_express_v1_routes: expressRoutes.map((r) => `${r.method} ${r.path}`),
    express_v1_route_count: expressRoutes.length,
    non_v1_call_lines: calls.length,
    distinct_non_v1_paths: endpoints.length,
    migrated_lines: v1Endpoints.reduce((sum, x) => sum + x.call_lines, 0),
    blocked_lines: calls.length,
    v1_call_lines: v1Endpoints.reduce((sum, x) => sum + x.call_lines, 0),
    distinct_v1_paths: v1Endpoints.length,
    v1_paths_unmatched: unmatchedV1,
    v1_endpoints: v1Endpoints,
    calls,
    endpoints,
    cutover_ready: calls.length === 0 && unmatchedV1.length === 0,
  };
}

if (require.main === module) {
  const args = process.argv.slice(2);
  const rootI = args.indexOf('--root'); const outI = args.indexOf('--out');
  const root = rootI >= 0 ? path.resolve(args[rootI + 1]) : path.resolve(__dirname, '..', '..');
  const report = audit(root);
  const text = JSON.stringify(report, null, 2) + '\n';
  if (outI >= 0) { fs.mkdirSync(path.dirname(path.resolve(args[outI + 1])), { recursive: true }); fs.writeFileSync(path.resolve(args[outI + 1]), text, 'utf8'); }
  process.stdout.write(text);
  process.exit(report.cutover_ready ? 0 : 1);
}
module.exports = { audit, collectExpressV1Routes };