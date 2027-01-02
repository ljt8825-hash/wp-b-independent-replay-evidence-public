/**
 * 月度安全履职自动考核 —— 事件驱动服务
 *
 * 职责：
 *   1. 对外提供 fire-and-forget 的 publish(type, payload)，业务路由在数据变更后调用
 *   2. 消费事件：定位受影响考核对象 → 生成/撤销自动扣分明细 → 重算对象分数
 *   3. 幂等：通过 hse_assessment_event_log 唯一键去重，业务事件只消费一次
 *   4. 失败不阻塞主流程，由每日校验定时任务做最终补偿
 *
 * 已支持事件：
 *   VIOLATION_CREATED / VIOLATION_DELETED  —— 三违（E-08-08 起事件只触发 violation_record
 *                                             适配器即时重扫，扣分唯一权威=规则引擎单链：
 *                                             岗位传递 + 1/5 分值规则 + 类别上限 + 幂等撤销）
 *   HAZARD_OVERDUE / HAZARD_RESOLVED        —— 隐患整改超期 / 闭环撤销
 *   ACCIDENT_CREATED / ACCIDENT_DELETED     —— 事故否决项
 *   TRAINING_FAILED / TRAINING_DELETED      —— 本人培训不合格
 *   GRID_MISS                               —— 网格巡查缺次
 *   RESP_MISSING / RESP_SIGNED              —— 责任书缺签 / 补签撤销
 *   TASK_OVERDUE / TASK_DONE                —— 上级任务逾期 / 完成撤销
 *   MEETING_ABSENT / MEETING_ATTEND         —— 安全会议缺席 / 补参撤销
 */

const { pool } = require('../config/db');
const engine = require('./assessmentScoringEngine');
const ruleEngine = require('./ruleEngine/engine');

// 事件状态机（hse_assessment_event_log.status）
//   pending    已登记、待领取（或首次登记尚未进入分发）
//   processing 已被某个 Worker 原子领取、正在分发；中断残留由 stale 窗口重新收敛
//   applied    处理成功（扣分/撤销/快照刷新完成）
//   failed     处理失败，待补偿重放；retry_count 记录已重试次数，next_retry_at 控制退避
const EVENT_STATUS = {
  PENDING: 'pending',
  PROCESSING: 'processing',
  APPLIED: 'applied',
  FAILED: 'failed',
};

// 失败重试退避：首次失败后 1 分钟可补偿；可由调用方覆盖
const DEFAULT_RETRY_BACKOFF_MS = 60 * 1000;
const DEFAULT_MAX_RETRIES = 5;
// processing 超过该时长视为领取后进程中断残留，允许其他 Worker 重新领取收敛
const DEFAULT_PROCESSING_STALE_MS = 5 * 60 * 1000;

// 事件类型枚举
const EVENT_TYPES = {
  VIOLATION_CREATED: 'VIOLATION_CREATED',
  VIOLATION_DELETED: 'VIOLATION_DELETED',
  VIOLATION_UNCLOSED: 'VIOLATION_UNCLOSED',
  VIOLATION_CLOSED: 'VIOLATION_CLOSED',
  HAZARD_OVERDUE: 'HAZARD_OVERDUE',
  HAZARD_RESOLVED: 'HAZARD_RESOLVED',
  ACCIDENT_CREATED: 'ACCIDENT_CREATED',
  ACCIDENT_DELETED: 'ACCIDENT_DELETED',
  TRAINING_FAILED: 'TRAINING_FAILED',
  TRAINING_DELETED: 'TRAINING_DELETED',
  GRID_MISS: 'GRID_MISS',
  RESP_MISSING: 'RESP_MISSING',
  RESP_SIGNED: 'RESP_SIGNED',
  TASK_OVERDUE: 'TASK_OVERDUE',
  TASK_DONE: 'TASK_DONE',
  MEETING_ABSENT: 'MEETING_ABSENT',
  MEETING_ATTEND: 'MEETING_ATTEND',
};

// 【E-08-08 移除】原 THREE_VIOLATION_PERSONAL_SCORE=5 与 onViolationCreated 内的
// applyTransmission 直属上级盲传导 —— 该事件链不看检查来源、不看具体三违项目、
// 不经岗位传递 resolver、与月度引擎传递链互不去重，是 E-09 实证的重复扣分根因
//（同一事件：事件链扣直属上级 5 分 + 引擎链按传递再扣 5 分/目标）。
// E-08-08 起：三违扣分唯一权威 = 规则引擎 violation_record 适配器
//（VIOLATION003 传递配置 + 普通三违 1 分/头盔 5 分分值规则 + 类别上限 + 事件级幂等撤销），
// 事件只负责触发该周期适配器即时重扫（与 accident_veto 同一模式）。

/**
 * 对外发布事件（fire-and-forget，抛错不影响调用方）
 * @param {string} type - 事件类型
 * @param {object} payload - 事件载荷
 * @param {Object} opts - { silent: true } 表示静默（供测试/导入触发，不记日志）
 */
function publish(type, payload = {}, opts = {}) {
  // 一般场景：setImmediate 异步处理，不阻塞业务请求
  setImmediate(() => {
    consume(type, payload).catch((err) => {
      console.error(`[assessment-event] ${type} 处理失败:`, err.message);
    });
  });
  return true;
}

/**
 * 立即同步消费事件（供定时任务 / 测试直接调用）
 *
 * 事务/补偿口径（Sprint-13 WP-C）：
 *   - 事件先以 status='pending' 登记进 hse_assessment_event_log（唯一键 event_type+event_key）；
 *   - 分发执行（规则引擎重扫 → 扣分/撤销 → 快照刷新）；
 *   - 成功置 'applied'，失败置 'failed' 并累加 retry_count / 记录退避时间。
 *   - 事件日志登记失败（DB 不可用等非唯一键冲突）按 fail-closed 处理：不再以「未登记」状态
 *     静默放行处理，直接抛出，由上层/补偿重放兜底；不产生不可观测的半套扣分。
 */
async function consume(type, payload = {}) {
  const eventKey = buildEventKey(type, payload);
  if (!eventKey) return { ok: false, reason: 'missing-key' };

  const [sourceTable, sourceId] = metricSourceFor(type, payload);

  // 幂等登记：唯一键冲突说明已处理过（或正在处理中），直接跳过
  let inserted;
  try {
    const ins = await pool.query(
      `INSERT INTO hse_assessment_event_log (event_type, event_key, payload, status, related_cycle_id, retry_count)
       VALUES ($1, $2, $3, $4, $5, 0)
       RETURNING *`,
      [type, eventKey, payload, EVENT_STATUS.PENDING, getRelatedCycleIdFor(payload)]
    );
    inserted = ins.rows[0];
  } catch (e) {
    if (e.code === '23505') {
      return { ok: false, reason: 'duplicate-event', eventKey };
    }
    // fail-closed：事件日志不可用（DB 连接失败等）不再静默降级为未登记处理
    console.error('[assessment-event] 事件登记失败（fail-closed，不静默放行）:', e.message);
    throw e;
  }

  await processEventRow(inserted, type, payload, { sourceTable, sourceId });
  return { ok: true, result: lastDispatchResult, eventKey };
}

// 最近一次分发结果（供 consume 返回与观测）
let lastDispatchResult = null;

/**
 * 按已登记的事件行执行分发并回写状态（补偿重放复用同一口径，幂等）。
 * 扣分/撤销由规则引擎幂等收口；重复重放不会产生重复扣分。
 */
async function processEventRow(row, type, payload, sourceContext) {
  try {
    const result = await dispatch(type, payload, sourceContext || {});
    lastDispatchResult = result;
    await pool.query(
      `UPDATE hse_assessment_event_log
          SET status=$1, processed_at=NOW(), error_message=NULL,
              last_retry_at=NOW(), next_retry_at=NULL
        WHERE id=$2`,
      [EVENT_STATUS.APPLIED, row.id]
    );
    return { ok: true, result };
  } catch (error) {
    const retryCount = Number((row && row.retry_count) || 0) + 1;
    // 退避时间用「数字秒 + make_interval」绑定，避免把 "INTERVAL '60 seconds'" 文本
    // 直接拼进 interval 表达式导致 PG 报 `timestamp with time zone + text` 无对应算子。
    const backoffSecs = Math.round(DEFAULT_RETRY_BACKOFF_MS / 1000);
    await pool.query(
      `UPDATE hse_assessment_event_log
          SET status=$1, error_message=$2, processed_at=NOW(),
              retry_count=$3, last_retry_at=NOW(),
              next_retry_at=NOW() + make_interval(secs => $4)
        WHERE id=$5`,
      [EVENT_STATUS.FAILED, String(error.message).slice(0, 500), retryCount,
       backoffSecs, row.id]
    );
    throw error;
  }
}

/**
 * 事件载荷 → 度量源表/源 id（补偿重放与分发共用同一口径，避免两处漂移）。
 */
function metricSourceFor(type, payload = {}) {
  return {
    [EVENT_TYPES.VIOLATION_CREATED]: ['violation_records', payload.violationId],
    [EVENT_TYPES.VIOLATION_DELETED]: ['violation_records', payload.violationId],
    [EVENT_TYPES.VIOLATION_UNCLOSED]: ['violation_records', payload.violationId],
    [EVENT_TYPES.VIOLATION_CLOSED]: ['violation_records', payload.violationId],
    [EVENT_TYPES.HAZARD_OVERDUE]: ['hse_rectifications', payload.rectificationId],
    [EVENT_TYPES.HAZARD_RESOLVED]: ['hse_rectifications', payload.rectificationId],
    [EVENT_TYPES.ACCIDENT_CREATED]: ['accidents', payload.accidentId],
    [EVENT_TYPES.ACCIDENT_DELETED]: ['accidents', payload.accidentId],
    [EVENT_TYPES.TRAINING_FAILED]: ['training_records', payload.trainingId],
    [EVENT_TYPES.TRAINING_DELETED]: ['training_records', payload.trainingId],
    [EVENT_TYPES.GRID_MISS]: ['grid_inspection_records', payload.gridInspectionKey],
    [EVENT_TYPES.RESP_MISSING]: ['safety_responsibility_forms', payload.formId],
    [EVENT_TYPES.RESP_SIGNED]: ['safety_responsibility_forms', payload.formId],
    [EVENT_TYPES.TASK_OVERDUE]: ['hse_tasks', payload.taskId],
    [EVENT_TYPES.TASK_DONE]: ['hse_tasks', payload.taskId],
    [EVENT_TYPES.MEETING_ABSENT]: ['meeting_records', payload.meetingKey],
    [EVENT_TYPES.MEETING_ATTEND]: ['meeting_records', payload.meetingKey],
  }[type] || [null, null];
}

/**
 * 原子领取补偿候选事件（多 Worker 并发安全）。
 * 在单事务内 `FOR UPDATE SKIP LOCKED` 锁定 eligible 行，并一并置为 processing，
 * COMMIT 后再离开事务；其余 Worker 的 SKIP LOCKED 直接跳过被占用行，不会重复消费。
 * processing 超过 stale 窗口的残留行（领取后进程被杀）也纳入可领取集合。
 *
 * @returns {Promise<Array>} 被本 Worker 领取的事件行
 */
async function claimEligibleEvents({ limit, maxRetries, processingStaleMs }) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const sel = await client.query(
      `SELECT id, event_type, event_key, payload, retry_count
         FROM hse_assessment_event_log
        WHERE (
                status IN ($1, $2)
                AND COALESCE(retry_count, 0) < $3
                AND (next_retry_at IS NULL OR next_retry_at <= NOW())
              )
           OR (
                status = $4
                AND claimed_at IS NOT NULL
                AND claimed_at < NOW() - make_interval(secs => $5)
              )
       ORDER BY id ASC
       LIMIT $6
       FOR UPDATE SKIP LOCKED`,
      [
        EVENT_STATUS.PENDING,
        EVENT_STATUS.FAILED,
        maxRetries,
        EVENT_STATUS.PROCESSING,
        Math.round(processingStaleMs / 1000),
        limit,
      ]
    );
    const rows = sel.rows;
    if (!rows.length) {
      await client.query('COMMIT');
      return [];
    }
    await client.query(
      `UPDATE hse_assessment_event_log
          SET status = $1, claimed_at = NOW()
        WHERE id = ANY($2::bigint[])`,
      [EVENT_STATUS.PROCESSING, rows.map((r) => r.id)]
    );
    await client.query('COMMIT');
    return rows;
  } catch (e) {
    await client.query('ROLLBACK');
    throw e;
  } finally {
    client.release();
  }
}

/**
 * 补偿入口：原子领取失败 / 待处理 / 中断残留事件，按退避窗口重放（幂等）。
 * @param {object} opts
 * @param {number} [opts.limit=100] 单次重放上限
 * @param {number} [opts.maxRetries=5] 超过重试次数的事件不再自动重放（需人工介入）
 * @param {number} [opts.processingStaleMs] processing 残留可被重新领取的时长（默认 5 分钟）
 */
async function retryPendingEvents({
  limit = 100,
  maxRetries = DEFAULT_MAX_RETRIES,
  processingStaleMs = DEFAULT_PROCESSING_STALE_MS,
} = {}) {
  const claimed = await claimEligibleEvents({ limit, maxRetries, processingStaleMs });

  const replayed = [];
  const failures = [];
  for (const ev of claimed) {
    try {
      const [sourceTable, sourceId] = metricSourceFor(ev.event_type, ev.payload || {});
      await processEventRow(ev, ev.event_type, ev.payload || {}, {
        sourceTable, sourceId,
      });
      replayed.push({ id: ev.id, eventKey: ev.event_key, status: EVENT_STATUS.APPLIED });
    } catch (e) {
      failures.push({ id: ev.id, eventKey: ev.event_key, error: String(e.message).slice(0, 300) });
    }
  }
  return { replayed: replayed.length, failures: failures.length, items: [...replayed, ...failures] };
}

/**
 * 可观测查询：按状态回读事件日志（补偿/排障入口，只读）。
 */
async function listEvents({ status, limit = 200 } = {}) {
  const params = [];
  let where = '1=1';
  if (status) {
    params.push(status);
    where = 'status = $1';
  }
  const r = await pool.query(
    `SELECT id, event_type, event_key, status, retry_count, error_message,
            related_cycle_id, processed_at, next_retry_at, created_at
       FROM hse_assessment_event_log
      WHERE ${where}
      ORDER BY id DESC
      LIMIT $${params.length + 1}`,
    [...params, limit]
  );
  return r.rows;
}

// ------------------------------------------
// 辅助
// ------------------------------------------

function buildEventKey(type, payload) {
  // 各事件唯一键：优先取业务主键
  const map = {
    VIOLATION_CREATED: payload.violationId,
    VIOLATION_DELETED: payload.violationId,
    VIOLATION_UNCLOSED: payload.violationId,
    VIOLATION_CLOSED: payload.violationId,
    HAZARD_OVERDUE: payload.rectificationId ?? payload.hazardId,
    HAZARD_RESOLVED: payload.rectificationId ?? payload.hazardId,
    ACCIDENT_CREATED: payload.accidentId,
    ACCIDENT_DELETED: payload.accidentId,
    TRAINING_FAILED: payload.trainingId,
    TRAINING_DELETED: payload.trainingId,
    GRID_MISS: payload.gridInspectionKey,
    RESP_MISSING: payload.formId,
    RESP_SIGNED: payload.formId,
    TASK_OVERDUE: payload.taskId,
    TASK_DONE: payload.taskId,
    MEETING_ABSENT: payload.meetingKey,
    MEETING_ATTEND: payload.meetingKey,
  };
  const key = map[type];
  return key != null ? `${type}:${key}` : null;
}

function getRelatedCycleIdFor(payload) {
  return payload.cycleId ?? null;
}

/**
 * 找到事件涉及人员的考核周期（容忍 payload 传 cycleId）
 */
async function resolveCycle(payload) {
  if (payload.cycleId) {
    const c = await pool.query('SELECT * FROM hse_assessment_cycle WHERE id=$1 AND is_deleted=false', [payload.cycleId]);
    if (c.rows.length) return c.rows[0];
  }
  const date = payload.eventDate || payload.occurredAt || payload.date || new Date();
  return engine.findCycleForDate(date);
}

/**
 * 为该 target 生成自动扣分明细并重算（幂等）
 */
async function applyDeduction(target, cycle, spec, eventType) {
  const { metricCode, sourceTable, sourceId, detail, item, score } = spec;
  const added = await engine.addAutoDeduction({
    targetId: target.id,
    cycleId: cycle.id,
    metricCode,
    deductionItem: item,
    sourceTable,
    sourceId,
    sourceDetail: {
      ...detail,
      eventType,
      sourceId,
    },
    suggestedScore: score,
  });
  if (added) {
    await engine.recalculateTarget(cycle.id, target.id);
    await engine.logAudit({
      operationType: 'AUTO_DEDUCTION_ADD',
      targetType: 'target', targetId: target.id,
      targetDesc: `${target.employee_name}: 自动扣分 ${score}（${item}）`,
      detail: { eventType, metricCode, sourceTable, sourceId, score },
    });
  }
  return added;
}

/**
 * 撤销该 target 的自动扣分明细并重算
 */
async function revokeDeduction(target, cycle, spec, eventType) {
  const { metricCode, sourceTable, sourceId } = spec;
  const removed = await engine.removeAutoDeduction({
    targetId: target.id, cycleId: cycle.id, metricCode, sourceTable, sourceId,
  });
  if (removed) {
    await engine.recalculateTarget(cycle.id, target.id);
    await engine.logAudit({
      operationType: 'AUTO_DEDUCTION_REVOKE',
      targetType: 'target', targetId: target.id,
      targetDesc: `${target.employee_name}: 撤销自动扣分（${eventType}）`,
      detail: { eventType, metricCode, sourceTable, sourceId },
    });
  }
  return removed;
}

/**
 * 事件分发：定位受影响对象 → 生成/撤销扣分 → 重算
 */
async function dispatch(type, payload, { sourceTable, sourceId }) {
  const cycle = await resolveCycle(payload);
  if (!cycle) return { skipped: 'no-cycle' }; // 当月无考核周期，跳过

  switch (type) {
    case EVENT_TYPES.VIOLATION_CREATED: return await onViolationCreated(payload, cycle, sourceTable, sourceId);
    case EVENT_TYPES.VIOLATION_DELETED: return await onViolationDeleted(payload, cycle, sourceTable, sourceId);
    case EVENT_TYPES.VIOLATION_UNCLOSED: return await onViolationUnclosed(payload, cycle, sourceTable, sourceId);
    case EVENT_TYPES.VIOLATION_CLOSED: return await onViolationClosed(payload, cycle, sourceTable, sourceId);
    case EVENT_TYPES.HAZARD_OVERDUE: return await onHazardOverdue(payload, cycle, sourceTable, sourceId);
    case EVENT_TYPES.HAZARD_RESOLVED: return await onHazardResolved(payload, cycle, sourceTable, sourceId);
    case EVENT_TYPES.ACCIDENT_CREATED: return await onAccidentChanged(payload, cycle);
    case EVENT_TYPES.ACCIDENT_DELETED: return await onAccidentChanged(payload, cycle);
    case EVENT_TYPES.TRAINING_FAILED: return await onTrainingFailed(payload, cycle, sourceTable, sourceId);
    case EVENT_TYPES.TRAINING_DELETED: return await onTrainingDeleted(payload, cycle, sourceTable, sourceId);
    case EVENT_TYPES.GRID_MISS: return { skipped: 'grid-miss-disabled', reason: '网格缺次已改由月度统一扫描（gridUncheckedDeductionService）扣分' };
    case EVENT_TYPES.RESP_MISSING: return await onRespMissing(payload, cycle, sourceTable, sourceId);
    case EVENT_TYPES.RESP_SIGNED: return await onRespSigned(payload, cycle, sourceTable, sourceId);
    case EVENT_TYPES.TASK_OVERDUE: return await onTaskOverdue(payload, cycle, sourceTable, sourceId);
    case EVENT_TYPES.TASK_DONE: return await onTaskDone(payload, cycle, sourceTable, sourceId);
    case EVENT_TYPES.MEETING_ABSENT: return await onMeetingAbsent(payload, cycle, sourceTable, sourceId);
    case EVENT_TYPES.MEETING_ATTEND: return await onMeetingAttend(payload, cycle, sourceTable, sourceId);
    default:
      return { skipped: `unsupported-type:${type}` };
  }
}

// ------------------------------------------
// 事件处理器
// ------------------------------------------

/**
 * 需要在 target 存在时才扣分（若员工不是考核对象，个人分跳过，上级传导仍执行）
 */
async function targetOrNull(cycle, employeeId) {
  if (!employeeId) return null;
  return engine.findAssessmentTarget(cycle.id, employeeId);
}

/**
 * 生成/撤销对直属上级的传导扣分（复用发动机，写入 chain_transmission 逻辑）
 */
async function applyTransmission(cycle, subordinate, originSpec, eventType) {
  if (!subordinate?.manager) return null;
  const managerTarget = await targetOrNull(cycle, subordinate.manager.id);
  if (!managerTarget) return null; // 上级不是考核对象

  // 传导分 = 个人扣分 × 传导比例（100%）
  const transmissionScore = Math.round((originSpec.score || 0) * engine.TRANSMISSION_RATIO * 100) / 100;
  const chainCode = originSpec.transmitMetricCode;

  return applyDeduction(managerTarget, cycle, {
    metricCode: chainCode || originSpec.metricCode,
    sourceTable: originSpec.sourceTable,
    sourceId: originSpec.sourceId,
    item: `（传导）下属${subordinate.name}：${originSpec.item}`,
    score: transmissionScore,
    detail: {
      isTransmission: true,
      subordinateId: subordinate.id,
      subordinateName: subordinate.name,
      managerId: subordinate.manager.id,
      transmissionRatio: engine.TRANSMISSION_RATIO,
      chainLevel: engine.CHAIN_LEVEL,
      ...originSpec.detail,
    },
  }, eventType);
}

// --- 三违 ---

async function onViolationUnclosed(payload, cycle, sourceTable, sourceId) {
  const target = await targetOrNull(cycle, payload.violatorId);
  if (!target) return { affected: 0, cycleId: cycle.id };
  const spec = {
    metricCode: 'HSE-KPI-SAF-003',
    sourceTable: 'violation_records',
    sourceId: payload.violationId,
    item: `三违超期未处理1条`,
    score: 2,
    detail: { violationDate: payload.violationDate, violationType: payload.violationType },
  };
  const added = await applyDeduction(target, cycle, spec, 'VIOLATION_UNCLOSED');
  return { affected: added ? 1 : 0, cycleId: cycle.id };
}

async function onViolationClosed(payload, cycle, sourceTable, sourceId) {
  const target = await targetOrNull(cycle, payload.violatorId);
  if (!target) return { affected: 0, cycleId: cycle.id };
  const spec = {
    metricCode: 'HSE-KPI-SAF-003',
    sourceTable: 'violation_records',
    sourceId: payload.violationId,
  };
  const removed = await revokeDeduction(target, cycle, spec, 'VIOLATION_CLOSED');
  return { affected: removed ? 1 : 0, cycleId: cycle.id };
}

async function onViolationCreated(payload, cycle /* , sourceTable, sourceId */) {
  // E-08-08：三违扣分唯一权威 = 规则引擎 violation_record 适配器（单链，修复双链重复扣分）：
  //   - 岗位传递 resolver（violationTargetResolver，fail-closed 四态）
  //   - 分值规则：公司检查普通三违 1 分；仅「不戴安全头盔」5 分（scope_config 配置驱动）
  //   - 类别上限钳制（管理员/乡镇作业中心经理分设）+ 事件级幂等撤销
  // 事件链不再自行 applyTransmission —— 原「直属上级×5 分」盲传导与引擎传递链互不去重，
  // 为 E-09 实证的重复扣分根因；本事件仅触发适配器对本周期的即时重扫（与事故否决同模式）。
  const res = await ruleEngine.runCycleAdapters(cycle.id, { adapterKeys: ['violation_record'] });
  return {
    affected: res.affected || 0,
    ok: !!res.ok,
    reason: res.reason || 'violation-adapter-rescanned',
    cycleId: cycle.id,
  };
}

async function onViolationDeleted(payload, cycle /* , sourceTable, sourceId */) {
  // E-08-08：撤销同样收敛到引擎单链 —— 适配器重扫按「当前期望扣分对象集合」自动撤销
  // 已失效记录的扣分（软删/落键丢失/改挂他人），替代原事件链 removeAutoDeduction 直删。
  const res = await ruleEngine.runCycleAdapters(cycle.id, { adapterKeys: ['violation_record'] });
  return {
    affected: res.affected || 0,
    ok: !!res.ok,
    reason: res.reason || 'violation-adapter-rescanned',
    cycleId: cycle.id,
  };
}

// --- 隐患整改超期 ---

async function onHazardOverdue(payload, cycle, sourceTable, sourceId) {
  const responsibleId = payload.responsiblePersonId;
  const spec = {
    metricCode: 'HSE-KPI-HZD-002',
    sourceTable: 'hse_rectifications',
    sourceId: payload.rectificationId ?? payload.hazardId,
    item: `隐患超期未整改1条`,
    score: 3,
    detail: { deadline: payload.deadline, hazardId: payload.hazardId },
  };
  const emp = await engine.getEmployeeWithManager(responsibleId);
  if (!emp) return { affected: 0, cycleId: cycle.id };
  const target = await targetOrNull(cycle, responsibleId);
  const results = [];
  if (target) results.push(await applyDeduction(target, cycle, spec, 'HAZARD_OVERDUE'));
  const t = await applyTransmission(cycle, emp, spec, 'HAZARD_OVERDUE');
  if (t) results.push(t);
  return { affected: results.length, cycleId: cycle.id };
}

async function onHazardResolved(payload, cycle, sourceTable, sourceId) {
  const spec = {
    metricCode: 'HSE-KPI-HZD-002',
    sourceTable: 'hse_rectifications',
    sourceId: payload.rectificationId ?? payload.hazardId,
  };
  const results = [];
  const emp = await engine.getEmployeeWithManager(payload.responsiblePersonId);
  if (emp) {
    const target = await targetOrNull(cycle, payload.responsiblePersonId);
    if (target) results.push(await revokeDeduction(target, cycle, spec, 'HAZARD_RESOLVED'));
    if (emp.manager) {
      const mTarget = await targetOrNull(cycle, emp.manager.id);
      if (mTarget) {
        const removed = await engine.removeAutoDeduction({
          targetId: mTarget.id, cycleId: cycle.id, metricCode: spec.metricCode,
          sourceTable: spec.sourceTable, sourceId: spec.sourceId,
        });
        if (removed) { await engine.recalculateTarget(cycle.id, mTarget.id); results.push(removed); }
      }
    }
  }
  return { affected: results.length, cycleId: cycle.id };
}

// --- 事故（否决项）：由「月度事故否决适配器」统一匹配扣分，事件只触发该周期重扫 ---
// 原实现对当事人本人 applyDeduction(100 否决) 已废（2026-09-05 改为按事故类别匹配直接上级+乡镇经理）。

async function onAccidentChanged(payload, cycle) {
  const res = await ruleEngine.runCycleAdapters(cycle.id, { adapterKeys: ['accident_veto'] });
  return {
    affected: res.affected || 0,
    ok: !!res.ok,
    reason: res.reason || 'adapter-rescanned',
    cycleId: cycle.id,
  };
}

// --- 培训不合格 ---

async function onTrainingFailed(payload, cycle, sourceTable, sourceId) {
  const target = await targetOrNull(cycle, payload.employeeId);
  if (!target) return { affected: 0, cycleId: cycle.id };
  const spec = {
    metricCode: 'HSE-KPI-TRN-002',
    sourceTable: 'training_records',
    sourceId: payload.trainingId,
    item: `培训不合格1次`,
    score: 3,
    detail: { content: payload.content, trainingDate: payload.trainingDate },
  };
  const added = await applyDeduction(target, cycle, spec, 'TRAINING_FAILED');
  return { affected: added ? 1 : 0, cycleId: cycle.id };
}

async function onTrainingDeleted(payload, cycle, sourceTable, sourceId) {
  const target = await targetOrNull(cycle, payload.employeeId);
  if (!target) return { affected: 0, cycleId: cycle.id };
  const spec = {
    metricCode: 'HSE-KPI-TRN-002',
    sourceTable: 'training_records',
    sourceId: payload.trainingId,
  };
  const removed = await revokeDeduction(target, cycle, spec, 'TRAINING_DELETED');
  return { affected: removed ? 1 : 0, cycleId: cycle.id };
}

// --- 网格巡查缺次 ---

async function onGridMiss(payload, cycle, sourceTable, sourceId) {
  const gridPersonId = payload.employeeId;
  const target = await targetOrNull(cycle, gridPersonId);
  if (!target) return { affected: 0, cycleId: cycle.id };
  const spec = {
    metricCode: 'HSE-KPI-GRD-001',
    sourceTable: 'grid_inspection_records',
    // 用"人员+日期"拼唯一键，避免同一缺次多次计数
    sourceId: payload.gridInspectionKey,
    item: `网格巡查缺次（${payload.gridLevel || ''}）`,
    score: payload.deductScore || 1,
    detail: { date: payload.date, gridLevel: payload.gridLevel },
  };
  const added = await applyDeduction(target, cycle, spec, 'GRID_MISS');
  return { affected: added ? 1 : 0, cycleId: cycle.id };
}

// --- 责任书缺签 ---

async function onRespMissing(payload, cycle, sourceTable, sourceId) {
  const target = await targetOrNull(cycle, payload.employeeId);
  if (!target) return { affected: 0, cycleId: cycle.id };
  const spec = {
    metricCode: 'HSE-KPI-RESP-002',
    sourceTable: 'safety_responsibility_forms',
    sourceId: payload.formId ?? `${payload.employeeId}-${payload.formType||'responsibility'}`,
    item: `责任书缺签1份`,
    score: 1,
    detail: { formType: payload.formType },
  };
  const added = await applyDeduction(target, cycle, spec, 'RESP_MISSING');
  return { affected: added ? 1 : 0, cycleId: cycle.id };
}

async function onRespSigned(payload, cycle, sourceTable, sourceId) {
  const target = await targetOrNull(cycle, payload.employeeId);
  if (!target) return { affected: 0, cycleId: cycle.id };
  const spec = {
    metricCode: 'HSE-KPI-RESP-002',
    sourceTable: 'safety_responsibility_forms',
    sourceId: payload.formId ?? `${payload.employeeId}-${payload.formType||'responsibility'}`,
  };
  const removed = await revokeDeduction(target, cycle, spec, 'RESP_SIGNED');
  return { affected: removed ? 1 : 0, cycleId: cycle.id };
}

// --- 上级任务逾期 ---

async function onTaskOverdue(payload, cycle, sourceTable, sourceId) {
  const target = await targetOrNull(cycle, payload.assigneeId);
  if (!target) return { affected: 0, cycleId: cycle.id };
  const spec = {
    metricCode: 'HSE-KPI-RESP-003',
    sourceTable: 'hse_tasks',
    sourceId: payload.taskId,
    item: `上级任务逾期未完成1项`,
    score: 3,
    detail: { title: payload.title, deadline: payload.deadline },
  };
  const added = await applyDeduction(target, cycle, spec, 'TASK_OVERDUE');
  return { affected: added ? 1 : 0, cycleId: cycle.id };
}

async function onTaskDone(payload, cycle, sourceTable, sourceId) {
  const target = await targetOrNull(cycle, payload.assigneeId);
  if (!target) return { affected: 0, cycleId: cycle.id };
  const spec = {
    metricCode: 'HSE-KPI-RESP-003',
    sourceTable: 'hse_tasks',
    sourceId: payload.taskId,
  };
  const removed = await revokeDeduction(target, cycle, spec, 'TASK_DONE');
  return { affected: removed ? 1 : 0, cycleId: cycle.id };
}

// --- 安全会议缺席 ---

async function onMeetingAbsent(payload, cycle, sourceTable, sourceId) {
  const target = await targetOrNull(cycle, payload.employeeId);
  if (!target) return { affected: 0, cycleId: cycle.id };
  const spec = {
    metricCode: 'HSE-KPI-RESP-004',
    sourceTable: 'meeting_records',
    // source_id 为 bigint 列，必须用数值型 id；meetingKey 仅作事件日志幂等键
    sourceId: payload.recordId ?? payload.meetingRecordId,
    item: `安全会议缺席1次`,
    score: 2,
    detail: { meetingDate: payload.date, meetingSubject: payload.subject },
  };
  const added = await applyDeduction(target, cycle, spec, 'MEETING_ABSENT');
  return { affected: added ? 1 : 0, cycleId: cycle.id };
}

async function onMeetingAttend(payload, cycle, sourceTable, sourceId) {
  const target = await targetOrNull(cycle, payload.employeeId);
  if (!target) return { affected: 0, cycleId: cycle.id };
  const spec = {
    metricCode: 'HSE-KPI-RESP-004',
    sourceTable: 'meeting_records',
    sourceId: payload.recordId ?? payload.meetingRecordId,
  };
  const removed = await revokeDeduction(target, cycle, spec, 'MEETING_ATTEND');
  return { affected: removed ? 1 : 0, cycleId: cycle.id };
}

module.exports = {
  EVENT_TYPES,
  EVENT_STATUS,
  publish,
  consume,
  retryPendingEvents,
  listEvents,
  // 暴露内部处理器便于定时任务触发单类补偿
  onGridMiss,
};