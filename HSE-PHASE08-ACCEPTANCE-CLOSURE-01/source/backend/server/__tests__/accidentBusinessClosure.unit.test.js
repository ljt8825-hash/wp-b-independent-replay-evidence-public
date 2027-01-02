/**
 * 事故管理业务闭环单元测试（A线）
 * 覆盖：调查字段映射、整改状态中英映射与守恒口径（不连库）
 */
const service = require('../services/accidentService');

describe('A02 调查字段映射', () => {
  test('formatRow 输出调查负责人/调查过程/原因分析', () => {
    const row = {
      id: 1,
      accident_date: '2026-11-30',
      description: '测试事故',
      investigator: '李调查',
      investigation_process: '现场勘查与询问',
      cause_analysis: '未保持车距',
      level: '一般',
      status: 'processing',
      accident_type: '交通',
    };
    const formatted = service.formatRow(row);
    expect(formatted.investigator).toBe('李调查');
    expect(formatted.investigationProcess).toBe('现场勘查与询问');
    expect(formatted.causeAnalysis).toBe('未保持车距');
  });
});

describe('A03/A04 整改状态映射', () => {
  test('DB 中文状态映射为 API 英文枚举', () => {
    expect(service.rectStatusEn('待整改')).toBe('pending');
    expect(service.rectStatusEn('待验证')).toBe('submitted');
    expect(service.rectStatusEn('已通过')).toBe('verified');
    expect(service.rectStatusEn('已驳回')).toBe('rejected');
    expect(service.rectStatusEn('历史未知状态')).toBe('pending');
  });

  test('formatRectification 复用历史列并输出统一结构', () => {
    const item = service.formatRectification({
      id: 9,
      accident_id: '12',
      measure: '补充安全培训',
      responsible_team: '作业一队',
      responsible_person: '张队长',
      deadline: '2026-12-31',
      status: '待验证',
      implement_note: '已完成培训',
      verified_by: null,
      verify_note: null,
    });
    expect(item.accidentId).toBe(12);
    expect(item.measureContent).toBe('补充安全培训');
    expect(item.responsibleUnit).toBe('作业一队');
    expect(item.status).toBe('submitted');
    expect(item.statusCn).toBe('待验证');
    expect(item.implementNote).toBe('已完成培训');
  });
});
