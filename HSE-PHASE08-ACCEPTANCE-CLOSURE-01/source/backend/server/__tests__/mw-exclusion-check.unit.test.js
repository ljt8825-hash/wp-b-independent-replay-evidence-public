/**
 * P1-08（BG-13 / XWP-07）：
 * 1. `安全看板vben/apps/web-naive/scripts/check-prod-mw-exclusion.mjs` CLI 黑盒测试
 *    - 所有 dist 目录均为在 D:\hse-temp-cache\temp 下临时构造的 **synthetic fixture（合成测试夹具）**，
 *      绝不冒充真实 `vite build` 产物；测试后全部清理。
 *    - 验证：干净 dist（含 /mobile 与 mobile-* chunk）exit 0；/mw 路径、LocalTestTransport 标记、
 *      mw chunk 文件名、sourcemap 源路径、manifest 引用分别触发 exit 1；dist 不存在 fail-closed exit 1；
 *      --expect-mw 仅作对照自检；--static-only 明确输出 mode:"static-only" 且不冒充 dist 扫描。
 * 2. 直接转译并执行仓库真实的 `vite.config.ts` 与 `src/router/routes/index.ts`（用 server 已声明 devDependency typescript），
 *    真实调用生产剔除插件的 resolveId/load 钩子并执行路由装配代码，验证：
 *    - 生产构建下 mw.ts 被替换为 `export default []`，0 个动态 import（页面/layout/api 均不进入 Rollup 模块图）；
 *    - 生产 `routes` 与 `accessRoutes` 不含 `/mw`（含路径过滤层单独兜底验证）；
 *    - `/mobile`（`mobile.ts`）在内的全部其它 21 个路由模块完全不受影响；
 *    - 本地开发（非生产）`mw.ts` 原样保留、/mw 路由仍可装配。
 */
const fs = require('fs');
const path = require('path');
const { pathToFileURL } = require('node:url');
const { spawnSync } = require('child_process');
const ts = require('typescript');

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const WEB_NAIVE_DIR = path.join(REPO_ROOT, '安全看板vben', 'apps', 'web-naive');
const CHECK_SCRIPT = path.join(WEB_NAIVE_DIR, 'scripts', 'check-prod-mw-exclusion.mjs');
const VITE_CONFIG_PATH = path.join(WEB_NAIVE_DIR, 'vite.config.ts');
const ROUTE_INDEX_PATH = path.join(WEB_NAIVE_DIR, 'src', 'router', 'routes', 'index.ts');
const MW_MODULE_PATH = path.join(WEB_NAIVE_DIR, 'src', 'router', 'routes', 'modules', 'mw.ts');
const MOBILE_MODULE_PATH = path.join(WEB_NAIVE_DIR, 'src', 'router', 'routes', 'modules', 'mobile.ts');
const MODULES_DIR = path.join(WEB_NAIVE_DIR, 'src', 'router', 'routes', 'modules');

// 强制使用 D 盘临时目录，避免在 C 盘或仓库内写临时文件
const TMP_BASE = path.join('D:\\hse-temp-cache', 'temp', `mw-fixture-p108-${process.pid}`);

function runChecker(args) {
  const res = spawnSync(process.execPath, [CHECK_SCRIPT, ...args, '--json'], {
    encoding: 'utf8',
    timeout: 30000,
    env: { ...process.env, TEMP: 'D:\\hse-temp-cache\\temp', TMP: 'D:\\hse-temp-cache\\temp' },
  });
  let json = null;
  try {
    json = JSON.parse(res.stdout);
  } catch {
    json = null;
  }
  return { status: res.status, stdout: res.stdout || '', stderr: res.stderr || '', json };
}

function writeFile(base, rel, content) {
  const full = path.join(base, rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content, 'utf8');
  return full;
}

function createCleanSyntheticDist(name) {
  // 明确为 synthetic fixture（合成夹具），非真实 vite build 产物
  const dir = path.join(TMP_BASE, name);
  writeFile(dir, 'index.html', '<!doctype html><html><body><div id="app"></div><script type="module" src="/jse/index-app-AbCd1234.js"></script></body></html>');
  writeFile(dir, 'jse/index-app-AbCd1234.js', 'const routes=[{path:"/overview/safety-overview",name:"SafetyOverview"},{path:"/mobile/login",name:"MobileLogin"},{path:"/mobile",name:"MobileRoot"}];');
  writeFile(dir, 'js/mobile-BmCd1234.js', 'export const page="/mobile/index"; export const go=()=>"/mobile/grid/new";');
  writeFile(dir, 'css/mobile-BmCd1234.css', '.mobile-page{padding:4px;}');
  writeFile(dir, 'js/hazards-XyZ98765.js', 'export const perm="hse:hazard:view";');
  return dir;
}

describe('P1-08 check-prod-mw-exclusion.mjs 脚本（synthetic fixture 合成夹具测试）', () => {
  beforeAll(() => {
    fs.rmSync(TMP_BASE, { recursive: true, force: true });
    fs.mkdirSync(TMP_BASE, { recursive: true });
  });

  afterAll(() => {
    fs.rmSync(TMP_BASE, { recursive: true, force: true });
  });

  test('合成干净 dist（含 /mobile 路由与 mobile-* chunk）→ exit 0 且不产生任何误报', () => {
    const cleanDist = createCleanSyntheticDist('clean-dist');
    const r = runChecker(['--dist', cleanDist]);
    expect(r.stderr).toBe('');
    expect(r.json).not.toBeNull();
    expect(r.json.mode).toBe('dist-scan');
    expect(r.json.passed).toBe(true);
    expect(r.json.totalFindings).toBe(0);
    expect(r.status).toBe(0);
  });

  test('合成负向夹具：JS 内含 /mw 与 /mw/login 路由字面量 → exit 1 并报告 /mw-route-literal', () => {
    const dir = createCleanSyntheticDist('neg-route');
    writeFile(dir, 'js/router-extra-Ab12Cd34.js', 'const r=[{path:"/mw",name:"MwRoot",redirect:"/mw/home"}]; const u="/mw/login";');
    const r = runChecker(['--dist', dir]);
    expect(r.status).toBe(1);
    expect(r.json.passed).toBe(false);
    expect(r.json.totalFindings).toBeGreaterThan(0);
    expect(r.json.findings.some((f) => f.type === '/mw-route-literal')).toBe(true);
  });

  test('合成负向夹具：含 LocalTestTransport 类名标记 → exit 1', () => {
    const dir = createCleanSyntheticDist('neg-transport-class');
    writeFile(dir, 'js/transport-Ab12Cd34.js', 'class LocalTestTransport{} export const t=new LocalTestTransport();');
    const r = runChecker(['--dist', dir]);
    expect(r.status).toBe(1);
    expect(r.json.findings.some((f) => f.type === 'local-test-transport-marker')).toBe(true);
  });

  test('合成负向夹具：类名被 minify 改名但 LocalTestTransport 专属中文字符串仍在 → 仍 exit 1（抗压缩混淆验证）', () => {
    const dir = createCleanSyntheticDist('neg-transport-minified');
    writeFile(
      dir,
      'js/minified-Ab12Cd34.js',
      'class t{constructor(){this.label="本地 TEST（单机）",this.description="数据仅存本机浏览器（localStorage + IndexedDB）"}}',
    );
    const r = runChecker(['--dist', dir]);
    expect(r.status).toBe(1);
    expect(r.json.findings.some((f) => f.type === 'local-test-transport-marker')).toBe(true);
  });

  test('合成负向夹具：存在 mw chunk 文件（js/mw-*.js 或 css/mw-*.css）即使内容无标记 → exit 1', () => {
    const dir1 = createCleanSyntheticDist('neg-chunk-js');
    writeFile(dir1, 'js/mw-DroD-Gif.js', 'export default 1;');
    const r1 = runChecker(['--dist', dir1]);
    expect(r1.status).toBe(1);
    expect(r1.json.findings.some((f) => f.type === 'mw-chunk-filename')).toBe(true);

    const dir2 = createCleanSyntheticDist('neg-chunk-css');
    writeFile(dir2, 'css/mw-DYfOl38Y.css', '.mw-entry{display:block;}');
    const r2 = runChecker(['--dist', dir2]);
    expect(r2.status).toBe(1);
    expect(r2.json.findings.some((f) => f.type === 'mw-chunk-filename')).toBe(true);
  });

  test('合成负向夹具：source map sources 引用 mw 源文件路径 → exit 1（mw-sourcemap-source）', () => {
    const dir = createCleanSyntheticDist('neg-sourcemap');
    writeFile(
      dir,
      'js/record-Ab12Cd34.js.map',
      JSON.stringify({
        version: 3,
        sources: ['../../src/views/mw/record.vue', '../../src/api/mw/index.ts'],
        names: [],
        mappings: '',
      }),
    );
    const r = runChecker(['--dist', dir]);
    expect(r.status).toBe(1);
    expect(r.json.findings.some((f) => f.type === 'mw-sourcemap-source')).toBe(true);
  });

  test('manifest 检查：--manifest 指定外部 manifest 含 modules/mw.ts 或 mw chunk → exit 1；指定不存在 manifest → fail-closed exit 1', () => {
    const cleanDist = createCleanSyntheticDist('clean-for-manifest');
    const badManifest = writeFile(
      path.join(TMP_BASE, 'manifest-cases'),
      'manifest-bad.json',
      JSON.stringify({
        'src/router/routes/modules/mw.ts': { file: 'assets/m0.js', isEntry: true },
      }),
    );
    const r1 = runChecker(['--dist', cleanDist, '--manifest', badManifest]);
    expect(r1.status).toBe(1);
    expect(r1.json.findings.some((f) => f.type === 'manifest-mw-entry')).toBe(true);

    const autoManifestDist = createCleanSyntheticDist('manifest-inside-dist');
    writeFile(
      autoManifestDist,
      '.vite/manifest.json',
      JSON.stringify({ 'src/layouts/mw.vue': { file: 'js/layout-123.js' } }),
    );
    const r2 = runChecker(['--dist', autoManifestDist]);
    expect(r2.status).toBe(1);

    const missingManifest = path.join(TMP_BASE, 'does-not-exist-manifest.json');
    const r3 = runChecker(['--dist', cleanDist, '--manifest', missingManifest]);
    expect(r3.status).toBe(1);
    expect(r3.json.passed).toBe(false);
  });

  test('dist 目录不存在时默认 fail-closed → exit 1（绝不冒充通过）', () => {
    const missingDist = path.join(TMP_BASE, 'this-dist-does-not-exist');
    const r = runChecker(['--dist', missingDist]);
    expect(r.status).toBe(1);
    expect(r.json.passed).toBe(false);
    expect(r.json.mode).toBe('dist-scan');
    expect(r.json.errors.length).toBeGreaterThan(0);
  });

  test('--expect-mw 仅用于对照自检：含 mw 时 exit 0、干净时 exit 1（证明检查器不是恒返回 0 或 1）', () => {
    const cleanDist = createCleanSyntheticDist('clean-for-expect');
    const negDir = createCleanSyntheticDist('neg-for-expect');
    writeFile(negDir, 'js/index-zz99.js', 'const p="/mw/login";');

    const expectFound = runChecker(['--dist', negDir, '--expect-mw']);
    expect(expectFound.status).toBe(0);
    expect(expectFound.json.expectMw).toBe(true);
    expect(expectFound.json.totalFindings).toBeGreaterThan(0);

    const expectButClean = runChecker(['--dist', cleanDist, '--expect-mw']);
    expect(expectButClean.status).toBe(1);
    expect(expectButClean.json.expectMw).toBe(true);
    expect(expectButClean.json.passed).toBe(false);
  });

  test('--static-only：对当前源码配置检查 exit 0，明确标注 mode:"static-only"、distScanned:false、distScanPassed:null', () => {
    const nonexistentDist = path.join(TMP_BASE, 'nonexistent-dist-for-static-only');
    const r = runChecker(['--static-only', '--dist', nonexistentDist]);
    expect(r.status).toBe(0);
    expect(r.json).not.toBeNull();
    expect(r.json.mode).toBe('static-only');
    expect(r.json.distScanned).toBe(false);
    expect(r.json.distScanPassed).toBeNull();
    expect(r.json.passed).toBe(true);

    // 非 --json 输出也明确带 mode: "static-only" 字样
    const plain = spawnSync(process.execPath, [CHECK_SCRIPT, '--static-only'], { encoding: 'utf8' });
    expect(plain.status).toBe(0);
    expect(plain.stdout).toContain('mode: "static-only"');
  });
});

/* ------------------------------------------------------------------ */
/* 真实执行 vite.config.ts 插件钩子与 routes/index.ts 路由装配逻辑       */
/* ------------------------------------------------------------------ */

function countDynamicImports(code) {
  const sf = ts.createSourceFile('mod.ts', code, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  let count = 0;
  function visit(node) {
    if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) count += 1;
    ts.forEachChild(node, visit);
  }
  visit(sf);
  return count;
}

function evalTsDefaultExport(tsCode) {
  const js = ts.transpileModule(tsCode, {
    compilerOptions: { target: ts.ScriptTarget.ES2020, module: ts.ModuleKind.CommonJS },
  }).outputText;
  const module = { exports: {} };
  // eslint-disable-next-line no-new-func
  const fn = new Function('module', 'exports', js);
  fn(module, module.exports);
  return module.exports.default;
}

function loadViteConfigModule() {
  const src = fs
    .readFileSync(VITE_CONFIG_PATH, 'utf8')
    .replace(/import\.meta\.url/g, JSON.stringify(pathToFileURL(VITE_CONFIG_PATH).href))
    .replace(/\(import\.meta as any\)\.env\?\.PROD/g, 'globalThis.__isProd')
    .replace(/import\.meta\.env\?\.PROD/g, 'globalThis.__isProd')
    .replace(/import\.meta\.env\.PROD/g, 'globalThis.__isProd');
  const js = ts.transpileModule(src, {
    compilerOptions: { target: ts.ScriptTarget.ES2020, module: ts.ModuleKind.CommonJS },
  }).outputText;
  const module = { exports: {} };
  const customRequire = (spec) => {
    if (spec === '@vben/vite-config') return { defineConfig: (fn) => fn };
    if (spec === 'node:path') return require('node:path');
    if (spec === 'node:url') return require('node:url');
    throw new Error('unexpected require in vite.config.ts: ' + spec);
  };
  // eslint-disable-next-line no-new-func
  const fn = new Function('require', 'module', 'exports', js);
  fn(customRequire, module, module.exports);
  return module.exports;
}

/**
 * 使用 TS AST 从各路由模块源文件中提取顶层 routes 数组的 { path, name, meta: { ignoreAccess } }，
 * 作为 import.meta.glob 各模块的 default 导出内容（routes/index.ts 只消费这两个字段做路由装配）。
 */
function extractModuleDefaultRoutes(tsFilePath) {
  const src = fs.readFileSync(tsFilePath, 'utf8');
  const sf = ts.createSourceFile(tsFilePath, src, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  let arrayNode = null;
  sf.forEachChild((node) => {
    if (!ts.isVariableStatement(node)) return;
    for (const d of node.declarationList.declarations) {
      if (d.name.getText(sf) === 'routes' && d.initializer) {
        let init = d.initializer;
        if (ts.isAsExpression(init) || ts.isSatisfiesExpression(init)) init = init.expression;
        if (ts.isArrayLiteralExpression(init)) arrayNode = init;
      }
    }
  });
  if (!arrayNode) return [];
  function getProp(obj, key) {
    for (const p of obj.properties) {
      if (ts.isPropertyAssignment(p) && p.name.getText(sf).replace(/['"]/g, '') === key) return p.initializer;
    }
    return null;
  }
  return arrayNode.elements.filter(ts.isObjectLiteralExpression).map((el) => {
    const pNode = getProp(el, 'path');
    const nNode = getProp(el, 'name');
    const mNode = getProp(el, 'meta');
    const meta = {};
    if (mNode && ts.isObjectLiteralExpression(mNode)) {
      for (const mp of mNode.properties) {
        if (!ts.isPropertyAssignment(mp)) continue;
        const k = mp.name.getText(sf).replace(/['"]/g, '');
        const txt = mp.initializer.getText(sf);
        if (txt === 'true' || txt === 'false') meta[k] = txt === 'true';
        else meta[k] = txt.replace(/^['"]|['"]$/g, '');
      }
    }
    return {
      path: pNode ? pNode.getText(sf).replace(/['"]/g, '') : undefined,
      name: nNode ? nNode.getText(sf).replace(/['"]/g, '') : undefined,
      meta,
    };
  });
}

function loadRouteIndexModule() {
  const src = fs
    .readFileSync(ROUTE_INDEX_PATH, 'utf8')
    .replace(/import\.meta\.glob/g, '__mockGlob')
    .replace(/import\.meta\.env\.PROD/g, '__isProd');
  const js = ts.transpileModule(src, {
    compilerOptions: { target: ts.ScriptTarget.ES2020, module: ts.ModuleKind.CommonJS },
  }).outputText;

  // 与 packages/utils/src/helpers/merge-route-modules.ts 保持一致的 merge 语义
  const mergeRouteModules = (routeModules) => {
    const mergedRoutes = [];
    for (const routeModule of Object.values(routeModules)) {
      const moduleRoutes = (routeModule && routeModule.default) || [];
      mergedRoutes.push(...moduleRoutes);
    }
    return mergedRoutes;
  };
  const traverseTreeValues = (tree, fn) => {
    const out = [];
    const walk = (nodes) => {
      for (const n of nodes || []) {
        const v = fn(n);
        if (v !== undefined && v !== null) out.push(v);
        if (Array.isArray(n.children)) walk(n.children);
      }
    };
    walk(tree);
    return out;
  };

  const customRequire = (spec) => {
    if (spec === '@vben/utils') return { mergeRouteModules, traverseTreeValues };
    if (spec === './core') {
      return {
        coreRoutes: [{ path: '/login', name: 'Login', meta: {} }],
        fallbackNotFoundRoute: { path: '/:pathMatch(.*)*', name: 'FallbackNotFound' },
      };
    }
    throw new Error('unexpected require in routes/index.ts: ' + spec);
  };

  return function executeAssembly(globMap, isProd) {
    const module = { exports: {} };
    // eslint-disable-next-line no-new-func
    const fn = new Function('require', 'module', 'exports', '__mockGlob', '__isProd', js);
    fn(customRequire, module, module.exports, () => globMap, isProd);
    return module.exports;
  };
}

function hasMwRoute(routes) {
  return routes.some((r) => r.path === '/mw' || (typeof r.path === 'string' && r.path.startsWith('/mw/')) || r.name === 'MwRoot');
}

describe('P1-08 vite.config.ts 生产剔除插件钩子与 routes/index.ts 实际装配验证', () => {
  const viteMod = loadViteConfigModule();
  const configFn = viteMod.default;

  test('生产构建（command=build, mode=production）启用 hse-prod-mw-exclusion 插件，load 将 mw.ts 变为 export default [] 且 0 动态 import', async () => {
    const prodCfg = await configFn({ command: 'build', mode: 'production', isSsrBuild: false, isPreview: false });
    const plugins = prodCfg.vite.plugins || [];
    const mwPlugin = plugins.find((p) => p && p.name === 'hse-prod-mw-exclusion');
    expect(mwPlugin).toBeDefined();

    const mwAbs = path.resolve(MW_MODULE_PATH);
    const stubCode = mwPlugin.load(mwAbs);
    expect(typeof stubCode).toBe('string');
    expect(stubCode).toContain('export default []');
    // 不引用任何 mw 页面/布局/transport，不产生动态 import → Rollup 不会为其生成 chunk
    expect(stubCode).not.toContain('views/mw');
    expect(stubCode).not.toContain('layouts/mw');
    expect(stubCode).not.toContain('LocalTestTransport');
    expect(countDynamicImports(stubCode)).toBe(0);

    // 原 mw.ts 有 13 个动态 import（1 个布局 + 12 个页面），证明插件替换确实切断了整棵依赖树
    const originalMwSource = fs.readFileSync(MW_MODULE_PATH, 'utf8');
    expect(countDynamicImports(originalMwSource)).toBe(13);

    const exported = evalTsDefaultExport(stubCode);
    expect(exported).toEqual([]);

    // 带 ?import 查询的模块请求同样被替换；带 ?raw 的源码读取不被拦截
    expect(mwPlugin.load(mwAbs + '?import')).toBe(stubCode);
    expect(mwPlugin.load(mwAbs + '?raw')).toBeNull();

    // 非生产 serve + development 不加载剔除插件（开发者本地 /mw 保留）
    const devCfg = await configFn({ command: 'serve', mode: 'development', isSsrBuild: false, isPreview: false });
    const devPlugins = devCfg.vite.plugins || [];
    expect(devPlugins.some((p) => p && p.name === 'hse-prod-mw-exclusion')).toBe(false);
    // mode=production 时即使 serve 也剔除（防误开）
    const prodModeServeCfg = await configFn({ command: 'serve', mode: 'production', isSsrBuild: false, isPreview: false });
    expect((prodModeServeCfg.vite.plugins || []).some((p) => p && p.name === 'hse-prod-mw-exclusion')).toBe(true);
  });

  test('插件 resolveId/load 精确匹配 mw.ts（相对路径与绝对路径），对 mobile.ts 在内的其余全部 21 个模块均原样放行', async () => {
    const prodCfg = await configFn({ command: 'build', mode: 'production' });
    const mwPlugin = prodCfg.vite.plugins.find((p) => p && p.name === 'hse-prod-mw-exclusion');

    // 模拟 import.meta.glob 生成的相对导入（importer 为 src/router/routes/index.ts）
    const resolvedRel = mwPlugin.resolveId('./modules/mw.ts', ROUTE_INDEX_PATH);
    expect(resolvedRel).not.toBeNull();
    expect(mwPlugin.load(resolvedRel)).toBe('export default [];\n');

    // 绝对路径与反斜杠路径同样识别
    expect(mwPlugin.load(MW_MODULE_PATH)).toBe('export default [];\n');
    expect(mwPlugin.resolveId(MW_MODULE_PATH, ROUTE_INDEX_PATH)).toBe(resolvedRel);

    // mobile.ts 和其余全部模块不被拦截
    expect(mwPlugin.resolveId('./modules/mobile.ts', ROUTE_INDEX_PATH)).toBeNull();
    expect(mwPlugin.load(MOBILE_MODULE_PATH)).toBeNull();
    for (const f of fs.readdirSync(MODULES_DIR).filter((x) => x.endsWith('.ts') && x !== 'mw.ts')) {
      expect(mwPlugin.load(path.join(MODULES_DIR, f))).toBeNull();
    }
  });

  test('生产模式下 routes/index.ts 实际装配结果：routes 与 accessRoutes 均不含 /mw，且 /mobile 等正式路由完整保留', async () => {
    const prodCfg = await configFn({ command: 'build', mode: 'production' });
    const mwPlugin = prodCfg.vite.plugins.find((p) => p && p.name === 'hse-prod-mw-exclusion');

    // 真实模拟 Vite eager glob：对每个模块文件经插件 resolveId/load 加载，未拦截的才读原文件
    const globMap = {};
    for (const f of fs.readdirSync(MODULES_DIR).filter((x) => x.endsWith('.ts'))) {
      const filePath = path.join(MODULES_DIR, f);
      const resolved = mwPlugin.resolveId('./modules/' + f, ROUTE_INDEX_PATH) || filePath;
      const loaded = mwPlugin.load(resolved);
      const def = loaded !== null ? evalTsDefaultExport(loaded) : extractModuleDefaultRoutes(filePath);
      globMap['./modules/' + f] = { default: def };
    }

    const executeAssembly = loadRouteIndexModule();
    const { routes, accessRoutes } = executeAssembly(globMap, true);

    expect(hasMwRoute(routes)).toBe(false);
    expect(hasMwRoute(accessRoutes)).toBe(false);
    // routes 中也没有任何 ignoreAccess 的 /mw 公开路由（初始路由表干净）
    expect(routes.some((r) => r.path === '/mw' || r.name === 'MwRoot')).toBe(false);
    // /mobile 正式路由保留
    expect(accessRoutes.some((r) => r.name === 'MobileRoot' || r.path === '/mobile')).toBe(true);
    expect(accessRoutes.some((r) => r.path === '/mobile/login')).toBe(true);
    // 其它正式模块路由未被清空（如安全总览等路由模块仍存在）
    expect(accessRoutes.length).toBeGreaterThan(15);
  });

  test('路由表层双保险验证：即便其他模块违规导出 /mw 路径，PROD 路径过滤层也会剔除', () => {
    const mwOriginal = extractModuleDefaultRoutes(MW_MODULE_PATH);
    expect(mwOriginal.length).toBeGreaterThan(0);
    const globMap = {
      './modules/other-business.ts': { default: [{ path: '/mw', name: 'UnexpectedMwAlias', meta: { ignoreAccess: true } }] },
      './modules/mobile.ts': { default: extractModuleDefaultRoutes(MOBILE_MODULE_PATH) },
    };
    const executeAssembly = loadRouteIndexModule();
    const { routes, accessRoutes } = executeAssembly(globMap, true);
    expect(hasMwRoute(routes)).toBe(false);
    expect(hasMwRoute(accessRoutes)).toBe(false);
    expect(accessRoutes.some((r) => r.path === '/mobile/login')).toBe(true);
  });

  test('开发者本地开发模式（PROD=false）不受剔除影响：原始 mw.ts 下 /mw 仍在 initial routes 与 accessRoutes 中', () => {
    const globMap = {
      './modules/mw.ts': { default: extractModuleDefaultRoutes(MW_MODULE_PATH) },
      './modules/mobile.ts': { default: extractModuleDefaultRoutes(MOBILE_MODULE_PATH) },
    };
    const executeAssembly = loadRouteIndexModule();
    const { routes, accessRoutes } = executeAssembly(globMap, false);
    expect(hasMwRoute(routes)).toBe(true);
    expect(hasMwRoute(accessRoutes)).toBe(true);
  });
});

/* ------------------------------------------------------------------ */
/* W2-A02 加固：access.ts 生产 glob 门禁、插件路径边界、manifest 路径定位 */
/* ------------------------------------------------------------------ */

function loadAccessModule() {
  const ACCESS_PATH = path.join(WEB_NAIVE_DIR, 'src', 'router', 'access.ts');
  const src = fs
    .readFileSync(ACCESS_PATH, 'utf8')
    .replace(/import\.meta\.glob/g, '__mockGlob')
    .replace(/import\.meta\.env\.PROD/g, '__isProd');
  const js = ts.transpileModule(src, {
    compilerOptions: { target: ts.ScriptTarget.ES2020, module: ts.ModuleKind.CommonJS },
  }).outputText;
  return function execute({ accessMode, isProd, globResult }) {
    const module = { exports: {} };
    let globCalls = 0;
    let captured = null;
    const preferences = { app: { accessMode } };
    const customRequire = (spec) => {
      if (spec === '@vben/access') {
        return {
          generateAccessible: async (mode, options) => {
            captured = { mode, options };
            return { accessed: true, mode, options };
          },
        };
      }
      if (spec === '@vben/preferences') return { preferences };
      if (spec === '#/adapter/naive') return { message: { loading: () => {} } };
      if (spec === '#/api') return { getAllMenusApi: async () => [] };
      if (spec === '#/layouts') return { BasicLayout: {}, IFrameView: {} };
      if (spec === '#/locales') return { $t: (k) => k };
      if (spec === '#/router/access-home') return { prepareRoutesWithForbidden: (routes) => routes };
      if (spec === '#/views/_core/fallback/forbidden.vue') return { default: async () => ({}) };
      throw new Error('unexpected require in access.ts: ' + spec);
    };
    // eslint-disable-next-line no-new-func
    const fn = new Function('require', 'module', 'exports', '__mockGlob', '__isProd', js);
    fn(customRequire, module, module.exports, () => { globCalls += 1; return globResult; }, isProd);
    return { generateAccess: module.exports.generateAccess, getCaptured: () => captured, getGlobCalls: () => globCalls };
  };
}

describe('W2-A02 access.ts 生产 pageMap 门禁（防未登录 /mw 测试视图进入生产构建图）', () => {
  const execute = loadAccessModule();
  const fakeGlob = { '../views/mw/index.vue': () => ({}), '../views/overview/index.vue': () => ({}) };

  test('生产后端模式（PROD=true, accessMode=backend）：不调用 import.meta.glob 且 pageMap 精确为 {}', async () => {
    const mod = execute({ accessMode: 'backend', isProd: true, globResult: fakeGlob });
    const result = await mod.generateAccess({ routes: [{ path: '/x' }], roles: ['viewer'] });
    expect(mod.getGlobCalls()).toBe(0);
    expect(mod.getCaptured().options.pageMap).toEqual({});
    expect(result.accessed).toBe(true);
  });

  test('非生产后端模式（PROD=false, accessMode=backend）：调用 import.meta.glob 一次且 pageMap 全量映射保留', async () => {
    const mod = execute({ accessMode: 'backend', isProd: false, globResult: fakeGlob });
    await mod.generateAccess({ routes: [], roles: [] });
    expect(mod.getGlobCalls()).toBe(1);
    expect(mod.getCaptured().options.pageMap).toEqual(fakeGlob);
  });

  test('前端模式（accessMode=frontend）无论 PROD 均不调用全量 views glob', async () => {
    for (const isProd of [false, true]) {
      const mod = execute({ accessMode: 'frontend', isProd, globResult: fakeGlob });
      await mod.generateAccess({ routes: [], roles: [] });
      expect(mod.getGlobCalls()).toBe(0);
      expect(mod.getCaptured().options.pageMap).toEqual({});
    }
  });
});

describe('W2-A02 vite 插件 resolveId 路径边界与 manifest 文件路径定位', () => {
  test('resolveId 覆盖 query/hash/NUL/反斜杠/绝对路径/@fs/、&raw 不拦截、mobile 不误伤', async () => {
    const prodCfg = await loadViteConfigModule().default({ command: 'build', mode: 'production' });
    const mwPlugin = prodCfg.vite.plugins.find((p) => p && p.name === 'hse-prod-mw-exclusion');
    const absId = path.resolve(MW_MODULE_PATH).replace(/\\/g, '/');
    const mobileAbs = path.resolve(MOBILE_MODULE_PATH);
    const expectMw = [
      ['./modules/mw.ts', ROUTE_INDEX_PATH],
      ['./modules/mw.ts?import', ROUTE_INDEX_PATH],
      ['./modules/mw.ts?foo&bar#hash', ROUTE_INDEX_PATH],
      ['../routes/modules/mw.ts', path.join(WEB_NAIVE_DIR, 'src', 'router', 'access.ts')],
      [MW_MODULE_PATH, ROUTE_INDEX_PATH],
      [MW_MODULE_PATH + '?import', undefined],
      ['/@fs/' + absId, ROUTE_INDEX_PATH],
      ['\0' + MW_MODULE_PATH + '?import', undefined],
    ];
    for (const [source, importer] of expectMw) {
      const resolved = mwPlugin.resolveId(source, importer);
      expect(resolved).toBe(absId);
      expect(mwPlugin.load(resolved)).toBe('export default [];\n');
    }
    const expectNull = [
      ['./modules/mw.ts?raw', ROUTE_INDEX_PATH],
      ['./modules/mw.ts?foo&raw', ROUTE_INDEX_PATH],
      [MW_MODULE_PATH + '?raw', undefined],
      ['/@fs/' + absId + '?raw', undefined],
      ['./modules/mobile.ts', ROUTE_INDEX_PATH],
      [MOBILE_MODULE_PATH, ROUTE_INDEX_PATH],
      ['/@fs/' + mobileAbs.replace(/\\/g, '/'), ROUTE_INDEX_PATH],
      ['./views/mw/index.vue', ROUTE_INDEX_PATH],
    ];
    for (const [source, importer] of expectNull) {
      expect(mwPlugin.resolveId(source, importer)).toBeNull();
      expect(mwPlugin.load(source)).toBeNull();
    }
  });

  test('相对 --manifest 与 dist 内 .vite/manifest.json 均被识别并报告准确文件路径', () => {
    const dist = createCleanSyntheticDist('manifest-path-dist');
    writeFile(dist, '.vite/manifest.json', JSON.stringify({ 'src/layouts/mw.vue': { file: 'js/layout-abc.js' } }));
    const auto = runChecker(['--dist', dist]);
    expect(auto.status).toBe(1);
    const autoFinding = auto.json.findings.find((f) => f.type === 'manifest-mw-entry');
    expect(autoFinding).toBeDefined();
    expect(autoFinding.file).toBe('.vite/manifest.json');

    const externalDist = createCleanSyntheticDist('manifest-external-dist');
    writeFile(
      path.join(TMP_BASE, 'manifest-cases'),
      'manifest-relative.json',
      JSON.stringify({ 'src/router/routes/modules/mw.ts': { file: 'js/m.js' } }),
    );
    const res = spawnSync(
      process.execPath,
      [CHECK_SCRIPT, '--dist', externalDist, '--manifest', 'manifest-cases/manifest-relative.json', '--json'],
      { cwd: TMP_BASE, encoding: 'utf8', timeout: 30000 },
    );
    expect(res.status).toBe(1);
    const parsed = JSON.parse(res.stdout);
    const f = parsed.findings.find((x) => x.type === 'manifest-mw-entry');
    expect(f).toBeDefined();
    expect(f.file).toBe(path.resolve(TMP_BASE, 'manifest-cases', 'manifest-relative.json').replace(/\\/g, '/'));
  });

  test('--dist 以 Windows 反斜杠+尾随分隔符传入仍正确扫描（clean=exit 0 / neg=exit 1）', () => {
    const clean = createCleanSyntheticDist('win-path-clean');
    const rClean = runChecker(['--dist', clean.replace(/\//g, '\\') + '\\']);
    expect(rClean.status).toBe(0);
    expect(rClean.json.filesScanned).toBeGreaterThan(0);

    const neg = createCleanSyntheticDist('win-path-neg');
    writeFile(neg, '.vite/manifest.json', JSON.stringify({ 'src/router/routes/modules/mw.ts': { file: 'js/a.js' } }));
    const rNeg = runChecker(['--dist', neg.replace(/\//g, '\\') + '\\']);
    expect(rNeg.status).toBe(1);
    expect(rNeg.json.findings.some((f) => f.type === 'manifest-mw-entry' && f.file === '.vite/manifest.json')).toBe(true);
  });

  test('--static-only 新增 access.ts 生产 glob 门禁检查项为 OK，原检查项保持通过', () => {
    const r = runChecker(['--static-only']);
    expect(r.status).toBe(0);
    const item = r.json.staticChecks.find((c) => c.id === 'access-ts-production-view-glob-gate');
    expect(item).toBeDefined();
    expect(item.ok).toBe(true);
    expect(r.json.staticChecks.length).toBe(6);
  });

  test('import.meta.env.PROD=true 时即便 command=serve、mode=development 也启用生产剔除插件', async () => {
    const prev = globalThis.__isProd;
    try {
      globalThis.__isProd = true;
      const prodCfg = await loadViteConfigModule().default({ command: 'serve', mode: 'development' });
      expect((prodCfg.vite.plugins || []).some((p) => p && p.name === 'hse-prod-mw-exclusion')).toBe(true);
      globalThis.__isProd = false;
      const devCfg = await loadViteConfigModule().default({ command: 'serve', mode: 'development' });
      expect((devCfg.vite.plugins || []).some((p) => p && p.name === 'hse-prod-mw-exclusion')).toBe(false);
    } finally {
      if (prev === undefined) delete globalThis.__isProd;
      else globalThis.__isProd = prev;
    }
  });
});
