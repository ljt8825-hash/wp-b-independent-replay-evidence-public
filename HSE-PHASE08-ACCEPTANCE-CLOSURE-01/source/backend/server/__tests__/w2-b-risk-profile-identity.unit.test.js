const fs = require('fs');
const path = require('path');

const mockPool = { query: jest.fn() };
jest.mock('../config/db', () => ({ pool: mockPool }));
const svc = require('../services/hseRiskProfileService');

const read = (rel) => fs.readFileSync(path.join(__dirname, '..', rel), 'utf8');

test('W2-B11 静态契约：全仓目标文件无假表 violations、无姓名/乡镇关联，真实表/列已切换', () => {
  const files = [
    'services/hseRiskProfileService.js',
    'routes/hse-risk-profile-detail.js',
    'sql/sprint61_risk_profile_migration.sql',
    'services/riskScoreService.js',
    'routes/hse-risk-profile-base.js',
    '../hse-employee-master-data-design-v1.1-final.md',
    'sql/Sprint6.1员工风险画像开发设计说明.md',
  ];
  for (const rel of files) {
    const src = read(rel);
    expect(src).not.toMatch(/\b(FROM|JOIN|UPDATE|INTO)\s+violations\b/i);
    expect(src).not.toMatch(/v\.name\s*=\s*e\.name|involved_person\s*=\s*e\.name/i);
    expect(src).not.toMatch(/violation_records[\s\S]{0,160}township\s*=/i);
  }
  const svcSrc = read('services/hseRiskProfileService.js');
  expect(svcSrc).toContain('FROM violation_records v');
  expect(svcSrc).toContain('v.violator_id = e.id');
  expect(svcSrc).toContain('COALESCE(v.is_deleted, false) = false');
  expect(svcSrc).toContain('a.personnel_id = e.id');
  expect(svcSrc).toContain('er.is_primary = true');
  expect(svcSrc).toContain('async function fetchBaseProfile');
  const routeSrc = read('routes/hse-risk-profile-detail.js');
  for (const t of ['license_demerit_records', 'hse_driver_inspection_records', 'training_records', 'FROM violation_records v']) {
    expect(routeSrc).toContain(t);
  }
  const migration = read('sql/sprint61_risk_profile_migration.sql');
  expect(migration).toMatch(/CREATE OR REPLACE VIEW v_employee_risk_profile[\s\S]*FROM violation_records/i);
  expect(read('services/riskScoreService.js')).toMatch(/training_records\s+\w*\s*WHERE employee_id = \$1/i);
  expect(read('routes/hse-risk-profile-base.js')).toMatch(/FROM training_records/i);
});

test('W2-B11 fetchBaseProfile：直接查真实表并返回 25 列契约', async () => {
  const cols = ['employee_id', 'employee_code', 'name', 'gender', 'org_unit_id', 'org_name', 'operation_unit_id', 'unit_name', 'unit_type', 'position_id', 'position_name', 'responsibility_type', 'grid_level', 'grid_role', 'inspection_frequency', 'violation_count_12m', 'violation_types', 'training_compliance_rate', 'training_pending_count', 'training_expired_count', 'accident_count', 'accident_responsible_count', 'hazard_responsible_count', 'hazard_open_count', 'patrol_completion_rate'];
  const row = {}; cols.forEach((c, i) => { row[c] = i; });
  mockPool.query.mockResolvedValue({ rows: [row] });
  const r = await svc.fetchBaseProfile(42);
  expect(Object.keys(r)).toHaveLength(25);
  expect(cols.every((c) => c in r)).toBe(true);
  const [sql, params] = mockPool.query.mock.calls[0];
  expect(params).toEqual([42]);
  expect(sql).toMatch(/JOIN employee_assignment er[\s\S]*is_current = true[\s\S]*is_primary = true[\s\S]*is_deleted = false/);
  expect(sql).toMatch(/FROM violation_records v[\s\S]*v\.violator_id = e\.id/);
  expect(sql).toMatch(/FROM accidents a[\s\S]*a\.personnel_id = e\.id/);
  expect(sql).not.toMatch(/v_employee_risk_profile/i);
  expect(sql).not.toMatch(/JOIN\s+violations\b/i);
});

test('W2-B11 detail：三违/事故/培训明细使用真实表与显式外键参数', async () => {
  const base = { employee_id: 42, name: '王五', position_name: '保洁员', responsibility_type: null, grid_role: null, org_name: '城区' };
  mockPool.query.mockImplementation((sql) => {
    if (/FROM employee e\s+JOIN employee_assignment er/.test(sql)) return Promise.resolve({ rows: [base] });
    if (/FROM violation_records v/.test(sql)) return Promise.resolve({ rows: [{ violation_date: '2026-11-01', punishment: '警告', amount: 100, township: '城区' }] });
    if (/FROM accidents a/.test(sql)) return Promise.resolve({ rows: [] });
    if (/FROM employee_training_status ts/.test(sql)) return Promise.resolve({ rows: [] });
    return Promise.resolve({ rows: [] });
  });
  const r = await svc.detail(42);
  expect(r.notFound).toBe(false);
  expect(r.payload).toBeTruthy();
  const calls = mockPool.query.mock.calls;
  const vq = calls.find(([sql]) => /punishment_type AS punishment/.test(sql));
  expect(vq[0]).toContain('v.punishment_type AS punishment');
  expect(vq[0]).toContain('v.punishment_amount AS amount');
  expect(vq[0]).toContain('v.area_team AS township');
  expect(vq[0]).not.toMatch(/FROM\s+violations\b/i);
  expect(vq[1]).toEqual([42]);
  const aq = calls.find(([sql]) => /a\.accident_date, a\.accident_type/.test(sql));
  expect(aq[0]).toMatch(/personnel_id = \$1/);
  const tq = calls.find(([sql]) => /SELECT ts\.compliance_rate, ts\.compliance_status/.test(sql));
  expect(tq[1]).toEqual([42]);
  expect(calls.some(([sql]) => /township\s*=|violator_name\s*=/.test(sql))).toBe(false);
});

test('W2-B11 detail：员工不存在返回 notFound', async () => {
  mockPool.query.mockResolvedValue({ rows: [] });
  const r = await svc.detail(999);
  expect(r).toEqual({ notFound: true });
});