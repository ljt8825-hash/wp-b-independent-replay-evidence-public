/**
 * FIX-ACCEPTANCE-04 / A 线 · 培训四组子路由组织隔离单测
 *
 * 覆盖 createTrainingSubRoute() 生成的 /ledger、/new-employees、/driver、/taihang
 * 的 GET / POST / PUT / DELETE：
 *   1. GET 组织范围：COUNT 与列表 SQL 共用同一 dept_id 范围条件（/ledger 全量口径同样收敛）；
 *   2. 四组路由 × 四方法均使用统一身份链，不做部门名称模糊匹配；
 *   3. 详情/编辑/删除范围外记录统一 -2（不泄露存在性），事务 ROLLBACK、零写入；
 *   4. 创建/更新伪造 dept_id / department / B 组织 employee_id → 403；
 *   5. dept_id 由服务端派生写入，dept 文本对受限角色不生效；
 *   6. 无登录态 / 身份解析失败 / 内存降级 / DB 异常 → fail-closed，不回退全量数据；
 *   7. 写操作与 sys_operation_log 审计在同一事务。
 *
 * 断言对象：真实 HTTP 状态、真实 SQL 与参数、写入次数、ROLLBACK 次数（非仅 HTTP 200）。
 */
jest.mock('../config/db', () => ({
  __esModule: true,
  pool: { query: jest.fn(), connect: jest.fn() },
  isConnected: jest.fn(() => true),
  testConnection: jest.fn(),
}));

const express = require('express');
const request = require('supertest');
const { pool, isConnected } = require('../config/db');

const ORG_A = [10, 11, 12];
const ORG_B = [20, 21];
const USER_EMPLOYEE_ID = 9001;
const EMP_A = 7001;
const EMP_B = 8001;

const PROD_A = { id: 501, username: 'prod_a', role: 'production' };
const PROD_B = { id: 502, username: 'prod_b', role: 'production' };
const ADMIN = { id: 1, username: 'admin', role: 'admin' };
const ROUTES = ['ledger', 'new-employees', 'driver', 'taihang'];

let currentUser = ADMIN;
let app;
let sqlLog = [];
let writes = [];
let clientQueries = [];
let state;

function rowOf(overrides = {}) {
  return {
    id: 101, name: 'A组织学员', dept: 'A组织', training_type: '新员工',
    dept_id: 10, employee_id: EMP_A, is_deleted: false,
    created_at: new Date('2026-12-01T00:00:00Z'), updated_at: new Date('2026-12-01T00:00:00Z'),
    ...overrides,
  };
}

function dispatch(sql, params, viaClient) {
  const s = String(sql);
  const entry = { sql: s, params, viaClient };
  sqlLog.push(entry);
  if (viaClient) clientQueries.push(entry);
  const isDdl = /^\s*(CREATE|ALTER|DROP)\b/i.test(s);
  if (/^\s*(INSERT|UPDATE|DELETE)\b/i.test(s)) writes.push(entry);

  if (/information_schema\.columns/i.test(s)) {
    return { rows: [{ column_name: 'dept_id' }, { column_name: 'employee_id' }], rowCount: 2 };
  }
  if (/FROM public\.users WHERE id/i.test(s)) {
    return { rows: state.bound ? [{ employee_id: USER_EMPLOYEE_ID, is_active: true }] : [], rowCount: state.bound ? 1 : 0 };
  }
  if (/WITH RECURSIVE sub/i.test(s)) {
    return { rows: state.orgUnitIds.map((id) => ({ id })), rowCount: state.orgUnitIds.length };
  }
  if (/FROM employee_assignment/i.test(s)) {
    const empId = Number(params && params[0]);
    let ids = null;
    if (empId === USER_EMPLOYEE_ID) ids = state.bound ? [state.orgUnitIds[0]] : [];
    else if (state.empOrgMap[empId] !== undefined) ids = state.empOrgMap[empId];
    else ids = [];
    return { rows: ids.map((id) => ({ org_unit_id: id })), rowCount: ids.length };
  }
  if (/FROM v_employee_org_full\s+WHERE name = \$1/i.test(s)) return { rows: [], rowCount: 0 };
  if (/FROM v_employee_org_full WHERE employee_id/i.test(s)) {
    return { rows: state.orgName ? [{ org_name: state.orgName, position_name: '岗位A' }] : [], rowCount: state.orgName ? 1 : 0 };
  }
  if (/FROM employee WHERE id_card_hash/i.test(s) || /SELECT id, name FROM employee WHERE/i.test(s)) {
    return { rows: [], rowCount: 0 };
  }
  if (/SELECT COUNT\(\*\)\:\:int AS total FROM training_records/i.test(s)) {
    return { rows: [{ total: state.listRows.length }], rowCount: 1 };
  }
  if (/SELECT tr\.\*, sup\.id/i.test(s)) return { rows: state.listRows, rowCount: state.listRows.length };
  if (/FOR UPDATE/i.test(s)) {
    return { rows: state.targetRow ? [state.targetRow] : [], rowCount: state.targetRow ? 1 : 0 };
  }
  if (/INSERT INTO training_records/i.test(s)) {
    return { rows: [rowOf({ id: 999, dept_id: state.insertDeptId })], rowCount: 1 };
  }
  if (/INSERT INTO sys_operation_log/i.test(s)) return { rows: [], rowCount: 1 };
  if (/^\s*UPDATE training_records/i.test(s)) {
    return { rows: state.targetRow ? [state.targetRow] : [{ id: 101 }], rowCount: 1 };
  }
  if (/^\s*(BEGIN|COMMIT|ROLLBACK)\b/i.test(s)) return { rows: [], rowCount: 0 };
  if (isDdl) return { rows: [], rowCount: 0 };
  return { rows: [], rowCount: 0 };
}

function primePool(opt = {}) {
  state = {
    bound: opt.bound !== false,
    orgUnitIds: opt.orgUnitIds || ORG_A,
    empOrgMap: opt.empOrgMap || { [EMP_A]: [10], [EMP_B]: [20] },
    listRows: opt.listRows || [],
    targetRow: opt.targetRow === undefined ? rowOf() : opt.targetRow,
    orgName: opt.orgName || null,
    insertDeptId: opt.insertDeptId === undefined ? 10 : opt.insertDeptId,
  };
  sqlLog = [];
  writes = [];
  clientQueries = [];
  isConnected.mockReturnValue(opt.connected !== false);
  pool.query.mockImplementation((sql, params) => Promise.resolve(dispatch(sql, params, false)));
  const client = {
    query: jest.fn((sql, params) => {
      if (opt.queryFailure && /FOR UPDATE/i.test(String(sql))) {
        return Promise.reject(new Error('simulated DB query failure'));
      }
      return Promise.resolve(dispatch(sql, params, true));
    }),
    release: jest.fn(),
  };
  pool.connect.mockImplementation(() => (opt.noTxClient ? Promise.resolve(null) : Promise.resolve(client)));
  return client;
}

function buildApp() {
  const a = express();
  a.use(express.json());
  a.use((req, _res, next) => { req.user = currentUser; next(); });
  a.use('/api/training', require('../routes/training'));
  return a;
}

beforeAll(() => { app = buildApp(); });
beforeEach(() => {
  currentUser = PROD_A;
  jest.clearAllMocks();
  primePool();
});

const scopedSqls = () => sqlLog.filter((x) => /dept_id = ANY\(/i.test(x.sql));
const dmlSqls = () => writes.filter((x) => !/sys_operation_log/i.test(x.sql));
const rollbacks = () => sqlLog.filter((x) => /^\s*ROLLBACK\b/i.test(x.sql));
const audits = () => writes.filter((x) => /INSERT INTO sys_operation_log/i.test(x.sql));

// ---------------------------------------------------------------- 1. GET 范围
describe('GET 四组子路由：统一组织范围（COUNT 与列表同源）', () => {
  test.each(ROUTES)('GET /%s 对受限角色注入 dept_id 范围', async (path) => {
    primePool({ listRows: [rowOf()] });
    const res = await request(app).get(`/api/training/${path}`);
    expect(res.status).toBe(200);
    const count = sqlLog.find((x) => /SELECT COUNT\(\*\)/i.test(x.sql));
    const list = sqlLog.find((x) => /SELECT tr\.\*, sup\.id/i.test(x.sql));
    expect(count.sql).toMatch(/dept_id = ANY\(\$\d+::bigint\[\]\)/);
    expect(list.sql).toMatch(/dept_id = ANY\(\$\d+::bigint\[\]\)/);
    expect(count.params).toEqual(expect.arrayContaining([ORG_A]));
    expect(list.params).toEqual(expect.arrayContaining([ORG_A]));
  });

  test('/ledger 的 trainingType=null 全量口径同样受组织范围约束', async () => {
    primePool({ listRows: [] });
    await request(app).get('/api/training/ledger');
    const count = sqlLog.find((x) => /SELECT COUNT\(\*\)/i.test(x.sql));
    expect(count.sql).toContain('tr.is_deleted = false');
    expect(count.sql).toMatch(/dept_id = ANY\(/);
    expect(count.sql).not.toMatch(/training_type = \$/);
  });

  test('COUNT 与列表使用完全相同的范围参数（口径不分叉）', async () => {
    primePool({ listRows: [rowOf()] });
    await request(app).get('/api/training/driver?keyword=安全&result=合格');
    const count = sqlLog.find((x) => /SELECT COUNT\(\*\)/i.test(x.sql));
    const list = sqlLog.find((x) => /SELECT tr\.\*, sup\.id/i.test(x.sql));
    const countScope = count.params.find((p) => Array.isArray(p));
    const listScope = list.params.find((p) => Array.isArray(p));
    expect(countScope).toEqual(ORG_A);
    expect(listScope).toEqual(ORG_A);
  });

  test('A 组织用户返回 A 组织记录，不含 B 组织记录（SQL 层过滤）', async () => {
    primePool({ listRows: [rowOf({ id: 101, dept_id: 10 })] });
    const res = await request(app).get('/api/training/new-employees');
    expect(res.status).toBe(200);
    expect(res.body.data.list).toHaveLength(1);
    expect(res.body.data.list[0].id).toBe(101);
    expect(scopedSqls().length).toBeGreaterThanOrEqual(2);
  });

  test('B 组织用户使用自己的组织范围，不与 A 混用', async () => {
    currentUser = PROD_B;
    primePool({ orgUnitIds: ORG_B, listRows: [rowOf({ id: 202, dept_id: 20 })] });
    const res = await request(app).get('/api/training/taihang');
    expect(res.status).toBe(200);
    expect(sqlLog.some((x) => /dept_id = ANY\(/i.test(x.sql) && x.params.some((p) => Array.isArray(p) && p[0] === 20))).toBe(true);
  });

  test('猜测 B 组织记录 ID 不会出现在 A 用户列表（范围由服务端决定，非客户端参数）', async () => {
    primePool({ listRows: [] });
    const res = await request(app).get('/api/training/ledger?id=202&dept_id=20&department=B组织');
    expect(res.status).toBe(200);
    const count = sqlLog.find((x) => /SELECT COUNT\(\*\)/i.test(x.sql));
    expect(count.params).toEqual(expect.arrayContaining([ORG_A]));
    expect(count.params).not.toEqual(expect.arrayContaining([ORG_B]));
  });
});

// ---------------------------------------------------------------- 2. POST
describe('POST 四组子路由：服务端归属派生与伪造拒绝', () => {
  test.each(ROUTES)('POST /%s 写入服务端派生的 dept_id，不取客户端值', async (path) => {
    primePool({ orgName: 'A组织' });
    const res = await request(app).post(`/api/training/${path}`).send({ name: 'A学员', employee_id: EMP_A, training_date: '2026-12-01' });
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    const ins = writes.find((x) => /INSERT INTO training_records/i.test(x.sql));
    expect(ins).toBeTruthy();
    expect(ins.sql).toContain('dept_id');
    expect(ins.params[18]).toBe(10);
    expect(audits()).toHaveLength(1);
  });

  test.each(['dept_id', 'deptId', 'department', 'department_id', 'org_unit_id'])(
    'POST 伪造归属字段 %s → 403 且零写入', async (field) => {
      primePool();
      const res = await request(app).post('/api/training/ledger')
        .send({ name: 'x', [field]: 20, training_date: '2026-12-01' });
      expect(res.status).toBe(403);
      expect(dmlSqls()).toHaveLength(0);
      expect(audits()).toHaveLength(0);
    });

  test('POST 提交 B 组织员工 employee_id → 403 且零写入', async () => {
    primePool();
    const res = await request(app).post('/api/training/new-employees')
      .send({ name: 'B学员', employee_id: EMP_B, training_date: '2026-12-01' });
    expect(res.status).toBe(403);
    expect(res.body.message).toMatch(/无权|fail-closed/);
    expect(dmlSqls()).toHaveLength(0);
  });

  test('POST 提交无组织归属员工 → 403 fail-closed', async () => {
    primePool({ empOrgMap: { [EMP_A]: [10], [EMP_B]: [20], 9999: [] } });
    const res = await request(app).post('/api/training/driver')
      .send({ name: '无归属', employee_id: 9999 });
    expect(res.status).toBe(403);
    expect(dmlSqls()).toHaveLength(0);
  });

  test('POST 伪造 dept 文本不生效（受限角色由服务端主数据派生）', async () => {
    primePool({ orgName: 'A组织主数据' });
    const res = await request(app).post('/api/training/taihang')
      .send({ name: 'A学员', dept: 'B组织伪造', employee_id: EMP_A });
    expect(res.status).toBe(200);
    const ins = writes.find((x) => /INSERT INTO training_records/i.test(x.sql));
    expect(ins.params[3]).toBe('A组织主数据');
    expect(ins.params[18]).toBe(10);
  });

  test('POST 缺少登录态 → 401 fail-closed（不进入写入）', async () => {
    currentUser = null;
    primePool();
    const res = await request(app).post('/api/training/ledger').send({ name: 'x' });
    expect(res.status).toBe(401);
    expect(dmlSqls()).toHaveLength(0);
  });
});

// ---------------------------------------------------------------- 3. PUT
describe('PUT 四组子路由：锁定归属、禁止跨组织转移与改绑', () => {
  test.each(ROUTES)('PUT /%s/101 成功时含事务、行锁、范围谓词与审计', async (path) => {
    primePool({ targetRow: rowOf() });
    const res = await request(app).put(`/api/training/${path}/101`).send({ content: '更新内容' });
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(clientQueries.some((x) => /^\s*BEGIN\b/i.test(x.sql))).toBe(true);
    expect(clientQueries.some((x) => /FOR UPDATE/i.test(x.sql))).toBe(true);
    expect(clientQueries.some((x) => /^\s*COMMIT\b/i.test(x.sql))).toBe(true);
    const upd = writes.find((x) => /UPDATE training_records/i.test(x.sql));
    expect(upd.sql).toMatch(/dept_id = ANY\(/);
    expect(upd.sql).not.toMatch(/dept_id\s*=\s*COALESCE/); // 归属列不可被请求体改写
    expect(audits()).toHaveLength(1);
  });

  test.each(ROUTES)('PUT /%s/202（B 组织记录）→ -2 且 ROLLBACK 零写入', async (path) => {
    primePool({ targetRow: rowOf({ id: 202, dept_id: 20 }) });
    const res = await request(app).put(`/api/training/${path}/202`).send({ content: '越权' });
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(false);
    expect(res.body.code).toBe(-2);
    expect(dmlSqls()).toHaveLength(0);
    expect(rollbacks().length).toBeGreaterThanOrEqual(1);
  });

  test('PUT 伪造 dept_id / department → 403 零写入', async () => {
    primePool();
    for (const field of ['dept_id', 'department']) {
      primePool();
      const res = await request(app).put('/api/training/ledger/101').send({ [field]: 20 });
      expect(res.status).toBe(403);
      expect(dmlSqls()).toHaveLength(0);
    }
  });

  test('PUT 改绑 B 组织员工 → 403 且事务 ROLLBACK', async () => {
    primePool({ targetRow: rowOf() });
    const res = await request(app).put('/api/training/driver/101').send({ employee_id: EMP_B });
    expect(res.status).toBe(403);
    expect(dmlSqls()).toHaveLength(0);
    expect(rollbacks().length).toBeGreaterThanOrEqual(1);
  });

  test('PUT 身份解析失败（无组织绑定）→ 403 且零写入', async () => {
    primePool({ bound: false, targetRow: rowOf() });
    const res = await request(app).put('/api/training/ledger/101').send({ content: 'x' });
    expect(res.status).toBe(403);
    expect(dmlSqls()).toHaveLength(0);
  });

  test('PUT 记录不存在与范围外返回同一 -2 文案（不泄露存在性）', async () => {
    primePool({ targetRow: null });
    const r1 = await request(app).put('/api/training/taihang/999').send({ content: 'x' });
    primePool({ targetRow: rowOf({ dept_id: 20 }) });
    const r2 = await request(app).put('/api/training/taihang/999').send({ content: 'x' });
    expect(r1.body).toEqual(r2.body);
  });
});

// ---------------------------------------------------------------- 4. DELETE
// 既有业务规则：子路由 DELETE 仅 admin / hse_manager（production 由 requireRole 拦截），
// 本轮不扩大任何角色权限；归属校验由统一身份链 rowInScope 执行（受限角色 fail-closed）。
describe('DELETE 四组子路由：角色门禁 + 归属校验 + 事务', () => {
  test.each(ROUTES)('DELETE /%s/101 授权角色成功，事务内含 FOR UPDATE 与审计', async (path) => {
    currentUser = ADMIN;
    primePool({ targetRow: rowOf() });
    const res = await request(app).delete(`/api/training/${path}/101`);
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(clientQueries.some((x) => /FOR UPDATE/i.test(x.sql))).toBe(true);
    expect(clientQueries.some((x) => /^\s*BEGIN\b/i.test(x.sql))).toBe(true);
    expect(dmlSqls()).toHaveLength(1);
    expect(audits()).toHaveLength(1);
  });

  test.each(ROUTES)('DELETE /%s/202：production 受限角色被拒绝且零写入', async (path) => {
    primePool({ targetRow: rowOf({ id: 202, dept_id: 20 }) });
    const res = await request(app).delete(`/api/training/${path}/202`);
    expect(res.status).toBe(403);
    expect(dmlSqls()).toHaveLength(0);
    expect(audits()).toHaveLength(0);
  });

  test('DELETE 记录不存在 → -2 且 ROLLBACK 零写入', async () => {
    currentUser = ADMIN;
    primePool({ targetRow: null });
    const res = await request(app).delete('/api/training/ledger/999999');
    expect(res.status).toBe(200);
    expect(res.body.code).toBe(-2);
    expect(dmlSqls()).toHaveLength(0);
    expect(rollbacks().length).toBeGreaterThanOrEqual(1);
  });
});

// ---------------------------------------------------------------- 6. 关联入口
describe('关联路由盘点：同类旁路修复与全局配置边界', () => {
  test('GET /ledger/training-type-options 按统一身份链过滤 training_records', async () => {
    primePool();
    const res = await request(app).get('/api/training/ledger/training-type-options');
    expect(res.status).toBe(200);
    const q = sqlLog.find((x) => /SELECT DISTINCT trim\(training_type\)/i.test(x.sql));
    expect(q).toBeTruthy();
    expect(q.sql).toMatch(/dept_id = ANY\(/);
    expect(q.params).toEqual(expect.arrayContaining([ORG_A]));
  });

  test('GET /ledger/training-type-options 身份解析失败 → 空列表 fail-closed', async () => {
    primePool({ bound: false });
    const res = await request(app).get('/api/training/ledger/training-type-options');
    expect(res.status).toBe(200);
    expect(res.body.data.list).toEqual([]);
    expect(sqlLog.some((x) => /SELECT DISTINCT trim\(training_type\)/i.test(x.sql))).toBe(false);
  });
});

// ---------------------------------------------------------------- 5. fail-closed
describe('身份 / 降级 / 异常：统一 fail-closed', () => {
  test('GET 无登录态 → 401（原实现无任何鉴权）', async () => {
    currentUser = null;
    primePool();
    const res = await request(app).get('/api/training/ledger');
    expect(res.status).toBe(401);
  });

  test('身份解析失败（未绑定员工）→ 403，且不执行任何列表 SQL', async () => {
    primePool({ bound: false });
    const res = await request(app).get('/api/training/ledger');
    expect(res.status).toBe(403);
    expect(sqlLog.some((x) => /SELECT COUNT\(\*\)/i.test(x.sql))).toBe(false);
  });

  test.each(ROUTES)('内存降级模式 GET /%s 受限角色 403（不返回全量演示数据）', async (path) => {
    primePool({ connected: false });
    const res = await request(app).get(`/api/training/${path}`);
    expect(res.status).toBe(403);
  });

  test('内存降级模式非受限角色 GET 返回空集而非全量内存数据', async () => {
    currentUser = ADMIN;
    primePool({ connected: false });
    const res = await request(app).get('/api/training/ledger');
    expect(res.status).toBe(200);
    expect(res.body.data.list).toEqual([]);
    expect(res.body.data.total).toBe(0);
  });

  test.each(['POST', 'PUT', 'DELETE'])('内存降级模式 %s 写入一律拒绝且零写入', async (method) => {
    currentUser = ADMIN;
    primePool({ connected: false });
    const r = method === 'POST'
      ? await request(app).post('/api/training/ledger').send({ name: 'x' })
      : method === 'PUT'
        ? await request(app).put('/api/training/ledger/1').send({ content: 'x' })
        : await request(app).delete('/api/training/ledger/1');
    expect(r.status).toBe(503);
    expect(dmlSqls()).toHaveLength(0);
  });

  test('DB 查询异常不回退内存全量数据，返回明确错误', async () => {
    primePool({ queryFailure: true });
    const res = await request(app).put('/api/training/ledger/101').send({ content: 'x' });
    expect(res.body.success).toBe(false);
    expect(res.body.message).toMatch(/simulated DB query failure/);
    expect(rollbacks().length).toBeGreaterThanOrEqual(1);
    expect(dmlSqls()).toHaveLength(0);
  });

  test('事务 client 不可用 → 503 fail-closed，不降级为非事务写入', async () => {
    primePool({ noTxClient: true });
    const res = await request(app).post('/api/training/ledger').send({ name: 'A学员', employee_id: EMP_A });
    expect(res.status).toBe(503);
    expect(dmlSqls()).toHaveLength(0);
  });

  test('受限角色不得通过 production 身份读取全量：所有 GET 均带范围条件', async () => {
    for (const path of ROUTES) {
      primePool();
      await request(app).get(`/api/training/${path}`);
      const count = sqlLog.find((x) => /SELECT COUNT\(\*\)/i.test(x.sql));
      expect(count.sql).toMatch(/dept_id = ANY\(/);
    }
  });
});
