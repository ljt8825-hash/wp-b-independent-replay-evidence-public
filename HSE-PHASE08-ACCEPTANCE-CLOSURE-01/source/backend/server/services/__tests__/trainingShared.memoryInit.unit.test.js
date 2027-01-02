/**
 * WP-03：培训内存降级初始化（initMemoryData）回归测试
 *
 * 背景缺陷：旧实现用 `memoryPlans.length > 0` 判断是否已初始化，
 * 当培训计划为空但存在“无计划培训记录”时会被误判为未初始化，
 * 重复调用会把 memoryRecords 清空，导致无计划记录丢失、内存统计归零。
 *
 * 本用例直接使用真实 trainingShared / trainingStatsService（不 mock），
 * 单元测试环境不调用 testConnection，isConnected() 恒为 false → 内存降级分支。
 */
const shared = require('../trainingShared');
const statsService = require('../trainingStatsService');

function resetMemory() {
  // 直接清空数组内容（保持数组引用不变，与 service 中解构到的引用一致）
  shared.memoryPlans.length = 0;
  shared.memoryRecords.length = 0;
}

function plan(over = {}) {
  return {
    id: 1,
    status: 'draft',
    training_type: 'HSE',
    is_deleted: false,
    ...over,
  };
}

function record(over = {}) {
  return {
    id: 1,
    employee_id: null,
    training_plan_id: null,
    training_date: '2026-11-01',
    training_type: 'HSE',
    duration_minutes: 60,
    result: '合格',
    dept: '',
    is_deleted: false,
    ...over,
  };
}

describe('trainingShared.initMemoryData（内存降级初始化）', () => {
  beforeEach(() => {
    resetMemory();
  });

  afterEach(() => {
    resetMemory();
  });

  test('场景1：无培训计划但存在无计划培训记录，重复初始化不得清空记录', async () => {
    shared.memoryRecords.push(record({ id: 1, employee_id: 101 }));

    shared.initMemoryData();
    shared.initMemoryData();
    shared.initMemoryData();

    expect(shared.memoryRecords).toHaveLength(1);

    const { payload } = await statsService.getStats();
    expect(payload.planTotal).toBe(0);
    expect(payload.planImplemented).toBe(0);
    expect(payload.planNotImplemented).toBe(0);
    expect(payload.recordCount).toBe(1);
    expect(payload.attendanceCount).toBe(1);
  });

  test('场景2：有培训计划且有培训记录，计划口径与参训口径正确', async () => {
    shared.memoryPlans.push(
      plan({ id: 10, status: 'completed' }),
      plan({ id: 11, status: 'draft' }),
    );
    shared.memoryRecords.push(
      record({ id: 1, employee_id: 101, training_plan_id: 10 }),
      record({ id: 2, employee_id: 102, training_plan_id: 10 }),
    );

    shared.initMemoryData();

    const { payload } = await statsService.getStats();
    expect(payload.planTotal).toBe(2);
    expect(payload.planImplemented).toBe(1); // 计划 10 有参训记录
    expect(payload.planNotImplemented).toBe(1); // 计划 11 未实施
    expect(payload.planCompleted).toBe(1);
    expect(payload.planDraft).toBe(1);
    expect(payload.recordCount).toBe(2);
    expect(payload.attendanceCount).toBe(2);
  });

  test('场景3：无计划且无记录，重复初始化稳定为 0 且不报错', async () => {
    shared.initMemoryData();
    shared.initMemoryData();

    const { payload, message } = await statsService.getStats();
    expect(payload.planTotal).toBe(0);
    expect(payload.planImplemented).toBe(0);
    expect(payload.planNotImplemented).toBe(0);
    expect(payload.recordCount).toBe(0);
    expect(payload.attendanceCount).toBe(0);
    expect(message).toContain('内存模式');
  });

  test('场景4：重复调用初始化，已有计划与记录均保留且数组引用不变', async () => {
    shared.memoryPlans.push(plan({ id: 20, status: 'in_progress' }));
    shared.memoryRecords.push(record({ id: 1, employee_id: 301, training_plan_id: 20 }));

    const plansRef = shared.memoryPlans;
    const recordsRef = shared.memoryRecords;
    for (let i = 0; i < 5; i += 1) shared.initMemoryData();

    expect(shared.memoryPlans).toBe(plansRef);
    expect(shared.memoryRecords).toBe(recordsRef);
    expect(shared.memoryPlans).toHaveLength(1);
    expect(shared.memoryRecords).toHaveLength(1);
  });

  test('场景5：数据库断连（内存降级）时统计来自内存真实数据', async () => {
    expect(shared.isConnected()).toBe(false); // 单元测试未建立数据库连接 → 降级

    shared.memoryPlans.push(plan({ id: 30, status: 'completed' }));
    shared.memoryRecords.push(
      record({ id: 1, employee_id: 401, training_plan_id: 30, result: '合格', duration_minutes: 90 }),
      record({ id: 2, employee_id: 402, training_plan_id: 30, result: '不合格', duration_minutes: 30 }),
    );

    shared.initMemoryData();

    const { payload } = await statsService.getStats();
    expect(payload.planTotal).toBe(1);
    expect(payload.planImplemented).toBe(1);
    expect(payload.recordCount).toBe(2);
    expect(payload.attendanceCount).toBe(2);
    expect(payload.totalDurationMinutes).toBe(120);
    expect(payload.qualifiedCount).toBe(1);
    expect(payload.unqualifiedCount).toBe(1);
    expect(payload.byType).toEqual({ HSE: 2 });
  });

  test('场景6：同一员工重复参训去重（有计划按员工+计划；无计划按员工+日期+类型）', async () => {
    shared.memoryPlans.push(plan({ id: 50, status: 'completed' }));
    shared.memoryRecords.push(
      // 同一员工同一计划两条记录 → 参训人数只计 1
      record({ id: 1, employee_id: 501, training_plan_id: 50, training_date: '2026-11-01' }),
      record({ id: 2, employee_id: 501, training_plan_id: 50, training_date: '2026-11-02' }),
      // 无计划：同员工同日期同类型重复 → 计数 1；不同日期 → 再计 1
      record({ id: 3, employee_id: 502, training_plan_id: null, training_date: '2026-11-03' }),
      record({ id: 4, employee_id: 502, training_plan_id: null, training_date: '2026-11-03' }),
      record({ id: 5, employee_id: 502, training_plan_id: null, training_date: '2026-11-04' }),
      // 无计划：另一员工同日期同类型 → 计 1
      record({ id: 6, employee_id: 503, training_plan_id: null, training_date: '2026-11-03' }),
      // 未落键员工的记录：计入记录数，但不计入参训人数
      record({ id: 7, employee_id: null, training_plan_id: null, training_date: '2026-11-03' }),
    );

    shared.initMemoryData();

    const { payload } = await statsService.getStats();
    expect(payload.recordCount).toBe(7);
    // 501:1 + 502(11-03):1 + 502(11-04):1 + 503:1 = 4
    expect(payload.attendanceCount).toBe(4);
  });
});
