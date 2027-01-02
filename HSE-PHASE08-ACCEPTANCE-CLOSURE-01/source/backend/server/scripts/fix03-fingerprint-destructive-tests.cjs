'use strict';

/**
 * FIX03-ACCEPTANCE-FIX01 WP-B destructive tests on a disposable whitelisted
 * local DB (test_hse_fix03_fp @ 127.0.0.1:55433). Each case mutates schema,
 * captures object+data digest, invokes read-only status, then proves the status
 * call itself changed neither database objects nor data before reverting.
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { Client } = require('../node_modules/pg');
const engine = require('../db/migrations/schema-fingerprint-engine.cjs');
const safety = require('./lib/fix03-test-safety.cjs');

const DB = safety.validateTargetConfig({ host: '127.0.0.1', port: 55433, user: 'postgres', database: 'test_hse_fix03_fp' });
const BASELINE = path.join(__dirname, '..', 'db', 'migrations', 'schema-fingerprint.json');
const OUT = process.argv.includes('--report') ? process.argv[process.argv.indexOf('--report') + 1] : null;

function sha256(s) { return crypto.createHash('sha256').update(String(s)).digest('hex'); }

async function dataDigest(client) {
  const tables = (await client.query("SELECT tablename FROM pg_tables WHERE schemaname='public' ORDER BY tablename")).rows.map((r) => r.tablename);
  const counts = [];
  for (const t of tables) {
    const q = `SELECT count(*)::text AS n FROM public.${t.replace(/"/g, '""')}`;
    counts.push(`${t}=${(await client.query(`SELECT count(*)::text AS n FROM public."${t.replace(/"/g, '""')}"`)).rows[0].n}`);
  }
  const ledger = (await client.query("SELECT md5(COALESCE(string_agg(row_to_json(t)::text, '|' ORDER BY row_to_json(t)::text), '')) AS d FROM public.schema_migrations t")).rows[0].d;
  return sha256(counts.join(';') + '|' + ledger);
}

async function objectDigest(client) {
  const snap = await engine.snapshotComplete(client);
  return { fingerprint: snap.fingerprint_sha256, counts: snap.counts };
}

const CASES = [
  {
    id: 'missing_column', issue: 'missingColumns', expected: 'hse_business_help.remark',
    mutate: 'ALTER TABLE public.hse_business_help DROP COLUMN remark',
    revert: 'ALTER TABLE public.hse_business_help ADD COLUMN remark character varying(512)',
  },
  {
    id: 'type_mismatch', issue: 'typeMismatches', expected: 'hse_business_help.remark',
    mutate: 'ALTER TABLE public.hse_business_help ALTER COLUMN remark TYPE text',
    revert: 'ALTER TABLE public.hse_business_help ALTER COLUMN remark TYPE character varying(512)',
  },
  {
    id: 'nullable_mismatch', issue: 'nullableMismatches', expected: 'hse_business_help.remark',
    mutate: 'ALTER TABLE public.hse_business_help ALTER COLUMN remark SET NOT NULL',
    revert: 'ALTER TABLE public.hse_business_help ALTER COLUMN remark DROP NOT NULL',
  },
  {
    id: 'unique_index_replaced_by_ordinary_index', issue: 'missingIndexes', expected: 'uk_hse_help_menu_unique',
    mutate: 'DROP INDEX public.uk_hse_help_menu_unique; CREATE INDEX uk_hse_help_menu_unique ON public.hse_business_help USING btree (menu_code) WHERE (is_deleted = false)',
    revert: 'DROP INDEX public.uk_hse_help_menu_unique; CREATE UNIQUE INDEX uk_hse_help_menu_unique ON public.hse_business_help USING btree (menu_code) WHERE (is_deleted = false)',
  },
  {
    id: 'extra_table', issue: 'extraTables', expected: '__wp_b_extra',
    mutate: 'CREATE TABLE public.__wp_b_extra (id integer)',
    revert: 'DROP TABLE public.__wp_b_extra',
  },
  {
    // FIX02 WP-A: extra PK on a table absent from the baseline PK map must
    // fail closed (also reported as an extra table, both are fail-closed).
    id: 'extra_primary_key', issue: 'extraPrimaryKeys', expected: '__wp_a_extra_pk',
    mutate: 'CREATE TABLE public.__wp_a_extra_pk (id integer NOT NULL, PRIMARY KEY (id))',
    revert: 'DROP TABLE public.__wp_a_extra_pk',
  },
  {
    id: 'extra_column', issue: 'extraColumns', expected: 'hse_business_help.__wp_b_probe',
    mutate: 'ALTER TABLE public.hse_business_help ADD COLUMN __wp_b_probe text',
    revert: 'ALTER TABLE public.hse_business_help DROP COLUMN __wp_b_probe',
  },
  {
    id: 'extra_check_constraint', issue: 'extraCheckConstraints', expected: 'hse_business_help',
    mutate: 'ALTER TABLE public.hse_business_help ADD CONSTRAINT __wp_b_chk CHECK (remark IS NULL OR length(remark) < 1000)',
    revert: 'ALTER TABLE public.hse_business_help DROP CONSTRAINT __wp_b_chk',
  },
  {
    id: 'extra_expression_index', issue: 'extraIndexes', expected: 'hse_business_help',
    mutate: 'CREATE INDEX __wp_b_expr_idx ON public.hse_business_help USING btree (lower(menu_code))',
    revert: 'DROP INDEX public.__wp_b_expr_idx',
  },
];

(async () => {
  const client = new Client({ ...DB, connectionTimeoutMillis: 5000 });
  await client.connect();
  const report = { generatedAt: new Date().toISOString(), database: DB.database, serverIdentity: await safety.verifyDatabaseIdentity(client, DB), baseline: BASELINE, cases: [], allPass: true, readOnlyStatus: true };
  try {
    const initial = await engine.statusReadOnly(client, { baseline: BASELINE });
    report.initialStatus = { ok: initial.comparison.ok, fingerprint: initial.actualFingerprint, totalIssues: initial.comparison.totalIssues };
    if (!initial.comparison.ok) throw new Error('baseline status not ok before destructive tests');
    for (const c of CASES) {
      await client.query(c.mutate);
      let row;
      try {
        const beforeObj = await objectDigest(client);
        const beforeData = await dataDigest(client);
        const res = await engine.statusReadOnly(client, { baseline: BASELINE });
        const afterObj = await objectDigest(client);
        const afterData = await dataDigest(client);
        const issueList = res.comparison.issues[c.issue] || [];
        const hit = issueList.some((x) => JSON.stringify(x).includes(c.expected));
        const unchangedByStatus = beforeObj.fingerprint === afterObj.fingerprint && beforeData === afterData;
        const pass = res.comparison.ok === false && hit && unchangedByStatus === true && res.readOnly === true;
        row = {
          id: c.id, pass, rejected: res.comparison.ok === false, expectedIssueCategory: c.issue, expectedMarker: c.expected,
          detectedInCategory: hit, totalIssues: res.comparison.totalIssues,
          readOnlyMode: res.readOnly, objectFingerprintBefore: beforeObj.fingerprint, objectFingerprintAfter: afterObj.fingerprint,
          dataDigestBefore: beforeData, dataDigestAfter: afterData, databaseObjectsAndDataUnchangedByStatus: unchangedByStatus,
          issueSample: issueList.slice(0, 3),
        };
      } finally {
        await client.query(c.revert);
      }
      const restored = await engine.statusReadOnly(client, { baseline: BASELINE });
      row.revertedAndBaselineRestored = restored.comparison.ok === true;
      if (!row.pass || !row.revertedAndBaselineRestored) report.allPass = false;
      report.cases.push(row);
    }
    report.finalStatus = await engine.statusReadOnly(client, { baseline: BASELINE });
    report.finalFingerprint = report.finalStatus.actualFingerprint;
  } catch (e) {
    report.allPass = false;
    report.error = String(e && e.stack || e);
  } finally {
    await client.end().catch(() => {});
  }
  console.log(JSON.stringify(report, null, 2));
  if (OUT) fs.writeFileSync(OUT, JSON.stringify(report, null, 2) + '\n');
  process.exitCode = report.allPass ? 0 : 1;
})();
