/**
 * USABILITY-03-B：检查—隐患整改闭环 — 单元测试
 *
 * 覆盖真实缺陷修复：
 *  1. 整改提交状态守卫（已关闭/待复核/非法状态拒绝，且提示真实业务原因）
 *  2. 复核状态守卫（未整改直接复核被拒绝；复核不通过退回整改中）
 *  3. 关闭守卫（未通过复核/已关闭拒绝）
 *  4. 手工“从检查记录创建隐患”同步任务发现问题计数（列表/详情/统计一致）
 *  5. 检查记录回读携带 linked_hazard_missing（关联隐患已删除的脏数据标记）
 *  6. 任务隐患列表回读来源检查记录（JOIN inspection_record）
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

describe('整改提交 completeHazardRecord 状态守卫', () => {
  test('已关闭隐患再次提交整改 → error -5 且提示已关闭', async () => {
    pool.query.mockImplementation((sql) => {
      if (/SELECT id, status, is_closed FROM hazard_record/i.test(sql)) {
        return Promise.resolve({ rows: [{ id: 1, status: 'closed', is_closed: true }] });
      }
      return Promise.resolve({ rows: [] });
    });
    const r = await svc.completeHazardRecord(1, { corrective_actions: ['x'] });
    expect(r.error).toBe(-5);
    expect(r.message).toContain('已关闭');
    expect(pool.query.mock.calls.some(([sql]) => /UPDATE hazard_record SET/i.test(sql))).toBe(false);
  });

  test('待复核隐患重复提交整改 → error -5', async () => {
    pool.query.mockImplementation((sql) => {
      if (/SELECT id, status, is_closed FROM hazard_record/i.test(sql)) {
        return Promise.resolve({ rows: [{ id: 1, status: 'pending_review', is_closed: false }] });
      }
      return Promise.resolve({ rows: [] });
    });
    const r = await svc.completeHazardRecord(1, {});
    expect(r.error).toBe(-5);
    expect(r.message).toContain('等待复核');
  });

  test('未整改隐患提交整改 → 成功进入 pending_review', async () => {
    pool.query.mockImplementation((sql) => {
      if (/SELECT id, status, is_closed FROM hazard_record/i.test(sql)) {
        return Promise.resolve({ rows: [{ id: 1, status: 'open', is_closed: false }] });
      }
      if (/UPDATE hazard_record SET/i.test(sql)) {
        return Promise.resolve({ rows: [{ id: 1, status: 'pending_review' }] });
      }
      return Promise.resolve({ rows: [] });
    });
    const r = await svc.completeHazardRecord(1, { corrective_actions: ['已修复'] });
    expect(r.error).toBeUndefined();
    expect(r.row.status).toBe('pending_review');
  });
});

describe('复核 reviewHazardRecord 状态守卫', () => {
  test('未整改（open）直接复核 → error -5 且说明尚未提交整改', async () => {
    pool.query.mockImplementation((sql) => {
      if (/SELECT id, status, review_status, is_closed FROM hazard_record/i.test(sql)) {
        return Promise.resolve({ rows: [{ id: 1, status: 'open', review_status: 'pending', is_closed: false }] });
      }
      return Promise.resolve({ rows: [] });
    });
    const r = await svc.reviewHazardRecord(1, { review_status: 'passed' }, 9);
    expect(r.error).toBe(-5);
    expect(r.message).toContain('尚未提交整改');
  });

  test('待复核隐患复核通过 → 关闭', async () => {
    pool.query.mockImplementation((sql) => {
      if (/SELECT id, status, review_status, is_closed FROM hazard_record/i.test(sql)) {
        return Promise.resolve({ rows: [{ id: 1, status: 'pending_review', review_status: 'pending', is_closed: false }] });
      }
      if (/UPDATE hazard_record SET/i.test(sql)) {
        return Promise.resolve({ rows: [{ id: 1, status: 'closed', is_closed: true }] });
      }
      return Promise.resolve({ rows: [] });
    });
    const r = await svc.reviewHazardRecord(1, { review_status: 'passed' }, 9);
    expect(r.error).toBeUndefined();
    expect(r.reviewStatus).toBe('passed');
    const updateSql = pool.query.mock.calls.map(([sql]) => sql).find((s) => /UPDATE hazard_record SET/i.test(s));
    expect(updateSql).toMatch(/status = CASE WHEN \$4 THEN 'closed'/);
  });

  test('复核不通过 → 状态退回整改中（in_progress），不停留 pending_review', async () => {
    pool.query.mockImplementation((sql) => {
      if (/SELECT id, status, review_status, is_closed FROM hazard_record/i.test(sql)) {
        return Promise.resolve({ rows: [{ id: 1, status: 'pending_review', review_status: 'pending', is_closed: false }] });
      }
      if (/UPDATE hazard_record SET/i.test(sql)) {
        return Promise.resolve({ rows: [{ id: 1, status: 'in_progress' }] });
      }
      return Promise.resolve({ rows: [] });
    });
    const r = await svc.reviewHazardRecord(1, { review_status: 'failed' }, 9);
    expect(r.error).toBeUndefined();
    const updateSql = pool.query.mock.calls.map(([sql]) => sql).find((s) => /UPDATE hazard_record SET/i.test(s));
    expect(updateSql).toMatch(/\$6 = 'failed' THEN 'in_progress'/);
  });

  test('已关闭隐患再次复核 → error -5', async () => {
    pool.query.mockImplementation((sql) => {
      if (/SELECT id, status, review_status, is_closed FROM hazard_record/i.test(sql)) {
        return Promise.resolve({ rows: [{ id: 1, status: 'closed', review_status: 'passed', is_closed: true }] });
      }
      return Promise.resolve({ rows: [] });
    });
    const r = await svc.reviewHazardRecord(1, { review_status: 'passed' }, 9);
    expect(r.error).toBe(-5);
    expect(r.message).toContain('不能重复复核');
  });
});

describe('关闭 closeHazardRecord 状态守卫', () => {
  test('未通过复核 → error -5，不执行关闭', async () => {
    pool.query.mockImplementation((sql) => {
      if (/SELECT id, status, review_status, is_closed FROM hazard_record/i.test(sql)) {
        return Promise.resolve({ rows: [{ id: 1, status: 'pending_review', review_status: 'pending', is_closed: false }] });
      }
      return Promise.resolve({ rows: [] });
    });
    const r = await svc.closeHazardRecord(1);
    expect(r.error).toBe(-5);
    expect(r.message).toContain('未通过复核');
  });

  test('已关闭 → error -5，不重复关闭', async () => {
    pool.query.mockImplementation((sql) => {
      if (/SELECT id, status, review_status, is_closed FROM hazard_record/i.test(sql)) {
        return Promise.resolve({ rows: [{ id: 1, status: 'closed', review_status: 'passed', is_closed: true }] });
      }
      return Promise.resolve({ rows: [] });
    });
    const r = await svc.closeHazardRecord(1);
    expect(r.error).toBe(-5);
    expect(r.message).toContain('不能重复关闭');
  });
});

describe('手工关联隐患与任务计数一致', () => {
  const baseBody = {
    record_id: 101,
    description: '灭火器压力不足',
    responsible_id: 9001,
    deadline_date: '2026-12-31',
  };

  test('创建关联隐患后同步 inspection_task.hazards_found_count', async () => {
    pool.query.mockImplementation((sql) => {
      if (/FROM inspection_record[\s\S]*FOR UPDATE/i.test(sql)) {
        return Promise.resolve({
          rows: [{ id: 101, hazard_record_id: null, task_id: 7, employee_id: 2, position_id: 3, item_name: '灭火器', item_category: 'fire', inspection_location: '仓库' }],
        });
      }
      if (/INSERT INTO hazard_record/i.test(sql)) return Promise.resolve({ rows: [{ id: 77, hazard_code: 'HD-NEW' }] });
      return Promise.resolve({ rows: [] });
    });
    const r = await svc.createHazardRecordFromInspection(baseBody, 9);
    expect(r.error).toBeUndefined();
    const sqls = pool.query.mock.calls.map(([sql]) => sql);
    expect(sqls.some((s) => /UPDATE inspection_task SET hazards_found_count = COALESCE\(hazards_found_count, 0\) \+ 1/i.test(s))).toBe(true);
  });

  test('重复关联同一记录 → error -4，不新增隐患、不重复计数', async () => {
    pool.query.mockImplementation((sql) => {
      if (/FROM inspection_record[\s\S]*FOR UPDATE/i.test(sql)) {
        return Promise.resolve({ rows: [{ id: 101, hazard_record_id: 55, task_id: 7 }] });
      }
      if (/FROM hazard_record/i.test(sql)) return Promise.resolve({ rows: [{ id: 55, hazard_code: 'HD-055' }] });
      return Promise.resolve({ rows: [] });
    });
    const r = await svc.createHazardRecordFromInspection(baseBody, 9);
    expect(r.error).toBe(-4);
    expect(r.message).toContain('HD-055');
    const sqls = pool.query.mock.calls.map(([sql]) => sql);
    expect(sqls.some((s) => /INSERT INTO hazard_record/i.test(s))).toBe(false);
    expect(sqls.some((s) => /UPDATE inspection_task SET hazards_found_count/i.test(s))).toBe(false);
  });
});

describe('回读字段：脏关联与来源检查', () => {
  test('按任务查询检查记录返回 linked_hazard_missing 标记', async () => {
    pool.query.mockImplementation(() => Promise.resolve({ rows: [{ id: 1 }] }));
    await svc.listInspectionRecordsByTask(7);
    const sql = pool.query.mock.calls.map(([s]) => s).find((s) => /FROM inspection_record ir/i.test(s));
    expect(sql).toMatch(/linked_hazard_missing/);
  });

  test('按任务查询隐患返回来源检查记录字段', async () => {
    pool.query.mockImplementation(() => Promise.resolve({ rows: [{ id: 1 }] }));
    await svc.listHazardRecordsByTask(7);
    const sql = pool.query.mock.calls.map(([s]) => s).find((s) => /FROM hazard_record hr/i.test(s));
    expect(sql).toMatch(/LEFT JOIN inspection_record ir ON hr\.record_id = ir\.id/i);
    expect(sql).toMatch(/source_record_missing/);
  });
});

describe('USABILITY-03-FIX-01：按任务查询隐患的 production 行级范围', () => {
  test('production scope 在 SQL 层追加 responsible_id 过滤', async () => {
    pool.query.mockImplementation(() => Promise.resolve({ rows: [] }));
    await svc.listHazardRecordsByTask(7, { employeeId: 11759 });
    const call = pool.query.mock.calls.find(([s]) => /FROM hazard_record hr/i.test(s));
    expect(call[0]).toMatch(/hr\.responsible_id = \$2/);
    expect(call[1]).toEqual([7, 11759]);
  });

  test('无 scope（admin/hse_manager）保持任务下全量隐患', async () => {
    pool.query.mockImplementation(() => Promise.resolve({ rows: [] }));
    await svc.listHazardRecordsByTask(7);
    const call = pool.query.mock.calls.find(([s]) => /FROM hazard_record hr/i.test(s));
    expect(call[0]).not.toMatch(/responsible_id = \$2/);
    expect(call[1]).toEqual([7]);
  });
});
