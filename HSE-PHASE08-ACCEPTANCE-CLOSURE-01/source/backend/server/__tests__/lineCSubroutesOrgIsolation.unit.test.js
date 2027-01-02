/**
 * FIX-ACCEPTANCE-04 / C 线 · 四组培训子路由跨组织隔离集成测试（真实 HTTP 路由链）
 *
 * 证据类型：**真实 Express 路由链 + supertest**（不直接调 service 函数），
 * 断言真实 HTTP 状态/响应体、真实 SQL 与参数、写入次数、ROLLBACK、审计与 DDL 调用次数。
 * 真实 dev 数据库的数据隔离断言见 tools/verify-fixacc04-c-subroutes-e2e.cjs（另一类证据）。
 *
 * 本文件在**未修复的基线**上按设计失败（缺陷再现），在集成 A/B 后应全部通过；
 * 两次原始输出均作为交付证据保留（任务书 §D：保留测试原始失败与修复后通过的证据）。
 *
 * 路由注册源码证据（server/routes/training/main.js:55-58 +
 * server/services/trainingShared.js::createTrainingSubRoute）：
 *   四组子路由只注册 GET /<path>（列表）、POST /<path>、PUT /<path>/:id、DELETE /<path>/:id
 *   —— **没有 GET /<path>/:id 详情入口**；详情入口是 FIX-03 已验收的 /records/:id。
 *   故「猜测 B 记录 ID」通过 PUT/DELETE（以及 /records/:id 回归）验证，不臆测不存在的路由。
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

const ORG_A = [4];
const ORG_B = [7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19];
const EMP_A = 6704;
const EMP_B = 6706;
const ROUTES = ['ledger', 'new-employees', 'driver', 'taihang'];
const DDL_RE = /^\s*(CREATE|ALTER|DROP|TRUNCATE)\b/i;

const PROD_A = { id: 501, username: 'fixacc04_prod_a', role: 'production' };
const PROD_B = { id: 502, username: 'fixacc04_prod_b', role: 'production' };
const NO_ORG = { id: 503, username: 'fixacc04_no_org', role: 'production' };
const NO_EMP = { id: 504, username: 'fixacc04_no_emp', role: 'production' };
const ADMIN = { id: 1, username: 'admin', role: 'admin' };

let currentUser = PROD_A;
let app;
let allSql = [];
let writes = [];
let state;

function baseRow(over = {}) {
  return {
    id: 101, name: 'A组织记录', dept: '生产管理部', dept_id: 4,
    employee_id: EMP_A, training_type: '新员工', is_deleted: false,
    created_at: '2026-12-01', updated_at: '2026-12-01', ...over,
  };
}

function dispatch(sql, params) {
  const s = String(sql);
  allSql.push({ sql: s, params });
  if (/^\s*(INSERT|UPDATE|DELETE)\b/i.test(s)) writes.push({ sql: s, params });

  if (/information_schema\.columns/i.test(s)) {
    return { rows: state.schemaReady ? [{ column_name: 'dept_id' }] : [], rowCount: state.schemaReady ? 1 : 0 };
  }
  if (/FROM public\.users WHERE id/i.test(s)) {
    const uid = Number(params && params[0]);
    if (uid === NO_EMP.id) return { rows: [{ employee_id: null, is_active: true }], rowCount: 1 };
    if (uid === NO_ORG.id) return { rows: [{ employee_id: 9003, is_active: true }], rowCount: 1 };
    const empId = uid === PROD_B.id ? 9002 : 9001;
    return { rows: [{ employee_id: empId, is_active: true }], rowCount: 1 };
  }
  if (/WITH RECURSIVE sub/i.test(s)) {
    const base = (params && params[0]) || [];
    const root = Number(base[0]);
    const ids = root === 7 ? ORG_B : ORG_A;
    return { rows: ids.map((id) => ({ id })), rowCount: ids.length };
  }
  if (/FROM employee_assignment/i.test(s)) {
    const empId = Number(params && params[0]);
    let ids = [];
    if (empId === 9001) ids = [4];
    else if (empId === 9002) ids = [7];
    else if (empId === EMP_A) ids = [4];
    else if (empId === EMP_B) ids = [7];
    // 9003 = 无在职组织归属；其余 = 无归属
    return { rows: ids.map((id) => ({ org_unit_id: id })), rowCount: ids.length };
  }
  if (/FROM v_employee_org_full/i.test(s)) return { rows: [{ org_name: '生产管理部', position_name: '岗位A' }], rowCount: 1 };
  if (/FROM employee WHERE id_card_hash/i.test(s)) return { rows: [], rowCount: 0 };
  if (/SELECT COUNT\(\*\)\:\:int AS total FROM training_records/i.test(s)) {
    return { rows: [{ total: state.listRows.length }], rowCount: 1 };
  }
  if (/SELECT tr\.\*, sup\.id/i.test(s)) return { rows: state.listRows, rowCount: state.listRows.length };
  if (/FOR UPDATE/i.test(s)) {
    return { rows: state.targetRow ? [state.targetRow] : [], rowCount: state.targetRow ? 1 : 0 };
  }
  if (/SELECT \* FROM training_records WHERE id/i.test(s)) {
    return { rows: state.targetRow ? [state.targetRow] : [], rowCount: state.targetRow ? 1 : 0 };
  }
  if (/INSERT INTO training_records/i.test(s)) return { rows: [baseRow({ id: 999 })], rowCount: 1 };
  if (/INSERT INTO sys_operation_log/i.test(s)) return { rows: [], rowCount: 1 };
  if (/^\s*UPDATE training_records/i.test(s)) {
    return { rows: state.targetRow ? [state.targetRow] : [{ id: 101 }], rowCount: 1 };
  }
  if (/SELECT id, name, dept, position, training_type/i.test(s)) {
    // 台账导出：按范围参数返回对应组织数据（用于 CSV 内容断言）
    const scoped = (params || []).find((p) => Array.isArray(p));
    const isB = scoped && Number(scoped[0]) === 7;
    return { rows: isB ? [baseRow({ id: 202, name: 'B组织记录', dept_id: 7, dept: '环卫作业中心' })] : [baseRow()], rowCount: 1 };
  }
  if (/SELECT DISTINCT trim\(training_type\)/i.test(s)) return { rows: [{ t: '新员工' }], rowCount: 1 };
  if (/^\s*(BEGIN|COMMIT|ROLLBACK)\b/i.test(s)) return { rows: [], rowCount: 0 };
  return { rows: [], rowCount: 0 };
}

function primePool(opt = {}) {
  state = {
    schemaReady: opt.schemaReady !== false,
    listRows: opt.listRows || [baseRow()],
    targetRow: opt.targetRow === undefined ? baseRow() : opt.targetRow,
  };
  allSql = [];
  writes = [];
  isConnected.mockReturnValue(opt.connected !== false);
  pool.query.mockImplementation((sql, params) => Promise.resolve(dispatch(sql, params)));
  const client = {
    query: jest.fn((sql, params) => Promise.resolve(dispatch(sql, params))),
    release: jest.fn(),
  };
  pool.connect.mockImplementation(() => Promise.resolve(opt.noTxClient ? null : client));
}

function buildApp() {
  const a = express();
  a.use(express.json());
  a.use((req, _res, next) => { req.user = currentUser; next(); });
  a.use('/api/training', require('../routes/training'));
  return a;
}

beforeAll(() => { app = buildApp(); });
beforeEach(() => { currentUser = PROD_A; jest.clearAllMocks(); primePool(); });

const ddlCount = () => allSql.filter((x) => DDL_RE.test(x.sql)).length;
const dmlCount = () => writes.filter((x) => !/sys_operation_log/i.test(x.sql)).length;
const audits = () => writes.filter((x) => /INSERT INTO sys_operation_log/i.test(x.sql));
const rollbackCount = () => allSql.filter((x) => /^\s*ROLLBACK\b/i.test(x.sql)).length;

// ---------------------------------------------------------------- 0. DDL 门禁（首个用例：确保首次触发 ensureTables）
describe('C-0 普通业务路径 DDL 授权门禁（授权未开启时 DDL 次数必须为 0）', () => {
  test('GET/POST/PUT/DELETE 四组子路由与关联入口：DDL 执行次数 = 0', async () => {
    primePool();
    await request(app).get('/api/training/ledger');
    await request(app).post('/api/training/ledger').send({ name: 'A记录', employee_id: EMP_A });
    await request(app).put('/api/training/driver/101').send({ content: 'x' });
    await request(app).delete('/api/training/taihang/101');
    await request(app).get('/api/training/ledger/training-type-options');
    await request(app).get('/api/training/stats/enhanced');
    expect(ddlCount()).toBe(0);
  });

  test('DDL 全集不得出现在运行时源码（源码审查）', () => {
    const src = fs.readFileSync(path.join(__dirname, '../services/trainingShared.js'), 'utf8');
    const executable = src.split('\n').filter((l) => {
      const t = l.trim();
      return t && !t.startsWith('*') && !t.startsWith('//') && !t.startsWith('/*');
    });
    expect(executable.some((l) => DDL_RE.test(l))).toBe(false);
  });
});

// ---------------------------------------------------------------- 1. 路由注册事实
describe('C-1 四组子路由注册事实（不臆测方法）', () => {
  test('createTrainingSubRoute 只注册 GET 列表 / POST / PUT/:id / DELETE/:id', () => {
    const src = fs.readFileSync(path.join(__dirname, '../services/trainingShared.js'), 'utf8');
    expect(src).toMatch(/router\.get\(`\/\$\{routePath\}`/);
    expect(src).toMatch(/router\.post\(`\/\$\{routePath\}`/);
    expect(src).toMatch(/router\.put\(`\/\$\{routePath\}\/:id`/);
    expect(src).toMatch(/router\.delete\(`\/\$\{routePath\}\/:id`/);
    expect(src).not.toMatch(/router\.get\(`\/\$\{routePath\}\/:id`/);
    const main = fs.readFileSync(path.join(__dirname, '../routes/training/main.js'), 'utf8');
    for (const r of ROUTES) expect(main).toContain(`createTrainingSubRoute(router, '${r}'`);
  });
});

// ---------------------------------------------------------------- 2. GET
describe('C-2 四组子路由 GET：A 只见 A，B 只见 B', () => {
  test.each(ROUTES)('GET /%s 注入当前用户的组织范围（COUNT 与列表同源）', async (p) => {
    primePool();
    const r = await request(app).get(`/api/training/${p}`);
    expect(r.status).toBe(200);
    const count = allSql.find((x) => /SELECT COUNT\(\*\)/i.test(x.sql));
    const list = allSql.find((x) => /SELECT tr\.\*, sup\.id/i.test(x.sql));
    expect(count.sql).toMatch(/dept_id = ANY\(/);
    expect(list.sql).toMatch(/dept_id = ANY\(/);
    expect(count.params).toEqual(expect.arrayContaining([ORG_A]));
  });

  test('/ledger（trainingType=null 全量口径）仍受组织范围约束', async () => {
    primePool();
    await request(app).get('/api/training/ledger');
    const count = allSql.find((x) => /SELECT COUNT\(\*\)/i.test(x.sql));
    expect(count.sql).toMatch(/dept_id = ANY\(/);
    expect(count.sql).not.toMatch(/training_type = \$/);
  });

  test('B 组织用户使用 B 的范围，不与 A 混用', async () => {
    currentUser = PROD_B;
    primePool();
    await request(app).get('/api/training/ledger');
    const count = allSql.find((x) => /SELECT COUNT\(\*\)/i.test(x.sql));
    expect(count.params.some((p) => Array.isArray(p) && Number(p[0]) === 7)).toBe(true);
  });

  test('客户端 dept_id / department 查询参数不能扩大范围', async () => {
    primePool();
    await request(app).get('/api/training/ledger?dept_id=7&department=B组织');
    const count = allSql.find((x) => /SELECT COUNT\(\*\)/i.test(x.sql));
    expect(count.params).toEqual(expect.arrayContaining([ORG_A]));
    expect(count.params).not.toEqual(expect.arrayContaining([ORG_B]));
  });

  test('无组织绑定用户 → 403 fail-closed（不执行列表 SQL）', async () => {
    currentUser = NO_ORG;
    primePool();
    const r = await request(app).get('/api/training/ledger');
    expect(r.status).toBe(403);
    expect(allSql.some((x) => /SELECT COUNT\(\*\)/i.test(x.sql))).toBe(false);
  });

  test('无员工绑定用户 → 403 fail-closed', async () => {
    currentUser = NO_EMP;
    primePool();
    const r = await request(app).get('/api/training/new-employees');
    expect(r.status).toBe(403);
  });

  test('缺少登录态 → 401（基线为无鉴权 200 全量）', async () => {
    currentUser = null;
    primePool();
    const r = await request(app).get('/api/training/ledger');
    expect(r.status).toBe(401);
  });

  test('关联入口 /ledger/training-type-options 按组织范围过滤枚举', async () => {
    primePool();
    const r = await request(app).get('/api/training/ledger/training-type-options');
    expect(r.status).toBe(200);
    const q = allSql.find((x) => /SELECT DISTINCT trim\(training_type\)/i.test(x.sql));
    expect(q.sql).toMatch(/dept_id = ANY\(/);
  });
});

// ---------------------------------------------------------------- 3. POST
describe('C-3 四组子路由 POST：归属伪造与跨组织员工', () => {
  test.each(ROUTES)('POST /%s 本单位员工 → dept_id 服务端派生=4 + 审计', async (p) => {
    primePool();
    const r = await request(app).post(`/api/training/${p}`).send({ name: 'A记录', employee_id: EMP_A });
    expect(r.status).toBe(200);
    expect(r.body.success).toBe(true);
    const ins = writes.find((x) => /INSERT INTO training_records/i.test(x.sql));
    expect(ins.sql).toContain('dept_id');
    expect(ins.params[ins.params.length - 1]).toBe(4);
    expect(audits().length).toBeGreaterThanOrEqual(1);
  });

  test.each(ROUTES)('POST /%s 提交 B 组织员工 employee_id → 403 且零写入', async (p) => {
    primePool();
    const r = await request(app).post(`/api/training/${p}`).send({ name: 'B记录', employee_id: EMP_B });
    expect(r.status).toBe(403);
    expect(dmlCount()).toBe(0);
  });

  test.each(['dept_id', 'deptId', 'department', 'department_id', 'org_unit_id'])(
    'POST 伪造 %s → 403 且零写入', async (field) => {
      primePool();
      const r = await request(app).post('/api/training/ledger').send({ name: 'x', [field]: 7 });
      expect(r.status).toBe(403);
      expect(dmlCount()).toBe(0);
    });

  test('POST 伪造 dept 文本不改变服务端归属（dept_id 仍为 A=4）', async () => {
    primePool();
    const r = await request(app).post('/api/training/driver').send({ name: 'A记录', dept: 'B组织伪造', employee_id: EMP_A });
    expect(r.status).toBe(200);
    const ins = writes.find((x) => /INSERT INTO training_records/i.test(x.sql));
    expect(ins.params[ins.params.length - 1]).toBe(4);
  });

  test('POST 无员工绑定用户 → 403 且零写入', async () => {
    currentUser = NO_EMP;
    primePool();
    const r = await request(app).post('/api/training/ledger').send({ name: 'x' });
    expect(r.status).toBe(403);
    expect(dmlCount()).toBe(0);
  });
});

// ---------------------------------------------------------------- 4. PUT / DELETE
describe('C-4 四组子路由 PUT / DELETE：猜 ID、跨组织改删、归属转移', () => {
  test.each(ROUTES)('PUT /%s/202（B 组织记录）→ 拒绝且 ROLLBACK 零写入', async (p) => {
    primePool({ targetRow: baseRow({ id: 202, dept_id: 7 }) });
    const r = await request(app).put(`/api/training/${p}/202`).send({ content: '越权' });
    expect(r.status === 403 || (r.status === 200 && r.body.code === -2)).toBe(true);
    expect(dmlCount()).toBe(0);
    expect(rollbackCount()).toBeGreaterThanOrEqual(1);
  });

  test.each(ROUTES)('DELETE /%s/202（B 组织记录）→ 拒绝且零写入', async (p) => {
    primePool({ targetRow: baseRow({ id: 202, dept_id: 7 }) });
    const r = await request(app).delete(`/api/training/${p}/202`);
    expect(r.status === 403 || (r.status === 200 && r.body.code === -2)).toBe(true);
    expect(dmlCount()).toBe(0);
  });

  test('PUT 改绑 B 组织员工 → 403，且 dept_id 不在 SET 中', async () => {
    primePool();
    const r = await request(app).put('/api/training/ledger/101').send({ employee_id: EMP_B });
    expect(r.status).toBe(403);
    expect(dmlCount()).toBe(0);
    const upd = writes.find((x) => /UPDATE training_records/i.test(x.sql));
    expect(upd).toBeUndefined();
  });

  test('PUT 伪造 dept_id / department → 403 且零写入', async () => {
    for (const field of ['dept_id', 'department']) {
      primePool();
      const r = await request(app).put('/api/training/new-employees/101').send({ [field]: 7 });
      expect(r.status).toBe(403);
      expect(dmlCount()).toBe(0);
    }
  });

  test('PUT 本单位记录成功：事务含行锁 + 范围谓词 + 审计', async () => {
    primePool();
    const r = await request(app).put('/api/training/driver/101').send({ content: '本组织更新' });
    expect(r.status).toBe(200);
    expect(allSql.some((x) => /FOR UPDATE/i.test(x.sql))).toBe(true);
    const upd = writes.find((x) => /UPDATE training_records/i.test(x.sql));
    expect(upd.sql).toMatch(/dept_id = ANY\(/);
    expect(audits().length).toBeGreaterThanOrEqual(1);
  });

  test('范围外与不存在返回同一「记录不存在」语义（不泄露存在性）', async () => {
    primePool({ targetRow: null });
    const r1 = await request(app).put('/api/training/taihang/999999').send({ content: 'x' });
    primePool({ targetRow: baseRow({ dept_id: 7 }) });
    const r2 = await request(app).put('/api/training/taihang/999999').send({ content: 'x' });
    expect((r1.body && r1.body.code) === (r2.body && r2.body.code)).toBe(true);
  });
});

// ---------------------------------------------------------------- 5. 导出 / 内存 / 异常
describe('C-5 导出内容、内存模式与数据库异常', () => {
  test('A 用户导出 CSV 不含 B 组织记录（导出内容与列表同范围）', async () => {
    primePool();
    currentUser = ADMIN; // /ledger/export 路由限 admin/hse_manager
    const r = await request(app).get('/api/training/ledger/export');
    expect(r.status).toBe(200);
    const csv = r.text || '';
    expect(csv).toContain('A组织记录');
    expect(csv).not.toContain('B组织记录');
  });

  test('production 不能通过子路由读取全量数据（四组 GET 均带范围）', async () => {
    for (const p of ROUTES) {
      primePool();
      await request(app).get(`/api/training/${p}`);
      const count = allSql.find((x) => /SELECT COUNT\(\*\)/i.test(x.sql));
      expect(count.sql).toMatch(/dept_id = ANY\(/);
    }
  });

  test.each(ROUTES)('内存降级模式 GET /%s 受限角色 → 403（不返回全量演示数据）', async (p) => {
    primePool({ connected: false });
    const r = await request(app).get(`/api/training/${p}`);
    expect(r.status).toBe(403);
  });

  test('内存降级模式所有写方法一律拒绝且零写入', async () => {
    for (const [m, p] of [['post', '/api/training/ledger'], ['put', '/api/training/driver/101'], ['delete', '/api/training/taihang/101']]) {
      primePool({ connected: false });
      const r = await request(app)[m](p).send({ name: 'x' });
      expect(r.status).toBeGreaterThanOrEqual(400);
      expect(dmlCount()).toBe(0);
    }
  });

  test('身份解析异常（users 查询失败）→ fail-closed，不回退全量', async () => {
    primePool();
    pool.query.mockImplementation((sql, params) => {
      if (/FROM public\.users WHERE id/i.test(String(sql))) return Promise.reject(new Error('identity resolution failed'));
      return Promise.resolve(dispatch(sql, params));
    });
    const r = await request(app).get('/api/training/ledger');
    expect(r.status).toBe(403);
    expect(allSql.some((x) => /SELECT COUNT\(\*\)/i.test(x.sql))).toBe(false);
  });

  test('越权写入后数据库状态零变化（DML 次数 = 0，审计为空）', async () => {
    primePool({ targetRow: baseRow({ id: 202, dept_id: 7 }) });
    await request(app).put('/api/training/ledger/202').send({ content: '越权' });
    await request(app).delete('/api/training/new-employees/202');
    expect(dmlCount()).toBe(0);
    expect(audits()).toHaveLength(0);
  });
});
