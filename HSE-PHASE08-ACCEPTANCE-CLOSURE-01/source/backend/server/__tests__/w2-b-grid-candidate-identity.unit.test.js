const fs = require('fs');
const path = require('path');

const client = { query: jest.fn(), release: jest.fn() };
const mockPool = { connect: jest.fn(() => Promise.resolve(client)) };
jest.mock('../config/db', () => ({ pool: mockPool, isConnected: jest.fn(() => true) }));
jest.mock('../services/sanweiBehaviorDict', () => ({}));
jest.mock('../services/assessmentScoringEngine', () => ({}));
jest.mock('../services/employeeResolver', () => ({ verifyExplicitEmployeeId: jest.fn() }));

const { verifyExplicitEmployeeId } = require('../services/employeeResolver');
const svc = require('../services/gridViolationCandidateService');

function candidate() {
  return {
    id: 9, grid_record_id: 33, behavior_id: 2, behavior_code: 'B02', behavior_name: '未戴安全帽', behavior_type: '违反劳动纪律',
    behavior_text: '未戴安全帽', candidate_type: '违反劳动纪律', candidate_status: 'pending', inspection_source: 'company',
    violator_name: '张三', inspection_date: '2026-12-01', personnel_name: '李四', area_team: '城区', grid_level: '一级', position: '保洁',
    image_content: '', upload_time: null, serial_no: 'S1', grid_id: 5, inspector_employee_id: 77, raw_violation_behavior: '未戴安全帽',
  };
}

beforeEach(() => {
  jest.clearAllMocks();
  let candidateRow = candidate();
  client.query.mockImplementation((sql) => {
    if (/SELECT c\.\*, g\.violator_name/.test(sql)) return Promise.resolve({ rows: [candidateRow] });
    if (/INSERT INTO violation_records/.test(sql)) return Promise.resolve({ rows: [{ id: 501 }] });
    if (/UPDATE grid_violation_candidates/.test(sql)) return Promise.resolve({ rowCount: 1 });
    return Promise.resolve({ rows: [{ id: 501 }], rowCount: 1 });
  });
  verifyExplicitEmployeeId.mockResolvedValue({ ok: false, reason: 'not_found' });
});

test('W2-B03 静态契约：删除姓名反查，路由白名单含 violator_id', () => {
  const svcSrc = fs.readFileSync(path.join(__dirname, '../services/gridViolationCandidateService.js'), 'utf8');
  const routeSrc = fs.readFileSync(path.join(__dirname, '../routes/hse-grid-violation-candidates.js'), 'utf8');
  expect(svcSrc).not.toContain('resolveViolatorIdByName');
  expect(svcSrc).not.toMatch(/WHERE\s+name\s*=\s*\$1/i);
  expect(routeSrc).toMatch(/violator_id/);
  expect(routeSrc).toMatch(/identity_pending_verification/);
});

test('W2-B03 显式 violator_id 核验失败：400、回滚、不插正式三违', async () => {
  const r = await svc.confirmCandidate({
    candidate_id: 9, violator_id: 888, operator: { userId: 1, username: 'admin' }, ip: '127.0.0.1',
  });
  expect(r).toMatchObject({ httpStatus: 400, code: 'INVALID_VIOLATOR_ID' });
  expect(client.query).toHaveBeenCalledWith('ROLLBACK');
  expect(client.query.mock.calls.some(([sql]) => /INSERT INTO violation_records/.test(sql))).toBe(false);
});

test('W2-B03 未传 violator_id：写 NULL，返回 identity_pending_verification=true', async () => {
  const r = await svc.confirmCandidate({
    candidate_id: 9, operator: { userId: 1, username: 'admin' }, ip: '127.0.0.1',
  });
  expect(r.ok).toBe(true);
  expect(r.candidate_id).toBe(9);
  expect(r.violator_id).toBeNull();
  expect(r.identity_pending_verification).toBe(true);
  const insert = client.query.mock.calls.find(([sql]) => /INSERT INTO violation_records/.test(sql));
  expect(insert[1][4]).toBeNull();
  expect(verifyExplicitEmployeeId).not.toHaveBeenCalled();
  expect(client.query).toHaveBeenCalledWith('COMMIT');
});

test('W2-B03 显式 violator_id 核验通过：事务 client 核验并写正式键', async () => {
  verifyExplicitEmployeeId.mockResolvedValue({ ok: true, employee: { employee_id: 88 } });
  const r = await svc.confirmCandidate({
    candidate_id: 9, violator_id: 88, operator: { userId: 1, username: 'admin' }, ip: '127.0.0.1',
  });
  expect(r.violator_id).toBe(88);
  expect(r.identity_pending_verification).toBe(false);
  expect(verifyExplicitEmployeeId).toHaveBeenCalledWith({ employeeId: 88, client });
  const insert = client.query.mock.calls.find(([sql]) => /INSERT INTO violation_records/.test(sql));
  expect(insert[1][4]).toBe(88);
});