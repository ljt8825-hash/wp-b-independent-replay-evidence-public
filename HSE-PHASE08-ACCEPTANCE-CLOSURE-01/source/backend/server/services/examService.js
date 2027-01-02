/**
 * 考试/考核结果服务（LINE B · INSPECTION-TRAINING-EXAM；FIX-ACCEPTANCE-02 集成 B+A）
 *
 * ⭐存储边界：考试结果独立存放于既有表 assessment_records；
 *   培训记录存放于既有表 training_records。两者不共用一行、不互相覆盖。
 *   training_records.assessment_result / assessment_score 是历史内嵌字段，
 *   本服务不写、不改、不回填，避免制造第二份考试结果真源。
 *
 * 约束：
 *  - 不新建表、不执行生产 DDL；assessment_records 由既有 migrate-training-assessment.js 建立。
 *  - 只做考试结果的 CRUD/查询，不接隐患状态机、不接检查状态机。
 *  - 全部查询带 is_deleted = false，BIGINT/NUMERIC 统一 Number() 归一。
 *  - 无 DB 连接时 fail-closed 抛错，绝不返回伪造的空数据/成功写入。
 *
 * 集成口径（D 线）：
 *  - 筛选层（A 线）：buildExamWhere 统一构造列表/统计条件（统计与下钻同源）；
 *  - 范围层（B 线）：resolveDataScope 复用隐患域唯一身份链，受限角色按
 *    assessment_records.dept_id ∈ 授权组织子树过滤，拒绝态 403 fail-closed；
 *  - 审计层（A 线）：创建/修改/软删写 sys_operation_log，创建人只在创建时写入；
 *  - 词表层（A 线）：考试类型以规则文件为真源，practice → practical 别名归一。
 */
const { pool, isConnected } = require('../config/db');
const { auditLog } = require('../routes/audit');
const hseRules = require('../config/hseRules');
const {
  MESSAGES: SCOPE_MESSAGES,
  resolveDataScope,
} = require('./hazardScope');

/**
 * 考试类型词表：单一真源 = config/hseRules/training-assessment-rule.json#assessmentTypes
 * （theory / practical / comprehensive），另加 retake（补考，规则文件未登记）。
 *
 * ⭐A2 修复：基线此处硬编码 'practice'，与规则文件里的 'practical' 不一致，
 *   导致「实操考核」既无法新增、也无法编辑（dev 库实测已有 2 行 assessment_type='practical'，
 *   前端按规则词表提交必被拒）。改为从规则文件派生，并把历史别名 practice 归一为 practical。
 */
const RULE_EXAM_TYPES = (hseRules.getAssessmentTypes() || [])
  .map((item) => (item && item.code ? String(item.code) : null))
  .filter(Boolean);
const EXAM_TYPES = [...new Set([...RULE_EXAM_TYPES, 'retake'])];
/** 历史别名 → 规则词表（仅写入时归一，读取原样返回，不改动存量数据） */
const EXAM_TYPE_ALIASES = { practice: 'practical' };
const EXAM_STATUSES = ['completed', 'pending', 'invalid'];

const AUDIT_MODULE = 'training-assessment';

/** 考试类型归一：别名折叠 + 未知值原样返回（由调用方判非法） */
function normalizeExamType(value) {
  if (value == null || value === '') return null;
  const raw = String(value).trim();
  return EXAM_TYPE_ALIASES[raw] || raw;
}

/**
 * 考试类型中文标签（用于服务端提示与前端下拉共用口径）。
 * 未登记的值（如历史脏数据）返回原值，不伪造标签。
 */
function examTypeOptions() {
  const fromRule = (hseRules.getAssessmentTypes() || []).map((item) => ({
    code: item.code,
    label: item.label,
    defaultPassScore: item.defaultPassScore,
  }));
  const merged = [...fromRule];
  if (!merged.some((o) => o.code === 'retake')) {
    merged.push({ code: 'retake', label: '补考', defaultPassScore: 60 });
  }
  return merged;
}

/**
 * 操作人归一：兼容「只传 userId」（历史调用/既有测试）与「传 req.user」两种形态。
 * 操作人一律由服务端从认证态取得，不接受请求体传入。
 */
function normalizeOperator(operator) {
  if (operator == null) return { id: null, username: null };
  if (typeof operator === 'object') {
    const id = operator.id ?? null;
    return { id, username: operator.username || operator.realName || null };
  }
  return { id: operator, username: null };
}

function toNum(v) {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
}

function toBool(v) {
  if (typeof v === 'boolean') return v;
  if (v === 1 || v === '1' || v === 'true') return true;
  if (v === 0 || v === '0' || v === 'false') return false;
  return null;
}

function requireDb() {
  if (!isConnected()) throw new Error('数据库未连接，考试结果服务拒绝降级写入');
}

function normalizeRow(row) {
  if (!row) return null;
  return {
    ...row,
    id: toNum(row.id),
    training_record_id: row.training_record_id == null ? null : toNum(row.training_record_id),
    training_plan_id: row.training_plan_id == null ? null : toNum(row.training_plan_id),
    employee_id: row.employee_id == null ? null : toNum(row.employee_id),
    dept_id: row.dept_id == null ? null : toNum(row.dept_id),
    assessor_id: row.assessor_id == null ? null : toNum(row.assessor_id),
    // A1：创建人纳入 BIGINT 统一归一，前端展示与审计比对不再出现 '41' vs 41 的口径漂移。
    created_by_id: row.created_by_id == null ? null : toNum(row.created_by_id),
    score: row.score == null ? null : toNum(row.score),
    pass_score: row.pass_score == null ? null : toNum(row.pass_score),
    retake_count: toNum(row.retake_count),
    is_pass: toBool(row.is_pass),
  };
}

function makeAssessmentNo() {
  return `EXAM-${Date.now()}-${Math.random().toString(36).slice(2, 7).toUpperCase()}`;
}

/**
 * 组织下拉选项（hse_org_unit 真表）。
 * ⭐A2：assessment_records.dept_id 实测取值落在 hse_org_unit.id 区间（dev 库 dept_id=9），
 *   不是 department.id（4056+），因此筛选/新增下拉必须用 hse_org_unit 而不是部门树叶子节点。
 * 组织名称属组织元数据（与 /departments/tree 同级可见性），不含人员 PII。
 */
async function listOrgUnitOptions() {
  requireDb();
  const res = await pool.query(
    `SELECT id, parent_id, org_name, level, sort_order
       FROM hse_org_unit
      WHERE is_deleted = false AND status = 'active'
      ORDER BY sort_order NULLS LAST, id`);
  return res.rows.map((r) => ({
    id: toNum(r.id),
    parentId: r.parent_id == null ? null : toNum(r.parent_id),
    name: r.org_name,
    level: r.level == null ? null : toNum(r.level),
  }));
}

/** 合法日期（YYYY-MM-DD）；其余一律视为未提供，避免把非法值拼进 SQL */
function normDate(value) {
  if (value == null || value === '') return null;
  const s = String(value).trim().slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return null;
  const d = new Date(`${s}T00:00:00Z`);
  if (Number.isNaN(d.getTime())) return null;
  return s;
}

/** 正整数 ID 筛选值归一；非法/空返回 null */
function normId(value) {
  if (value == null || value === '') return null;
  const n = Number(value);
  return Number.isInteger(n) && n > 0 ? n : null;
}

/**
 * 考试结果统一筛选条件构造（列表 / 统计共用）。
 *
 * ⭐A2：把筛选下沉为单一函数，保证「统计口径 = 下钻列表口径」（项目红线：统计与下钻同源）。
 * ⭐A3：dept_id 只作为筛选值透传，是否在授权组织范围内由组织范围层判定，
 *      不接受客户端用 dept_id 绕过范围（范围条件由范围层在返回的 nextIdx 上追加）。
 */
function buildExamWhere(query = {}, startIdx = 1) {
  const where = ['ar.is_deleted = false'];
  const params = [];
  let idx = startIdx;
  const eq = (col, value) => {
    if (value == null) return;
    where.push(`ar.${col} = $${idx}`);
    params.push(value);
    idx += 1;
  };
  eq('employee_id', normId(query.employee_id));
  eq('dept_id', normId(query.dept_id));
  eq('training_record_id', normId(query.training_record_id));
  eq('training_plan_id', normId(query.training_plan_id));
  const type = normalizeExamType(query.assessment_type);
  if (type) {
    eq('assessment_type', type);
  }
  const pass = toBool(query.is_pass);
  if (pass != null) {
    where.push(`ar.is_pass = $${idx}`);
    params.push(pass);
    idx += 1;
  }
  const from = normDate(query.date_from != null ? query.date_from : query.start_date);
  if (from) {
    where.push(`ar.assessment_date >= $${idx}`);
    params.push(from);
    idx += 1;
  }
  const to = normDate(query.date_to != null ? query.date_to : query.end_date);
  if (to) {
    where.push(`ar.assessment_date <= $${idx}`);
    params.push(to);
    idx += 1;
  }
  const keyword = query.keyword == null ? '' : String(query.keyword).trim();
  if (keyword) {
    where.push(
      `(ar.assessment_title ILIKE $${idx} OR ar.assessment_no ILIKE $${idx}` +
      ` OR ar.employee_name ILIKE $${idx} OR ar.employee_no ILIKE $${idx})`,
    );
    params.push(`%${keyword}%`);
    idx += 1;
  }
  if (query.status != null && query.status !== '') {
    where.push(`ar.status = $${idx}`);
    params.push(String(query.status));
    idx += 1;
  }
  return { sql: where.join(' AND '), params, nextIdx: idx };
}

/**
 * ACCEPTANCE-02 / B 线：考试结果此前没有任何行级范围，任何有读权限的角色
 * 都能读到本单位以外人员的成绩。这里复用隐患域同一条身份链（hazardScope），
 * 归属列取 assessment_records.dept_id。
 *
 * - 非受限角色（如 admin / hse_manager）：不追加条件，行为不变；
 * - 受限角色未绑定员工/无在职组织：403 fail-closed；
 * - dept_id 为空的记录对受限角色一律不可见（不允许「无归属=对所有人开放」）。
 */
function scopeError(scope) {
  return { error: 403, message: scope.reason || SCOPE_MESSAGES.RESOLVE_FAILED };
}

function scopeDenied(scope) {
  return Boolean(scope && scope.restricted && !scope.allowed);
}

/**
 * 把范围条件并入 where/params，返回下一个可用占位符序号。
 * @param {string} columnExpr 归属列（可带表别名，如 'ar.dept_id'）
 */
function applyExamScope(scope, where, params, idx, columnExpr) {
  if (!scope || scope.restricted !== true) return idx;
  if (!scope.allowed) {
    where.push('1 = 0');
    return idx;
  }
  where.push(`${columnExpr} = ANY($${idx}::bigint[])`);
  params.push(scope.orgUnitIds);
  return idx + 1;
}

/**
 * 单条记录归属判定（详情/更新/删除共用）。
 * 归属为空或不在范围内 → 视为不可见。
 */
function rowInScope(scope, row) {
  if (!scope || scope.restricted !== true) return true;
  if (!scope.allowed) return false;
  const raw = row ? row.dept_id : null;
  if (raw === null || raw === undefined || raw === '') return false;
  const deptId = Number(raw);
  return Number.isFinite(deptId) && Array.isArray(scope.orgUnitIds) && scope.orgUnitIds.includes(deptId);
}

/**
 * GET /exam-results — 考试结果分页查询（只读；与培训记录左连接仅用于展示，不混存）
 * 范围条件在拼 whereSql 之前并入：count 与 list 同源同口径。
 */
async function listExamResults(query = {}, user = null) {
  requireDb();
  const scope = await resolveDataScope(user);
  if (scopeDenied(scope)) return scopeError(scope);
  const { page = 1, pageSize = 20 } = query;
  const built = buildExamWhere(query, 1);
  const where = [built.sql];
  const params = [...built.params];
  const nextIdx = applyExamScope(scope, where, params, built.nextIdx, 'ar.dept_id');
  const whereSql = where.join(' AND ');
  const countRes = await pool.query(`SELECT COUNT(*) AS total FROM assessment_records ar WHERE ${whereSql}`, params);
  const total = toNum(countRes.rows[0] && countRes.rows[0].total);
  const limit = Math.max(1, parseInt(pageSize, 10) || 20);
  const offset = (Math.max(1, parseInt(page, 10) || 1) - 1) * limit;
  const listRes = await pool.query(
    `SELECT ar.*, tr.name AS training_record_name, tr.training_date AS training_record_date
       FROM assessment_records ar
       LEFT JOIN training_records tr ON tr.id = ar.training_record_id AND tr.is_deleted = false
      WHERE ${whereSql}
      ORDER BY ar.assessment_date DESC NULLS LAST, ar.id DESC
      LIMIT $${nextIdx} OFFSET $${nextIdx + 1}`,
    [...params, limit, offset]);
  return {
    rows: listRes.rows.map(normalizeRow),
    total,
    pageNum: Math.max(1, parseInt(page, 10) || 1),
    limitNum: limit,
  };
}

/**
 * GET /exam-results/stats — 考试结果统计（与列表同一张表、同一软删口径、同一筛选函数）
 * 统计与列表同一范围条件，避免用合格率反推其他单位数据。
 */
async function getExamStats(query = {}, user = null) {
  requireDb();
  const scope = await resolveDataScope(user);
  if (scopeDenied(scope)) return scopeError(scope);
  const built = buildExamWhere(query, 1);
  const where = [built.sql];
  const params = [...built.params];
  applyExamScope(scope, where, params, built.nextIdx, 'ar.dept_id');
  const whereSql = where.join(' AND ');
  const res = await pool.query(
    `SELECT COUNT(*) AS total,
            COUNT(*) FILTER (WHERE ar.is_pass = true) AS passed,
            COUNT(*) FILTER (WHERE ar.is_pass = false) AS failed,
            AVG(ar.score) FILTER (WHERE ar.score IS NOT NULL) AS avg_score
       FROM assessment_records ar WHERE ${whereSql}`, params);
  const r = res.rows[0] || {};
  const total = toNum(r.total);
  const passed = toNum(r.passed);
  const failed = toNum(r.failed);
  return {
    total,
    passed,
    failed,
    passRate: total ? Math.round((passed / total) * 10000) / 100 : 0,
    avgScore: r.avg_score == null ? null : Math.round(toNum(r.avg_score) * 100) / 100,
  };
}

/**
 * GET /exam-results/training-record/:id — 按培训记录读取独立考试结果
 * 仅通过 training_record_id 关联，不把考试字段写回 training_records。
 */
async function listExamResultsByTrainingRecord(trainingRecordId, user = null) {
  requireDb();
  const scope = await resolveDataScope(user);
  if (scopeDenied(scope)) return scopeError(scope);
  const id = Number(trainingRecordId);
  if (!Number.isInteger(id) || id <= 0) return { error: -3, message: '无效的培训记录 ID' };
  const where = ['is_deleted = false', 'training_record_id = $1'];
  const params = [id];
  applyExamScope(scope, where, params, 2, 'dept_id');
  const res = await pool.query(
    `SELECT * FROM assessment_records
      WHERE ${where.join(' AND ')}
      ORDER BY assessment_date DESC NULLS LAST, id DESC`, params);
  return { rows: res.rows.map(normalizeRow) };
}

/**
 * GET /exam-results/:id — 考试结果详情
 */
async function getExamResult(id, user = null) {
  requireDb();
  const scope = await resolveDataScope(user);
  if (scopeDenied(scope)) return scopeError(scope);
  const res = await pool.query(
    `SELECT ar.*, tr.name AS training_record_name, tr.training_date AS training_record_date
       FROM assessment_records ar
       LEFT JOIN training_records tr ON tr.id = ar.training_record_id AND tr.is_deleted = false
      WHERE ar.id = $1 AND ar.is_deleted = false`, [id]);
  if (res.rows.length === 0) return { error: -2, message: '考试结果不存在' };
  // 范围外记录返回「不存在」，不泄露「存在但无权」。
  if (!rowInScope(scope, res.rows[0])) return { error: -2, message: '考试结果不存在' };
  return { row: normalizeRow(res.rows[0]) };
}

/**
 * POST /exam-results — 新增考试结果（独立存储）
 * @param operator 操作人（req.user 或历史 userId），created_by_id 取自此，请求体伪造无效
 * @param user 范围身份（req.user）
 */
async function createExamResult(body = {}, operator = null, user = null) {
  requireDb();
  const op = normalizeOperator(operator);
  const scope = await resolveDataScope(user);
  if (scopeDenied(scope)) return scopeError(scope);
  const {
    assessment_no, assessment_title, assessment_type = 'theory', training_plan_id,
    training_record_id, assessment_date, employee_id, employee_name, employee_no,
    dept_id, dept_name, position, score, pass_score, grade,
    assessor_id, assessor_name, retake_count = 0, is_retake = false,
    status = 'completed', remark,
  } = body;
  if (!assessment_title || !String(assessment_title).trim()) {
    return { error: -3, message: '缺少必填字段 assessment_title' };
  }
  const examType = normalizeExamType(assessment_type) || 'theory';
  if (!EXAM_TYPES.includes(examType)) {
    return { error: -3, message: `assessment_type 必须为: ${EXAM_TYPES.join(', ')}` };
  }
  if (status && !EXAM_STATUSES.includes(status)) {
    return { error: -3, message: `status 必须为: ${EXAM_STATUSES.join(', ')}` };
  }
  const scoreNum = score == null || score === '' ? null : Number(score);
  if (scoreNum != null && (!Number.isFinite(scoreNum) || scoreNum < 0)) {
    return { error: -3, message: 'score 必须为非负数字' };
  }
  // 及格线缺省取规则文件里该考试类型的 defaultPassScore（theory/comprehensive=60，practical=70），
  // 未登记类型回落 60；不在前端硬编码，避免与规则真源分叉。
  const ruleDefault = examTypeOptions().find((o) => o.code === examType);
  const fallbackPass = ruleDefault && Number.isFinite(Number(ruleDefault.defaultPassScore))
    ? Number(ruleDefault.defaultPassScore)
    : 60;
  const passNum = pass_score == null || pass_score === '' ? fallbackPass : Number(pass_score);
  if (!Number.isFinite(passNum) || passNum < 0) {
    return { error: -3, message: 'pass_score 必须为非负数字' };
  }

  // B 线：受限角色不能把成绩写到范围外组织。
  // 未显式给 dept_id 时落到本人所在组织（服务端派生），不信任客户端任意值。
  let finalDeptId = dept_id == null || dept_id === '' ? null : Number(dept_id);
  if (scope.restricted === true) {
    if (finalDeptId == null) {
      finalDeptId = scope.baseOrgUnitIds.length === 1 ? scope.baseOrgUnitIds[0] : null;
      if (finalDeptId == null) {
        return { error: 403, message: '无法确定成绩归属组织，已拒绝创建（fail-closed）' };
      }
    }
    if (!scope.orgUnitIds.includes(finalDeptId)) {
      return { error: 403, message: SCOPE_MESSAGES.FORBIDDEN };
    }
  }

  const passExplicit = toBool(body.is_pass);
  const isPass = passExplicit != null ? passExplicit : (scoreNum == null ? null : scoreNum >= passNum);

  const res = await pool.query(
    `INSERT INTO assessment_records
       (assessment_no, assessment_title, assessment_type, training_plan_id, training_record_id,
        assessment_date, employee_id, employee_name, employee_no, dept_id, dept_name, position,
        score, pass_score, is_pass, grade, assessor_id, assessor_name,
        retake_count, is_retake, status, remark, created_by_id)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23)
     RETURNING *`,
    [assessment_no || makeAssessmentNo(), assessment_title, examType,
     training_plan_id == null ? null : training_plan_id,
     training_record_id == null ? null : training_record_id,
     assessment_date || null, employee_id == null ? null : employee_id,
     employee_name || null, employee_no || null, finalDeptId,
     dept_name || null, position || null, scoreNum, passNum, isPass, grade || null,
     assessor_id == null ? null : assessor_id, assessor_name || null,
     Math.max(0, parseInt(retake_count, 10) || 0),
     is_retake === true || is_retake === 'true', status || 'completed', remark || null,
     op.id]);
  const row = normalizeRow(res.rows[0]);
  // A1：创建必须留痕，且创建人来自服务端认证态（不是请求体）。
  await auditLog({
    userId: op.id,
    username: op.username,
    action: 'create',
    module: AUDIT_MODULE,
    description: `新增考试结果 #${row.id}（${row.assessment_title || ''}）`,
    detail: {
      examResultId: row.id,
      assessmentNo: row.assessment_no,
      createdById: op.id,
      deptId: row.dept_id,
      employeeId: row.employee_id,
      score: row.score,
    },
  });
  return { row };
}

/**
 * PUT /exam-results/:id — 更新考试结果；分数/合格线变化时重算 is_pass
 * @param operator 操作人（req.user 或历史 userId）
 * @param user 范围身份（req.user）
 */
async function updateExamResult(id, body = {}, operator = null, user = null) {
  requireDb();
  const op = normalizeOperator(operator);
  const scope = await resolveDataScope(user);
  if (scopeDenied(scope)) return scopeError(scope);
  const current = await pool.query(
    'SELECT * FROM assessment_records WHERE id = $1 AND is_deleted = false', [id]);
  if (current.rows.length === 0) return { error: -2, message: '考试结果不存在' };
  const cur = current.rows[0];
  // B 线：范围外记录不可改（返回「不存在」，不泄露存在性）。
  if (!rowInScope(scope, cur)) return { error: -2, message: '考试结果不存在' };
  // B 线：受限角色不得把成绩改挂到范围外组织。
  if (scope.restricted === true && body.dept_id !== undefined && body.dept_id !== null && body.dept_id !== '') {
    const nextDept = Number(body.dept_id);
    if (!Number.isFinite(nextDept) || !scope.orgUnitIds.includes(nextDept)) {
      return { error: 403, message: SCOPE_MESSAGES.FORBIDDEN };
    }
  }
  // A2：类型词表按规则文件归一（practice → practical），否则库里 practical 的存量行无法编辑。
  let nextType = null;
  if (body.assessment_type !== undefined) {
    nextType = normalizeExamType(body.assessment_type);
    if (!nextType || !EXAM_TYPES.includes(nextType)) {
      return { error: -3, message: `assessment_type 必须为: ${EXAM_TYPES.join(', ')}` };
    }
  }
  if (body.status && !EXAM_STATUSES.includes(body.status)) {
    return { error: -3, message: `status 必须为: ${EXAM_STATUSES.join(', ')}` };
  }
  const fields = [];
  const params = [];
  let idx = 1;
  const set = (col, value) => { fields.push(`${col} = $${idx}`); params.push(value); idx += 1; };
  const mappings = {
    assessment_no: 'assessment_no', assessment_title: 'assessment_title',
    assessment_type: 'assessment_type', training_plan_id: 'training_plan_id',
    training_record_id: 'training_record_id', assessment_date: 'assessment_date',
    employee_id: 'employee_id', employee_name: 'employee_name', employee_no: 'employee_no',
    dept_id: 'dept_id', dept_name: 'dept_name', position: 'position',
    grade: 'grade', assessor_id: 'assessor_id', assessor_name: 'assessor_name',
    retake_count: 'retake_count', is_retake: 'is_retake', status: 'status',
    remark: 'remark',
  };
  for (const [key, col] of Object.entries(mappings)) {
    if (body[key] === undefined) continue;
    if (key === 'assessment_type') {
      set(col, nextType);
      continue;
    }
    set(col, body[key]);
  }
  let nextScore = cur.score == null ? null : Number(cur.score);
  let nextPass = cur.pass_score == null ? 60 : Number(cur.pass_score);
  if (body.score !== undefined) {
    nextScore = body.score === null || body.score === '' ? null : Number(body.score);
    if (nextScore != null && (!Number.isFinite(nextScore) || nextScore < 0)) {
      return { error: -3, message: 'score 必须为非负数字' };
    }
    set('score', nextScore);
  }
  if (body.pass_score !== undefined) {
    nextPass = Number(body.pass_score);
    if (!Number.isFinite(nextPass) || nextPass < 0) {
      return { error: -3, message: 'pass_score 必须为非负数字' };
    }
    set('pass_score', nextPass);
  }
  if (body.is_pass !== undefined) {
    const explicit = toBool(body.is_pass);
    if (explicit != null) set('is_pass', explicit);
  } else if (body.score !== undefined || body.pass_score !== undefined) {
    set('is_pass', nextScore == null ? null : nextScore >= nextPass);
  }
  if (fields.length === 0) return { error: -3, message: '请提供要更新的字段' };
  set('updated_at', new Date());
  // A1 核心修复：更新只推进 updated_at，绝不把 created_by_id 改成当前操作人。
  // （基线 `if (userId != null) set('created_by_id', userId)` 会把原始创建人覆盖掉）
  params.push(id);
  const res = await pool.query(
    `UPDATE assessment_records SET ${fields.join(', ')} WHERE id = $${idx} AND is_deleted = false RETURNING *`,
    params);
  if (res.rows.length === 0) return { error: -2, message: '考试结果不存在' };
  const row = normalizeRow(res.rows[0]);

  // 更新人留痕：assessment_records 现有结构没有 updated_by* 列（见交付报告 A-1 待授权 DDL 方案），
  // 在结构补齐前用既有权威审计表 sys_operation_log 记录操作人与变更前后值，不伪造字段。
  const SCORE_FIELDS = ['score', 'pass_score', 'is_pass'];
  const changed = Object.keys(body).filter((k) => mappings[k] !== undefined || SCORE_FIELDS.includes(k));
  await auditLog({
    userId: op.id,
    username: op.username,
    action: 'update',
    module: AUDIT_MODULE,
    description: `修改考试结果 #${id}（${row.assessment_title || ''}）`,
    detail: {
      examResultId: Number(id),
      changedFields: changed,
      createdById: row.created_by_id == null ? null : Number(row.created_by_id),
      creatorPreserved: Number(row.created_by_id) === Number(cur.created_by_id),
      before: { score: cur.score == null ? null : Number(cur.score), isPass: cur.is_pass, status: cur.status },
      after: { score: row.score, isPass: row.is_pass, status: row.status },
      updatedById: op.id,
    },
  });
  return { row };
}

/**
 * DELETE /exam-results/:id — 软删除（不物理删，保留审计痕迹）
 * @param user 兼任范围身份与操作人（服务端认证态派生）
 */
async function deleteExamResult(id, user = null) {
  requireDb();
  const scope = await resolveDataScope(user);
  if (scopeDenied(scope)) return scopeError(scope);
  const op = normalizeOperator(user);
  if (scope.restricted === true) {
    // B 线：受限角色删除前先确认归属；范围外一律按「不存在」处理，避免用删除接口探测数据。
    const own = await pool.query(
      'SELECT id, dept_id FROM assessment_records WHERE id = $1 AND is_deleted = false', [id]);
    if (own.rows.length === 0) return { error: -2, message: '考试结果不存在' };
    if (!rowInScope(scope, own.rows[0])) return { error: -2, message: '考试结果不存在' };
  }
  // A1：单条 UPDATE ... RETURNING 取回删除前字段（本次只改 is_deleted/updated_at，
  // 其余列返回值即删除前的值），既保持原有单次查询契约，又能留痕。
  const res = await pool.query(
    `UPDATE assessment_records SET is_deleted = true, updated_at = NOW()
      WHERE id = $1 AND is_deleted = false
      RETURNING id, assessment_no, assessment_title, created_by_id, dept_id`,
    [id]);
  if (res.rows.length === 0) return { error: -2, message: '考试结果不存在' };
  const row = res.rows[0];
  const deletedId = toNum(row.id);
  // A1：软删也必须留痕（谁删、删了哪条、原创建人是谁），否则「不可逆操作」无审计。
  await auditLog({
    userId: op.id,
    username: op.username,
    action: 'delete',
    module: AUDIT_MODULE,
    description: `删除考试结果 #${deletedId}（${row.assessment_title || ''}）软删除`,
    detail: {
      examResultId: deletedId,
      assessmentNo: row.assessment_no || null,
      createdById: row.created_by_id == null ? null : Number(row.created_by_id),
      deptId: row.dept_id == null ? null : Number(row.dept_id),
      softDelete: true,
      deletedById: op.id,
    },
  });
  return { id: deletedId };
}

module.exports = {
  listExamResults,
  getExamStats,
  listExamResultsByTrainingRecord,
  getExamResult,
  createExamResult,
  updateExamResult,
  deleteExamResult,
  normalizeRow,
  normalizeExamType,
  examTypeOptions,
  listOrgUnitOptions,
  buildExamWhere,
  scopeError,
  scopeDenied,
  applyExamScope,
  rowInScope,
  EXAM_TYPES,
  EXAM_TYPE_ALIASES,
  EXAM_STATUSES,
};
