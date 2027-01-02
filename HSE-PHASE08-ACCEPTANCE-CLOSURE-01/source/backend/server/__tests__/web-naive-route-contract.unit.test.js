'use strict';

/**
 * P1-09 · web-naive → Express 路由契约测试（纯本地 mock + 真实 Express Router stack，不连数据库/不启动监听）
 *
 * 1. 从真实后端 router.stack 读取 layer.route.path 与 layer.route.methods，并结合 app.js 源码中的挂载前缀构造后端路由表；
 * 2. 解析修改后 web-naive 4 个目标 api/hse/*.ts 中的 requestClient.* / download 调用点，验证 method+完整 path 全部命中真实路由；
 * 3. 验证改造前失配的旧 method+path（仍属非法路由的部分）确实不命中，证明匹配器有区分能力；
 * 4. 源码 grep 断言：无把 '123456' 作为默认/示例提交密码的代码模式，roles/workflow 无伪造数据兜底，不改 token 黑名单。
 */

const fs = require('fs');
const path = require('path');

jest.mock('uuid', () => ({ v4: () => '00000000-0000-4000-8000-000000000000' }));
jest.mock('pdf-parse', () => jest.fn());
jest.mock('../config/db', () => ({
  pool: {
    query: jest.fn(async () => ({ rows: [], rowCount: 0 })),
    connect: jest.fn(async () => ({
      query: jest.fn(async () => ({ rows: [] })),
      release: jest.fn(),
    })),
  },
  isConnected: jest.fn(() => false),
  testConnection: jest.fn(async () => true),
}));

const pathToRegexp = require('path-to-regexp');

const SERVER_DIR = path.resolve(__dirname, '..');
const REPO_ROOT = path.resolve(SERVER_DIR, '..');
const APP_JS = path.join(SERVER_DIR, 'app.js');
const WEB_SRC = path.join(
  REPO_ROOT,
  '安全看板vben',
  'apps',
  'web-naive',
  'src',
);
const API_DIR = path.join(WEB_SRC, 'api', 'hse');

const appSrc = fs.readFileSync(APP_JS, 'utf8');

function escapeRegExp(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function findLine(absFile, predicate) {
  const lines = fs.readFileSync(absFile, 'utf8').split('\n');
  const idx = lines.findIndex((l) => predicate(l));
  return idx >= 0 ? idx + 1 : null;
}

function findMountInAppJs(mountPrefix, moduleRelPath) {
  // 找到 const xxx = require('./routes/<moduleRelPath>')
  const requireRe = new RegExp(
    `const\\s+([A-Za-z0-9_$]+)\\s*=\\s*require\\(['"]\\./routes/${escapeRegExp(moduleRelPath)}['"]\\)`
  );
  const rm = appSrc.match(requireRe);
  expect(rm).not.toBeNull();
  const varName = rm[1];
  const lines = appSrc.split('\n');
  const mountIdx = lines.findIndex((l) => {
    const m = l.match(/app\.use\(\s*['"]([^'"]+)['"]\s*,\s*(.+)/);
    return m && m[1] === mountPrefix && new RegExp(`\\b${varName}\\b`).test(m[2]);
  });
  expect(mountIdx).toBeGreaterThanOrEqual(0);
  return mountIdx + 1;
}

function joinUrl(prefix, p) {
  const a = String(prefix || '').replace(/\/+$/, '');
  const b = String(p || '').replace(/^\/+/, '');
  const joined = (a + '/' + b).replace(/\/+/g, '/');
  if (joined.length > 1 && joined.endsWith('/')) return joined.slice(0, -1);
  return joined || '/';
}

function findRouteDefinitionLine(absFile, methodLower, routePath) {
  if (!absFile || !fs.existsSync(absFile)) return null;
  const lines = fs.readFileSync(absFile, 'utf8').split('\n');
  const p = escapeRegExp(String(routePath));
  const re = new RegExp(`router\\.${methodLower}\\(\\s*['"\`]${p}['"\`]`);
  const idx = lines.findIndex((l) => re.test(l));
  return idx >= 0 ? idx + 1 : null;
}

const routerFileMap = new Map();
function registerRouterFiles(router, absFile, visited = new Set()) {
  if (!router || !Array.isArray(router.stack)) return;
  const key = require.resolve(absFile);
  if (visited.has(key)) return;
  visited.add(key);
  routerFileMap.set(router, key);
  const src = fs.readFileSync(key, 'utf8');
  for (const m of src.matchAll(/require\(['"](\.[^'"]+)['"]\)/g)) {
    try {
      const depPath = require.resolve(path.resolve(path.dirname(key), m[1]));
      const dep = require(depPath);
      if (dep && Array.isArray(dep.stack)) registerRouterFiles(dep, depPath, visited);
    } catch (_) {
      /* 忽略非路由依赖 */
    }
  }
}

function collectRouterStack(router, prefix, out) {
  for (const layer of router.stack || []) {
    if (layer.route) {
      const methods = Object.keys(layer.route.methods || {}).filter((m) => m !== '_all');
      const paths = Array.isArray(layer.route.path) ? layer.route.path : [layer.route.path];
      for (const rp of paths) {
        for (const m of methods) {
          const ownFile = routerFileMap.get(router) || '';
          out.push({
            method: m.toUpperCase(),
            path: joinUrl(prefix, rp),
            localPath: String(rp),
            sourceFile: ownFile ? path.relative(REPO_ROOT, ownFile).replace(/\\/g, '/') : '',
            routeLine: findRouteDefinitionLine(ownFile, m, rp),
          });
        }
      }
    } else if (layer.handle && Array.isArray(layer.handle.stack)) {
      // 聚合路由（routes/insurance.js）统一使用 router.use('/', subRouter) 根挂载
      let subPrefix = '/';
      if (layer.regexp && layer.keys && layer.keys.length === 0) {
        const src = layer.regexp.source || '';
        const m = src.match(/^\^\\\/([a-zA-Z0-9_-]+)\\?\/?/);
        if (m && !src.includes('(?=')) subPrefix = '/' + m[1];
      }
      collectRouterStack(layer.handle, joinUrl(prefix, subPrefix), out);
    }
  }
  return out;
}

function buildBackendRouteTable() {
  const specs = [
    { mount: '/api/core/users', mod: './routes/users', varRel: 'users' },
    { mount: '/api/core/roles', mod: './routes/roles', varRel: 'roles' },
    { mount: '/api/core/menus', mod: './routes/menus', varRel: 'menus' },
    { mount: '/api/hse/notifications', mod: './routes/notifications', varRel: 'notifications' },
    { mount: '/api/hse/workflow', mod: './routes/workflow', varRel: 'workflow' },
    { mount: '/api/insurance', mod: './routes/insurance', varRel: 'insurance' },
    { mount: '/api', mod: './routes/vben-compat', varRel: 'vben-compat' },
  ];
  const routes = [];
  for (const s of specs) {
    const appLine = findMountInAppJs(s.mount, s.varRel);
    // 断言 app.js 中该挂载前缀与路由变量精确绑定（findMountInAppJs 内已 expect）
    expect(appLine).toBeGreaterThan(0);
    const modAbs = path.resolve(SERVER_DIR, s.mod);
    const mod = require(modAbs);
    if (s.varRel === 'insurance') {
      const aggSrc = fs.readFileSync(modAbs + '.js', 'utf8');
      for (const m of aggSrc.matchAll(/router\.use\(\s*['"]([^'"]+)['"]/g)) {
        expect(m[1]).toBe('/');
      }
    }
    if (s.varRel === 'vben-compat') {
      // vben-compat 仅直接注册路由，无嵌套 router.use
      expect((mod.stack || []).filter((l) => !l.route && l.handle && l.handle.stack).length).toBe(0);
    }
    registerRouterFiles(mod, modAbs + '.js');
    const local = [];
    collectRouterStack(mod, s.mount, local);
    for (const r of local) routes.push({ ...r, appMount: s.mount, appJsLine: appLine });
  }
  const compiled = routes.map((r) => ({
    ...r,
    re: pathToRegexp(r.path, [], { sensitive: false, strict: false }),
  }));
  return { routes, compiled };
}

function extractApiCallSites(fileName) {
  const abs = path.join(API_DIR, fileName);
  const src = fs.readFileSync(abs, 'utf8');
  const re = /requestClient\.(get|post|put|patch|delete|download)\s*(?:<[^>]*>)?\s*\(\s*(`[^`]*`|'[^']*'|"[^"]*")/g;
  const out = [];
  let m;
  while ((m = re.exec(src)) !== null) {
    const clientMethod = m[1];
    const httpMethod = clientMethod === 'download' ? 'GET' : clientMethod.toUpperCase();
    const rawUrl = m[2].slice(1, -1);
    const fullUrl = '/api' + rawUrl;
    // 对模板参数展开：kind 是联合类型 'policies' | 'other'，其余用样例值 123
    const exprs = [...rawUrl.matchAll(/\$\{([^}]+)\}/g)].map((x) => x[1].trim());
    let samplePaths = [fullUrl];
    for (const expr of exprs) {
      const candidates = expr === 'kind' ? ['policies', 'other'] : ['123'];
      const next = [];
      for (const s of samplePaths) {
        for (const c of candidates) {
          const startIdx = s.indexOf('${');
          next.push(s.slice(0, startIdx) + c + s.slice(s.indexOf('}', startIdx) + 1));
        }
      }
      samplePaths = next;
    }
    out.push({
      file: `src/api/hse/${fileName}`,
      line: src.slice(0, m.index).split('\n').length,
      clientMethod,
      httpMethod,
      url: rawUrl,
      fullUrl,
      samplePaths,
    });
  }
  return { src, calls: out };
}

function readSlice(src, fnName) {
  const start = src.indexOf(`export async function ${fnName}`);
  expect(start).toBeGreaterThanOrEqual(0);
  const next = src.indexOf('\nexport ', start + 10);
  return src.slice(start, next === -1 ? src.length : next);
}

const { compiled } = buildBackendRouteTable();

function matchingRoutes(method, samplePath) {
  const upper = method.toUpperCase();
  return compiled.filter((r) => (r.method === upper || r.method === '_all') && r.re.test(samplePath));
}

describe('P1-09 · web-naive 8 处失配修复后的真实路由契约', () => {
  test('4 个目标 API 文件中全部 requestClient 调用点的 method+完整路径均命中后端真实注册路由（0 失配）', () => {
    const files = ['system.ts', 'notifications.ts', 'workflow.ts', 'insurance.ts'];
    const missing = [];
    let total = 0;
    for (const f of files) {
      const { calls } = extractApiCallSites(f);
      total += calls.length;
      for (const c of calls) {
        for (const sp of c.samplePaths) {
          if (matchingRoutes(c.httpMethod, sp).length === 0) {
            missing.push(`${c.file}:${c.line} ${c.httpMethod} ${c.fullUrl} (sample ${sp})`);
          }
        }
      }
    }
    expect(total).toBeGreaterThanOrEqual(60);
    expect(missing).toEqual([]);
  });

  test('① 用户启停对齐 PATCH /api/core/users/:id/status（布尔 status）', () => {
    const { src } = extractApiCallSites('system.ts');
    const block = readSlice(src, 'updateUserStatus');
    expect(block).toContain('requestClient.patch');
    expect(block).not.toContain('requestClient.put');
    expect(block).toContain('`/core/users/${id}/status`');
    expect(matchingRoutes('PATCH', '/api/core/users/42/status').map((r) => `${r.method} ${r.path}`)).toContain(
      'PATCH /api/core/users/:id/status',
    );
  });

  test('② 重置密码对齐 POST /api/core/users/:id/reset-password 且请求体字段为 { password }', () => {
    const { src } = extractApiCallSites('system.ts');
    const block = readSlice(src, 'resetPassword');
    expect(block).toContain('requestClient.post');
    expect(block).not.toContain('requestClient.put');
    expect(block).toMatch(/`\s*\/core\/users\/\$\{id\}\/reset-password\s*`/);
    expect(block).toContain('{ password }');
    expect(block).not.toContain('newPassword');
    const hits = matchingRoutes('POST', '/api/core/users/42/reset-password');
    expect(hits.map((r) => `${r.method} ${r.path}`)).toEqual(
      expect.arrayContaining(['POST /api/core/users/:id/reset-password']),
    );
  });

  test('③ 角色权限：去掉双重 /core 拼接；读取走真实 GET /core/roles/:id 的 menuIds，保存走 PUT /core/roles/:id/permissions；菜单树走真实 GET /core/menus', () => {
    const { src } = extractApiCallSites('system.ts');
    expect(src).not.toMatch(/\/core\/roles\/\$\{roleId\}\/core\/menus/);

    const getBlock = readSlice(src, 'getRoleMenus');
    expect(getBlock).toContain('requestClient.get');
    expect(getBlock).toContain('`/core/roles/${roleId}`');
    expect(getBlock).toContain('menuIds');
    expect(matchingRoutes('GET', '/api/core/roles/5').some((r) => r.path === '/api/core/roles/:id')).toBe(true);

    const putBlock = readSlice(src, 'assignRoleMenus');
    expect(putBlock).toContain('requestClient.put');
    expect(putBlock).toContain('`/core/roles/${roleId}/permissions`');
    expect(putBlock).toContain('{ menuIds }');
    expect(
      matchingRoutes('PUT', '/api/core/roles/5/permissions').some(
        (r) => r.path === '/api/core/roles/:id/permissions',
      ),
    ).toBe(true);

    const listBlock = readSlice(src, 'getMenuList');
    expect(listBlock).toContain("'/core/menus'");
    expect(matchingRoutes('GET', '/api/core/menus').some((r) => r.path === '/api/core/menus')).toBe(true);

    // 后端确实存在 PUT /roles/:id/permissions，而不存在 GET /roles/:id/permissions（准备报告笔误核实）
    expect(matchingRoutes('GET', '/api/core/roles/5/permissions').length).toBe(0);
    expect(matchingRoutes('PUT', '/api/core/roles/5/permissions').length).toBeGreaterThan(0);
  });

  test('④ 通知全部已读对齐 PUT /api/hse/notifications/read-all', () => {
    const { src } = extractApiCallSites('notifications.ts');
    const block = readSlice(src, 'markAllAsRead');
    expect(block).toContain("requestClient.put('/hse/notifications/read-all')");
    expect(src).not.toContain('mark-all-read');
    expect(matchingRoutes('PUT', '/api/hse/notifications/read-all').map((r) => r.path)).toContain(
      '/api/hse/notifications/read-all',
    );
  });

  test('⑤ 流程历史改用 GET /api/hse/workflow/instances/:id 返回的 history 字段，不再请求不存在的 /history', () => {
    const { src } = extractApiCallSites('workflow.ts');
    const block = readSlice(src, 'getTaskHistory');
    expect(block).toContain('`/hse/workflow/instances/${instanceId}`');
    expect(block).not.toContain('/history`');
    expect(block).toContain('history');
    expect(src).not.toContain('instanceId}/history');
    const hits = matchingRoutes('GET', '/api/hse/workflow/instances/77');
    expect(hits.some((r) => r.sourceFile === 'server/routes/workflow.js' && r.path === '/api/hse/workflow/instances/:id')).toBe(true);
  });

  test('⑥ 其它保险导出 GET /api/insurance/other/export 命中 other.js 真实路由；死详情接口已清除且无残留调用方', () => {
    const { src } = extractApiCallSites('insurance.ts');
    const block = readSlice(src, 'exportOtherInsurance');
    expect(block).toContain("requestClient.download('/insurance/other/export'");
    expect(matchingRoutes('GET', '/api/insurance/other/export').map((r) => `${r.sourceFile}:${r.routeLine}`)).toEqual(
      expect.arrayContaining([
        expect.stringMatching(/^server\/routes\/insurance\/other\.js:\d+$/),
      ]),
    );
    expect(src).not.toContain('getOtherInsuranceDetail');
    // GET /insurance/other/:id 不存在，但 PUT/DELETE /insurance/other/:id 真实存在，故只禁止 GET 调用该 URL
    expect(src).not.toMatch(/requestClient\.get\s*(?:<[^>]*>)?\s*\(\s*`\s*\/insurance\/other\/\$\{id\}\s*`/);

    // 全 web-naive/src 范围递归扫描确认 0 引用
    const refs = [];
    function walk(dir) {
      for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        const p = path.join(dir, e.name);
        if (e.isDirectory()) walk(p);
        else if (/\.(ts|vue|js)$/.test(e.name)) {
          const content = fs.readFileSync(p, 'utf8');
          if (content.includes('getOtherInsuranceDetail')) refs.push(p);
        }
      }
    }
    walk(WEB_SRC);
    expect(refs).toEqual([]);
  });
});

describe('P1-09 · 匹配器区分能力与改造前失配证明（非橡皮图章）', () => {
  test('改造前 8 个失配前端 URL 字面量均已从修改后的 4 个 TS 文件移除', () => {
    const systemTs = fs.readFileSync(path.join(API_DIR, 'system.ts'), 'utf8');
    const notifTs = fs.readFileSync(path.join(API_DIR, 'notifications.ts'), 'utf8');
    const wfTs = fs.readFileSync(path.join(API_DIR, 'workflow.ts'), 'utf8');
    const insTs = fs.readFileSync(path.join(API_DIR, 'insurance.ts'), 'utf8');

    expect(systemTs).not.toContain("requestClient.put(`/core/users/${id}/status`");
    expect(systemTs).not.toContain("requestClient.put(`/core/users/${id}/reset-password`");
    expect(systemTs).not.toContain('/core/roles/${roleId}/core/menus');
    expect(notifTs).not.toContain('/hse/notifications/mark-all-read');
    expect(wfTs).not.toContain('/hse/workflow/instances/${instanceId}/history');
    expect(insTs).not.toMatch(/requestClient\.get\s*(?:<[^>]*>)?\s*\(\s*`\s*\/insurance\/other\/\$\{id\}\s*`/);
  });

  test('改造前 8 处中仍为非法后端路由的 7 个旧 method+path 在当前真实路由表中同样 0 命中；导出端点方法严格为 GET', () => {
    const stillInvalidBeforePairs = [
      ['PUT', '/api/core/users/123/status'],
      ['PUT', '/api/core/users/123/reset-password'],
      ['GET', '/api/core/roles/123/core/menus'],
      ['PUT', '/api/core/roles/123/core/menus'],
      ['PUT', '/api/hse/notifications/mark-all-read'],
      ['GET', '/api/hse/workflow/instances/123/history'],
      ['GET', '/api/insurance/other/123'],
    ];
    for (const [method, p] of stillInvalidBeforePairs) {
      expect(matchingRoutes(method, p)).toHaveLength(0);
    }
    // 第 8 处旧 GET /api/insurance/other/export 属于后端原先缺失的路由（见改造前 contract-before.json 缺失清单），
    // 本轮按授权在 other.js 补齐 GET 路由；证明匹配器在 method 上严格区分：
    // （注：PUT/DELETE /other/:id 参数路由确实存在，故非 GET 方法用无对应参数路由的 POST/PATCH 验证严格区分）
    expect(matchingRoutes('POST', '/api/insurance/other/export')).toHaveLength(0);
    expect(matchingRoutes('PATCH', '/api/insurance/other/export')).toHaveLength(0);
    expect(matchingRoutes('GET', '/api/insurance/other/export')).toHaveLength(1);
  });
});

describe('P1-09 · 弱口令硬编码与伪造兜底源码静态断言', () => {
  test('前端 users/index.vue 与 system.ts 完全不包含 123456，且无任何 password=123456 赋值/默认提交', () => {
    const usersVue = fs.readFileSync(
      path.join(WEB_SRC, 'views', 'system', 'users', 'index.vue'),
      'utf8',
    );
    const systemTs = fs.readFileSync(path.join(API_DIR, 'system.ts'), 'utf8');
    expect(usersVue).not.toContain('123456');
    expect(systemTs).not.toContain('123456');
    expect(usersVue).not.toMatch(/password\s*[:=]\s*['"]123456['"]/i);
    expect(systemTs).not.toMatch(/password\s*[:=]\s*['"]123456['"]/i);
    expect(usersVue).toContain('window.crypto.getRandomValues');
  });

  test("后端 users.js 中 '123456' 仅出现在弱口令拒绝黑名单 Set 内，绝不作为赋值/默认值", () => {
    const usersJs = fs.readFileSync(path.join(SERVER_DIR, 'routes', 'users.js'), 'utf8');
    expect(usersJs).not.toMatch(/password\s*[:=]\s*['"]123456['"]/i);
    const setMatch = usersJs.match(/const COMMON_WEAK_PASSWORDS = new Set\(\[[\s\S]*?\]\);/);
    expect(setMatch).not.toBeNull();
    expect(setMatch[0]).toContain("'123456'");
    const outsideSet = usersJs.replace(setMatch[0], '');
    expect(outsideSet).not.toContain('123456');
  });

  test('后端 reset-password handler 在任何 bcrypt.hash / UPDATE 前执行强度最终门禁，且不触碰 token_blacklist', () => {
    const usersJs = fs.readFileSync(path.join(SERVER_DIR, 'routes', 'users.js'), 'utf8');
    const start = usersJs.indexOf("router.post('/:id/reset-password'");
    expect(start).toBeGreaterThan(0);
    const block = usersJs.slice(start);
    const gateIdx = block.indexOf('getResetPasswordWeakReason(password)');
    const hashIdx = block.indexOf('bcrypt.hash(');
    const updateIdx = block.indexOf('UPDATE users SET password_hash');
    expect(gateIdx).toBeGreaterThan(0);
    expect(hashIdx).toBeGreaterThan(gateIdx);
    expect(updateIdx).toBeGreaterThan(hashIdx);
    expect(block).not.toMatch(/token_blacklist/i);
    expect(block).not.toMatch(/blacklistToken\(/);
  });

  test('角色权限抽屉无伪造菜单/勾选兜底；工作流历史视图失败时不伪造单条历史数据', () => {
    const rolesVue = fs.readFileSync(
      path.join(WEB_SRC, 'views', 'system', 'roles', 'index.vue'),
      'utf8',
    );
    const workflowVue = fs.readFileSync(
      path.join(WEB_SRC, 'views', 'hse', 'workflow', 'index.vue'),
      'utf8',
    );
    expect(rolesVue).not.toContain('getFallbackMenuTree');
    expect(rolesVue).not.toContain('[1, 11, 12, 2, 21]');
    expect(rolesVue).toContain('permissionLoadFailed');
    expect(workflowVue).not.toMatch(/taskHistory\.value\s*=\s*\[\s*\{/);
    expect(workflowVue).toContain('taskHistory.value = []');
  });
});
