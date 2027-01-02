/**
 * HSE-PREPRODUCTION-FIX01 WP-C：微信 Mock 登录环境白名单与负向安全测试（零网络、零数据库）。
 */
'use strict';

const svc = require('../services/wechatBindingService');

describe('FIX01 WP-C 微信 Mock 登录白名单', () => {
  const KEYS = ['NODE_ENV', 'WECHAT_MOCK_LOGIN_ENABLED', 'HSE_ISOLATION_MARKER', 'WECHAT_MOCK_LOGIN_CONFIG', 'WX_MINIPROGRAM_SECRET', 'WX_MINIPROGRAM_APPSECRET'];
  let snapshot = {};

  beforeEach(() => {
    snapshot = {};
    for (const k of KEYS) snapshot[k] = process.env[k];
    for (const k of ['HSE_ISOLATION_MARKER', 'WECHAT_MOCK_LOGIN_CONFIG', 'WX_MINIPROGRAM_SECRET', 'WX_MINIPROGRAM_APPSECRET']) delete process.env[k];
  });

  afterEach(() => {
    for (const k of KEYS) {
      if (snapshot[k] === undefined) delete process.env[k];
      else process.env[k] = snapshot[k];
    }
  });

  test('NODE_ENV=production + Mock 开启：拒绝', async () => {
    expect(svc.isWechatMockLoginAllowed({ NODE_ENV: 'production', WECHAT_MOCK_LOGIN_ENABLED: 'true' })).toBe(false);
    process.env.NODE_ENV = 'production';
    process.env.WECHAT_MOCK_LOGIN_ENABLED = 'true';
    await expect(svc.createDefaultWxCode2Session()('mock:user1')).rejects.toThrow('微信小程序服务端密钥未配置');
  });

  test('NODE_ENV 缺失 + Mock 开启：拒绝', async () => {
    delete process.env.NODE_ENV;
    expect(svc.isWechatMockLoginAllowed({ WECHAT_MOCK_LOGIN_ENABLED: 'true' })).toBe(false);
    process.env.WECHAT_MOCK_LOGIN_ENABLED = 'true';
    await expect(svc.createDefaultWxCode2Session()('mock:user1')).rejects.toThrow('微信小程序服务端密钥未配置');
  });

  test('未知环境 + Mock 开启：拒绝', async () => {
    for (const env of ['staging', 'dev', 'prod', 'Production ', '']) {
      expect(svc.isWechatMockLoginAllowed({ NODE_ENV: env, WECHAT_MOCK_LOGIN_ENABLED: 'true' })).toBe(false);
    }
    process.env.NODE_ENV = 'staging';
    process.env.WECHAT_MOCK_LOGIN_ENABLED = 'true';
    await expect(svc.createDefaultWxCode2Session()('mock:user1')).rejects.toThrow('微信小程序服务端密钥未配置');
  });

  test('test 环境 + Mock 开启：允许', async () => {
    expect(svc.isWechatMockLoginAllowed({ NODE_ENV: 'test', WECHAT_MOCK_LOGIN_ENABLED: 'true' })).toBe(true);
    process.env.NODE_ENV = 'test';
    process.env.WECHAT_MOCK_LOGIN_ENABLED = 'true';
    await expect(svc.createDefaultWxCode2Session()('mock:user1')).resolves.toEqual({ openid: 'mock_user1', unionid: null });
  });

  test('local 环境 + Mock 开启：允许；开关未明确开启：拒绝', () => {
    expect(svc.isWechatMockLoginAllowed({ NODE_ENV: 'local', WECHAT_MOCK_LOGIN_ENABLED: 'true' })).toBe(true);
    expect(svc.isWechatMockLoginAllowed({ NODE_ENV: 'test' })).toBe(false);
    expect(svc.isWechatMockLoginAllowed({ NODE_ENV: 'test', WECHAT_MOCK_LOGIN_ENABLED: '1' })).toBe(false);
  });

  test('preproduction 仅在明确隔离标识+独立测试配置+开关下允许', async () => {
    const base = { NODE_ENV: 'preproduction', WECHAT_MOCK_LOGIN_ENABLED: 'true' };
    expect(svc.isWechatMockLoginAllowed(base)).toBe(false);
    expect(svc.isWechatMockLoginAllowed({ ...base, HSE_ISOLATION_MARKER: svc.PREPRODUCTION_ISOLATION_MARKER })).toBe(false);
    expect(svc.isWechatMockLoginAllowed({ ...base, WECHAT_MOCK_LOGIN_CONFIG: svc.PREPRODUCTION_MOCK_CONFIG })).toBe(false);
    expect(svc.isWechatMockLoginAllowed({ ...base, HSE_ISOLATION_MARKER: svc.PREPRODUCTION_ISOLATION_MARKER, WECHAT_MOCK_LOGIN_CONFIG: svc.PREPRODUCTION_MOCK_CONFIG })).toBe(true);

    process.env.NODE_ENV = 'preproduction';
    process.env.WECHAT_MOCK_LOGIN_ENABLED = 'true';
    await expect(svc.createDefaultWxCode2Session()('mock:user1')).rejects.toThrow('微信小程序服务端密钥未配置');
    process.env.HSE_ISOLATION_MARKER = svc.PREPRODUCTION_ISOLATION_MARKER;
    process.env.WECHAT_MOCK_LOGIN_CONFIG = svc.PREPRODUCTION_MOCK_CONFIG;
    await expect(svc.createDefaultWxCode2Session()('mock:user1')).resolves.toEqual({ openid: 'mock_user1', unionid: null });
  });

  test('真实微信路径不受影响：非 mock code 仍要求真实服务端密钥', async () => {
    process.env.NODE_ENV = 'test';
    process.env.WECHAT_MOCK_LOGIN_ENABLED = 'true';
    await expect(svc.createDefaultWxCode2Session()('real-code')).rejects.toThrow('微信小程序服务端密钥未配置');
  });
});

