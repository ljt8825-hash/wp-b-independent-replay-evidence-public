/**
 * 风险地图真实数据服务（LINE D · HSE-DESKTOP-OVERALL-RUNNABLE-VERSION-01）
 *
 * 数据真源只有一个：risk_sources（真实风险记录）。本服务不生成、不推断、不吸附任何坐标：
 *  - 有数据库真实经纬度 → locationStatus='已定位'，地图可落点；
 *  - 无真实经纬度（历史风险）→ locationStatus='待定位'，保留在清单/筛选/详情中，绝不落点。
 * 风险点与隐患点分属两张表（risk_sources / hazards），本服务不读取 hazards 点位，避免混淆。
 *
 * 坐标补录是显式业务写入：必须提供合法经纬度 + 补录原因（changeSummary）+ 当前登录操作人，
 * 在同一事务内 UPDATE risk_sources 并 INSERT risk_versions(change_type='coordinate') 留痕。
 */

const { pool, isConnected } = require('../config/db');
const { camelKeys } = require('../utils/commonResponse');

const LOCATED_SQL =
  '(lat IS NOT NULL AND lng IS NOT NULL AND lat BETWEEN -90 AND 90 AND lng BETWEEN -180 AND 180)';

const LOCATION_STATUS = Object.freeze({ LOCATED: '已定位', UNLOCATED: '待定位' });

const ok = (payload, message) => ({ __t: 'json', payload, message });
const err = (code, message) => ({ __t: 'json', error: { code, message } });
const notFound = (message = '记录不存在') => err(-2, message);

async function W(fn) {
  try {
    return await fn();
  } catch (e) {
    return err(-1, e.message);
  }
}

function toNullableNumber(value) {
  if (value === null || value === undefined || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function normalizeText(value) {
  if (typeof value !== 'string') return null;
  const s = value.trim();
  return s === '' ? null : s;
}

function toFilterArray(value) {
  if (value === undefined || value === null || value === '') return [];
  if (Array.isArray(value)) return value.flatMap(toFilterArray);
  if (typeof value === 'string') {
    return value
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
  }
  return [];
}

const SORT_FIELD_MAP = Object.freeze({
  id: 'id',
  name: 'name',
  level: 'level',
  type: 'type',
  category: 'category',
  area: 'area',
  responsibleDept: 'responsible_dept',
  responsiblePerson: 'responsible_person',
  createdAt: 'created_at',
  updatedAt: 'updated_at',
});

/**
 * 地图查询参数归一。
 * 兼容别名：name/riskName、dept/org/responsibleUnit → 责任单位；workArea → 作业区域；
 * person → 责任人；controlMeasure/measureKeyword → 管控措施关键字。
 * locationStatus: all(默认) / located(已定位) / unlocated(待定位)。
 */
function parseMapQuery(query = {}) {
  const page = Math.max(parseInt(query.page, 10) || 1, 1);
  const pageSize = Math.min(Math.max(parseInt(query.pageSize, 10) || 100, 1), 1000);
  const rawStatus = query.locationStatus ?? query.locationStatusText ?? 'all';
  const locationStatus = ['all', 'located', 'unlocated'].includes(rawStatus) ? rawStatus : 'all';
  const sortField = SORT_FIELD_MAP[query.sortField] ? query.sortField : null;
  return {
    page,
    pageSize,
    name: normalizeText(query.name ?? query.riskName),
    keyword: normalizeText(query.keyword ?? query.nameKeyword),
    level: normalizeText(query.level),
    levels: toFilterArray(query.levels ?? query['levels[]']),
    // category 支持单体字符串与多选数组（前端 NSelect multiple）
    category: normalizeText(typeof query.category === 'string' ? query.category : query.categoryText),
    categories: toFilterArray(
      query.category ?? query['category[]'] ?? query.categories ?? query['categories[]'],
    ),
    type: normalizeText(query.type),
    area: normalizeText(query.area ?? query.workArea),
    org: normalizeText(query.org ?? query.responsibleUnit ?? query.responsibleDept ?? query.dept),
    responsiblePerson: normalizeText(query.responsiblePerson ?? query.person),
    controlMeasure: normalizeText(
      query.controlMeasure ?? query.controlMeasures ?? query.measureKeyword,
    ),
    status: normalizeText(query.status),
    locationStatus,
    sortField,
    sortOrder:
      sortField && (query.sortOrder === 'asc' || query.sortOrder === 'desc')
        ? query.sortOrder
        : null,
  };
}

function likeParam(text) {
  return `%${text.replace(/[\\%_]/g, '\\$&')}%`;
}

/** 构造纯参数化 WHERE，杜绝列名/值拼接注入 */
function buildWhere(f) {
  const clauses = ['is_deleted = false'];
  const params = [];
  const add = (sql, value) => {
    params.push(value);
    clauses.push(sql.replace('$?', `$${params.length}`));
  };

  if (f.name) add('name ILIKE $? ESCAPE \'\\\'', likeParam(f.name));
  if (f.keyword) {
    add(
      `(name ILIKE $? ESCAPE '\\' OR location ILIKE $? ESCAPE '\\' OR source_id ILIKE $? ESCAPE '\\' OR type ILIKE $? ESCAPE '\\' OR category ILIKE $? ESCAPE '\\')`,
      likeParam(f.keyword),
    );
    // 同一个 ILIKE 值在多个字段复用：上述只 push 一次，需补齐其余占位符
    const first = params.length;
    const template = clauses[clauses.length - 1];
    const occurrences = (template.match(/\$\?/g) || []).length;
    for (let i = 1; i < occurrences; i += 1) params.push(params[first - 1]);
    clauses[clauses.length - 1] = template.replace(/\$\?/g, `$${first}`);
  }
  if (f.level) add('level = $?', f.level);
  if (f.levels.length) add('level = ANY($?::text[])', f.levels);
  if (f.category) add('category = $?', f.category);
  if (f.categories.length) add('category = ANY($?::text[])', f.categories);
  if (f.type) add('type = $?', f.type);
  if (f.area) add('area = $?', f.area);
  if (f.org) add('responsible_dept = $?', f.org);
  if (f.responsiblePerson) add('responsible_person = $?', f.responsiblePerson);
  if (f.controlMeasure) {
    add(
      `(measures ILIKE $? ESCAPE '\\' OR COALESCE(control_measures::text, '') ILIKE $? ESCAPE '\\')`,
      likeParam(f.controlMeasure),
    );
    const first = params.length;
    const template = clauses[clauses.length - 1];
    const occurrences = (template.match(/\$\?/g) || []).length;
    for (let i = 1; i < occurrences; i += 1) params.push(params[first - 1]);
    clauses[clauses.length - 1] = template.replace(/\$\?/g, `$${first}`);
  }
  if (f.status) add('status = $?', f.status);
  if (f.locationStatus === 'located') clauses.push(LOCATED_SQL);
  if (f.locationStatus === 'unlocated') clauses.push(`NOT ${LOCATED_SQL}`);

  return { whereSql: ` WHERE ${clauses.join(' AND ')}`, params };
}

/** DB 行 → 前端字段（camelCase），并显式给出定位状态 */
function formatPoint(row) {
  if (!row) return null;
  const located = Boolean(
    row.lat !== null &&
      row.lat !== undefined &&
      row.lng !== null &&
      row.lng !== undefined &&
      Number.isFinite(Number(row.lat)) &&
      Number.isFinite(Number(row.lng)) &&
      Number(row.lat) >= -90 &&
      Number(row.lat) <= 90 &&
      Number(row.lng) >= -180 &&
      Number(row.lng) <= 180,
  );
  return camelKeys({
    id: row.id,
    sourceId: row.source_id || null,
    name: row.name || '',
    type: row.type || '',
    category: row.category || '',
    location: row.location || '',
    accidentType: row.accident_type || '',
    level: row.level || '',
    measures: row.measures || '',
    emergency: row.emergency || '',
    // 待定位记录一律不对外暴露坐标，杜绝任何替代/合成点被前端误用
    lat: located ? toNullableNumber(row.lat) : null,
    lng: located ? toNullableNumber(row.lng) : null,
    area: row.area || '',
    sheet: row.sheet || '',
    polygon: row.polygon || [],
    status: row.status || '',
    responsibleDept: row.responsible_dept || '',
    responsibleDeptId: row.responsible_dept_id || null,
    responsiblePerson: row.responsible_person || '',
    responsiblePersonId: row.responsible_person_id || null,
    jobName: row.job_name || '',
    jobType: row.job_type || '',
    postName: row.post_name || '',
    assessmentMethod: row.assessment_method || '',
    assessmentScore: row.assessment_score === null || row.assessment_score === undefined ? null : Number(row.assessment_score),
    controlMeasures: row.control_measures || {},
    hazardCount: row.hazard_count || 0,
    assessmentDate: row.assessment_date || null,
    reviewCycle: row.review_cycle || null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    locationStatus: located ? LOCATION_STATUS.LOCATED : LOCATION_STATUS.UNLOCATED,
  });
}

function formatAudit(row) {
  if (!row) return null;
  return camelKeys({
    id: row.id,
    riskId: row.risk_id,
    version: row.version,
    changeType: row.change_type,
    changeSummary: row.change_summary,
    changedBy: row.changed_by,
    snapshot: row.snapshot,
    createdAt: row.created_at,
  });
}

/**
 * GET map/points —— 真实风险点分页查询（筛选/统计/分页全部在 SQL 同源完成）
 * DB 不可用时返回空集与显式提示，绝不回退示例数据或合成坐标。
 */
const getPoints = (query) =>
  W(async () => {
    const f = parseMapQuery(query);
    if (!isConnected()) {
      // 必须显式失败：DB 不可用绝不能被前端显示成「暂无风险数据」
      return err(-1, '数据库未连接，未返回任何示例或合成风险点');
    }

    const { whereSql, params } = buildWhere(f);
    const aggSql = `SELECT COUNT(*)::int AS total,
      COUNT(*) FILTER (WHERE ${LOCATED_SQL})::int AS located,
      COUNT(*) FILTER (WHERE NOT ${LOCATED_SQL})::int AS unlocated
      FROM risk_sources${whereSql}`;
    const agg = await pool.query(aggSql, params);
    const levelSql = `SELECT level, COUNT(*)::int AS cnt FROM risk_sources${whereSql} GROUP BY level`;
    const levelRes = await pool.query(levelSql, params);

    const orderSql = f.sortField
      ? ` ORDER BY ${SORT_FIELD_MAP[f.sortField]} ${f.sortOrder === 'desc' ? 'DESC' : 'ASC'}, id ASC`
      : ' ORDER BY id ASC';
    const listParams = params.concat([f.pageSize, (f.page - 1) * f.pageSize]);
    const listSql = `SELECT * FROM risk_sources${whereSql}${orderSql} LIMIT $${listParams.length - 1} OFFSET $${listParams.length}`;
    const result = await pool.query(listSql, listParams);

    const byLevel = {};
    levelRes.rows.forEach((r) => {
      byLevel[r.level || '未分级'] = r.cnt;
    });
    return ok(
      {
        list: result.rows.map(formatPoint),
        total: agg.rows[0].total,
        page: f.page,
        pageSize: f.pageSize,
        summary: {
          total: agg.rows[0].total,
          located: agg.rows[0].located,
          unlocated: agg.rows[0].unlocated,
          byLevel,
        },
      },
      '风险地图真实数据查询成功',
    );
  });

/** GET map/points/:id —— 真实风险详情 + 坐标变更留痕 */
const getPointDetail = (id) =>
  W(async () => {
    if (!isConnected()) return err(-1, '数据库未连接，无法读取风险详情');
    const result = await pool.query(
      'SELECT * FROM risk_sources WHERE id = $1 AND is_deleted = false',
      [id],
    );
    if (result.rows.length === 0) return notFound();
    const history = await pool.query(
      `SELECT id, risk_id, version, change_type, change_summary, changed_by, snapshot, created_at
       FROM risk_versions WHERE risk_id = $1 AND change_type = 'coordinate'
       ORDER BY created_at DESC LIMIT 50`,
      [id],
    );
    return ok(
      { ...formatPoint(result.rows[0]), coordinateHistory: history.rows.map(formatAudit) },
      '风险详情查询成功',
    );
  });

function validateCoordinateInput(body = {}) {
  const lat = toNullableNumber(body.lat);
  const lng = toNullableNumber(body.lng);
  if (lat === null || lng === null) {
    return { ok: false, msg: '纬度(lat)与经度(lng)必须同时为有效数字，空值请保持待定位' };
  }
  if (lat < -90 || lat > 90) return { ok: false, msg: `纬度必须在 -90 ~ 90 之间：${lat}` };
  if (lng < -180 || lng > 180) return { ok: false, msg: `经度必须在 -180 ~ 180 之间：${lng}` };
  const changeSummary =
    typeof body.changeSummary === 'string' ? body.changeSummary.trim() : '';
  if (!changeSummary) {
    return { ok: false, msg: '必须填写坐标来源/补录原因（changeSummary），否则不予留痕' };
  }
  if (changeSummary.length > 500) {
    return { ok: false, msg: '坐标来源/补录原因不能超过 500 字符' };
  }
  const operator = typeof body.operator === 'string' ? body.operator.trim() : '';
  if (!operator) return { ok: false, msg: '缺少操作人，坐标补录不予执行' };
  return { ok: true, lat, lng, changeSummary, operator };
}

/**
 * POST map/points/:id/coordinates —— 合法坐标补录业务入口。
 * 操作人由路由层从 req.user 注入（不接受客户端伪造 changedBy），
 * UPDATE 与审计 INSERT 同事务；失败整体回滚。
 */
const saveCoordinates = (id, body) =>
  W(async () => {
    const input = validateCoordinateInput(body || {});
    if (!input.ok) return err(-1, input.msg);
    const riskId = Number(id);
    if (!Number.isFinite(riskId) || riskId <= 0) return err(-1, '风险点 ID 非法');
    if (!isConnected()) return err(-1, '数据库未连接，坐标补录未执行');

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const lock = await client.query(
        'SELECT id, name, lat, lng FROM risk_sources WHERE id = $1 AND is_deleted = false FOR UPDATE',
        [riskId],
      );
      if (lock.rows.length === 0) {
        await client.query('ROLLBACK');
        return notFound();
      }
      const before = lock.rows[0];
      const updatedResult = await client.query(
        `UPDATE risk_sources SET lat = $1, lng = $2, updated_at = CURRENT_TIMESTAMP
         WHERE id = $3 AND is_deleted = false RETURNING *`,
        [input.lat, input.lng, riskId],
      );
      const updated = updatedResult.rows[0];
      const snapshot = {
        before: { lat: before.lat === null ? null : Number(before.lat), lng: before.lng === null ? null : Number(before.lng) },
        after: { lat: input.lat, lng: input.lng },
        source: 'risk-map-manual-coordinate-entry',
        operator: input.operator,
        changeSummary: input.changeSummary,
      };
      const auditResult = await client.query(
        `INSERT INTO risk_versions (risk_id, version, change_type, change_summary, changed_by, snapshot)
         VALUES ($1, '1.0', 'coordinate', $2, $3, $4::jsonb) RETURNING *`,
        [riskId, input.changeSummary, input.operator, JSON.stringify(snapshot)],
      );
      await client.query('COMMIT');
      return ok(
        {
          ...formatPoint(updated),
          coordinateAudit: formatAudit(auditResult.rows[0]),
        },
        '坐标补录成功，已记录操作人与变更原因',
      );
    } catch (e) {
      await client.query('ROLLBACK');
      throw e;
    } finally {
      client.release();
    }
  });

module.exports = {
  LOCATED_SQL,
  LOCATION_STATUS,
  parseMapQuery,
  buildWhere,
  formatPoint,
  validateCoordinateInput,
  getPoints,
  getPointDetail,
  saveCoordinates,
};
