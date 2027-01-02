/**
 * 事故调查完整性结案守卫 — 单元测试（USABILITY-CLOSURE-02-FIX-01 / WP-01）
 *
 * 只验证纯函数判定；事务/路由/并发由 accidentInvestigationCloseGuard02.integration.test.js 覆盖。
 */
const {
  assessInvestigationCompleteness,
  computeInvestigationStatus,
  INVESTIGATION_SUMMARY_FIELDS,
  INVESTIGATION_RECORD_FIELDS,
} = require('../services/accidentService');

const COMPLETE_SUMMARY = {
  investigator: '张三',
  investigation_process: '现场勘查、询问当事人、调取监控',
  cause_analysis: '直接原因：未保持安全车距；间接原因：培训不足',
};

const COMPLETE_RECORD = {
  id: 1,
  investigator: '李四',
  investigate_date: '2026-12-01',
  process_detail: '现场勘查与取证',
  findings: '发现未保持安全距离',
  conclusion: '当事人负主要责任',
  is_deleted: false,
};

describe('assessInvestigationCompleteness 字段口径', () => {
  test('摘要证据要求调查负责人/调查过程/原因分析三项', () => {
    expect(INVESTIGATION_SUMMARY_FIELDS.map((f) => f.label)).toEqual([
      '调查负责人', '调查过程', '原因分析',
    ]);
  });

  test('结构化证据要求调查负责人/调查日期/调查过程/调查发现/调查结论五项', () => {
    expect(INVESTIGATION_RECORD_FIELDS.map((f) => f.label)).toEqual([
      '调查负责人', '调查日期', '调查过程', '调查发现', '调查结论',
    ]);
  });
});

describe('assessInvestigationCompleteness 判定', () => {
  test('无调查摘要、无结构化调查记录 → missing', () => {
    const r = assessInvestigationCompleteness({}, []);
    expect(r.status).toBe('missing');
    expect(r.evidenceSource).toBe('none');
    expect(r.reason).toContain('事故调查证据缺失');
  });

  test('仅填写调查负责人 → partial，且明确指出缺少项', () => {
    const r = assessInvestigationCompleteness({ investigator: '张三' }, []);
    expect(r.status).toBe('partial');
    expect(r.summary.filled).toBe(1);
    expect(r.summary.missingFields).toEqual(['调查过程', '原因分析']);
    expect(r.reason).toContain('调查过程');
  });

  test('调查摘要缺少必要字段 → partial', () => {
    const r = assessInvestigationCompleteness({
      investigator: '张三', investigation_process: '现场勘查', cause_analysis: '',
    }, []);
    expect(r.status).toBe('partial');
    expect(r.reason).toContain('原因分析');
  });

  test('历史摘要三项完整且无结构化记录 → complete（兼容历史数据）', () => {
    const r = assessInvestigationCompleteness(COMPLETE_SUMMARY, []);
    expect(r.status).toBe('complete');
    expect(r.evidenceSource).toBe('summary');
  });

  test('结构化调查记录不完整 → partial（即使摘要完整也不得绕过台账）', () => {
    const r = assessInvestigationCompleteness(COMPLETE_SUMMARY, [
      { id: 1, investigator: '李四', investigate_date: '2026-12-01', process_detail: '仅过程', findings: null, conclusion: '', is_deleted: false },
    ]);
    expect(r.status).toBe('partial');
    expect(r.evidenceSource).toBe('structured');
    expect(r.reason).toContain('无完整记录');
  });

  test('结构化调查记录已删除 → 不计入完整调查', () => {
    const deleted = { ...COMPLETE_RECORD, is_deleted: true };
    const r = assessInvestigationCompleteness({}, [deleted]);
    expect(r.status).toBe('missing');
    expect(r.structured.total).toBe(0);
  });

  test('存在完整有效结构化记录 → complete（摘要为空也成立）', () => {
    const r = assessInvestigationCompleteness({}, [COMPLETE_RECORD]);
    expect(r.status).toBe('complete');
    expect(r.evidenceSource).toBe('structured');
    expect(r.structured.complete).toBe(1);
  });

  test('空结构化记录不得当作完整证据', () => {
    const r = assessInvestigationCompleteness({}, [
      { id: 2, investigator: '', investigate_date: null, process_detail: '', findings: '', conclusion: '', is_deleted: false },
    ]);
    expect(r.status).not.toBe('complete');
  });

  test('前端传入的 investigationStatus/filled 结论字段不参与判定', () => {
    const r = assessInvestigationCompleteness(
      { investigationStatus: 'complete', investigationFilled: 3, investigationTotal: 3 },
      [],
    );
    expect(r.status).toBe('missing');
  });

  test('驼峰摘要字段（内存模式）兼容', () => {
    const r = assessInvestigationCompleteness({
      investigator: '张三', investigationProcess: '现场勘查', causeAnalysis: '培训不足',
    }, []);
    expect(r.status).toBe('complete');
  });

  test('computeInvestigationStatus 仍保持摘要口径（列表展示兼容）', () => {
    expect(computeInvestigationStatus({ investigator: '张三' })).toEqual({ status: 'partial', filled: 1, total: 3 });
  });
});
