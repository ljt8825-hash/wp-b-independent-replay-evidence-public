/**
 * HSE-LEGACY-HAZARD-STATE-GUARD-01 状态保护单测（main 基线 69c0d181 上的 /api/hazards）
 *
 * 隔离策略：全部外部依赖 mock；不连真实 DB、零生产写入。
 * 覆盖任务书 A.3 十三项业务行为测试（记录实际执行 SQL / 事务步骤，非仅检查字符串）：
 *   1. discovered 可以提交整改
 *   2. processing 可以提交复查
 *   3. discovered 不能直接提交复查
 *   4. closed 不能再次整改
 *   5. 通用 update 不能修改 status
 *   6. 通用 update 不能修改 isResolved
 *   7. 通用 update 不能修改 reviewerId/reviewResult/reviewDate
 *   8. 直接 close 不得关闭隐患（fail-closed）
 *   9. review 写入口保持禁用
 *  10. 数据库不可用时状态写入 fail-closed（内存模式不允许伪造成功）
 *  11. 两个并发状态请求只有合法的一个能够成功（FOR UPDATE 后重校验）
 *  12. 事务失败后状态不发生部分提交（ROLLBACK）
 *  13. 风险点联动不得在状态更新失败时提前执行
 */
jest.mock('../config/db', () => ({
  pool: {
    query: jest.fn(),
    connect: jest.fn(),
  },
  isConnected: jest.fn(() => true),
}));
jest.mock('../middleware/upload', () => ({
  getFileUrl: jest.fn((v) => v),
  fixFilenameEncoding: jest.fn((v) => v),
}));
jest.mock('../routes/audit', () => ({ auditLog: jest.fn(() => Promise.resolve()) }));
jest.mock('../services/hseEventSyncService', () => ({ syncHazard: jest.fn(() => Promise.resolve()) }));
jest.mock('../services/notificationService', () => ({
  createNotification: jest.fn(() => Promise.resolve()),
}));
jest.mock('../config/hseRules', () => ({
  getHazardLevels: jest.fn(() => []),
  getHazardStatusFlow: jest.fn(() => []),
  getHazardSources: jest.fn(() => []),
  getHazardCategories: jest.fn(() => []),
  getHazardExpiryRules: jest.fn(() => ({})),
  getHazardResponsibilityMatrix: jest.fn(() => ({})),
}));

const { pool, isConnected } = require('../config/db');
const service = require('../services/hazardService');

const REQ = { user: { id: 1, username: 'tester' }, ip: 'test' };

/** 模拟 hazards 表中目标行的当前状态（供锁后重校验与并发模拟） */
function makeMockClient({ currentStatus }) {
  const state = { status: currentStatus, updated: false };
  const client = {
    query: jest.fn(async (sql) => {
      const s = String(sql);
      if (s.includes('FOR UPDATE')) {
        if (state.missing) return { rows: [], rowCount: 0 };
        return { rows: [{ id: 9, status: state.status }], rowCount: 1 };
      }
      if (/\bUPDATE\s+hazards\b/.test(s)) {
        if (state.updateShouldFail) throw new Error('mock update failure');
        state.updated = true;
        const m = s.match(/SET status = '(\w+)'/);
        if (m) state.status = m[1];
        if (state.nextStatus) state.status = state.nextStatus;
        return {
          rows: [{
            id: 9, status: state.status, hazard_date: null, deadline_days: 30,
            description: '测试隐患', no: null, related_risk_id: 5, review_date: null,
          }],
          rowCount: 1,
        };
      }
      if (s === 'BEGIN' || s === 'COMMIT' || s === 'ROLLBACK') return { rows: [], rowCount: 0 };
      return { rows: [], rowCount: 0 };
    }),
    release: jest.fn(),
  };
  return { client, state };
}

/** 断言事务步骤完整：BEGIN → [FOR UPDATE] → ... → COMMIT（成功路径）/ ROLLBACK（失败路径） */
function steps(client) {
  return client.query.mock.calls.map(([sql]) => String(sql));
}

beforeEach(() => {
  jest.clearAllMocks();
  isConnected.mockReturnValue(true);
  pool.query.mockResolvedValue({ rows: [], rowCount: 0 });
  pool.connect.mockReset();
});

describe('A.1/A.2 状态流转（discovered → processing → pending_review）', () => {
  test('1. discovered 可以提交整改（事务 + FOR UPDATE + COMMIT）', async () => {
    const { client, state } = makeMockClient({ currentStatus: 'discovered' });
    pool.connect.mockResolvedValue(client);
    const r = await service.rectify({ id: '9' }, { rectification: '已修复' }, REQ);
    expect(r.error).toBeUndefined();
    expect(r.payload.isResolved).toBe('否');
    expect(steps(client).some((x) => /SET status = 'processing'/.test(x))).toBe(true);
    expect(state.updated).toBe(true);
    const s = steps(client);
    expect(s[0]).toBe('BEGIN');
    expect(s.some((x) => /FOR UPDATE/.test(x))).toBe(true);
    expect(s).toContain('COMMIT');
    expect(s.filter((x) => /UPDATE hazards/.test(x))).toHaveLength(1);
    expect(client.release).toHaveBeenCalledTimes(1);
  });

  test('2. processing 可以提交复查（discovered 直接提交被锁后校验拒绝）', async () => {
    const ok = makeMockClient({ currentStatus: 'processing' });
    pool.connect.mockResolvedValue(ok.client);
    const r = await service.submitReview({ id: '9' }, REQ);
    expect(r.error).toBeUndefined();
    expect(r.payload.isResolved).toBe('否');
    expect(steps(ok.client).some((x) => /SET status = 'pending_review'/.test(x))).toBe(true);
    expect(ok.state.updated).toBe(true);
    expect(steps(ok.client)).toContain('COMMIT');

    // 3. discovered 状态不能直接提交复查（锁后校验拒绝，无状态更新，事务回滚）
    const bad = makeMockClient({ currentStatus: 'discovered' });
    pool.connect.mockResolvedValue(bad.client);
    const r2 = await service.submitReview({ id: '9' }, REQ);
    expect(r2.error).toEqual({ code: -3, message: expect.stringContaining('不允许提交复查') });
    expect(bad.state.updated).toBe(false);
    expect(steps(bad.client)).toContain('ROLLBACK');
    expect(steps(bad.client).some((x) => /UPDATE hazards/.test(x))).toBe(false);
  });

  test('4. closed 不能再次整改（锁后校验拒绝）', async () => {
    const { client, state } = makeMockClient({ currentStatus: 'closed' });
    pool.connect.mockResolvedValue(client);
    const r = await service.rectify({ id: '9' }, { rectification: '再改' }, REQ);
    expect(r.error).toEqual({ code: -3, message: expect.stringContaining('不允许整改') });
    expect(state.updated).toBe(false);
    expect(steps(client)).toContain('ROLLBACK');
  });

  test('4b. 记录不存在时事务回滚且不更新', async () => {
    const { client } = makeMockClient({ currentStatus: 'discovered' });
    client.query.mockImplementation(async (sql) => {
      if (String(sql).includes('FOR UPDATE')) return { rows: [], rowCount: 0 };
      return { rows: [], rowCount: 0 };
    });
    pool.connect.mockResolvedValue(client);
    const r = await service.rectify({ id: '9' }, {}, REQ);
    expect(r.error).toEqual({ code: -2, message: '隐患不存在' });
    expect(steps(client)).toContain('ROLLBACK');
  });
});

describe('A.1 通用 update 不得绕过状态机（显式拒绝，零 SQL）', () => {
  test('5. 通用 update 不能修改 status', async () => {
    const r = await service.update({ id: '9' }, { description: '改描述', status: 'closed' }, REQ);
    expect(r.error).toEqual({ code: -3, message: expect.stringContaining('不得修改状态或复查字段') });
    expect(pool.query).not.toHaveBeenCalled();
    expect(pool.connect).not.toHaveBeenCalled();
  });

  test('6. 通用 update 不能修改 isResolved（isResolved=是 曾可直通 closed）', async () => {
    const r = await service.update({ id: '9' }, { isResolved: '是' }, REQ);
    expect(r.error).toEqual({ code: -3, message: expect.stringContaining('isResolved') });
    expect(pool.query).not.toHaveBeenCalled();
  });

  test('7. 通用 update 不能修改 reviewerId/reviewResult/reviewDate', async () => {
    for (const body of [
      { reviewerId: 2 },
      { reviewResult: 'pass' },
      { reviewDate: '2026-11-28' },
    ]) {
      const r = await service.update({ id: '9' }, body, REQ);
      expect(r.error).toEqual({ code: -3, message: expect.stringContaining('不得修改状态或复查字段') });
    }
    expect(pool.query).not.toHaveBeenCalled();
  });

  test('5b. 普通隐患信息编辑仍按原契约放行（事务内 UPDATE 不含受保护列 + 版本记录）', async () => {
    const { client, state } = makeMockClient({ currentStatus: 'discovered' });
    pool.connect.mockResolvedValue(client);
    const r = await service.update({ id: '9' }, { description: '新描述' }, REQ);
    expect(r.error).toBeUndefined();
    const sqls = steps(client);
    const updateSql = sqls.find((x) => /UPDATE hazards SET/.test(x));
    expect(updateSql).toMatch(/UPDATE hazards SET/);
    expect(updateSql).not.toMatch(/status\s*=/);
    expect(updateSql).not.toMatch(/reviewer_id|review_result|review_date/);
    expect(sqls).toContain('COMMIT');
    expect(state.updated).toBe(true);
    expect(sqls.some((x) => /INSERT INTO hazard_versions/.test(x))).toBe(true);
  });

  test('5c. 创建接口不得指定状态字段（一律 discovered 起步）', async () => {
    for (const body of [{ description: 'x', status: 'closed' }, { description: 'x', isResolved: '是' }]) {
      const r = await service.create(body, REQ);
      expect(r.error).toEqual({ code: -3, message: expect.stringContaining('一律以 discovered 状态创建') });
    }
    expect(pool.query).not.toHaveBeenCalled();
  });
});

describe('A.1-D/E 复查与关闭入口的安全前提（FIX-09 适配：受保护入口已恢复）', () => {
  // FIX-09：产品决策要求恢复受权限控制的复查/关闭入口，旧的“恒 -3 零 SQL”断言已不适用。
  // 保留对“关闭必须有复查通过前提”的守护断言：无复查记录时 close 必须拒绝并回滚。
  test('8. 无复查通过记录时不得直接关闭（事务回滚，零状态更新）', async () => {
    const { client, state } = makeMockClient({ currentStatus: 'pending_review' });
    pool.connect.mockResolvedValue(client);
    const r = await service.close({ id: '9' }, { closeNote: 'x' }, REQ);
    expect(r.error).toEqual({ code: -3, message: expect.stringContaining('复查') });
    expect(state.updated).toBe(false);
    expect(steps(client)).toContain('ROLLBACK');
    expect(steps(client)).not.toContain('COMMIT');
    // 未识别操作人身份一律拒绝
    expect((await service.close({ id: '9' }, {}, { user: null })).error?.code).toBe(-3);
  });

  test('9. review 拒绝非法结果与冒用他人身份（零 SQL）', async () => {
    for (const body of [
      { reviewResult: 'maybe' },
      { reviewResult: 'pass', reviewerId: 999 },
      {},
    ]) {
      const r = await service.review({ id: '9' }, body, REQ);
      expect(r.error?.code).toBe(-3);
    }
    expect(pool.connect).not.toHaveBeenCalled();
    expect(pool.query).not.toHaveBeenCalled();
  });
});

describe('A.2-G 内存降级 fail-closed（状态流转不允许伪造成功）', () => {
  test('10. 数据库不可用时 rectify/submitReview 明确拒绝，不修改内存记录', async () => {
    isConnected.mockReturnValue(false);
    const r1 = await service.rectify({ id: '1' }, { rectification: 'x' }, REQ);
    expect(r1.error).toEqual({ code: -1, message: expect.stringContaining('fail-closed') });
    const r2 = await service.submitReview({ id: '1' }, REQ);
    expect(r2.error).toEqual({ code: -1, message: expect.stringContaining('fail-closed') });
    // 禁用的 review/close 在断连态同样拒绝
    expect((await service.review({ id: '1' }, { reviewResult: 'pass' }, REQ)).error).toBeDefined();
    expect((await service.close({ id: '1' }, {}, REQ)).error).toBeDefined();
  });
});

describe('A.1-F 并发与事务保护', () => {
  test('11. 两个并发状态请求只有合法的一个能够成功（锁后重校验）', async () => {
    // 模拟 FOR UPDATE 串行化：第一个事务 UPDATE 成功后行状态变为 processing，
    // 第二个事务拿到锁后重校验读到 processing → 被拒绝。
    const { client, state } = makeMockClient({ currentStatus: 'discovered' });
    pool.connect.mockResolvedValue(client);
    const first = await service.rectify({ id: '9' }, { rectification: 'A 先到' }, REQ);
    expect(first.error).toBeUndefined();
    expect(steps(client).filter((x) => /SET status = 'processing'/.test(x))).toHaveLength(1);

    const second = await service.rectify({ id: '9' }, { rectification: 'B 重复提交' }, REQ);
    expect(second.error).toEqual({ code: -3, message: expect.stringContaining('不允许整改') });
    expect(steps(client).filter((x) => x === 'COMMIT')).toHaveLength(1);
    expect(steps(client).filter((x) => x === 'ROLLBACK')).toHaveLength(1);
  });

  test('12. 事务失败后状态不发生部分提交（UPDATE 抛错 → ROLLBACK → 状态不变）', async () => {
    const { client, state } = makeMockClient({ currentStatus: 'discovered' });
    state.updateShouldFail = true;
    pool.connect.mockResolvedValue(client);
    await expect(service.rectify({ id: '9' }, { rectification: 'x' }, REQ)).rejects.toThrow('mock update failure');
    expect(steps(client)).toContain('BEGIN');
    expect(steps(client)).toContain('ROLLBACK');
    expect(steps(client)).not.toContain('COMMIT');
    expect(state.updated).toBe(false);
    expect(state.status).toBe('discovered');
    expect(client.release).toHaveBeenCalledTimes(1);
  });

  test('13. 风险点联动不得在状态更新失败时提前执行（成功流转 SQL 中亦无 risk_sources 写）', async () => {
    // 失败路径：状态校验拒绝 → 无任何 risk_sources 相关 SQL
    const bad = makeMockClient({ currentStatus: 'closed' });
    pool.connect.mockResolvedValue(bad.client);
    await service.rectify({ id: '9' }, {}, REQ);
    expect(steps(bad.client).some((x) => /risk_sources/i.test(x))).toBe(false);

    // 成功路径：rectify/submitReview 均不触发风险点联动（联动只属于复查通过语义，
    // 而复查写入口当前安全禁用）
    const ok = makeMockClient({ currentStatus: 'discovered' });
    pool.connect.mockResolvedValue(ok.client);
    await service.rectify({ id: '9' }, { rectification: 'x' }, REQ);
    expect(steps(ok.client).some((x) => /risk_sources/i.test(x))).toBe(false);

    const ok2 = makeMockClient({ currentStatus: 'processing' });
    pool.connect.mockResolvedValue(ok2.client);
    await service.submitReview({ id: '9' }, REQ);
    expect(steps(ok2.client).some((x) => /risk_sources/i.test(x))).toBe(false);

    // FIX-09：关闭入口在无复查通过记录时拒绝，且绝不触发 risk_sources 联动。
    const deniedClose = makeMockClient({ currentStatus: 'pending_review' });
    pool.connect.mockResolvedValue(deniedClose.client);
    const denied = await service.close({ id: '9' }, {}, REQ);
    expect(denied.error?.code).toBe(-3);
    expect(steps(deniedClose.client).some((x) => /risk_sources/i.test(x))).toBe(false);
    expect(steps(deniedClose.client)).not.toContain('COMMIT');
  });
});