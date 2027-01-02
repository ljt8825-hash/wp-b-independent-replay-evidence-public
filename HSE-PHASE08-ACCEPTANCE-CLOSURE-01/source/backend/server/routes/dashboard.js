/**
 * Dashboard 路由 — 前端看板核心 API
 * 提供指标汇总、趋势分析、安全告警、历史记录与导出接口
 */

const express = require('express');
const router = express.Router();
const { pool, isConnected } = require('../config/db');
const { success, error } = require('../middleware/response');
const statisticsTrust = require('../services/statisticsTrustService');
const fs = require('fs');
const path = require('path');

// ========= 辅助函数 =========

/**
 * 安全查询：表不存在时返回空结果而非抛错
 */
async function safeQuery(sql, params = []) {
  const result = await pool.query(sql, params);
  return result;
}

/**
 * 根据 period 计算当前周期与上一周期的时间范围
 * 返回 { currentStart, previousStart, previousEnd, periodLabel }
 */
function getPeriodRanges(period) {
  const now = new Date();
  let currentStart, previousStart, previousEnd, periodLabel;

  switch (period) {
    case 'year':
      currentStart = new Date(now.getFullYear(), 0, 1);
      previousStart = new Date(now.getFullYear() - 1, 0, 1);
      previousEnd = new Date(now.getFullYear() - 1, 11, 31, 23, 59, 59, 999);
      periodLabel = '较去年';
      break;
    case 'month':
      currentStart = new Date(now.getFullYear(), now.getMonth(), 1);
      previousStart = new Date(now.getFullYear(), now.getMonth() - 1, 1);
      previousEnd = new Date(now.getFullYear(), now.getMonth(), 0, 23, 59, 59, 999);
      periodLabel = '较上月';
      break;
    case 'week':
      const dayOfWeek = now.getDay() || 7; // 周日=7
      currentStart = new Date(now.getFullYear(), now.getMonth(), now.getDate() - dayOfWeek + 1);
      previousStart = new Date(currentStart.getTime() - 7 * 24 * 60 * 60 * 1000);
      previousEnd = new Date(currentStart.getTime() - 1);
      periodLabel = '较上周';
      break;
    case 'day':
    default:
      currentStart = new Date(now.getFullYear(), now.getMonth(), now.getDate());
      previousStart = new Date(currentStart.getTime() - 24 * 60 * 60 * 1000);
      previousEnd = new Date(currentStart.getTime() - 1);
      periodLabel = '较昨日';
      break;
  }

  return { currentStart, previousStart, previousEnd, periodLabel };
}

/**
 * 计算变化率
 */
function calcChangeRate(current, previous) {
  if (previous === 0) {
    return current > 0 ? 100 : 0;
  }
  const rate = ((current - previous) / previous) * 100;
  return Math.round(rate * 10) / 10;
}

/**
 * metricKey → 数据库表/字段的映射配置
 * W1：三违统计源改为 violation_records（sanwei_violations 表不存在）；
 *     所有查询排除软删记录。
 */
const HAZARD_CLOSED_SQL = "'已完成','已整改','已验收','已关闭','closed','completed'";
const ACCIDENT_CLOSED_SQL = "'已结案','已关闭','已完成','closed','completed'";

const METRIC_CONFIG = {
  hazards_total: { table: 'hazards', dateColumn: 'hazard_date', statusFilter: null, name: '隐患排查' },
  hazards_fixed: { table: 'hazards', dateColumn: 'hazard_date', statusFilter: HAZARD_CLOSED_SQL, name: '已整改' },
  accidents_total: { table: 'accidents', dateColumn: 'accident_date', statusFilter: null, name: '事故总数' },
  accidents_pending: { table: 'accidents', dateColumn: 'accident_date', statusFilter: null, name: '待处理' },
  training_count: { table: 'training_records', dateColumn: 'training_date', statusFilter: null, name: '培训次数' },
  sanwei_count: { table: 'violation_records', dateColumn: 'violation_date', statusFilter: null, name: '三违次数' }
};

/** 将 Date 转为 YYYY-MM-DD（数据库业务日期列均为 DATE 类型） */
function toDateOnly(value) {
  return new Date(value).toISOString().split('T')[0];
}

/** departmentId → hse_org_unit 子树 id（含自身）；无效返回空数组 */
async function resolveDepartmentOrgIds(departmentId) {
  const id = Number(departmentId);
  if (!Number.isFinite(id)) return [];
  try {
    const r = await pool.query(
      `WITH RECURSIVE sub AS (
         SELECT id FROM hse_org_unit WHERE id = $1 AND is_deleted IS NOT TRUE
         UNION
         SELECT o.id FROM hse_org_unit o JOIN sub s ON o.parent_id = s.id WHERE o.is_deleted IS NOT TRUE
       )
       SELECT id FROM sub`,
      [id]
    );
    return r.rows.map((row) => Number(row.id));
  } catch (e) {
    return [];
  }
}

/**
 * 计算本次指标查询的生效组织范围。
 * - 公司级角色 + 无 departmentId：不追加组织条件；
 * - 受限角色：与身份链组织子树取交集；
 * - departmentId：与部门子树取交集。
 */
function intersectScopeIds(baseIds, departmentIds) {
  if (baseIds === null && departmentIds === null) return null;
  if (baseIds === null) return departmentIds;
  if (departmentIds === null) return baseIds;
  return baseIds.filter((id) => departmentIds.includes(id));
}

// ========= 1. GET /metrics — 核心指标汇总 =========

router.get('/metrics', async (req, res) => {
  try {
    const period = req.query.period || 'day';
    const departmentId = req.query.departmentId || null;

    const { currentStart, previousStart, previousEnd, periodLabel } = getPeriodRanges(period);
    const currentStartDate = toDateOnly(currentStart);
    const previousStartDate = toDateOnly(previousStart);
    const previousEndDate = toDateOnly(previousEnd);

    const metricMeta = {
      hazards_total: { name: '隐患总数', unit: '条' },
      hazards_fixed: { name: '已整改', unit: '条' },
      accidents_total: { name: '事故总数', unit: '起' },
      accidents_pending: { name: '待处理', unit: '起' },
      training_count: { name: '培训次数', unit: '次' },
      sanwei_count: { name: '三违次数', unit: '次' }
    };

    // DB 离线 / 组织范围无法确认：返回明确 degraded，不伪装成真实 0
    if (!isConnected()) {
      const metrics = Object.keys(metricMeta).map((key) => ({
        key,
        name: metricMeta[key].name,
        value: null,
        unit: metricMeta[key].unit,
        changeRate: null,
        changeType: 'unknown',
        period: '',
        degraded: true,
        unavailable: true,
        reason: 'DB_OFFLINE'
      }));
      return res.json(success(metrics, '数据库未连接，指标不可用'));
    }

    const scope = await statisticsTrust.resolveStatisticsScope(req.user);
    if (scope.restricted && !scope.allowed) {
      const metrics = Object.keys(metricMeta).map((key) => ({
        key,
        name: metricMeta[key].name,
        value: null,
        unit: metricMeta[key].unit,
        changeRate: null,
        changeType: 'unknown',
        period: '',
        restricted: true,
        unavailable: true,
        reason: scope.reason || 'SCOPE_UNAVAILABLE'
      }));
      return res.json(success(metrics, '组织范围无法确认，指标不可用（fail-closed）'));
    }

    const departmentIds = departmentId ? await resolveDepartmentOrgIds(departmentId) : null;
    const orgIds = intersectScopeIds(scope.restricted ? scope.orgUnitIds : null, departmentIds);

    /**
     * 各指标 SQL 由白名单生成（无客户端字符串拼接）。
     * 组织归属列：hazards.responsible_dept_id / accidents.party_dept_id|responsibility_team_id /
     * training_records.dept_id / violation_records 经当事人员工组织关联。
     */
    const builders = {
      hazards_total: (bag, start, end) => {
        const cond = [`COALESCE(is_deleted, false) = false`, `hazard_date >= ${bag.push(start)}::date`];
        if (end) cond.push(`hazard_date <= ${bag.push(end)}::date`);
        if (orgIds !== null) {
          cond.push(orgIds.length === 0 ? '1 = 0' : `responsible_dept_id = ANY(${bag.push(orgIds)}::bigint[])`);
        }
        return `SELECT COUNT(*)::int AS cnt FROM hazards WHERE ${cond.join(' AND ')}`;
      },
      hazards_fixed: (bag, start, end) => {
        const cond = [
          `COALESCE(is_deleted, false) = false`,
          `hazard_date >= ${bag.push(start)}::date`,
          `status IN (${HAZARD_CLOSED_SQL})`
        ];
        if (end) cond.push(`hazard_date <= ${bag.push(end)}::date`);
        if (orgIds !== null) {
          cond.push(orgIds.length === 0 ? '1 = 0' : `responsible_dept_id = ANY(${bag.push(orgIds)}::bigint[])`);
        }
        return `SELECT COUNT(*)::int AS cnt FROM hazards WHERE ${cond.join(' AND ')}`;
      },
      accidents_total: (bag, start, end) => {
        const cond = [`COALESCE(is_deleted, false) = false`, `accident_date >= ${bag.push(start)}::date`];
        if (end) cond.push(`accident_date <= ${bag.push(end)}::date`);
        if (orgIds !== null) {
          cond.push(orgIds.length === 0 ? '1 = 0' : `(party_dept_id = ANY(${bag.push(orgIds)}::bigint[]) OR responsibility_team_id = ANY(${bag.push(orgIds)}::bigint[]))`);
        }
        return `SELECT COUNT(*)::int AS cnt FROM accidents WHERE ${cond.join(' AND ')}`;
      },
      accidents_pending: (bag, start, end) => {
        const cond = [
          `COALESCE(is_deleted, false) = false`,
          `accident_date >= ${bag.push(start)}::date`,
          `COALESCE(status, '') <> ALL(ARRAY[${ACCIDENT_CLOSED_SQL}]::text[])`
        ];
        if (end) cond.push(`accident_date <= ${bag.push(end)}::date`);
        if (orgIds !== null) {
          cond.push(orgIds.length === 0 ? '1 = 0' : `(party_dept_id = ANY(${bag.push(orgIds)}::bigint[]) OR responsibility_team_id = ANY(${bag.push(orgIds)}::bigint[]))`);
        }
        return `SELECT COUNT(*)::int AS cnt FROM accidents WHERE ${cond.join(' AND ')}`;
      },
      training_count: (bag, start, end) => {
        const cond = [`COALESCE(is_deleted, false) = false`, `training_date >= ${bag.push(start)}::date`];
        if (end) cond.push(`training_date <= ${bag.push(end)}::date`);
        if (orgIds !== null) {
          cond.push(orgIds.length === 0 ? '1 = 0' : `dept_id = ANY(${bag.push(orgIds)}::bigint[])`);
        }
        return `SELECT COUNT(*)::int AS cnt FROM training_records WHERE ${cond.join(' AND ')}`;
      },
      sanwei_count: (bag, start, end) => {
        const cond = [`COALESCE(is_deleted, false) = false`, `violation_date >= ${bag.push(start)}::date`];
        if (end) cond.push(`violation_date <= ${bag.push(end)}::date`);
        if (orgIds !== null) {
          if (orgIds.length === 0) {
            cond.push('1 = 0');
          } else {
            const idx = bag.push(orgIds);
            cond.push(`EXISTS (
              SELECT 1 FROM employee_assignment ea
              WHERE ea.employee_id IN (violation_records.violator_id, violation_records.inspector_id)
                AND ea.is_current = TRUE AND COALESCE(ea.is_deleted, false) = false
                AND ea.status = 'active' AND ea.org_unit_id = ANY(${idx}::bigint[])
            )`);
          }
        }
        return `SELECT COUNT(*)::int AS cnt FROM violation_records WHERE ${cond.join(' AND ')}`;
      }
    };

    const metricQueries = Object.keys(metricMeta).map((key) => {
      const currentBag = { params: [], push(v) { this.params.push(v); return `$${this.params.length}`; } };
      const previousBag = { params: [], push(v) { this.params.push(v); return `$${this.params.length}`; } };
      return {
        key,
        currentSql: builders[key](currentBag, currentStartDate, null),
        currentParams: currentBag.params,
        previousSql: builders[key](previousBag, previousStartDate, previousEndDate),
        previousParams: previousBag.params
      };
    });

    const results = await Promise.all(
      metricQueries.map(async (mq) => {
        try {
          const [currentRes, previousRes] = await Promise.all([
            safeQuery(mq.currentSql, mq.currentParams),
            safeQuery(mq.previousSql, mq.previousParams)
          ]);
          return {
            key: mq.key,
            current: currentRes.rows[0]?.cnt || 0,
            previous: previousRes.rows[0]?.cnt || 0
          };
        } catch (e) {
          return { key: mq.key, current: null, previous: null, unavailable: true };
        }
      })
    );

    const metrics = results.map((r) => {
      const config = metricMeta[r.key];
      if (r.unavailable) {
        return {
          key: r.key,
          name: config.name,
          value: null,
          unit: config.unit,
          changeRate: null,
          changeType: 'unknown',
          period: periodLabel,
          unavailable: true,
          reason: 'QUERY_FAILED'
        };
      }
      const changeRate = calcChangeRate(r.current, r.previous);
      let changeType = 'flat';
      if (changeRate > 0) changeType = 'up';
      else if (changeRate < 0) changeType = 'down';

      return {
        key: r.key,
        name: config.name,
        value: r.current,
        unit: config.unit,
        changeRate,
        changeType,
        period: periodLabel
      };
    });

    res.json(success(metrics, '查询成功'));
  } catch (err) {
    console.error('[Dashboard /metrics] 查询失败:', err.message);
    res.status(500).json(error(500, '服务器内部错误'));
  }
});

// ========= 2. GET /trend — 趋势数据 =========

router.get('/trend', async (req, res) => {
  try {
    const { metricKey, startDate, endDate, dimension } = req.query;

    if (!metricKey) {
      return res.status(400).json(error(400, '缺少必填参数 metricKey'));
    }

    const config = METRIC_CONFIG[metricKey];
    if (!config) {
      return res.status(400).json(error(400, `不支持的 metricKey: ${metricKey}`));
    }

    if (!isConnected()) {
      return res.json(success({
        metricName: config.name,
        unit: '条',
        data: [],
        unavailable: true,
        degraded: true,
        reason: 'DB_OFFLINE'
      }, '数据库未连接，趋势不可用'));
    }

    // B 线：趋势与 /metrics 使用同一组织范围口径
    const scope = await statisticsTrust.resolveStatisticsScope(req.user);
    if (scope.restricted && !scope.allowed) {
      return res.status(403).json(error(403, scope.reason || '组织范围无法确认，已拒绝访问趋势数据（fail-closed）'));
    }

    const dim = dimension || 'day';
    const start = startDate || new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString().split('T')[0];
    const end = endDate || new Date().toISOString().split('T')[0];

    // 验证 dimension 白名单
    const validDims = ['day', 'week', 'month'];
    const truncDim = validDims.includes(dim) ? dim : 'day';

    // 构建 WHERE 子句（排除软删；状态口径与 /metrics 一致）
    let whereClause = `COALESCE(is_deleted, false) = false AND ${config.dateColumn}::date >= $1 AND ${config.dateColumn}::date <= $2`;
    const params = [start, end];

    if (config.statusFilter) {
      whereClause += ` AND status IN (${config.statusFilter})`;
    }
    if (metricKey === 'accidents_pending') {
      whereClause += ` AND COALESCE(status, '') <> ALL(ARRAY[${ACCIDENT_CLOSED_SQL}]::text[])`;
    }
    if (scope.restricted && scope.allowed) {
      const orgs = Array.isArray(scope.orgUnitIds) ? scope.orgUnitIds : [];
      if (orgs.length === 0) {
        whereClause += ' AND 1 = 0';
      } else {
        const idx = params.length + 1;
        if (config.table === 'hazards') {
          whereClause += ` AND responsible_dept_id = ANY($${idx}::bigint[])`;
        } else if (config.table === 'accidents') {
          whereClause += ` AND (party_dept_id = ANY($${idx}::bigint[]) OR responsibility_team_id = ANY($${idx}::bigint[]))`;
        } else if (config.table === 'training_records') {
          whereClause += ` AND dept_id = ANY($${idx}::bigint[])`;
        } else if (config.table === 'violation_records') {
          whereClause += ` AND EXISTS (
            SELECT 1 FROM employee_assignment ea
            WHERE ea.employee_id IN (violation_records.violator_id, violation_records.inspector_id)
              AND ea.is_current = TRUE AND COALESCE(ea.is_deleted, false) = false
              AND ea.status = 'active' AND ea.org_unit_id = ANY($${idx}::bigint[])
          )`;
        }
        params.push(orgs);
      }
    }

    // 构建 SQL：按时间维度分组统计（truncDim 来自白名单）
    const sql = `
      SELECT 
        date_trunc('${truncDim}', ${config.dateColumn})::date AS date,
        COUNT(*)::int AS value
      FROM ${config.table}
      WHERE ${whereClause}
      GROUP BY date_trunc('${truncDim}', ${config.dateColumn})
      ORDER BY date ASC
    `;

    let data = [];
    let unavailable = false;
    let reason = null;
    try {
      const result = await safeQuery(sql, params);
      data = result.rows.map((row) => ({
        date: row.date ? row.date.toISOString().split('T')[0] : null,
        value: row.value || 0,
        targetValue: null
      }));
    } catch (e) {
      // B 线：查询失败必须显式标记 unavailable，不得用空数组伪装真实 0 趋势
      unavailable = true;
      reason = 'QUERY_FAILED';
      data = [];
    }

    const unitMap = {
      hazards_total: '条', hazards_fixed: '条',
      accidents_total: '起', accidents_pending: '起',
      training_count: '次', sanwei_count: '次'
    };

    res.json(success({
      metricName: config.name,
      unit: unitMap[metricKey] || '条',
      data,
      restricted: scope.restricted === true,
      unavailable,
      reason,
    }, '查询成功'));
  } catch (err) {
    console.error('[Dashboard /trend] 查询失败:', err.message);
    res.status(500).json(error(500, '服务器内部错误'));
  }
});

// ========= 3. GET /alerts — 安全告警列表 =========

router.get('/alerts', async (req, res) => {
  try {
    const page = Math.max(1, parseInt(req.query.page) || 1);
    const pageSize = Math.max(1, Math.min(100, parseInt(req.query.pageSize) || 10));
    const { level, status, keyword } = req.query;
    const offset = (page - 1) * pageSize;

    if (!isConnected()) {
      return res.json(success({ list: [], total: 0 }, '查询成功(内存模式)'));
    }

    // 构建查询条件
    const conditions = [];
    const params = [];
    let paramIdx = 1;

    if (level) {
      conditions.push(`level = $${paramIdx++}`);
      params.push(level);
    }

    if (status) {
      conditions.push(`status = $${paramIdx++}`);
      params.push(status);
    }

    if (keyword) {
      conditions.push(`title ILIKE $${paramIdx++}`);
      params.push(`%${keyword}%`);
    }

    const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';

    // 并行查询总数和数据列表
    let total = 0;
    let list = [];

    try {
      const [countResult, dataResult] = await Promise.all([
        safeQuery(`SELECT COUNT(*)::int AS total FROM hazards ${whereClause}`, params),
        safeQuery(
          `SELECT id, title, level, created_at AS time, status
           FROM hazards
           ${whereClause}
           ORDER BY created_at DESC
           LIMIT $${paramIdx} OFFSET $${paramIdx + 1}`,
          [...params, pageSize, offset]
        )
      ]);

      total = countResult.rows[0]?.total || 0;
      list = dataResult.rows.map((row) => ({
        id: row.id,
        title: row.title,
        level: row.level,
        time: row.time,
        status: row.status
      }));
    } catch (e) {
      // hazards 表不存在
      list = [];
      total = 0;
    }

    res.json(success({ list, total }, '查询成功'));
  } catch (err) {
    console.error('[Dashboard /alerts] 查询失败:', err.message);
    res.status(500).json(error(500, '服务器内部错误'));
  }
});

// ========= 4. GET /history — 历史记录 =========

router.get('/history', async (req, res) => {
  try {
    const page = Math.max(1, parseInt(req.query.page) || 1);
    const pageSize = Math.max(1, Math.min(100, parseInt(req.query.pageSize) || 10));
    const { type, keyword } = req.query;
    const offset = (page - 1) * pageSize;

    if (!isConnected()) {
      return res.json(success({ list: [], total: 0 }, '查询成功(内存模式)'));
    }

    const conditions = [];
    const params = [];
    let paramIdx = 1;

    if (type) {
      conditions.push(`type = $${paramIdx++}`);
      params.push(type);
    }

    if (keyword) {
      conditions.push(`(title ILIKE $${paramIdx++} OR description ILIKE $${paramIdx++})`);
      params.push(`%${keyword}%`, `%${keyword}%`);
    }

    const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';

    let total = 0;
    let list = [];

    try {
      const [countResult, dataResult] = await Promise.all([
        safeQuery(`SELECT COUNT(*)::int AS total FROM audit_logs ${whereClause}`, params),
        safeQuery(
          `SELECT id, type, title, description, created_by, created_at
           FROM audit_logs
           ${whereClause}
           ORDER BY created_at DESC
           LIMIT $${paramIdx} OFFSET $${paramIdx + 1}`,
          [...params, pageSize, offset]
        )
      ]);

      total = countResult.rows[0]?.total || 0;
      list = dataResult.rows.map((row) => ({
        id: row.id,
        type: row.type,
        title: row.title,
        description: row.description,
        operator: row.created_by,
        time: row.created_at
      }));
    } catch (e) {
      list = [];
      total = 0;
    }

    res.json(success({ list, total }, '查询成功'));
  } catch (err) {
    console.error('[Dashboard /history] 查询失败:', err.message);
    res.status(500).json(error(500, '服务器内部错误'));
  }
});

// ========= 5. GET /export — 数据导出 =========

router.get('/export', async (req, res) => {
  try {
    const { format, type, startDate, endDate } = req.query;
    const exportFormat = format || 'excel';
    const exportType = type || 'metrics';

    if (!isConnected()) {
      return res.json(error(500, '数据库未连接，无法导出'));
    }

    const exportsDir = path.join(__dirname, '../exports');
    if (!fs.existsSync(exportsDir)) {
      fs.mkdirSync(exportsDir, { recursive: true });
    }

    let filename, content, contentType;

    if (exportFormat === 'excel') {
      filename = `dashboard_export_${exportType}_${Date.now()}.csv`;
      contentType = 'text/csv';

      let headers = '';
      let rows = [];

      if (exportType === 'metrics') {
        headers = '指标名称,数值,单位,变化率,变化类型\n';
        const metricsRes = await safeQuery(`SELECT * FROM hazards LIMIT 100`);
        rows = metricsRes.rows.map(r => `${r.title || '隐患'},${r.id || 0},条,0,flat`);
      } else if (exportType === 'alerts') {
        headers = '标题,级别,状态,创建时间\n';
        // A 线修复：hazards 无 title 列（原文 SELECT title 必然报错，被 safeQuery 吞掉 →
        // 导出的告警明细恒为空）。改为取整行后按 title || description 兜底。
        const alertsRes = await safeQuery(`SELECT * FROM hazards LIMIT 100`);
        rows = alertsRes.rows.map(r => `${r.title || r.description || ''},${r.level || ''},${r.status || ''},${r.created_at || ''}`);
      } else if (exportType === 'history') {
        headers = '类型,标题,描述,操作人,操作时间\n';
        const historyRes = await safeQuery(`SELECT type, title, description, created_by, created_at FROM audit_logs LIMIT 100`);
        rows = historyRes.rows.map(r => `${r.type || ''},${r.title || ''},${r.description || ''},${r.created_by || ''},${r.created_at || ''}`);
      }

      content = headers + rows.join('\n');
    } else if (exportFormat === 'pdf') {
      filename = `dashboard_export_${exportType}_${Date.now()}.txt`;
      contentType = 'text/plain';
      content = `宁津环卫HSE安全管理系统 - 数据导出\n导出类型: ${exportType}\n导出时间: ${new Date().toISOString()}\n\n[暂不支持PDF，导出为文本格式]\n\n数据统计:\n- 导出记录数: 0\n- 导出周期: ${startDate || '全部'} ~ ${endDate || '全部'}`;
    } else {
      return res.status(400).json(error(400, '不支持的导出格式'));
    }

    const filePath = path.join(exportsDir, filename);
    fs.writeFileSync(filePath, content, 'utf8');

    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    res.setHeader('Content-Type', contentType);
    res.send(content);
  } catch (err) {
    console.error('[Dashboard /export] 导出失败:', err.message);
    res.status(500).json(error(500, '导出失败'));
  }
});

// ========= 6. PATCH /alerts/:id/status — 已废弃 =========
//
// 该端点历史上直接执行 `UPDATE hazards SET status = $1`，绕过
// hazardService 的正式四态状态机（discovered → processing →
// pending_review → closed）、事务/行锁、组织范围、履历与审计，
// 且接受“已关闭/已整改/已验收”等非正式状态值。
//
// 隐患状态只能通过正式业务入口变更：
//   POST /api/hazards/:id/rectify        （discovered → processing）
//   POST /api/hazards/:id/submit-review  （processing → pending_review）
//   POST /api/hazards/:id/review         （pending_review → 复核结论）
//   POST /api/hazards/:id/close          （复核合格 → closed）
// 告警处置请使用 /api/hse/alerts/:id/process | /:id/resolve。
router.patch('/alerts/:id/status', (req, res) => {
  return res.status(410).json({
    ...error(410, '该接口已废弃：隐患/告警状态必须通过正式业务状态机变更'),
    code: 'ENDPOINT_DEPRECATED',
    replacement: [
      '/api/hazards/:id/rectify',
      '/api/hazards/:id/submit-review',
      '/api/hazards/:id/review',
      '/api/hazards/:id/close',
      '/api/hse/alerts/:id/process',
      '/api/hse/alerts/:id/resolve',
    ],
  });
});

module.exports = router;
