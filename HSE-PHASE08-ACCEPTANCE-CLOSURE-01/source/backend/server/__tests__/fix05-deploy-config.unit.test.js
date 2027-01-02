'use strict';

/**
 * FIX05 WP-B 部署配置纯函数单元测试。
 * 覆盖：HOST 解析、DB 连接池参数、DB_SSL/CA、健康巡检调度开关的默认与显式覆盖。
 */
const {
  resolveListenHost,
  readPositiveInt,
  buildPoolConfig,
  buildSslConfig,
  isHealthCheckSchedulerEnabled,
} = require('../utils/deployConfig');

describe('FIX05 deployConfig', () => {
  test('resolveListenHost: 未设置 HOST 保持历史 0.0.0.0，显式 HOST 生效并去空白', () => {
    expect(resolveListenHost({})).toBe('0.0.0.0');
    expect(resolveListenHost({ HOST: '   ' })).toBe('0.0.0.0');
    expect(resolveListenHost({ HOST: ' 127.0.0.1 ' })).toBe('127.0.0.1');
    expect(resolveListenHost({ HOST: '::1' })).toBe('::1');
  });

  test('readPositiveInt/buildPoolConfig: 默认 30/30000/5000，非法值回退，合法值生效', () => {
    expect(readPositiveInt(undefined, 30)).toBe(30);
    expect(readPositiveInt('0', 30)).toBe(30);
    expect(readPositiveInt('-5', 30)).toBe(30);
    expect(readPositiveInt('abc', 30)).toBe(30);
    expect(readPositiveInt('64', 30)).toBe(64);
    expect(buildPoolConfig({})).toEqual({ max: 30, idleTimeoutMillis: 30000, connectionTimeoutMillis: 5000 });
    expect(buildPoolConfig({ DB_POOL_MAX: '50', DB_POOL_IDLE_TIMEOUT_MS: '60000', DB_POOL_CONNECTION_TIMEOUT_MS: '8000' }))
      .toEqual({ max: 50, idleTimeoutMillis: 60000, connectionTimeoutMillis: 8000 });
  });

  test('buildSslConfig: 未启用时不返回 ssl；启用时默认校验证书；CA 路径读取内容；可显式关闭校验', () => {
    expect(buildSslConfig({})).toBeUndefined();
    expect(buildSslConfig({ DB_SSL: 'false' })).toBeUndefined();
    expect(buildSslConfig({ DB_SSL: 'true' })).toEqual({ rejectUnauthorized: true });
    expect(buildSslConfig({ DB_SSL: 'require', DB_SSL_REJECT_UNAUTHORIZED: 'false' })).toEqual({ rejectUnauthorized: false });
    const readFile = (p, enc) => {
      expect(p).toBe('/etc/ssl/tencent-ca.pem');
      expect(enc).toBe('utf8');
      return 'CA-CONTENT';
    };
    expect(buildSslConfig({ DB_SSL: 'true', DB_SSL_CA_PATH: ' /etc/ssl/tencent-ca.pem ' }, readFile))
      .toEqual({ rejectUnauthorized: true, ca: 'CA-CONTENT' });
  });

  test('isHealthCheckSchedulerEnabled: 默认启用，仅显式 false 关闭', () => {
    expect(isHealthCheckSchedulerEnabled({})).toBe(true);
    expect(isHealthCheckSchedulerEnabled({ HEALTH_CHECK_ENABLED: 'true' })).toBe(true);
    expect(isHealthCheckSchedulerEnabled({ HEALTH_CHECK_ENABLED: 'false' })).toBe(false);
  });
});
