/**
 * HSE-DESKTOP-HAZARD-UI-BROWSER-AND-EDIT-BOUNDARY-CLOSURE-01 · 后端操作边界单测
 *
 * 覆盖 WP-04 后端九项要求：
 *  1. 普通更新不能修改 status
 *  2. 普通更新不能修改复查相关字段
 *  3. discovered 整改流转边界
 *  4. processing 提交复查边界
 *  5. pending_review 禁止敏感写入（普通编辑 / 整改字段 / 删除）
 *  6. closed 禁止敏感写入
 *  7. 删除接口状态边界（仅 discovered）
 *  8. null / 空串 / 未知状态拒绝敏感写入
 *  9. 失败路径无部分更新（拒绝时零 UPDATE SQL）
 *
 * 隔离：全部外部依赖 mock；不连数据库、零生产写入。
 */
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

const REQ = { user: { id: 1, username: 'tester' }, ip: 'test' };

/** 设置当前 hazards 行状态；UPDATE 仅在状态准入时返回行，模拟带状态条件的原子 UPDATE。 */
function setRowStatus(status) {
  pool.query.mockReset();
  pool.query.mockImplementation(async (sql) => {
    const s = String(sql);
    if (/^SELECT status FROM hazards/i.test(s)) {
      return { rows: [{ status }], rowCount: 1 };
    }
    if (/UPDATE hazards SET is_deleted/i.test(s)) {
      if (status !== 'discovered') return { rows: [], rowCount: 0 };
      return { rows: [{ id: 9 }], rowCount: 1 };
    }
    if (/UPDATE hazards SET/i.test(s)) {
      const allowed = status === 'discovered' || status === 'processing';
      if (!allowed) return { rows: [], rowCount: 0 };
      return {
        rows: [{ id: 9, status, hazard_date: null, deadline_days: 30, description: '测试隐患' }],
        rowCount: 1,
      };
    }
    return { rows: [], rowCount: 0 };
  });
  pool.connect.mockReset();
  // FIX01 WP-E：服务已升级为事务 + Outbox/版本链写入；旧 Mock 仅 mock pool.query，
  // 未提供可用的 pool.connect() 事务 client，导致所有普通编辑被 fail-closed 拒绝。
  // 这里让事务 client 复用同一 SQL 路由模拟，不降低任何原有断言。
  const txClient = {
    query: (...args) => pool.query(...args),
    release: jest.fn(),
  };
  pool.connect.mockResolvedValue(txClient);
}

function sqlCalls(pattern) {
  return pool.query.mock.calls.filter(([sql]) => pattern.test(String(sql)));
}

beforeEach(() => {
  isConnected.mockReturnValue(true);
  setRowStatus('discovered');
});

describe('WP-04 普通编辑边界', () => {
  test('1. 普通更新不能修改 status（显式 -3，零 SQL）', async () => {
    const r = await service.update({ id: '9' }, { description: 'x', status: 'closed' }, REQ);
    expect(r.error?.code).toBe(-3);
    expect(pool.query).not.toHaveBeenCalled();
  });

  test('2. 普通更新不能修改复查字段（reviewerId / reviewResult / reviewDate / isResolved）', async () => {
    for (const f of ['reviewerId', 'reviewResult', 'reviewDate', 'isResolved']) {
      const r = await service.update({ id: '9' }, { [f]: 'x' }, REQ);
      expect(r.error?.code).toBe(-3);
    }
    expect(pool.query).not.toHaveBeenCalled();
  });

  test('2b. 整改结果字段不得夹带进普通编辑（rectification / rectifyDate / correctorId）', async () => {
    for (const f of ['rectification', 'rectifyDate', 'correctorId']) {
      const r = await service.update({ id: '9' }, { [f]: 'x' }, REQ);
      expect(r.error?.code).toBe(-3);
      expect(String(r.error.message)).toContain('整改字段');
    }
    expect(pool.query).not.toHaveBeenCalled();
  });

  test('3. discovered 普通编辑放行且 UPDATE 不含状态/复查列', async () => {
    const r = await service.update({ id: '9' }, { description: '改描述' }, REQ);
    expect(r.error).toBeUndefined();
    const updates = sqlCalls(/UPDATE hazards SET/);
    expect(updates).toHaveLength(1);
    expect(String(updates[0][0])).not.toMatch(/status\s*=/);
    expect(String(updates[0][0])).not.toMatch(/reviewer_id|review_result|review_date/);
  });

  test('4. processing 普通编辑仍放行', async () => {
    setRowStatus('processing');
    const r = await service.update({ id: '9' }, { description: '改描述' }, REQ);
    expect(r.error).toBeUndefined();
  });

  test('5. pending_review 禁止敏感写入且无部分更新', async () => {
    setRowStatus('pending_review');
    const r = await service.update({ id: '9' }, { description: '改描述' }, REQ);
    expect(r.error?.code).toBe(-3);
    expect(String(r.error.message)).toContain('pending_review');
    // 唯一写尝试是带状态准入的原子 UPDATE（WHERE status IN），未产生任何行变更；
    // 不允许出现第二条无条件 UPDATE。
    expect(sqlCalls(/UPDATE hazards SET/)).toHaveLength(1);
    expect(String(sqlCalls(/UPDATE hazards SET/)[0][0])).toContain('status IN');
  });

  test('6. closed 禁止敏感写入且无部分更新', async () => {
    setRowStatus('closed');
    const r = await service.update({ id: '9' }, { description: '改描述' }, REQ);
    expect(r.error?.code).toBe(-3);
    expect(sqlCalls(/UPDATE hazards SET/)).toHaveLength(1);
    expect(String(sqlCalls(/UPDATE hazards SET/)[0][0])).toContain('status IN');
  });

  test('8. null / 空串 / 未知状态一律只读', async () => {
    for (const status of [null, '', 'unknown_status']) {
      setRowStatus(status);
      const r = await service.update({ id: '9' }, { description: '改描述' }, REQ);
      expect(r.error?.code).toBe(-3);
      expect(sqlCalls(/UPDATE hazards SET/)).toHaveLength(1);
    }
  });
});

describe('WP-04 状态流转与删除边界', () => {
  function lockedClient(status) {
    const client = {
      query: jest.fn(async (sql) => {
        const s = String(sql);
        if (s.includes('FOR UPDATE')) return { rows: [{ id: 9, status }], rowCount: 1 };
        if (/UPDATE hazards\s+SET status/i.test(s)) {
          const next = s.includes("'processing'") ? 'processing' : 'pending_review';
          return {
            rows: [{
              id: 9, status: next, hazard_date: null, deadline_days: 30,
              description: '测试隐患', location: '', rectification: null,
            }],
            rowCount: 1,
          };
        }
        return { rows: [], rowCount: 0 };
      }),
      release: jest.fn(),
    };
    pool.connect.mockResolvedValue(client);
    return client;
  }

  test('3b. discovered 可提交整改；其它状态拒绝（事务回滚）', async () => {
    lockedClient('discovered');
    const ok = await service.rectify({ id: '9' }, { rectification: '已整改' }, REQ);
    expect(ok.error).toBeUndefined();
    lockedClient('closed');
    const bad = await service.rectify({ id: '9' }, { rectification: 'x' }, REQ);
    expect(bad.error?.code).toBe(-3);
  });

  test('4b. processing 可提交复查；discovered 拒绝（事务回滚）', async () => {
    lockedClient('processing');
    const ok = await service.submitReview({ id: '9' }, REQ);
    expect(ok.error).toBeUndefined();
    lockedClient('discovered');
    const bad = await service.submitReview({ id: '9' }, REQ);
    expect(bad.error?.code).toBe(-3);
  });

  test('7. 删除仅 discovered；pending_review / closed / 异常状态拒绝', async () => {
    setRowStatus('discovered');
    expect((await service.remove({ id: '9' }, REQ)).error).toBeUndefined();
    for (const status of ['processing', 'pending_review', 'closed', '', 'unknown_status']) {
      setRowStatus(status);
      const r = await service.remove({ id: '9' }, REQ);
      expect(r.error?.code).toBe(-3);
      // 删除尝试带 status = $2 条件，未命中任何行；不得出现无条件删除。
      const deletes = sqlCalls(/UPDATE hazards SET is_deleted/);
      expect(deletes).toHaveLength(1);
      expect(String(deletes[0][0])).toContain('status = $2');
    }
  });

  test('9. review / close 为受控事务入口（FIX-09）：非法入参与越界状态均拒绝且零写入', async () => {
    // 契约更新说明（Sprint-06 WP-E）：本用例写于 4bdb532，当时 review/close 为永久禁用桩函数；
    // 9330308（FIX-09）已恢复受权限控制的复查/正式关闭入口。fail-closed 边界仍须成立：
    // 参数/身份不合法时不取连接、零 SQL；状态不满足时仅 BEGIN/SELECT FOR UPDATE/ROLLBACK，零写入。
    pool.query.mockClear();
    pool.connect.mockReset();

    // ① 复查结果不是 pass/fail → 参数边界拒绝（零连接、零 SQL）
    const badReview = await service.review({ id: '9' }, { reviewResult: 'maybe' }, REQ);
    expect(badReview.error?.code).toBe(-3);
    // ② 请求体冒用他人复查人 ID → 身份边界拒绝（零连接、零 SQL）
    const forged = await service.review({ id: '9' }, { reviewResult: 'pass', reviewerId: 999 }, REQ);
    expect(forged.error?.code).toBe(-3);
    expect(String(forged.error.message)).toContain('冒用');
    expect(pool.connect).not.toHaveBeenCalled();
    expect(pool.query).not.toHaveBeenCalled();

    // ③ close：discovered 状态 → 事务内锁行校验后 ROLLBACK 拒绝，零 UPDATE/COMMIT
    const c1 = lockedClient('discovered');
    const closeRejected = await service.close({ id: '9' }, {}, REQ);
    expect(closeRejected.error?.code).toBe(-3);
    expect(c1.release).toHaveBeenCalledTimes(1);
    const closeSql = c1.query.mock.calls.map(([s]) => String(s)).join('\n');
    expect(closeSql).toContain('ROLLBACK');
    expect(closeSql).not.toMatch(/UPDATE hazards/i);
    expect(closeSql).not.toContain('COMMIT');

    // ④ review：discovered 状态 → 状态机边界拒绝（仅 BEGIN / SELECT FOR UPDATE / ROLLBACK）
    const c2 = lockedClient('discovered');
    const reviewRejected = await service.review({ id: '9' }, { reviewResult: 'pass' }, REQ);
    expect(reviewRejected.error?.code).toBe(-3);
    expect(c2.release).toHaveBeenCalledTimes(1);
    const reviewSql = c2.query.mock.calls.map(([s]) => String(s)).join('\n');
    expect(reviewSql).toContain('ROLLBACK');
    expect(reviewSql).not.toMatch(/UPDATE hazards/i);
    expect(reviewSql).not.toContain('COMMIT');
  });
});
