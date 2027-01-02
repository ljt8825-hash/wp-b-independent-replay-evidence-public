#!/usr/bin/env node
/**
 * FIX02 WP-A: one-time administrator bootstrap for an isolated HSE database.
 *
 * Security properties (fail-closed):
 *   - never stores or prints a password, hash, token or JWT;
 *   - target database name must be explicitly supplied AND confirmed on CLI;
 *   - same naming / loopback / non-5432 restrictions as run-migrations.cjs;
 *   - refuses when the schema is not initialized, when any administrator already
 *     exists, or when the requested username already exists;
 *   - password is read from a hidden TTY prompt or a process-only environment
 *     variable (HSE_BOOTSTRAP_ADMIN_PASSWORD) and is never persisted in plaintext;
 *   - created administrator has must_change_password=true, so the bootstrap
 *     credential is usable only for the first login and must be rotated immediately;
 *   - the bootstrap credential is process-ephemeral: the environment variable is
 *     deleted before any database I/O and a second execution is refused.
 *
 * Usage (isolated test database only):
 *   DB_HOST=127.0.0.1 DB_PORT=55432 DB_USER=postgres MIGRATION_DB_NAME=test_hse_x \
 *     HSE_BOOTSTRAP_ADMIN_PASSWORD='<entered out-of-band>' \
 *     node server/db/bootstrap-admin.cjs --confirm-db test_hse_x
 */
'use strict';

const { assertSafeTestDatabaseName, assertConnectedDatabase } = require('./migrations/run-migrations.cjs');

const MIN_PASSWORD_LENGTH = 12;
const MAX_PASSWORD_LENGTH = 128;

function validatePassword(password) {
  if (typeof password !== 'string') throw new Error('[bootstrap] 未提供管理员初始密码（请通过隐藏交互输入或进程环境注入）');
  if (password.length < MIN_PASSWORD_LENGTH || password.length > MAX_PASSWORD_LENGTH) {
    throw new Error(`[bootstrap] 初始密码长度必须为 ${MIN_PASSWORD_LENGTH}-${MAX_PASSWORD_LENGTH} 位`);
  }
  const classes = [/[a-z]/, /[A-Z]/, /[0-9]/, /[^A-Za-z0-9]/].filter((re) => re.test(password)).length;
  if (classes < 3) throw new Error('[bootstrap] 初始密码必须至少包含大写字母、小写字母、数字、符号中的三类');
  if (/^(.)\1+$/.test(password) || /admin123|password123/i.test(password)) {
    throw new Error('[bootstrap] 初始密码过于简单或属于常见弱口令');
  }
  return password;
}

function readHiddenPassword(promptText) {
  return new Promise((resolve, reject) => {
    if (!process.stdin.isTTY) return reject(new Error('[bootstrap] 非交互环境请通过 HSE_BOOTSTRAP_ADMIN_PASSWORD 安全注入'));
    const readline = require('readline');
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: true });
    const origWrite = rl._writeToOutput;
    process.stdout.write(promptText);
    rl._writeToOutput = function maskedWrite(str) {
      if (str.includes('\n') || str.includes('\r')) process.stdout.write('\n');
    };
    rl.question('', (answer) => {
      rl._writeToOutput = origWrite;
      rl.close();
      resolve(answer);
    });
    rl.on('error', reject);
  });
}

async function obtainPassword() {
  const injected = process.env.HSE_BOOTSTRAP_ADMIN_PASSWORD;
  if (typeof injected === 'string') {
    // Credential is consumed once and removed from this process environment.
    delete process.env.HSE_BOOTSTRAP_ADMIN_PASSWORD;
    return injected;
  }
  const first = await readHiddenPassword('请输入一次性管理员初始密码（隐藏输入）: ');
  const second = await readHiddenPassword('请再次输入以确认（隐藏输入）: ');
  if (first !== second) throw new Error('[bootstrap] 两次输入不一致');
  return first;
}

async function bootstrapAdmin(pool, options) {
  const {
    expectedDbName,
    password,
    username = 'admin',
    realName = '系统管理员',
    department = '安全管理部门',
  } = options || {};
  assertSafeTestDatabaseName(expectedDbName);
  validatePassword(password);
  if (!/^[A-Za-z][A-Za-z0-9_.-]{2,49}$/.test(username)) throw new Error('[bootstrap] 管理员用户名不合法');

  const bcrypt = require('bcryptjs');
  const client = await pool.connect();
  try {
    await assertConnectedDatabase(client, expectedDbName);
    const schema = await client.query(
      `SELECT to_regclass('public.schema_migrations')::text AS ledger,
              to_regclass('public.users')::text AS users,
              to_regclass('public.employee')::text AS employee`
    );
    const row = schema.rows[0] || {};
    if (!row.ledger || !row.users || !row.employee) {
      throw new Error('[bootstrap] 目标库尚未完成基础迁移初始化，拒绝创建管理员');
    }
    const ledger = await client.query("SELECT 1 FROM public.schema_migrations WHERE version = '000'");
    if (ledger.rowCount !== 1) throw new Error('[bootstrap] 目标库缺少 000 基线账本记录，拒绝创建管理员');

    const passwordHash = await bcrypt.hash(password, 12);
    await client.query('BEGIN');
    try {
      await client.query('SELECT pg_advisory_xact_lock(781003001)');
      const existingAdmin = await client.query(
        `SELECT count(*)::int AS n FROM public.users
          WHERE lower(role) IN ('admin', 'super_admin', 'system_admin')
             OR lower(username) IN ('admin', 'super_admin', 'system_admin')`
      );
      if (existingAdmin.rows[0].n > 0) {
        throw new Error('[bootstrap] 目标库已存在管理员账号；一次性引导已失效，拒绝创建或重置管理员');
      }
      const sameName = await client.query('SELECT 1 FROM public.users WHERE username = $1', [username]);
      if (sameName.rowCount > 0) {
        throw new Error('[bootstrap] 目标用户名已存在且无权提升为管理员，拒绝覆盖');
      }
      const inserted = await client.query(
        `INSERT INTO public.users (username, password_hash, real_name, role, department, is_active, must_change_password)
         VALUES ($1, $2, $3, 'admin', $4, TRUE, TRUE)
         RETURNING id, username, role, must_change_password`,
        [username, passwordHash, realName, department]
      );
      await client.query('COMMIT');
      const created = inserted.rows[0];
      return {
        status: 'ADMIN_BOOTSTRAPPED',
        database: expectedDbName,
        user: {
          id: created.id,
          username: created.username,
          role: created.role,
          mustChangePassword: created.must_change_password,
        },
        oneTimeBootstrapConsumed: true,
        credentialPrinted: false,
        credentialStoredInPlaintext: false,
      };
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    }
  } finally {
    client.release();
  }
}

async function main() {
  const args = process.argv.slice(2);
  const expectedDbName = process.env.MIGRATION_DB_NAME || process.env.DB_NAME;
  assertSafeTestDatabaseName(expectedDbName);
  const confirmIdx = args.indexOf('--confirm-db');
  const confirmed = confirmIdx >= 0 ? args[confirmIdx + 1] : undefined;
  if (!confirmed || confirmed !== expectedDbName) {
    throw new Error('[bootstrap] 必须通过 --confirm-db <数据库名> 明确确认目标测试库，且与环境变量完全一致');
  }
  const { Pool } = require('pg');
  const { resolveTestPort } = require('../scripts/integration-gate');
  const testPort = resolveTestPort(process.env);
  const password = await obtainPassword();
  const pool = new Pool({
    host: process.env.DB_HOST || '127.0.0.1',
    port: testPort,
    user: process.env.DB_USER || 'postgres',
    database: expectedDbName,
    max: 1,
    connectionTimeoutMillis: 5000,
  });
  if (process.env.DB_PASSWORD) pool.options.password = process.env.DB_PASSWORD;
  try {
    const result = await bootstrapAdmin(pool, {
      expectedDbName,
      password,
      username: process.env.HSE_BOOTSTRAP_ADMIN_USERNAME || 'admin',
      realName: process.env.HSE_BOOTSTRAP_ADMIN_REAL_NAME || '系统管理员',
    });
    console.log(JSON.stringify(result, null, 2));
  } finally {
    await pool.end();
  }
}

if (require.main === module) {
  main().catch((err) => {
    console.error(err.message || err);
    process.exit(1);
  });
}

module.exports = { bootstrapAdmin, validatePassword };

