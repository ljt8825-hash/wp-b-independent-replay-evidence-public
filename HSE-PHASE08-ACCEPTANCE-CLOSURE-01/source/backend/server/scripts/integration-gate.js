/**
 * 集成测试安全门控 — 共享实现（CLI 前置校验与 Jest globalSetup 二次校验共用）
 *
 * fail-closed：任一条件不满足即拒绝，确保在建立任何数据库连接之前终止：
 *   1. ALLOW_INTEGRATION_TESTS === 'true'（显式授权）
 *   2. NODE_ENV === 'test'
 *   3. DB_NAME / DB_DATABASE / R03_TEST_PG_DBNAME 存在且互相一致，匹配 ^test_[a-zA-Z0-9_]+$
 *   4. 数据库名不得包含 safety_dashboard（大小写不敏感，拒绝生产/开发库）
 *   5. 若显式提供 DB_HOST / R03_TEST_PG_HOST / PGHOST，必须为回环地址（127.0.0.1 / localhost）
 *
 * 使用方：
 *   - CLI:  node scripts/check-integration-gate.cjs（npm run test:integration 前置）
 *   - Jest: scripts/jest-integration-gate-setup.cjs（jest.integration.config.js / jest.r03-pg.config.js globalSetup）
 */
'use strict';

const TEST_DB_NAME_RE = /^test_[a-zA-Z0-9_]+$/;
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost']);
const DEFAULT_PG_PORT = 5432;
const hasOwn = (obj, key) => Object.prototype.hasOwnProperty.call(obj, key);

function isValidTestPort(port) {
  const text = typeof port === 'number' ? String(port) : port;
  if (typeof text !== 'string' || !/^\d{1,5}$/.test(text.trim())) return false;
  const n = Number(text.trim());
  return Number.isInteger(n) && n >= 1024 && n <= 65535 && n !== DEFAULT_PG_PORT;
}

function assertTestPort(port, label = '数据库端口') {
  if (!isValidTestPort(port)) {
    throw new Error(
      `${label}必须显式指定且为 1024-65535 的非默认测试端口（禁止回落 5432），当前: ${JSON.stringify(port)}`
    );
  }
  return Number(port);
}

/**
 * 解析隔离测试端口：必须显式提供 R03_TEST_PG_PORT 或 DB_PORT，二者同时存在时必须一致。
 * 缺失、非数字、越界或为 5432 一律抛错，绝不静默回落默认端口。
 */
function resolveTestPort(env = process.env) {
  const hasR03 = isProvided(env, 'R03_TEST_PG_PORT');
  const hasDb = isProvided(env, 'DB_PORT');
  const r03Val = hasR03 ? String(env.R03_TEST_PG_PORT).trim() : undefined;
  const dbVal = hasDb ? String(env.DB_PORT).trim() : undefined;
  if (!hasR03 && !hasDb) {
    throw new Error('未显式设置 R03_TEST_PG_PORT 或 DB_PORT，拒绝默认连接 5432 或未知目标');
  }
  if (hasR03 && hasDb && r03Val !== dbVal) {
    throw new Error(
      `测试端口环境变量不一致：R03_TEST_PG_PORT(${JSON.stringify(r03Val)}) 与 DB_PORT(${JSON.stringify(dbVal)}) 不一致，拒绝运行`
    );
  }
  return assertTestPort(hasR03 ? r03Val : dbVal, '测试端口');
}

function isProvided(env, key) {
  return Boolean(env) && hasOwn(env, key) && env[key] !== undefined && env[key] !== null;
}

function isValidTestDbName(name) {
  return (
    typeof name === 'string' &&
    name.length > 0 &&
    TEST_DB_NAME_RE.test(name) &&
    !name.toLowerCase().includes('safety_dashboard')
  );
}

function assertValidTestDbName(name, label = '数据库名') {
  if (!isValidTestDbName(name)) {
    throw new Error(
      `${label}不合法（仅允许 ^test_[a-zA-Z0-9_]+$ 且不得包含 safety_dashboard，当前: ${JSON.stringify(name)}）`
    );
  }
  return name;
}

function isLoopbackHost(host) {
  return typeof host === 'string' && LOOPBACK_HOSTS.has(host.trim().toLowerCase());
}

function assertLoopbackHost(host, label = '数据库主机') {
  if (!isLoopbackHost(host)) {
    throw new Error(`${label}必须为本地回环地址（127.0.0.1 或 localhost），当前: ${JSON.stringify(host)}`);
  }
  return host;
}

/**
 * 解析测试库名：R03_TEST_PG_DBNAME 优先，其次 DB_NAME，最后原默认常量。
 * 若显式传入的 R03_TEST_PG_DBNAME 与 DB_NAME 同时存在且不一致（含显式空串），立即抛错，绝不静默回退。
 * 必须在 require('config/db') 或创建任何 Pool/Client 之前调用。
 */
function resolveTestDatabaseName(env = process.env, defaultDb) {
  const hasR03 = isProvided(env, 'R03_TEST_PG_DBNAME');
  const hasDbName = isProvided(env, 'DB_NAME');
  const r03Val = hasR03 ? String(env.R03_TEST_PG_DBNAME) : undefined;
  const dbVal = hasDbName ? String(env.DB_NAME) : undefined;
  if (hasR03 && hasDbName && r03Val !== dbVal) {
    throw new Error(
      `测试库环境变量不一致：R03_TEST_PG_DBNAME(${JSON.stringify(r03Val)}) 与 DB_NAME(${JSON.stringify(dbVal)}) 不一致，拒绝运行`
    );
  }
  const candidate = hasR03 ? r03Val : hasDbName ? dbVal : defaultDb;
  return assertValidTestDbName(candidate, '测试库名');
}

/**
 * 校验集成测试环境（不退出进程，供 CLI/测试复用）
 * @param {NodeJS.ProcessEnv} env 环境变量（默认 process.env）
 * @returns {{ ok: boolean; reason?: string }}
 */
function checkIntegrationGate(env = process.env) {
  if (env.ALLOW_INTEGRATION_TESTS !== 'true') {
    return { ok: false, reason: 'ALLOW_INTEGRATION_TESTS 未设置为 "true"（需要显式授权）' };
  }
  if (env.NODE_ENV !== 'test') {
    return { ok: false, reason: `NODE_ENV 必须为 "test"（当前: ${env.NODE_ENV}）` };
  }

  const keys = ['R03_TEST_PG_DBNAME', 'DB_NAME', 'DB_DATABASE'];
  const values = keys
    .filter((k) => isProvided(env, k) && String(env[k]).length > 0)
    .map((k) => ({ key: k, value: String(env[k]) }));
  if (values.length === 0) {
    return { ok: false, reason: '未设置 DB_NAME / DB_DATABASE / R03_TEST_PG_DBNAME，无法确认目标数据库' };
  }
  const distinct = [...new Set(values.map((v) => v.value))];
  if (distinct.length > 1) {
    return {
      ok: false,
      reason: `数据库环境变量不一致（${values.map((v) => `${v.key}=${v.value}`).join(', ')}），拒绝运行`,
    };
  }

  const dbName = values[0].value;
  if (!isValidTestDbName(dbName)) {
    if (dbName.toLowerCase().includes('safety_dashboard')) {
      return { ok: false, reason: `数据库名不得包含 safety_dashboard（开发/生产库），当前: ${dbName}` };
    }
    return {
      ok: false,
      reason: `数据库名不符合专用测试库命名规则（必须匹配 ^test_[a-zA-Z0-9_]+$），当前: ${dbName}`,
    };
  }

  for (const key of ['DB_HOST', 'R03_TEST_PG_HOST', 'PGHOST']) {
    if (isProvided(env, key) && String(env[key]).length > 0 && !isLoopbackHost(String(env[key]))) {
      return { ok: false, reason: `${key} 必须为本地回环地址（127.0.0.1 或 localhost），当前: ${env[key]}` };
    }
  }

  const portEntries = ['R03_TEST_PG_PORT', 'DB_PORT']
    .filter((key) => isProvided(env, key) && String(env[key]).trim().length > 0)
    .map((key) => ({ key, value: String(env[key]).trim() }));
  const distinctPorts = [...new Set(portEntries.map((p) => p.value))];
  if (distinctPorts.length > 1) {
    return { ok: false, reason: `测试端口环境变量不一致（${portEntries.map((p) => `${p.key}=${p.value}`).join(', ')}），拒绝运行` };
  }
  for (const p of portEntries) {
    if (!isValidTestPort(p.value)) {
      return { ok: false, reason: `${p.key} 必须为 1024-65535 的非默认测试端口（禁止 5432），当前: ${p.value}` };
    }
  }

  return { ok: true };
}

/**
 * 断言门控通过；不通过时输出并 process.exit(1)
 * @param {NodeJS.ProcessEnv} env
 */
function assertIntegrationGate(env = process.env) {
  const result = checkIntegrationGate(env);
  if (!result.ok) {
    console.error('[integration-gate] REJECTED: ' + result.reason);
    console.error('[integration-gate] 集成测试已阻止，未建立任何数据库连接。');
    process.exit(1);
  }
  console.log('[integration-gate] OK: 数据库门控通过');
  return result;
}

module.exports = {
  checkIntegrationGate,
  assertIntegrationGate,
  isValidTestDbName,
  assertValidTestDbName,
  isLoopbackHost,
  assertLoopbackHost,
  resolveTestDatabaseName,
  isValidTestPort,
  assertTestPort,
  resolveTestPort,
  TEST_DB_NAME_RE,
};

if (require.main === module) {
  assertIntegrationGate(process.env);
}
