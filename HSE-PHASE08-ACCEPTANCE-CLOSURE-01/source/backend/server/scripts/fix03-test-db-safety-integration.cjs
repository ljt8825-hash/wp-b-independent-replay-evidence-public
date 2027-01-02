'use strict';

/**
 * WP-A integration rejection and interruption-cleanup proof on the whitelisted
 * local DB test_hse_fix03_safety @ 127.0.0.1:55433. No production connection.
 */
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const { Client } = require('../node_modules/pg');
const safety = require('./lib/fix03-test-safety.cjs');

const DB = safety.validateTargetConfig({ host: '127.0.0.1', port: 55433, user: 'postgres', database: 'test_hse_fix03_safety' });
const OUT = process.argv.includes('--report') ? process.argv[process.argv.indexOf('--report') + 1] : null;
const TMP = 'F:\\hse-preproduction-fix03\\tmp';

async function tableCounts(client) {
  const out = {};
  for (const [k, sql] of Object.entries({
    employee: 'SELECT count(*)::int AS n FROM public.employee',
    users: 'SELECT count(*)::int AS n FROM public.users',
    bindings: 'SELECT count(*)::int AS n FROM public.wechat_user_bindings',
    hazards: 'SELECT count(*)::int AS n FROM public.hazards',
    patrol: 'SELECT count(*)::int AS n FROM public.grid_inspection_records',
    outbox: 'SELECT count(*)::int AS n FROM public.pg_sync_outbox',
  })) out[k] = (await client.query(sql)).rows[0].n;
  return out;
}

(async () => {
  fs.mkdirSync(TMP, { recursive: true });
  const client = new Client({ ...DB, connectionTimeoutMillis: 5000 });
  await client.connect();
  const report = { generatedAt: new Date().toISOString(), database: DB.database, rejectCases: [], allPass: true };
  try {
    report.identity = await safety.verifyDatabaseIdentity(client, DB);
    // 1) Pre-connect config rejections do not touch DB.
    const before = await tableCounts(client);
    for (const [id, cfg, codeRe] of [
      ['non_whitelist_db', { ...DB, database: 'test_hse_fix03_other' }, /非白名单测试数据库/],
      ['production_db_name', { ...DB, database: 'safety_dashboard' }, /非白名单测试数据库/],
      ['remote_host', { ...DB, host: '192.168.1.50' }, /非回环数据库主机/],
      ['wrong_port', { ...DB, port: 5432 }, /非白名单测试端口/],
    ]) {
      let rejected = false, msg = '';
      try { safety.validateTargetConfig(cfg); } catch (e) { rejected = true; msg = e.message; }
      const after = await tableCounts(client);
      const unchanged = JSON.stringify(before) === JSON.stringify(after);
      const pass = rejected && codeRe.test(msg) && unchanged;
      report.rejectCases.push({ id, rejected, message: msg, beforeWrite: true, tableCountsUnchanged: unchanged, pass });
      if (!pass) report.allPass = false;
    }
    // 2) Connected identity rejection: wrong expected DB (simulates client pointing at another DB) and remote identity simulated with mock read-only.
    const wrongCfg = { ...DB, database: 'test_hse_fix03_e2e' };
    let identRejected = false, identCode = '';
    try { await safety.verifyDatabaseIdentity(client, wrongCfg); } catch (e) { identRejected = true; identCode = e.code; }
    const afterIdent = await tableCounts(client);
    const identPass = identRejected && identCode === 'TEST_DB_NAME_MISMATCH' && JSON.stringify(before) === JSON.stringify(afterIdent);
    report.rejectCases.push({ id: 'connected_identity_mismatch', rejected: identRejected, code: identCode, beforeWrite: true, tableCountsUnchanged: JSON.stringify(before) === JSON.stringify(afterIdent), pass: identPass });
    if (!identPass) report.allPass = false;

    // 3) Run-scoped occupied namespace rejects before writes.
    const runTag = safety.makeRunTag();
    const ident = safety.makeTestIdentities(runTag, Date.now());
    const occupied = await client.query('INSERT INTO public.employee (employee_code, name, phone, is_deleted) VALUES ($1,$2,$3,false) RETURNING id', [ident.employeeCodes[0], '占用检测演练', ident.phones[0]]);
    const occId = occupied.rows[0].id;
    const beforeOcc = await tableCounts(client);
    let occRejected = false, occCode = '';
    try { await safety.assertNamespaceUnused(client, ident, { runTag }); } catch (e) { occRejected = true; occCode = e.code; }
    const afterOcc = await tableCounts(client);
    const occUnchanged = JSON.stringify(beforeOcc) === JSON.stringify(afterOcc);
    await client.query('DELETE FROM public.employee WHERE id=$1', [occId]);
    const occPass = occRejected && occCode === 'TEST_NAMESPACE_COLLISION' && occUnchanged;
    report.rejectCases.push({ id: 'occupied_namespace', rejected: occRejected, code: occCode, beforeWrite: true, tableCountsUnchanged: occUnchanged, pass: occPass });
    if (!occPass) report.allPass = false;

    // 4) FIX02: real process interruption/recovery tests were moved to
    // fix03-interruption-recovery-tests.cjs (forced child termination, real
    // recovery, cleanup failure rollback, concurrent/repeated recovery).
    // The previous IPC "SIMULATE_INTERRUPT" call was NOT a real signal test
    // and is intentionally removed.
    report.interruptionRecovery = { delegatedTo: 'fix03-interruption-recovery-tests.cjs', ipcSimulationRemoved: true };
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
