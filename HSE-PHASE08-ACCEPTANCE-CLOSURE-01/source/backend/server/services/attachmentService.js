/**
 * R03 WP4 附件元数据与授权服务（PG biz_attachments + 私有 COS 预签名）
 */
'use strict';

const crypto = require('crypto');
const path = require('path');
const { getPermissionsForRole } = require('../middleware/auth');
const {
  ATTACHMENT_MAX_BYTES,
  ATTACHMENT_MIME_TO_EXT,
  ATTACHMENT_SLOTS,
  ATTACHMENT_BIZ_TYPES,
  PRESIGN_EXPIRES_SECONDS,
  ERRORS,
  ContractError,
  normalizeAttachmentId,
  hasAnyPermission,
} = require('../constants/r03Contracts');
const {
  processTwoPhaseOrphanCleanup,
  enqueueCompensationTask,
} = require('./attachmentGcService');

const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const EXT_FORMAT_TO_MIME = Object.freeze({
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
});
const ALLOWED_IMAGE_MIMES = Object.freeze(['image/jpeg', 'image/png']);

// HSE-R03-CLOSURE-FIX01 WP-A：业务类型权限严格隔离（巡查与隐患审核权限绝不混用）
const GLOBAL_BUSINESS_ROLES = new Set(['admin', 'system_admin', 'hse_manager']);
const PATROL_REVIEW_PERMISSIONS = Object.freeze(['hse:mobile:patrol:review']);
const HAZARD_REVIEW_PERMISSIONS = Object.freeze(['hse:mobile:hazard:review', 'hse:hazard:review']);
// 注意：不含 PC 端 hse:hazard:view（viewer 角色持有该码但无移动端隐患业务权限）
const PATROL_UPLOADER_VIEW_PERMISSIONS = Object.freeze([
  'hse:mobile:patrol:view',
  'hse:mobile:patrol:submit',
  'hse:mobile:patrol:rectify',
  'hse:mobile:patrol:assign',
  'hse:mobile:patrol:review',
]);
const HAZARD_UPLOADER_VIEW_PERMISSIONS = Object.freeze([
  'hse:mobile:hazard:view',
  'hse:mobile:hazard:report',
  'hse:mobile:hazard:rectify',
  'hse:mobile:hazard:assign',
  'hse:mobile:hazard:review',
  'hse:hazard:review',
]);
const ACTIVITY_REVIEW_PERMISSIONS = Object.freeze(['hse:mobile:activity:review']);
const ACTIVITY_VIEW_PERMISSIONS = Object.freeze([
  'hse:mobile:activity:view',
  'hse:mobile:activity:submit-town',
]);

const PATROL_RECORD_SELECT_SQL = 'SELECT * FROM public.grid_inspection_records WHERE id = $1';
const HAZARD_RECORD_SELECT_SQL = 'SELECT * FROM public.hazards WHERE id = $1';
const USER_DEPARTMENT_SELECT_SQL = 'SELECT department FROM public.users WHERE id = $1';
const EMPLOYEE_INDUCTION_SELECT_SQL = 'SELECT id, department, is_deleted FROM public.employee WHERE id = $1';
const ACTIVITY_PARTICIPANTS_SELECT_SQL =
  'SELECT submitter_user_id, submitter_employee_id, subject_employee_id FROM public.training_activity_records WHERE id = $1';
const ACTIVITY_TOWN_SELECT_SQL =
  'SELECT town, submitter_dept FROM public.training_activity_records WHERE id = $1';

// 与 activityService.townOfDept 同口径：去末尾「片区」或「N班」后缀
function townOfDept(value) {
  return String(value == null ? '' : value).replace(/(片区|[\d一二三四五六七八九十百]+班)$/u, '').trim();
}

// 严格规范化有效乡镇地名：空值、控制字符、路径分隔符/特殊符号、过短或不含中文字符均视为异常（返回 '' 表示 fail-closed）
function normalizeValidTown(value) {
  if (typeof value !== 'string') return '';
  const raw = value.trim();
  if (!raw || /[\x00-\x1f]/.test(raw)) return '';
  const t = townOfDept(raw);
  if (t.length < 2 || t.length > 30) return '';
  if (/[\\/:*?"<>|]/.test(t) || !/[一-龥]/.test(t)) return '';
  return t;
}

function firstNonEmptyText(obj, keys) {
  if (!obj || typeof obj !== 'object') return '';
  for (const key of keys) {
    const v = obj[key];
    if (v != null && String(v).trim() !== '') return String(v).trim();
  }
  return '';
}

function isActiveBusinessRecord(rec) {
  return Boolean(
    rec &&
      typeof rec === 'object' &&
      isPositiveInt(rec.id) &&
      rec.is_deleted !== true &&
      rec.is_deleted !== 't' &&
      rec.deleted_at == null
  );
}

// 严格查询用户所属乡镇：DB 查询抛异常（含无 code 的连接中断错误）一律返回 null 表示无法确认，fail-closed
async function getUserTownStrict(db, uid, user) {
  let row;
  try {
    const r = await db.query(USER_DEPARTMENT_SELECT_SQL, [uid]);
    row = r && r.rows && r.rows[0];
  } catch (e) {
    return null;
  }
  const dbDept = row && row.department != null ? String(row.department).trim() : '';
  const fallbackDept = user && user.department != null ? String(user.department).trim() : '';
  const dept = dbDept || fallbackDept;
  // 使用严格乡镇校验（而非仅 townOfDept）：非标准/异常部门名规范化失败返回 '' -> 调用方一律 fail-closed
  return dept ? normalizeValidTown(dept) : '';
}

function isPositiveInt(v) {
  if (v == null || v === '') return false;
  const n = Number(v);
  return Number.isInteger(n) && n > 0;
}

function toNullableNumber(v) {
  if (v == null || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

function sanitizeOriginalName(name) {
  if (name == null) return null;
  const cleaned = String(name).replace(/[\r\n]/g, '');
  const base = path.basename(cleaned).trim().slice(0, 200);
  return base.length > 0 ? base : null;
}

function validateImageBuffer({ buffer, originalName, mimetype, maxBytes = ATTACHMENT_MAX_BYTES } = {}) {
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
    throw new ContractError(400, ERRORS.ATTACHMENT_INVALID_TYPE, '文件内容为空或无效');
  }
  if (buffer.length > maxBytes) {
    throw new ContractError(413, ERRORS.ATTACHMENT_TOO_LARGE, '图片大小不能超过 5MB');
  }

  let magic = null;
  if (buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
    magic = { ext: '.jpg', mimeType: 'image/jpeg' };
  } else if (buffer.length >= 8 && buffer.subarray(0, 8).equals(PNG_MAGIC)) {
    magic = { ext: '.png', mimeType: 'image/png' };
  }

  if (!magic) {
    throw new ContractError(400, ERRORS.ATTACHMENT_INVALID_TYPE, '仅支持 JPG/PNG 图片（魔数校验失败）');
  }

  if (!ALLOWED_IMAGE_MIMES.includes(mimetype) || mimetype !== magic.mimeType) {
    throw new ContractError(400, ERRORS.ATTACHMENT_INVALID_TYPE, '文件 MIME 与实际图片格式不一致（仅支持 JPG/PNG）');
  }

  const clientExt = path.extname(String(originalName == null ? '' : originalName)).toLowerCase();
  const allowedExts = ATTACHMENT_MIME_TO_EXT[magic.mimeType] || [];
  if (!allowedExts.includes(clientExt) || EXT_FORMAT_TO_MIME[clientExt] !== magic.mimeType) {
    throw new ContractError(400, ERRORS.ATTACHMENT_INVALID_TYPE, '文件扩展名与实际图片格式不一致（仅支持 JPG/PNG）');
  }

  return {
    ext: magic.ext,
    mimeType: magic.mimeType,
    sizeBytes: buffer.length,
    sha256: crypto.createHash('sha256').update(buffer).digest('hex'),
  };
}

function buildObjectKey({ env = 'test', ext, now = new Date(), uuid = crypto.randomUUID() } = {}) {
  const envStr = String(env == null ? '' : env);
  if (!/^[a-z0-9-]{1,16}$/.test(envStr)) {
    throw new ContractError(400, 'INVALID_ATTACHMENT_ENV', '非法附件环境标识');
  }
  const yyyy = String(now.getFullYear()).padStart(4, '0');
  const mm = String(now.getMonth() + 1).padStart(2, '0');
  const suffix = ext === '.png' ? 'png' : 'jpg';
  return `hse/${envStr}/${yyyy}/${mm}/${uuid}.${suffix}`;
}

async function uploadAttachment({ db, gcDb, storage, actor, file, slot, env } = {}) {
  if (!actor || !isPositiveInt(actor.userId)) {
    throw new ContractError(400, 'INVALID_UPLOADER', '上传人身份无效');
  }

  let normalizedSlot = null;
  if (slot != null && String(slot).trim() !== '') {
    normalizedSlot = String(slot).trim();
    if (!ATTACHMENT_SLOTS.includes(normalizedSlot)) {
      throw new ContractError(400, ERRORS.ATTACHMENT_SLOT_INVALID, '非法附件槽位');
    }
  }

  const f = file || {};
  const originalNameRaw = f.originalname != null ? f.originalname : f.originalName;
  const { ext, mimeType, sizeBytes, sha256 } = validateImageBuffer({
    buffer: f.buffer,
    originalName: originalNameRaw,
    mimetype: f.mimetype,
  });

  const resolvedEnv = env || process.env.ATTACHMENT_ENV || (process.env.NODE_ENV === 'production' ? 'prod' : 'test');
  const objectKey = buildObjectKey({ env: resolvedEnv, ext });
  const bucket = storage.bucket;
  const provider = storage.provider || 'cos';
  const originalName = sanitizeOriginalName(originalNameRaw);

  await storage.put({ bucket, key: objectKey, body: f.buffer, contentType: mimeType });

  let row;
  try {
    const result = await db.query(
      `INSERT INTO public.biz_attachments (biz_type, biz_id, slot, storage_provider, bucket, object_key, original_name, mime_type, size_bytes, sha256, status, uploader_user_id, uploader_employee_id) VALUES (NULL, NULL, $1, $2, $3, $4, $5, $6, $7, $8, 'staging', $9, $10) RETURNING id, status, size_bytes, mime_type, sha256, slot, created_at`,
      [
        normalizedSlot,
        provider,
        bucket,
        objectKey,
        originalName,
        mimeType,
        sizeBytes,
        sha256,
        Number(actor.userId),
        toNullableNumber(actor.employeeId),
      ]
    );
    row = result.rows[0];
  } catch (dbErr) {
    let immediateDeleteFailed = false;
    try {
      await storage.delete({ bucket, key: objectKey });
    } catch (compErr) {
      immediateDeleteFailed = true;
      console.error('[attachmentService] 上传落库失败后的对象补偿删除失败:', objectKey, compErr && compErr.message);
    }
    if (immediateDeleteFailed) {
      // 即时 COS 删除失败：通过外层非事务句柄（优先 gcDb/pool，回退 db）在已回滚事务之外持久化补偿任务
      try {
        await enqueueCompensationTask({
          pool: gcDb || null,
          db,
          taskType: 'compensate_upload',
          bucket,
          objectKey,
          reason: 'upload_db_insert_failed',
          lastError: dbErr && dbErr.message,
          nextRetryAt: new Date(Date.now() + 60 * 1000),
        });
      } catch (persistErr) {
        console.error('[COS_ORPHAN_CRITICAL] 上传失败补偿任务持久化失败:', JSON.stringify({
          bucket,
          objectKey,
          error: persistErr && persistErr.message ? String(persistErr.message).slice(0, 200) : 'persist_failed',
        }));
      }
    }
    if (dbErr && typeof dbErr === 'object') {
      dbErr.orphanObjectKey = objectKey;
    }
    throw dbErr;
  }

  const issuedAtMs = Date.now();
  const previewUrl = await storage.getSignedUrl({
    bucket,
    key: objectKey,
    expiresInSeconds: PRESIGN_EXPIRES_SECONDS,
    nowMs: issuedAtMs,
  });
  const previewExpiresAt = new Date(
    (Math.floor(issuedAtMs / 1000) + PRESIGN_EXPIRES_SECONDS) * 1000
  ).toISOString();

  return {
    attachmentId: String(row.id),
    size: Number(row.size_bytes),
    sizeBytes: Number(row.size_bytes),
    mimeType: row.mime_type,
    sha256: row.sha256,
    status: row.status,
    slot: row.slot,
    previewUrl,
    previewExpiresInSeconds: PRESIGN_EXPIRES_SECONDS,
    previewExpiresAt,
  };
}

async function bindAttachments(client, { attachmentIds, bizType, bizId, slotAssignments, userId } = {}) {
  if (!Array.isArray(attachmentIds)) {
    throw new ContractError(400, 'INVALID_ATTACHMENT_IDS', '附件 ID 列表格式错误');
  }
  if (attachmentIds.length === 0) {
    return { boundCount: 0, attachmentIds: [] };
  }

  if (!Object.values(ATTACHMENT_BIZ_TYPES).includes(bizType)) {
    throw new ContractError(400, 'INVALID_ATTACHMENT_BIZ_TYPE', '非法附件业务类型');
  }
  if (!isPositiveInt(bizId) || !isPositiveInt(userId)) {
    throw new ContractError(400, 'INVALID_ATTACHMENT_BIND_PARAMS', '业务 ID 或用户 ID 无效');
  }

  const ids = attachmentIds.map((raw) => normalizeAttachmentId(raw));
  if (ids.some((id) => !id)) {
    throw new ContractError(400, 'INVALID_ATTACHMENT_ID', '非法附件 ID');
  }
  const dedup = new Set(ids);
  if (dedup.size !== ids.length) {
    throw new ContractError(400, 'DUPLICATE_ATTACHMENT_ID', '附件 ID 列表存在重复');
  }

  const selectResult = await client.query(
    'SELECT * FROM public.biz_attachments WHERE id = ANY($1::bigint[]) FOR UPDATE',
    [ids]
  );
  const foundRows = selectResult.rows || [];
  if (foundRows.length !== ids.length) {
    throw new ContractError(404, ERRORS.ATTACHMENT_NOT_FOUND, '部分附件不存在');
  }

  const byId = new Map(foundRows.map((r) => [normalizeAttachmentId(r.id), r]));
  const ordered = ids.map((id) => {
    const row = byId.get(id);
    if (!row) throw new ContractError(404, ERRORS.ATTACHMENT_NOT_FOUND, '部分附件不存在');
    return row;
  });

  const targetSlots = [];
  for (let i = 0; i < ordered.length; i++) {
    const id = ids[i];
    const row = ordered[i];
    if (Number(row.uploader_user_id) !== Number(userId)) {
      throw new ContractError(403, ERRORS.ATTACHMENT_FORBIDDEN, '不能绑定他人上传的附件');
    }
    if (row.status !== 'staging') {
      throw new ContractError(400, ERRORS.ATTACHMENT_INVALID_STATE, '附件已被绑定或已失效');
    }
    const targetSlot = slotAssignments && slotAssignments[String(id)] != null
      ? slotAssignments[String(id)]
      : (row.slot || 'scene');
    if (!ATTACHMENT_SLOTS.includes(targetSlot)) {
      throw new ContractError(400, ERRORS.ATTACHMENT_SLOT_INVALID, '非法附件槽位');
    }
    targetSlots.push(targetSlot);
  }

  // 业务槽位约束：在 ATTACHMENT_SLOTS 全局枚举内收敛到各业务允许使用的槽位子集
  // training_activity 覆盖日常/月度签到(scene/sign/rectify)与入职 ONBOARD_SLOTS 全部槽位
  const BUSINESS_ALLOWED_SLOTS = {
    training_activity: ['sign', 'scene', 'rectify', 'duty', 'companyExam', 'deptExam', 'teamExam', 'threeViol', 'induction'],
    employee_induction: ['duty', 'companyExam', 'deptExam', 'teamExam', 'threeViol', 'induction'],
  };
  const allowedForBiz = BUSINESS_ALLOWED_SLOTS[bizType] || ATTACHMENT_SLOTS;
  for (const slot of targetSlots) {
    if (!allowedForBiz.includes(slot)) {
      throw new ContractError(400, ERRORS.ATTACHMENT_SLOT_INVALID, `附件槽位 ${slot} 不适用于业务类型 ${bizType}`);
    }
  }

  // training_activity 绑定必须指向已存在的业务记录（与调用方处于同一事务 client 内查询）
  if (bizType === 'training_activity') {
    const bizRes = await client.query(
      'SELECT submitter_user_id, submitter_employee_id, subject_employee_id FROM public.training_activity_records WHERE id = $1',
      [Number(bizId)]
    );
    if (!bizRes.rows || bizRes.rows.length === 0) {
      throw new ContractError(404, ERRORS.ATTACHMENT_NOT_FOUND, '目标培训业务记录不存在，无法绑定附件');
    }
  }

  for (let i = 0; i < ordered.length; i++) {
    await client.query(
      `UPDATE public.biz_attachments SET status='bound', biz_type=$2, biz_id=$3, slot=$4, bound_at=now(), updated_at=now() WHERE id=$1`,
      [ids[i], bizType, Number(bizId), targetSlots[i]]
    );
  }

  return { boundCount: ordered.length, attachmentIds: ids };
}

async function canViewBoundBusiness({ db, user, employeeId, row, visibilityChecker } = {}) {
  if (typeof visibilityChecker === 'function') {
    return Boolean(await visibilityChecker({ db, user, employeeId, row }));
  }

  if (!user || typeof user !== 'object' || !row || typeof row !== 'object') return false;
  if (user.is_active === false) return false;
  if (!db || typeof db.query !== 'function') return false;
  if (!isPositiveInt(user.id)) return false;
  const uid = Number(user.id);
  const eidRaw = employeeId != null && employeeId !== '' ? employeeId : user.employeeId;
  const eid = isPositiveInt(eidRaw) ? Number(eidRaw) : null;

  // HTTP 请求的 req.user 经服务端白名单构造，不含 permissions；单测可通过显式 permissions 收敛权限验证最小权限
  const permissions = Array.isArray(user.permissions)
    ? user.permissions
    : getPermissionsForRole(user.role);

  // switch 避免 '__proto__'/'constructor' 等对象键特殊值造成原型查找误判
  switch (row.biz_type) {
    case 'training_activity': {
      if (!isPositiveInt(row.biz_id)) return false;
      const bizId = Number(row.biz_id);
      let record;
      try {
        const result = await db.query(ACTIVITY_PARTICIPANTS_SELECT_SQL, [bizId]);
        record = result && result.rows && result.rows[0];
      } catch (e) {
        return false; // fail-closed（含 42P01 与无 code 连接异常）
      }
      if (!record) return false; // 业务记录不存在：上传者/管理员同样拒绝

      if (record.submitter_user_id != null && Number(record.submitter_user_id) === uid) return true;
      if (eid != null && record.submitter_employee_id != null && Number(record.submitter_employee_id) === eid) return true;
      if (eid != null && record.subject_employee_id != null && Number(record.subject_employee_id) === eid) return true;

      const hasReviewPerm = hasAnyPermission(permissions, ACTIVITY_REVIEW_PERMISSIONS);
      if (hasReviewPerm && GLOBAL_BUSINESS_ROLES.has(user.role)) return true;

      const hasViewPerm = hasAnyPermission(permissions, ACTIVITY_VIEW_PERMISSIONS);
      if (!hasReviewPerm && !hasViewPerm) return false;

      // 非全局角色的审核/查看权限需限定在记录所属乡镇（且记录归属可判定）
      let townRow;
      try {
        const tRes = await db.query(ACTIVITY_TOWN_SELECT_SQL, [bizId]);
        townRow = tRes && tRes.rows && tRes.rows[0];
      } catch (e) {
        return false;
      }
      if (!townRow) return false;
      const recordTown = normalizeValidTown(
        firstNonEmptyText(townRow, ['town', 'submitter_dept'])
      );
      if (!recordTown) return false;
      const userTown = await getUserTownStrict(db, uid, user);
      return Boolean(userTown && userTown === recordTown);
    }

    case 'employee_induction': {
      // FIX02 WP-A：入职培训附件授权独立规则（不再仅凭 biz_id===employeeId 或宽泛 activity:review 放行）
      // 1. 有效登录身份与权限信息存在性前置守卫
      if (!user || user.is_active === false || !isPositiveInt(uid)) return false;
      if (!Array.isArray(permissions) || permissions.length === 0) return false;
      if (!db || typeof db.query !== 'function') return false;
      if (!isPositiveInt(row.biz_id)) return false;
      const bizId = Number(row.biz_id);

      // 2. 所有身份统一查 employee 表：必须存在、ID 精确匹配且未软删除（查询异常一律 fail-closed）
      let empRow;
      try {
        const empRes = await db.query(EMPLOYEE_INDUCTION_SELECT_SQL, [bizId]);
        empRow = empRes && empRes.rows && empRes.rows[0];
      } catch (e) {
        return false;
      }
      if (!empRow || !isPositiveInt(empRow.id) || Number(empRow.id) !== bizId) return false;
      if (empRow.is_deleted === true || empRow.is_deleted === 't') return false;

      // 3. 员工所属乡镇/部门必须可规范化为有效乡镇地名（缺失或异常一律拒绝）
      const empTown = normalizeValidTown(empRow.department);
      if (!empTown) return false;

      // 4. 本人访问：登录用户绑定的 employeeId（user.employeeId 优先，缺失时回退参数 employeeId）必须与目标员工一致
      const selfEmpId = isPositiveInt(user.employeeId) ? Number(user.employeeId) : eid;
      if (isPositiveInt(selfEmpId) && selfEmpId === bizId) {
        return true;
      }

      // 5. 全局审核角色：必须同时具备全局业务角色身份与真实培训审核权限（受服务端/显式权限集合约束，非任意字符串）
      if (GLOBAL_BUSINESS_ROLES.has(user.role)) {
        return hasAnyPermission(permissions, ACTIVITY_REVIEW_PERMISSIONS);
      }

      // 6. 非全局审核角色：必须持有培训审核权限，且库内 users.department 推导的授权乡镇与员工乡镇严格一致（不使用参数回退）
      if (!hasAnyPermission(permissions, ACTIVITY_REVIEW_PERMISSIONS)) return false;
      let deptRow;
      try {
        const deptRes = await db.query(USER_DEPARTMENT_SELECT_SQL, [uid]);
        deptRow = deptRes && deptRes.rows && deptRes.rows[0];
      } catch (e) {
        return false;
      }
      if (!deptRow) return false;
      const reviewerTown = normalizeValidTown(deptRow.department);
      if (!reviewerTown) return false;
      return reviewerTown === empTown;
    }

    case 'patrol':
    case 'hazard': {
      if (!isPositiveInt(row.biz_id)) return false;
      const bizId = Number(row.biz_id);
      const isPatrol = row.biz_type === 'patrol';
      const reviewPerms = isPatrol ? PATROL_REVIEW_PERMISSIONS : HAZARD_REVIEW_PERMISSIONS;
      const uploaderViewPerms = isPatrol ? PATROL_UPLOADER_VIEW_PERMISSIONS : HAZARD_UPLOADER_VIEW_PERMISSIONS;

      const hasReviewPerm = hasAnyPermission(permissions, reviewPerms);
      const isUploader = row.uploader_user_id != null && Number(row.uploader_user_id) === uid;

      const hasUploaderViewPerm = hasAnyPermission(permissions, uploaderViewPerms);
      const isGlobalRole = GLOBAL_BUSINESS_ROLES.has(user.role);
      // 快速权限预筛（不替代记录存在性校验）：三类身份之外直接拒绝
      if (!hasReviewPerm && !(isUploader && hasUploaderViewPerm)) return false;

      // 所有身份（含上传者、全局管理员、审核者）必须先查到具体业务记录且未软删；查不到或表查询异常一律 fail-closed
      let record;
      try {
        const result = await db.query(
          isPatrol ? PATROL_RECORD_SELECT_SQL : HAZARD_RECORD_SELECT_SQL,
          [bizId]
        );
        record = result && result.rows && result.rows[0];
      } catch (e) {
        return false; // fail-closed：42P01 表不存在/权限不足/连接异常一律拒绝
      }
      if (!isActiveBusinessRecord(record)) return false;

      // 全局角色（含全局上传者）仍按既有全局权限码判定
      if (isGlobalRole) return hasReviewPerm || (isUploader && hasUploaderViewPerm);

      // 非全局上传者不再无条件跨乡镇直通：同样必须满足记录乡镇可解析且与本人乡镇一致（fail-closed）
      const recordTown = normalizeValidTown(
        firstNonEmptyText(record, ['town', 'township', 'town_name', 'department', 'dept_name', 'area_team'])
      );
      if (!recordTown) return false; // 缺可判定归属范围字段时拒绝非全局角色（含上传者）

      const userTown = await getUserTownStrict(db, uid, user);
      return Boolean(userTown && userTown === recordTown);
    }

    default:
      return false;
  }
}

async function getAttachmentDownloadUrl({ db, storage, user, employeeId, attachmentId, visibilityChecker } = {}) {
  const normalizedId = normalizeAttachmentId(attachmentId);
  if (!normalizedId) {
    throw new ContractError(400, 'INVALID_ATTACHMENT_ID', '非法附件 ID');
  }

  const result = await db.query(
    'SELECT * FROM public.biz_attachments WHERE id = $1',
    [normalizedId]
  );
  const row = result.rows && result.rows[0];

  if (!row || row.status === 'deleted' || row.status === 'orphan') {
    throw new ContractError(404, ERRORS.ATTACHMENT_NOT_FOUND, '附件不存在或不可用');
  }

  const uid = user && user.id != null ? Number(user.id) : null;

  if (row.status === 'staging') {
    if (uid == null || (user && user.is_active === false) || Number(row.uploader_user_id) !== uid) {
      throw new ContractError(403, ERRORS.ATTACHMENT_FORBIDDEN, '无权访问该附件');
    }
  } else if (row.status === 'bound') {
    const allowed = await canViewBoundBusiness({ db, user, employeeId, row, visibilityChecker });
    if (!allowed) {
      throw new ContractError(403, ERRORS.ATTACHMENT_FORBIDDEN, '无权访问该附件');
    }
  } else {
    throw new ContractError(403, ERRORS.ATTACHMENT_FORBIDDEN, '无权访问该附件');
  }

  const issuedAtMs = Date.now();
  const url = await storage.getSignedUrl({
    bucket: row.bucket,
    key: row.object_key,
    expiresInSeconds: PRESIGN_EXPIRES_SECONDS,
    nowMs: issuedAtMs,
  });
  const expiresAt = new Date(
    (Math.floor(issuedAtMs / 1000) + PRESIGN_EXPIRES_SECONDS) * 1000
  ).toISOString();

  return {
    attachmentId: String(row.id),
    url,
    expiresInSeconds: PRESIGN_EXPIRES_SECONDS,
    expiresAt,
    mimeType: row.mime_type,
    sha256: row.sha256,
  };
}

async function cleanupOrphanAttachments({ db, pool, storage, olderThanDays = 7, batchSize = 200 } = {}) {
  const r = await processTwoPhaseOrphanCleanup({ db, pool, storage, olderThanDays, batchSize });
  return { scanned: r.scanned, markedOrphan: r.markedOrphan, failed: r.failed };
}

module.exports = {
  validateImageBuffer,
  buildObjectKey,
  uploadAttachment,
  bindAttachments,
  canViewBoundBusiness,
  getAttachmentDownloadUrl,
  cleanupOrphanAttachments,
  townOfDept,
  normalizeValidTown,
  isActiveBusinessRecord,
  GLOBAL_BUSINESS_ROLES,
  PATROL_REVIEW_PERMISSIONS,
  HAZARD_REVIEW_PERMISSIONS,
  ACTIVITY_REVIEW_PERMISSIONS,
};
