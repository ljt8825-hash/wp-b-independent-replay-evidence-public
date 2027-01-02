/**
 * 培训管理 → 考核分析 业务衔接 — 单元测试（TRAINING-ASSESSMENT-LINK-02）
 *
 * 验证考核分析的培训指标口径：
 *  - 无培训记录 → rate=null / status=no_data（不得伪装成 0 分）
 *  - 仅有“未培训”/结果缺失 → rate=null / status=untrained_only
 *  - 有效考核记录（合格/不合格/其它非空结果）才进入分母
 *  - 结果缺失与未培训分别单列计数，可从响应追溯口径
 */
jest.mock('../config/db', () => ({
  pool: { query: jest.fn() },
  isConnected: jest.fn(() => true),
  testConnection: jest.fn(),
}));

const { pool } = require('../config/db');
const svc = require('../services/hseAssessmentAnalysisService');

function mockQuery(dispatch) {
  pool.query.mockImplementation(async (sql) => {
    for (const [pattern, handler] of dispatch) {
      if (pattern.test(sql)) {
        return typeof handler === 'function' ? handler(sql) : handler;
      }
    }
    throw new Error(`unmocked query: ${String(sql).slice(0, 140)}`);
  });
}

describe('buildTrainingMetric 培训指标口径', () => {
  test('无培训记录：rate=null、status=no_data，不伪造 0 分', () => {
    const m = svc.buildTrainingMetric({ total_count: '0' });
    expect(m.rate).toBeNull();
    expect(m.status).toBe('no_data');
    expect(m.counts.total).toBe(0);
    expect(m.counts.assessed).toBe(0);
    expect(m.statusText).toBe('无培训记录');
    expect(m.source.table).toBe('training_records');
    expect(m.source.formula).toContain('排除「未培训」');
  });

  test('仅有未培训记录：rate=null、status=untrained_only，未培训不进入分母', () => {
    const m = svc.buildTrainingMetric({
      total_count: '5', qualified_count: '0', unqualified_count: '0',
      untrained_count: '4', incomplete_count: '1', other_count: '0',
    });
    expect(m.rate).toBeNull();
    expect(m.status).toBe('untrained_only');
    expect(m.counts.assessed).toBe(0);
    expect(m.counts.untrained).toBe(4);
    expect(m.counts.incomplete).toBe(1);
    expect(m.statusText).toContain('仅有未培训记录');
  });

  test('有效考核记录参与计算，未培训/缺失单独计数且不进入分母', () => {
    const m = svc.buildTrainingMetric({
      total_count: '7', qualified_count: '3', unqualified_count: '1',
      untrained_count: '2', incomplete_count: '1', other_count: '0',
    });
    // 有效考核 = 3 合格 + 1 不合格 = 4；未培训 2、缺失 1 被排除
    expect(m.counts.assessed).toBe(4);
    expect(m.rate).toBe(75);
    expect(m.status).toBe('available');
    expect(m.counts.total).toBe(7);
    expect(m.statusText).toBe('部分记录结果缺失');
  });

  test('其它非空历史结果计入有效考核，不被静默丢弃', () => {
    const m = svc.buildTrainingMetric({
      total_count: '4', qualified_count: '2', unqualified_count: '1',
      untrained_count: '0', incomplete_count: '0', other_count: '1',
    });
    expect(m.counts.assessed).toBe(4);
    expect(m.rate).toBe(50);
    expect(m.status).toBe('available');
  });
});

describe('GET /overview 培训指标衔接', () => {
  const yearStart = `${new Date().getFullYear()}-01-01`;

  function baseDispatch(trainingRow) {
    return [
      [/FROM accidents\s+WHERE is_deleted = false AND accident_date/, { rows: [{ total_count: '0', major_count: '0', serious_count: '0', general_count: '0', minor_count: '0', closed_count: '0', total_casualties: '0', total_injuries: '0', total_loss: '0', weighted_index: '0' }] }],
      [/FROM violation_records/, { rows: [{ total_count: '0', serious_count: '0', general_count: '0', minor_count: '0', closed_count: '0', pending_count: '0' }] }],
      [/FROM training_records/, { rows: [trainingRow] }],
      [/FROM rectification_task/, { rows: [{ total_count: '0', completed_count: '0', overdue_count: '0', pending_count: '0', in_progress_count: '0' }] }],
      [/FROM license_demerit_records/, { rows: [{ total_records: '0', total_points: '0', driver_count: '0', current_year_records: '0', current_year_points: '0' }] }],
      [/total_driver_count/, { rows: [{ total_driver_count: 0 }] }],
      [/hse_employee_risk_snapshot/, { rows: [{ total_employees: '0', major_count: '0', high_count: '0', medium_count: '0', low_count: '0', avg_score: '0' }] }],
      [/FROM employee e\s+LEFT JOIN employee_assignment/, { rows: [] }],
      [/FROM accidents\s+WHERE is_deleted = false AND accident_date >= CURRENT_DATE/, { rows: [] }],
      [/SELECT id, contract_no/, { rows: [] }],
      [/SELECT 1 FROM information_schema\.tables/, { rows: [{ x: 1 }] }],
      [/SELECT indicator_key, indicator_name/, { rows: [] }],
    ];
  }

  test('无培训记录：completionRates.trainingCompletionRate=null，trainingMetric 明确 no_data', async () => {
    mockQuery(baseDispatch({ total_count: '0', qualified_count: '0', unqualified_count: '0', untrained_count: '0', incomplete_count: '0', other_count: '0', avg_score: '0' }));
    const r = await svc.overview();
    const data = r.body.data;
    expect(data.completionRates.trainingCompletionRate).toBeNull();
    expect(data.trainingMetric.status).toBe('no_data');
    expect(data.actual.trainingMetricStatus).toBe('no_data');
    expect(data.actual.trainingAssessedCount).toBe(0);
    expect(data.actual.trainingUntrainedCount).toBe(0);
  });

  test('真实培训记录：按有效考核记录计算，并回传来源与计数', async () => {
    mockQuery(baseDispatch({ total_count: '7', qualified_count: '4', unqualified_count: '2', untrained_count: '1', incomplete_count: '0', other_count: '0', avg_score: '82' }));
    const r = await svc.overview();
    const data = r.body.data;
    expect(data.completionRates.trainingCompletionRate).toBe(67); // 4/6
    expect(data.trainingMetric.status).toBe('available');
    expect(data.trainingMetric.counts).toEqual({
      total: 7, qualified: 4, unqualified: 2, other: 0, assessed: 6, untrained: 1, incomplete: 0,
    });
    expect(data.trainingMetric.period.start).toBe(yearStart);
    expect(data.trainingMetric.source.table).toBe('training_records');
    expect(data.actual.trainingAssessedCount).toBe(6);
    expect(data.actual.trainingUntrainedCount).toBe(1);
  });
});
