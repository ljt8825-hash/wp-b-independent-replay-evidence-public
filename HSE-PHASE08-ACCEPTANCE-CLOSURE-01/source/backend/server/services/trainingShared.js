/**
 * 培训模块（/api/training）—— 共享收敛（业务/装维统一入口）
 * 三层化拆分后，跨服务公共片段统一收拢于此：
 *   - 人员落键（resolveTrainingPersonId / resolveTrainingPersonName / resolveTrainerEmployeeId 等）
 *   - 日期清洗（formatDateYMD / normalizeSigninDate 挂 register）与业务月（computeMonthRange）
 *   - 脱敏（maskIdCard）/ 时效状态（calcExpiryStatus）/ 记录格式化（formatRecordRow）
 *   - 内存降级态（memoryPlans / memoryRecords / memoryTrainingAttachments / memoryTrainingVersions
 *     / memoryRequirements / memoryTrainingPlans 及其计数器、initMemoryData）
 *   - 表初始化 ensureTables
 *   - CSV 导出组装 buildTrainingCsvExport（只返回描述对象，写 res 由 controller 负责）
 *   - 子路由工厂 createTrainingSubRoute（router 以参数传入，由 route 层复用挂载）
 *
 * 服务层不依赖 express（仅 router 参数化传入的 attach 实例用于工厂挂载）。
 */
const path = require('path');
const fs = require('fs');
const os = require('os');
const XLSX = require('xlsx');
const { pool, isConnected } = require('../config/db');
const { success, error } = require('../middleware/response');
const { requireRole } = require('../middleware/auth');
const {
  paginateMemory, buildListResponse, sendNotFound, buildMemoryRecord, camelKeys,
} = require('../utils/commonResponse');
const { hashSensitive } = require('../utils/encryption');
const {
  resolveDataScope, scopeClauseFor, scopeDenied, scopeErrorObj,
  rowInScope, deriveRecordDeptId, resolveEmployeeOrgUnitIds,
} = require('./hazardScope');

/**
 * Sprint D Step 10: 通过 id_card 自动解析 employee_id
 * 优先级: 1) 调用方已传入 employee_id  2) 用 id_card hash 查 employee.id_card_hash
 * @param {string} idCard - 明文身份证号
 * @param {bigint|null} existingEmployeeId - 调用方已传入的 employee_id
 * @returns {Promise<bigint|null>} 解析到的 employee.id，或 null
 */
async function resolveEmployeeId(idCard, existingEmployeeId) {
  if (existingEmployeeId) return existingEmployeeId;
  if (!idCard || typeof idCard !== 'string' || idCard.trim() === '') return null;
  const hash = hashSensitive(idCard.trim());
  if (!hash) return null;
  try {
    const r = await pool.query(
      'SELECT id FROM employee WHERE id_card_hash = $1 AND is_deleted = false LIMIT 1',
      [hash]
    );
    if (r.rows.length > 0) return r.rows[0].id;
    console.warn(`[training] id_card hash 未匹配到 employee: ${idCard.substring(0, 6)}****`);
  } catch (e) {
    console.error('[training] resolveEmployeeId 查询失败:', e.message);
  }
  return null;
}

function toPositiveIntId(raw) {
  if (typeof raw === 'number') {
    return Number.isInteger(raw) && raw > 0 ? raw : null;
  }
  if (typeof raw === 'string' && /^[1-9]\d*$/.test(raw.trim())) {
    const n = Number(raw.trim());
    return Number.isSafeInteger(n) && n > 0 ? n : null;
  }
  return null;
}

/**
 * 培训人员落键（去姓名推断）：
 * 仅接受 ① 调用方显式传入的有效正整数 employee_id ② 唯一命中的身份证 hash（LIMIT 2 校验唯一性）。
 * 姓名参数绝不参与 SQL 或身份推断；personnel_id 不得作为 employee_id 传入。
 * 未命中 / 重证卡撞库 / 查询异常 → 返回 null（fail-closed，不猜人）。
 * @param {string} name 参训人姓名（仅作展示文本，绝不用于解析）
 * @param {string} idCard 身份证号（明文）
 * @param {number|string|null} existingId 调用方显式传入的 employee_id
 * @returns {Promise<number|null>}
 */
async function resolveTrainingPersonId(name, idCard, existingId) {
  const explicitId = toPositiveIntId(existingId);
  if (explicitId != null) return explicitId;

  // 唯一身份证 hash（明文 id_card 不落库，仅用于解析；撞库多行时 fail-closed）
  if (idCard && typeof idCard === 'string' && idCard.trim() !== '') {
    const hash = hashSensitive(idCard.trim());
    if (hash) {
      try {
        const r = await pool.query(
          'SELECT id FROM employee WHERE id_card_hash = $1 AND is_deleted = false LIMIT 2',
          [hash]
        );
        if (r.rows.length === 1) return Number(r.rows[0].id);
        if (r.rows.length > 1) {
          console.warn(`[training] id_card hash 命中 ${r.rows.length} 名员工（hash 前缀 ${hash.slice(0, 8)}），拒绝猜测 employee_id`);
        }
      } catch (e) {
        console.error('[training] resolveTrainingPersonId (id_card) 查询失败:', e.message);
      }
    }
  }

  // 严禁姓名匹配兜底：name 绝不进入任何查询条件
  return null;
}

/**
 * 阶段5：按 employee_id 取员工主数据权威姓名（v_employee_org_full 优先，employee 兜底）。
 * 落键成功时以主数据为准写回 name，避免自由文本错名。
 */
async function resolveTrainingPersonName(employeeId) {
  if (!employeeId) return null;
  try {
    const r = await pool.query(
      `SELECT name FROM v_employee_org_full
        WHERE employee_id = $1 AND is_deleted = false AND is_current = true LIMIT 1`,
      [employeeId]
    );
    if (r.rows.length > 0) return r.rows[0].name;
  } catch (e) { /* 视图异常走兜底 */ }
  try {
    const r = await pool.query(
      'SELECT name FROM employee WHERE id = $1 AND is_deleted = false LIMIT 1',
      [employeeId]
    );
    if (r.rows.length > 0) return r.rows[0].name;
  } catch (e) { /* 忽略 */ }
  return null;
}

/**
 * 培训人员(培训讲师)落键：仅接受显式 trainer_id（正整数或纯数字字符串）。
 * 姓名文本一律返回 null 且不执行任何 SQL；保留导出名仅为兼容既有调用方与 mock。
 * @param {number|string} trainerIdOrName 显式 trainer_id（或已废弃的姓名文本入参）
 * @returns {number|null}
 */
function resolveTrainerEmployeeId(trainerIdOrName) {
  return toPositiveIntId(trainerIdOrName);
}

function cleanRowText(v) {
  return v == null ? '' : String(v).replace(/[\ufffd\u25a0\u25a1\u25c6\u25cf\ufffc]/g, '').trim();
}

// 签到表必填表头字段（规则1：任一为空 → 信息不完整）
const SIGNIN_REQUIRED_HEADERS = ['培训日期', '培训地点', '主持人', '记录人', '部门', '参加人员'];

/**
 * 计算培训人员按月的汇总缺少数 = 应培训(所辖单位在职编制) - 实际培训(trainer_id 命中记录数)
 */
function computeMonthRange(month) {
  // month: 'YYYY-MM'，缺省为当前月（北京时间）
  // 说明：直接在年月数值上推算字符串，避免 toISOString() 把本地时间转 UTC 造成日期偏移一整天。
  const m = month && /^\d{4}-\d{2}$/.test(String(month)) ? String(month) : null;
  const now = new Date();
  const y = m ? +m.slice(0, 4) : now.getFullYear();
  const mo = m ? +m.slice(5, 7) : now.getMonth() + 1;
  const pad = (n) => String(n).padStart(2, '0');
  const monthLabel = `${y}-${pad(mo)}`;
  const startDate = `${monthLabel}-01`;
  let endY = y, endM = mo + 1;
  if (endM > 12) { endM = 1; endY++; }
  const endDate = `${endY}-${pad(endM)}-01`;
  return { monthLabel, startDate, endDate };
}

// ========== 数据库表结构：运行时只读检查（FIX-ACCEPTANCE-04 / B 线） ==========
// 基线 ensureTables() 会在普通业务请求中执行 20 条 DDL（CREATE TABLE / CREATE INDEX /
// ALTER TABLE ADD COLUMN，特别是 training_records.dept_id）。本轮把「结构检查」与
// 「结构迁移」彻底分离：
//   - 本函数只做只读结构检查，缺列时抛可诊断的 503 错误，绝不自动修复、不静默回退；
//   - 唯一允许执行 DDL 的入口是独立 CLI server/migrate-training-schema.js，
//     需显式授权开关 + 人工确认 + 目标库断言（与 NODE_ENV 无关）；
//   - 函数名 ensureTables 保留，保证 26 处既有调用点零改动（语义变为「断言结构就绪」）；
//   - 状态缓存由 trainingSchemaDdl 内部维护，成功才缓存，失败每次重新检查。
async function ensureTables() {
  if (!isConnected()) return;
  const contract = require('./trainingSchemaDdl');
  await contract.assertTrainingSchemaReady(pool);
}

// ========== 时效状态计算（培训证书有效期，默认12个月） ==========
// 规则：基于 training_date + validity_period(月) 计算到期日
// - 过期：当前日期 > 到期日
// - 临期：距到期日 ≤ 30 天
// - 正常：距到期日 > 30 天
function calcExpiryStatus(trainingDate, validityPeriod) {
  const vp = validityPeriod || 12; // 默认12个月有效期
  if (!trainingDate) return 'unknown';
  const eff = new Date(trainingDate);
  if (isNaN(eff.getTime())) return 'unknown';
  const expiry = new Date(eff);
  expiry.setMonth(expiry.getMonth() + parseInt(vp));
  const now = new Date();
  const diffDays = Math.ceil((expiry - now) / (1000 * 60 * 60 * 24));
  if (diffDays < 0) return 'expired';
  if (diffDays <= 30) return 'expiring';
  return 'normal';
}

// ========== 内存降级存储 ==========
let memoryPlans = [];
let memoryRecords = [];
let memoryTrainingAttachments = [];
let memoryTrainingVersions = [];
let memoryRequirements = [];
let memoryTrainingPlans = [];
let planIdCounter = 1;
let recordIdCounter = 1;
let trainingAttachmentIdCounter = 1;
let trainingVersionIdCounter = 1;
let requirementIdCounter = 1;
let planIdCounter2 = 1000;

// WP-03：显式初始化状态。
// 旧实现用 `memoryPlans.length > 0` 判断是否已初始化：当培训计划为空但存在
// 无计划培训记录（training_plan_id 为空）时会被误判为“未初始化”，
// 每次调用都清空 memoryRecords，导致无计划记录丢失、统计归零。
let memoryInitialized = false;

function initMemoryData() {
  if (memoryInitialized) return;
  memoryInitialized = true;
  // 种子数据已移除：内存模式仅用于 API 兼容性。
  // 首次初始化只复位计数器，不清空（也绝不重新赋值）已有内存数组，
  // 以保证无计划培训记录保留、且外部通过 require 拿到的数组引用始终有效。
  planIdCounter = 1;
  recordIdCounter = 1;
}

// ========== 身份证号脱敏（提示词-134 T6，对齐超龄模块 131-F2） ==========
function maskIdCard(idCard) {
  if (!idCard || typeof idCard !== 'string') return '';
  if (idCard.length <= 8) return idCard;
  return idCard.slice(0, 4) + '**********' + idCard.slice(-4);
}

// ========== 本地时区日期格式化（修复：toISOString 按 UTC 序列化会把 +8 时区的训练日期回拨一天） ==========
// Postgres date/timestamp 经 pg 驱动解析为 JS Date 后，用 toISOString() 得到的是 UTC 字符串，
// 在 Asia/Shanghai(+8) 下会显示为存储日期的前一天；改为按本地年月日拼装，保证“改多少存多少、显示多少”。
function formatDateYMD(value) {
  const _r0 = (value instanceof Date ? value.getFullYear() : 'n/a');
  const _r1 = (value instanceof Date ? String(value.getMonth() + 1).padStart(2, '0') : 'n/a');
  const _r2 = (value instanceof Date ? String(value.getDate()).padStart(2, '0') : 'n/a');
  const _ret = (value instanceof Date) ? `${_r0}-${_r1}-${_r2}` : (value == null ? null : String(value).slice(0, 10) || null);
  return _ret;
}

// ========== formatRow: training_records → 前端格式 ==========
function formatRecordRow(row) {
  const trainingDate = formatDateYMD(row.training_date);
  return camelKeys({
    id: row.id,
    name: row.name || '',
    personnelId: row.personnel_id || null,
    employeeId: row.employee_id || null,
    // 提示词-57 v2: 受训人上级（花名册为基石）
    supervisorId: row.supervisor_id || null,
    supervisorName: row.supervisor_name || null,
    trainerId: row.trainer_id || null,
    trainingPlanId: row.training_plan_id || null,
    idCard: maskIdCard(row.id_card),   // 提示词-134 T6: 脱敏展示；原始 id_card 字段仍保留明文供导出用
    department: row.dept || '',
    position: row.position || '',
    gridLevel: row.grid_level || '',
    frequency: row.frequency || '',
    trainingType: row.training_type || '',
    trainingDate: trainingDate,
    // 未填写学时保持 null（页面显示“未填写”），不用 0 伪装已录入
    durationMinutes: row.duration_minutes != null ? row.duration_minutes : null,
    content: row.content || '',
    result: row.result || '',
    score: row.score !== null ? parseFloat(row.score) : null,
    trainer: row.trainer || '',
    remark: row.remark || '',
    // 证书管理扩展字段（提示词-证书管理）：人员类型 / 有效期 / 置顶
    personnelType: row.personnel_type || '',
    validity: row.validity || '',
    is_pinned: row.is_pinned ?? false,
    expiryStatus: calcExpiryStatus(trainingDate),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  });
}

// ============================================================
// CSV 导出组装（只返回描述对象，写 res 由 controller 负责；字节与原 sendTrainingCsvExport 逐字一致）
// ============================================================
function buildTrainingCsvExport(data) {
  const headers = ['ID', '姓名', '部门', '岗位', '培训类型', '培训日期', '时长(分钟)', '培训内容', '结果', '成绩', '培训师', '时效状态', '备注', '创建时间'];
  const rows = data.map(r => [
    r.id || '',
    (r.name || '').replace(/"/g, '""'),
    r.dept || r.department || '',
    r.position || '',
    r.training_type || r.trainingType || '',
    r.training_date ? new Date(r.training_date).toISOString().slice(0, 10) : '',
    r.duration_minutes || r.durationMinutes || 0,
    (r.content || '').replace(/"/g, '""'),
    r.result || '',
    r.score !== null && r.score !== undefined ? r.score : '',
    r.trainer || '',
    r.expiry_status || r.expiryStatus || '',
    (r.remark || '').replace(/"/g, '""'),
    r.created_at ? new Date(r.created_at).toISOString().slice(0, 10) : '',
  ].map(v => `"${v}"`).join(','));
  const csv = '\uFEFF' + headers.map(h => `"${h}"`).join(',') + '\n' + rows.join('\n');
  const contentDisposition = `attachment; filename="training_${new Date().toISOString().slice(0, 10)}.csv"`;
  return { contentType: 'text/csv; charset=utf-8', contentDisposition, csv };
}

// ============================================================
// 子路由: 培训台账 / 新员工 / 驾驶员 / 太行
// 由 route 层以 router 参数复用挂载（工厂逻辑：内存态 + DB 双模式）
//
// FIX-ACCEPTANCE-04 / A 线（组织隔离闭环）：
//  - 四个方法全部复用 hazardScope 唯一身份链 resolveDataScope / scopeClauseFor /
//    rowInScope / deriveRecordDeptId，不新建第二套角色映射或部门名称模糊匹配；
//  - GET：COUNT 与列表共用同一组织范围 whereSql；/ledger（trainingType=null）
//    不再是无鉴权、无范围的全量培训记录旁路；
//  - POST：dept_id 由服务端派生并写入，客户端归属字段一律剥离；
//  - PUT/DELETE：事务内 SELECT ... FOR UPDATE 锁定并校验归属，范围外统一
//    「记录不存在」（-2，不泄露存在性）；dept_id 在创建后不可被请求体改写；
//  - 写操作与 sys_operation_log 审计在同一事务，越权请求零写入；
//  - 内存降级 / DB 不可用：受限角色 403；任何角色不允许写入、不返回全量记录。
//    DB 查询异常走 catch 返回错误，绝不自动切换到内存全量数据。
// ============================================================

/** 组织归属类字段：客户端提交不得作为授权依据（受限角色出现即 403 拒绝） */
const SUBROUTE_ORG_FIELDS = [
  'dept_id', 'deptId', 'department_id', 'departmentId', 'department',
  'org_unit_id', 'orgUnitId', 'orgUnitIds', 'orgUnit', 'org_id', 'orgId',
];

function subRouteOrgFields(body) {
  if (!body || typeof body !== 'object') return [];
  return SUBROUTE_ORG_FIELDS.filter((k) => Object.prototype.hasOwnProperty.call(body, k));
}

/** 统一前置守卫：身份缺失 / 解析失败 / 范围不可用 → fail-closed（真实 HTTP 状态） */
async function resolveSubRouteScope(req, res) {
  const user = req.user;
  if (!user || user.id === undefined || user.id === null || user.id === '') {
    res.status(401).json(error(401, '缺少登录态或身份解析失败，已拒绝访问培训数据（fail-closed）'));
    return null;
  }
  let scope;
  try {
    scope = await resolveDataScope(user);
  } catch (err) {
    console.warn('[TrainingSubRoute][SECURITY] 组织范围解析异常:', err && err.message);
    res.status(403).json(error(403, '组织数据范围解析失败，已拒绝访问培训数据（fail-closed）'));
    return null;
  }
  if (scopeDenied(scope)) {
    console.warn('[TrainingSubRoute][SECURITY] 拒绝访问:', JSON.stringify({
      userId: user.id, reason: scope.reason, path: req.originalUrl,
    }));
    res.status(403).json(error(403, scopeErrorObj(scope).message));
    return null;
  }
  return scope;
}

/** 降级模式守卫（区分「真正内存模式」与「DB 查询异常」：后者走 catch，不切内存） */
function rejectDegradedMode(scope, res, write) {
  if (scope && scope.restricted) {
    res.status(403).json(error(403, '数据库不可用或处于内存降级模式，无法确认培训记录组织归属，已拒绝访问（fail-closed）'));
    return true;
  }
  if (write) {
    res.status(503).json(error(503, '数据库不可用，无法执行服务端归属派生与事务审计，已拒绝写入（fail-closed）'));
    return true;
  }
  return false;
}

/** 事务包装；connect 不可用一律 fail-closed，不降级为非事务写入 */
async function withSubRouteTx(work) {
  const client = await pool.connect();
  if (!client || typeof client.query !== 'function') {
    throw Object.assign(new Error('数据库事务不可用，已拒绝写入培训记录（fail-closed）'), { statusCode: 503 });
  }
  try {
    await client.query('BEGIN');
    const out = await work(client);
    await client.query('COMMIT');
    return out;
  } catch (err) {
    try { await client.query('ROLLBACK'); } catch (_) { /* 保留原始异常 */ }
    throw err;
  } finally {
    if (typeof client.release === 'function') client.release();
  }
}

/** 事务内审计（复用既有权威表 sys_operation_log，不新建表、不改状态机） */
async function writeSubRouteAudit(client, { user, req, action, recordId, trainingType, detail }) {
  if (!user || user.id === undefined || user.id === null) return;
  await client.query(
    `INSERT INTO sys_operation_log
      (user_id, username, action, module, description, ip_address, status_code, detail, created_at)
     VALUES ($1, $2, $3, 'training-subroute', $4, $5, 200, $6, NOW())`,
    [user.id, user.username || 'unknown', action,
      `${action} 培训子路由记录 #${recordId}（${trainingType || 'ledger'}）`,
      req && req.ip ? String(req.ip) : null,
      detail ? JSON.stringify(detail) : null]
  );
}

/** 写操作二次范围谓词（与 SELECT 校验形成双保险，防 TOCTOU / 归属转移） */
function subRouteScopePredicate(scope, paramIdx) {
  const c = scopeClauseFor(scope, 'dept_id', paramIdx);
  return c.sql ? { sql: ` AND ${c.sql}`, params: c.params } : { sql: '', params: [] };
}

/** 事务内拒绝（触发 ROLLBACK，保证越权零写入） */
function subRouteRefuse(kind, payload) {
  return Object.assign(new Error(payload && payload.message ? payload.message : '拒绝'),
    { __subRouteRefusal: { kind, ...(payload || {}) } });
}

function createTrainingSubRoute(router, routePath, trainingType, storeKey) {
  router.get(`/${routePath}`, async (req, res) => {
    const scope = await resolveSubRouteScope(req, res);
    if (!scope) return;
    const { page = 1, pageSize = 20, keyword, result } = req.query;
    // 内存降级模式：不返回任何记录（无法确认归属），也绝不回退成全量演示数据
    if (!isConnected()) {
      if (rejectDegradedMode(scope, res, false)) return;
      return buildListResponse(res, [], 0, page, pageSize, '查询成功(内存降级模式·组织范围不可确认，返回空集)');
    }
    try {
      let whereSql = ' WHERE tr.is_deleted = false';
      const params = [];
      let paramIdx = 0;

      if (trainingType) {
        paramIdx++;
        whereSql += ` AND tr.training_type = $${paramIdx}`;
        params.push(trainingType);
      }
      if (keyword) {
        paramIdx++;
        whereSql += ` AND (tr.name ILIKE $${paramIdx} OR tr.dept ILIKE $${paramIdx} OR tr.content ILIKE $${paramIdx})`;
        params.push(`%${keyword}%`);
      }
      if (result) {
        paramIdx++;
        whereSql += ` AND tr.result = $${paramIdx}`;
        params.push(result);
      }

      // FIX-ACC-04：组织范围条件，COUNT 与列表共用同一 whereSql（统计口径不分叉）
      const scoped = scopeClauseFor(scope, 'dept_id', paramIdx + 1, 'tr.');
      if (scoped.sql) {
        whereSql += ` AND ${scoped.sql}`;
        if (scoped.params.length > 0) {
          paramIdx++;
          params.push(...scoped.params);
        }
      }

      const countResult = await pool.query(`SELECT COUNT(*)::int AS total FROM training_records tr${whereSql}`, params);
      const total = countResult.rows[0].total;
      const offset = (parseInt(page) - 1) * parseInt(pageSize);
      paramIdx++;
      params.push(parseInt(pageSize));
      paramIdx++;
      params.push(offset);

      const resultList = await pool.query(`SELECT tr.*, sup.id AS supervisor_id, sup.name AS supervisor_name FROM training_records tr LEFT JOIN employee_assignment ea ON tr.employee_id = ea.employee_id AND ea.is_primary = true AND ea.is_current = true AND ea.is_deleted = false LEFT JOIN employee sup ON ea.supervisor_id = sup.id AND sup.is_deleted = false${whereSql} ORDER BY tr.training_date DESC NULLS LAST, tr.id DESC LIMIT $${paramIdx - 1} OFFSET $${paramIdx}`, params);
      res.json(success({ list: resultList.rows.map(formatRecordRow), total, page: parseInt(page), pageSize: parseInt(pageSize) }, '查询成功'));
    } catch (err) { res.json(error(-1, err.message)); }
  });

  // 培训执行 / 参训记录写入：HSE 管理组 + 生产执行；删除仍限 HSE 管理组
  router.post(`/${routePath}`, requireRole('admin', 'hse_manager', 'production'), async (req, res) => {
    const scope = await resolveSubRouteScope(req, res);
    if (!scope) return;
    // 客户端提交组织归属字段 = 明确的伪造信号（受限角色直接拒绝，非受限角色静默剥离）
    const forged = subRouteOrgFields(req.body);
    if (forged.length && scope && scope.restricted) {
      console.warn('[TrainingSubRoute][SECURITY] 创建请求伪造组织字段:', JSON.stringify({
        userId: req.user.id, fields: forged, path: req.originalUrl,
      }));
      return res.status(403).json(error(403, '请求体包含组织归属字段，已拒绝创建培训记录（fail-closed）'));
    }
    if (!isConnected()) {
      if (rejectDegradedMode(scope, res, true)) return;
      return;
    }
    try {
      await ensureTables();
      // 归属类字段一律剥离：绝不作为授权依据，也绝不写入 dept_id
      const b = { ...req.body };
      SUBROUTE_ORG_FIELDS.forEach((k) => delete b[k]);
      b.training_type = trainingType || b.training_type || 'HSE';
      const { name, personnel_id, id_card, dept, position, grid_level, frequency, training_type, training_date, duration_minutes, content, result, score, trainer, remark, employee_id, trainer_id, training_plan_id } = b;
      const employeeIdIn = employee_id != null ? employee_id : b.employeeId;
      const personnelIdIn = personnel_id != null ? personnel_id : b.personnelId;
      const idCardIn = id_card != null ? id_card : b.idCard;
      // 人员落键（显式 employee_id > 唯一身份证 hash；personnel_id 不冒充 employee_id，禁用姓名匹配）
      const resolvedEmployeeId = await resolveTrainingPersonId(name, idCardIn, employeeIdIn || null);
      // 服务端归属派生：员工真实组织必须在当前用户范围内；dept_id 不取客户端值
      const attribution = await deriveRecordDeptId(resolvedEmployeeId, scope);
      if (attribution.error) {
        console.warn('[TrainingSubRoute][SECURITY] 创建归属校验拒绝:', JSON.stringify({
          userId: req.user.id, employeeId: resolvedEmployeeId, reason: attribution.error.message,
        }));
        return res.status(403).json(error(403, attribution.error.message));
      }
      const standardName = resolvedEmployeeId ? await resolveTrainingPersonName(resolvedEmployeeId) : null;
      const finalName = standardName || (name || '').trim();
      const finalPersonnelId = resolvedEmployeeId != null ? resolvedEmployeeId : (personnelIdIn || null);
      let finalTrainerId = trainer_id != null ? trainer_id : (b.trainerId ?? null);
      if (finalTrainerId == null && trainer) finalTrainerId = await resolveTrainerEmployeeId(trainer);
      // 部门文本：受限角色不接受客户端值，改由员工主数据派生（展示字段，非授权依据）
      let finalDept = dept || '';
      if (scope && scope.restricted) {
        finalDept = '';
        if (resolvedEmployeeId != null) {
          const orgRes = await pool.query(
            'SELECT org_name FROM v_employee_org_full WHERE employee_id = $1 AND is_current = true AND is_deleted = false LIMIT 1',
            [resolvedEmployeeId]
          );
          finalDept = (orgRes.rows[0] && orgRes.rows[0].org_name) || '';
        }
      }
      const insertSql = `
        INSERT INTO training_records (personnel_id, name, id_card, dept, position, grid_level, frequency, training_type, training_date, duration_minutes, content, result, score, trainer, remark, employee_id, trainer_id, training_plan_id, dept_id)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19) RETURNING *`;
      const insertParams = [finalPersonnelId, finalName, idCardIn || '', finalDept, position || '', grid_level || '', frequency || '', trainingType || training_type || 'HSE', training_date || null, duration_minutes || 0, content || '', result || '合格', score || null, trainer || '', remark || '', resolvedEmployeeId, finalTrainerId, training_plan_id || null, attribution.deptId];
      // 事务内完成写入 + 审计；任何异常 ROLLBACK，越权请求零写入
      const created = await withSubRouteTx(async (client) => {
        const r = await client.query(insertSql, insertParams);
        const row = r.rows[0];
        await writeSubRouteAudit(client, {
          user: req.user, req, action: 'create', recordId: row && row.id, trainingType,
          detail: { routePath, deptId: attribution.deptId, employeeId: resolvedEmployeeId },
        });
        return row;
      });
      res.json(success(formatRecordRow(created), '创建成功'));
    } catch (err) {
      if (err && err.statusCode) return res.status(err.statusCode).json(error(err.statusCode, err.message));
      res.json(error(-1, err.message));
    }
  });

  router.put(`/${routePath}/:id`, requireRole('admin', 'hse_manager', 'production'), async (req, res) => {
    const scope = await resolveSubRouteScope(req, res);
    if (!scope) return;
    const forged = subRouteOrgFields(req.body);
    if (forged.length && scope && scope.restricted) {
      console.warn('[TrainingSubRoute][SECURITY] 更新请求伪造组织字段:', JSON.stringify({
        userId: req.user.id, fields: forged, path: req.originalUrl,
      }));
      return res.status(403).json(error(403, '请求体包含组织归属字段，已拒绝更新培训记录（fail-closed）'));
    }
    if (!isConnected()) {
      if (rejectDegradedMode(scope, res, true)) return;
      return;
    }
    try {
      const b = { ...req.body };
      SUBROUTE_ORG_FIELDS.forEach((k) => delete b[k]);
      const { name, personnel_id, id_card, dept, position, grid_level, frequency, training_type, training_date, duration_minutes, content, result, score, trainer, remark, employee_id, trainer_id, training_plan_id } = b;
      const employeeIdIn = employee_id != null ? employee_id : b.employeeId;
      const personnelIdIn = personnel_id != null ? personnel_id : b.personnelId;
      const idCardIn = id_card != null ? id_card : b.idCard;

      const updated = await withSubRouteTx(async (client) => {
        // 1) 事务内锁定目标行并校验归属（范围外与不存在返回同一 -2，不泄露存在性）
        const cur = await client.query(
          'SELECT * FROM training_records WHERE id = $1 AND is_deleted = false FOR UPDATE', [req.params.id]);
        if (cur.rows.length === 0) throw subRouteRefuse('not-found', { code: -2, message: '记录不存在' });
        if (!rowInScope(scope, cur.rows[0])) {
          console.warn('[TrainingSubRoute][SECURITY] 越权更新被拒:', JSON.stringify({ userId: req.user.id, recordId: req.params.id }));
          throw subRouteRefuse('not-found', { code: -2, message: '记录不存在' });
        }

        const resolvedEmployeeId = await resolveTrainingPersonId(name, idCardIn, employeeIdIn || null);
        // 2) 改绑员工：服务端验证新员工真实组织归属，禁止把记录改挂到范围外员工
        if (resolvedEmployeeId != null && scope && scope.restricted) {
          const empOrg = await resolveEmployeeOrgUnitIds(resolvedEmployeeId);
          if (!empOrg.ok || !empOrg.orgUnitIds.every((orgId) => scope.orgUnitIds.includes(orgId))) {
            throw subRouteRefuse('forbidden', { code: 403, message: '无权将培训记录改挂到其他单位员工（fail-closed）' });
          }
        }
        const standardName = resolvedEmployeeId ? await resolveTrainingPersonName(resolvedEmployeeId) : null;
        const finalName = standardName || name;
        const finalPersonnelId = resolvedEmployeeId != null ? resolvedEmployeeId : personnelIdIn;
        const finalEmployeeId = resolvedEmployeeId != null ? resolvedEmployeeId : null;
        let finalTrainerId = trainer_id != null ? trainer_id : (b.trainerId ?? null);
        if (finalTrainerId == null && trainer) finalTrainerId = await resolveTrainerEmployeeId(trainer);
        // 受限角色提交的部门文本不生效（COALESCE 保持原值），且 never 作为授权依据
        const finalDept = (scope && scope.restricted) ? undefined : dept;
        // dept_id 不在 SET 中：创建后归属不可被请求体改写，杜绝跨组织转移
        const predicate = subRouteScopePredicate(scope, 20);
        const updateResult = await client.query(`
          UPDATE training_records SET
            name = COALESCE($1, name), personnel_id = COALESCE($2, personnel_id),
            id_card = COALESCE($3, id_card), dept = COALESCE($4, dept),
            position = COALESCE($5, position), grid_level = COALESCE($6, grid_level),
            frequency = COALESCE($7, frequency), training_type = COALESCE($8, training_type),
            training_date = COALESCE($9, training_date), duration_minutes = COALESCE($10, duration_minutes),
            content = COALESCE($11, content), result = COALESCE($12, result),
            score = COALESCE($13, score), trainer = COALESCE($14, trainer),
            remark = COALESCE($15, remark), employee_id = COALESCE($16, employee_id),
            trainer_id = COALESCE($17, trainer_id), training_plan_id = COALESCE($18, training_plan_id),
            updated_at = CURRENT_TIMESTAMP
          WHERE id = $19 AND is_deleted = false${predicate.sql} RETURNING *`,
          [finalName, finalPersonnelId, idCardIn, finalDept, position, grid_level, frequency, training_type, training_date, duration_minutes, content, result, score, trainer, remark, finalEmployeeId, finalTrainerId, training_plan_id, req.params.id, ...predicate.params]);
        if (updateResult.rows.length === 0) throw subRouteRefuse('not-found', { code: -2, message: '记录不存在' });
        // 3) 同一事务内写审计
        await writeSubRouteAudit(client, {
          user: req.user, req, action: 'update', recordId: req.params.id, trainingType,
          detail: { routePath, beforeDeptId: cur.rows[0].dept_id, scopeRestricted: Boolean(scope && scope.restricted) },
        });
        return updateResult.rows[0];
      });
      res.json(success(formatRecordRow(updated), '更新成功'));
    } catch (err) {
      if (err && err.__subRouteRefusal) {
        const r = err.__subRouteRefusal;
        if (r.kind === 'forbidden') return res.status(403).json(error(403, r.message));
        return res.json(error(-2, '记录不存在'));
      }
      if (err && err.statusCode) return res.status(err.statusCode).json(error(err.statusCode, err.message));
      res.json(error(-1, err.message));
    }
  });

  router.delete(`/${routePath}/:id`, requireRole('admin', 'hse_manager'), async (req, res) => {
    const scope = await resolveSubRouteScope(req, res);
    if (!scope) return;
    if (!isConnected()) {
      if (rejectDegradedMode(scope, res, true)) return;
      return;
    }
    try {
      await withSubRouteTx(async (client) => {
        // 事务内锁定并校验归属；范围外与不存在统一 -2，不泄露其他组织记录存在性
        const cur = await client.query(
          'SELECT id, dept_id FROM training_records WHERE id = $1 AND is_deleted = false FOR UPDATE', [req.params.id]);
        if (cur.rows.length === 0) throw subRouteRefuse('not-found', { code: -2, message: '记录不存在' });
        if (!rowInScope(scope, cur.rows[0])) {
          console.warn('[TrainingSubRoute][SECURITY] 越权删除被拒:', JSON.stringify({ userId: req.user.id, recordId: req.params.id }));
          throw subRouteRefuse('not-found', { code: -2, message: '记录不存在' });
        }
        const predicate = subRouteScopePredicate(scope, 2);
        const result = await client.query(
          `UPDATE training_records SET is_deleted = true, updated_at = CURRENT_TIMESTAMP WHERE id = $1 AND is_deleted = false${predicate.sql} RETURNING id`,
          [req.params.id, ...predicate.params]);
        if (result.rows.length === 0) throw subRouteRefuse('not-found', { code: -2, message: '记录不存在' });
        await writeSubRouteAudit(client, {
          user: req.user, req, action: 'delete', recordId: req.params.id, trainingType,
          detail: { routePath, deptId: cur.rows[0].dept_id },
        });
      });
      res.json(success(null, '删除成功'));
    } catch (err) {
      if (err && err.__subRouteRefusal) return res.json(error(-2, '记录不存在'));
      if (err && err.statusCode) return res.status(err.statusCode).json(error(err.statusCode, err.message));
      res.json(error(-1, err.message));
    }
  });
}

module.exports = {
  pool,
  isConnected,
  hashSensitive,
  resolveEmployeeId,
  resolveTrainingPersonId,
  resolveTrainingPersonName,
  resolveTrainerEmployeeId,
  cleanRowText,
  SIGNIN_REQUIRED_HEADERS,
  computeMonthRange,
  ensureTables,
  calcExpiryStatus,
  initMemoryData,
  maskIdCard,
  formatDateYMD,
  formatRecordRow,
  buildTrainingCsvExport,
  createTrainingSubRoute,
  buildMemoryRecord,
  camelKeys,
  paginateMemory,
  buildListResponse,
  sendNotFound,
  // 内存态（原样保留，供测试/工厂/降级复用）
  memoryPlans,
  memoryRecords,
  memoryTrainingAttachments,
  memoryTrainingVersions,
  memoryRequirements,
  memoryTrainingPlans,
  planIdCounter,
  recordIdCounter,
  trainingAttachmentIdCounter,
  trainingVersionIdCounter,
  requirementIdCounter,
  planIdCounter2,
};