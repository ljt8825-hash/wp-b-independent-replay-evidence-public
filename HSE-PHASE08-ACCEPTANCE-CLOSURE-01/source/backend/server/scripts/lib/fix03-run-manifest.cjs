'use strict';

/**
 * FIX03-ACCEPTANCE-FIX03 WP-A/WP-B: persistent run manifests, durable atomic
 * writes, proof-based crash recovery and truthful aggregate status.
 *
 * Safety invariants:
 * - A manifest is written durably (fsync temp file -> atomic rename -> fsync
 *   parent directory where supported) before/after captured records. On
 *   Windows, directory fsync is unsupported by Node and is explicitly
 *   reported as unsupported rather than being treated as proven durability.
 * - Transactional seeders persist IDs + immutable proofs BEFORE COMMIT, so a
 *   crash after COMMIT but before any post-commit manifest write is still
 *   recoverable. If a committed row is missing from the manifest, cleanup can
 *   discover it only through unique run-scoped ownership proofs.
 * - Recovery ALWAYS re-validates schema and live PostgreSQL identity before
 *   any DELETE. Only rows whose captured ID AND immutable run proof match are
 *   deleted. Rows that cannot be proven are preserved and reported as
 *   preservedUncertain; they are never auto-deleted.
 * - Any manifest requiring manual review never yields allOk=true and never
 *   yields exit code 0.
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const safety = require('./fix03-test-safety.cjs');

const MANIFEST_SCHEMA_VERSION = 'HSE-FIX03-ACCEPTANCE-FIX04-RUN-MANIFEST-1.2.0';
const LEGACY_FIX03_SCHEMA_VERSION = 'HSE-FIX03-ACCEPTANCE-FIX03-RUN-MANIFEST-1.1.0';
const LEGACY_FIX02_SCHEMA_VERSION = 'HSE-FIX03-ACCEPTANCE-FIX02-RUN-MANIFEST-1.0.0';
const SUPPORTED_MANIFEST_SCHEMA_VERSIONS = Object.freeze([
  LEGACY_FIX02_SCHEMA_VERSION,
  LEGACY_FIX03_SCHEMA_VERSION,
  MANIFEST_SCHEMA_VERSION,
]);
const MANIFEST_STATUSES = Object.freeze(['active', 'pending_commit', 'cleaned', 'recovered', 'manual_review']);
const TERMINAL_STATUSES = Object.freeze(['cleaned', 'recovered', 'manual_review']);
const RECORD_KINDS = Object.freeze(['employee', 'user', 'binding', 'hazard', 'patrol', 'attachment', 'loginAttempt', 'outbox', 'version', 'audit']);
const OVERALL_STATUS = Object.freeze({
  ALL_AUTO_SUCCESS: 'all_auto_success',
  MANUAL_REVIEW_REQUIRED: 'manual_review_required',
  RECOVERY_FAILED: 'recovery_failed',
  INPUT_OR_IDENTITY_ERROR: 'input_or_identity_error',
  LOCK_BUSY_RETRY_REQUIRED: 'lock_busy_retry_required',
});
const RECOVERY_EXIT_CODES = Object.freeze({
  [OVERALL_STATUS.ALL_AUTO_SUCCESS]: 0,
  [OVERALL_STATUS.RECOVERY_FAILED]: 1,
  [OVERALL_STATUS.INPUT_OR_IDENTITY_ERROR]: 2,
  [OVERALL_STATUS.MANUAL_REVIEW_REQUIRED]: 3,
  [OVERALL_STATUS.LOCK_BUSY_RETRY_REQUIRED]: 4,
});
const EMPTY_RECORDS = () => ({ employee: [], user: [], binding: [], hazard: [], patrol: [], attachment: [], loginAttempt: [], outbox: [], version: [], audit: [] });

function nowIso() { return new Date().toISOString(); }

function manifestError(code, message, cause) {
  const err = new Error(message);
  err.code = code;
  if (cause) {
    err.causeCode = cause.code || null;
    err.originalMessage = cause.message || String(cause);
  }
  return err;
}

function assertManifest(condition, code, message, cause) {
  if (!condition) throw manifestError(code, message, cause);
}

function resolveManifestDir(serverDir) {
  return process.env.FIX03_MANIFEST_DIR || path.resolve(serverDir || path.join(__dirname, '..', '..'), '..', '..', 'run-manifests');
}

function manifestFilePath(dir, runTag) {
  if (!/^[A-Za-z0-9_.-]+$/.test(String(runTag || ''))) throw manifestError('MANIFEST_INVALID_RUN_TAG', 'invalid runTag for manifest path');
  return path.join(dir, `${runTag}.json`);
}

function isPlainObject(v) { return !!v && typeof v === 'object' && !Array.isArray(v); }

function validateManifest(manifest, options = {}) {
  assertManifest(isPlainObject(manifest), 'MANIFEST_SCHEMA_INVALID', 'manifest must be a JSON object');
  assertManifest(SUPPORTED_MANIFEST_SCHEMA_VERSIONS.includes(manifest.schemaVersion), 'MANIFEST_SCHEMA_VERSION_UNSUPPORTED', `unsupported manifest schemaVersion: ${manifest.schemaVersion}`);
  assertManifest(typeof manifest.runTag === 'string' && /^[A-Za-z0-9_.-]+$/.test(manifest.runTag), 'MANIFEST_SCHEMA_INVALID', 'manifest.runTag missing or invalid');
  if (options.expectedRunTag) {
    assertManifest(manifest.runTag === options.expectedRunTag, 'MANIFEST_RUN_TAG_MISMATCH', `manifest runTag ${manifest.runTag} does not match file ${options.expectedRunTag}`);
  }
  assertManifest(MANIFEST_STATUSES.includes(manifest.status), 'MANIFEST_SCHEMA_INVALID', `manifest.status invalid: ${manifest.status}`);
  assertManifest(isPlainObject(manifest.database), 'MANIFEST_SCHEMA_INVALID', 'manifest.database missing');
  assertManifest(typeof manifest.database.host === 'string' && manifest.database.host.length > 0, 'MANIFEST_SCHEMA_INVALID', 'manifest.database.host missing');
  assertManifest(Number.isInteger(Number(manifest.database.port)), 'MANIFEST_SCHEMA_INVALID', 'manifest.database.port invalid');
  assertManifest(typeof manifest.database.user === 'string' && manifest.database.user.length > 0, 'MANIFEST_SCHEMA_INVALID', 'manifest.database.user missing');
  assertManifest(typeof manifest.database.database === 'string' && manifest.database.database.length > 0, 'MANIFEST_SCHEMA_INVALID', 'manifest.database.database missing');
  assertManifest(typeof manifest.appid === 'string' && manifest.appid.length > 0, 'MANIFEST_SCHEMA_INVALID', 'manifest.appid missing');
  for (const key of ['phones', 'employeeCodes', 'openids']) {
    assertManifest(Array.isArray(manifest[key]) && manifest[key].length > 0 && manifest[key].every((x) => typeof x === 'string' && x.length > 0), 'MANIFEST_SCHEMA_INVALID', `manifest.${key} must be a non-empty string array`);
  }
  assertManifest(isPlainObject(manifest.records), 'MANIFEST_SCHEMA_INVALID', 'manifest.records missing');
  const legacyOptionalKinds = ['loginAttempt', 'outbox', 'version', 'audit'];
  for (const kind of RECORD_KINDS) {
    const arr = manifest.records[kind];
    if (arr === undefined && manifest.schemaVersion !== MANIFEST_SCHEMA_VERSION && legacyOptionalKinds.includes(kind)) continue;
    assertManifest(Array.isArray(arr), 'MANIFEST_SCHEMA_INVALID', `manifest.records.${kind} must be an array`);
    for (const rec of arr) {
      assertManifest(isPlainObject(rec), 'MANIFEST_SCHEMA_INVALID', `manifest.records.${kind} entry must be an object`);
      const id = Number(rec.id);
      assertManifest(Number.isFinite(id) && Number.isInteger(id) && id > 0, 'MANIFEST_SCHEMA_INVALID', `manifest.records.${kind} entry has invalid id`);
    }
  }
  assertManifest(manifest.attempts === undefined || (Number.isInteger(manifest.attempts) && manifest.attempts >= 0), 'MANIFEST_SCHEMA_INVALID', 'manifest.attempts invalid');
  assertManifest(manifest.cleanupHistory === undefined || Array.isArray(manifest.cleanupHistory), 'MANIFEST_SCHEMA_INVALID', 'manifest.cleanupHistory invalid');
  for (const legacy of ['employeeIds', 'userIds', 'bindingIds', 'hazardIds', 'patrolIds', 'attachmentIds', 'loginAttemptIds', 'outboxIds', 'versionIds', 'auditIds']) {
    assertManifest(manifest[legacy] === undefined || Array.isArray(manifest[legacy]), 'MANIFEST_SCHEMA_INVALID', `manifest.${legacy} invalid`);
  }
  const isFix04 = manifest.schemaVersion === MANIFEST_SCHEMA_VERSION;
  if (isFix04 || manifest.identityPairs !== undefined) {
    assertManifest(isPlainObject(manifest.identityPairs), 'MANIFEST_SCHEMA_INVALID', 'manifest.identityPairs missing or invalid');
    for (const key of ['employees', 'users', 'bindings']) {
      assertManifest(Array.isArray(manifest.identityPairs[key]), 'MANIFEST_SCHEMA_INVALID', `manifest.identityPairs.${key} must be an array`);
    }
    for (const p of manifest.identityPairs.employees) {
      assertManifest(isPlainObject(p) && typeof p.phone === 'string' && p.phone.length > 0 && typeof p.employeeCode === 'string' && p.employeeCode.length > 0, 'MANIFEST_SCHEMA_INVALID', 'manifest.identityPairs.employees entry invalid');
    }
    for (const p of manifest.identityPairs.users) {
      assertManifest(isPlainObject(p) && typeof p.username === 'string' && p.username.length > 0 && typeof p.phone === 'string' && p.phone.length > 0 && Number.isInteger(Number(p.employeeId)) && Number(p.employeeId) > 0, 'MANIFEST_SCHEMA_INVALID', 'manifest.identityPairs.users entry invalid');
    }
    for (const p of manifest.identityPairs.bindings) {
      assertManifest(isPlainObject(p) && typeof p.appid === 'string' && p.appid.length > 0 && typeof p.openid === 'string' && p.openid.length > 0 && Number.isInteger(Number(p.userId)) && Number(p.userId) > 0 && Number.isInteger(Number(p.employeeId)) && Number(p.employeeId) > 0, 'MANIFEST_SCHEMA_INVALID', 'manifest.identityPairs.bindings entry invalid');
    }
  }
  return manifest;
}

function createManifest({ runTag, db, appid, identities }) {
  const employees = [];
  const phones = Array.isArray(identities.phones) ? identities.phones : [];
  const employeeCodes = Array.isArray(identities.employeeCodes) ? identities.employeeCodes : [];
  for (let i = 0; i < Math.min(phones.length, employeeCodes.length); i += 1) {
    employees.push({ phone: phones[i], employeeCode: employeeCodes[i] });
  }
  const base = {
    schemaVersion: MANIFEST_SCHEMA_VERSION,
    runTag,
    createdAt: nowIso(),
    updatedAt: nowIso(),
    status: 'active',
    ownerPid: process.pid,
    database: { host: db.host, port: db.port, user: db.user, database: db.database },
    appid,
    phones: identities.phones,
    employeeCodes: identities.employeeCodes,
    openids: Object.values(identities.openids),
    identityPairs: { employees, users: [], bindings: [] },
    records: EMPTY_RECORDS(),
    // Legacy flat arrays are informational only; strict cleanup uses records
    // with proofs and run-scoped discovery. They are kept in sync for humans.
    employeeIds: [], userIds: [], bindingIds: [], hazardIds: [], patrolIds: [], attachmentIds: [],
    loginAttemptIds: [], outboxIds: [], versionIds: [], auditIds: [],
    attempts: 0,
    cleanupHistory: [],
  };
  return validateManifest(base);
}

function fsyncDirectory(dir, io, options = {}) {
  let dfd = null;
  try {
    dfd = io.openSync(dir, 'r');
    io.fsyncSync(dfd);
    io.closeSync(dfd);
    return { supported: true, synced: true, reason: null };
  } catch (e) {
    if (dfd !== null) { try { io.closeSync(dfd); } catch (_) {} }
    // Windows Node cannot fsync a directory handle (EPERM). Surface this as
    // unsupported capability; never claim directory-entry durability there.
    if ((io === fs || io.__wrapsRealFs === true || options.fsWrapsRealFs === true) && process.platform === 'win32' && ['EPERM', 'EACCES', 'EISDIR', 'EINVAL', 'ENOTSUP', 'EBADF'].includes(e && e.code)) {
      return { supported: false, synced: false, reason: 'windows_directory_fsync_unsupported', errorCode: e.code };
    }
    throw e;
  }
}

function writeManifestAtomic(file, manifest, options = {}) {
  validateManifest(manifest);
  manifest.updatedAt = nowIso();
  const io = options.fs || fs;
  const dir = path.dirname(file);
  const tmp = `${file}.${process.pid}.${Date.now()}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  const data = JSON.stringify(manifest, null, 2) + '\n';
  let fd = null;
  let stage = 'write';
  try {
    fd = io.openSync(tmp, 'wx', 0o600);
    io.writeFileSync(fd, data, 'utf8');
    stage = 'fsync_file';
    io.fsyncSync(fd);
    io.closeSync(fd);
    fd = null;
    stage = 'rename';
    io.renameSync(tmp, file);
    stage = 'fsync_dir';
    const dirFsync = fsyncDirectory(dir, io, options);
    return {
      file,
      directoryFsyncSupported: dirFsync.supported === true,
      directoryFsyncSynced: dirFsync.synced === true,
      directoryFsyncReason: dirFsync.reason || null,
      directoryFsyncErrorCode: dirFsync.errorCode || null,
      platform: process.platform,
    };
  } catch (e) {
    if (fd !== null) { try { io.closeSync(fd); } catch (_) {} }
    try { if (io.existsSync(tmp)) io.unlinkSync(tmp); } catch (_) {}
    if (e && typeof e.code === 'string' && e.code.startsWith('MANIFEST_')) throw e;
    const code = stage === 'write' ? 'MANIFEST_WRITE_FAILED'
      : stage === 'fsync_file' ? 'MANIFEST_FSYNC_FILE_FAILED'
        : stage === 'rename' ? 'MANIFEST_RENAME_FAILED' : 'MANIFEST_FSYNC_DIR_FAILED';
    throw manifestError(code, `durable manifest write failed at stage ${stage}: ${e && e.message || e}`, e);
  }
}

function readManifest(file) {
  let raw;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch (e) {
    throw manifestError('MANIFEST_READ_FAILED', `cannot read manifest ${file}: ${e.message}`, e);
  }
  let manifest;
  try {
    manifest = JSON.parse(raw);
  } catch (e) {
    throw manifestError('MANIFEST_JSON_INVALID', `manifest is not valid JSON (${file}): ${e.message}`, e);
  }
  const expectedRunTag = path.basename(file).endsWith('.json') ? path.basename(file, '.json') : null;
  return validateManifest(manifest, { expectedRunTag });
}

function addRecord(manifest, kind, record, legacyKey) {
  if (!manifest.records) manifest.records = EMPTY_RECORDS();
  if (!Array.isArray(manifest.records[kind])) manifest.records[kind] = [];
  if (manifest.identityPairs !== undefined) {
    if (!isPlainObject(manifest.identityPairs)) manifest.identityPairs = { employees: [], users: [], bindings: [] };
    for (const key of ['employees', 'users', 'bindings']) if (!Array.isArray(manifest.identityPairs[key])) manifest.identityPairs[key] = [];
  }
  const id = Number(record.id);
  if (!Number.isFinite(id)) throw new Error(`invalid ${kind} id: ${record.id}`);
  const normalized = { ...record, id };
  if (manifest.identityPairs !== undefined) {
    if (kind === 'employee' && typeof normalized.phone === 'string' && typeof normalized.employeeCode === 'string'
      && !manifest.identityPairs.employees.some((p) => p.phone === normalized.phone && p.employeeCode === normalized.employeeCode)) {
      manifest.identityPairs.employees.push({ phone: normalized.phone, employeeCode: normalized.employeeCode });
    }
    if (kind === 'user' && typeof normalized.username === 'string' && typeof normalized.phone === 'string' && Number.isInteger(Number(normalized.employeeId))
      && !manifest.identityPairs.users.some((p) => p.username === normalized.username && p.phone === normalized.phone && Number(p.employeeId) === Number(normalized.employeeId))) {
      manifest.identityPairs.users.push({ username: normalized.username, phone: normalized.phone, employeeId: Number(normalized.employeeId) });
    }
    if (kind === 'binding' && typeof normalized.appid === 'string' && typeof normalized.openid === 'string'
      && Number.isInteger(Number(normalized.userId)) && Number.isInteger(Number(normalized.employeeId))
      && !manifest.identityPairs.bindings.some((p) => p.appid === normalized.appid && p.openid === normalized.openid && Number(p.userId) === Number(normalized.userId) && Number(p.employeeId) === Number(normalized.employeeId))) {
      manifest.identityPairs.bindings.push({ appid: normalized.appid, openid: normalized.openid, userId: Number(normalized.userId), employeeId: Number(normalized.employeeId) });
    }
  }
  const existing = manifest.records[kind].find((x) => Number(x.id) === id);
  if (!existing) manifest.records[kind].push(normalized);
  if (legacyKey && Array.isArray(manifest[legacyKey]) && !manifest[legacyKey].includes(id)) manifest[legacyKey].push(id);
  return manifest;
}

function recordsOf(manifest, kind) {
  const arr = manifest && manifest.records && manifest.records[kind];
  return Array.isArray(arr) ? arr : [];
}

function inList(v, arr) { return arr.map(Number).includes(Number(v)); }

function mergeCandidates(manifestKindRecords, discoveredRows, toRecord, proofLabel) {
  const candidates = [];
  const added = [];
  const seen = new Set();
  for (const rec of manifestKindRecords) {
    candidates.push(rec);
    seen.add(Number(rec.id));
  }
  for (const row of discoveredRows) {
    const rec = toRecord(row);
    const id = Number(rec.id);
    if (!seen.has(id)) {
      candidates.push(rec);
      seen.add(id);
      added.push({ kind: proofLabel.kind, id, proof: proofLabel.proof });
    }
  }
  return { candidates, added };
}

function hasDelimitedToken(value, token) {
  if (typeof value !== 'string' || typeof token !== 'string' || !value || !token) return false;
  const escaped = token.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(^|[^A-Za-z0-9])${escaped}($|[^A-Za-z0-9])`).test(value);
}

function hasRunTagPathSegment(value, token) {
  if (typeof value !== 'string' || typeof token !== 'string' || !value || !token) return false;
  const escaped = token.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(^|/)${escaped}(/|$)`).test(value);
}

/**
 * FIX04: trusted run identity pairings.
 * For FIX04 manifests, identityPairs is authoritative and records are never
 * used to widen it. For legacy FIX02/FIX03 manifests (which predate the
 * identityPairs field) pairings are derived only from the manifest's own
 * captured records, never from independent flat arrays.
 */
function getTrustedPairs(manifest) {
  if (manifest.identityPairs !== undefined) {
    return {
      employees: manifest.identityPairs.employees.map((p) => ({ phone: p.phone, employeeCode: p.employeeCode })),
      users: manifest.identityPairs.users.map((p) => ({ username: p.username, phone: p.phone, employeeId: Number(p.employeeId) })),
      bindings: manifest.identityPairs.bindings.map((p) => ({ appid: p.appid, openid: p.openid, userId: Number(p.userId), employeeId: Number(p.employeeId) })),
    };
  }
  const employees = [];
  const users = [];
  const bindings = [];
  const addEmp = (p) => { if (!employees.some((x) => x.phone === p.phone && x.employeeCode === p.employeeCode)) employees.push(p); };
  const addUser = (p) => { if (!users.some((x) => x.username === p.username && x.phone === p.phone && x.employeeId === p.employeeId)) users.push(p); };
  const addBind = (p) => { if (!bindings.some((x) => x.appid === p.appid && x.openid === p.openid && x.userId === p.userId && x.employeeId === p.employeeId)) bindings.push(p); };
  for (const r of recordsOf(manifest, 'employee')) {
    if (typeof r.phone === 'string' && r.phone && typeof r.employeeCode === 'string' && r.employeeCode) addEmp({ phone: r.phone, employeeCode: r.employeeCode });
  }
  for (const r of recordsOf(manifest, 'user')) {
    if (typeof r.username === 'string' && r.username && typeof r.phone === 'string' && r.phone && Number.isInteger(Number(r.employeeId)) && Number(r.employeeId) > 0) {
      addUser({ username: r.username, phone: r.phone, employeeId: Number(r.employeeId) });
    }
  }
  for (const r of recordsOf(manifest, 'binding')) {
    if (typeof r.appid === 'string' && r.appid && typeof r.openid === 'string' && r.openid && Number.isInteger(Number(r.userId)) && Number(r.userId) > 0 && Number.isInteger(Number(r.employeeId)) && Number(r.employeeId) > 0) {
      addBind({ appid: r.appid, openid: r.openid, userId: Number(r.userId), employeeId: Number(r.employeeId) });
    }
  }
  return { employees, users, bindings };
}

async function cleanupRunStrict(client, manifest) {
  validateManifest(manifest);
  safety.validateTargetConfig(manifest.database);
  const runTag = manifest.runTag;
  const phones = manifest.phones || [];
  const employeeCodes = manifest.employeeCodes || [];
  const openids = manifest.openids || [];
  const trusted = getTrustedPairs(manifest);
  const deleted = {
    outbox: 0, versions: 0, hazardAudit: 0, hazards: 0, patrolOutbox: 0, patrols: 0,
    attachments: 0, bindings: 0, loginAttempts: 0, users: 0, employees: 0,
  };
  const preservedUncertain = [];
  const skippedAbsent = [];
  const discoveredUnrecorded = [];
  const residual = { employees: 0, users: 0, bindings: 0, hazards: 0, patrols: 0, attachments: 0, outbox: 0, versions: 0, audit: 0 };
  const owned = { employee: [], user: [], binding: [], hazard: [], patrol: [], attachment: [], loginAttempt: [], outbox: [], version: [], audit: [] };
  const queryOne = async (sql, params) => (await client.query(sql, params)).rows[0].n;

  await client.query('BEGIN');
  try {
    // ---- FIX04 discovery is broad on purpose: rows that merely share a run
    // phone/employee/user are candidates only. Every candidate must still pass
    // an exact manifest pairing + row self-proof + SQL recheck before DELETE.
    const employeePhones = Array.from(new Set([...phones, ...trusted.employees.map((p) => p.phone)]));
    const employeeCodeList = Array.from(new Set([...employeeCodes, ...trusted.employees.map((p) => p.employeeCode)]));
    const dEmp = (employeePhones.length || employeeCodeList.length) ? (await client.query(
      'SELECT id, phone, employee_code FROM public.employee WHERE phone = ANY($1::text[]) OR employee_code = ANY($2::text[])',
      [employeePhones, employeeCodeList]
    )).rows : [];
    const empMerge = mergeCandidates(recordsOf(manifest, 'employee'), dEmp,
      (row) => ({ id: Number(row.id), phone: row.phone, employeeCode: row.employee_code }),
      { kind: 'employee', proof: 'candidate via run phone/employee_code; exact pair must match manifest identityPairs' });
    discoveredUnrecorded.push(...empMerge.added);
    const empCandidates = empMerge.candidates;

    // ---- classify employees: id + exact (phone, employee_code) pair from manifest ----
    if (empCandidates.length) {
      const rows = (await client.query('SELECT id, phone, employee_code FROM public.employee WHERE id = ANY($1::bigint[])', [empCandidates.map((r) => r.id)])).rows;
      const byId = new Map(rows.map((r) => [Number(r.id), r]));
      for (const rec of empCandidates) {
        const row = byId.get(Number(rec.id));
        if (!row) { skippedAbsent.push({ kind: 'employee', id: rec.id }); continue; }
        const recPairOk = typeof rec.phone === 'string' && rec.phone.length > 0 && typeof rec.employeeCode === 'string' && rec.employeeCode.length > 0;
        const rowPairOk = row.phone === rec.phone && row.employee_code === rec.employeeCode;
        const manifestPairOk = trusted.employees.some((p) => p.phone === row.phone && p.employeeCode === row.employee_code);
        if (recPairOk && rowPairOk && manifestPairOk) owned.employee.push({ ...rec, row });
        else preservedUncertain.push({ kind: 'employee', id: rec.id, reason: 'phone+employee_code exact pair proof mismatch', observed: { phone: row.phone, employee_code: row.employee_code } });
      }
    }
    const candidateEmpIds = Array.from(new Set([
      ...recordsOf(manifest, 'employee').map((r) => Number(r.id)),
      ...dEmp.map((r) => Number(r.id)),
    ]));
    const provenEmpIds = owned.employee.map((r) => Number(r.id));
    const candidateEmpIdSet = new Set(candidateEmpIds);
    const provenEmpIdSet = new Set(provenEmpIds);

    // ---- users discovery: broad candidate via run phone/username/employee_id ----
    const usernames = Array.from(new Set([...phones, ...trusted.users.map((p) => p.username)]));
    const userPhones = Array.from(new Set([...phones, ...trusted.users.map((p) => p.phone)]));
    const dUser = (usernames.length || userPhones.length || candidateEmpIds.length) ? (await client.query(
      'SELECT id, username, phone, employee_id FROM public.users WHERE username = ANY($1::text[]) OR phone = ANY($2::text[]) OR employee_id = ANY($3::int[])',
      [usernames, userPhones, candidateEmpIds]
    )).rows : [];
    const userMerge = mergeCandidates(recordsOf(manifest, 'user'), dUser,
      (row) => ({ id: Number(row.id), username: row.username, phone: row.phone, employeeId: Number(row.employee_id) }),
      { kind: 'user', proof: 'candidate via run username/phone/employee; exact triple must match manifest identityPairs' });
    discoveredUnrecorded.push(...userMerge.added);
    const userCandidates = userMerge.candidates;

    // ---- classify users: id + exact (username, phone, employee_id) triple ----
    if (userCandidates.length) {
      const rows = (await client.query('SELECT id, username, phone, employee_id FROM public.users WHERE id = ANY($1::int[])', [userCandidates.map((r) => r.id)])).rows;
      const byId = new Map(rows.map((r) => [Number(r.id), r]));
      for (const rec of userCandidates) {
        const row = byId.get(Number(rec.id));
        if (!row) { skippedAbsent.push({ kind: 'user', id: rec.id }); continue; }
        const recOk = typeof rec.username === 'string' && rec.username.length > 0 && typeof rec.phone === 'string' && rec.phone.length > 0
          && Number.isInteger(Number(rec.employeeId)) && Number(rec.employeeId) > 0;
        const rowOk = row.username === rec.username && row.phone === rec.phone && Number(row.employee_id) === Number(rec.employeeId);
        const manifestPairOk = trusted.users.some((p) => p.username === row.username && p.phone === row.phone && p.employeeId === Number(row.employee_id));
        if (recOk && rowOk && manifestPairOk) owned.user.push({ ...rec, row });
        else preservedUncertain.push({ kind: 'user', id: rec.id, reason: 'username+phone+employee_id exact triple proof mismatch', observed: { username: row.username, phone: row.phone, employee_id: row.employee_id } });
      }
    }
    const candidateUserIds = Array.from(new Set([
      ...recordsOf(manifest, 'user').map((r) => Number(r.id)),
      ...dUser.map((r) => Number(r.id)),
    ]));
    const provenUserIds = owned.user.map((r) => Number(r.id));
    const candidateUserIdSet = new Set(candidateUserIds);
    const provenUserIdSet = new Set(provenUserIds);

    // ---- bindings discovery: appid + any candidate openid/user_id/employee_id ----
    const bindOpenids = Array.from(new Set([...openids, ...trusted.bindings.map((p) => p.openid)]));
    const bindUserIds = Array.from(new Set([...candidateUserIds, ...trusted.bindings.map((p) => p.userId)]));
    const bindEmpIds = Array.from(new Set([...candidateEmpIds, ...trusted.bindings.map((p) => p.employeeId)]));
    const dBind = (await client.query(
      'SELECT id, appid, openid, user_id, employee_id FROM public.wechat_user_bindings WHERE appid = $1 AND (openid = ANY($2::text[]) OR user_id = ANY($3::int[]) OR employee_id = ANY($4::int[]))',
      [manifest.appid, bindOpenids, bindUserIds, bindEmpIds]
    )).rows;
    const bindMerge = mergeCandidates(recordsOf(manifest, 'binding'), dBind,
      (row) => ({ id: Number(row.id), appid: row.appid, openid: row.openid, userId: Number(row.user_id), employeeId: Number(row.employee_id) }),
      { kind: 'binding', proof: 'candidate via run appid/identity; exact quadruple must match manifest identityPairs' });
    discoveredUnrecorded.push(...bindMerge.added);
    const bindCandidates = bindMerge.candidates;
    if (bindCandidates.length) {
      const rows = (await client.query('SELECT id, appid, openid, user_id, employee_id FROM public.wechat_user_bindings WHERE id = ANY($1::bigint[])', [bindCandidates.map((r) => r.id)])).rows;
      const byId = new Map(rows.map((r) => [Number(r.id), r]));
      for (const rec of bindCandidates) {
        const row = byId.get(Number(rec.id));
        if (!row) { skippedAbsent.push({ kind: 'binding', id: rec.id }); continue; }
        const recOk = typeof rec.appid === 'string' && rec.appid === manifest.appid && typeof rec.openid === 'string' && rec.openid.length > 0
          && Number.isInteger(Number(rec.userId)) && Number(rec.userId) > 0 && Number.isInteger(Number(rec.employeeId)) && Number(rec.employeeId) > 0;
        const rowOk = row.appid === rec.appid && row.openid === rec.openid && Number(row.user_id) === Number(rec.userId) && Number(row.employee_id) === Number(rec.employeeId);
        const manifestPairOk = trusted.bindings.some((p) => p.appid === row.appid && p.openid === row.openid && p.userId === Number(row.user_id) && p.employeeId === Number(row.employee_id));
        const parentIdsOk = provenEmpIdSet.has(Number(row.employee_id)) && provenUserIdSet.has(Number(row.user_id));
        if (recOk && rowOk && manifestPairOk && parentIdsOk) owned.binding.push({ ...rec, row });
        else preservedUncertain.push({ kind: 'binding', id: rec.id, reason: 'appid+openid+user_id+employee_id exact proof mismatch', observed: { appid: row.appid, openid: row.openid, user_id: row.user_id, employee_id: row.employee_id } });
      }
    }

    // ---- hazards: description must carry the exact runTag prefix ----
    const dHaz = (await client.query('SELECT id, description, client_request_id FROM public.hazards WHERE description LIKE $1', [runTag + '%'])).rows;
    const hazMerge = mergeCandidates(recordsOf(manifest, 'hazard'), dHaz,
      (row) => ({ id: Number(row.id), descriptionPrefix: runTag, clientRequestId: row.client_request_id }),
      { kind: 'hazard', proof: 'candidate via description prefix=runTag; exact client_request_id must match manifest record' });
    discoveredUnrecorded.push(...hazMerge.added);
    const hazCandidates = hazMerge.candidates;
    if (hazCandidates.length) {
      const rows = (await client.query('SELECT id, description, client_request_id FROM public.hazards WHERE id = ANY($1::bigint[])', [hazCandidates.map((r) => r.id)])).rows;
      const byId = new Map(rows.map((r) => [Number(r.id), r]));
      for (const rec of hazCandidates) {
        const row = byId.get(Number(rec.id));
        if (!row) { skippedAbsent.push({ kind: 'hazard', id: rec.id }); continue; }
        const descOk = typeof row.description === 'string' && row.description.startsWith(runTag)
          && (rec.descriptionPrefix === undefined || rec.descriptionPrefix === runTag);
        const cidOk = typeof rec.clientRequestId === 'string' && rec.clientRequestId.length > 0 && row.client_request_id === rec.clientRequestId;
        if (descOk && cidOk) owned.hazard.push({ ...rec, row });
        else preservedUncertain.push({ kind: 'hazard', id: rec.id, reason: 'description/client_request_id proof mismatch', observed: { description: row.description, client_request_id: row.client_request_id } });
      }
    }

    // ---- patrols: broad candidate by run employees; proof requires runTag token in client_request_id ----
    const dPatrol = provenEmpIds.length ? (await client.query(
      'SELECT id, client_request_id, submitter_employee_id FROM public.grid_inspection_records WHERE submitter_employee_id = ANY($1::bigint[])',
      [provenEmpIds]
    )).rows : [];
    const patrolMerge = mergeCandidates(recordsOf(manifest, 'patrol'), dPatrol,
      (row) => ({ id: Number(row.id), clientRequestId: row.client_request_id, submitterEmployeeId: Number(row.submitter_employee_id) }),
      { kind: 'patrol', proof: 'candidate via run employee; client_request_id must carry exact runTag token and match manifest' });
    discoveredUnrecorded.push(...patrolMerge.added);
    const patrolCandidates = patrolMerge.candidates;
    if (patrolCandidates.length) {
      const rows = (await client.query('SELECT id, client_request_id, submitter_employee_id FROM public.grid_inspection_records WHERE id = ANY($1::bigint[])', [patrolCandidates.map((r) => r.id)])).rows;
      const byId = new Map(rows.map((r) => [Number(r.id), r]));
      for (const rec of patrolCandidates) {
        const row = byId.get(Number(rec.id));
        if (!row) { skippedAbsent.push({ kind: 'patrol', id: rec.id }); continue; }
        const recOk = typeof rec.clientRequestId === 'string' && rec.clientRequestId.length > 0
          && Number.isInteger(Number(rec.submitterEmployeeId)) && Number(rec.submitterEmployeeId) > 0;
        const cidOk = recOk && row.client_request_id === rec.clientRequestId && hasDelimitedToken(rec.clientRequestId, runTag);
        const submitterOk = recOk && Number(row.submitter_employee_id) === Number(rec.submitterEmployeeId) && provenEmpIdSet.has(Number(row.submitter_employee_id));
        if (cidOk && submitterOk) owned.patrol.push({ ...rec, row });
        else preservedUncertain.push({ kind: 'patrol', id: rec.id, reason: 'client_request_id runTag token/submitter proof mismatch', observed: { client_request_id: row.client_request_id, submitter_employee_id: row.submitter_employee_id } });
      }
    }

    // ---- attachments: broad candidate by run uploader; proof requires runTag-scoped object_key ----
    const dAtt = provenUserIds.length ? (await client.query(
      'SELECT id, uploader_user_id, object_key FROM public.biz_attachments WHERE uploader_user_id = ANY($1::int[])',
      [provenUserIds]
    )).rows : [];
    const attMerge = mergeCandidates(recordsOf(manifest, 'attachment'), dAtt,
      (row) => ({ id: Number(row.id), uploaderUserId: Number(row.uploader_user_id), objectKey: row.object_key }),
      { kind: 'attachment', proof: 'candidate via run uploader; object_key must carry exact runTag namespace and match manifest' });
    discoveredUnrecorded.push(...attMerge.added);
    const attCandidates = attMerge.candidates;
    if (attCandidates.length) {
      const rows = (await client.query('SELECT id, uploader_user_id, object_key FROM public.biz_attachments WHERE id = ANY($1::bigint[])', [attCandidates.map((r) => r.id)])).rows;
      const byId = new Map(rows.map((r) => [Number(r.id), r]));
      for (const rec of attCandidates) {
        const row = byId.get(Number(rec.id));
        if (!row) { skippedAbsent.push({ kind: 'attachment', id: rec.id }); continue; }
        const recOk = Number.isInteger(Number(rec.uploaderUserId)) && Number(rec.uploaderUserId) > 0 && typeof rec.objectKey === 'string' && rec.objectKey.length > 0;
        const uploaderOk = recOk && Number(row.uploader_user_id) === Number(rec.uploaderUserId) && provenUserIdSet.has(Number(row.uploader_user_id));
        const keyOk = recOk && row.object_key === rec.objectKey && hasRunTagPathSegment(rec.objectKey, runTag);
        if (uploaderOk && keyOk) owned.attachment.push({ ...rec, row });
        else preservedUncertain.push({ kind: 'attachment', id: rec.id, reason: 'uploader_user_id/object_key runTag namespace proof mismatch', observed: { uploader_user_id: row.uploader_user_id, object_key: row.object_key } });
      }
    }

    // ---- login_attempts: P0-3. No phone-only deletion. Only record IDs with
    // exact self-proof (username + ip_address + success + attempt_time) are
    // deletable; any other login attempt for a run phone is preserved + manual review.
    const allowedLoginUsernames = Array.from(new Set([...phones, ...trusted.users.map((p) => p.username)]));
    const loginRecs = recordsOf(manifest, 'loginAttempt');
    const loginRecIds = new Set(loginRecs.map((r) => Number(r.id)));
    const loginRows = allowedLoginUsernames.length ? (await client.query(
      "SELECT id, username, ip_address, success, attempt_time::text AS attempt_time FROM public.login_attempts WHERE username = ANY($1::text[])",
      [allowedLoginUsernames]
    )).rows : [];
    const loginById = new Map(loginRows.map((r) => [Number(r.id), r]));
    const recordedLoginIds = new Set();
    for (const rec of loginRecs) {
      const row = loginById.get(Number(rec.id));
      if (!row) { skippedAbsent.push({ kind: 'loginAttempt', id: rec.id }); recordedLoginIds.add(Number(rec.id)); continue; }
      recordedLoginIds.add(Number(rec.id));
      const recOk = typeof rec.username === 'string' && rec.username.length > 0 && allowedLoginUsernames.includes(rec.username)
        && typeof rec.attemptTime === 'string' && rec.attemptTime.length > 0 && typeof rec.success === 'boolean'
        && Object.prototype.hasOwnProperty.call(rec, 'ipAddress');
      const rowOk = row.username === rec.username && row.attempt_time === rec.attemptTime
        && Boolean(row.success) === rec.success
        && ((rec.ipAddress === null && row.ip_address === null) || row.ip_address === rec.ipAddress);
      if (recOk && rowOk) owned.loginAttempt.push({ ...rec, row });
      else preservedUncertain.push({ kind: 'loginAttempt', id: rec.id, reason: 'login_attempt id/username/ip/success/attempt_time proof mismatch', observed: { username: row.username, ip_address: row.ip_address, success: row.success, attempt_time: row.attempt_time } });
    }
    for (const row of loginRows) {
      if (!recordedLoginIds.has(Number(row.id))) {
        preservedUncertain.push({ kind: 'loginAttempt', id: Number(row.id), reason: 'login attempt for run phone is not recorded in run manifest; preserved (no phone-only deletion)', observed: { username: row.username, ip_address: row.ip_address, success: row.success, attempt_time: row.attempt_time } });
      }
    }

    // ---- dependent rows: pg_sync_outbox / hazard_versions / sys_operation_log ----
    // FIX04 requires independent manifest capture + row self-proof + proven parent.
    const taintedHazards = new Set();
    const taintedPatrols = new Set();
    const ownedHazSet = new Set(owned.hazard.map((r) => Number(r.id)));
    const ownedPatrolSet = new Set(owned.patrol.map((r) => Number(r.id)));

    const unrecordedChildren = [];
    const outboxRecIds = new Set(recordsOf(manifest, 'outbox').map((r) => Number(r.id)));
    if (owned.hazard.length) {
      const rows = (await client.query("SELECT id, aggregate_type, aggregate_id, sync_revision, event_type FROM public.pg_sync_outbox WHERE aggregate_type='hazard' AND aggregate_id = ANY($1::bigint[])", [[...ownedHazSet]])).rows;
      for (const row of rows) if (!outboxRecIds.has(Number(row.id))) { taintedHazards.add(Number(row.aggregate_id)); unrecordedChildren.push({ kind: 'outbox', id: Number(row.id), aggregateType: row.aggregate_type, aggregateId: Number(row.aggregate_id), syncRevision: Number(row.sync_revision), eventType: row.event_type }); }
    }
    if (owned.patrol.length) {
      const rows = (await client.query("SELECT id, aggregate_type, aggregate_id, sync_revision, event_type FROM public.pg_sync_outbox WHERE aggregate_type='patrol' AND aggregate_id = ANY($1::bigint[])", [[...ownedPatrolSet]])).rows;
      for (const row of rows) if (!outboxRecIds.has(Number(row.id))) { taintedPatrols.add(Number(row.aggregate_id)); unrecordedChildren.push({ kind: 'outbox', id: Number(row.id), aggregateType: row.aggregate_type, aggregateId: Number(row.aggregate_id), syncRevision: Number(row.sync_revision), eventType: row.event_type }); }
    }
    const versionRecIds = new Set(recordsOf(manifest, 'version').map((r) => Number(r.id)));
    if (owned.hazard.length) {
      const rows = (await client.query('SELECT id, hazard_id, version, change_type, changed_by FROM public.hazard_versions WHERE hazard_id = ANY($1::bigint[])', [[...ownedHazSet]])).rows;
      for (const row of rows) if (!versionRecIds.has(Number(row.id))) { taintedHazards.add(Number(row.hazard_id)); unrecordedChildren.push({ kind: 'version', id: Number(row.id), hazardId: Number(row.hazard_id), version: row.version, changeType: row.change_type, changedBy: row.changed_by }); }
    }
    const auditRecIds = new Set(recordsOf(manifest, 'audit').map((r) => Number(r.id)));
    if (owned.hazard.length) {
      const rows = (await client.query("SELECT id, module, action, target_type, target_id FROM public.sys_operation_log WHERE target_type='hazard' AND target_id = ANY($1::bigint[])", [[...ownedHazSet]])).rows;
      for (const row of rows) if (!auditRecIds.has(Number(row.id))) { taintedHazards.add(Number(row.target_id)); unrecordedChildren.push({ kind: 'audit', id: Number(row.id), module: row.module, action: row.action, targetType: row.target_type, targetId: Number(row.target_id) }); }
    }
    for (const c of unrecordedChildren) {
      preservedUncertain.push({ kind: c.kind, id: c.id, reason: 'dependent row linked to owned parent is not recorded in run manifest; parent preserved for manual review', observed: c });
    }

    // classify recorded outbox rows
    const outboxRecs = recordsOf(manifest, 'outbox');
    if (outboxRecs.length) {
      const rows = (await client.query('SELECT id, aggregate_type, aggregate_id, sync_revision, event_type FROM public.pg_sync_outbox WHERE id = ANY($1::bigint[])', [outboxRecs.map((r) => r.id)])).rows;
      const byId = new Map(rows.map((r) => [Number(r.id), r]));
      for (const rec of outboxRecs) {
        const row = byId.get(Number(rec.id));
        if (!row) { skippedAbsent.push({ kind: 'outbox', id: rec.id }); continue; }
        const recOk = (rec.aggregateType === 'hazard' || rec.aggregateType === 'patrol') && Number.isInteger(Number(rec.aggregateId)) && Number(rec.aggregateId) > 0
          && Number.isInteger(Number(rec.syncRevision)) && Number(rec.syncRevision) >= 1 && typeof rec.eventType === 'string' && rec.eventType.length > 0;
        const rowOk = recOk && row.aggregate_type === rec.aggregateType && Number(row.aggregate_id) === Number(rec.aggregateId)
          && Number(row.sync_revision) === Number(rec.syncRevision) && row.event_type === rec.eventType;
        const parentOk = rec.aggregateType === 'hazard'
          ? (ownedHazSet.has(Number(rec.aggregateId)) && !taintedHazards.has(Number(rec.aggregateId)))
          : (ownedPatrolSet.has(Number(rec.aggregateId)) && !taintedPatrols.has(Number(rec.aggregateId)));
        if (recOk && rowOk && parentOk) owned.outbox.push({ ...rec, row });
        else {
          if (rec.aggregateType === 'hazard' && ownedHazSet.has(Number(rec.aggregateId))) taintedHazards.add(Number(rec.aggregateId));
          if (rec.aggregateType === 'patrol' && ownedPatrolSet.has(Number(rec.aggregateId))) taintedPatrols.add(Number(rec.aggregateId));
          preservedUncertain.push({ kind: 'outbox', id: rec.id, reason: 'outbox id/aggregate/revision/event proof mismatch', observed: { aggregate_type: row.aggregate_type, aggregate_id: row.aggregate_id, sync_revision: row.sync_revision, event_type: row.event_type } });
        }
      }
    }
    // classify recorded versions
    const versionRecs = recordsOf(manifest, 'version');
    if (versionRecs.length) {
      const rows = (await client.query('SELECT id, hazard_id, version, change_type, changed_by FROM public.hazard_versions WHERE id = ANY($1::bigint[])', [versionRecs.map((r) => r.id)])).rows;
      const byId = new Map(rows.map((r) => [Number(r.id), r]));
      for (const rec of versionRecs) {
        const row = byId.get(Number(rec.id));
        if (!row) { skippedAbsent.push({ kind: 'version', id: rec.id }); continue; }
        const recOk = Number.isInteger(Number(rec.hazardId)) && Number(rec.hazardId) > 0 && typeof rec.version === 'string' && rec.version.length > 0 && typeof rec.changeType === 'string' && rec.changeType.length > 0
          && (rec.changedBy === null || typeof rec.changedBy === 'string');
        const rowOk = recOk && Number(row.hazard_id) === Number(rec.hazardId) && row.version === rec.version && row.change_type === rec.changeType && row.changed_by === rec.changedBy;
        const parentOk = recOk && ownedHazSet.has(Number(rec.hazardId)) && !taintedHazards.has(Number(rec.hazardId));
        if (recOk && rowOk && parentOk) owned.version.push({ ...rec, row });
        else {
          if (recOk && ownedHazSet.has(Number(rec.hazardId))) taintedHazards.add(Number(rec.hazardId));
          preservedUncertain.push({ kind: 'version', id: rec.id, reason: 'hazard_version id/hazard/version/change proof mismatch', observed: { hazard_id: row.hazard_id, version: row.version, change_type: row.change_type, changed_by: row.changed_by } });
        }
      }
    }
    // classify recorded audit rows
    const auditRecs = recordsOf(manifest, 'audit');
    if (auditRecs.length) {
      const rows = (await client.query('SELECT id, module, action, target_type, target_id FROM public.sys_operation_log WHERE id = ANY($1::bigint[])', [auditRecs.map((r) => r.id)])).rows;
      const byId = new Map(rows.map((r) => [Number(r.id), r]));
      for (const rec of auditRecs) {
        const row = byId.get(Number(rec.id));
        if (!row) { skippedAbsent.push({ kind: 'audit', id: rec.id }); continue; }
        const recOk = rec.targetType === 'hazard' && Number.isInteger(Number(rec.targetId)) && Number(rec.targetId) > 0 && typeof rec.module === 'string' && rec.module.length > 0 && typeof rec.action === 'string' && rec.action.length > 0;
        const rowOk = recOk && row.target_type === rec.targetType && Number(row.target_id) === Number(rec.targetId) && row.module === rec.module && row.action === rec.action;
        const parentOk = recOk && ownedHazSet.has(Number(rec.targetId)) && !taintedHazards.has(Number(rec.targetId));
        if (recOk && rowOk && parentOk) owned.audit.push({ ...rec, row });
        else {
          if (recOk && ownedHazSet.has(Number(rec.targetId))) taintedHazards.add(Number(rec.targetId));
          preservedUncertain.push({ kind: 'audit', id: rec.id, reason: 'sys_operation_log id/module/action/target proof mismatch', observed: { module: row.module, action: row.action, target_type: row.target_type, target_id: row.target_id } });
        }
      }
    }

    // Tainted parents are excluded from deletion and moved to manual review.
    const removeTainted = (kind, arr, tainted) => {
      const keep = [];
      for (const rec of arr) {
        if (tainted.has(Number(rec.id))) preservedUncertain.push({ kind, id: Number(rec.id), reason: 'parent preserved because a dependent row lacked full manifest proof' });
        else keep.push(rec);
      }
      return keep;
    };
    owned.hazard = removeTainted('hazard', owned.hazard, taintedHazards);
    owned.patrol = removeTainted('patrol', owned.patrol, taintedPatrols);
    owned.outbox = owned.outbox.filter((r) => (r.aggregateType === 'hazard' ? !taintedHazards.has(Number(r.aggregateId)) : !taintedPatrols.has(Number(r.aggregateId))));
    owned.version = owned.version.filter((r) => !taintedHazards.has(Number(r.hazardId)));
    owned.audit = owned.audit.filter((r) => !taintedHazards.has(Number(r.targetId)));

    // FK-safe preservation: a preserved (unproven) child row can still
    // reference an owned parent user/employee. Deleting that parent would
    // either fail the whole transaction (foreign_key_violation) or require
    // deleting the unproven child. Instead, keep the referenced parent too
    // and add it to preservedUncertain; manual_review covers the whole task.
    const preservedIdsOf = (kind) => preservedUncertain.filter((x) => x.kind === kind && Number.isInteger(Number(x.id))).map((x) => Number(x.id));
    const blockedUserIds = new Set();
    const blockedEmployeeIds = new Set();
    const collectBlockers = async () => {
      const attIds = preservedIdsOf('attachment');
      if (attIds.length) {
        const rows = (await client.query('SELECT uploader_user_id, uploader_employee_id FROM public.biz_attachments WHERE id = ANY($1::bigint[])', [attIds])).rows;
        for (const r of rows) { if (r.uploader_user_id != null) blockedUserIds.add(Number(r.uploader_user_id)); if (r.uploader_employee_id != null) blockedEmployeeIds.add(Number(r.uploader_employee_id)); }
      }
      const bindIds = preservedIdsOf('binding');
      if (bindIds.length) {
        const rows = (await client.query('SELECT user_id, employee_id FROM public.wechat_user_bindings WHERE id = ANY($1::bigint[])', [bindIds])).rows;
        for (const r of rows) { if (r.user_id != null) blockedUserIds.add(Number(r.user_id)); if (r.employee_id != null) blockedEmployeeIds.add(Number(r.employee_id)); }
      }
      const userIdsForEmp = Array.from(new Set([...preservedIdsOf('user'), ...blockedUserIds]));
      if (userIdsForEmp.length) {
        const rows = (await client.query('SELECT id, employee_id FROM public.users WHERE id = ANY($1::int[])', [userIdsForEmp])).rows;
        for (const r of rows) if (r.employee_id != null) blockedEmployeeIds.add(Number(r.employee_id));
      }
    };
    await collectBlockers();
    const keptUsers = [];
    for (const rec of owned.user) {
      if (blockedUserIds.has(Number(rec.id))) preservedUncertain.push({ kind: 'user', id: Number(rec.id), reason: 'preserved dependent row references this owned user; FK-safe preservation' });
      else keptUsers.push(rec);
    }
    owned.user = keptUsers;
    await collectBlockers();
    const keptEmployees = [];
    for (const rec of owned.employee) {
      if (blockedEmployeeIds.has(Number(rec.id))) preservedUncertain.push({ kind: 'employee', id: Number(rec.id), reason: 'preserved user/attachment/binding references this owned employee; FK-safe preservation' });
      else keptEmployees.push(rec);
    }
    owned.employee = keptEmployees;

    // ---- DELETE phase: deleted children before parents; every DELETE carries
    // the full WHERE proof captured from manifest + rechecked row. ----
    for (const rec of owned.outbox) {
      const d = await client.query('DELETE FROM public.pg_sync_outbox WHERE id=$1 AND aggregate_type=$2 AND aggregate_id=$3 AND sync_revision=$4 AND event_type=$5', [rec.id, rec.aggregateType, rec.aggregateId, rec.syncRevision, rec.eventType]);
      deleted.outbox += d.rowCount || 0;
      if (rec.aggregateType === 'patrol') deleted.patrolOutbox += d.rowCount || 0;
    }
    for (const rec of owned.version) {
      const d = await client.query('DELETE FROM public.hazard_versions WHERE id=$1 AND hazard_id=$2 AND version=$3 AND change_type=$4 AND changed_by IS NOT DISTINCT FROM $5', [rec.id, rec.hazardId, rec.version, rec.changeType, rec.changedBy]);
      deleted.versions += d.rowCount || 0;
    }
    for (const rec of owned.audit) {
      const d = await client.query('DELETE FROM public.sys_operation_log WHERE id=$1 AND target_type=$2 AND target_id=$3 AND module=$4 AND action=$5', [rec.id, rec.targetType, rec.targetId, rec.module, rec.action]);
      deleted.hazardAudit += d.rowCount || 0;
    }
    for (const rec of owned.hazard) {
      const h = await client.query('DELETE FROM public.hazards WHERE id=$1 AND description LIKE $2 AND client_request_id=$3', [rec.id, runTag + '%', rec.clientRequestId]);
      deleted.hazards += h.rowCount || 0;
    }
    for (const rec of owned.patrol) {
      const d = await client.query('DELETE FROM public.grid_inspection_records WHERE id=$1 AND client_request_id=$2 AND submitter_employee_id=$3', [rec.id, rec.clientRequestId, rec.submitterEmployeeId]);
      deleted.patrols += d.rowCount || 0;
    }
    for (const rec of owned.attachment) {
      const d = await client.query('DELETE FROM public.biz_attachments WHERE id=$1 AND uploader_user_id=$2 AND object_key=$3', [rec.id, rec.uploaderUserId, rec.objectKey]);
      deleted.attachments += d.rowCount || 0;
    }
    for (const rec of owned.binding) {
      const d = await client.query('DELETE FROM public.wechat_user_bindings WHERE id=$1 AND appid=$2 AND openid=$3 AND user_id=$4 AND employee_id=$5', [rec.id, rec.appid, rec.openid, rec.userId, rec.employeeId]);
      deleted.bindings += d.rowCount || 0;
    }
    for (const rec of owned.user) {
      const d = await client.query('DELETE FROM public.users WHERE id=$1 AND username=$2 AND phone=$3 AND employee_id=$4', [rec.id, rec.username, rec.phone, rec.employeeId]);
      deleted.users += d.rowCount || 0;
    }
    for (const rec of owned.employee) {
      const d = await client.query('DELETE FROM public.employee WHERE id=$1 AND phone=$2 AND employee_code=$3', [rec.id, rec.phone, rec.employeeCode]);
      deleted.employees += d.rowCount || 0;
    }
    for (const rec of owned.loginAttempt) {
      const d = await client.query('DELETE FROM public.login_attempts WHERE id=$1 AND username=$2 AND ip_address IS NOT DISTINCT FROM $3 AND success=$4 AND attempt_time::text=$5', [rec.id, rec.username, rec.ipAddress, rec.success, rec.attemptTime]);
      deleted.loginAttempts += d.rowCount || 0;
    }

    // Resident checks only for records we owned/attempted to delete.
    const hIds = owned.hazard.map((r) => r.id);
    const pIds = owned.patrol.map((r) => r.id);
    const aIds = owned.attachment.map((r) => r.id);
    const bIds = owned.binding.map((r) => r.id);
    const uIds = owned.user.map((r) => r.id);
    const eIds = owned.employee.map((r) => r.id);
    const lIds = owned.loginAttempt.map((r) => r.id);
    const oIds = owned.outbox.map((r) => r.id);
    const vIds = owned.version.map((r) => r.id);
    const adIds = owned.audit.map((r) => r.id);
    residual.employees = eIds.length ? await queryOne('SELECT count(*)::int AS n FROM public.employee WHERE id = ANY($1::bigint[])', [eIds]) : 0;
    residual.users = uIds.length ? await queryOne('SELECT count(*)::int AS n FROM public.users WHERE id = ANY($1::int[])', [uIds]) : 0;
    residual.bindings = bIds.length ? await queryOne('SELECT count(*)::int AS n FROM public.wechat_user_bindings WHERE id = ANY($1::bigint[])', [bIds]) : 0;
    residual.hazards = hIds.length ? await queryOne('SELECT count(*)::int AS n FROM public.hazards WHERE id = ANY($1::bigint[])', [hIds]) : 0;
    residual.patrols = pIds.length ? await queryOne('SELECT count(*)::int AS n FROM public.grid_inspection_records WHERE id = ANY($1::bigint[])', [pIds]) : 0;
    residual.attachments = aIds.length ? await queryOne('SELECT count(*)::int AS n FROM public.biz_attachments WHERE id = ANY($1::bigint[])', [aIds]) : 0;
    residual.loginAttempts = lIds.length ? await queryOne('SELECT count(*)::int AS n FROM public.login_attempts WHERE id = ANY($1::int[])', [lIds]) : 0;
    residual.outbox = oIds.length ? await queryOne('SELECT count(*)::int AS n FROM public.pg_sync_outbox WHERE id = ANY($1::bigint[])', [oIds]) : 0;
    residual.versions = vIds.length ? await queryOne('SELECT count(*)::int AS n FROM public.hazard_versions WHERE id = ANY($1::bigint[])', [vIds]) : 0;
    residual.audit = adIds.length ? await queryOne('SELECT count(*)::int AS n FROM public.sys_operation_log WHERE id = ANY($1::bigint[])', [adIds]) : 0;
    await client.query('COMMIT');
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    throw e;
  }
  const residualTotal = Object.values(residual).reduce((a, b) => a + b, 0);
  const manualReviewRequired = preservedUncertain.length > 0;
  return {
    skipped: false,
    runTag,
    deleted,
    ownedCounts: Object.fromEntries(Object.entries(owned).map(([k, v]) => [k, v.length])),
    skippedAbsent,
    discoveredUnrecorded: { total: discoveredUnrecorded.length, entries: discoveredUnrecorded },
    preservedUncertain,
    manualReviewRequired,
    residual,
    residualZero: residualTotal === 0,
    ok: residualTotal === 0 && !manualReviewRequired,
  };
}

function appendHistory(manifest, entry) {
  if (!Array.isArray(manifest.cleanupHistory)) manifest.cleanupHistory = [];
  manifest.cleanupHistory.push({ at: nowIso(), ...entry });
  if (manifest.cleanupHistory.length > 20) manifest.cleanupHistory = manifest.cleanupHistory.slice(-20);
}

function terminalResult(file, manifest, reason) {
  if (manifest.status === 'manual_review') {
    return {
      file, runTag: manifest.runTag, skipped: true, terminal: true, ok: false, manualReviewRequired: true,
      status: 'manual_review', reason: reason || 'status=manual_review',
      cleanup: manifest.lastCleanup || null,
    };
  }
  return {
    file, runTag: manifest.runTag, skipped: true, terminal: true, ok: true, manualReviewRequired: false,
    status: manifest.status, reason: reason || `status=${manifest.status}`,
  };
}

/**
 * Recover one manifest file. Caller must pass a connected pg client or null;
 * when config is passed, a fresh connection is opened. The database identity
 * is always re-verified against the manifest's whitelisted database.
 */
async function recoverManifestFile(file, options = {}) {
  const { Client } = require('../../node_modules/pg');
  let manifest = readManifest(file);
  if (TERMINAL_STATUSES.includes(manifest.status)) {
    return terminalResult(file, manifest);
  }
  const dbCfg = safety.validateTargetConfig(manifest.database);
  const client = options.client || new Client({ ...dbCfg, connectionTimeoutMillis: 5000 });
  const ownClient = !options.client;
  if (ownClient) await client.connect();
  let locked = false;
  try {
    const identity = await safety.verifyDatabaseIdentity(client, dbCfg);
    const lock = await client.query('SELECT pg_try_advisory_lock(hashtext($1)) AS ok', [`FIX02-RECOVER:${manifest.runTag}`]);
    locked = !!(lock.rows[0] && lock.rows[0].ok);
    if (!locked) {
      return {
        file, runTag: manifest.runTag, skipped: true, terminal: false, lockBusy: true, retryable: true,
        ok: false, manualReviewRequired: false, status: 'in_progress_other_process',
        reason: 'concurrent_recovery_lock_busy', databaseIdentity: identity,
      };
    }
    // Re-read under the advisory lock: another recovery may have finished.
    manifest = readManifest(file);
    if (TERMINAL_STATUSES.includes(manifest.status)) {
      const r = terminalResult(file, manifest, `status_after_lock=${manifest.status}`);
      r.databaseIdentity = identity;
      return r;
    }
    manifest.attempts = Number(manifest.attempts || 0) + 1;
    manifest.lastRecoveryAttemptAt = nowIso();
    try {
      const cleanup = await cleanupRunStrict(client, manifest);
      appendHistory(manifest, {
        action: 'recovery', ok: cleanup.ok, manualReviewRequired: cleanup.manualReviewRequired,
        deleted: cleanup.deleted, residual: cleanup.residual,
        discoveredUnrecorded: cleanup.discoveredUnrecorded.total,
        preservedUncertain: cleanup.preservedUncertain.length,
      });
      if (cleanup.manualReviewRequired) {
        // Data preservation is intentional, but this is NOT an automatic
        // success. Keep an explicit manual_review state and non-zero result.
        manifest.status = 'manual_review';
        manifest.manualReviewRequiredAt = nowIso();
        manifest.manualReviewReason = 'ownership proof mismatch; unproven rows preserved';
        delete manifest.lastError;
      } else if (!cleanup.ok) {
        manifest.status = 'active';
        manifest.lastError = 'residual rows remain after recovery';
      } else {
        manifest.status = 'recovered';
        manifest.recoveredAt = nowIso();
        delete manifest.lastError;
      }
      manifest.lastCleanup = cleanup;
      const writeReport = writeManifestAtomic(file, manifest);
      return {
        file, runTag: manifest.runTag, skipped: false,
        ok: cleanup.ok === true && cleanup.manualReviewRequired === false,
        manualReviewRequired: cleanup.manualReviewRequired === true,
        status: manifest.status, cleanup, databaseIdentity: identity,
        manifestDurability: {
          directoryFsyncSupported: writeReport.directoryFsyncSupported,
          directoryFsyncSynced: writeReport.directoryFsyncSynced,
          directoryFsyncReason: writeReport.directoryFsyncReason,
          directoryFsyncErrorCode: writeReport.directoryFsyncErrorCode,
          platform: writeReport.platform,
        },
      };
    } catch (e) {
      manifest.lastError = String(e && e.message || e);
      appendHistory(manifest, { action: 'recovery', ok: false, error: manifest.lastError, errorCode: e && e.code || null });
      if (manifest.status !== 'manual_review') manifest.status = 'active';
      let failureWriteReport = null;
      try { failureWriteReport = writeManifestAtomic(file, manifest); } catch (writeErr) {
        manifest.lastError += `; manifest_persist_failed=${writeErr && writeErr.code || writeErr && writeErr.message}`;
      }
      return {
        file, runTag: manifest.runTag, skipped: false, ok: false, manualReviewRequired: false,
        error: manifest.lastError, errorCode: e && e.code || null, status: manifest.status, databaseIdentity: identity,
        manifestDurability: failureWriteReport ? {
          directoryFsyncSupported: failureWriteReport.directoryFsyncSupported,
          directoryFsyncSynced: failureWriteReport.directoryFsyncSynced,
          directoryFsyncReason: failureWriteReport.directoryFsyncReason,
          directoryFsyncErrorCode: failureWriteReport.directoryFsyncErrorCode,
          platform: failureWriteReport.platform,
        } : null,
      };
    }
  } finally {
    if (locked) await client.query('SELECT pg_advisory_unlock(hashtext($1))', [`FIX02-RECOVER:${manifest.runTag}`]).catch(() => {});
    if (ownClient) await client.end().catch(() => {});
  }
}

function isInputOrIdentityError(e) {
  const code = e && e.code;
  return typeof code === 'string' && (code.startsWith('MANIFEST_') || code.startsWith('TEST_DB_'));
}

function summarizeRecoveryResults(results, meta = {}) {
  const processed = results.filter((r) => !r.skipped);
  const inputErrors = results.filter((r) => r.inputError === true);
  const manual = results.filter((r) => r.manualReviewRequired === true);
  const lockBusy = results.filter((r) => r.lockBusy === true || (!r.terminal && r.reason === 'concurrent_recovery_lock_busy'));
  const failed = results.filter((r) => !r.skipped && r.ok !== true && r.manualReviewRequired !== true && r.inputError !== true);
  const recovered = results.filter((r) => !r.skipped && r.ok === true && r.manualReviewRequired !== true && r.inputError !== true);
  const terminal = results.filter((r) => r.skipped === true && r.lockBusy !== true && r.reason !== 'concurrent_recovery_lock_busy');
  let overallStatus = OVERALL_STATUS.ALL_AUTO_SUCCESS;
  if (inputErrors.length > 0) overallStatus = OVERALL_STATUS.INPUT_OR_IDENTITY_ERROR;
  else if (failed.length > 0) overallStatus = OVERALL_STATUS.RECOVERY_FAILED;
  else if (manual.length > 0) overallStatus = OVERALL_STATUS.MANUAL_REVIEW_REQUIRED;
  else if (lockBusy.length > 0) overallStatus = OVERALL_STATUS.LOCK_BUSY_RETRY_REQUIRED;
  const exitCode = RECOVERY_EXIT_CODES[overallStatus];
  return {
    generatedAt: nowIso(),
    ...meta,
    scanned: results.length,
    processed: processed.length,
    recovered: recovered.length,
    terminal: terminal.length,
    lockBusy: lockBusy.length,
    manualReviewRequired: manual.length,
    failed: failed.length,
    inputErrors: inputErrors.length,
    skipped: results.filter((r) => r.skipped === true).length,
    overallStatus,
    allOk: overallStatus === OVERALL_STATUS.ALL_AUTO_SUCCESS,
    exitCode,
    results,
  };
}

async function recoverPendingManifests({ manifestDir, tag = null }) {
  fs.mkdirSync(manifestDir, { recursive: true });
  const files = fs.readdirSync(manifestDir).filter((f) => f.endsWith('.json') && (!tag || f === `${tag}.json`)).sort().map((f) => path.join(manifestDir, f));
  const results = [];
  for (const file of files) {
    try {
      const r = await recoverManifestFile(file);
      results.push(r);
    } catch (e) {
      const inputError = isInputOrIdentityError(e);
      results.push({
        file, skipped: false, ok: false, manualReviewRequired: false,
        inputError, errorCode: e && e.code || null, error: String(e && e.message || e),
      });
    }
  }
  return summarizeRecoveryResults(results, { manifestDir });
}

module.exports = {
  MANIFEST_SCHEMA_VERSION,
  LEGACY_FIX03_SCHEMA_VERSION,
  LEGACY_FIX02_SCHEMA_VERSION,
  SUPPORTED_MANIFEST_SCHEMA_VERSIONS,
  MANIFEST_STATUSES,
  RECORD_KINDS,
  OVERALL_STATUS,
  RECOVERY_EXIT_CODES,
  resolveManifestDir,
  createManifest,
  validateManifest,
  manifestFilePath,
  writeManifestAtomic,
  fsyncDirectory,
  readManifest,
  addRecord,
  getTrustedPairs,
  hasDelimitedToken,
  hasRunTagPathSegment,
  cleanupRunStrict,
  recoverManifestFile,
  recoverPendingManifests,
  summarizeRecoveryResults,
  appendHistory,
};
