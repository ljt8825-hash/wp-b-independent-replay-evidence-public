/**
 * HSE-PREPRODUCTION-FIX01 WP-B：小程序 API 环境配置隔离测试（零网络、零数据库）。
 * 覆盖：本地默认地址、预演隔离地址、未配置 fail-closed、生产配置仅显式发布注入、
 * 普通开发构建不自动加载生产配置。
 */
'use strict';

const fs = require('fs');
const path = require('path');
const Module = require('module');
const ts = require('typescript');

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const MP_ROOT = path.join(REPO_ROOT, 'miniprogram-preproduction-02', 'miniprogram');
const LEGACY_PROD_DOMAIN = ['njbk', 'xxhpt', '.cn'].join('');

function loadTsModule(relPath, wxMock, injectedBuildConfig) {
  const cache = new Map();
  const previousWx = Object.prototype.hasOwnProperty.call(global, 'wx') ? global.wx : undefined;
  global.wx = wxMock;
  function resolveRelative(fromFile, specifier) {
    const base = path.resolve(path.dirname(fromFile), specifier);
    const candidates = [base, `${base}.ts`, path.join(base, 'index.ts')];
    for (const candidate of candidates) {
      const normalized = path.resolve(candidate);
      if (!normalized.startsWith(MP_ROOT + path.sep)) throw new Error('path escapes miniprogram root');
      if (normalized.endsWith('.ts') && fs.existsSync(normalized) && fs.statSync(normalized).isFile()) return normalized;
    }
    throw new Error('Cannot resolve ' + specifier + ' from ' + fromFile);
  }
  function loadFile(absFile) {
    const abs = path.resolve(absFile);
    if (cache.has(abs)) return cache.get(abs).exports;
    const mod = { exports: {} };
    cache.set(abs, mod);
    let source = fs.readFileSync(abs, 'utf8');
    const isConfigFile = abs.endsWith(path.join('utils', 'config.ts'));
    if (isConfigFile && injectedBuildConfig !== undefined) {
      source = `const __HSE_MP_BUILD_CONFIG__: any = ${JSON.stringify(injectedBuildConfig)};\n` + source;
    }
    const { outputText } = ts.transpileModule(source, {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2019, esModuleInterop: true },
      fileName: abs,
    });
    const localRequire = (specifier) => {
      if (typeof specifier === 'string' && specifier.startsWith('.')) return loadFile(resolveRelative(abs, specifier));
      if (typeof specifier === 'string' && Module.isBuiltin(specifier)) return require(specifier);
      throw new Error('Unexpected external require: ' + specifier);
    };
    new Function('require', 'module', 'exports', '__filename', '__dirname', outputText)(
      localRequire, mod, mod.exports, abs, path.dirname(abs),
    );
    return mod.exports;
  }
  try {
    return { mod: loadFile(path.join(MP_ROOT, relPath)), cache };
  } finally {
    if (previousWx === undefined) delete global.wx;
    else global.wx = previousWx;
  }
}

describe('FIX01 WP-B 小程序 API_BASE 环境隔离', () => {
  const configTs = fs.readFileSync(path.join(MP_ROOT, 'utils', 'config.ts'), 'utf8');
  const requestTs = fs.readFileSync(path.join(MP_ROOT, 'utils', 'request.ts'), 'utf8');
  const meTs = fs.readFileSync(path.join(MP_ROOT, 'pages', 'me', 'me.ts'), 'utf8');

  test('本地默认配置使用本地回环地址，默认不含生产域名', () => {
    const { mod } = loadTsModule('utils/config.ts', { getAccountInfoSync: () => ({ miniProgram: { envVersion: 'develop' } }) });
    expect(mod.MP_BUILD_CONFIG.env).toBe('local');
    expect(mod.MP_BUILD_CONFIG.productionEnabled).toBe(false);
    expect(mod.MP_BUILD_CONFIG.productionApiBase).toBeUndefined();
    expect(mod.MP_API_ENV).toBe('local');
    expect(mod.API_BASE).toBe('http://127.0.0.1:3100');
    expect(mod.getApiDisplayLabel()).not.toContain(LEGACY_PROD_DOMAIN);
  });

  test('预演环境解析到独立隔离地址，仅允许 develop/trial，不允许公网地址', () => {
    const { mod } = loadTsModule('utils/config.ts', { getAccountInfoSync: () => ({ miniProgram: { envVersion: 'develop' } }) });
    const preprod = { ...mod.MP_DEFAULT_BUILD_CONFIG, env: 'preproduction' };
    expect(mod.resolveApiBaseForConfig(preprod, { envVersion: 'trial' })).toBe('http://127.0.0.1:3101');
    expect(mod.resolveApiBaseForConfig(preprod, { envVersion: 'develop' })).toBe('http://127.0.0.1:3101');
    expect(() => mod.resolveApiBaseForConfig(preprod, { envVersion: 'release' })).toThrow(/不匹配/);
    expect(() => mod.resolveApiBaseForConfig({ ...preprod, preproductionApiBase: 'https://example.com' }, { envVersion: 'trial' })).toThrow(/私网/);
    expect(() => mod.resolveApiBaseForConfig({ ...preprod, preproductionApiBase: 'http://8.8.8.8:3101' }, { envVersion: 'trial' })).toThrow(/私网/);
  });

  test('地址缺失、环境未知、运行时未知或格式非法均 fail-closed 拒绝运行', () => {
    const { mod } = loadTsModule('utils/config.ts', { getAccountInfoSync: () => ({ miniProgram: { envVersion: 'develop' } }) });
    const base = mod.MP_DEFAULT_BUILD_CONFIG;
    expect(() => mod.resolveApiBaseForConfig(null, { envVersion: 'develop' })).toThrow(/缺少 API 环境配置/);
    expect(() => mod.resolveApiBaseForConfig({ ...base, env: 'staging' }, { envVersion: 'develop' })).toThrow(/环境必须是/);
    expect(() => mod.resolveApiBaseForConfig({ ...base, localApiBase: '' }, { envVersion: 'develop' })).toThrow(/API 基址缺失/);
    expect(() => mod.resolveApiBaseForConfig({ ...base, env: 'preproduction', preproductionApiBase: '' }, { envVersion: 'trial' })).toThrow(/API 基址缺失/);
    expect(() => mod.resolveApiBaseForConfig(base, null)).toThrow(/无法读取小程序运行时环境/);
    expect(() => mod.resolveApiBaseForConfig(base, {})).toThrow(/无法读取小程序运行时环境/);
    expect(() => loadTsModule('utils/config.ts', {})).toThrow(/无法读取小程序运行时环境/);
  });

  test('生产配置仅可由明确发布注入加载：默认不存在，develop 运行时即使注入 production 也拒绝', () => {
    const { mod } = loadTsModule('utils/config.ts', { getAccountInfoSync: () => ({ miniProgram: { envVersion: 'develop' } }) });
    const prodCfg = {
      env: 'production',
      productionEnabled: true,
      localApiBase: 'http://127.0.0.1:3100',
      preproductionApiBase: 'http://127.0.0.1:3101',
      productionApiBase: 'https://prod.example.invalid',
    };
    expect(() => mod.resolveApiBaseForConfig(prodCfg, { envVersion: 'develop' })).toThrow(/不匹配/);
    expect(() => mod.resolveApiBaseForConfig(prodCfg, { envVersion: 'trial' })).toThrow(/不匹配/);
    expect(() => loadTsModule('utils/config.ts', { getAccountInfoSync: () => ({ miniProgram: { envVersion: 'develop' } }) }, prodCfg)).toThrow(/不匹配/);
    expect(() => mod.resolveApiBaseForConfig({ ...prodCfg, productionEnabled: false }, { envVersion: 'release' })).toThrow(/未显式开启/);
    expect(() => mod.resolveApiBaseForConfig({ ...prodCfg, productionApiBase: '' }, { envVersion: 'release' })).toThrow(/API 基址缺失/);
    expect(() => mod.resolveApiBaseForConfig({ ...prodCfg, productionApiBase: 'http://prod.example.invalid' }, { envVersion: 'release' })).toThrow(/HTTPS/);
    expect(() => mod.resolveApiBaseForConfig({ ...prodCfg, productionApiBase: 'https://127.0.0.1:443' }, { envVersion: 'release' })).toThrow(/公网主机/);
    const { mod: releaseMod } = loadTsModule('utils/config.ts', { getAccountInfoSync: () => ({ miniProgram: { envVersion: 'release' } }) }, prodCfg);
    expect(releaseMod.API_BASE).toBe('https://prod.example.invalid');
  });

  test('源码安全：小程序候选与测试配置不包含生产域名，请求统一经 buildApiUrl，下载 URL 校验', async () => {
    expect(configTs).not.toContain(LEGACY_PROD_DOMAIN);
    expect(requestTs).not.toContain(LEGACY_PROD_DOMAIN);
    expect(meTs).not.toContain(LEGACY_PROD_DOMAIN);
    expect(fs.readFileSync(__filename, 'utf8')).not.toContain(LEGACY_PROD_DOMAIN);
    expect(requestTs).not.toMatch(/API_BASE\s*\+/);
    expect(requestTs).toContain('buildApiUrl(toUnifiedApiPath(path))');
    expect(requestTs).toContain('assertDownloadUrlAllowed');

    const wxMock = {
      getAccountInfoSync: () => ({ miniProgram: { envVersion: 'develop' } }),
      getStorageSync: () => '',
      setStorageSync: () => {},
      removeStorageSync: () => {},
      request: jest.fn((opt) => opt.success({ statusCode: 200, data: { success: true, code: 0, data: {} } })),
    };
    const { mod: requestMod } = loadTsModule('utils/request.ts', wxMock);
    global.wx = wxMock;
    try {
      await requestMod.request('/api/mobile/v1/me', { method: 'GET', auth: false });
      expect(wxMock.request.mock.calls[0][0].url).toBe('http://127.0.0.1:3100/api/mobile/v1/me');
      await expect(requestMod.request('https://example.com/api/mobile/v1/me', { method: 'GET', auth: false })).rejects.toThrow();
    } finally {
      delete global.wx;
    }
  });
});
