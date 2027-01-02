'use strict';

/**
 * Sprint-09 工作线 A2：隔离测试数据库目标保护（端口必须显式且非默认 5432）。
 * 仅验证纯函数/连接前失败关闭，不建立任何真实数据库连接。
 */
const { spawnSync } = require('child_process');
const path = require('path');
const gate = require('../scripts/integration-gate');

const SERVER_DIR = path.join(__dirname, '..');
const RUN_MIGRATIONS = path.join(SERVER_DIR, 'db', 'migrations', 'run-migrations.cjs');

function cleanEnv(extra = {}) {
  return {
    PATH: process.env.PATH,
    NODE_ENV: 'test',
    ...extra,
  };
}

describe('Sprint-09 测试库端口目标保护（fail-closed）', () => {
  test('resolveTestPort 拒绝缺失端口，不回落到 5432', () => {
    expect(() => gate.resolveTestPort({})).toThrow(/未显式设置/);
  });

  test.each(['5432', '0', '80', '65536', 'abc', '', '   '])('resolveTestPort 拒绝非法/默认端口 %p', (port) => {
    expect(() => gate.resolveTestPort({ DB_PORT: port })).toThrow(/测试端口/);
  });

  test('resolveTestPort 拒绝 R03_TEST_PG_PORT 与 DB_PORT 不一致', () => {
    expect(() => gate.resolveTestPort({ R03_TEST_PG_PORT: '55432', DB_PORT: '55433' })).toThrow(/不一致/);
  });

  test('resolveTestPort 接受显式非 5432 端口并兼容二者一致', () => {
    expect(gate.resolveTestPort({ DB_PORT: '55432' })).toBe(55432);
    expect(gate.resolveTestPort({ R03_TEST_PG_PORT: '55432' })).toBe(55432);
    expect(gate.resolveTestPort({ R03_TEST_PG_PORT: '55432', DB_PORT: '55432' })).toBe(55432);
  });

  test('checkIntegrationGate 拒绝显式 5432 端口但保持缺省端口向后兼容', () => {
    const base = { ALLOW_INTEGRATION_TESTS: 'true', NODE_ENV: 'test', DB_NAME: 'test_hse_sprint09_unit' };
    expect(gate.checkIntegrationGate(base)).toEqual({ ok: true });
    expect(gate.checkIntegrationGate({ ...base, DB_PORT: '55432' })).toEqual({ ok: true });
    expect(gate.checkIntegrationGate({ ...base, DB_PORT: '5432' }).ok).toBe(false);
    expect(gate.checkIntegrationGate({ ...base, R03_TEST_PG_PORT: '55432', DB_PORT: '55433' }).ok).toBe(false);
  });

  test('迁移 CLI 在缺失端口或端口为 5432 时于建立连接前失败退出', () => {
    for (const extra of [{ DB_NAME: 'test_hse_sprint09_guard' }, { DB_NAME: 'test_hse_sprint09_guard', DB_PORT: '5432' }]) {
      const r = spawnSync(process.execPath, [RUN_MIGRATIONS, '--status'], {
        cwd: SERVER_DIR,
        env: cleanEnv(extra),
        encoding: 'utf8',
        timeout: 30000,
        windowsHide: true,
      });
      expect(r.status).not.toBe(0);
      expect(`${r.stdout}\n${r.stderr}`).toMatch(/测试端口|未显式设置/);
    }
  });
});