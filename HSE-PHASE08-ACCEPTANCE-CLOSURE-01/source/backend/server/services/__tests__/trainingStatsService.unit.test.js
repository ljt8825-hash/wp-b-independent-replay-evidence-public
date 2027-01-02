/**
 * 培训统计服务单元测试（不连库）
 *
 * 覆盖 GET /api/training/stats（getStats）：
 *  - PostgreSQL 模式：统计卡基础字段 + 新增扩展字段（totalDurationMinutes /
 *    qualifiedCount / unqualifiedCount / byDept / monthlyTrend）
 *  - 内存降级模式：扩展字段返回安全默认值（向后兼容只增不改）
 */

jest.mock('../trainingShared', () => {
  const actualMem = { plans: [], records: [] };
  return {
    pool: { query: jest.fn() },
    isConnected: jest.fn(),
    ensureTables: jest.fn(),
    initMemoryData: jest.fn(),
    get memoryPlans() { return actualMem.plans; },
    get memoryRecords() { return actualMem.records; },
    camelKeys: (o) => o,
    // 以下为模块加载时可能解构引用的其余符号（仅占位）
    formatRecordRow: jest.fn(),
    calcExpiryStatus: jest.fn(),
    buildTrainingCsvExport: jest.fn(),
    paginateMemory: jest.fn(),
    buildListResponse: jest.fn(),
    sendNotFound: jest.fn(),
    resolveTrainingPersonId: jest.fn(),
    resolveTrainingPersonName: jest.fn(),
    resolveTrainerEmployeeId: jest.fn(),
  };
});

const shared = require('../trainingShared');
const service = require('../trainingStatsService');

function mockQueryForResult(sql, rows) {
  shared.pool.query.mockImplementation((q) => {
    if (String(q).includes(sql)) return Promise.resolve({ rows });
    return Promise.reject(new Error(`unexpected SQL: ${q}`));
  });
}

beforeEach(() => {
  jest.clearAllMocks();
});

describe('getStats — PostgreSQL 模式', () => {
  beforeEach(() => {
    shared.isConnected.mockReturnValue(true);
  });

  test('返回统计卡基础字段与结果/类型分布', async () => {
    // 按调用顺序：计划总数/计划状态/计划类型/已实施计划/记录总数/结果/记录类型/单位/月度/时长/参训人数
    const queries = [
      { rows: [{ total: 5 }] }, // planTotal
      { rows: [{ status: 'completed', count: 3 }, { status: 'in_progress', count: 2 }] }, // planStatus
      { rows: [{ training_type: '安全教育培训', count: 4 }] }, // planByType
      { rows: [{ c: 4 }] }, // planImplemented
      { rows: [{ total: 5 }] }, // recordTotal
      { rows: [{ result: '合格', count: 3 }, { result: '不合格', count: 1 }] }, // results
      { rows: [{ training_type: '安全教育培训', count: 4 }] }, // record types
      { rows: [{ dept: '安环管理部', count: 3 }, { dept: '项目管理层', count: 2 }] }, // depts
      { rows: [{ month: '2026-03', count: 5 }] }, // months
      { rows: [{ total_minutes: 240 }] }, // durations
      { rows: [{ c: 5 }] }, // attendance（去重参训人数）
    ];
    let idx = 0;
    shared.pool.query.mockImplementation(() => Promise.resolve(queries[idx++]));

    const res = await service.getStats();

    expect(res.message).toBe('统计成功');
    const p = res.payload;
    expect(p.totalPlans).toBe(5);
    expect(p.planImplemented).toBe(4);
    expect(p.planNotImplemented).toBe(1);
    expect(p.planCompleted).toBe(3);
    expect(p.planInProgress).toBe(2);
    expect(p.recordCount).toBe(5);
    expect(p.attendanceCount).toBe(5);
    expect(p.totalAttendees).toBe(5);
    expect(p.passRate).toBe(75); // 3/4
    expect(p.byType).toEqual({ 安全教育培训: 4 });
    // 新增扩展字段（只增不改，向后兼容）
    expect(p.totalDurationMinutes).toBe(240);
    expect(p.qualifiedCount).toBe(3);
    expect(p.unqualifiedCount).toBe(1);
    expect(p.byDept).toEqual({ 安环管理部: 3, 项目管理层: 2 });
    expect(p.monthlyTrend).toEqual([{ month: '2026-03', count: 5 }]);
  });

  test('月度趋势 SQL 使用 to_char 且 LIMIT 12（pg DATE 返回 Date 坑规避）', async () => {
    const queries = [
      { rows: [{ total: 0 }] },
      { rows: [] },
      { rows: [] },
      { rows: [{ c: 0 }] },
      { rows: [{ total: 0 }] },
      { rows: [] },
      { rows: [] },
      { rows: [] },
      { rows: [] },
      { rows: [{ total_minutes: 0 }] },
      { rows: [{ c: 0 }] },
    ];
    let idx = 0;
    shared.pool.query.mockImplementation(() => Promise.resolve(queries[idx++]));
    await service.getStats();

    const monthSql = shared.pool.query.mock.calls[8][0];
    expect(monthSql).toContain("to_char(training_date, 'YYYY-MM')");
    expect(monthSql).toContain('LIMIT 12');
  });

  test('全部为空数据时 passRate=0、扩展字段为空集合', async () => {
    const queries = [
      { rows: [{ total: 0 }] },
      { rows: [] },
      { rows: [] },
      { rows: [{ c: 0 }] },
      { rows: [{ total: 0 }] },
      { rows: [] },
      { rows: [] },
      { rows: [] },
      { rows: [] },
      { rows: [{ total_minutes: null }] },
      { rows: [{ c: 0 }] },
    ];
    let idx = 0;
    shared.pool.query.mockImplementation(() => Promise.resolve(queries[idx++]));

    const p = (await service.getStats()).payload;
    expect(p.passRate).toBe(0);
    expect(p.totalDurationMinutes).toBe(0);
    expect(p.byDept).toEqual({});
    expect(p.monthlyTrend).toEqual([]);
  });

  test('单位分布 SQL 排除空 dept 并按 count 倒序', async () => {
    const queries = [
      { rows: [{ total: 0 }] }, { rows: [] }, { rows: [] }, { rows: [{ c: 0 }] },
      { rows: [{ total: 0 }] }, { rows: [] }, { rows: [] },
      { rows: [] }, { rows: [] }, { rows: [{ total_minutes: 0 }] }, { rows: [{ c: 0 }] },
    ];
    let idx = 0;
    shared.pool.query.mockImplementation(() => Promise.resolve(queries[idx++]));
    await service.getStats();

    const deptSql = shared.pool.query.mock.calls[7][0];
    expect(deptSql).toContain("dept <> ''");
    expect(deptSql).toContain('ORDER BY count DESC');
  });
});

describe('getStats — 内存降级与数据库同口径（B-FIX-01/02）', () => {
  beforeEach(() => {
    shared.isConnected.mockReturnValue(false);
    shared.initMemoryData.mockImplementation(() => {});
    shared.memoryPlans.length = 0;
    shared.memoryPlans.push(
      { id: 10, status: 'in_progress', training_type: '安全教育培训', is_deleted: false },
      { id: 11, status: 'completed', training_type: '消防培训', is_deleted: false },
      { id: 12, status: 'cancelled', training_type: '安全教育培训', is_deleted: false },
    );
    shared.memoryRecords.length = 0;
    const rec = (o) => ({
      is_deleted: false,
      result: '合格',
      training_type: '安全教育培训',
      dept: '安环管理部',
      duration_minutes: 60,
      training_date: '2026-01-10',
      ...o,
    });
    shared.memoryRecords.push(
      rec({ id: 1, employee_id: 901, training_plan_id: 10 }),
      rec({ id: 2, employee_id: 901, training_plan_id: 10 }), // 同员工同计划重复
      rec({ id: 3, employee_id: 902, training_plan_id: 10 }), // 同计划多人参训
      rec({ id: 4, employee_id: 901, training_plan_id: null, training_date: '2026-02-01', training_type: '专项培训' }),
      rec({ id: 5, employee_id: 901, training_plan_id: null, training_date: '2026-02-01', training_type: '专项培训' }), // 无计划重复
      rec({ id: 6, employee_id: 903, training_plan_id: null, training_date: '2026-02-01', training_type: '其他培训' }),
    );
  });

  test('内存模式返回完整统计字段且语义与数据库一致', async () => {
    const p = (await service.getStats()).payload;

    // 计划口径
    expect(p.planTotal).toBe(3);
    expect(p.planImplemented).toBe(1); // 仅 plan10 有有效参训记录
    expect(p.planNotImplemented).toBe(2); // 总数 - 已实施
    expect(p.planInProgress).toBe(1);
    expect(p.planCompleted).toBe(1); // 仅来自计划状态（plan11 已完成但无参训记录）
    expect(p.planCancelled).toBe(1);
    expect(p.planDraft).toBe(0);

    // 记录 / 参训口径
    expect(p.recordCount).toBe(6);
    expect(p.attendanceCount).toBe(4); // (plan10,901)/(plan10,902)/(无计划 901 当天)/(无计划 903 当天)
    expect(p.totalAttendees).toBe(6);
    expect(p.recordCount).not.toBe(p.attendanceCount);

    // 分布与时长
    expect(p.byType).toEqual({ 安全教育培训: 3, 专项培训: 2, 其他培训: 1 });
    expect(p.byDept).toEqual({ 安环管理部: 6 });
    expect(p.totalDurationMinutes).toBe(360);
    expect(p.qualifiedCount).toBe(6);
    expect(p.monthlyTrend).toEqual([
      { month: '2026-02', count: 3 },
      { month: '2026-01', count: 3 },
    ]);
    expect(shared.pool.query).not.toHaveBeenCalled();
  });

  test('未实施计划不得计入已完成；已完成计划无参训记录也不算已实施', async () => {
    const p = (await service.getStats()).payload;
    expect(p.planCompleted).toBe(1);
    expect(p.planImplemented).toBe(1);
    expect(p.planNotImplemented).toBe(p.planTotal - p.planImplemented);
    expect(p.planCompleted).toBeLessThanOrEqual(p.planTotal);
  });
});

describe('getStats — 数据库模式去重口径（B-FIX-02）', () => {
  test('记录条数、去重参训人数、计划实施数分别独立计算', async () => {
    shared.isConnected.mockReturnValue(true);
    const queries = [
      { rows: [{ total: 5 }] }, // planTotal
      { rows: [{ status: 'draft', count: 3 }, { status: 'completed', count: 2 }] }, // planStatus
      { rows: [] }, // planByType
      { rows: [{ c: 3 }] }, // planImplemented
      { rows: [{ total: 10 }] }, // recordTotal
      { rows: [{ result: '合格', count: 8 }, { result: '不合格', count: 2 }] }, // results
      { rows: [] }, // record types
      { rows: [] }, // depts
      { rows: [] }, // months
      { rows: [{ total_minutes: 600 }] }, // durations
      { rows: [{ c: 4 }] }, // attendance（去重）
    ];
    let idx = 0;
    shared.pool.query.mockImplementation(() => Promise.resolve(queries[idx++]));
    const p = (await service.getStats()).payload;
    expect(p.planTotal).toBe(5);
    expect(p.planImplemented).toBe(3);
    expect(p.planNotImplemented).toBe(2);
    expect(p.planCompleted).toBe(2);
    expect(p.recordCount).toBe(10);
    expect(p.attendanceCount).toBe(4);
    expect(p.passRate).toBe(80);
    expect(shared.pool.query).toHaveBeenCalledTimes(11);
  });
});

describe('getStats — 内存降级模式', () => {
  beforeEach(() => {
    shared.isConnected.mockReturnValue(false);
    shared.initMemoryData.mockImplementation(() => {});
    // memoryPlans/memoryRecords 为 getter 代理的数组，原地清空后填充
    shared.memoryPlans.length = 0;
    shared.memoryPlans.push(
      { status: 'ongoing', is_deleted: false },
      { status: 'completed', is_deleted: false },
    );
    shared.memoryRecords.length = 0;
    shared.memoryRecords.push(
      { result: '合格', is_deleted: false },
      { result: '合格', is_deleted: false },
      { result: '不合格', is_deleted: false },
    );
  });

  test('扩展字段返回安全默认值（不抛错、不依赖 DB）', async () => {
    const p = (await service.getStats()).payload;
    expect(p.totalPlans).toBe(2);
    expect(p.ongoing).toBe(1);
    expect(p.completed).toBe(1);
    expect(p.qualifiedCount).toBe(2);
    expect(p.unqualifiedCount).toBe(1);
    expect(p.byType).toEqual({});
    expect(p.byDept).toEqual({});
    expect(p.monthlyTrend).toEqual([]);
    expect(p.totalDurationMinutes).toBe(0);
    expect(shared.pool.query).not.toHaveBeenCalled();
  });
});
