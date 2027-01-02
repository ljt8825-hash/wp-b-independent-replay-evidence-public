/**
 * 单元测试：告警/BI 查询的列能力适配（A 线）
 *
 * 覆盖的缺陷（基线真实存在）：
 *  1. routes/alerts.js 的列表/导出/详情/处理/解决 SQL 硬编码 hazards.title 与
 *     hazards.resolved_at，而 hazards 表并没有这两列 → 查询报「字段不存在」被 catch
 *     兜成 200 + 空数组/空 CSV，「告警中心」页面静默显示 0 条、处置按钮 500。
 *  2. services/biService.js 的 companyChecks 归因 SQL 硬编码
 *     grid_inspection_records.violator_dept（当前 schema 无此列）→ /api/hse/bi/ranking
 *     500，BI 看板整页空白。
 *
 * 本测试不连数据库：pool / isConnected 全部 mock。
 */
const express = require('express');
const request = require('supertest');

jest.mock('../config/db', () => ({
  __esModule: true,
  pool: { query: jest.fn() },
  isConnected: jest.fn(() => true),
  testConnection: jest.fn(),
}));

const { pool, isConnected } = require('../config/db');
const schemaCapabilities = require('../utils/schemaCapabilities');
const biService = require('../services/biService');

let alertsRouter;
let app;
const executed = [];

function hazardColumnsWith(extra = []) {
  return ['id', 'description', 'level', 'status', 'location', 'created_at', 'updated_at', ...extra];
}

function primePool(columns) {
  const colSet = new Set(columns);
  pool.query.mockImplementation((sql) => {
    executed.push(sql);
    if (/information_schema\.columns/i.test(sql)) {
      return Promise.resolve({ rows: [...colSet].map((c) => ({ column_name: c })) });
    }
    if (/COUNT\(\*\)/i.test(sql)) {
      return Promise.resolve({ rows: [{ total: 1 }] });
    }
    if (/^\s*UPDATE/i.test(sql)) {
      return Promise.resolve({ rows: [{ id: 1, level: '提示', status: '处理中' }] });
    }
    return Promise.resolve({
      rows: [
        {
          id: 1,
          title: '隐患描述文本',
          description: '隐患描述文本',
          level: '提示',
          status: '待处理',
          location: '长官镇',
          created_at: '2026-12-03T00:00:00.000Z',
          updated_at: '2026-12-03T00:00:00.000Z',
          resolved_at: null,
        },
      ],
    });
  });
}

beforeAll(() => {
  alertsRouter = require('../routes/alerts');
  app = express();
  app.use(express.json());
  // FIX-01：处置/解决接口已挂 requirePermission('hse:hazard:update')，
  // 测试注入 admin 身份（admin 角色权限为通配 '*'），使鉴权层可通过。
  app.use((req, _res, next) => {
    req.user = { id: 1, username: 'admin', role: 'admin' };
    next();
  });
  app.use('/alerts', alertsRouter);
});

beforeEach(() => {
  executed.length = 0;
  schemaCapabilities.__resetForTest();
  isConnected.mockReturnValue(true);
});

describe('schemaCapabilities', () => {
  it('缺列时应返回 false，且只探测一次（进程内缓存）', async () => {
    primePool(hazardColumnsWith());
    expect(await schemaCapabilities.hasColumn('hazards', 'title')).toBe(false);
    expect(await schemaCapabilities.hasColumn('hazards', 'description')).toBe(true);
    const probeCount = executed.filter((s) => /information_schema/i.test(s)).length;
    expect(probeCount).toBe(1);
  });

  it('有列时应返回 true', async () => {
    primePool(hazardColumnsWith(['title', 'resolved_at']));
    expect(await schemaCapabilities.hasColumn('hazards', 'title')).toBe(true);
    expect(await schemaCapabilities.hasColumn('hazards', 'resolved_at')).toBe(true);
  });

  it('__resetForTest 应清空缓存', async () => {
    primePool(hazardColumnsWith());
    await schemaCapabilities.hasColumn('hazards', 'title');
    schemaCapabilities.__resetForTest();
    await schemaCapabilities.hasColumn('hazards', 'title');
    expect(executed.filter((s) => /information_schema/i.test(s)).length).toBe(2);
  });
});

describe('GET /alerts —— 缺 title / resolved_at 的 schema', () => {
  it('列表 SQL 不得引用不存在的 title/resolved_at 列', async () => {
    primePool(hazardColumnsWith());
    const res = await request(app).get('/alerts');
    expect(res.status).toBe(200);
    const sql = executed.find((s) => /FROM hazards/i.test(s) && /LIMIT/i.test(s));
    expect(sql).toBeDefined();
    expect(sql).toContain('description AS title');
    expect(sql).not.toMatch(/,\s*title\s*,/i);
    expect(sql).toContain('NULL::timestamptz AS resolved_at');
    expect(sql).not.toMatch(/,\s*resolved_at\s*\n/i);
  });

  it('列表仍返回真实总数与标题（title 由 description 回退）', async () => {
    primePool(hazardColumnsWith());
    const res = await request(app).get('/alerts');
    expect(res.status).toBe(200);
    expect(res.body.data.total).toBe(1);
    expect(res.body.data.list[0].title).toBe('隐患描述文本');
  });

  it('keyword 过滤同样走可用列，不得出现裸 title ILIKE', async () => {
    primePool(hazardColumnsWith());
    await request(app).get('/alerts?keyword=隐患');
    const dataSql = executed.find((s) => /FROM hazards/i.test(s) && /LIMIT/i.test(s));
    expect(dataSql).not.toMatch(/\(title ILIKE/);
    expect(dataSql).toMatch(/description ILIKE/);
  });
});

describe('GET /alerts —— 有 title / resolved_at 的 schema（向后兼容）', () => {
  it('存在列时仍使用原始列名', async () => {
    primePool(hazardColumnsWith(['title', 'resolved_at']));
    const res = await request(app).get('/alerts');
    expect(res.status).toBe(200);
    const sql = executed.find((s) => /FROM hazards/i.test(s) && /LIMIT/i.test(s));
    expect(sql).toContain('title AS title');
    expect(sql).toContain('resolved_at');
    expect(sql).not.toContain('NULL::timestamptz');
  });
});

describe('告警处置接口（FIX-01：委托统一状态机，不直写 hazards）', () => {
  let hazardService;
  beforeAll(() => {
    hazardService = require('../services/hazardService');
  });
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('POST /alerts/:id/process 委托 rectify，且路由层不产生任何 UPDATE hazards', async () => {
    primePool(hazardColumnsWith());
    const spy = jest
      .spyOn(hazardService, 'rectify')
      .mockResolvedValue({ __t: 'json', payload: { id: 1, status: 'processing' }, message: '整改提交成功' });

    const res = await request(app).post('/alerts/1/process').send({ remark: 'x' });

    expect(res.status).toBe(200);
    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy.mock.calls[0][0]).toEqual({ id: 1 });
    // 关键：不得再有直写状态；原实现会执行 UPDATE hazards SET status='处理中'
    expect(executed.some((x) => /UPDATE hazards/i.test(x))).toBe(false);
    expect(res.body.data.hazardStatus).toBe('processing');
    expect(res.body.data.closed).toBe(false);
  });

  it('POST /alerts/:id/resolve 委托 submitReview，不关闭隐患、不写 resolved_at', async () => {
    primePool(hazardColumnsWith(['title', 'resolved_at'])); // 即使列存在也不得写
    const spy = jest
      .spyOn(hazardService, 'submitReview')
      .mockResolvedValue({ __t: 'json', payload: { id: 1, status: 'pending_review' }, message: '提交复查成功' });

    const res = await request(app).post('/alerts/1/resolve').send({});

    expect(res.status).toBe(200);
    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy.mock.calls[0][0]).toEqual({ id: 1 });
    expect(executed.some((x) => /UPDATE hazards/i.test(x))).toBe(false);
    expect(executed.some((x) => /resolved_at = CURRENT_TIMESTAMP/i.test(x))).toBe(false);
    expect(res.body.data.hazardStatus).toBe('pending_review');
    expect(res.body.data.closed).toBe(false);
  });

  it('PUT 别名与 POST 行为一致（修前端历史契约 404）', async () => {
    primePool(hazardColumnsWith());
    const spy = jest
      .spyOn(hazardService, 'submitReview')
      .mockResolvedValue({ __t: 'json', payload: { id: 2, status: 'pending_review' }, message: 'ok' });
    const res = await request(app).put('/alerts/2/resolve').send({});
    expect(res.status).toBe(200);
    expect(spy).toHaveBeenCalledTimes(1);
  });
});

describe('GET /alerts/export', () => {
  it('导出 CSV 不得因 title 列缺失返回 500', async () => {
    primePool(hazardColumnsWith());
    const res = await request(app).get('/alerts/export');
    expect(res.status).toBe(200);
    expect(res.text).toContain('标题,描述,级别,状态,位置,创建时间');
    const sql = executed.find((s) => /FROM hazards/i.test(s) && /LIMIT 1000/i.test(s));
    expect(sql).toContain('description AS title');
  });
});

describe('BI 公司管理检查归因 SQL', () => {
  it('缺 violator_dept 时以 NULL 占位，不引用该列', () => {
    const sql = biService.__buildCompanyChecksSelect(false, '');
    expect(sql).toContain('NULL::varchar AS violator_dept');
    expect(sql).not.toMatch(/SELECT violator_dept,/);
    expect(sql).toContain('violator_name');
  });

  it('存在 violator_dept 时使用真实列', () => {
    const sql = biService.__buildCompanyChecksSelect(true, '');
    expect(sql).toMatch(/SELECT violator_dept,/);
    expect(sql).not.toContain('NULL::varchar');
  });

  it('日期过滤片段按原样拼接', () => {
    const sql = biService.__buildCompanyChecksSelect(false, " AND inspection_date >= '2026-01-01'");
    expect(sql).toContain("AND inspection_date >= '2026-01-01'");
  });
});

describe('等级/状态双词表归一（告警中心 KPI 与列表口径一致）', () => {
  const vocab = () => require('../routes/alerts').__alertsVocab;

  it('隐患状态机等级映射到告警级别 code', () => {
    const { mapLevelToCode } = vocab();
    expect(mapLevelToCode('一般')).toBe('info');
    expect(mapLevelToCode('较大')).toBe('warning');
    expect(mapLevelToCode('重大')).toBe('critical');
    expect(mapLevelToCode('特别重大')).toBe('critical');
    expect(mapLevelToCode('严重')).toBe('critical');
    expect(mapLevelToCode(null)).toBe('info');
  });

  it('隐患状态机状态映射到告警状态 code', () => {
    const { mapStatusToCode } = vocab();
    expect(mapStatusToCode('discovered')).toBe('new');
    expect(mapStatusToCode('processing')).toBe('processing');
    expect(mapStatusToCode('pending_review')).toBe('processing');
    expect(mapStatusToCode('closed')).toBe('resolved');
    expect(mapStatusToCode('已关闭')).toBe('resolved');
    expect(mapStatusToCode(undefined)).toBe('new');
  });

  it('过滤参数按 code 展开为数据库取值集合（ANY 语义）', () => {
    const { STATUS_DB_VALUES, anyOf } = vocab();
    expect(anyOf('resolved', STATUS_DB_VALUES)).toEqual(
      expect.arrayContaining(['已关闭', 'closed']),
    );
    expect(anyOf('未知code', STATUS_DB_VALUES)).toEqual(['未知code']);
  });

  it('统计 SQL 与列表共用同一状态集合（参数化，不内联中文状态字面量）', async () => {
    primePool(hazardColumnsWith());
    executed.length = 0;
    pool.query.mock.calls.length = 0;
    await request(app).get('/alerts/stats');
    const sql = executed.find((s) => /COUNT\(\*\)::int AS total/.test(s));
    expect(sql).toBeDefined();
    // 反向断言：SQL 里不得再出现任何状态/等级字面量
    expect(sql).not.toMatch(/status IN \(/);
    expect(sql).not.toMatch(/'待处理'/);
    expect(sql).not.toMatch(/'已关闭'/);
    expect(sql).not.toMatch(/'严重'/);
    expect(sql).toMatch(/status = ANY\(\$1::text\[\]\)/);
    expect(sql).toMatch(/level = ANY\(\$5::text\[\]\)/);

    // 正向断言：参数来自与隐患列表同一来源（RESOLVED_STATUSES 同一数组）
    const call = pool.query.mock.calls.find(([q]) => /COUNT\(\*\)::int AS total/.test(q));
    const params = call[1];
    expect(params[0]).toEqual(vocab().STATUS_DB_VALUES.new);
    expect(params[2]).toEqual(vocab().STATUS_DB_VALUES.resolved);
    expect(params[2]).toEqual(vocab().RESOLVED_STATUSES);
  });
});
