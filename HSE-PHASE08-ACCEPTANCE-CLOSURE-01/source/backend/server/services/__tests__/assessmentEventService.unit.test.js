/**
 * FIX01 WP-B · 事件服务状态机 / 幂等 / 补偿领取 / 并发安全单测（不连真实库）
 *
 * 覆盖：
 *   - 新事件登记 pending → 分发成功 → applied；
 *   - 唯一键冲突（23505）→ duplicate-event，不再分发；
 *   - 事件登记 DB 失败（非唯一键冲突）→ fail-closed 抛错，不静默放行；
 *   - 分发失败 → failed，retry_count 累加、错误信息落库、退避时间用 make_interval 写回；
 *   - retryPendingEvents 原子领取（FOR UPDATE SKIP LOCKED → 置 processing），
 *     成功置 applied，失败计入 failures；
 *   - 超过 maxRetries 的事件不再被选中；
 *   - listEvents 按状态只读回读。
 *
 * mock 策略：config/db pool（含 connect 客户端事务）；评分引擎与规则引擎仅保留被测调用点。
 */

jest.mock('../../config/db', () => ({
  pool: { query: jest.fn(), connect: jest.fn() },
  isConnected: jest.fn(() => true),
}));

jest.mock('../assessmentScoringEngine', () => ({
  findAssessmentTarget: jest.fn(async () => null),
  findCycleForDate: jest.fn(async () => ({ id: 1, cycle_name: '2026-12' })),
  getEmployeeWithManager: jest.fn(async () => null),
  addAutoDeduction: jest.fn(async () => null),
  removeAutoDeduction: jest.fn(async () => null),
  recalculateTarget: jest.fn(),
  logAudit: jest.fn(),
  TRANSMISSION_RATIO: 1,
  CHAIN_LEVEL: 1,
}));

jest.mock('../ruleEngine/engine', () => ({
  runCycleAdapters: jest.fn(),
}));

const { pool } = require('../../config/db');
const ruleEngine = require('../ruleEngine/engine');
const eventService = require('../assessmentEventService');

const VIOLATION_CREATED = 'VIOLATION_CREATED';

function makeClient() {
  return { query: jest.fn(async () => ({ rows: [] })), release: jest.fn() };
}

beforeEach(() => {
  pool.query.mockReset();
  pool.connect.mockReset();
  ruleEngine.runCycleAdapters.mockReset();
});

/** 让第一次 query 为事件 INSERT，后续 UPDATE 按状态捕获 */
function mockConsumeInsert(rowOverrides = {}) {
  pool.query.mockImplementation(async (sql) => {
    if (sql.trim().toUpperCase().startsWith('INSERT INTO HSE_ASSESSMENT_EVENT_LOG')) {
      return { rows: [{ id: 77, event_type: VIOLATION_CREATED, retry_count: 0, ...rowOverrides }] };
    }
    return { rows: [] };
  });
}

describe('assessmentEventService · consume 状态机', () => {
  it('新事件：登记 pending → 分发成功 → applied，返回 ok', async () => {
    ruleEngine.runCycleAdapters.mockResolvedValueOnce({ ok: true, affected: 1 });
    mockConsumeInsert();

    const res = await eventService.consume(VIOLATION_CREATED, { violationId: 2 });

    expect(res.ok).toBe(true);
    const updates = pool.query.mock.calls.filter((c) => c[0].includes('UPDATE hse_assessment_event_log'));
    expect(updates.length).toBe(1);
    expect(updates[0][1][0]).toBe('applied');
  });

  it('唯一键冲突 23505 → duplicate-event，不再分发、不回写', async () => {
    pool.query.mockRejectedValueOnce({ code: '23505' });
    const res = await eventService.consume(VIOLATION_CREATED, { violationId: 2 });

    expect(res.ok).toBe(false);
    expect(res.reason).toBe('duplicate-event');
    expect(ruleEngine.runCycleAdapters).not.toHaveBeenCalled();
    const updates = pool.query.mock.calls.filter((c) => c[0].includes('UPDATE hse_assessment_event_log'));
    expect(updates.length).toBe(0);
  });

  it('登记 DB 失败（非唯一键冲突）→ fail-closed 抛错，不分发', async () => {
    const dbError = new Error('connection refused');
    dbError.code = 'ECONNREFUSED';
    pool.query.mockRejectedValueOnce(dbError);
    await expect(eventService.consume(VIOLATION_CREATED, { violationId: 2 })).rejects.toThrow('connection refused');
    expect(ruleEngine.runCycleAdapters).not.toHaveBeenCalled();
  });

  it('分发失败 → failed，retry_count 累加，错误信息落库，退避用 make_interval 数字秒', async () => {
    ruleEngine.runCycleAdapters.mockRejectedValueOnce(new Error('adapter boom'));
    mockConsumeInsert({ retry_count: 1 });

    await expect(eventService.consume(VIOLATION_CREATED, { violationId: 2 })).rejects.toThrow('adapter boom');

    const failUpdate = pool.query.mock.calls.find(
      (c) => c[0].includes('UPDATE hse_assessment_event_log') && c[1][0] === 'failed'
    );
    expect(failUpdate).toBeTruthy();
    // retry_count = 既有 1 + 1 = 2
    expect(failUpdate[1][2]).toBe(2);
    // 错误信息落库
    expect(failUpdate[1][1]).toBe('adapter boom');
    // 退避时间：SQL 用 make_interval(secs => $n)，参数为数字秒（60），不再拼接 INTERVAL 文本
    expect(failUpdate[0]).toContain('make_interval(secs =>');
    expect(typeof failUpdate[1][3]).toBe('number');
    expect(failUpdate[1][3]).toBe(60);
  });
});

describe('assessmentEventService · 补偿领取 retryPendingEvents（并发安全）', () => {
  async function setupClaim(rows) {
    const client = makeClient();
    pool.connect.mockResolvedValue(client);
    // SELECT eligible FOR UPDATE SKIP LOCKED
    client.query.mockImplementation(async (sql) => {
      if (sql.includes('FOR UPDATE SKIP LOCKED')) return { rows };
      return { rows: [] };
    });
    // 分发阶段的 applied/failed 回走走 pool.query
    pool.query.mockResolvedValue({ rows: [] });
    return client;
  }

  it('单事务内 FOR UPDATE SKIP LOCKED 领取并置 processing，成功置 applied', async () => {
    const rows = [
      { id: 1, event_type: VIOLATION_CREATED, event_key: 'VIOLATION_CREATED:2', payload: { violationId: 2 }, retry_count: 0 },
    ];
    const client = await setupClaim(rows);
    ruleEngine.runCycleAdapters.mockResolvedValueOnce({ ok: true, affected: 1 });

    const out = await eventService.retryPendingEvents({ limit: 100, maxRetries: 5 });

    expect(out.replayed).toBe(1);
    expect(out.failures).toBe(0);
    // 领取事务：BEGIN → SELECT ... FOR UPDATE SKIP LOCKED → UPDATE 置 processing → COMMIT
    expect(client.query.mock.calls[0][0]).toBe('BEGIN');
    expect(client.query.mock.calls[1][0]).toContain('FOR UPDATE SKIP LOCKED');
    const claimUpdate = client.query.mock.calls[2][0];
    expect(claimUpdate).toContain('status = $1');
    expect(client.query.mock.calls[3][0]).toBe('COMMIT');
    expect(client.query.mock.calls[2][1][0]).toBe('processing');
    // 领取后分发成功，pool.query 回写 applied
    const applied = pool.query.mock.calls.find(
      (c) => c[0].includes('UPDATE hse_assessment_event_log') && c[1][0] === 'applied'
    );
    expect(applied).toBeTruthy();
    expect(client.release).toHaveBeenCalled();
  });

  it('第 1 条成功、第 2 条再次失败：replayed=1，failures=1，失败条回写 failed', async () => {
    const rows = [
      { id: 1, event_type: VIOLATION_CREATED, event_key: 'VIOLATION_CREATED:2', payload: { violationId: 2 }, retry_count: 0 },
      { id: 2, event_type: VIOLATION_CREATED, event_key: 'VIOLATION_CREATED:3', payload: { violationId: 3 }, retry_count: 2 },
    ];
    await setupClaim(rows);
    ruleEngine.runCycleAdapters
      .mockResolvedValueOnce({ ok: true, affected: 1 })
      .mockRejectedValueOnce(new Error('still down'));

    const out = await eventService.retryPendingEvents({ limit: 100, maxRetries: 5 });

    expect(out.replayed).toBe(1);
    expect(out.failures).toBe(1);
    expect(out.items[1].error).toBe('still down');
  });

  it('领取事务异常时 ROLLBACK 并释放客户端，不吞错', async () => {
    const client = makeClient();
    pool.connect.mockResolvedValue(client);
    client.query.mockRejectedValueOnce(new Error('claim boom'));

    await expect(eventService.retryPendingEvents({ maxRetries: 5 })).rejects.toThrow('claim boom');
    expect(client.query.mock.calls.some((c) => c[0] === 'ROLLBACK')).toBe(true);
    expect(client.release).toHaveBeenCalled();
  });

  it('超过 maxRetries 的事件不在领取 SQL 条件中被遗漏（SQL 含 retry_count 与 stale 领取条件）', async () => {
    const client = makeClient();
    pool.connect.mockResolvedValue(client);
    client.query.mockResolvedValue({ rows: [] });

    const out = await eventService.retryPendingEvents({ maxRetries: 5 });
    expect(out.replayed).toBe(0);
    const selectSql = client.query.mock.calls[1][0];
    expect(selectSql).toContain('retry_count');
    expect(selectSql).toContain('FOR UPDATE SKIP LOCKED');
    expect(selectSql).toContain('claimed_at');
  });
});

describe('assessmentEventService · listEvents 只读回读', () => {
  it('带 status 过滤时 WHERE 含 status，参数绑定正确', async () => {
    pool.query.mockResolvedValueOnce({ rows: [{ id: 1, status: 'applied' }] });
    const rows = await eventService.listEvents({ status: 'applied' });
    expect(rows[0].status).toBe('applied');
    const sql = pool.query.mock.calls[0][0];
    expect(sql).toContain('status = $1');
  });
});
