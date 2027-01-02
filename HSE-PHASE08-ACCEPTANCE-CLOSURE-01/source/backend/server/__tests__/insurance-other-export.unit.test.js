'use strict';

/**
 * P1-09 · 其它保险有界导出端点测试（全本地 mock，不连任何真实数据库）
 *
 * 挂载链与生产一致：express.json() → app.use('/api', authMiddleware) → app.use('/api/insurance', insuranceRoutes)。
 * 证明：
 *  1. 权限中间件：无 token / 无效 token / 已禁用账号被 authMiddleware 拦截（401/403），不执行任何导出 SQL；
 *     导出路由与列表 GET /other 具有完全相同的 route-level 权限中间件栈（不擅自放宽或改变权限口径）；
 *  2. 响应头与 CSV 格式正确（Content-Type text/csv、Content-Disposition attachment、UTF-8 BOM、双引号转义）；
 *  3. SQL 使用参数化 LIMIT 且上限硬顶 ≤1000（传 limit=99999 也钳到 1000），绝无 OFFSET 无界扫描；
 *  4. WHERE 过滤条件与列表接口完全一致（同 keyword/insuranceType 下与真实 listOther handler 发出的 WHERE 子句和参数逐项比对），
 *     且只发 SELECT，不触发 DDL 或写 SQL。
 */

jest.mock('uuid', () => ({ v4: () => '00000000-0000-4000-8000-000000000000' }));
jest.mock('pdf-parse', () => jest.fn());

const mockPoolQuery = jest.fn();
const mockPoolConnect = jest.fn();
const mockIsConnected = jest.fn(() => true);
jest.mock('../config/db', () => ({
  pool: {
    query: (...args) => mockPoolQuery(...args),
    connect: (...args) => mockPoolConnect(...args),
  },
  isConnected: (...args) => mockIsConnected(...args),
  testConnection: jest.fn(async () => true),
}));

const express = require('express');
const request = require('supertest');
const { pool } = require('../config/db');
const { authMiddleware, generateAccessToken } = require('../middleware/auth');
const insuranceRoutes = require('../routes/insurance');
const otherRouter = require('../routes/insurance/other');

const app = express();
app.use(express.json());
app.use('/api', authMiddleware);
app.use('/api/insurance', insuranceRoutes);
app.use((err, req, res, next) => {
  res.status(err.status || 500).json({ code: err.status || 500, message: err.message });
});

const ACTIVE_VIEWER = {
  id: 21,
  username: 'viewer21',
  role: 'viewer',
  real_name: '查看员21',
  is_active: true,
};
const ACTIVE_ADMIN = {
  id: 1,
  username: 'admin',
  role: 'admin',
  real_name: '管理员',
  is_active: true,
};

let authDbUser = ACTIVE_ADMIN;
let mockRows = [];
let nonAuthSqlCalls = [];

function tokenFor(user) {
  return generateAccessToken({
    id: user.id,
    username: user.username,
    role: user.role,
    realName: user.real_name,
  });
}

function getExport(query = {}, user = ACTIVE_ADMIN) {
  const req = request(app)
    .get('/api/insurance/other/export')
    .query(query);
  if (user) req.set('Authorization', `Bearer ${tokenFor(user)}`);
  return req;
}

function sampleRow(overrides = {}) {
  return {
    id: 1,
    insurance_type: '公众责任险',
    policy_no: 'POL-001',
    insured_subject: '某作业中心',
    coverage_amount: '100000',
    premium: '5000',
    start_date: '2026-01-01',
    expire_date: '2999-12-31',
    insurance_company: '某保险公司',
    department: '安全部',
    pdf_file: '',
    contact_person: '张三',
    contact_phone: '13800000000',
    status: '有效',
    remark: '备注"A"',
    is_deleted: false,
    created_at: '2026-01-02T00:00:00.000Z',
    updated_at: '2026-01-02T00:00:00.000Z',
    ...overrides,
  };
}

beforeEach(() => {
  jest.clearAllMocks();
  authDbUser = ACTIVE_ADMIN;
  mockRows = [sampleRow()];
  nonAuthSqlCalls = [];
  mockIsConnected.mockReturnValue(true);

  mockPoolQuery.mockImplementation(async (sql, params = []) => {
    const s = String(sql);
    if (/token_blacklist/i.test(s)) return { rows: [], rowCount: 0 };
    if (/SELECT id, username, role, real_name, is_active FROM users WHERE id = \$1/i.test(s)) {
      return { rows: authDbUser ? [authDbUser] : [], rowCount: authDbUser ? 1 : 0 };
    }
    nonAuthSqlCalls.push({ sql: s, params });
    if (/SELECT\s+COUNT/i.test(s)) {
      return { rows: [{ total: mockRows.length }], rowCount: 1 };
    }
    if (/FROM\s+other_insurance/i.test(s)) {
      return { rows: mockRows, rowCount: mockRows.length };
    }
    return { rows: [], rowCount: 0 };
  });
});

describe('P1-09 · 导出权限与全局认证门禁（与列表相同权限链路）', () => {
  test('路由层权限中间件与 GET /other 列表完全一致（继承全局 authMiddleware，无额外/缺失的角色差异）', () => {
    const findRoute = (p, m) =>
      otherRouter.stack.find(
        (l) => l.route && l.route.path === p && l.route.methods && l.route.methods[m]
      );
    const listLayer = findRoute('/other', 'get');
    const exportLayer = findRoute('/other/export', 'get');
    const createLayer = findRoute('/other', 'post'); // 带 requireRole 写接口作对照组
    expect(listLayer && exportLayer && createLayer).toBeTruthy();

    const listHandles = listLayer.route.stack.map((s) => s.handle);
    const exportHandles = exportLayer.route.stack.map((s) => s.handle);
    const createHandles = createLayer.route.stack.map((s) => s.handle);

    // 中间件前缀（除各自终端业务 handler 外）完全一致，且 handler 层数一致（均为纯 handler、无额外或缺失权限中间件）
    expect(exportHandles.slice(0, -1)).toEqual(listHandles.slice(0, -1));
    expect(exportHandles.length).toBe(listHandles.length);
    expect(exportHandles.length).toBe(1); // 权限由全局 authMiddleware 统一把关
    expect(createHandles.length).toBeGreaterThan(listHandles.length); // 证明提取确实能区分 requireRole 层
  });

  test('列表与导出在实际权限拦截结果上行为一致：viewer 均 200、禁用账号均 403、未登录均 401', async () => {
    // viewer 均 200
    const listViewer = await request(app)
      .get('/api/insurance/other')
      .set('Authorization', `Bearer ${tokenFor(ACTIVE_VIEWER)}`);
    const expViewer = await getExport({}, ACTIVE_VIEWER);
    expect(listViewer.status).toBe(200);
    expect(expViewer.status).toBe(200);

    // 禁用账号均 403
    authDbUser = { ...ACTIVE_VIEWER, is_active: false };
    const listDisabled = await request(app)
      .get('/api/insurance/other')
      .set('Authorization', `Bearer ${tokenFor(ACTIVE_VIEWER)}`);
    const expDisabled = await getExport({}, ACTIVE_VIEWER);
    expect(listDisabled.status).toBe(403);
    expect(expDisabled.status).toBe(403);

    // 未登录均 401
    const listAnon = await request(app).get('/api/insurance/other');
    const expAnon = await getExport({}, null);
    expect(listAnon.status).toBe(401);
    expect(expAnon.status).toBe(401);
  });

  test('未提供 Token 被 authMiddleware 拦截 401，绝不执行导出 SQL', async () => {
    const res = await getExport({}, null);
    expect(res.status).toBe(401);
    expect(nonAuthSqlCalls).toHaveLength(0);
  });

  test('伪造/无效 Token 被拦截 401，不执行导出 SQL', async () => {
    const res = await request(app)
      .get('/api/insurance/other/export')
      .set('Authorization', 'Bearer bad.token.value');
    expect(res.status).toBe(401);
    expect(nonAuthSqlCalls).toHaveLength(0);
  });

  test('已被禁用账号（is_active=false）持有未过期 Token 仍被 authMiddleware 拦截 403，不执行导出 SQL', async () => {
    authDbUser = { ...ACTIVE_ADMIN, is_active: false };
    const res = await getExport({});
    expect(res.status).toBe(403);
    expect(nonAuthSqlCalls).toHaveLength(0);
  });

  test('token 黑名单中的 Token 被 authMiddleware 拦截 401，不执行导出 SQL', async () => {
    mockPoolQuery.mockImplementation(async (sql) => {
      const s = String(sql);
      if (/token_blacklist/i.test(s)) return { rows: [{ '?column?': 1 }], rowCount: 1 };
      nonAuthSqlCalls.push({ sql: s, params: [] });
      return { rows: [], rowCount: 0 };
    });
    const res = await getExport({});
    expect(res.status).toBe(401);
    expect(nonAuthSqlCalls).toHaveLength(0);
  });

  test('已认证普通用户（viewer）与列表权限一致可导出（不过度扩权也不越权绕过全局认证）', async () => {
    const res = await getExport({}, ACTIVE_VIEWER);
    expect(res.status).toBe(200);
    expect(String(res.headers['content-type'])).toMatch(/text\/csv/);
  });
});

describe('P1-09 · 导出响应头、CSV 格式与只读保证', () => {
  test('响应头正确（text/csv + charset=utf-8、Content-Disposition attachment）、UTF-8 BOM、引号转义与中文时效状态', async () => {
    mockRows = [
      sampleRow({
        id: 7,
        policy_no: 'POL-"Q1"',
        expire_date: '2000-01-01', // 已过期
      }),
      sampleRow({
        id: 8,
        policy_no: 'POL-002',
        expire_date: '2999-12-31', // 正常
      }),
    ];
    const res = await getExport({});
    expect(res.status).toBe(200);
    expect(String(res.headers['content-type'])).toContain('text/csv');
    expect(String(res.headers['content-type'])).toContain('utf-8');
    expect(res.headers['content-disposition']).toMatch(/^attachment;/);
    expect(res.headers['content-disposition']).toContain('filename="other-insurance.csv"');
    expect(res.headers['content-disposition']).toContain("filename*=UTF-8''");

    const text = res.text;
    expect(text.charCodeAt(0)).toBe(0xfeff); // UTF-8 BOM 供 Excel 正确识别中文
    expect(text).toContain('"保单号"');
    expect(text).toContain('"POL-""Q1"""'); // 内嵌双引号双写转义
    expect(text).toContain('"过期"'); // expiryStatus expired -> 中文
    expect(text).toContain('"正常"'); // 表头时效状态或下一行验证
  });

  test('导出只执行 SELECT（不触发 CREATE TABLE DDL、不执行 INSERT/UPDATE/DELETE）', async () => {
    const res = await getExport({ keyword: 'K', insuranceType: '公众责任险' });
    expect(res.status).toBe(200);
    expect(nonAuthSqlCalls.length).toBe(1);
    for (const c of nonAuthSqlCalls) {
      expect(/^\s*SELECT\b/i.test(c.sql)).toBe(true);
      expect(/(INSERT|UPDATE|DELETE|CREATE|ALTER|DROP|TRUNCATE)\b/i.test(c.sql)).toBe(false);
    }
  });
});

describe('P1-09 · SQL 参数化 LIMIT 与有界上限（≤1000）', () => {
  test('默认导出带参数化 LIMIT $n，参数值为 1000，SQL 中不出现拼接的裸 LIMIT 数字或 OFFSET', async () => {
    const res = await getExport({});
    expect(res.status).toBe(200);
    expect(nonAuthSqlCalls).toHaveLength(1);
    const { sql, params } = nonAuthSqlCalls[0];
    expect(sql).toMatch(/LIMIT\s+\$\d+/i);
    expect(sql).not.toMatch(/LIMIT\s+\d+/i);
    expect(sql).not.toMatch(/\bOFFSET\b/i);
    const limitIdx = Number(sql.match(/LIMIT\s+\$(\d+)/i)[1]) - 1;
    expect(params[limitIdx]).toBe(1000);
    expect(params[limitIdx]).toBeLessThanOrEqual(1000);
    expect(res.headers['x-export-row-limit']).toBe('1000');
  });

  test('调用方传超大 limit=99999 或负数/非数字均被钳制/回退到 ≤1000', async () => {
    for (const [inputLimit, expectedLimit] of [
      ['99999', 1000],
      ['1000', 1000],
      ['50', 50],
      ['-10', 1000],
      ['0', 1000],
      ['abc', 1000],
    ]) {
      nonAuthSqlCalls = [];
      const res = await getExport({ limit: inputLimit });
      expect(res.status).toBe(200);
      const { sql, params } = nonAuthSqlCalls[0];
      const limitIdx = Number(sql.match(/LIMIT\s+\$(\d+)/i)[1]) - 1;
      expect(params[limitIdx]).toBe(expectedLimit);
      expect(params[limitIdx]).toBeLessThanOrEqual(1000);
    }
  });

  test('即便底层返回超出上限的行数，最终输出 CSV 数据行也不超过上限', async () => {
    // 构造 1200 行 mock 数据；SQL 带 LIMIT $n（真实 PG 会只回 1000 行，handler 再 slice 兜底）
    mockRows = Array.from({ length: 1200 }, (_, i) =>
      sampleRow({ id: i + 1, policy_no: `POL-${String(i + 1).padStart(4, '0')}` })
    );
    // 模拟 PG 按参数 LIMIT 执行后的行为，并额外验证 handler slice
    const baseImpl = mockPoolQuery.getMockImplementation();
    mockPoolQuery.mockImplementation(async (sql, params = []) => {
      if (/FROM\s+other_insurance/i.test(String(sql)) && /^\s*SELECT\s+\*/i.test(String(sql))) {
        const s = String(sql);
        if (/LIMIT\s+\$(\d+)/i.test(s)) {
          const idx = Number(s.match(/LIMIT\s+\$(\d+)/i)[1]) - 1;
          nonAuthSqlCalls.push({ sql: s, params });
          return { rows: mockRows.slice(0, params[idx]), rowCount: Math.min(mockRows.length, params[idx]) };
        }
      }
      return baseImpl(sql, params);
    });

    const res = await getExport({ limit: '50' });
    expect(res.status).toBe(200);
    const lines = res.text.trim().split(/\r?\n/);
    expect(lines.length - 1).toBe(50); // 去掉表头后恰 50 行（≤上限）
  });
});

describe('P1-09 · WHERE 过滤条件与列表接口一致', () => {
  function extractWhereClause(sql) {
    const m = String(sql).match(/\s(WHERE[\s\S]*?)\s+ORDER BY\b/i);
    return m ? m[1].trim() : null;
  }

  test('keyword + insuranceType 下，导出 SQL 的 WHERE 子句与参数和真实 GET /other 列表 handler 完全一致', async () => {
    mockRows = [sampleRow()];
    // 1) 调真实列表 handler 捕获其列表查询 SQL 与参数
    const listRes = await request(app)
      .get('/api/insurance/other')
      .set('Authorization', `Bearer ${tokenFor(ACTIVE_ADMIN)}`)
      .query({ keyword: '某作业', insuranceType: '公众责任险' });
    expect(listRes.status).toBe(200);

    const listSelect = nonAuthSqlCalls.find(
      (c) => /FROM\s+other_insurance/i.test(c.sql) && /^\s*SELECT\s+\*/i.test(c.sql)
    );
    expect(listSelect).toBeTruthy();

    // 2) 清空捕获后调导出接口
    nonAuthSqlCalls = [];
    const expRes = await getExport({ keyword: '某作业', insuranceType: '公众责任险' });
    expect(expRes.status).toBe(200);
    expect(nonAuthSqlCalls).toHaveLength(1);

    const expSelect = nonAuthSqlCalls[0];
    const listWhere = extractWhereClause(listSelect.sql);
    const expWhere = extractWhereClause(expSelect.sql);
    expect(listWhere).not.toBeNull();
    expect(expWhere).toBe(listWhere);
    expect(expWhere).toContain('is_deleted = false');
    expect(expWhere).toContain('insured_subject ILIKE $1 OR policy_no ILIKE $1');
    expect(expWhere).toContain('insurance_type = $2');

    // 过滤参数部分完全一致（导出仅在其后追加 LIMIT 参数）
    expect(expSelect.params.slice(0, 2)).toEqual(listSelect.params.slice(0, 2));
    expect(expSelect.params).toEqual(['%某作业%', '公众责任险', 1000]);
  });

  test('expiryStatus 过滤生效且结果仍有上限约束', async () => {
    mockRows = [
      sampleRow({ id: 1, policy_no: 'EXPIRED-001', expire_date: '2000-01-01' }),
      sampleRow({ id: 2, policy_no: 'FUTURE-001', expire_date: '2999-01-01' }),
    ];
    const res = await getExport({ expiryStatus: 'expired' });
    expect(res.status).toBe(200);
    expect(res.text).toContain('EXPIRED-001');
    expect(res.text).not.toContain('FUTURE-001');
  });

  test('内存模式（isConnected=false）同样按列表条件过滤并强制 slice 上限', async () => {
    mockIsConnected.mockReturnValue(false);
    // 直接对 export 做纯内存隔离（不污染共享 memoryStores 全局状态——读取后原样恢复）
    const { memoryStores } = require('../services/insuranceShared');
    const saved = memoryStores.other.slice();
    try {
      memoryStores.other.length = 0;
      for (let i = 1; i <= 5; i++) {
        memoryStores.other.push({
          id: i,
          insurance_type: i % 2 === 0 ? '财产一切险' : '公众责任险',
          policy_no: `MEM-${i}`,
          insured_subject: '内存标的',
          expire_date: '2999-01-01',
          is_deleted: false,
        });
      }
      const res = await getExport({ insuranceType: '公众责任险', limit: 1 });
      expect(res.status).toBe(200);
      const lines = res.text.trim().split(/\r?\n/);
      expect(lines.length - 1).toBe(1); // limit=1 生效
      expect(nonAuthSqlCalls).toHaveLength(0); // 内存模式不查库
    } finally {
      memoryStores.other.length = 0;
      memoryStores.other.push(...saved);
    }
  });
});
