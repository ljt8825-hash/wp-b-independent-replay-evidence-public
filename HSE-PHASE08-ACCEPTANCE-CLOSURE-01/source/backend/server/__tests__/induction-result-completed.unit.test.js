/**
 * P1-04（XWP-10 子项③a）三级教育完成状态门禁单测
 *
 * 范围：
 *   1. 服务层 trainingService.completeInductionLevel：结果门禁 fail-closed（不合格/failed/未考/空值/非法值零写库拒绝），
 *      身份存在性（v_employee_current）、必备项与前置等级门禁，历史 completed/pass 读兼容与重复写不绕过。
 *   2. 同表旁路封堵：createInductionTraining / updateInductionTraining 不得直接写入 completed 状态。
 *   3. 状态转换：内存状态机下 pending/in_progress →（拒绝不变 / 合格转 completed）→ 三级全合格 overall completed。
 *   4. 接口层：真实 routes/hse-employee/trainings + 真实 RBAC（requireRole/requirePermission）+ 真实 controller
 *      + 真实 trainingService（仅 mock config/db 与 routes/audit 持久化），验证响应 success:false、不触发完成审计。
 *   5. 边界守护：其它培训业务（training_record 的 updateTrainingRecord）完成规则不被改变。
 *
 * 纯 mock 单测：不连接任何真实数据库、不启动服务器。
 */
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-secret-key-for-unit-tests';
process.env.JWT_REFRESH_SECRET = process.env.JWT_REFRESH_SECRET || 'test-refresh-secret-key-for-unit-tests';

jest.mock('../config/db', () => ({
  __esModule: true,
  pool: { query: jest.fn(), connect: jest.fn() },
  isConnected: jest.fn(() => true),
}));

jest.mock('../routes/audit', () => ({
  auditLog: jest.fn(() => Promise.resolve()),
}));

const express = require('express');
const request = require('supertest');
const { pool, isConnected } = require('../config/db');
const { auditLog } = require('../routes/audit');
const trainingService = require('../services/trainingService');
const trainingsRouter = require('../routes/hse-employee/trainings');

const ADMIN = { id: 1, username: 'admin', role: 'admin' };
const BASE_URL = '/api/hse/employee/induction-trainings';
const COMPLETE_URL = (id = 1) => `${BASE_URL}/${id}/complete-level`;

function baseInductionRow(overrides = {}) {
  return {
    id: 1,
    employee_id: 3866,
    position_id: 1394,
    induction_start_date: '2026-12-01',
    induction_end_date: null,
    company_level_status: 'pending',
    company_level_date: null,
    company_level_trainer: null,
    company_level_hours: '0.00',
    company_level_result: null,
    department_level_status: 'pending',
    department_level_date: null,
    department_level_trainer: null,
    department_level_hours: '0.00',
    department_level_result: null,
    team_level_status: 'pending',
    team_level_date: null,
    team_level_trainer: null,
    team_level_hours: '0.00',
    team_level_result: null,
    total_hours: '0.00',
    overall_status: 'in_progress',
    overall_result: null,
    qualified_date: null,
    expiry_date: null,
    remark: null,
    created_by: 1,
    is_deleted: false,
    ...overrides,
  };
}

let state;
let queryLog;
let writeLog;

function resetDbMock(rowOverrides = {}, opts = {}) {
  state = {
    row: rowOverrides === null ? null : baseInductionRow(rowOverrides),
    employeeExists: opts.employeeExists !== false,
  };
  queryLog = [];
  writeLog = [];
  pool.query.mockReset();
  pool.query.mockImplementation(async (sql, params = []) => {
    const text = String(sql);
    const norm = text.replace(/\s+/g, ' ').trim();
    queryLog.push({ sql: text, norm, params });
    if (/^(UPDATE|INSERT|DELETE)\b/i.test(norm)) writeLog.push({ sql: text, norm, params });

    if (/FROM v_employee_current/i.test(norm)) {
      const id = Number(params[0]);
      const rows = state.employeeExists && Number.isInteger(id) && id > 0 ? [{ employee_id: id }] : [];
      return { rows, rowCount: rows.length };
    }
    if (/SELECT id FROM employee_induction_training WHERE employee_id = \$1/i.test(norm)) {
      const match = state.row && !state.row.is_deleted && state.row.employee_id === Number(params[0]);
      const rows = match ? [{ id: state.row.id }] : [];
      return { rows, rowCount: rows.length };
    }
    if (/FROM employee_induction_training eit/i.test(norm)) {
      if (!state.row || state.row.is_deleted) return { rows: [], rowCount: 0 };
      const rows = [{ ...state.row, employee_name: '测试员工', position_name: '测试岗位' }];
      return { rows, rowCount: 1 };
    }
    if (/^SELECT \* FROM employee_induction_training WHERE id = \$1/i.test(norm)) {
      if (!state.row || (norm.includes('is_deleted = false') && state.row.is_deleted)) return { rows: [], rowCount: 0 };
      return { rows: [{ ...state.row }], rowCount: 1 };
    }
    if (/^UPDATE employee_induction_training SET .*_level_status = 'completed'/i.test(norm)) {
      if (!state.row || state.row.is_deleted) return { rows: [], rowCount: 0 };
      const m = norm.match(/SET ([a-z]+)_level_status = 'completed'/i);
      const prefix = m[1];
      const [trainer, hours, result] = params;
      state.row[`${prefix}_level_status`] = 'completed';
      state.row[`${prefix}_level_date`] = '2026-12-25';
      state.row[`${prefix}_level_trainer`] = trainer;
      state.row[`${prefix}_level_hours`] = Number(hours).toFixed(2);
      state.row[`${prefix}_level_result`] = result;
      return { rows: [{ ...state.row }], rowCount: 1 };
    }
    if (/^UPDATE employee_induction_training SET total_hours = \$1,/i.test(norm)) {
      const [totalHours, overallResult] = params;
      state.row.total_hours = Number(totalHours).toFixed(2);
      state.row.overall_status = 'completed';
      state.row.overall_result = overallResult;
      state.row.qualified_date = overallResult === 'passed' ? '2026-12-25' : null;
      state.row.induction_end_date = '2026-12-25';
      return { rows: [], rowCount: 0 };
    }
    if (/^UPDATE employee_induction_training SET total_hours = \$1 WHERE id = \$2/i.test(norm)) {
      state.row.total_hours = Number(params[0]).toFixed(2);
      return { rows: [], rowCount: 0 };
    }
    if (/^INSERT INTO employee_induction_training/i.test(norm)) {
      const [empId, posId, startDate, cSt, dSt, tSt, remark, createdBy] = params;
      state.row = baseInductionRow({
        id: 2, employee_id: empId, position_id: posId, induction_start_date: startDate,
        company_level_status: cSt, department_level_status: dSt, team_level_status: tSt,
        remark, created_by: createdBy,
      });
      return { rows: [{ ...state.row }], rowCount: 1 };
    }
    if (/^UPDATE employee_induction_training SET /i.test(norm)) {
      if (!state.row || state.row.is_deleted) return { rows: [], rowCount: 0 };
      return { rows: [{ ...state.row }], rowCount: 1 };
    }
    if (/^UPDATE training_record SET /i.test(norm)) {
      return { rows: [{ id: params[params.length - 1], status: 'completed', assessment_result: 'passed' }], rowCount: 1 };
    }
    throw new Error('Unexpected SQL in P1-04 unit test mock: ' + norm);
  });
  isConnected.mockReturnValue(true);
}

function buildApp(user = ADMIN) {
  const app = express();
  app.use(express.json());
  app.use((req, res, next) => {
    if (user) req.user = user;
    next();
  });
  app.use('/api/hse/employee', trainingsRouter);
  return app;
}

const NON_PASS_RESULTS = [
  ['不合格', '不合格'],
  ['failed', 'failed'],
  ['未考', '未考'],
  ['补考字样', '不合格（补考）'],
  ['空字符串', ''],
  ['纯空格', '   '],
  ['null', null],
  ['数字 0', 0],
  ['数字 123', 123],
  ['负数 -1', -1],
  ['乱码字符串', '乱码字符串xyz'],
  ['pass 非规范短写', 'pass'],
  ['exempted 状态词非考核结果', 'exempted'],
  ['对象', { value: 'passed' }],
  ['数组', ['passed']],
  ['布尔 true', true],
  ['布尔 false', false],
];

beforeEach(() => {
  resetDbMock();
  auditLog.mockClear();
  auditLog.mockImplementation(() => Promise.resolve());
});

describe('P1-04 服务层 completeInductionLevel — 结果门禁 fail-closed', () => {
  it.each(NON_PASS_RESULTS)('result=%s 时返回 error 且不执行任何 SQL（零 UPDATE、零隐式 passed）', async (_label, value) => {
    const res = await trainingService.completeInductionLevel(1, { level: 'company', trainer: '张安全员', hours: 8, result: value });
    expect(res.error).toBe(-3);
    expect(res.row).toBeUndefined();
    expect(res.message).toMatch(/合格|通过/);
    expect(pool.query).not.toHaveBeenCalled();
    expect(writeLog).toHaveLength(0);
  });

  it('result 字段完全缺失（undefined / 省略 / body 为空对象）时不隐式补 passed，零 SQL 调用', async () => {
    for (const body of [{ level: 'company' }, { level: 'company', result: undefined }, {}]) {
      resetDbMock();
      const res = await trainingService.completeInductionLevel(1, body);
      expect(res.error).toBe(-3);
      expect(pool.query).not.toHaveBeenCalled();
      expect(writeLog).toHaveLength(0);
    }
  });

  it.each([['null body', null], ['undefined body', undefined]])('body=%s 时 fail-closed 返回 error，零 SQL 调用', async (_label, body) => {
    const res = await trainingService.completeInductionLevel(1, body);
    expect(res.error).toBe(-3);
    expect(pool.query).not.toHaveBeenCalled();
  });

  it.each(['', 'invalid', 'COMPANY', null, undefined])('level=%s 非法时即使 result=passed 也拒绝且零 SQL', async (level) => {
    const res = await trainingService.completeInductionLevel(1, { level, result: 'passed' });
    expect(res.error).toBe(-3);
    expect(res.message).toContain('level');
    expect(pool.query).not.toHaveBeenCalled();
  });

  it.each(['abc', '0', '-3', '', 0])('记录 id=%s 非法时拒绝且零 SQL', async (id) => {
    const res = await trainingService.completeInductionLevel(id, { level: 'company', result: 'passed' });
    expect(res.error).toBe(-3);
    expect(pool.query).not.toHaveBeenCalled();
  });
});

describe('P1-04 服务层 — 记录存在性、员工身份与缺项/前置门禁', () => {
  it('入职培训记录不存在（或已软删除）时返回 -2 且无任何 UPDATE', async () => {
    for (const ov of [null, { is_deleted: true }]) {
      resetDbMock(ov);
      const res = await trainingService.completeInductionLevel(1, { level: 'company', result: 'passed' });
      expect(res).toEqual({ error: -2, message: '入职培训记录不存在' });
      expect(writeLog).toHaveLength(0);
      expect(queryLog.every((q) => q.norm.startsWith('SELECT'))).toBe(true);
    }
  });

  it.each([[null], [0], [''], ['abc'], [-1], [false]])('employee_id=%s 身份不明确时拒绝，零 UPDATE', async (empId) => {
    resetDbMock({ employee_id: empId });
    const res = await trainingService.completeInductionLevel(1, { level: 'company', result: 'passed' });
    expect(res.error).toBe(-3);
    expect(res.message).toContain('员工身份');
    expect(writeLog).toHaveLength(0);
    expect(queryLog).toHaveLength(1); // 只读培训记录，不继续后续查询
  });

  it('employee_id 在 v_employee_current 中不存在或员工已删除时拒绝，零 UPDATE', async () => {
    resetDbMock({}, { employeeExists: false });
    const res = await trainingService.completeInductionLevel(1, { level: 'company', result: 'passed' });
    expect(res.error).toBe(-3);
    expect(res.message).toContain('员工不存在或已失效');
    expect(writeLog).toHaveLength(0);
    expect(queryLog).toHaveLength(2);
    expect(queryLog[1].norm).toContain('FROM v_employee_current');
    expect(queryLog[1].params).toEqual([3866]);
  });

  it('必备信息 position_id / induction_start_date 缺失时拒绝，零 UPDATE', async () => {
    for (const ov of [{ position_id: null }, { position_id: 0 }, { induction_start_date: null }, { induction_start_date: '' }]) {
      resetDbMock(ov);
      const res = await trainingService.completeInductionLevel(1, { level: 'company', result: 'passed' });
      expect(res.error).toBe(-3);
      expect(writeLog).toHaveLength(0);
    }
  });

  it.each([
    ['company pending', 'pending', null],
    ['company in_progress 无结果', 'in_progress', null],
    ['company completed 但 failed', 'completed', 'failed'],
    ['company completed 但 result 为 null', 'completed', null],
    ['company completed 但 result 为不合格', 'completed', '不合格'],
  ])('前置未完成（%s）时不能完成 department，零 UPDATE', async (_label, st, result) => {
    resetDbMock({ company_level_status: st, company_level_result: result });
    const res = await trainingService.completeInductionLevel(1, { level: 'department', result: 'passed' });
    expect(res.error).toBe(-3);
    expect(res.message).toContain('前置等级');
    expect(writeLog).toHaveLength(0);
  });

  it('team 要求 company 与 department 两级前置均满足，任一缺失/不合格均拒绝且零 UPDATE', async () => {
    const cases = [
      { company_level_status: 'in_progress', company_level_result: null, department_level_status: 'completed', department_level_result: 'passed' },
      { company_level_status: 'completed', company_level_result: 'passed', department_level_status: 'pending', department_level_result: null },
      { company_level_status: 'completed', company_level_result: 'passed', department_level_status: 'in_progress', department_level_result: null },
      { company_level_status: 'completed', company_level_result: 'passed', department_level_status: 'completed', department_level_result: 'failed' },
      { company_level_status: 'completed', company_level_result: 'passed', department_level_status: 'completed', department_level_result: null },
    ];
    for (const ov of cases) {
      resetDbMock(ov);
      const res = await trainingService.completeInductionLevel(1, { level: 'team', result: 'passed' });
      expect(res.error).toBe(-3);
      expect(writeLog).toHaveLength(0);
    }
  });

  it.each([
    ['passed', 'completed', 'passed'],
    ['免训 exempted', 'exempted', null],
    ['历史 pass 字面量兼容', 'completed', 'pass'],
    ['历史中文“合格”兼容', 'completed', '合格'],
    ['历史“通过”兼容', 'completed', '通过'],
  ])('前置已满足（%s）时 department 正常放行', async (_label, st, result) => {
    resetDbMock({ company_level_status: st, company_level_result: result });
    const res = await trainingService.completeInductionLevel(1, { level: 'department', trainer: '李主管', hours: 4, result: 'passed' });
    expect(res.error).toBeUndefined();
    expect(res.row.department_level_status).toBe('completed');
    expect(res.row.department_level_result).toBe('passed');
  });
});

describe('P1-04 服务层 — 合格通过按原契约更新、历史兼容与幂等绕过防护', () => {
  it.each(['passed', '合格', '通过', ' passed '])('result=%s 时按原契约置 completed 并统一以 passed 入库', async (input) => {
    resetDbMock();
    const res = await trainingService.completeInductionLevel(1, { level: 'company', trainer: '张安全员', hours: 8, result: input });
    expect(res.error).toBeUndefined();
    expect(res.level).toBe('company');
    expect(res.audit).toEqual({ level: 'company' });
    expect(res.row.company_level_status).toBe('completed');
    expect(res.row.company_level_result).toBe('passed');
    expect(res.row.company_level_trainer).toBe('张安全员');
    expect(Number(res.row.company_level_hours)).toBe(8);
    expect(Number(res.row.total_hours)).toBe(8);
    // 未三级全部完成时 overall_status 保持原契约 in_progress
    expect(res.row.overall_status).toBe('in_progress');
    expect(res.row.overall_result).toBeNull();

    const levelUpdate = writeLog.find((q) => /company_level_status = 'completed'/.test(q.norm));
    expect(levelUpdate).toBeDefined();
    expect(levelUpdate.params).toEqual(['张安全员', 8, 'passed', 1]);
  });

  it('保留原默认契约：trainer 未传写 null、hours 未传写 0（不额外卡非必填字段）', async () => {
    resetDbMock();
    const res = await trainingService.completeInductionLevel(1, { level: 'company', result: '合格' });
    expect(res.error).toBeUndefined();
    expect(res.row.company_level_trainer).toBeNull();
    expect(Number(res.row.company_level_hours)).toBe(0);
    const levelUpdate = writeLog.find((q) => /company_level_status = 'completed'/.test(q.norm));
    expect(levelUpdate.params).toEqual([null, 0, 'passed', 1]);
  });

  it('历史 completed + 脏结果记录：传不合格/failed/空值时不被覆盖也不伪装通过；GET 读取原样兼容', async () => {
    const legacy = {
      company_level_status: 'completed', company_level_result: 'failed',
      overall_status: 'in_progress', overall_result: null,
    };
    resetDbMock(legacy);
    for (const bad of ['failed', '不合格', '', undefined, null]) {
      const res = await trainingService.completeInductionLevel(1, { level: 'company', result: bad });
      expect(res.error).toBe(-3);
    }
    expect(writeLog).toHaveLength(0);
    expect(state.row.company_level_status).toBe('completed');
    expect(state.row.company_level_result).toBe('failed'); // 未被失败重试或隐式 passed 篡改

    resetDbMock({ ...legacy, company_level_result: 'pass', overall_status: 'qualified', overall_result: '合格' });
    const readRes = await trainingService.getInductionTraining(1);
    expect(readRes.error).toBeUndefined();
    expect(readRes.row.company_level_status).toBe('completed');
    expect(readRes.row.company_level_result).toBe('pass'); // 历史读兼容：不修改历史数据、不改读取 SQL
    expect(readRes.row.overall_status).toBe('qualified');
    expect(readRes.row.overall_result).toBe('合格');
    expect(writeLog).toHaveLength(0);
  });

  it('历史 completed 记录再次提交合格结果可正常更新（不阻塞修复性完成）', async () => {
    resetDbMock({ company_level_status: 'completed', company_level_result: 'pass' });
    const res = await trainingService.completeInductionLevel(1, { level: 'company', result: 'passed' });
    expect(res.error).toBeUndefined();
    expect(res.row.company_level_result).toBe('passed');
  });

  it('三级状态枚举保持现有字面量：exempted 前置允许后续级别，overall_status 规则保持原契约', async () => {
    resetDbMock({
      company_level_status: 'completed', company_level_result: 'passed', company_level_hours: '8.00',
      department_level_status: 'exempted', department_level_result: null,
    });
    const res = await trainingService.completeInductionLevel(1, { level: 'team', result: 'passed', hours: 4 });
    expect(res.error).toBeUndefined();
    expect(res.row.team_level_status).toBe('completed');
    // 原契约仅在三级 status 全为 completed 时置 overall completed；exempted 分支不擅自改写
    expect(res.row.overall_status).toBe('in_progress');
  });

  it('其它培训业务完成规则不受影响：updateTrainingRecord 仍按原白名单更新 training_record', async () => {
    resetDbMock();
    const res = await trainingService.updateTrainingRecord(55, { status: 'completed', assessment_result: 'passed', actual_hours: 6 });
    expect(res.error).toBeUndefined();
    expect(res.row.status).toBe('completed');
    expect(writeLog).toHaveLength(1);
    expect(writeLog[0].norm).toMatch(/^UPDATE training_record SET /);
    expect(writeLog[0].params).toEqual(expect.arrayContaining(['completed', 'passed', 55]));
    expect(queryLog.some((q) => /v_employee_current/.test(q.norm))).toBe(false);
  });
});

describe('P1-04 服务层 — 封堵 create/update 同表 completed 旁路', () => {
  it('createInductionTraining 直接传各级 completed 或 overall completed 时拒绝且零 SQL', async () => {
    const bodies = [
      { company_level_status: 'completed' },
      { department_level_status: 'completed' },
      { team_level_status: 'completed' },
      { overall_status: 'completed' },
      { company_level_status: ' COMPLETED ' },
    ];
    for (const extra of bodies) {
      resetDbMock(null);
      const res = await trainingService.createInductionTraining({
        employee_id: 3866, position_id: 1394, induction_start_date: '2026-12-01', ...extra,
      }, 99);
      expect(res.error).toBe(-3);
      expect(pool.query).not.toHaveBeenCalled();
      expect(writeLog).toHaveLength(0);
    }
  });

  it('createInductionTraining 正常 pending/默认创建不受影响', async () => {
    resetDbMock(null);
    const res = await trainingService.createInductionTraining({
      employee_id: 3866, position_id: 1394, induction_start_date: '2026-12-01', remark: '新员工',
    }, 99);
    expect(res.error).toBeUndefined();
    expect(res.row.company_level_status).toBe('pending');
    expect(res.row.department_level_status).toBe('pending');
    expect(res.row.team_level_status).toBe('pending');
    expect(res.row.created_by).toBe(99);
    expect(res.audit).toEqual({ employee_id: 3866 });
  });

  it('updateInductionTraining 直接置各级或 overall completed 时拒绝且零 SQL（即使附带 passed 结果）', async () => {
    const bodies = [
      { company_level_status: 'completed' },
      { department_level_status: 'completed' },
      { team_level_status: 'completed' },
      { overall_status: 'completed' },
      { company_level_status: 'completed', company_level_result: 'passed' },
      { overall_status: 'completed', overall_result: 'passed' },
    ];
    for (const body of bodies) {
      resetDbMock();
      const res = await trainingService.updateInductionTraining(1, body);
      expect(res.error).toBe(-3);
      expect(pool.query).not.toHaveBeenCalled();
      expect(writeLog).toHaveLength(0);
    }
  });

  it('updateInductionTraining 普通字段与非 completed 状态更新不受影响', async () => {
    resetDbMock();
    const res = await trainingService.updateInductionTraining(1, { remark: '仅备注', company_level_status: 'in_progress' });
    expect(res.error).toBeUndefined();
    expect(writeLog).toHaveLength(1);
    expect(writeLog[0].params).toEqual(expect.arrayContaining(['仅备注', 'in_progress', 1]));
    expect(writeLog[0].params).not.toContain('completed');
  });
});

describe('P1-04 状态转换测试 — 内存状态机语义', () => {
  it('pending →（failed/不合格/未考拒绝，状态与结果不变）→ 合格后转 completed，三级依次合格后 overall completed', async () => {
    resetDbMock();
    const snapshot = () => ({ ...state.row });

    for (const bad of ['failed', '不合格', '未考', '', undefined]) {
      const before = snapshot();
      const r = await trainingService.completeInductionLevel(1, { level: 'company', trainer: '讲师A', hours: 8, result: bad });
      expect(r.error).toBe(-3);
      expect(snapshot()).toEqual(before); // 内存状态逐字段未变
      expect(state.row.company_level_status).toBe('pending');
      expect(state.row.company_level_result).toBeNull();
    }

    const r1 = await trainingService.completeInductionLevel(1, { level: 'company', trainer: '讲师A', hours: 8, result: '合格' });
    expect(r1.error).toBeUndefined();
    expect(state.row.company_level_status).toBe('completed');
    expect(state.row.company_level_result).toBe('passed');
    expect(state.row.overall_status).toBe('in_progress');

    // company 已完成、department 未合格前 team 不可跳级完成
    const jump = await trainingService.completeInductionLevel(1, { level: 'team', result: 'passed' });
    expect(jump.error).toBe(-3);
    expect(state.row.team_level_status).toBe('pending');

    const dBefore = snapshot();
    const dBad = await trainingService.completeInductionLevel(1, { level: 'department', result: 'failed' });
    expect(dBad.error).toBe(-3);
    expect(snapshot()).toEqual(dBefore);

    const r2 = await trainingService.completeInductionLevel(1, { level: 'department', trainer: '讲师B', hours: 4, result: '通过' });
    expect(r2.error).toBeUndefined();
    expect(state.row.department_level_status).toBe('completed');
    expect(state.row.overall_status).toBe('in_progress'); // team 未完成，overall 不提前 completed

    const tBad = await trainingService.completeInductionLevel(1, { level: 'team', result: '未考' });
    expect(tBad.error).toBe(-3);
    expect(state.row.team_level_status).toBe('pending');
    expect(state.row.overall_status).toBe('in_progress');
    expect(state.row.overall_result).toBeNull();

    const r3 = await trainingService.completeInductionLevel(1, { level: 'team', trainer: '讲师C', hours: 2, result: 'passed' });
    expect(r3.error).toBeUndefined();
    expect(r3.row.overall_status).toBe('completed');
    expect(r3.row.overall_result).toBe('passed');
    expect(Number(r3.row.total_hours)).toBe(14);
    expect(r3.row.qualified_date).not.toBeNull();
  });

  it('in_progress 等级传 failed 时不被写成 completed，也不会借整体 SQL 写成 overall completed', async () => {
    resetDbMock({ company_level_status: 'in_progress', company_level_hours: '2.00' });
    const res = await trainingService.completeInductionLevel(1, { level: 'company', result: 'failed' });
    expect(res.error).toBe(-3);
    expect(state.row.company_level_status).toBe('in_progress');
    expect(state.row.company_level_result).toBeNull();
    expect(state.row.overall_status).toBe('in_progress');
    expect(writeLog).toHaveLength(0);
  });
});

describe('P1-04 接口层 — 真实路由/RBAC/controller/service + mock DB', () => {
  it.each(NON_PASS_RESULTS)('POST complete-level result=%s → success:false、code 非 0、无“已完成”提示、零写库、无完成审计', async (_label, value) => {
    resetDbMock({ company_level_status: 'in_progress' });
    const body = { level: 'company', trainer: '张三', hours: 8, result: value };
    const res = await request(buildApp()).post(COMPLETE_URL(1)).send(body);

    expect(res.status).toBe(200); // controller 统一 res.json(error(...)) 业务码契约（HTTP 200 + success:false）
    expect(res.body.success).toBe(false);
    expect(res.body.code).toBe(-3);
    expect(res.body.code).not.toBe(0);
    expect(res.body.data).toBeNull();
    expect(res.body.message).not.toContain('培训已完成');
    expect(res.body.message).not.toContain('级培训已完成');
    expect(writeLog).toHaveLength(0);
    expect(pool.query).not.toHaveBeenCalled(); // 结果门禁在 DB 读取前拒绝
    expect(auditLog).not.toHaveBeenCalled(); // 不写入 complete_level 完成审计
  });

  it('POST complete-level 未传 result 字段（原始 JSON 无 result 键）→ success:false、零写库', async () => {
    resetDbMock();
    const res = await request(buildApp())
      .post(COMPLETE_URL(1))
      .set('Content-Type', 'application/json')
      .send('{"level":"company","trainer":"张三","hours":8}');
    expect(res.body.success).toBe(false);
    expect(res.body.code).toBe(-3);
    expect(res.body.data).toBeNull();
    expect(res.body.message).not.toContain('已完成');
    expect(pool.query).not.toHaveBeenCalled();
    expect(auditLog).not.toHaveBeenCalled();
  });

  it('POST complete-level result=合格 / 通过 / passed → success:true 且按原契约写 completed 并记录完成审计', async () => {
    for (const [input, level] of [['合格', 'company'], ['通过', 'department'], ['passed', 'team']]) {
      resetDbMock({
        company_level_status: level === 'company' ? 'pending' : 'completed', company_level_result: level === 'company' ? null : 'passed',
        department_level_status: level === 'team' ? 'completed' : (level === 'department' ? 'pending' : 'pending'),
        department_level_result: level === 'team' ? 'passed' : null,
      });
      auditLog.mockClear();
      const res = await request(buildApp()).post(COMPLETE_URL(1)).send({ level, trainer: '王讲师', hours: 6, result: input });
      expect(res.body.success).toBe(true);
      expect(res.body.code).toBe(0);
      expect(res.body.message).toBe(`${level}级培训已完成`);
      expect(res.body.data[`${level}LevelStatus`]).toBe('completed');
      expect(res.body.data[`${level}LevelResult`]).toBe('passed');
      expect(auditLog).toHaveBeenCalledTimes(1);
      expect(auditLog.mock.calls[0][0]).toEqual(expect.objectContaining({ action: 'complete_level', module: '新员工入职培训' }));
    }
  });

  it('接口层身份不存在、前置未满足时返回 success:false 且无 UPDATE、无完成审计', async () => {
    // 员工不存在
    resetDbMock({}, { employeeExists: false });
    let res = await request(buildApp()).post(COMPLETE_URL(1)).send({ level: 'company', result: 'passed' });
    expect(res.body.success).toBe(false);
    expect(res.body.code).toBe(-3);
    expect(res.body.data).toBeNull();
    expect(res.body.message).not.toContain('已完成');
    expect(writeLog).toHaveLength(0);
    expect(auditLog).not.toHaveBeenCalled();

    // 前置公司级未完成时完成部门级
    resetDbMock({ company_level_status: 'pending' });
    auditLog.mockClear();
    res = await request(buildApp()).post(COMPLETE_URL(1)).send({ level: 'department', result: 'passed' });
    expect(res.body.success).toBe(false);
    expect(res.body.code).toBe(-3);
    expect(writeLog).toHaveLength(0);
    expect(auditLog).not.toHaveBeenCalled();
  });

  it('真实 RBAC 未被绕过：未登录 401、非授权角色 403，且均不触达业务 SQL', async () => {
    resetDbMock();
    const noAuth = await request(buildApp(null)).post(COMPLETE_URL(1)).send({ level: 'company', result: 'passed' });
    expect(noAuth.status).toBe(401);
    expect(noAuth.body.success).toBe(false);

    resetDbMock();
    const forbidden = await request(buildApp({ id: 9, username: 'prod', role: 'production' }))
      .post(COMPLETE_URL(1)).send({ level: 'company', result: 'passed' });
    expect(forbidden.status).toBe(403);
    expect(forbidden.body.success).toBe(false);
    expect(pool.query).not.toHaveBeenCalled();
    expect(auditLog).not.toHaveBeenCalled();
  });

  it('接口层封堵 POST /induction-trainings 与 PUT /induction-trainings/:id 直接置 completed 旁路', async () => {
    resetDbMock(null);
    const postRes = await request(buildApp()).post(BASE_URL).send({
      employee_id: 3866, position_id: 1394, induction_start_date: '2026-12-01',
      company_level_status: 'completed', company_level_result: 'passed',
    });
    expect(postRes.body.success).toBe(false);
    expect(postRes.body.code).toBe(-3);
    expect(postRes.body.message).not.toContain('新增成功');
    expect(writeLog).toHaveLength(0);
    expect(auditLog).not.toHaveBeenCalled();

    resetDbMock();
    for (const body of [{ company_level_status: 'completed' }, { overall_status: 'completed' }]) {
      const putRes = await request(buildApp()).put(`${BASE_URL}/1`).send(body);
      expect(putRes.body.success).toBe(false);
      expect(putRes.body.code).toBe(-3);
      expect(putRes.body.message).not.toContain('更新成功');
    }
    expect(writeLog).toHaveLength(0);
    expect(auditLog).not.toHaveBeenCalled();
  });

  it('接口层历史兼容：GET 详情仍原样返回历史 completed/pass/qualified 数据（camelCase 键、值不改写）', async () => {
    resetDbMock({ company_level_status: 'completed', company_level_result: 'pass', overall_status: 'qualified', overall_result: '合格' });
    const res = await request(buildApp({ id: 1, username: 'hr', role: 'hr' })).get(`${BASE_URL}/1`);
    expect(res.body.success).toBe(true);
    expect(res.body.data.companyLevelStatus).toBe('completed');
    expect(res.body.data.companyLevelResult).toBe('pass');
    expect(res.body.data.overallStatus).toBe('qualified');
    expect(res.body.data.overallResult).toBe('合格');
    expect(writeLog).toHaveLength(0);
  });
});
