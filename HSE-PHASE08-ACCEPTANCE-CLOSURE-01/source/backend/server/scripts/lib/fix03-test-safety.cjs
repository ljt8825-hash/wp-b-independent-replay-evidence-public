'use strict';

/**
 * FIX03-ACCEPTANCE-FIX01 WP-A: fail-closed test database identity guard and
 * run-scoped cleanup helpers. No production or unknown database may reach a
 * DELETE/INSERT/UPDATE through the isolated E2E harness.
 */

const ALLOWED_HOSTS = Object.freeze(['127.0.0.1', '::1']);
const ALLOWED_DB_PORTS = Object.freeze([55433]);
const ALLOWED_DB_USERS = Object.freeze(['postgres']);
const ALLOWED_DATABASES = Object.freeze([
  'test_hse_fix03_e2e',
  'test_hse_fix03_safety',
  'test_hse_fix03_fp',
]);

function deny(code, message) {
  const err = new Error(message);
  err.code = code;
  return err;
}

function validateTargetConfig(config) {
  const host = String((config && config.host) || '127.0.0.1').trim();
  const port = Number(config && config.port);
  const user = String((config && config.user) || 'postgres').trim();
  const database = String((config && config.database) || '').trim();
  if (!ALLOWED_HOSTS.includes(host)) throw deny('TEST_DB_HOST_REJECTED', `拒绝非回环数据库主机: ${host}`);
  if (!Number.isInteger(port) || !ALLOWED_DB_PORTS.includes(port)) throw deny('TEST_DB_PORT_REJECTED', `拒绝非白名单测试端口: ${config && config.port}`);
  if (!ALLOWED_DB_USERS.includes(user)) throw deny('TEST_DB_USER_REJECTED', `拒绝非白名单测试用户: ${user}`);
  if (!ALLOWED_DATABASES.includes(database)) throw deny('TEST_DB_NAME_REJECTED', `拒绝非白名单测试数据库: ${database}`);
  return { host, port, user, database };
}

function isLoopbackAddress(addr) {
  const v = String(addr || '').trim().replace(/\/(32|128)$/, '');
  return v === '127.0.0.1' || v === '::1' || v === '::ffff:127.0.0.1';
}

async function verifyDatabaseIdentity(client, config) {
  const expected = validateTargetConfig(config);
  // This query runs BEFORE any BEGIN/DELETE/INSERT/UPDATE. It proves the live
  // backend identity, not merely the client-supplied host or database name.
  const res = await client.query(
    `SELECT current_database() AS database,
            current_user AS username,
            inet_server_addr()::text AS server_addr,
            inet_server_port() AS server_port,
            current_setting('port') AS listening_port,
            version() AS version,
            pg_is_in_recovery() AS in_recovery`
  );
  const row = res && res.rows && res.rows[0];
  if (!row) throw deny('TEST_DB_IDENTITY_UNKNOWN', '无法读取数据库实例身份，拒绝继续');
  if (row.database !== expected.database) throw deny('TEST_DB_NAME_MISMATCH', `actual=${row.database} expected=${expected.database}`);
  if (!isLoopbackAddress(row.server_addr)) throw deny('TEST_DB_REMOTE_SERVER', `数据库服务端不是回环地址: ${row.server_addr}`);
  if (Number(row.server_port) !== expected.port || Number(row.listening_port) !== expected.port) {
    throw deny('TEST_DB_SERVER_PORT_MISMATCH', `server_port=${row.server_port} listening_port=${row.listening_port} expected=${expected.port}`);
  }
  if (row.username !== expected.user) throw deny('TEST_DB_USER_MISMATCH', `actual=${row.username} expected=${expected.user}`);
  if (!/^PostgreSQL 17\./.test(String(row.version || ''))) throw deny('TEST_DB_VERSION_UNSUPPORTED', `拒绝非 PostgreSQL 17 测试实例: ${row.version}`);
  if (row.in_recovery === true) throw deny('TEST_DB_STANDBY_REJECTED', '拒绝在恢复中/备库实例执行测试写入');
  return {
    database: row.database,
    username: row.username,
    serverAddr: row.server_addr,
    serverPort: Number(row.server_port),
    listeningPort: Number(row.listening_port),
    version: String(row.version).split(',')[0],
    inRecovery: Boolean(row.in_recovery),
    verifiedBeforeWrite: true,
  };
}

function makeRunTag(now = Date.now(), randomHex = require('crypto').randomBytes(4).toString('hex')) {
  return `FIX03-E2E-${now}-${randomHex}`;
}

function makeTestIdentities(runTag, now = Date.now()) {
  const suffix = String(now).slice(-6);
  const rand = require('crypto').randomBytes(2).readUInt16BE(0) % 90 + 10;
  const base = `${suffix}${rand}`.slice(-8).padStart(8, '0');
  const phones = Array.from({ length: 5 }, (_, i) => `139${String((Number(base) + i) % 100000000).padStart(8, '0')}`);
  const codes = ['new', 'admin', 'disabled', 'mismatch', 'unbound'].map((x) => `mock:${runTag.replace(/[^A-Za-z0-9_.-]/g, '_')}_${x}`);
  return {
    phones,
    employeeCodes: ['NEW', 'ADMIN', 'DISABLED', 'MISMATCH', 'UNBOUND'].map((x) => `E${suffix}${x}`),
    mockCodes: Object.fromEntries(codes.map((c) => [c.split('_').pop(), c])),
    openids: Object.fromEntries(codes.map((c) => [c.split('_').pop(), c.replace(/^mock:/, 'mock_')])),
    appid: `wx_local_fix03_${String(now).slice(-8)}`,
  };
}

async function assertNamespaceUnused(client, identity, namespace) {
  // Before the first write, refuse if any fixed/run identity already existed.
  const checks = [
    ['employee_phone', 'SELECT 1 FROM public.employee WHERE phone = ANY($1::text[]) OR employee_code = ANY($2::text[]) LIMIT 1', [identity.phones, identity.employeeCodes]],
    ['users_username', 'SELECT 1 FROM public.users WHERE username = ANY($1::text[]) OR phone = ANY($1::text[]) LIMIT 1', [identity.phones]],
    ['wechat_binding', 'SELECT 1 FROM public.wechat_user_bindings WHERE appid = $1 AND openid = ANY($2::text[]) LIMIT 1', [identity.appid, Object.values(identity.openids)]],
    ['hazard_run', 'SELECT 1 FROM public.hazards WHERE description LIKE $1 LIMIT 1', [`${namespace.runTag}%`]],
  ];
  for (const [name, sql, params] of checks) {
    const r = await client.query(sql, params);
    if (r.rows && r.rows.length > 0) throw deny('TEST_NAMESPACE_COLLISION', `测试命名空间身份已被占用: ${name}`);
  }
}

async function cleanupRun(client, manifest) {
  // FIX02 WP-B: cleanup is only allowed through the proof-based run manifest
  // implementation. Legacy ID-only manifests are rejected rather than
  // deleting rows whose ownership cannot be proven.
  if (!manifest || !manifest.records || !manifest.database) {
    throw deny('TEST_CLEANUP_MANIFEST_UNPROVEN', '拒绝执行无持久化数据清单与归属证明的清理');
  }
  const runManifest = require('./fix03-run-manifest.cjs');
  return runManifest.cleanupRunStrict(client, manifest);
}

module.exports = {
  ALLOWED_HOSTS,
  ALLOWED_DB_PORTS,
  ALLOWED_DB_USERS,
  ALLOWED_DATABASES,
  validateTargetConfig,
  verifyDatabaseIdentity,
  makeRunTag,
  makeTestIdentities,
  assertNamespaceUnused,
  cleanupRun,
};
