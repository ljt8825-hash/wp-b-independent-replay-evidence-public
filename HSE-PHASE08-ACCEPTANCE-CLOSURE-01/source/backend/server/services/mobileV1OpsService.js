/**
 * Sprint-04 小程序统一 Express v1 业务服务（真实 PG 读写）。
 * 设计约束：全部通过 Express + PG，不直连飞书；身份只来自 req.actor（mobileAuthGuard 实时校验）；
 * 数据范围在 SQL 层按数据范围过滤，拒绝前端传入任意 employee_id 越权。
 */
'use strict';

const bcrypt = require('bcryptjs');
const { enqueueOutbox, enqueueOutboxNextRevision } = require('./syncOutboxService');
const { AGGREGATE_TYPES, OUTBOX_EVENT_TYPE } = require('../constants/r03Contracts');
const { toCanonicalStatus, statusValuesOf, HAZARD_STATUS } = require('./hazardStatusVocab');
const { insertHazardVersion } = require('./hazardVersionStore');
const { bindAttachments } = require('./attachmentService');

const TRAINING_ONBOARD_SLOT_KEYS = Object.freeze(['duty', 'companyExam', 'deptExam', 'teamExam', 'threeViol', 'induction']);

function numericAttachmentIds(tokens) {
  const seen = new Set();
  const ids = [];
  for (const raw of Array.isArray(tokens) ? tokens : []) {
    const s = raw == null ? '' : String(raw).trim();
    if (!/^[1-9]\d*$/.test(s)) continue; // 历史 file_token 保持 JSON 兼容，不进入统一附件绑定
    if (seen.has(s)) continue;
    seen.add(s);
    ids.push(s);
  }
  return ids;
}

async function bindNumericAttachments(client, { tokens, bizType, bizId, userId, slot, slotAssignments } = {}) {
  const attachmentIds = numericAttachmentIds(tokens);
  if (!attachmentIds.length) return { boundCount: 0, attachmentIds: [] };
  const assignments = slotAssignments ? { ...slotAssignments } : {};
  if (slot) {
    for (const id of attachmentIds) if (assignments[id] == null) assignments[id] = slot;
  }
  return bindAttachments(client, {
    attachmentIds,
    bizType,
    bizId,
    slotAssignments: Object.keys(assignments).length ? assignments : undefined,
    userId,
  });
}

function trainingSlotTokenSpecs(item) {
  const it = item || {};
  return [
    { slot: 'sign', tokens: Array.isArray(it.signTokens) ? it.signTokens : [] },
    { slot: 'scene', tokens: Array.isArray(it.sceneTokens) ? it.sceneTokens : [] },
  ];
}

async function enrichTrainingRows(db, rows) {
  const items = (Array.isArray(rows) ? rows : []).map(mapTrainingRow);
  const ids = Array.from(new Set(items.map((x) => toId(x.recordId)).filter(Boolean)));
  if (!ids.length) return items;
  const r = await db.query(
    `SELECT id, biz_id, slot FROM public.biz_attachments
      WHERE biz_type='training_activity' AND status='bound' AND biz_id = ANY($1::bigint[])
      ORDER BY biz_id ASC, sort_no ASC NULLS LAST, id ASC`,
    [ids]
  );
  const byBiz = new Map();
  for (const row of r.rows || []) {
    const key = String(row.biz_id);
    if (!byBiz.has(key)) byBiz.set(key, []);
    byBiz.get(key).push(row);
  }
  for (const item of items) {
    const bound = byBiz.get(item.recordId) || [];
    const sign = bound.filter((x) => x.slot === 'sign').map((x) => String(x.id));
    const scene = bound.filter((x) => x.slot === 'scene').map((x) => String(x.id));
    item.signTokens = sign;
    item.sceneTokens = scene;
    item.signPhotoTokens = sign;
    item.scenePhotoTokens = scene;
    item.photoTokens = bound.map((x) => String(x.id));
    for (const key of TRAINING_ONBOARD_SLOT_KEYS) {
      item[key + 'Tokens'] = bound.filter((x) => x.slot === key).map((x) => String(x.id));
    }
  }
  return items;
}

const PRIVILEGED_ROLES = new Set(['admin', 'system_admin', 'hse_manager']);

// 规范状态（读取归一后）可进入的移动流程集合（与 PC 规范四态对齐；兼容历史 legacy 存值）
const ASSIGNABLE_CANONICAL = new Set([HAZARD_STATUS.DISCOVERED]);
const RECTIFIABLE_CANONICAL = new Set([HAZARD_STATUS.PROCESSING]);
const REVIEWABLE_CANONICAL = new Set([HAZARD_STATUS.PENDING_REVIEW]);

// employee 表无 department 列；部门经当前在职组织关系 employee_assignment → hse_org_unit 取得（与 PC employeeService 同口径）。
const EMP_DEPT_JOIN = `FROM public.employee e
  LEFT JOIN public.employee_assignment ea ON ea.employee_id = e.id AND ea.is_current = TRUE AND COALESCE(ea.is_deleted, FALSE) = FALSE
  LEFT JOIN public.hse_org_unit ou ON ou.id = ea.org_unit_id`;

function transactionUnavailableError() {
  const err = new Error('数据库事务连接不可用，已拒绝写入');
  err.code = 'DB_TRANSACTION_REQUIRED';
  err.errorCode = 'DB_TRANSACTION_REQUIRED';
  err.status = 503;
  return err;
}

async function withPgTransaction(db, fn) {
  // FIX05 WP-B：业务写入与 Outbox 必须原子提交；没有事务能力时失败关闭，禁止降级为只写业务表。
  if (!db || typeof db.connect !== 'function') throw transactionUnavailableError();
  const client = await db.connect();
  if (!client || typeof client.query !== 'function' || typeof client.release !== 'function') {
    try { if (client && typeof client.release === 'function') client.release(); } catch (_) { /* ignore */ }
    throw transactionUnavailableError();
  }
  let clientError = null;
  const onClientError = (err) => { clientError = err; };
  // FIX06：PostgreSQL 连接中断时，已被 pool 检出（removeListener 后）的 Client 会发出 error 事件；
  // 若无监听器会升级为进程级 unhandled error。事务期间临时监听并在 finally 中销毁坏连接。
  if (typeof client.on === 'function') client.on('error', onClientError);
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    try { await client.query('ROLLBACK'); } catch (_) { /* preserve original error */ }
    throw err;
  } finally {
    if (typeof client.removeListener === 'function') client.removeListener('error', onClientError);
    if (clientError && typeof client.release === 'function') {
      try { client.release(clientError); } catch (_) { /* already destroyed */ }
    } else {
      client.release();
    }
  }
}

async function runServiceTransaction(db, fn) {
  try {
    return await withPgTransaction(db, fn);
  } catch (err) {
    // 附件绑定等业务契约错误：事务已回滚，转换为受控业务失败响应，禁止返回 500 或留下半成品
    if (err && err.httpStatus && err.httpStatus >= 400 && err.httpStatus < 500) {
      return { ok: false, status: err.httpStatus, code: err.errorCode || err.code || 'CONTRACT_ERROR', message: err.message || '请求失败' };
    }
    throw err;
  }
}

async function enqueueTrainingOutbox(client, row, activityKind) {
  await enqueueOutbox(client, {
    aggregateType: AGGREGATE_TYPES.ACTIVITY,
    aggregateId: Number(row.id),
    syncRevision: Number(row.sync_revision || 1),
    eventType: OUTBOX_EVENT_TYPE.UPSERT,
    payload: {
      aggregateType: AGGREGATE_TYPES.ACTIVITY,
      bizUuid: row.biz_uuid,
      recordNo: row.record_no,
      activityKind: activityKind || row.activity_kind,
      syncRevision: Number(row.sync_revision || 1),
    },
  });
}
const HSE_DEPTS = ['\u5b89\u73af管理部'];

function isPrivileged(actor) {
  return Boolean(actor && PRIVILEGED_ROLES.has(String(actor.role || '')));
}

function toId(v) {
  const s = v == null ? '' : String(v).trim();
  return /^\d+$/.test(s) ? Number(s) : null;
}

function normDate(v) {
  const s = v == null ? '' : String(v).trim();
  if (!s) return null;
  const m = s.match(/^(\d{4}-\d{2}-\d{2})/);
  return m ? m[1] : null;
}

async function getActorDepartment(db, actor) {
  const r = await db.query('SELECT department FROM public.users WHERE id = $1', [actor.userId]);
  return (r.rows[0] && r.rows[0].department) || '';
}

function isHseDept(dept) {
  return HSE_DEPTS.includes(String(dept || '').trim());
}

async function changePassword(db, actor, oldPassword, newPassword, confirmPassword) {
  const oldPwd = String(oldPassword || '');
  const newPwd = String(newPassword || '');
  if (!oldPwd || !newPwd) return { ok: false, status: 400, code: 'INVALID_PASSWORD', message: '请输入原密码和新密码' };
  if (confirmPassword !== undefined && String(confirmPassword || '') !== newPwd) {
    return { ok: false, status: 400, code: 'PASSWORD_MISMATCH', message: '两次输入的新密码不一致' };
  }
  if (newPwd.length < 8 || newPwd.length > 64) return { ok: false, status: 400, code: 'WEAK_PASSWORD', message: '新密码长度需为 8-64 位' };
  if (oldPwd === newPwd) return { ok: false, status: 400, code: 'SAME_PASSWORD', message: '新密码不能与原密码相同' };
  const u = await db.query('SELECT id, password_hash, is_active FROM public.users WHERE id = $1', [actor.userId]);
  const row = u.rows[0];
  if (!row || row.is_active === false) return { ok: false, status: 403, code: 'ACCOUNT_DISABLED', message: '账号不可用' };
  const ok = await bcrypt.compare(oldPwd, row.password_hash || '');
  if (!ok) return { ok: false, status: 400, code: 'BAD_OLD_PASSWORD', message: '原密码不正确' };
  const hash = await bcrypt.hash(newPwd, 10);
  await db.query('UPDATE public.users SET password_hash = $1 WHERE id = $2', [hash, actor.userId]);
  return { ok: true, data: { changed: true } };
}

async function listRoster(db, actor, query = {}) {
  const q = String(query.q || '').trim().slice(0, 50);
  const limit = Math.min(Math.max(Number(query.limit) || 50, 1), 100);
  const dept = await getActorDepartment(db, actor);
  const params = [];
  const where = ['e.is_deleted = false'];
  if (!isPrivileged(actor)) {
    params.push(actor.employeeId);
    where.push(`(e.id = $${params.length} OR ou.org_name = $${params.length + 1})`);
    params.push(dept);
  }
  if (q) {
    params.push(`%${q}%`);
    where.push(`(e.employee_code ILIKE $${params.length} OR e.name ILIKE $${params.length} OR e.phone ILIKE $${params.length})`);
  }
  params.push(limit);
  const r = await db.query(
    `SELECT e.id, e.employee_code, e.name, ou.org_name AS department, e.phone ${EMP_DEPT_JOIN} WHERE ${where.join(' AND ')} ORDER BY e.name NULLS LAST, e.id ASC LIMIT $${params.length}`,
    params
  );
  return { ok: true, data: { items: r.rows.map((x) => ({ employee_id: String(x.id), code: x.employee_code, name: x.name, department: x.department, phone: x.phone })), total: r.rows.length } };
}

async function listSubordinates(db, actor, query = {}) {
  const under = String(query.under || '').trim();
  const dept = await getActorDepartment(db, actor);
  const params = [];
  const where = ['e.is_deleted = false'];
  if (!isPrivileged(actor)) {
    params.push(actor.employeeId);
    where.push(`(e.id = $${params.length} OR ou.org_name = $${params.length + 1})`);
    params.push(dept);
  }
  if (under) {
    params.push(under);
    where.push(`e.name = $${params.length}`);
  }
  const r = await db.query(
    `SELECT e.id, e.employee_code, e.name, ou.org_name AS department, e.phone ${EMP_DEPT_JOIN} WHERE ${where.join(' AND ')} ORDER BY department NULLS LAST, e.name NULLS LAST, e.id ASC LIMIT 200`,
    params
  );
  const rows = r.rows.map((x) => ({
    employee_id: String(x.id),
    code: x.employee_code,
    name: x.name,
    department: x.department || '',
    position: '',
    phone: x.phone || '',
  }));
  const admins = rows.filter((x) => /\u5b89\u73af|管理/.test(x.department));
  const others = rows.filter((x) => !/\u5b89\u73af|管理/.test(x.department));
  return { ok: true, data: { admins, managers: [], others, items: rows } };
}

function patrolRowToDto(r) {
  const p = r.payload || {};
  return {
    record_id: String(r.id),
    id: String(r.id),
    checker_name: r.submitter_name || r.personnel_name || '',
    checker_code: r.submitter_employee_id ? String(r.submitter_employee_id) : '',
    grid: r.area_team || p.grid || '',
    grid_level: r.grid_level || p.grid_level || '',
    position: r.position || '',
    town: r.town || '',
    problem_type: p.problem_type || '',
    description: r.violation_behavior || p.description || '',
    is_violation: p.is_violation || '否',
    violation_desc: r.violation_behavior || p.violation_desc || '',
    violation_people: r.violator_name || p.violation_people || '',
    inspection_time: p.inspection_time || r.inspection_date || r.created_at,
    inspection_date: r.inspection_date,
    created_at: r.created_at,
    updated_at: r.updated_at,
    status: r.status,
    todo_status: r.status === 'done' || r.status === 'rectified' ? '已完成' : '待整改',
    assignee_name: p.assignee_name || '',
    scene_photo_tokens: Array.isArray(r.photos) ? r.photos : [],
    rectify_photo_tokens: Array.isArray(r.photos) ? r.photos.slice(0, 0) : [],
    rectify_photo_count: Array.isArray(r.photos) ? r.photos.length : 0,
    source: p.source || '',
    photo_taken: Boolean(p.photo_taken),
    payload: p,
  };
}

async function getPatrolMeta(db, actor) {
  const dept = await getActorDepartment(db, actor);
  const r = await db.query(`SELECT e.id, e.employee_code, e.name, ou.org_name AS department ${EMP_DEPT_JOIN} WHERE e.id = $1 AND e.is_deleted = false`, [actor.employeeId]);
  const emp = r.rows[0] || {};
  const grid = `${emp.department || dept || '未分派'}·${emp.name || actor.employeeName || ''}`;
  return {
    ok: true,
    data: {
      grids: [grid],
      problem_types: ['无异常', '环境卫生', '作业安全', '设备设施', '交通安全', '其他'],
      violation_types: ['未穿反光背心', '未戴安全帽', '违规作业', '酒后上岗', '不按规定路线作业', '其他三违'],
      grid,
      checker_name: emp.name || actor.employeeName || '',
      checker_code: emp.employee_code || actor.employeeCode || '',
      department: emp.department || dept || '',
      photo_note: '照片经 Express v1 附件接口上传并绑定 PG 业务记录',
      message: '请选择巡查网格与问题类型',
    },
  };
}

async function submitPatrol(db, actor, payload = {}) {
  const clientRequestId = String(payload.client_request_id || payload.clientRequestId || '').trim();
  if (!clientRequestId || clientRequestId.length > 64) return { ok: false, status: 400, code: 'CLIENT_REQUEST_ID_REQUIRED', message: '缺少 client_request_id' };
  const dept = await getActorDepartment(db, actor);
  const emp = (await db.query(`SELECT e.employee_code, e.name, ou.org_name AS department ${EMP_DEPT_JOIN} WHERE e.id = $1 AND e.is_deleted = false`, [actor.employeeId])).rows[0] || {};
  const now = new Date().toISOString();
  const grid = String(payload.grid || '').slice(0, 100);
  const desc = String(payload.description || payload.violation_desc || '巡查记录').slice(0, 2000);
  const isVio = payload.is_violation === '是' || Boolean(payload.is_violation === true);
  const photos = Array.isArray(payload.photo_tokens) ? payload.photo_tokens.map(String) : [];
  const storedPayload = {
    grid,
    problem_type: String(payload.problem_type || ''),
    description: desc,
    is_violation: isVio ? '是' : '否',
    violation_desc: String(payload.violation_desc || payload.violation || ''),
    violation_people: String(payload.violation_people || payload.person_name || ''),
    violation_sex: String(payload.violation_sex || '').slice(0, 16),
    violation_age: String(payload.violation_age == null ? '' : payload.violation_age).slice(0, 16),
    violation_job: String(payload.violation_job || '').slice(0, 100),
    inspection_time: String(payload.inspection_time || payload.inspection_time_local || now),
    source: String(payload.source || '上报'),
    photo_taken: payload.photo_taken === true || photos.length > 0,
    assignee_name: String(payload.assignee_name || ''),
  };
  return runServiceTransaction(db, async (client) => {
    const existing = await client.query('SELECT * FROM public.grid_inspection_records WHERE client_request_id = $1', [clientRequestId]);
    if (existing.rows[0]) {
      const dto = patrolRowToDto(existing.rows[0]);
      return { ok: true, data: { idempotent: true, recordIds: [dto.record_id], record_id: dto.record_id, record: dto, success: true } };
    }
    const ins = await client.query(
      `INSERT INTO public.grid_inspection_records
         (client_request_id, submitter_user_id, submitter_employee_id, submitter_name, personnel_name, area_team,
          inspection_date, town, department, status, violation_behavior, violator_name, image_content, photos, payload, created_at, updated_at)
       VALUES ($1,$2,$3,$4,$4,$5,COALESCE($6::date, CURRENT_DATE),$7,$8,'submitted',$9,$10,$11,$12::jsonb,$13::jsonb,NOW(),NOW())
       RETURNING *`,
      [
        clientRequestId, actor.userId, actor.employeeId, emp.name || actor.employeeName || '', grid,
        normDate(payload.inspection_time || payload.inspection_date), String(payload.town || dept || '').slice(0, 64), String(dept || '').slice(0, 100),
        desc, String(payload.violation_people || payload.person_name || '').slice(0, 100), photos[0] || null,
        JSON.stringify(photos), JSON.stringify(storedPayload),
      ]
    );
    const newId = Number(ins.rows[0].id);
    // 附件与业务记录同一事务绑定；任一附件无效/属他人均回滚整条业务记录
    await bindNumericAttachments(client, { tokens: photos, bizType: 'patrol', bizId: newId, userId: actor.userId, slot: 'scene' });
    const dto = patrolRowToDto(ins.rows[0]);
    return { ok: true, data: { idempotent: false, recordIds: [dto.record_id], record_id: dto.record_id, record: dto, success: true } };
  });
}

async function attachPatrol(db, actor, payload = {}) {
  const id = toId(payload.record_id || payload.id);
  if (!id) return { ok: false, status: 400, code: 'INVALID_RECORD_ID', message: '缺少巡查记录 ID' };
  const tokens = Array.isArray(payload.photo_tokens) ? payload.photo_tokens.map(String) : [];
  if (!tokens.length) return { ok: false, status: 400, code: 'PHOTO_REQUIRED', message: '请先上传照片' };
  const privileged = isPrivileged(actor);
  const dept = await getActorDepartment(db, actor);
  return runServiceTransaction(db, async (client) => {
    const found = await client.query('SELECT * FROM public.grid_inspection_records WHERE id = $1 AND deleted_at IS NULL FOR UPDATE', [id]);
    const row = found.rows[0];
    if (!row) return { ok: false, status: 404, code: 'RECORD_NOT_FOUND', message: '记录不存在' };
    const own = Number(row.submitter_employee_id) === Number(actor.employeeId);
    const sameDept = row.town && String(row.town) === String(dept);
    if (!privileged && !own && !sameDept) return { ok: false, status: 403, code: 'RECORD_FORBIDDEN', message: '无权操作该记录' };
    const prev = Array.isArray(row.photos) ? row.photos.map(String) : [];
    const prevSet = new Set(prev);
    const newTokens = tokens.filter((t) => !prevSet.has(t));
    const next = Array.from(new Set(prev.concat(tokens)));
    const status = payload.kind === 'rectify' ? 'rectified' : row.status;
    const slot = payload.kind === 'rectify' ? 'rectify' : 'scene';
    // 只绑定本次新增附件；重复提交同一批 token 幂等返回，不重复绑定
    await bindNumericAttachments(client, { tokens: newTokens, bizType: 'patrol', bizId: id, userId: actor.userId, slot });
    const upd = await client.query(
      'UPDATE public.grid_inspection_records SET photos = $2::jsonb, status = $3, updated_at = NOW() WHERE id = $1 RETURNING *',
      [id, JSON.stringify(next), status]
    );
    return { ok: true, data: { record_id: String(id), record: patrolRowToDto(upd.rows[0]), success: true } };
  });
}

async function authorizePatrolRow(db, actor, row) {
  if (isPrivileged(actor)) return { allowed: true };
  const dept = await getActorDepartment(db, actor);
  const own = Number(row.submitter_employee_id) === Number(actor.employeeId);
  const assignee = (await db.query(
    `SELECT 1 FROM public.mobile_dispatch_tasks WHERE record_type='patrol' AND record_id=$1 AND assignee_employee_id=$2 LIMIT 1`,
    [row.id, actor.employeeId]
  )).rows.length > 0;
  const sameTown = row.town && String(row.town) === String(dept);
  return { allowed: own || assignee || sameTown };
}

async function listPatrolRecords(db, actor, query = {}) {
  const offset = Math.max(Number(query.offset) || 0, 0);
  const limit = Math.min(Math.max(Number(query.limit) || 20, 1), 100);
  const mine = String(query.mine || '') === '1';
  const month = /^\d{4}-\d{2}$/.test(String(query.month || '')) ? String(query.month) : null;
  const params = [];
  const where = ['deleted_at IS NULL'];
  if (!isPrivileged(actor) || mine) {
    params.push(actor.employeeId);
    where.push(`submitter_employee_id = $${params.length}`);
  }
  if (month) {
    params.push(`${month}-01`);
    where.push(`date_trunc('month', COALESCE(inspection_date, created_at::date)) = $${params.length}::date`);
  }
  params.push(limit + 1, offset);
  const r = await db.query(
    `SELECT * FROM public.grid_inspection_records WHERE ${where.join(' AND ')} ORDER BY created_at DESC, id DESC LIMIT $${params.length - 1} OFFSET $${params.length}`,
    params
  );
  const hasMore = r.rows.length > limit;
  const records = r.rows.slice(0, limit).map(patrolRowToDto);
  return { ok: true, data: { records, has_more: hasMore, total: records.length } };
}

async function getPatrolRecord(db, actor, id) {
  const rid = toId(id);
  if (!rid) return { ok: false, status: 400, code: 'INVALID_RECORD_ID', message: '缺少记录 ID' };
  const r = await db.query('SELECT * FROM public.grid_inspection_records WHERE id = $1 AND deleted_at IS NULL', [rid]);
  const row = r.rows[0];
  if (!row) return { ok: false, status: 404, code: 'RECORD_NOT_FOUND', message: '记录不存在' };
  const auth = await authorizePatrolRow(db, actor, row);
  if (!auth.allowed) return { ok: false, status: 403, code: 'RECORD_FORBIDDEN', message: '无权查看该记录' };
  const tasks = await db.query('SELECT * FROM public.mobile_dispatch_tasks WHERE record_type=$1 AND record_id=$2 ORDER BY id DESC LIMIT 1', ['patrol', rid]);
  const task = tasks.rows[0];
  const dto = patrolRowToDto(row);
  if (task) {
    dto.assignee_name = task.assignee_name || dto.assignee_name;
    dto.assigner_name = task.assigner_name || '';
    dto.assigned_at = task.created_at;
    dto.todo_status = task.status === 'done' ? '已完成' : '待整改';
    dto.record_id = String(task.record_id || rid);
  }
  return { ok: true, data: { record: dto, success: true } };
}

async function resolveAssignee(db, rawId, explicitName) {
  const id = String(rawId || '').trim();
  if (!id) return null;
  // 部门不存于 employee 表，经当前在职组织关系 employee_assignment → hse_org_unit 取得（与 PC employeeService 同口径）。
  const byCode = await db.query(
    `SELECT e.id, e.employee_code, e.name, e.phone, ou.org_name AS department
       FROM public.employee e
       LEFT JOIN public.employee_assignment ea ON ea.employee_id = e.id AND ea.is_current = TRUE AND COALESCE(ea.is_deleted, FALSE) = FALSE
       LEFT JOIN public.hse_org_unit ou ON ou.id = ea.org_unit_id
      WHERE e.is_deleted = FALSE AND (e.employee_code = $1 OR e.phone = $1 OR CAST(e.id AS varchar) = $1)
      ORDER BY e.id LIMIT 1`,
    [id]
  );
  if (byCode.rows[0]) return byCode.rows[0];
  // 严禁仅凭姓名推断员工身份（Sprint-04 任务书 A1/A2/A4）：只接受员工工号、手机号或员工主键精确匹配。
  return null;
}

async function createTask(db, actor, payload = {}) {
  const recordId = toId(payload.record_id || payload.patrol_record_id);
  const assignee = await resolveAssignee(db, payload.assignee_id || payload.assignee_code || payload.employee_code, payload.assignee_name);
  if (!recordId) return { ok: false, status: 400, code: 'INVALID_RECORD_ID', message: '缺少 record_id' };
  if (!assignee) return { ok: false, status: 400, code: 'ASSIGNEE_NOT_FOUND', message: '未找到有效接收人，请使用员工工号/手机号精确指定' };
  const rec = (await db.query('SELECT * FROM public.grid_inspection_records WHERE id=$1 AND deleted_at IS NULL', [recordId])).rows[0];
  if (!rec) return { ok: false, status: 404, code: 'RECORD_NOT_FOUND', message: '巡查记录不存在' };
  const clientRequestId = String(payload.client_request_id || payload.clientRequestId || '').trim() || null;
  if (clientRequestId) {
    const ex = (await db.query('SELECT * FROM public.mobile_dispatch_tasks WHERE client_request_id=$1', [clientRequestId])).rows[0];
    if (ex) return { ok: true, data: { idempotent: true, task_id: String(ex.id), record_id: String(ex.record_id), success: true } };
  }
  const dtoPayload = rec.payload || {};
  const task = (await db.query(
    `INSERT INTO public.mobile_dispatch_tasks
       (record_type, record_id, title, description, assigner_employee_id, assigner_name, assignee_employee_id, assignee_name, town, status, note, due_date, client_request_id)
     VALUES ('patrol',$1,$2,$3,$4,$5,$6,$7,$8,'pending',$9,$10,$11) RETURNING *`,
    [recordId, dtoPayload.problem_type || '巡查整改', rec.violation_behavior || '', actor.employeeId, actor.employeeName || '', assignee.id, assignee.name, payload.town || rec.town || '', String(payload.note || '').slice(0, 500), normDate(payload.deadline), clientRequestId]
  )).rows[0];
  await db.query("UPDATE public.grid_inspection_records SET status='assigned', updated_at=NOW() WHERE id=$1", [recordId]);
  return { ok: true, data: { task_id: String(task.id), record_id: String(task.record_id), success: true } };
}

async function completeTask(db, actor, payload = {}) {
  const recordId = toId(payload.record_id || payload.id);
  if (!recordId) return { ok: false, status: 400, code: 'INVALID_RECORD_ID', message: '缺少 record_id' };
  const tokens = Array.isArray(payload.photo_tokens) ? payload.photo_tokens.map(String) : [];
  return runServiceTransaction(db, async (client) => {
    const tasks = await client.query(
      "SELECT * FROM public.mobile_dispatch_tasks WHERE record_type='patrol' AND record_id=$1 ORDER BY id DESC LIMIT 1 FOR UPDATE",
      [recordId]
    );
    const task = tasks.rows[0];
    if (!task) return { ok: false, status: 404, code: 'TASK_NOT_FOUND', message: '整改任务不存在' };
    if (Number(task.assignee_employee_id) !== Number(actor.employeeId) && !isPrivileged(actor)) {
      return { ok: false, status: 403, code: 'TASK_FORBIDDEN', message: '仅任务接收人可完成整改' };
    }
    if (task.status === 'done') {
      return { ok: true, data: { idempotent: true, task_id: String(task.id), record_id: String(recordId), success: true } };
    }
    const prevRow = (await client.query('SELECT photos FROM public.grid_inspection_records WHERE id=$1 FOR UPDATE', [recordId])).rows[0];
    const prev = Array.isArray(prevRow && prevRow.photos) ? prevRow.photos.map(String) : [];
    const prevSet = new Set(prev);
    const newTokens = tokens.filter((t) => !prevSet.has(t));
    const merged = Array.from(new Set(prev.concat(tokens)));
    // 整改照片与任务完成同一事务绑定；绑定失败全部回滚
    await bindNumericAttachments(client, { tokens: newTokens, bizType: 'patrol', bizId: recordId, userId: actor.userId, slot: 'rectify' });
    await client.query(
      "UPDATE public.mobile_dispatch_tasks SET status='done', complete_note=$2, completed_at=NOW(), updated_at=NOW() WHERE id=$1",
      [task.id, String(payload.note || '已现场整改完成').slice(0, 500)]
    );
    await client.query("UPDATE public.grid_inspection_records SET photos=$2::jsonb, status='done', updated_at=NOW() WHERE id=$1", [recordId, JSON.stringify(merged)]);
    return { ok: true, data: { task_id: String(task.id), record_id: String(recordId), success: true } };
  });
}

async function listInbox(db, actor) {
  const r = await db.query(
    `SELECT t.*, g.violation_behavior, g.area_team, g.town FROM public.mobile_dispatch_tasks t
     LEFT JOIN public.grid_inspection_records g ON t.record_type='patrol' AND g.id=t.record_id
     WHERE t.assignee_employee_id=$1 ORDER BY (t.status='pending') DESC, t.created_at DESC LIMIT 200`,
    [actor.employeeId]
  );
  const todos = r.rows.map((t) => ({
    record_id: String(t.record_id),
    task_id: String(t.id),
    title: t.title || '巡查整改',
    violation_desc: t.description || t.violation_behavior || '',
    violation_people: t.assignee_name || actor.employeeName || '',
    grid: t.area_team || '',
    town: t.town || '',
    assigner_name: t.assigner_name || '',
    assigned_at: t.created_at,
    deadline: t.due_date,
    todo_status: t.status === 'done' ? '已完成' : '待整改',
    assignee_name: t.assignee_name || '',
    is_violation: '否',
  }));
  const pending = todos.filter((x) => x.todo_status !== '已完成');
  const done = todos.filter((x) => x.todo_status === '已完成');
  return { ok: true, data: { success: true, todos, items: todos, pending_count: pending.length, done_count: done.length, monthly_done_count: done.length } };
}

async function listDispatched(db, actor) {
  const r = await db.query(
    `SELECT t.*, g.violation_behavior, g.area_team, g.town FROM public.mobile_dispatch_tasks t
     LEFT JOIN public.grid_inspection_records g ON t.record_type='patrol' AND g.id=t.record_id
     WHERE t.assigner_employee_id=$1 ORDER BY t.created_at DESC LIMIT 200`,
    [actor.employeeId]
  );
  const records = r.rows.map((t) => ({
    record_id: String(t.record_id),
    task_id: String(t.id),
    title: t.title || '巡查整改',
    violation_desc: t.description || t.violation_behavior || '',
    assignee_name: t.assignee_name || '',
    town: t.town || '',
    assigned_at: t.created_at,
    todo_status: t.status === 'done' ? '已完成' : '待整改',
    is_violation: '否',
  }));
  return { ok: true, data: { success: true, records, total: records.length } };
}

async function getSummary(db, actor) {
  const params = [actor.employeeId];
  const dept = await getActorDepartment(db, actor);
  let scopePatrol = 'submitter_employee_id = $1';
  let scopeHaz = 'submitter_employee_id = $1';
  if (!isPrivileged(actor)) {
    params.push(dept);
    scopePatrol = `(submitter_employee_id = $1 OR town = $2 OR department = $2)`;
    scopeHaz = `(submitter_employee_id = $1 OR submitter_dept = $2 OR township = $2)`;
  }
  const monthWhere = "date_trunc('month', created_at) = date_trunc('month', NOW())";
  const p = (await db.query(`SELECT count(*) FILTER (WHERE ${monthWhere})::int AS month_post FROM public.grid_inspection_records WHERE deleted_at IS NULL AND ${scopePatrol}`, params)).rows[0] || {};
  const hz = (await db.query(
    `SELECT count(*) FILTER (WHERE status IN ('待整改','未完成','待验收'))::int AS pending,
            count(*) FILTER (WHERE status IN ('待验收','已闭环'))::int AS rectified
     FROM public.hazards WHERE is_deleted=false AND ${scopeHaz}`, params
  )).rows[0] || {};
  const d = (await db.query("SELECT count(*) FILTER (WHERE assigner_employee_id=$1)::int AS month_dispatch, count(*) FILTER (WHERE assigner_employee_id=$1 AND status='done')::int AS dispatch_done FROM public.mobile_dispatch_tasks WHERE date_trunc('month', created_at)=date_trunc('month', NOW())", [actor.employeeId])).rows[0] || {};
  const inbox = (await db.query("SELECT count(*) FILTER (WHERE status='pending')::int AS pending, count(*) FILTER (WHERE status='done')::int AS done FROM public.mobile_dispatch_tasks WHERE assignee_employee_id=$1", [actor.employeeId])).rows[0] || {};
  return { ok: true, data: { success: true, month_post: p.month_post || 0, month_dispatch: d.month_dispatch || 0, dispatch_done: d.dispatch_done || 0, pending: inbox.pending || 0, rectified: hz.rectified || 0, closed: inbox.done || 0, dispatch_pending: inbox.pending || 0 } };
}

function hazardRowToItem(r) {
  const d = r;
  const photos = Array.isArray(d.rectify_photos) ? d.rectify_photos.map(String) : [];
  const ai = d.ai_fill || {};
  // DB 唯一正式状态为标准四态（discovered/processing/pending_review/closed），
  // 小程序历史页面展示/筛选词表为 待整改 / 待验收 / 已闭环。读取侧必须统一归一并映射，
  // 否则 PC 端关闭后小程序仍会误显示“待整改”（跨端状态不一致）。
  const canonicalStatus = toCanonicalStatus(d.status);
  const mobileStatus = canonicalStatus === HAZARD_STATUS.CLOSED
    ? '已闭环'
    : canonicalStatus === HAZARD_STATUS.PENDING_REVIEW
      ? '待验收'
      : '待整改';
  return {
    recordId: String(d.id),
    canonicalStatus,
    hazardNo: d.no != null ? String(d.no) : String(d.id),
    finderName: d.checker || d.submitter_name || '',
    finderDept: d.submitter_dept || d.responsible_dept || '',
    finderPosition: '',
    findTime: d.hazard_date || d.created_at,
    category: d.category || '',
    level: d.level || '一般隐患',
    location: d.location || '',
    latitude: String(ai.latitude || ''),
    longitude: String(ai.longitude || ''),
    description: d.description || '',
    status: mobileStatus,
    note: d.assign_note || '',
    photoTokens: Array.isArray(ai.photo_tokens) ? ai.photo_tokens.map(String) : [],
    rectifierId: d.rectifier_code || '',
    rectifierName: d.fixer || d.assignee_name || '',
    rectifierDept: d.responsible_dept || '',
    assignerName: d.assigner_name || '',
    assignedAt: d.assigned_at || d.created_at,
    deadline: d.deadline || '',
    rectifyNote: d.rectify_note || '',
    rectifySubmittedAt: d.rectified_at || '',
    rectifyPhotoTokens: photos,
    reviewer: d.verify_user || '',
    reviewAt: d.reviewed_at || '',
    reviewResult: d.review_result || '',
    closedAt: canonicalStatus === HAZARD_STATUS.CLOSED ? (d.reviewed_at || d.verify_date || '') : '',
    rejectCount: Number(d.reject_count || 0),
    overdue: Boolean(d.deadline && [HAZARD_STATUS.DISCOVERED, HAZARD_STATUS.PROCESSING].includes(canonicalStatus) && normDate(d.deadline) && new Date(d.deadline) < new Date()),
    basis: ai.basis || '',
    suggestion: ai.suggestion || '',
    threeViolation: ai.three_violation || '',
    majorHazard: ai.major_hazard || '',
    riskLevel: ai.risk_level || '',
  };
}

const HAZARD_SELECT = `SELECT h.*, e.employee_code AS rectifier_code, e2.name AS assignee_name, e3.name AS assigner_name,
  (SELECT count(*)::int FROM public.hazards h2 WHERE h2.id = h.id AND COALESCE(h.review_result,'') IN ('不通过','fail','rejected')) AS reject_count
  FROM public.hazards h
  LEFT JOIN public.employee e ON e.id = h.assigned_to_employee_id
  LEFT JOIN public.employee e2 ON e2.id = h.assigned_to_employee_id
  LEFT JOIN public.employee e3 ON e3.id = h.assigned_by_employee_id`;

async function getHazardActorCtx(db, actor) {
  const dept = await getActorDepartment(db, actor);
  return { dept, privileged: isPrivileged(actor), hse: isHseDept(dept) };
}

function hazardScopeSql(actor, ctx, params, alias = 'h') {
  if (ctx.privileged || ctx.hse) return '1=1';
  params.push(actor.employeeId, ctx.dept);
  return `(${alias}.submitter_employee_id = $${params.length - 1} OR ${alias}.assigned_to_employee_id = $${params.length - 1} OR ${alias}.submitter_dept = $${params.length} OR ${alias}.township = $${params.length})`;
}

async function lockHazardForUpdate(client, rid) {
  const r = await client.query('SELECT * FROM public.hazards WHERE id=$1 AND is_deleted=false FOR UPDATE', [rid]);
  return r.rows[0] || null;
}

function requireHazardAuditActor(actor) {
  if (!actor || actor.userId === undefined || actor.userId === null || actor.userId === '') {
    const err = new Error('HAZARD_AUDIT_ACTOR_REQUIRED: 缺少操作人，拒绝进行无审计的隐患状态变更');
    err.code = 'HAZARD_AUDIT_ACTOR_REQUIRED';
    throw err;
  }
  const uid = Number(actor.userId);
  const name = String(actor.employeeName || actor.username || '').trim();
  if (!Number.isInteger(uid) || uid <= 0 || !name || ['unknown', 'system'].includes(name.toLowerCase())) {
    const err = new Error('HAZARD_AUDIT_ACTOR_REQUIRED: 缺少有效业务身份（认证用户/员工姓名），拒绝隐患状态变更');
    err.code = 'HAZARD_AUDIT_ACTOR_REQUIRED';
    throw err;
  }
  return name.slice(0, 64);
}

async function recordHazardAudit(client, actor, hazardId, action, description, detail) {
  const auditActorName = requireHazardAuditActor(actor);
  await client.query(
    `INSERT INTO public.sys_operation_log
       (user_id, username, action, module, description, target_type, target_id, status_code, detail, created_at)
     VALUES ($1, $2, $3, 'hazards', $4, 'hazard', $5, 200, $6, NOW())`,
    [actor.userId, auditActorName, action, description || '', hazardId, detail ? JSON.stringify(detail) : null]
  );
  // FIX06-ACCEPTANCE-01/02：版本号在同一事务内按隐患递增；changed_by 取后端认证后的真实业务姓名，
  // 缺表/结构不兼容/唯一冲突直接抛错回滚业务与 Outbox。
  // submit/assign/rectify/review 调用前均已在同一事务内锁定或新建 hazards 行，不再重复 FOR UPDATE。
  await insertHazardVersion(client, hazardId, action, description || null, auditActorName, { lockParent: false });
}

async function submitHazard(db, actor, payload = {}) {
  const clientRequestId = String(payload.client_request_id || payload.clientRequestId || '').trim();
  if (!clientRequestId || clientRequestId.length > 64) return { ok: false, status: 400, code: 'CLIENT_REQUEST_ID_REQUIRED', message: '缺少 client_request_id' };
  const description = String(payload.description || '').trim();
  if (!description) return { ok: false, status: 400, code: 'DESCRIPTION_REQUIRED', message: '请填写隐患描述' };
  requireHazardAuditActor(actor);
  const tokens = Array.isArray(payload.photo_tokens) ? payload.photo_tokens.map(String) : [];
  const ai = {
    basis: String(payload.rectify_basis || '').slice(0, 1000),
    suggestion: String(payload.rectify_suggestion || '').slice(0, 1000),
    three_violation: String(payload.three_violation || '').slice(0, 100),
    major_hazard: String(payload.major_hazard || '').slice(0, 100),
    risk_level: String(payload.risk_level || '').slice(0, 100),
    latitude: payload.latitude != null ? String(payload.latitude) : '',
    longitude: payload.longitude != null ? String(payload.longitude) : '',
    ai_raw: String(payload.ai_raw || '').slice(0, 4000),
    photo_tokens: tokens,
  };
  const insertSql = `INSERT INTO public.hazards
      (client_request_id, hazard_date, township, category, level, description, location, status,
       source, submitter_user_id, submitter_employee_id, submitter_name, submitter_dept,
       checker, responsible_dept, ai_fill, created_at, updated_at)
     VALUES ($1, COALESCE($2::date, CURRENT_DATE), $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $12, $13, $14::jsonb, NOW(), NOW())
     RETURNING id`;
  let result;
  try {
    result = await runServiceTransaction(db, async (client) => {
      const ctx = await getHazardActorCtx(client, actor);
      const existing = await client.query(`${HAZARD_SELECT} WHERE h.client_request_id = $1 LIMIT 1`, [clientRequestId]);
      if (existing.rows[0]) {
        const item = hazardRowToItem(existing.rows[0]);
        return { idempotent: true, id: item.recordId, item };
      }
      const dept = ctx.dept || '';
      const emp = (await client.query(`SELECT e.employee_code, e.name, ou.org_name AS department ${EMP_DEPT_JOIN} WHERE e.id=$1`, [actor.employeeId])).rows[0] || {};
      const insertParams = [clientRequestId, normDate(payload.hazard_date || payload.find_time), String(payload.township || payload.town || dept || '').slice(0, 64), String(payload.category || '').slice(0, 64),
        String(payload.level || '一般隐患').slice(0, 16), description.slice(0, 5000), String(payload.location || '').slice(0, 128),
        HAZARD_STATUS.DISCOVERED, String(payload.source || '小程序上报').slice(0, 24), actor.userId, actor.employeeId, String(emp.name || actor.employeeName || '').slice(0, 100), String(dept).slice(0, 100), JSON.stringify(ai)];
      const ins = await client.query(insertSql, insertParams);
      const newId = ins.rows[0].id;
      await bindNumericAttachments(client, { tokens, bizType: 'hazard', bizId: Number(newId), userId: actor.userId, slot: 'scene' });
      await recordHazardAudit(client, actor, newId, 'mobile_hazard_submit', '移动端提交隐患', { clientRequestId, source: payload.source || '小程序上报' });
      await enqueueOutboxNextRevision(client, {
        aggregateType: AGGREGATE_TYPES.HAZARD,
        aggregateId: newId,
        eventType: OUTBOX_EVENT_TYPE.UPSERT,
        payload: { action: 'mobile_submit', hazardId: String(newId), source: String(payload.source || '小程序上报') },
      });
      const full = await client.query(`${HAZARD_SELECT} WHERE h.id=$1`, [newId]);
      return { idempotent: false, id: String(newId), item: hazardRowToItem(full.rows[0]) };
    });
  } catch (err) {
    // 并发重复提交：唯一约束冲突时整个事务（含 Outbox/审计）已回滚，读取先提交的业务行返回幂等结果。
    if (err && err.code === '23505') {
      const dup = await db.query(`${HAZARD_SELECT} WHERE h.client_request_id = $1 LIMIT 1`, [clientRequestId]);
      if (dup.rows[0]) {
        const item = hazardRowToItem(dup.rows[0]);
        return { ok: true, data: { idempotent: true, record_id: item.recordId, hazardId: item.recordId, item, success: true } };
      }
    }
    throw err;
  }
  if (result && result.ok === false) return result;
  return { ok: true, data: { idempotent: Boolean(result.idempotent), record_id: String(result.id), hazardId: String(result.id), item: result.item, success: true } };
}

async function listHazards(db, actor, query = {}) {
  const ctx = await getHazardActorCtx(db, actor);
  const params = [];
  const where = ['h.is_deleted = false'];
  const scope = String(query.scope || 'mine');
  if (scope !== 'all') {
    params.push(actor.employeeId);
    where.push(`(h.submitter_employee_id = $${params.length} OR h.assigned_to_employee_id = $${params.length})`);
  } else if (!ctx.privileged && !ctx.hse) {
    where.push(hazardScopeSql(actor, ctx, params, 'h'));
  }
  if (query.status) {
    // 兼容旧版中文筛选值与标准四态：统一归一并匹配该状态全部历史可读值。
    const canonical = toCanonicalStatus(String(query.status));
    params.push(statusValuesOf(canonical));
    where.push(`h.status = ANY($${params.length}::text[])`);
  }
  const r = await db.query(`${HAZARD_SELECT} WHERE ${where.join(' AND ')} ORDER BY h.created_at DESC, h.id DESC LIMIT 200`, params);
  const items = r.rows.map(hazardRowToItem);
  return { ok: true, data: { items, total: items.length, success: true } };
}

async function getHazardDetail(db, actor, id) {
  const rid = toId(id);
  if (!rid) return { ok: false, status: 400, code: 'INVALID_RECORD_ID', message: '缺少隐患 ID' };
  const ctx = await getHazardActorCtx(db, actor);
  const params = [rid];
  const scope = hazardScopeSql(actor, ctx, params, 'h');
  const r = await db.query(`${HAZARD_SELECT} WHERE h.id = $1 AND h.is_deleted = false AND ${scope} LIMIT 1`, params);
  const row = r.rows[0];
  if (!row) return { ok: false, status: 404, code: 'HAZARD_NOT_FOUND', message: '隐患不存在或无权查看' };
  return { ok: true, data: { item: hazardRowToItem(row), record: hazardRowToItem(row), success: true } };
}

async function listHazardAssignable(db, actor, query = {}) {
  const ctx = await getHazardActorCtx(db, actor);
  if (!ctx.hse && !ctx.privileged) return { ok: false, status: 403, code: 'HAZARD_ASSIGNABLE_FORBIDDEN', message: '仅\u5b89\u73af管理部可查看整改人候选' };
  const q = String(query.q || '').trim().slice(0, 50);
  const params = [];
  let where = 'e.is_deleted = false';
  if (q) { params.push(`%${q}%`); where += ` AND (e.employee_code ILIKE $${params.length} OR e.name ILIKE $${params.length})`; }
  const r = await db.query(`SELECT e.id, e.employee_code, e.name, ou.org_name AS department, e.phone ${EMP_DEPT_JOIN} WHERE ${where} ORDER BY e.name NULLS LAST, e.id LIMIT 100`, params);
  const items = r.rows.map((e) => ({ code: e.employee_code, name: e.name, meta: [e.department, e.phone].filter(Boolean).join(' · '), employeeId: String(e.id) }));
  return { ok: true, data: { items, total: items.length } };
}

async function assignHazard(db, actor, payload = {}) {
  const rid = toId(payload.record_id || payload.id);
  if (!rid) return { ok: false, status: 400, code: 'INVALID_RECORD_ID', message: '缺少隐患 ID' };
  requireHazardAuditActor(actor);
  return runServiceTransaction(db, async (client) => {
    const ctx = await getHazardActorCtx(client, actor);
    if (!ctx.hse && !ctx.privileged) return { ok: false, status: 403, code: 'HAZARD_ASSIGN_FORBIDDEN', message: '仅\u5b89\u73af管理部可指派隐患整改' };
    const assignee = await resolveAssignee(client, payload.assignee_id || payload.assignee_code || payload.employee_code, payload.assignee_name);
    if (!assignee) return { ok: false, status: 400, code: 'ASSIGNEE_NOT_FOUND', message: '未找到有效整改人（按工号/手机号精确匹配）' };
    const h = await lockHazardForUpdate(client, rid);
    if (!h) return { ok: false, status: 404, code: 'HAZARD_NOT_FOUND', message: '隐患不存在' };
    if (!ASSIGNABLE_CANONICAL.has(toCanonicalStatus(h.status))) return { ok: false, status: 409, code: 'INVALID_STATE', message: '当前状态不可指派' };
    const assignSql = `UPDATE public.hazards SET assigned_to_employee_id=$2, assigned_by_employee_id=$3, fixer=$4, assign_note=$5,
       deadline=COALESCE($6::date, deadline), assigned_at=NOW(), status=$7, updated_at=NOW() WHERE id=$1 AND is_deleted=false`;
    const assignParams = [rid, assignee.id, actor.employeeId, assignee.name, String(payload.note || '').slice(0, 500), normDate(payload.deadline), HAZARD_STATUS.PROCESSING];
    const upd = await client.query(assignSql, assignParams);
    if (upd.rowCount !== 1) { const e = new Error('HAZARD_STATE_CONFLICT'); e.code = 'HAZARD_STATE_CONFLICT'; throw e; }
    await recordHazardAudit(client, actor, rid, 'mobile_hazard_assign', '移动端指派隐患整改', { assigneeEmployeeId: String(assignee.id) });
    await enqueueOutboxNextRevision(client, {
      aggregateType: AGGREGATE_TYPES.HAZARD,
      aggregateId: rid,
      eventType: OUTBOX_EVENT_TYPE.UPSERT,
      payload: { action: 'mobile_assign', hazardId: String(rid), assigneeEmployeeId: String(assignee.id) },
    });
    const full = await client.query(`${HAZARD_SELECT} WHERE h.id=$1`, [rid]);
    return { ok: true, data: { record_id: String(rid), item: hazardRowToItem(full.rows[0]), success: true } };
  });
}

async function rectifyHazard(db, actor, payload = {}) {
  const rid = toId(payload.record_id || payload.id);
  if (!rid) return { ok: false, status: 400, code: 'INVALID_RECORD_ID', message: '缺少隐患 ID' };
  requireHazardAuditActor(actor);
  return runServiceTransaction(db, async (client) => {
    const h = await lockHazardForUpdate(client, rid);
    if (!h) return { ok: false, status: 404, code: 'HAZARD_NOT_FOUND', message: '隐患不存在' };
    if (Number(h.assigned_to_employee_id) !== Number(actor.employeeId)) return { ok: false, status: 403, code: 'HAZARD_RECTIFY_FORBIDDEN', message: '仅被指派的整改人可提交整改' };
    if (!RECTIFIABLE_CANONICAL.has(toCanonicalStatus(h.status))) return { ok: false, status: 409, code: 'INVALID_STATE', message: '当前状态不可提交整改' };
    const tokens = Array.isArray(payload.photo_tokens) ? payload.photo_tokens.map(String) : [];
    if (!tokens.length) return { ok: false, status: 400, code: 'PHOTO_REQUIRED', message: '请先上传整改照片' };
    // 整改照片必须先完成统一附件绑定；失败时整个整改事务回滚，不留下 staging 或错误绑定
    await bindNumericAttachments(client, { tokens, bizType: 'hazard', bizId: rid, userId: actor.userId, slot: 'rectify' });
    const rectifySql = `UPDATE public.hazards SET rectify_note=$2, rectify_photos=$3::jsonb, rectified_at=NOW(), fix_date=CURRENT_DATE, status=$4, updated_at=NOW() WHERE id=$1 AND is_deleted=false`;
    const rectifyParams = [rid, String(payload.note || '').slice(0, 2000), JSON.stringify(tokens), HAZARD_STATUS.PENDING_REVIEW];
    const upd = await client.query(rectifySql, rectifyParams);
    if (upd.rowCount !== 1) { const e = new Error('HAZARD_STATE_CONFLICT'); e.code = 'HAZARD_STATE_CONFLICT'; throw e; }
    await recordHazardAudit(client, actor, rid, 'mobile_hazard_rectify', '移动端提交隐患整改', { photoCount: tokens.length });
    await enqueueOutboxNextRevision(client, {
      aggregateType: AGGREGATE_TYPES.HAZARD,
      aggregateId: rid,
      eventType: OUTBOX_EVENT_TYPE.UPSERT,
      payload: { action: 'mobile_rectify', hazardId: String(rid) },
    });
    const full = await client.query(`${HAZARD_SELECT} WHERE h.id=$1`, [rid]);
    return { ok: true, data: { record_id: String(rid), item: hazardRowToItem(full.rows[0]), success: true } };
  });
}

async function reviewHazard(db, actor, payload = {}) {
  const rid = toId(payload.record_id || payload.id);
  if (!rid) return { ok: false, status: 400, code: 'INVALID_RECORD_ID', message: '缺少隐患 ID' };
  // FIX05 B3：统一以客户端 action（pass/reject）为首选契约，同时保留旧 result/review_result 兼容；
  // 审核动作语义、权限（HAZARD_REVIEW_FORBIDDEN）、状态（仅待验收）与退回原因校验保持不变。
  const action = String(payload.action || payload.result || payload.review_result || '').trim();
  const passed = action === '通过' || action === 'pass' || action === 'approved';
  const rejected = action === '不通过' || action === '退回' || action === 'reject' || action === 'rejected';
  if (!passed && !rejected) return { ok: false, status: 400, code: 'INVALID_REVIEW_RESULT', message: '请选择通过或不通过' };
  const note = String(payload.comment || payload.note || '').slice(0, 500);
  if (rejected && !note) return { ok: false, status: 400, code: 'REJECT_REASON_REQUIRED', message: '退回时必须填写原因' };
  requireHazardAuditActor(actor);
  return runServiceTransaction(db, async (client) => {
    const ctx = await getHazardActorCtx(client, actor);
    if (!ctx.hse && !ctx.privileged) return { ok: false, status: 403, code: 'HAZARD_REVIEW_FORBIDDEN', message: '仅\u5b89\u73af管理部可复核隐患' };
    const h = await lockHazardForUpdate(client, rid);
    if (!h) return { ok: false, status: 404, code: 'HAZARD_NOT_FOUND', message: '隐患不存在' };
    if (!REVIEWABLE_CANONICAL.has(toCanonicalStatus(h.status))) return { ok: false, status: 409, code: 'INVALID_STATE', message: '仅待验收隐患可复核' };
    let reviewSql;
    let reviewParams;
    if (passed) {
      reviewSql = "UPDATE public.hazards SET status=$2, review_result='通过', review_note=$3, reviewer_employee_id=$4, verify_user=$5, reviewed_at=NOW(), verify_date=CURRENT_DATE, updated_at=NOW() WHERE id=$1 AND is_deleted=false";
      reviewParams = [rid, HAZARD_STATUS.CLOSED, note, actor.employeeId, actor.employeeName || ''];
    } else {
      reviewSql = "UPDATE public.hazards SET status=$2, review_result='不通过', review_note=$3, reviewer_employee_id=$4, verify_user=$5, reviewed_at=NOW(), updated_at=NOW() WHERE id=$1 AND is_deleted=false";
      reviewParams = [rid, HAZARD_STATUS.PROCESSING, note, actor.employeeId, actor.employeeName || ''];
    }
    const upd = await client.query(reviewSql, reviewParams);
    if (upd.rowCount !== 1) { const e = new Error('HAZARD_STATE_CONFLICT'); e.code = 'HAZARD_STATE_CONFLICT'; throw e; }
    await recordHazardAudit(client, actor, rid, passed ? 'mobile_hazard_review_pass' : 'mobile_hazard_review_reject', passed ? '移动端复核通过关闭隐患' : '移动端复核退回隐患', { reviewResult: passed ? '通过' : '不通过' });
    await enqueueOutboxNextRevision(client, {
      aggregateType: AGGREGATE_TYPES.HAZARD,
      aggregateId: rid,
      eventType: OUTBOX_EVENT_TYPE.UPSERT,
      payload: { action: passed ? 'mobile_review_pass' : 'mobile_review_reject', hazardId: String(rid) },
    });
    const full = await client.query(`${HAZARD_SELECT} WHERE h.id=$1`, [rid]);
    return { ok: true, data: { record_id: String(rid), item: hazardRowToItem(full.rows[0]), success: true } };
  });
}

async function hazardTodos(db, actor) {
  const ctx = await getHazardActorCtx(db, actor);
  const params = [actor.employeeId];
  let scope = 'h.assigned_to_employee_id = $1';
  if (ctx.hse || ctx.privileged) {
    const openStatuses = [...statusValuesOf(HAZARD_STATUS.PROCESSING), ...statusValuesOf(HAZARD_STATUS.PENDING_REVIEW)];
    const openIn = openStatuses.map((_, i) => `$${params.length + i + 1}`).join(', ');
    openStatuses.forEach((s) => params.push(s));
    scope = `(h.assigned_to_employee_id = $1 OR h.status IN (${openIn}))`;
  }
  const r = await db.query(`${HAZARD_SELECT} WHERE h.is_deleted=false AND ${scope} ORDER BY h.created_at DESC LIMIT 200`, params);
  const items = r.rows.map(hazardRowToItem);
  const pending = items.filter((x) => toCanonicalStatus(x.status) === HAZARD_STATUS.PROCESSING);
  const review = items.filter((x) => toCanonicalStatus(x.status) === HAZARD_STATUS.PENDING_REVIEW);
  return { ok: true, data: { items, pending, review, pendingCount: pending.length, reviewCount: review.length, total: items.length, success: true } };
}

async function hazardAiFill(db, actor, payload = {}) {
  // FIX05 B2：AI 识图当前未配置（503），但对客户端上传的 image 做真实参数校验/长度限制，不再静默忽略。
  const image = String((payload && payload.image) || '');
  if (image.length > 8 * 1024 * 1024) {
    return { ok: false, status: 413, code: 'IMAGE_TOO_LARGE', message: '图片过大，请缩小后重试' };
  }
  return { ok: false, status: 503, code: 'AI_PROVIDER_NOT_CONFIGURED', message: 'AI 识图服务未配置；请人工填写隐患字段，AI 仅作辅助建议' };
}

async function trainingActorCtx(db, actor) {
  const dept = await getActorDepartment(db, actor);
  const hasReview = isPrivileged(actor) || /\u5b89\u73af|管理/.test(dept);
  return { dept, privileged: isPrivileged(actor), canReview: hasReview };
}

function mapTrainingRow(r) {
  const kindMap = { daily_training: 'daily', monthly_training: 'inspect', weekly_meeting: 'weekly', onboarding: 'onboard', driver_three_check: 'inspect' };
  const statusMap = { pending: '待审核', approved: '已通过', rejected: '未通过' };
  return {
    recordId: String(r.id),
    id: String(r.id),
    kind: kindMap[r.activity_kind] || 'daily',
    category: r.training_category || r.activity_kind,
    month: r.month,
    title: `${r.training_category || r.activity_kind}-${r.month}`,
    reviewStatus: statusMap[r.review_status] || r.review_status,
    status: statusMap[r.review_status] || r.review_status,
    state: r.state_code === 'not_held' ? '本月无此类培训' : '已上传',
    reason: r.no_reason || '',
    note: r.remark || '',
    submitTime: r.created_at,
    createdAt: r.created_at,
    reviewedAt: r.reviewed_at,
    reviewer: r.reviewer_name || '',
    rejectReason: r.reject_reason || '',
    town: r.town,
    submitterName: r.submitter_name || '',
    submitterDept: r.submitter_dept || '',
    empName: r.subject_name_snapshot || '',
    empCode: r.subject_code_snapshot || '',
    reviewNote: r.review_note || '',
    signPhotoTokens: [],
    scenePhotoTokens: [],
    photoTokens: [],
    originRecordId: r.origin_activity_id ? String(r.origin_activity_id) : '',
    version: r.version,
  };
}

function makeRecordNo(prefix, actor) {
  return `${prefix}${Date.now().toString(36).toUpperCase()}${String(actor.employeeId || 0).slice(-4)}`.slice(0, 24);
}

async function submitTraining(db, actor, payload = {}) {
  const ctx = await trainingActorCtx(db, actor);
  const month = /^\d{4}-\d{2}$/.test(String(payload.month || '')) ? String(payload.month) : new Date().toISOString().slice(0, 7);
  const items = Array.isArray(payload.items) ? payload.items : [];
  if (!items.length) return { ok: false, status: 400, code: 'TRAINING_ITEMS_REQUIRED', message: '请至少提交一类培训' };
  // G-7（FIX01-WPD）：employee 表无 department 列；部门经在职组织关系 employee_assignment→hse_org_unit 取得，
  // 禁止直接 SELECT employee.department（缺列将 500）。与 resolveAssignee / getActorDepartment 同口径。
  const emp = (await db.query(`SELECT e.employee_code, e.name, ou.org_name AS department ${EMP_DEPT_JOIN} WHERE e.id=$1`, [actor.employeeId])).rows[0] || {};
  const dept = ctx.dept || emp.department || '';
  const baseClientId = String(payload.client_request_id || payload.clientRequestId || '').trim();
  if (!baseClientId) return { ok: false, status: 400, code: 'CLIENT_REQUEST_ID_REQUIRED', message: '缺少 client_request_id' };
  return runServiceTransaction(db, async (client) => {
    const createdRows = [];
    for (let i = 0; i < items.length; i += 1) {
      const it = items[i] || {};
      const category = String(it.category || '日常培训').slice(0, 32);
      let activityKind = 'daily_training';
      if (/周例会/.test(category)) activityKind = 'weekly_meeting';
      else if (/入职/.test(category)) activityKind = 'onboarding';
      else if (/三检|检查|月培训/.test(category)) activityKind = 'monthly_training';
      else if (/驾驶员|三检/.test(category)) activityKind = 'driver_three_check';
      const clientRequestId = `${baseClientId}-${i}`.slice(0, 64);
      const existing = await client.query('SELECT * FROM public.training_activity_records WHERE client_request_id=$1', [clientRequestId]);
      if (existing.rows[0]) { createdRows.push(existing.rows[0]); continue; }
      const stateCode = it.state === '本月无此类培训' || it.state === '本周未开例会' ? 'not_held' : 'uploaded';
      const reason = String(it.reason || '').slice(0, 100) || (stateCode === 'not_held' ? '未开展' : null);
      const dateStr = normDate(it.trainDate);
      const ins = await client.query(
        `INSERT INTO public.training_activity_records
          (record_no, batch_no, activity_kind, training_category, state_code, no_reason,
           submitter_user_id, submitter_employee_id, submitter_name, submitter_dept, submitter_role_label,
           town, month, train_date, review_status, record_status, version, origin_activity_id, client_request_id, remark)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14::date,'pending','active',1,$15::bigint,$16,$17)
         RETURNING *`,
        [makeRecordNo('TR', actor), `${month}-${baseClientId}`.slice(0, 32), activityKind, category, stateCode, reason,
          actor.userId, actor.employeeId, emp.name || actor.employeeName || '', dept, actor.role || '', dept || '未分派', month,
          dateStr, toId(it.originRecordId), clientRequestId, String(payload.note || '').slice(0, 200)]
      );
      const row = ins.rows[0];
      const attachmentIds = [];
      const slotAssignments = {};
      for (const spec of trainingSlotTokenSpecs(it)) {
        for (const id of numericAttachmentIds(spec.tokens)) {
          if (attachmentIds.includes(id)) continue;
          attachmentIds.push(id);
          slotAssignments[id] = spec.slot;
        }
      }
      if (attachmentIds.length) {
        await bindAttachments(client, {
          attachmentIds,
          bizType: 'training_activity',
          bizId: Number(row.id),
          slotAssignments,
          userId: actor.userId,
        });
      }
      await enqueueTrainingOutbox(client, row, activityKind);
      createdRows.push(row);
    }
    const created = await enrichTrainingRows(client, createdRows);
    return { ok: true, data: { created, records: created, recordIds: created.map((x) => x.recordId), total: created.length, success: true } };
  });
}

async function submitOnboard(db, actor, payload = {}) {
  const ctx = await trainingActorCtx(db, actor);
  const month = /^\d{4}-\d{2}$/.test(String(payload.month || '')) ? String(payload.month) : new Date().toISOString().slice(0, 7);
  const employees = Array.isArray(payload.employees) ? payload.employees : [];
  if (!employees.length) return { ok: false, status: 400, code: 'ONBOARD_EMPLOYEES_REQUIRED', message: '请选择入职培训员工' };
  const baseClientId = String(payload.client_request_id || payload.clientRequestId || '').trim();
  if (!baseClientId) return { ok: false, status: 400, code: 'CLIENT_REQUEST_ID_REQUIRED', message: '缺少 client_request_id' };
  try {
    return await runServiceTransaction(db, async (client) => {
    const createdRows = [];
    for (let i = 0; i < employees.length; i += 1) {
      const e = employees[i] || {};
      const code = String(e.code || e.employee_code || '').trim();
      if (!code) throw Object.assign(new Error('TX_ABORT'), { txResult: { ok: false, status: 400, code: 'EMPLOYEE_CODE_REQUIRED', message: '入职培训员工缺少工号' } });
      const emp = (await client.query(`SELECT e.id, e.employee_code, e.name, ou.org_name AS department ${EMP_DEPT_JOIN} WHERE e.employee_code=$1 AND e.is_deleted=false LIMIT 1`, [code])).rows[0];
      if (!emp) throw Object.assign(new Error('TX_ABORT'), { txResult: { ok: false, status: 400, code: 'EMPLOYEE_MAP_NOT_FOUND', message: `未找到员工工号 ${code}，禁止按姓名猜测` } });
      const clientRequestId = `${baseClientId}-${i}`.slice(0, 64);
      const ex = await client.query('SELECT * FROM public.training_activity_records WHERE client_request_id=$1', [clientRequestId]);
      if (ex.rows[0]) { createdRows.push(ex.rows[0]); continue; }
      const ins = await client.query(
        `INSERT INTO public.training_activity_records
          (record_no, batch_no, activity_kind, training_category, state_code, submitter_user_id, submitter_employee_id,
           submitter_name, submitter_dept, submitter_role_label, town, month, subject_employee_id, subject_code_snapshot,
           subject_name_snapshot, review_status, record_status, version, origin_activity_id, client_request_id)
         VALUES ($1,$2,'onboarding','入职培训','uploaded',$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,'pending','active',1,$13::bigint,$14)
         RETURNING *`,
        [makeRecordNo('OB', actor), `${month}-OB-${baseClientId}`.slice(0, 32), actor.userId, actor.employeeId, actor.employeeName || '', ctx.dept || '',
          actor.role || '', emp.department || ctx.dept || '未分派', month, emp.id, emp.employee_code, emp.name, toId(e.originRecordId), clientRequestId]
      );
      const row = ins.rows[0];
      const attachmentIds = [];
      const slotAssignments = {};
      for (const key of TRAINING_ONBOARD_SLOT_KEYS) {
        const id = numericAttachmentIds([e[key]])[0];
        if (!id || attachmentIds.includes(id)) continue;
        attachmentIds.push(id);
        slotAssignments[id] = key;
      }
      if (attachmentIds.length) {
        await bindAttachments(client, {
          attachmentIds,
          bizType: 'training_activity',
          bizId: Number(row.id),
          slotAssignments,
          userId: actor.userId,
        });
      }
      await enqueueTrainingOutbox(client, row, 'onboarding');
      createdRows.push(row);
    }
    const created = await enrichTrainingRows(client, createdRows);
    return { ok: true, data: { created, records: created, total: created.length, success: true } };
    });
  } catch (err) {
    if (err && err.txResult) return err.txResult;
    throw err;
  }
}

function normalizeTrainingKind(kind) {
  const k = String(kind || '').trim();
  if (!k || k === 'all') return '';
  const map = {
    daily: ['daily_training'],
    weekly: ['weekly_meeting'],
    inspect: ['monthly_training', 'driver_three_check'],
    onboard: ['onboarding'],
  };
  return map[k] || null;
}

const TRAINING_STATUS_MAP = { '待审核': 'pending', pending: 'pending', '已通过': 'approved', approved: 'approved', '未通过': 'rejected', rejected: 'rejected' };

async function listTraining(db, actor, payload = {}) {
  const ctx = await trainingActorCtx(db, actor);
  const month = /^\d{4}-\d{2}$/.test(String(payload.month || '')) ? String(payload.month) : null;
  const rawKind = String(payload.kind || '').trim();
  const kindKinds = normalizeTrainingKind(rawKind);
  if (rawKind && kindKinds === null) return { ok: false, status: 400, code: 'INVALID_KIND_FILTER', message: '不支持的培训类型筛选' };
  const rawStatus = String(payload.status || '').trim();
  const statusFilter = rawStatus ? TRAINING_STATUS_MAP[rawStatus] : null;
  if (rawStatus && !statusFilter) return { ok: false, status: 400, code: 'INVALID_STATUS_FILTER', message: '不支持的审核状态筛选' };
  const params = [];
  const where = ["record_status='active'"];
  if (!ctx.canReview) {
    params.push(actor.employeeId);
    where.push(`submitter_employee_id = $${params.length}`);
  } else if (payload.town) {
    params.push(String(payload.town));
    where.push(`town = $${params.length}`);
  }
  if (month) { params.push(month); where.push(`month = $${params.length}`); }
  if (kindKinds && kindKinds.length) { params.push(kindKinds); where.push(`activity_kind = ANY($${params.length}::text[])`); }
  if (statusFilter) { params.push(statusFilter); where.push(`review_status = $${params.length}`); }
  const r = await db.query(`SELECT * FROM public.training_activity_records WHERE ${where.join(' AND ')} ORDER BY created_at DESC, id DESC LIMIT 300`, params);
  const items = await enrichTrainingRows(db, r.rows);
  const groupsMap = new Map();
  for (const it of items) {
    const key = `${it.submitterDept}|${it.month}`;
    if (!groupsMap.has(key)) groupsMap.set(key, { batch: key, name: it.submitterName || '未命名', dept: it.submitterDept || '', town: it.town || '', submitTime: it.submitTime, items: [] });
    groupsMap.get(key).items.push(it);
  }
  const groups = Array.from(groupsMap.values());
  return { ok: true, data: { groups, items, records: items, total: items.length, success: true } };
}

async function trainingDetail(db, actor, payload = {}) {
  const id = toId(payload.recordId || payload.record_id || payload.id);
  if (!id) return { ok: false, status: 400, code: 'INVALID_RECORD_ID', message: '缺少培训记录 ID' };
  const rawKind = String(payload.kind || '').trim();
  const requestedKind = normalizeTrainingKind(rawKind);
  if (rawKind && requestedKind === null) return { ok: false, status: 400, code: 'INVALID_KIND_FILTER', message: '不支持的培训类型' };
  const r = await db.query('SELECT * FROM public.training_activity_records WHERE id=$1', [id]);
  const row = r.rows[0];
  if (!row) return { ok: false, status: 404, code: 'TRAINING_NOT_FOUND', message: '培训记录不存在' };
  const [item] = await enrichTrainingRows(db, [row]);
  if (requestedKind && !requestedKind.includes(row.activity_kind)) return { ok: false, status: 400, code: 'TRAINING_KIND_MISMATCH', message: '培训记录类型不匹配' };
  const ctx = await trainingActorCtx(db, actor);
  if (!ctx.canReview && Number(row.submitter_employee_id) !== Number(actor.employeeId) && Number(row.subject_employee_id || 0) !== Number(actor.employeeId)) {
    return { ok: false, status: 403, code: 'TRAINING_FORBIDDEN', message: '无权查看该培训记录' };
  }
  const history = [item];
  return { ok: true, data: { record: item, item, history, sections: [], canReview: ctx.canReview, success: true } };
}

async function reviewTraining(db, actor, payload = {}) {
  const ctx = await trainingActorCtx(db, actor);
  if (!ctx.canReview) return { ok: false, status: 403, code: 'TRAINING_REVIEW_FORBIDDEN', message: '仅培训审核人可审核' };
  const id = toId(payload.recordId || payload.record_id || payload.id);
  if (!id) return { ok: false, status: 400, code: 'INVALID_RECORD_ID', message: '缺少培训记录 ID' };
  const rawKind = String(payload.kind || '').trim();
  const requestedKind = normalizeTrainingKind(rawKind);
  if (rawKind && requestedKind === null) return { ok: false, status: 400, code: 'INVALID_KIND_FILTER', message: '不支持的培训类型' };
  const action = String(payload.action || payload.result || '').trim();
  const passed = ['approve', 'approved', 'pass', '通过'].includes(action);
  const rejected = ['reject', 'rejected', '不通过', '退回'].includes(action);
  if (!passed && !rejected) return { ok: false, status: 400, code: 'INVALID_REVIEW_ACTION', message: '请选择通过或退回' };
  const row = (await db.query('SELECT * FROM public.training_activity_records WHERE id=$1', [id])).rows[0];
  if (!row) return { ok: false, status: 404, code: 'TRAINING_NOT_FOUND', message: '培训记录不存在' };
  if (requestedKind && !requestedKind.includes(row.activity_kind)) return { ok: false, status: 400, code: 'TRAINING_KIND_MISMATCH', message: '培训记录类型不匹配' };
  if (row.review_status !== 'pending') return { ok: false, status: 409, code: 'INVALID_STATE', message: '仅待审核记录可审核' };
  const reason = String(payload.reason || payload.rejectReason || payload.note || '').slice(0, 200);
  if (rejected && !reason) return { ok: false, status: 400, code: 'REJECT_REASON_REQUIRED', message: '退回必须填写原因' };
  const reviewedRow = await runServiceTransaction(db, async (client) => {
    const upd = await client.query(
      `UPDATE public.training_activity_records SET review_status=$2, reviewer_employee_id=$3, reviewer_name=$4, reviewed_at=NOW(),
         reject_reason=$5, review_note=$6, updated_at=NOW(), sync_revision=sync_revision+1 WHERE id=$1 RETURNING *`,
      [id, passed ? 'approved' : 'rejected', actor.employeeId, actor.employeeName || '', passed ? null : reason, reason || null]
    );
    await enqueueTrainingOutbox(client, upd.rows[0], upd.rows[0].activity_kind);
    return upd.rows[0];
  });
  const [reviewedItem] = await enrichTrainingRows(db, [reviewedRow]);
  return { ok: true, data: { record: reviewedItem, success: true } };
}

async function trainingSummary(db, actor, payload = {}) {
  const ctx = await trainingActorCtx(db, actor);
  const month = /^\d{4}-\d{2}$/.test(String(payload.month || '')) ? String(payload.month) : new Date().toISOString().slice(0, 7);
  const params = [month];
  let where = "record_status='active' AND month=$1";
  if (!ctx.canReview) { params.push(actor.employeeId); where += ` AND submitter_employee_id=$${params.length}`; }
  const r = await db.query(`SELECT activity_kind, training_category, review_status, count(*)::int AS n FROM public.training_activity_records WHERE ${where} GROUP BY activity_kind, training_category, review_status`, params);
  const totals = { pending: 0, approved: 0, rejected: 0 };
  const stats = { total: 0, pending: 0, approved: 0, rejected: 0 };
  const categories = {};
  for (const x of r.rows) {
    const n = Number(x.n);
    totals[x.review_status] = (totals[x.review_status] || 0) + n;
    stats[x.review_status] = (stats[x.review_status] || 0) + n;
    stats.total += n;
    const key = x.training_category || x.activity_kind;
    if (!categories[key]) categories[key] = { category: key, count: 0, pending: 0, approved: 0, rejected: 0 };
    categories[key].count += n;
    categories[key][x.review_status] = (categories[key][x.review_status] || 0) + n;
  }
  return { ok: true, data: { month, totals, stats, categories: Object.values(categories), success: true } };
}

async function trainingTodos(db, actor) {
  const ctx = await trainingActorCtx(db, actor);
  const params = [];
  let where = "record_status='active' AND review_status='rejected'";
  if (ctx.canReview) where = "record_status='active' AND review_status IN ('pending','rejected')";
  else { params.push(actor.employeeId); where += ` AND submitter_employee_id=$${params.length}`; }
  const r = await db.query(`SELECT * FROM public.training_activity_records WHERE ${where} ORDER BY updated_at DESC LIMIT 200`, params);
  const all = await enrichTrainingRows(db, r.rows);
  const daily = all.filter((x) => x.kind !== 'onboard');
  const onboard = all.filter((x) => x.kind === 'onboard');
  return { ok: true, data: { daily, onboard, total: all.length, success: true } };
}

async function inspectCandidates(db, actor, payload = {}) {
  const ctx = await trainingActorCtx(db, actor);
  if (!ctx.canReview) return { ok: false, status: 403, code: 'TRAINING_CANDIDATES_FORBIDDEN', message: '仅培训审核人可查看检查候选' };
  const month = /^\d{4}-\d{2}$/.test(String(payload.month || '')) ? String(payload.month) : new Date().toISOString().slice(0, 7);
  const emps = await db.query(`SELECT e.id, e.employee_code, e.name, ou.org_name AS department ${EMP_DEPT_JOIN} WHERE e.is_deleted=false ORDER BY ou.org_name NULLS LAST, e.name NULLS LAST LIMIT 200`);
  const recs = await db.query("SELECT * FROM public.training_activity_records WHERE month=$1 AND activity_kind IN ('monthly_training','driver_three_check') AND record_status='active'", [month]);
  const byEmp = new Map(recs.rows.map((x) => [String(x.subject_employee_id || x.submitter_employee_id), x]));
  const candidates = emps.rows.map((e) => {
    const rec = byEmp.get(String(e.id));
    return { code: e.employee_code, name: e.name, dept: e.department || '', status: rec ? rec.review_status : 'untrained', recordId: rec ? String(rec.id) : '', rejectReason: rec ? (rec.reject_reason || '') : '', state: '', reason: '' };
  });
  const done = candidates.filter((x) => x.status === 'approved').length;
  return { ok: true, data: { candidates, rows: candidates, total: candidates.length, done, untrained: candidates.filter((x) => x.status === 'untrained').length, success: true } };
}

async function onboardCandidates(db, actor, payload = {}) {
  const ctx = await trainingActorCtx(db, actor);
  if (!ctx.canReview) return { ok: false, status: 403, code: 'TRAINING_CANDIDATES_FORBIDDEN', message: '仅培训审核人可查看入职候选' };
  const month = /^\d{4}-\d{2}$/.test(String(payload.month || '')) ? String(payload.month) : new Date().toISOString().slice(0, 7);
  const emps = await db.query(`SELECT e.id, e.employee_code, e.name, ou.org_name AS department ${EMP_DEPT_JOIN} WHERE e.is_deleted=false ORDER BY e.id DESC LIMIT 100`);
  const recs = await db.query("SELECT subject_employee_id, id, review_status FROM public.training_activity_records WHERE month=$1 AND activity_kind='onboarding' AND record_status='active'", [month]);
  const byEmp = new Map(recs.rows.map((x) => [String(x.subject_employee_id), x]));
  const candidates = emps.rows.map((e) => {
    const rec = byEmp.get(String(e.id));
    return { code: e.employee_code, name: e.name, dept: e.department || '', hireDate: '', isNewHire: true, submitted: Boolean(rec), status: rec ? rec.review_status : 'pending', recordId: rec ? String(rec.id) : '' };
  });
  return { ok: true, data: { candidates, items: candidates, total: candidates.length, success: true } };
}

module.exports = {
  changePassword, listRoster, listSubordinates,
  getPatrolMeta, submitPatrol, attachPatrol, listPatrolRecords, getPatrolRecord,
  createTask, completeTask, listInbox, listDispatched, getSummary,
  submitHazard, listHazards, getHazardDetail, listHazardAssignable, assignHazard, rectifyHazard, reviewHazard, hazardTodos, hazardAiFill,
  submitTraining, submitOnboard, listTraining, trainingDetail, reviewTraining, trainingSummary, trainingTodos, inspectCandidates, onboardCandidates,
  // FIX03: exported pure row mapper for cross-end status consistency regression tests.
  mapHazardRowToMobileItem: hazardRowToItem,
};