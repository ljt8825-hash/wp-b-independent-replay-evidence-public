const fs = require('fs');
const path = require('path');

const mockPool = { query: jest.fn() };
jest.mock('../config/db', () => ({ pool: mockPool, isConnected: jest.fn(() => true) }));
jest.mock('../routes/audit', () => ({ auditLog: jest.fn(() => Promise.resolve()) }));
jest.mock('../services/hseEventSyncService', () => ({}));
jest.mock('../services/assessmentEventService', () => ({
  EVENT_TYPES: { VIOLATION_CREATED: 'violation_created' }, publish: jest.fn(),
}));
jest.mock('../services/violationCheckerScope', () => ({
  resolveCheckerScopeFromRequest: jest.fn(),
  authoritativeCheckSource: jest.fn((scope, requested) => ({ value: scope.ok ? scope.scope : null, overridden: false, scope: scope.ok ? scope.scope : 'none', reason: '' })),
}));
jest.mock('../services/employeeResolver', () => ({
  verifyExplicitEmployeeId: jest.fn(),
  resolveEmployee: jest.fn(),
}));

const { verifyExplicitEmployeeId, resolveEmployee } = require('../services/employeeResolver');
const checkerScope = require('../services/violationCheckerScope');
const service = require('../services/violationService');

beforeEach(() => {
  jest.clearAllMocks();
  mockPool.query.mockImplementation((sql, params = []) => {
    if (sql.includes('INSERT INTO violation_records')) {
      const m = sql.match(/INSERT INTO violation_records \((.*?)\)/);
      const cols = m ? m[1].split(',') : [];
      const row = { id: 100 };
      cols.forEach((c, i) => { row[c] = params[i]; });
      return Promise.resolve({ rows: [row] });
    }
    if (/SELECT name FROM employee WHERE id/.test(sql)) return Promise.resolve({ rows: [{ name: '权威姓名' }] });
    return Promise.resolve({ rows: [], rowCount: 0 });
  });
  checkerScope.resolveCheckerScopeFromRequest.mockResolvedValue({ ok: false, reason: 'no_user' });
  verifyExplicitEmployeeId.mockImplementation(async ({ employeeId }) => {
    if (Number(employeeId) === 7) return { ok: true, employee: { employee_id: 7, name: '有效员工' } };
    return { ok: false, reason: 'not_found' };
  });
  resolveEmployee.mockResolvedValue({ ok: false, reason: 'not_found' });
});

test('W2-B02 静态 SQL：不再按姓名关联违规人/主管/岗位', () => {
  const src = fs.readFileSync(path.join(__dirname, '../services/violationService.js'), 'utf8');
  expect(src).not.toMatch(/emp\.name\s*=\s*(violation_records|v)\.violator_name/);
  expect(src).not.toMatch(/SELECT id FROM employee WHERE name = \$1/);
  expect(src).toContain('emp.employee_id = violation_records.violator_id');
  expect(src).toContain('emp.employee_id = v.violator_id');
});

test('W2-B02 创建：显式外键无效返回校验错误且不 INSERT', async () => {
  const r = await service.create({
    violationType: '违章作业', violationLevel: '一般', checkSource: '自查自纠',
    violatorName: '张三', inspectorId: 999,
  }, { user: null, ip: '127.0.0.1' });
  expect(r.error && r.error.code).toBe(-1);
  expect(mockPool.query.mock.calls.some(([sql]) => sql.includes('INSERT INTO violation_records'))).toBe(false);
});

test('W2-B02 创建：checkerScope 不可解析时 inspector 强制 null，纯姓名不反查 violator_id', async () => {
  const r = await service.create({
    violationType: '违章作业', violationLevel: '一般', checkSource: '自查自纠',
    violatorName: '唯一同名员工', inspectorId: 7, handlerId: 7,
  }, { user: null, ip: '127.0.0.1' });
  expect(r.error).toBeUndefined();
  const insert = mockPool.query.mock.calls.find(([sql]) => sql.includes('INSERT INTO violation_records'));
  const cols = insert[0].match(/INSERT INTO violation_records \((.*?)\)/)[1].split(',');
  const row = {}; cols.forEach((c, i) => { row[c] = insert[1][i]; });
  expect(row.inspector_id).toBeNull();
  expect(row.violator_id).toBeNull();
  expect(row.handler_id).toBe(7);
  expect(row.violator_name).toBe('唯一同名员工');
});

test('W2-B02 创建：显式 violatorId 核验通过才落键并按 id_card 解析', async () => {
  resolveEmployee.mockResolvedValue({ ok: true, employee: { employee_id: 88, name: '身份证命中' } });
  const r = await service.create({
    violationType: '违章作业', violationLevel: '一般', checkSource: '自查自纠',
    violatorName: '随便写', violatorIdCard: '370000199001010000',
  }, { user: null, ip: '127.0.0.1' });
  expect(r.error).toBeUndefined();
  const insert = mockPool.query.mock.calls.find(([sql]) => sql.includes('INSERT INTO violation_records'));
  const cols = insert[0].match(/INSERT INTO violation_records \((.*?)\)/)[1].split(',');
  const row = {}; cols.forEach((c, i) => { row[c] = insert[1][i]; });
  expect(row.violator_id).toBe(88);
  expect(row.violator_name).toBe('权威姓名');
  expect(resolveEmployee).toHaveBeenCalledWith({ idCard: '370000199001010000' }, expect.any(Object));
});