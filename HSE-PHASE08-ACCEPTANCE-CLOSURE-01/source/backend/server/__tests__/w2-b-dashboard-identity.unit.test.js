'use strict';

/**
 * W2-B14 看板读侧身份治理单元测试：
 * 1) leaderDashboardService 个人/组织口径只按显式 FK 归因（同名无 ID 拒绝、异人 FK 同名隔离、training 只认 employee_id）
 * 2) executiveCockpitService 两条陈旧姓名关联 SQL 修复为真实外键/真实列。
 */
jest.mock('../config/db', () => ({ pool: { query: jest.fn() } }));

const { pool } = require('../config/db');
const leader = require('../services/leaderDashboardService');
const cockpit = require('../services/executiveCockpitService');

const ORG = { rows: [
  { id: 1, parent_id: null, org_name: '环卫作业中心', org_type: 'center', org_code: 'HW', level: 1, sort_order: 1 },
  { id: 11, parent_id: 1, org_name: '长官镇作业中心', org_type: 'town_center', org_code: 'CG', level: 2, sort_order: 1 },
  { id: 12, parent_id: 1, org_name: '大曹镇作业中心', org_type: 'town_center', org_code: 'DC', level: 2, sort_order: 2 },
] };
const EMP = { rows: [
  { employee_id: 101, employee_code: 'E101', name: '张三', position_name: '乡镇作业中心经理', org_unit_id: 11, org_name: '长官镇作业中心', org_type: 'town_center', supervisor_name: null },
  { employee_id: 202, employee_code: 'E202', name: '张三', position_name: '驾驶员', org_unit_id: 11, org_name: '长官镇作业中心', org_type: 'town_center', supervisor_name: null },
] };

function mockTables(tables) {
  pool.query.mockImplementation((sql, params) => {
    if (!sql) return Promise.resolve({ rows: [] });
    if (sql.includes('hse_org_unit')) return Promise.resolve({ rows: ORG.rows });
    if (sql.includes('v_employee_org_full')) return Promise.resolve({ rows: EMP.rows });
    if (sql.includes('FROM accidents')) return Promise.resolve({ rows: tables.accidents || [] });
    if (sql.includes('FROM violation_records')) {
      const rows = tables.violation || [];
      if (sql.includes('$3')) return Promise.resolve({ rows: rows.filter(r => r.violator_id === params[2]) });
      return Promise.resolve({ rows });
    }
    if (sql.includes('FROM grid_inspection_records')) {
      const rows = tables.inspection || [];
      if (sql.includes('$3')) return Promise.resolve({ rows: rows.filter(r => r.inspector_employee_id === params[2]) });
      return Promise.resolve({ rows });
    }
    if (sql.includes('FROM training_records')) return Promise.resolve({ rows: tables.training || [] });
    if (sql.includes('hse_assessment_target')) return Promise.resolve({ rows: tables.assessment || [] });
    if (sql.includes('FROM emergency_drills')) return Promise.resolve({ rows: [] });
    if (sql.includes('FROM license_demerit_records')) return Promise.resolve({ rows: tables.demerit || [] });
    if (sql.includes('FROM vehicle_inspection_records')) return Promise.resolve({ rows: [] });
    if (sql.includes('FROM hse_driver_inspection_records')) return Promise.resolve({ rows: [] });
    if (sql.includes('FROM driver_violation')) return Promise.resolve({ rows: tables.dviol || [] });
    if (sql.includes('FROM driver_three_violation')) return Promise.resolve({ rows: tables.dtviol || [] });
    if (sql.includes('FROM risk_sources')) return Promise.resolve({ rows: tables.risk || [] });
    if (sql.includes('FROM hazards')) return Promise.resolve({ rows: tables.hazard || [] });
    if (sql.includes('FROM transfer_station_check')) return Promise.resolve({ rows: tables.transfer || [] });
    if (sql.includes('FROM personnel_insurance')) return Promise.resolve({ rows: [] });
    return Promise.resolve({ rows: [] });
  });
}

beforeEach(() => {
  pool.query.mockReset();
  pool.query.mockResolvedValue({ rows: [] });
});

describe('W2-B14 leaderDashboardService 读侧去姓名兜底', () => {
  test('同名员工甲(101)/乙(202)：无 ID 姓名记录个人与组织均不计；异人 FK 同名只归 FK 本人', async () => {
    mockTables({
      violation: [
        { id: 1, area_team: '长官镇一班', violation_level: '严重', violation_type: '三违', violator_id: null, violator_name: '张三', violation_date: '2026-02-01', _d: '2026-02-01' },
        { id: 2, area_team: '长官镇一班', violation_level: '一般', violation_type: '三违', violator_id: 202, violator_name: '张三', violation_date: '2026-02-02', _d: '2026-02-02' },
        { id: 3, area_team: '长官镇一班', violation_level: '严重', violation_type: '三违', violator_id: 101, violator_name: '张三', violation_date: '2026-02-03', _d: '2026-02-03' },
      ],
      inspection: [
        { id: 1, area_team: '长官镇', inspector_employee_id: null, personnel_name: '张三', inspection_date: '2026-04-01', _d: '2026-04-01' },
        { id: 2, area_team: '长官镇', inspector_employee_id: 202, personnel_name: '张三', inspection_date: '2026-04-02', _d: '2026-04-02' },
      ],
      training: [
        { id: 1, employee_id: 101, personnel_id: 202, training_date: '2026-05-01', _d: '2026-05-01' },
        { id: 2, employee_id: null, personnel_id: 101, training_date: '2026-05-02', _d: '2026-05-02' },
      ],
    });

    // 个人维度：经理 101 只命中 violator_id=101（1 条）、inspector=101（0）、employee_id=101 培训（1 条）
    const p = await leader.dimRecords({ query: { scope: 'personal', employeeId: '101', dim: 'violations', year: '2026' } });
    expect(p.body.code).toBe(0);
    expect(p.body.data.records.map(r => r.id)).toEqual([3]);

    const pt = await leader.dimRecords({ query: { scope: 'personal', employeeId: '101', dim: 'trainings', year: '2026' } });
    expect(pt.body.code).toBe(0);
    expect(pt.body.data.count).toBe(1);
    expect(pt.body.data.records[0].employee_id).toBe(101);
  });

  test('managerOverview 个人口径：violator_id=202 且姓名等于 101 的记录只归 202，不归 101', async () => {
    mockTables({
      violation: [
        { id: 1, area_team: '长官镇一班', violation_level: '严重', violation_type: '三违', violator_id: null, violator_name: '张三', violation_date: '2026-02-01', _d: '2026-02-01' },
        { id: 2, area_team: '长官镇一班', violation_level: '一般', violation_type: '三违', violator_id: 202, violator_name: '张三', violation_date: '2026-02-02', _d: '2026-02-02' },
      ],
      transfer: [{ id: 1, area_team: '长官镇', patrol_person: '张三', check_date: '2026-11-15', _d: '2026-11-15' }],
    });
    const r = await leader.managerOverview({ params: { employeeId: '101' }, query: {} });
    expect(r.body.code).toBe(0);
    expect(r.body.data.personal.violations).toEqual({ count: 0, serious: 0 });
    expect(r.body.data.personal.transferStations).toEqual({ checkCount: 0 });
    expect(r.body.data.jurisdiction.violations).toEqual({ count: 2, serious: 1 });
  });
});

describe('W2-B14 executiveCockpitService SQL 走真实外键与真实列', () => {
  test('overdueRectifications 按 responsible_id 关联 employee，使用 deadline_date/priority 真实列', async () => {
    const sqls = [];
    pool.query.mockImplementation(async (sql) => {
      sqls.push(sql);
      if (sql.includes('rt.task_title')) return { rows: [{ id: 1, task_title: 'T', status: 'overdue', created_at: '2026-01-01', due_date: '2026-01-10', responsible_person: '王铁民', dept_name: '镇A', priority_level: 'high' }] };
      return { rows: [] };
    });
    const r = await cockpit.majorRiskWarning({ query: { year: '2026' } });
    expect(r.body.code).toBe(0);
    const q = sqls.find(s => s.includes('FROM rectification_task rt'));
    expect(q).toContain('LEFT JOIN employee e ON e.id = rt.responsible_id AND e.is_deleted = false');
    expect(q).toContain('rt.deadline_date AS due_date');
    expect(q).toContain('rt.priority AS priority_level');
    expect(q).not.toContain('rt.due_date');
    expect(q).not.toContain('rt.priority_level');
    expect(q).not.toContain('employee_name');
  });

  test('byLevelHazardResult 按 hazard_id 外键关联 rectification_task，不再按姓名/created_by 关联', async () => {
    const sqls = [];
    pool.query.mockImplementation(async (sql) => {
      sqls.push(sql);
      if (sql.includes('FROM rectification_task') && sql.includes('GROUP BY grid_level')) return { rows: [] };
      if (sql.includes('total_tasks')) return { rows: [{ total_tasks: 0, completed_count: 0, overdue_count: 0, in_progress_count: 0, pending_count: 0 }] };
      if (sql.includes('total_inspections')) return { rows: [{ total_inspections: 0, hazard_count: 0 }] };
      return { rows: [] };
    });
    const r = await cockpit.managementPerformance({ query: { days: 30 } });
    expect(r.body.code).toBe(0);
    const q = sqls.find(s => s.includes('GROUP BY grid_level') && s.includes('hazard_count'));
    expect(q).toContain('LEFT JOIN rectification_task rt ON rt.hazard_id = i.id AND rt.is_deleted = false');
    expect(q).not.toContain('created_by');
    expect(q).not.toContain('employee_name');
  });
});