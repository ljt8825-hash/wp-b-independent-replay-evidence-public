'use strict';

/**
 * 三级教育完成台账（public.employee_induction_records）唯一写服务（事务内接口）。
 *
 * 表结构核实（本包专属隔离库 test_hse_t0b_pkg1_01 information_schema 实测）：
 *   - 主表为 public.employee_induction_records（PK = employee_id，FK employee.id）；
 *     'induction_ledger' 仅是 pg_sync_outbox.aggregate_type / Outbox 聚合枚举名（AGGREGATE_TYPES.INDUCTION_LEDGER），
 *     数据库中不存在名为 induction_ledger 的表。代码与契约唯一引用均为 employee_induction_records
 *     （r03Contracts.TABLES.INDUCTION / AGGREGATE_TABLE_MAP.induction_ledger / 001_r03_core_tables.sql）。
 *
 * 铁律：
 *   1. 只使用传入的 client 执行 SQL，绝不自行 BEGIN / COMMIT / ROLLBACK / release；
 *   2. 业务裁决口径（GBD-24 / GBD-06：completedDate 取值口径、已有 active 记录与 manual 优先级规则）
 *      必须经 policy 显式传入；缺失时 fail-closed 抛 code='BUSINESS_DECISION_REQUIRED'，不猜默认值；
 *   3. SQL 全部参数化；不读取 employee.department / hire_date 等 GBD-18 未证实存在的列；
 *      工号快照永远按字符串处理（normalizeEmployeeCode），保留前导零；
 *   4. 同步写 Outbox（aggregateType 默认取 r03Contracts.AGGREGATE_TYPES.INDUCTION_LEDGER 既有契约枚举，
 *      aggregateId = employee_id，与 feishuOutboxWorker.loadAggregateRow 按 employee_id 查表一致）；
 *      支持注入 enqueueFn（同一 client 透传），可通过 syncOutbox=false 显式关闭（默认开启）。
 */

const {
  AGGREGATE_TYPES,
  OUTBOX_EVENT_TYPE,
  ContractError,
  normalizeEmployeeCode,
} = require('../constants/r03Contracts');
const syncOutboxService = require('./syncOutboxService');

const COMPLETION_METHODS = new Set(['review_approved', 'manual', 'migrated']);
const EXISTING_ACTIVE_POLICIES = new Set(['skipIfActive', 'protectManual', 'overwrite']);
const VALID_AGGREGATE_TYPES = new Set(Object.values(AGGREGATE_TYPES));

function makeError(httpStatus, code, message, extra) {
  const err = new ContractError(httpStatus, code, message, extra || null);
  err.code = code;
  return err;
}

function businessDecisionError(missing, gbd, message) {
  const err = makeError(
    400,
    'BUSINESS_DECISION_REQUIRED',
    message || `缺少显式业务裁决参数：${missing.join(', ')}`,
    { code: 'BUSINESS_DECISION_REQUIRED', missing, gbd }
  );
  err.missing = missing;
  err.gbd = gbd;
  return err;
}

function isPositiveInt(value) {
  const n = typeof value === 'number' ? value : Number(value);
  return Number.isSafeInteger(n) && n > 0;
}

function toDateOnlyOrNull(value) {
  if (value instanceof Date) {
    if (!Number.isFinite(value.getTime())) return null;
    const y = String(value.getFullYear()).padStart(4, '0');
    const m = String(value.getMonth() + 1).padStart(2, '0');
    const d = String(value.getDate()).padStart(2, '0');
    return `${y}-${m}-${d}`;
  }
  return String(value == null ? '' : value);
}

function isValidDateOnly(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const ms = Date.parse(`${value}T00:00:00Z`);
  if (!Number.isFinite(ms)) return false;
  return new Date(ms).toISOString().slice(0, 10) === value;
}

function isProvided(value) {
  return value !== undefined && value !== null && value !== '';
}

function firstDefined(...values) {
  for (const v of values) {
    if (v !== undefined) return v;
  }
  return undefined;
}

function resolveTextOrFn(spec, row) {
  if (typeof spec === 'function') return spec(row);
  return spec;
}

/**
 * 校验并抽取 upsert 所需业务口径 policy（在任何 SQL 写入之前 fail-fast）。
 */
function assertUpsertPolicyResolved({ completedDateSpec, existingActivePolicy, completionMethod, aggregateType }) {
  const missing = [];
  if (completedDateSpec === undefined || completedDateSpec === null || completedDateSpec === '') {
    missing.push('policy.completedDate');
  }
  if (existingActivePolicy === undefined || existingActivePolicy === null || existingActivePolicy === '') {
    missing.push('policy.existingActivePolicy');
  }
  if (completionMethod === undefined || completionMethod === null || completionMethod === '') {
    missing.push('completionMethod');
  }
  if (missing.length) {
    throw businessDecisionError(
      missing,
      ['GBD-24', 'GBD-06'],
      `三级教育台账缺少未裁决口径参数：${missing.join(', ')}（GBD-24 completed_date 取值与 GBD-06/GBD-24 manual/active 优先级未裁决，拒绝猜测默认值）`
    );
  }
  if (typeof completedDateSpec !== 'function' && !isValidDateOnly(toDateOnlyOrNull(completedDateSpec))) {
    throw makeError(400, 'INVALID_COMPLETED_DATE', 'policy.completedDate 必须为 YYYY-MM-DD 日期字符串或返回该格式的函数');
  }
  if (!EXISTING_ACTIVE_POLICIES.has(existingActivePolicy)) {
    throw makeError(
      400,
      'INVALID_INDUCTION_POLICY',
      `policy.existingActivePolicy 必须为 ${[...EXISTING_ACTIVE_POLICIES].join(' / ')} 之一`
    );
  }
  if (!COMPLETION_METHODS.has(completionMethod)) {
    throw makeError(
      400,
      'INVALID_COMPLETION_METHOD',
      'completionMethod 必须为 review_approved / manual / migrated 之一'
    );
  }
  if (!VALID_AGGREGATE_TYPES.has(aggregateType)) {
    throw makeError(400, 'INVALID_OUTBOX_AGGREGATE_TYPE', `非法 Outbox aggregateType: ${aggregateType}`);
  }
}

function getDefaultEnqueue() {
  return (client, event) => syncOutboxService.enqueueOutbox(client, event);
}

/**
 * 事务内写入/更新单员工三级教育完成台账（绝不自开事务）。
 *
 * params:
 *   - employeeId: 正整数（必填）
 *   - completedDate: 'YYYY-MM-DD' 或 (ctx) => 'YYYY-MM-DD'（必填口径，也可放 params.policy.completedDate）
 *   - existingActivePolicy: 'skipIfActive' | 'protectManual' | 'overwrite'（必填口径，也可放 params.policy）
 *       · skipIfActive  ：已有 active 记录一律保留不动（不递增 revision、不发 Outbox）
 *       · protectManual ：已有 active 且 completion_method='manual' 时保护人工记录不被非 manual 覆盖
 *                         （除非显式 allowManualOverwrite=true）；migrated/review_approved 可被更新；voided 可重新激活
 *       · overwrite     ：调用方显式裁决允许覆盖已有 active（含 manual）
 *   - completionMethod: 'review_approved' | 'manual' | 'migrated'（upsertInductionInTx 必须显式传入）
 *   - 其余可选：employeeCodeSnapshot / employeeNameSnapshot / deptSnapshot / town / teamSnapshot / jobSnapshot /
 *               completionMethodLabel / sourceActivityId / manualOperatorUserId / manualOperatorName / manualAt /
 *               remark / allowManualOverwrite / aggregateType / enqueueFn / syncOutbox / outboxPayload
 */
async function upsertInductionInTx(client, params = {}) {
  syncOutboxService.assertTransactionClient(client);
  const policy = (params && params.policy) || {};
  const employeeId = params.employeeId;
  if (!isPositiveInt(employeeId)) {
    throw makeError(400, 'INVALID_EMPLOYEE_ID', 'employeeId 必须是正整数');
  }
  const empId = Number(employeeId);

  const completedDateSpec = firstDefined(params.completedDate, policy.completedDate);
  const existingActivePolicy = firstDefined(
    params.existingActivePolicy,
    policy.existingActivePolicy
  );
  const completionMethod = firstDefined(
    params.completionMethod,
    policy.completionMethod,
    undefined
  );
  const aggregateType = firstDefined(
    params.aggregateType,
    policy.aggregateType,
    AGGREGATE_TYPES.INDUCTION_LEDGER
  );

  assertUpsertPolicyResolved({
    completedDateSpec,
    existingActivePolicy,
    completionMethod,
    aggregateType,
  });

  // 提前解析 completedDate（在任何写 SQL 之前校验结果格式）
  const rawCompletedDate =
    typeof completedDateSpec === 'function' ? completedDateSpec(params) : completedDateSpec;
  const completedDate = toDateOnlyOrNull(rawCompletedDate);
  if (!isValidDateOnly(completedDate)) {
    throw makeError(400, 'INVALID_COMPLETED_DATE', '解析后的 completedDate 必须是合法的 YYYY-MM-DD 日期');
  }

  const sourceActivityId = isProvided(params.sourceActivityId) ? Number(params.sourceActivityId) : null;
  if (sourceActivityId !== null && !isPositiveInt(sourceActivityId)) {
    throw makeError(400, 'INVALID_SOURCE_ACTIVITY_ID', 'sourceActivityId 必须是正整数或 null');
  }

  let employeeCodeSnapshot = isProvided(params.employeeCodeSnapshot)
    ? normalizeEmployeeCode(params.employeeCodeSnapshot)
    : null;
  let employeeNameSnapshot = isProvided(params.employeeNameSnapshot)
    ? String(params.employeeNameSnapshot).slice(0, 100)
    : null;

  if (!isProvided(params.employeeCodeSnapshot) || !isProvided(params.employeeNameSnapshot)) {
    // 只查询 employee 确定存在的基础列，绝不触碰 GBD-18 未证实的 department / hire_date 列
    const empRes = await client.query(
      'SELECT id, employee_code, name FROM public.employee WHERE id = $1',
      [empId]
    );
    const emp = (empRes.rows && empRes.rows[0]) || null;
    if (emp) {
      if (!isProvided(employeeCodeSnapshot) && emp.employee_code != null) {
        employeeCodeSnapshot = normalizeEmployeeCode(emp.employee_code);
      }
      if (!isProvided(employeeNameSnapshot) && emp.name != null) {
        employeeNameSnapshot = String(emp.name).slice(0, 100);
      }
    } else if (!isProvided(employeeCodeSnapshot) && !isProvided(employeeNameSnapshot)) {
      throw makeError(404, 'EMPLOYEE_NOT_FOUND', `员工不存在：employee_id=${empId}`);
    }
  }

  const isManual = completionMethod === 'manual';
  const manualOperatorUserId =
    isManual && isPositiveInt(params.manualOperatorUserId) ? Number(params.manualOperatorUserId) : null;
  const manualOperatorName =
    isManual && isProvided(params.manualOperatorName) ? String(params.manualOperatorName).slice(0, 100) : null;
  const manualAt =
    isManual && isProvided(params.manualAt)
      ? params.manualAt instanceof Date
        ? params.manualAt
        : new Date(params.manualAt)
      : isManual
        ? new Date()
        : null;

  const deptSnapshot = isProvided(params.deptSnapshot) ? String(params.deptSnapshot).slice(0, 100) : null;
  const town = isProvided(params.town) ? String(params.town).slice(0, 100) : null;
  const teamSnapshot = isProvided(params.teamSnapshot) ? String(params.teamSnapshot).slice(0, 100) : null;
  const jobSnapshot = isProvided(params.jobSnapshot) ? String(params.jobSnapshot).slice(0, 100) : null;
  const completionMethodLabel = isProvided(params.completionMethodLabel)
    ? String(params.completionMethodLabel).slice(0, 50)
    : null;
  const remark = isProvided(params.remark) ? String(params.remark).slice(0, 200) : null;
  const allowManualOverwrite =
    params.allowManualOverwrite === true || policy.allowManualOverwrite === true;

  // 锁定既有台账行（同一 client 内行级锁，保证并发串行判定）
  const found = await client.query(
    'SELECT employee_id, record_status, completion_method, sync_revision FROM public.employee_induction_records WHERE employee_id = $1 FOR UPDATE',
    [empId]
  );
  const existing = (found.rows && found.rows[0]) || null;

  if (existing && existing.record_status === 'active') {
    if (existingActivePolicy === 'skipIfActive') {
      return {
        ok: true,
        updated: false,
        skipped: true,
        reason: 'EXISTING_ACTIVE_PRESERVED',
        employeeId: empId,
        syncRevision: Number(existing.sync_revision),
      };
    }
    if (
      existingActivePolicy === 'protectManual' &&
      existing.completion_method === 'manual' &&
      !isManual &&
      !allowManualOverwrite
    ) {
      return {
        ok: true,
        updated: false,
        skipped: true,
        reason: 'MANUAL_RECORD_PROTECTED',
        employeeId: empId,
        syncRevision: Number(existing.sync_revision),
      };
    }
  }

  let row;
  if (existing) {
    const upd = await client.query(
      `UPDATE public.employee_induction_records
          SET employee_code_snapshot = $2,
              employee_name_snapshot = $3,
              dept_snapshot = $4,
              town = $5,
              team_snapshot = $6,
              job_snapshot = $7,
              completion_state = 'completed',
              completion_method = $8,
              completion_method_label = $9,
              completed_date = $10,
              source_activity_id = $11,
              manual_operator_user_id = $12,
              manual_operator_name = $13,
              manual_at = $14,
              remark = $15,
              record_status = 'active',
              sync_revision = sync_revision + 1,
              updated_at = now()
        WHERE employee_id = $1
        RETURNING *`,
      [
        empId,
        employeeCodeSnapshot,
        employeeNameSnapshot,
        deptSnapshot,
        town,
        teamSnapshot,
        jobSnapshot,
        completionMethod,
        completionMethodLabel,
        completedDate,
        sourceActivityId,
        manualOperatorUserId,
        manualOperatorName,
        manualAt,
        remark,
      ]
    );
    row = upd.rows[0];
  } else {
    const ins = await client.query(
      `INSERT INTO public.employee_induction_records
         (employee_id, employee_code_snapshot, employee_name_snapshot, dept_snapshot, town,
          team_snapshot, job_snapshot, completion_state, completion_method, completion_method_label,
          completed_date, source_activity_id, manual_operator_user_id, manual_operator_name, manual_at,
          remark, record_status, sync_revision)
       VALUES ($1, $2, $3, $4, $5, $6, $7, 'completed', $8, $9, $10, $11, $12, $13, $14, $15, 'active', 1)
       RETURNING *`,
      [
        empId,
        employeeCodeSnapshot,
        employeeNameSnapshot,
        deptSnapshot,
        town,
        teamSnapshot,
        jobSnapshot,
        completionMethod,
        completionMethodLabel,
        completedDate,
        sourceActivityId,
        manualOperatorUserId,
        manualOperatorName,
        manualAt,
        remark,
      ]
    );
    row = ins.rows[0];
  }

  const syncRevision = Number(row.sync_revision);
  const syncOutboxEnabled = params.syncOutbox !== false && policy.syncOutbox !== false;
  let outbox = null;
  if (syncOutboxEnabled) {
    const enqueueFn = params.enqueueFn || policy.enqueueFn || getDefaultEnqueue();
    outbox = await enqueueFn(client, {
      aggregateType,
      aggregateId: empId,
      syncRevision,
      eventType: OUTBOX_EVENT_TYPE.UPSERT,
      payload: isProvided(params.outboxPayload)
        ? params.outboxPayload
        : {
            aggregateType,
            employeeId: empId,
            sourceActivityId,
            completionMethod,
            completedDate,
            syncRevision,
          },
    });
  }

  return { ok: true, updated: true, skipped: false, employeeId: empId, syncRevision, row, outbox };
}

/**
 * 审核通过联动钩子：可由 activityService 审核事务直接通过
 *   options.onApprovedInTx = inductionLedgerService.onApprovedInTx
 * 注入调用（此时 signature 为 (client, activityRow, policy, context)，第三参 policy 即本函数 policy）。
 *
 * policy 必填业务裁决：
 *   - completedDate: 'YYYY-MM-DD' 或 (activityRow) => 'YYYY-MM-DD'（如审核当天北京日期或 train_date，由业务裁决 GBD-24）
 *   - existingActivePolicy: 'skipIfActive' | 'protectManual' | 'overwrite'（manual/重复培训优先级，GBD-06/GBD-24）
 * policy 可选：
 *   - completionMethod（默认 'review_approved'）、completionMethodLabel、deptSnapshot（字符串或 (row)=>字符串）、
 *     town（字符串或 (row)=>字符串，默认取 activityRow.town）、remark、allowManualOverwrite、aggregateType、
 *     enqueueFn、syncOutbox
 *
 * 入参 activityRows 支持单个 activityRow 对象或数组：单对象返回单个结果对象，数组返回结果数组。
 */
async function onApprovedInTx(client, activityRows, policy = {}) {
  syncOutboxService.assertTransactionClient(client);

  // 在任何 SQL 执行前校验 policy 必填口径，fail-closed 不猜默认值
  assertUpsertPolicyResolved({
    completedDateSpec: policy.completedDate,
    existingActivePolicy: policy.existingActivePolicy,
    completionMethod: policy.completionMethod || 'review_approved',
    aggregateType: policy.aggregateType || AGGREGATE_TYPES.INDUCTION_LEDGER,
  });

  const processOne = async (row) => {
    if (!row || typeof row !== 'object') {
      throw makeError(400, 'INVALID_ACTIVITY_ROW', 'onApprovedInTx 需要有效的活动行对象');
    }
    const subjectEmployeeId = firstDefined(row.subject_employee_id, row.subjectEmployeeId);
    if (!isPositiveInt(subjectEmployeeId)) {
      throw makeError(
        400,
        'INDUCTION_SUBJECT_REQUIRED',
        '三级教育联动要求活动行具有有效的 subject_employee_id（受训员工），不得回退为提交人或客户端工号'
      );
    }
    const sourceActivityId = isProvided(row.id) ? Number(row.id) : Number(row.activityId);
    if (!isPositiveInt(sourceActivityId)) {
      throw makeError(400, 'INVALID_ACTIVITY_ID', 'onApprovedInTx 需要活动行具有有效的 id');
    }

    return upsertInductionInTx(client, {
      employeeId: Number(subjectEmployeeId),
      sourceActivityId,
      completionMethod: policy.completionMethod || 'review_approved',
      completedDate: () => resolveTextOrFn(policy.completedDate, row),
      existingActivePolicy: policy.existingActivePolicy,
      allowManualOverwrite: policy.allowManualOverwrite,
      employeeCodeSnapshot: row.subject_code_snapshot,
      employeeNameSnapshot: row.subject_name_snapshot,
      deptSnapshot: resolveTextOrFn(policy.deptSnapshot, row),
      town:
        policy.town !== undefined
          ? resolveTextOrFn(policy.town, row)
          : row.town !== undefined
            ? row.town
            : null,
      completionMethodLabel: policy.completionMethodLabel,
      remark: policy.remark,
      aggregateType: policy.aggregateType || AGGREGATE_TYPES.INDUCTION_LEDGER,
      enqueueFn: policy.enqueueFn,
      syncOutbox: policy.syncOutbox,
    });
  };

  if (Array.isArray(activityRows)) {
    const results = [];
    for (const row of activityRows) {
      results.push(await processOne(row));
    }
    return results;
  }
  return processOne(activityRows);
}

/**
 * 事务内作废三级教育完成台账（幂等：已作废时 skipped=true 不重复发 Outbox）。
 * params: { employeeId, expectedSourceActivityId?, remark?, aggregateType?, enqueueFn?, syncOutbox?, outboxPayload? }
 */
async function voidInductionInTx(client, params = {}) {
  syncOutboxService.assertTransactionClient(client);
  const employeeId = Number(params.employeeId);
  if (!isPositiveInt(employeeId)) {
    throw makeError(400, 'INVALID_EMPLOYEE_ID', 'employeeId 必须是正整数');
  }
  const aggregateType = params.aggregateType || AGGREGATE_TYPES.INDUCTION_LEDGER;
  if (!VALID_AGGREGATE_TYPES.has(aggregateType)) {
    throw makeError(400, 'INVALID_OUTBOX_AGGREGATE_TYPE', `非法 Outbox aggregateType: ${aggregateType}`);
  }

  const found = await client.query(
    'SELECT employee_id, record_status, sync_revision, source_activity_id FROM public.employee_induction_records WHERE employee_id = $1 FOR UPDATE',
    [employeeId]
  );
  const existing = (found.rows && found.rows[0]) || null;
  if (!existing) {
    return { ok: true, voided: false, found: false, employeeId };
  }
  if (
    isProvided(params.expectedSourceActivityId) &&
    Number(existing.source_activity_id) !== Number(params.expectedSourceActivityId)
  ) {
    return {
      ok: true,
      voided: false,
      found: true,
      skipped: true,
      reason: 'SOURCE_ACTIVITY_MISMATCH',
      employeeId,
      syncRevision: Number(existing.sync_revision),
    };
  }
  if (existing.record_status === 'voided') {
    return {
      ok: true,
      voided: false,
      found: true,
      skipped: true,
      reason: 'ALREADY_VOIDED',
      employeeId,
      syncRevision: Number(existing.sync_revision),
    };
  }

  const upd = await client.query(
    `UPDATE public.employee_induction_records
        SET record_status = 'voided',
            sync_revision = sync_revision + 1,
            remark = COALESCE($2, remark),
            updated_at = now()
      WHERE employee_id = $1
      RETURNING *`,
    [employeeId, isProvided(params.remark) ? String(params.remark).slice(0, 200) : null]
  );
  const row = upd.rows[0];
  const syncRevision = Number(row.sync_revision);

  let outbox = null;
  if (params.syncOutbox !== false) {
    const enqueueFn = params.enqueueFn || getDefaultEnqueue();
    outbox = await enqueueFn(client, {
      aggregateType,
      aggregateId: employeeId,
      syncRevision,
      eventType: OUTBOX_EVENT_TYPE.VOID,
      payload: isProvided(params.outboxPayload)
        ? params.outboxPayload
        : { aggregateType, employeeId, recordStatus: 'voided', syncRevision },
    });
  }

  return { ok: true, voided: true, found: true, skipped: false, employeeId, syncRevision, row, outbox };
}

module.exports = {
  onApprovedInTx,
  upsertFromApprovedActivity: onApprovedInTx,
  upsertInductionInTx,
  voidInductionInTx,
  EXISTING_ACTIVE_POLICIES: Object.freeze([...EXISTING_ACTIVE_POLICIES]),
};
