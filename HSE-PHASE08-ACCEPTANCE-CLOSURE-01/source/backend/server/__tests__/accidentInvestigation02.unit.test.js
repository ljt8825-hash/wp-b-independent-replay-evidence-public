/**
 * 事故调查记录维护 — 单元测试（B线 · ACCIDENT-WORKFLOW-02）
 *
 * 验证：
 *  1. 调查完整性判定：complete / partial / missing
 *  2. 事故详情输出包含 investigationStatus（可追溯，不改变既有结案守卫）
 *  3. 调查维护接口的空字段校验（在触达数据库前拒绝）
 */
const accidentService = require('../services/accidentService');

describe('computeInvestigationStatus 调查完整性', () => {
  test('三项齐全 → complete', () => {
    const r = accidentService.computeInvestigationStatus({
      investigator: '张三', investigation_process: '现场勘查', cause_analysis: '未保持车距',
    });
    expect(r).toEqual({ status: 'complete', filled: 3, total: 3 });
  });

  test('部分填写 → partial', () => {
    const r = accidentService.computeInvestigationStatus({
      investigator: '张三', investigation_process: '', cause_analysis: '未保持车距',
    });
    expect(r.status).toBe('partial');
    expect(r.filled).toBe(2);
  });

  test('全部为空 → missing', () => {
    const r = accidentService.computeInvestigationStatus({});
    expect(r.status).toBe('missing');
    expect(r.filled).toBe(0);
  });

  test('兼容驼峰字段（内存模式）', () => {
    const r = accidentService.computeInvestigationStatus({
      investigator: '李四', investigationProcess: '询问当事人', causeAnalysis: '培训不足',
    });
    expect(r.status).toBe('complete');
  });
});

describe('formatRow 输出调查状态', () => {
  test('详情字段包含 investigationStatus / filled / total', () => {
    const row = accidentService.formatRow({
      id: 1, accident_date: '2026-11-30', status: 'reported',
      investigator: '张三', investigation_process: '现场勘查',
    });
    expect(row.investigationStatus).toBe('partial');
    expect(row.investigationFilled).toBe(2);
    expect(row.investigationTotal).toBe(3);
  });
});

describe('accidentUpdateInvestigation 校验', () => {
  test('未提供任何调查字段 → validation-error，且不触达数据库', async () => {
    const r = await accidentService.accidentUpdateInvestigation(1, {}, {});
    expect(r.__t).toBe('validation-error');
    expect(r.message).toContain('请提供调查负责人');
  });

  test('提供空字符串 → validation-error（不得清空历史调查证据）', async () => {
    const r = await accidentService.accidentUpdateInvestigation(1, { investigator: '   ' }, {});
    expect(r.__t).toBe('validation-error');
    expect(r.message).toContain('investigator');
  });
});

describe('createAccidentInvestigation 结构化调查记录', () => {
  test('调查负责人为空 → validation-error', async () => {
    const r = await accidentService.createAccidentInvestigation(1, { investigateDate: '2026-12-01' }, {});
    expect(r.__t).toBe('validation-error');
    expect(r.message).toContain('调查负责人');
  });

  test('调查日期格式不合法 → validation-error', async () => {
    const r = await accidentService.createAccidentInvestigation(1, { investigator: '张三', investigateDate: '2026/12/01' }, {});
    expect(r.__t).toBe('validation-error');
    expect(r.message).toContain('YYYY-MM-DD');
  });

  test('事故ID非法 → validation-error', async () => {
    const r = await accidentService.createAccidentInvestigation('abc', { investigator: '张三', investigateDate: '2026-12-01' }, {});
    expect(r.__t).toBe('validation-error');
  });
});

describe('mapInvestigationRow 输出契约', () => {
  test('蛇形字段转为驼峰且保留调查证据字段', () => {
    const row = accidentService.mapInvestigationRow
      ? accidentService.mapInvestigationRow({
          id: 1, accident_id: 9, investigator: '张三', investigate_date: '2026-12-01',
          process_detail: '现场勘查', findings: '发现隐患', conclusion: '责任明确', remark: '',
        })
      : null;
    expect(row).toEqual({
      id: 1, accidentId: 9, investigator: '张三', investigateDate: '2026-12-01',
      processDetail: '现场勘查', findings: '发现隐患', conclusion: '责任明确', remark: '',
      createdAt: undefined, updatedAt: undefined,
    });
  });
});
