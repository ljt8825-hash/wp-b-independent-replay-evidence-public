/**
 * W1 统计口径统一服务（statisticsTrustService）
 *
 * 背景：
 *   `routes/hse-statistics.js` 过去把 hse_events 当作隐患/三违/事故统计源，
 *   而 hse_events 只有 16 行 accident 数据，导致统计恒 0/16，与业务明细
 *   （hazards 110、violation_records 2506、accidents 55）严重不一致。
 *
 * 本模块为五个业务域提供统一统计口径：
 *   hazards        → hazards
 *   violations     → violation_records
 *   accidents      → accidents
 *   trainings      → training_records
 *   inspections    → inspection_record
 *
 * 统一处理：
 *   1. 软删：COALESCE(is_deleted, false) = false
 *   2. 状态：隐患复用 hazardStatusVocab（与 hazardService 同源，closed 集合含历史兼容值）；
 *      其它域使用本文件登记的 closed/processing/pending_review/discovered 词表。
 *   3. 时间范围：可选 startDate/endDate（YYYY-MM-DD，闭区间，按各域业务日期列）
 *   4. 组织范围：公司级角色（COMPANY_LEVEL_ROLES）全量；其余角色一律走
 *      hazardScope.resolveIdentityOrgScope（users.employee_id → employee_assignment
 *      → hse_org_unit 子树）。解析失败 fail-closed，返回 restricted+unavailable。
 *   5. 无数据返回 0；但「查询失败 / DB 离线 / 范围无法确认」必须标记
 *      unavailable/degraded，不得把未知伪装成真实 0。
 *
 * 组织归属列（已用 information_schema 实测）：
 *   hazards.responsible_dept_id
 *   violation_records 无 dept 列 → 经 violator_id / inspector_id 关联 employee_assignment
 *   accidents.party_dept_id / responsibility_team_id
 *   training_records.dept_id
 *   inspection_record.employee_id → employee_assignment
 */

const { pool, isConnected } = require('../config/db');
const { resolveIdentityOrgScope } = require('./hazardScope');
const {
  HAZARD_STATUS,
  statusValuesOf,
} = require('./hazardStatusVocab');

// 公司级（全量）角色：与项目角色规范一致。其余角色一律按身份链收敛，不扩大权限。
const COMPANY_LEVEL_ROLES = Object.freeze([
  'admin',
  'system_admin',
  'hse_manager',
  'group_admin',
  'general_manager',
]);

const DOMAINS = Object.freeze([
  'hazards',
  'violations',
  'accidents',
  'trainings',
  'inspections',
]);

// 各域状态词表（读取归一；与明细列表口径一致）。
// 隐患词表来自 hazardStatusVocab，禁止在此另写一份。
const STATUS_VOCAB = Object.freeze({
  hazards: Object.freeze({
    closed: statusValuesOf(HAZARD_STATUS.CLOSED),
    processing: statusValuesOf(HAZARD_STATUS.PROCESSING),
    pending_review: statusValuesOf(HAZARD_STATUS.PENDING_REVIEW),
    discovered: statusValuesOf(HAZARD_STATUS.DISCOVERED),
  }),
  violations: Object.freeze({
    closed: ['已关闭', '已整改', '已验收', '已完成', 'closed', 'completed'],
    processing: ['整改中', '处理中', 'processing'],
    pending_review: ['待复查', 'pending_review'],
    discovered: ['待处理', '发现', '未完成', 'discovered'],
  }),
  accidents: Object.freeze({
    closed: ['已结案', '已关闭', '已完成', 'closed', 'completed'],
    processing: ['处理中', '整改中', 'processing'],
    pending_review: ['待复查', 'pending_review'],
    discovered: ['已上报', '待处理', 'pending', '发现', 'discovered'],
  }),
  trainings: Object.freeze({
    closed: ['合格', '通过', 'pass', 'completed'],
    processing: [],
    pending_review: [],
    discovered: [],
  }),
  inspections: Object.freeze({
    closed: ['合格', '正常', '通过', 'pass'],
    processing: [],
    pending_review: [],
    discovered: [],
  }),
  // B 线：整改台账（hse_rectifications）状态词表，仅用于趋势完成数判定
  rectifications: Object.freeze({
    closed: ['已整改', '已关闭', '已完成', '已验收', 'closed', 'completed'],
    processing: ['整改中', '处理中', 'processing'],
    pending_review: ['待复查', 'pending_review'],
    discovered: ['待整改', '待处理', 'pending', 'discovered'],
  }),
});

const DOMAIN_TABLES = Object.freeze({
  hazards: 'hazards',
  violations: 'violation_records',
  accidents: 'accidents',
  trainings: 'training_records',
  inspections: 'inspection_record',
});

// 各域业务日期列（时间范围过滤使用）
const DOMAIN_DATE_COLUMNS = Object.freeze({
  hazards: 'hazard_date',
  violations: 'violation_date',
  accidents: 'accident_date',
  trainings: 'training_date',
  inspections: 'inspection_time',
});

function isCompanyLevelRole(user) {
  return Boolean(user && COMPANY_LEVEL_ROLES.includes(user.role));
}

function isUnavailableScope(scope) {
  return Boolean(scope && scope.restricted === true && scope.allowed !== true);
}

/**
 * 解析统计使用的组织范围。
 * @returns {Promise<{restricted:boolean, allowed:boolean, orgUnitIds:number[]|null,
 *   baseOrgUnitIds:number[], employeeId:number|null, reason:string|null}>}
 */
async function resolveStatisticsScope(user) {
  if (isCompanyLevelRole(user)) {
    return {
      restricted: false,
      allowed: true,
      orgUnitIds: null,
      baseOrgUnitIds: [],
      employeeId: null,
      reason: null,
    };
  }
  return resolveIdentityOrgScope(user);
}

/** 解析时间范围；非法值忽略，避免把用户输入直接拼进 SQL。 */
function normalizeRange(options = {}) {
  const valid = (v) => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v);
  return {
    start: valid(options.startDate) ? options.startDate : null,
    end: valid(options.endDate) ? options.endDate : null,
  };
}

function createParamBag(initial = []) {
  const params = [...initial];
  return {
    params,
    push(value) {
      params.push(value);
      return `$${params.length}`;
    },
  };
}

function emptyDomain(domain, scope, reason, extra = {}) {
  return {
    domain,
    table: DOMAIN_TABLES[domain],
    total: 0,
    closed: 0,
    processing: 0,
    pending_review: 0,
    discovered: 0,
    unknown: 0,
    overdue: 0,
    expiring: 0,
    expired: 0,
    restricted: Boolean(scope && scope.restricted),
    unavailable: true,
    reason: reason || null,
    ...extra,
  };
}

function toInt(value) {
  const n = Number(value);
  return Number.isFinite(n) ? n : 0;
}

function normalizeDomainRow(domain, row, scope) {
  const closed = toInt(row && row.closed);
  const processing = toInt(row && row.processing);
  const pendingReview = toInt(row && row.pending_review);
  const discovered = toInt(row && row.discovered);
  const total = toInt(row && row.total);
  return {
    domain,
    table: DOMAIN_TABLES[domain],
    total,
    closed,
    processing,
    pending_review: pendingReview,
    discovered,
    unknown: Math.max(0, total - closed - processing - pendingReview - discovered),
    overdue: toInt(row && row.overdue),
    expiring: toInt(row && row.expiring),
    expired: toInt(row && row.expired),
    restricted: Boolean(scope && scope.restricted),
    unavailable: false,
    reason: null,
  };
}

/**
 * 生成某域「状态分组 + 总数 + 逾期」SQL。
 * 参数顺序：closed / processing / pending_review / discovered / [start] / [end] / [scope]
 */
function buildDomainCountSql(domain, scope, range) {
  const bag = createParamBag();
  const vocab = STATUS_VOCAB[domain];
  const closedIdx = bag.push(vocab.closed);
  const processingIdx = bag.push(vocab.processing);
  const pendingIdx = bag.push(vocab.pending_review);
  const discoveredIdx = bag.push(vocab.discovered);

  const table = DOMAIN_TABLES[domain];
  const dateCol = DOMAIN_DATE_COLUMNS[domain];
  // 培训/检查没有 status 列：分别用 result（培训优先 result，其次 assessment_result）。
  const statusExpr = domain === 'trainings'
    ? 'COALESCE(result, assessment_result)'
    : (domain === 'inspections' ? 'result' : 'status');
  const where = ['COALESCE(is_deleted, false) = false'];

  if (range.start) where.push(`${dateCol} >= ${bag.push(range.start)}::date`);
  if (range.end) where.push(`${dateCol} <= ${bag.push(range.end)}::date`);

  let orgClause = null;
  if (scope && scope.restricted === true && scope.allowed === true) {
    const idsIdx = bag.push(scope.orgUnitIds || []);
    if (domain === 'hazards') {
      orgClause = `responsible_dept_id = ANY(${idsIdx}::bigint[])`;
    } else if (domain === 'accidents') {
      orgClause = `(party_dept_id = ANY(${idsIdx}::bigint[]) OR responsibility_team_id = ANY(${idsIdx}::bigint[]))`;
    } else if (domain === 'trainings') {
      orgClause = `dept_id = ANY(${idsIdx}::bigint[])`;
    } else {
      // violations / inspections：无本表 dept 列，按当事人/检查人关联当前组织归属。
      const linkExpr = domain === 'violations'
        ? 'ea.employee_id IN (violation_records.violator_id, violation_records.inspector_id)'
        : 'ea.employee_id = inspection_record.employee_id';
      orgClause = `EXISTS (
        SELECT 1 FROM employee_assignment ea
        WHERE ${linkExpr}
          AND ea.is_current = TRUE
          AND COALESCE(ea.is_deleted, false) = false
          AND ea.status = 'active'
          AND ea.org_unit_id = ANY(${idsIdx}::bigint[])
      )`;
    }
  }
  if (orgClause) where.push(orgClause);

  const sql = `
    SELECT
      COUNT(*)::int AS total,
      COUNT(*) FILTER (WHERE ${statusExpr} = ANY(${closedIdx}::text[]))::int AS closed,
      COUNT(*) FILTER (WHERE ${statusExpr} = ANY(${processingIdx}::text[]))::int AS processing,
      COUNT(*) FILTER (WHERE ${statusExpr} = ANY(${pendingIdx}::text[]))::int AS pending_review,
      COUNT(*) FILTER (WHERE ${statusExpr} = ANY(${discoveredIdx}::text[]))::int AS discovered,
      COUNT(*) FILTER (
        WHERE COALESCE(${statusExpr}, '') <> ALL(${closedIdx}::text[])
          AND ${dateCol} IS NOT NULL
          AND ${dateCol} < CURRENT_DATE
      )::int AS overdue${domain === 'hazards' ? `,
      COUNT(*) FILTER (
        WHERE COALESCE(status, '') <> ALL(${closedIdx}::text[])
          AND deadline_date IS NOT NULL
          AND deadline_date >= CURRENT_DATE
          AND deadline_date <= CURRENT_DATE + INTERVAL '7 days'
      )::int AS expiring,
      COUNT(*) FILTER (
        WHERE COALESCE(status, '') <> ALL(${closedIdx}::text[])
          AND deadline_date IS NOT NULL
          AND deadline_date < CURRENT_DATE
      )::int AS expired` : ''}
    FROM ${table}
    WHERE ${where.join(' AND ')}
  `;

  return { sql, params: bag.params };
}

/**
 * 单域统计。
 * @param {'hazards'|'violations'|'accidents'|'trainings'|'inspections'} domain
 * @param {object} user req.user
 * @param {{startDate?:string,endDate?:string}} [options]
 */
async function getDomainStatistics(domain, user, options = {}) {
  if (!DOMAINS.includes(domain)) {
    throw new Error(`未知统计域: ${domain}`);
  }
  const scope = (options && options.scope) ? options.scope : await resolveStatisticsScope(user);

  if (isUnavailableScope(scope)) {
    return emptyDomain(domain, scope, scope.reason || 'SCOPE_UNAVAILABLE');
  }
  if (!isConnected()) {
    return emptyDomain(domain, scope, 'DB_OFFLINE', { degraded: true });
  }

  const range = normalizeRange(options);
  try {
    const { sql, params } = buildDomainCountSql(domain, scope, range);
    const result = await pool.query(sql, params);
    const normalized = normalizeDomainRow(domain, result.rows[0] || {}, scope);

    if (domain === 'inspections') {
      const hz = await pool.query(
        `SELECT COUNT(*) FILTER (WHERE is_hazard_detected IS TRUE)::int AS hazard_detected
         FROM inspection_record
         WHERE COALESCE(is_deleted, false) = false`,
      );
      normalized.hazard_detected = toInt(hz.rows[0] && hz.rows[0].hazard_detected);
    }
    return normalized;
  } catch (err) {
    return emptyDomain(domain, scope, err && err.message ? err.message : 'QUERY_FAILED');
  }
}

/**
 * 五域统一总览。任何单域失败只影响该域（unavailable），不伪造成 0。
 */
async function getStatisticsOverview(user, options = {}) {
  const scope = await resolveStatisticsScope(user);
  const degraded = !isConnected();
  const base = {
    generatedAt: new Date().toISOString(),
    degraded,
    restricted: Boolean(scope.restricted),
    unavailable: isUnavailableScope(scope) || degraded,
    reason: isUnavailableScope(scope) ? (scope.reason || 'SCOPE_UNAVAILABLE') : (degraded ? 'DB_OFFLINE' : null),
    orgUnitIds: scope.restricted && scope.allowed ? scope.orgUnitIds : null,
  };

  if (isUnavailableScope(scope) || degraded) {
    const domains = {};
    for (const d of DOMAINS) {
      domains[d] = emptyDomain(d, scope, base.reason, { degraded });
    }
    return { ...base, domains };
  }

  const results = await Promise.all(
    DOMAINS.map((d) => getDomainStatistics(d, user, { ...options, scope })),
  );
  const domains = {};
  DOMAINS.forEach((d, i) => { domains[d] = results[i]; });
  return { ...base, domains };
}

/**
 * 趋势：直接从业务台账按周/月/年分桶，不再读 hse_statistics_* 快照（其生成源是 hse_events）。
 * @returns {Promise<{data:Array, restricted:boolean, unavailable:boolean, reason:string|null}>}
 */
async function getStatisticsTrend(user, options = {}) {
  const scope = await resolveStatisticsScope(user);
  if (isUnavailableScope(scope)) {
    return { data: [], restricted: true, unavailable: true, reason: scope.reason || 'SCOPE_UNAVAILABLE' };
  }
  if (!isConnected()) {
    return { data: [], restricted: Boolean(scope.restricted), unavailable: true, reason: 'DB_OFFLINE', degraded: true };
  }

  const period = ['weekly', 'monthly', 'yearly'].includes(options.period) ? options.period : 'weekly';
  const unit = { weekly: 'week', monthly: 'month', yearly: 'year' }[period];
  const rawCount = Number(options.count);
  const count = Number.isFinite(rawCount) ? Math.max(1, Math.min(60, Math.trunc(rawCount))) : 12;

  const bag = createParamBag([count]);
  const scopeFilter = (column, alias = '') => {
    if (!(scope.restricted === true && scope.allowed === true)) return '';
    const idx = bag.push(scope.orgUnitIds || []);
    return ` AND ${alias}${column} = ANY(${idx}::bigint[])`;
  };

  const violationScope = () => {
    if (!(scope.restricted === true && scope.allowed === true)) return '';
    const idx = bag.push(scope.orgUnitIds || []);
    return ` AND EXISTS (
      SELECT 1 FROM employee_assignment ea
      WHERE ea.employee_id IN (violation_records.violator_id, violation_records.inspector_id)
        AND ea.is_current = TRUE AND COALESCE(ea.is_deleted, false) = false
        AND ea.status = 'active' AND ea.org_unit_id = ANY(${idx}::bigint[])
    )`;
  };
  const accidentScope = () => {
    if (!(scope.restricted === true && scope.allowed === true)) return '';
    const idx = bag.push(scope.orgUnitIds || []);
    return ` AND (party_dept_id = ANY(${idx}::bigint[]) OR responsibility_team_id = ANY(${idx}::bigint[]))`;
  };
  const trainingScope = scopeFilter('dept_id');

  const sql = `
    WITH buckets AS (
      SELECT generate_series(
        date_trunc('${unit}', CURRENT_DATE) - ($1::int - 1) * INTERVAL '1 ${unit}',
        date_trunc('${unit}', CURRENT_DATE),
        INTERVAL '1 ${unit}'
      ) AS bucket
    ),
    h AS (
      SELECT date_trunc('${unit}', hazard_date) AS b, COUNT(*)::int AS c
      FROM hazards
      WHERE COALESCE(is_deleted, false) = false AND hazard_date IS NOT NULL${scopeFilter('responsible_dept_id')}
      GROUP BY 1
    ),
    v AS (
      SELECT date_trunc('${unit}', violation_date) AS b, COUNT(*)::int AS c
      FROM violation_records
      WHERE COALESCE(is_deleted, false) = false AND violation_date IS NOT NULL${violationScope()}
      GROUP BY 1
    ),
    a AS (
      SELECT date_trunc('${unit}', accident_date) AS b, COUNT(*)::int AS c
      FROM accidents
      WHERE COALESCE(is_deleted, false) = false AND accident_date IS NOT NULL${accidentScope()}
      GROUP BY 1
    ),
    t AS (
      SELECT date_trunc('${unit}', training_date) AS b, COUNT(*)::int AS c
      FROM training_records
      WHERE COALESCE(is_deleted, false) = false AND training_date IS NOT NULL${trainingScope}
      GROUP BY 1
    )
    SELECT
      to_char(buckets.bucket, 'YYYY-MM-DD') AS date,
      COALESCE(h.c, 0)::int AS hazard_count,
      COALESCE(v.c, 0)::int AS violation_count,
      COALESCE(a.c, 0)::int AS accident_count,
      COALESCE(t.c, 0)::int AS training_count,
      (COALESCE(h.c, 0) + COALESCE(v.c, 0) + COALESCE(a.c, 0))::int AS event_count
    FROM buckets
    LEFT JOIN h ON h.b = buckets.bucket
    LEFT JOIN v ON v.b = buckets.bucket
    LEFT JOIN a ON a.b = buckets.bucket
    LEFT JOIN t ON t.b = buckets.bucket
    ORDER BY buckets.bucket ASC
  `;

  try {
    const r = await pool.query(sql, bag.params);
    return {
      data: r.rows.map((row) => ({
        date: row.date,
        event_count: toInt(row.event_count),
        hazard_count: toInt(row.hazard_count),
        accident_count: toInt(row.accident_count),
        violation_count: toInt(row.violation_count),
        training_count: toInt(row.training_count),
        task_total: 0,
        task_completed: 0,
        task_overdue: 0,
        completion_rate: 0,
        rectification_rate: 0,
        high_risk_count: 0,
        medium_risk_count: 0,
        low_risk_count: 0,
      })),
      restricted: Boolean(scope.restricted),
      unavailable: false,
      reason: null,
    };
  } catch (err) {
    return {
      data: [],
      restricted: Boolean(scope.restricted),
      unavailable: true,
      reason: err && err.message ? err.message : 'QUERY_FAILED',
    };
  }
}

/**
 * 部门排名：hazards / violation_records / accidents 三域按 hse_org_unit 聚合。
 * 不再 JOIN hse_events。
 */
async function getDepartmentRanking(user, options = {}) {
  const scope = await resolveStatisticsScope(user);
  if (isUnavailableScope(scope)) {
    return { list: [], restricted: true, unavailable: true, reason: scope.reason || 'SCOPE_UNAVAILABLE' };
  }
  if (!isConnected()) {
    return { list: [], restricted: Boolean(scope.restricted), unavailable: true, reason: 'DB_OFFLINE', degraded: true };
  }

  const limitRaw = Number(options.limit);
  const limit = Number.isFinite(limitRaw) ? Math.max(1, Math.min(200, Math.trunc(limitRaw))) : 50;
  const bag = createParamBag();

  const hazardScope = (() => {
    if (!(scope.restricted === true && scope.allowed === true)) return '';
    const idx = bag.push(scope.orgUnitIds || []);
    return ` AND responsible_dept_id = ANY(${idx}::bigint[])`;
  })();

  const violationScope = (() => {
    if (!(scope.restricted === true && scope.allowed === true)) return '';
    const idx = bag.push(scope.orgUnitIds || []);
    return ` AND EXISTS (
      SELECT 1 FROM employee_assignment ea
      WHERE ea.employee_id = v.violator_id
        AND ea.is_current = TRUE AND COALESCE(ea.is_deleted, false) = false
        AND ea.status = 'active' AND ea.org_unit_id = ANY(${idx}::bigint[])
    )`;
  })();

  const accidentScope = (() => {
    if (!(scope.restricted === true && scope.allowed === true)) return '';
    const idx = bag.push(scope.orgUnitIds || []);
    return ` AND (party_dept_id = ANY(${idx}::bigint[]) OR responsibility_team_id = ANY(${idx}::bigint[]))`;
  })();

  let orgFilter = 'o.is_deleted IS NOT TRUE';
  if (scope.restricted === true && scope.allowed === true) {
    orgFilter += ` AND o.id = ANY(${bag.push(scope.orgUnitIds || [])}::bigint[])`;
  }

  const limitIdx = bag.push(limit);
  const sql = `
    WITH h AS (
      SELECT responsible_dept_id AS org_id, COUNT(*)::int AS c
      FROM hazards
      WHERE COALESCE(is_deleted, false) = false AND responsible_dept_id IS NOT NULL${hazardScope}
      GROUP BY 1
    ),
    v AS (
      SELECT ea.org_unit_id AS org_id, COUNT(DISTINCT v.id)::int AS c
      FROM violation_records v
      JOIN employee_assignment ea
        ON ea.employee_id = v.violator_id
       AND ea.is_current = TRUE
       AND COALESCE(ea.is_deleted, false) = false
       AND ea.status = 'active'
      WHERE COALESCE(v.is_deleted, false) = false${violationScope}
      GROUP BY 1
    ),
    a AS (
      SELECT COALESCE(party_dept_id, responsibility_team_id) AS org_id, COUNT(*)::int AS c
      FROM accidents
      WHERE COALESCE(is_deleted, false) = false
        AND COALESCE(party_dept_id, responsibility_team_id) IS NOT NULL${accidentScope}
      GROUP BY 1
    )
    SELECT
      o.id AS department_id,
      o.org_name AS department_name,
      COALESCE(h.c, 0)::int AS hazard_count,
      COALESCE(v.c, 0)::int AS violation_count,
      COALESCE(a.c, 0)::int AS accident_count,
      (COALESCE(h.c, 0) + COALESCE(v.c, 0) + COALESCE(a.c, 0))::int AS event_count
    FROM hse_org_unit o
    LEFT JOIN h ON h.org_id = o.id
    LEFT JOIN v ON v.org_id = o.id
    LEFT JOIN a ON a.org_id = o.id
    WHERE ${orgFilter}
    ORDER BY event_count DESC, o.id ASC
    LIMIT ${limitIdx}
  `;

  try {
    const r = await pool.query(sql, bag.params);
    const list = r.rows.map((row, index) => ({
      ranking: index + 1,
      department_id: row.department_id,
      department_name: row.department_name,
      event_count: toInt(row.event_count),
      hazard_count: toInt(row.hazard_count),
      violation_count: toInt(row.violation_count),
      accident_count: toInt(row.accident_count),
      task_total: 0,
      task_completed: 0,
      task_overdue: 0,
      completion_rate: 0,
      safety_score: 100,
    }));
    return { list, restricted: Boolean(scope.restricted), unavailable: false, reason: null };
  } catch (err) {
    return {
      list: [],
      restricted: Boolean(scope.restricted),
      unavailable: true,
      reason: err && err.message ? err.message : 'QUERY_FAILED',
    };
  }
}

/**
 * 风险趋势（B 线）：来源 risk_sources 业务台账，按 level 归并 + 业务期间分桶。
 * 不再读取 hse_statistics_* 快照（其生成入口 POST /generate 已 410，快照不再可信）。
 * @returns {Promise<{data:Array, restricted:boolean, unavailable:boolean, degraded?:boolean, reason:string|null}>}
 */
async function getRiskTrend(user, options = {}) {
  const scope = await resolveStatisticsScope(user);
  if (isUnavailableScope(scope)) {
    return { data: [], restricted: true, unavailable: true, reason: scope.reason || 'SCOPE_UNAVAILABLE' };
  }
  if (!isConnected()) {
    return { data: [], restricted: Boolean(scope.restricted), unavailable: true, degraded: true, reason: 'DB_OFFLINE' };
  }

  const period = ['weekly', 'monthly', 'yearly'].includes(options.period) ? options.period : 'monthly';
  const unit = { weekly: 'week', monthly: 'month', yearly: 'year' }[period];
  const rawCount = Number(options.count);
  const count = Number.isFinite(rawCount) ? Math.max(1, Math.min(60, Math.trunc(rawCount))) : 12;
  const bag = createParamBag([count]);

  let orgFilter = '';
  if (scope.restricted === true && scope.allowed === true) {
    const idx = bag.push(scope.orgUnitIds || []);
    orgFilter = ` AND COALESCE(responsible_dept_id, department_id) = ANY(${idx}::bigint[])`;
  }

  const sql = `
    WITH buckets AS (
      SELECT generate_series(
        date_trunc('${unit}', CURRENT_DATE) - ($1::int - 1) * INTERVAL '1 ${unit}',
        date_trunc('${unit}', CURRENT_DATE),
        INTERVAL '1 ${unit}'
      ) AS bucket
    ),
    r AS (
      SELECT date_trunc('${unit}', COALESCE(data_period::timestamp, created_at)) AS b,
        COUNT(*) FILTER (WHERE level = '一级')::int AS high_count,
        COUNT(*) FILTER (WHERE level = '二级')::int AS medium_count,
        COUNT(*) FILTER (WHERE level IN ('三级','四级'))::int AS low_count
      FROM risk_sources
      WHERE COALESCE(is_deleted, false) = false
        AND COALESCE(data_period::timestamp, created_at) IS NOT NULL${orgFilter}
      GROUP BY 1
    )
    SELECT
      to_char(buckets.bucket, 'YYYY-MM-DD') AS date,
      COALESCE(r.high_count, 0)::int AS high_risk_count,
      COALESCE(r.medium_count, 0)::int AS medium_risk_count,
      COALESCE(r.low_count, 0)::int AS low_risk_count
    FROM buckets
    LEFT JOIN r ON r.b = buckets.bucket
    ORDER BY buckets.bucket ASC
  `;

  try {
    const res = await pool.query(sql, bag.params);
    return {
      data: res.rows.map((row) => ({
        date: row.date,
        high_risk_count: toInt(row.high_risk_count),
        medium_risk_count: toInt(row.medium_risk_count),
        low_risk_count: toInt(row.low_risk_count),
      })),
      restricted: Boolean(scope.restricted),
      unavailable: false,
      reason: null,
      source: 'risk_sources',
    };
  } catch (err) {
    return {
      data: [],
      restricted: Boolean(scope.restricted),
      unavailable: true,
      reason: err && err.message ? err.message : 'QUERY_FAILED',
      source: 'risk_sources',
    };
  }
}

/**
 * 整改趋势（B 线）：来源 hse_rectifications 业务台账。
 * review_total / review_passed 在该表无对应列，返回 null 并标记 reviewUnavailable，绝不以 0 冒充。
 */
async function getRectificationTrend(user, options = {}) {
  const scope = await resolveStatisticsScope(user);
  if (isUnavailableScope(scope)) {
    return { data: [], restricted: true, unavailable: true, reviewUnavailable: true, reason: scope.reason || 'SCOPE_UNAVAILABLE' };
  }
  if (!isConnected()) {
    return { data: [], restricted: Boolean(scope.restricted), unavailable: true, degraded: true, reviewUnavailable: true, reason: 'DB_OFFLINE' };
  }

  const period = ['weekly', 'monthly', 'yearly'].includes(options.period) ? options.period : 'monthly';
  const unit = { weekly: 'week', monthly: 'month', yearly: 'year' }[period];
  const rawCount = Number(options.count);
  const count = Number.isFinite(rawCount) ? Math.max(1, Math.min(60, Math.trunc(rawCount))) : 12;
  const bag = createParamBag([count]);
  const closedIdx = bag.push(STATUS_VOCAB.rectifications.closed);

  let orgFilter = '';
  if (scope.restricted === true && scope.allowed === true) {
    const idx = bag.push(scope.orgUnitIds || []);
    orgFilter = ` AND department_id = ANY(${idx}::bigint[])`;
  }

  const sql = `
    WITH buckets AS (
      SELECT generate_series(
        date_trunc('${unit}', CURRENT_DATE) - ($1::int - 1) * INTERVAL '1 ${unit}',
        date_trunc('${unit}', CURRENT_DATE),
        INTERVAL '1 ${unit}'
      ) AS bucket
    ),
    r AS (
      SELECT date_trunc('${unit}', COALESCE(completed_at, created_at)) AS b,
        COUNT(*)::int AS total,
        COUNT(*) FILTER (WHERE completed_at IS NOT NULL OR status = ANY(${closedIdx}::text[]))::int AS done
      FROM hse_rectifications
      WHERE COALESCE(is_deleted, false) = false
        AND COALESCE(completed_at, created_at) IS NOT NULL${orgFilter}
      GROUP BY 1
    )
    SELECT
      to_char(buckets.bucket, 'YYYY-MM-DD') AS date,
      COALESCE(r.total, 0)::int AS rectification_total,
      COALESCE(r.done, 0)::int AS rectification_done,
      CASE WHEN COALESCE(r.total, 0) > 0
        THEN ROUND(COALESCE(r.done, 0)::numeric / r.total::numeric * 100, 2) ELSE 0 END AS rectification_rate
    FROM buckets
    LEFT JOIN r ON r.b = buckets.bucket
    ORDER BY buckets.bucket ASC
  `;

  try {
    const res = await pool.query(sql, bag.params);
    return {
      data: res.rows.map((row) => ({
        date: row.date,
        rectification_total: toInt(row.rectification_total),
        rectification_done: toInt(row.rectification_done),
        rectification_rate: Number(row.rectification_rate) || 0,
        review_total: null,
        review_passed: null,
      })),
      restricted: Boolean(scope.restricted),
      unavailable: false,
      reviewUnavailable: true,
      reason: null,
      source: 'hse_rectifications',
    };
  } catch (err) {
    return {
      data: [],
      restricted: Boolean(scope.restricted),
      unavailable: true,
      reviewUnavailable: true,
      reason: err && err.message ? err.message : 'QUERY_FAILED',
      source: 'hse_rectifications',
    };
  }
}

/**
 * 责任人排名（B 线）：来源 hse_tasks 业务台账，带组织范围与 unavailable 语义。
 * 不再由 routes 直接 500；无数据返回真实空列表。
 */
async function getPersonRanking(user, options = {}) {
  const scope = await resolveStatisticsScope(user);
  if (isUnavailableScope(scope)) {
    return { list: [], restricted: true, unavailable: true, reason: scope.reason || 'SCOPE_UNAVAILABLE' };
  }
  if (!isConnected()) {
    return { list: [], restricted: Boolean(scope.restricted), unavailable: true, degraded: true, reason: 'DB_OFFLINE' };
  }

  const rawLimit = Number(options.limit);
  const limit = Number.isFinite(rawLimit) ? Math.max(1, Math.min(100, Math.trunc(rawLimit))) : 20;
  const bag = createParamBag();
  let orgFilter = '';
  if (scope.restricted === true && scope.allowed === true) {
    const idx = bag.push(scope.orgUnitIds || []);
    orgFilter = ` AND t.department_id = ANY(${idx}::bigint[])`;
  }
  const limitIdx = bag.push(limit);

  const sql = `
    SELECT
      t.responsible_person_id AS person_id,
      t.responsible_person AS person_name,
      COUNT(*) FILTER (WHERE COALESCE(t.is_deleted, false) = false)::int AS task_total,
      COUNT(*) FILTER (WHERE t.status = 'completed' AND COALESCE(t.is_deleted, false) = false)::int AS task_completed,
      COUNT(*) FILTER (WHERE t.is_overdue = TRUE AND COALESCE(t.is_deleted, false) = false)::int AS task_overdue,
      CASE WHEN COUNT(*) FILTER (WHERE COALESCE(t.is_deleted, false) = false) > 0
        THEN ROUND(COUNT(*) FILTER (WHERE t.status = 'completed' AND COALESCE(t.is_deleted, false) = false)::numeric
          / COUNT(*) FILTER (WHERE COALESCE(t.is_deleted, false) = false)::numeric * 100, 2)
        ELSE 0 END AS completion_rate,
      CASE WHEN COUNT(*) FILTER (WHERE COALESCE(t.is_deleted, false) = false) > 0
        THEN ROUND(100 - (COUNT(*) FILTER (WHERE t.is_overdue = TRUE AND COALESCE(t.is_deleted, false) = false)::numeric
          / COUNT(*) FILTER (WHERE COALESCE(t.is_deleted, false) = false)::numeric * 50), 2)
        ELSE 100 END AS performance_score
    FROM hse_tasks t
    WHERE t.responsible_person IS NOT NULL${orgFilter}
    GROUP BY t.responsible_person_id, t.responsible_person
    ORDER BY performance_score DESC, completion_rate DESC
    LIMIT ${limitIdx}
  `;

  try {
    const res = await pool.query(sql, bag.params);
    const list = res.rows.map((row, index) => ({ ...row, ranking: index + 1 }));
    return { list, restricted: Boolean(scope.restricted), unavailable: false, reason: null, source: 'hse_tasks' };
  } catch (err) {
    return {
      list: [],
      restricted: Boolean(scope.restricted),
      unavailable: true,
      reason: err && err.message ? err.message : 'QUERY_FAILED',
      source: 'hse_tasks',
    };
  }
}

module.exports = {
  COMPANY_LEVEL_ROLES,
  DOMAINS,
  DOMAIN_TABLES,
  DOMAIN_DATE_COLUMNS,
  STATUS_VOCAB,
  resolveStatisticsScope,
  getDomainStatistics,
  getStatisticsOverview,
  getStatisticsTrend,
  getRiskTrend,
  getRectificationTrend,
  getPersonRanking,
  getDepartmentRanking,
  // 单测入口（纯函数）
  __buildDomainCountSql: buildDomainCountSql,
  __normalizeRange: normalizeRange,
};
