'use strict';

const { parseArgs, parseAllowedHosts, resolveTargetConfig, safeErrorMessage } = require('../scripts/void-activity.cjs');

const baseLocal = { baseRaw: 'http://127.0.0.1:3000', envRaw: 'local', confirmProduction: false };
const baseProd = {
  baseRaw: 'https://admin.example.com', envRaw: 'production',
  allowedHostsRaw: 'admin.example.com,backup.example.com', confirmProduction: true,
};

describe('FIXUP03 受控 CLI 目标地址安全限制', () => {
  test('local/test 允许 loopback 的 http/https（127.0.0.1、localhost、[::1]）', () => {
    for (const envRaw of ['local', 'test']) {
      for (const baseRaw of ['http://127.0.0.1:3000', 'http://localhost:3100/', 'https://[::1]:3443']) {
        const r = resolveTargetConfig({ baseRaw, envRaw, confirmProduction: false });
        expect(r.env).toBe(envRaw);
        expect(r.isLoopback).toBe(true);
        expect(r.origin).toBe(new URL(baseRaw).origin);
      }
    }
  });

  test('local/test 拒绝非 loopback、生产域名、带凭据/query/hash/非根路径', () => {
    const badBases = [
      'https://njbkxxhpt.cn', 'https://api.njbkxxhpt.cn', 'http://192.168.1.10:3000',
      'https://admin.example.com', 'http://127.0.0.1:3000/admin', 'http://127.0.0.1:3000/?x=1',
      'http://127.0.0.1:3000/#x', 'http://user:pass@127.0.0.1:3000', 'ftp://127.0.0.1:3000',
    ];
    for (const envRaw of ['local', 'test']) {
      for (const baseRaw of badBases) {
        expect(() => resolveTargetConfig({ baseRaw, envRaw, confirmProduction: true })).toThrow();
      }
    }
  });

  test('环境不明、缺失或未知时 fail-closed', () => {
    expect(() => resolveTargetConfig({ ...baseLocal, envRaw: '' })).toThrow(/HSE_ADMIN_ENV/);
    expect(() => resolveTargetConfig({ ...baseLocal, envRaw: 'staging' })).toThrow(/HSE_ADMIN_ENV/);
    expect(() => resolveTargetConfig({ ...baseLocal, baseRaw: '' })).toThrow(/HSE_ADMIN_API_BASE/);
  });

  test('production 必须同时满足 env=production、HTTPS、精确白名单、--confirm-production', () => {
    expect(resolveTargetConfig(baseProd)).toMatchObject({ env: 'production', hostname: 'admin.example.com', origin: 'https://admin.example.com' });
    expect(() => resolveTargetConfig({ ...baseProd, confirmProduction: false })).toThrow(/confirm-production/);
    expect(() => resolveTargetConfig({ ...baseProd, baseRaw: 'http://admin.example.com' })).toThrow(/HTTPS/);
    expect(() => resolveTargetConfig({ ...baseProd, allowedHostsRaw: '' })).toThrow(/HSE_ADMIN_API_ALLOWED_HOSTS/);
    expect(() => resolveTargetConfig({ ...baseProd, allowedHostsRaw: 'other.example.com' })).toThrow(/未登记/);
    expect(() => resolveTargetConfig({ ...baseProd, baseRaw: 'https://sub.admin.example.com' })).toThrow(/未登记/);
  });

  test('白名单禁止通配符、IP 段、IP 字面量、协议/端口/路径/空白', () => {
    for (const raw of ['*.example.com', 'admin.*.com', '10.0.0.0/8', '10.0.0.1', 'https://admin.example.com', 'admin.example.com:443', 'admin.example.com/path', ' admin.example.com , bad host ']) {
      expect(() => parseAllowedHosts(raw)).toThrow(/非法或不受支持/);
      expect(() => resolveTargetConfig({ ...baseProd, allowedHostsRaw: raw })).toThrow(/非法或不受支持/);
    }
  });

  test('白名单大小写/空白归一化与精确匹配', () => {
    expect([...parseAllowedHosts(' Admin.Example.COM , backup.example.com ')]).toEqual(['admin.example.com', 'backup.example.com']);
    expect(resolveTargetConfig({ ...baseProd, baseRaw: 'https://ADMIN.example.com', allowedHostsRaw: 'admin.example.com' }).hostname).toBe('admin.example.com');
  });

  test('parseArgs 仅识别显式 --confirm-production，参数缺失不产生误确认', () => {
    expect(parseArgs(['--id', '12', '--reason', '测试'])).toMatchObject({ id: '12', reason: '测试', confirmProduction: false });
    expect(parseArgs(['--id', '12', '--confirm-production']).confirmProduction).toBe(true);
  });

  test('错误输出脱敏，不回显凭据/令牌', () => {
    const redirectErr = safeErrorMessage(Object.assign(new Error('redirect'), {}));
    expect(redirectErr).toContain('重定向');
    const undiciRedirect = new TypeError('fetch failed');
    undiciRedirect.cause = new Error('unexpected redirect');
    expect(safeErrorMessage(undiciRedirect)).toContain('重定向');
    expect(safeErrorMessage(Object.assign(new Error('boom'), { name: 'TimeoutError' }))).toContain('超时');
    expect(safeErrorMessage(new Error('connect ECONNREFUSED http://user:secret@host'))).not.toContain('secret');
    expect(safeErrorMessage(new Error('connect ECONNREFUSED http://user:secret@host'))).toBe('网络请求失败或响应非法');
  });
});