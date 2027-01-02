/**
 * 单元测试：告警中心不得绕过隐患统一状态机（HSE-DESKTOP-MULTIWORKSTREAM-ACCEPTANCE-FIX-01）
 *
 * 修复的基线缺陷：
 *   - POST /alerts/:id/process 直接 `UPDATE hazards SET status='处理中'`；
 *   - POST /alerts/:id/resolve 直接 `UPDATE hazards SET status='已关闭'`（并写 resolved_at）。
 *   => 绕过 discovered→processing→pending_review→closed 状态机，
 *      绕过复查合格/复查人/复查日期校验，绕过 hse:hazard:review / hse:hazard:close 权限。
 *
 * 本测试的设计要点（不使用「假成功」mock）：
 *   - hazardService 用**真实实现**（不是 mock）：断言的是真实状态机代码路径；
 *   - 只把 pg 驱动替换为内存假库：记录每条 SQL/参数，并按真实语义演进 hazards 行；
 *   - 因此可以同时断言：状态转换结果、写入了哪条 SQL、非法请求零写入。
 */
const express = require('express');
const request = require('supertest');

// ---------- 内存假库（记录 SQL，按语义演进 hazards 行） ----------
const mockState = {
  hazards: [],
  versions: [],
  audits: [],
  writes: [], // 所有 UPDATE hazards 的 { sql, params }
  queries: [],
};

function hazardRow(over = {}) {
  return {
    id: 1,
    status: 'discovered',
    is_deleted: false,
    level: '一般',
    description: '测试隐患：井盖缺失',
    location: '长官镇',
    review_result: null,
    reviewer_id: null,
    review_date: null,
    related_risk_id: null,
    hazard_date: '2026-12-01',
    deadline_days: 7,
    no: 'HZ-20261201-001',
    checker: '张三',
    fixer: null,
    fix_date: null,
    remark: null,
    rectification: null,
    created_at: '2026-12-01T00:00:00.000Z',
    updated_at: '2026-12-01T00:00:00.000Z',
    ...over,
  };
}

function findRow(id) {
  return mockState.hazards.find((h) => Number(h.id) === Number(id) && h.is_deleted !== true);
}

const mockClient = {
  query: jest.fn(async (sql, params = []) => {
    const s = String(sql);
    mockState.queries.push(s);

    if (/^\s*(BEGIN|COMMIT|ROLLBACK)\b/i.test(s)) return { rows: [] };

    // 状态机统一的行锁读取
    if (/SELECT[\s\S]*FROM hazards[\s\S]*FOR UPDATE/i.test(s)) {
      const row = findRow(params[0]);
      return { rows: row ? [{ ...row }] : [] };
    }

    // 状态机唯一的写路径
    if (/^\s*UPDATE hazards\b/i.test(s)) {
      const id = params[params.length - 1];
      const row = findRow(id);
      if (!row) return { rows: [] };
      const setStatus = s.match(/status\s*=\s*'([^']*)'/i);
      if (setStatus) row.status = setStatus[1];
      // review(): reviewer_id = $1, review_result = $2, review_date = COALESCE($3, CURRENT_DATE)
      if (/reviewer_id\s*=\s*\$1/i.test(s)) {
        row.reviewer_id = params[0];
        row.review_result = params[1];
        row.review_date = params[2] || '2026-12-03';
      }
      // submitReview(): reviewer_id = NULL, review_result = NULL, review_date = NULL
      if (/reviewer_id\s*=\s*NULL/i.test(s)) {
        row.reviewer_id = null;
        row.review_result = null;
        row.review_date = null;
      }
      mockState.writes.push({ sql: s, params });
      return { rows: [{ ...row }] };
    }

    if (/INSERT INTO hazard_versions/i.test(s)) {
      mockState.versions.push({ sql: s, params });
      return { rows: [] };
    }
    if (/INSERT INTO sys_operation_log/i.test(s)) {
      mockState.audits.push({ sql: s, params });
      return { rows: [] };
    }
    return { rows: [] };
  }),
  release: jest.fn(),
};

jest.mock('../config/db', () => ({
  __esModule: true,
  pool: {
    query: jest.fn((sql, params) => mockClient.query(sql, params)),
    connect: jest.fn(async () => mockClient),
  },
  isConnected: jest.fn(() => true),
  testConnection: jest.fn(),
}));

jest.mock('../services/wsServer', () => ({
  __esModule: true,
  broadcastAlertUpdate: jest.fn(),
  broadcastAlertResolve: jest.fn(),
}));

jest.mock('../routes/audit', () => ({
  __esModule: true,
  auditLog: jest.fn(() => Promise.resolve()),
}));

jest.mock('../services/notificationService', () => ({
  __esModule: true,
  createNotification: jest.fn(() => Promise.resolve()),
}));

jest.mock('../services/hseEventSyncService', () => ({
  __esModule: true,
  syncHazardEvent: jest.fn(() => Promise.resolve()),
  default: { syncHazardEvent: jest.fn(() => Promise.resolve()) },
}));

const { isConnected } = require('../config/db');
const { broadcastAlertUpdate } = require('../services/wsServer');
const { auditLog } = require('../routes/audit');
const hazardService = require('../services/hazardService');
const alertsRouter = require('../routes/alerts');

const STAT = hazardService.HAZARD_STATUS;

// ---------- 应用装配（可切换登录身份） ----------
let currentUser = { id: 1, username: 'admin', role: 'admin' };
const app = express();
app.use(express.json());
app.use((req, _res, next) => {
  req.user = currentUser;
  next();
});
app.use('/alerts', alertsRouter);

beforeEach(() => {
  mockState.hazards.length = 0;
  mockState.versions.length = 0;
  mockState.audits.length = 0;
  mockState.writes.length = 0;
  mockState.queries.length = 0;
  mockClient.query.mockClear();
  isConnected.mockReturnValue(true);
  currentUser = { id: 1, username: 'admin', role: 'admin' };
});

/** 提取所有写入 SQL 里 status = 'xxx' 的字面量（用于证明未写入历史状态值） */
function writtenStatusValues() {
  return mockState.writes
    .map((w) => w.sql.match(/status\s*=\s*'([^']*)'/i))
    .filter(Boolean)
    .map((m) => m[1]);
}

describe('1. 合法处理：discovered 可以进入 processing', () => {
  it('POST /alerts/:id/process 把 discovered 推进到 processing，并真实落库', async () => {
    mockState.hazards.push(hazardRow({ status: STAT.DISCOVERED }));

    const res = await request(app).post('/alerts/1/process').send({ remark: '已安排整改' });

    expect(res.status).toBe(200);
    expect(res.body.code).toBe(0);
    // 真实写入结果
    expect(findRow(1).status).toBe(STAT.PROCESSING);
    expect(res.body.data.hazardStatus).toBe(STAT.PROCESSING);
    expect(res.body.data.closed).toBe(false);
    // 走的是统一状态机的真实路径：事务 + 行锁 + 单条 UPDATE + 审计留痕
    expect(mockState.writes).toHaveLength(1);
    expect(mockState.writes[0].sql).toMatch(/status\s*=\s*'processing'/i);
    // 整改说明随状态变更一起写入（不是丢弃 remark 的裸状态更新）
    expect(mockState.writes[0].params).toContain('已安排整改');
    // FIX-03：正式状态流转只保留事务内权威审计，不再有 COMMIT 后旁路 auditLog。
    expect(mockState.audits.filter((a) => a.params?.[2] === 'rectify')).toHaveLength(1);
    expect(auditLog).not.toHaveBeenCalled();
    // 走的是事务 + 行锁路径
    expect(mockState.queries.some((q) => /^BEGIN/i.test(q.trim()) || /BEGIN/.test(q))).toBe(true);
    expect(mockState.queries.some((q) => /FOR UPDATE/i.test(q))).toBe(true);
    expect(broadcastAlertUpdate).toHaveBeenCalledWith(1, expect.objectContaining({ status: STAT.PROCESSING }));
  });
});

describe('2. 非法状态处理被拒绝，且零写入', () => {
  it('processing 状态再次「处理」被拒绝（409），DB 不变、无 UPDATE', async () => {
    mockState.hazards.push(hazardRow({ status: STAT.PROCESSING }));

    const res = await request(app).post('/alerts/1/process').send({ remark: 'x' });

    expect(res.status).toBe(409);
    expect(res.body.code).toBe(-3);
    expect(findRow(1).status).toBe(STAT.PROCESSING);
    expect(mockState.writes).toHaveLength(0);
  });

  it('pending_review / closed 状态「处理」同样被拒绝', async () => {
    for (const st of [STAT.PENDING_REVIEW, STAT.CLOSED]) {
      mockState.hazards.length = 0;
      mockState.writes.length = 0;
      mockState.hazards.push(hazardRow({ status: st }));
      // eslint-disable-next-line no-await-in-loop
      const res = await request(app).post('/alerts/1/process').send({});
      expect(res.status).toBe(409);
      expect(findRow(1).status).toBe(st);
      expect(mockState.writes).toHaveLength(0);
    }
  });

  it('不存在的隐患返回 404，且不产生写入', async () => {
    const res = await request(app).post('/alerts/999/process').send({});
    expect(res.status).toBe(404);
    expect(res.body.code).toBe(-2);
    expect(mockState.writes).toHaveLength(0);
  });

  it('非法 id 返回 400', async () => {
    const res = await request(app).post('/alerts/abc/process').send({});
    expect(res.status).toBe(400);
    expect(mockState.writes).toHaveLength(0);
  });
});

describe('3. processing 状态不能通过告警「解决」直接关闭', () => {
  it('POST /alerts/:id/resolve 只把 processing 推进到 pending_review，绝不写 closed', async () => {
    mockState.hazards.push(hazardRow({ status: STAT.PROCESSING }));

    const res = await request(app).post('/alerts/1/resolve').send({ remark: '已整改完毕' });

    expect(res.status).toBe(200);
    expect(findRow(1).status).toBe(STAT.PENDING_REVIEW);
    expect(findRow(1).status).not.toBe(STAT.CLOSED);
    expect(res.body.data.hazardStatus).toBe(STAT.PENDING_REVIEW);
    expect(res.body.data.closed).toBe(false);
    // 未写 resolved_at（告警「解决」不再等于隐患关闭）
    expect(mockState.writes.every((w) => !/resolved_at/i.test(w.sql))).toBe(true);
    expect(writtenStatusValues()).toEqual([STAT.PENDING_REVIEW]);
  });

  it('discovered 状态不得跳到「解决」（禁止跳级）', async () => {
    mockState.hazards.push(hazardRow({ status: STAT.DISCOVERED }));

    const res = await request(app).post('/alerts/1/resolve').send({});

    expect(res.status).toBe(409);
    expect(findRow(1).status).toBe(STAT.DISCOVERED);
    expect(mockState.writes).toHaveLength(0);
  });

  it('已 closed 的隐患再次「解决」被拒绝且不回退状态', async () => {
    mockState.hazards.push(hazardRow({ status: STAT.CLOSED }));

    const res = await request(app).post('/alerts/1/resolve').send({});

    expect(res.status).toBe(409);
    expect(findRow(1).status).toBe(STAT.CLOSED);
    expect(mockState.writes).toHaveLength(0);
  });
});

describe('4. pending_review 未复查合格不能关闭', () => {
  it('未复查的 pending_review 调用正式关闭被拒绝（-3），零写入', async () => {
    mockState.hazards.push(hazardRow({ status: STAT.PENDING_REVIEW, review_result: null }));

    const r = await hazardService.close({ id: 1 }, {}, { user: { id: 1, username: 'admin' } });

    expect(r.error).toBeDefined();
    expect(r.error.code).toBe(-3);
    expect(r.error.message).toContain('复查合格');
    expect(findRow(1).status).toBe(STAT.PENDING_REVIEW);
    expect(mockState.writes).toHaveLength(0);
  });

  it('复查不合格（fail）后状态回退 processing，仍不可关闭', async () => {
    mockState.hazards.push(hazardRow({ status: STAT.PENDING_REVIEW, review_result: null }));
    const req = { user: { id: 7, username: 'hse01' } };

    const r = await hazardService.review({ id: 1 }, { reviewResult: 'fail' }, req);
    expect(r.error).toBeUndefined();
    expect(findRow(1).status).toBe(STAT.PROCESSING);

    const c = await hazardService.close({ id: 1 }, {}, req);
    expect(c.error.code).toBe(-3);
    expect(findRow(1).status).toBe(STAT.PROCESSING);
  });

  it('复查记录不完整（缺复查日期）也拒绝关闭', async () => {
    mockState.hazards.push(hazardRow({
      status: STAT.PENDING_REVIEW,
      review_result: 'pass',
      reviewer_id: 7,
      review_date: null,
    }));

    const r = await hazardService.close({ id: 1 }, {}, { user: { id: 1, username: 'admin' } });
    expect(r.error.code).toBe(-3);
    expect(r.error.message).toContain('复查记录不完整');
  });
});

describe('5. review(pass) 后仍需合法正式关闭', () => {
  it('复查合格不自动关闭；随后 close 才 closed', async () => {
    mockState.hazards.push(hazardRow({ status: STAT.PENDING_REVIEW, review_result: null }));
    const req = { user: { id: 7, username: 'hse01' } };

    const rv = await hazardService.review({ id: 1 }, { reviewResult: 'pass' }, req);
    expect(rv.error).toBeUndefined();
    // 关键：复查合格后仍是 pending_review
    expect(findRow(1).status).toBe(STAT.PENDING_REVIEW);
    expect(findRow(1).review_result).toBe('pass');
    expect(findRow(1).reviewer_id).toBe(7);

    const cl = await hazardService.close({ id: 1 }, {}, { user: { id: 1, username: 'admin' } });
    expect(cl.error).toBeUndefined();
    expect(findRow(1).status).toBe(STAT.CLOSED);
  });

  it('告警中心不提供复查/关闭入口（路由不存在）', async () => {
    mockState.hazards.push(hazardRow({ status: STAT.PENDING_REVIEW, review_result: 'pass', reviewer_id: 7, review_date: '2026-12-03' }));

    const rv = await request(app).post('/alerts/1/review').send({ reviewResult: 'pass' });
    const cl = await request(app).post('/alerts/1/close').send({});

    expect(rv.status).toBe(404);
    expect(cl.status).toBe(404);
    expect(findRow(1).status).toBe(STAT.PENDING_REVIEW); // 未被关闭
  });
});

describe('6. 正式关闭后 isResolved 返回「是」', () => {
  it('closed 行经 statusToIsResolved 映射为「是」，formatRow 同步', () => {
    const vocab = hazardService.__hazardResolvedVocab;
    expect(vocab.statusToIsResolved(STAT.CLOSED)).toBe('是');
    // 中间态不得被视为已解决
    expect(vocab.statusToIsResolved(STAT.PROCESSING)).toBe('否');
    expect(vocab.statusToIsResolved(STAT.PENDING_REVIEW)).toBe('否');
    const row = hazardService.__hazardOrgAttribution.formatRow(hazardRow({ status: STAT.CLOSED }));
    expect(row.isResolved).toBe('是');
  });
});

describe('7. 告警统计与隐患列表使用同一状态口径', () => {
  const vocab = alertsRouter.__alertsVocab;

  it('告警 resolved 桶与隐患列表 RESOLVED_STATUSES 是同一集合', () => {
    expect(vocab.STATUS_DB_VALUES.resolved).toEqual(vocab.RESOLVED_STATUSES);
    expect(vocab.RESOLVED_STATUSES).toEqual(hazardService.RESOLVED_STATUSES);
    // 标准终态必须在首位（以状态机标准值为核心）
    expect(vocab.RESOLVED_STATUSES[0]).toBe(STAT.CLOSED);
  });

  it('四个标准状态都被某个桶覆盖（不遗漏、不越界）', () => {
    const covered = new Set([
      ...vocab.STATUS_DB_VALUES.new,
      ...vocab.STATUS_DB_VALUES.processing,
      ...vocab.STATUS_DB_VALUES.resolved,
    ]);
    for (const st of hazardService.CANONICAL_STATUSES) {
      expect(covered.has(st)).toBe(true);
    }
  });

  it('统计 SQL 的状态集合参数与列表过滤同源（不是另写一份字面量）', async () => {
    mockState.hazards.push(hazardRow());
    const res = await request(app).get('/alerts/stats');
    expect(res.status).toBe(200);

    const call = mockClient.query.mock.calls.find(([q]) => /COUNT\(\*\)::int AS total/.test(String(q)));
    expect(call).toBeDefined();
    const params = call[1];
    expect(params[0]).toEqual(vocab.STATUS_DB_VALUES.new);
    expect(params[1]).toEqual(vocab.STATUS_DB_VALUES.processing);
    expect(params[2]).toEqual(vocab.STATUS_DB_VALUES.resolved);
    expect(params[3]).toEqual(hazardService.statusValuesOf(STAT.PENDING_REVIEW));
    // 统计 SQL 内不得再内联状态字面量
    const sql = String(call[0]);
    expect(sql).not.toMatch(/status IN \(/);
    expect(sql).not.toMatch(/'待处理'|'处理中'|'已关闭'/);
  });
});

describe('8. production 无权处置/解决，也无复核/关闭权限', () => {
  it('production 调用 process / resolve 均 403（组织归属 fail-closed），零写入', async () => {
    currentUser = { id: 9, username: 'prod01', role: 'production' };
    mockState.hazards.push(hazardRow({ status: STAT.DISCOVERED }));

    const p = await request(app).post('/alerts/1/process').send({});
    const r = await request(app).post('/alerts/1/resolve').send({});

    // production 虽有 hse:hazard:update，但无有效在职组织归属 → 隐患域 fail-closed 403
    expect(p.status).toBe(403);
    expect(p.body.code).toBe(403);
    expect(r.status).toBe(403);
    expect(findRow(1).status).toBe(STAT.DISCOVERED);
    expect(mockState.writes).toHaveLength(0);
  });

  it('无 hse:hazard:update 的角色（grid_inspector）被权限层直接拦下', async () => {
    currentUser = { id: 11, username: 'grid01', role: 'grid_inspector' };
    mockState.hazards.push(hazardRow({ status: STAT.DISCOVERED }));

    const p = await request(app).post('/alerts/1/process').send({});
    const r = await request(app).post('/alerts/1/resolve').send({});

    expect(p.status).toBe(403);
    expect(p.body.message).toContain('hse:hazard:update');
    expect(r.status).toBe(403);
    expect(mockState.writes).toHaveLength(0);
  });

  it('production 不具备 review / close 权限（权限码层面断言）', () => {
    // 告警中心不暴露这两个入口；此处直接断言权限映射未把复查/关闭授予 production
    const { getPermissionsForRole } = require('../middleware/auth');
    const perms = getPermissionsForRole('production');
    expect(perms).not.toContain('hse:hazard:review');
    expect(perms).not.toContain('hse:hazard:close');
  });
});

describe('9. 越权与非法状态请求不产生任何数据库写入', () => {
  it('409（非法状态）+ 403（越权）场景写入数均为 0', async () => {
    mockState.hazards.push(hazardRow({ status: STAT.CLOSED }));

    const a = await request(app).post('/alerts/1/process').send({});
    const b = await request(app).post('/alerts/1/resolve').send({});
    expect(a.status).toBe(409);
    expect(b.status).toBe(409);
    expect(mockState.writes).toHaveLength(0);

    currentUser = { id: 9, username: 'prod01', role: 'production' };
    mockState.hazards[0].status = STAT.DISCOVERED;
    const c = await request(app).post('/alerts/1/resolve').send({});
    expect(c.status).toBe(403);
    expect(mockState.writes).toHaveLength(0);
    expect(findRow(1).status).toBe(STAT.DISCOVERED);
  });

  it('DB 未连接时状态流转 fail-closed（503），不返回假成功', async () => {
    isConnected.mockReturnValue(false);
    const res = await request(app).post('/alerts/1/process').send({});
    expect(res.status).toBe(503);
    expect(res.body.message).toContain('fail-closed');
    expect(mockState.writes).toHaveLength(0);
  });
});

describe('10. 告警接口不写入任何非标准状态值', () => {
  it('process / resolve / batch-resolve 的 status 字面量全部是标准四态', async () => {
    mockState.hazards.push(hazardRow({ id: 1, status: STAT.DISCOVERED }));
    mockState.hazards.push(hazardRow({ id: 2, status: STAT.PROCESSING }));
    mockState.hazards.push(hazardRow({ id: 3, status: STAT.PROCESSING }));

    await request(app).post('/alerts/1/process').send({});
    await request(app).post('/alerts/2/resolve').send({});
    const batch = await request(app).post('/alerts/batch-resolve').send({ ids: [3] });

    expect(batch.status).toBe(200);
    const written = writtenStatusValues();
    expect(written.length).toBeGreaterThan(0);
    for (const v of written) {
      expect(hazardService.CANONICAL_STATUSES).toContain(v);
    }
    // 反向断言：历史中文状态绝不作为写入值出现
    expect(written).not.toContain('处理中');
    expect(written).not.toContain('已关闭');
    expect(written).not.toContain('待处理');
    // 全量写入 SQL 中也不得出现这些字面量
    const allSql = mockState.writes.map((w) => w.sql).join('\n');
    expect(allSql).not.toMatch(/'处理中'/);
    expect(allSql).not.toMatch(/'已关闭'/);
    expect(allSql).not.toMatch(/'待处理'/);
  });
});
