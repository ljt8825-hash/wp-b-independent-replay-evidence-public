/**
 * HSE-DESKTOP-MULTIWORKSTREAM-ACCEPTANCE-FIX-02
 * 隐患四个正式状态流转动作的「事务内履历 + 事务内审计」专项测试。
 *
 * 设计要点：
 *   - hazardService 使用真实实现，绝不 mock 状态机本身；
 *   - 只把 pg 驱动替换为内存假库，假库记录每条 SQL / 参数并按真实语义维护行状态，
 *     同时模拟 BEGIN / COMMIT / ROLLBACK 的快照回滚；
 *   - 因此断言的是真实 SQL 调用、事务顺序、最终数据状态与失败回滚，而非 HTTP 200。
 *
 * 覆盖：rectify / submitReview / review / close 四动作的成功履历与审计、失败回滚、
 * 操作人/隐患 ID 对应关系、清空上一轮复查痕迹的原逻辑保持不变。
 */
jest.mock('../config/db', () => ({
  pool: { query: jest.fn(), connect: jest.fn() },
  isConnected: jest.fn(() => true),
  testConnection: jest.fn(),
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
const { auditLog } = require('../routes/audit');
const service = require('../services/hazardService');

const HAZARD_ID = 90210;
const ACTORS = {
  rectify: { id: 101, username: 'fix02-rectifier', ip: '10.0.0.101' },
  submitReview: { id: 102, username: 'fix02-submitter', ip: '10.0.0.102' },
  review: { id: 103, username: 'fix02-reviewer', ip: '10.0.0.103' },
  close: { id: 104, username: 'fix02-closer', ip: '10.0.0.104' },
};
const reqOf = (kind) => ({ user: { id: ACTORS[kind].id, username: ACTORS[kind].username, role: 'safety_manager' }, ip: ACTORS[kind].ip });

function hazardRow(over = {}) {
  return {
    id: HAZARD_ID,
    status: 'discovered',
    is_deleted: false,
    level: '一般',
    description: 'FIX02-事务履历测试隐患',
    location: '测试地点',
    review_result: null,
    reviewer_id: null,
    review_date: null,
    related_risk_id: null,
    hazard_date: '2026-12-04',
    deadline_days: 7,
    no: 'HZ-FIX02-001',
    checker: '检查人',
    fixer: null,
    fix_date: null,
    remark: null,
    rectification: null,
    corrector_id: null,
    created_at: '2026-12-04T00:00:00.000Z',
    updated_at: '2026-12-04T00:00:00.000Z',
    ...over,
  };
}

/**
 * 内存假库：真实记录 SQL 顺序与参数，维护 hazards 行、hazard_versions、sys_operation_log。
 * opts.failVersionOf = changeType：指定履历写入抛错；opts.failAudit = true：审计写入抛错。
 */
function makeFakeDb(over = {}, opts = {}) {
  const state = {
    row: hazardRow(over),
    versions: [],
    audits: [],
    writes: [],
    steps: [],
    snapshot: null,
    rollbackCount: 0,
    commitCount: 0,
  };

  const client = {
    query: jest.fn(async (sql, params = []) => {
      const s = String(sql);
      state.steps.push(s);

      if (/^\s*BEGIN\s*$/i.test(s)) {
        state.snapshot = {
          row: { ...state.row },
          versions: state.versions.length,
          audits: state.audits.length,
          writes: state.writes.length,
        };
        return { rows: [], rowCount: 0 };
      }
      if (/^\s*COMMIT\s*$/i.test(s)) {
        state.commitCount += 1;
        state.snapshot = null;
        return { rows: [], rowCount: 0 };
      }
      if (/^\s*ROLLBACK\s*$/i.test(s)) {
        state.rollbackCount += 1;
        if (state.snapshot) {
          state.row = { ...state.snapshot.row };
          state.versions.length = state.snapshot.versions;
          state.audits.length = state.snapshot.audits;
          state.writes.length = state.snapshot.writes;
          state.snapshot = null;
        }
        return { rows: [], rowCount: 0 };
      }
      if (/SELECT[\s\S]*FROM hazards[\s\S]*FOR UPDATE/i.test(s)) {
        return { rows: [{ ...state.row }], rowCount: 1 };
      }
      if (/WITH updated AS[\s\S]*UPDATE hazards SET is_deleted = true/i.test(s)) {
        state.row.is_deleted = true;
        state.writes.push({ sql: s, params: [...params] });
        return { rows: [{ id: state.row.id }], rowCount: 1 };
      }
      if (/^\s*UPDATE hazards\b/i.test(s)) {
        const m = s.match(/status\s*=\s*'([^']+)'/i);
        if (m) state.row.status = m[1];
        if (/reviewer_id\s*=\s*NULL/i.test(s)) {
          state.row.reviewer_id = null;
          state.row.review_result = null;
          state.row.review_date = null;
        }
        if (/reviewer_id\s*=\s*\$1/i.test(s)) {
          state.row.reviewer_id = params[0];
          state.row.review_result = params[1];
          state.row.review_date = params[2] || '2026-12-04';
        }
        state.writes.push({ sql: s, params: [...params] });
        return { rows: [{ ...state.row }], rowCount: 1 };
      }
      if (/INSERT INTO hazard_versions/i.test(s)) {
        const changeType = params[1];
        if (opts.failVersionOf === changeType) throw new Error(`mock version insert failure: ${changeType}`);
        state.versions.push({
          hazardId: params[0],
          changeType,
          summary: params[2],
          changedBy: params[3],
        });
        return { rows: [], rowCount: 1 };
      }
      if (/INSERT INTO sys_operation_log/i.test(s)) {
        if (opts.failAudit) throw new Error('mock audit insert failure');
        state.audits.push({
          userId: params[0],
          username: params[1],
          action: params[2],
          description: params[3],
          ip: params[4],
          detail: params[5] ? JSON.parse(params[5]) : null,
        });
        return { rows: [], rowCount: 1 };
      }
      if (/UPDATE risk_sources/i.test(s)) return { rows: [], rowCount: 1 };
      return { rows: [], rowCount: 0 };
    }),
    release: jest.fn(),
  };
  return { state, client };
}

function useFake(db) {
  pool.connect.mockReset();
  pool.connect.mockResolvedValue(db.client);
  pool.query.mockReset();
  pool.query.mockResolvedValue({ rows: [], rowCount: 0 });
  isConnected.mockReturnValue(true);
}

function changeTypes(db) {
  return db.state.versions.map((v) => v.changeType);
}

function actions(db) {
  return db.state.audits.map((a) => a.action);
}

beforeEach(() => {
  jest.clearAllMocks();
  isConnected.mockReturnValue(true);
  pool.query.mockResolvedValue({ rows: [], rowCount: 0 });
  pool.connect.mockReset();
});

// ===== 1~3. rectify 成功：状态 / 履历 / 审计 =====
describe('rectify 整改提交', () => {
  test('1. rectify 成功后状态为 processing，事务顺序为 BEGIN→FOR UPDATE→UPDATE→履历→审计→COMMIT', async () => {
    const db = makeFakeDb({ status: 'discovered' });
    useFake(db);
    const r = await service.rectify({ id: String(HAZARD_ID) }, { rectification: '已加装井盖' }, reqOf('rectify'));
    expect(r.error).toBeUndefined();
    expect(r.payload.status).toBe('processing');
    expect(db.state.row.status).toBe('processing');
    expect(db.state.commitCount).toBe(1);
    expect(db.state.rollbackCount).toBe(0);

    const s = db.state.steps;
    const idx = (re) => s.findIndex((x) => re.test(x));
    expect(s[0]).toBe('BEGIN');
    expect(idx(/FOR UPDATE/)).toBeGreaterThan(0);
    expect(idx(/UPDATE hazards/)).toBeGreaterThan(idx(/FOR UPDATE/));
    expect(idx(/INSERT INTO hazard_versions/)).toBeGreaterThan(idx(/UPDATE hazards/));
    expect(idx(/INSERT INTO sys_operation_log/)).toBeGreaterThan(idx(/INSERT INTO hazard_versions/));
    expect(s.indexOf('COMMIT')).toBe(s.length - 1);
  });

  test('2. rectify 成功后写入整改提交履历和状态变化履历（含操作人）', async () => {
    const db = makeFakeDb({ status: 'discovered' });
    useFake(db);
    await service.rectify({ id: String(HAZARD_ID) }, { rectification: '已加装井盖' }, reqOf('rectify'));
    expect(changeTypes(db)).toEqual(['rectify', 'status_change']);
    expect(db.state.versions[0]).toMatchObject({
      hazardId: String(HAZARD_ID),
      changedBy: ACTORS.rectify.username,
    });
    expect(db.state.versions[0].summary).toContain('整改提交');
    expect(db.state.versions[1].summary).toContain('discovered → processing');
  });

  test('3. rectify 成功后 sys_operation_log 记录 rectify 操作审计', async () => {
    const db = makeFakeDb({ status: 'discovered' });
    useFake(db);
    await service.rectify({ id: String(HAZARD_ID) }, { rectification: '已加装井盖' }, reqOf('rectify'));
    expect(actions(db)).toEqual(['rectify']);
    expect(db.state.audits[0]).toMatchObject({
      userId: ACTORS.rectify.id,
      username: ACTORS.rectify.username,
      ip: ACTORS.rectify.ip,
      description: `隐患整改提交 ID=${HAZARD_ID}`,
    });
    expect(db.state.audits[0].detail).toMatchObject({
      hazardId: String(HAZARD_ID),
      previousStatus: 'discovered',
      nextStatus: 'processing',
      operatorId: ACTORS.rectify.id,
    });
  });
});

// ===== 4~6. submitReview 成功：状态 / 履历 / 审计 + 清空复查痕迹 =====
describe('submitReview 提交复查', () => {
  test('4. submitReview 成功后状态为 pending_review，同事务清空上一轮复查痕迹', async () => {
    const db = makeFakeDb({
      status: 'processing',
      reviewer_id: 999,
      review_result: 'fail',
      review_date: '2026-12-01',
    });
    useFake(db);
    const r = await service.submitReview({ id: String(HAZARD_ID) }, reqOf('submitReview'));
    expect(r.error).toBeUndefined();
    expect(r.payload.status).toBe('pending_review');
    expect(db.state.row.status).toBe('pending_review');
    expect(db.state.row.reviewer_id).toBeNull();
    expect(db.state.row.review_result).toBeNull();
    expect(db.state.row.review_date).toBeNull();
    expect(db.state.commitCount).toBe(1);
    expect(db.state.steps[0]).toBe('BEGIN');
    expect(db.state.steps[db.state.steps.length - 1]).toBe('COMMIT');
  });

  test('5. submitReview 成功后写入提交复查履历和状态变化履历', async () => {
    const db = makeFakeDb({ status: 'processing' });
    useFake(db);
    await service.submitReview({ id: String(HAZARD_ID) }, reqOf('submitReview'));
    expect(changeTypes(db)).toEqual(['submit_review', 'status_change']);
    expect(db.state.versions[0]).toMatchObject({
      hazardId: String(HAZARD_ID),
      changedBy: ACTORS.submitReview.username,
    });
    expect(db.state.versions[0].summary).toContain('提交复查');
    expect(db.state.versions[1].summary).toContain('processing → pending_review');
  });

  test('6. submitReview 成功后 sys_operation_log 记录 submit_review 操作审计', async () => {
    const db = makeFakeDb({ status: 'processing' });
    useFake(db);
    await service.submitReview({ id: String(HAZARD_ID) }, reqOf('submitReview'));
    expect(actions(db)).toEqual(['submit_review']);
    expect(db.state.audits[0]).toMatchObject({
      userId: ACTORS.submitReview.id,
      username: ACTORS.submitReview.username,
      description: `提交隐患复查 ID=${HAZARD_ID}`,
    });
    expect(db.state.audits[0].detail).toMatchObject({
      hazardId: String(HAZARD_ID),
      previousStatus: 'processing',
      nextStatus: 'pending_review',
      previousReviewCleared: true,
      operatorId: ACTORS.submitReview.id,
    });
  });
});

// ===== 7~9. 失败必须整体回滚，零部分提交 =====
describe('失败回滚（不允许部分成功）', () => {
  test('7. rectify 履历写入失败 → ROLLBACK，状态保持 discovered，零 UPDATE 生效', async () => {
    const db = makeFakeDb({ status: 'discovered' }, { failVersionOf: 'rectify' });
    useFake(db);
    await expect(
      service.rectify({ id: String(HAZARD_ID) }, { rectification: 'x' }, reqOf('rectify'))
    ).rejects.toThrow('mock version insert failure');
    expect(db.state.row.status).toBe('discovered');
    expect(db.state.rollbackCount).toBe(1);
    expect(db.state.commitCount).toBe(0);
    expect(db.state.versions).toHaveLength(0);
    expect(db.state.audits).toHaveLength(0);
  });

  test('8. submitReview 履历写入失败 → ROLLBACK，状态保持 processing 且复查痕迹未被清空', async () => {
    const db = makeFakeDb(
      { status: 'processing', reviewer_id: 999, review_result: 'fail', review_date: '2026-12-01' },
      { failVersionOf: 'submit_review' }
    );
    useFake(db);
    await expect(
      service.submitReview({ id: String(HAZARD_ID) }, reqOf('submitReview'))
    ).rejects.toThrow('mock version insert failure');
    expect(db.state.row.status).toBe('processing');
    expect(db.state.row.reviewer_id).toBe(999);
    expect(db.state.row.review_result).toBe('fail');
    expect(db.state.row.review_date).toBe('2026-12-01');
    expect(db.state.rollbackCount).toBe(1);
    expect(db.state.commitCount).toBe(0);
    expect(db.state.versions).toHaveLength(0);
    expect(db.state.audits).toHaveLength(0);
  });

  test('9. 审计写入失败 → rectify / submitReview 均 ROLLBACK，无状态部分提交', async () => {
    const db1 = makeFakeDb({ status: 'discovered' }, { failAudit: true });
    useFake(db1);
    await expect(
      service.rectify({ id: String(HAZARD_ID) }, { rectification: 'x' }, reqOf('rectify'))
    ).rejects.toThrow('mock audit insert failure');
    expect(db1.state.row.status).toBe('discovered');
    expect(db1.state.rollbackCount).toBe(1);
    expect(db1.state.commitCount).toBe(0);
    expect(db1.state.versions).toHaveLength(0);

    const db2 = makeFakeDb({ status: 'processing' }, { failAudit: true });
    useFake(db2);
    await expect(
      service.submitReview({ id: String(HAZARD_ID) }, reqOf('submitReview'))
    ).rejects.toThrow('mock audit insert failure');
    expect(db2.state.row.status).toBe('processing');
    expect(db2.state.rollbackCount).toBe(1);
    expect(db2.state.commitCount).toBe(0);
    expect(db2.state.versions).toHaveLength(0);
  });
});

// ===== 10. 四动作全链路：操作人 / 隐患 ID / 履历语义可区分 =====
describe('四动作完整状态链路', () => {
  test('10. discovered→processing→pending_review→review(pass)→closed 四动作履历与审计一一对应', async () => {
    const db = makeFakeDb({ status: 'discovered' });
    useFake(db);

    const r1 = await service.rectify({ id: String(HAZARD_ID) }, { rectification: '整改完成' }, reqOf('rectify'));
    const r2 = await service.submitReview({ id: String(HAZARD_ID) }, reqOf('submitReview'));
    const r3 = await service.review(
      { id: String(HAZARD_ID) },
      { reviewResult: 'pass', reviewNote: '整改达标' },
      reqOf('review')
    );
    const r4 = await service.close({ id: String(HAZARD_ID) }, { closeNote: '准予关闭' }, reqOf('close'));

    expect([r1.error, r2.error, r3.error, r4.error]).toEqual([undefined, undefined, undefined, undefined]);
    expect(db.state.row.status).toBe('closed');
    expect(db.state.commitCount).toBe(4);
    expect(db.state.rollbackCount).toBe(0);

    // 每个动作各有动作履历 + 状态变化履历，共 8 条；change_type + summary 可区分五种语义。
    expect(changeTypes(db)).toEqual([
      'rectify', 'status_change',
      'submit_review', 'status_change',
      'review', 'status_change',
      'close', 'status_change',
    ]);
    const summaries = db.state.versions.map((v) => v.summary).join('\n');
    expect(summaries).toContain('整改提交');
    expect(summaries).toContain('提交复查');
    expect(summaries).toContain('复查合格');
    expect(summaries).toContain('复查通过待关闭');
    expect(summaries).toContain('正式关闭');

    expect(actions(db)).toEqual(['rectify', 'submit_review', 'review', 'close']);
    const expectActors = [ACTORS.rectify, ACTORS.submitReview, ACTORS.review, ACTORS.close];
    db.state.audits.forEach((a, i) => {
      expect(a.userId).toBe(expectActors[i].id);
      expect(a.username).toBe(expectActors[i].username);
      expect(a.detail.hazardId).toBe(String(HAZARD_ID));
    });
    db.state.versions.forEach((v) => {
      expect(v.hazardId).toBe(String(HAZARD_ID));
    });
    expect(db.state.versions.map((v) => v.changedBy)).toEqual([
      ACTORS.rectify.username, ACTORS.rectify.username,
      ACTORS.submitReview.username, ACTORS.submitReview.username,
      ACTORS.review.username, ACTORS.review.username,
      ACTORS.close.username, ACTORS.close.username,
    ]);
  });
});

// ===== FIX-03：审计唯一性 / 旁路移除 / 占位行为 / 非流转业务不受影响 =====
describe('FIX-03 审计唯一性与兼容边界', () => {
  test('11. rectify / submitReview 各调用一次只产生一条权威审计，且不再触发事务外 auditLog', async () => {
    const db1 = makeFakeDb({ status: 'discovered' });
    useFake(db1);
    await service.rectify({ id: String(HAZARD_ID) }, { rectification: 'x' }, reqOf('rectify'));
    expect(actions(db1)).toEqual(['rectify']);
    expect(db1.state.audits).toHaveLength(1);
    expect(db1.state.audits[0].detail).not.toBeNull();
    expect(auditLog).not.toHaveBeenCalled();

    auditLog.mockClear();
    const db2 = makeFakeDb({ status: 'processing' });
    useFake(db2);
    await service.submitReview({ id: String(HAZARD_ID) }, reqOf('submitReview'));
    expect(actions(db2)).toEqual(['submit_review']);
    expect(db2.state.audits).toHaveLength(1);
    expect(db2.state.audits[0].detail).not.toBeNull();
    expect(auditLog).not.toHaveBeenCalled();
  });

  test('12. 四动作完整链路每个动作恰好一条权威审计，事务内履历与审计顺序不变', async () => {
    const db = makeFakeDb({ status: 'discovered' });
    useFake(db);
    await service.rectify({ id: String(HAZARD_ID) }, { rectification: 'x' }, reqOf('rectify'));
    await service.submitReview({ id: String(HAZARD_ID) }, reqOf('submitReview'));
    await service.review({ id: String(HAZARD_ID) }, { reviewResult: 'pass' }, reqOf('review'));
    await service.close({ id: String(HAZARD_ID) }, {}, reqOf('close'));

    expect(actions(db)).toEqual(['rectify', 'submit_review', 'review', 'close']);
    expect(db.state.audits).toHaveLength(4);
    expect(db.state.audits.every((a) => a.detail && a.detail.hazardId === String(HAZARD_ID))).toBe(true);
    expect(db.state.commitCount).toBe(4);
    expect(db.state.versions).toHaveLength(8);
    const firstVersion = db.state.steps.findIndex((x) => /INSERT INTO hazard_versions/.test(x));
    const firstAudit = db.state.steps.findIndex((x) => /INSERT INTO sys_operation_log/.test(x));
    expect(firstVersion).toBeGreaterThan(-1);
    expect(firstAudit).toBeGreaterThan(firstVersion);
    expect(auditLog).not.toHaveBeenCalled();
  });

  test('13. 无登录态调用被拒绝（FIX06-ACCEPTANCE-02：不再回退 unknown/0，零写入）', async () => {
    const db = makeFakeDb({ status: 'discovered' });
    useFake(db);
    const r = await service.rectify({ id: String(HAZARD_ID) }, { rectification: '系统内部调用' }, { ip: '127.0.0.1' });
    expect(r.error?.code).toBe(-3);
    expect(r.error?.message).toContain('操作人');
    expect(db.state.row.status).toBe('discovered');
    expect(db.state.audits).toHaveLength(0);
    expect(db.state.versions).toHaveLength(0);
    expect(db.state.commitCount).toBe(0);
    expect(auditLog).not.toHaveBeenCalled();
  });

  test('14. 软删除：事务内写删除版本 + Outbox，提交后 auditLog 仍被调用', async () => {
    const db = makeFakeDb({ status: 'discovered' });
    useFake(db);
    const r = await service.remove({ id: String(HAZARD_ID) }, reqOf('rectify'));
    expect(r.error).toBeUndefined();
    expect(db.state.row.is_deleted).toBe(true);
    expect(changeTypes(db)).toEqual(['delete']);
    expect(db.state.versions[0].changedBy).toBe(ACTORS.rectify.username);
    expect(db.state.commitCount).toBe(1);
    expect(auditLog).toHaveBeenCalledWith(expect.objectContaining({
      action: 'delete',
      module: 'hazards',
      description: `删除隐患 ID=${HAZARD_ID}`,
    }));
  });
});
