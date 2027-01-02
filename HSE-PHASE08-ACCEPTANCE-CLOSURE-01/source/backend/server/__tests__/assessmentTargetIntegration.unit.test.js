/**
 * 考核分析真实目标数据接入 — 单元测试（OBJECTIVES-TARGET-DATA-ENABLE-01 · WP-06）
 * mock 数据库（按 SQL 分派），验证 goals/overview 的目标来源切换与未配置降级语义。
 * 不改评分算法/权重/完成率口径：已配置条目的完成度算法与原冻结实现逐条等价。
 */
jest.mock('../config/db', () => ({
  pool: { query: jest.fn() },
  isConnected: jest.fn(() => true),
  testConnection: jest.fn(),
}));

const db = require('../config/db');
const { pool } = db;
const svc = require('../services/hseAssessmentAnalysisService');

function mockQuery(dispatch) {
  pool.query.mockImplementation(async (sql, params) => {
    for (const [pattern, handler] of dispatch) {
      if (pattern.test(sql)) {
        return typeof handler === 'function' ? handler(sql, params) : handler;
      }
    }
    throw new Error(`unmocked query: ${String(sql).slice(0, 140)}`);
  });
}

// 考核分析各统计查询的空/零基线（真实聚合口径无关本次断言目标）
const zeroStats = { rows: [{ total_count: '0', major_count: '0', serious_count: '0', general_count: '0', minor_count: '0', closed_count: '0', total_casualties: '0', total_injuries: '0', total_loss: '0', weighted_index: '0' }] };
const zeroVio = { rows: [{ total_count: '0', serious_count: '0', general_count: '0', minor_count: '0', closed_count: '0', pending_count: '0' }] };
const zeroTrain = { rows: [{ total_count: '0', qualified_count: '0', unqualified_count: '0', avg_score: '0' }] };
const zeroHazard = { rows: [{ total_count: '0', completed_count: '0', overdue_count: '0', pending_count: '0', in_progress_count: '0' }] };
const zeroDemerit = { rows: [{ total_records: '0', total_points: '0', driver_count: '0', current_year_records: '0', current_year_points: '0' }] };
const zeroDriverPop = { rows: [{ total_driver_count: 0 }] };
const zeroRisk = { rows: [{ total_employees: '0', major_count: '0', high_count: '0', medium_count: '0', low_count: '0', avg_score: '0' }] };
const emptyRows = { rows: [] };

const signedVersion = {
  id: '9100', contract_no: 'TV-2026-000001', title: '2026年度目标责任书',
  contract_type: 'company_level', status: 'signed', period_year: 2026,
  org_unit_id: null, department: null, township: null,
  effective_date: '2026-01-05', created_at: new Date(), version: '2.0',
};

beforeEach(() => {
  jest.resetAllMocks();
  pool.query.mockResolvedValue({ rows: [] });
});

describe('GET /goals 目标来源接入', () => {
  function baseDispatch(targetVersionRows, indicatorRows, infoTableRows) {
    return [
      [/SELECT id, contract_no, title, version, status, contract_type, period_year/, { rows: targetVersionRows }],
      [/SELECT c\.id, c\.contract_no/, { rows: targetVersionRows }],
      [/SELECT 1 FROM information_schema\.tables/, { rows: infoTableRows }],
      [/SELECT indicator_key, indicator_name, target_value/, { rows: indicatorRows }],
      [/FROM accidents WHERE is_deleted = false AND accident_date/, zeroStats],
      [/FROM violation_records/, zeroVio],
      [/FROM training_records/, zeroTrain],
      [/FROM rectification_task/, zeroHazard],
      [/FROM license_demerit_records/, zeroDemerit],
      [/total_driver_count/, zeroDriverPop],
      [/hse_employee_risk_snapshot/, zeroRisk],
    ];
  }

  test('无生效版本：targetValue=null / targetStatus=unconfigured / completionRate=null，contractVersion=null', async () => {
    mockQuery(baseDispatch([], [], [{ x: 1 }]));
    const r = await svc.goals();
    const data = r.body.data;
    expect(data.contractVersion).toBeNull();
    expect(data.allVersions).toEqual([]);
    expect(data.targetSource).toBe('none');
    expect(data.goals).toHaveLength(9);
    for (const g of data.goals) {
      expect(g.targetStatus).toBe('unconfigured');
      expect(g.targetValue).toBeNull();
      expect(g.completionRate).toBeNull();
      expect(g.status).toBe('unconfigured');
      // 实际值仍按真实口径计算（全 0 基线）；培训无记录时 actualValue=null（缺失≠0）
      if (g.name === '培训完成率') {
        expect(g.actualValue).toBeNull();
        expect(g.dataStatus).toBe('no_data');
      } else {
        expect(g.actualValue).toBe(0);
      }
    }
  });

  test('有生效版本：已确认指标目标值来自配置（三违 30 覆盖兜底 50），事故起数=显式 0 合法', async () => {
    mockQuery(baseDispatch(
      [signedVersion],
      [
        { indicator_key: 'violationCount', indicator_name: '三违次数控制', target_value: '30.0000', target_unit: '次', category: '安全目标', description: '公司确认' },
        { indicator_key: 'accidentCount', indicator_name: '事故起数控制', target_value: '0.0000', target_unit: '起', category: '安全目标', description: '零事故目标' },
      ],
      [{ x: 1 }],
    ));
    const r = await svc.goals();
    const data = r.body.data;
    expect(data.targetSource).toBe('contract');
    expect(data.contractVersion.id).toBe(9100);
    expect(data.contractVersion.contractNo).toBe('TV-2026-000001');
    expect(data.allVersions).toHaveLength(1);

    const violation = data.goals.find((g) => g.name === '三违次数控制');
    expect(violation.targetStatus).toBe('confirmed');
    expect(violation.targetValue).toBe(30);
    expect(violation.completionRate).toBe(100); // 实际 0 <= 30 → completed 口径
    expect(violation.status).toBe('completed');

    const accident = data.goals.find((g) => g.name === '事故起数控制');
    expect(accident.targetValue).toBe(0); // 显式确认的 0 是真实目标，非默认兜底
    expect(accident.targetStatus).toBe('confirmed');

    const training = data.goals.find((g) => g.name === '培训完成率');
    expect(training.targetStatus).toBe('unconfigured');
    expect(training.targetValue).toBeNull();
  });

  test('九项完成度算法与原冻结口径等价（配置值=原默认值时逐条一致）', async () => {
    // 全部 9 个 goals 条目按原 DEFAULT_GOAL_ITEMS 默认值确认
    const defaults = {
      accidentCount: 0, majorAccidentCount: 0, accidentWeightedIndex: 0,
      violationCount: 50, trainingCompletionRate: 95, rectificationRate: 98,
      highRiskRate: 5, demeritRate: 10, gridInspectionCompliance: 90,
    };
    const nameByKey = {
      accidentCount: '事故起数控制', majorAccidentCount: '重大事故控制',
      accidentWeightedIndex: '事故指数控制', violationCount: '三违次数控制',
      trainingCompletionRate: '培训完成率', rectificationRate: '隐患整改率',
      highRiskRate: '高风险人员控制', demeritRate: '驾驶风险控制',
      gridInspectionCompliance: '网格长巡查合规率',
    };
    const unitByKey = { accidentCount: '起', majorAccidentCount: '起', accidentWeightedIndex: '分', violationCount: '次', trainingCompletionRate: '%', rectificationRate: '%', highRiskRate: '%', demeritRate: '%', gridInspectionCompliance: '%' };
    const indicatorRows = Object.entries(defaults).map(([k, v]) => ({
      indicator_key: k, indicator_name: nameByKey[k], target_value: `${v}.0000`,
      target_unit: unitByKey[k], category: '安全目标', description: 'd',
    }));
    // 三违实际 60（超目标 50）→ 原算法 100 - (60-50)/50*50 = 90
    mockQuery(baseDispatch(
      [signedVersion], indicatorRows, [{ x: 1 }],
    ).map(([p, h]) => (p.source.includes('violation_records')
      ? [p, { rows: [{ actual: '60' }] }]
      : [p, h])));
    const r = await svc.goals();
    const violation = r.body.data.goals.find((g) => g.name === '三违次数控制');
    expect(violation.completionRate).toBeCloseTo(90, 5);
    expect(violation.status).toBe('in_progress'); // 60<=80 阈值口径
  });
});

describe('GET /overview 目标来源接入', () => {
  function baseDispatch(targetVersionRows, indicatorRows, infoTableRows) {
    return [
      [/SELECT id, contract_no, title, version, status, contract_type, period_year/, { rows: targetVersionRows }],
      [/SELECT c\.id, c\.contract_no/, { rows: targetVersionRows }],
      [/SELECT 1 FROM information_schema\.tables/, { rows: infoTableRows }],
      [/SELECT indicator_key, indicator_name, target_value/, { rows: indicatorRows }],
      [/FROM accidents/, zeroStats],
      [/FROM violation_records/, zeroVio],
      [/FROM training_records/, zeroTrain],
      [/FROM rectification_task/, zeroHazard],
      [/FROM license_demerit_records/, zeroDemerit],
      [/total_driver_count/, zeroDriverPop],
      [/hse_employee_risk_snapshot/, zeroRisk],
      [/FROM employee e\s+LEFT JOIN employee_assignment/, emptyRows],
      [/FROM accidents\s+WHERE is_deleted = false AND accident_date >= CURRENT_DATE/, emptyRows],
    ];
  }

  test('无生效版本：targets 全部标记 unconfigured，targetVersion=null，三违目标完成率=null（不以兜底伪装）', async () => {
    mockQuery(baseDispatch([], [], [{ x: 1 }]));
    const r = await svc.overview();
    const data = r.body.data;
    expect(data.targetVersion).toBeNull();
    expect(Object.values(data.targetsMeta).every((m) => m === 'unconfigured')).toBe(true);
    expect(data.completionRates.violationTargetRate).toBeNull();
    // 与目标无关的完成率口径不变
    expect(data.completionRates.accidentTargetRate).toBe(100);
    // 培训无任何记录：完成率为 null（缺失数据不得伪装成 0 分），状态 no_data
    expect(data.completionRates.trainingCompletionRate).toBeNull();
    expect(data.trainingMetric.status).toBe('no_data');
    expect(data.trainingMetric.rate).toBeNull();
  });

  test('有生效版本：confirmed 键覆盖 targets，violationTargetRate 按配置目标计算', async () => {
    mockQuery(baseDispatch(
      [signedVersion],
      [
        { indicator_key: 'violationCount', indicator_name: '三违次数控制', target_value: '30.0000', target_unit: '次', category: '安全目标', description: 'x' },
      ],
      [{ x: 1 }],
    ));
    const r = await svc.overview();
    const data = r.body.data;
    expect(data.targetsMeta.violationCount).toBe('confirmed');
    expect(data.targetsMeta.trainingCompletionRate).toBe('unconfigured');
    expect(data.targets.violationCount).toBe(30);
    expect(data.targets.trainingCompletionRate).toBe(95); // 未配置键保留目录兜底数值但标记 unconfigured
    // 实际三违 0 <= 30 → 100
    expect(data.completionRates.violationTargetRate).toBe(100);
  });
});
