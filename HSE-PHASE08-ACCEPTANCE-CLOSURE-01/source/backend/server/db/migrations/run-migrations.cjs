#!/usr/bin/env node
/**
 * R03 WP1 测试环境迁移账本执行器（可审查、可回滚、带 SHA256 校验）。
 *
 * 安全红线（fail-closed）：
 *   - 绝不读取 server/.env 默认生产库；
 *   - 必须显式提供目标库名 MIGRATION_DB_NAME（或参数 expectedDbName）；
 *   - 库名必须匹配 ^test_.* 或 .*_test$ 且不等于 safety_dashboard；
 *   - 连接后先 SELECT current_database() 二次核对与期望库名完全一致，不一致立即中止（未执行任何业务 SQL）。
 *
 * CLI（测试环境）：
 *   DB_HOST=127.0.0.1 DB_PORT=55432 DB_USER=postgres DB_NAME=test_hse_r03_impl_01 \
 *     node server/db/migrations/run-migrations.cjs --up
 *   端口必须显式指定且不得为默认 5432（缺失即失败关闭，不回落默认端口）
 *   可选：--dry-run（事务内执行后回滚验证） / --down 001（回滚指定版本） / --status
 */
'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const MIGRATION_DIR = __dirname;
const LEDGER_DDL = `
CREATE TABLE IF NOT EXISTS public.schema_migrations (
  version      varchar(64) PRIMARY KEY,
  name         varchar(255) NOT NULL,
  sha256       char(64) NOT NULL,
  execution_ms integer NOT NULL DEFAULT 0,
  applied_at   timestamptz NOT NULL DEFAULT now()
)`;
const MIGRATION_LOCK_KEY = 781003001;
const BASELINE_VERSION = '000';
const FINGERPRINT_PATH = path.join(MIGRATION_DIR, 'schema-fingerprint.json');
// FIX02 WP-B: legacy adoption is gated by the full schema fingerprint, not by a
// five-table name check. Missing tables / columns / keys / FKs / uniques / indexes
// fail closed before any DDL or DML is issued.
const LEGACY_BASELINE_TABLES = Object.freeze(['public.users', 'public.employee', 'public.hazards', 'public.hse_org_unit', 'public.employee_assignment']);

function loadSchemaFingerprint() {
  if (!fs.existsSync(FINGERPRINT_PATH)) throw new Error('[migration] 缺少 schema-fingerprint.json，拒绝历史库自动采纳');
  return JSON.parse(fs.readFileSync(FINGERPRINT_PATH, 'utf8'));
}

function normalizeSchemaType(dataType) {
  const t = String(dataType || '').toLowerCase();
  if (['smallint', 'integer', 'bigint'].includes(t)) return 'integer';
  if (['character varying', 'character', 'text', 'varchar'].includes(t)) return 'string';
  if (['timestamp without time zone', 'timestamp with time zone'].includes(t)) return 'timestamp';
  if (['numeric', 'decimal', 'real', 'double precision'].includes(t)) return 'numeric';
  if (['json', 'jsonb'].includes(t)) return 'json';
  if (t === 'date') return 'date';
  if (t === 'boolean') return 'boolean';
  return t;
}

function normalizeIndexDefinition(def) {
  return String(def)
    .replace(/"/g, '')
    .replace(/public\./g, '')
    .replace(/::character varying/g, '')
    .replace(/::text/g, '')
    .replace(/::timestamp without time zone/g, '')
    .replace(/::timestamp with time zone/g, '')
    .replace(/\s+/g, ' ')
    .replace(/\(\s+/g, '(').replace(/\s+\)/g, ')')
    .replace(/\s+,/g, ',')
    .toLowerCase().trim();
}

function normalizeIndexForFingerprint(def) {
  return normalizeIndexDefinition(String(def).replace(/^CREATE (UNIQUE )?INDEX \S+ ON /i, 'ON '));
}

async function inspectLegacySchema(client) {
  const engine = require('./schema-fingerprint-engine.cjs');
  const fp = loadSchemaFingerprint();
  const actual = await engine.snapshotComplete(client);
  const compatMap = engine.loadCompatMap();
  const comp = engine.compareComplete(fp, actual, compatMap);
  const issues = {
    total: comp.totalIssues,
    ...comp.issues,
  };
  return {
    ok: comp.ok,
    fingerprintVersion: fp.version,
    counts: {
      tablesActual: actual.counts.tables,
      tablesRequired: (fp.tables || []).length,
      columnsActual: actual.counts.columns,
      columnsRequired: Object.values(fp.columns || {}).reduce((n, t) => n + Object.keys(t).length, 0),
      ...comp.counts,
    },
    fingerprintBaseline: comp.fingerprintBaseline,
    fingerprintActual: comp.fingerprintActual,
    compatibilityMapVersion: comp.compatMapVersion,
    excludedObjects: comp.excludedObjects,
    issues,
    suggestions: comp.ok ? [] : [
      '完整结构指纹不一致或存在未知额外结构：请按 issues 逐项映射到迁移、兼容规则或人工阻断。',
      '禁止为通过而放宽指纹标准；缺失表/列/约束/索引须由独立审批的升级脚本处理，未知额外结构默认 fail-closed。',
    ],
  };
}
async function inspectDatabaseState(client) {
  const reg = await client.query("SELECT to_regclass('public.schema_migrations')::text AS ledger");
  const ledgerExists = Boolean(reg.rows[0] && reg.rows[0].ledger);
  const tableRows = (await client.query("SELECT tablename FROM pg_tables WHERE schemaname = 'public' AND tablename <> 'schema_migrations'")).rows;
  const businessTableCount = tableRows.length;
  let ledgerRows = [];
  if (ledgerExists) {
    const colCheck = await client.query("SELECT to_regclass('public.schema_migrations') IS NOT NULL AS ok");
    if (colCheck.rows[0] && colCheck.rows[0].ok) {
      const cols = (await client.query("SELECT column_name FROM information_schema.columns WHERE table_schema='public' AND table_name='schema_migrations'")).rows.map((r) => r.column_name);
      if (cols.includes('version') && cols.includes('sha256')) {
        ledgerRows = (await client.query('SELECT version, name, sha256, execution_ms, applied_at FROM public.schema_migrations ORDER BY version')).rows;
      } else {
        return { ledgerExists: true, ledgerMalformed: true, ledgerRows: [], businessTableCount, classification: 'PARTIAL_INITIALIZATION' };
      }
    }
  }
  const hasBaseline = ledgerRows.some((r) => r.version === BASELINE_VERSION);
  if (hasBaseline) return { ledgerExists, ledgerMalformed: false, ledgerRows, businessTableCount, classification: 'INITIALIZED_OR_LEDGER_WITH_000' };
  if (businessTableCount === 0) {
    return { ledgerExists, ledgerMalformed: false, ledgerRows, businessTableCount, classification: ledgerRows.length > 0 ? 'PARTIAL_INITIALIZATION' : 'FRESH_EMPTY' };
  }
  const legacy = await inspectLegacySchema(client);
  return {
    ledgerExists,
    ledgerMalformed: false,
    ledgerRows,
    businessTableCount,
    legacy,
    classification: legacy.ok && ledgerRows.length === 0 ? 'COMPLETE_LEGACY_WITHOUT_LEDGER' : legacy.ok ? 'COMPLETE_LEGACY_WITH_PARTIAL_LEDGER' : 'PARTIAL_OR_INCOMPATIBLE',
  };
}

function sha256(text) {
  return crypto.createHash('sha256').update(text).digest('hex');
}

function assertSafeTestDatabaseName(dbName) {
  if (!dbName || typeof dbName !== 'string') {
    throw new Error('[migration] 未显式指定目标数据库名，拒绝执行');
  }
  if (!/^(test_.+|.+_test)$/.test(dbName) || dbName === 'safety_dashboard') {
    throw new Error(`[migration] 拒绝在非专用测试库执行 DDL: ${dbName}`);
  }
}

async function assertConnectedDatabase(client, expectedDbName) {
  assertSafeTestDatabaseName(expectedDbName);
  const r = await client.query('SELECT current_database() AS db_name, current_user AS db_user, inet_server_addr()::text AS server_addr, inet_server_port() AS server_port');
  const actual = r.rows[0].db_name;
  if (actual !== expectedDbName) {
    throw new Error(`[migration] 连接库名(${actual})与期望测试库(${expectedDbName})不一致，已中止`);
  }
  return r.rows[0];
}

function listMigrationFiles() {
  return fs.readdirSync(MIGRATION_DIR)
    .filter((f) => /^\d{3}_[a-z0-9_]+\.sql$/.test(f))
    .sort()
    .map((name) => {
      const version = name.slice(0, 3);
      const sql = fs.readFileSync(path.join(MIGRATION_DIR, name), 'utf8');
      return { version, name, sql, sha256: sha256(sql) };
    });
}

function findDownFile(version) {
  const dir = path.join(MIGRATION_DIR, 'rollback');
  const prefix = `${version}_`;
  const hit = fs.readdirSync(dir).find((f) => f.startsWith(prefix) && f.endsWith('_down.sql'));
  return hit ? { name: hit, sql: fs.readFileSync(path.join(dir, hit), 'utf8') } : null;
}

async function applyUp(client, { expectedDbName, onlyVersions, dryRun = false } = {}) {
  await assertConnectedDatabase(client, expectedDbName);
  const state = await inspectDatabaseState(client);
  const all = listMigrationFiles();
  const baseline = all.find((m) => m.version === BASELINE_VERSION);
  if (state.ledgerMalformed) {
    const err = new Error('[migration] schema_migrations 结构异常（部分初始化或损坏），拒绝继续且未执行任何 DDL/DML');
    err.code = 'MIGRATION_PARTIAL_LEDGER';
    throw err;
  }
  const appliedRows = state.ledgerRows || [];
  const appliedMap = new Map(appliedRows.map((r) => [r.version, r.sha256]));
  for (const m of all) {
    if (appliedMap.has(m.version) && appliedMap.get(m.version) !== m.sha256) {
      throw new Error(`[migration] 已应用迁移 ${m.version} 内容 SHA256 与账本不一致，拒绝执行`);
    }
  }

  const results = [];
  const hasBaseline = appliedMap.has(BASELINE_VERSION);
  if (!hasBaseline) {
    if (state.classification === 'PARTIAL_OR_INCOMPATIBLE' || state.classification === 'PARTIAL_INITIALIZATION' || state.classification === 'COMPLETE_LEGACY_WITH_PARTIAL_LEDGER') {
      const precheck = state.legacy || null;
      const err = new Error(
        `[migration] 拒绝自动初始化：库状态=${state.classification}，业务表=${state.businessTableCount}，` +
        `结构指纹检查=${precheck ? (precheck.ok ? 'ok' : 'FAIL') : 'n/a'}；` +
        (precheck && !precheck.ok ? `差异统计=${JSON.stringify({ total: precheck.issues.total, missingTables: precheck.issues.missingTables.length, missingColumns: precheck.issues.missingColumns.length, typeMismatches: precheck.issues.typeMismatches.length, missingPrimaryKeys: precheck.issues.missingPrimaryKeys.length, missingForeignKeys: precheck.issues.missingForeignKeys.length, missingUniqueConstraints: precheck.issues.missingUniqueConstraints.length, missingIndexes: precheck.issues.missingIndexes.length })}；` : '') +
        '未执行任何 DDL/DML。详细差异请运行 --status（只读）。'
      );
      err.code = 'MIGRATION_PRECHECK_FAILED';
      err.precheck = precheck;
      throw err;
    }
    if (state.classification === 'COMPLETE_LEGACY_WITHOUT_LEDGER') {
      if (!baseline) throw new Error('[migration] 缺少 000 基线文件，无法采纳历史库');
      const precheck = state.legacy;
      await client.query('BEGIN');
      try {
        await client.query(`SELECT pg_advisory_xact_lock(${MIGRATION_LOCK_KEY})`);
        // Ledger creation is inside the same transaction as the adoption record so a
        // failed adoption leaves no ledger / half-marker behind.
        await client.query(LEDGER_DDL);
        await client.query(
          'INSERT INTO public.schema_migrations (version, name, sha256, execution_ms) VALUES ($1, $2, $3, $4)',
          [baseline.version, `${baseline.name} [adopted-legacy]`, baseline.sha256, 0]
        );
        if (dryRun) {
          await client.query('ROLLBACK');
          results.push({ version: baseline.version, name: baseline.name, status: 'baseline_adopted_dry_run_rolled_back', sha256: baseline.sha256 });
        } else {
          await client.query('COMMIT');
          results.push({
            version: baseline.version, name: baseline.name, status: 'baseline_adopted_existing_schema', sha256: baseline.sha256,
            fingerprint: { version: precheck.fingerprintVersion, counts: precheck.counts, totalIssues: precheck.issues.total },
          });
        }
      } catch (err) {
        await client.query('ROLLBACK').catch(() => {});
        throw err;
      }
      appliedMap.set(BASELINE_VERSION, baseline.sha256);
    } else if (state.classification === 'FRESH_EMPTY') {
      // Truly empty database: create the ledger and let 000 build the baseline.
      await client.query(LEDGER_DDL);
      if (dryRun) {
        // Keep dry-run non-mutating: remove ledger immediately if it did not exist before.
        if (!state.ledgerExists) await client.query('DROP TABLE IF EXISTS public.schema_migrations');
      }
    } else {
      const err = new Error(`[migration] 未识别数据库状态(${state.classification})，拒绝执行且未执行任何 DDL/DML`);
      err.code = 'MIGRATION_UNKNOWN_STATE';
      throw err;
    }
  }
  const targets = all.filter((m) => !appliedMap.has(m.version) && (!onlyVersions || onlyVersions.includes(m.version)));
  for (const m of targets) {
    const started = Date.now();
    await client.query('BEGIN');
    try {
      await client.query(`SELECT pg_advisory_xact_lock(${MIGRATION_LOCK_KEY})`);
      await client.query(m.sql);
      await client.query(
        'INSERT INTO public.schema_migrations (version, name, sha256, execution_ms) VALUES ($1, $2, $3, $4)',
        [m.version, m.name, m.sha256, Date.now() - started]
      );
      if (dryRun) {
        await client.query('ROLLBACK');
        results.push({ version: m.version, name: m.name, status: 'dry_run_rolled_back' });
      } else {
        await client.query('COMMIT');
        results.push({ version: m.version, name: m.name, status: 'applied', sha256: m.sha256 });
      }
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    }
  }
  return results;
}

async function applyDown(client, { version, expectedDbName, dryRun = false } = {}) {
  await assertConnectedDatabase(client, expectedDbName);
  if (!version) throw new Error('[migration] --down 必须指定版本号（如 001）');
  const reg = await client.query("SELECT to_regclass('public.schema_migrations')::text AS ledger");
  if (!reg.rows[0] || !reg.rows[0].ledger) throw new Error('[migration] 迁移账本不存在，拒绝 --down 且未执行任何 DDL');
  const down = findDownFile(version);
  if (!down) throw new Error(`[migration] 未找到版本 ${version} 的回滚脚本`);
  await client.query('BEGIN');
  try {
    await client.query(`SELECT pg_advisory_xact_lock(${MIGRATION_LOCK_KEY})`);
    await client.query(down.sql);
    await client.query('DELETE FROM public.schema_migrations WHERE version = $1', [version]);
    if (dryRun) {
      await client.query('ROLLBACK');
      return { version, status: 'down_dry_run_rolled_back' };
    }
    await client.query('COMMIT');
    return { version, status: 'rolled_back' };
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  }
}

async function getStatus(client, { expectedDbName } = {}) {
  await assertConnectedDatabase(client, expectedDbName);
  // FIX03 WP-B: --status is strictly read-only and always performs the complete
  // structural fingerprint comparison, never only for legacy/partial states.
  await client.query('BEGIN TRANSACTION READ ONLY');
  try {
    const ro = await client.query("SELECT current_setting('transaction_read_only') AS ro");
    if (!ro.rows[0] || ro.rows[0].ro !== 'on') throw new Error('[migration] transaction_read_only is not on, refuse --status');
    const state = await inspectDatabaseState(client);
    const structural = await inspectLegacySchema(client);
    const rows = state.ledgerRows || [];
    const files = listMigrationFiles().map(({ version, name, sha256: h }) => ({
      version,
      kind: version === BASELINE_VERSION ? 'baseline' : 'migration',
      name,
      sha256: h,
      applied: rows.some((r) => r.version === version),
    }));
    return {
      readOnly: true,
      transactionReadOnlySetting: ro.rows[0].ro,
      classification: state.classification,
      ledgerExists: state.ledgerExists,
      businessTableCount: state.businessTableCount,
      structuralCheck: {
        ok: structural.ok,
        fingerprintVersion: structural.fingerprintVersion,
        fingerprints: { baseline: structural.fingerprintBaseline, actual: structural.fingerprintActual },
        counts: structural.counts,
        summary: structural.issues,
        compatibilityMapVersion: structural.compatibilityMapVersion,
        excludedObjects: structural.excludedObjects,
        suggestions: structural.suggestions,
      },
      legacyPrecheck: state.legacy ? {
        ok: state.legacy.ok,
        fingerprintVersion: state.legacy.fingerprintVersion,
        counts: state.legacy.counts,
        summary: state.legacy.issues,
        suggestions: state.legacy.suggestions,
      } : null,
      baseline: files.find((f) => f.version === BASELINE_VERSION) || null,
      files,
      ledger: rows,
      ledgerCount: rows.length,
    };
  } finally {
    await client.query('ROLLBACK').catch(() => {});
  }
}
async function main() {
  const args = process.argv.slice(2);
  const expectedDbName = process.env.MIGRATION_DB_NAME || process.env.DB_NAME;
  assertSafeTestDatabaseName(expectedDbName);
  const { Pool } = require('pg');
  const { resolveTestPort } = require('../../scripts/integration-gate');
  const testPort = resolveTestPort(process.env);
  const pool = new Pool({
    host: process.env.DB_HOST || '127.0.0.1',
    port: testPort,
    user: process.env.DB_USER || 'postgres',
    database: expectedDbName,
    max: 1,
    connectionTimeoutMillis: 5000,
  });
  if (process.env.DB_PASSWORD) pool.options.password = process.env.DB_PASSWORD;
  const client = await pool.connect();
  try {
    if (args.includes('--down')) {
      const idx = args.indexOf('--down');
      const r = await applyDown(client, { version: args[idx + 1], expectedDbName, dryRun: args.includes('--dry-run') });
      console.log(JSON.stringify(r, null, 2));
    } else if (args.includes('--status')) {
      const s = await getStatus(client, { expectedDbName });
      console.log(JSON.stringify({
        readOnly: s.readOnly,
        transactionReadOnlySetting: s.transactionReadOnlySetting,
        classification: s.classification,
        ledgerExists: s.ledgerExists,
        businessTableCount: s.businessTableCount,
        structuralCheck: s.structuralCheck,
        legacyPrecheck: s.legacyPrecheck,
        baseline: s.baseline,
        files: s.files,
        ledgerCount: s.ledgerCount,
      }, null, 2));
    } else {
      const r = await applyUp(client, { expectedDbName, dryRun: args.includes('--dry-run') });
      console.log(JSON.stringify(r, null, 2));
    }
  } finally {
    client.release();
    await pool.end();
  }
}

if (require.main === module) {
  main().catch((err) => {
    console.error(err.message || err);
    process.exit(1);
  });
}

module.exports = { applyUp, applyDown, getStatus, assertSafeTestDatabaseName, assertConnectedDatabase, listMigrationFiles, inspectLegacySchema, inspectDatabaseState, loadSchemaFingerprint };
