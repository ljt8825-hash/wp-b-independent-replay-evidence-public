/**
 * R03 五工作线统一契约常量（唯一来源，禁止各工作线另起一套枚举/身份/附件ID定义）。
 *
 * 依据：acceptance/HSE-PHASE03-ROUND02（commit 7ab4e899）冻结数据架构与身份权限矩阵。
 */
'use strict';

const WECHAT_APPID = process.env.WX_MINIPROGRAM_APPID || 'wx95fb0d2562b4e5a3';

const TABLES = Object.freeze({
  TRAINING_ACTIVITY: 'training_activity_records',
  INDUCTION: 'employee_induction_records',
  WECHAT_BINDING: 'wechat_user_bindings',
  ATTACHMENT: 'biz_attachments',
  OUTBOX: 'pg_sync_outbox',
  EXTERNAL_MAP: 'external_record_map',
});

const OUTBOX_STATUS = Object.freeze({
  PENDING: 'pending',
  PROCESSING: 'processing',
  RETRY_WAIT: 'retry_wait',
  DONE: 'done',
  DEAD: 'dead',
});

const OUTBOX_EVENT_TYPE = Object.freeze({
  UPSERT: 'upsert',
  VOID: 'void',
});

const SYNC_STATUS = Object.freeze({
  PENDING: 'pending',
  SYNCED: 'synced',
  ERROR: 'error',
  MANUAL_REVIEW: 'manual_review',
});

/** Outbox / external_record_map 聚合类型 */
const AGGREGATE_TYPES = Object.freeze({
  PATROL: 'patrol',
  ACTIVITY: 'activity',
  HAZARD: 'hazard',
  INDUCTION_LEDGER: 'induction_ledger',
});

const AGGREGATE_TABLE_MAP = Object.freeze({
  patrol: 'grid_inspection_records',
  activity: 'training_activity_records',
  hazard: 'hazards',
  induction_ledger: 'employee_induction_records',
});

/** biz_attachments.biz_type 规范取值（映射见 AGGREGATE_TO_ATTACHMENT_BIZ_TYPE） */
const ATTACHMENT_BIZ_TYPES = Object.freeze({
  PATROL: 'patrol',
  HAZARD: 'hazard',
  TRAINING_ACTIVITY: 'training_activity',
  EMPLOYEE_INDUCTION: 'employee_induction',
});

const AGGREGATE_TO_ATTACHMENT_BIZ_TYPE = Object.freeze({
  patrol: 'patrol',
  activity: 'training_activity',
  hazard: 'hazard',
  induction_ledger: 'employee_induction',
});

const ATTACHMENT_SLOTS = Object.freeze([
  'sign', 'scene', 'rectify',
  'duty', 'companyExam', 'deptExam', 'teamExam', 'threeViol', 'induction',
]);

const ATTACHMENT_MAX_BYTES = 5 * 1024 * 1024; // 5MB
const ATTACHMENT_MIME_TO_EXT = Object.freeze({
  'image/jpeg': ['.jpg', '.jpeg'],
  'image/png': ['.png'],
});
const PRESIGN_EXPIRES_SECONDS = 600; // 10 分钟（≤600s）

/** 冻结 §3.2 手机端权限码 */
const MOBILE_PERMISSION_CODES = Object.freeze([
  'hse:mobile:patrol:submit',
  'hse:mobile:patrol:view',
  'hse:mobile:patrol:assign',
  'hse:mobile:patrol:rectify',
  'hse:mobile:patrol:review',
  'hse:mobile:activity:submit-monthly',
  'hse:mobile:activity:submit-town',
  'hse:mobile:activity:view',
  'hse:mobile:activity:review',
  'hse:mobile:hazard:view',
  'hse:mobile:hazard:report',
  'hse:mobile:hazard:assign',
  'hse:mobile:hazard:rectify',
  'hse:mobile:hazard:review',
]);

const MOBILE_ROLE_DEFAULT_PERMISSIONS = Object.freeze({
  admin: [...MOBILE_PERMISSION_CODES],
  hse_manager: [...MOBILE_PERMISSION_CODES],
  township_manager: [
    'hse:mobile:patrol:submit', 'hse:mobile:patrol:view', 'hse:mobile:patrol:assign',
    'hse:mobile:patrol:rectify', 'hse:mobile:patrol:review',
    'hse:mobile:activity:submit-monthly', 'hse:mobile:activity:submit-town', 'hse:mobile:activity:view',
    'hse:mobile:hazard:view', 'hse:mobile:hazard:report', 'hse:mobile:hazard:rectify',
  ],
  manager: [
    'hse:mobile:patrol:submit', 'hse:mobile:patrol:view', 'hse:mobile:patrol:rectify',
    'hse:mobile:activity:submit-monthly', 'hse:mobile:activity:submit-town', 'hse:mobile:activity:view',
    'hse:mobile:hazard:view', 'hse:mobile:hazard:report', 'hse:mobile:hazard:rectify',
  ],
  production: [
    'hse:mobile:patrol:submit', 'hse:mobile:patrol:view', 'hse:mobile:patrol:rectify',
    'hse:mobile:activity:submit-monthly', 'hse:mobile:activity:view',
    'hse:mobile:hazard:view', 'hse:mobile:hazard:rectify',
  ],
  grid_inspector: [
    'hse:mobile:patrol:submit', 'hse:mobile:patrol:view', 'hse:mobile:patrol:rectify',
    'hse:mobile:activity:view', 'hse:mobile:hazard:view', 'hse:mobile:hazard:rectify',
  ],
  group_admin: [
    'hse:mobile:patrol:view', 'hse:mobile:activity:view', 'hse:mobile:hazard:view',
  ],
  viewer: [],
});

/** 首页权限菜单契约：客户端仅按后端下发的 permissions 过滤，不自行判断中文角色串 */
const MOBILE_MENUS = Object.freeze([
  { key: 'patrol', title: '网格巡查', path: '/pages/check/check', permissions: ['hse:mobile:patrol:view', 'hse:mobile:patrol:submit'] },
  { key: 'hazard', title: '隐患排查', path: '/pages/hazard/list/list', permissions: ['hse:mobile:hazard:view', 'hse:mobile:hazard:report'] },
  {
    key: 'training',
    title: '安全培训',
    path: '/pages/training/home/home',
    permissions: ['hse:mobile:activity:view', 'hse:mobile:activity:submit-monthly', 'hse:mobile:activity:submit-town', 'hse:mobile:activity:review'],
  },
  { key: 'records', title: '个人台账', path: '/pages/records/records', permissions: ['hse:mobile:patrol:view'] },
]);

/** 统一错误码（HTTP status 与响应 code 分开：body.code 使用业务字符串或数值兼容 Express error(code,msg)） */
const ERRORS = Object.freeze({
  WECHAT_CODE_INVALID: 'WECHAT_CODE_INVALID',
  WECHAT_UPSTREAM_ERROR: 'WECHAT_UPSTREAM_ERROR',
  WECHAT_CONFIG_MISSING: 'WECHAT_CONFIG_MISSING',
  BIND_TICKET_INVALID: 'BIND_TICKET_INVALID',
  BIND_TICKET_EXPIRED: 'BIND_TICKET_EXPIRED',
  WECHAT_OPENID_ALREADY_BOUND: 'WECHAT_OPENID_ALREADY_BOUND',
  WECHAT_USER_ALREADY_BOUND: 'WECHAT_USER_ALREADY_BOUND',
  WECHAT_BINDING_REVOKED: 'WECHAT_BINDING_REVOKED',
  EMPLOYEE_MISMATCH: 'EMPLOYEE_MISMATCH',
  ACCOUNT_LOCKED: 'ACCOUNT_LOCKED',
  BAD_CREDENTIALS: 'BAD_CREDENTIALS',
  ATTACHMENT_NOT_FOUND: 'ATTACHMENT_NOT_FOUND',
  ATTACHMENT_FORBIDDEN: 'ATTACHMENT_FORBIDDEN',
  ATTACHMENT_INVALID_TYPE: 'ATTACHMENT_INVALID_TYPE',
  ATTACHMENT_TOO_LARGE: 'ATTACHMENT_TOO_LARGE',
  ATTACHMENT_INVALID_STATE: 'ATTACHMENT_INVALID_STATE',
  ATTACHMENT_SLOT_INVALID: 'ATTACHMENT_SLOT_INVALID',
});

class ContractError extends Error {
  constructor(httpStatus, errorCode, message, extra) {
    super(message);
    this.name = 'ContractError';
    this.httpStatus = httpStatus || 400;
    this.errorCode = errorCode || 'CONTRACT_ERROR';
    this.extra = extra || null;
  }
}

function hasAnyPermission(userPermissions, required) {
  const perms = Array.isArray(userPermissions) ? userPermissions : [];
  if (perms.includes('*')) return true;
  return (required || []).some((p) => perms.includes(p));
}

/** 员工工号规范化：永远按字符串处理，绝不 Number() 丢前导零；保留库内原始前导零 */
function normalizeEmployeeCode(raw) {
  if (raw == null) return null;
  const s = String(raw).trim();
  return s.length > 0 ? s : null;
}

/** attachmentId 规范：biz_attachments.id（bigint），API 输入接受正整数或正整数字符串 */
function normalizeAttachmentId(raw) {
  if (raw == null || raw === '') return null;
  const s = String(raw).trim();
  if (!/^\d+$/.test(s)) return null;
  const n = BigInt(s);
  if (n <= 0n || n > BigInt(Number.MAX_SAFE_INTEGER)) return null;
  return n.toString();
}

function formatBigIntId(v) {
  return v == null ? null : String(v);
}

module.exports = {
  WECHAT_APPID,
  TABLES,
  OUTBOX_STATUS,
  OUTBOX_EVENT_TYPE,
  SYNC_STATUS,
  AGGREGATE_TYPES,
  AGGREGATE_TABLE_MAP,
  ATTACHMENT_BIZ_TYPES,
  AGGREGATE_TO_ATTACHMENT_BIZ_TYPE,
  ATTACHMENT_SLOTS,
  ATTACHMENT_MAX_BYTES,
  ATTACHMENT_MIME_TO_EXT,
  PRESIGN_EXPIRES_SECONDS,
  MOBILE_PERMISSION_CODES,
  MOBILE_ROLE_DEFAULT_PERMISSIONS,
  MOBILE_MENUS,
  ERRORS,
  ContractError,
  hasAnyPermission,
  normalizeEmployeeCode,
  normalizeAttachmentId,
  formatBigIntId,
};
