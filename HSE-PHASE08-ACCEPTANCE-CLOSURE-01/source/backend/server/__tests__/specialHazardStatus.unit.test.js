/**
 * D04 专项关联隐患整改分类单元测试（纯函数，不连库）
 */
const { buildHazardStatusSummary } = require('../services/specialInspectionService');

describe('buildHazardStatusSummary 分类守恒', () => {
  test('整改中/已整改/已驳回/未分类之和 = 分类总数', () => {
    const s = buildHazardStatusSummary([
      { status: 'open', count: '2' },
      { status: 'in_progress', count: '1' },
      { status: 'pending_review', count: '1' },
      { status: 'closed', count: '3' },
      { status: 'rejected', count: '1' },
      { status: 'legacy_unknown', count: '2' },
    ]);
    expect(s.rectifying).toBe(4);
    expect(s.rectified).toBe(3);
    expect(s.rejected).toBe(1);
    expect(s.unclassified).toBe(2);
    const total = Object.values(s.byStatus).reduce((a, b) => a + b, 0);
    expect(s.rectifying + s.rectified + s.rejected + s.unclassified).toBe(total);
  });

  test('空数据全部为 0', () => {
    const s = buildHazardStatusSummary([]);
    expect(s).toEqual({
      byStatus: {},
      rectifying: 0,
      rectified: 0,
      rejected: 0,
      unclassified: 0,
    });
  });
});
