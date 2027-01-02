'use strict';

/**
 * FIX03-ACCEPTANCE-FIX03 WP-A: recover active/interrupted E2E run manifests.
 *
 * Usage:
 *   node fix03-recover-run-manifests.cjs [--dir <manifestDir>] [--tag <runTag>] [--report <file>]
 *
 * Exit codes (truthful aggregate):
 *   0 = all automatic recovery succeeded
 *   1 = recovery failed (cleanup/residual/IO failure while processing)
 *   2 = input, manifest schema, database identity or configuration error
 *   3 = at least one manifest requires manual review (data preserved; not success)
 *   4 = all/pending work is locked by another recovery process (lock busy; retry later; NOT success)
 *
 * Every manifest is recovered only after validating its schema and
 * re-verifying whitelisted local PostgreSQL identity. Rows whose ownership
 * proof fails are preserved and reported for manual review; they are never
 * auto-deleted and must never be reported as allOk=true.
 */
const fs = require('fs');
const path = require('path');
const runManifest = require('./lib/fix03-run-manifest.cjs');

(async () => {
  const args = process.argv.slice(2);
  const get = (name, dflt) => { const i = args.indexOf(name); return i >= 0 && args[i + 1] ? args[i + 1] : dflt; };
  const dir = get('--dir', runManifest.resolveManifestDir(path.join(__dirname, '..')));
  const tag = get('--tag', null);
  const reportPath = get('--report', null);
  let report;
  try {
    report = await runManifest.recoverPendingManifests({ manifestDir: dir, tag });
  } catch (e) {
    report = {
      generatedAt: new Date().toISOString(),
      manifestDir: dir,
      scanned: 0,
      processed: 0,
      recovered: 0,
      manualReviewRequired: 0,
      failed: 0,
      inputErrors: 1,
      skipped: 0,
      overallStatus: runManifest.OVERALL_STATUS.INPUT_OR_IDENTITY_ERROR,
      allOk: false,
      exitCode: runManifest.RECOVERY_EXIT_CODES[runManifest.OVERALL_STATUS.INPUT_OR_IDENTITY_ERROR],
      fatalError: { code: e && e.code || null, message: String(e && e.message || e) },
      results: [],
    };
  }
  console.log(JSON.stringify(report, null, 2));
  if (reportPath) fs.writeFileSync(reportPath, JSON.stringify(report, null, 2) + '\n', 'utf8');
  process.exitCode = typeof report.exitCode === 'number'
    ? report.exitCode
    : (report.allOk ? 0 : runManifest.RECOVERY_EXIT_CODES.recovery_failed);
})().catch((e) => {
  console.error(e && e.stack || e);
  process.exitCode = 2;
});
