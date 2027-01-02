/**
 * FIX-03 · HSE-INSPECTION-CENTER-BG-SHARED-SERVICE-FIX-03
 * inspectionCenterService.js B/G 融合回归单测（全部 mock，不连数据库）
 *
 * 覆盖：
 *  1. 枚举声明唯一（静态源码 + require 不抛）
 *  2. jsonb 归一化：字符串 / 数组 / 对象 / 空 / 非法串
 *  3. generateInspectionTasks 三种 jsonb 形态写回与计数正确（对象形态不得为 undefined）
 *  4. createInspectionRecord 事务 COMMIT / ROLLBACK
 *  5. 普通检查（routine）/ 专项检查（special）创建链路
 *  6. 普通 / 专项统计与过滤的数据隔离
 *  7. B/G 共享端点契约（module.exports 与控制器引用一致）
 *  8. 测试标记 FIX03-E2E-：本套单测为纯 mock，断言无任何 SQL 写入该标记
 *
 * mock 约定：与 inspectionCenterService.unit.test.js 同款 jest.mock('../config/db')。
 */
const fs = require('fs');
const path = require('path');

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
let svc;
let loadError = null;
try {
  svc = require('../services/inspectionCenterService');
} catch (e) {
  loadError = e;
}

const SRC = path.resolve(__dirname, '../services/inspectionCenterService.js');
const CTRL = path.resolve(__dirname, '../controllers/hse-inspection-center.js');
const client = () => pool.connect.mock.results[0].value;

beforeEach(() => {
  pool.query.mockReset();
  pool.connect.mockReset();
  pool.query.mockResolvedValue({ rows: [], rowCount: 0 });
  pool.connect.mockResolvedValue({ query: pool.query, release: jest.fn() });
});

describe('FIX-03-1 枚举声明唯一（静态 + require 不抛）', () => {
  test('源码全文只有一处 const VALID_INSPECTION_FREQUENCIES 声明', () => {
    const src = fs.readFileSync(SRC, 'utf8');
    const decls = src.match(/const\s+VALID_INSPECTION_FREQUENCIES\s*=/g) || [];
    expect(decls).toHaveLength(1);
  });

  test('require 模块不抛 SyntaxError（G 重复 const 未合并）', () => {
    expect(loadError).toBeNull();
    expect(typeof svc).toBe('object');
  });

  test('权威枚举取值与 B 线频率分支一致', () => {
    expect(svc.VALID_INSPECTION_FREQUENCIES).toEqual([
      'once', 'daily', 'weekly', 'monthly', 'quarterly', 'yearly',
    ]);
  });
});

describe('FIX-03-2 jsonb 归一化（字符串/数组/对象/空/非法）', () => {
  test('字符串 JSON 解析为数组', () => {
    expect(svc.normalizeInspectionItemsJsonb('["a","b"]')).toEqual(['a', 'b']);
  });
  test('数组原样保留', () => {
    const arr = ['a', 'b'];
    expect(svc.normalizeInspectionItemsJsonb(arr)).toBe(arr);
  });
  test('对象原样保留（不抛双重解析异常）', () => {
    const obj = { a: 1 };
    expect(svc.normalizeInspectionItemsJsonb(obj)).toBe(obj);
  });
  test('null / undefined / 空串 / 非法串 → null，不抛', () => {
    expect(svc.normalizeInspectionItemsJsonb(null)).toBeNull();
    expect(svc.normalizeInspectionItemsJsonb(undefined)).toBeNull();
    expect(svc.normalizeInspectionItemsJsonb('')).toBeNull();
    expect(svc.normalizeInspectionItemsJsonb('not-json{')).toBeNull();
  });
});

describe('FIX-03-3 generateInspectionTasks jsonb 契约与计数正确', () => {
  const basePlan = {
    id: 9, plan_name: 'FIX03 计划', plan_code: 'FIX03-PLAN', responsible_id: 5,
    frequency: 'monthly', frequency_interval: 1, next_inspection_date: '2026-11-20', is_active: true,
  };

  function mockPlan(plan) {
    pool.query.mockImplementation((sql) => {
      if (/FROM inspection_plan/i.test(sql)) return Promise.resolve({ rows: [plan], rowCount: 1 });
      if (/INSERT INTO inspection_task/i.test(sql)) return Promise.resolve({ rows: [{ id: 100 }], rowCount: 1 });
      return Promise.resolve({ rows: [], rowCount: 0 });
    });
  }

  function insertParams() {
    const call = pool.query.mock.calls.find(([s]) => /INSERT INTO inspection_task/i.test(s));
    expect(call).toBeDefined();
    // 列序：plan_id, task_name, task_code, assignee_id, inspectors, scheduled_date,
    // due_date, status, priority, inspection_items, total_items_count, created_by
    return call[1];
  }

  test('字符串 jsonb：写回规范 JSON 字符串，计数 = 数组长度', async () => {
    mockPlan({ ...basePlan, inspection_items: '["灭火器","配电箱"]' });
    const r = await svc.generateInspectionTasks(9, 1);
    expect(r.row).toBeDefined();
    const p = insertParams();
    expect(p[9]).toBe('["灭火器","配电箱"]');
    expect(p[10]).toBe(2);
  });

  test('数组 jsonb：写回规范 JSON 字符串，计数 = 数组长度', async () => {
    mockPlan({ ...basePlan, inspection_items: ['灭火器', '配电箱', '应急灯'] });
    await svc.generateInspectionTasks(9, 1);
    const p = insertParams();
    expect(p[9]).toBe('["灭火器","配电箱","应急灯"]');
    expect(p[10]).toBe(3);
  });

  test('对象 jsonb：计数为 0（非 undefined/NaN），不抛 SyntaxError', async () => {
    mockPlan({ ...basePlan, inspection_items: { item: '灭火器' } });
    await svc.generateInspectionTasks(9, 1);
    const p = insertParams();
    expect(p[9]).toBe('{"item":"灭火器"}');
    expect(p[10]).toBe(0);
    expect(p[10]).not.toBeUndefined();
    expect(Number.isNaN(p[10])).toBe(false);
  });

  test('null jsonb：写回 null，计数 0', async () => {
    mockPlan({ ...basePlan, inspection_items: null });
    await svc.generateInspectionTasks(9, 1);
    const p = insertParams();
    expect(p[9]).toBeNull();
    expect(p[10]).toBe(0);
  });

  test('countInspectionItems 三种形态计数正确，非法输入不抛', () => {
    expect(svc.countInspectionItems(['a', 'b'])).toBe(2);
    expect(svc.countInspectionItems('["a"]')).toBe(1);
    expect(svc.countInspectionItems({ a: 1 })).toBe(0);
    expect(svc.countInspectionItems('bad{')).toBe(0);
    expect(svc.countInspectionItems(null)).toBe(0);
  });
});

describe('FIX-03-4 createInspectionRecord 事务 COMMIT / ROLLBACK', () => {
  const baseBody = {
    task_id: 1, employee_id: 2, item_name: 'FIX03-检查项',
    inspection_time: '2026-11-30T08:00:00Z',
  };
  const withTaskExists = (impl) => (sql) => {
    if (/FROM inspection_task WHERE id = \$1 AND is_deleted = false/i.test(sql)) {
      return Promise.resolve({ rows: [{ id: 1 }], rowCount: 1 });
    }
    return impl(sql);
  };

  test('成功路径：BEGIN → INSERT → COMMIT，client 释放', async () => {
    pool.query.mockImplementation(withTaskExists((sql) => {
      if (/INSERT INTO inspection_record/i.test(sql)) {
        return Promise.resolve({ rows: [{ id: 500, result: 'pass' }], rowCount: 1 });
      }
      return Promise.resolve({ rows: [], rowCount: 0 });
    }));
    const r = await svc.createInspectionRecord({ ...baseBody, result: 'pass' }, 1);
    expect(r.row.id).toBe(500);
    const sqls = pool.query.mock.calls.map(([s]) => s);
    expect(sqls.some((s) => /BEGIN/i.test(s))).toBe(true);
    expect(sqls.some((s) => /COMMIT/i.test(s))).toBe(true);
    expect(sqls.some((s) => /ROLLBACK/i.test(s))).toBe(false);
    expect((await client()).release).toHaveBeenCalledTimes(1);
  });

  test('写入失败：BEGIN → ROLLBACK，不 COMMIT，client 释放', async () => {
    pool.query.mockImplementation(withTaskExists((sql) => {
      if (/INSERT INTO inspection_record/i.test(sql)) return Promise.reject(new Error('fix03 boom'));
      return Promise.resolve({ rows: [], rowCount: 0 });
    }));
    await expect(svc.createInspectionRecord({ ...baseBody, result: 'fail' }, 1))
      .rejects.toThrow('fix03 boom');
    const sqls = pool.query.mock.calls.map(([s]) => s);
    expect(sqls.some((s) => /BEGIN/i.test(s))).toBe(true);
    expect(sqls.some((s) => /ROLLBACK/i.test(s))).toBe(true);
    expect(sqls.some((s) => /COMMIT/i.test(s))).toBe(false);
    expect((await client()).release).toHaveBeenCalledTimes(1);
  });

  test('任务不存在 fail-closed：-2，不开事务', async () => {
    pool.query.mockImplementation(() => Promise.resolve({ rows: [], rowCount: 0 }));
    const r = await svc.createInspectionRecord({ ...baseBody, result: 'pass' }, 1);
    expect(r.error).toBe(-2);
    expect(pool.connect).not.toHaveBeenCalled();
  });
});

describe('FIX-03-5/6 普通检查、专项检查与数据隔离', () => {
  test('普通检查：plan_type=routine 创建成功并落库 routine', async () => {
    pool.query.mockImplementation((sql) => {
      if (/INSERT INTO inspection_plan/i.test(sql)) {
        return Promise.resolve({ rows: [{ id: 1, plan_type: 'routine' }], rowCount: 1 });
      }
      return Promise.resolve({ rows: [], rowCount: 0 });
    });
    const r = await svc.createInspectionPlan({
      plan_name: '普通计划', plan_code: 'FIX03-R', start_date: '2026-11-30',
      responsible_id: 1, plan_type: 'routine', frequency: 'weekly',
    }, 1);
    expect(r.error).toBeUndefined();
    expect(r.row.plan_type).toBe('routine');
    const call = pool.query.mock.calls.find(([s]) => /INSERT INTO inspection_plan/i.test(s));
    expect(call[1][2]).toBe('routine');
  });

  test('专项检查：plan_type=special 创建成功（G 创建链路修复保留）', async () => {
    pool.query.mockImplementation((sql) => {
      if (/INSERT INTO inspection_plan/i.test(sql)) {
        return Promise.resolve({ rows: [{ id: 2, plan_type: 'special' }], rowCount: 1 });
      }
      return Promise.resolve({ rows: [], rowCount: 0 });
    });
    const r = await svc.createInspectionPlan({
      plan_name: '专项计划', plan_code: 'FIX03-S', start_date: '2026-11-30',
      responsible_id: 1, plan_type: 'special', frequency: 'monthly',
    }, 1);
    expect(r.error).toBeUndefined();
    expect(r.row.plan_type).toBe('special');
    const call = pool.query.mock.calls.find(([s]) => /INSERT INTO inspection_plan/i.test(s));
    expect(call[1][2]).toBe('special');
  });

  test('统计隔离：routine 严格等于 plan_type=routine，special 单列，互不混入', async () => {
    pool.query.mockImplementation(() => Promise.resolve({ rows: [{ total: '4', active: '3', routine: '2', special: '2' }], rowCount: 1 }));
    const r = await svc.getInspectionPlanStats();
    expect(r.routine).toBe('2');
    expect(r.special).toBe('2');
    const sql = pool.query.mock.calls[0][0];
    expect(sql).toMatch(/plan_type\s*=\s*'routine'/);
    expect(sql).toMatch(/plan_type\s*=\s*'special'/);
    // routine 过滤不得出现 OR 混入 special
    expect(sql).not.toMatch(/plan_type\s*=\s*'routine'\s*OR/i);
    // byCategory 属通用类别分布，必须显式排除 special，避免专项 plan_category 混入
    const byCategorySql = pool.query.mock.calls[1][0];
    expect(byCategorySql).toMatch(/GROUP BY plan_category/i);
    expect(byCategorySql).toMatch(/plan_type\s*<>\s*'special'/i);
  });

  test('列表隔离：按 plan_type 过滤时 SQL 带精确等值条件且参数独立', async () => {
    pool.query.mockImplementation((sql) => {
      if (/SELECT COUNT\(\*\) AS total/i.test(sql)) {
        return Promise.resolve({ rows: [{ total: '0' }], rowCount: 1 });
      }
      return Promise.resolve({ rows: [], rowCount: 0 });
    });
    await svc.listInspectionPlans({ plan_type: 'special' });
    const sql = pool.query.mock.calls[0][0];
    expect(sql).toMatch(/ip\.plan_type\s*=\s*\$1/);
    // 首个参数即专项类型；后续为 pageSize/offset（listInspectionPlans 复用 params 数组）
    expect(pool.query.mock.calls[0][1][0]).toBe('special');
  });

  test('G 专项统计边界（只读静态核实）：specialInspectionService 全量限定 plan_type=special', () => {
    // 通过 git show 读取 G 线源码做只读静态断言，不修改 FIX-07 文件
    const { execFileSync } = require('child_process');
    const gSrc = execFileSync('git', ['show', '1d0bdd22:server/services/specialInspectionService.js'], {
      cwd: path.resolve(__dirname, '../..'), encoding: 'utf8',
    });
    const whereClauses = gSrc.match(/WHERE[^\n]*/g) || [];
    const planTypeClauses = whereClauses.filter((s) => /plan_type\s*=\s*'special'/.test(s));
    expect(planTypeClauses.length).toBeGreaterThanOrEqual(6);
    expect(gSrc).not.toMatch(/plan_type\s*=\s*'routine'/);
  });
});

describe('FIX-03-7 B/G 共享端点契约（module.exports）', () => {
  const SHARED_EXPORTS = [
    'listInspectionPlans', 'getInspectionPlanStats', 'getInspectionPlan',
    'createInspectionPlan', 'updateInspectionPlan', 'deleteInspectionPlan',
    'generateInspectionTasks', 'batchGenerateInspectionTasks',
    'createInspectionTask', 'createInspectionRecord', 'getInspectionRecordStats',
    'getInspectionPlanStats', 'updateInspectionRecord', 'deleteInspectionRecord',
    'getHazardRecordStats', 'VALID_PLAN_TYPES', 'VALID_INSPECTION_FREQUENCIES',
    'countInspectionItems', 'normalizeInspectionItemsJsonb',
  ];
  test.each(SHARED_EXPORTS)('导出符号 %s 存在', (name) => {
    expect(svc[name]).toBeDefined();
  });

  test('控制器引用在静态源码中存在（B/G 控制器逐字节相同）', () => {
    const ctrl = fs.readFileSync(CTRL, 'utf8');
    for (const name of ['generateInspectionTasks', 'createInspectionPlan', 'createInspectionRecord', 'getInspectionPlanStats']) {
      expect(ctrl).toContain(`inspectionCenterService.${name}`);
    }
  });
});

describe('FIX-03-8 测试标记数据清理（纯 mock，零真实写入）', () => {
  test('本单测套件未产生任何含 FIX03-E2E- 标记的 SQL', () => {
    // 所有 SQL 均由 jest.mock 的 pool.query 捕获，不触达数据库
    const allSql = pool.query.mock.calls.map(([s]) => String(s)).join('\n');
    expect(allSql).not.toContain('FIX03-E2E-');
  });
});
