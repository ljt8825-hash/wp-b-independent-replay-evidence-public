/**
 * FIXUP01 WP-A：小程序 API 环境隔离专项测试（零网络、零数据库）。
 * 证明：默认 local；local/test 禁止生产域名；生产地址仅在显式 production 配置+release 运行时启用；
 * 配置缺失/环境未知/运行时不匹配 fail-closed；所有请求/上传/下载统一走环境配置。
 */
'use strict';

const fs = require('fs');
const path = require('path');
const Module = require('module');
const ts = require('typescript');

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const MP_ROOT = path.join(REPO_ROOT, 'miniprogram', 'miniprogram');

function loadTsModule(relPath, wxMock) {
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
    const source = fs.readFileSync(abs, 'utf8');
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

describe('FIXUP01 WP-A 小程序 API 环境隔离', () => {
  const configTs = fs.readFileSync(path.join(MP_ROOT, 'utils', 'config.ts'), 'utf8');
  const requestTs = fs.readFileSync(path.join(MP_ROOT, 'utils', 'request.ts'), 'utf8');
  const clientTs = fs.readFileSync(path.join(MP_ROOT, 'api', 'client.ts'), 'utf8');

  test('默认构建环境为 local，API_BASE 指向本机回环地址，绝不是生产域名（devtools/mock develop 运行时）', () => {
    const { mod } = loadTsModule('utils/config.ts', { getAccountInfoSync: () => ({ miniProgram: { envVersion: 'develop' } }) });
    expect(mod.MP_BUILD_CONFIG.env).toBe('local');
    expect(mod.MP_BUILD_CONFIG.productionEnabled).toBe(false);
    expect(mod.MP_API_ENV).toBe('local');
    expect(mod.API_BASE).toBe('http://127.0.0.1:3000');
    expect(mod.API_BASE).not.toContain('njbkxxhpt.cn');
    expect(mod.getApiDisplayLabel()).not.toContain('njbkxxhpt.cn');
  });

  test('环境配置解析 fail-closed：未知环境、缺失基址、运行时版本缺失/不匹配、生产未显式启用均抛错', () => {
    const { mod } = loadTsModule('utils/config.ts', { getAccountInfoSync: () => ({ miniProgram: { envVersion: 'develop' } }) });
    const baseCfg = mod.MP_BUILD_CONFIG;
    const develop = { envVersion: 'develop' };
    const release = { envVersion: 'release' };
    expect(() => mod.resolveApiBaseForConfig(null, develop)).toThrow(/缺少 API 环境配置/);
    expect(() => mod.resolveApiBaseForConfig({ ...baseCfg, env: 'staging' }, develop)).toThrow(/环境必须是/);
    expect(() => mod.resolveApiBaseForConfig(baseCfg, null)).toThrow(/无法读取小程序运行时环境/);
    expect(() => mod.resolveApiBaseForConfig(baseCfg, {})).toThrow(/无法读取小程序运行时环境/);
    expect(() => mod.resolveApiBaseForConfig({ ...baseCfg, localApiBase: '' }, develop)).toThrow(/API 基址缺失/);
    expect(() => mod.resolveApiBaseForConfig({ ...baseCfg, env: 'test', testApiBase: '' }, { envVersion: 'trial' })).toThrow(/API 基址缺失/);
    // local 只允许 develop；release 运行时加载 local 配置必须拒绝
    expect(() => mod.resolveApiBaseForConfig(baseCfg, release)).toThrow(/不匹配/);
    // production 配置在 develop/trial 运行时必须拒绝
    const prodCfg = { ...baseCfg, env: 'production', productionEnabled: true };
    expect(() => mod.resolveApiBaseForConfig(prodCfg, develop)).toThrow(/不匹配/);
    expect(() => mod.resolveApiBaseForConfig(prodCfg, { envVersion: 'trial' })).toThrow(/不匹配/);
    // production 未显式开启 productionEnabled 必须拒绝
    expect(() => mod.resolveApiBaseForConfig({ ...prodCfg, productionEnabled: false }, release)).toThrow(/未显式开启/);
    // production 错误主机/HTTP/非标准端口/带路径必须拒绝
    expect(() => mod.resolveApiBaseForConfig({ ...prodCfg, productionApiBase: 'http://njbkxxhpt.cn' }, release)).toThrow(/HTTPS/);
    expect(() => mod.resolveApiBaseForConfig({ ...prodCfg, productionApiBase: 'https://evil.example.com' }, release)).toThrow(/主机与白名单不匹配/);
    expect(() => mod.resolveApiBaseForConfig({ ...prodCfg, productionApiBase: 'https://njbkxxhpt.cn:8443' }, release)).toThrow(/非标准端口/);
    expect(() => mod.resolveApiBaseForConfig({ ...prodCfg, productionApiBase: 'https://njbkxxhpt.cn/path' }, release)).toThrow(/格式非法|不允许/);
    // 合法 production 仅 release 可用
    expect(mod.resolveApiBaseForConfig(prodCfg, release)).toBe('https://njbkxxhpt.cn');
    // 合法 test/trial 仅私网/回环
    expect(mod.resolveApiBaseForConfig({ ...baseCfg, env: 'test' }, { envVersion: 'trial' })).toBe('http://127.0.0.1:3100');
  });

  test('local/test 禁止生产域名与任何公网地址（localApiBase/testApiBase 与生产域名/子域/公网 IP 全部拒绝）', () => {
    const { mod } = loadTsModule('utils/config.ts', { getAccountInfoSync: () => ({ miniProgram: { envVersion: 'develop' } }) });
    const baseCfg = mod.MP_BUILD_CONFIG;
    const develop = { envVersion: 'develop' };
    const trial = { envVersion: 'trial' };
    for (const bad of [
      'https://njbkxxhpt.cn',
      'https://www.njbkxxhpt.cn',
      'https://api.njbkxxhpt.cn',
      'http://njbkxxhpt.cn:3000',
      'https://example.com',
      'http://8.8.8.8:3000',
    ]) {
      expect(() => mod.resolveApiBaseForConfig({ ...baseCfg, env: 'local', localApiBase: bad }, develop)).toThrow();
      expect(() => mod.resolveApiBaseForConfig({ ...baseCfg, env: 'test', testApiBase: bad }, trial)).toThrow();
    }
    // 私网局域网地址允许用于真机 local/test 调试
    expect(mod.resolveApiBaseForConfig({ ...baseCfg, env: 'local', localApiBase: 'http://192.168.1.20:3000' }, develop))
      .toBe('http://192.168.1.20:3000');
    expect(mod.resolveApiBaseForConfig({ ...baseCfg, env: 'test', testApiBase: 'http://10.0.0.8:3100' }, trial))
      .toBe('http://10.0.0.8:3100');
  });

  test('运行时环境未知或缺失时模块加载即抛错（fail-closed），不会生成可用 API_BASE', () => {
    expect(() => loadTsModule('utils/config.ts', {})).toThrow(/无法读取小程序运行时环境/);
    expect(() => loadTsModule('utils/config.ts', { getAccountInfoSync: () => { throw new Error('boom'); } })).toThrow(/无法读取小程序运行时环境/);
  });

  test('统一 URL 构建只允许站内 /api/ 路径：拒绝绝对外链、协议相对、路径穿越、反斜杠与非 api 路径', () => {
    const { mod } = loadTsModule('utils/config.ts', { getAccountInfoSync: () => ({ miniProgram: { envVersion: 'develop' } }) });
    expect(mod.buildApiUrl('/api/wechat-auth/login')).toBe('http://127.0.0.1:3000/api/wechat-auth/login');
    expect(mod.buildApiUrl('/api/mobile/v1/activities/12/void')).toBe('http://127.0.0.1:3000/api/mobile/v1/activities/12/void');
    for (const bad of [
      'https://njbkxxhpt.cn/api/mobile/v1/me',
      'http://evil.example.com/api/mobile/v1/me',
      '//evil.example.com/api/mobile/v1/me',
      '/api/mobile/v1/../admin',
      '/api/mobile/v1/%2e%2e/admin',
      '/api/mobile/v1\\evil',
      'api/mobile/v1/me',
      '/admin/users',
      '',
    ]) {
      expect(() => mod.buildApiUrl(bad)).toThrow();
    }
  });

  test('附件短时下载 URL 校验：local 仅允许回环/私网 Mock COS，拒绝生产域名与公网地址', () => {
    const { mod } = loadTsModule('utils/config.ts', { getAccountInfoSync: () => ({ miniProgram: { envVersion: 'develop' } }) });
    expect(mod.assertDownloadUrlAllowed('http://127.0.0.1:9000/mock-cos/attachments/1?sig=x')).toContain('127.0.0.1:9000');
    expect(mod.assertDownloadUrlAllowed('http://192.168.1.20:9000/a.jpg')).toContain('192.168.1.20:9000');
    for (const bad of [
      'https://njbkxxhpt.cn/api/mobile/v1/attachments/1/file',
      'https://cdn.njbkxxhpt.cn/x.jpg',
      'https://example.com/x.jpg',
      'http://8.8.8.8/x.jpg',
      'file:///etc/passwd',
      'https://user:pass@njbkxxhpt.cn/x.jpg',
      '',
    ]) {
      expect(() => mod.assertDownloadUrlAllowed(bad)).toThrow();
    }
  });

  test('源码级统一入口：request/client 不再直接拼接 API_BASE，全部登录/刷新/绑定/业务/上传/下载走 buildApiUrl；prod 域名仅存在于 production 配置常量', () => {
    expect(requestTs).not.toMatch(/API_BASE\s*\+/);
    expect(clientTs).not.toMatch(/API_BASE\s*\+/);
    expect(requestTs).toContain('buildApiUrl(REFRESH_PATH)');
    expect(requestTs).toContain('buildApiUrl(path)');
    expect(requestTs).toContain("buildApiUrl('/api/mobile/v1/attachments')");
    expect(requestTs).toContain("buildApiUrl('/api/mobile/v1/attachments/' + id + '/url')");
    expect(requestTs).toContain('assertDownloadUrlAllowed(');
    expect(clientTs).toContain('buildApiUrl(V1_ATTACHMENT_PATH)');
    // 默认 API_BASE 不得直接写死生产域名
    expect(configTs).not.toMatch(/export const API_BASE\s*=\s*['"]https:\/\/njbkxxhpt\.cn['"]/);
    expect(configTs).toContain("env: 'local'");
    expect(configTs).toContain('productionEnabled: false');
    expect(configTs).toContain("PRODUCTION_API_HOST = 'njbkxxhpt.cn'");
    expect(configTs).toContain("PRODUCTION_API_BASE = 'https://njbkxxhpt.cn'");
    const meTs = fs.readFileSync(path.join(MP_ROOT, 'pages', 'me', 'me.ts'), 'utf8');
    expect(meTs).not.toContain('njbkxxhpt.cn');
    expect(meTs).toContain('getApiDisplayLabel()');
  });

  test('真实请求入口：request 使用当前环境（local）发送 URL；外部绝对路径在发出 wx.request 前即被拒绝', async () => {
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
      expect(wxMock.request).toHaveBeenCalledTimes(1);
      expect(wxMock.request.mock.calls[0][0].url).toBe('http://127.0.0.1:3000/api/mobile/v1/me');
      await expect(requestMod.request('https://njbkxxhpt.cn/api/mobile/v1/me', { method: 'GET', auth: false })).rejects.toThrow();
      await expect(requestMod.request('/api/mobile/v1/../admin', { method: 'GET', auth: false })).rejects.toThrow();
      expect(wxMock.request).toHaveBeenCalledTimes(1);
    } finally {
      delete global.wx;
    }
  });
});