'use strict';

/**
 * FIX06-ACCEPTANCE-03: isolated real PostgreSQL verification.
 *
 * Focus:
 *   - database unavailable / isConnected=false => all formal hazard write paths fail-closed
 *   - pool.connect missing or rejecting => all formal writes fail-closed and temp files cleaned
 *   - BEGIN / version INSERT / Outbox INSERT / COMMIT failures => full rollback
 *   - attachment upload BEGIN/COMMIT failure => atomic rollback + temp file cleanup
 *   - normal DB paths keep versions/actors/outbox; risk generate and inspection bridge stay consistent
 *
 * Safety:
 *   - DB_NAME must match ^test_hse_fix06_acc03
 *   - non-default explicit port, localhost only, never production database
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const DB_HOST = process.env.DB_HOST || '127.0.0.1';
const DB_PORT = Number(process.env.DB_PORT || 0);
const DB_USER = process.env.DB_USER || 'postgres';
const DB_NAME = process.env.DB_NAME || '';
const OUT = process.env.ACC_OUT || '';
const PREFIX = `FIX06-ACC03:${Date.now()}`;
const RUN = crypto.randomBytes(4).toString('hex');

function assertSafeEnv() {
  if (!/^test_hse_fix06_acc03_[A-Za-z0-9_]+$/.test(DB_NAME || '')) {
    throw new Error(`Refusing non-acc03 isolated test database: ${DB_NAME || '(empty)'}`);
  }
  if (!Number.isInteger(DB_PORT) || DB_PORT === 5432 || DB_PORT < 1024) {
    throw new Error(`Explicit isolated DB port required, got: ${DB_PORT}`);
  }
  if (!/^(127\.0\.0\.1|localhost)$/.test(DB_HOST)) {
    throw new Error(`Localhost isolated host required, got: ${DB_HOST}`);
  }
}
assertSafeEnv();

const dbModule = require('../config/db');
const { pool, isConnected, testConnection } = dbModule;
const hazardService = require('../services/hazardService');
const riskControlService = require('../services/riskControlService');
const ops = require('../services/mobileV1OpsService');
const bridgeService = require('../services/inspectionHazardBridgeService');

const checks = [];
function check(name, ok, detail) {
  checks.push({ name, ok: Boolean(ok), detail });
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail !== undefined ? ' :: ' + JSON.stringify(detail) : ''}`);
}

const pcReq = (id, realName) => ({
  user: { id, username: `pc_user_${id}`, realName, role: 'admin' },
  ip: '127.0.0.1',
});
const PC_CREATE = pcReq(9301, 'Acc03 Creator');
const PC_EDIT = pcReq(9302, 'Acc03 Editor');
const PC_ATTACH = pcReq(9311, 'Acc03 Uploader');
const PC_DEL_ATTACH = pcReq(9312, 'Acc03 Deleter');
const RISK_USER = { id: 9320, username: 'acc03_risk', realName: 'Acc03 Risk Actor', role: 'admin' };
const BRIDGE_USER = { id: 9330, username: 'acc03_bridge', realName: 'Acc03 Bridge Actor', role: 'admin' };

const uploadsDir = path.resolve(__dirname, '..', 'uploads', 'documents');
fs.mkdirSync(uploadsDir, { recursive: true });
const tempFiles = [];
function makeUploadReq(user, body = {}) {
  const filename = `acc03_${RUN}_${crypto.randomBytes(4).toString('hex')}.txt`;
  const full = path.join(uploadsDir, filename);
  fs.writeFileSync(full, `FIX06-ACC03 attachment test ${RUN}\n`, 'utf8');
  tempFiles.push(full);
  return {
    req: {
      user,
      body,
      file: { filename, path: full, originalname: 'acc03-test.txt', size: fs.statSync(full).size },
    },
    full,
  };
}

async function versionRows(id) {
  const r = await pool.query(
    'SELECT id, hazard_id, version, change_type, change_summary, changed_by FROM public.hazard_versions WHERE hazard_id=$1 ORDER BY id',
    [id]
  );
  return r.rows;
}
const vList = (rows) => rows.map((r) => r.version);
const vTypes = (rows) => rows.map((r) => r.change_type);
const vActors = (rows) => rows.map((r) => r.changed_by);

async function dbCounts() {
  const r = await pool.query(`
    SELECT
      (SELECT count(*)::int FROM public.hazards) AS hazards,
      (SELECT count(*)::int FROM public.hazard_versions) AS versions,
      (SELECT count(*)::int FROM public.pg_sync_outbox) AS outbox,
      (SELECT count(*)::int FROM public.hazard_attachments) AS attachments,
      (SELECT count(*)::int FROM public.sys_operation_log) AS logs`);
  return r.rows[0];
}

async function createHazard(label, req = PC_CREATE, extra = {}) {
  const res = await hazardService.create({
    description: `${PREFIX} ${label}`,
    location: 'Acc03 isolated test location',
    checker: 'Acc03 Checker',
    deadlineDays: 30,
    changedBy: 'FORGED_CLIENT_ACTOR',
    changed_by: 'FORGED_CLIENT_ACTOR',
    ...extra,
  }, req);
  if (!res || !res.payload || res.payload.id == null) {
    throw new Error(`createHazard failed: ${JSON.stringify(res)}`);
  }
  return Number(res.payload.id);
}

async function outcome(fn) {
  try {
    const r = await fn();
    if (r && r.__t === 'json' && r.error) {
      return { rejected: true, kind: 'descriptor', code: r.error.code, message: r.error.message };
    }
    if (r && r.ok === false) {
      return { rejected: true, kind: 'httpFail', code: r.code, message: r.message };
    }
    return { rejected: false, kind: 'success', result: r };
  } catch (e) {
    return { rejected: true, kind: 'throw', code: e && e.code ? e.code : null, message: e && e.message ? e.message : String(e) };
  }
}

function reloadServicesWithDisconnectedDb() {
  const dbPath = require.resolve('../config/db');
  const hitDb = require(dbPath);
  const orig = hitDb.isConnected;
  hitDb.isConnected = () => false;
  const paths = ['../services/hazardService', '../services/riskControlService'].map((p) => require.resolve(p));
  for (const p of paths) delete require.cache[p];
  const hz = require('../services/hazardService');
  const rc = require('../services/riskControlService');
  return {
    hz,
    rc,
    restore() {
      hitDb.isConnected = orig;
      for (const p of paths) delete require.cache[p];
    },
  };
}

async function withConnectProxy(stage, fn) {
  const origConnect = pool.connect;
  const fail = (name) => {
    const e = new Error(`acc03 simulated ${name} failure`);
    e.code = `ACC03_SIM_${name}`;
    return e;
  };
  pool.connect = async function patchedConnect(...args) {
    const client = await origConnect.apply(this, args);
    return {
      query: async (sql, params) => {
        const text = String(sql || '').trim();
        if (stage === 'BEGIN' && /^BEGIN$/i.test(text)) throw fail('BEGIN');
        if (stage === 'COMMIT' && /^COMMIT$/i.test(text)) throw fail('COMMIT');
        if (stage === 'VERSION_INSERT' && /INSERT\s+INTO\s+(?:public\.)?hazard_versions/i.test(text)) throw fail('VERSION_INSERT');
        return client.query(sql, params);
      },
      release: (...releaseArgs) => client.release(...releaseArgs),
    };
  };
  try {
    return await fn();
  } finally {
    pool.connect = origConnect;
  }
}

async function installOutboxFailTrigger() {
  await pool.query(`CREATE OR REPLACE FUNCTION public.acc03_fail_outbox() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      RAISE EXCEPTION 'acc03 simulated pg_sync_outbox failure' USING ERRCODE = 'P0001';
    END $$`);
  await pool.query('DROP TRIGGER IF EXISTS trg_acc03_fail_outbox ON public.pg_sync_outbox');
  await pool.query('CREATE TRIGGER trg_acc03_fail_outbox BEFORE INSERT ON public.pg_sync_outbox FOR EACH ROW EXECUTE FUNCTION public.acc03_fail_outbox()');
}
async function clearOutboxFailTrigger() {
  await pool.query('DROP TRIGGER IF EXISTS trg_acc03_fail_outbox ON public.pg_sync_outbox').catch(() => {});
  await pool.query('DROP FUNCTION IF EXISTS public.acc03_fail_outbox()').catch(() => {});
}

// ============ 1. isConnected=false: all formal writes fail-closed ============
async function suiteDatabaseUnavailable() {
  const h = await createHazard('isConnected false baseline');
  const before = await dbCounts();
  const beforeRow = (await pool.query('SELECT description, is_deleted FROM public.hazards WHERE id=$1', [h])).rows[0];
  const reloaded = reloadServicesWithDisconnectedDb();
  const results = {};
  const { req: upReq, full: upFile } = makeUploadReq(PC_ATTACH.user, { uploaded_by: 'FORGED', changed_by: 'FORGED' });
  const { req: delReq } = makeUploadReq(PC_DEL_ATTACH.user, { changed_by: 'FORGED' });
  // deleteAttachment does not consume a file; remove its temp file now.
  try { fs.unlinkSync(delReq.file.path); } catch (_e) { /* ignore */ }
  try {
    results.create = await outcome(() => reloaded.hz.create({ description: `${PREFIX} MUST_NOT_EXIST_DISCONNECTED` }, PC_CREATE));
    results.update = await outcome(() => reloaded.hz.update({ id: String(h) }, { description: `${PREFIX} MUST_NOT_UPDATE` }, PC_EDIT));
    results.remove = await outcome(() => reloaded.hz.remove({ id: String(h) }, PC_EDIT));
    results.uploadAttachment = await outcome(() => reloaded.hz.uploadAttachment(upReq, { id: String(h) }));
    results.deleteAttachment = await outcome(() => reloaded.hz.deleteAttachment({ id: String(h), aid: '1' }, delReq));
    results.riskGenerate = await outcome(() => reloaded.rc.generateHazard({ id: '1' }, { description: `${PREFIX} MUST_NOT_RISK` }, RISK_USER));
  } finally {
    reloaded.restore();
  }
  const after = await dbCounts();
  const afterRow = (await pool.query('SELECT description, is_deleted FROM public.hazards WHERE id=$1', [h])).rows[0];
  const markerRows = (await pool.query("SELECT count(*)::int AS n FROM public.hazards WHERE description LIKE $1", [`${PREFIX} MUST_NOT_%`])).rows[0].n;
  const fileCleaned = !fs.existsSync(upFile);
  if (!fileCleaned) { try { fs.unlinkSync(upFile); } catch (_e) { /* ignore */ } }
  const allRejected = Object.values(results).every((x) => x.rejected && (x.code === -1 || x.code === 'DB_UNAVAILABLE') && /DB_UNAVAILABLE/.test(x.message || ''));
  check('isconnected_false_rejects_all_formal_writes_no_memory_success',
    allRejected && fileCleaned && markerRows === 0
      && after.hazards === before.hazards && after.versions === before.versions
      && after.outbox === before.outbox && after.attachments === before.attachments
      && afterRow.description === beforeRow.description && afterRow.is_deleted === beforeRow.is_deleted,
    { results, countsBefore: before, countsAfter: after, markerRows, fileCleaned, rowUnchanged: afterRow.description === beforeRow.description });
}

// ============ 2. pool.connect missing / rejecting ============
async function suiteConnectFailures() {
  const h = await createHazard('connect failure baseline');
  const { req: okUpReq, full: okUpFile } = makeUploadReq(PC_ATTACH.user, {});
  const okUp = await hazardService.uploadAttachment(okUpReq, { id: String(h) });
  const aid = okUp && okUp.payload ? okUp.payload.id : null;
  try { fs.unlinkSync(okUpFile); } catch (_e) { /* ignore */ }
  const before = await dbCounts();

  for (const mode of ['missing', 'reject']) {
    const origConnect = pool.connect;
    const { req: upReq, full: upFile } = makeUploadReq(PC_ATTACH.user, {});
    const { req: delReq } = makeUploadReq(PC_DEL_ATTACH.user, {});
    try { fs.unlinkSync(delReq.file.path); } catch (_e) { /* ignore */ }
    const results = {};
    try {
      if (mode === 'missing') pool.connect = undefined;
      else pool.connect = function rejectingConnect(cb) {
        const e = new Error('acc03 simulated connect failure');
        if (typeof cb === 'function') { setImmediate(() => cb(e)); return; }
        return Promise.reject(e);
      };
      results.create = await outcome(() => hazardService.create({ description: `${PREFIX} MUST_NOT_CONNECT_CREATE` }, PC_CREATE));
      results.update = await outcome(() => hazardService.update({ id: String(h) }, { description: `${PREFIX} MUST_NOT_CONNECT_UPDATE` }, PC_EDIT));
      results.remove = await outcome(() => hazardService.remove({ id: String(h) }, PC_EDIT));
      results.uploadAttachment = await outcome(() => hazardService.uploadAttachment(upReq, { id: String(h) }));
      results.deleteAttachment = await outcome(() => hazardService.deleteAttachment({ id: String(h), aid: String(aid) }, PC_DEL_ATTACH));
      results.riskGenerate = await outcome(() => riskControlService.generateHazard({ id: '1' }, { description: `${PREFIX} MUST_NOT_CONNECT_RISK` }, RISK_USER));
    } finally {
      pool.connect = origConnect;
    }
    const after = await dbCounts();
    const att = (await pool.query('SELECT is_deleted FROM public.hazard_attachments WHERE id=$1', [aid])).rows[0];
    const fileCleaned = !fs.existsSync(upFile);
    if (!fileCleaned) { try { fs.unlinkSync(upFile); } catch (_e) { /* ignore */ } }
    const allRejected = Object.values(results).every((x) => x.rejected && x.code === 'DB_TRANSACTION_REQUIRED');
    check(`pool_connect_${mode}_rejects_all_formal_writes_fail_closed`,
      allRejected && fileCleaned && att && att.is_deleted === false
        && after.hazards === before.hazards && after.versions === before.versions
        && after.outbox === before.outbox && after.attachments === before.attachments,
      { mode, results, countsBefore: before, countsAfter: after, fileCleaned, attachmentDeleted: att && att.is_deleted });
  }
}

// ============ 3. Transaction stage failures ============
async function suiteTransactionStages() {
  for (const stage of ['BEGIN', 'VERSION_INSERT', 'COMMIT']) {
    const before = await dbCounts();
    const desc = `${PREFIX} STAGE_FAIL_${stage}`;
    const res = await withConnectProxy(stage, () => outcome(() => hazardService.create({ description: desc, location: 'x', checker: 'x' }, PC_CREATE)));
    const after = await dbCounts();
    const rows = (await pool.query('SELECT count(*)::int AS n FROM public.hazards WHERE description=$1', [desc])).rows[0].n;
    check(`tx_${stage.toLowerCase()}_failure_rolls_back_create`,
      res.rejected && res.code === `ACC03_SIM_${stage}` && rows === 0
        && after.hazards === before.hazards && after.versions === before.versions && after.outbox === before.outbox,
      { stage, result: res, rowsByDesc: rows, countsBefore: before, countsAfter: after });
  }

  // Real PostgreSQL trigger on pg_sync_outbox: failure happens inside the CTE after hazards row is inserted.
  const beforeOutboxFail = await dbCounts();
  const desc = `${PREFIX} STAGE_FAIL_OUTBOX_TRIGGER`;
  let outboxRes;
  await installOutboxFailTrigger();
  try {
    outboxRes = await outcome(() => hazardService.create({ description: desc, location: 'x', checker: 'x' }, PC_CREATE));
  } finally {
    await clearOutboxFailTrigger();
  }
  const afterOutboxFail = await dbCounts();
  const rows = (await pool.query('SELECT count(*)::int AS n FROM public.hazards WHERE description=$1', [desc])).rows[0].n;
  check('tx_outbox_insert_failure_rolls_back_create',
    outboxRes.rejected && outboxRes.code === 'P0001' && rows === 0
      && afterOutboxFail.hazards === beforeOutboxFail.hazards
      && afterOutboxFail.versions === beforeOutboxFail.versions
      && afterOutboxFail.outbox === beforeOutboxFail.outbox,
    { result: outboxRes, rowsByDesc: rows, countsBefore: beforeOutboxFail, countsAfter: afterOutboxFail });

  // Attachment upload BEGIN / COMMIT failures: no attachment row, no version row, temp file cleaned.
  const ha = await createHazard('upload tx stage failure baseline');
  for (const stage of ['BEGIN', 'COMMIT']) {
    const beforeA = await dbCounts();
    const { req: upReq, full: upFile } = makeUploadReq(PC_ATTACH.user, {});
    const upRes = await withConnectProxy(stage, () => outcome(() => hazardService.uploadAttachment(upReq, { id: String(ha) })));
    const afterA = await dbCounts();
    const fileCleaned = !fs.existsSync(upFile);
    if (!fileCleaned) { try { fs.unlinkSync(upFile); } catch (_e) { /* ignore */ } }
    check(`upload_tx_${stage.toLowerCase()}_failure_rolls_back_and_cleans_file`,
      upRes.rejected && upRes.code === `ACC03_SIM_${stage}` && fileCleaned
        && afterA.attachments === beforeA.attachments && afterA.versions === beforeA.versions && afterA.hazards === beforeA.hazards,
      { stage, result: upRes, fileCleaned, countsBefore: beforeA, countsAfter: afterA });
  }
}

// ============ 4. Normal database behavior remains complete ============
async function suiteNormalPaths() {
  const h = await createHazard('normal paths');
  const u1 = await hazardService.update({ id: String(h) }, { description: `${PREFIX} normal edit 1` }, PC_EDIT);
  const u2 = await hazardService.update({ id: String(h) }, { remark: 'normal edit 2' }, PC_EDIT);
  const { req: upReq, full: upFile } = makeUploadReq(PC_ATTACH.user, { uploaded_by: 'FORGED_CLIENT', changed_by: 'FORGED_CLIENT' });
  const up = await hazardService.uploadAttachment(upReq, { id: String(h) });
  const aid = up && up.payload ? up.payload.id : null;
  const { req: delReq } = makeUploadReq(PC_DEL_ATTACH.user, {});
  try { fs.unlinkSync(delReq.file.path); } catch (_e) { /* ignore */ }
  const delAtt = await hazardService.deleteAttachment({ id: String(h), aid: String(aid) }, delReq);
  const rem = await hazardService.remove({ id: String(h) }, PC_EDIT);
  const v = await versionRows(h);
  const att = (await pool.query('SELECT id, uploaded_by, is_deleted FROM public.hazard_attachments WHERE id=$1', [aid])).rows[0];
  const row = (await pool.query('SELECT is_deleted FROM public.hazards WHERE id=$1', [h])).rows[0];
  try { fs.unlinkSync(upFile); } catch (_e) { /* ignore */ }
  check('normal_db_create_edit_upload_delete_versions_and_actors',
    !u1.error && !u2.error && !up.error && !delAtt.error && !rem.error
      && row && row.is_deleted === true && att && att.is_deleted === true && att.uploaded_by === 'Acc03 Uploader'
      && JSON.stringify(vList(v)) === JSON.stringify(['1.0', '1.1', '1.2', '1.3', '1.4', '1.5'])
      && JSON.stringify(vTypes(v)) === JSON.stringify(['create', 'update', 'update', 'create', 'delete', 'delete'])
      && JSON.stringify(vActors(v)) === JSON.stringify(['Acc03 Creator', 'Acc03 Editor', 'Acc03 Editor', 'Acc03 Uploader', 'Acc03 Deleter', 'Acc03 Editor'])
      && !vActors(v).some((x) => ['admin', 'unknown', 'system', 'FORGED_CLIENT_ACTOR'].includes(x)),
    { versions: vList(v), types: vTypes(v), actors: vActors(v), attachment: att, hazardDeleted: row && row.is_deleted });
}

async function suiteRiskAndBridgeAndConcurrency() {
  // Risk point -> formal hazard
  const riskIns = await pool.query(
    "INSERT INTO public.risk_sources (name, level, measures, is_deleted) VALUES ($1, '三级', 'acc03 measure', false) RETURNING id",
    [`${PREFIX} risk`]
  );
  const riskId = riskIns.rows[0].id;
  const riskRes = await riskControlService.generateHazard({ id: String(riskId) }, { description: `${PREFIX} risk generated`, changedBy: 'FORGED' }, RISK_USER);
  const riskHazardId = riskRes && riskRes.payload ? Number(riskRes.payload.id) : null;
  const rv = riskHazardId ? await versionRows(riskHazardId) : [];
  check('risk_generate_hazard_still_uses_version_allocator_and_real_actor',
    !riskRes.error && Boolean(riskHazardId) && rv.length === 1 && rv[0].version === '1.0' && rv[0].changed_by === 'Acc03 Risk Actor',
    { riskId, hazardId: riskHazardId, versions: vList(rv), actors: vActors(rv) });

  // Inspection hazard bridge -> formal hazard
  const ir = await pool.query(
    `INSERT INTO public.inspection_record (task_id, employee_id, inspection_time, item_name, result)
     VALUES ($1, 1, CURRENT_TIMESTAMP, $2, 'fail') RETURNING id`,
    [930000 + parseInt(RUN.slice(0, 4), 16) % 10000, `${PREFIX} inspection item`]
  );
  const inspectionId = Number(ir.rows[0].id);
  const taskId = (await pool.query('SELECT task_id FROM public.inspection_record WHERE id=$1', [inspectionId])).rows[0].task_id;
  const hr = await pool.query(
    `INSERT INTO public.hazard_record
       (hazard_code, task_id, record_id, employee_id, department_id, hazard_category, description,
        responsible_id, deadline_date, status)
     VALUES ($1, $2, $3, 1, 1, 'acc03', $4, 1, CURRENT_DATE + 7, 'open') RETURNING id`,
    [`ACC03-${RUN}`, taskId, inspectionId, `${PREFIX} bridge hazard description`]
  );
  const hazardRecordId = Number(hr.rows[0].id);
  const linked = await bridgeService.linkFormalHazard(hazardRecordId, { user: BRIDGE_USER, ip: '127.0.0.1' });
  const linkedId = linked && linked.data && linked.data.formalHazard ? Number(linked.data.formalHazard.id) : null;
  const bv = linkedId ? await versionRows(linkedId) : [];
  const hRow = linkedId ? (await pool.query('SELECT id, hazard_record_id, inspection_record_id, hazard_source, description FROM public.hazards WHERE id=$1', [linkedId])).rows[0] : null;
  const linkedAgain = await bridgeService.linkFormalHazard(hazardRecordId, { user: BRIDGE_USER, ip: '127.0.0.1' });
  const countLinked = (await pool.query('SELECT count(*)::int AS n FROM public.hazards WHERE hazard_record_id=$1 AND is_deleted=false', [hazardRecordId])).rows[0].n;
  check('inspection_bridge_link_still_creates_version_real_actor_and_is_idempotent',
    linked && linked.ok === true && Boolean(linkedId) && hRow && Number(hRow.hazard_record_id) === hazardRecordId && Number(hRow.inspection_record_id) === inspectionId
      && bv.length === 1 && bv[0].version === '1.0' && bv[0].changed_by === 'Acc03 Bridge Actor'
      && linkedAgain && linkedAgain.ok === true && linkedAgain.alreadyLinked === true && countLinked === 1,
    { link: linked && { ok: linked.ok, alreadyLinked: linked.alreadyLinked, hazardId: linkedId }, versions: vList(bv), actors: vActors(bv), hazard: hRow, linkedAgain: linkedAgain && { ok: linkedAgain.ok, alreadyLinked: linkedAgain.alreadyLinked }, countLinked });

  // Concurrent writes on same hazard -> no duplicate/regressed version
  const hc = await createHazard('acc03 concurrency');
  const outcomes = await Promise.allSettled([
    hazardService.update({ id: String(hc) }, { description: `${PREFIX} concurrent 1` }, PC_EDIT),
    hazardService.update({ id: String(hc) }, { remark: 'concurrent 2' }, PC_EDIT),
    hazardService.update({ id: String(hc) }, { location: 'concurrent 3' }, PC_EDIT),
    ops.assignHazard(pool, { userId: 301, employeeId: 1, role: 'admin', username: 'acc03_mobile', employeeName: 'Acc03 Mobile Actor' }, { record_id: String(hc), assignee_id: '1' }),
  ]);
  const okCount = outcomes.filter((x) => x.status === 'fulfilled' && !(x.value && x.value.error) && !(x.value && x.value.ok === false)).length;
  const cv = await versionRows(hc);
  check('concurrent_writes_no_duplicate_or_regression',
    okCount === 4 && cv.length === 5 && new Set(vList(cv)).size === 5 && JSON.stringify(vList(cv)) === JSON.stringify(['1.0', '1.1', '1.2', '1.3', '1.4']),
    { okCount, versions: vList(cv), types: vTypes(cv), actors: vActors(cv) });
}

async function suiteActorFailClosed() {
  const before = await dbCounts();
  const missing = await outcome(() => hazardService.create({
    description: `${PREFIX} MUST_NOT_MISSING_ACTOR`,
    changedBy: 'admin',
    changed_by: 'admin',
    createdBy: 'admin',
    uploaded_by: 'admin',
  }, { user: null, body: { changedBy: 'admin', uploaded_by: 'admin' } }));
  const { req: badUp, full: badUpFile } = makeUploadReq({ id: 1, username: '', realName: '', role: 'admin' }, { uploaded_by: 'admin', changed_by: 'admin' });
  const badUpRes = await outcome(() => hazardService.uploadAttachment(badUp, { id: '1' }));
  const { req: forgedUp, full: forgedUpFile } = makeUploadReq(PC_ATTACH.user, { uploaded_by: 'admin', changed_by: 'admin' });
  // Use a valid hazard only if forged upload is expected to proceed; create one first for this test.
  const h = await createHazard('actor baseline', PC_CREATE);
  const forgedUpRes = await hazardService.uploadAttachment(forgedUp, { id: String(h) });
  const forgedAtt = forgedUpRes && forgedUpRes.payload ? (await pool.query('SELECT uploaded_by FROM public.hazard_attachments WHERE id=$1', [forgedUpRes.payload.id])).rows[0] : null;
  try { fs.unlinkSync(forgedUpFile); } catch (_e) { /* ignore */ }
  const fileCleaned = !fs.existsSync(badUpFile);
  if (!fileCleaned) { try { fs.unlinkSync(badUpFile); } catch (_e) { /* ignore */ } }
  const after = await dbCounts();
  const forgedOnlyRows = (await pool.query('SELECT count(*)::int AS n FROM public.hazards WHERE description=$1', [`${PREFIX} MUST_NOT_MISSING_ACTOR`])).rows[0].n;
  // before includes counts prior to baseline hazard; after adds exactly one baseline hazard/version/outbox + one attachment/version.
  check('missing_actor_rejected_and_forged_body_actor_ignored',
    missing.rejected && missing.code === -3 && forgedOnlyRows === 0 && badUpRes.rejected && fileCleaned
      && forgedAtt && forgedAtt.uploaded_by === 'Acc03 Uploader'
      && after.hazards === before.hazards + 1 && after.attachments === before.attachments + 1,
    { missing, forgedOnlyRows, badUpload: badUpRes, fileCleaned, forgedUploadedBy: forgedAtt && forgedAtt.uploaded_by, countsBefore: before, countsAfter: after });
}

async function main() {
  const out = { startedAt: new Date().toISOString(), host: DB_HOST, port: DB_PORT, database: DB_NAME, checks: [] };
  await testConnection();
  const conn = await pool.query('SELECT current_database() AS db, inet_server_port() AS port, current_user AS usr, version() AS version');
  if (conn.rows[0].db !== DB_NAME || Number(conn.rows[0].port) !== DB_PORT) {
    throw new Error(`Unexpected DB target: ${JSON.stringify(conn.rows[0])}`);
  }
  if (!isConnected()) throw new Error('isConnected() is false after successful testConnection');
  try {
    await suiteDatabaseUnavailable();
    await suiteConnectFailures();
    await suiteTransactionStages();
    await suiteNormalPaths();
    await suiteRiskAndBridgeAndConcurrency();
    await suiteActorFailClosed();
  } finally {
    await clearOutboxFailTrigger();
    for (const f of tempFiles) { try { fs.unlinkSync(f); } catch (_e) { /* ignore */ } }
  }
  out.finishedAt = new Date().toISOString();
  out.connection = conn.rows[0];
  out.checks = checks;
  out.allPass = checks.length > 0 && checks.every((c) => c.ok);
  if (OUT) {
    fs.mkdirSync(path.dirname(path.resolve(OUT)), { recursive: true });
    fs.writeFileSync(path.resolve(OUT), JSON.stringify(out, null, 2) + '\n', 'utf8');
  }
  console.log(`SUMMARY allPass=${out.allPass} checks=${checks.length}`);
  if (!out.allPass) process.exitCode = 1;
}

main().catch((e) => { console.error('FATAL', e && (e.stack || e.message)); process.exit(1); }).finally(async () => {
  try { await pool.end(); } catch (_e) { /* ignore */ }
});
