const fs = require('fs');
const path = require('path');

const mockPool = { query: jest.fn(), connect: jest.fn() };
const mockEngine = { findMetricByCode: jest.fn(), findAssessmentTarget: jest.fn() };
jest.mock('../config/db', () => ({ pool: mockPool }));
jest.mock('../services/assessmentScoringEngine', () => mockEngine);
jest.mock('../services/employeeResolver', () => ({
  verifyExplicitEmployeeId: jest.fn(),
  resolveEmployee: jest.fn(),
}));

const { verifyExplicitEmployeeId, resolveEmployee } = require('../services/employeeResolver');
const { matchEmployeeId } = require('../services/safetyCultureImport');
const adapter = require('../services/ruleEngine/adapters/safetyCultureAdapter');

beforeEach(() => {
  jest.clearAllMocks();
  verifyExplicitEmployeeId.mockResolvedValue({ ok: false, reason: 'not_found' });
  resolveEmployee.mockResolvedValue({ ok: false, reason: 'not_found' });
});

test('W2-B09 静态契约：无姓名匹配 SQL，台账响应含 identityStatus', () => {
  const imp = fs.readFileSync(path.join(__dirname, '../services/safetyCultureImport.js'), 'utf8');
  const route = fs.readFileSync(path.join(__dirname, '../routes/hse-safety-culture.js'), 'utf8');
  const ad = fs.readFileSync(path.join(__dirname, '../services/ruleEngine/adapters/safetyCultureAdapter.js'), 'utf8');
  expect(imp).not.toMatch(/WHERE[\s\S]{0,100}\bname\s*=\s*\$1/i);
  expect(route).toContain('linked_verified_employee_id');
  expect(route).toContain('unlinked_no_verified_employee_id');
  expect(route).toMatch(/status\(400\)[\s\S]{0,160}未通过员工身份核验/);
  expect(ad).toContain("reason: 'no-employee-id'");
  expect(ad).toContain("reason: 'not-assessment-target'");
  expect(ad).not.toMatch(/matchEmployeeId\s*\(/);
});

test('W2-B09 matchEmployeeId：纯姓名/岗位/部门不发 SQL，直接返回 null', async () => {
  const client = { query: jest.fn() };
  const id = await matchEmployeeId(client, { name: '张三', level: '乡镇主管', dept: '城区' });
  expect(id).toBeNull();
  expect(client.query).not.toHaveBeenCalled();
  expect(verifyExplicitEmployeeId).not.toHaveBeenCalled();
  expect(resolveEmployee).not.toHaveBeenCalled();
});

test('W2-B09 matchEmployeeId：显式 employeeId 需核验，employeeCode 走统一解析器', async () => {
  const client = { query: jest.fn() };
  expect(await matchEmployeeId(client, { name: '张三', employeeId: 999 })).toBeNull();
  verifyExplicitEmployeeId.mockResolvedValue({ ok: true, employee: { employee_id: 31 } });
  expect(await matchEmployeeId(client, { name: '张三', employeeId: 31 })).toBe(31);
  resolveEmployee.mockResolvedValue({ ok: true, employee: { employee_id: 32 } });
  expect(await matchEmployeeId(client, { name: '张三', employeeCode: 'E032' })).toBe(32);
  expect(resolveEmployee).toHaveBeenCalledWith({ employeeCode: 'E032' }, { client });
});

test('W2-B09 adapter：无 employee_id 与无考核对象分别跳过且 reason 明确', async () => {
  mockPool.query.mockImplementation((sql) => {
    if (/SELECT COUNT\(\*\)::int AS c/.test(sql)) return Promise.resolve({ rows: [{ c: 3 }] });
    if (/SELECT id, level, dept, name, employee_id/.test(sql)) {
      return Promise.resolve({ rows: [
        { id: 1, level: '乡镇主管', dept: '城区', name: '无ID', employee_id: null, activities: '{}', has_manual_col: true, manual_deduct: 5 },
        { id: 2, level: '乡镇主管', dept: '城区', name: '非对象', employee_id: 44, activities: '{}', has_manual_col: true, manual_deduct: 5 },
        { id: 3, level: '管理员', dept: '本部', name: '有效对象', employee_id: 55, activities: '{}', has_manual_col: true, manual_deduct: 0 },
      ] });
    }
    return Promise.resolve({ rows: [] });
  });
  mockEngine.findMetricByCode.mockResolvedValue({ id: 1 });
  mockEngine.findAssessmentTarget.mockImplementation(async (_cid, empId) => (empId === 55 ? { id: 9, employeeId: 55, name: '有效对象', position: '管理员' } : null));

  const r = await adapter.scan({
    cycle: { id: 10 }, year: 2026, month: 12,
    rule: { metricCode: 'M', deductScore: 10, ruleName: '安全文化建设', category: 'SAFETY', scopeConfig: null },
    dryRun: false,
  });
  expect(r.scanned).toBe(3);
  expect(r.skipped).toEqual([
    { employeeId: null, name: '无ID', dept: '城区', reason: 'no-employee-id' },
    { employeeId: 44, name: '非对象', dept: '城区', reason: 'not-assessment-target' },
  ]);
  expect(mockEngine.findAssessmentTarget).toHaveBeenCalledTimes(2);
  expect(mockEngine.findAssessmentTarget).toHaveBeenCalledWith(10, 55);
  expect(r.assessed).toBe(1);
  expect(r.revocations).toHaveLength(1);
});