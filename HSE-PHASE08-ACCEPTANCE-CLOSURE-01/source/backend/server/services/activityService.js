'use strict';

const crypto = require('crypto');
const {
  AGGREGATE_TYPES,
  OUTBOX_EVENT_TYPE,
  MOBILE_PERMISSION_CODES,
  ContractError,
  hasAnyPermission,
} = require('../constants/r03Contracts');
const syncOutboxService = require('./syncOutboxService');
const { enqueueOutbox } = syncOutboxService;

const ACTIVITY_KINDS = new Set([
  'daily_training',
  'monthly_training',
  'weekly_meeting',
  'driver_three_check',
  'onboarding',
]);

// 复用既有冻结权限码（r03Contracts.MOBILE_PERMISSION_CODES），绝不新增权限码或改默认权限矩阵
const ACTIVITY_REVIEW_PERMISSION = 'hse:mobile:activity:review';
if (!MOBILE_PERMISSION_CODES.includes(ACTIVITY_REVIEW_PERMISSION)) {
  throw new Error('r03Contracts.MOBILE_PERMISSION_CODES 缺少既有权限码 hse:mobile:activity:review');
}

const GLOBAL_TOWN_ROLES = new Set(['admin', 'system_admin', 'hse_manager']);
const TOWN_SCOPE_PATTERN = /(镇|乡|街道|公园|作业中心)$/u;

function isProvided(value) {
  return value !== undefined && value !== null && !(typeof value === 'string' && value.trim() === '');
}

function townOfDept(department) {
  return String(department || '')
    .replace(/(片区|[\d一二三四五六七八九十百]+班)$/u, '')
    .trim();
}

function isSameNumber(left, right) {
  if (left === null || left === undefined || left === '') return false;
  if (right === null || right === undefined || right === '') return false;
  const a = Number(left);
  const b = Number(right);
  return Number.isFinite(a) && Number.isFinite(b) && a === b;
}

function assertNoForgedSubmitter(actor, raw) {
  for (const key of [
    'submitterUserId',
    'submitterEmployeeId',
    'submitter_user_id',
    'submitter_employee_id',
  ]) {
    if (isProvided(raw[key])) {
      throw new ContractError(403, 'FORGED_SUBMITTER_IDENTITY', '不允许指定或伪造提交人身份');
    }
  }
  for (const key of ['userId', 'user_id']) {
    if (isProvided(raw[key]) && !isSameNumber(raw[key], actor.userId)) {
      throw new ContractError(403, 'FORGED_SUBMITTER_IDENTITY', '不允许指定或伪造提交人身份');
    }
  }
  for (const key of ['employeeId', 'employee_id']) {
    if (isProvided(raw[key]) && !isSameNumber(raw[key], actor.employeeId)) {
      throw new ContractError(403, 'FORGED_SUBMITTER_IDENTITY', '不允许指定或伪造提交人身份');
    }
  }
  for (const key of ['submitterName', 'submitter_name']) {
    if (isProvided(raw[key]) && String(raw[key]).trim() !== String(actor.employeeName || '').trim()) {
      throw new ContractError(403, 'FORGED_SUBMITTER_IDENTITY', '不允许指定或伪造提交人身份');
    }
  }
}

function roleLabelOf(role) {
  if (role === 'township_manager') return '乡镇主管';
  if (GLOBAL_TOWN_ROLES.has(role)) return '管理员';
  return null;
}

function isPositiveInt(value) {
  const n = typeof value === 'number' ? value : Number(value);
  return Number.isSafeInteger(n) && n > 0;
}

function isValidDateOnly(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const ms = Date.parse(`${value}T00:00:00Z`);
  if (!Number.isFinite(ms)) return false;
  return new Date(ms).toISOString().slice(0, 10) === value;
}

function beijingParts(nowMs = Date.now()) {
  const bj = new Date(nowMs + 8 * 60 * 60 * 1000);
  const iso = bj.toISOString();
  return {
    yyyymmdd: iso.slice(0, 10).replace(/-/g, ''),
    yyyymmddhhmmss: iso.replace(/[-:T]/g, '').slice(0, 14),
  };
}

function normalizeAttachmentInput(input) {
  const raw = input.attachments !== undefined ? input.attachments : input.attachmentIds;
  const attachmentIds = [];
  const slotAssignments = {};

  if (Array.isArray(raw)) {
    for (const id of raw) {
      if (id !== null && id !== undefined && id !== '') attachmentIds.push(id);
    }
  } else if (raw && typeof raw === 'object') {
    for (const [slot, rawIds] of Object.entries(raw)) {
      const list = Array.isArray(rawIds)
        ? rawIds
        : rawIds !== null && rawIds !== undefined && rawIds !== ''
          ? [rawIds]
          : [];
      for (const id of list) {
        if (id === null || id === undefined || id === '') continue;
        attachmentIds.push(id);
        slotAssignments[String(id)] = slot;
      }
    }
  }

  const seen = new Set();
  const uniqueIds = [];
  for (const id of attachmentIds) {
    const key = String(id);
    if (!seen.has(key)) {
      seen.add(key);
      uniqueIds.push(id);
    }
  }
  return { attachmentIds: uniqueIds, slotAssignments };
}

function validateActivityInput(actor, input) {
  const raw = input && typeof input === 'object' ? input : {};
  const permissions = Array.isArray(actor && actor.permissions) ? actor.permissions : [];

  if (!actor || !isPositiveInt(actor.userId) || !isPositiveInt(actor.employeeId)) {
    throw new ContractError(400, 'INVALID_ACTOR', '缺少有效的提交人 userId/employeeId 身份');
  }

  assertNoForgedSubmitter(actor, raw);

  const activityKind = raw.activityKind;
  if (!ACTIVITY_KINDS.has(activityKind)) {
    throw new ContractError(400, 'INVALID_ACTIVITY_KIND', 'activityKind 必须是 5 种合法活动类别之一');
  }

  const requiredPermission =
    activityKind === 'monthly_training'
      ? 'hse:mobile:activity:submit-monthly'
      : 'hse:mobile:activity:submit-town';
  if (!hasAnyPermission(permissions, [requiredPermission])) {
    throw new ContractError(403, 'FORBIDDEN', '无权提交该类别活动');
  }

  const stateCode = raw.stateCode === undefined || raw.stateCode === null ? 'uploaded' : raw.stateCode;
  if (stateCode !== 'uploaded' && stateCode !== 'not_held') {
    throw new ContractError(400, 'INVALID_STATE_CODE', 'stateCode 只能是 uploaded 或 not_held');
  }

  let noReason = null;
  if (stateCode === 'not_held') {
    noReason = typeof raw.noReason === 'string' ? raw.noReason.trim() : '';
    if (noReason.length < 1 || noReason.length > 100) {
      throw new ContractError(400, 'NO_REASON_REQUIRED', '未开展原因必填且长度须为 1~100 字');
    }
  }

  const month = raw.month;
  if (typeof month !== 'string' || !/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) {
    throw new ContractError(400, 'INVALID_MONTH', 'month 必须符合 YYYY-MM 格式');
  }

  const hasTown = raw.town !== undefined;
  let town = null;
  if (hasTown) {
    town = typeof raw.town === 'string' ? raw.town.trim() : '';
    if (!town || town.length > 64) {
      throw new ContractError(400, 'INVALID_TOWN', 'town 必填且长度不能超过 64 字');
    }
  }

  const rawWeekStart = raw.weekStart !== undefined ? raw.weekStart : raw.week_start;
  const rawWeekEnd = raw.weekEnd !== undefined ? raw.weekEnd : raw.week_end;
  const hasWeekStart = rawWeekStart !== undefined && rawWeekStart !== null && rawWeekStart !== '';
  const hasWeekEnd = rawWeekEnd !== undefined && rawWeekEnd !== null && rawWeekEnd !== '';
  let weekStart = null;
  let weekEnd = null;
  if (hasWeekStart || hasWeekEnd) {
    if (
      !hasWeekStart ||
      !hasWeekEnd ||
      !isValidDateOnly(rawWeekStart) ||
      !isValidDateOnly(rawWeekEnd)
    ) {
      throw new ContractError(400, 'INVALID_WEEK_RANGE', 'weekStart/weekEnd 必须同时提供合法日期');
    }
    const diffDays =
      (Date.parse(`${rawWeekEnd}T00:00:00Z`) - Date.parse(`${rawWeekStart}T00:00:00Z`)) /
      86400000;
    if (diffDays !== 6) {
      throw new ContractError(400, 'INVALID_WEEK_RANGE', 'weekEnd 必须与 weekStart 相差 6 天');
    }
    weekStart = rawWeekStart;
    weekEnd = rawWeekEnd;
  }

  let clientRequestId;
  if (raw.clientRequestId === undefined || raw.clientRequestId === null) {
    clientRequestId = crypto.randomUUID();
  } else if (
    typeof raw.clientRequestId !== 'string' ||
    !raw.clientRequestId.trim() ||
    raw.clientRequestId.trim().length > 64
  ) {
    throw new ContractError(400, 'INVALID_CLIENT_REQUEST_ID', 'clientRequestId 必须是非空且不超过 64 字符的字符串');
  } else {
    clientRequestId = raw.clientRequestId.trim();
  }

  let trainDate = raw.trainDate !== undefined ? raw.trainDate : raw.train_date || null;
  if (trainDate === '') trainDate = null;
  if (trainDate !== null && !isValidDateOnly(trainDate)) {
    throw new ContractError(400, 'INVALID_TRAIN_DATE', 'trainDate 必须是合法的 YYYY-MM-DD 日期');
  }

  let subjectEmployeeId = null;
  if (raw.subjectEmployeeId !== undefined && raw.subjectEmployeeId !== null && raw.subjectEmployeeId !== '') {
    if (!isPositiveInt(raw.subjectEmployeeId)) {
      throw new ContractError(400, 'INVALID_SUBJECT_EMPLOYEE', 'subjectEmployeeId 必须是正整数');
    }
    subjectEmployeeId = Number(raw.subjectEmployeeId);
  }

  for (const key of ['submitterDept', 'submitter_dept']) {
    const val = raw[key];
    if (val !== undefined && val !== null) {
      if (typeof val !== 'string' || val.trim().length > 100) {
        throw new ContractError(400, 'INVALID_SUBMITTER_DEPT', 'submitterDept 长度不能超过 100 字');
      }
    }
  }

  return {
    activityKind,
    stateCode,
    noReason,
    month,
    town,
    hasTown,
    weekStart,
    weekEnd,
    clientRequestId,
    trainDate,
    subjectEmployeeId,
    trainingCategory:
      typeof raw.trainingCategory === 'string' && raw.trainingCategory.trim()
        ? raw.trainingCategory.trim().slice(0, 32)
        : null,
    remark: typeof raw.remark === 'string' && raw.remark.trim() ? raw.remark.trim().slice(0, 200) : null,
    hireDateSnapshot:
      raw.hireDateSnapshot && isValidDateOnly(raw.hireDateSnapshot) ? raw.hireDateSnapshot : null,
    submitterRoleLabel: roleLabelOf(actor.role),
  };
}

function toActivityResult(row, idempotentReplay, extra = {}) {
  return {
    id: String(row.id),
    bizUuid: row.biz_uuid,
    recordNo: row.record_no,
    syncRevision: Number(row.sync_revision),
    idempotentReplay,
    ...extra,
  };
}

const FINGERPRINT_SCALAR_FIELDS = Object.freeze([
  'submitterUserId',
  'submitterEmployeeId',
  'activityKind',
  'month',
  'weekStart',
  'weekEnd',
  'trainDate',
  'town',
  'submitterDept',
  'stateCode',
  'trainingCategory',
  'noReason',
  'remark',
  'hireDateSnapshot',
  'subjectEmployeeId',
  'subjectCodeSnapshot',
  'subjectNameSnapshot',
]);
const FINGERPRINT_FIELDS = Object.freeze([...FINGERPRINT_SCALAR_FIELDS, 'attachments']);
const NUMERIC_FINGERPRINT_FIELDS = new Set([
  'submitterUserId',
  'submitterEmployeeId',
  'subjectEmployeeId',
]);
const DATE_FINGERPRINT_FIELDS = new Set(['weekStart', 'weekEnd', 'trainDate', 'hireDateSnapshot']);

const INSERT_ACTIVITY_COLUMNS = Object.freeze([
  'record_no',
  'batch_no',
  'activity_kind',
  'training_category',
  'state_code',
  'no_reason',
  'submitter_user_id',
  'submitter_employee_id',
  'submitter_name',
  'submitter_dept',
  'submitter_role_label',
  'town',
  'month',
  'train_date',
  'week_start',
  'week_end',
  'subject_employee_id',
  'subject_code_snapshot',
  'subject_name_snapshot',
  'hire_date_snapshot',
  'client_request_id',
  'remark',
]);

const INSERT_ACTIVITY_SQL = `INSERT INTO public.training_activity_records
         (${INSERT_ACTIVITY_COLUMNS.join(', ')})
       VALUES (${INSERT_ACTIVITY_COLUMNS.map((_, i) => `$${i + 1}`).join(', ')})
       RETURNING *`;

const EXISTING_BOUND_ATTACHMENTS_SQL = `SELECT id, slot FROM public.biz_attachments
    WHERE biz_type = 'training_activity' AND biz_id = $1 AND status = 'bound'
    ORDER BY id`;

function toNullableNumber(value) {
  if (value === null || value === undefined || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function toNullableTrimmedString(value) {
  if (value === null || value === undefined) return null;
  const s = String(value).trim();
  return s === '' ? null : s;
}

/**
 * date 列在 pg 驱动下返回本地零点 Date（postgres-date），其余侧为 'YYYY-MM-DD' 字符串，统一归一为 'YYYY-MM-DD'。
 */
function toDateOnlyOrNull(value) {
  if (value === null || value === undefined || value === '') return null;
  if (value instanceof Date) {
    if (!Number.isFinite(value.getTime())) return null;
    const y = String(value.getFullYear()).padStart(4, '0');
    const m = String(value.getMonth() + 1).padStart(2, '0');
    const d = String(value.getDate()).padStart(2, '0');
    return `${y}-${m}-${d}`;
  }
  const s = String(value).trim();
  if (!s) return null;
  const m = s.match(/^(\d{4}-\d{2}-\d{2})/);
  return m ? m[1] : s;
}

function canonicalizeAttachmentPairs(value) {
  if (!Array.isArray(value)) return [];
  const pairs = value.map((item) => {
    if (Array.isArray(item)) {
      return [
        item[0] === null || item[0] === undefined || item[0] === '' ? 'scene' : String(item[0]),
        item[1] === null || item[1] === undefined ? '' : String(item[1]).trim(),
      ];
    }
    return [
      item && item.slot !== null && item.slot !== undefined && item.slot !== '' ? String(item.slot) : 'scene',
      item && item.attachmentId !== null && item.attachmentId !== undefined
        ? String(item.attachmentId).trim()
        : '',
    ];
  });
  pairs.sort((a, b) => {
    if (a[0] !== b[0]) return a[0] < b[0] ? -1 : 1;
    if (a[1] !== b[1]) return a[1] < b[1] ? -1 : 1;
    return 0;
  });
  return pairs;
}

function normalizeFingerprintField(key, value) {
  if (key === 'attachments') return canonicalizeAttachmentPairs(value);
  if (NUMERIC_FINGERPRINT_FIELDS.has(key)) return toNullableNumber(value);
  if (DATE_FINGERPRINT_FIELDS.has(key)) return toDateOnlyOrNull(value);
  return toNullableTrimmedString(value);
}

function canonicalizeForFingerprint(canonicalObject) {
  const source = canonicalObject && typeof canonicalObject === 'object' ? canonicalObject : {};
  return FINGERPRINT_FIELDS.map((key) => normalizeFingerprintField(key, source[key]));
}

function computeRequestFingerprint(canonicalObject) {
  return crypto
    .createHash('sha256')
    .update(JSON.stringify(canonicalizeForFingerprint(canonicalObject)), 'utf8')
    .digest('hex');
}

function isFingerprintMatch(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  return crypto.timingSafeEqual(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8'));
}

/**
 * 从库内行（或即将入库的同列名对象）构造指纹输入，键映射两侧完全共用。
 */
function canonicalFromRowLike(row, attachmentPairs) {
  return {
    submitterUserId: row.submitter_user_id,
    submitterEmployeeId: row.submitter_employee_id,
    activityKind: row.activity_kind,
    month: row.month,
    weekStart: row.week_start,
    weekEnd: row.week_end,
    trainDate: row.train_date,
    town: row.town,
    submitterDept: row.submitter_dept,
    stateCode: row.state_code,
    trainingCategory: row.training_category,
    noReason: row.no_reason,
    remark: row.remark,
    hireDateSnapshot: row.hire_date_snapshot,
    subjectEmployeeId: row.subject_employee_id,
    subjectCodeSnapshot: row.subject_code_snapshot,
    subjectNameSnapshot: row.subject_name_snapshot,
    attachments: attachmentPairs,
  };
}

function buildBusinessRowValues(valid, actor, resolved) {
  return {
    activity_kind: valid.activityKind,
    training_category: valid.trainingCategory,
    state_code: valid.stateCode,
    no_reason: valid.noReason,
    submitter_user_id: Number(actor.userId),
    submitter_employee_id: Number(actor.employeeId),
    submitter_dept: resolved.submitterDept,
    town: resolved.town,
    month: valid.month,
    train_date: valid.trainDate,
    week_start: valid.weekStart,
    week_end: valid.weekEnd,
    subject_employee_id: valid.subjectEmployeeId,
    subject_code_snapshot: resolved.subjectCode,
    subject_name_snapshot: resolved.subjectName,
    hire_date_snapshot: valid.hireDateSnapshot,
    remark: valid.remark,
  };
}

/**
 * 服务端侧公共字段解析（提交部门/最终 town/目标员工有效性及 DB 真值快照）。
 * 重放路径与新建路径共用同一实现，保证规范化口径一致；WP-C 在角色分支前统一拦截不存在或软删员工。
 */
async function resolveServerActivityFields(queryable, { actor, valid, rawInput, isGlobalRole }) {
  const userRes = await queryable.query('SELECT department FROM public.users WHERE id = $1', [
    actor.userId,
  ]);
  const userRow = (userRes.rows && userRes.rows[0]) || null;
  const serverDept =
    userRow && userRow.department != null && String(userRow.department).trim()
      ? String(userRow.department).trim()
      : null;
  const serverDeptText = serverDept || '';
  const serverTown = townOfDept(serverDeptText);

  for (const key of ['submitterDept', 'submitter_dept']) {
    const val = rawInput[key];
    if (isProvided(val) && String(val).trim() !== serverDeptText) {
      throw new ContractError(403, 'SUBMITTER_DEPT_FORBIDDEN', '提交部门须由服务端确定，不可伪造');
    }
  }
  // training_activity_records.submitter_dept 为 NOT NULL 列：服务端部门缺失时仅回退占位文本，绝不取客户端值
  const submitterDept = (serverDept || '未填写').slice(0, 100);

  let town;
  if (isGlobalRole) {
    town = valid.hasTown ? valid.town : serverTown;
    if (!town || town.length > 64) {
      throw new ContractError(400, 'INVALID_TOWN', 'town 必填且长度不能超过 64 字');
    }
  } else {
    if (!serverTown || !TOWN_SCOPE_PATTERN.test(serverTown)) {
      throw new ContractError(
        400,
        'TOWN_UNRESOLVED',
        '无法从当前账号部门解析所属乡镇，请联系管理员维护部门'
      );
    }
    if (valid.hasTown && valid.town !== serverTown) {
      throw new ContractError(403, 'TOWN_SCOPE_FORBIDDEN', '禁止跨乡镇或伪造乡镇提交');
    }
    town = serverTown;
  }

  let subjectCode = null;
  let subjectName = null;
  if (valid.subjectEmployeeId !== null) {
    const empRes = await queryable.query(
      `SELECT name, employee_code, department, is_deleted FROM public.employee WHERE id = $1`,
      [valid.subjectEmployeeId]
    );
    const emp = (empRes.rows && empRes.rows[0]) || null;
    // 所有角色（含 admin/system_admin/hse_manager）统一在进入角色分支前校验，绝不依赖非全局补充查询
    if (!emp || emp.is_deleted === true) {
      throw new ContractError(404, 'SUBJECT_EMPLOYEE_NOT_FOUND', '目标员工不存在或已失效');
    }

    const subjectDept = emp.department !== undefined ? emp.department : null;
    if (!isGlobalRole && valid.activityKind === 'onboarding' && subjectDept != null && String(subjectDept).trim()) {
      const subjectTown = townOfDept(subjectDept);
      if (!subjectTown || subjectTown !== town) {
        throw new ContractError(403, 'TOWN_SCOPE_FORBIDDEN', '禁止跨乡镇替其他乡镇员工提交入职培训');
      }
    }

    subjectCode = emp.employee_code != null ? String(emp.employee_code).slice(0, 50) : null;
    subjectName = emp.name != null ? String(emp.name).slice(0, 100) : null;
  }

  return { town, submitterDept, subjectCode, subjectName };
}

/**
 * 请求侧附件规范化列表：槽位解析规则与 bindAttachments 完全一致
 * （显式 slotAssignments 优先，否则取 biz_attachments 当前 slot，再回退 'scene'）。
 */
async function resolveRequestAttachmentPairs(queryable, rawInput) {
  const { attachmentIds, slotAssignments } = normalizeAttachmentInput(rawInput);
  if (attachmentIds.length === 0) return [];

  const res = await queryable.query(
    'SELECT id, slot FROM public.biz_attachments WHERE id = ANY($1::bigint[])',
    [attachmentIds.map((id) => String(id).trim())]
  );
  const byId = new Map();
  for (const r of res.rows || []) {
    if (r && r.id !== null && r.id !== undefined) byId.set(String(r.id), r);
  }

  const seen = new Set();
  const pairs = [];
  for (const id of attachmentIds) {
    const idStr = String(id).trim();
    if (seen.has(idStr)) continue;
    seen.add(idStr);
    const dbRow = byId.get(idStr);
    const assigned = slotAssignments ? slotAssignments[String(id)] : undefined;
    const slot =
      assigned !== undefined && assigned !== null
        ? String(assigned)
        : dbRow && dbRow.slot
          ? String(dbRow.slot)
          : 'scene';
    pairs.push({ slot, attachmentId: idStr });
  }
  return pairs;
}

async function loadBoundAttachmentPairs(queryable, bizId) {
  const res = await queryable.query(EXISTING_BOUND_ATTACHMENTS_SQL, [Number(bizId)]);
  return (res.rows || []).map((r) => ({
    slot: r && r.slot !== null && r.slot !== undefined && r.slot !== '' ? String(r.slot) : 'scene',
    attachmentId: r && r.id !== null && r.id !== undefined ? String(r.id).trim() : '',
  }));
}

/**
 * 幂等命中已有记录时的归属与内容核对：归属不符直接 409（不查附件不泄露字段）；
 * 内容或附件集合指纹不符抛 409，由外层事务 ROLLBACK。
 */
async function assertReplayMatches(queryable, { existing, actor, valid, rawInput, isGlobalRole }) {
  if (!isSameNumber(existing.submitter_user_id, actor.userId)) {
    throw new ContractError(409, 'CLIENT_REQUEST_ID_CONFLICT', '请求标识冲突');
  }

  const resolved = await resolveServerActivityFields(queryable, {
    actor,
    valid,
    rawInput,
    isGlobalRole,
  });
  const requestPairs = await resolveRequestAttachmentPairs(queryable, rawInput);
  const boundPairs = await loadBoundAttachmentPairs(queryable, existing.id);

  const insertShape = buildBusinessRowValues(valid, actor, resolved);
  const requestFingerprint = computeRequestFingerprint(canonicalFromRowLike(insertShape, requestPairs));
  const existingFingerprint = computeRequestFingerprint(canonicalFromRowLike(existing, boundPairs));

  if (!isFingerprintMatch(requestFingerprint, existingFingerprint)) {
    throw new ContractError(409, 'CLIENT_REQUEST_ID_CONFLICT', '相同幂等键对应不同请求内容');
  }
}

function makeActivityError(httpStatus, code, message) {
  const err = new ContractError(httpStatus, code, message);
  err.code = code;
  return err;
}

function businessDecisionError(missing, gbd, message) {
  const err = makeActivityError(400, 'BUSINESS_DECISION_REQUIRED', message);
  err.missing = missing;
  err.gbd = gbd;
  err.extra = { code: 'BUSINESS_DECISION_REQUIRED', missing, gbd };
  return err;
}

/**
 * 活动批次提交（事务内版本）：业务行 + 附件绑定 + Outbox 全部写入传入的 client，绝不自开/提交事务。
 * 供外层已持有事务的 Service 复用；独立提交入口请用 createActivityWithOutbox。
 */
async function createActivityInTx(client, { actor, input } = {}) {
  syncOutboxService.assertTransactionClient(client);
  const rawInput = input && typeof input === 'object' ? input : {};
  const valid = validateActivityInput(actor || {}, rawInput);
  const isGlobalRole = GLOBAL_TOWN_ROLES.has(actor.role);
  return runCreateActivityInTx(client, { actor, rawInput, valid, isGlobalRole });
}

async function runCreateActivityInTx(client, { actor, rawInput, valid, isGlobalRole }) {
  await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [
    `client_request:${valid.clientRequestId}`,
  ]);

  const existingRes = await client.query(
    `SELECT * FROM public.training_activity_records WHERE client_request_id = $1`,
    [valid.clientRequestId]
  );
  if (existingRes.rows && existingRes.rows[0]) {
    const existing = existingRes.rows[0];
    await assertReplayMatches(client, { existing, actor, valid, rawInput, isGlobalRole });
    return toActivityResult(existing, true);
  }

  const resolved = await resolveServerActivityFields(client, {
    actor,
    valid,
    rawInput,
    isGlobalRole,
  });

  const prefix = valid.activityKind === 'onboarding' ? 'TO' : 'TR';
  const nowMs = Date.now();
  const { yyyymmdd, yyyymmddhhmmss } = beijingParts(nowMs);
  const lockKey = `record_no:${prefix}${yyyymmdd}`;
  await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [lockKey]);

  const seqRes = await client.query(
    `SELECT COALESCE(MAX(CAST(right(record_no, 4) AS integer)), 0) + 1 AS next_no
       FROM public.training_activity_records
      WHERE record_no LIKE $1 AND right(record_no, 4) ~ '^[0-9]{4}$'`,
    [`${prefix}${yyyymmdd}-%`]
  );
  const nextNo = Number(seqRes.rows && seqRes.rows[0] ? seqRes.rows[0].next_no : 1) || 1;
  const recordNo = `${prefix}${yyyymmdd}-${String(nextNo).padStart(4, '0')}`;
  const batchNo = `B${yyyymmddhhmmss}-${crypto.randomBytes(3).toString('hex').toUpperCase()}`.slice(0, 32);

  const insertRow = {
    record_no: recordNo,
    batch_no: batchNo,
    ...buildBusinessRowValues(valid, actor, resolved),
    submitter_name: actor.employeeName ? String(actor.employeeName).slice(0, 100) : '',
    submitter_role_label: valid.submitterRoleLabel ? String(valid.submitterRoleLabel).slice(0, 32) : null,
    client_request_id: valid.clientRequestId,
  };
  const insertRes = await client.query(
    INSERT_ACTIVITY_SQL,
    INSERT_ACTIVITY_COLUMNS.map((col) => insertRow[col])
  );

  const inserted = insertRes.rows[0];
  const { attachmentIds, slotAssignments } = normalizeAttachmentInput(rawInput);
  if (attachmentIds.length > 0) {
    // 附件服务：仅使用传入的事务 client（校验归属/staging 并绑定 slot）；失败抛错回滚业务行与 Outbox
    const { bindAttachments } = require('./attachmentService');
    if (typeof bindAttachments !== 'function') {
      throw new Error('attachmentService.bindAttachments 未实现');
    }
    await bindAttachments(client, {
      attachmentIds,
      bizType: 'training_activity',
      bizId: Number(inserted.id),
      slotAssignments,
      userId: actor.userId,
    });
  }

  await enqueueOutbox(client, {
    aggregateType: AGGREGATE_TYPES.ACTIVITY,
    aggregateId: Number(inserted.id),
    syncRevision: Number(inserted.sync_revision),
    eventType: OUTBOX_EVENT_TYPE.UPSERT,
    payload: {
      aggregateType: AGGREGATE_TYPES.ACTIVITY,
      bizUuid: inserted.biz_uuid,
      recordNo: inserted.record_no,
      activityKind: valid.activityKind,
      syncRevision: Number(inserted.sync_revision),
    },
  });

  return toActivityResult(inserted, false, {
    batchNo: inserted.batch_no,
    outboxEnqueued: true,
  });
}

/**
 * 活动批次提交：业务行 + 附件绑定 + Outbox 同一 PG 事务提交（不同步调用飞书）。
 */
async function createActivityWithOutbox({ dbPool, actor, input }) {
  if (!dbPool || typeof dbPool.connect !== 'function') {
    throw new Error('createActivityWithOutbox: 缺少有效的 dbPool');
  }
  const rawInput = input && typeof input === 'object' ? input : {};
  const valid = validateActivityInput(actor || {}, rawInput);
  const isGlobalRole = GLOBAL_TOWN_ROLES.has(actor.role);
  const client = await dbPool.connect();

  try {
    await client.query('BEGIN');
    const result = await runCreateActivityInTx(client, { actor, rawInput, valid, isGlobalRole });
    await client.query('COMMIT');
    return result;
  } catch (err) {
    try {
      await client.query('ROLLBACK');
    } catch (_) {
      // 保留原始错误
    }

    // 并发同 clientRequestId 冲突：整事务回滚后核对归属再决定幂等返回或 409 冲突（只读核对，不参与写入）
    if (
      err &&
      err.code === '23505' &&
      (String(err.constraint || '').includes('client_request_id') ||
        String(err.message || '').includes('client_request_id'))
    ) {
      const replay = await dbPool.query(
        `SELECT * FROM public.training_activity_records WHERE client_request_id = $1`,
        [valid.clientRequestId]
      );
      if (replay.rows && replay.rows[0]) {
        await assertReplayMatches(dbPool, {
          existing: replay.rows[0],
          actor,
          valid,
          rawInput,
          isGlobalRole,
        });
        return toActivityResult(replay.rows[0], true);
      }
    }
    throw err;
  } finally {
    client.release();
  }
}

// ============================================================
// 审核 / 作废扩展（事务安全，供 T3 / T4 与 T0B-Lead 集成）
// 约束：
//   - 不新增权限码、不修改默认权限矩阵：默认使用既有 hse:mobile:activity:review；
//   - 状态规则默认只覆盖无争议规则：record_status='active' 且 review_status='pending' 可审为
//     approved/rejected；改判（rejected→approved / approved→rejected）属 GBD-15 未裁决项，
//     默认禁止（409），仅在调用方显式传 options.allowedTransitions 后开放；
//   - 非全局审核人的数据乡镇范围属 GBD-16 未裁决项：未显式传 options.allowedTowns 或
//     options.rowScopeFilter（且未显式 allowAllTowns）时 fail-closed 抛 BUSINESS_DECISION_REQUIRED；
//   - 联动钩子 options.onApprovedInTx / options.onRejectedInTx / options.onVoidedInTx /
//     options.onReviewedInTx 默认不启用，由调用方显式注入函数并传入同一事务 client；
//   - *InTx 系列函数只使用传入 client，绝不 BEGIN/COMMIT/ROLLBACK/release。
// ============================================================

const ACTIVITY_OPTS_KEYS = [
  'permissions',
  'allowedTransitions',
  'allowedTowns',
  'applyAllowedTownsToGlobal',
  'allowAllTowns',
  'rowScopeFilter',
  'authorizeVoid',
  'enqueueFn',
  'outboxPayload',
  'hookPolicy',
  'inductionPolicy',
  'onApprovedInTx',
  'onRejectedInTx',
  'onVoidedInTx',
  'onReviewedInTx',
];

function mergeActivityOptions(params = {}) {
  const opts = { ...((params && params.options) || {}) };
  for (const k of ACTIVITY_OPTS_KEYS) {
    if (params && params[k] !== undefined) opts[k] = params[k];
  }
  return opts;
}

function resolvePermissionsForActor(actor, opts) {
  if (Array.isArray(opts.permissions)) return opts.permissions;
  if (actor && Array.isArray(actor.permissions)) return actor.permissions;
  return [];
}

function assertReviewerIdentityAndPermission(actor, opts) {
  if (!actor || !isPositiveInt(actor.employeeId)) {
    throw makeActivityError(400, 'INVALID_ACTOR', '审核/作废操作缺少有效的 actor.employeeId 身份');
  }
  const permissions = resolvePermissionsForActor(actor, opts);
  if (!hasAnyPermission(permissions, [ACTIVITY_REVIEW_PERMISSION])) {
    throw makeActivityError(403, 'FORBIDDEN', '缺少活动审核权限（hse:mobile:activity:review）');
  }
}

async function assertActivityRowScope(client, row, actor, opts) {
  if (typeof opts.rowScopeFilter === 'function') {
    const allowed = await opts.rowScopeFilter({ client, actor, activity: row });
    if (allowed === false) {
      throw makeActivityError(403, 'TOWN_SCOPE_FORBIDDEN', '无权审核/作废该乡镇的活动记录');
    }
    return;
  }
  if (Array.isArray(opts.allowedTowns)) {
    if (GLOBAL_TOWN_ROLES.has(actor.role) && !opts.applyAllowedTownsToGlobal) return;
    if (!opts.allowedTowns.map(String).includes(String(row.town))) {
      throw makeActivityError(403, 'TOWN_SCOPE_FORBIDDEN', '禁止跨乡镇审核/作废活动记录');
    }
    return;
  }
  if (GLOBAL_TOWN_ROLES.has(actor.role) || opts.allowAllTowns === true) return;

  throw businessDecisionError(
    ['options.allowedTowns|options.rowScopeFilter|options.allowAllTowns'],
    ['GBD-16', 'GBD-06'],
    '非全局审核角色的审核数据范围（本镇/全局）尚未完成 GBD-16 裁决：请显式传入 options.allowedTowns 或 options.rowScopeFilter，不默认放行'
  );
}

async function lockActiveActivityForUpdate(client, activityId, { voidedCode = 'ACTIVITY_VOIDED' } = {}) {
  if (!isPositiveInt(activityId)) {
    throw makeActivityError(400, 'INVALID_ACTIVITY_ID', 'activityId 必须是正整数');
  }
  const id = Number(activityId);
  const res = await client.query(
    'SELECT * FROM public.training_activity_records WHERE id = $1 FOR UPDATE',
    [id]
  );
  const row = (res.rows && res.rows[0]) || null;
  if (!row) throw makeActivityError(404, 'ACTIVITY_NOT_FOUND', '活动记录不存在');
  if (row.record_status !== 'active') {
    throw makeActivityError(
      409,
      row.record_status === 'voided' ? voidedCode : 'ACTIVITY_VOIDED',
      '活动记录已作废，不可执行该操作'
    );
  }
  return row;
}

async function runReviewTransaction(bodyFn, dbPool) {
  if (!dbPool || typeof dbPool.connect !== 'function') {
    throw new Error('dbPool 无效：必须提供 connect()');
  }
  const client = await dbPool.connect();
  try {
    await client.query('BEGIN');
    const result = await bodyFn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    try {
      await client.query('ROLLBACK');
    } catch (_) {
      // 保留原始错误
    }
    throw err;
  } finally {
    client.release();
  }
}

/**
 * 事务内审核活动（approved / rejected）：
 *   - 行 FOR UPDATE、record_status='active'、既有权限码 activity:review；
 *   - 默认状态流转：pending -> approved | rejected（改判需显式 options.allowedTransitions）；
 *   - 驳回必须给非空 rejectReason（1~200 字）；
 *   - reviewer_employee_id / reviewer_name 仅取服务端 actor，拒绝客户端传入；
 *   - sync_revision + 1 与同事务 Outbox upsert；
 *   - 可选钩子（同一 client，默认不启用）：
 *       options.onApprovedInTx(client, updatedRow, hookPolicy, { actor })
 *       options.onRejectedInTx(client, updatedRow, hookPolicy, { actor })
 *       options.onReviewedInTx(client, updatedRow, hookPolicy, { actor })
 */
async function reviewActivityInTx(client, params = {}) {
  syncOutboxService.assertTransactionClient(client);
  const opts = mergeActivityOptions(params);
  const actor = params.actor || {};
  assertReviewerIdentityAndPermission(actor, opts);

  const activityId = params.activityId !== undefined ? params.activityId : params.id;
  const row = await lockActiveActivityForUpdate(client, activityId);
  await assertActivityRowScope(client, row, actor, opts);

  const rawTarget = params.reviewStatus !== undefined ? params.reviewStatus : params.action;
  const target = rawTarget === 'approve' ? 'approved' : rawTarget === 'reject' ? 'rejected' : rawTarget;
  if (target !== 'approved' && target !== 'rejected') {
    throw makeActivityError(400, 'INVALID_REVIEW_STATUS', '审核结论必须为 approved 或 rejected');
  }

  const defaultTransitions = { pending: ['approved', 'rejected'] };
  const transitions = opts.allowedTransitions
    ? { ...defaultTransitions, ...opts.allowedTransitions }
    : defaultTransitions;
  const allowedNext = Array.isArray(transitions[row.review_status]) ? transitions[row.review_status] : [];
  if (!allowedNext.includes(target)) {
    throw makeActivityError(
      409,
      row.review_status === 'pending' ? 'ACTIVITY_INVALID_REVIEW_TRANSITION' : 'ACTIVITY_ALREADY_REVIEWED',
      row.review_status === 'pending'
        ? `不允许从 ${row.review_status} 变更为 ${target}`
        : '活动已完成审核，改判（rejected->approved / approved->rejected）需显式裁决后配置 allowedTransitions'
    );
  }

  const rawRejectReason =
    params.rejectReason !== undefined ? params.rejectReason : params.reject_reason;
  let rejectReason = null;
  if (target === 'rejected') {
    rejectReason = typeof rawRejectReason === 'string' ? rawRejectReason.trim() : '';
    if (!rejectReason || rejectReason.length > 200) {
      throw makeActivityError(400, 'REJECT_REASON_REQUIRED', '驳回时必须填写 1~200 字的 rejectReason');
    }
  }
  const rawNote = params.reviewNote !== undefined ? params.reviewNote : params.review_note;
  const reviewNote =
    typeof rawNote === 'string' && rawNote.trim() ? rawNote.trim().slice(0, 200) : null;

  const upd = await client.query(
    `UPDATE public.training_activity_records
        SET review_status = $2,
            reviewer_employee_id = $3,
            reviewer_name = $4,
            reviewed_at = now(),
            reject_reason = $5,
            review_note = $6,
            sync_revision = sync_revision + 1,
            updated_at = now()
      WHERE id = $1
      RETURNING *`,
    [
      Number(row.id),
      target,
      Number(actor.employeeId),
      actor.employeeName != null ? String(actor.employeeName).slice(0, 100) : null,
      rejectReason,
      reviewNote,
    ]
  );
  const updated = upd.rows[0];
  const syncRevision = Number(updated.sync_revision);

  const enqueueFn = opts.enqueueFn || enqueueOutbox;
  const outbox = await enqueueFn(client, {
    aggregateType: AGGREGATE_TYPES.ACTIVITY,
    aggregateId: Number(updated.id),
    syncRevision,
    eventType: OUTBOX_EVENT_TYPE.UPSERT,
    payload:
      opts.outboxPayload !== undefined
        ? opts.outboxPayload
        : {
            aggregateType: AGGREGATE_TYPES.ACTIVITY,
            bizUuid: updated.biz_uuid,
            recordNo: updated.record_no,
            activityKind: updated.activity_kind,
            reviewStatus: updated.review_status,
            syncRevision,
          },
  });

  const hookPolicy = opts.hookPolicy !== undefined ? opts.hookPolicy : opts.inductionPolicy;
  if (target === 'approved' && typeof opts.onApprovedInTx === 'function') {
    await opts.onApprovedInTx(client, updated, hookPolicy, { actor });
  }
  if (target === 'rejected' && typeof opts.onRejectedInTx === 'function') {
    await opts.onRejectedInTx(client, updated, hookPolicy, { actor });
  }
  if (typeof opts.onReviewedInTx === 'function') {
    await opts.onReviewedInTx(client, updated, hookPolicy, { actor });
  }

  return {
    ok: true,
    id: String(updated.id),
    activity: updated,
    row: updated,
    reviewStatus: updated.review_status,
    syncRevision,
    outbox,
  };
}

/**
 * 独立事务审核入口：在 pool.connect() 开启的事务内调用 reviewActivityInTx。
 * 签名：reviewActivityWithOutbox({ dbPool, actor, activityId | id, reviewStatus | action, rejectReason, reviewNote, options, ... })
 */
async function reviewActivityWithOutbox(args = {}) {
  const { dbPool } = args;
  return runReviewTransaction((client) => reviewActivityInTx(client, args), dbPool);
}

/**
 * 事务内作废活动（record_status -> 'voided'，review_status 保持不变）：
 *   - 默认权限：既有 hse:mobile:activity:review（可通过 options.authorizeVoid 显式注入业务授权规则）；
 *   - 已作废返回 409 ACTIVITY_ALREADY_VOIDED（并发重复作废只有一方成功）；
 *   - sync_revision + 1 与同事务 Outbox void；
 *   - 可选钩子 options.onVoidedInTx(client, updatedRow, hookPolicy, { actor, voidReason })（默认不启用，不自行联动台账作废）。
 */
async function voidActivityInTx(client, params = {}) {
  syncOutboxService.assertTransactionClient(client);
  const opts = mergeActivityOptions(params);
  const actor = params.actor || {};
  if (!actor || !isPositiveInt(actor.employeeId)) {
    throw makeActivityError(400, 'INVALID_ACTOR', '作废操作缺少有效的 actor.employeeId 身份');
  }

  const activityId = params.activityId !== undefined ? params.activityId : params.id;
  const row = await lockActiveActivityForUpdate(client, activityId, { voidedCode: 'ACTIVITY_ALREADY_VOIDED' });

  if (typeof opts.authorizeVoid === 'function') {
    const allowed = await opts.authorizeVoid({
      client,
      actor,
      activity: row,
      permissions: resolvePermissionsForActor(actor, opts),
    });
    if (!allowed) throw makeActivityError(403, 'FORBIDDEN', '无权作废该活动记录');
  } else {
    assertReviewerIdentityAndPermission(actor, opts);
  }
  await assertActivityRowScope(client, row, actor, opts);

  const voidReason = isProvided(params.voidReason ?? params.reason)
    ? String(params.voidReason ?? params.reason).trim().slice(0, 200)
    : null;

  const upd = await client.query(
    `UPDATE public.training_activity_records
        SET record_status = 'voided',
            sync_revision = sync_revision + 1,
            updated_at = now()
      WHERE id = $1
      RETURNING *`,
    [Number(row.id)]
  );
  const updated = upd.rows[0];
  const syncRevision = Number(updated.sync_revision);

  const enqueueFn = opts.enqueueFn || enqueueOutbox;
  const outbox = await enqueueFn(client, {
    aggregateType: AGGREGATE_TYPES.ACTIVITY,
    aggregateId: Number(updated.id),
    syncRevision,
    eventType: OUTBOX_EVENT_TYPE.VOID,
    payload:
      opts.outboxPayload !== undefined
        ? opts.outboxPayload
        : {
            aggregateType: AGGREGATE_TYPES.ACTIVITY,
            bizUuid: updated.biz_uuid,
            recordNo: updated.record_no,
            activityKind: updated.activity_kind,
            recordStatus: 'voided',
            syncRevision,
            ...(voidReason ? { voidReason } : {}),
          },
  });

  const hookPolicy = opts.hookPolicy !== undefined ? opts.hookPolicy : opts.inductionPolicy;
  if (typeof opts.onVoidedInTx === 'function') {
    await opts.onVoidedInTx(client, updated, hookPolicy, { actor, voidReason });
  }

  return {
    ok: true,
    voided: true,
    id: String(updated.id),
    activity: updated,
    row: updated,
    syncRevision,
    outbox,
  };
}

async function voidActivityWithOutbox(args = {}) {
  const { dbPool } = args;
  return runReviewTransaction((client) => voidActivityInTx(client, args), dbPool);
}

module.exports = {
  createActivityWithOutbox,
  createActivityInTx,
  reviewActivityInTx,
  reviewActivityWithOutbox,
  voidActivityInTx,
  voidActivityWithOutbox,
  computeRequestFingerprint,
  canonicalizeForFingerprint,
  FINGERPRINT_FIELDS,
};
