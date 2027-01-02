/**
 * 目标责任书版本管理服务（OBJECTIVES-TARGET-DATA-ENABLE-01）
 *
 * 业务定位：在既有目标职责模块数据模型之上（复用 hse_target_contracts 作为责任书版本主模型），
 * 建立组织级「目标责任书版本 + 考核目标指标」的真实维护能力，并为考核分析
 * （/api/hse/assessment-analysis 的 goals/overview）提供真实目标值来源。
 *
 * 复用与边界（不建立第二套责任书体系）：
 *  - 版本主表 = hse_target_contracts（既有）。组织级版本以 contract_type ∈
 *    target-responsibility-rule.json contract.types（company_level/department_level/township_level/team_level）
 *    与员工级签订台账（contract_type=「目标责任书」等中文值、signee_employee_id 非空）天然隔离：
 *    员工签订台账 roster 链路按 signee_employee_id = 员工ID 关联，组织级版本 signee 为空，互不影响。
 *  - 最小必要 DDL（缺口说明）：
 *      1) hse_target_contracts 增加 period_year INT（考核年度/周期维度，既有列不含年度）；
 *      2) 新增 hse_target_contract_indicators 指标表（既有模型无任何指标/目标值存储，
 *         DEFAULT_TARGETS/DEFAULT_GOAL_ITEMS 为硬编码冻结口径，WP-02 缺口按最小变更补齐）。
 *    ⭐DDL 守卫（fail-closed）：仅当 process.env.DB_NAME === 'safety_dashboard_dev' 时执行建表/加列；
 *    生产启用必须走独立 Migration 授权（与 hazardDdlGuard 同口径）。读路径不触发 DDL。
 *    ⭐旧生产库兼容（FIX-01 WP-01）：读路径对「缺 period_year 列（42703）/缺指标表（42P01）」
 *    明确识别并降级为「无已确认目标」（unconfigured 语义），其余数据库错误显式暴露不吞错。
 *
 * 版本状态机（沿用规则配置 contract.statuses，不新增状态枚举）：
 *   draft(草稿/待确认) --activate--> signed(生效) --archive--> archived(归档)
 *   draft/signed --void--> void(废止)
 *   仅 draft 可编辑/删除；signed/archived 为历史版本只读保护；activate 需全部指标已确认；
 *   同年度+同类型+同组织范围仅允许一份 signed（activate 时旧 signed 自动归档，不覆盖不删除）。
 *   ⭐生效原子性（FIX-01 WP-02）：归档+生效在同一事务执行，失败全部回滚；并发保护 =
 *   行级锁 FOR UPDATE + 状态复检 + 同 scope 事务级咨询锁（pg_advisory_xact_lock）。
 *
 * 指标目录（INDICATOR_CATALOG）：与考核分析既有契约同源 —— 9 项对应 DEFAULT_TARGETS 键
 * （overview/goals 实际消费），highRiskRate 对应 DEFAULT_GOAL_ITEMS「高风险人员控制」。
 * 参考默认值仅用于前端占位展示，不等于已确认目标（禁默认0=已确认）。
 */

const { pool, isConnected } = require('../config/db');
const { getContractTypes } = require('../config/hseRules');

// ============================================================
// 指标目录（key 与 hseAssessmentAnalysisService DEFAULT_TARGETS 键一致；
// name/category/unit 与 DEFAULT_GOAL_ITEMS 冻结口径一致）
// ============================================================
const INDICATOR_CATALOG = [
  { key: 'accidentCount', name: '事故起数控制', category: '安全目标', unit: '起', refValue: 0, description: '年度事故起数控制目标' },
  { key: 'majorAccidentCount', name: '重大事故控制', category: '安全目标', unit: '起', refValue: 0, description: '年度重大及以上事故为零目标' },
  { key: 'accidentWeightedIndex', name: '事故指数控制', category: '安全目标', unit: '分', refValue: 0, description: '年度事故等级加权指数控制目标' },
  { key: 'violationCount', name: '三违次数控制', category: '安全目标', unit: '次', refValue: 50, description: '年度三违次数控制目标' },
  { key: 'trainingCompletionRate', name: '培训完成率', category: '培训目标', unit: '%', refValue: 95, description: '年度培训合格完成率目标' },
  { key: 'rectificationRate', name: '隐患整改率', category: '隐患目标', unit: '%', refValue: 98, description: '年度隐患整改闭环率目标' },
  { key: 'highRiskRate', name: '高风险人员控制', category: '风险目标', unit: '%', refValue: 5, description: '高风险人员占比控制目标' },
  { key: 'demeritRate', name: '驾驶风险控制', category: '驾驶目标', unit: '%', refValue: 10, description: '驾驶风险控制目标（近5年扣分率口径）' },
  { key: 'avgRiskScore', name: '风险均分控制', category: '风险目标', unit: '分', refValue: 80, description: '员工风险均分控制目标' },
  { key: 'gridInspectionCompliance', name: '网格长巡查合规率', category: '管理目标', unit: '%', refValue: 90, description: '网格长巡查频次合规率目标' },
];

const INDICATOR_KEYS = INDICATOR_CATALOG.map((i) => i.key);

const CONFIRM_STATUSES = ['unconfigured', 'draft', 'confirmed'];

// 组织级版本允许的 contract_type（来自规则配置，禁止硬编码枚举）
function orgContractTypes() {
  const types = getContractTypes();
  return Array.isArray(types) && types.length ? types : ['company_level', 'department_level', 'township_level', 'team_level'];
}

function ok(payload, message) { return { __t: 'json', payload, message }; }
function err(code, message) { return { __t: 'json', error: { code, message } }; }
function list(listRows, total, page, pageSize, message) { return { __t: 'list', list: listRows, total, page, pageSize, message }; }

function camelKeys(row) {
  if (!row) return row;
  const out = {};
  for (const k of Object.keys(row)) {
    out[k.replace(/_([a-z])/g, (_, c) => c.toUpperCase())] = row[k];
  }
  return out;
}

// ============================================================
// DDL 守卫（fail-closed）+ 建表
// ============================================================
let tablesReady = false;

function ddlAuthorized() {
  return process.env.DB_NAME === 'safety_dashboard_dev';
}

const INDICATOR_TABLE_SQL = `CREATE TABLE IF NOT EXISTS hse_target_contract_indicators (
  id BIGSERIAL PRIMARY KEY,
  contract_id BIGINT NOT NULL,
  indicator_key VARCHAR(64) NOT NULL,
  indicator_name VARCHAR(100) NOT NULL,
  category VARCHAR(50),
  target_value NUMERIC(14,4),
  target_unit VARCHAR(20),
  period_year INT NOT NULL,
  responsible_org_unit_id BIGINT,
  responsible_org_name VARCHAR(100),
  description TEXT,
  confirm_status VARCHAR(32) DEFAULT 'unconfigured',
  sort_order INT DEFAULT 0,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  created_by BIGINT,
  updated_by BIGINT,
  is_deleted BOOLEAN DEFAULT FALSE,
  UNIQUE (contract_id, indicator_key)
)`;

async function ensureVersionTables() {
  if (tablesReady) return;
  if (!isConnected()) return;
  if (!ddlAuthorized()) {
    throw new Error('目标责任书版本 DDL 未授权：仅 safety_dashboard_dev 允许执行（生产启用需 Migration 授权）');
  }
  await pool.query(INDICATOR_TABLE_SQL);
  await pool.query('ALTER TABLE hse_target_contracts ADD COLUMN IF NOT EXISTS period_year INT');
  tablesReady = true;
}

// 指标读取（读路径降级用，不触发 DDL）：
// 直接查询指标表，明确识别缺表(42P01)/缺列(42703) → 返回空（未配置语义）；
// 其余数据库错误（连接失败、语法错误等）显式上抛，禁止吞错伪装成正常。
async function readConfirmedIndicators(contractId) {
  const r = await pool.query(
    `SELECT indicator_key, indicator_name, target_value, target_unit, category, description
     FROM hse_target_contract_indicators
     WHERE contract_id=$1 AND is_deleted=false
       AND confirm_status='confirmed' AND target_value IS NOT NULL`,
    [contractId],
  );
  return r.rows;
}

function isMissingRelation(e) {
  return e && e.code === '42P01';
}

// PostgreSQL 42703 = undefined column
function isMissingColumn(e) {
  return e && e.code === '42703';
}

// 仅当缺失列明确为 period_year（本服务声明依赖、
// 由独立授权 Migration 负责加列）时才属于旧生产库兼容范围；其余列缺失不属于
// 本服务可声明的降级理由，必须显式暴露，禁止静默吞错。
function isMissingPeriodYearColumn(e) {
  return isMissingColumn(e) && /period_year/i.test(String(e.message || ''));
}

// ============================================================
// 内部工具
// ============================================================
function toNum(v) {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

function requireOrgVersionRow(id) {
  const types = orgContractTypes();
  return pool.query(
    `SELECT * FROM hse_target_contracts
     WHERE id=$1 AND is_deleted=false AND contract_type = ANY($2::varchar[])`,
    [id, types],
  );
}

async function nextContractNo(year) {
  for (let i = 0; i < 5; i++) {
    const rand = String(Math.floor(Math.random() * 1000000)).padStart(6, '0');
    const no = `TV-${year}-${rand}`;
    const dup = await pool.query('SELECT 1 FROM hse_target_contracts WHERE contract_no=$1', [no]);
    if (!dup.rows.length) return no;
  }
  throw new Error('责任书编号生成失败（冲突重试超限）');
}

async function orgNameById(orgUnitId) {
  if (!orgUnitId) return null;
  const r = await pool.query(
    'SELECT org_name, org_type FROM hse_org_unit WHERE id=$1 AND is_deleted=false',
    [orgUnitId],
  );
  return r.rows.length ? r.rows[0].org_name : null;
}

/** 版本指标摘要（confirmed/total 计数） */
async function indicatorSummary(contractIds) {
  if (!contractIds.length) return new Map();
  const r = await pool.query(
    `SELECT contract_id,
       COUNT(*)::int AS total,
       COUNT(*) FILTER (WHERE confirm_status='confirmed' AND target_value IS NOT NULL)::int AS confirmed
     FROM hse_target_contract_indicators
     WHERE contract_id = ANY($1::bigint[]) AND is_deleted=false
     GROUP BY contract_id`,
    [contractIds],
  );
  const m = new Map();
  for (const row of r.rows) {
    m.set(String(row.contract_id), { total: row.total, confirmed: row.confirmed });
  }
  return m;
}

// ============================================================
// 对外能力：读取已确认目标（供考核分析接入，读路径不触发 DDL、可降级）
// ============================================================
/**
 * 取指定年度「生效(signed)」责任书版本的已确认指标。
 * 选择规则：当年 signed 组织级版本中，公司级(company_level)优先，其余按
 * effective_date/created_at 最新取一。返回 null 表示当年无生效版本。
 *
 * 旧生产库兼容（OBJECTIVES-TARGET-DATA-ENABLE-01-FIX-01 WP-01）：
 *  - 42P01（hse_target_contracts 表不存在）→ null；
 *  - 42703 且缺失列明确为 period_year（旧库未执行授权 Migration 加列）→ null；
 *  - hse_target_contract_indicators 缺表/缺列 → version 正常返回、indicators 为空
 *    （考核分析层逐键落 'unconfigured'，不伪造已确认目标）；
 *  - 其余数据库错误（连接失败、权限、语法等）一律显式上抛，不降级不吞错。
 */
async function getConfirmedTargetsForYear(year) {
  let version;
  let allVersionsRows;
  try {
    const types = orgContractTypes();
    const v = await pool.query(
      `SELECT id, contract_no, title, version, status, contract_type, period_year,
              org_unit_id, department, township, effective_date, created_at
       FROM hse_target_contracts
       WHERE is_deleted=false AND status='signed'
         AND period_year=$1 AND contract_type = ANY($2::varchar[])
       ORDER BY (contract_type='company_level') DESC, effective_date DESC NULLS LAST, created_at DESC
       LIMIT 1`,
      [year, types],
    );
    if (!v.rows.length) return null;
    version = v.rows[0];

    const av = await pool.query(
      `SELECT c.id, c.contract_no, c.title, c.version, c.contract_type, c.status,
              c.period_year, c.org_unit_id, c.department, c.township, c.effective_date
       FROM hse_target_contracts c
       WHERE c.is_deleted=false AND c.status='signed' AND c.period_year=$1
         AND c.contract_type = ANY($2::varchar[])
       ORDER BY c.effective_date DESC NULLS LAST, c.created_at DESC`,
      [year, types],
    );
    allVersionsRows = av;
  } catch (e) {
    if (isMissingRelation(e)) return null; // hse_target_contracts 缺失 = 从未初始化 → 无目标配置
    if (isMissingPeriodYearColumn(e)) return null; // 旧生产库缺 period_year 列（Migration 未授权执行）→ 无目标配置
    throw e; // 其余错误显式暴露（连接失败/权限/非预期异常不伪装成「未配置」）
  }

  const indicators = {};
  let indicatorRows = [];
  try {
    indicatorRows = await readConfirmedIndicators(version.id);
  } catch (e) {
    if (isMissingRelation(e) || isMissingColumn(e)) {
      // 指标存储未就绪（缺表或缺列）→ 空指标 = 全部未配置；保留 version 上下文供前端提示
      indicatorRows = [];
    } else {
      throw e; // 非预期异常显式暴露
    }
  }
  for (const row of indicatorRows) {
    if (row.target_value == null) continue; // 防御：未配置/空值不入已确认目标
    indicators[row.indicator_key] = {
      targetValue: parseFloat(row.target_value),
      indicatorName: row.indicator_name,
      targetUnit: row.target_unit,
      category: row.category,
      description: row.description,
    };
  }

  return {
    version: {
      id: Number(version.id),
      contractNo: version.contract_no,
      title: version.title,
      version: version.version,
      status: version.status,
      contractType: version.contract_type,
      periodYear: version.period_year,
      orgUnitId: version.org_unit_id != null ? Number(version.org_unit_id) : null,
      department: version.department,
      township: version.township,
      effectiveDate: version.effective_date,
    },
    indicators,
    allVersions: allVersionsRows.rows.map((r2) => ({
      id: Number(r2.id),
      contractNo: r2.contract_no,
      title: r2.title,
      version: r2.version,
      contractType: r2.contract_type,
      periodYear: r2.period_year,
      orgUnitId: r2.org_unit_id != null ? Number(r2.org_unit_id) : null,
      department: r2.department,
      township: r2.township,
      effectiveDate: r2.effective_date,
    })),
  };
}

// ============================================================
// 端点级 service（返回统一描述符）
// ============================================================

// GET /target-versions —— 组织级版本列表
async function versionList(query) {
  try {
    if (!isConnected()) return err(-1, '数据库未连接（目标版本管理需要数据库）');
    await ensureVersionTables();
    const { page = 1, pageSize = 20, year, status, contractType, keyword } = query;
    const types = orgContractTypes();
    const where = ['c.is_deleted=false', 'c.contract_type = ANY($1::varchar[])'];
    const params = [types];
    let i = 2;
    if (year) { where.push(`c.period_year=$${i++}`); params.push(parseInt(year)); }
    if (status) { where.push(`c.status=$${i++}`); params.push(String(status)); }
    if (contractType) { where.push(`c.contract_type=$${i++}`); params.push(String(contractType)); }
    if (keyword) {
      where.push(`(c.title ILIKE $${i} OR c.contract_no ILIKE $${i})`);
      params.push(`%${String(keyword).trim()}%`);
      i++;
    }
    const whereSql = where.join(' AND ');
    const p = Math.max(1, parseInt(page) || 1);
    const ps = Math.min(Math.max(1, parseInt(pageSize) || 20), 200);
    const [countR, rows] = await Promise.all([
      pool.query(`SELECT COUNT(*)::int AS c FROM hse_target_contracts c WHERE ${whereSql}`, params),
      pool.query(
        `SELECT c.* FROM hse_target_contracts c WHERE ${whereSql}
         ORDER BY c.period_year DESC NULLS LAST, c.created_at DESC
         LIMIT ${ps} OFFSET ${(p - 1) * ps}`,
        params,
      ),
    ]);
    const summary = await indicatorSummary(rows.rows.map((r) => r.id));
    const listRows = rows.rows.map((r) => {
      const s = summary.get(String(r.id)) || { total: 0, confirmed: 0 };
      return {
        ...camelKeys(r),
        id: Number(r.id),
        orgUnitId: r.org_unit_id != null ? Number(r.org_unit_id) : null,
        indicatorTotal: s.total,
        indicatorConfirmed: s.confirmed,
      };
    });
    return list(listRows, countR.rows[0].c, p, ps, '查询成功');
  } catch (e) {
    if (isMissingRelation(e)) return err(-1, '目标版本表未初始化（生产启用需 Migration 授权）');
    return err(-1, e.message);
  }
}

// GET /target-versions/:id —— 版本详情（含指标）
async function versionDetail(idRaw) {
  try {
    if (!isConnected()) return err(-1, '数据库未连接');
    await ensureVersionTables();
    const id = parseInt(idRaw);
    if (!Number.isFinite(id)) return err(-3, '非法版本 ID');
    const v = await requireOrgVersionRow(id);
    if (!v.rows.length) return err(-2, '目标责任书版本不存在');
    const row = v.rows[0];
    const ind = await pool.query(
      `SELECT * FROM hse_target_contract_indicators
       WHERE contract_id=$1 AND is_deleted=false ORDER BY sort_order, id`,
      [id],
    );
    return ok({
      version: {
        ...camelKeys(row),
        id: Number(row.id),
        orgUnitId: row.org_unit_id != null ? Number(row.org_unit_id) : null,
      },
      indicators: ind.rows.map((r) => ({
        ...camelKeys(r),
        id: Number(r.id),
        contractId: Number(r.contract_id),
        targetValue: r.target_value != null ? parseFloat(r.target_value) : null,
        responsibleOrgUnitId: r.responsible_org_unit_id != null ? Number(r.responsible_org_unit_id) : null,
      })),
    }, '查询成功');
  } catch (e) {
    if (isMissingRelation(e)) return err(-1, '目标版本表未初始化（生产启用需 Migration 授权）');
    return err(-1, e.message);
  }
}

// POST /target-versions —— 新建版本（草稿，不自动生效）
async function versionCreate(body, userId) {
  try {
    if (!isConnected()) return err(-1, '数据库未连接');
    await ensureVersionTables();
    const b = body || {};
    const year = parseInt(b.periodYear ?? b.period_year);
    if (!Number.isFinite(year) || year < 2000 || year > 2100) return err(-3, '考核年度（periodYear）必填且合法');
    const types = orgContractTypes();
    const contractType = String(b.contractType ?? b.contract_type ?? 'company_level');
    if (!types.includes(contractType)) return err(-3, `责任书层级不合法，允许值：${types.join('/')}`);

    let orgUnitId = b.orgUnitId ?? b.org_unit_id ?? null;
    let department = b.department ?? b.department_name ?? null;
    let township = b.township ?? null;
    if (contractType === 'department_level' || contractType === 'township_level') {
      if (!orgUnitId) return err(-3, '部门级/乡镇级责任书必须选择适用组织');
      const orgName = await orgNameById(orgUnitId);
      if (!orgName) return err(-3, '适用组织不存在或已删除');
      if (contractType === 'township_level') {
        township = orgName;
        department = orgName;
      } else {
        department = orgName;
      }
    } else {
      orgUnitId = null;
      township = null;
      department = null;
    }

    const title = String(b.title ?? '').trim() || `${year}年度目标责任书`;
    const contractNo = await nextContractNo(year);

    const ins = await pool.query(
      `INSERT INTO hse_target_contracts
        (contract_no, title, contract_type, status, version, period_year,
         org_unit_id, department, township, content_summary, remark, created_by)
       VALUES ($1,$2,$3,'draft',$4,$5,$6,$7,$8,$9,$10,$11)
       RETURNING *`,
      [contractNo, title, contractType, String(b.version ?? '1.0'), year,
       orgUnitId, department, township,
       b.contentSummary ?? b.content_summary ?? null, b.remark ?? null, userId ?? null],
    );
    const row = ins.rows[0];

    // 按指标目录播种（全部未配置状态；参考默认值不写入 target_value，禁默认值=已确认）
    const seedVals = [];
    const seedParams = [];
    INDICATOR_CATALOG.forEach((item, idx) => {
      const base = idx * 9;
      seedVals.push(`($${base + 1},$${base + 2},$${base + 3},$${base + 4},$${base + 5},$${base + 6},$${base + 7},$${base + 8},$${base + 9})`);
      seedParams.push(
        row.id, item.key, item.name, item.category, item.unit, year,
        orgUnitId, item.description, 'unconfigured',
      );
    });
    await pool.query(
      `INSERT INTO hse_target_contract_indicators
        (contract_id, indicator_key, indicator_name, category, target_unit, period_year,
         responsible_org_unit_id, description, confirm_status)
       VALUES ${seedVals.join(',')}`,
      seedParams,
    );

    return ok({ ...camelKeys(row), id: Number(row.id) }, '版本已创建（草稿）');
  } catch (e) {
    if (isMissingRelation(e)) return err(-1, '目标版本表未初始化（生产启用需 Migration 授权）');
    return err(-1, e.message);
  }
}

// PUT /target-versions/:id —— 更新版本基本信息（仅草稿；历史版本保护）
async function versionUpdate(idRaw, body, userId) {
  try {
    if (!isConnected()) return err(-1, '数据库未连接');
    await ensureVersionTables();
    const id = parseInt(idRaw);
    const v = await requireOrgVersionRow(id);
    if (!v.rows.length) return err(-2, '目标责任书版本不存在');
    const row = v.rows[0];
    if (row.status !== 'draft') return err(-3, '仅草稿版本可编辑（生效/归档版本为历史保护只读）');

    const b = body || {};
    const sets = ['updated_at=CURRENT_TIMESTAMP'];
    const params = [];
    let i = 1;
    if (b.title !== undefined) { sets.push(`title=$${i++}`); params.push(String(b.title).trim()); }
    if (b.contentSummary !== undefined) { sets.push(`content_summary=$${i++}`); params.push(b.contentSummary); }
    if (b.remark !== undefined) { sets.push(`remark=$${i++}`); params.push(b.remark); }
    if (b.periodYear !== undefined) {
      const y = parseInt(b.periodYear);
      if (!Number.isFinite(y) || y < 2000 || y > 2100) return err(-3, '考核年度不合法');
      sets.push(`period_year=$${i++}`); params.push(y);
    }
    params.push(id, userId ?? null);
    const upd = await pool.query(
      `UPDATE hse_target_contracts SET ${sets.join(', ')}, updated_by=$${i + 1}
       WHERE id=$${i} RETURNING *`,
      params,
    );
    return ok(camelKeys(upd.rows[0]), '更新成功');
  } catch (e) {
    return err(-1, e.message);
  }
}

// PUT /target-versions/:id/indicators —— 保存指标目标值（仅草稿）
async function versionSaveIndicators(idRaw, body, userId) {
  try {
    if (!isConnected()) return err(-1, '数据库未连接');
    await ensureVersionTables();
    const id = parseInt(idRaw);
    const v = await requireOrgVersionRow(id);
    if (!v.rows.length) return err(-2, '目标责任书版本不存在');
    if (v.rows[0].status !== 'draft') return err(-3, '仅草稿版本可维护指标（生效/归档版本为历史保护只读）');

    const items = Array.isArray(body?.indicators) ? body.indicators : null;
    if (!items || !items.length) return err(-3, 'indicators 不能为空');
    const year = v.rows[0].period_year;

    for (const it of items) {
      const key = String(it.indicatorKey ?? it.indicator_key ?? '');
      if (!INDICATOR_KEYS.includes(key)) return err(-3, `未知指标：${key || '(空)'}`);
      const status = String(it.confirmStatus ?? it.confirm_status ?? 'unconfigured');
      if (!CONFIRM_STATUSES.includes(status)) return err(-3, `指标确认状态不合法：${status}`);
      const targetValue = toNum(it.targetValue ?? it.target_value);
      if (status === 'confirmed' && targetValue == null) {
        return err(-3, `指标「${key}」标记为已确认时必须填写目标值（禁止默认0/空值代表已确认）`);
      }
      const up = await pool.query(
        `UPDATE hse_target_contract_indicators
         SET target_value=$1, confirm_status=$2,
             description=COALESCE($3, description),
             updated_at=CURRENT_TIMESTAMP, updated_by=$4
         WHERE contract_id=$5 AND indicator_key=$6 AND is_deleted=false
         RETURNING id`,
        [targetValue, status, it.description ?? null, userId ?? null, id, key],
      );
      if (!up.rows.length) {
        await pool.query(
          `INSERT INTO hse_target_contract_indicators
            (contract_id, indicator_key, indicator_name, category, target_unit, period_year,
             target_value, confirm_status, description, created_by)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
          [id, key,
           String(it.indicatorName ?? it.indicator_name ?? key),
           it.category ?? null, it.targetUnit ?? it.target_unit ?? null, year,
           targetValue, status, it.description ?? null, userId ?? null],
        );
      }
    }

    const ind = await pool.query(
      `SELECT * FROM hse_target_contract_indicators
       WHERE contract_id=$1 AND is_deleted=false ORDER BY sort_order, id`,
      [id],
    );
    return ok(ind.rows.map((r) => ({
      ...camelKeys(r),
      id: Number(r.id),
      targetValue: r.target_value != null ? parseFloat(r.target_value) : null,
    })), '指标已保存');
  } catch (e) {
    return err(-1, e.message);
  }
}

// PUT /target-versions/:id/activate —— 版本生效（draft → signed；同口径旧版自动归档）
// OBJECTIVES-TARGET-DATA-ENABLE-01-FIX-01 WP-02：归档与生效纳入同一事务，失败全部回滚；
// 并发保护 = 行级锁(FOR UPDATE)+状态复检 + 同 scope 事务级咨询锁（pg_advisory_xact_lock，
// 事务结束自动释放，无需新依赖/新 DDL），杜绝同年度+同层级+同 scope 并发生效产生双 signed。
async function versionActivate(idRaw, userId) {
  const id = parseInt(idRaw);
  try {
    if (!isConnected()) return err(-1, '数据库未连接');
    await ensureVersionTables();
    if (!Number.isFinite(id)) return err(-3, '非法版本 ID');

    const client = await pool.connect();
    try {
      await client.query('BEGIN');

      // ① 行级锁 + 状态复检：同一版本并发 activate 时，后到者锁等待后读到已提交的最新行，
      //    复检 status!=='draft' 即拒绝（FOR UPDATE 返回最新已提交版本并重新评估 WHERE）
      const locked = await client.query(
        `SELECT * FROM hse_target_contracts
         WHERE id=$1 AND is_deleted=false AND contract_type = ANY($2::varchar[])
         FOR UPDATE`,
        [id, orgContractTypes()],
      );
      if (!locked.rows.length) { await client.query('ROLLBACK'); return err(-2, '目标责任书版本不存在'); }
      const row = locked.rows[0];
      if (row.status !== 'draft') { await client.query('ROLLBACK'); return err(-3, '仅草稿版本可执行生效操作'); }

      // ② 同 scope 串行化：键 = 年度+层级+组织范围（公司级用 'company' 占位 NULL）
      const scopeKey = `hse_target_contract_activate:${row.period_year}:${row.contract_type}:${row.org_unit_id == null ? 'company' : row.org_unit_id}`;
      await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [scopeKey]);

      // ③ 生效前置校验（事务内复检）：全部指标必须已确认且填有目标值
      const ind = await client.query(
        `SELECT indicator_key, indicator_name, confirm_status, target_value
         FROM hse_target_contract_indicators
         WHERE contract_id=$1 AND is_deleted=false`,
        [id],
      );
      if (!ind.rows.length) { await client.query('ROLLBACK'); return err(-3, '版本无指标，无法生效'); }
      const unconfirmed = ind.rows.filter(
        (r) => r.confirm_status !== 'confirmed' || r.target_value == null,
      );
      if (unconfirmed.length) {
        await client.query('ROLLBACK');
        return err(-3, `存在未确认指标，禁止生效：${unconfirmed.map((r) => r.indicator_name).join('、')}`);
      }

      const year = row.period_year;
      // ④ 同年度+同层级+同组织范围的旧生效版本 → 归档（同一事务内；历史版本保留，不覆盖不删除）
      let scopeSql;
      let scopeParams;
      if (row.org_unit_id != null) {
        scopeSql = 'org_unit_id=$3';
        scopeParams = [year, row.contract_type, row.org_unit_id, id];
      } else {
        scopeSql = 'org_unit_id IS NULL';
        scopeParams = [year, row.contract_type, id];
      }
      await client.query(
        `UPDATE hse_target_contracts
         SET status='archived', is_archived=true, archived_at=CURRENT_TIMESTAMP, updated_at=CURRENT_TIMESTAMP
         WHERE is_deleted=false AND status='signed' AND period_year=$1 AND contract_type=$2 AND ${scopeSql} AND id<>$${scopeParams.length}`,
        scopeParams,
      );

      // ⑤ 当前版本生效（若此处失败，整个事务回滚 → 旧版本保持 signed，无半完成状态）
      const upd = await client.query(
        `UPDATE hse_target_contracts
         SET status='signed', effective_date=CURRENT_DATE, expiry_date=($2::text || '-12-31')::date,
             updated_at=CURRENT_TIMESTAMP, updated_by=$3
         WHERE id=$1 RETURNING *`,
        [id, String(year), userId ?? null],
      );
      if (!upd.rows.length) throw new Error('生效更新未命中目标行（并发状态已变化）');

      await client.query('COMMIT');
      return ok(camelKeys(upd.rows[0]), '版本已生效（同口径旧生效版本已自动归档保留）');
    } catch (e) {
      try { await client.query('ROLLBACK'); } catch (_) { /* 连接已失效：释放后如实上抛原始错误 */ }
      throw e;
    } finally {
      client.release();
    }
  } catch (e) {
    return err(-1, `版本生效失败，事务已回滚（无半完成状态）：${e.message}`);
  }
}

// PUT /target-versions/:id/archive —— 生效版本归档
async function versionArchive(idRaw, userId) {
  try {
    if (!isConnected()) return err(-1, '数据库未连接');
    await ensureVersionTables();
    const id = parseInt(idRaw);
    const upd = await pool.query(
      `UPDATE hse_target_contracts
       SET status='archived', is_archived=true, archived_at=CURRENT_TIMESTAMP, updated_at=CURRENT_TIMESTAMP, updated_by=$2
       WHERE id=$1 AND is_deleted=false AND status='signed'
         AND contract_type = ANY($3::varchar[])
       RETURNING *`,
      [id, userId ?? null, orgContractTypes()],
    );
    if (!upd.rows.length) return err(-3, '仅生效中的组织级版本可归档');
    return ok(camelKeys(upd.rows[0]), '版本已归档（历史保留）');
  } catch (e) {
    return err(-1, e.message);
  }
}

// PUT /target-versions/:id/void —— 草稿/生效版本废止
async function versionVoid(idRaw, userId) {
  try {
    if (!isConnected()) return err(-1, '数据库未连接');
    await ensureVersionTables();
    const id = parseInt(idRaw);
    const v = await requireOrgVersionRow(id);
    if (!v.rows.length) return err(-2, '目标责任书版本不存在');
    if (!['draft', 'signed'].includes(v.rows[0].status)) return err(-3, '归档版本不可废止');
    const upd = await pool.query(
      `UPDATE hse_target_contracts
       SET status='void', updated_at=CURRENT_TIMESTAMP, updated_by=$2
       WHERE id=$1 RETURNING *`,
      [id, userId ?? null],
    );
    return ok(camelKeys(upd.rows[0]), '版本已废止');
  } catch (e) {
    return err(-1, e.message);
  }
}

// DELETE /target-versions/:id —— 删除（仅草稿；软删，历史版本保护）
async function versionDelete(idRaw, userId) {
  try {
    if (!isConnected()) return err(-1, '数据库未连接');
    await ensureVersionTables();
    const id = parseInt(idRaw);
    const v = await requireOrgVersionRow(id);
    if (!v.rows.length) return err(-2, '目标责任书版本不存在');
    if (v.rows[0].status !== 'draft') return err(-3, '生效/归档/废止版本为历史记录，禁止删除');
    await pool.query(
      'UPDATE hse_target_contracts SET is_deleted=true, updated_at=CURRENT_TIMESTAMP, updated_by=$2 WHERE id=$1',
      [id, userId ?? null],
    );
    await pool.query(
      'UPDATE hse_target_contract_indicators SET is_deleted=true, updated_at=CURRENT_TIMESTAMP, updated_by=$2 WHERE contract_id=$1',
      [id, userId ?? null],
    );
    return ok(null, '草稿版本已删除');
  } catch (e) {
    return err(-1, e.message);
  }
}

// GET /target-versions/stats —— 统计
async function versionStats() {
  try {
    if (!isConnected()) return err(-1, '数据库未连接');
    await ensureVersionTables();
    const r = await pool.query(
      `SELECT COUNT(*)::int AS total,
         COUNT(*) FILTER (WHERE status='draft')::int AS draft,
         COUNT(*) FILTER (WHERE status='signed')::int AS signed,
         COUNT(*) FILTER (WHERE status='archived')::int AS archived,
         COUNT(*) FILTER (WHERE status='void')::int AS voided
       FROM hse_target_contracts
       WHERE is_deleted=false AND contract_type = ANY($1::varchar[])`,
      [orgContractTypes()],
    );
    return ok(camelKeys(r.rows[0] || {}), '查询成功');
  } catch (e) {
    if (isMissingRelation(e)) return err(-1, '目标版本表未初始化（生产启用需 Migration 授权）');
    return err(-1, e.message);
  }
}

// GET /target-versions/catalog —— 指标目录（含参考默认值，仅供前端展示口径说明）
async function indicatorCatalog() {
  return ok({
    catalog: INDICATOR_CATALOG,
    confirmStatuses: CONFIRM_STATUSES,
    contractTypes: orgContractTypes(),
  }, '查询成功');
}

// GET /target-versions/org-options —— 适用组织选项（公司内合法组织对象）
async function orgOptions() {
  try {
    if (!isConnected()) return err(-1, '数据库未连接');
    const r = await pool.query(
      `SELECT id, org_name, org_type, parent_id FROM hse_org_unit
       WHERE is_deleted=false AND org_type IN ('department', 'center', 'town_center')
       ORDER BY org_type, org_name`,
    );
    return ok(r.rows.map((r2) => ({
      id: Number(r2.id),
      orgName: r2.org_name,
      orgType: r2.org_type,
      parentId: r2.parent_id != null ? Number(r2.parent_id) : null,
    })), '查询成功');
  } catch (e) {
    return err(-1, e.message);
  }
}

module.exports = {
  INDICATOR_CATALOG,
  INDICATOR_KEYS,
  CONFIRM_STATUSES,
  ddlAuthorized,
  ensureVersionTables,
  getConfirmedTargetsForYear,
  versionList,
  versionDetail,
  versionCreate,
  versionUpdate,
  versionSaveIndicators,
  versionActivate,
  versionArchive,
  versionVoid,
  versionDelete,
  versionStats,
  indicatorCatalog,
  orgOptions,
};
