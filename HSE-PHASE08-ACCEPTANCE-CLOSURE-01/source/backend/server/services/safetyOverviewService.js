/**
 * 安全总览聚合服务（HSE-SAFETY-OVERVIEW-REAL-IMPLEMENTATION-01）
 *
 * 定位：项目公司级「安全总览」唯一只读聚合入口（GET /api/hse/safety-overview/summary）。
 *
 * 为什么不复用既有总览接口（WP-05 取证结论，详见交付报告 §2）：
 *   1. routes/overview.js stats/summary 用 `catch (e) {}` 吞掉全部数据库异常并返回 0
 *      —— 恰好违反本任务「不得将系统性数据库异常吞掉后伪装成正常零数据」；
 *   2. overview.js 的三违统计查 violations 死表（三违活数据在 violation_records）；
 *   3. 无检查（grid_inspection_records）、目标职责、组织结构域，且无空数据/异常语义区分。
 *
 * 统计口径（全部来自 dev 库只读探针实测，2026-11-29）：
 *   - 隐患(hazards 旧链)：status 仅 closed/discovered 两态；逾期 = deadline_date <
 *     CURRENT_DATE 且 status<>'closed'；组织归属看 org_unit_id（NULL 记「未归属」，
 *     不得随意归入部门）；本期按 hazard_date（业务发现日期）计。
 *   - 隐患新链(hazard_record)：status open/processing/discovered；复查 review_status
 *     pending/rejected；与旧链互不引用（WP-04-1/2：两域分开统计，不合并）。
 *   - 整改(rectification_task)：逾期 = deadline_date < CURRENT_DATE 且
 *     actual_completion_date IS NULL（按业务事实计，不猜测状态枚举语义）；
 *     复查复核(review_record)只报 is_deleted=false 计数。
 *   - 检查(grid_inspection_records)：⚠️ 无 is_deleted 列（探针实测 42703），统计含
 *     全量历史并在 sourceNote 声明；need_rectification='是' 计待整改检查。
 *   - 三违(violation_records 活表)：status 为中文枚举（dev 实测全量「待处理」），
 *     只报 statusBreakdown 真实分组，不猜测状态语义；本期按 violation_date 计。
 *   - 培训：plans（status approved/draft）与 records（training_date/hours_actual）
 *     分开；覆盖 = records COUNT(DISTINCT employee_id)。
 *   - 事故(accidents)：status 中文枚举（已结案/处理中），只报真实分组；本期按
 *     accident_date 计。
 *   - 目标职责：复用 targetVersionService.getConfirmedTargetsForYear（FIX-01 降级
 *     语义：无 schema/无生效版本 → null = 未配置），不在总览层伪造完成率；
 *     actual/完成率归属考核分析页，本接口只报配置语义。
 *   - 组织(hse_org_unit)：org_type company/department/center/town_center 分层展示，
 *     不混层；E2E 测试残留组织按系统真实数据原样展示（不做名称过滤硬编码）。
 *
 * 时间语义（WP-04-5）：累计（cumulative，全历史）与本期（period，year[/month] 范围）
 * 分开返回，不混用。
 *
 * 异常语义（WP-05 / FIX-01 修正）：
 *   - 单域缺表(42P01)/缺列(42703) → status:'schema_missing'（前端显示「暂不可用」，非 0）；
 *   - 单域其他异常 → status:'error'（真实故障上浮，不伪装 0）；
 *   - 整体数据库不可用 → 整体 error 描述符（reason=DATABASE_UNAVAILABLE），
 *     绝不返回全 0 假正常。
 *   ⭐FIX-01（WP-02）：不依赖 config/db.isConnected() 静态连接标志（生产环境恒为
 *     true、开发环境 DB 故障后仅置 flag，均不能反映运行时真实可用性）——改用
 *     请求级真实探针（SELECT 1）判定整体可用性；且域查询阶段命中连接类错误
 *     （08xxx/57P01-03/53300/ECONNREFUSED 等）时按整体断连处理，不再把数据库
 *     离线降级为逐域 status:'error' 的伪正常 payload。不改全局连接池行为，
 *     不影响其他业务模块的连接语义。
 * 只读：本服务零 INSERT/UPDATE/DDL。
 */

const { pool } = require('../config/db');
const targetVersionService = require('./targetVersionService');

function ok(payload, message) {
  return { __t: 'json', payload, message };
}
function err(code, message, extra) {
  return { __t: 'json', error: { code, message, ...(extra || {}) } };
}

/** PostgreSQL/驱动连接类错误识别（整体断连判定，可测试） */
const CONNECTION_ERROR_CODES = new Set([
  '08000', '08001', '08003', '08006', '08007', '08P01', // connection_exception 系列
  '57P01', '57P02', '57P03', // admin shutdown / crash shutdown / cannot connect now
  '53300', // too_many_connections
]);
function isConnectionClassError(e) {
  if (!e) return false;
  if (CONNECTION_ERROR_CODES.has(e.code)) return true;
  const msg = String(e.message || '');
  return /ECONNREFUSED|ECONNRESET|ETIMEDOUT|EPIPE|connection terminated|Connection terminated|the database system is (shutting down|starting up)|too many clients|pool.*(draining|ending)|no connection to the server|could not connect/i.test(msg);
}

/** 单域异常分类（可测试）：缺表/缺列 → schema_missing；连接类 → connection（由汇总层升级为整体断连）；其余 → error 上浮 */
function classifyDomainError(e) {
  if (e && e.code === '42P01') {
    return { status: 'schema_missing', reason: 'TABLE_MISSING', message: String(e.message || '') };
  }
  if (e && e.code === '42703') {
    return { status: 'schema_missing', reason: 'COLUMN_MISSING', message: String(e.message || '') };
  }
  if (isConnectionClassError(e)) {
    return { status: 'error', reason: 'CONNECTION_FAILURE', message: String(e.message || '') };
  }
  return { status: 'error', reason: 'UNEXPECTED_DB_ERROR', message: String((e && e.message) || e || '') };
}

/**
 * 整体数据库可用性探针（请求级真实判定，FIX-01 WP-02）。
 * 仅服务内部使用，不改 config/db 全局行为；探针为最轻量 SELECT 1，
 * 任一失败即视为整体不可用（探针失败不存在「业务性失败」的可能）。
 */
async function checkOverallDb() {
  const startedAt = Date.now();
  try {
    await pool.query('SELECT 1');
    return { available: true, probeLatencyMs: Date.now() - startedAt };
  } catch (e) {
    return {
      available: false,
      probeLatencyMs: Date.now() - startedAt,
      reason: isConnectionClassError(e) ? 'CONNECTION_FAILURE' : 'PROBE_ERROR',
      message: String((e && e.message) || e || ''),
    };
  }
}

const OVERALL_UNAVAILABLE_CODE = -1;
const OVERALL_UNAVAILABLE_MESSAGE = '数据库整体不可用：安全总览拒绝返回统计数据（不返回占位数据、不返回全 0 假正常）';

/** 整体断连 error 描述符（稳定、可识别：reason=DATABASE_UNAVAILABLE） */
function overallUnavailableError(probe, affectedDomains) {
  return err(
    OVERALL_UNAVAILABLE_CODE,
    `${OVERALL_UNAVAILABLE_MESSAGE}（probe=${probe.reason}: ${probe.message}）`,
    {
      reason: 'DATABASE_UNAVAILABLE',
      probe: { reason: probe.reason, message: probe.message, probeLatencyMs: probe.probeLatencyMs },
      ...(affectedDomains ? { affectedDomains } : {}),
    },
  );
}

function n(v) {
  if (v == null) return 0;
  const x = Number(v);
  return Number.isFinite(x) ? x : 0;
}

/** 计算本期范围（month 缺省 = 全年） */
function periodRange(year, month) {
  const y = Number(year);
  if (month) {
    const m = Number(month);
    const start = `${y}-${String(m).padStart(2, '0')}-01`;
    const endDt = new Date(Date.UTC(y, m, 0)); // 月末
    const end = `${y}-${String(m).padStart(2, '0')}-${String(endDt.getUTCDate()).padStart(2, '0')}`;
    return { start, end, label: `${y}年${m}月` };
  }
  return { start: `${y}-01-01`, end: `${y}-12-31`, label: `${y}年` };
}

function groupRows(rows, keyExpr, valExpr) {
  const out = {};
  for (const r of rows) out[r.k ?? '未知'] = n(r[valExpr]);
  return out;
}

// ---- 各业务域 runner：每个域独立 try/catch，返回 {status, ...data} ----

async function runHazardDomain(period) {
  const base = await pool.query(
    `SELECT COUNT(*) AS total,
            COUNT(*) FILTER (WHERE status <> 'closed') AS open_cnt,
            COUNT(*) FILTER (WHERE status = 'closed') AS closed_cnt,
            COUNT(*) FILTER (WHERE deadline_date IS NOT NULL AND deadline_date < CURRENT_DATE AND status <> 'closed') AS overdue_cnt,
            COUNT(*) FILTER (WHERE org_unit_id IS NOT NULL) AS org_attributed,
            COUNT(*) FILTER (WHERE org_unit_id IS NULL) AS org_unattributed
     FROM hazards WHERE is_deleted = false`,
  );
  const periodR = await pool.query(
    `SELECT COUNT(*) AS n, MIN(hazard_date) AS first_date, MAX(hazard_date) AS last_date
     FROM hazards WHERE is_deleted = false AND hazard_date >= $1 AND hazard_date <= $2`,
    [period.start, period.end],
  );
  const lvl = await pool.query(
    `SELECT COALESCE(hazard_level, '未定级') AS k, COUNT(*) AS v FROM hazards
     WHERE is_deleted = false GROUP BY 1 ORDER BY v DESC`,
  );
  const b = base.rows[0];
  return {
    status: 'ok',
    source: 'hazards（旧隐患链）',
    sourceNote: '与 hazard_record 新链、整改域互不合并（WP-04）',
    cumulative: {
      total: n(b.total),
      open: n(b.open_cnt),
      closed: n(b.closed_cnt),
      overdue: n(b.overdue_cnt),
      orgAttributed: n(b.org_attributed),
      orgUnattributed: n(b.org_unattributed),
    },
    period: { count: n(periodR.rows[0].n) },
    byLevel: groupRows(lvl.rows, 'k', 'v'),
  };
}

async function runHazardRecordDomain(period) {
  const base = await pool.query(
    `SELECT COUNT(*) AS total,
            COUNT(*) FILTER (WHERE status = 'open') AS open_cnt,
            COUNT(*) FILTER (WHERE status = 'processing') AS processing_cnt,
            COUNT(*) FILTER (WHERE review_status = 'pending') AS review_pending,
            COUNT(*) FILTER (WHERE review_status = 'rejected') AS review_rejected,
            COUNT(*) FILTER (WHERE is_closed = true) AS closed_cnt
     FROM hazard_record WHERE is_deleted = false`,
  );
  const periodR = await pool.query(
    `SELECT COUNT(*) AS n FROM hazard_record
     WHERE is_deleted = false AND created_at::date >= $1 AND created_at::date <= $2`,
    [period.start, period.end],
  );
  const b = base.rows[0];
  return {
    status: 'ok',
    source: 'hazard_record（新隐患链）',
    sourceNote: '独立于 hazards 旧链统计，不合并',
    cumulative: {
      total: n(b.total),
      open: n(b.open_cnt),
      processing: n(b.processing_cnt),
      reviewPending: n(b.review_pending),
      reviewRejected: n(b.review_rejected),
      closed: n(b.closed_cnt),
    },
    period: { count: n(periodR.rows[0].n) },
  };
}

async function runRectificationDomain(period) {
  const base = await pool.query(
    `SELECT COUNT(*) AS total,
            COUNT(*) FILTER (WHERE deadline_date IS NOT NULL AND deadline_date < CURRENT_DATE AND actual_completion_date IS NULL) AS overdue_cnt,
            COUNT(*) FILTER (WHERE actual_completion_date IS NOT NULL) AS completed_cnt
     FROM rectification_task WHERE is_deleted = false`,
  );
  const st = await pool.query(
    `SELECT COALESCE(status, '未定') AS k, COUNT(*) AS v FROM rectification_task
     WHERE is_deleted = false GROUP BY 1 ORDER BY v DESC`,
  );
  const review = await pool.query(`SELECT COUNT(*) AS n FROM review_record WHERE is_deleted = false`);
  const periodR = await pool.query(
    `SELECT COUNT(*) AS n FROM rectification_task
     WHERE is_deleted = false AND created_at::date >= $1 AND created_at::date <= $2`,
    [period.start, period.end],
  );
  const b = base.rows[0];
  return {
    status: 'ok',
    source: 'rectification_task + review_record（标准整改复查域）',
    sourceNote: '逾期按 deadline_date 超期且未实际完成计；不与隐患两链混算',
    cumulative: {
      total: n(b.total),
      overdue: n(b.overdue_cnt),
      completed: n(b.completed_cnt),
      reviewRecords: n(review.rows[0].n),
    },
    period: { count: n(periodR.rows[0].n) },
    byStatus: groupRows(st.rows, 'k', 'v'),
  };
}

async function runInspectionDomain(period) {
  const base = await pool.query(
    `SELECT COUNT(*) AS total,
            COUNT(*) FILTER (WHERE need_rectification = '是') AS need_rectification,
            COUNT(*) FILTER (WHERE need_rectification = '否') AS no_rectification
     FROM grid_inspection_records`,
  );
  const periodR = await pool.query(
    `SELECT COUNT(*) AS n, MIN(inspection_date) AS first_date, MAX(inspection_date) AS last_date
     FROM grid_inspection_records WHERE inspection_date >= $1 AND inspection_date <= $2`,
    [period.start, period.end],
  );
  const b = base.rows[0];
  return {
    status: 'ok',
    source: 'grid_inspection_records（网格巡查检查域）',
    sourceNote: '该表无 is_deleted 列（探针实测），统计为全量记录',
    cumulative: {
      total: n(b.total),
      needRectification: n(b.need_rectification),
      noRectification: n(b.no_rectification),
    },
    period: { count: n(periodR.rows[0].n) },
  };
}

async function runViolationDomain(period) {
  const base = await pool.query(
    `SELECT COUNT(*) AS total FROM violation_records WHERE is_deleted = false`,
  );
  const periodR = await pool.query(
    `SELECT COUNT(*) AS n FROM violation_records
     WHERE is_deleted = false AND violation_date >= $1 AND violation_date <= $2`,
    [period.start, period.end],
  );
  const st = await pool.query(
    `SELECT COALESCE(status, '未定') AS k, COUNT(*) AS v FROM violation_records
     WHERE is_deleted = false GROUP BY 1 ORDER BY v DESC LIMIT 10`,
  );
  const lv = await pool.query(
    `SELECT COALESCE(violation_level, '未定级') AS k, COUNT(*) AS v FROM violation_records
     WHERE is_deleted = false GROUP BY 1 ORDER BY v DESC LIMIT 10`,
  );
  return {
    status: 'ok',
    source: 'violation_records（三违活数据表）',
    sourceNote: '不查 violations 死表；状态为真实分组，不猜测枚举语义',
    cumulative: { total: n(base.rows[0].total) },
    period: { count: n(periodR.rows[0].n) },
    statusBreakdown: groupRows(st.rows, 'k', 'v'),
    byLevel: groupRows(lv.rows, 'k', 'v'),
  };
}

async function runTrainingDomain(period) {
  const plans = await pool.query(
    `SELECT COALESCE(status, '未定') AS k, COUNT(*) AS v FROM training_plans
     WHERE is_deleted = false GROUP BY 1`,
  );
  const records = await pool.query(
    `SELECT COUNT(*) AS total,
            COALESCE(SUM(hours_actual), 0) AS total_hours,
            COUNT(DISTINCT employee_id) FILTER (WHERE employee_id IS NOT NULL) AS covered_employees
     FROM training_records WHERE is_deleted = false`,
  );
  const periodR = await pool.query(
    `SELECT COUNT(*) AS n FROM training_records
     WHERE is_deleted = false AND training_date >= $1 AND training_date <= $2`,
    [period.start, period.end],
  );
  const r = records.rows[0];
  return {
    status: 'ok',
    source: 'training_plans + training_records',
    sourceNote: '覆盖人数 = 培训记录关联员工去重计数',
    cumulative: {
      planTotal: plans.rows.reduce((s, x) => s + n(x.v), 0),
      recordTotal: n(r.total),
      totalHours: Number(r.total_hours) || 0,
      coveredEmployees: n(r.covered_employees),
    },
    period: { count: n(periodR.rows[0].n) },
    plansByStatus: groupRows(plans.rows, 'k', 'v'),
  };
}

async function runAccidentDomain(period) {
  const base = await pool.query(
    `SELECT COUNT(*) AS total FROM accidents WHERE is_deleted = false`,
  );
  const periodR = await pool.query(
    `SELECT COUNT(*) AS n, MIN(accident_date) AS first_date, MAX(accident_date) AS last_date
     FROM accidents WHERE is_deleted = false AND accident_date >= $1 AND accident_date <= $2`,
    [period.start, period.end],
  );
  const st = await pool.query(
    `SELECT COALESCE(status, '未定') AS k, COUNT(*) AS v FROM accidents
     WHERE is_deleted = false GROUP BY 1 ORDER BY v DESC LIMIT 10`,
  );
  return {
    status: 'ok',
    source: 'accidents（事故管理域）',
    sourceNote: '状态为真实分组，不猜测枚举语义',
    cumulative: { total: n(base.rows[0].total) },
    period: { count: n(periodR.rows[0].n) },
    statusBreakdown: groupRows(st.rows, 'k', 'v'),
  };
}

async function runTargetsDomain(year) {
  // 复用 FIX-01 降级语义：schema 缺失/无生效版本 → null = 未配置（不伪造目标值）
  const confirmed = await targetVersionService.getConfirmedTargetsForYear(Number(year));
  const indicators = confirmed ? Object.entries(confirmed.indicators || {}) : [];
  return {
    status: 'ok',
    source: 'hse_target_contracts + hse_target_contract_indicators（经 targetVersionService）',
    sourceNote: 'actual 与完成率归属考核分析页，此处只报目标配置语义',
    targetStatus: confirmed && indicators.length > 0 ? 'configured' : 'unconfigured',
    version: confirmed ? confirmed.version : null,
    allVersionsCount: confirmed ? (confirmed.allVersions || []).length : 0,
    indicators: indicators.map(([key, v]) => ({
      key,
      name: v.indicatorName,
      unit: v.targetUnit,
      category: v.category,
      targetValue: v.targetValue,
    })),
  };
}

async function runOrgDomain() {
  const typeRows = await pool.query(
    `SELECT org_type, COUNT(*) AS n FROM hse_org_unit WHERE is_deleted = false GROUP BY 1 ORDER BY 1`,
  );
  const units = await pool.query(
    `SELECT id, org_name, org_type, parent_id, sort_order FROM hse_org_unit
     WHERE is_deleted = false ORDER BY org_type, sort_order NULLS LAST, org_name`,
  );
  const counts = {};
  for (const r of typeRows.rows) counts[r.org_type] = n(r.n);
  return {
    status: 'ok',
    source: 'hse_org_unit',
    sourceNote: '按 org_type 分层展示（company/department/center/town_center），不混层',
    counts,
    units: units.rows.map((r) => ({
      id: n(r.id),
      name: r.org_name,
      type: r.org_type,
      parentId: r.parent_id != null ? n(r.parent_id) : null,
    })),
  };
}

// ---- 汇总入口 ----

/**
 * GET /api/hse/safety-overview/summary?year=2026&month=11
 * year 缺省 = 当前年；month 可选 1-12（缺省 = 全年）。
 *
 * 整体可用性判定（FIX-01 WP-02）：
 *   1. 请求级探针 SELECT 1（不依赖 isConnected() 静态标志）；
 *   2. 探针失败 → 整体 err(-1) reason=DATABASE_UNAVAILABLE；
 *   3. 域查询阶段任一域命中连接类错误（运行时断连）→ 同样整体
 *      err(-1) DATABASE_UNAVAILABLE（不把断连降级为逐域 error 的伪正常）；
 *   4. 其余按单域语义（schema_missing / error / ok 空数据）独立降级。
 */
async function summary(query) {
  const probe = await checkOverallDb();
  if (!probe.available) {
    return overallUnavailableError(probe);
  }
  const y = Number(query.year) || new Date().getFullYear();
  const m = query.month ? Number(query.month) : null;
  if (m !== null && !(m >= 1 && m <= 12)) {
    return err(-2, 'month 参数非法（应为 1-12）');
  }
  const period = periodRange(y, m);

  const runners = [
    ['hazard', () => runHazardDomain(period)],
    ['hazardRecord', () => runHazardRecordDomain(period)],
    ['rectification', () => runRectificationDomain(period)],
    ['inspection', () => runInspectionDomain(period)],
    ['violation', () => runViolationDomain(period)],
    ['training', () => runTrainingDomain(period)],
    ['accident', () => runAccidentDomain(period)],
    ['targets', () => runTargetsDomain(y)],
    ['org', () => runOrgDomain()],
  ];

  const domains = {};
  await Promise.all(
    runners.map(async ([name, fn]) => {
      try {
        domains[name] = await fn();
      } catch (e) {
        // 单域降级：可识别、可测试；系统性异常不以 0 伪装（WP-05/FIX-01）
        domains[name] = classifyDomainError(e);
      }
    }),
  );

  // 运行时断连升级：探针通过后连接才断开的场景，各域会捕获连接类错误——
  // 此时整体判定为不可用，返回稳定整体失败语义（非逐域 error 伪正常 payload）。
  const connectionFailedDomains = Object.keys(domains).filter(
    (k) => domains[k].reason === 'CONNECTION_FAILURE',
  );
  if (connectionFailedDomains.length > 0) {
    return overallUnavailableError(
      { reason: 'RUNTIME_DISCONNECT', message: '探针通过后域查询阶段发生连接类错误（运行时断连）', probeLatencyMs: probe.probeLatencyMs },
      connectionFailedDomains,
    );
  }

  let domainsOk = 0;
  let domainsSchemaMissing = 0;
  let domainsError = 0;
  for (const k of Object.keys(domains)) {
    if (domains[k].status === 'ok') domainsOk += 1;
    else if (domains[k].status === 'schema_missing') domainsSchemaMissing += 1;
    else domainsError += 1;
  }

  return ok(
    {
      meta: {
        period: {
          year: y,
          month: m,
          label: period.label,
          rangeStart: period.start,
          rangeEnd: period.end,
        },
        generatedAt: new Date().toISOString(),
        scope: 'company',
        scopeNote: '项目公司级统计（宁津项目公司组织树），不含集团/区域口径',
        dbStatus: { status: 'available', probeLatencyMs: probe.probeLatencyMs, judgedBy: 'request-probe' },
      },
      domains,
      integrity: { domainsOk, domainsSchemaMissing, domainsError },
    },
    '安全总览聚合统计成功',
  );
}

module.exports = { summary, periodRange, classifyDomainError, checkOverallDb, isConnectionClassError };
