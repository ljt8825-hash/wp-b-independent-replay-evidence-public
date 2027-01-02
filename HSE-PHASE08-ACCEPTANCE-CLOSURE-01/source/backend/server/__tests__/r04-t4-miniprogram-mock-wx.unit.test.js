/**
 * R04 T4（工作线 C）：小程序现有 TS 源码 + 全内存 Mock wx 纯逻辑单元测试。
 *
 * 边界说明：
 * - 只加载并执行本仓库 miniprogram/miniprogram/ 下现有 TypeScript 源码（typescript.transpileModule 转 CJS 后自定义 loader 执行），
 *   不修改任何 miniprogram 生产源码，也不从零重写小程序业务逻辑；
 * - global.wx（login / request / uploadFile / downloadFile / StorageSync / reLaunch 等）全部为内存 Mock，
 *   绝不发生任何真实微信登录或 http/https 网络连接；config.ts 的 API_BASE 仅作为字符串 URL 断言使用；
 * - 不连接数据库、不加载后端 app.js；每个 test 前重新创建 storage Map、wx Mock 与独立 TS 模块缓存，杜绝模块单飞/去重状态跨用例污染；
 * - 对源码现状（非预期但与实现一致的行为）一律断言真实行为并在用例名标注「现状记录」，不伪造安全结论。
 */
'use strict';

const fs = require('fs');
const path = require('path');
const Module = require('module');
const ts = require('typescript');

const MP_ROOT = path.resolve(__dirname, '..', '..', 'miniprogram', 'miniprogram');
const SESSION_STORAGE_KEY = 'hse_mp_session';
const LEGACY_KEYS = [
  'hse_mp_token',
  'hse_mp_refresh_token',
  'hse_mp_permissions',
  'hse_mp_personas',
  'hse_mp_employee',
];

function deepClone(value) {
  if (value === undefined || value === null || typeof value !== 'object') return value;
  return JSON.parse(JSON.stringify(value));
}

/** 自定义 CommonJS TypeScript loader：递归解析相对 .ts 模块，共享同一 cache；仅放行 Node 内置模块。 */
function createTsLoader() {
  const cache = new Map();

  function resolveRelative(fromFile, specifier) {
    const base = path.resolve(path.dirname(fromFile), specifier);
    const candidates = [base, `${base}.ts`, path.join(base, 'index.ts')];
    for (const candidate of candidates) {
      const normalized = path.resolve(candidate);
      if (normalized !== MP_ROOT && !normalized.startsWith(MP_ROOT + path.sep)) {
        throw new Error('Loader path escapes miniprogram root: ' + specifier + ' from ' + fromFile);
      }
      if (normalized.endsWith('.ts') && fs.existsSync(normalized) && fs.statSync(normalized).isFile()) {
        return normalized;
      }
    }
    throw new Error('Cannot resolve miniprogram TS module: ' + specifier + ' from ' + fromFile);
  }

  function loadFile(absFile) {
    const abs = path.resolve(absFile);
    if (cache.has(abs)) return cache.get(abs).exports;
    const mod = { exports: {} };
    cache.set(abs, mod);
    const source = fs.readFileSync(abs, 'utf8');
    const { outputText } = ts.transpileModule(source, {
      compilerOptions: {
        module: ts.ModuleKind.CommonJS,
        target: ts.ScriptTarget.ES2019,
        esModuleInterop: true,
      },
      fileName: abs,
    });
    const localRequire = (specifier) => {
      if (typeof specifier === 'string' && specifier.startsWith('.')) {
        return loadFile(resolveRelative(abs, specifier));
      }
      if (typeof specifier === 'string' && Module.isBuiltin(specifier)) {
        return require(specifier);
      }
      throw new Error('Unexpected non-TS/external require blocked in mock loader: ' + String(specifier));
    };
    const fn = new Function('require', 'module', 'exports', '__filename', '__dirname', outputText);
    fn(localRequire, mod, mod.exports, abs, path.dirname(abs));
    return mod.exports;
  }

  return {
    load(entryRel) {
      return loadFile(path.join(MP_ROOT, entryRel));
    },
    cacheSize() {
      return cache.size;
    },
  };
}

function httpBody(data, message = '操作成功') {
  return { code: 0, success: true, message, data };
}

function httpErrorBody(status, message, errorCode) {
  return {
    code: status,
    success: false,
    message,
    data: null,
    ...(errorCode ? { errorCode } : {}),
  };
}

function httpOk(data, message = '操作成功') {
  return { statusCode: 200, data: httpBody(data, message) };
}

function httpErr(status, message, errorCode) {
  return { statusCode: status, data: httpErrorBody(status, message, errorCode) };
}

/** Express wechatAuth.js /login 未绑定真实结构（wechatAuth.js:119-122 + response.js success()）。 */
function unboundLoginHttp(bindTicket = 'mock-bind-ticket-001') {
  return httpOk({ bound: false, bindTicket, expiresIn: 300 });
}

/** Express wechatAuth.js /login 与 /bind 成功真实结构（wechatBindingService.js:139-155 buildLoginSuccessData）。 */
function boundSuccessData(overrides = {}) {
  const accessToken = overrides.accessToken || 'mock-access-token';
  const refreshToken = overrides.refreshToken || 'mock-refresh-token';
  return {
    bound: true,
    token: accessToken,
    accessToken,
    refreshToken,
    expiresIn: 7200,
    user: {
      id: 101,
      username: 'user_a',
      realName: '张三',
      role: 'grid_inspector',
      department: '安全环保部',
      ...(overrides.user || {}),
    },
    employeeCode: overrides.employeeCode || 'EMP001',
  };
}

function meDto(overrides = {}) {
  return {
    user: { id: 101, username: 'user_a', realName: '张三', role: 'grid_inspector' },
    employee: {
      employeeId: 1001,
      employeeCode: 'EMP001',
      employeeName: '张三',
      department: '安全环保部',
      position: '网格员',
      grid_level: '二级',
      role: '公司管理',
      ...(overrides.employee || {}),
    },
    appid: 'wx95fb0d2562b4e5a3',
    binding: { bound: true, boundAt: '2026-12-24T00:00:00.000Z' },
    personas: ['inspector'],
    permissions: ['hazard:read', 'hazard:report'],
    menus: [{ key: 'home', title: '首页', path: '/pages/home/home' }],
    ...(overrides.rest || {}),
  };
}

async function flushMicrotasks() {
  await new Promise((resolve) => setImmediate(resolve));
}

describe('R04 T4 小程序现有代码 Mock wx 纯逻辑测试（零网络、零数据库）', () => {
  let storage;
  let wxMock;
  let mods;
  let pendingManual;
  let manualRequestEnabled;
  let requestResponder;

  const savedGlobals = {};

  function saveGlobal(key, value) {
    savedGlobals[key] = { present: key in global, value: global[key] };
    global[key] = value;
  }

  beforeEach(() => {
    storage = new Map();
    pendingManual = [];
    manualRequestEnabled = false;
    requestResponder = () => {
      throw new Error('Unexpected wx.request in test without responder');
    };

    wxMock = {
      login: jest.fn(),
      request: jest.fn((opt) => {
        if (manualRequestEnabled) {
          pendingManual.push(opt);
          return { abort: jest.fn() };
        }
        const result = requestResponder(opt);
        if (!result) return { abort: jest.fn() };
        if (result && Object.prototype.hasOwnProperty.call(result, '__networkFail')) {
          if (typeof opt.fail === 'function') opt.fail(result.__networkFail);
        } else if (typeof opt.success === 'function') {
          opt.success(result);
        }
        if (typeof opt.complete === 'function') opt.complete(result);
        return { abort: jest.fn() };
      }),
      uploadFile: jest.fn(),
      downloadFile: jest.fn(),
      // FIXUP01 WP-A：environment isolation requires runtime envVersion=develop for the default local build config.
      getAccountInfoSync: jest.fn(() => ({ miniProgram: { envVersion: 'develop' } })),
      getStorageSync: jest.fn((key) => (storage.has(key) ? deepClone(storage.get(key)) : '')),
      setStorageSync: jest.fn((key, value) => {
        storage.set(key, deepClone(value));
      }),
      removeStorageSync: jest.fn((key) => {
        storage.delete(key);
      }),
      clearStorageSync: jest.fn(() => {
        storage.clear();
      }),
      reLaunch: jest.fn((opt) => {
        if (opt && typeof opt.complete === 'function') opt.complete();
      }),
      switchTab: jest.fn((opt) => {
        if (opt && typeof opt.complete === 'function') opt.complete();
      }),
      navigateTo: jest.fn(),
      showToast: jest.fn(),
    };

    saveGlobal('wx', wxMock);
    saveGlobal('App', jest.fn());
    saveGlobal('getApp', jest.fn(() => ({})));
    saveGlobal('Page', jest.fn());
    saveGlobal('Component', jest.fn());
    saveGlobal('getCurrentPages', jest.fn(() => []));

    const loader = createTsLoader();
    const client = loader.load('api/client.ts');
    const mobileV1 = loader.load('api/mobileV1.ts');
    const requestMod = loader.load('utils/request.ts');
    const session = loader.load('utils/session.ts');
    const config = loader.load('utils/config.ts');
    // 依赖链共享同一模块缓存：client.ts(+config/session/request/api 4 个) + mobileV1.ts = 6 个 .ts 模块实例
    expect(loader.cacheSize()).toBe(6);

    mods = { client, mobileV1, requestMod, session, config, loader };
  });

  afterEach(() => {
    jest.restoreAllMocks();
    for (const [key, prev] of Object.entries(savedGlobals)) {
      if (prev.present) global[key] = prev.value;
      else delete global[key];
    }
    for (const k of Object.keys(savedGlobals)) delete savedGlobals[k];
    mods = undefined;
  });

  function saveTestSession(overrides = {}) {
    return mods.session.saveHseSession({
      accessToken: overrides.accessToken || 'tok-init',
      refreshToken: overrides.refreshToken || 'ref-init',
      expiresInSeconds: overrides.expiresInSeconds || 7200,
      user: overrides.user || { id: 101, username: 'user_a', realName: '张三', role: 'grid_inspector' },
      employee: overrides.employee || {
        employee_code: 'EMP001',
        name: '张三',
        department: '安全环保部',
        position: '网格员',
        grid_level: '二级',
      },
      permissions: [],
      personas: [],
      menus: [],
    });
  }

  // ---------------------------------------------------------------------------
  // 场景 1：wx.login 成功 / 失败
  // ---------------------------------------------------------------------------
  describe('场景1 wx.login 与 /api/wechat-auth/login 登录入口', () => {
    test('wx.login 成功返回 code：wxLoginCode 返回该 code，wechatLogin(code) 以 POST data.code 请求 /api/wechat-auth/login（无 Authorization 头）', async () => {
      wxMock.login.mockImplementation((opt) => opt.success({ code: 'wx-code-ok-123' }));
      requestResponder = (opt) => {
        expect(opt.url).toBe(mods.config.API_BASE + '/api/wechat-auth/login');
        expect(opt.method).toBe('POST');
        expect(opt.data).toEqual({ code: 'wx-code-ok-123' });
        expect(opt.header).toEqual({ 'Content-Type': 'application/json' });
        expect(opt.header.Authorization).toBeUndefined();
        return httpOk(boundSuccessData({ accessToken: 'tok-login-1', refreshToken: 'ref-login-1' }), '登录成功');
      };

      const code = await mods.mobileV1.wxLoginCode();
      expect(code).toBe('wx-code-ok-123');
      const body = await mods.mobileV1.wechatLogin(code);

      expect(wxMock.login).toHaveBeenCalledTimes(1);
      expect(wxMock.request).toHaveBeenCalledTimes(1);
      expect(wxMock.request.mock.calls[0][0].url).toBe(mods.config.API_BASE + '/api/wechat-auth/login');
      // FIXUP01 WP-A: default build env is local, never the production domain.
      expect(wxMock.request.mock.calls[0][0].url).toBe('http://127.0.0.1:3000/api/wechat-auth/login');
      expect(wxMock.request.mock.calls[0][0].data).toEqual({ code: 'wx-code-ok-123' });
      expect(body.code).toBe(0);
      expect(body.success).toBe(true);
      expect(body.message).toBe('登录成功');
      expect(body.data.bound).toBe(true);
      expect(body.data.accessToken).toBe('tok-login-1');
      // wechatLogin 本身只返回接口 body，不直接写本地会话（写会话由登录页 completeLogin/saveHseSession 负责）
      expect(storage.size).toBe(0);
      expect(mods.session.getSession()).toBeNull();
    });

    test('现状记录（职责边界）：wx.login fail 回调发生在 wxLoginCode 阶段并 reject，登录流程中断不发任何登录 HTTP（wechatLogin 未被调用）；wechatLogin 仅在 request 网络 fail 时 reject', async () => {
      wxMock.login.mockImplementation((opt) => opt.fail({ errMsg: 'login:fail user cancel' }));
      const spyLoginApi = jest.spyOn(mods.mobileV1, 'wechatLogin');

      let caught = null;
      try {
        // 与 login.ts startWechatLogin 一致：const code = await wxLoginCode(); const body = await wechatLogin(code)
        const code = await mods.mobileV1.wxLoginCode();
        await spyLoginApi(code);
      } catch (e) {
        caught = e;
      }
      expect(caught).toBeInstanceOf(Error);
      expect(caught.message).toBe('login:fail user cancel');
      expect(spyLoginApi).not.toHaveBeenCalled();
      expect(wxMock.request).not.toHaveBeenCalled();
      expect(mods.session.getSession()).toBeNull();

      // wx.login success 但 code 为空：同样本地 reject，不发 HTTP
      wxMock.login.mockImplementation((opt) => opt.success({ code: '' }));
      await expect(mods.mobileV1.wxLoginCode()).rejects.toThrow('微信登录凭证获取失败');
      expect(wxMock.request).not.toHaveBeenCalled();

      // 单独直调 wechatLogin 时参数为 code 字符串；后端 HTTP 错误包络不 reject（resolve body），底层网络 fail 才 reject
      requestResponder = () => ({ __networkFail: { errMsg: 'request:fail connection refused' } });
      await expect(mods.mobileV1.wechatLogin('code-net-fail')).rejects.toEqual({
        errMsg: 'request:fail connection refused',
      });
      expect(wxMock.request).toHaveBeenCalledTimes(1);
      expect(spyLoginApi).toHaveBeenCalledTimes(1);
      expect(spyLoginApi).toHaveBeenLastCalledWith('code-net-fail');
      spyLoginApi.mockRestore();
    });
  });

  // ---------------------------------------------------------------------------
  // 场景 2：access token 缺失
  // ---------------------------------------------------------------------------
  describe('场景2 access token 缺失时的 v1 请求', () => {
    test('现状记录：storage 无会话/无 token 时不本地拦截、不带 Authorization 发出请求；401 不触发 refresh、不清会话也不 goLogin，mobileApiGet resolve {ok:false,status:401}', async () => {
      requestResponder = (opt) => {
        expect(opt.url).toBe(mods.config.API_BASE + '/api/mobile/v1/me');
        expect(opt.header).toEqual({ 'Content-Type': 'application/json' });
        expect(opt.header.Authorization).toBeUndefined();
        return httpErr(401, '请先登录', 'UNAUTHORIZED');
      };

      const rGet = await mods.client.mobileApiGet('/api/mobile/v1/me');
      const rReq = await mods.client.mobileApiRequest({ path: '/api/mobile/v1/me', method: 'GET' });

      expect(rGet.ok).toBe(false);
      expect(rGet.status).toBe(401);
      expect(rGet.message).toBe('请先登录');
      expect(rGet.body.code).toBe(401);
      expect(rReq.ok).toBe(false);
      expect(rReq.status).toBe(401);
      // 无 token 时 resolveUnauthorizedAction 直接 reject 决策（request.ts:168-170），不发 /refresh、不重试
      expect(wxMock.request).toHaveBeenCalledTimes(2);
      expect(wxMock.request.mock.calls.every((c) => c[0].url.endsWith('/api/mobile/v1/me'))).toBe(true);
      expect(wxMock.login).not.toHaveBeenCalled();
      expect(wxMock.reLaunch).not.toHaveBeenCalled();
      expect(mods.session.getSession()).toBeNull();
    });

    test('现状记录（会话处理观察项）：storage 中 token 为空字符串的记录 getSession 返回 null 但 401 后仍残留在 storage，且不触发 refresh/跳登录', async () => {
      const corruptEntry = {
        token: '',
        sessionId: 's-empty-token',
        refreshToken: 'ref-in-corrupt-entry',
        expiresAt: Date.now() + 3600 * 1000,
        mustChangePassword: false,
        employee: {},
      };
      wxMock.setStorageSync(SESSION_STORAGE_KEY, corruptEntry);
      expect(mods.session.getSession()).toBeNull();

      requestResponder = (opt) => {
        expect(opt.header.Authorization).toBeUndefined();
        return httpErr(401, '未提供有效令牌');
      };
      const res = await mods.client.mobileApiGet('/api/mobile/v1/me');

      expect(res.ok).toBe(false);
      expect(res.status).toBe(401);
      expect(wxMock.request).toHaveBeenCalledTimes(1);
      expect(wxMock.reLaunch).not.toHaveBeenCalled();
      // readStoredSession（session.ts:75）遇 falsy token 直接返回 null 且不清理，request.ts:168 又因 firstToken===null 跳过清理
      expect(wxMock.getStorageSync(SESSION_STORAGE_KEY)).toEqual(corruptEntry);
    });
  });

  // ---------------------------------------------------------------------------
  // 场景 3：refresh 失败
  // ---------------------------------------------------------------------------
  describe('场景3 refresh 失败（401 与网络 fail）', () => {
    test('v1 401 触发内部单飞 refresh 返回 401：session 被清理并 reLaunch 跳登录，mobileApiGet resolve {ok:false,status:401}，后续 v1 不再触发 refresh', async () => {
      saveTestSession({ accessToken: 'tok-old', refreshToken: 'ref-expired' });
      let authedCalls = 0;
      requestResponder = (opt) => {
        if (opt.url.endsWith('/api/wechat-auth/refresh')) {
          expect(opt.method).toBe('POST');
          expect(opt.data).toEqual({ refreshToken: 'ref-expired' });
          expect(opt.header).toEqual({ 'Content-Type': 'application/json' });
          return httpErr(401, '刷新令牌已过期，请重新登录');
        }
        if (opt.url.endsWith('/api/mobile/v1/me')) {
          authedCalls += 1;
          return httpErr(401, '登录态已失效');
        }
        throw new Error('Unexpected URL: ' + opt.url);
      };

      const r1 = await mods.client.mobileApiGet('/api/mobile/v1/me');
      expect(r1.ok).toBe(false);
      expect(r1.status).toBe(401);
      expect(mods.session.getSession()).toBeNull();
      expect(wxMock.getStorageSync(SESSION_STORAGE_KEY)).toBe('');
      expect(wxMock.reLaunch).toHaveBeenCalledTimes(1);
      expect(wxMock.reLaunch.mock.calls[0][0].url).toBe('/pages/login/login');
      expect(wxMock.request).toHaveBeenCalledTimes(2);
      expect(authedCalls).toBe(1);

      // 后续无会话 v1 请求：不带 token 发出，401 后不再刷新、不重复跳登录（request.ts:168-170）
      const r2 = await mods.client.mobileApiGet('/api/mobile/v1/me');
      expect(r2.ok).toBe(false);
      expect(r2.status).toBe(401);
      expect(wxMock.request).toHaveBeenCalledTimes(3);
      expect(wxMock.reLaunch).toHaveBeenCalledTimes(1);
      expect(mods.session.getSession()).toBeNull();
    });

    test('现状记录（两路径差异）：refresh 网络 fail 时 requestMod.refreshTokens 单独调用只 resolve false 不清会话；经 v1 401 链路则清会话并 goLogin', async () => {
      saveTestSession({ accessToken: 'tok-old', refreshToken: 'ref-netfail' });
      requestResponder = (opt) => {
        if (opt.url.endsWith('/api/wechat-auth/refresh')) {
          return { __networkFail: { errMsg: 'request:fail timeout', isTimeout: true } };
        }
        return httpErr(401, 'token expired');
      };

      // 直接调用 refreshTokens()（request.ts:128-130 fail 仅 resolve(false)）
      const directOk = await mods.requestMod.refreshTokens();
      expect(directOk).toBe(false);
      expect(mods.session.getSession()).not.toBeNull();
      expect(mods.session.getSession().token).toBe('tok-old');
      expect(wxMock.reLaunch).not.toHaveBeenCalled();

      // 走 mobileApiGet 401 链路：resolveUnauthorizedAction 发现 token 未变 → clearInvalidSessionIfStillCurrent → 清会话 + goLogin
      const r = await mods.client.mobileApiGet('/api/mobile/v1/me');
      expect(r.ok).toBe(false);
      expect(r.status).toBe(401);
      expect(mods.session.getSession()).toBeNull();
      expect(wxMock.reLaunch).toHaveBeenCalledTimes(1);
      // 直接 refresh 1 次 + v1 首次 1 次 + v1 内部 refresh 1 次 = 3 次
      expect(wxMock.request).toHaveBeenCalledTimes(3);
    });

    test('现状记录（mobileV1.refreshWechatSession 契约）：直连 /refresh 使用 auth:false 不发 Bearer；401 时 resolve body 不清会话，网络 fail 时 promise reject，不共享 request.ts 单飞', async () => {
      saveTestSession({ accessToken: 'tok-current', refreshToken: 'ref-current' });
      let mode = 'http401';
      requestResponder = (opt) => {
        expect(opt.url).toBe(mods.config.API_BASE + '/api/wechat-auth/refresh');
        expect(opt.method).toBe('POST');
        expect(opt.data).toEqual({ refreshToken: 'ref-input-argument' });
        expect(opt.header.Authorization).toBeUndefined();
        if (mode === 'http401') return httpErr(401, '刷新令牌无效');
        return { __networkFail: { errMsg: 'request:fail socket hang up' } };
      };

      const body401 = await mods.mobileV1.refreshWechatSession('ref-input-argument');
      expect(body401.success).toBe(false);
      expect(body401.code).toBe(401);
      expect(body401.message).toBe('刷新令牌无效');
      expect(mods.session.getSession().token).toBe('tok-current');

      mode = 'netfail';
      await expect(mods.mobileV1.refreshWechatSession('ref-input-argument')).rejects.toEqual({
        errMsg: 'request:fail socket hang up',
      });
      expect(mods.session.getSession().token).toBe('tok-current');
      expect(wxMock.request).toHaveBeenCalledTimes(2);
      expect(wxMock.reLaunch).not.toHaveBeenCalled();
    });
  });

  // ---------------------------------------------------------------------------
  // 场景 4：401 会话失效重试边界
  // ---------------------------------------------------------------------------
  describe('场景4 401 会话失效：刷新重试一次与重试仍 401 的终止行为', () => {
    test('v1 首次 401 → 单飞 refresh 成功 → 携带新 Bearer token 重试 1 次成功（wx.request 精确 3 次，sessionId 保持不变）', async () => {
      const saved = saveTestSession({ accessToken: 'tok-v1', refreshToken: 'ref-v1' });
      const seenAuth = [];
      requestResponder = (opt) => {
        if (opt.url.endsWith('/api/wechat-auth/refresh')) {
          seenAuth.push('refresh:' + opt.data.refreshToken);
          return httpOk({ token: 'tok-v2', accessToken: 'tok-v2', refreshToken: 'ref-v2', expiresIn: 7200 }, '刷新成功');
        }
        const auth = opt.header.Authorization || '';
        seenAuth.push(auth);
        if (auth === 'Bearer tok-v1') return httpErr(401, 'access token expired');
        if (auth === 'Bearer tok-v2') return httpOk({ profile: 'refreshed-ok' });
        throw new Error('Unexpected Authorization: ' + auth);
      };

      const res = await mods.client.mobileApiGet('/api/mobile/v1/me');
      expect(res.ok).toBe(true);
      expect(res.status).toBe(200);
      expect(res.data).toEqual({ profile: 'refreshed-ok' });
      expect(seenAuth).toEqual(['Bearer tok-v1', 'refresh:ref-v1', 'Bearer tok-v2']);
      expect(wxMock.request).toHaveBeenCalledTimes(3);
      const after = mods.session.getSession();
      expect(after.sessionId).toBe(saved.sessionId);
      expect(after.token).toBe('tok-v2');
      expect(after.refreshToken).toBe('ref-v2');
      expect(wxMock.reLaunch).not.toHaveBeenCalled();
    });

    test('refresh 成功但带新 token 重试仍 401 → 不无限重试（wx.request 精确 3 次），清理同会话并 goLogin，resolve {ok:false,status:401}', async () => {
      saveTestSession({ accessToken: 'tok-bad', refreshToken: 'ref-valid' });
      requestResponder = (opt) => {
        if (opt.url.endsWith('/api/wechat-auth/refresh')) {
          return httpOk({ token: 'tok-new-bad', accessToken: 'tok-new-bad', refreshToken: 'ref-next', expiresIn: 7200 }, '刷新成功');
        }
        return httpErr(401, '仍然 401');
      };

      const res = await mods.client.mobileApiGet('/api/mobile/v1/me');
      expect(res.ok).toBe(false);
      expect(res.status).toBe(401);
      expect(res.message).toBe('仍然 401');

      const calls = wxMock.request.mock.calls.map((c) => c[0]);
      expect(calls).toHaveLength(3);
      expect(calls[0].url).toBe(mods.config.API_BASE + '/api/mobile/v1/me');
      expect(calls[1].url).toBe(mods.config.API_BASE + '/api/wechat-auth/refresh');
      expect(calls[2].url).toBe(mods.config.API_BASE + '/api/mobile/v1/me');
      expect(calls[0].header.Authorization).toBe('Bearer tok-bad');
      expect(calls[2].header.Authorization).toBe('Bearer tok-new-bad');

      // request.ts:248-250 重试仍 401 且 sessionId/token 未再变 → clearInvalidSessionIfStillCurrent
      expect(mods.session.getSession()).toBeNull();
      expect(wxMock.getStorageSync(SESSION_STORAGE_KEY)).toBe('');
      expect(wxMock.reLaunch).toHaveBeenCalledTimes(1);
    });

    test('补充终止分支：refresh 返回 200 但 accessToken 未变化 → 不发重试直接判 expired 清会话（wx.request 精确 2 次）', async () => {
      saveTestSession({ accessToken: 'tok-same', refreshToken: 'ref-same' });
      requestResponder = (opt) => {
        if (opt.url.endsWith('/api/wechat-auth/refresh')) {
          return httpOk({ token: 'tok-same', accessToken: 'tok-same', refreshToken: 'ref-same', expiresIn: 7200 }, '刷新成功');
        }
        return httpErr(401, 'still unauthorized');
      };

      const res = await mods.client.mobileApiGet('/api/mobile/v1/me');
      expect(res.ok).toBe(false);
      expect(res.status).toBe(401);
      expect(wxMock.request).toHaveBeenCalledTimes(2);
      expect(mods.session.getSession()).toBeNull();
      expect(wxMock.reLaunch).toHaveBeenCalledTimes(1);
    });
  });

  // ---------------------------------------------------------------------------
  // 场景 5：LEGACY_WORKER_FORBIDDEN / NON_V1_PATH_FORBIDDEN
  // ---------------------------------------------------------------------------
  describe('场景5 旧接口与非 v1 路径本地拦截（零网络请求）', () => {
    test('LEGACY_WORKER_FORBIDDEN：旧 /api/mobile/* 返回 Promise resolve 的 {ok:false} 结果（非 reject），wx.request 0 次调用', async () => {
      saveTestSession({ accessToken: 'tok-should-not-leak' });
      const results = await Promise.all([
        mods.client.mobileApiGet('/api/mobile/patrol/records'),
        mods.client.mobileApiPost('/api/mobile/training/submit', { score: 100 }),
        mods.client.mobileApiGet('/api/mobile'),
      ]);

      for (const r of results) {
        expect(r.ok).toBe(false);
        expect(r.status).toBe(0);
        expect(r.data).toBeUndefined();
        expect(r.message).toBe('公共业务请求入口禁止调用旧 Worker 接口（仅允许 /api/mobile/v1/*）');
        expect(r.body).toEqual({
          success: false,
          code: mods.client.LEGACY_WORKER_FORBIDDEN,
          errorCode: 'LEGACY_WORKER_FORBIDDEN',
          message: '公共业务请求入口禁止调用旧 Worker 接口（仅允许 /api/mobile/v1/*）',
        });
        expect(mods.client.LEGACY_WORKER_FORBIDDEN).toBe('LEGACY_WORKER_FORBIDDEN');
      }
      expect(mods.client.classifyApiPath('/api/mobile/patrol/records')).toBe('legacy-mobile');
      // 绝不携带 Express JWT 发往旧 Worker，也不触发 401 刷新/上传
      expect(wxMock.request).not.toHaveBeenCalled();
      expect(wxMock.uploadFile).not.toHaveBeenCalled();
      expect(wxMock.login).not.toHaveBeenCalled();
      expect(wxMock.reLaunch).not.toHaveBeenCalled();
    });

    test('NON_V1_PATH_FORBIDDEN：非 v1 非 /api/wechat-auth 路径、wechat-auth 走 mobileApi、绝对 URL、// 与 .. 路径穿越、前缀边界均本地拒绝且 wx.request 0 次', async () => {
      const forbiddenPaths = [
        '/api/users',
        '/api/auth/profile',
        '/api/wechat-auth/login', // mobileApiRequest 仅放行 express-v1；wechatLogin 内部直接走 request()
        'https://evil.example.com/api/mobile/v1/me',
        '//evil.example.com/api/mobile/v1/me',
        '/api/mobile/v1/../admin',
        '/api/mobile/v1/%2E%2E/secret',
        '/api/mobilev1/me',
        '',
      ];

      for (const p of forbiddenPaths) {
        const r = await mods.client.mobileApiRequest({ path: p, method: 'POST', data: { a: 1 } });
        expect(r.ok).toBe(false);
        expect(r.status).toBe(0);
        expect(r.body.code).toBe(mods.client.NON_V1_PATH_FORBIDDEN);
        expect(r.body.code).toBe('NON_V1_PATH_FORBIDDEN');
        expect(r.body.errorCode).toBe('NON_V1_PATH_FORBIDDEN');
        expect(r.body.success).toBe(false);
        expect(r.message).toBe('公共业务请求入口仅允许 /api/mobile/v1/* 路径');
      }

      expect(mods.client.classifyApiPath('/api/mobile/v1/me')).toBe('express-v1');
      expect(mods.client.classifyApiPath('/api/mobile/v1?x=1')).toBe('express-v1');
      expect(mods.client.classifyApiPath('/api/wechat-auth/login')).toBe('wechat-auth');
      expect(mods.client.classifyApiPath('https://evil.example.com/api/mobile/v1/me')).toBe('other');
      expect(mods.client.NON_V1_PATH_FORBIDDEN).toBe('NON_V1_PATH_FORBIDDEN');
      expect(wxMock.request).not.toHaveBeenCalled();
      expect(wxMock.uploadFile).not.toHaveBeenCalled();
    });

    test('幂等注入与 POST 参数透传（正向对照）：合法 /api/mobile/v1/* 正常发出 wx.request 且仅放行精确前缀', async () => {
      saveTestSession({ accessToken: 'tok-valid-v1' });
      requestResponder = (opt) => {
        expect(opt.header.Authorization).toBe('Bearer tok-valid-v1');
        expect(opt.data.clientRequestId).toBe('idem-key-001');
        return { statusCode: 201, data: httpBody({ created: true }, '创建成功') };
      };
      const r = await mods.client.mobileApiPost('/api/mobile/v1/hazards', { title: '测试隐患' }, { idempotencyKey: 'idem-key-001' });
      expect(r.ok).toBe(true);
      expect(r.status).toBe(201);
      expect(r.data).toEqual({ created: true });
      expect(wxMock.request).toHaveBeenCalledTimes(1);
    });
  });

  // ---------------------------------------------------------------------------
  // 场景 6：微信未绑定
  // ---------------------------------------------------------------------------
  describe('场景6 微信未绑定分支', () => {
    test('未绑定真实响应（HTTP 200 code:0 success:true data.bound:false + bindTicket）：wechatLogin resolve 该 body，不被当作已登录且 storage 零写入', async () => {
      wxMock.login.mockImplementation((opt) => opt.success({ code: 'wx-code-unbound-1' }));
      requestResponder = (opt) => {
        expect(opt.url).toBe(mods.config.API_BASE + '/api/wechat-auth/login');
        expect(opt.data).toEqual({ code: 'wx-code-unbound-1' });
        return unboundLoginHttp('bind-ticket-unbound-xyz');
      };

      const code = await mods.mobileV1.wxLoginCode();
      const body = await mods.mobileV1.wechatLogin(code);

      expect(body).toEqual({
        code: 0,
        success: true,
        message: '操作成功',
        data: { bound: false, bindTicket: 'bind-ticket-unbound-xyz', expiresIn: 300 },
      });
      expect(body.data.token).toBeUndefined();
      expect(body.data.accessToken).toBeUndefined();
      // login.ts:92 登录成功判定门槛必须不通过
      const d = body.data;
      const treatedAsLoggedIn = !!(body.success && d && d.bound && (d.accessToken || d.token));
      expect(treatedAsLoggedIn).toBe(false);
      // login.ts:100-103 未绑定门槛：bindTicket 仅留在页面内存，绝不写入 storage
      const entersBindingMode = !!(body.success && d && !d.bound && d.bindTicket);
      expect(entersBindingMode).toBe(true);

      expect(mods.session.getSession()).toBeNull();
      expect(wxMock.getStorageSync(SESSION_STORAGE_KEY)).toBe('');
      expect(storage.size).toBe(0);
      expect(wxMock.setStorageSync).not.toHaveBeenCalled();
      expect(wxMock.request).toHaveBeenCalledTimes(1);
    });

    test('补充契约现状：/login HTTP 400/403/500 时 wechatLogin 不 reject 而返回 body（asObjectBody 不检查 res.status），同样不写入会话', async () => {
      requestResponder = () => httpErr(403, '账户已被禁用，请联系管理员', 'ACCOUNT_DISABLED');
      const body = await mods.mobileV1.wechatLogin('code-disabled-account');
      expect(body.success).toBe(false);
      expect(body.code).toBe(403);
      expect(body.message).toBe('账户已被禁用，请联系管理员');
      expect(body.errorCode).toBe('ACCOUNT_DISABLED');
      expect(body.data).toBeNull();
      expect(storage.size).toBe(0);
      expect(mods.session.getSession()).toBeNull();
    });
  });

  // ---------------------------------------------------------------------------
  // 场景 7：绑定成功后 v1 请求
  // ---------------------------------------------------------------------------
  describe('场景7 完整绑定登录链路到 v1 业务请求', () => {
    test('wx.login → 首次 /login 未绑定 → bindWechatAccount 传 bindTicket/username/password 成功 → saveHseSession + fetchMe/applyMeToSession → mobileApiGet 带正确 Bearer token', async () => {
      wxMock.login.mockImplementation((opt) => opt.success({ code: 'wx-code-bind-flow' }));
      const meAuthHeaders = [];
      requestResponder = (opt) => {
        if (opt.url === mods.config.API_BASE + '/api/wechat-auth/login') {
          expect(opt.method).toBe('POST');
          expect(opt.data).toEqual({ code: 'wx-code-bind-flow' });
          expect(opt.header.Authorization).toBeUndefined();
          return unboundLoginHttp('bind-ticket-from-server');
        }
        if (opt.url === mods.config.API_BASE + '/api/wechat-auth/bind') {
          expect(opt.method).toBe('POST');
          expect(opt.data).toEqual({
            bindTicket: 'bind-ticket-from-server',
            username: 'zhangsan',
            password: 'pwd-mock-123456',
          });
          expect(opt.header.Authorization).toBeUndefined();
          return httpOk(
            boundSuccessData({
              accessToken: 'tok-after-bind-999',
              refreshToken: 'ref-after-bind-999',
              user: { id: 101, username: 'zhangsan', realName: '张三', role: 'grid_inspector', department: '安全环保部' },
              employeeCode: 'EMP001',
            }),
            '登录成功',
          );
        }
        if (opt.url === mods.config.API_BASE + '/api/mobile/v1/me' && opt.method === 'GET') {
          meAuthHeaders.push(opt.header.Authorization);
          return httpOk(meDto());
        }
        throw new Error('Unexpected request URL/method: ' + opt.method + ' ' + opt.url);
      };

      const code = await mods.mobileV1.wxLoginCode();
      const loginBody = await mods.mobileV1.wechatLogin(code);
      expect(loginBody.success).toBe(true);
      expect(loginBody.data.bound).toBe(false);
      expect(storage.size).toBe(0);

      const bindBody = await mods.mobileV1.bindWechatAccount({
        bindTicket: loginBody.data.bindTicket,
        username: 'zhangsan',
        password: 'pwd-mock-123456',
      });
      expect(bindBody.success).toBe(true);
      expect(bindBody.data.accessToken).toBe('tok-after-bind-999');
      // 模拟 login.ts completeLogin：先 saveHseSession 存基础会话，再 fetchMe + applyMeToSession 合并资料权限
      const d = bindBody.data;
      const saved = mods.session.saveHseSession({
        accessToken: d.accessToken || d.token,
        refreshToken: d.refreshToken,
        expiresInSeconds: d.expiresIn || 7200,
        user: { id: d.user.id, username: d.user.username, realName: d.user.realName, role: d.user.role },
        employee: {
          employee_code: d.employeeCode || '',
          name: d.user.realName || '',
          department: d.user.department || '',
          position: '',
          grid_level: '',
          systemRole: d.user.role,
        },
        permissions: [],
        personas: [],
        menus: [],
      });
      const me = await mods.mobileV1.fetchMe();
      const applied = mods.mobileV1.applyMeToSession(me, saved.sessionId);
      expect(applied).toBe(true);
      expect(mods.session.getSession().employee.position).toBe('网格员');
      expect(mods.session.getSession().employee.role).toBe('公司管理');
      expect(mods.session.getSession().employee.systemRole).toBe('grid_inspector');
      expect(mods.session.getSession().permissions).toEqual(['hazard:read', 'hazard:report']);

      const v1 = await mods.client.mobileApiGet('/api/mobile/v1/me');
      expect(v1.ok).toBe(true);
      expect(v1.status).toBe(200);
      expect(v1.data.employee.employeeCode).toBe('EMP001');
      expect(meAuthHeaders).toEqual(['Bearer tok-after-bind-999', 'Bearer tok-after-bind-999']);
      expect(wxMock.request).toHaveBeenCalledTimes(4);
      expect(wxMock.reLaunch).not.toHaveBeenCalled();
    });

    test('applyMeToSession 身份隔离补充：current.user.id 与 me.user.id 不一致时返回 false 且不覆盖本地会话', () => {
      const saved = saveTestSession({
        accessToken: 'tok-local-user',
        user: { id: 555, username: 'local_u', realName: '本地用户', role: 'viewer' },
      });
      const okForeign = mods.mobileV1.applyMeToSession(
        meDto({
          rest: {
            user: { id: 999, username: 'other_user', realName: '他人', role: 'admin' },
            employee: { employeeId: 9999, employeeCode: 'OTHER', employeeName: '他人', role: '管理员' },
          },
        }),
        saved.sessionId,
      );
      expect(okForeign).toBe(false);
      expect(mods.session.getSession().user.username).toBe('local_u');
      expect(mods.session.getSession().token).toBe('tok-local-user');
    });
  });

  // ---------------------------------------------------------------------------
  // 场景 8：请求重试与会话身份隔离
  // ---------------------------------------------------------------------------
  describe('场景8 并发重试单飞与会话身份隔离', () => {
    test('8a 单飞刷新：3 个并发 v1 请求同时 401，在途期间只发 1 次 /refresh，随后 3 个请求各带新 token 重试完成（wx.request 精确 7 次）', async () => {
      const saved = saveTestSession({ accessToken: 'tok-A0', refreshToken: 'ref-A0' });
      manualRequestEnabled = true;

      const p1 = mods.client.mobileApiGet('/api/mobile/v1/orders/1');
      const p2 = mods.client.mobileApiGet('/api/mobile/v1/orders/2');
      const p3 = mods.client.mobileApiGet('/api/mobile/v1/orders/3');

      // performRequest 同步派发 wx.request
      expect(pendingManual).toHaveLength(3);
      for (const opt of pendingManual) {
        expect(opt.header.Authorization).toBe('Bearer tok-A0');
      }

      // 3 个请求同时回 401
      for (let i = 0; i < 3; i++) {
        pendingManual[i].success(httpErr(401, 'token expired'));
      }
      await flushMicrotasks();

      // 在 refresh 尚未返回时：只应存在 1 个在途 refresh 请求，且尚未有任何重试
      expect(pendingManual).toHaveLength(4);
      const refreshCallsSoFar = pendingManual.filter((o) => o.url.endsWith('/api/wechat-auth/refresh'));
      expect(refreshCallsSoFar).toHaveLength(1);
      expect(refreshCallsSoFar[0].method).toBe('POST');
      expect(refreshCallsSoFar[0].data).toEqual({ refreshToken: 'ref-A0' });

      // 放行 refresh 成功响应
      pendingManual[3].success(httpOk({ accessToken: 'tok-A1', refreshToken: 'ref-A1', expiresIn: 7200 }, '刷新成功'));
      await flushMicrotasks();

      expect(pendingManual).toHaveLength(7);
      const retries = pendingManual.slice(4);
      expect(retries.map((o) => o.url).sort()).toEqual([
        mods.config.API_BASE + '/api/mobile/v1/orders/1',
        mods.config.API_BASE + '/api/mobile/v1/orders/2',
        mods.config.API_BASE + '/api/mobile/v1/orders/3',
      ]);
      for (const opt of retries) {
        expect(opt.header.Authorization).toBe('Bearer tok-A1');
      }

      retries.forEach((opt, idx) => {
        opt.success(httpOk({ done: true, idx }, '查询成功'));
      });
      const results = await Promise.all([p1, p2, p3]);
      for (const r of results) {
        expect(r.ok).toBe(true);
        expect(r.status).toBe(200);
      }
      expect(results.map((r) => r.data.idx).sort()).toEqual([0, 1, 2]);

      expect(wxMock.request).toHaveBeenCalledTimes(7);
      expect(wxMock.request.mock.calls.filter((c) => c[0].url.endsWith('/api/wechat-auth/refresh'))).toHaveLength(1);
      const after = mods.session.getSession();
      expect(after.token).toBe('tok-A1');
      expect(after.refreshToken).toBe('ref-A1');
      expect(after.sessionId).toBe(saved.sessionId);
      expect(wxMock.reLaunch).not.toHaveBeenCalled();
    });

    test('8b 会话代际隔离保护（正向验证）：A 的 refresh 在途期间切换为 B，A 的迟到 refresh 响应被丢弃，不覆盖/不误清 B 会话且不借 B token 重试', async () => {
      saveTestSession({
        accessToken: 'tok-userA-0',
        refreshToken: 'ref-userA-0',
        user: { id: 101, username: 'userA', realName: '用户A', role: 'grid_inspector' },
      });
      const sessionA = mods.session.getSession();
      manualRequestEnabled = true;

      const pA = mods.client.mobileApiGet('/api/mobile/v1/me');
      expect(pendingManual).toHaveLength(1);
      expect(pendingManual[0].header.Authorization).toBe('Bearer tok-userA-0');

      // A 的请求返回 401，进入异步 refresh
      pendingManual[0].success(httpErr(401, 'token expired'));
      await flushMicrotasks();
      expect(pendingManual).toHaveLength(2);
      expect(pendingManual[1].url).toBe(mods.config.API_BASE + '/api/wechat-auth/refresh');
      expect(pendingManual[1].data).toEqual({ refreshToken: 'ref-userA-0' });

      // refresh 在途期间，本地切换登录为用户 B（新 sessionId + B token/refreshToken 写入 storage）
      const savedB = mods.session.saveHseSession({
        accessToken: 'tok-userB-login',
        refreshToken: 'ref-userB-login',
        expiresInSeconds: 7200,
        user: { id: 202, username: 'userB', realName: '用户B', role: 'admin' },
        employee: { employee_code: 'EMPB', name: '用户B', department: '综合办', position: '主任', grid_level: '' },
      });
      expect(savedB.sessionId).not.toBe(sessionA.sessionId);

      // A 的旧 refresh 响应迟到返回 200（携带 A 的新 token）
      pendingManual[1].success(
        httpOk({ accessToken: 'tok-userA-late', refreshToken: 'ref-userA-late', expiresIn: 7200 }, '刷新成功'),
      );
      const resA = await pA;
      await flushMicrotasks();

      // request.ts:108-113 latest.sessionId/refreshToken 不一致 → 丢弃旧 refresh 响应 resolve(false)
      // request.ts:187-190 after.sessionId !== startSessionId → { kind: 'reject' } → 直接返回 A 原 401 不重试
      expect(resA.ok).toBe(false);
      expect(resA.status).toBe(401);
      const current = mods.session.getSession();
      expect(current.sessionId).toBe(savedB.sessionId);
      expect(current.token).toBe('tok-userB-login');
      expect(current.refreshToken).toBe('ref-userB-login');
      expect(current.user.id).toBe(202);
      expect(current.user.username).toBe('userB');

      // 精确 2 次 wx.request（A 的首次 v1 + 1 次 refresh）：绝不出现用 B token 或 A 迟到 token 的重试请求
      expect(wxMock.request).toHaveBeenCalledTimes(2);
      const auths = wxMock.request.mock.calls.map((c) => c[0].header && c[0].header.Authorization);
      expect(auths).toEqual(['Bearer tok-userA-0', undefined]);
      expect(wxMock.reLaunch).not.toHaveBeenCalled();
    });

    test('8b 补充隔离分支：请求 401 后 refresh 在途期间用户主动退出（clearSession），迟到 refresh 200 也不复活会话、不触发跳登录', async () => {
      saveTestSession({ accessToken: 'tok-logout', refreshToken: 'ref-logout' });
      manualRequestEnabled = true;

      const p = mods.client.mobileApiGet('/api/mobile/v1/me');
      pendingManual[0].success(httpErr(401, 'expired'));
      await flushMicrotasks();
      expect(pendingManual).toHaveLength(2);

      // 用户主动退出
      mods.session.clearSession();
      expect(mods.session.getSession()).toBeNull();

      pendingManual[1].success(httpOk({ accessToken: 'tok-zombie', refreshToken: 'ref-zombie', expiresIn: 7200 }, '刷新成功'));
      const res = await p;
      await flushMicrotasks();

      expect(res.ok).toBe(false);
      expect(res.status).toBe(401);
      expect(mods.session.getSession()).toBeNull();
      expect(wxMock.getStorageSync(SESSION_STORAGE_KEY)).toBe('');
      expect(wxMock.request).toHaveBeenCalledTimes(2);
      expect(wxMock.reLaunch).not.toHaveBeenCalled();
    });

    test('8b 补充隔离分支：请求发出后、401 返回前已切换用户 B，A 的请求直接 reject 401 决策且不刷新、不清 B 会话、不重试', async () => {
      saveTestSession({ accessToken: 'tok-preA', refreshToken: 'ref-preA' });
      manualRequestEnabled = true;

      const p = mods.client.mobileApiGet('/api/mobile/v1/me');
      expect(pendingManual).toHaveLength(1);

      const b = mods.session.saveHseSession({
        accessToken: 'tok-preB',
        refreshToken: 'ref-preB',
        user: { id: 303, username: 'userB_early', realName: '用户B', role: 'viewer' },
        employee: { employee_code: 'EMPB2', name: '用户B', department: '', position: '', grid_level: '' },
      });
      pendingManual[0].success(httpErr(401, 'unauthorized'));
      const res = await p;
      await flushMicrotasks();

      expect(res.ok).toBe(false);
      expect(res.status).toBe(401);
      expect(wxMock.request).toHaveBeenCalledTimes(1);
      expect(mods.session.getSession().sessionId).toBe(b.sessionId);
      expect(mods.session.getSession().token).toBe('tok-preB');
      expect(wxMock.reLaunch).not.toHaveBeenCalled();
    });
  });

  // ---------------------------------------------------------------------------
  // 附加真实观察：clearSession 与过期清理范围、POST 去重作用域
  // ---------------------------------------------------------------------------
  describe('附加会话清理与去重边界现状记录', () => {
    test('现状记录：clearSession 会清理 hse_mp_session 及 5 个历史关联 key；而 expiresAt 过期且无 refreshToken 的 getSession 仅删 hse_mp_session', () => {
      // saveSession 兼容旧签名：只保存基础 token，不写 refreshToken
      mods.session.saveSession(
        'tok-exp-no-ref',
        60,
        { employee_code: 'EMP001', name: '张三', department: '', position: '', grid_level: '' },
        false,
      );
      expect(mods.session.getSession().refreshToken).toBeUndefined();
      mods.session.patchSession({ expiresAt: Date.now() - 1000 });
      for (const k of LEGACY_KEYS) wxMock.setStorageSync(k, 'legacy-value');

      // expiresAt 过期且无 refreshToken → getSession 返回 null 且只 removeStorageSync(STORAGE_KEY)
      expect(mods.session.getSession()).toBeNull();
      expect(wxMock.getStorageSync(SESSION_STORAGE_KEY)).toBe('');
      for (const k of LEGACY_KEYS) {
        expect(wxMock.getStorageSync(k)).toBe('legacy-value');
      }

      // 显式 clearSession 才清理全部关联 key
      mods.session.clearSession();
      for (const k of LEGACY_KEYS) {
        expect(wxMock.getStorageSync(k)).toBe('');
      }
    });

    test('现状记录：非 GET 写请求默认同 body 在飞去重（并发相同 mobileApiPost 只发 1 次底层请求；不同 body 或 GET 不合并）', async () => {
      saveTestSession({ accessToken: 'tok-dedupe' });
      manualRequestEnabled = true;

      const a = mods.client.mobileApiPost('/api/mobile/v1/feedback', { text: '相同内容' });
      const b = mods.client.mobileApiPost('/api/mobile/v1/feedback', { text: '相同内容' });
      expect(pendingManual).toHaveLength(1);
      pendingManual[0].success(httpOk({ accepted: true }));
      const [ra, rb] = await Promise.all([a, b]);
      expect(ra.ok && rb.ok).toBe(true);
      expect(wxMock.request).toHaveBeenCalledTimes(1);

      const c = mods.client.mobileApiPost('/api/mobile/v1/feedback', { text: '内容C' });
      const d = mods.client.mobileApiPost('/api/mobile/v1/feedback', { text: '内容D' });
      expect(pendingManual).toHaveLength(3);
      pendingManual[1].success(httpOk({ which: 'C' }));
      pendingManual[2].success(httpOk({ which: 'D' }));
      const [rc, rd] = await Promise.all([c, d]);
      expect(rc.data.which).toBe('C');
      expect(rd.data.which).toBe('D');
      expect(wxMock.request).toHaveBeenCalledTimes(3);
    });
  });
});
