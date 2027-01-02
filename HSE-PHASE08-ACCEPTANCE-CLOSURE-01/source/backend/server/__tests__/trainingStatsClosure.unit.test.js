/**
 * B05 培训统计口径单元测试（纯函数，不连库）
 */
const { computePlanStats } = require('../services/trainingStatsService');

describe('computePlanStats 计划口径', () => {
  test('未实施计划 = 总数 - 已实施，不为负；完成只来自计划状态', () => {
    const s = computePlanStats({
      planTotal: 10,
      planStatus: { in_progress: 3, completed: 2, cancelled: 1, draft: 1 },
      planImplemented: 4,
      recordCount: 30,
      attendanceCount: 18,
    });
    expect(s.planTotal).toBe(10);
    expect(s.planImplemented).toBe(4);
    expect(s.planNotImplemented).toBe(6);
    expect(s.planInProgress).toBe(3);
    expect(s.planCompleted).toBe(2);
    expect(s.planCancelled).toBe(1);
    expect(s.planDraft).toBe(1);
    expect(s.recordCount).toBe(30);
    expect(s.attendanceCount).toBe(18);
  });

  test('历史异常数据（已实施数大于计划数）不会产生负的未实施数', () => {
    const s = computePlanStats({ planTotal: 2, planImplemented: 5 });
    expect(s.planNotImplemented).toBe(0);
  });

  test('无计划时全部为 0', () => {
    const s = computePlanStats({});
    expect(s).toEqual({
      planTotal: 0,
      planImplemented: 0,
      planNotImplemented: 0,
      planInProgress: 0,
      planCompleted: 0,
      planCancelled: 0,
      planDraft: 0,
      recordCount: 0,
      attendanceCount: 0,
    });
  });
});
