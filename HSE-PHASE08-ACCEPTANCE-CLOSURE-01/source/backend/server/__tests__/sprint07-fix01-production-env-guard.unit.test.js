'use strict';
/**
 * Sprint-07-FIX01 WP-C：生产强制密钥模板与启动校验测试
 * 不连接数据库/网络，不读取或写入真实 .env.production，仅使用合成测试字符串。
 */
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const { validateProductionSecrets, PLACEHOLDER_MARKER } = require('../utils/productionEnvGuard');
const { main: runWorkerMain } = require('../scripts/run-outbox-worker.cjs');

const SERVER_ROOT = path.resolve(__dirname, '..');
const REPO_ROOT = path.resolve(SERVER_ROOT, '..');

const VALID = Object.freeze({
  JWT_SECRET: 'a'.repeat(64),
  JWT_REFRESH_SECRET: 'b'.repeat(64),
  POSTGRES_PASSWORD: 'S7fix01-Strong-Db-Pass-9xQ!',
  DB_PASSWORD: 'S7fix01-Strong-Db-Pass-9xQ!',
});

function codesOf(result) {
  return result.errors.map((e) => `${e.key}:${e.code}`).sort();
}

describe('Sprint-07-FIX01 WP-C production secret validation', () => {
  test('合法强随机密钥配置通过校验', () => {
    const result = validateProductionSecrets({ ...VALID });
    expect(result.ok).toBe(true);
    expect(result.errors).toEqual([]);
  });

  test('环境变量未设置：拒绝（JWT/DB 密码均为 MISSING）', () => {
    const result = validateProductionSecrets({});
    expect(result.ok).toBe(false);
    expect(codesOf(result)).toEqual([
      'DB_PASSWORD:MISSING',
      'JWT_REFRESH_SECRET:MISSING',
      'JWT_SECRET:MISSING',
    ]);
  });

  test('环境变量为空字符串：拒绝（EMPTY）', () => {
    const result = validateProductionSecrets({
      JWT_SECRET: '',
      JWT_REFRESH_SECRET: '',
      DB_PASSWORD: '',
      POSTGRES_PASSWORD: '',
    });
    expect(result.ok).toBe(false);
    expect(codesOf(result)).toEqual([
      'DB_PASSWORD:EMPTY',
      'JWT_REFRESH_SECRET:EMPTY',
      'JWT_SECRET:EMPTY',
      'POSTGRES_PASSWORD:EMPTY',
    ]);
  });

  test('仍是示例占位符（包含 __REQUIRED_）：全部拒绝（PLACEHOLDER）', () => {
    const result = validateProductionSecrets({
      JWT_SECRET: `${PLACEHOLDER_MARKER}JWT_SECRET__`,
      JWT_REFRESH_SECRET: `${PLACEHOLDER_MARKER}JWT_REFRESH_SECRET__`,
      DB_PASSWORD: `${PLACEHOLDER_MARKER}STRONG_DB_PASSWORD__`,
      POSTGRES_PASSWORD: `${PLACEHOLDER_MARKER}STRONG_DB_PASSWORD__`,
    });
    expect(result.ok).toBe(false);
    expect(codesOf(result)).toEqual([
      'DB_PASSWORD:PLACEHOLDER',
      'JWT_REFRESH_SECRET:PLACEHOLDER',
      'JWT_SECRET:PLACEHOLDER',
      'POSTGRES_PASSWORD:PLACEHOLDER',
    ]);
  });

  test('示例值、默认弱口令、过短值：全部拒绝且错误信息脱敏', () => {
    const cases = [
      { env: { JWT_SECRET: 'CHANGE_ME', JWT_REFRESH_SECRET: 'example', DB_PASSWORD: 'postgres', POSTGRES_PASSWORD: 'postgres' }, expectCodes: ['DB_PASSWORD:WEAK_DEFAULT', 'JWT_REFRESH_SECRET:PLACEHOLDER', 'JWT_SECRET:PLACEHOLDER', 'POSTGRES_PASSWORD:WEAK_DEFAULT'] },
      { env: { JWT_SECRET: 'password', JWT_REFRESH_SECRET: '123456', DB_PASSWORD: 'short', POSTGRES_PASSWORD: 'short' }, expectCodes: ['DB_PASSWORD:TOO_SHORT', 'JWT_REFRESH_SECRET:WEAK_DEFAULT', 'JWT_SECRET:WEAK_DEFAULT', 'POSTGRES_PASSWORD:TOO_SHORT'] },
      { env: { JWT_SECRET: '<your-jwt-secret>', JWT_REFRESH_SECRET: 'a'.repeat(12), DB_PASSWORD: 'S7fix01-Valid-Pass!', POSTGRES_PASSWORD: 'S7fix01-Valid-Pass!' }, expectCodes: ['JWT_SECRET:PLACEHOLDER'] },
    ];
    for (const c of cases) {
      const result = validateProductionSecrets(c.env);
      expect(result.ok).toBe(false);
      expect(codesOf(result)).toEqual(c.expectCodes);
      const serialized = JSON.stringify(result);
      for (const value of Object.values(c.env)) {
        if (value !== 'S7fix01-Valid-Pass!' && value !== 'a'.repeat(12)) expect(serialized).not.toContain(value);
      }
    }
  });

  test('两个数据库密码不一致：拒绝（PASSWORD_MISMATCH）', () => {
    const result = validateProductionSecrets({
      ...VALID,
      POSTGRES_PASSWORD: 'S7fix01-Another-Strong-Db-Pass-7kZ!',
    });
    expect(result.ok).toBe(false);
    expect(codesOf(result)).toEqual(['POSTGRES_PASSWORD/DB_PASSWORD:PASSWORD_MISMATCH']);
  });

  test('校验错误信息/结果不包含真实密钥明文', () => {
    const secret = 'SuperSecretValue-ShouldNotLeak-123456';
    const result = validateProductionSecrets({
      JWT_SECRET: secret,
      JWT_REFRESH_SECRET: `${secret}-refresh`,
      POSTGRES_PASSWORD: `${secret}-pg`,
      DB_PASSWORD: `${secret}-db`,
    });
    expect(result.ok).toBe(false);
    const serialized = JSON.stringify(result);
    expect(serialized).not.toContain(secret);
  });

  test('validateEnv 启动校验：占位符/空值/未设置时进程 exit 1 且不打印密钥值', () => {
    const baseEnv = { ...process.env };
    for (const k of ['JWT_SECRET', 'JWT_REFRESH_SECRET', 'POSTGRES_PASSWORD', 'DB_PASSWORD']) delete baseEnv[k];
    const cases = [
      { name: 'unset', env: {}, expectCode: 'MISSING' },
      { name: 'empty', env: { JWT_SECRET: '', JWT_REFRESH_SECRET: '', DB_PASSWORD: '' }, expectCode: 'EMPTY' },
      { name: 'placeholder', env: { JWT_SECRET: '__REQUIRED_JWT__', JWT_REFRESH_SECRET: 'x'.repeat(48), DB_PASSWORD: 'S7fix01-Valid-Pass!' }, expectCode: 'PLACEHOLDER' },
    ];
    for (const c of cases) {
      const out = spawnSync(process.execPath, ['-e', "require('./utils/validateEnv').validateEnv()"], {
        cwd: SERVER_ROOT,
        env: { ...baseEnv, ...c.env },
        encoding: 'utf8',
        timeout: 8000,
      });
      expect(out.status).toBe(1);
      expect(`${out.stdout || ''}${out.stderr || ''}`).toContain(c.expectCode);
      if (c.name === 'placeholder') expect(`${out.stdout || ''}${out.stderr || ''}`).not.toContain('__REQUIRED_JWT__');
    }
  });

  test('Worker 生产启动：空/占位符/密码不一致在创建连接前即拒绝（exit 1），合法配置不在此处被拒绝', async () => {
    const rejectCases = [
      { JWT_SECRET: '', JWT_REFRESH_SECRET: '', DB_PASSWORD: '' },
      { JWT_SECRET: '__REQUIRED_JWT__', JWT_REFRESH_SECRET: 'y'.repeat(48), DB_PASSWORD: 'S7fix01-Valid-Pass!' },
      { JWT_SECRET: 'z'.repeat(48), JWT_REFRESH_SECRET: 'y'.repeat(48), POSTGRES_PASSWORD: 'Different-Pass-1', DB_PASSWORD: 'Different-Pass-2' },
    ];
    for (const partial of rejectCases) {
      let exitCode = null;
      const errLogs = [];
      const res = await runWorkerMain({
        env: { NODE_ENV: 'production', DB_HOST: '127.0.0.1', DB_PORT: '5432', DB_USER: 'u', DB_NAME: 'db', ...partial },
        argv: ['--once'],
        exitFn: (code) => { exitCode = code; },
        registerSignals: false,
        log: () => {},
        errorLog: (m) => errLogs.push(String(m)),
      });
      expect(exitCode).toBe(1);
      expect(res.exitCode).toBe(1);
      expect(errLogs.join('\n')).toContain('拒绝启动');
      expect(errLogs.join('\n')).not.toContain('__REQUIRED_JWT__');
    }
  });

  test('生产模板：强制密钥初始值留空、无 __REQUIRED_ 占位符、不单独定义 DB_PASSWORD', () => {
    const tpl = fs.readFileSync(path.join(REPO_ROOT, 'deploy', '.env.production.example'), 'utf8');
    expect(tpl).not.toContain('__REQUIRED_');
    for (const line of [
      'POSTGRES_PASSWORD=',
      'JWT_SECRET=',
      'JWT_REFRESH_SECRET=',
    ]) {
      expect(tpl.split(/\r?\n/).some((l) => l.trim() === line)).toBe(true);
    }
    const valueLines = tpl.split(/\r?\n/).filter((l) => /^[A-Z][A-Z0-9_]*=/.test(l.trim()));
    expect(valueLines.some((l) => l.startsWith('DB_PASSWORD='))).toBe(false);
    for (const l of valueLines) {
      if (/^(POSTGRES_PASSWORD|JWT_SECRET|JWT_REFRESH_SECRET)=/.test(l)) expect(l.trim()).toMatch(/=$/);
    }
  });

  test('生产 compose：API/Worker/备份/DB 的数据库密码统一取自 POSTGRES_PASSWORD，无独立 DB_PASSWORD 必填占位', () => {
    const compose = fs.readFileSync(path.join(REPO_ROOT, 'deploy', 'docker-compose.production.yml'), 'utf8');
    const active = compose.split(/\r?\n/).filter((l) => !/^\s*#/.test(l)).join('\n');
    expect(active).toMatch(/DB_PASSWORD:\s*\$\{POSTGRES_PASSWORD:\?/);
    expect(active).toMatch(/POSTGRES_PASSWORD=\$\{POSTGRES_PASSWORD:\?/);
    expect(active).toMatch(/PGPASSWORD=\$\{POSTGRES_PASSWORD:\?/);
    expect(active).not.toMatch(/\$\{DB_PASSWORD[:?]/);
  });

  test('生产 nginx 上游与 compose 服务名一致（hse-backend:3000）', () => {
    const compose = fs.readFileSync(path.join(REPO_ROOT, 'deploy', 'docker-compose.production.yml'), 'utf8');
    const nginx = fs.readFileSync(path.join(REPO_ROOT, 'deploy', 'nginx.conf'), 'utf8');
    expect(compose).toMatch(/^\s{2}hse-backend:\s*$/m);
    expect(nginx).toMatch(/upstream\s+backend\s*\{[^}]*server\s+hse-backend:3000;/s);
    expect(nginx).not.toMatch(/server\s+backend:3000;/);
  });

  test('真实 .env.production 不会被 Git 跟踪/匹配忽略规则；示例模板保持可跟踪', () => {
    const runGit = (args) => spawnSync('git', ['-C', REPO_ROOT, ...args], { encoding: 'utf8' });
    const ignored = runGit(['check-ignore', '-q', '.env.production']);
    expect(ignored.status).toBe(0);
    const tracked = runGit(['ls-files', '--error-unmatch', '.env.production']);
    expect(tracked.status).not.toBe(0);
    const exampleIgnored = runGit(['check-ignore', '-q', 'deploy/.env.production.example']);
    expect(exampleIgnored.status).toBe(1);
  });
});