'use strict';

/**
 * FIX03-ACCEPTANCE-FIX01 WP-B: complete PostgreSQL structural fingerprint.
 * Captures tables, columns (exact type/nullable/default), PK, FK, unique,
 * check constraints, and all indexes with unique/primary/partial/expression
 * flags. Comparison is strict: extra historical structures are never silently
 * dropped; only explicit entries in schema-compat-map.json may classify them.
 * --status runs inside BEGIN TRANSACTION READ ONLY and never writes.
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const LEDGER_EXCLUSION_KEY = 'public.schema_migrations';
const DEFAULT_MAP_PATH = path.join(__dirname, 'schema-compat-map.json');

function normDef(v) {
  return String(v == null ? '' : v)
    .replace(/"/g, '')
    .replace(/\bpublic\./g, '')
    .replace(/\s+/g, ' ')
    .replace(/\(\s+/g, '(')
    .replace(/\s+\)/g, ')')
    .replace(/\s+,/g, ',')
    .replace(/\s+::/g, '::')
    .trim()
    .toLowerCase();
}

function indexBody(indexdef) {
  let s = String(indexdef || '').trim();
  // pg_get_indexdef returns: CREATE [UNIQUE] INDEX name ON public.table USING ...
  s = s.replace(/^CREATE\s+(UNIQUE\s+)?INDEX\s+\S+\s+ON\s+(?:public\.)?\S+\s+/i, '');
  return normDef(s);
}

function stableStringify(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return '[' + value.map(stableStringify).join(',') + ']';
  return '{' + Object.keys(value).sort().map((k) => JSON.stringify(k) + ':' + stableStringify(value[k])).join(',') + '}';
}

function fingerprintOf(canonical) {
  return crypto.createHash('sha256').update(stableStringify(canonical)).digest('hex');
}

async function snapshotComplete(client) {
  const tableRows = (await client.query(
    `SELECT c.relname AS table_name, c.relkind
       FROM pg_catalog.pg_class c
       JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public' AND c.relkind IN ('r','p')
        AND c.relname <> 'schema_migrations'
      ORDER BY c.relname`
  )).rows;
  const colRows = (await client.query(
    `SELECT c.relname AS table_name, a.attname AS column_name,
            pg_catalog.format_type(a.atttypid, a.atttypmod) AS data_type,
            NOT a.attnotnull AS nullable,
            pg_catalog.pg_get_expr(ad.adbin, ad.adrelid) AS column_default
       FROM pg_catalog.pg_attribute a
       JOIN pg_catalog.pg_class c ON c.oid = a.attrelid
       JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
       LEFT JOIN pg_catalog.pg_attrdef ad ON ad.adrelid = c.oid AND ad.adnum = a.attnum
      WHERE n.nspname = 'public' AND c.relkind IN ('r','p')
        AND c.relname <> 'schema_migrations' AND a.attnum > 0 AND NOT a.attisdropped
      ORDER BY c.relname, a.attnum`
  )).rows;
  const pkRows = (await client.query(
    `SELECT c.relname AS table_name,
            array_to_json(array_agg(a.attname ORDER BY k.ord)) AS columns
       FROM pg_catalog.pg_constraint con
       JOIN pg_catalog.pg_class c ON c.oid = con.conrelid
       JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
       CROSS JOIN LATERAL unnest(con.conkey) WITH ORDINALITY AS k(attnum, ord)
       JOIN pg_catalog.pg_attribute a ON a.attrelid = c.oid AND a.attnum = k.attnum
      WHERE n.nspname = 'public' AND c.relname <> 'schema_migrations' AND con.contype = 'p'
      GROUP BY c.relname ORDER BY c.relname`
  )).rows;
  const conRows = (await client.query(
    `SELECT c.relname AS table_name, con.contype, con.conname,
            pg_catalog.pg_get_constraintdef(con.oid) AS definition,
            array_to_json(array_agg(a.attname ORDER BY k.ord) FILTER (WHERE a.attname IS NOT NULL)) AS columns,
            CASE WHEN con.contype = 'f' THEN con.confrelid::regclass::text ELSE NULL END AS ref_table,
            CASE WHEN con.contype = 'f' THEN (
              SELECT array_to_json(array_agg(a2.attname ORDER BY k2.ord))
                FROM unnest(con.confkey) WITH ORDINALITY AS k2(attnum, ord)
                JOIN pg_catalog.pg_attribute a2 ON a2.attrelid = con.confrelid AND a2.attnum = k2.attnum
            ) ELSE NULL END AS ref_columns
       FROM pg_catalog.pg_constraint con
       JOIN pg_catalog.pg_class c ON c.oid = con.conrelid
       JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
       LEFT JOIN LATERAL unnest(con.conkey) WITH ORDINALITY AS k(attnum, ord) ON true
       LEFT JOIN pg_catalog.pg_attribute a ON a.attrelid = c.oid AND a.attnum = k.attnum
      WHERE n.nspname = 'public' AND c.relname <> 'schema_migrations'
        AND con.contype IN ('f','u','c')
      GROUP BY c.relname, con.contype, con.conname, con.oid, con.confrelid
      ORDER BY c.relname, con.contype, con.conname`
  )).rows;
  const idxRows = (await client.query(
    `SELECT c.relname AS table_name, i.relname AS index_name,
            ix.indisunique AS is_unique, ix.indisprimary AS is_primary,
            ix.indpred IS NOT NULL AS is_partial, ix.indexprs IS NOT NULL AS is_expression,
            pg_catalog.pg_get_indexdef(ix.indexrelid) AS definition
       FROM pg_catalog.pg_index ix
       JOIN pg_catalog.pg_class c ON c.oid = ix.indrelid
       JOIN pg_catalog.pg_class i ON i.oid = ix.indexrelid
       JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public' AND c.relname <> 'schema_migrations'
      ORDER BY c.relname, i.relname`
  )).rows;

  const tables = tableRows.map((r) => r.table_name).sort();
  const columns = {};
  for (const r of colRows) {
    (columns[r.table_name] ||= {})[r.column_name] = {
      type: String(r.data_type),
      nullable: Boolean(r.nullable),
      default: r.column_default == null ? null : normDef(r.column_default),
    };
  }
  const primaryKeys = {};
  for (const r of pkRows) primaryKeys[r.table_name] = r.columns || [];
  const foreignKeys = conRows.filter((r) => r.contype === 'f').map((r) => ({
    table: r.table_name,
    columns: r.columns || [],
    referencesTable: String(r.ref_table || '').replace(/^public\./, ''),
    referencesColumns: r.ref_columns || [],
    definition: normDef(r.definition),
  })).sort((a, b) => stableStringify(a).localeCompare(stableStringify(b)));
  const uniqueConstraints = conRows.filter((r) => r.contype === 'u').map((r) => ({
    table: r.table_name,
    columns: r.columns || [],
    definition: normDef(r.definition),
  })).sort((a, b) => stableStringify(a).localeCompare(stableStringify(b)));
  const checkConstraints = conRows.filter((r) => r.contype === 'c').map((r) => ({
    table: r.table_name,
    definition: normDef(r.definition),
  })).sort((a, b) => stableStringify(a).localeCompare(stableStringify(b)));
  const indexes = idxRows.map((r) => ({
    table: r.table_name,
    name: r.index_name,
    unique: Boolean(r.is_unique),
    primary: Boolean(r.is_primary),
    partial: Boolean(r.is_partial),
    expression: Boolean(r.is_expression),
    definition: indexBody(r.definition),
  })).sort((a, b) => `${a.table}|${a.definition}|${a.unique}`.localeCompare(`${b.table}|${b.definition}|${b.unique}`));

  const canonical = { tables, columns, primaryKeys, foreignKeys, uniqueConstraints, checkConstraints, indexes };
  return {
    ...canonical,
    csrf: undefined,
    counts: {
      tables: tables.length,
      columns: colRows.length,
      primaryKeys: Object.keys(primaryKeys).length,
      foreignKeys: foreignKeys.length,
      uniqueConstraints: uniqueConstraints.length,
      checkConstraints: checkConstraints.length,
      indexes: indexes.length,
    },
    fingerprint_sha256: fingerprintOf(canonical),
  };
}

function indexSig(idx) {
  return `${idx.table}|unique=${Boolean(idx.unique)}|primary=${Boolean(idx.primary)}|partial=${Boolean(idx.partial)}|expr=${Boolean(idx.expression)}|${normDef(idx.definition)}`;
}
function fkSig(fk) {
  return `${fk.table}|${(fk.columns || []).join(',')}|${fk.referencesTable}|${(fk.referencesColumns || []).join(',')}|${normDef(fk.definition)}`;
}
function uqSig(u) { return `${u.table}|${(u.columns || []).join(',')}|${normDef(u.definition)}`; }
function ckSig(c) { return `${c.table}|${normDef(c.definition)}`; }

function compareComplete(baseline, actual, compatMap) {
  const map = compatMap || {};
  const extraAllow = new Map((map.extraObjects || []).map((e) => [`${e.kind}|${e.key}`, e]));
  const issues = {
    missingTables: [], extraTables: [],
    missingColumns: [], extraColumns: [], typeMismatches: [], nullableMismatches: [], defaultMismatches: [],
    missingPrimaryKeys: [], changedPrimaryKeys: [], extraPrimaryKeys: [],
    missingForeignKeys: [], extraForeignKeys: [],
    missingUniqueConstraints: [], extraUniqueConstraints: [],
    missingCheckConstraints: [], extraCheckConstraints: [],
    missingIndexes: [], extraIndexes: [],
    mappedExtraDifferences: [], unknownExtraDifferences: [], manualBlockDifferences: [],
  };
  const baseTables = new Set(baseline.tables || []);
  const actTables = new Set(actual.tables || []);
  for (const t of baseTables) if (!actTables.has(t)) issues.missingTables.push(t);
  for (const t of actTables) {
    if (!baseTables.has(t)) {
      const key = `${t}`; const e = extraAllow.get(`table|${key}`);
      if (e) (e.disposition === 'MANUAL_BLOCK' ? issues.manualBlockDifferences : issues.mappedExtraDifferences).push({ kind: 'table', key, ...e });
      else { issues.extraTables.push(t); issues.unknownExtraDifferences.push({ kind: 'table', key }); }
    }
  }
  for (const [t, cols] of Object.entries(baseline.columns || {})) {
    if (!actTables.has(t)) continue;
    const aCols = (actual.columns || {})[t] || {};
    for (const [c, spec] of Object.entries(cols)) {
      const a = aCols[c];
      if (!a) { issues.missingColumns.push(`${t}.${c}`); continue; }
      if (a.type !== spec.type) issues.typeMismatches.push({ column: `${t}.${c}`, expected: spec.type, actual: a.type });
      if (Boolean(a.nullable) !== Boolean(spec.nullable)) issues.nullableMismatches.push({ column: `${t}.${c}`, expected: spec.nullable, actual: a.nullable });
      if ((a.default == null ? null : normDef(a.default)) !== (spec.default == null ? null : normDef(spec.default))) issues.defaultMismatches.push({ column: `${t}.${c}`, expected: spec.default, actual: a.default });
    }
    for (const c of Object.keys(aCols)) {
      if (!(c in cols)) {
        const key = `${t}.${c}`; const e = extraAllow.get(`column|${key}`);
        if (e) (e.disposition === 'MANUAL_BLOCK' ? issues.manualBlockDifferences : issues.mappedExtraDifferences).push({ kind: 'column', key, ...e });
        else { issues.extraColumns.push(key); issues.unknownExtraDifferences.push({ kind: 'column', key }); }
      }
    }
  }
  for (const [t, cols] of Object.entries(baseline.primaryKeys || {})) {
    const actualCols = (actual.primaryKeys || {})[t];
    if (!actualCols) issues.missingPrimaryKeys.push({ table: t, expected: cols });
    else if (cols.join(',') !== actualCols.join(',')) issues.changedPrimaryKeys.push({ table: t, expected: cols, actual: actualCols });
  }
  // FIX02 WP-A: bidirectional PK comparison. A PK present in the actual
  // database on a table that has no baseline PK is an extra primary key and
  // must fail closed unless an explicit compatibility entry maps it.
  for (const [t, actualCols] of Object.entries(actual.primaryKeys || {})) {
    if (Object.prototype.hasOwnProperty.call(baseline.primaryKeys || {}, t)) continue;
    const key = `${t}`;
    const e = extraAllow.get(`primaryKey|${key}`);
    if (e) {
      (e.disposition === 'MANUAL_BLOCK' ? issues.manualBlockDifferences : issues.mappedExtraDifferences).push({ kind: 'primaryKey', key, ...e });
    } else {
      issues.extraPrimaryKeys.push({ table: t, actual: actualCols });
      issues.unknownExtraDifferences.push({ kind: 'primaryKey', key });
    }
  }
  function compareSet(kind, baseArr, actArr, sigFn, missingKey, extraKey) {
    const bm = new Map((baseArr || []).map((x) => [sigFn(x), x]));
    const am = new Map((actArr || []).map((x) => [sigFn(x), x]));
    for (const [sig, x] of bm) if (!am.has(sig)) issues[missingKey].push({ table: x.table, name: x.name || null, sig });
    for (const [sig, x] of am) if (!bm.has(sig)) {
      const key = `${x.table}|${sig}`; const e = extraAllow.get(`${kind}|${sig}`);
      if (e) (e.disposition === 'MANUAL_BLOCK' ? issues.manualBlockDifferences : issues.mappedExtraDifferences).push({ kind, key, ...e });
      else { issues[extraKey].push({ table: x.table, name: x.name || null, sig }); issues.unknownExtraDifferences.push({ kind, key }); }
    }
  }
  compareSet('foreignKey', baseline.foreignKeys, actual.foreignKeys, fkSig, 'missingForeignKeys', 'extraForeignKeys');
  compareSet('uniqueConstraint', baseline.uniqueConstraints, actual.uniqueConstraints, uqSig, 'missingUniqueConstraints', 'extraUniqueConstraints');
  compareSet('checkConstraint', baseline.checkConstraints, actual.checkConstraints, ckSig, 'missingCheckConstraints', 'extraCheckConstraints');
  compareSet('index', baseline.indexes, actual.indexes, indexSig, 'missingIndexes', 'extraIndexes');

  const totalIssues = Object.keys(issues).filter((k) => !['mappedExtraDifferences', 'unknownExtraDifferences', 'manualBlockDifferences'].includes(k))
    .reduce((n, k) => n + issues[k].length, 0) + issues.manualBlockDifferences.length;
  return {
    ok: totalIssues === 0,
    fingerprintBaseline: baseline.fingerprint_sha256 || fingerprintOf({ tables: baseline.tables, columns: baseline.columns, primaryKeys: baseline.primaryKeys, foreignKeys: baseline.foreignKeys, uniqueConstraints: baseline.uniqueConstraints, checkConstraints: baseline.checkConstraints, indexes: baseline.indexes }),
    fingerprintActual: actual.fingerprint_sha256,
    counts: { baseline: baseline.counts || null, actual: actual.counts || null },
    totalIssues,
    issues,
    compatMapVersion: map.version || null,
    excludedObjects: map.excludedObjects || [],
    failClosed: totalIssues !== 0,
  };
}

function loadCompatMap(file) {
  const p = file || DEFAULT_MAP_PATH;
  if (!fs.existsSync(p)) return { version: null, excludedObjects: [], extraObjects: [] };
  return JSON.parse(fs.readFileSync(p, 'utf8'));
}

async function statusReadOnly(client, options = {}) {
  const baselinePath = options.baseline || path.join(__dirname, 'schema-fingerprint.json');
  const baseline = JSON.parse(fs.readFileSync(baselinePath, 'utf8'));
  const compatMap = options.compatMap || loadCompatMap(options.compatMapPath);
  await client.query('BEGIN TRANSACTION READ ONLY');
  try {
    const ro = await client.query("SELECT current_setting('transaction_read_only') AS ro");
    if (!ro.rows[0] || ro.rows[0].ro !== 'on') throw new Error('transaction_read_only is not on');
    const actual = await snapshotComplete(client);
    const comparison = compareComplete(baseline, actual, compatMap);
    return { readOnly: true, baselinePath, actualFingerprint: actual.fingerprint_sha256, comparison, actualCounts: actual.counts };
  } finally {
    await client.query('ROLLBACK').catch(() => {});
  }
}

async function generateBaseline(client, outPath) {
  await client.query('BEGIN TRANSACTION READ ONLY');
  try {
    const snap = await snapshotComplete(client);
    delete snap.csrf;
    const out = {
      version: 'HSE-FIX03-ACCEPTANCE-FIX01-SCHEMA-FINGERPRINT-2.0.0',
      description: 'Complete canonical PostgreSQL public schema fingerprint (exact type/nullable/default, PK/FK/unique/check constraints and all indexes incl. unique/primary/partial/expression flags). Generated read-only from 000+001+005-011 clean database.',
      source: { migrations: ['000', '001', '005', '006', '007', '008', '009', '010', '011'], excludedInfrastructure: [{ kind: 'table', key: LEDGER_EXCLUSION_KEY, disposition: 'MIGRATION', mapping: 'run-migrations.cjs LEDGER_DDL creates schema_migrations in the adoption/init transaction' }] },
      generatedAt: new Date().toISOString(),
      counts: snap.counts,
      tables: snap.tables,
      columns: snap.columns,
      primaryKeys: snap.primaryKeys,
      foreignKeys: snap.foreignKeys,
      uniqueConstraints: snap.uniqueConstraints,
      checkConstraints: snap.checkConstraints,
      indexes: snap.indexes,
      fingerprint_sha256: snap.fingerprint_sha256,
    };
    if (outPath) fs.writeFileSync(outPath, JSON.stringify(out, null, 2) + '\n', 'utf8');
    return out;
  } finally {
    await client.query('ROLLBACK').catch(() => {});
  }
}

async function cliMain(argv) {
  const args = argv.slice(2);
  const get = (name, dflt) => { const i = args.indexOf(name); return i >= 0 && args[i + 1] ? args[i + 1] : dflt; };
  const statusMode = args.includes('--status');
  const generate = args.includes('--generate');
  if (!statusMode && !generate) {
    console.error('Usage: --status --db test_xxx --port 55433 [--baseline file] | --generate --db test_xxx --port 55433 --out file');
    return 2;
  }
  const db = get('--db'); const host = get('--host', '127.0.0.1'); const port = Number(get('--port')); const user = get('--user', 'postgres');
  if (!db || !/^test_[A-Za-z0-9_]+$/.test(db) || !Number.isInteger(port) || port === 5432 || port < 1024) {
    console.error('Invalid target: --db test_[A-Za-z0-9_]+ and non-default non-5432 --port are required');
    return 2;
  }
  const { Client } = require('../../node_modules/pg');
  const client = new Client({ host, port, user, database: db, connectionTimeoutMillis: 5000 });
  await client.connect();
  try {
    const id = (await client.query('SELECT current_database() AS db, current_user AS usr, inet_server_addr()::text AS addr, inet_server_port() AS port, version() AS version')).rows[0];
    if (id.db !== db) throw new Error(`database mismatch: ${id.db} != ${db}`);
    if (generate) {
      const outPath = get('--out');
      if (!outPath) throw new Error('--generate requires --out');
      const out = await generateBaseline(client, outPath);
      console.log(JSON.stringify({ ok: true, out: outPath, fingerprint_sha256: out.fingerprint_sha256, counts: out.counts, database: id.db, serverAddr: id.addr, serverPort: id.port }, null, 2));
      return 0;
    }
    const r = await statusReadOnly(client, { baseline: get('--baseline') });
    console.log(JSON.stringify({ ok: r.comparison.ok, readOnly: r.readOnly, database: id.db, serverAddr: id.addr, serverPort: id.port, actualFingerprint: r.actualFingerprint, baselineFingerprint: r.comparison.fingerprintBaseline, totalIssues: r.comparison.totalIssues, issues: r.comparison.issues }, null, 2));
    return r.comparison.ok ? 0 : 1;
  } finally {
    await client.end().catch(() => {});
  }
}

if (require.main === module) {
  cliMain(process.argv).then((code) => { process.exitCode = code; }).catch((e) => { console.error(e && e.stack || e); process.exitCode = 2; });
}

module.exports = { snapshotComplete, compareComplete, statusReadOnly, generateBaseline, loadCompatMap, fingerprintOf, indexSig, normDef };
