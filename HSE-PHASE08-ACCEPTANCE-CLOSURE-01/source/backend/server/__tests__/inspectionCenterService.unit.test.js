/**
 * B线 · 检查管理业务建设 — inspectionCenterService 修复回归单测
 *
 * 覆盖（均在 main 基线上的真实缺陷，本分支最小修复）：
 * 1. VALID_INSPECTION_FREQUENCIES 未声明 → createInspectionPlan 必 ReferenceError 500（基线缺陷）；
 * 2. generateInspectionTasks 对 jsonb 已解析数组再 JSON.parse → SyntaxError（基线缺陷）；
 * 3. createInspectionRecord 三段写无事务（红线：数据写操作必须有事务保护）→ 现须走
 *    pool.connect + BEGIN/COMMIT，且不合格+发现问题时自动建隐患并回填 hazard_record_id；
 * 4. countInspectionItems 安全计数（数组/字符串/非法串/null）。
 *
 * mock 约定：jest.mock('../config/db')（与 leaderDashboard.unit.test.js 同款），mockReset 于 beforeEach。
 */
jest.mock('../config/db', () => {
  const mockQuery = jest.fn().mockResolvedValue({ rows: [], rowCount: 0 });
  const mockClient = {
    query: mockQuery,
    release: jest.fn(),
  };
  return {
    pool: {
      query: mockQuery,
      connect: jest.fn().mockResolvedValue(mockClient),
    },
    isConnected: jest.fn(() => true),
    testConnection: jest.fn(),
  };
});

const { pool } = require('../config/db');
const svc = require('../services/inspectionCenterService');

const client = () => pool.connect.mock.results[0].value;

beforeEach(() => {
  pool.query.mockReset();
  pool.connect.mockReset();
  pool.query.mockResolvedValue({ rows: [], rowCount: 0 });
  pool.connect.mockResolvedValue({
    query: pool.query,
    release: jest.fn(),
  });
});

describe('B线修复：VALID_INSPECTION_FREQUENCIES 声明', () => {
  test('常量已导出且取值与 generateInspectionTasks 频率分支对齐', () => {
    expect(svc.VALID_INSPECTION_FREQUENCIES).toEqual([
      'once', 'daily', 'weekly', 'monthly', 'quarterly', 'yearly',
    ]);
  });

  test('createInspectionPlan 不再抛 ReferenceError，非法 frequency 返回业务错误 -3', async () => {
    pool.query.mockImplementation((sql) => {
      if (/INSERT INTO inspection_plan/i.test(sql)) {
        return Promise.resolve({ rows: [{ id: 1 }], rowCount: 1 });
      }
      return Promise.resolve({ rows: [], rowCount: 0 });
    });
    const ok = await svc.createInspectionPlan({
      plan_name: 'B-E2E-计划', plan_code: 'B-E2E-PLAN', start_date: '2026-11-29',
      responsible_id: 1, frequency: 'weekly',
    }, 1);
    expect(ok.error).toBeUndefined();
    expect(ok.row).toBeDefined();

    const bad = await svc.createInspectionPlan({
      plan_name: 'B-E2E-计划', plan_code: 'B-E2E-PLAN', start_date: '2026-11-29',
      responsible_id: 1, frequency: 'biweekly',
    }, 1);
    expect(bad.error).toBe(-3);
    expect(bad.message).toContain('frequency');
  });
});

describe('B线修复：countInspectionItems 安全计数', () => {
  test('数组直接计数（jsonb 经 node-pg 解析后形态）', () => {
    expect(svc.countInspectionItems(['a', 'b', 'c'])).toBe(3);
  });
  test('字符串 JSON 解析计数', () => {
    expect(svc.countInspectionItems('["a","b"]')).toBe(2);
  });
  test('null/undefined/非数组/非法 JSON 一律 0，不抛错', () => {
    expect(svc.countInspectionItems(null)).toBe(0);
    expect(svc.countInspectionItems(undefined)).toBe(0);
    expect(svc.countInspectionItems({ a: 1 })).toBe(0);
    expect(svc.countInspectionItems('not-json{')).toBe(0);
  });
});

describe('B线修复：generateInspectionTasks 双重解析', () => {
  test('plan.inspection_items 为已解析 jsonb 数组时不再 500，任务以真实条目数创建', async () => {
    const plan = {
      id: 9, plan_name: 'B-E2E-计划', plan_code: 'B-E2E-PLAN', responsible_id: 5,
      assignee_ids: [6, 7], frequency: 'monthly', frequency_interval: 1,
      next_inspection_date: '2026-11-20', inspection_items: ['灭火器', '配电箱'], is_active: true,
    };
    pool.query.mockImplementation((sql) => {
      if (/FROM inspection_plan/i.test(sql)) return Promise.resolve({ rows: [plan], rowCount: 1 });
      if (/INSERT INTO inspection_task/i.test(sql)) return Promise.resolve({ rows: [{ id: 100 }], rowCount: 1 });
      return Promise.resolve({ rows: [], rowCount: 0 });
    });
    const r = await svc.generateInspectionTasks(9, 1);
    expect(r.row).toBeDefined();
    const insertCall = pool.query.mock.calls.find(([s]) => /INSERT INTO inspection_task/i.test(s));
    // 参数第 11 位 = total_items_count（plan_id, task_name, task_code, assignee_id, inspectors, scheduled_date,
    // due_date, status, priority, inspection_items, total_items_count, created_by）
    expect(insertCall[1][10]).toBe(2);
  });
});

describe('B线修复：createInspectionRecord 事务化', () => {
  const baseBody = {
    task_id: 1, employee_id: 2, item_name: 'B-E2E-检查项',
    inspection_time: '2026-11-29T08:00:00Z',
  };

  // 任务存在性校验（B线新增业务校验：表无外键，写入前 fail-closed）
  function withTaskExists(impl) {
    return (sql) => {
      if (/FROM inspection_task WHERE id = \$1 AND is_deleted = false/i.test(sql)) {
        return Promise.resolve({ rows: [{ id: 1 }], rowCount: 1 });
      }
      return impl(sql);
    };
  }

  test('任务不存在 → -2 且不开事务（表无外键的 fail-closed 校验）', async () => {
    pool.query.mockImplementation((sql) => {
      if (/FROM inspection_task WHERE id = \$1 AND is_deleted = false/i.test(sql)) {
        return Promise.resolve({ rows: [], rowCount: 0 });
      }
      return Promise.resolve({ rows: [], rowCount: 0 });
    });
    const r = await svc.createInspectionRecord({ ...baseBody, result: 'pass' }, 1);
    expect(r.error).toBe(-2);
    expect(pool.connect).not.toHaveBeenCalled();
  });

  test('走 pool.connect + BEGIN/COMMIT，合格记录不建隐患', async () => {
    pool.query.mockImplementation(withTaskExists((sql) => {
      if (/INSERT INTO inspection_record/i.test(sql)) {
        return Promise.resolve({ rows: [{ id: 500, result: 'pass' }], rowCount: 1 });
      }
      return Promise.resolve({ rows: [], rowCount: 0 });
    }));
    const r = await svc.createInspectionRecord({ ...baseBody, result: 'pass' }, 1);
    expect(r.row.id).toBe(500);
    const c = await client();
    const sqls = pool.query.mock.calls.map(([s]) => s);
    expect(sqls.some((s) => /BEGIN/i.test(s))).toBe(true);
    expect(sqls.some((s) => /COMMIT/i.test(s))).toBe(true);
    expect(sqls.some((s) => /INSERT INTO hazard_record/i.test(s))).toBe(false);
    expect(c.release).toHaveBeenCalledTimes(1);
  });

  test('不合格+发现问题：事务内自动建隐患、回填 hazard_record_id、累计任务计数', async () => {
    pool.query.mockImplementation(withTaskExists((sql) => {
      if (/INSERT INTO inspection_record/i.test(sql)) {
        return Promise.resolve({ rows: [{ id: 501, result: 'fail' }], rowCount: 1 });
      }
      if (/INSERT INTO hazard_record/i.test(sql)) {
        return Promise.resolve({ rows: [{ id: 9001 }], rowCount: 1 });
      }
      return Promise.resolve({ rows: [], rowCount: 0 });
    }));
    const r = await svc.createInspectionRecord(
      { ...baseBody, result: 'fail', is_hazard_detected: true, comment: '灭火器失效' }, 1);
    // 返回行回填隐患 id（原实现只回填 DB，返回行不带）
    expect(r.row.hazard_record_id).toBe(9001);
    const sqls = pool.query.mock.calls.map(([s]) => s);
    expect(sqls.some((s) => /BEGIN/i.test(s))).toBe(true);
    expect(sqls.some((s) => /INSERT INTO hazard_record/i.test(s))).toBe(true);
    expect(sqls.some((s) => /UPDATE inspection_record SET hazard_record_id/i.test(s))).toBe(true);
    expect(sqls.filter((s) => /UPDATE inspection_task SET/i.test(s)).length).toBe(2);
    expect(sqls.some((s) => /COMMIT/i.test(s))).toBe(true);
    expect(sqls.some((s) => /ROLLBACK/i.test(s))).toBe(false);
  });

  test('中途失败：ROLLBACK 并抛出，不留下中间态', async () => {
    pool.query.mockImplementation(withTaskExists((sql) => {
      if (/INSERT INTO inspection_record/i.test(sql)) {
        return Promise.reject(new Error('insert boom'));
      }
      return Promise.resolve({ rows: [], rowCount: 0 });
    }));
    await expect(svc.createInspectionRecord({ ...baseBody, result: 'fail', is_hazard_detected: true }, 1))
      .rejects.toThrow('insert boom');
    const sqls = pool.query.mock.calls.map(([s]) => s);
    expect(sqls.some((s) => /ROLLBACK/i.test(s))).toBe(true);
    expect(sqls.some((s) => /COMMIT/i.test(s))).toBe(false);
    const c = await client();
    expect(c.release).toHaveBeenCalledTimes(1);
  });

  test('业务校验前置：缺必填字段返回 -3 且不开事务', async () => {
    const r = await svc.createInspectionRecord({ task_id: 1 }, 1);
    expect(r.error).toBe(-3);
    expect(pool.connect).not.toHaveBeenCalled();
  });
});

describe('既有能力回归：updateInspectionPlan frequency 校验不再 ReferenceError', () => {
  test('合法 frequency 更新成功', async () => {
    pool.query.mockImplementation((sql) => {
      if (/UPDATE inspection_plan/i.test(sql)) {
        return Promise.resolve({ rows: [{ id: 7, frequency: 'yearly' }], rowCount: 1 });
      }
      return Promise.resolve({ rows: [], rowCount: 0 });
    });
    const r = await svc.updateInspectionPlan(7, { frequency: 'yearly' });
    expect(r.error).toBeUndefined();
    expect(r.row.frequency).toBe('yearly');
  });
});
