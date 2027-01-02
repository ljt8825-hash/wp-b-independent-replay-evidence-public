/**
 * HSE-LEGACY-HAZARD-SAFE-CLOSURE-FIX-09 专项单测
 *
 * 目标：旧 hazards 链受权限控制的复查/正式关闭入口，覆盖：
 *   四状态（discovered/processing/pending_review/closed）、合法复查(pass/fail)、合法关闭、
 *   非法关闭（无复查/失败复查/记录不全/非法状态/重复关闭）、未授权、身份冒用、
 *   事务失败、行锁 FOR UPDATE、锁后重校验、真并发独立 client、审计/履历记录、
 *   数据库异常 fail-closed、普通编辑边界、旧数据兼容。
 *
 * 隔离：全部 mock，不连任何真实数据库；证据 JSON 落盘到 docs/.../evidence/，不以 stdout 冒充。
 */
const fs = require('fs');
const path = require('path');

jest.mock('../config/db', () => ({
  pool: { query: jest.fn(), connect: jest.fn() },
  isConnected: jest.fn(() => true),
}));
jest.mock('../middleware/upload', () => ({
  getFileUrl: jest.fn((v) => v),
  fixFilenameEncoding: jest.fn((v) => v),
}));
jest.mock('../routes/audit', () => ({ auditLog: jest.fn(() => Promise.resolve()) }));
jest.mock('../services/hseEventSyncService', () => ({ syncHazard: jest.fn(() => Promise.resolve()) }));
jest.mock('../services/notificationService', () => ({ createNotification: jest.fn(() => Promise.resolve()) }));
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

const REQ = { user: { id: 1, username: 'fix09-reviewer' }, ip: '127.0.0.1' };
const REQ_CLOSE = { user: { id: 2, username: 'fix09-closer' }, ip: '127.0.0.1' };

const EVIDENCE = [];
function record(caseId, input, output, steps = []) {
  EVIDENCE.push({
    caseId,
    at: new Date().toISOString(),
    input,
    output,
    sqlSteps: steps,
  });
}

afterAll(() => {
  const dir = path.resolve(__dirname, '../../docs/AI智能分析/HSE-LEGACY-HAZARD-SAFE-CLOSURE-FIX-09/evidence');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'fix09-unit-evidence.json'),
    JSON.stringify(
      {
        suite: 'HSE-LEGACY-HAZARD-SAFE-CLOSURE-FIX-09',
        generatedAt: new Date().toISOString(),
        isolation: 'mock-only; zero real DB connection',
        totalCases: EVIDENCE.length,
        cases: EVIDENCE,
      },
      null,
      2,
    ),
    'utf8',
  );
});

/** 构造共享 DB 行状态 + 独立 client（并发场景复用同一 state，模拟 FOR UPDATE 串行化） */
function makeState(overrides = {}) {
  return {
    row: {
      id: 9,
      status: 'pending_review',
      review_result: null,
      reviewer_id: null,
      review_date: null,
      related_risk_id: 5,
      hazard_date: null,
      deadline_days: 30,
      description: 'FIX09-E2E-测试隐患',
      no: null,
      checker: '',
      fixer: '',
      fix_date: null,
      remark: '',
      rectification: '',
      ...overrides,
    },
    deleted: false,
    updated: false,
    versions: [],
    logs: [],
    riskUpdates: [],
    lockCalls: 0,
  };
}

function makeClient(state, opts = {}) {
  const steps = [];
  const client = {
    query: jest.fn(async (sql, params) => {
      const s = String(sql);
      steps.push(s);
      if (s === 'BEGIN' || s === 'COMMIT' || s === 'ROLLBACK') return { rows: [], rowCount: 0 };

      if (s.includes('FOR UPDATE')) {
        if (opts.lockThrows) throw new Error('mock lock failure');
        state.lockCalls += 1;
        if (state.deleted) return { rows: [], rowCount: 0 };
        // 真并发：第一个拿锁者看到提交前状态；后续拿锁者看到已提交状态（模拟串行化）
        const lockRow = opts.lockStateResolver
          ? opts.lockStateResolver(state.lockCalls, state.row)
          : state.row;
        return { rows: [{ ...lockRow }], rowCount: 1 };
      }

      if (/INSERT INTO hazard_versions/.test(s)) {
        if (opts.versionThrows) throw new Error('mock version insert failure');
        state.versions.push({ changeType: params?.[1], summary: params?.[2] });
        return { rows: [], rowCount: 1 };
      }
      if (/INSERT INTO sys_operation_log/.test(s)) {
        if (opts.auditThrows) throw new Error('mock audit insert failure');
        state.logs.push({ action: params?.[2], detail: params?.[5] });
        return { rows: [], rowCount: 1 };
      }
      if (/UPDATE risk_sources/.test(s)) {
        if (opts.riskThrows) throw new Error('mock risk link failure');
        state.riskUpdates.push(params);
        return { rows: [], rowCount: 1 };
      }
      if (/UPDATE hazards/.test(s)) {
        if (opts.updateThrows) throw new Error('mock hazard update failure');
        const m = s.match(/SET status = '(\w+)'/);
        if (m) state.row.status = m[1];
        if (/reviewer_id = \$1/.test(s)) state.row.reviewer_id = params[0];
        if (/review_result = \$2/.test(s)) state.row.review_result = params[1];
        if (/review_date = COALESCE\(\$4/.test(s)) state.row.review_date = params[3] || '2026-11-30';
        if (/review_result = NULL/.test(s)) {
          state.row.review_result = null;
          state.row.reviewer_id = null;
          state.row.review_date = null;
        }
        state.updated = true;
        return { rows: [{ ...state.row }], rowCount: 1 };
      }
      return { rows: [], rowCount: 0 };
    }),
    release: jest.fn(),
  };
  return { client, steps };
}

beforeEach(() => {
  jest.clearAllMocks();
  isConnected.mockReturnValue(true);
  pool.query.mockResolvedValue({ rows: [], rowCount: 0 });
  pool.connect.mockReset();
});

function summary(r) {
  return r.error ? { code: r.error.code, message: r.error.message } : { ok: true, status: r.payload?.status };
}

// ===================== A. 普通编辑边界（closed 不可被普通业务修改） =====================
describe('A. 普通编辑边界', () => {
  test.each([
    ['discovered', true],
    ['processing', true],
    ['pending_review', false],
    ['closed', false],
  ])('A-%s 普通编辑放行=%s', async (status, allowed) => {
    const state = makeState({ status });
    const sqlLog = [];
    const client = {
      query: jest.fn(async (sql) => {
        const s = String(sql);
        sqlLog.push(s);
        if (s === 'BEGIN' || s === 'COMMIT' || s === 'ROLLBACK') return { rows: [], rowCount: 0 };
        if (/^WITH updated AS/.test(s)) {
          // 真实 DB：UPDATE ... WHERE status IN ('discovered','processing') 影响 0 行时进入状态区分分支。
          if (allowed) return { rows: [{ ...state.row, description: '改后描述' }], rowCount: 1 };
          return { rows: [], rowCount: 0 };
        }
        if (/^SELECT status FROM hazards/.test(s)) return { rows: [{ status }], rowCount: 1 };
        if (/SELECT version FROM public\.hazard_versions/.test(s)) return { rows: [], rowCount: 0 };
        if (/INSERT INTO hazard_versions/.test(s)) return { rows: [], rowCount: 1 };
        return { rows: [], rowCount: 0 };
      }),
      release: jest.fn(),
    };
    pool.connect.mockResolvedValue(client);
    const r = await service.update({ id: '9' }, { description: '改后描述' }, REQ);
    expect(Boolean(r.error)).toBe(!allowed);
    record(`A-ordinary-edit-${status}`, { status, body: { description: '改后描述' } }, summary(r), [
      String(sqlLog.find((s) => /^WITH updated AS/.test(s)) || ''),
    ]);
  });

  test('A-5 普通编辑夹带状态/复查字段被显式拒绝（零 SQL）', async () => {
    const r = await service.update({ id: '9' }, { status: 'closed', reviewResult: 'pass' }, REQ);
    expect(r.error?.code).toBe(-3);
    expect(pool.query).not.toHaveBeenCalled();
    record('A-protected-fields', { status: 'closed', reviewResult: 'pass' }, summary(r));
  });
});

// ===================== B. 复查入口 =====================
describe('B. 受权限控制的复查入口', () => {
  test('B-1 合法复查 pass：pending_review 保持待关闭，写入完整复查记录+履历+审计', async () => {
    const state = makeState();
    const { client, steps } = makeClient(state);
    pool.connect.mockResolvedValue(client);
    const r = await service.review({ id: '9' }, { reviewResult: 'pass', reviewNote: '整改达标' }, REQ);
    expect(r.error).toBeUndefined();
    expect(r.payload.status).toBe('pending_review');
    expect(state.row.review_result).toBe('pass');
    expect(state.row.reviewer_id).toBe(1);
    expect(state.versions.map((v) => v.changeType)).toEqual(['review', 'status_change']);
    expect(state.logs.map((l) => l.action)).toEqual(['review']);
    expect(steps.some((s) => s.includes('FOR UPDATE'))).toBe(true);
    expect(steps).toContain('COMMIT');
    expect(steps).not.toContain('ROLLBACK');
    expect(client.release).toHaveBeenCalledTimes(1);
    record('B-review-pass', { currentStatus: 'pending_review', reviewResult: 'pass' }, summary(r), steps);
  });

  test('B-2 合法复查 fail：pending_review → processing 回退整改（失败后业务处理明确）', async () => {
    const state = makeState();
    const { client, steps } = makeClient(state);
    pool.connect.mockResolvedValue(client);
    const r = await service.review({ id: '9' }, { reviewResult: 'fail', reviewNote: '未达标需返工' }, REQ);
    expect(r.error).toBeUndefined();
    expect(r.payload.status).toBe('processing');
    expect(state.row.review_result).toBe('fail');
    expect(state.versions.map((v) => v.changeType)).toEqual(['review', 'status_change']);
    expect(steps).toContain('COMMIT');
    record('B-review-fail', { currentStatus: 'pending_review', reviewResult: 'fail' }, summary(r), steps);
  });

  test('B-3 非法 reviewResult 拒绝（零 SQL）', async () => {
    const r = await service.review({ id: '9' }, { reviewResult: 'maybe' }, REQ);
    expect(r.error?.code).toBe(-3);
    expect(pool.connect).not.toHaveBeenCalled();
    record('B-review-illegal-result', { reviewResult: 'maybe' }, summary(r));
  });

  test('B-4 冒用他人 reviewerId 被拒绝（身份绑定登录态）', async () => {
    const r = await service.review({ id: '9' }, { reviewResult: 'pass', reviewerId: 999 }, REQ);
    expect(r.error?.code).toBe(-3);
    expect(pool.connect).not.toHaveBeenCalled();
    record('B-review-impersonation', { reviewerId: 999, loginUserId: 1 }, summary(r));
  });

  test('B-5 未识别登录用户拒绝复查', async () => {
    const r = await service.review({ id: '9' }, { reviewResult: 'pass' }, { user: null });
    expect(r.error?.code).toBe(-3);
    record('B-review-no-user', { user: null }, summary(r));
  });

  test('B-6 已复查合格待关闭时重复复查被拒绝', async () => {
    const state = makeState({ review_result: 'pass', reviewer_id: 1, review_date: '2026-11-30' });
    const { client, steps } = makeClient(state);
    pool.connect.mockResolvedValue(client);
    const r = await service.review({ id: '9' }, { reviewResult: 'fail' }, REQ);
    expect(r.error?.code).toBe(-3);
    expect(steps).toContain('ROLLBACK');
    expect(state.updated).toBe(false);
    record('B-review-duplicate', { reviewResult: 'fail', currentReviewResult: 'pass' }, summary(r), steps);
  });

  test('B-7 历史异常 review_result 拒绝并待业务裁决', async () => {
    const state = makeState({ review_result: '合格' });
    const { client, steps } = makeClient(state);
    pool.connect.mockResolvedValue(client);
    const r = await service.review({ id: '9' }, { reviewResult: 'pass' }, REQ);
    expect(r.error?.code).toBe(-3);
    expect(steps).toContain('ROLLBACK');
    record('B-review-legacy-abnormal', { currentReviewResult: '合格' }, summary(r), steps);
  });

  test.each(['discovered', 'processing', 'closed'])('B-8-%s 非法状态复查被拒绝', async (status) => {
    const state = makeState({ status });
    const { client, steps } = makeClient(state);
    pool.connect.mockResolvedValue(client);
    const r = await service.review({ id: '9' }, { reviewResult: 'pass' }, REQ);
    expect(r.error?.code).toBe(-3);
    expect(steps).toContain('ROLLBACK');
    record(`B-review-illegal-status-${status}`, { currentStatus: status }, summary(r), steps);
  });

  test('B-9 数据库断连时复查 fail-closed（-1，零事务）', async () => {
    isConnected.mockReturnValue(false);
    const r = await service.review({ id: '9' }, { reviewResult: 'pass' }, REQ);
    expect(r.error).toEqual({ code: -1, message: expect.stringContaining('fail-closed') });
    expect(pool.connect).not.toHaveBeenCalled();
    record('B-review-db-down', { isConnected: false }, summary(r));
  });

  test('B-10 记录不存在时复查返回 -2 且回滚', async () => {
    const state = makeState();
    state.deleted = true;
    const { client, steps } = makeClient(state);
    pool.connect.mockResolvedValue(client);
    const r = await service.review({ id: '9' }, { reviewResult: 'pass' }, REQ);
    expect(r.error).toEqual({ code: -2, message: '隐患不存在' });
    expect(steps).toContain('ROLLBACK');
    record('B-review-not-found', { id: 9 }, summary(r), steps);
  });
});

// ===================== C. 关闭入口 =====================
describe('C. 受权限控制的正式关闭入口', () => {
  test('C-1 合法关闭：pass + 完整复查记录 → closed，含正式关闭/状态变化/审计/风险联动', async () => {
    const state = makeState({ review_result: 'pass', reviewer_id: 1, review_date: '2026-11-30' });
    const { client, steps } = makeClient(state);
    pool.connect.mockResolvedValue(client);
    const r = await service.close({ id: '9' }, { closeNote: 'FIX09-E2E-关闭' }, REQ_CLOSE);
    expect(r.error).toBeUndefined();
    expect(r.payload.status).toBe('closed');
    expect(state.versions.map((v) => v.changeType)).toEqual(['close', 'status_change']);
    expect(state.logs.map((l) => l.action)).toEqual(['close']);
    expect(state.riskUpdates).toHaveLength(1);
    expect(steps.some((s) => s.includes('FOR UPDATE'))).toBe(true);
    expect(steps).toContain('COMMIT');
    record('C-close-legal', { currentStatus: 'pending_review', reviewResult: 'pass' }, summary(r), steps);
  });

  test('C-2 无复查记录直接关闭被拒绝（零状态更新）', async () => {
    const state = makeState();
    const { client, steps } = makeClient(state);
    pool.connect.mockResolvedValue(client);
    const r = await service.close({ id: '9' }, {}, REQ_CLOSE);
    expect(r.error?.code).toBe(-3);
    expect(state.updated).toBe(false);
    expect(steps).toContain('ROLLBACK');
    record('C-close-no-review', { reviewResult: null }, summary(r), steps);
  });

  test('C-3 复查 fail 后关闭被拒绝', async () => {
    const state = makeState({ review_result: 'fail', reviewer_id: 1, review_date: '2026-11-30' });
    const { client, steps } = makeClient(state);
    pool.connect.mockResolvedValue(client);
    const r = await service.close({ id: '9' }, {}, REQ_CLOSE);
    expect(r.error?.code).toBe(-3);
    expect(steps).toContain('ROLLBACK');
    record('C-close-review-fail', { reviewResult: 'fail' }, summary(r), steps);
  });

  test.each([
    ['缺复查人', { review_result: 'pass', reviewer_id: null, review_date: '2026-11-30' }],
    ['缺复查日期', { review_result: 'pass', reviewer_id: 1, review_date: null }],
  ])('C-4 %s 时关闭被拒绝', async (label, overrides) => {
    const state = makeState(overrides);
    const { client, steps } = makeClient(state);
    pool.connect.mockResolvedValue(client);
    const r = await service.close({ id: '9' }, {}, REQ_CLOSE);
    expect(r.error?.code).toBe(-3);
    expect(steps).toContain('ROLLBACK');
    record(`C-close-incomplete-${label}`, overrides, summary(r), steps);
  });

  test.each(['discovered', 'processing', 'closed'])('C-5-%s 非法状态关闭被拒绝', async (status) => {
    const state = makeState({ status, review_result: 'pass', reviewer_id: 1, review_date: '2026-11-30' });
    const { client, steps } = makeClient(state);
    pool.connect.mockResolvedValue(client);
    const r = await service.close({ id: '9' }, {}, REQ_CLOSE);
    expect(r.error?.code).toBe(-3);
    expect(steps).toContain('ROLLBACK');
    record(`C-close-illegal-status-${status}`, { currentStatus: status }, summary(r), steps);
  });

  test('C-6 重复关闭（已 closed）被拒绝，无状态回退', async () => {
    const state = makeState({ status: 'closed', review_result: 'pass', reviewer_id: 1, review_date: '2026-11-30' });
    const { client, steps } = makeClient(state);
    pool.connect.mockResolvedValue(client);
    const r = await service.close({ id: '9' }, {}, REQ_CLOSE);
    expect(r.error?.code).toBe(-3);
    expect(steps).toContain('ROLLBACK');
    record('C-close-duplicate', { currentStatus: 'closed' }, summary(r), steps);
  });

  test('C-7 未识别关闭人身份拒绝', async () => {
    const r = await service.close({ id: '9' }, {}, { user: null });
    expect(r.error?.code).toBe(-3);
    record('C-close-no-user', { user: null }, summary(r));
  });

  test('C-8 数据库断连时关闭 fail-closed（-1，零事务）', async () => {
    isConnected.mockReturnValue(false);
    const r = await service.close({ id: '9' }, {}, REQ_CLOSE);
    expect(r.error).toEqual({ code: -1, message: expect.stringContaining('fail-closed') });
    expect(pool.connect).not.toHaveBeenCalled();
    record('C-close-db-down', { isConnected: false }, summary(r));
  });
});

// ===================== D. 事务 / 行锁 / 并发 / 异常 =====================
describe('D. 事务、行锁、并发与异常 fail-closed', () => {
  test('D-1 UPDATE 抛错 → ROLLBACK 且无 COMMIT（异常由 controller 归一 -1）', async () => {
    const state = makeState();
    const { client, steps } = makeClient(state, { updateThrows: true });
    pool.connect.mockResolvedValue(client);
    await expect(service.review({ id: '9' }, { reviewResult: 'pass' }, REQ)).rejects.toThrow('mock hazard update failure');
    expect(steps).toContain('BEGIN');
    expect(steps).toContain('ROLLBACK');
    expect(steps).not.toContain('COMMIT');
    expect(client.release).toHaveBeenCalledTimes(1);
    record('D-tx-update-failure', { failure: 'UPDATE hazards' }, { thrown: true, rolledBack: true }, steps);
  });

  test('D-2 审计写入失败 → ROLLBACK（审计与状态同生共死）', async () => {
    const state = makeState({ review_result: 'pass', reviewer_id: 1, review_date: '2026-11-30' });
    const { client, steps } = makeClient(state, { auditThrows: true });
    pool.connect.mockResolvedValue(client);
    await expect(service.close({ id: '9' }, {}, REQ_CLOSE)).rejects.toThrow('mock audit insert failure');
    expect(steps).toContain('ROLLBACK');
    expect(steps).not.toContain('COMMIT');
    record('D-tx-audit-failure', { failure: 'sys_operation_log INSERT' }, { thrown: true, rolledBack: true }, steps);
  });

  test('D-3 风险点联动失败 → ROLLBACK（不允许部分提交）', async () => {
    const state = makeState({ review_result: 'pass', reviewer_id: 1, review_date: '2026-11-30' });
    const { client, steps } = makeClient(state, { riskThrows: true });
    pool.connect.mockResolvedValue(client);
    await expect(service.close({ id: '9' }, {}, REQ_CLOSE)).rejects.toThrow(/风险点联动失败/);
    expect(steps).toContain('ROLLBACK');
    expect(steps).not.toContain('COMMIT');
    record('D-tx-risk-link-failure', { failure: 'risk_sources UPDATE' }, { thrown: true, rolledBack: true }, steps);
  });

  test('D-4 行锁后重校验：锁内读到状态已变更 → 拒绝（无 UPDATE）', async () => {
    const state = makeState({ status: 'pending_review' });
    const { client, steps } = makeClient(state, {
      // 第一次 FOR UPDATE 读 pending_review，第二次（模拟他人已提交）读 closed
      lockStateResolver: (n, row) => (n === 1 ? { ...row } : { ...row, status: 'closed' }),
    });
    pool.connect.mockResolvedValue(client);
    await service.review({ id: '9' }, { reviewResult: 'pass' }, REQ);
    await service.review({ id: '9' }, { reviewResult: 'pass' }, REQ);
    expect(steps.filter((s) => s.includes('FOR UPDATE'))).toHaveLength(2);
    expect(steps.filter((s) => /UPDATE hazards/.test(s))).toHaveLength(1);
    expect(steps.filter((s) => s === 'ROLLBACK')).toHaveLength(1);
    record('D-rowlock-recheck', { lockCalls: state.lockCalls }, { updates: 1, rollbacks: 1 }, steps);
  });

  test('D-5 真并发独立 client：两个关闭请求仅一个成功，另一个重复关闭被拒', async () => {
    const state = makeState({ review_result: 'pass', reviewer_id: 1, review_date: '2026-11-30' });
    const first = makeClient(state, {
      lockStateResolver: (n, row) => (n === 1 ? { ...row } : { ...row, status: 'closed' }),
    });
    const second = makeClient(state, {
      lockStateResolver: (n, row) => (n === 1 ? { ...row } : { ...row, status: 'closed' }),
    });
    pool.connect
      .mockResolvedValueOnce(first.client)
      .mockResolvedValueOnce(second.client);

    const [r1, r2] = await Promise.all([
      service.close({ id: '9' }, {}, REQ_CLOSE),
      service.close({ id: '9' }, {}, REQ_CLOSE),
    ]);
    expect(r1.error).toBeUndefined();
    expect(r2.error?.code).toBe(-3);
    expect(first.steps).toContain('COMMIT');
    expect(second.steps).toContain('ROLLBACK');
    expect(second.steps.some((s) => /UPDATE hazards/.test(s))).toBe(false);
    record(
      'D-concurrent-independent-clients',
      { clients: 2, mode: 'Promise.all' },
      { first: summary(r1), second: summary(r2), commits: 1 },
      [...first.steps, '--- second client ---', ...second.steps],
    );
  });

  test('D-6 锁失败（DB 异常）→ ROLLBACK 并抛出', async () => {
    const state = makeState();
    const { client, steps } = makeClient(state, { lockThrows: true });
    pool.connect.mockResolvedValue(client);
    await expect(service.review({ id: '9' }, { reviewResult: 'pass' }, REQ)).rejects.toThrow('mock lock failure');
    expect(steps).toContain('ROLLBACK');
    record('D-lock-failure', { failure: 'SELECT FOR UPDATE' }, { thrown: true, rolledBack: true }, steps);
  });

  test('D-7 履历写入失败 → ROLLBACK', async () => {
    const state = makeState();
    const { client, steps } = makeClient(state, { versionThrows: true });
    pool.connect.mockResolvedValue(client);
    await expect(service.review({ id: '9' }, { reviewResult: 'pass' }, REQ)).rejects.toThrow('mock version insert failure');
    expect(steps).toContain('ROLLBACK');
    record('D-version-failure', { failure: 'hazard_versions INSERT' }, { thrown: true, rolledBack: true }, steps);
  });

  test('D-8 完整链路 submit-review 清空历史复查痕迹（旧数据兼容）', async () => {
    const state = makeState({ status: 'processing', review_result: 'fail', reviewer_id: 1, review_date: '2026-11-01' });
    const { client, steps } = makeClient(state);
    pool.connect.mockResolvedValue(client);
    const r = await service.submitReview({ id: '9' }, REQ);
    expect(r.error).toBeUndefined();
    expect(state.row.status).toBe('pending_review');
    expect(state.row.review_result).toBeNull();
    expect(state.row.reviewer_id).toBeNull();
    expect(state.row.review_date).toBeNull();
    record('D-resubmit-clears-trace', { from: 'processing', priorReviewResult: 'fail' }, summary(r), steps);
  });

  test('D-9 语义区分：待复查失败返工合法（pending_review→processing），终态 closed 不可回退', async () => {
    // 1) 复查不合格回退 processing 是既有整改回路，合法且必须，不属于“状态回退违规”。
    const failState = makeState();
    const failClient = makeClient(failState);
    pool.connect.mockResolvedValueOnce(failClient.client);
    const failReview = await service.review({ id: '9' }, { reviewResult: 'fail' }, REQ);
    expect(failReview.error).toBeUndefined();
    expect(failReview.payload.status).toBe('processing');

    // 2) 禁止的是已终态 closed 回退：rectify/submitReview/review/close 全部拒绝。
    const terminalOps = [
      ['rectify', () => service.rectify({ id: '9' }, { rectification: 'x' }, REQ)],
      ['submitReview', () => service.submitReview({ id: '9' }, REQ)],
      ['review', () => service.review({ id: '9' }, { reviewResult: 'pass' }, REQ)],
      ['close', () => service.close({ id: '9' }, {}, REQ_CLOSE)],
    ];
    const rejected = [];
    for (const [name, op] of terminalOps) {
      const closedState = makeState({
        status: 'closed', review_result: 'pass', reviewer_id: 1, review_date: '2026-11-30',
      });
      const c = makeClient(closedState);
      pool.connect.mockResolvedValueOnce(c.client);
      const r = await op();
      expect(r.error?.code).toBe(-3);
      expect(c.steps).toContain('ROLLBACK');
      rejected.push(name);
    }
    record(
      'D-terminal-no-rollback-vs-fail-rework',
      { failPath: 'pending_review --fail--> processing', terminalStatus: 'closed' },
      { failReworkStatus: failReview.payload.status, terminalOpsRejected: rejected },
      failClient.steps,
    );
  });
});
