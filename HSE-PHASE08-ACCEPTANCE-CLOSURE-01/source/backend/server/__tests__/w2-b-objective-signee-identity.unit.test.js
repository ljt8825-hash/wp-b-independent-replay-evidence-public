const fs = require('fs');
const path = require('path');

const mockPool = { query: jest.fn() };
jest.mock('../config/db', () => ({ pool: mockPool, isConnected: jest.fn(() => true) }));
jest.mock('../config/hseRules', () => ({
  getTargetResponsibilityRule: () => ({}), getContractStatuses: () => [], getContractTypes: () => [],
  getCommitteeMemberTypes: () => [], getAssessmentGradesTR: () => [], getBudgetCategories: () => [],
  getBudgetWarningThreshold: () => 80,
}));
jest.mock('../middleware/upload', () => ({ validateUploadedFile: () => ({ valid: true }), fixFilenameEncoding: (s) => s }));
jest.mock('../services/employeeResolver', () => ({ resolveEmployee: jest.fn() }));
jest.mock('../utils/encryption', () => ({ hashSensitive: (s) => 'hmac:' + s }));

const { resolveEmployee } = require('../services/employeeResolver');
const svc = require('../services/objectiveService');

beforeEach(() => {
  jest.clearAllMocks();
  mockPool.query.mockImplementation((sql) => {
    if (/FROM v_employee_current WHERE/.test(sql)) return Promise.resolve({ rows: [{ employee_id: 5, employee_code: 'E005', name: '王五', id_card: null, department: '城区', position: '经理' }] });
    return Promise.resolve({ rows: [], rowCount: 0 });
  });
  resolveEmployee.mockResolvedValue({ ok: false, reason: 'not_found' });
});

test('W2-B10 静态契约：employeeLookup 不查询 id_card 明文/ILIKE；责任书创建不传 name', () => {
  const src = fs.readFileSync(path.join(__dirname, '../services/objectiveService.js'), 'utf8');
  expect(src).not.toMatch(/id_card\s+ILIKE/i);
  expect(src).not.toMatch(/SELECT employee_id, employee_code, name, id_card,/);
  expect(src).toContain('NULL::text AS id_card');
  expect(src).toContain('employee_id IN (SELECT id FROM employee WHERE id_card_hash = $');
  expect(src).toContain('（不支持仅凭姓名匹配）');
  const rosterCreateBlock = src.slice(src.indexOf('async function rosterCreate'), src.indexOf('async function rosterTemplate'));
  expect(rosterCreateBlock).not.toMatch(/resolveSignee\(\{[^}]*name\s*:/);
});

test('W2-B10 employeeLookup：完整身份证号只做 HMAC 精确子查询，不做 ILIKE', async () => {
  const rawId = '370000199001010000';
  const r = await svc.employeeLookup({ keyword: rawId });
  expect(r.error).toBeUndefined();
  const call = mockPool.query.mock.calls.find(([sql]) => /FROM v_employee_current WHERE/.test(sql));
  expect(call[0]).toContain('employee_id IN (SELECT id FROM employee WHERE id_card_hash = $2');
  expect(call[0]).not.toMatch(/id_card\s+ILIKE/i);
  expect(call[1]).toEqual([`%${rawId}%`, 'hmac:' + rawId.toUpperCase()]);
  expect(call[0]).toContain('employee_code ILIKE $1 OR name ILIKE $1');
});

test('W2-B10 employeeLookup：普通关键词不触发身份证哈希分支', async () => {
  await svc.employeeLookup({ keyword: '王五' });
  const call = mockPool.query.mock.calls.find(([sql]) => /FROM v_employee_current WHERE/.test(sql));
  expect(call[1]).toEqual(['%王五%']);
  expect(call[0]).not.toContain('id_card_hash');
});

test('W2-B10 rosterCreate：仅传姓名不落库，resolveEmployee 入参不含 name/id_card 直查', async () => {
  const r = await svc.rosterCreate({ name: '王五', employeeId: 5 });
  expect(r.error && r.error.code).toBe(-2);
  expect(resolveEmployee).toHaveBeenCalledWith(
    expect.not.objectContaining({ name: expect.anything() }),
    expect.any(Object),
  );
  expect(resolveEmployee.mock.calls[0][0]).toEqual({ employeeId: 5, employeeCode: undefined, idCard: undefined });
  expect(mockPool.query.mock.calls.some(([sql]) => /INSERT INTO hse_target_contracts|UPDATE hse_target_contracts/.test(sql))).toBe(false);
});

test('W2-B10 rosterCreate：显式 employeeId 经 resolver + v_employee_current 在职确认后落库', async () => {
  resolveEmployee.mockResolvedValue({ ok: true, employee: { employee_id: 5, name: '王五' } });
  mockPool.query.mockImplementation((sql) => {
    if (/FROM v_employee_current\s+WHERE employee_deleted/.test(sql)) return Promise.resolve({ rows: [{ employee_id: 5, name: '王五', org_unit_id: 3, org_name: '城区' }] });
    if (/SELECT id FROM hse_target_contracts/.test(sql)) return Promise.resolve({ rows: [] });
    if (/INSERT INTO hse_target_contracts/.test(sql)) return Promise.resolve({ rows: [{ id: 77, signee_employee_id: 5, signee_person_name: '王五' }] });
    return Promise.resolve({ rows: [], rowCount: 0 });
  });
  const r = await svc.rosterCreate({ employeeId: 5, name: '随便写' });
  expect(r.error).toBeUndefined();
  const insert = mockPool.query.mock.calls.find(([sql]) => /INSERT INTO hse_target_contracts/.test(sql));
  expect(insert[1][3]).toBe(5);
  expect(insert[1][4]).toBe('王五');
});