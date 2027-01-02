/**
 * 培训模块（/api/training）· 培训记录 —— service
 * 对应端点：/records 全套（GET 列表 / GET export / GET :id / POST / PUT :id / DELETE :id）
 * 保留 PostgreSQL + 内存降级双模式；业务/SQL 在此，controller 仅解释描述符。
 *
 * FIX-ACCEPTANCE-03 / A 线（组织范围闭环）：
 *  - 六类接口全部使用 hazardScope.resolveDataScope 的唯一身份链（不新建第二套范围体系）；
 *  - exportRecords/getRecord/createRecord/updateRecord/deleteRecord 补齐此前缺失的范围校验；
 *  - dept_id（组织归属列）一律由「员工当前在职组织」服务端派生，不信任客户端提交；
 *  - 受限角色（production）对 dept_id 为空 / 范围外记录不可见不可操作（fail-closed）；
 *  - 详情/编辑/删除对范围外记录统一按「记录不存在」处理，不泄露其他组织数据存在性；
 *  - 内存降级模式下受限角色一律 403（身份链依赖 DB，降级时无法确认范围）。
 */
const shared = require('./trainingShared');
const {
  MESSAGES: SCOPE_MESSAGES,
  resolveDataScope,
  scopeClauseFor,
  resolveEmployeeOrgUnitIds,
  // FIX-ACCEPTANCE-04 / A 线：范围助手上移到统一身份范围模块，本文件只引用，
  // 使 trainingShared.createTrainingSubRoute 可复用同一份实现而不产生循环依赖。
  scopeDenied,
  scopeErrorObj,
  rowInScope,
  deriveRecordDeptId,
} = require('./hazardScope');
const {
  pool, isConnected, initMemoryData, memoryPlans, memoryRecords,
  formatRecordRow, calcExpiryStatus, buildTrainingCsvExport,
  paginateMemory, buildListResponse, sendNotFound,
  resolveTrainingPersonId, resolveTrainingPersonName, resolveTrainerEmployeeId,
} = shared;

// ============================================================
// 范围助手（归属列 = dept_id）
// FIX-ACCEPTANCE-04 / A 线：scopeDenied / scopeErrorObj / rowInScope /
// deriveRecordDeptId 已上移至 hazardScope.js 作为唯一实现，本文件顶部直接解构引用；
// 行为与 FIX-ACCEPTANCE-03 验收版逐字一致，六类 /records 接口不做重做。
// ============================================================
function deniedList(scope) {
  return { __t: 'list', error: scopeErrorObj(scope), data: null };
}

function deniedJson(scope) {
  return { __t: 'json', error: scopeErrorObj(scope), data: null };
}

function deniedCsv(scope) {
  return { __t: 'csv', error: scopeErrorObj(scope) };
}

// ========== GET /records — 培训计划列表 ==========
async function listRecords(query, user = null) {
  // ACCEPTANCE-02 / B 线：培训记录此前无行级范围。复用隐患域身份链，
  // 归属列取 training_records.dept_id；dept_id 为空的记录对受限角色不可见（fail-closed）。
  const scope = await resolveDataScope(user);
  if (scope && scope.restricted && !scope.allowed) {
    return {
      __t: 'list',
      error: { code: 403, message: scope.reason || SCOPE_MESSAGES.RESOLVE_FAILED, data: null },
    };
  }
  if (!isConnected()) {
    initMemoryData();
    let data = memoryPlans.filter(r => !r.is_deleted);
    // 受限角色不返回内存演示数据（否则等于用降级模式绕过组织范围）。
    if (scope && scope.restricted) data = [];
    const { page = 1, pageSize = 20, keyword, type, status, trainingPlanId, planId } = query;
    if (keyword) {
      const kw = keyword.toLowerCase();
      data = data.filter(r => (r.title && r.title.toLowerCase().includes(kw)) || (r.trainer && r.trainer.toLowerCase().includes(kw)));
    }
    if (type) data = data.filter(r => r.type === type);
    if (status) data = data.filter(r => r.status === status);
    const planFilter = trainingPlanId ?? planId;
    if (planFilter != null && planFilter !== '') {
      data = data.filter(r => String(r.training_plan_id) === String(planFilter));
    }
    const { list, total } = paginateMemory(data, page, pageSize);
    return { __t: 'list', list, total, page, pageSize, message: '查询成功(内存模式)' };
  }

  const { page = 1, pageSize = 20, keyword, type, status, trainingPlanId, planId } = query;
  let whereSql = ' WHERE tr.is_deleted = false';
  const params = [];
  let paramIdx = 0;

  // 计划详情按需服务端过滤关联参训记录（不接受前端整页过滤）
  const planFilter = trainingPlanId ?? planId;
  if (planFilter != null && planFilter !== '') {
    paramIdx++;
    whereSql += ` AND tr.training_plan_id = $${paramIdx}`;
    params.push(parseInt(planFilter));
  }
  if (keyword) {
    paramIdx++;
    whereSql += ` AND (tr.name ILIKE $${paramIdx} OR tr.content ILIKE $${paramIdx} OR tr.trainer ILIKE $${paramIdx})`;
    params.push(`%${keyword}%`);
  }
  if (type) {
    paramIdx++;
    whereSql += ` AND tr.training_type = $${paramIdx}`;
    params.push(type);
  }

  // 组织范围：count 与 list 共用同一 whereSql，避免统计口径与列表分叉。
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

  const result = await pool.query(`SELECT tr.*, sup.id AS supervisor_id, sup.name AS supervisor_name
     FROM training_records tr
     LEFT JOIN employee_assignment ea ON tr.employee_id = ea.employee_id AND ea.is_primary = true AND ea.is_current = true AND ea.is_deleted = false
     LEFT JOIN employee sup ON ea.supervisor_id = sup.id AND sup.is_deleted = false
     ${whereSql} ORDER BY tr.is_pinned DESC NULLS LAST, CASE tr.personnel_type WHEN '主要负责人' THEN 0 WHEN '安全管理人员' THEN 1 ELSE 2 END, tr.training_date ASC NULLS LAST, tr.id ASC LIMIT $${paramIdx - 1} OFFSET $${paramIdx}`, params);
  return { __t: 'list', list: result.rows.map(formatRecordRow), total, page: parseInt(page), pageSize: parseInt(pageSize), message: '查询成功' };
}

// ========== GET /records/export — 导出培训记录清单（CSV，口径与列表筛选一致） ==========
// FIX-ACCEPTANCE-03 / A 线：导出必须与列表同组织范围（身份链解析失败 → 403 fail-closed）。
async function exportRecords(query = {}, user = null) {
  const scope = await resolveDataScope(user);
  if (scopeDenied(scope)) return deniedCsv(scope);

  const { keyword, type } = query;
  if (!isConnected()) {
    initMemoryData();
    let data = memoryRecords.filter(r => !r.is_deleted);
    // 受限角色不导出内存演示数据（此分支仅非受限角色可达：受限角色在 DB 降级时身份链必失败 → 403）。
    if (scope && scope.restricted) data = [];
    if (keyword) {
      const kw = String(keyword).toLowerCase();
      data = data.filter(r =>
        (r.name && r.name.toLowerCase().includes(kw)) ||
        (r.content && r.content.toLowerCase().includes(kw)) ||
        (r.trainer && r.trainer.toLowerCase().includes(kw)));
    }
    if (type) data = data.filter(r => r.training_type === type || r.type === type);
    return {
      __t: 'csv',
      ...buildTrainingCsvExport(data.map(r => ({
        ...r,
        expiry_status: calcExpiryStatus(r.trainingDate || r.training_date),
      }))),
    };
  }

  let whereSql = ' WHERE is_deleted = FALSE';
  const params = [];
  let paramIdx = 0;
  if (keyword) {
    paramIdx++;
    whereSql += ` AND (name ILIKE $${paramIdx} OR content ILIKE $${paramIdx} OR trainer ILIKE $${paramIdx})`;
    params.push(`%${keyword}%`);
  }
  if (type) {
    paramIdx++;
    whereSql += ` AND training_type = $${paramIdx}`;
    params.push(type);
  }
  // 组织范围（与 listRecords 同一 scopeClauseFor 口径；本查询无表别名）
  const scoped = scopeClauseFor(scope, 'dept_id', paramIdx + 1);
  if (scoped.sql) {
    whereSql += ` AND ${scoped.sql}`;
    if (scoped.params.length > 0) {
      paramIdx++;
      params.push(...scoped.params);
    }
  }

  const result = await pool.query(`
    SELECT id, name, dept, position, training_type, training_date, duration_minutes,
           content, result, score, trainer, remark, personnel_type, validity, created_at
    FROM training_records${whereSql} ORDER BY is_pinned DESC NULLS LAST, training_date ASC NULLS LAST, id ASC
  `, params);
  const list = result.rows.map(r => ({
    ...r,
    expiry_status: calcExpiryStatus(r.training_date),
  }));
  return { __t: 'csv', ...buildTrainingCsvExport(list) };
}

// ========== GET /records/:id — 单条 ==========
// FIX-ACCEPTANCE-03 / A 线：范围外记录按「记录不存在」处理（-2），不泄露存在性。
async function getRecord(id, user = null) {
  const scope = await resolveDataScope(user);
  if (scopeDenied(scope)) return deniedJson(scope);

  if (!isConnected()) {
    // 此分支仅非受限角色可达（受限角色 DB 降级时身份链必失败 → 上面已 403）
    initMemoryData();
    const record = memoryRecords.find(r => r.id === parseInt(id) && !r.is_deleted);
    if (!record) return { __t: 'not-found' };
    return { __t: 'json', payload: record, message: '查询成功(内存模式)' };
  }
  const result = await pool.query('SELECT * FROM training_records WHERE id = $1 AND is_deleted = false', [id]);
  if (result.rows.length === 0) return { __t: 'error', code: -2, message: '记录不存在' };
  if (!rowInScope(scope, result.rows[0])) return { __t: 'error', code: -2, message: '记录不存在' };
  return { __t: 'json', payload: formatRecordRow(result.rows[0]), message: '查询成功' };
}

// ========== POST /records — 创建 ==========
// FIX-ACCEPTANCE-03 / A 线：dept_id 由「员工当前在职组织」服务端派生；
// 受限角色为范围外员工创建 / 归属无法确认 → 403 fail-closed。
async function createRecord(body, user = null) {
  const b = body;
  const scope = await resolveDataScope(user);
  if (scopeDenied(scope)) return deniedJson(scope);

  if (!isConnected()) {
    // 此分支仅非受限角色可达
    initMemoryData();
    const record = {
      id: shared.planIdCounter++,
      title: b.title || '',
      type: b.type || 'safety',
      status: b.status || 'draft',
      targetAudience: b.targetAudience || '',
      trainer: b.trainer || '',
      plannedAttendees: b.plannedAttendees || 0,
      actualAttendees: b.actualAttendees,
      startDate: b.startDate || new Date().toISOString(),
      endDate: b.endDate || new Date().toISOString(),
      location: b.location || '',
      duration: b.duration || 0,
      content: b.content || '',
      examRequired: b.examRequired || false,
      passScore: b.passScore,
      remark: b.remark || '',
      is_deleted: false,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
    memoryPlans.push(record);
    return { __t: 'json', payload: record, message: '创建成功(内存模式)' };
  }

  await shared.ensureTables();

  const { name, personnel_id, id_card, dept, position, grid_level, frequency, training_type, training_date, duration_minutes, content, result, score, trainer, remark, employee_id, trainer_id, personnel_type, validity, is_pinned, training_plan_id } = b;
  // 兼容前端 camelCase 入参（personnelType / validity / isPinned），与 snake_case 等价
  const personnelTypeIn = personnel_type != null ? personnel_type : (b.personnelType ?? '');
  const validityIn = validity != null ? validity : (b.validity ?? '');
  const isPinnedIn = is_pinned != null ? is_pinned : (b.isPinned ?? false);
  // 兼容前端 camelCase 入参（employeeId / personnelId / idCard / trainingPlanId），与 snake_case 等价
  const employeeIdIn = employee_id != null ? employee_id : b.employeeId;
  const personnelIdIn = personnel_id != null ? personnel_id : b.personnelId;
  const idCardIn = id_card != null ? id_card : b.idCard;
  const trainingPlanIdIn = training_plan_id != null ? training_plan_id : (b.trainingPlanId ?? null);
  // 结果/学时缺失时保持 NULL，禁止用「合格」「0 分钟」默认值伪装已完成
  const resultIn = result != null && String(result).trim() !== '' ? result : null;
  const durationIn = duration_minutes != null && duration_minutes !== '' ? duration_minutes : null;
  // 人员落键（显式 employee_id > 唯一身份证 hash；personnel_id 不冒充 employee_id，禁用姓名匹配）
  const resolvedEmployeeId = await resolveTrainingPersonId(name, idCardIn, employeeIdIn || null);
  // FIX-ACCEPTANCE-03：组织归属服务端派生（不信任客户端 dept_id / 部门文本）
  const attribution = await deriveRecordDeptId(resolvedEmployeeId, scope);
  if (attribution.error) return deniedJson2(attribution.error);
  // 落键成功则以员工主数据为准同步标准姓名，避免自由文本错名
  const standardName = resolvedEmployeeId ? await resolveTrainingPersonName(resolvedEmployeeId) : null;
  const finalName = standardName || name || '';
  const finalPersonnelId = resolvedEmployeeId != null ? resolvedEmployeeId : (personnelIdIn || null);
  // 仅在已确认 employee_id 时从 v_employee_org_full 补齐部门/职位，避免 employee_id=NULL 空查
  let finalDept = dept || '';
  let finalPosition = position || '';
  if (resolvedEmployeeId != null && (!finalDept || !finalPosition)) {
    const orgRes = await pool.query(
      'SELECT org_name, position_name FROM v_employee_org_full WHERE employee_id = $1 AND is_current = true AND is_deleted = false LIMIT 1',
      [resolvedEmployeeId]
    );
    const org = orgRes.rows[0];
    if (org) {
      finalDept = finalDept || org.org_name || '';
      finalPosition = finalPosition || org.position_name || '';
    }
  }
  // 培训人员(讲师)落键：仅接受显式 trainer_id（resolveTrainerEmployeeId 内部拒绝姓名文本）
  let finalTrainerId = trainer_id != null ? trainer_id : (b.trainerId ?? null);
  if (finalTrainerId == null && trainer) finalTrainerId = await resolveTrainerEmployeeId(trainer);
  const insertResult = await pool.query(`
    INSERT INTO training_records (personnel_id, name, id_card, dept, position, grid_level, frequency, training_type, training_date, duration_minutes, content, result, score, trainer, remark, employee_id, trainer_id, personnel_type, validity, is_pinned, training_plan_id, dept_id)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22) RETURNING *`,
    [finalPersonnelId, finalName, idCardIn || '', finalDept, finalPosition, grid_level || '', frequency || '', training_type || 'HSE', training_date || null, durationIn, content || '', resultIn, score != null ? score : null, trainer || '', remark || '', resolvedEmployeeId, finalTrainerId, personnelTypeIn || '', validityIn || '', isPinnedIn, trainingPlanIdIn || null, attribution.deptId]);
  return { __t: 'json', payload: formatRecordRow(insertResult.rows[0]), message: '创建成功' };
}

/** json 403 描述符（非 scope 来源，如创建归属校验失败） */
function deniedJson2(errObj) {
  return { __t: 'json', error: errObj, data: null };
}

// ========== PUT /records/:id — 更新 ==========
// FIX-ACCEPTANCE-03 / A 线：更新前校验记录归属（范围外 → -2 不泄露存在性）；
// 改绑员工时服务端验证新员工组织归属，禁止把记录改挂到范围外组织。
async function updateRecord(id, body, user = null) {
  const b = body;
  const scope = await resolveDataScope(user);
  if (scopeDenied(scope)) return deniedJson(scope);

  if (!isConnected()) {
    // 此分支仅非受限角色可达
    initMemoryData();
    const idx = memoryPlans.findIndex(r => r.id === parseInt(id) && !r.is_deleted);
    if (idx === -1) return { __t: 'error', code: -2, message: '记录不存在' };
    Object.assign(memoryPlans[idx], b, { updatedAt: new Date().toISOString() });
    return { __t: 'json', payload: memoryPlans[idx], message: '更新成功(内存模式)' };
  }

  const { name, personnel_id, id_card, dept, position, grid_level, frequency, training_type, training_date, duration_minutes, content, result, score, trainer, remark, employee_id, trainer_id, personnel_type, validity, is_pinned, training_plan_id } = b;
  // 兼容前端 camelCase 入参（employeeId / personnelId / idCard / personnelType / validity / isPinned / trainingPlanId），与 snake_case 等价
  const employeeIdIn = employee_id != null ? employee_id : b.employeeId;
  const personnelTypeIn = personnel_type != null ? personnel_type : (b.personnelType ?? null);
  const validityIn = validity != null ? validity : (b.validity ?? null);
  const isPinnedIn = is_pinned != null ? is_pinned : (b.isPinned ?? null);
  const personnelIdIn = personnel_id != null ? personnel_id : b.personnelId;
  const idCardIn = id_card != null ? id_card : b.idCard;
  const trainingPlanIdIn = training_plan_id != null ? training_plan_id : (b.trainingPlanId ?? null);

  // 归属前置校验：先取当前行（-2 语义与原实现一致，且对范围外记录不泄露存在性）
  const cur = await pool.query('SELECT * FROM training_records WHERE id = $1 AND is_deleted = false', [id]);
  if (cur.rows.length === 0) return { __t: 'error', code: -2, message: '记录不存在' };
  if (!rowInScope(scope, cur.rows[0])) return { __t: 'error', code: -2, message: '记录不存在' };

  // 人员落键（同 POST 口径，仅认显式 employee_id / 唯一身份证 hash）；未落键时 COALESCE 保留原值
  const resolvedEmployeeId = await resolveTrainingPersonId(name, idCardIn, employeeIdIn || null);
  // FIX-ACCEPTANCE-03：改绑员工时服务端验证新员工组织归属（禁止跨组织转移）
  let finalDeptId = null;
  if (resolvedEmployeeId != null) {
    const empOrg = await resolveEmployeeOrgUnitIds(resolvedEmployeeId);
    if (scope.restricted) {
      if (!empOrg.ok) {
        return deniedJson2({ code: 403, message: '员工组织归属无法确认，已拒绝更新培训记录（fail-closed）' });
      }
      if (!empOrg.orgUnitIds.every((orgId) => scope.orgUnitIds.includes(orgId))) {
        return deniedJson2({ code: 403, message: '无权将培训记录改挂到其他单位员工（fail-closed）' });
      }
    }
    if (empOrg.ok && empOrg.orgUnitIds.length === 1) finalDeptId = empOrg.orgUnitIds[0];
  }
  const standardName = resolvedEmployeeId ? await resolveTrainingPersonName(resolvedEmployeeId) : null;
  const finalName = standardName || name;
  const finalPersonnelId = resolvedEmployeeId != null ? resolvedEmployeeId : personnelIdIn;
  const finalEmployeeId = resolvedEmployeeId != null ? resolvedEmployeeId : null;
  // 编辑场景：仅在已解析有效 employee_id 且未显式提供部门/职位时从 v_employee_org_full 补齐
  const nameTouched = !!(b && typeof b === 'object' && 'name' in b);
  let finalDept = dept;
  let finalPosition = position;
  if (nameTouched && finalEmployeeId && (finalDept === undefined || finalPosition === undefined)) {
    const orgResU = await pool.query(
      'SELECT org_name, position_name FROM v_employee_org_full WHERE employee_id = $1 AND is_current = true AND is_deleted = false LIMIT 1',
      [finalEmployeeId]
    );
    const orgU = orgResU.rows[0];
    if (orgU) {
      if (finalDept === undefined) finalDept = orgU.org_name;
      if (finalPosition === undefined) finalPosition = orgU.position_name;
    }
  }
  // 培训人员(讲师)落键（同 POST 口径，仅显式 trainer_id）
  let finalTrainerId = trainer_id != null ? trainer_id : (b.trainerId ?? null);
  if (finalTrainerId == null && trainer) finalTrainerId = await resolveTrainerEmployeeId(trainer);
  const updateResult = await pool.query(`
    UPDATE training_records SET
      name = COALESCE($1, name), personnel_id = COALESCE($2, personnel_id),
      id_card = COALESCE($3, id_card), dept = COALESCE($4, dept),
      position = COALESCE($5, position), grid_level = COALESCE($6, grid_level),
      frequency = COALESCE($7, frequency), training_type = COALESCE($8, training_type),
      training_date = COALESCE($9, training_date), duration_minutes = COALESCE($10, duration_minutes),
      content = COALESCE($11, content), result = COALESCE($12, result),
      score = COALESCE($13, score), trainer = COALESCE($14, trainer),
      remark = COALESCE($15, remark), employee_id = COALESCE($16, employee_id),
      trainer_id = COALESCE($17, trainer_id),
      personnel_type = COALESCE($18, personnel_type), validity = COALESCE($19, validity),
      is_pinned = COALESCE($20, is_pinned), training_plan_id = COALESCE($21, training_plan_id),
      dept_id = COALESCE($22, dept_id),
      updated_at = CURRENT_TIMESTAMP
    WHERE id = $23 AND is_deleted = false RETURNING *`,
    [finalName, finalPersonnelId, idCardIn, finalDept, finalPosition, grid_level, frequency, training_type, training_date, duration_minutes, content, result, score, trainer, remark, finalEmployeeId, finalTrainerId, personnelTypeIn != null ? personnelTypeIn : null, validityIn != null ? validityIn : null, isPinnedIn, trainingPlanIdIn, finalDeptId, id]);
  if (updateResult.rows.length === 0) return { __t: 'error', code: -2, message: '记录不存在' };
  return { __t: 'json', payload: formatRecordRow(updateResult.rows[0]), message: '更新成功' };
}

// ========== DELETE /records/:id — 删除 ==========
// FIX-ACCEPTANCE-03 / A 线：删除前校验记录归属（范围外 → -2 不泄露存在性）。
async function deleteRecord(id, user = null) {
  const scope = await resolveDataScope(user);
  if (scopeDenied(scope)) return deniedJson(scope);

  if (!isConnected()) {
    // 此分支仅非受限角色可达
    initMemoryData();
    const record = memoryRecords.find(r => r.id === parseInt(id) && !r.is_deleted);
    if (!record) return { __t: 'error', code: -2, message: '记录不存在' };
    record.is_deleted = true;
    return { __t: 'json', payload: null, message: '删除成功(内存模式)' };
  }
  const cur = await pool.query('SELECT id, dept_id FROM training_records WHERE id = $1 AND is_deleted = false', [id]);
  if (cur.rows.length === 0) return { __t: 'error', code: -2, message: '记录不存在' };
  if (!rowInScope(scope, cur.rows[0])) return { __t: 'error', code: -2, message: '记录不存在' };
  const result = await pool.query('UPDATE training_records SET is_deleted = true, updated_at = CURRENT_TIMESTAMP WHERE id = $1 AND is_deleted = false RETURNING id', [id]);
  if (result.rows.length === 0) return { __t: 'error', code: -2, message: '记录不存在' };
  return { __t: 'json', payload: null, message: '删除成功' };
}

module.exports = {
  listRecords,
  exportRecords,
  getRecord,
  createRecord,
  updateRecord,
  deleteRecord,
  // FIX-ACCEPTANCE-03：供附件/版本等服务复用同一范围口径（不新建第二套体系）
  scopeDenied,
  scopeErrorObj,
  rowInScope,
};
