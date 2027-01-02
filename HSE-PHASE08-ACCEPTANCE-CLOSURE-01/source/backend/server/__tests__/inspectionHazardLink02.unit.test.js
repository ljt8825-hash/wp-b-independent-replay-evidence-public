/**
 * 专项检查 → 隐患关联 — 单元测试（C线 · SPECIAL-HAZARD-02）
 *
 * 覆盖：
 *  1. 同一检查记录已关联隐患时，createHazardRecordFromInspection 拒绝重复创建（error -4）
 *  2. 首次创建隐患：事务内 INSERT hazard_record + 回填 inspection_record.hazard_record_id
 *  3. 已关联隐患的记录不得通过 updateInspectionRecord 取消“发现隐患”标记
 *  4. 未关联隐患的记录不得直接把 is_hazard_detected 改为 true（必须先建立关联）
 *  5. 检查记录列表/详情 JOIN hazard_record，返回关联隐患编号与整改状态
 */
jest.mock('../config/db', () => {
  const mockQuery = jest.fn().mockResolvedValue({ rows: [], rowCount: 0 });
  const mockClient = { query: mockQuery, release: jest.fn() };
  return {
    pool: { query: mockQuery, connect: jest.fn().mockResolvedValue(mockClient) },
    isConnected: jest.fn(() => true),
    testConnection: jest.fn(),
  };
});

const { pool } = require('../config/db');
const svc = require('../services/inspectionCenterService');

beforeEach(() => {
  pool.query.mockReset();
  pool.connect.mockReset();
  pool.query.mockResolvedValue({ rows: [], rowCount: 0 });
  pool.connect.mockResolvedValue({ query: pool.query, release: jest.fn() });
});

describe('createHazardRecordFromInspection 防重复创建', () => {
  const baseBody = {
    record_id: 101,
    description: '灭火器压力不足',
    responsible_id: 9001,
    deadline_date: '2026-12-31',
  };

  test('记录已关联隐患 → error -4，且不执行 INSERT', async () => {
    pool.query.mockImplementation((sql) => {
      if (/FROM inspection_record[\s\S]*FOR UPDATE/i.test(sql)) {
        return Promise.resolve({ rows: [{ id: 101, hazard_record_id: 55, task_id: 1, employee_id: 2 }] });
      }
      if (/FROM hazard_record/i.test(sql)) {
        return Promise.resolve({ rows: [{ id: 55, hazard_code: 'HD-055' }] });
      }
      return Promise.resolve({ rows: [] });
    });
    const r = await svc.createHazardRecordFromInspection(baseBody, 1);
    expect(r.error).toBe(-4);
    expect(r.message).toContain('HD-055');
    expect(r.hazard_record_id).toBe(55);
    expect(pool.query.mock.calls.some(([sql]) => /INSERT INTO hazard_record/i.test(sql))).toBe(false);
  });

  test('首次创建 → 事务内建隐患并回填 hazard_record_id', async () => {
    pool.query.mockImplementation((sql) => {
      if (/FROM inspection_record[\s\S]*FOR UPDATE/i.test(sql)) {
        return Promise.resolve({ rows: [{ id: 101, hazard_record_id: null, task_id: 1, employee_id: 2, position_id: 3, item_name: '灭火器', item_category: 'fire', inspection_location: '仓库' }] });
      }
      if (/INSERT INTO hazard_record/i.test(sql)) {
        return Promise.resolve({ rows: [{ id: 77, hazard_code: 'HD-NEW' }] });
      }
      return Promise.resolve({ rows: [] });
    });
    const r = await svc.createHazardRecordFromInspection(baseBody, 9);
    expect(r.error).toBeUndefined();
    expect(r.row.id).toBe(77);
    const sqls = pool.query.mock.calls.map(([sql]) => sql);
    expect(sqls.some((s) => /UPDATE inspection_record SET is_hazard_detected = true, hazard_record_id/i.test(s))).toBe(true);
    expect(sqls).toContain('BEGIN');
    expect(sqls).toContain('COMMIT');
  });

  test('检查记录不存在 → error -2', async () => {
    pool.query.mockImplementation((sql) => {
      if (/FROM inspection_record[\s\S]*FOR UPDATE/i.test(sql)) return Promise.resolve({ rows: [] });
      return Promise.resolve({ rows: [] });
    });
    const r = await svc.createHazardRecordFromInspection(baseBody, 1);
    expect(r.error).toBe(-2);
  });
});

describe('updateInspectionRecord 隐患标记一致性', () => {
  test('已关联隐患时禁止取消 is_hazard_detected', async () => {
    pool.query.mockImplementation((sql) => {
      if (/SELECT id, hazard_record_id FROM inspection_record/i.test(sql)) {
        return Promise.resolve({ rows: [{ id: 101, hazard_record_id: 55 }] });
      }
      return Promise.resolve({ rows: [] });
    });
    const r = await svc.updateInspectionRecord(101, { is_hazard_detected: false });
    expect(r.error).toBe(-4);
    expect(r.message).toContain('#55');
    expect(pool.query.mock.calls.some(([sql]) => /UPDATE inspection_record SET/i.test(sql))).toBe(false);
  });

  test('未关联隐患时禁止直接标记为发现隐患', async () => {
    pool.query.mockImplementation((sql) => {
      if (/SELECT id, hazard_record_id FROM inspection_record/i.test(sql)) {
        return Promise.resolve({ rows: [{ id: 101, hazard_record_id: null }] });
      }
      return Promise.resolve({ rows: [] });
    });
    const r = await svc.updateInspectionRecord(101, { is_hazard_detected: true });
    expect(r.error).toBe(-4);
    expect(r.message).toContain('创建隐患');
  });
});

describe('检查记录查询携带关联隐患状态', () => {
  test('列表 SQL JOIN hazard_record，返回 linked_hazard_code/status', async () => {
    pool.query.mockImplementation((sql) => {
      if (/COUNT\(\*\) AS total FROM inspection_record/i.test(sql)) return Promise.resolve({ rows: [{ total: '1' }] });
      if (/FROM inspection_record ir/i.test(sql)) {
        return Promise.resolve({ rows: [{ id: 1, linked_hazard_code: 'HD-001', linked_hazard_status: 'in_progress' }] });
      }
      return Promise.resolve({ rows: [] });
    });
    const r = await svc.listInspectionRecords({}, undefined);
    const sqls = pool.query.mock.calls.map(([sql]) => sql);
    expect(sqls.some((s) => /LEFT JOIN hazard_record hr ON ir\.hazard_record_id = hr\.id/i.test(s))).toBe(true);
    expect(r.rows[0].linked_hazard_status).toBe('in_progress');
  });

  test('详情 SQL JOIN hazard_record', async () => {
    pool.query.mockImplementation((sql) => {
      if (/WHERE ir\.id = \$1/i.test(sql)) {
        return Promise.resolve({ rows: [{ id: 1, linked_hazard_code: 'HD-002', linked_hazard_status: 'closed' }] });
      }
      return Promise.resolve({ rows: [] });
    });
    const r = await svc.getInspectionRecord(1);
    const sqls = pool.query.mock.calls.map(([sql]) => sql);
    expect(sqls.some((s) => /LEFT JOIN hazard_record hr ON ir\.hazard_record_id = hr\.id/i.test(s))).toBe(true);
    expect(r.row.linked_hazard_code).toBe('HD-002');
  });
});
