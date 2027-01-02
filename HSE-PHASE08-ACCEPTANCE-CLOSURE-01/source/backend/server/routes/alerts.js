/**
 * 告警管理路由 (alerts.js)
 * 对应前端 api/modules/alert.ts
 *
 * 功能：
 * - 分页查询告警列表（从 hazards 表查询）
 * - 告警统计
 * - 告警详情
 * - 处理/解决告警（集成 WebSocket 实时推送）
 * - 导出告警
 */

const express = require('express');
const router = express.Router();
const { success, error } = require('../middleware/response');
const { pool, isConnected } = require('../config/db');
// FIX-01：告警「解决」不再等于隐患关闭，故只保留处置类广播；
// broadcastAlertResolve 不应在告警中心被调用（正式关闭由隐患模块负责）。
const { broadcastAlertUpdate } = require('../services/wsServer');
const { columnsOf } = require('../utils/schemaCapabilities');
const { requirePermission } = require('../middleware/auth');
const hazardService = require('../services/hazardService');
// ACCEPTANCE-02 / B 线：告警中心此前直接查 hazards 且完全没有行级范围，production 账号
// 可绕过隐患清单的组织收敛读到其他单位隐患（同一个 hazards 表两套口径）。
// 这里统一接回 hazardScope 的身份链，与 /api/hazards 同源同口径。
const {
  MESSAGES: SCOPE_MESSAGES,
  resolveDataScope,
  scopeClauseFor,
  canAccessHazard,
} = require('../services/hazardScope');

/**
 * 解析当前请求的告警数据范围。
 * - scope.restricted=false：不追加条件（与隐患域一致）；
 * - restricted && !allowed：直接 403，不返回「空列表 + 200」。
 */
async function resolveAlertScope(req, res) {
  const scope = await resolveDataScope(req && req.user);
  if (scope.restricted && !scope.allowed) {
    res.status(403).json(error(403, scope.reason || SCOPE_MESSAGES.RESOLVE_FAILED));
    return null;
  }
  return scope;
}

/**
 * 把范围条件并入 conditions/params，返回下一个可用占位符序号。
 * 拒绝态（1 = 0）也走同一入口，避免各接口各自拼串导致口径漂移。
 */
function applyScopeCondition(scope, conditions, params, paramIdx) {
  const scoped = scopeClauseFor(scope, 'responsible_dept_id', paramIdx);
  if (!scoped.sql) return paramIdx;
  conditions.push(scoped.sql);
  if (scoped.params.length > 0) {
    params.push(...scoped.params);
    return paramIdx + 1;
  }
  return paramIdx;
}

// FIX-01：告警处置/解决属于隐患正式状态流转，权限与隐患清单写入口保持一致。
// 处置（discovered→processing）与提交复查（processing→pending_review）在隐患域都是 hse:hazard:update；
// 告警中心**不提供**复查（hse:hazard:review）与正式关闭（hse:hazard:close）能力。
const requireHazardUpdate = requirePermission('hse:hazard:update');

// FIX-01：统一状态机（唯一来源 services/hazardService）。
// 标准状态只有 discovered / processing / pending_review / closed 四态；
// 历史中文状态仅作为**读取侧兼容映射**，禁止作为写入值。
const HAZARD_STATUS = hazardService.HAZARD_STATUS;
const {
  toCanonicalStatus,
  statusValuesOf,
} = hazardService;

/**
 * GET /alerts
 * 分页查询告警列表（从 hazards 表）
 */
router.get('/', async (req, res, next) => {
  try {
    const page = Math.max(1, parseInt(req.query.page) || 1);
    const pageSize = Math.max(1, Math.min(100, parseInt(req.query.pageSize) || 10));
    const { level, status, keyword, startDate, endDate } = req.query;
    const offset = (page - 1) * pageSize;

    if (!isConnected()) {
      return res.json(success({ list: [], total: 0 }, '获取告警列表成功(内存模式)'));
    }

    // 列能力探测（A 线修复）：hazards 在不同环境可能缺 title / resolved_at，
    // 硬编码列名会让整条查询报「字段不存在」，再被 catch 兜成空列表 → 页面静默空数据。
    const hazardCols = await columnsOf('hazards');
    const titleExpr = hazardCols.has('title') ? 'title' : 'description';
    const resolvedSelect = hazardCols.has('resolved_at')
      ? 'resolved_at'
      : 'NULL::timestamptz AS resolved_at';

    // FIX-01：与隐患列表同口径——软删隐患不得出现在告警中心。
    // 原实现无 is_deleted 过滤，会把已删除隐患算进总数与统计，导致「告警统计 ≠ 隐患列表」。
    const scope = await resolveAlertScope(req, res);
    if (!scope) return undefined;

    const conditions = hazardCols.has('is_deleted') ? ['is_deleted = false'] : [];
    const params = [];
    let paramIdx = 1;

    if (level) {
      // 双词表：critical 覆盖 严重/重大/特别重大，warning 覆盖 警告/较大，info 覆盖 提示/一般
      conditions.push(`level = ANY($${paramIdx++})`);
      params.push(anyOf(level, LEVEL_DB_VALUES));
    }
    if (status) {
      // 双词表：new 覆盖 待处理/discovered，processing 覆盖 处理中/processing/pending_review，
      // resolved 覆盖 已关闭/已整改/已验收/closed
      conditions.push(`status = ANY($${paramIdx++})`);
      params.push(anyOf(status, STATUS_DB_VALUES));
    }
    if (keyword) {
      conditions.push(`(${titleExpr} ILIKE $${paramIdx++} OR description ILIKE $${paramIdx++})`);
      params.push(`%${keyword}%`, `%${keyword}%`);
    }
    if (startDate) {
      conditions.push(`created_at >= $${paramIdx++}`);
      params.push(startDate);
    }
    if (endDate) {
      conditions.push(`created_at <= $${paramIdx++}`);
      params.push(endDate);
    }

    // ACCEPTANCE-02 / B 线：组织范围条件必须在 whereClause 之前并入，
    // 保证 count 与 data 两条查询同源同口径（统计与下钻不得分叉）。
    paramIdx = applyScopeCondition(scope, conditions, params, paramIdx);

    const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';

    const [countResult, dataResult] = await Promise.all([
      pool.query(`SELECT COUNT(*)::int AS total FROM hazards ${whereClause}`, params),
      pool.query(
        `SELECT id, ${titleExpr} AS title, description, level, status, location, created_at, updated_at, ${resolvedSelect}
         FROM hazards
         ${whereClause}
         ORDER BY created_at DESC
         LIMIT $${paramIdx} OFFSET $${paramIdx + 1}`,
        [...params, pageSize, offset]
      )
    ]);

    const list = dataResult.rows.map(row => ({
      id: row.id,
      title: row.title,
      description: row.description,
      level: mapLevelToCode(row.level),
      status: mapStatusToCode(row.status),
      // FIX-01：标准隐患状态（discovered/processing/pending_review/closed），
      // 前端据此把「处置中」与「待复查」分开显示，避免与「已关闭」混淆
      hazardStatus: toCanonicalStatus(row.status),
      source: '系统',
      sourceId: String(row.id),
      location: row.location,
      occurredAt: row.created_at,
      resolvedAt: row.resolved_at,
    }));

    res.json(success({ list, total: countResult.rows[0]?.total || 0 }, '获取告警列表成功'));
  } catch (err) {
    console.error('[Alerts] 查询失败:', err.message);
    res.json(success({ list: [], total: 0 }, '获取告警列表成功'));
  }
});

/**
 * GET /alerts/stats
 * 告警统计
 */
router.get('/stats', async (req, res, next) => {
  try {
    if (!isConnected()) {
      return res.json(success({
        totalCount: 0, unreadCount: 0, criticalCount: 0,
        warningCount: 0, infoCount: 0, processingCount: 0, pendingReviewCount: 0, resolvedCount: 0,
      }, '获取告警统计成功'));
    }

    // FIX-01：状态与等级集合全部参数化，值来自 STATUS_DB_VALUES / LEVEL_DB_VALUES
    // 单一来源 → 告警统计与告警列表过滤、隐患列表 isResolved 过滤三处口径一致。
    const statsCols = await columnsOf('hazards');
    const statsScope = await resolveAlertScope(req, res);
    if (!statsScope) return undefined;

    // ACCEPTANCE-02 / B 线：统计必须与列表同口径，否则会通过总数泄露其他单位隐患规模。
    const statsConditions = statsCols.has('is_deleted') ? ['is_deleted = false'] : [];
    const statsParams = [
      STATUS_DB_VALUES.new,
      STATUS_DB_VALUES.processing,
      STATUS_DB_VALUES.resolved,
      statusValuesOf(HAZARD_STATUS.PENDING_REVIEW),
      LEVEL_DB_VALUES.critical,
      LEVEL_DB_VALUES.warning,
      LEVEL_DB_VALUES.info,
    ];
    applyScopeCondition(statsScope, statsConditions, statsParams, statsParams.length + 1);
    const statsWhere = statsConditions.length > 0 ? `WHERE ${statsConditions.join(' AND ')}` : '';

    const result = await pool.query(`
      SELECT
        COUNT(*)::int AS total,
        COUNT(*) FILTER (WHERE status = ANY($1::text[]))::int AS pending,
        COUNT(*) FILTER (WHERE status = ANY($2::text[]))::int AS processing,
        COUNT(*) FILTER (WHERE status = ANY($3::text[]))::int AS resolved,
        COUNT(*) FILTER (WHERE status = ANY($4::text[]))::int AS pending_review,
        COUNT(*) FILTER (WHERE level = ANY($5::text[]))::int AS critical,
        COUNT(*) FILTER (WHERE level = ANY($6::text[]))::int AS warning,
        COUNT(*) FILTER (WHERE level = ANY($7::text[]) OR level IS NULL)::int AS info
      FROM hazards ${statsWhere}
    `, statsParams);

    const row = result.rows[0] || {};
    res.json(success({
      totalCount: row.total || 0,
      unreadCount: row.pending || 0,
      criticalCount: row.critical || 0,
      warningCount: row.warning || 0,
      infoCount: row.info || 0,
      processingCount: row.processing || 0,
      resolvedCount: row.resolved || 0,
    }, '获取告警统计成功'));
  } catch (err) {
    console.error('[Alerts] 统计失败:', err.message);
    res.json(success({
      totalCount: 0, unreadCount: 0, criticalCount: 0,
      warningCount: 0, infoCount: 0, processingCount: 0, resolvedCount: 0,
    }, '获取告警统计成功'));
  }
});

/**
 * GET /alerts/statistics
 * 告警统计（适配前端 AlertStatistics 接口）
 */
router.get('/statistics', async (req, res, next) => {
  try {
    if (!isConnected()) {
      return res.json(success({
        total_alerts: 0, pending_count: 0, processing_count: 0, resolved_count: 0, closed_count: 0,
        pending_review_count: 0,
        critical_count: 0, high_count: 0, medium_count: 0, low_count: 0,
        today_count: 0, week_count: 0, month_count: 0,
        avg_response_time: 0, avg_resolve_time: 0,
      }, '获取告警统计成功'));
    }

    // FIX-01：与 /stats、列表过滤共用同一参数化状态集合（STATUS_DB_VALUES / LEVEL_DB_VALUES）
    const statCols2 = await columnsOf('hazards');
    const statScopeRes = await resolveAlertScope(req, res);
    if (!statScopeRes) return undefined;

    // ACCEPTANCE-02 / B 线：/statistics 同样并组织范围，避免用另一套口径泄露范围外规模。
    const statConditions2 = statCols2.has('is_deleted') ? ['is_deleted = false'] : [];
    const statParams2 = [
      STATUS_DB_VALUES.new,
      STATUS_DB_VALUES.processing,
      STATUS_DB_VALUES.resolved,
      statusValuesOf(HAZARD_STATUS.PENDING_REVIEW),
      LEVEL_DB_VALUES.critical,
      LEVEL_DB_VALUES.warning,
      LEVEL_DB_VALUES.info,
    ];
    applyScopeCondition(statScopeRes, statConditions2, statParams2, statParams2.length + 1);
    const statWhere2 = statConditions2.length > 0 ? `WHERE ${statConditions2.join(' AND ')}` : '';

    const result = await pool.query(`
      SELECT
        COUNT(*)::int AS total_alerts,
        COUNT(*) FILTER (WHERE status = ANY($1::text[]))::int AS pending_count,
        COUNT(*) FILTER (WHERE status = ANY($2::text[]))::int AS processing_count,
        COUNT(*) FILTER (WHERE status = ANY($3::text[]))::int AS resolved_count,
        COUNT(*) FILTER (WHERE status = ANY($3::text[]))::int AS closed_count,
        COUNT(*) FILTER (WHERE status = ANY($4::text[]))::int AS pending_review_count,
        COUNT(*) FILTER (WHERE level = ANY($5::text[]))::int AS critical_count,
        COUNT(*) FILTER (WHERE level = ANY($6::text[]))::int AS high_count,
        COUNT(*) FILTER (WHERE level = ANY($7::text[]) OR level IS NULL)::int AS medium_count,
        COUNT(*) FILTER (
          WHERE level IS NOT NULL
            AND level <> ALL($5::text[]) AND level <> ALL($6::text[]) AND level <> ALL($7::text[])
        )::int AS low_count,
        COUNT(*) FILTER (WHERE created_at >= CURRENT_DATE)::int AS today_count,
        COUNT(*) FILTER (WHERE created_at >= CURRENT_DATE - INTERVAL '7 days')::int AS week_count,
        COUNT(*) FILTER (WHERE created_at >= CURRENT_DATE - INTERVAL '30 days')::int AS month_count
      FROM hazards ${statWhere2}
    `, statParams2);

    const row = result.rows[0] || {};
    res.json(success({
      total_alerts: row.total_alerts || 0,
      pending_count: row.pending_count || 0,
      processing_count: row.processing_count || 0,
      resolved_count: row.resolved_count || 0,
      closed_count: row.closed_count || 0,
      pending_review_count: row.pending_review_count || 0,
      critical_count: row.critical_count || 0,
      high_count: row.high_count || 0,
      medium_count: row.medium_count || 0,
      low_count: row.low_count || 0,
      today_count: row.today_count || 0,
      week_count: row.week_count || 0,
      month_count: row.month_count || 0,
      avg_response_time: 0,
      avg_resolve_time: 0,
    }, '获取告警统计成功'));
  } catch (err) {
    console.error('[Alerts /statistics] 统计失败:', err.message);
    res.json(success({
      total_alerts: 0, pending_count: 0, processing_count: 0, resolved_count: 0, closed_count: 0,
      pending_review_count: 0,
      critical_count: 0, high_count: 0, medium_count: 0, low_count: 0,
      today_count: 0, week_count: 0, month_count: 0,
      avg_response_time: 0, avg_resolve_time: 0,
    }, '获取告警统计成功'));
  }
});

/**
 * GET /alerts/trend
 * 告警趋势（适配前端 AlertTrendData[] 接口）
 */
router.get('/trend', async (req, res, next) => {
  try {
    const days = Math.max(1, Math.min(30, parseInt(req.query.days) || 7));

    if (!isConnected()) {
      return res.json(success([], '获取告警趋势成功'));
    }

    // FIX-01：趋势同样使用统一等级词表（参数化）并排除软删隐患，
    // 否则 critical/high/medium/low 与 /stats 的等级口径不一致（旧实现只认旧词表）。
    const trendCols = await columnsOf('hazards');
    const trendScopeRes = await resolveAlertScope(req, res);
    if (!trendScopeRes) return undefined;

    // ACCEPTANCE-02 / B 线：趋势同样并组织范围，避免用按天计数反推其他单位隐患。
    const trendConditions = trendCols.has('is_deleted') ? ['is_deleted = false'] : [];
    const trendParams = [LEVEL_DB_VALUES.critical, LEVEL_DB_VALUES.warning, LEVEL_DB_VALUES.info];
    applyScopeCondition(trendScopeRes, trendConditions, trendParams, trendParams.length + 1);
    const trendWhere = trendConditions.length > 0 ? `AND ${trendConditions.join(' AND ')}` : '';

    const result = await pool.query(`
      SELECT
        DATE(created_at) AS date,
        COUNT(*)::int AS total,
        COUNT(*) FILTER (WHERE level = ANY($1::text[]))::int AS critical,
        COUNT(*) FILTER (WHERE level = ANY($2::text[]))::int AS high,
        COUNT(*) FILTER (WHERE level = ANY($3::text[]))::int AS medium,
        COUNT(*) FILTER (
          WHERE level IS NOT NULL
            AND level <> ALL($1::text[]) AND level <> ALL($2::text[]) AND level <> ALL($3::text[])
        )::int AS low
      FROM hazards
      WHERE created_at >= CURRENT_DATE - INTERVAL '${days} days' ${trendWhere}
      GROUP BY DATE(created_at)
      ORDER BY date ASC
    `, trendParams);

    const rowsMap = {};
    result.rows.forEach(row => { rowsMap[row.date] = row; });

    const trend = [];
    for (let i = days - 1; i >= 0; i--) {
      const d = new Date();
      d.setDate(d.getDate() - i);
      const dateStr = d.toISOString().split('T')[0];
      const row = rowsMap[dateStr] || {};
      trend.push({
        date: dateStr,
        total: row.total || 0,
        critical: row.critical || 0,
        high: row.high || 0,
        medium: row.medium || 0,
        low: row.low || 0,
      });
    }

    res.json(success(trend, '获取告警趋势成功'));
  } catch (err) {
    console.error('[Alerts /trend] 趋势查询失败:', err.message);
    res.json(success([], '获取告警趋势成功'));
  }
});

/**
 * GET /alerts/export
 * 导出告警（CSV）
 */
router.get('/export', async (req, res, next) => {
  try {
    const { level, status, keyword } = req.query;

    if (!isConnected()) {
      res.setHeader('Content-Type', 'text/csv');
      res.setHeader('Content-Disposition', 'attachment; filename="alerts.csv"');
      return res.send('标题,描述,级别,状态,位置,创建时间\n');
    }

    // 同列表接口：导出也必须按实际列拼装，否则导出永远 500（A 线修复）
    const exportCols = await columnsOf('hazards');
    const exportTitleExpr = exportCols.has('title') ? 'title' : 'description';

    // FIX-01：导出与列表同口径，排除软删隐患
    const exportScope = await resolveAlertScope(req, res);
    if (!exportScope) return undefined;

    const conditions = exportCols.has('is_deleted') ? ['is_deleted = false'] : [];
    const params = [];
    let paramIdx = 1;

    if (level) {
      // 双词表：critical 覆盖 严重/重大/特别重大，warning 覆盖 警告/较大，info 覆盖 提示/一般
      conditions.push(`level = ANY($${paramIdx++})`);
      params.push(anyOf(level, LEVEL_DB_VALUES));
    }
    if (status) {
      // 双词表：new 覆盖 待处理/discovered，processing 覆盖 处理中/processing/pending_review，
      // resolved 覆盖 已关闭/已整改/已验收/closed
      conditions.push(`status = ANY($${paramIdx++})`);
      params.push(anyOf(status, STATUS_DB_VALUES));
    }
    if (keyword) {
      conditions.push(`(${exportTitleExpr} ILIKE $${paramIdx++} OR description ILIKE $${paramIdx++})`);
      params.push(`%${keyword}%`, `%${keyword}%`);
    }

    // ACCEPTANCE-02 / B 线：导出是数据外流的最大出口，必须与列表同口径。
    paramIdx = applyScopeCondition(exportScope, conditions, params, paramIdx);

    const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';

    const result = await pool.query(
      `SELECT ${exportTitleExpr} AS title, description, level, status, location, created_at FROM hazards ${whereClause} ORDER BY created_at DESC LIMIT 1000`,
      params
    );

    const headers = '标题,描述,级别,状态,位置,创建时间\n';
    const rows = result.rows.map(r =>
      `"${r.title || ''}","${r.description || ''}","${r.level || ''}","${r.status || ''}","${r.location || ''}","${r.created_at || ''}"`
    ).join('\n');

    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', 'attachment; filename="alerts.csv"');
    res.send('\uFEFF' + headers + rows);
  } catch (err) {
    console.error('[Alerts] 导出失败:', err.message);
    res.status(500).json(error(500, '导出失败'));
  }
});

/**
 * GET /alerts/:id
 * 单个告警详情
 */
router.get('/:id', async (req, res, next) => {
  try {
    const id = parseInt(req.params.id);

    if (!isConnected()) {
      return res.json(success({}, '获取告警详情成功(内存模式)'));
    }

    const detailCols = await columnsOf('hazards');
    const detailTitleExpr = detailCols.has('title') ? 'title' : 'description';
    const detailResolved = detailCols.has('resolved_at')
      ? 'resolved_at'
      : 'NULL::timestamptz AS resolved_at';

    // ACCEPTANCE-02 / B 线：详情按 id 直取是绕过列表范围最直接的路径，
    // 必须逐条做归属判定；范围外记录返回 404（不泄露「存在但无权」）。
    const detailScope = await resolveAlertScope(req, res);
    if (!detailScope) return undefined;

    const result = await pool.query(
      `SELECT id, ${detailTitleExpr} AS title, description, level, status, location, created_at, updated_at, ${detailResolved}${detailCols.has('responsible_dept_id') ? ', responsible_dept_id' : ''} FROM hazards WHERE id = $1${detailCols.has('is_deleted') ? ' AND is_deleted = false' : ''}`,
      [id]
    );

    if (result.rows.length === 0) {
      return res.status(404).json(error(404, '告警不存在'));
    }
    if (!canAccessHazard(detailScope, result.rows[0])) {
      return res.status(404).json(error(404, '告警不存在'));
    }

    const row = result.rows[0];
    res.json(success({
      id: row.id,
      title: row.title,
      description: row.description,
      level: mapLevelToCode(row.level),
      status: mapStatusToCode(row.status),
      // FIX-01：额外暴露标准隐患状态，前端据此区分「处置中 / 待复查 / 已关闭」
      hazardStatus: toCanonicalStatus(row.status),
      source: '系统',
      sourceId: String(row.id),
      location: row.location,
      occurredAt: row.created_at,
      resolvedAt: row.resolved_at,
    }, '获取告警详情成功'));
  } catch (err) {
    console.error('[Alerts] 详情查询失败:', err.message);
    res.status(500).json(error(500, '获取告警详情失败'));
  }
});

// ============================================================
//  FIX-01：告警处置 → 统一隐患状态机（禁止直写 hazards.status）
//
//  基线缺陷（本次修复对象）：
//   - POST /:id/process 直接 `UPDATE hazards SET status='处理中'`；
//   - POST /:id/resolve 直接 `UPDATE hazards SET status='已关闭'`，
//     并顺带写 resolved_at —— 等于绕过 discovered→processing→pending_review→closed
//     状态机、绕过复查合格校验、绕过 hse:hazard:review / hse:hazard:close 权限。
//
//  修复后的语义（告警中心只推进合法状态，永不关闭隐患）：
//   - 处置（process）  = 隐患整改提交      discovered → processing
//                        唯一入口 hazardService.rectify（事务 + 行锁 + 审计 + 履历）
//   - 处置完成（resolve）= 隐患提交复查    processing → pending_review
//                        唯一入口 hazardService.submitReview
//   - 正式关闭（closed）不在告警中心提供：必须由复查人 review(pass) 后，
//     由持有 hse:hazard:close 的人在隐患治理模块执行。
//
//  service 返回统一描述符 {__t:'json', payload|error}，此处集中翻译为 HTTP。
// ============================================================

/**
 * service 错误码 → HTTP 状态：
 *  -2 记录不存在(404)、-3 状态/身份不允许(409)、403 组织归属/越权(403)、-1 未连接/内部(503)
 */
function httpStatusOfServiceError(code) {
  if (code === -2) return 404;
  if (code === -3) return 409;
  if (code === 401 || code === 403) return code;
  return 503;
}

/**
 * 把 hazardService 描述符翻译为对告警前端的响应。
 * 成功时统一带上 hazardStatus（标准态）与 closed 标记，前端据此区分「已处置」与「已关闭」。
 */
function sendHazardServiceResult(res, r, { okMessage, failMessage, extra }) {
  if (!r || r.__t !== 'json') {
    return res.status(500).json(error(500, `${failMessage}：服务无返回`));
  }
  if (r.error) {
    // 描述符自带 httpStatus（如 hazardScope 的 403 fail-closed）时优先采用
    const status = r.httpStatus || httpStatusOfServiceError(r.error.code);
    return res.status(status).json(error(r.error.code, r.error.message));
  }
  return res.json(success({
    ...(extra || {}),
    ...(r.payload ? { id: r.payload.id } : {}),
    hazardStatus: r.payload ? toCanonicalStatus(r.payload.status) : undefined,
    status: r.payload ? mapStatusToCode(r.payload.status) : undefined,
    closed: r.payload ? toCanonicalStatus(r.payload.status) === HAZARD_STATUS.CLOSED : false,
  }, r.message || okMessage));
}

/** 解析并校验路径 id；非法返回 null（调用方回 400） */
function parseAlertId(raw) {
  const id = Number(raw);
  return Number.isInteger(id) && id > 0 ? id : null;
}

/** 状态流转类接口的内存降级统一拒绝（fail-closed，不伪造成功） */
const STATE_MACHINE_UNAVAILABLE =
  '数据库未连接：告警处置属于隐患正式状态流转，内存降级模式不支持，已拒绝（fail-closed）';

/**
 * POST /alerts/:id/process — 处置告警
 * 语义：隐患整改提交（discovered → processing），复用统一状态机，不直写状态。
 */
async function processAlertHandler(req, res) {
  try {
    const id = parseAlertId(req.params.id);
    if (id === null) {
      return res.status(400).json(error(400, '告警ID非法'));
    }
    if (!isConnected()) {
      return res.status(503).json(error(503, STATE_MACHINE_UNAVAILABLE));
    }

    const remark = req.body?.remark;
    // 唯一入口：hazardService.rectify（内部做组织范围校验 + 行锁 + 状态校验 + 审计 + 履历）
    const r = await hazardService.rectify({ id }, { rectification: remark || null }, req);

    if (r.error) {
      return sendHazardServiceResult(res, r, { failMessage: '告警处置失败' });
    }

    broadcastAlertUpdate(id, { status: HAZARD_STATUS.PROCESSING, handlerRemark: remark });
    return sendHazardServiceResult(res, r, {
      okMessage: '告警处置成功：隐患已进入整改中（processing）',
      failMessage: '告警处置失败',
    });
  } catch (err) {
    console.error('[Alerts] 处理失败:', err.message);
    return res.status(500).json(error(500, '告警处理失败'));
  }
}

/**
 * POST /alerts/:id/resolve — 处置完成（提交隐患复查）
 * 语义：隐患提交复查（processing → pending_review），**不关闭隐患**。
 */
async function resolveAlertHandler(req, res) {
  try {
    const id = parseAlertId(req.params.id);
    if (id === null) {
      return res.status(400).json(error(400, '告警ID非法'));
    }
    if (!isConnected()) {
      return res.status(503).json(error(503, STATE_MACHINE_UNAVAILABLE));
    }

    // 唯一入口：hazardService.submitReview（不调用 close，不写 closed，不写 resolved_at）
    const r = await hazardService.submitReview({ id }, req);

    if (r.error) {
      // 状态不允许时给出可操作指引，避免前端把“未关闭”误读为失败
      const code = r.error.code;
      if (code === -3) {
        return res.status(409).json(error(-3,
          `${r.error.message}。告警「处置完成」只把隐患推进到待复查，不关闭隐患；`
          + '正式关闭需复查人复查合格后由具备 hse:hazard:close 权限的人执行。'));
      }
      return sendHazardServiceResult(res, r, { failMessage: '告警处置完成失败' });
    }

    broadcastAlertUpdate(id, { status: HAZARD_STATUS.PENDING_REVIEW });
    return sendHazardServiceResult(res, r, {
      okMessage: '告警已处置：隐患已提交复查（待复查）；正式关闭需复查合格后由具备关闭权限的人执行',
      failMessage: '告警处置完成失败',
    });
  } catch (err) {
    console.error('[Alerts] 解决失败:', err.message);
    return res.status(500).json(error(500, '告警解决失败'));
  }
}

// 兼容历史契约：前端曾以 PUT 调用这两个接口（后端仅注册 POST → 必然 404）。
// 同一 handler、同一权限、同一状态机，不构成额外入口。
router.post('/:id/process', requireHazardUpdate, processAlertHandler);
router.put('/:id/process', requireHazardUpdate, processAlertHandler);
router.post('/:id/resolve', requireHazardUpdate, resolveAlertHandler);
router.put('/:id/resolve', requireHazardUpdate, resolveAlertHandler);

/**
 * POST /alerts/batch-resolve — 批量处置完成（逐条走统一状态机，逐条返回结果）
 * 不存在“批量直接改状态”：每条都独立经 submitReview 校验状态与组织范围。
 */
async function batchResolveHandler(req, res) {
  try {
    if (!isConnected()) {
      return res.status(503).json(error(503, STATE_MACHINE_UNAVAILABLE));
    }
    const rawIds = Array.isArray(req.body?.ids) ? req.body.ids : [];
    const ids = [...new Set(rawIds.map((x) => Number(x)).filter((x) => Number.isInteger(x) && x > 0))].slice(0, 100);
    if (ids.length === 0) {
      return res.status(400).json(error(400, '请选择要处置的告警'));
    }

    const results = [];
    for (const id of ids) {
      // eslint-disable-next-line no-await-in-loop -- 逐条串行，避免同一隐患并发状态流转
      const r = await hazardService.submitReview({ id }, req);
      results.push(r.error
        ? { id, ok: false, code: r.error.code, message: r.error.message }
        : { id, ok: true, hazardStatus: toCanonicalStatus(r.payload?.status) });
    }
    const succeeded = results.filter((x) => x.ok).length;
    const failed = results.length - succeeded;
    return res.json(success({
      total: results.length,
      succeeded,
      failed,
      results,
    }, `处置完成 ${succeeded} 条，失败 ${failed} 条（失败的隐患未推进状态，请按提示逐条处理）`));
  } catch (err) {
    console.error('[Alerts] 批量处置失败:', err.message);
    return res.status(500).json(error(500, '批量处置失败'));
  }
}

router.post('/batch-resolve', requireHazardUpdate, batchResolveHandler);
router.put('/batch-resolve', requireHazardUpdate, batchResolveHandler);

// ============================================================
//  辅助函数：数据库值 ↔ 前端 code 映射
//
//  A 线修复：hazards 实际存在两套词表——
//   - 旧「告警」词表：严重 / 警告 / 提示，待处理 / 处理中 / 已关闭；
//   - 隐患状态机词表（当前主用）：一般 / 较大 / 重大 / 特别重大，
//     discovered / processing / pending_review / closed。
//  只认旧词表会导致「告警中心」KPI 卡片全 0、列表状态恒显示“待处理”，
//  与同页总数（真实 121 条）自相矛盾。此处统一做双词表归一。
// ============================================================

const LEVEL_CODE = {
  严重: 'critical',
  重大: 'critical',
  特别重大: 'critical',
  警告: 'warning',
  较大: 'warning',
  提示: 'info',
  一般: 'info',
};

/** 前端 code → 数据库等级取值集合（用于过滤；未知 code 按原值精确匹配） */
const LEVEL_DB_VALUES = {
  critical: ['严重', '重大', '特别重大'],
  warning: ['警告', '较大'],
  info: ['提示', '一般'],
};

/**
 * 告警对外状态码（3 桶，保持前端既有契约不变）。
 * FIX-01：由标准状态派生，不再手写状态字面量。
 * pending_review 归入 processing 桶——未正式关闭即仍在处置链路上，
 * 但要与 resolved（= 隐患正式 closed）严格区分，因此列表/详情额外返回 hazardStatus。
 */
const STATUS_CODE = Object.freeze({
  [HAZARD_STATUS.DISCOVERED]: 'new',
  [HAZARD_STATUS.PROCESSING]: 'processing',
  [HAZARD_STATUS.PENDING_REVIEW]: 'processing',
  [HAZARD_STATUS.CLOSED]: 'resolved',
});

/**
 * 对外 code → 数据库可读取值集合。
 * FIX-01：直接由 hazardService.statusValuesOf 派生，与隐患列表 isResolved 过滤、
 * 告警统计三方**共用同一个状态口径**（不再各自维护一份字面量）。
 */
const STATUS_DB_VALUES = Object.freeze({
  new: Object.freeze(statusValuesOf(HAZARD_STATUS.DISCOVERED)),
  processing: Object.freeze([
    ...statusValuesOf(HAZARD_STATUS.PROCESSING),
    ...statusValuesOf(HAZARD_STATUS.PENDING_REVIEW),
  ]),
  resolved: Object.freeze(statusValuesOf(HAZARD_STATUS.CLOSED)),
});

function mapLevelToCode(level) {
  return LEVEL_CODE[level] || 'info';
}

/** 数据库状态 → 对外 code（先归一到标准态，再映射；历史值仅在此处被兼容读取） */
function mapStatusToCode(status) {
  const canonical = toCanonicalStatus(status);
  return STATUS_CODE[canonical] || 'new';
}

/** 构造 IN/ANY 过滤条件；未知 code 退化为精确匹配，保持原行为 */
function anyOf(level, map) {
  return map[level] || [level];
}

module.exports = router;
module.exports.__alertsVocab = {
  LEVEL_CODE,
  LEVEL_DB_VALUES,
  STATUS_CODE,
  STATUS_DB_VALUES,
  anyOf,
  mapLevelToCode,
  mapStatusToCode,
  // FIX-01：暴露状态机统一口径，供单测断言「告警统计/列表与隐患列表同源」
  HAZARD_STATUS,
  RESOLVED_STATUSES: hazardService.RESOLVED_STATUSES,
  statusValuesOf,
  toCanonicalStatus,
};
