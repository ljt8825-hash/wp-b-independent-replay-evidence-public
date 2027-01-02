'use strict';

const path = require('path');
const { resolveLogDir } = require('../utils/deployConfig');

describe('FIX06 deploy hardening helpers', () => {
  test('resolveLogDir: 未设置 LOG_DIR 保持历史 server/logs 回退目录', () => {
    const fallback = path.join('/app/server', 'logs');
    expect(resolveLogDir({}, fallback)).toBe(fallback);
    expect(resolveLogDir({ LOG_DIR: '' }, fallback)).toBe(fallback);
    expect(resolveLogDir({ LOG_DIR: '   ' }, fallback)).toBe(fallback);
  });

  test('resolveLogDir: 显式 LOG_DIR 指向独立可写数据目录（绝对路径/相对路径规范化）', () => {
    expect(resolveLogDir({ LOG_DIR: '/var/lib/hse-production/logs' }, '/fallback'))
      .toBe(path.resolve('/var/lib/hse-production/logs'));
    expect(resolveLogDir({ LOG_DIR: '  /var/lib/hse-production/logs  ' }, '/fallback'))
      .toBe(path.resolve('/var/lib/hse-production/logs'));
    expect(resolveLogDir({ LOG_DIR: 'runtime/logs' }, '/fallback'))
      .toBe(path.resolve('runtime/logs'));
  });
});
