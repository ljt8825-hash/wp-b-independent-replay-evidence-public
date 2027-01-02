/**
 * FIX-ACCEPTANCE-05 / B 线 · 培训人员明细与未培训名单的「人员组织 ≠ 关联记录组织」隔离测试
 *
 * 证据类型：**真实 Express 路由链 + supertest + mock pool**（不直接调 service 函数）。
 *   - 真实路由：require('../routes/training') → routes/training/main.js:68/71 两个 GET；
 *   - 真实 controller：req.user 由中间件注入，controller 原样传给 service；
 *   - mock pool.query：按收到的 SQL 文本模拟数据库。若 COUNT/LIST SQL 含
 *     `dept_id = ANY` / `1 = 0` 就按参数里的组织数组过滤 mock 的 training_records；
 *     否则返回全部。因此缺过滤的基线会在用例 5/6/7/8/9 与 untrained 关联行上真实失败，
 *     A 线修复后通过 —— 形成「测试先失败 → 修复后通过」的证据链。
 *
 * 不连真实数据库：当前环境没有专用 test_* 库，禁止用 safety_dashboard_dev 冒充；
 * 也不执行任何真实 DDL/DML，越权写入用 mock pool 捕获的 DML 计数证明为 0。
 *
 * 红线：不改业务源码、不降 fail-closed、不引入新依赖、不碰真实 dev 库。
 */
jest.mock('../config/db', () => ({
  __esModule: true,
  pool: { query: jest.fn(), connect: jest.fn() },
  isConnected: jest.fn(() => true),
  testConnection: jest.fn(),
}));

const express = require('express');
const request = require('supertest');
const fs = require('fs');
const path = require('path');
const { pool, isConnected } = require('../config/db');
const { authMiddleware } = require('../middleware/auth');

// ============================================================
// 组织 / 员工 / 用户夹具
//   A 单位 = 4；B 单位 = 7（含下属 8）。A1 员工属 A，但存在 dept_id=B 的 A1 培训记录
//   （id=102/105），用于证明「员工组织 ≠ 记录组织」，这正是本轮要堵的旁路。
// ============================================================
const ORG_A = [4];
const ORG_B = [7, 8];
const ORG_ALL = [4, 7, 8];

const EMP_UA = 6601;  // UA 自身员工（A 单位）
const EMP_UB = 6602;  // UB 自身员工（B 单位）
const EMP_NO_ORG = 6603;
const EMP_A1 = 6704;  // A1 培训人（A 单位）
const EMP_B1 = 6706;  // B1 培训人（B 单位）
const EMP_B2 = 6708;  // B 下属员工（B 单位子树）
const EMP_ALL = [EMP_UA, EMP_UB, EMP_NO_ORG, EMP_A1, EMP_B1, EMP_B2];

const UA = { id: 501, username: 'fixacc05_ua', role: 'production' };
const UB = { id: 502, username: 'fixacc05_ub', role: 'production' };
const NO_ORG = { id: 503, username: 'fixacc05_no_org', role: 'production' };
const NO_EMP = { id: 504, username: 'fixacc05_no_emp', role: 'production' };
const INCOMPLETE = { username: 'fixacc05_incomplete', role: 'production' }; // 无 id：身份不完整
const ADMIN = { id: 1, username: 'admin', role: 'admin' }; // 非受限角色（既有行为）

const USER_EMP = { 501: EMP_UA, 502: EMP_UB, 503: EMP_NO_ORG, 504: null };
const EMP_ORG = {
  [EMP_UA]: [4], [EMP_UB]: [7], [EMP_NO_ORG]: [],
  [EMP_A1]: [4], [EMP_B1]: [7], [EMP_B2]: [8],
};

const DDL_RE = /^\s*(CREATE|ALTER|DROP|TRUNCATE)\b/i;
const DML_RE = /^\s*(INSERT|UPDATE|DELETE)\b/i;
const COUNT_RE = /SELECT COUNT\(\*\)::int AS total FROM training_records tr/i;
const LIST_RE = /SELECT tr\.\*, sup\.id AS supervisor_id/i;
const UNTRAINED_RE = /FROM hse_untrained_log/i;

function rec(id, trainerId, deptId, date, name) {
  return {
    id, name, dept: deptId === 4 ? 'A单位' : 'B单位', dept_id: deptId,
    trainer_id: trainerId, trainer: '培训人', employee_id: trainerId,
    training_type: 'HSE', training_date: date, duration_minutes: 60,
    is_deleted: false, created_at: '2026-12-01', updated_at: '2026-12-01',
  };
}

function logRow(id, trainerId, month, employeeId, name, status) {
  return {
    id, trainer_id: trainerId, trainer_name: trainerId === EMP_A1 ? 'A1' : 'B1',
    month, employee_id: employeeId, name, dept_name: EMP_ORG[employeeId][0] === 4 ? 'A单位' : 'B单位',
    status, created_at: '2026-12-01 09:00',
  };
}

const TRAINING_RECORDS = [
  rec(101, EMP_A1, 4, '2026-12-05', 'A1-本单位培训-01'),
  rec(102, EMP_A1, 7, '2026-12-10', 'A1-跨单位记录B'),   // 关键：员工=A，记录=B
  rec(103, EMP_A1, 4, '2026-12-15', 'A1-本单位培训-02'),
  rec(104, EMP_A1, 4, '2026-11-20', 'A1-十一月本单位培训'),
  rec(105, EMP_A1, 7, '2026-11-22', 'A1-十一月跨单位记录B'),
  rec(201, EMP_B1, 7, '2026-12-08', 'B1-本单位培训'),
  rec(202, EMP_B1, 4, '2026-12-12', 'B1-跨单位记录A'),
];

const UNTRAINED_LOGS = [
  logRow(301, EMP_A1, '2026-12', EMP_A1, 'A1-未培训', 'inpost'),
  logRow(302, EMP_A1, '2026-12', EMP_B1, 'B1-未培训-跨组织', 'inpost'),
  logRow(303, EMP_A1, '2026-12', EMP_B2, 'B2-未培训-跨组织', 'departed'),
  logRow(304, EMP_A1, '2026-11', EMP_B1, 'B1-十一月未培训-跨组织', 'inpost'),
  logRow(401, EMP_B1, '2026-12', EMP_B1, 'B1-本单位未培训', 'inpost'),
];

// ============================================================
// mock pool：按 SQL 语义分派；不产生任何真实数据库连接
// ============================================================
let currentUser = UA;
let app;
let authApp;
let state;
let allSql = [];
let writes = [];

function childrenOf(base) {
  const ids = [];
  for (const b of base || []) {
    const n = Number(b);
    if (n === 4) ids.push(4);
    if (n === 7) ids.push(7, 8);
    if (n === 8) ids.push(8);
  }
  return [...new Set(ids)];
}

/** 从参数里找出组织数组（与 scope.orgUnitIds 同源） */
function orgArray(params) {
  const arr = (params || []).find((p) => Array.isArray(p) && p.every((x) => ORG_ALL.includes(Number(x))));
  return arr ? arr.map(Number) : null;
}

// 以下三个选择器按「值的语义」而非固定下标取参数，避免 A 线修复时调整 $n 编号后 mock 误读
function pickTrainer(params) {
  const v = (params || []).find((p) => [EMP_A1, EMP_B1].includes(Number(p)) && !Array.isArray(p));
  return Number(v);
}
function pickDateRange(params) {
  const dates = (params || []).filter((p) => typeof p === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(p));
  return { start: dates[0], end: dates[1] };
}
function pickPage(params) {
  const nums = (params || []).filter((p) => typeof p === 'number' && ![EMP_A1, EMP_B1].includes(p));
  return { pageSize: nums[0], offset: nums[1] };
}
function pickMonth(params) {
  const v = (params || []).find((p) => typeof p === 'string' && /^\d{4}-\d{2}$/.test(p));
  return v;
}

/** untrained  mock：识别 A 线可能采用的三种实现（SQL 子查询 / employee_id ANY / service 层 JS 过滤） */
function untrainedAllowed(sql, params) {
  // 只认真实的范围谓词；不能因「提到了 employee_assignment」就当作已过滤
  // （A 线 EXISTS 子查询里必然出现 employee_assignment，但该词本身不是过滤证据）
  const hasSqlOrgFilter = /(?:org_unit_id|employee_id)\s*=\s*ANY|employee_id\s+IN|\b1\s*=\s*0\b|v_employee_org_full/i.test(sql);
  if (!hasSqlOrgFilter) return null; // 未修复：不做过滤，返回全部（基线缺陷再现）
  if (/\b1\s*=\s*0\b/i.test(sql)) return { orgs: [], emps: [] };
  let orgs = null;
  let emps = null;
  for (const arr of (params || []).filter((p) => Array.isArray(p))) {
    const nums = arr.map(Number);
    if (nums.length && nums.every((n) => ORG_ALL.includes(n))) orgs = nums;
    if (nums.length && nums.every((n) => EMP_ALL.includes(n))) emps = nums;
  }
  if (!orgs && !emps) orgs = state.lastScopeOrgIds; // 子查询实现：使用身份链解析出的组织
  return { orgs: orgs || [], emps: emps || [] };
}

function dispatch(sql, params) {
  const s = String(sql);

  // 身份链第一步：users.id → employee_id（resolveDataScope）
  if (/FROM public\.users WHERE id/i.test(s)) {
    const uid = Number(params && params[0]);
    const empId = USER_EMP[uid];
    return { rows: [{ employee_id: empId == null ? null : empId, is_active: true }], rowCount: 1 };
  }

  // 身份链第三步：组织子树（resolveDataScope）
  if (/WITH RECURSIVE sub/i.test(s)) {
    const ids = childrenOf((params && params[0]) || []);
    state.lastScopeOrgIds = ids;
    return { rows: ids.map((id) => ({ id })), rowCount: ids.length };
  }

  // 身份链第二步 / 目标员工组织校验（resolveEmployeeOrgUnitIds）：同一张表按 employee_id 参数区分。
  // 排除未培训主查询：A 线修复后其 SQL 含 EXISTS (... FROM employee_assignment ea ...)，
  // 若不加守卫会在此被误判为身份链查询，返回 org_unit_id 而非名单行（C 线交叉验证发现）。
  if (/FROM employee_assignment/i.test(s) && !UNTRAINED_RE.test(s)) {
    const empId = Number(params && params[0]);
    const ids = EMP_ORG[empId] || [];
    return { rows: ids.map((id) => ({ org_unit_id: id })), rowCount: ids.length };
  }

  // 明细 COUNT：只有 SQL 带组织谓词时才按参数数组过滤，否则全量（基线）
  if (COUNT_RE.test(s)) {
    const trainerId = pickTrainer(params);
    const { start, end } = pickDateRange(params);
    let rows = TRAINING_RECORDS.filter((r) => r.trainer_id === trainerId && !r.is_deleted
      && r.training_date >= start && r.training_date < end);
    if (/dept_id\s*=\s*ANY\(/i.test(s) || /\b1\s*=\s*0\b/i.test(s)) {
      const allowed = /\b1\s*=\s*0\b/i.test(s) ? [] : (orgArray(params) || []);
      rows = rows.filter((r) => r.dept_id != null && allowed.includes(r.dept_id));
    }
    return { rows: [{ total: rows.length }], rowCount: 1 };
  }

  // 明细 LIST：同上（含分页）
  if (LIST_RE.test(s)) {
    const trainerId = pickTrainer(params);
    const { start, end } = pickDateRange(params);
    const { pageSize, offset } = pickPage(params);
    let rows = TRAINING_RECORDS.filter((r) => r.trainer_id === trainerId && !r.is_deleted
      && r.training_date >= start && r.training_date < end);
    if (/dept_id\s*=\s*ANY\(/i.test(s) || /\b1\s*=\s*0\b/i.test(s)) {
      const allowed = /\b1\s*=\s*0\b/i.test(s) ? [] : (orgArray(params) || []);
      rows = rows.filter((r) => r.dept_id != null && allowed.includes(r.dept_id));
    }
    rows.sort((a, b) => (a.training_date === b.training_date ? b.id - a.id : (a.training_date < b.training_date ? 1 : -1)));
    rows = rows.slice(offset, offset + pageSize);
    return { rows, rowCount: rows.length };
  }

  // 未培训名单：hse_untrained_log 无 dept_id，按名单内 employee_id 的在职组织归属过滤
  if (UNTRAINED_RE.test(s)) {
    const trainerId = pickTrainer(params);
    const month = pickMonth(params);
    let rows = UNTRAINED_LOGS.filter((r) => r.trainer_id === trainerId && r.month === month);
    const allowed = untrainedAllowed(s, params);
    if (allowed) {
      rows = rows.filter((r) => {
        const empOrgs = EMP_ORG[r.employee_id] || [];
        return empOrgs.some((id) => allowed.orgs.includes(id)) || allowed.emps.includes(r.employee_id);
      });
    }
    rows.sort((a, b) => (a.status === b.status ? b.id - a.id : (a.status < b.status ? -1 : 1)));
    // 忠实模拟 SQL 投影别名：employee_id AS "employeeId"、dept_name AS "deptName" 等
    const projected = rows.map((r) => ({
      id: r.id, name: r.name, deptName: r.dept_name, status: r.status,
      employeeId: r.employee_id, trainerName: r.trainer_name, createdAt: r.created_at,
    }));
    return { rows: projected, rowCount: projected.length };
  }

  return { rows: [], rowCount: 0 };
}

function primePool(opt = {}) {
  state = { lastScopeOrgIds: [], queryErrorOn: opt.queryErrorOn || null };
  allSql = [];
  writes = [];
  isConnected.mockReturnValue(opt.connected !== false);
  pool.query.mockImplementation((sql, params) => {
    const s = String(sql);
    allSql.push({ sql: s, params });
    if (DML_RE.test(s)) writes.push({ sql: s, params });
    if (state.queryErrorOn && state.queryErrorOn.test(s)) return Promise.reject(new Error('injected-db-failure'));
    return Promise.resolve(dispatch(s, params));
  });
}

function buildApp(injectUser) {
  const a = express();
  a.use(express.json());
  if (injectUser) {
    // 模拟登录态：与 FIX-04 C 线夹具一致，真实 controller 直接读 req.user
    a.use((req, _res, next) => { req.user = currentUser; next(); });
  } else {
    // 真实 JWT 门禁（app.js:252 app.use('/api', authMiddleware)）
    a.use('/api', authMiddleware);
  }
  a.use('/api/training', require('../routes/training'));
  return a;
}

beforeAll(() => {
  app = buildApp(true);
  authApp = buildApp(false);
});

beforeEach(() => {
  currentUser = UA;
  pool.query.mockReset();
  isConnected.mockReturnValue(true);
  primePool();
});

const recordsPath = (emp, qs = '') => `/api/training/ledger/personnel-summary/${emp}/records${qs}`;
const untrainedPath = (emp, qs = '') => `/api/training/ledger/personnel-summary/${emp}/untrained${qs}`;
const M12 = '?month=2026-12';
const M11 = '?month=2026-11';

const idsOf = (r) => ((r.body && r.body.data && r.body.data.list) || []).map((x) => x.id);
const empIdsOf = (r) => ((r.body && r.body.data && r.body.data.list) || []).map((x) => x.employeeId);
const dmlCount = () => writes.length;
const ddlCount = () => allSql.filter((x) => DDL_RE.test(x.sql)).length;
const sqlMatching = (re) => allSql.filter((x) => re.test(x.sql));
const countSql = () => sqlMatching(COUNT_RE)[0];
const listSql = () => sqlMatching(LIST_RE)[0];
const untrainedSql = () => sqlMatching(UNTRAINED_RE)[0];
/** 防止「空集合式假通过」：必须证明名单 SQL 真的带组织范围谓词且参数是本组织 */
function expectUntrainedScopeSql() {
  const uq = untrainedSql();
  expect(uq).toBeDefined();
  expect(uq.sql).toMatch(/(?:org_unit_id|employee_id)\s*=\s*ANY\(/i);
  expect(uq.params).toEqual(expect.arrayContaining([ORG_A]));
}

// ============================================================
// 0. 路由注册事实 + 夹具自检（不臆测不存在的路由/字段）
// ============================================================
describe('0 路由与夹具事实', () => {
  test('两个 GET 真实注册且无 requireRole；controller 原样传 req.user', () => {
    const routes = fs.readFileSync(path.join(__dirname, '../routes/training/main.js'), 'utf8');
    expect(routes).toContain("router.get('/ledger/personnel-summary/:employeeId/records', controller.getPersonnelRecords)");
    expect(routes).toContain("router.get('/ledger/personnel-summary/:employeeId/untrained', controller.getUntrained)");
    const ctrl = fs.readFileSync(path.join(__dirname, '../controllers/trainingController.js'), 'utf8');
    expect(ctrl).toMatch(/getPersonnelRecords[\s\S]{0,200}req\.user/);
    expect(ctrl).toMatch(/getUntrained[\s\S]{0,200}req\.user/);
  });

  test('夹具证明：A1 员工组织=A，但存在 dept_id=B 的 A1 培训记录/未培训关联行', () => {
    expect(EMP_ORG[EMP_A1]).toEqual(ORG_A);
    expect(TRAINING_RECORDS.some((r) => r.trainer_id === EMP_A1 && r.dept_id === 7)).toBe(true);
    expect(UNTRAINED_LOGS.some((r) => r.trainer_id === EMP_A1 && EMP_ORG[r.employee_id][0] === 7)).toBe(true);
  });
});

// ============================================================
// 1~4. 合法访问与猜测他组织员工 ID
// ============================================================
describe('1-4 员工组织归属前置校验（既有能力，回归）', () => {
  test('1 UA 查 A1 当月明细：HTTP 200，A 单位记录可见，无业务写入', async () => {
    currentUser = UA;
    primePool();
    const r = await request(app).get(recordsPath(EMP_A1, '?month=2026-12&page=1&pageSize=20'));
    expect(r.status).toBe(200);
    expect(r.body.code).toBe(0);
    expect(r.body.success).toBe(true);
    expect(r.body.data.page).toBe(1);
    expect(r.body.data.pageSize).toBe(20);
    expect(idsOf(r)).toContain(101);
    expect(idsOf(r)).toContain(103);
    expect(r.body.data.total).toBeGreaterThanOrEqual(2);
    expect(dmlCount()).toBe(0);
  });

  test('2 UB 查 B1 当月明细：HTTP 200，B 单位记录可见，无业务写入', async () => {
    currentUser = UB;
    primePool();
    const r = await request(app).get(recordsPath(EMP_B1, '?month=2026-12'));
    expect(r.status).toBe(200);
    expect(r.body.code).toBe(0);
    expect(idsOf(r)).toContain(201);
    expect(r.body.data.total).toBeGreaterThanOrEqual(1);
    expect(dmlCount()).toBe(0);
  });

  test('3 UA 猜测 B1 ID → 403，不泄露 B 记录且零 DML', async () => {
    currentUser = UA;
    primePool();
    const r = await request(app).get(recordsPath(EMP_B1, M12));
    expect(r.status).toBe(403);
    expect(r.body.success).toBe(false);
    expect(r.body.data).toBeNull();
    expect(idsOf(r)).toHaveLength(0);
    expect(r.text).not.toContain('B1-本单位培训');
    expect(countSql()).toBeUndefined();
    expect(listSql()).toBeUndefined();
    expect(dmlCount()).toBe(0);
  });

  test('4 UB 猜测 A1 ID → 403，不泄露 A 记录且零 DML', async () => {
    currentUser = UB;
    primePool();
    const r = await request(app).get(recordsPath(EMP_A1, M12));
    expect(r.status).toBe(403);
    expect(r.body.data).toBeNull();
    expect(r.text).not.toContain('A1-本单位培训');
    expect(countSql()).toBeUndefined();
    expect(dmlCount()).toBe(0);
  });
});

// ============================================================
// 5~9. 人员组织合法但「关联记录组织」跨单位的缺陷再现（基线应失败）
// ============================================================
describe('5-9 关联记录自身组织归属过滤（缺陷再现）', () => {
  test('5 A1 ID 合法，但 dept_id=B 的 A1 记录不得返回（零泄露）', async () => {
    currentUser = UA;
    primePool();
    const r = await request(app).get(recordsPath(EMP_A1, M12));
    expect(r.status).toBe(200);
    expect(idsOf(r)).not.toContain(102);
    expect(r.text).not.toContain('A1-跨单位记录B');
    expect(dmlCount()).toBe(0);
  });

  test('6 COUNT 不含其它组织：total=2 且 COUNT SQL 带 tr.dept_id=ANY([4])', async () => {
    currentUser = UA;
    primePool();
    const r = await request(app).get(recordsPath(EMP_A1, M12));
    const c = countSql();
    expect(c).toBeDefined();
    expect(c.sql).toMatch(/tr\.dept_id\s*=\s*ANY\(/i);
    expect(c.params.find((p) => Array.isArray(p))).toEqual(ORG_A);
    expect(r.body.data.total).toBe(2); // 基线=3（含 B 单位记录 102）
  });

  test('7 LIST 不含其它组织，且 COUNT/LIST 使用同一 orgUnitIds 参数', async () => {
    currentUser = UA;
    primePool();
    const r = await request(app).get(recordsPath(EMP_A1, M12));
    const c = countSql();
    const l = listSql();
    expect(l.sql).toMatch(/tr\.dept_id\s*=\s*ANY\(/i);
    const cOrgs = c.params.find((p) => Array.isArray(p));
    const lOrgs = l.params.find((p) => Array.isArray(p));
    expect(cOrgs).toEqual(ORG_A);
    expect(lOrgs).toEqual(cOrgs);
    expect(idsOf(r).sort((a, b) => a - b)).toEqual([101, 103]);
    expect(r.text).not.toContain('A1-跨单位记录B');
  });

  test('8 分页不能绕过：page=2&pageSize=1 仍不含 B 记录，total 为过滤后全量', async () => {
    currentUser = UA;
    primePool();
    const r = await request(app).get(recordsPath(EMP_A1, '?month=2026-12&page=2&pageSize=1'));
    expect(r.status).toBe(200);
    expect(r.body.data.page).toBe(2);
    expect(r.body.data.pageSize).toBe(1);
    expect(r.body.data.total).toBe(2);
    expect(idsOf(r)).toEqual([101]); // 基线 page2=[102]（B 单位记录）
    expect(r.text).not.toContain('A1-跨单位记录B');
    const c = countSql();
    const l = listSql();
    expect(c.sql).toMatch(/tr\.dept_id\s*=\s*ANY\(/i);
    expect(l.sql).toMatch(/tr\.dept_id\s*=\s*ANY\(/i);
    expect(l.sql).toMatch(/LIMIT\s+\$\d+\s+OFFSET\s+\$\d+/i);
    expect(l.params.find((p) => Array.isArray(p))).toEqual(ORG_A);
  });

  test('9 换月份不能绕过：2026-11 的 B 单位关联记录不得返回', async () => {
    currentUser = UA;
    primePool();
    const r = await request(app).get(recordsPath(EMP_A1, M11));
    expect(r.status).toBe(200);
    expect(idsOf(r)).toEqual([104]);
    expect(r.body.data.total).toBe(1); // 基线=2（含 105）
    expect(r.text).not.toContain('A1-十一月跨单位记录B');
    expect(countSql().params.find((p) => Array.isArray(p))).toEqual(ORG_A);
    expect(listSql().params.find((p) => Array.isArray(p))).toEqual(ORG_A);
  });
});

// ============================================================
// 10~12. 无组织 / 无登录态 / 身份不完整 / DB 异常：fail-closed
// ============================================================
describe('10-12 fail-closed 门禁', () => {
  test('10 无组织用户：两个端点均 403，不执行明细 SQL，零 DML', async () => {
    currentUser = NO_ORG;
    primePool();
    const r1 = await request(app).get(recordsPath(EMP_A1, M12));
    const r2 = await request(app).get(untrainedPath(EMP_A1, M12));
    for (const r of [r1, r2]) {
      expect(r.status).toBe(403);
      expect(r.body.success).toBe(false);
      expect(r.body.data).toBeNull();
    }
    expect(countSql()).toBeUndefined();
    expect(listSql()).toBeUndefined();
    expect(sqlMatching(UNTRAINED_RE)).toHaveLength(0);
    expect(dmlCount()).toBe(0);
  });

  test('11a 无登录态：真实 authMiddleware（无 Token）→ 401', async () => {
    primePool();
    const r = await request(authApp).get(recordsPath(EMP_A1, M12));
    expect(r.status).toBe(401);
    expect(r.body.data).toBeUndefined();
    expect(countSql()).toBeUndefined();
    expect(dmlCount()).toBe(0);
  });

  test('11b 伪造 Token：真实 authMiddleware → 401', async () => {
    primePool();
    const r = await request(authApp).get(untrainedPath(EMP_A1, M12)).set('Authorization', 'Bearer invalid.token.value');
    expect(r.status).toBe(401);
    expect(sqlMatching(UNTRAINED_RE)).toHaveLength(0);
    expect(dmlCount()).toBe(0);
  });

  test('11c 身份不完整（无 id）/ 无 employee_id：两个端点均 403', async () => {
    for (const u of [INCOMPLETE, NO_EMP]) {
      currentUser = u;
      primePool();
      const r1 = await request(app).get(recordsPath(EMP_A1, M12));
      const r2 = await request(app).get(untrainedPath(EMP_A1, M12));
      expect(r1.status).toBe(403);
      expect(r2.status).toBe(403);
      expect(r1.body.data).toBeNull();
      expect(r2.body.data).toBeNull();
      expect(dmlCount()).toBe(0);
    }
  });

  test('12a 身份解析 DB 异常 → 403，不回退全量（两个端点）', async () => {
    currentUser = UA;
    primePool({ queryErrorOn: /FROM public\.users WHERE id/i });
    const r1 = await request(app).get(recordsPath(EMP_A1, M12));
    const r2 = await request(app).get(untrainedPath(EMP_A1, M12));
    expect(r1.status).toBe(403);
    expect(r2.status).toBe(403);
    expect(r1.text).not.toContain('A1-跨单位记录B');
    expect(r2.text).not.toContain('B1-未培训-跨组织');
    expect(countSql()).toBeUndefined();
    expect(sqlMatching(UNTRAINED_RE)).toHaveLength(0);
    expect(dmlCount()).toBe(0);
  });

  test('12b 明细查询 DB 异常 → 响应不含任何数据，不回退全量', async () => {
    currentUser = UA;
    primePool({ queryErrorOn: COUNT_RE });
    const r = await request(app).get(recordsPath(EMP_A1, M12));
    expect(r.body.data && r.body.data.list ? r.body.data.list : []).toHaveLength(0);
    expect(r.body.code).not.toBe(0);
    expect(r.text).not.toContain('A1-本单位培训');
    expect(r.text).not.toContain('A1-跨单位记录B');
    expect(dmlCount()).toBe(0);
  });

  test('12c 未培训查询 DB 异常 → 响应不含任何数据，不回退全量', async () => {
    currentUser = UA;
    primePool({ queryErrorOn: UNTRAINED_RE });
    const r = await request(app).get(untrainedPath(EMP_A1, M12));
    expect(r.body.data && r.body.data.list ? r.body.data.list : []).toHaveLength(0);
    expect(r.body.code).not.toBe(0);
    expect(r.text).not.toContain('B1-未培训-跨组织');
    expect(dmlCount()).toBe(0);
  });
});

// ============================================================
// 13. getUntrained：员工 / 关联记录 / 统计 / 分页；导出不虚构
// ============================================================
describe('13 getUntrained 名单内员工组织归属（hse_untrained_log 无 dept_id）', () => {
  test('13a UB 查 B1 名单：200，本单位员工在名单内', async () => {
    currentUser = UB;
    primePool();
    const r = await request(app).get(untrainedPath(EMP_B1, M12));
    expect(r.status).toBe(200);
    expect(r.body.code).toBe(0);
    expect(empIdsOf(r)).toContain(EMP_B1);
    expect(dmlCount()).toBe(0);
  });

  test('13b UA 查 A1 名单：200，本单位员工在名单内', async () => {
    currentUser = UA;
    primePool();
    const r = await request(app).get(untrainedPath(EMP_A1, M12));
    expect(r.status).toBe(200);
    expect(r.body.code).toBe(0);
    expect(empIdsOf(r)).toContain(EMP_A1);
  });

  test('13c UA 猜测 B1 培训人 ID → 403，零泄露', async () => {
    currentUser = UA;
    primePool();
    const r = await request(app).get(untrainedPath(EMP_B1, M12));
    expect(r.status).toBe(403);
    expect(r.body.data).toBeNull();
    expect(r.text).not.toContain('B1-本单位未培训');
    expect(sqlMatching(UNTRAINED_RE)).toHaveLength(0);
    expect(dmlCount()).toBe(0);
  });

  test('13d UB 猜测 A1 培训人 ID → 403，零泄露', async () => {
    currentUser = UB;
    primePool();
    const r = await request(app).get(untrainedPath(EMP_A1, M12));
    expect(r.status).toBe(403);
    expect(r.body.data).toBeNull();
    expect(r.text).not.toContain('A1-未培训');
    expect(dmlCount()).toBe(0);
  });

  test('13e 关联记录跨组织：A1 名单内 B1/B2 员工不得返回（零泄露）', async () => {
    currentUser = UA;
    primePool();
    const r = await request(app).get(untrainedPath(EMP_A1, M12));
    expect(r.status).toBe(200);
    expect(empIdsOf(r)).not.toContain(EMP_B1);
    expect(empIdsOf(r)).not.toContain(EMP_B2);
    expect(r.text).not.toContain('跨组织');
    expect(idsOf(r)).not.toContain(302);
    expect(idsOf(r)).not.toContain(303);
    expectUntrainedScopeSql(); // 杜绝「SQL 未过滤但结果恰好为空」的假通过
  });

  test('13f 统计：total 必须等于过滤后名单长度（=1，不是 3）', async () => {
    currentUser = UA;
    primePool();
    const r = await request(app).get(untrainedPath(EMP_A1, M12));
    expect(r.body.data.list).toHaveLength(1);
    expect(r.body.data.total).toBe(1); // 基线=3：B1/B2 跨组织行被计入
    expect(r.body.data.month).toBe('2026-12');
    expectUntrainedScopeSql();
  });

  test('13g 分页与伪造查询参数不能绕过组织过滤', async () => {
    currentUser = UA;
    primePool();
    const r = await request(app).get(untrainedPath(EMP_A1, '?month=2026-12&page=1&pageSize=1&dept_id=7&employee_id=6706'));
    expect(r.status).toBe(200);
    expect(empIdsOf(r)).not.toContain(EMP_B1);
    expect(empIdsOf(r)).not.toContain(EMP_B2);
    expect(r.body.data.total).toBe(r.body.data.list.length);
    expect(r.text).not.toContain('跨组织');
    expectUntrainedScopeSql();
  });

  test('13h 换月份不能绕过：2026-11 的 B1 跨组织行不得返回', async () => {
    currentUser = UA;
    primePool();
    const r = await request(app).get(untrainedPath(EMP_A1, M11));
    expect(r.status).toBe(200);
    expect(empIdsOf(r)).not.toContain(EMP_B1);
    expect(idsOf(r)).toEqual([]); // 11 月 A1 名下仅有跨组织行 → 修复后应为空
    expect(r.body.data.total).toBe(0);
    expectUntrainedScopeSql();
  });

  test('13i 该接口本身不支持导出：不虚构 /export 路由', async () => {
    currentUser = UA;
    primePool();
    const r = await request(app).get(`${untrainedPath(EMP_A1)}/export${M12}`);
    expect(r.status).toBe(404);
    expect(r.body.data).toBeNull();
    const src = fs.readFileSync(path.join(__dirname, '../routes/training/main.js'), 'utf8');
    expect(src).not.toMatch(/untrained\/export/);
    expect(dmlCount()).toBe(0);
  });
});

// ============================================================
// 14/15. 越权零业务写入 / 数据库最终状态 / 审计语义
// ============================================================
describe('14-15 零写入、数据库状态与可审计拒绝', () => {
  test('14 越权读取全路径：DML=0、DDL=0、mock 数据集与初始完全一致', async () => {
    const beforeRecords = JSON.stringify(TRAINING_RECORDS);
    const beforeLogs = JSON.stringify(UNTRAINED_LOGS);

    const attempts = [
      [UA, recordsPath(EMP_B1, M12)],
      [UB, recordsPath(EMP_A1, M12)],
      [UA, untrainedPath(EMP_B1, M12)],
      [UB, untrainedPath(EMP_A1, M12)],
      [NO_ORG, recordsPath(EMP_A1, M12)],
      [INCOMPLETE, untrainedPath(EMP_A1, M12)],
    ];
    for (const [user, url] of attempts) {
      currentUser = user;
      primePool();
      const r = await request(app).get(url);
      expect(r.status).toBe(403);
      expect(dmlCount()).toBe(0);
      expect(ddlCount()).toBe(0);
    }

    expect(JSON.stringify(TRAINING_RECORDS)).toBe(beforeRecords);
    expect(JSON.stringify(UNTRAINED_LOGS)).toBe(beforeLogs);
  });

  test('15 拒绝响应带可审计的 fail-closed 语义（403 + success=false + data=null）', async () => {
    currentUser = UA;
    primePool();
    const r = await request(app).get(recordsPath(EMP_B1, M12));
    expect(r.status).toBe(403);
    expect(r.body.success).toBe(false);
    expect(r.body.data).toBeNull();
    expect(String(r.body.message)).toMatch(/无权|拒绝|fail-closed|组织/);
    // GET 只读：不得产生任何写入型审计补偿动作
    expect(dmlCount()).toBe(0);
  });
});
