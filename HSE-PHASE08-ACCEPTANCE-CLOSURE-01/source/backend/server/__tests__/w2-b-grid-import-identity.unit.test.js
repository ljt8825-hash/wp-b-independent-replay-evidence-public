const fs = require('fs');
const path = require('path');

const mockPool = { query: jest.fn(), connect: jest.fn() };
jest.mock('../config/db', () => ({ pool: mockPool, isConnected: jest.fn(() => true) }));
jest.mock('../middleware/upload', () => ({ fixFilenameEncoding: (s) => s, deleteFile: jest.fn() }));
jest.mock('../services/employeeResolver', () => ({
  resolveEmployee: jest.fn(),
  isNameConsistent: jest.fn(() => true),
}));
jest.mock('../routes/audit', () => ({ auditLog: jest.fn(() => Promise.resolve()) }));
jest.mock('../services/gridCompletionService', () => ({}));
jest.mock('../services/gridUncheckedDeductionService', () => ({}));
jest.mock('../services/importMemoryService', () => ({ confirmImportMemory: jest.fn() }));
jest.mock('../utils/encryption', () => ({ hashSensitive: (s) => 'hash:' + s }));

const { resolveEmployee } = require('../services/employeeResolver');
const roster = require('../services/rosterImportService');

beforeEach(() => {
  jest.clearAllMocks();
  mockPool.query.mockResolvedValue({ rows: [] });
});

test('W2-B08 静态契约：删除姓名模糊匹配网格与自动新建，仅显式 grid_id', () => {
  const imp = fs.readFileSync(path.join(__dirname, '../services/importExcelService.js'), 'utf8');
  const ros = fs.readFileSync(path.join(__dirname, '../services/rosterImportService.js'), 'utf8');
  expect(imp).not.toContain('_pickGridAreaByName');
  expect(imp).not.toMatch(/levenshtein|编辑距离/i);
  expect(imp).not.toMatch(/WHERE\s+name\s*=\s*\$1/i);
  expect(imp).toContain('SELECT id, name, grid_level, position, area FROM grid_areas WHERE id = $1 AND is_deleted = false');
  expect(imp).toMatch(/moduleType === 'personnel' \|\| moduleType === 'grid'/);
  expect(ros).not.toMatch(/SELECT[\s\S]{0,120}FROM grid_areas[\s\S]{0,120}WHERE[\s\S]{0,80}name\s*=/i);
  expect(ros).not.toMatch(/INSERT INTO grid_areas/i);
  expect(ros).toContain('unmatchedGrids');
  expect(ros).toContain('unmatchedLeaders');
});

test('W2-B08 roster：行内无显式 grid_id 不更新、不新建，记 unmatchedGrids', async () => {
  const client = { query: jest.fn().mockResolvedValue({ rows: [] }) };
  resolveEmployee.mockResolvedValue({ ok: true, employee: { employee_id: 12 } });
  const res = await roster.syncGridAreasFromRoster(client, [
    { name: '网格长甲', grid_level: '一级', employee_code: 'E001', township: '城区', area: '片区一' },
  ]);
  expect(res.created).toBe(0);
  expect(res.updated).toBe(0);
  expect(res.unmatchedGrids).toHaveLength(1);
  expect(res.unmatchedGrids[0]).toMatchObject({ row: 1, employee_code: 'E001', name: '网格长甲' });
  expect(client.query.mock.calls.some(([sql]) => /UPDATE grid_areas|INSERT INTO grid_areas/i.test(sql))).toBe(false);
});

test('W2-B08 roster：显式合法 grid_id 才 UPDATE，负责人仅按 employee_code 解析', async () => {
  const client = { query: jest.fn(async (sql) => (/SELECT id FROM grid_areas/.test(sql) ? { rows: [{ id: 7 }] } : { rows: [] })) };
  resolveEmployee.mockResolvedValue({ ok: true, employee: { employee_id: 12 } });
  const res = await roster.syncGridAreasFromRoster(client, [
    { name: '网格长甲', grid_level: '一级', position_name: '班长', employee_code: 'E001', grid_id: 7 },
  ]);
  expect(res.created).toBe(0);
  expect(res.updated).toBe(1);
  expect(res.unmatchedGrids).toHaveLength(0);
  const upd = client.query.mock.calls.find(([sql]) => /UPDATE grid_areas/.test(sql));
  expect(upd[1][3]).toBe(12);
  expect(upd[1][6]).toBe(7);
  expect(resolveEmployee).toHaveBeenCalledWith({ employeeCode: 'E001' }, { client });
});

test('W2-B08 roster：负责人解析失败记录 unmatchedLeaders，不阻断显式 grid_id 更新且不写脏 personnel_id', async () => {
  const client = { query: jest.fn(async (sql) => (/SELECT id FROM grid_areas/.test(sql) ? { rows: [{ id: 7 }] } : { rows: [] })) };
  resolveEmployee.mockResolvedValue({ ok: false, reason: 'employee_not_found' });
  const res = await roster.syncGridAreasFromRoster(client, [
    { name: '网格长乙', grid_level: '一级', employee_code: 'E404', grid_id: 7 },
  ]);
  expect(res.updated).toBe(1);
  expect(res.unmatchedLeaders).toEqual([{ row: 1, employee_code: 'E404', reason: 'employee_not_found' }]);
  const upd = client.query.mock.calls.find(([sql]) => /UPDATE grid_areas/.test(sql));
  expect(upd[1][3]).toBeNull();
});

test('W2-B08 roster：非法 grid_id 格式不查库、不更新，记 invalid_grid_id', async () => {
  const client = { query: jest.fn().mockResolvedValue({ rows: [] }) };
  const res = await roster.syncGridAreasFromRoster(client, [
    { name: '网格长丙', grid_level: '一级', grid_id: '7;DROP TABLE x' },
  ]);
  expect(res.updated).toBe(0);
  expect(res.unmatchedGrids[0].reason).toBe('invalid_grid_id');
  expect(client.query).not.toHaveBeenCalled();
});