#!/usr/bin/env node
'use strict';

/**
 * 只读 PG 结构盘点器（预生产/隔离库专用）。
 * 安全边界：只接受 test_* 或 *_test 库名，拒绝 safety_dashboard / 生产库；
 * 连接后再次校验 current_database()，输出表、列、索引、约束、外键与结构指纹。
 *
 * 用法：
 *   DB_HOST=127.0.0.1 DB_PORT=5432 DB_USER=postgres DB_NAME=test_xxx \
 *     node server/scripts/pg-schema-inventory.cjs --out schema-inventory.json
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

function assertSafeDb(name) {
  if (!name || !/^(test_[A-Za-z0-9_]+|[A-Za-z0-9_]+_test)$/.test(name) || name.toLowerCase() === 'safety_dashboard') {
    throw new Error(`[schema-inventory] 拒绝在非隔离测试库执行盘点: ${name || '(empty)'}`);
  }
}

async function collectInventory(client, expectedDb) {
  const dbRes = await client.query('SELECT current_database() AS db, current_user AS usr, version() AS server_version');
  if (dbRes.rows[0].db !== expectedDb) {
    throw new Error(`[schema-inventory] 连接库 ${dbRes.rows[0].db} 与期望 ${expectedDb} 不一致`);
  }
  const tables = (await client.query(`
    SELECT c.relname AS table_name, c.relrowsecurity AS rls_enabled
    FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public' AND c.relkind = 'r'
    ORDER BY c.relname
  `)).rows;

  const columns = (await client.query(`
    SELECT table_name, column_name, data_type, udt_name, is_nullable, column_default,
           character_maximum_length, numeric_precision, numeric_scale
    FROM information_schema.columns
    WHERE table_schema = 'public'
    ORDER BY table_name, ordinal_position
  `)).rows;

  const constraints = (await client.query(`
    SELECT con.conname AS constraint_name, rel.relname AS table_name, con.contype AS constraint_type,
           pg_get_constraintdef(con.oid) AS definition
    FROM pg_constraint con
    JOIN pg_class rel ON rel.oid = con.conrelid
    JOIN pg_namespace n ON n.oid = rel.relnamespace
    WHERE n.nspname = 'public'
    ORDER BY rel.relname, con.conname
  `)).rows;

  const indexes = (await client.query(`
    SELECT tablename AS table_name, indexname AS index_name, indexdef AS definition
    FROM pg_indexes WHERE schemaname = 'public'
    ORDER BY tablename, indexname
  `)).rows;

  const foreignKeys = (await client.query(`
    SELECT con.conname AS constraint_name, rel.relname AS table_name,
           (SELECT array_agg(att.attname ORDER BY att.attnum)
              FROM unnest(con.conkey) k JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = k) AS columns,
           ref.relname AS referenced_table,
           (SELECT array_agg(att.attname ORDER BY att.attnum)
              FROM unnest(con.confkey) k JOIN pg_attribute att ON att.attrelid = con.confrelid AND att.attnum = k) AS referenced_columns,
           pg_get_constraintdef(con.oid) AS definition
    FROM pg_constraint con
    JOIN pg_class rel ON rel.oid = con.conrelid
    JOIN pg_class ref ON ref.oid = con.confrelid
    JOIN pg_namespace n ON n.oid = rel.relnamespace
    WHERE n.nspname = 'public' AND con.contype = 'f'
    ORDER BY rel.relname, con.conname
  `)).rows;

  const byTable = (rows) => rows.reduce((acc, row) => {
    (acc[row.table_name] = acc[row.table_name] || []).push(row);
    return acc;
  }, {});

  const core = {
    database: dbRes.rows[0].db,
    current_user: dbRes.rows[0].usr,
    server_version: dbRes.rows[0].server_version,
    tables: tables.map((t) => ({
      ...t,
      columns: columns.filter((c) => c.table_name === t.table_name),
      indexes: indexes.filter((i) => i.table_name === t.table_name),
      constraints: constraints.filter((c) => c.table_name === t.table_name),
      foreign_keys: foreignKeys.filter((f) => f.table_name === t.table_name),
    })),
  };
  const fingerprint = crypto.createHash('sha256').update(JSON.stringify(core)).digest('hex');
  return { ...core, fingerprint_sha256: fingerprint, counts: { tables: tables.length, columns: columns.length, indexes: indexes.length, constraints: constraints.length, foreign_keys: foreignKeys.length } };
}

async function main() {
  const args = process.argv.slice(2);
  const dbName = process.env.DB_NAME;
  assertSafeDb(dbName);
  const { Client } = require('pg');
  const client = new Client({
    host: process.env.DB_HOST || '127.0.0.1',
    port: require('./integration-gate').assertTestPort(process.env.DB_PORT, 'DB_PORT（schema 盘点仅允许显式隔离端口）'),
    user: process.env.DB_USER || 'postgres',
    database: dbName,
    connectionTimeoutMillis: 5000,
    ...(process.env.DB_PASSWORD ? { password: process.env.DB_PASSWORD } : {}),
  });
  await client.connect();
  try {
    const inventory = await collectInventory(client, dbName);
    const outIdx = args.indexOf('--out');
    const outPath = outIdx >= 0 ? args[outIdx + 1] : null;
    if (outPath) {
      fs.mkdirSync(path.dirname(path.resolve(outPath)), { recursive: true });
      fs.writeFileSync(path.resolve(outPath), JSON.stringify(inventory, null, 2) + '\n', 'utf8');
    } else {
      process.stdout.write(JSON.stringify(inventory, null, 2) + '\n');
    }
  } finally {
    await client.end();
  }
}

if (require.main === module) {
  main().catch((err) => { console.error(err.message || err); process.exit(1); });
}
module.exports = { assertSafeDb, collectInventory };