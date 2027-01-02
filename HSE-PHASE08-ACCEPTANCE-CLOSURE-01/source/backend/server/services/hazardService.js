/**
 * 隐患排查治理（/api/hazards）—— service 层
 * 原 routes/hazards.js 的业务逻辑全部下沉至此：
 *   - DB 表初始化 / 索引
 *   - 时效状态计算、隐患状态流转、位置自动提取
 *   - 内存降级存储
 *   - 通知中心联动（过期/临期）、风险点反向联动、hse_events 同步、审计日志
 *   - CSV 导出
 *
 * 契约：每个对外函数返回统一描述符
 *   - 成功 JSON：{ __t:'json', payload, message }（等价原 res.json(success(...))）
 *   - 业务错误：{ __t:'json', error:{code,message} }（等价原 res.json(error(...))）
 *     code 语义沿用原值：-1 通用失败 / -2 记录不存在 / -3 参数校验（review）
 *   - CSV：{ __t:'csv', csv }（等价原 sendHazardCsvExport 的 res 写逻辑）
 *
 * 双执行约定：
 *   - 原 catch 为 res.json(error(-1, e.message)) 的端点：业务函数遇 DB 异常应抛错，
 *     由 controller 的 run() 归一为 error(-1)（HTTP 200），与原文一致。
 *   - 原 catch 为 next(err) 的端点：业务函数遇 DB 异常应抛错，由 controller 的
 *     runNext() 委托 next(err)，与原文一致。
 * 业务内的校验失败 / 未找到等「预期分支」均返回描述符（不抛错），保持 HTTP 200 原语义。
 */

const { pool, isConnected } = require('../config/db');
const { success, error } = require('../middleware/response');
const { paginateMemory, buildMemoryRecord, camelKeys } = require('../utils/commonResponse');
const { getFileUrl, fixFilenameEncoding } = require('../middleware/upload');
const { auditLog } = require('../routes/audit');
const hseEventSync = require('../services/hseEventSyncService');
const { enqueueOutboxNextRevision } = require('./syncOutboxService');
const { insertHazardVersion } = require('./hazardVersionStore');
const { AGGREGATE_TYPES, OUTBOX_EVENT_TYPE } = require('../constants/r03Contracts');
const { createNotification } = require('../services/notificationService');
const hseRules = require('../config/hseRules');
const {
  MESSAGES: SCOPE_MESSAGES,
  resolveHazardScope,
  canAccessHazard,
  scopeClause,
} = require('./hazardScope');

const ok = (payload, message) => ({ __t: 'json', payload, message });
const err = (code, message) => ({ __t: 'json', error: { code, message } });
const notFound = (msg) => err(-2, msg);

/** FIX06-ACCEPTANCE-02：正式隐患写入必须取得真实事务连接；缺失/获取失败一律 fail-closed。 */
function transactionRequiredError(cause) {
  const detail = cause && cause.message ? `：${cause.message}` : '';
  const e = new Error(`DB_TRANSACTION_REQUIRED: 正式隐患写入必须使用数据库事务连接，已拒绝写入${detail}`);
  e.code = 'DB_TRANSACTION_REQUIRED';
  if (cause) e.cause = cause;
  return e;
}

async function requireTransactionClient() {
  if (!pool || typeof pool.connect !== 'function') throw transactionRequiredError();
  let client;
  try {
    client = await pool.connect();
  } catch (e) {
    throw transactionRequiredError(e);
  }
  if (!client || typeof client.query !== 'function' || typeof client.release !== 'function') {
    try { if (client && typeof client.release === 'function') client.release(); } catch (_e) { /* ignore */ }
    throw transactionRequiredError();
  }
  return client;
}

/** FIX06-ACCEPTANCE-03：正式隐患写入口在数据库断开时统一 fail-closed，禁止内存写入返回成功。 */
function databaseUnavailable(action) {
  return err(-1, `DB_UNAVAILABLE: 数据库不可用，正式隐患${action}必须使用 PostgreSQL 事务，已拒绝写入（fail-closed）`);
}

// WP-03：production 越权/无法确认组织归属时，返回明确可追踪的 403（而非 200 假成功）
const forbidden = (message) => ({ __t: 'json', error: { code: 403, message }, httpStatus: 403 });

/**
 * 解析当前请求的隐患数据范围；production 未解析出范围时直接返回 403 描述符。
 * 返回 { scope, deny }：deny 非空表示调用方应直接返回该描述符。
 */
async function resolveScopeOrDeny(req) {
  const scope = await resolveHazardScope(req && req.user);
  if (scope.restricted && !scope.allowed) {
    return { scope, deny: forbidden(scope.reason || SCOPE_MESSAGES.RESOLVE_FAILED) };
  }
  return { scope, deny: null };
}

/**
 * 状态流转 / 详情类入口的记录归属预检：
 * 记录不存在时返回 null（交由各入口给出统一 -2 语义），归属不符返回 403 描述符。
 */
async function guardHazardOwnership(params, scope) {
  if (!scope || scope.restricted !== true) return null;
  const r = await pool.query(
    'SELECT id, responsible_dept_id FROM hazards WHERE id = $1 AND is_deleted = false',
    [params.id]
  );
  if (r.rows.length === 0) return null;
  if (!canAccessHazard(scope, r.rows[0])) return forbidden(SCOPE_MESSAGES.FORBIDDEN);
  return null;
}

// ========== 数据库表初始化（IF NOT EXISTS，可重复执行） ==========
let tablesInitialized = false;

async function ensureTables() {
  if (tablesInitialized) return;
  if (!isConnected()) return;
  try {
    // 1. 隐患附件表
    await pool.query(`
      CREATE TABLE IF NOT EXISTS hazard_attachments (
        id            BIGSERIAL PRIMARY KEY,
        hazard_id     BIGINT NOT NULL,
        filename      VARCHAR(255) NOT NULL,
        original_name VARCHAR(255) NOT NULL,
        file_type     VARCHAR(64) NOT NULL DEFAULT 'document',
        file_size     BIGINT NOT NULL DEFAULT 0,
        file_url      VARCHAR(512) NOT NULL,
        version       VARCHAR(32) NOT NULL DEFAULT '1.0',
        uploaded_by   VARCHAR(64),
        is_latest     BOOLEAN NOT NULL DEFAULT TRUE,
        is_deleted    BOOLEAN NOT NULL DEFAULT FALSE,
        created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at    TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);
    await pool.query('CREATE INDEX IF NOT EXISTS idx_hazard_attachments_hazard ON hazard_attachments(hazard_id)');

    // 2. hazard_versions 的运行期建表已移除（FIX06-ACCEPTANCE-02）：
    //    该表唯一结构/约束来源为正式迁移 server/db/migrations/011_r04_hazard_versions_audit.sql。
    //    禁止在此静默创建缺少外键、唯一索引的简化表。

    // 3. 隐患联动字段（Phase 14：与风险管控模块联动）
    try {
      await pool.query(`ALTER TABLE hazards ADD COLUMN IF NOT EXISTS related_risk_id BIGINT`);
      await pool.query(`ALTER TABLE hazards ADD COLUMN IF NOT EXISTS risk_level VARCHAR(32)`);
    } catch (_e) {
      // 字段已存在或表不存在，忽略
    }

    // 4. Sprint5.9: 添加人员关联字段
    await pool.query(`ALTER TABLE IF EXISTS hazards ADD COLUMN IF NOT EXISTS finder_id BIGINT`);
    await pool.query(`ALTER TABLE IF EXISTS hazards ADD COLUMN IF NOT EXISTS responsible_id BIGINT`);
    await pool.query(`ALTER TABLE IF EXISTS hazards ADD COLUMN IF NOT EXISTS corrector_id BIGINT`);

    // 5. Sprint5.13: 完善隐患模型 - 新增字段
    await pool.query(`ALTER TABLE IF EXISTS hazards ADD COLUMN IF NOT EXISTS hazard_type VARCHAR(64)`);
    await pool.query(`ALTER TABLE IF EXISTS hazards ADD COLUMN IF NOT EXISTS location VARCHAR(255)`);
    await pool.query(`ALTER TABLE IF EXISTS hazards ADD COLUMN IF NOT EXISTS grid_id BIGINT`);
    await pool.query(`ALTER TABLE IF EXISTS hazards ADD COLUMN IF NOT EXISTS rectification TEXT`);
    await pool.query(`ALTER TABLE IF EXISTS hazards ADD COLUMN IF NOT EXISTS reviewer_id BIGINT`);
    await pool.query(`ALTER TABLE IF EXISTS hazards ADD COLUMN IF NOT EXISTS rectify_date DATE`);
    await pool.query(`ALTER TABLE IF EXISTS hazards ADD COLUMN IF NOT EXISTS review_date DATE`);
    await pool.query(`ALTER TABLE IF EXISTS hazards ADD COLUMN IF NOT EXISTS review_result VARCHAR(32)`);
    await pool.query(`ALTER TABLE IF EXISTS hazards ADD COLUMN IF NOT EXISTS deadline_days INT DEFAULT 30`);

    // 6. Sprint5.13: 添加索引
    await pool.query(`CREATE INDEX IF NOT EXISTS idx_hazards_hazard_type ON hazards(hazard_type)`);
    await pool.query(`CREATE INDEX IF NOT EXISTS idx_hazards_responsible_id ON hazards(responsible_id)`);
    await pool.query(`CREATE INDEX IF NOT EXISTS idx_hazards_grid_id ON hazards(grid_id)`);
    await pool.query(`CREATE INDEX IF NOT EXISTS idx_hazards_status ON hazards(status)`);
    await pool.query(`CREATE INDEX IF NOT EXISTS idx_hazards_risk_level ON hazards(risk_level)`);

    tablesInitialized = true;
    console.log('[Hazards] 数据库表 attachments/related_risk/finder/responsible/corrector/hazard_type/location/grid/rectification/reviewer 已就绪（hazard_versions 由正式迁移 011 管理）');
  } catch (err) {
    console.warn('[Hazards] 数据库表初始化失败:', err.message);
  }
}

// ========== 时效状态计算（隐患整改期限，默认30天） ==========
// 规则：基于 hazard_date + deadline_days(默认30天) 计算整改期限
// - 过期：当前日期 > 整改期限 且 未整改完成
// - 临期：距整改期限 ≤ 7 天 且 未整改完成
// - 正常：距整改期限 > 7 天 且 未整改完成
// - 已完成：已整改完成
function calcExpiryStatus(hazardDate, isResolved, deadlineDays) {
  if (isResolved === '是' || isResolved === '已完成' || isResolved === 'completed') return 'resolved';
  const dd = deadlineDays || 30;
  if (!hazardDate) return 'unknown';
  const hd = new Date(hazardDate);
  if (isNaN(hd.getTime())) return 'unknown';
  const deadline = new Date(hd);
  deadline.setDate(deadline.getDate() + parseInt(dd));
  const now = new Date();
  const diffDays = Math.ceil((deadline - now) / (1000 * 60 * 60 * 24));
  if (diffDays < 0) return 'expired';
  if (diffDays <= 7) return 'expiring';
  return 'normal';
}

// ========== Sprint5.13: 隐患状态流转常量 ==========
// W1：状态词表抽到 services/hazardStatusVocab.js（统计服务共用同一份口径），此处原样再导出。
const {
  HAZARD_STATUS,
  LEGACY_STATUS_READ_ONLY,
  CANONICAL_STATUSES,
  isCanonicalStatus,
  toCanonicalStatus,
  statusValuesOf,
} = require('./hazardStatusVocab');

// FIX-09：复查结果合法值。pass 不直接关闭，仅标记“复查通过待正式关闭”；
// fail 回退 processing 重新整改。状态机仍为既有四态，不新增状态、不建第二套状态机。
const REVIEW_PASS = 'pass';
const REVIEW_FAIL = 'fail';

const STATUS_MAP = {
  '发现': HAZARD_STATUS.DISCOVERED,
  '整改中': HAZARD_STATUS.PROCESSING,
  '待复查': HAZARD_STATUS.PENDING_REVIEW,
  '关闭': HAZARD_STATUS.CLOSED,
  '未完成': HAZARD_STATUS.DISCOVERED,
  '已完成': HAZARD_STATUS.CLOSED,
};

const STATUS_LABEL = {
  [HAZARD_STATUS.DISCOVERED]: '发现',
  [HAZARD_STATUS.PROCESSING]: '整改中',
  [HAZARD_STATUS.PENDING_REVIEW]: '待复查',
  [HAZARD_STATUS.CLOSED]: '关闭',
};

function getStatusLabel(status) {
  return STATUS_LABEL[status] || status;
}

// ========== FIX-01：状态词表唯一口径（读取侧兼容别名） ==========
// W1：定义已上移至 services/hazardStatusVocab.js（LEGACY_STATUS_READ_ONLY /
// CANONICAL_STATUSES / isCanonicalStatus / toCanonicalStatus / statusValuesOf 均从该模块导入）。

// ========== 内存降级存储 ==========
let memoryRecords = [];
let memoryHazardAttachments = [];
let memoryHazardVersions = [];
let memoryIdCounter = 1;
let memoryInitialized = false;
let memoryAttachmentIdCounter = 1;
let memoryVersionIdCounter = 1;

function initMemoryData() {
  if (memoryInitialized) return;
  memoryInitialized = true;
  memoryRecords = [];
  memoryIdCounter = 1;
}

// ========== 是否整改完成 转换 ==========
// DB status 存储: '已完成' / '未完成'
// 前端 isResolved: '是' / '否'
// 「已解决」状态集合：closed（标准终态，置首位） + 该态全部历史兼容值。
// FIX-01：由 LEGACY_STATUS_READ_ONLY 派生，不再手写字面量，
// 使隐患列表筛选、告警统计、告警列表三处共用同一状态口径。
const RESOLVED_STATUSES = Object.freeze(statusValuesOf(HAZARD_STATUS.CLOSED));

function statusToIsResolved(status) {
  if (!status) return '否';
  return RESOLVED_STATUSES.includes(status) ? '是' : '否';
}function isResolvedToStatus(isResolved) {
  if (isResolved === '是') return 'closed';
  return '未完成';
}

/**
 * 「是否已解决」过滤条件（B 线修复）
 *
 * 基线缺陷：隐患状态机使用 discovered/processing/pending_review/closed，
 * 而 isResolved 过滤把「是」翻译成历史值「已完成」并 `status = '已完成'`，
 * 于是在当前数据上「已解决=是」恒返回 0 条（实际有 61 条 closed），
 * 「已解决=否」同样恒为 0 —— 列表筛选与统计口径自相矛盾。
 *
 * @param {string} isResolved 前端取值：'是' / '否'
 * @param {number} paramIdx 下一个可用的占位符序号（从 1 开始）
 * @returns {{sql: string, params: string[], nextIdx: number}}
 */
function buildIsResolvedSql(isResolved, paramIdx) {
  const placeholders = RESOLVED_STATUSES.map((_, i) => `$${paramIdx + i}`).join(', ');
  const nextIdx = paramIdx + RESOLVED_STATUSES.length - 1;
  if (isResolved === '是') {
    return { sql: `status IN (${placeholders})`, params: [...RESOLVED_STATUSES], nextIdx };
  }
  return {
    sql: `(status IS NULL OR status NOT IN (${placeholders}))`,
    params: [...RESOLVED_STATUSES],
    nextIdx,
  };
}

// ========== 格式化行 ==========
function formatDate(date) {
  if (!date) return null;
  const d = date instanceof Date ? date : new Date(date);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

// ========== 隐患位置自动提取 ==========
// 规则：description 中如包含「环卫作业中心」或「市政绿化作业中心」下属单位的核心地名（去后缀「作业中心/公园/镇/乡/街道/园区」），
// 则把完整单位名作为隐患位置（如「长官转运站顶层...」→ 核心词「长官」→ 完整名「长官镇」）。
// 优先使用 DB 已有 location，DB 为空时回退到自动提取。
let orgTownNamesCache = null;
let orgTownNamesCacheAt = 0;
async function getOrgTownNames(client) {
  const now = Date.now();
  if (orgTownNamesCache && now - orgTownNamesCacheAt < 5 * 60 * 1000) return orgTownNamesCache;
  try {
    const r = await client.query(
      `SELECT o.org_name
       FROM hse_org_unit o
       JOIN hse_org_unit p ON p.id = o.parent_id
       WHERE p.org_type = 'center' AND p.org_name IN ('环卫作业中心', '市政绿化作业中心')
         AND o.is_deleted IS NOT TRUE`
    );
    // 每条组织名生成 { full, core }：full 为完整单位名（用于显示），core 为去掉行政区划后缀的核心词（用于模糊匹配）
    orgTownNamesCache = r.rows.map((row) => {
      const full = String(row.org_name).replace(/作业中心$/, '').replace(/公园$/, '').trim();
      const core = full.replace(/镇$|乡$|街道$|园区$/, '').trim();
      return { full, core };
    }).filter((t) => t.core);
    orgTownNamesCacheAt = now;
    return orgTownNamesCache;
  } catch (e) {
    console.warn('[Hazards] 加载组织乡镇名称失败:', e.message);
    return orgTownNamesCache || [];
  }
}
function extractLocationFromDescription(description, townNames) {
  if (!description || !townNames || !townNames.length) return '';
  for (const t of townNames) {
    if (description.includes(t.core)) return t.full;
  }
  return '';
}

/**
 * 批量取组织名称（D 线：组织归属必须来自 hse_org_unit 可信数据源，禁止前端硬编码）
 * @param {Array} rows hazards 行集合
 * @returns {Promise<Map<number,string>>} org_unit_id → org_name
 */
async function loadOrgNameMap(rows) {
  const ids = [...new Set((rows || []).map((r) => r && r.org_unit_id).filter(Boolean).map(Number))];
  const map = new Map();
  if (ids.length === 0) return map;
  try {
    const r = await pool.query(
      'SELECT id, org_name FROM hse_org_unit WHERE id = ANY($1::int[]) AND is_deleted = false',
      [ids]
    );
    for (const row of r.rows) map.set(Number(row.id), row.org_name);
  } catch (err) {
    // 组织表不可用时只影响展示字段，不影响隐患主流程
    console.error('[hazardService] 组织名称查询失败:', err.message);
  }
  return map;
}

function formatRow(row, townNames, orgNameById) {
  const checkDate = row.hazard_date ? (row.hazard_date instanceof Date ? row.hazard_date : new Date(row.hazard_date)) : null;
  const fixDate = row.fix_date ? (row.fix_date instanceof Date ? row.fix_date : new Date(row.fix_date)) : null;
  const rectifyDate = row.rectify_date ? (row.rectify_date instanceof Date ? row.rectify_date : new Date(row.rectify_date)) : null;
  const reviewDate = row.review_date ? (row.review_date instanceof Date ? row.review_date : new Date(row.review_date)) : null;
  const isResolved = statusToIsResolved(row.status);
  const checkDateStr = checkDate ? formatDate(checkDate) : null;
  const expiryStatus = calcExpiryStatus(checkDateStr, isResolved, row.deadline_days);

  // 隐患位置：DB 已存则用 DB 值，否则从 description 自动匹配环卫/市政绿化作业中心下属乡镇/公园
  const dbLocation = row.location || '';
  const location = dbLocation || extractLocationFromDescription(row.description || '', townNames);

  return camelKeys({
    id: row.id,
    no: row.no || null,
    description: row.description || '',
    measure: row.measure || '',
    checkDate: checkDateStr,
    checker: row.checker || '',
    fixer: row.fixer || '',
    fixDate: fixDate ? formatDate(fixDate) : null,
    // UI 按状态控制普通编辑 / 整改 / 删除入口；此前 formatRow 未回传 status，
    // 列表与详情的「状态」列恒显示 '-'，操作边界也只能按异常状态只读处理。
    status: row.status || null,
    isResolved,
    expiryStatus,
    remark: row.remark || '',
    relatedRiskId: row.related_risk_id || null,
    riskLevel: row.risk_level || null,
    // D 线：组织归属字段（来源 hse_org_unit；legacy hazards 多数 org_unit_id 为空，
    // 前端按空值显示 '-'，不得用前端硬编码补位）
    orgUnitId: row.org_unit_id || null,
    orgUnitName: (orgNameById && row.org_unit_id && orgNameById.get(Number(row.org_unit_id))) || null,
    responsibleDept: row.responsible_dept || '',
    finderId: row.finder_id || null,
    responsibleId: row.responsible_id || null,
    correctorId: row.corrector_id || null,
    // P0-3: 检查/整改人员关联员工ID（花名册为基石）
    checkerId: row.checker_id || null,
    fixerId: row.fixer_id || null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    hazardType: row.hazard_type || null,
    location,
    gridId: row.grid_id || null,
    rectification: row.rectification || '',
    reviewerId: row.reviewer_id || null,
    rectifyDate: rectifyDate ? formatDate(rectifyDate) : null,
    reviewDate: reviewDate ? formatDate(reviewDate) : null,
    reviewResult: row.review_result || null,
    deadlineDays: row.deadline_days || 30,
  });
}

// ========== 隐患过期 → 通知中心推送（urgent 级别）==========
async function notifyHazardExpiry(hazard, status) {
  try {
    if (!hazard) return;
    const title = status === 'expired'
      ? `隐患整改已过期：${hazard.description || '#'+hazard.id}`
      : `隐患整改临期提醒：${hazard.description || '#'+hazard.id}`;
    const content = status === 'expired'
      ? `隐患「${hazard.description || ''}」（检查日期 ${hazard.hazard_date || hazard.checkDate || '-'}）已超过整改期限，请立即处置。`
      : `隐患「${hazard.description || ''}」（检查日期 ${hazard.hazard_date || hazard.checkDate || '-'}）将在 7 天内到期整改，请尽快处置。`;
    await createNotification({
      userId: null, // 系统级广播
      title,
      content,
      type: 'alert', // urgent → alert 级别
      bizType: 'hazard_expired',
      bizId: String(hazard.id),
      pushWs: true,
    });
  } catch (err) {
    console.warn('[Hazards] 通知推送失败:', err.message);
  }
}

// ========== 反向联动：隐患整改完成 → 更新关联风险点 ==========
// 更新 risk_sources.last_hazard_check_date = 隐患整改完成日期（fix_date 或今天）
// 更新 risk_sources.hazard_count = 该风险点关联的未完成隐患数（递减逻辑通过重新统计实现）
async function syncRiskOnHazardResolve(riskId, fixDate, client) {
  if (!riskId) return;
  try {
    const today = fixDate || new Date().toISOString().slice(0, 10);
    if (isConnected()) {
      const sql = `
        UPDATE risk_sources
        SET last_hazard_check_date = $1,
            hazard_count = (
              SELECT COUNT(*)::int FROM hazards h
              WHERE h.related_risk_id = $2
                AND h.is_deleted = FALSE
                AND h.status != '已完成'
            ),
            updated_at = CURRENT_TIMESTAMP
        WHERE id = $2
      `;
      if (client) {
        await client.query(sql, [today, riskId]);
      } else {
        await pool.query(sql, [today, riskId]);
      }
    }
    // 内存降级模式无 risk_sources 数据，这里不做处理
  } catch (err) {
    // FIX-09：风险点联动属于正式关闭事务的一部分。失败必须让事务整体回滚（fail-closed），
    // 绝不留下“隐患已关闭但风险点未联动”的部分提交。
    throw new Error(`风险点联动失败（隐患关闭已回滚）: ${err.message}`);
  }
}

// ========== GET / — 列表 ==========
async function list(query, req) {
  const { scope, deny } = await resolveScopeOrDeny(req);
  if (deny) return deny;

  let townNames = [];
  try {
    const client = await pool.connect();
    try {
      townNames = await getOrgTownNames(client);
    } finally {
      client.release();
    }
  } catch (e) {
    console.warn('[Hazards] 预加载组织乡镇名称失败:', e.message);
  }

  if (!isConnected()) {
    // production 在内存降级模式下无法确认组织归属 → fail-closed
    if (scope.restricted) return forbidden(SCOPE_MESSAGES.DEGRADED);
    initMemoryData();
    let data = memoryRecords.filter(r => !r.is_deleted);
    const { page = 1, pageSize = 20, keyword, isResolved, startDate, endDate, status, hazardType, riskLevel } = query;
    if (keyword) {
      const kw = keyword.toLowerCase();
      data = data.filter(r =>
        (r.description && r.description.toLowerCase().includes(kw)) ||
        (r.checker && r.checker.toLowerCase().includes(kw)) ||
        (r.fixer && r.fixer.toLowerCase().includes(kw))
      );
    }
    if (isResolved) {
      const targetStatus = isResolvedToStatus(isResolved);
      data = data.filter(r => statusToIsResolved(r.status) === isResolved);
    }
    if (status) {
      data = data.filter(r => r.status === status);
    }
    if (hazardType) {
      data = data.filter(r => r.hazard_type === hazardType);
    }
    if (riskLevel) {
      data = data.filter(r => r.risk_level === riskLevel);
    }
    if (startDate) {
      data = data.filter(r => {
        const d = r.hazard_date ? new Date(r.hazard_date) : null;
        return d && d >= new Date(startDate);
      });
    }
    if (endDate) {
      data = data.filter(r => {
        const d = r.hazard_date ? new Date(r.hazard_date) : null;
        return d && d <= new Date(endDate);
      });
    }
    const { list: mList, total } = paginateMemory(data, page, pageSize);
    return ok({ list: mList.map((r) => formatRow(r, townNames)), total, page: parseInt(page), pageSize: parseInt(pageSize) }, '查询成功(内存模式)');
  }

  let whereSql = ' WHERE is_deleted = false';
  const params = [];
  let paramIdx = 0;

  // WP-03：服务端组织范围条件先行拼接，查询参数无法扩大范围
  const scoped = scopeClause(scope, 1);
  if (scoped.sql) {
    whereSql += ` AND ${scoped.sql}`;
    params.push(...scoped.params);
    paramIdx = scoped.params.length;
  }

  const { page = 1, pageSize = 20, keyword, isResolved, startDate, endDate, status, hazardType, riskLevel } = query;

  if (keyword) {
    paramIdx++;
    whereSql += ` AND (description ILIKE $${paramIdx} OR checker ILIKE $${paramIdx} OR fixer ILIKE $${paramIdx})`;
    params.push(`%${keyword}%`);
  }
  if (isResolved) {
    // B 线修复：按「已解决状态集合」过滤，兼容 closed 与历史词表；
    // 原实现 status = '已完成' 在当前数据上恒 0 条。
    const clause = buildIsResolvedSql(isResolved, paramIdx + 1);
    whereSql += ` AND ${clause.sql}`;
    params.push(...clause.params);
    paramIdx = clause.nextIdx;
  }
  if (status) {
    paramIdx++;
    whereSql += ` AND status = $${paramIdx}`;
    params.push(status);
  }
  if (hazardType) {
    paramIdx++;
    whereSql += ` AND hazard_type = $${paramIdx}`;
    params.push(hazardType);
  }
  if (riskLevel) {
    paramIdx++;
    whereSql += ` AND risk_level = $${paramIdx}`;
    params.push(riskLevel);
  }
  if (startDate) {
    paramIdx++;
    whereSql += ` AND hazard_date >= $${paramIdx}`;
    params.push(startDate);
  }
  if (endDate) {
    paramIdx++;
    whereSql += ` AND hazard_date <= $${paramIdx}`;
    params.push(endDate);
  }

  const countResult = await pool.query(`SELECT COUNT(*)::int AS total FROM hazards${whereSql}`, params);
  const total = countResult.rows[0].total;

  const offset = (parseInt(page) - 1) * parseInt(pageSize);
  paramIdx++;
  const limitP = paramIdx;
  params.push(parseInt(pageSize));
  paramIdx++;
  const offsetP = paramIdx;
  params.push(offset);

  const result = await pool.query(
    `SELECT * FROM hazards${whereSql} ORDER BY hazard_date DESC, id DESC LIMIT $${limitP} OFFSET $${offsetP}`,
    params
  );

  const orgNameById = await loadOrgNameMap(result.rows);

  return ok({
    list: result.rows.map((r) => formatRow(r, townNames, orgNameById)),
    total,
    page: parseInt(page),
    pageSize: parseInt(pageSize)
  }, '查询成功');
}

// ========== GET /stats — 统计 ==========
async function stats(req) {
  const { scope, deny } = await resolveScopeOrDeny(req);
  if (deny) return deny;

  // WP-03：统计范围必须与列表权限范围一致（同一 responsible_dept_id 条件）
  const scoped = scopeClause(scope, 1);
  const condPlain = scoped.sql ? ` AND ${scoped.sql}` : '';
  const condAlias = scoped.sql ? ` AND ${scopeClause(scope, 1, 'h.').sql}` : '';
  const scopeParams = scoped.params;

  if (!isConnected()) {
    if (scope.restricted) return forbidden(SCOPE_MESSAGES.DEGRADED);
    const total = memoryRecords.filter(r => !r.is_deleted).length;
    const resolved = memoryRecords.filter(r => !r.is_deleted && statusToIsResolved(r.status) === '是').length;
    return ok({
      total,
      resolved,
      unresolved: total - resolved,
      discovered: memoryRecords.filter(r => !r.is_deleted && r.status === HAZARD_STATUS.DISCOVERED).length,
      processing: memoryRecords.filter(r => !r.is_deleted && r.status === HAZARD_STATUS.PROCESSING).length,
      pendingReview: memoryRecords.filter(r => !r.is_deleted && r.status === HAZARD_STATUS.PENDING_REVIEW).length,
      closed: memoryRecords.filter(r => !r.is_deleted && r.status === HAZARD_STATUS.CLOSED).length,
      byDepartment: [],
      byPosition: [],
      byRegion: [],
      repeatedHazards: [],
    }, '统计成功(内存模式)');
  }

  const [totalR, discoveredR, processingR, pendingReviewR, closedR] = await Promise.all([
    pool.query(`SELECT COUNT(*)::int AS total FROM hazards WHERE is_deleted = false${condPlain}`, scopeParams),
    pool.query(`SELECT COUNT(*)::int AS total FROM hazards WHERE is_deleted = false AND status = '${HAZARD_STATUS.DISCOVERED}'${condPlain}`, scopeParams),
    pool.query(`SELECT COUNT(*)::int AS total FROM hazards WHERE is_deleted = false AND status = '${HAZARD_STATUS.PROCESSING}'${condPlain}`, scopeParams),
    pool.query(`SELECT COUNT(*)::int AS total FROM hazards WHERE is_deleted = false AND status = '${HAZARD_STATUS.PENDING_REVIEW}'${condPlain}`, scopeParams),
    pool.query(`SELECT COUNT(*)::int AS total FROM hazards WHERE is_deleted = false AND status = '${HAZARD_STATUS.CLOSED}'${condPlain}`, scopeParams),
  ]);

  const total = totalR.rows[0].total;
  const discovered = discoveredR.rows[0].total;
  const processing = processingR.rows[0].total;
  const pendingReview = pendingReviewR.rows[0].total;
  const closed = closedR.rows[0].total;

  const departmentStats = await pool.query(`
    SELECT ou.org_name AS department_name, COUNT(*)::int AS total
    FROM hazards h
    LEFT JOIN hse_org_unit ou ON h.responsible_id = (
      SELECT ear.org_unit_id FROM employee_assignment ear
      WHERE ear.employee_id = h.responsible_id AND ear.is_current = true LIMIT 1
    )
    WHERE h.is_deleted = false AND h.responsible_id IS NOT NULL${condAlias}
    GROUP BY ou.org_name
    ORDER BY total DESC
    LIMIT 20
  `, scopeParams);

  const positionStats = await pool.query(`
    SELECT pos.name AS position_name, COUNT(*)::int AS total
    FROM hazards h
    LEFT JOIN employee_assignment ear ON ear.employee_id = h.responsible_id AND ear.is_current = true
    LEFT JOIN position pos ON pos.id = ear.position_id
    WHERE h.is_deleted = false AND h.responsible_id IS NOT NULL${condAlias}
    GROUP BY pos.name
    ORDER BY total DESC
    LIMIT 20
  `, scopeParams);

  const regionStats = await pool.query(`
    SELECT h.location AS region, COUNT(*)::int AS total
    FROM hazards h
    WHERE h.is_deleted = false AND h.location IS NOT NULL AND h.location != ''${condAlias}
    GROUP BY h.location
    ORDER BY total DESC
    LIMIT 20
  `, scopeParams);

  const repeatedStats = await pool.query(`
    SELECT h.description, COUNT(*)::int AS repeat_count, 
           MIN(h.hazard_date)::text AS first_discovered,
           MAX(h.hazard_date)::text AS last_discovered
    FROM hazards h
    WHERE h.is_deleted = false${condAlias}
    GROUP BY h.description
    HAVING COUNT(*) > 1
    ORDER BY repeat_count DESC
    LIMIT 20
  `, scopeParams);

  const highRiskStats = await pool.query(`
    SELECT COUNT(*)::int AS total FROM hazards WHERE is_deleted = false AND risk_level IN ('重大', '一级', 'high')${condPlain}
  `, scopeParams);

  const overdueStats = await pool.query(`
    SELECT COUNT(*)::int AS total FROM hazards h
    WHERE h.is_deleted = false${condAlias}
      AND h.status != '${HAZARD_STATUS.CLOSED}'
      AND h.hazard_date IS NOT NULL
      AND h.hazard_date + (h.deadline_days || ' days')::interval < CURRENT_DATE
  `, scopeParams);

  return ok({
    total,
    discovered,
    processing,
    pendingReview,
    closed,
    highRiskCount: highRiskStats.rows[0].total,
    overdueCount: overdueStats.rows[0].total,
    byDepartment: departmentStats.rows.map(camelKeys),
    byPosition: positionStats.rows.map(camelKeys),
    byRegion: regionStats.rows.map(camelKeys),
    repeatedHazards: repeatedStats.rows.map(camelKeys),
  }, '统计成功');
}

// ========== GET /:id/related-risk — 获取隐患关联的风险点信息 ==========
async function relatedRisk(params, req) {
  const { scope, deny } = await resolveScopeOrDeny(req);
  if (deny) return deny;
  const ownershipDenied = await guardHazardOwnership(params, scope);
  if (ownershipDenied) return ownershipDenied;

  const { id } = params;

  if (!isConnected()) {
    initMemoryData();
    const record = memoryRecords.find((r) => r.id === parseInt(id) && !r.is_deleted);
    if (!record) return notFound('隐患不存在');
    const rid = record.related_risk_id;
    if (!rid) return ok(null, '无关联风险点(内存模式)');
    // 内存降级模式无 risk_sources 数据，仅返回关联 id
    return ok({ id: rid, riskLevel: record.risk_level || null }, '查询成功(内存模式)');
  }

  await ensureTables();

  // 通过 hazards.related_risk_id 直接关联 risk_sources
  const result = await pool.query(`
    SELECT rs.id, rs.name, rs.level, rs.type, rs.location, rs.area, rs.status,
           rs.measures, rs.assessment_date, rs.review_cycle,
           rs.last_hazard_check_date, rs.hazard_count
    FROM hazards h
    JOIN risk_sources rs ON rs.id = h.related_risk_id AND rs.is_deleted = FALSE
    WHERE h.id = $1 AND h.is_deleted = FALSE
  `, [id]);

  if (result.rows.length === 0) {
    return ok(null, '无关联风险点');
  }

  return ok(camelKeys(result.rows[0]), '查询成功');
}

// ========== CSV 导出辅助 ==========
function buildHazardCsv(data) {
  const headers = ['ID', '序号', '隐患描述', '整改措施', '检查时间', '检查人员', '整改人员', '整改时间', '整改状态', '时效状态', '备注', '创建时间'];
  const rows = data.map(r => [
    r.id || '',
    r.no !== null && r.no !== undefined ? r.no : '',
    (r.description || '').replace(/"/g, '""'),
    (r.measure || '').replace(/"/g, '""'),
    r.hazard_date ? new Date(r.hazard_date).toISOString().slice(0, 10) : '',
    r.checker || '',
    r.fixer || '',
    r.fix_date ? new Date(r.fix_date).toISOString().slice(0, 10) : '',
    r.status || r.isResolved || '',
    r.expiry_status || r.expiryStatus || '',
    (r.remark || '').replace(/"/g, '""'),
    r.created_at ? new Date(r.created_at).toISOString().slice(0, 10) : '',
  ].map(v => `"${v}"`).join(','));
  return '\uFEFF' + headers.map(h => `"${h}"`).join(',') + '\n' + rows.join('\n');
}

// ========== GET /export — 导出隐患清单（CSV） ==========
async function exportCsv(req) {
  const { scope, deny } = await resolveScopeOrDeny(req);
  if (deny) return deny;

  if (!isConnected()) {
    if (scope.restricted) return forbidden(SCOPE_MESSAGES.DEGRADED);
    initMemoryData();
    const data = memoryRecords.filter(r => !r.is_deleted).map(r => ({
      ...r,
      expiry_status: calcExpiryStatus(r.hazard_date, statusToIsResolved(r.status)),
    }));
    return { __t: 'csv', csv: buildHazardCsv(data) };
  }

  const scoped = scopeClause(scope, 1);
  const result = await pool.query(`
    SELECT id, no, hazard_date, description, measure, checker, fixer, fix_date, status, remark, created_at
    FROM hazards WHERE is_deleted = FALSE${scoped.sql ? ` AND ${scoped.sql}` : ''} ORDER BY hazard_date DESC NULLS LAST, id DESC
  `, scoped.params);
  const list = result.rows.map(r => ({
    ...r,
    expiry_status: calcExpiryStatus(r.hazard_date, statusToIsResolved(r.status)),
  }));
  return { __t: 'csv', csv: buildHazardCsv(list) };
}

// ========== GET /:id — 单条 ==========
async function detail(params, req) {
  const { scope, deny } = await resolveScopeOrDeny(req);
  if (deny) return deny;

  if (!isConnected()) {
    if (scope.restricted) return forbidden(SCOPE_MESSAGES.DEGRADED);
    initMemoryData();
    const record = memoryRecords.find(r => r.id === parseInt(params.id) && !r.is_deleted);
    if (!record) return notFound();
    return ok(formatRow(record), '查询成功');
  }

  const result = await pool.query('SELECT * FROM hazards WHERE id = $1 AND is_deleted = false', [params.id]);
  if (result.rows.length === 0) return err(-2, '记录不存在');
  // WP-03：详情必须在服务端校验记录归属，禁止以详情 ID 直接读取其他单位数据
  if (!canAccessHazard(scope, result.rows[0])) return forbidden(SCOPE_MESSAGES.FORBIDDEN);
  const orgNameById = await loadOrgNameMap(result.rows);
  return ok(formatRow(result.rows[0], undefined, orgNameById), '查询成功');
}

// ========== POST / — 创建 ==========
async function create(body, req, options = {}) {
  const { scope, deny } = await resolveScopeOrDeny(req);
  if (deny) return deny;

  const b = body;
  const description = b.description || '';
  const measure = b.measure || '';
  const hazardDate = b.checkDate || b.hazard_date || null;
  const checker = b.checker || '';
  const fixer = b.fixer || '';
  const fixDate = b.fixDate || b.fix_date || null;
  const relatedRiskId = b.relatedRiskId || b.related_risk_id || null;
  const riskLevel = b.riskLevel || b.risk_level || null;
  const finderId = b.finderId || b.finder_id || null;
  const responsibleId = b.responsibleId || b.responsible_id || null;
  const correctorId = b.correctorId || b.corrector_id || null;
  // P0-3: 检查/整改人员关联员工ID（花名册为基石）
  const checkerId = b.checkerId || b.checker_id || null;
  const fixerId = b.fixerId || b.fixer_id || null;
  const hazardType = b.hazardType || b.hazard_type || null;
  const location = b.location || '';
  const gridId = b.gridId || b.grid_id || null;
  const deadlineDays = b.deadlineDays || b.deadline_days || 30;

  // HSE-LEGACY-HAZARD-STATE-GUARD-01：创建的隐患必须从 discovered 起步——
  // 不得通过通用 CRUD 直接以 closed/processing 等状态建档绕过状态机
  //（统一状态边界：关闭必须以合法复查通过为前提，而复查写入口当前安全禁用）。
  const createStatusHit = PROTECTED_UPDATE_FIELDS.filter((f) => b[f] !== undefined);
  if (createStatusHit.length > 0) {
    return err(-3, `创建接口不得指定状态或复查字段（${createStatusHit.join('/')}）；隐患一律以 discovered 状态创建`);
  }

  const status = HAZARD_STATUS.DISCOVERED;

  // FIX06-ACCEPTANCE-02：缺少真实登录操作人时拒绝正式写入，不生成 admin/unknown 等虚假操作人。
  const actor = resolveHazardActor(req);
  if (!actor) return err(-3, '未识别操作人身份，拒绝创建隐患（fail-closed）');

  // WP-03：production 创建时由服务端落定归属单位（不接受请求体指定部门），
  // 无归属或多个在职组织无法唯一确定归属 → fail-closed，避免产生不可归属记录。
  let owningDeptId = null;
  if (scope.restricted) {
    if (!Array.isArray(scope.baseOrgUnitIds) || scope.baseOrgUnitIds.length !== 1) {
      return forbidden(SCOPE_MESSAGES.AMBIGUOUS_ORG);
    }
    owningDeptId = scope.baseOrgUnitIds[0];
  } else {
    // W4：检查中心同步正式隐患时，公司级角色可显式指定归属单位；
    // 受限角色仍由服务端强制落定，忽略请求体，权限边界不变。
    const bodyDept = b.responsibleDeptId || b.responsible_dept_id;
    owningDeptId = bodyDept ? Number(bodyDept) : null;
  }
  const hazardSource = b.hazardSource || b.hazard_source || null;

  if (!isConnected()) {
    return databaseUnavailable('创建');
  }

  await ensureTables();

  // FIX06-ACCEPTANCE-02：业务记录、初始版本 1.0、Outbox 必须同一事务；任一失败整体回滚。
  const client = await requireTransactionClient();
  let inTx = false;
  let newHazard;
  try {
    await client.query('BEGIN');
    inTx = true;
    const result = await client.query(`
      WITH inserted AS (
        INSERT INTO hazards (no, hazard_date, description, measure, checker, fixer, fix_date, status, remark, related_risk_id, risk_level, finder_id, responsible_id, corrector_id, checker_id, fixer_id, hazard_type, location, grid_id, deadline_days, responsible_dept_id, hazard_source)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22)
        RETURNING *
      ), outbox_event AS (
        INSERT INTO public.pg_sync_outbox
          (aggregate_type, aggregate_id, sync_revision, event_type, payload)
        SELECT 'hazard', id, 1, 'upsert',
               jsonb_build_object('source', 'hse_express', 'action', 'create')
          FROM inserted
        ON CONFLICT DO NOTHING
        RETURNING id
      )
      SELECT * FROM inserted
    `, [
      b.no || null, hazardDate, description, measure,
      checker, fixer, fixDate, status, b.remark || '',
      relatedRiskId, riskLevel, finderId, responsibleId, correctorId,
      checkerId, fixerId,
      hazardType, location, gridId, deadlineDays,
      owningDeptId, hazardSource
    ]);

    newHazard = result.rows[0];
    if (!newHazard || newHazard.id == null) throw new Error('创建隐患未返回有效记录');

    if (options && (options.hazardRecordId != null || options.inspectionRecordId != null)) {
      await client.query(
        `UPDATE hazards
            SET hazard_record_id = $1, inspection_record_id = $2, updated_at = CURRENT_TIMESTAMP
          WHERE id = $3 AND is_deleted = false`,
        [options.hazardRecordId ?? null, options.inspectionRecordId ?? null, newHazard.id]
      );
    }

    await insertHazardVersion(
      client,
      newHazard.id,
      'create',
      options && options.hazardRecordId != null
        ? `创建隐患（来源检查隐患 #${options.hazardRecordId}）：操作人ID=${actor.id}`
        : `创建隐患：操作人ID=${actor.id}`,
      actor.username,
      { lockParent: false }
    );
    await client.query('COMMIT');
    inTx = false;
  } catch (e) {
    if (inTx) { try { await client.query('ROLLBACK'); } catch (_e) { /* ignore */ } }
    throw e;
  } finally {
    client.release();
  }

  hseEventSync.syncHazard(newHazard.id, newHazard).catch(err => {
    console.error('Failed to sync hazard to hse_events:', err.message);
  });

  if (riskLevel && ['重大', '一级', 'high', 'critical'].includes(riskLevel)) {
    notifyHazardExpiry(newHazard, 'expiring').catch(() => {});
  }

  auditLog({ userId: req?.user?.id, username: req?.user?.username, action: 'create', module: 'hazards', description: `创建隐患记录`, ip: req?.ip }).catch(() => {});
  return ok(formatRow(newHazard), '创建成功');
}

// ========== PUT /:id — 更新 ==========
// HSE-LEGACY-HAZARD-STATE-GUARD-01 A：通用编辑接口不得绕过状态机。
// status / isResolved / reviewerId / reviewDate / reviewResult 均为状态与复查结果字段，
// 收到任一即显式拒绝（不静默剥离，避免"部分生效"假成功）；状态变化只能走
// rectify / submitReview 专门流转入口（review / close 写入口在正式复查授权前安全禁用）。
const PROTECTED_UPDATE_FIELDS = ['status', 'isResolved', 'reviewerId', 'reviewResult', 'reviewDate'];
const PROTECTED_UPDATE_SQL_COLUMNS = ['status', 'reviewer_id', 'review_result', 'review_date'];

// HSE-DESKTOP-HAZARD-UI-BROWSER-AND-EDIT-BOUNDARY-CLOSURE-01：
// 普通编辑 / 整改字段编辑 / 状态流转三者权限分离。
//  - 普通编辑仅允许 discovered / processing；pending_review / closed / 异常状态一律只读；
//  - 整改结果字段只能由专门的整改入口（rectify）写入，普通编辑不得夹带；
//  - 删除仅允许 discovered，其余状态保守拒绝（业务授权待裁决，不放宽现有范围）。
const ORDINARY_EDIT_STATUSES = [HAZARD_STATUS.DISCOVERED, HAZARD_STATUS.PROCESSING];
const RECTIFY_ONLY_FIELDS = ['rectification', 'rectifyDate', 'correctorId'];

async function update(params, body, req) {
  const { scope, deny } = await resolveScopeOrDeny(req);
  if (deny) return deny;
  const ownershipDenied = await guardHazardOwnership(params, scope);
  if (ownershipDenied) return ownershipDenied;

  const b = body;
  const hit = PROTECTED_UPDATE_FIELDS.filter((f) => b[f] !== undefined);
  if (hit.length > 0) {
    return err(-3, `通用编辑接口不得修改状态或复查字段（${hit.join('/')}）；状态变化请使用专门的状态流转入口`);
  }
  const rectifyHit = RECTIFY_ONLY_FIELDS.filter((f) => b[f] !== undefined);
  if (rectifyHit.length > 0) {
    return err(-3, `整改字段不得通过普通编辑修改（${rectifyHit.join('/')}）；请使用整改入口`);
  }

  const setClauses = [];
  const ps = [];
  let i = 1;

  if (b.no !== undefined) { setClauses.push(`no = $${i++}`); ps.push(b.no); }
  if (b.description !== undefined) { setClauses.push(`description = $${i++}`); ps.push(b.description); }
  if (b.measure !== undefined) { setClauses.push(`measure = $${i++}`); ps.push(b.measure); }
  if (b.checkDate !== undefined) { setClauses.push(`hazard_date = $${i++}`); ps.push(b.checkDate); }
  if (b.checker !== undefined) { setClauses.push(`checker = $${i++}`); ps.push(b.checker); }
  if (b.fixer !== undefined) { setClauses.push(`fixer = $${i++}`); ps.push(b.fixer); }
  if (b.fixDate !== undefined) { setClauses.push(`fix_date = $${i++}`); ps.push(b.fixDate); }
  if (b.remark !== undefined) { setClauses.push(`remark = $${i++}`); ps.push(b.remark); }
  if (b.relatedRiskId !== undefined) { setClauses.push(`related_risk_id = $${i++}`); ps.push(b.relatedRiskId || null); }
  if (b.riskLevel !== undefined) { setClauses.push(`risk_level = $${i++}`); ps.push(b.riskLevel || null); }
  if (b.finderId !== undefined) { setClauses.push(`finder_id = $${i++}`); ps.push(b.finderId || null); }
  if (b.responsibleId !== undefined) { setClauses.push(`responsible_id = $${i++}`); ps.push(b.responsibleId || null); }
  if (b.correctorId !== undefined) { setClauses.push(`corrector_id = $${i++}`); ps.push(b.correctorId || null); }
  // P0-3: 检查/整改人员关联员工ID
  if (b.checkerId !== undefined || b.checker_id !== undefined) { setClauses.push(`checker_id = $${i++}`); ps.push(b.checkerId || b.checker_id || null); }
  if (b.fixerId !== undefined || b.fixer_id !== undefined) { setClauses.push(`fixer_id = $${i++}`); ps.push(b.fixerId || b.fixer_id || null); }

  if (b.hazardType !== undefined) { setClauses.push(`hazard_type = $${i++}`); ps.push(b.hazardType || null); }
  if (b.location !== undefined) { setClauses.push(`location = $${i++}`); ps.push(b.location); }
  if (b.gridId !== undefined) { setClauses.push(`grid_id = $${i++}`); ps.push(b.gridId || null); }
  if (b.rectification !== undefined) { setClauses.push(`rectification = $${i++}`); ps.push(b.rectification); }
  if (b.rectifyDate !== undefined) { setClauses.push(`rectify_date = $${i++}`); ps.push(b.rectifyDate || null); }
  if (b.deadlineDays !== undefined) { setClauses.push(`deadline_days = $${i++}`); ps.push(b.deadlineDays); }

  setClauses.push('updated_at = CURRENT_TIMESTAMP');

  // FIX06-ACCEPTANCE-02：普通编辑同样必须有真实操作人；缺失 actor 时拒绝写入，不回退 admin/unknown。
  const actor = resolveHazardActor(req);
  if (!actor) return err(-3, '未识别操作人身份，拒绝编辑隐患（fail-closed）');

  if (!isConnected()) {
    return databaseUnavailable('编辑');
  }

  // 状态准入直接写在 UPDATE 的 WHERE 中，判定与更新同一条原子语句，避免先查后改并发窗口；
  // 状态不符时再单独查一次，仅用于区分「不存在」与「状态不允许」。
  ps.push(ORDINARY_EDIT_STATUSES[0], ORDINARY_EDIT_STATUSES[1], params.id);

  // WP-03：scope 条件下沉到 UPDATE 的 WHERE，避免“先查后改”并发窗口内越权改写
  let scopeSql = '';
  if (scope.restricted) {
    ps.push(scope.orgUnitIds);
    scopeSql = ` AND responsible_dept_id = ANY($${ps.length}::bigint[])`;
  }

  // FIX06-ACCEPTANCE-02：UPDATE + Outbox + 新版本记录同一事务；版本记录失败整体回滚。
  const client = await requireTransactionClient();
  let inTx = false;
  let updated;
  try {
    await client.query('BEGIN');
    inTx = true;
    const result = await client.query(
      `WITH updated AS (
         UPDATE hazards SET ${setClauses.join(', ')}
          WHERE id = $${i + 2} AND is_deleted = false AND status IN ($${i}, $${i + 1})${scopeSql}
          RETURNING *
       ), outbox_event AS (
         INSERT INTO public.pg_sync_outbox
           (aggregate_type, aggregate_id, sync_revision, event_type, payload)
         SELECT 'hazard', u.id,
                (SELECT COALESCE(MAX(sync_revision), 0) + 1
                   FROM public.pg_sync_outbox
                  WHERE aggregate_type = 'hazard' AND aggregate_id = u.id),
                'upsert', jsonb_build_object('source', 'hse_express', 'action', 'update')
           FROM updated u
         ON CONFLICT DO NOTHING
         RETURNING id
       )
       SELECT * FROM updated`,
      ps
    );

    if (result.rows.length === 0) {
      const current = await client.query(
        'SELECT status FROM hazards WHERE id = $1 AND is_deleted = false',
        [params.id]
      );
      await client.query('ROLLBACK');
      inTx = false;
      if (current.rows.length === 0) return err(-2, '记录不存在');
      return err(-3, `当前状态（${current.rows[0].status || '异常状态'}）不允许普通编辑；仅 discovered / processing 可编辑，待复查 / 已关闭只读`);
    }

    updated = result.rows[0];
    await insertHazardVersion(
      client,
      updated.id,
      'update',
      `编辑隐患：操作人ID=${actor.id}`,
      actor.username,
      { lockParent: false }
    );
    await client.query('COMMIT');
    inTx = false;
  } catch (e) {
    if (inTx) { try { await client.query('ROLLBACK'); } catch (_e) { /* ignore */ } }
    throw e;
  } finally {
    client.release();
  }

  try {
    const isResolvedNow = statusToIsResolved(updated.status);
    const newExpiry = calcExpiryStatus(updated.hazard_date, isResolvedNow, updated.deadline_days);
    if (newExpiry === 'expired') {
      await notifyHazardExpiry(updated, 'expired');
    } else if (newExpiry === 'expiring') {
      await notifyHazardExpiry(updated, 'expiring');
    }
  } catch (_e) {
  }

  auditLog({ userId: req?.user?.id, username: req?.user?.username, action: 'update', module: 'hazards', description: `更新隐患 ID=${params.id}`, ip: req?.ip }).catch(() => {});
  return ok(formatRow(updated), '更新成功');
}

// ========== DELETE /:id — 软删除 ==========
async function remove(params, req) {
  const { scope, deny } = await resolveScopeOrDeny(req);
  if (deny) return deny;
  const ownershipDenied = await guardHazardOwnership(params, scope);
  if (ownershipDenied) return ownershipDenied;

  // FIX06-ACCEPTANCE-02：软删除必须有真实操作人并记录删除版本。
  const actor = resolveHazardActor(req);
  if (!actor) return err(-3, '未识别操作人身份，拒绝删除隐患（fail-closed）');

  if (!isConnected()) {
    return databaseUnavailable('删除');
  }

  const scoped = scopeClause(scope, 3);
  // FIX06-ACCEPTANCE-02：软删除业务更新 + Outbox + 删除版本记录同一事务；失败整体回滚。
  const client = await requireTransactionClient();
  let inTx = false;
  try {
    await client.query('BEGIN');
    inTx = true;
    const result = await client.query(
      `WITH updated AS (
         UPDATE hazards SET is_deleted = true, updated_at = CURRENT_TIMESTAMP
          WHERE id = $1 AND is_deleted = false AND status = $2${scoped.sql ? ` AND ${scoped.sql}` : ''}
          RETURNING id
       ), outbox_event AS (
         INSERT INTO public.pg_sync_outbox
           (aggregate_type, aggregate_id, sync_revision, event_type, payload)
         SELECT 'hazard', u.id,
                (SELECT COALESCE(MAX(sync_revision), 0) + 1
                   FROM public.pg_sync_outbox
                  WHERE aggregate_type = 'hazard' AND aggregate_id = u.id),
                'void', jsonb_build_object('source', 'hse_express', 'action', 'delete')
           FROM updated u
         ON CONFLICT DO NOTHING
         RETURNING id
       )
       SELECT id FROM updated`,
      [params.id, HAZARD_STATUS.DISCOVERED, ...scoped.params]
    );
    if (result.rows.length === 0) {
      const current = await client.query(
        'SELECT status FROM hazards WHERE id = $1 AND is_deleted = false',
        [params.id]
      );
      await client.query('ROLLBACK');
      inTx = false;
      if (current.rows.length === 0) return err(-2, '记录不存在');
      return err(-3, `当前状态（${current.rows[0].status || '异常状态'}）不允许删除；仅 discovered 可删除，其余状态待业务裁决`);
    }

    await insertHazardVersion(client, params.id, 'delete', `软删除隐患：操作人ID=${actor.id}`, actor.username, { lockParent: false });
    await client.query('COMMIT');
    inTx = false;
  } catch (e) {
    if (inTx) { try { await client.query('ROLLBACK'); } catch (_e) { /* ignore */ } }
    throw e;
  } finally {
    client.release();
  }
  auditLog({ userId: req?.user?.id, username: req?.user?.username, action: 'delete', module: 'hazards', description: `删除隐患 ID=${params.id}`, ip: req?.ip }).catch(() => {});
  return ok(null, '删除成功');
}

// ========== PUT /:id/rectify — 整改提交 ==========
// 状态: discovered → processing
// HSE-LEGACY-HAZARD-STATE-GUARD-01 F：正式状态流转必须事务化 + 行锁。
// 锁顺序（本域）：hazards 单表 —— 事务内固定步骤：
//   1. SELECT ... FOR UPDATE 锁定隐患主记录（唯一加锁点，无跨表加锁，不存在反向锁序）；
//   2. 锁定后重新校验存在性 / is_deleted / 当前状态（防并发窗口内状态被他人流转）；
//   3. 同一事务内执行状态更新 + 整改提交履历 + 状态变化履历 + 操作审计；
//   4. COMMIT；任何一步失败 ROLLBACK 并整体回滚，不允许部分提交。
// FIX-02/03：正式状态流转的审计只由事务内 writeAuditInTx 写入；FIX-03 已移除
// COMMIT 后的事务外 auditLog() 旁路，确保每个动作只产生一条权威审计。
// G：内存降级模式下状态流转明确拒绝（不允许直接修改内存记录伪造成功）。
async function rectify(params, body, req) {
  const { scope, deny } = await resolveScopeOrDeny(req);
  if (deny) return deny;
  const ownershipDenied = await guardHazardOwnership(params, scope);
  if (ownershipDenied) return ownershipDenied;

  if (!isConnected()) {
    return err(-1, '数据库未连接：整改提交为正式状态流转操作，内存降级模式不支持，已拒绝（fail-closed）');
  }
  // FIX06-ACCEPTANCE-02：状态流转必须有真实登录操作人；缺失时拒绝写入，禁止 unknown/0 占位。
  const actor = resolveHazardActor(req);
  if (!actor) {
    return err(-3, '未识别整改操作人身份，拒绝整改提交（fail-closed）');
  }

  const { correctorId, rectification, rectifyDate } = body;

  const client = await requireTransactionClient();
  try {
    await client.query('BEGIN');

    const scoped = scopeClause(scope, 2);
    const locked = await client.query(
      `SELECT id, status FROM hazards WHERE id = $1 AND is_deleted = false${scoped.sql ? ` AND ${scoped.sql}` : ''} FOR UPDATE`,
      [params.id, ...scoped.params]
    );
    if (locked.rows.length === 0) {
      await client.query('ROLLBACK');
      return err(-2, '隐患不存在');
    }
    if (locked.rows[0].status !== HAZARD_STATUS.DISCOVERED) {
      await client.query('ROLLBACK');
      return err(-3, '隐患不存在或状态不允许整改（仅 discovered 状态可提交整改）');
    }

    const result = await client.query(`
      UPDATE hazards
      SET status = '${HAZARD_STATUS.PROCESSING}',
          corrector_id = COALESCE($1, corrector_id),
          rectification = COALESCE($2, rectification),
          rectify_date = COALESCE($3, CURRENT_DATE),
          updated_at = CURRENT_TIMESTAMP
      WHERE id = $4
      RETURNING *
    `, [correctorId || null, rectification || null, rectifyDate || null, params.id]);

    // FIX-02：整改提交动作履历 + 状态变化履历 + 操作审计，与状态更新同事务同生共死。
    await writeHazardVersionInTx(
      client, params.id, 'rectify',
      `整改提交：操作人ID=${actor.id}${rectification ? `；整改说明=${rectification}` : ''}`,
      actor.username
    );
    await writeHazardVersionInTx(
      client, params.id, 'status_change',
      `${HAZARD_STATUS.DISCOVERED} → ${HAZARD_STATUS.PROCESSING}（整改提交）`,
      actor.username
    );
    await writeAuditInTx(client, {
      userId: actor.id,
      username: actor.username,
      action: 'rectify',
      description: `隐患整改提交 ID=${params.id}`,
      ip: actor.ip,
      detail: {
        hazardId: params.id,
        previousStatus: HAZARD_STATUS.DISCOVERED,
        nextStatus: HAZARD_STATUS.PROCESSING,
        correctorId: correctorId ?? null,
        operatorId: actor.id,
      },
    });

    await writeHazardOutboxInTx(client, params.id, 'state_change');
    await client.query('COMMIT');

    return ok(formatRow(result.rows[0]), '整改提交成功');
  } catch (e) {
    try { await client.query('ROLLBACK'); } catch (_e) { /* 连接已失效时忽略二次回滚错误 */ }
    throw e;
  } finally {
    client.release();
  }
}

// ========== PUT /:id/submit-review — 提交复查 ==========
// 状态: processing → pending_review
// HSE-LEGACY-HAZARD-STATE-GUARD-01 F：与 rectify 相同的事务与锁序（hazards 单表，
// SELECT ... FOR UPDATE → 锁定后重新校验状态 → 同事务更新 → COMMIT / 失败 ROLLBACK）。
// FIX-09：进入待复查时清空上一轮复查痕迹，保证每次 pending_review 都是“未复查”态，
// 使复查合格后的正式关闭校验（review_result='pass'）不会被历史结果污染。
// FIX-02：提交复查履历 + 状态变化履历 + 操作审计与状态更新同事务，清空复查痕迹保留原逻辑。
// FIX-03：移除 COMMIT 后旁路 auditLog，动作只保留一条事务内权威审计。
async function submitReview(params, req) {
  const { scope, deny } = await resolveScopeOrDeny(req);
  if (deny) return deny;
  const ownershipDenied = await guardHazardOwnership(params, scope);
  if (ownershipDenied) return ownershipDenied;

  if (!isConnected()) {
    return err(-1, '数据库未连接：提交复查为正式状态流转操作，内存降级模式不支持，已拒绝（fail-closed）');
  }
  // FIX06-ACCEPTANCE-02：状态流转必须有真实登录操作人；缺失时拒绝写入，禁止 unknown/0 占位。
  const actor = resolveHazardActor(req);
  if (!actor) {
    return err(-3, '未识别提交复查操作人身份，拒绝提交复查（fail-closed）');
  }

  const client = await requireTransactionClient();
  try {
    await client.query('BEGIN');

    const scoped = scopeClause(scope, 2);
    const locked = await client.query(
      `SELECT id, status FROM hazards WHERE id = $1 AND is_deleted = false${scoped.sql ? ` AND ${scoped.sql}` : ''} FOR UPDATE`,
      [params.id, ...scoped.params]
    );
    if (locked.rows.length === 0) {
      await client.query('ROLLBACK');
      return err(-2, '隐患不存在');
    }
    if (locked.rows[0].status !== HAZARD_STATUS.PROCESSING) {
      await client.query('ROLLBACK');
      return err(-3, '隐患不存在或状态不允许提交复查（仅 processing 状态可提交复查）');
    }

    const result = await client.query(`
      UPDATE hazards
      SET status = '${HAZARD_STATUS.PENDING_REVIEW}',
          reviewer_id = NULL,
          review_result = NULL,
          review_date = NULL,
          updated_at = CURRENT_TIMESTAMP
      WHERE id = $1
      RETURNING *
    `, [params.id]);

    // FIX-02：提交复查动作履历 + 状态变化履历 + 操作审计，与状态更新/清空复查痕迹同事务。
    await writeHazardVersionInTx(
      client, params.id, 'submit_review',
      `提交复查：操作人ID=${actor.id}；已清空上一轮复查记录`,
      actor.username
    );
    await writeHazardVersionInTx(
      client, params.id, 'status_change',
      `${HAZARD_STATUS.PROCESSING} → ${HAZARD_STATUS.PENDING_REVIEW}（提交复查）`,
      actor.username
    );
    await writeAuditInTx(client, {
      userId: actor.id,
      username: actor.username,
      action: 'submit_review',
      description: `提交隐患复查 ID=${params.id}`,
      ip: actor.ip,
      detail: {
        hazardId: params.id,
        previousStatus: HAZARD_STATUS.PROCESSING,
        nextStatus: HAZARD_STATUS.PENDING_REVIEW,
        previousReviewCleared: true,
        operatorId: actor.id,
      },
    });

    await writeHazardOutboxInTx(client, params.id, 'state_change');
    await client.query('COMMIT');

    return ok(formatRow(result.rows[0]), '提交复查成功');
  } catch (e) {
    try { await client.query('ROLLBACK'); } catch (_e) { /* 连接已失效时忽略二次回滚错误 */ }
    throw e;
  } finally {
    client.release();
  }
}

// ========== FIX-09：事务内履历 / 审计写入（失败即抛错，由调用方整体 ROLLBACK） ==========
// FIX06-ACCEPTANCE-01：复用既有 hazard_versions，version 由统一分配器按隐患递增
// （1.0 -> 1.1 -> ...），change_type 区分事件语义；缺表/结构不兼容/写入失败均抛错。
// 普通 auditLog() 走 pool.query 且失败不阻断，不能用于状态流转，故此处单独提供事务内版本。
async function writeHazardVersionInTx(client, hazardId, changeType, summary, changedBy) {
  // 所有状态流转入口在调用前均已对本事务内的 hazards 行持有 FOR UPDATE 锁。
  return insertHazardVersion(client, hazardId, changeType, summary || null, changedBy || null, { lockParent: false });
}

async function writeHazardOutboxInTx(client, hazardId, action, eventType = OUTBOX_EVENT_TYPE.UPSERT) {
  return enqueueOutboxNextRevision(client, {
    aggregateType: AGGREGATE_TYPES.HAZARD,
    aggregateId: hazardId,
    eventType,
    payload: { source: 'hse_express', action: action || 'state_change' },
  });
}

async function writeAuditInTx(client, { userId, username, action, description, ip, detail }) {
  // 0 = 无登录态的内部/历史调用占位，仍必须写审计；只允许 undefined/null/空串跳过。
  if (userId === undefined || userId === null || userId === '' || !action) return;
  await client.query(
    `INSERT INTO sys_operation_log
      (user_id, username, action, module, description, ip_address, status_code, detail, created_at)
     VALUES ($1, $2, $3, 'hazards', $4, $5, 200, $6, NOW())`,
    [
      userId,
      username || 'unknown',
      action,
      description || '',
      ip || null,
      detail ? JSON.stringify(detail) : null,
    ]
  );
}

/** 从后端认证后的 req.user 解析操作人；changed_by 取真实姓名（缺失时回退登录名），拒绝请求体冒用。 */
function resolveHazardActor(req) {
  const user = req && req.user;
  if (!user || user.id === undefined || user.id === null || user.id === '') return null;
  const name = String(user.realName || user.username || '').trim();
  if (!name) return null;
  return { id: user.id, username: name.slice(0, 64), ip: req?.ip || null };
}

// ========== PUT /:id/review — 受权限控制的复查写入口（FIX-09 恢复） ==========
// 状态机：pending_review --pass--> pending_review（复查通过待正式关闭）
//                pending_review --fail--> processing（复查不合格，回退重新整改）
// 说明：pass 不直接关闭——关闭必须由持有 hse:hazard:close 的独立入口执行，
// 且必须存在完整复查记录（reviewer_id + review_date + review_result='pass'）。
// 锁序（唯一）：BEGIN → SELECT ... FOR UPDATE（hazards 单表）→ 锁后重校验 →
// 同事务 UPDATE + 履历 + 审计 → COMMIT；任意失败 ROLLBACK（fail-closed）。
// 路由权限：hse:hazard:review（普通编辑权限 hse:hazard:update 不可执行）。
async function review(params, body, req) {
  if (!isConnected()) {
    return err(-1, '数据库未连接：复查为正式状态流转操作，内存降级模式不支持，已拒绝（fail-closed）');
  }

  const { scope, deny } = await resolveScopeOrDeny(req);
  if (deny) return deny;
  const ownershipDenied = await guardHazardOwnership(params, scope);
  if (ownershipDenied) return ownershipDenied;

  const actor = resolveHazardActor(req);
  if (!actor) {
    return err(-3, '未识别复查人身份，拒绝复查（fail-closed）');
  }

  const b = body || {};
  const { reviewResult, reviewNote, reviewDate } = b;
  if (![REVIEW_PASS, REVIEW_FAIL].includes(reviewResult)) {
    return err(-3, '复查结果必须是 pass(合格) 或 fail(不合格)');
  }
  // 复查人身份绑定登录态：请求体不得指定他人 ID 冒用复查通过。
  if (b.reviewerId !== undefined && b.reviewerId !== null && String(b.reviewerId) !== String(actor.id)) {
    return err(-3, '复查人身份与当前登录用户不一致，拒绝冒用（fail-closed）');
  }

  const client = await requireTransactionClient();
  try {
    await client.query('BEGIN');

    const scoped = scopeClause(scope, 2);
    const locked = await client.query(
      `SELECT id, status, review_result, reviewer_id, review_date, related_risk_id,
              hazard_date, deadline_days, description, no, checker, fixer, fix_date, remark, rectification
       FROM hazards WHERE id = $1 AND is_deleted = false${scoped.sql ? ` AND ${scoped.sql}` : ''} FOR UPDATE`,
      [params.id, ...scoped.params]
    );
    if (locked.rows.length === 0) {
      await client.query('ROLLBACK');
      return err(-2, '隐患不存在');
    }

    const current = locked.rows[0];
    if (current.status !== HAZARD_STATUS.PENDING_REVIEW) {
      await client.query('ROLLBACK');
      return err(-3, '当前状态不允许复查（仅 pending_review 可复查；已关闭不可回退）');
    }
    // 已复查合格待关闭 → 不得重复复查；历史异常值（非 pass/fail/null）→ 拒绝待业务裁决。
    if (current.review_result === REVIEW_PASS) {
      await client.query('ROLLBACK');
      return err(-3, '该隐患已复查合格待正式关闭，不得重复复查；请使用关闭入口');
    }
    if (current.review_result && current.review_result !== REVIEW_FAIL) {
      await client.query('ROLLBACK');
      return err(-3, `历史复查结果（${current.review_result}）异常，拒绝复查并待业务裁决`);
    }

    const nextStatus = reviewResult === REVIEW_PASS
      ? HAZARD_STATUS.PENDING_REVIEW
      : HAZARD_STATUS.PROCESSING;

    // C 线修复：复查意见不得写入 rectification（整改结果字段只能由 rectify 写入），
    // 否则复查会用意见覆盖已提交的整改说明。复查意见仅落 hazard_versions 与审计。
    const result = await client.query(`
      UPDATE hazards
      SET status = '${nextStatus}',
          reviewer_id = $1,
          review_result = $2,
          review_date = COALESCE($3, CURRENT_DATE),
          updated_at = CURRENT_TIMESTAMP
      WHERE id = $4
      RETURNING *
    `, [actor.id, reviewResult, reviewDate || null, params.id]);

    // 复查记录 + 状态变化记录（同事务，与状态更新同生共死）
    await writeHazardVersionInTx(
      client, params.id, 'review',
      `复查${reviewResult === REVIEW_PASS ? '合格' : '不合格'}；复查人ID=${actor.id}${reviewNote ? `；意见=${reviewNote}` : ''}`,
      actor.username
    );
    await writeHazardVersionInTx(
      client, params.id, 'status_change',
      `${HAZARD_STATUS.PENDING_REVIEW} → ${nextStatus}（复查${reviewResult === REVIEW_PASS ? '通过待关闭' : '不合格回退整改'}）`,
      actor.username
    );
    await writeAuditInTx(client, {
      userId: actor.id,
      username: actor.username,
      action: 'review',
      description: `隐患复查${reviewResult === REVIEW_PASS ? '合格' : '不合格'} ID=${params.id}`,
      ip: actor.ip,
      detail: {
        hazardId: params.id,
        reviewResult,
        reviewerId: actor.id,
        previousStatus: HAZARD_STATUS.PENDING_REVIEW,
        nextStatus,
      },
    });

    await writeHazardOutboxInTx(client, params.id, 'state_change');
    await client.query('COMMIT');
    return ok(
      formatRow(result.rows[0]),
      reviewResult === REVIEW_PASS ? '复查合格，待正式关闭' : '复查不合格，已回退整改'
    );
  } catch (e) {
    if (client) {
      try { await client.query('ROLLBACK'); } catch (_e) { /* 连接失效时忽略二次回滚错误 */ }
    }
    throw e;
  } finally {
    // Sprint-06 WP-E：连接句柄缺失时不得在 finally 抛出二次 TypeError 掩盖原始异常
    if (client && typeof client.release === 'function') client.release();
  }
}

// ========== PUT /:id/close — 受权限控制的正式关闭入口（FIX-09 恢复） ==========
// 严禁“任意状态直接置 closed”的原绕行实现。关闭唯一合法前提：
//   pending_review + review_result='pass' + 完整复查人/复查日期（由 review 写入）。
// 已关闭再次调用 → 状态校验 -3（不可重复关闭）；其它状态 → -3（不可状态回退）。
// 路由权限：hse:hazard:close（与 hse:hazard:review 分离）。
async function close(params, body, req) {
  if (!isConnected()) {
    return err(-1, '数据库未连接：正式关闭为状态流转操作，内存降级模式不支持，已拒绝（fail-closed）');
  }

  const { scope, deny } = await resolveScopeOrDeny(req);
  if (deny) return deny;
  const ownershipDenied = await guardHazardOwnership(params, scope);
  if (ownershipDenied) return ownershipDenied;

  const actor = resolveHazardActor(req);
  if (!actor) {
    return err(-3, '未识别关闭操作人身份，拒绝关闭（fail-closed）');
  }

  const client = await requireTransactionClient();
  try {
    await client.query('BEGIN');

    const scoped = scopeClause(scope, 2);
    const locked = await client.query(
      `SELECT id, status, review_result, reviewer_id, review_date, related_risk_id,
              hazard_date, deadline_days, description, no, checker, fixer, fix_date, remark, rectification
       FROM hazards WHERE id = $1 AND is_deleted = false${scoped.sql ? ` AND ${scoped.sql}` : ''} FOR UPDATE`,
      [params.id, ...scoped.params]
    );
    if (locked.rows.length === 0) {
      await client.query('ROLLBACK');
      return err(-2, '隐患不存在');
    }

    const current = locked.rows[0];
    if (current.status !== HAZARD_STATUS.PENDING_REVIEW) {
      await client.query('ROLLBACK');
      return err(-3, '当前状态不允许关闭（仅 pending_review 且复查合格可关闭；已关闭不可重复关闭）');
    }
    if (current.review_result !== REVIEW_PASS) {
      await client.query('ROLLBACK');
      return err(-3, '必须先由持有 hse:hazard:review 权限的复查人复查合格（pass）才能关闭');
    }
    if (!current.reviewer_id || !current.review_date) {
      await client.query('ROLLBACK');
      return err(-3, '复查记录不完整（缺复查人或复查日期），拒绝关闭（fail-closed）');
    }

    // C 线修复：关闭意见不得写入 rectification（整改结果字段只能由 rectify 写入），
    // 否则正式关闭会用关闭意见覆盖已提交的整改说明。关闭意见仅落 hazard_versions 与审计。
    const result = await client.query(`
      UPDATE hazards
      SET status = '${HAZARD_STATUS.CLOSED}',
          updated_at = CURRENT_TIMESTAMP
      WHERE id = $1
      RETURNING *
    `, [params.id]);

    // 正式关闭记录 + 状态变化记录 + 审计记录（同事务）
    await writeHazardVersionInTx(
      client, params.id, 'close',
      `正式关闭：复查人ID=${current.reviewer_id}，复查日期=${current.review_date}${body?.closeNote ? `；关闭意见=${body.closeNote}` : ''}`,
      actor.username
    );
    await writeHazardVersionInTx(
      client, params.id, 'status_change',
      `${HAZARD_STATUS.PENDING_REVIEW} → ${HAZARD_STATUS.CLOSED}（复查合格后正式关闭）`,
      actor.username
    );
    await writeAuditInTx(client, {
      userId: actor.id,
      username: actor.username,
      action: 'close',
      description: `隐患正式关闭 ID=${params.id}（复查人ID=${current.reviewer_id}）`,
      ip: actor.ip,
      detail: {
        hazardId: params.id,
        previousStatus: HAZARD_STATUS.PENDING_REVIEW,
        nextStatus: HAZARD_STATUS.CLOSED,
        reviewerId: current.reviewer_id,
        reviewDate: current.review_date,
      },
    });

    // 风险点联动同事务执行；联动失败即整体回滚（syncRiskOnHazardResolve 已改为抛错）。
    await syncRiskOnHazardResolve(current.related_risk_id, current.review_date, client);

    await writeHazardOutboxInTx(client, params.id, 'state_change');
    await client.query('COMMIT');
    return ok(formatRow(result.rows[0]), '隐患正式关闭成功（复查合格后关闭）');
  } catch (e) {
    if (client) {
      try { await client.query('ROLLBACK'); } catch (_e) { /* 连接失效时忽略二次回滚错误 */ }
    }
    throw e;
  } finally {
    // Sprint-06 WP-E：连接句柄缺失时不得在 finally 抛出二次 TypeError 掩盖原始异常
    if (client && typeof client.release === 'function') client.release();
  }
}

// ========== GET /reminders/high-risk — 重大隐患提醒 ==========
async function remindersHighRisk(req) {
  const { scope, deny } = await resolveScopeOrDeny(req);
  if (deny) return deny;
  if (!isConnected()) {
    if (scope.restricted) return forbidden(SCOPE_MESSAGES.DEGRADED);
    return ok({ list: [], total: 0 }, '数据库未连接');
  }

  const scoped = scopeClause(scope, 1, 'h.');
  const result = await pool.query(`
    SELECT h.*, e.name AS responsible_name
    FROM hazards h
    LEFT JOIN v_employee_current e ON h.responsible_id = e.employee_id
    WHERE h.is_deleted = false${scoped.sql ? ` AND ${scoped.sql}` : ''}
      AND h.status != '${HAZARD_STATUS.CLOSED}'
      AND h.risk_level IN ('重大', '一级', 'high', 'critical')
    ORDER BY h.hazard_date DESC
  `, scoped.params);

  return ok({
    list: result.rows.map(r => ({ ...camelKeys(r), statusLabel: getStatusLabel(r.status) })),
    total: result.rows.length,
  }, '查询成功');
}

// ========== GET /reminders/overdue — 超期隐患统计 ==========
async function remindersOverdue(req) {
  const { scope, deny } = await resolveScopeOrDeny(req);
  if (deny) return deny;
  if (!isConnected()) {
    if (scope.restricted) return forbidden(SCOPE_MESSAGES.DEGRADED);
    return ok({ list: [], total: 0 }, '数据库未连接');
  }

  const scoped = scopeClause(scope, 1, 'h.');
  const result = await pool.query(`
    SELECT h.*, e.name AS responsible_name,
           ROUND(EXTRACT(DAY FROM AGE(CURRENT_DATE, h.hazard_date + (h.deadline_days || ' days')::interval)))::int AS overdue_days
    FROM hazards h
    LEFT JOIN v_employee_current e ON h.responsible_id = e.employee_id
    WHERE h.is_deleted = false${scoped.sql ? ` AND ${scoped.sql}` : ''}
      AND h.status != '${HAZARD_STATUS.CLOSED}'
      AND h.hazard_date IS NOT NULL
      AND h.hazard_date + (h.deadline_days || ' days')::interval < CURRENT_DATE
    ORDER BY overdue_days DESC
  `, scoped.params);

  return ok({
    list: result.rows.map(r => ({ ...camelKeys(r), statusLabel: getStatusLabel(r.status) })),
    total: result.rows.length,
  }, '查询成功');
}

// ========== GET /analysis/repeated — 重复隐患分析 ==========
async function analysisRepeated(req) {
  const { scope, deny } = await resolveScopeOrDeny(req);
  if (deny) return deny;
  if (!isConnected()) {
    if (scope.restricted) return forbidden(SCOPE_MESSAGES.DEGRADED);
    return ok({ list: [], total: 0 }, '数据库未连接');
  }

  const scoped = scopeClause(scope, 1, 'h.');
  const result = await pool.query(`
    SELECT h.description, h.hazard_type, h.risk_level, h.location,
           COUNT(*)::int AS repeat_count,
           MIN(h.hazard_date)::text AS first_discovered,
           MAX(h.hazard_date)::text AS last_discovered,
           SUM(CASE WHEN h.status = '${HAZARD_STATUS.CLOSED}' THEN 1 ELSE 0 END)::int AS closed_count
    FROM hazards h
    WHERE h.is_deleted = false${scoped.sql ? ` AND ${scoped.sql}` : ''}
    GROUP BY h.description, h.hazard_type, h.risk_level, h.location
    HAVING COUNT(*) > 1
    ORDER BY repeat_count DESC
    LIMIT 50
  `, scoped.params);

  return ok({
    list: result.rows.map(camelKeys),
    total: result.rows.length,
  }, '查询成功');
}

// ========== GET /analysis/responsible-overdue — 责任人超期统计 ==========
async function analysisResponsibleOverdue(req) {
  const { scope, deny } = await resolveScopeOrDeny(req);
  if (deny) return deny;
  if (!isConnected()) {
    if (scope.restricted) return forbidden(SCOPE_MESSAGES.DEGRADED);
    return ok({ list: [], total: 0 }, '数据库未连接');
  }

  const scoped = scopeClause(scope, 1, 'h.');
  const result = await pool.query(`
    SELECT e.employee_id AS responsible_id, e.name AS responsible_name, e.org_name AS department, e.position_name AS position,
           COUNT(*)::int AS total_hazards,
           SUM(CASE WHEN h.status = '${HAZARD_STATUS.CLOSED}' THEN 1 ELSE 0 END)::int AS closed_hazards,
           SUM(CASE WHEN h.status != '${HAZARD_STATUS.CLOSED}' AND h.hazard_date + (h.deadline_days || ' days')::interval < CURRENT_DATE THEN 1 ELSE 0 END)::int AS overdue_hazards
    FROM hazards h
    LEFT JOIN v_employee_current e ON h.responsible_id = e.employee_id
    WHERE h.is_deleted = false AND h.responsible_id IS NOT NULL${scoped.sql ? ` AND ${scoped.sql}` : ''}
    GROUP BY e.employee_id, e.name, e.org_name, e.position_name
    ORDER BY overdue_hazards DESC, total_hazards DESC
    LIMIT 30
  `, scoped.params);

  return ok({
    list: result.rows.map(camelKeys),
    total: result.rows.length,
  }, '查询成功');
}

// ========== GET /:id/attachments — 附件列表 ==========
async function attachments(params, query, req) {
  const { scope, deny } = await resolveScopeOrDeny(req);
  if (deny) return deny;
  const ownershipDenied = await guardHazardOwnership(params, scope);
  if (ownershipDenied) return ownershipDenied;

  const { id } = params;
  const { version = '' } = query;

  if (!isConnected()) {
    initMemoryData();
    let data = memoryHazardAttachments.filter(a => a.hazard_id === parseInt(id) && !a.is_deleted);
    if (version) data = data.filter(a => a.version === version);
    return ok(data.map(camelKeys), '查询成功(内存模式)');
  }

  await ensureTables();

  let sql = 'SELECT * FROM hazard_attachments WHERE hazard_id = $1 AND is_deleted = FALSE';
  const paramsArr = [id];
  let paramIdx = 1;
  if (version) {
    paramIdx++;
    sql += ` AND version = $${paramIdx}`;
    paramsArr.push(version);
  }
  sql += ' ORDER BY is_latest DESC, created_at DESC';

  const result = await pool.query(sql, paramsArr);
  return ok(result.rows.map(camelKeys), '查询成功');
}

// ========== POST /:id/attachments — 上传附件 ==========
async function uploadAttachment(req, params) {
  // GBD-10：旧本地通道暂保留存储介质（是否切 COS 属业务裁决），本轮仅修安全与事务最小闭环
  const fs = require('fs');
  const path = require('path');
  const uploadsRoot = path.resolve(__dirname, '..', 'uploads');
  const cleanupUploadedFile = async () => {
    try {
      if (!req || !req.file || typeof req.file.path !== 'string' || !req.file.path) return;
      const resolved = path.resolve(req.file.path);
      if (resolved.startsWith(uploadsRoot + path.sep)) {
        await fs.promises.unlink(resolved).catch(() => {});
      }
    } catch (_e) { /* ignore cleanup error */ }
  };

  const { scope, deny } = await resolveScopeOrDeny(req);
  if (deny) {
    await cleanupUploadedFile();
    return deny;
  }
  const ownershipDenied = await guardHazardOwnership(params, scope);
  if (ownershipDenied) {
    await cleanupUploadedFile();
    return ownershipDenied;
  }

  const { id } = params;
  if (!req.file) return err(-1, '请上传文件');

  // 服务端权威身份：绝不取信 req.body.uploaded_by，绝不硬编码 'admin'
  const authUser = (req && req.user && typeof req.user === 'object') ? req.user : null;
  if (!authUser || authUser.id == null || !Number.isInteger(Number(authUser.id)) || Number(authUser.id) <= 0) {
    await cleanupUploadedFile();
    return forbidden('未认证或登录身份无效，无法上传附件');
  }
  const rawUploaderName = authUser.realName || authUser.username || '';
  const uploadedBy = String(rawUploaderName).trim().slice(0, 64);
  if (!uploadedBy) {
    await cleanupUploadedFile();
    return forbidden('登录用户缺少有效业务身份（真实姓名/账号），无法上传附件');
  }
  const rawVersion = req.body && req.body.version != null ? String(req.body.version).trim() : '';
  const version = (rawVersion || '1.0').slice(0, 32);
  const fileUrl = (req && typeof req.get === 'function')
    ? getFileUrl(req, req.file.filename, 'documents')
    : `/uploads/documents/${req.file.filename}`;
  const originalName = fixFilenameEncoding(req.file.originalname);

  if (!isConnected()) {
    await cleanupUploadedFile();
    return databaseUnavailable('上传附件');
  }

  await ensureTables();

  const insertAttachmentSql = `
    INSERT INTO hazard_attachments (hazard_id, filename, original_name, file_type, file_size, file_url, version, uploaded_by, is_latest)
    VALUES ($1, $2, $3, $4, $5, $6, $7, $8, TRUE)
    RETURNING *
  `;
  const insertAttachmentParams = [
    id, req.file.filename, originalName, 'document', req.file.size, fileUrl, version, uploadedBy,
  ];
  const versionSummary = `上传附件 ${originalName}`;

  // FIX06-ACCEPTANCE-02：彻底取消 pool.query 非事务降级；旧版本置非最新 + 新附件行 + 版本履历
  // 必须使用同一个事务连接并原子提交；无法取得事务连接时抛出 DB_TRANSACTION_REQUIRED 并清理临时文件。
  let client;
  try {
    client = await requireTransactionClient();
  } catch (connErr) {
    await cleanupUploadedFile();
    throw connErr;
  }
  let inTx = false;
  try {
    await client.query('BEGIN');
    inTx = true;
    await client.query(
      'UPDATE hazard_attachments SET is_latest = FALSE WHERE hazard_id = $1 AND is_latest = TRUE',
      [id]
    );
    const result = await client.query(insertAttachmentSql, insertAttachmentParams);
    await insertHazardVersion(client, id, 'create', versionSummary, uploadedBy);
    await client.query('COMMIT');
    inTx = false;
    return ok(camelKeys(result.rows[0]), '上传成功');
  } catch (txErr) {
    if (inTx) await client.query('ROLLBACK').catch(() => {});
    await cleanupUploadedFile();
    throw txErr;
  } finally {
    client.release();
  }
}

// ========== DELETE /:id/attachments/:aid — 删除附件 ==========
async function deleteAttachment(params, req) {
  const { scope, deny } = await resolveScopeOrDeny(req);
  if (deny) return deny;
  const ownershipDenied = await guardHazardOwnership(params, scope);
  if (ownershipDenied) return ownershipDenied;

  const { id, aid } = params;

  // FIX06-ACCEPTANCE-02：附件删除必须有真实登录操作人（禁止固定 admin），身份只取后端认证后的 req.user。
  const actor = resolveHazardActor(req);
  if (!actor) return err(-3, '未识别操作人身份，拒绝删除附件（fail-closed）');

  if (!isConnected()) {
    return databaseUnavailable('删除附件');
  }

  await ensureTables();

  const deleteVersionSummary = (originalName) => `删除附件 ${originalName}`;
  // FIX06-ACCEPTANCE-02：彻底取消 pool.query 非事务降级；附件状态更新、版本分配与版本记录使用同一事务连接。
  const client = await requireTransactionClient();
  let inTx = false;
  try {
    await client.query('BEGIN');
    inTx = true;
    const attResult = await client.query(
      'SELECT * FROM hazard_attachments WHERE id = $1 AND hazard_id = $2 FOR UPDATE',
      [aid, id]
    );
    if (attResult.rows.length === 0) {
      await client.query('ROLLBACK');
      inTx = false;
      return notFound('附件不存在');
    }
    const result = await client.query(
      'UPDATE hazard_attachments SET is_deleted = TRUE WHERE id = $1 AND hazard_id = $2 RETURNING id',
      [aid, id]
    );
    if (result.rows.length === 0) {
      await client.query('ROLLBACK');
      inTx = false;
      return notFound('附件不存在');
    }
    await insertHazardVersion(client, id, 'delete', deleteVersionSummary(attResult.rows[0].original_name), actor.username);
    await client.query('COMMIT');
    inTx = false;
    return ok(null, '删除成功');
  } catch (txErr) {
    if (inTx) await client.query('ROLLBACK').catch(() => {});
    throw txErr;
  } finally {
    client.release();
  }
}

// ========== GET /:id/versions — 历史版本履历 ==========
async function versions(params, req) {
  const { scope, deny } = await resolveScopeOrDeny(req);
  if (deny) return deny;
  const ownershipDenied = await guardHazardOwnership(params, scope);
  if (ownershipDenied) return ownershipDenied;

  const { id } = params;

  if (!isConnected()) {
    initMemoryData();
    const data = memoryHazardVersions.filter(v => v.hazard_id === parseInt(id));
    return ok(data.map(camelKeys), '查询成功(内存模式)');
  }

  await ensureTables();

  const result = await pool.query(
    'SELECT * FROM hazard_versions WHERE hazard_id = $1 ORDER BY created_at DESC',
    [id]
  );
  return ok(result.rows.map(camelKeys), '查询成功');
}

// ========== 规则 API ==========
const rulesLevels = () => ok(hseRules.getHazardLevels(), '获取隐患等级规则成功');
const rulesStatusFlow = () => ok(hseRules.getHazardStatusFlow(), '获取隐患状态流转规则成功');
const rulesSources = () => ok(hseRules.getHazardSources(), '获取隐患来源分类成功');
const rulesCategories = () => ok(hseRules.getHazardCategories(), '获取隐患类别成功');
const rulesExpiry = () => ok(hseRules.getHazardExpiryRules(), '获取隐患时效规则成功');
const rulesResponsibilityMatrix = () => ok(hseRules.getHazardResponsibilityMatrix(), '获取隐患责任矩阵成功');
const rulesAll = () => ok({
  hazardLevels: hseRules.getHazardLevels(),
  statusFlow: hseRules.getHazardStatusFlow(),
  hazardSources: hseRules.getHazardSources(),
  hazardCategories: hseRules.getHazardCategories(),
  expiryRules: hseRules.getHazardExpiryRules(),
  responsibilityMatrix: hseRules.getHazardResponsibilityMatrix(),
}, '获取隐患治理全部规则成功');

module.exports = {
  // FIX-01：状态词表唯一口径（其余模块只允许从这里读取标准状态与兼容别名）
  HAZARD_STATUS,
  CANONICAL_STATUSES,
  LEGACY_STATUS_READ_ONLY,
  RESOLVED_STATUSES,
  isCanonicalStatus,
  toCanonicalStatus,
  statusValuesOf,
  // D 线：组织归属单测入口
  __hazardOrgAttribution: { loadOrgNameMap, formatRow },
  // B 线：状态/已解决映射单测入口（纯函数，无副作用）
  __hazardResolvedVocab: {
    RESOLVED_STATUSES,
    buildIsResolvedSql,
    isResolvedToStatus,
    statusToIsResolved,
  },
  list,
  stats,
  relatedRisk,
  exportCsv,
  detail,
  create,
  update,
  remove,
  rectify,
  submitReview,
  review,
  close,
  remindersHighRisk,
  remindersOverdue,
  analysisRepeated,
  analysisResponsibleOverdue,
  attachments,
  uploadAttachment,
  deleteAttachment,
  versions,
  rulesLevels,
  rulesStatusFlow,
  rulesSources,
  rulesCategories,
  rulesExpiry,
  rulesResponsibilityMatrix,
  rulesAll,
};