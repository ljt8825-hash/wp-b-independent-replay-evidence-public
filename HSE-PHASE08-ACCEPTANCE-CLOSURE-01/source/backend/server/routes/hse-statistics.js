/**
 * HSE 数据分析中心路由
 *
 * 功能：
 * - 趋势分析（周/月/年）
 * - 排名统计（部门/责任人）
 * - 安全概览
 *
 * W1 统计口径统一：
 *   隐患 / 三违 / 事故 / 培训 / 检查 一律从业务台账
 *   （hazards / violation_records / accidents / training_records / inspection_record）实时统计，
 *   不再把 hse_events 当作隐患/三违/事故统计源。
 *   组织范围与状态归一统一由 services/statisticsTrustService.js 处理。
 */

const express = require('express');
const router = express.Router();
const { pool, isConnected } = require('../config/db');
const { success, error } = require('../middleware/response');
const { logger } = require('../middleware/requestLogger');
const statisticsTrust = require('../services/statisticsTrustService');

function todayString() {
  const d = new Date();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${d.getFullYear()}-${m}-${day}`;
}

/**
 * 获取安全趋势数据
 * GET /api/hse/statistics/trend
 *
 * 参数：
 * - period: weekly/monthly/yearly
 * - count: 数据点数量
 */
router.get('/trend', async (req, res) => {
  try {
    const { period = 'weekly', count = 12 } = req.query;

    const result = await statisticsTrust.getStatisticsTrend(req.user, {
      period,
      count: parseInt(count, 10),
    });

    res.json(success({
      period,
      count: result.data.length,
      data: result.data,
      restricted: result.restricted === true,
      unavailable: result.unavailable === true,
      degraded: result.degraded === true,
      reason: result.reason || null,
    }));

  } catch (err) {
    logger.error('Failed to get trend data', { error: err.message });
    res.status(500).json(error(err.message));
  }
});

/**
 * 获取排名数据
 * GET /api/hse/statistics/ranking
 *
 * 参数：
 * - type: department/person
 * - period: daily/monthly/yearly
 */
router.get('/ranking', async (req, res) => {
  try {
    const { type = 'department', period = 'monthly' } = req.query;

    if (type === 'department') {
      const result = await statisticsTrust.getDepartmentRanking(req.user, {});
      return res.json(success({
        type,
        period,
        count: result.list.length,
        list: result.list,
        restricted: result.restricted === true,
        unavailable: result.unavailable === true,
        degraded: result.degraded === true,
        reason: result.reason || null,
      }));
    }

    if (type === 'person') {
      const result = await statisticsTrust.getPersonRanking(req.user, {});
      return res.json(success({
        type,
        period,
        count: result.list.length,
        list: result.list,
        restricted: result.restricted === true,
        unavailable: result.unavailable === true,
        degraded: result.degraded === true,
        reason: result.reason || null,
      }));
    }

    return res.status(400).json(error('无效的排名类型'));

  } catch (err) {
    logger.error('Failed to get ranking data', { error: err.message });
    res.status(500).json(error(err.message));
  }
});

/**
 * 获取安全概览
 * GET /api/hse/statistics/overview
 */
router.get('/overview', async (req, res) => {
  try {
    const overview = await statisticsTrust.getStatisticsOverview(req.user);
    const domains = overview.domains;
    const h = domains.hazards;
    const v = domains.violations;
    const a = domains.accidents;

    // 事件概览：来自业务台账（不再读 hse_events）
    const events = {
      total_events: h.total + v.total + a.total,
      hazard_count: h.total,
      accident_count: a.total,
      violation_count: v.total,
      open_count: Math.max(0, h.total - h.closed)
        + Math.max(0, v.total - v.closed)
        + Math.max(0, a.total - a.closed),
      closed_count: h.closed + v.closed + a.closed,
      // B 线：任一业务域不可用时，聚合值不得被当作真实数字
      unavailable: [h, v, a].some((d) => d.unavailable === true),
      reason: [h, v, a].find((d) => d.unavailable === true)?.reason || null,
    };

    // B 线：辅助统计块必须带 available 标记；查询失败时不得把 0 当真实结果返回
    let tasks = { total_tasks: 0, pending_tasks: 0, in_progress_tasks: 0, completed_tasks: 0, overdue_tasks: 0, completion_rate: 0, available: false, reason: 'NOT_QUERIED' };
    let risks = { total_risks: 0, high_risk: 0, medium_risk: 0, low_risk: 0, available: false, reason: 'NOT_QUERIED' };
    let rectifications = { total_rectifications: 0, completed_rectifications: 0, rectification_rate: 0, available: false, reason: 'NOT_QUERIED' };

    if (isConnected()) {
      try {
        const taskResult = await pool.query(`
          SELECT
            COUNT(*) FILTER (WHERE is_deleted = FALSE) AS total_tasks,
            COUNT(*) FILTER (WHERE status = 'pending' AND is_deleted = FALSE) AS pending_tasks,
            COUNT(*) FILTER (WHERE status = 'in_progress' AND is_deleted = FALSE) AS in_progress_tasks,
            COUNT(*) FILTER (WHERE status = 'completed' AND is_deleted = FALSE) AS completed_tasks,
            COUNT(*) FILTER (WHERE is_overdue = TRUE AND is_deleted = FALSE) AS overdue_tasks,
            CASE
              WHEN COUNT(*) FILTER (WHERE is_deleted = FALSE) > 0
              THEN ROUND(COUNT(*) FILTER (WHERE status = 'completed' AND is_deleted = FALSE)::numeric /
                   COUNT(*) FILTER (WHERE is_deleted = FALSE)::numeric * 100, 2)
              ELSE 0
            END AS completion_rate
          FROM hse_tasks
        `);
        tasks = { ...tasks, ...(taskResult.rows[0] || {}), available: true, reason: null };
      } catch (e) {
        tasks = { ...tasks, available: false, reason: 'QUERY_FAILED' };
      }

      try {
        const riskResult = await pool.query(`
          SELECT
            COUNT(*) FILTER (WHERE is_deleted = FALSE) AS total_risks,
            COUNT(*) FILTER (WHERE level LIKE '%红%' AND is_deleted = FALSE) AS high_risk,
            COUNT(*) FILTER (WHERE level LIKE '%橙%' AND is_deleted = FALSE) AS medium_risk,
            COUNT(*) FILTER (WHERE (level LIKE '%蓝%' OR level LIKE '%黄%') AND is_deleted = FALSE) AS low_risk
          FROM risk_sources
        `);
        risks = { ...risks, ...(riskResult.rows[0] || {}), available: true, reason: null };
      } catch (e) {
        risks = { ...risks, available: false, reason: 'QUERY_FAILED' };
      }

      try {
        const rectResult = await pool.query(`
          SELECT
            COUNT(*) FILTER (WHERE is_deleted = FALSE) AS total_rectifications,
            COUNT(*) FILTER (WHERE status = 'completed' AND is_deleted = FALSE) AS completed_rectifications,
            CASE
              WHEN COUNT(*) FILTER (WHERE is_deleted = FALSE) > 0
              THEN ROUND(COUNT(*) FILTER (WHERE status = 'completed' AND is_deleted = FALSE)::numeric /
                   COUNT(*) FILTER (WHERE is_deleted = FALSE)::numeric * 100, 2)
              ELSE 0
            END AS rectification_rate
          FROM hse_rectifications
        `);
        rectifications = { ...rectifications, ...(rectResult.rows[0] || {}), available: true, reason: null };
      } catch (e) {
        rectifications = { ...rectifications, available: false, reason: 'QUERY_FAILED' };
      }
    }

    // 今日数据：同样来自业务台账（按各域业务日期）
    const today = todayString();
    const todayOverview = await statisticsTrust.getStatisticsOverview(req.user, {
      startDate: today,
      endDate: today,
    });
    const td = todayOverview.domains;
    const todayStats = {
      today_events: td.hazards.total + td.violations.total + td.accidents.total,
      today_hazards: td.hazards.total,
      today_accidents: td.accidents.total,
      today_violations: td.violations.total
    };

    res.json(success({
      events,
      tasks,
      risks,
      rectifications,
      today: todayStats,
      domains,
      sections: {
        tasksAvailable: tasks.available === true,
        risksAvailable: risks.available === true,
        rectificationsAvailable: rectifications.available === true,
      },
      restricted: overview.restricted,
      unavailable: overview.unavailable,
      degraded: overview.degraded,
      reason: overview.reason,
      scope: overview.orgUnitIds ? { orgUnitCount: overview.orgUnitIds.length } : { full: true }
    }));

  } catch (err) {
    logger.error('Failed to get statistics overview', { error: err.message });
    res.status(500).json(error(err.message));
  }
});

/**
 * 获取风险变化趋势
 * GET /api/hse/statistics/risk-trend
 */
router.get('/risk-trend', async (req, res) => {
  try {
    const { period = 'monthly', count = 12 } = req.query;
    // B 线：来源 risk_sources 业务台账实时分桶；不再读 hse_statistics_* 快照
    const result = await statisticsTrust.getRiskTrend(req.user, {
      period,
      count: parseInt(count, 10),
    });

    res.json(success({
      period,
      data: result.data,
      restricted: result.restricted === true,
      unavailable: result.unavailable === true,
      degraded: result.degraded === true,
      reason: result.reason || null,
      source: result.source || 'risk_sources',
    }));
  } catch (err) {
    logger.error('Failed to get risk trend', { error: err.message });
    res.status(500).json(error(err.message));
  }
});

/**
 * 获取整改趋势
 * GET /api/hse/statistics/rectification-trend
 */
router.get('/rectification-trend', async (req, res) => {
  try {
    const { period = 'monthly', count = 12 } = req.query;
    // B 线：来源 hse_rectifications 业务台账；review 数据无对应列 → null + reviewUnavailable
    const result = await statisticsTrust.getRectificationTrend(req.user, {
      period,
      count: parseInt(count, 10),
    });

    res.json(success({
      period,
      data: result.data,
      restricted: result.restricted === true,
      unavailable: result.unavailable === true,
      degraded: result.degraded === true,
      reviewUnavailable: result.reviewUnavailable === true,
      reason: result.reason || null,
      source: result.source || 'hse_rectifications',
    }));
  } catch (err) {
    logger.error('Failed to get rectification trend', { error: err.message });
    res.status(500).json(error(err.message));
  }
});

/**
 * 获取隐患趋势
 * GET /api/hse/statistics/hazard-trend
 *
 * W1：改为业务台账实时分桶（原实现读 hse_statistics_* 快照，快照生成源为 hse_events）。
 */
router.get('/hazard-trend', async (req, res) => {
  try {
    const { period = 'monthly', count = 12 } = req.query;

    const result = await statisticsTrust.getStatisticsTrend(req.user, {
      period,
      count: parseInt(count, 10),
    });

    res.json(success({
      period,
      data: result.data.map((row) => ({
        date: row.date,
        event_count: row.event_count,
        hazard_count: row.hazard_count,
        accident_count: row.accident_count,
        violation_count: row.violation_count,
        patrol_alert_count: 0,
        iot_alert_count: 0,
      })),
      restricted: result.restricted === true,
      unavailable: result.unavailable === true,
      degraded: result.degraded === true,
      reason: result.reason || null,
    }));

  } catch (err) {
    logger.error('Failed to get hazard trend', { error: err.message });
    res.status(500).json(error(err.message));
  }
});

/**
 * 手动生成统计数据
 * POST /api/hse/statistics/generate
 *
 * W1：原实现把 hse_events 汇总写入 hse_statistics_* 快照，会把隐患/三违统计写成 0。
 * 统计读取已全部改为业务台账实时统计，此处停用，避免继续写入失真快照。
 */
router.post('/generate', async (req, res) => {
  res.status(410).json(error(
    410,
    '统计快照生成已停用：隐患/三违/事故/培训/检查统计已改为业务台账实时统计，不再生成 hse_events 快照'
  ));
});

module.exports = router;
